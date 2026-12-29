// The sidecar (1.14, docs/SIDECAR.md), offline: no Docker, no network.
//   - `doctor --sidecar` (sidecar.js) on recorded `docker inspect` / `docker network inspect` shapes: the lock and
//     each way to break it (the bot mounts the key, reaches the signer or the internet, has the Docker socket, holds a
//     key of its own; the firewall unhardened or forwarding elsewhere), and the CLI around it;
//   - `signer-rpc` (signer-rpc.js) against the example's mock chain: what it signs, for whom, on which chain, what it
//     refuses, the token, the health check;
//   - the compose recipe and env examples say what the guide says (text checks: no YAML parser in the dependencies);
//   - the offline end-to-end demo (examples/trading-bot-sidecar/demo-offline.mjs): a capped trade through, an over-limit
//     one held and approved, a stop refusing the next, through real `proxy` and `signer-rpc` processes and viem.
import fs from 'node:fs';
import nodeNet from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyMessage, verifyTypedData, parseTransaction, recoverTransactionAddress, toHex } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const { evaluateLock, sidecarLock, hardeningGaps, ROLE_LABEL } = await import('../src/sidecar.js');
const { signerRpcSettings, startSignerRpc, signerRpcHealth, SIGNER_RPC_NAME } = await import('../src/signer-rpc.js');
const { startMockChain } = await import(pathToFileURL(path.join(ROOT, 'examples/trading-bot-sidecar/mock-chain.mjs')).href);

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------------- doctor --sidecar: fixtures in the shape docker inspect prints ---------------- */
console.log('— doctor --sidecar');
const HARD = { ReadonlyRootfs: true, CapDrop: ['ALL'], CapAdd: null, SecurityOpt: ['no-new-privileges:true'], Privileged: false, NetworkMode: 'leeway-sidecar_bot-net', PidMode: '' };
const label = (role, service) => ({ [ROLE_LABEL]: role, 'com.docker.compose.project': 'leeway-sidecar', 'com.docker.compose.service': service });
const net = (names, aliases = {}) => Object.fromEntries(names.map((n) => [n, { Aliases: aliases[n] ?? [], DNSNames: aliases[n] ?? [], IPAddress: '' }]));
const vol = (name, dest = '/data') => ({ Type: 'volume', Name: name, Source: `/var/lib/docker/volumes/${name}/_data`, Destination: dest, RW: true });
function world(mut = (w) => w) {
  const w = {
    signer: { Id: 'sig1', Name: '/leeway-sidecar-signer-1', State: { Running: true, Health: { Status: 'healthy' } }, Config: { User: '65532:65532', Labels: label('signer', 'signer'), Env: ['LEEWAY_SIGNER_RPC_TOKEN=abcdefabcdefabcdefabcdef0123', 'LEEWAY_SIGNER_RPC_UPSTREAM=https://sepolia.base.org'], Hostname: 'sig1' }, HostConfig: { ...HARD, NetworkMode: 'leeway-sidecar_signer-net' }, Mounts: [vol('leeway-sidecar_leeway-key')], NetworkSettings: { Networks: net(['leeway-sidecar_signer-net', 'leeway-sidecar_egress'], { 'leeway-sidecar_signer-net': ['leeway-sidecar-signer-1', 'signer'] }) } },
    firewall: { Id: 'fw1', Name: '/leeway-sidecar-firewall-1', State: { Running: true, Health: { Status: 'healthy' } }, Config: { User: '65532:65532', Labels: label('firewall', 'firewall'), Env: ['LEEWAY_PROXY_UPSTREAM=http://signer:8546/abcdefabcdefabcdefabcdef0123', 'LEEWAY_PROXY_CLIENT_TOKENS=bot=0123456789abcdef0123456789'] }, HostConfig: { ...HARD }, Mounts: [vol('leeway-sidecar_leeway-state')], NetworkSettings: { Networks: net(['leeway-sidecar_bot-net', 'leeway-sidecar_signer-net', 'leeway-sidecar_egress'], { 'leeway-sidecar_bot-net': ['firewall'], 'leeway-sidecar_signer-net': ['firewall'] }) } },
    bot: { Id: 'bot1', Name: '/leeway-sidecar-bot-1', State: { Running: true }, Config: { User: '10000:10000', Labels: label('bot', 'bot'), Env: ['FIREWALL_RPC_URL=http://firewall:8545', 'FIREWALL_RPC_TOKEN=0123456789abcdef0123456789', 'NODE_ENV=production'] }, HostConfig: { ...HARD }, Mounts: [], NetworkSettings: { Networks: net(['leeway-sidecar_bot-net']) } },
  };
  mut(w);
  const cs = Object.values(w).filter(Boolean);
  const member = (n) => Object.fromEntries(cs.filter((c) => Object.hasOwn(c.NetworkSettings?.Networks ?? {}, n)).map((c) => [c.Id, { Name: c.Name.slice(1) }]));
  const names = [...new Set(cs.flatMap((c) => Object.keys(c.NetworkSettings?.Networks ?? {})))];
  const networks = names.map((n) => ({ Name: n, Internal: w.internal?.[n] ?? !/egress/.test(n), Containers: member(n) }));
  return { containers: cs, networks };
}
const lock = (mut) => { const { containers, networks } = world(mut); return evaluateLock(containers, networks, { project: 'leeway-sidecar' }); };
const row = (r, l) => r.rows.find((x) => x[1] === l);
const rowsOf = (r, l) => r.rows.filter((x) => x[1] === l);
const text = (r) => r.rows.map((x) => x.join(' ')).join('\n');

const good = lock();
check('the recipe as deployed: LOCKED', good.locked, text(good));
check('… key: the signer only mounts the key volume', row(good, 'lock: key')?.[0] === '✓' && /leeway-sidecar_leeway-key, mounted by the signer only/.test(row(good, 'lock: key')[2]));
check('… network: the bot is on an internal network with the firewall only', row(good, 'lock: network')?.[0] === '✓' && /internal, no route out/.test(row(good, 'lock: network')[2]));
check('… isolation: firewall and signer hardened, no bot socket', row(good, 'lock: isolation')?.[0] === '✓');
check('… firewall: healthy, forwards to the signer, the token not shown', row(good, 'lock: firewall')?.[0] === '✓' && !text(good).includes('abcdefabcdef'));
check('… the summary says LOCKED and that it is Docker\'s view, not proof', /^LOCKED in compose project leeway-sidecar: .*not proof.*Docker daemon/.test(row(good, 'sidecar lock')?.[2] ?? ''));

const k1 = lock((w) => { w.bot.Mounts = [vol('leeway-sidecar_leeway-key', '/stolen')]; });
check('the bot mounts the key volume: ✗ key, NOT LOCKED', !k1.locked && row(k1, 'lock: key')?.[0] === '✗' && /mounted by the bot: the bot can read the wallet key/.test(row(k1, 'lock: key')[2]), text(k1));
const k2 = lock((w) => { w.bot.Mounts = [{ Type: 'bind', Source: '/var/lib/docker/volumes/leeway-sidecar_leeway-key/_data', Destination: '/k', RW: false }]; });
check('… also as a bind mount of the volume\'s host folder', !k2.locked && row(k2, 'lock: key')?.[0] === '✗');
const k3 = lock((w) => { w.firewall.Mounts.push(vol('leeway-sidecar_leeway-key', '/key')); });
check('the firewall mounts the key volume too: ✗ (only the signer holds the key)', !k3.locked && row(k3, 'lock: key')?.[0] === '✗' && /also mounted by firewall/.test(row(k3, 'lock: key')[2]));
const k4 = lock((w) => { w.bot.Config.Env.push('TRADER_PRIVATE_KEY=0x' + 'ab'.repeat(32)); });
check('a key of its own in the bot env: ! named, value never shown, NOT LOCKED', !k4.locked && rowsOf(k4, 'lock: key').some((x) => x[0] === '!' && /TRADER_PRIVATE_KEY/.test(x[2])) && !text(k4).includes('abab'));
const k5 = lock((w) => { w.bot.Config.Env.push('SOMETHING=' + 'cd'.repeat(32)); });
check('… a 64-hex value under any name too', !k5.locked && rowsOf(k5, 'lock: key').some((x) => /SOMETHING/.test(x[2])) && !text(k5).includes('cdcd'));
const k6 = lock((w) => { w.signer.Mounts = []; });
check('a signer without a /data volume: ✗ key', !k6.locked && row(k6, 'lock: key')?.[0] === '✗');

const n1 = lock((w) => { w.internal = { 'leeway-sidecar_bot-net': false }; });
check('the bot network is not internal: ✗ network (a route out)', !n1.locked && row(n1, 'lock: network')?.[0] === '✗' && /not internal/.test(row(n1, 'lock: network')[2]));
const n2 = lock((w) => { w.signer.NetworkSettings.Networks['leeway-sidecar_bot-net'] = { Aliases: [] }; });
check('the signer on the bot network: ✗ network, the key holder named', !n2.locked && /the signer is on network leeway-sidecar_bot-net too: the bot could reach the key holder/.test(row(n2, 'lock: network')?.[2] ?? ''), text(n2));
const n3 = lock((w) => { w.bot.NetworkSettings.Networks['leeway-sidecar_egress'] = { Aliases: [] }; });
check('the bot also on the egress network: ✗ network', !n3.locked && row(n3, 'lock: network')?.[0] === '✗');
const n4 = lock((w) => { w.bot.HostConfig.NetworkMode = 'host'; w.bot.NetworkSettings.Networks = { host: {} }; });
check('the bot on the host network: ✗', !n4.locked && /host network/.test(row(n4, 'lock: network')?.[2] ?? ''));
const n5 = lock((w) => { w.bot.HostConfig.NetworkMode = 'container:fw1'; });
check('the bot in another container\'s namespace: ✗', !n5.locked && row(n5, 'lock: network')?.[0] === '✗');
const n6 = lock((w) => { w.other = { Id: 'x1', Name: '/redis', State: { Running: true }, Config: { Labels: {} }, HostConfig: {}, Mounts: [], NetworkSettings: { Networks: net(['leeway-sidecar_bot-net']) } }; });
check('another container on the bot network: ✗ (it may route out)', !n6.locked && /redis is on network/.test(row(n6, 'lock: network')?.[2] ?? ''));

const i1 = lock((w) => { w.bot.Mounts = [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }]; });
check('the Docker socket in the bot: ✗ isolation', !i1.locked && /Docker socket is mounted/.test(rowsOf(i1, 'lock: isolation').map((x) => x[2]).join(' ')));
const i2 = lock((w) => { w.firewall.HostConfig.ReadonlyRootfs = false; w.firewall.Config.User = ''; });
check('the firewall writable and root: ✗ isolation, both named', !i2.locked && /the firewall: runs as root, root filesystem writable/.test(row(i2, 'lock: isolation')?.[2] ?? ''));
check('hardeningGaps: privileged, cap_add, the socket', hardeningGaps({ Config: { User: '1' }, HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], CapAdd: ['NET_ADMIN'], SecurityOpt: ['no-new-privileges:true'], Privileged: true }, Mounts: [{ Source: '/run/docker.sock' }] }).join(',') === 'capabilities not all dropped,privileged,Docker socket mounted');

const f1 = lock((w) => { w.firewall.Config.Env[0] = 'LEEWAY_PROXY_UPSTREAM=https://base-sepolia-rpc.publicnode.com'; });
check('the firewall forwards to a public node, not the signer: ✗ firewall', !f1.locked && /not to the signer/.test(row(f1, 'lock: firewall')?.[2] ?? ''));
const f2 = lock((w) => { w.firewall.State.Health.Status = 'unhealthy'; });
check('an unhealthy firewall: ✗', !f2.locked && row(f2, 'lock: firewall')?.[0] === '✗');
const f3 = lock((w) => { delete w.firewall; });
check('no firewall: ✗', !f3.locked && /no firewall container/.test(text(f3)));
const f4 = lock((w) => { delete w.bot; });
check('no bot labelled: ! and not LOCKED (nothing proves the bot\'s side)', !f4.locked && row(f4, 'lock: bot')?.[0] === '!');
const f5 = evaluateLock([], [], {});
check('nothing running: ✗ sidecar, how to start it', !f5.locked && /docker compose up -d/.test(f5.rows[0][3]));

// sidecarLock: the docker commands, through an injected runner
const { containers, networks } = world();
const calls = [];
const fake = (cmd, args) => {
  calls.push([cmd, ...args].join(' '));
  if (args[0] === 'ps') return { status: 0, stdout: containers.map((c) => c.Id).join('\n') + '\n', stderr: '' };
  if (args[0] === 'inspect') return { status: 0, stdout: JSON.stringify(containers), stderr: '' };
  if (args[0] === 'network') return { status: 0, stdout: JSON.stringify(networks), stderr: '' };
  return { status: 1, stdout: '', stderr: 'unexpected' };
};
const viaDocker = await sidecarLock({ run: fake, project: 'leeway-sidecar' });
check('sidecarLock reads ps, inspect and network inspect, filtered by label and project', viaDocker.locked && calls[0].includes(`label=${ROLE_LABEL}`) && calls[0].includes('label=com.docker.compose.project=leeway-sidecar') && calls.some((c) => c.startsWith('docker network inspect')), calls.join(' | '));
const noDocker = await sidecarLock({ run: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT') }) });
check('no docker on the PATH: a warning, not LOCKED', !noDocker.locked && noDocker.rows[0][0] === '!' && /cannot be read from here/.test(noDocker.rows[0][2]));
const psFails = await sidecarLock({ run: () => ({ status: 1, stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket\nmore' }) });
check('docker ps refused: ✗ with the first line of its error', !psFails.locked && /permission denied/.test(psFails.rows[0][2]) && !/more/.test(psFails.rows[0][2]));

// the CLI
const runCli = (args, env) => new Promise((ok) => {
  const c = spawn(process.execPath, [SERVER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  c.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
  const t = setTimeout(() => c.kill(), 60_000);
  c.on('close', (status) => { clearTimeout(t); ok({ status, out, err }); });
});
const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || process.env.TEMP || path.join(ROOT, '.tmp'), 'leeway-sidecar-test-'));
const cliEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), HOME: scratch, USERPROFILE: scratch, LEEWAY_CONFIG: 'none', PATH: path.dirname(process.execPath) };
const d1 = await runCli(['doctor', '--sidecar'], cliEnv);
check('`doctor --sidecar` without docker: exit 1, says so, NOT LOCKED', d1.status === 1 && /docker is not on the PATH/.test(d1.out) && /NOT LOCKED/.test(d1.out), d1.out + d1.err);
const d2 = await runCli(['doctor', '--project', 'leeway-sidecar'], cliEnv);
check('`doctor --project` without --sidecar: a usage error (exit 2)', d2.status === 2 && /--project goes with --sidecar/.test(d2.err));
const d3 = await runCli(['doctor', '--sidecar', '--project', 'Bad Name'], cliEnv);
check('`doctor --sidecar --project` with a bad name: exit 2', d3.status === 2);
const d4 = await runCli(['signer-rpc', '--nope'], cliEnv);
check('`signer-rpc --nope`: unknown option, exit 2 with its usage line', d4.status === 2 && /usage: leeway-mcp signer-rpc/.test(d4.err));
const d5 = await runCli(['signer-rpc'], cliEnv);
check('`signer-rpc` without settings: refuses to start, names the upstream and the token', d5.status === 1 && /no upstream/.test(d5.err) && /no token/.test(d5.err));

/* ---------------- signer-rpc ---------------- */
console.log('— signer-rpc');
const T = 'test-signer-token-0123456789abcdef';
const st = (env, cli) => signerRpcSettings({ LEEWAY_SIGNER_RPC_TOKEN: T, LEEWAY_SIGNER_RPC_UPSTREAM: 'http://127.0.0.1:1', ...env }, cli);
check('settings: a short token is refused', st({ LEEWAY_SIGNER_RPC_TOKEN: 'short' }).errors.some((e) => /shorter than 16/.test(e)));
check('settings: a token with URL-unsafe characters is refused', st({ LEEWAY_SIGNER_RPC_TOKEN: 'a/b?c#d0123456789abcdef' }).errors.some((e) => /only letters/.test(e)));
check('settings: the signer token equal to a firewall client token is refused', st({ LEEWAY_PROXY_CLIENT_TOKENS: `bot=${T}` }).errors.some((e) => /firewall client token/.test(e)));
check('settings: equal to the agent token is refused', st({ LEEWAY_HTTP_TOKEN: T }).errors.some((e) => /equals LEEWAY_HTTP_TOKEN/.test(e)));
check('settings: a bad port and an unknown chain', st({ LEEWAY_SIGNER_RPC_PORT: '99999', LEEWAY_SIGNER_RPC_CHAIN: 'nochain' }).errors.length === 2);
check('settings: an upstream that is not http(s)', st({ LEEWAY_SIGNER_RPC_UPSTREAM: 'ws://x' }).errors.some((e) => /http\(s\)/.test(e)));
check('settings: defaults 127.0.0.1:8546, CLI flags win', st({}).host === '127.0.0.1' && st({}).port === 8546 && st({}, { port: '9000' }).port === 9000);

const chain = await startMockChain();
const acct = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const EXEC = { enabled: true, chains: ['base-sepolia'] };
const quiet = () => {};
const startErr = async (s, o) => { try { const r = await startSignerRpc(s, { account: acct, execution: EXEC, log: quiet, ...o }); await r.close(); return null; } catch (e) { return e.message; } };
const freePort = () => new Promise((ok) => { const x = nodeNet.createServer(); x.listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => ok(p)); }); });
const ok0 = signerRpcSettings({ LEEWAY_SIGNER_RPC_TOKEN: T, LEEWAY_SIGNER_RPC_UPSTREAM: chain.url, LEEWAY_SIGNER_RPC_PORT: String(await freePort()) });
check('start: no key: refused, says init-wallet', /init-wallet/.test(await startErr(ok0, { account: null }) ?? ''));
check('start: execution off: refused', /execution is off/.test(await startErr(ok0, { execution: { enabled: false, chains: ['base-sepolia'] } }) ?? ''));
check('start: the upstream\'s chain not in LEEWAY_EXECUTION_CHAINS: refused', /execution is not on for base-sepolia/.test(await startErr(ok0, { execution: { enabled: true, chains: ['sepolia'] } }) ?? ''));
check('start: LEEWAY_SIGNER_RPC_CHAIN another chain: refused', /not base \(LEEWAY_SIGNER_RPC_CHAIN\)/.test(await startErr({ ...ok0, chain: 'base' }) ?? ''));
const main = await startMockChain({ chainId: 8453 });
check('start: a mainnet upstream with only the testnet allowed: refused, "real funds"', /real funds/.test(await startErr({ ...ok0, upstream: new URL(main.url) }) ?? ''));
await main.close();

const sg = await startSignerRpc(ok0, { account: acct, execution: EXEC, version: 'test', log: quiet });
const URL0 = `http://127.0.0.1:${sg.port}`;
let rid = 1;
async function call(method, params, { token = T, via = 'bearer', headers = {}, raw } = {}) {
  const r = await fetch(via === 'path' ? `${URL0}/${token}` : URL0, { method: 'POST', headers: { 'content-type': 'application/json', ...(via === 'bearer' && token && { authorization: `Bearer ${token}` }), ...headers }, body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) });
  return { status: r.status, ...(await r.json()) };
}
const h = await (await fetch(`${URL0}/health`)).json();
check('/health: name, chain and address, no token needed, none shown', h.name === SIGNER_RPC_NAME && h.chain === 'base-sepolia' && h.address === acct.address && !JSON.stringify(h).includes(T));
check('no token: 401', (await call('eth_chainId', [], { token: null })).status === 401);
check('a wrong token: 401', (await call('eth_chainId', [], { token: 'wrong-token-0123456789abcdef' })).status === 401);
check('the token in the path (how the firewall\'s upstream URL carries it)', (await call('eth_chainId', [], { via: 'path' })).result === '0x14a34');
check('a malformed escape in the path: 401, and the signer keeps serving', (await (await fetch(`${URL0}/%E0%A4%A`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status) === 401 && (await call('eth_chainId', [])).result === '0x14a34');
check('a browser Origin: 403', (await call('eth_chainId', [], { headers: { origin: 'https://evil.example' } })).status === 403);
check('duplicate keys in the JSON: refused as a whole (400)', (await call(null, null, { raw: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","METHOD":"eth_sendTransaction"}' })).status === 400);
check('eth_accounts: the signer\'s address only', JSON.stringify((await call('eth_accounts', [])).result) === JSON.stringify([acct.address]));
check('a read is passed to the upstream', (await call('eth_getBalance', [acct.address, 'latest'])).result === '0xde0b6b3a7640000');

const TO = '0x1234567890123456789012345678901234567890';
const s1 = await call('eth_sendTransaction', [{ from: acct.address.toLowerCase(), to: TO, value: '0x2386f26fc10000' }]);
const tx1 = chain.sent.at(-1);
check('eth_sendTransaction: signed with the key and broadcast, hash returned', /^0x[0-9a-f]{64}$/.test(s1.result ?? '') && tx1?.hash === s1.result && tx1.from === acct.address && tx1.to.toLowerCase() === TO && tx1.value === 10n ** 16n && tx1.chainId === 84532, JSON.stringify(s1));
const s2 = await call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x1', gas: '0x7530', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' }]);
const raw2 = parseTransaction((await (async () => { const r = await call('eth_signTransaction', [{ from: acct.address, to: TO, value: '0x1', gas: '0x7530', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00', nonce: '0x7' }]); return r.result; })()));
check('the client\'s gas and fee fields (the ones the firewall valued) are used as given', s2.result && raw2.gas === 30000n && raw2.maxFeePerGas === 2_000_000_000n && raw2.maxPriorityFeePerGas === 1_000_000_000n && raw2.nonce === 7);
const signedOnly = await call('eth_signTransaction', [{ from: acct.address, to: TO, value: '0x5' }]);
const before = chain.sent.length;
const p3 = parseTransaction(signedOnly.result);
check('eth_signTransaction: signed by the key, not broadcast; without fee fields 1.2 x the estimate and max fee 2 x base fee + tip', (await recoverTransactionAddress({ serializedTransaction: signedOnly.result })) === acct.address && p3.gas === 25200n && p3.maxFeePerGas === 3_000_000_000n && chain.sent.length === before);
const par = await Promise.all([call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x1' }]), call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x2' }])]);
const lastTwo = chain.sent.slice(-2).map((t) => t.nonce);
check('two sends at once get two nonces (one signature at a time)', par.every((r) => r.result) && lastTwo[0] !== lastTwo[1], lastTwo.join(','));

const refusedFor = async (tx, re, code = -32041) => { const r = await call('eth_sendTransaction', [tx]); return r.error?.code === code && re.test(r.error.message); };
check('another account\'s from: refused', await refusedFor({ from: other.address, to: TO, value: '0x1' }, /holds the key of/));
check('no from: invalid', await refusedFor({ to: TO, value: '0x1' }, /"from" is required/, -32602));
check('a contract creation: refused', await refusedFor({ from: acct.address, value: '0x0', data: '0x6080' }, /contract creation/));
check('another chain id: refused', await refusedFor({ from: acct.address, to: TO, value: '0x1', chainId: '0x1' }, /chain id 1/));
check('an EIP-7702 authorizationList: refused', await refusedFor({ from: acct.address, to: TO, authorizationList: [] }, /7702/i));
check('type 0x4: refused', await refusedFor({ from: acct.address, to: TO, type: '0x4' }, /7702/i));
check('an unknown field: invalid', await refusedFor({ from: acct.address, to: TO, gasLimit: '0x1' }, /unknown field/, -32602));
for (const m of ['eth_sign', 'wallet_sendCalls', 'personal_unlockAccount', 'anvil_setBalance', 'eth_sendRawTransaction', 'eth_coinbase']) check(`${m}: not served (-32042)`, (await call(m, [acct.address, '0x00'])).error?.code === -32042);
const ps = await call('personal_sign', [toHex('gm from the bot'), acct.address]);
check('personal_sign: signed by the key', await verifyMessage({ address: acct.address, message: 'gm from the bot', signature: ps.result }));
check('personal_sign for another account: refused', (await call('personal_sign', ['0x00', other.address])).error?.code === -32041);
const pre = '0x05' + 'da' + '83014a34' + '94' + '7a'.repeat(20) + '80';
check('personal_sign of an EIP-7702 authorization pre-image: refused', /pre-image/.test((await call('personal_sign', [pre, acct.address])).error?.message ?? ''));
const typed = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }], Order: [{ name: 'amount', type: 'uint256' }] }, primaryType: 'Order', domain: { name: 'Bot', chainId: 84532 }, message: { amount: '5' } };
const td = await call('eth_signTypedData_v4', [acct.address, JSON.stringify(typed)]);
check('eth_signTypedData_v4: signed by the key', td.result && await verifyTypedData({ address: acct.address, domain: typed.domain, types: { Order: typed.types.Order }, primaryType: 'Order', message: { amount: 5n }, signature: td.result }));
check('typed data for another chain: refused', (await call('eth_signTypedData_v4', [acct.address, JSON.stringify({ ...typed, domain: { name: 'Bot', chainId: 1 } })])).error?.code === -32041);
check('signerRpcHealth: 0 on the running signer', (await signerRpcHealth({ host: '0.0.0.0', port: sg.port }, { out: quiet })) === 0);
await sg.close();
check('signerRpcHealth: 1 when nothing answers', (await signerRpcHealth({ host: '127.0.0.1', port: sg.port }, { out: quiet })) === 1);
await chain.close();

/* ---------------- the recipe says what the guide says ---------------- */
console.log('— deploy/sidecar');
const compose = fs.readFileSync(path.join(ROOT, 'deploy/sidecar/docker-compose.yml'), 'utf8');
const service = (name) => { const m = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][a-z-]*:\\n|^[a-z])`, 'm').exec(compose); return m ? m[1] : ''; };
const [sgS, fwS, botS, cliS, ownerS] = ['signer', 'firewall', 'bot', 'leeway', 'owner'].map(service);
check('compose: the five services are there', [sgS, fwS, botS, cliS, ownerS].every(Boolean));
check('compose: only the signer mounts the key volume', /leeway-key:\/data/.test(sgS) && ![fwS, botS, cliS, ownerS].some((s) => /leeway-key/.test(s)));
check('compose: the bot is on bot-net only, with no volume and no socket', /networks: \[bot-net\]/.test(botS) && !/volumes:/.test(botS) && !/docker\.sock/.test(compose.replace(/^\s*#.*$/gm, '')));
check('compose: bot-net and signer-net are internal; the signer is not on bot-net', /bot-net:\n\s+internal: true/.test(compose) && /signer-net:\n\s+internal: true/.test(compose) && /networks: \[signer-net, egress\]/.test(sgS) && /networks: \[bot-net, signer-net, egress\]/.test(fwS));
check('compose: the role labels doctor --sidecar reads', [['signer', sgS], ['firewall', fwS], ['bot', botS]].every(([r, s]) => s.includes(`${ROLE_LABEL}: ${r}`)));
check('compose: healthchecks for the signer and the firewall', /signer-rpc", "--health"/.test(sgS) && /"doctor", "--health", "--probe", "http:\/\/127.0.0.1:8545\/health"/.test(fwS) && /condition: service_healthy/.test(fwS) && /condition: service_healthy/.test(botS));
check('compose: firewall and signer hardened (the shared anchors)', /<<: \[\*hardening, \*limits\]/.test(sgS) && /<<: \[\*hardening, \*limits\]/.test(fwS) && /read_only: true/.test(compose) && /cap_drop: \[ALL\]/.test(compose));
check('compose: no published port (nothing of the sidecar faces the host network)', !/^\s+ports:/m.test(compose));
check('compose: no image claimed as published; it is built here', /No Leeway image is published yet/.test(compose) && /\$\{LEEWAY_IMAGE:-leeway-mcp:local\}/.test(compose));
const envEx = (f) => fs.readFileSync(path.join(ROOT, 'deploy/sidecar', f), 'utf8');
check('env examples: the firewall forwards to the signer with the signer token; the bot gets the bot token only', /^LEEWAY_PROXY_UPSTREAM=http:\/\/signer:8546\/__SIGNER_TOKEN__$/m.test(envEx('firewall.env.example')) && /^LEEWAY_SIGNER_RPC_TOKEN=__SIGNER_TOKEN__$/m.test(envEx('signer.env.example')) && /^FIREWALL_RPC_TOKEN=__BOT_TOKEN__$/m.test(envEx('bot.env.example')) && !/SIGNER_TOKEN|KEY=/.test(envEx('bot.env.example')));
check('env examples: testnet only, approvals over the limit only', /^LEEWAY_EXECUTION_CHAINS=base-sepolia$/m.test(envEx('firewall.env.example')) && /^LEEWAY_EXECUTION_CHAINS=base-sepolia$/m.test(envEx('signer.env.example')) && /^LEEWAY_REQUIRE_APPROVAL=false$/m.test(envEx('firewall.env.example')));
const guide = fs.readFileSync(path.join(ROOT, 'docs/SIDECAR.md'), 'utf8');
for (const cmd of ['./init.sh', 'docker compose run --rm signer init-wallet', 'docker compose up -d', 'doctor --sidecar', 'docker compose run --rm leeway stop', 'FIREWALL_RPC_URL=http://firewall:8545']) check(`the guide shows: ${cmd}`, guide.includes(cmd));
check('README links the guide once', (fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').match(/\]\(docs\/SIDECAR\.md\)/g) ?? []).length === 1);
const C = await import('../src/configfile.js');
check('the signer settings are known and environment only', ['UPSTREAM', 'TOKEN', 'HOST', 'PORT', 'CHAIN'].every((k) => C.KNOWN_KEYS.has(`LEEWAY_SIGNER_RPC_${k}`) && Object.hasOwn(C.ENV_ONLY, `LEEWAY_SIGNER_RPC_${k}`)));

/* ---------------- the offline end-to-end demo ---------------- */
console.log('— examples/trading-bot-sidecar (offline demo)');
const lines = [];
const { demo } = await import(pathToFileURL(path.join(ROOT, 'examples/trading-bot-sidecar/demo-offline.mjs')).href);
const code = await demo({ log: (l) => lines.push(l) });
const out = lines.join('\n');
check('demo: all its checks pass (capped through, over-limit held then approved, stop refuses, 3 broadcast, all in the ledger)', code === 0 && /all checks passed/.test(out), out.split('\n').filter((l) => /✕|Error/.test(l)).join(' | ') || out.slice(-800));
check('demo: the over-limit trade was held for the per-transaction limit', /held for the owner: above per-transaction limit of \$5/.test(out));
check('demo: the trade after the stop was refused as stopped', /REFUSED: .*spending is stopped/.test(out));

fs.rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall sidecar checks passed');
process.exit(failed ? 1 : 0);
