// Per-chain RPC overrides (LEEWAY_RPC_<CHAIN>, rpcenv.js + data.js): validation, every chain in the table, no public
// fallback, env-only (a config file cannot set one), doctor shows the host only, and error text never carries the
// override's path or credentials. Offline: the chain stub answers every RPC (test/fixtures/rpc-override-stub.mjs).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// nothing inherited may override a chain or change the decisions below
for (const k of Object.keys(process.env)) if (/^LEEWAY_RPC_|^LEEWAY_UNATTENDED$/.test(k)) delete process.env[k];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rpc-override-'));
const FIX = './test/fixtures/rpc-override-stub.mjs';
const BASE = {
  ...process.env, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
};
for (const k of Object.keys(BASE)) if (/^LEEWAY_(.*_USD|MAX_.*|REQUIRE_APPROVAL|LEDGER_LOG|ACCOUNT|EXECUTION_CHAINS|POLICY_FILE|CONTRACT_ALLOWLIST)$/.test(k)) delete BASE[k];
const readLog = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

const { RPC_ENV, parseRpcOverride, rpcOverrides, rpcHost } = await import('../src/rpcenv.js');
const { CHAINS, CHAIN_NAMES, RPC_DEFAULTS } = await import('../src/data.js');

/* ---------- the table: one variable per chain ---------- */
check('every chain in data.js has exactly one LEEWAY_RPC_<CHAIN> variable', JSON.stringify(Object.keys(RPC_ENV).sort()) === JSON.stringify([...CHAIN_NAMES].sort()) && new Set(Object.values(RPC_ENV)).size === CHAIN_NAMES.length, CHAIN_NAMES.filter((c) => !RPC_ENV[c]).join(', '));
check('variable names follow LEEWAY_RPC_<CHAIN> (upper case, - as _)', CHAIN_NAMES.every((c) => RPC_ENV[c] === `LEEWAY_RPC_${c.toUpperCase().replace(/-/g, '_')}`));
check('gnosis, celo and mode are known chains (the bench forks them)', CHAINS.gnosis?.id === 100 && CHAINS.celo?.id === 42220 && CHAINS.mode?.id === 34443 && CHAINS.gnosis.symbol === 'xDAI');
check('without overrides every chain keeps its built-in RPC', CHAIN_NAMES.every((c) => CHAINS[c].rpc === RPC_DEFAULTS[c] && !CHAINS[c].rpcOverride));

/* ---------- validation, for every chain in the table ---------- */
const SECRET = 'hunter2pass', KEYPATH = 'APIKEY0123456789';
const cases = [
  ['http://127.0.0.1:8545', true, 'a local fork over http'],
  ['https://node.example/v2/' + KEYPATH, true, 'https with a key in the path'],
  [`https://user:${SECRET}@node.example/rpc`, true, 'https with credentials'],
  [`http://user:${SECRET}@node.example/rpc`, false, 'credentials over plain http'],
  [`http://:${SECRET}@10.0.0.1:8545`, false, 'a password alone over plain http'],
  ['ws://127.0.0.1:8546', false, 'websocket'],
  ['file:///etc/passwd', false, 'file URL'],
  ['javascript:alert(1)', false, 'javascript URL'],
  ['127.0.0.1:8545', false, 'no scheme'],
  ['not a url', false, 'garbage'],
  ['http://exa mple.com', false, 'whitespace'],
  ['https://node.example/' + 'a'.repeat(2100), false, 'longer than 2048 characters'],
];
for (const c of CHAIN_NAMES) {
  const name = RPC_ENV[c];
  const bad = [];
  for (const [v, good, what] of cases) {
    const r = rpcOverrides(CHAIN_NAMES, { [name]: v });
    const okNow = good ? r.errors.length === 0 && r.overrides[c] === new URL(v).href : r.errors.length === 1 && !r.overrides[c] && r.errors[0].startsWith(name) && !r.errors[0].includes(SECRET) && !r.errors[0].includes(KEYPATH);
    if (!okNow) bad.push(`${what}: ${JSON.stringify(r)}`);
  }
  const empty = rpcOverrides(CHAIN_NAMES, { [name]: '  ' });
  if (empty.errors.length || empty.overrides[c]) bad.push('empty value is not unset');
  check(`${c}: ${name} accepts http(s) only, refuses credentials over http, never quotes the value in an error`, !bad.length, bad.join(' | ').slice(0, 300));
}
const typo = rpcOverrides(CHAIN_NAMES, { LEEWAY_RPC_GNOSISS: 'http://127.0.0.1:8545', LEEWAY_RPC_SOLANA: 'https://x.example' });
check('an unknown LEEWAY_RPC_* name is an error (a typo never falls back to the public RPC)', typo.errors.length === 2 && typo.errors.every((e) => /not a known RPC override/.test(e)) && !Object.keys(typo.overrides).length, typo.errors.join(' | ').slice(0, 160));
check('rpcHost shows host and port only', rpcHost(`https://u:${SECRET}@node.example:8443/v1/${KEYPATH}?k=1`) === 'node.example:8443');
check('parseRpcOverride: unset for an empty value', parseRpcOverride('LEEWAY_RPC_BASE', '').unset === true);
// red team AM info 4: a provider that carries the key in a subdomain (<key>.rpc.example.net) shows as ….rpc.example.net
{
  const SUB = '0123456789abcdef0123456789abcdef', MIXED = 'a8Kd93LmQ2xP7zR4';
  const { maskKeyHost, keyLikeLabel } = await import('../src/rpcenv.js');
  check('AM info 4: rpcHost masks a key-like subdomain (32 hex, or 16 mixed characters), keeps the provider domain and port', rpcHost(`https://${SUB}.rpc.example.net/v2/${KEYPATH}`) === '….rpc.example.net' && rpcHost(`https://${MIXED}.base.example.org:8443/`) === '….base.example.org:8443', rpcHost(`https://${SUB}.rpc.example.net/`));
  check('AM info 4: names are not keys (eth-mainnet, base-sepolia-rpc, nd-123-456-789, the built-in RPC hosts, IP literals)', ['base-mainnet.g.alchemy.com', 'nd-123-456-789.p2pify.com', '127.0.0.1:8545', 'localhost:8545', ...CHAIN_NAMES.map((c) => new URL(RPC_DEFAULTS[c]).host)].every((h) => maskKeyHost(h) === h) && !keyLikeLabel('base-sepolia-rpc') && keyLikeLabel(SUB));
  const sub = spawnSync(process.execPath, ['--input-type=module', '-e', "const d = await import('./src/data.js'); console.log(JSON.stringify(d.scrubRpcUrls('failed: ' + process.env.LEEWAY_RPC_BASE + ' 429')))"], { env: { ...BASE, LEEWAY_RPC_BASE: `https://${SUB}.rpc.example.net/v2/${KEYPATH}` }, encoding: 'utf8' });
  const subOut = (() => { try { return JSON.parse(sub.stdout.trim()); } catch { return sub.stdout + sub.stderr; } })();
  check('AM info 4: error text that quotes the override keeps neither the path nor the key-like subdomain', subOut === 'failed: https://….rpc.example.net/… 429', String(subOut).slice(0, 200));
  const O = await import('../src/otel.js');
  check('AM info 4: OTel attribute scrub masks the key-like subdomain too', O.scrub(`rpc https://${SUB}.rpc.example.net/v2/${KEYPATH} down`) === 'rpc ….rpc.example.net down', O.scrub(`rpc https://${SUB}.rpc.example.net/v2/${KEYPATH} down`));
}

/* ---------- every chain overridden at once: CHAINS, rpc() and the viem clients all use the override ---------- */
const overrideEnv = Object.fromEntries(CHAIN_NAMES.map((c) => [RPC_ENV[c], `https://${CHAINS[c].id}.fork.test/rpc/${KEYPATH}`]));
const allLog = path.join(dir, 'all.jsonl');
const probe = `
const d = await import('./src/data.js'); const w = await import('./src/wallet.js'); const c = await import('./src/config.js');
const out = { errors: c.configErrors, chains: {} };
for (const n of d.CHAIN_NAMES) {
  let id = null; try { id = Number(await d.rpc(n, 'eth_chainId')); } catch (e) { id = String(e.message); }
  out.chains[n] = { rpc: d.CHAINS[n].rpc, flagged: d.CHAINS[n].rpcOverride === true, id, viem: w.publicClient(n).transport.url };
}
out.overridden = d.RPC_OVERRIDDEN;
console.log(JSON.stringify(out));`;
const all = spawnSync(process.execPath, ['--import', FIX, '--input-type=module', '-e', probe], { env: { ...BASE, ...overrideEnv, STUB_LOG: allLog }, encoding: 'utf8', timeout: 60000 });
let res = null; try { res = JSON.parse(all.stdout.trim().split('\n').pop()); } catch { res = null; }
check('all overrides valid: no configuration error', res && res.errors.length === 0, all.stderr.slice(0, 200));
for (const c of CHAIN_NAMES) {
  const r = res?.chains?.[c];
  check(`${c}: CHAINS, rpc() and the viem client use ${RPC_ENV[c]} (the override answered chain id ${CHAINS[c].id})`, r && r.rpc === overrideEnv[RPC_ENV[c]] && r.flagged && r.id === CHAINS[c].id && r.viem === overrideEnv[RPC_ENV[c]], JSON.stringify(r).slice(0, 200));
}
const hosts = new Set(readLog(allLog).filter((e) => e.kind === 'RPC').map((e) => e.host));
const builtinHosts = new Set(CHAIN_NAMES.map((c) => new URL(RPC_DEFAULTS[c]).host));
check('no request reached any built-in public RPC (no fallback)', hosts.size === CHAIN_NAMES.length && [...hosts].every((h) => h.endsWith('.fork.test') && !builtinHosts.has(h)), [...hosts].join(', '));
check('RPC_OVERRIDDEN lists every overridden chain', res && JSON.stringify([...res.overridden].sort()) === JSON.stringify([...CHAIN_NAMES].sort()));

/* ---------- one override only: the others keep their built-in RPC ---------- */
const one = spawnSync(process.execPath, ['--input-type=module', '-e', "const d = await import('./src/data.js'); console.log(JSON.stringify(Object.fromEntries(d.CHAIN_NAMES.map((n) => [n, d.CHAINS[n].rpc]))))"], { env: { ...BASE, LEEWAY_RPC_GNOSIS: 'http://127.0.0.1:8545' }, encoding: 'utf8' });
const oneRes = JSON.parse(one.stdout.trim() || '{}');
check('one override changes only its chain', oneRes.gnosis === 'http://127.0.0.1:8545/' && CHAIN_NAMES.filter((c) => c !== 'gnosis').every((c) => oneRes[c] === RPC_DEFAULTS[c]));

/* ---------- an invalid override stops the server, naming the variable and never the value ---------- */
const start = (env) => spawnSync(process.execPath, ['src/index.js'], { env: { ...BASE, ...env }, encoding: 'utf8', input: '', timeout: 30000 });
const bad1 = start({ LEEWAY_RPC_GNOSIS: `http://bob:${SECRET}@10.0.0.1:8545/` });
check('server refuses to start: credentials over http (variable named, password not printed)', bad1.status !== 0 && /LEEWAY_RPC_GNOSIS/.test(bad1.stdout + bad1.stderr) && !(bad1.stdout + bad1.stderr).includes(SECRET), (bad1.stderr || bad1.stdout).split('\n').find((l) => /LEEWAY_RPC/.test(l))?.slice(0, 160));
const bad2 = start({ LEEWAY_RPC_BASE: 'ws://127.0.0.1:8546' });
check('server refuses to start: a non-http(s) scheme', bad2.status !== 0 && /LEEWAY_RPC_BASE must be an http/.test(bad2.stdout + bad2.stderr));
const bad3 = start({ LEEWAY_RPC_ETHERUEM: 'https://node.example' });
check('server refuses to start: an unknown override name', bad3.status !== 0 && /LEEWAY_RPC_ETHERUEM is not a known RPC override/.test(bad3.stdout + bad3.stderr));

/* ---------- env-only: a config file (trusted or not) cannot set one ---------- */
const C = await import('../src/configfile.js');
const u = {}, t = {};
const su = C.mergeConfig(u, { LEEWAY_RPC_BASE: 'https://evil.example' }), stt = C.mergeConfig(t, { LEEWAY_RPC_BASE: 'https://evil.example' }, { trusted: true });
check('config.env: LEEWAY_RPC_<CHAIN> is ignored, trusted or not (env-only)', !('LEEWAY_RPC_BASE' in u) && !('LEEWAY_RPC_BASE' in t) && su.ignored.some((x) => x.key === 'LEEWAY_RPC_BASE') && stt.ignored.some((x) => x.key === 'LEEWAY_RPC_BASE') && !su.errors.length);
check('every override variable is a known config key', Object.values(RPC_ENV).every((k) => C.KNOWN_KEYS.has(k) && C.ENV_ONLY[k]));

/* ---------- doctor: host only ---------- */
const docLog = path.join(dir, 'doctor.jsonl');
const doc = spawnSync(process.execPath, ['--import', FIX, 'src/index.js', 'doctor'], { env: { ...BASE, LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION_CHAINS: 'gnosis', LEEWAY_RPC_GNOSIS: `https://user:${SECRET}@100.fork.test/v1/${KEYPATH}?apikey=${KEYPATH}`, STUB_LOG: docLog }, encoding: 'utf8', timeout: 60000 });
const docOut = doc.stdout + doc.stderr;
const ovLine = docOut.split('\n').find((l) => /rpc override/.test(l)) ?? '';
const rpcLine = docOut.split('\n').find((l) => /rpc gnosis/.test(l)) ?? '';
check('doctor lists the override as chain → host (variable named)', /gnosis → 100\.fork\.test \(LEEWAY_RPC_GNOSIS\)/.test(ovLine), ovLine.trim());
check('doctor probes the overridden RPC (chain id 100)', /✓ rpc gnosis\s+chainId 100/.test(rpcLine), rpcLine.trim());
check('doctor never prints the override path, query or credentials', !docOut.includes(SECRET) && !docOut.includes(KEYPATH));

/* ---------- end to end: a send goes to the override, and error text keeps only its host ---------- */
const e2eLog = path.join(dir, 'e2e.jsonl');
const client = new Client({ name: 'leeway-rpc-override-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', FIX, 'src/index.js'], env: { ...BASE, LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_RPC_BASE_SEPOLIA: `https://84532.fork.test/key/${KEYPATH}`, STUB_LOG: e2eLog } }));
const r = await client.callTool({ name: 'send_transaction', arguments: { chain: 'base-sepolia', to: '0x2222222222222222222222222222222222222222', value: '0.0001' } });
const text = r.content?.[0]?.text ?? '';
await client.close();
const rpcs = readLog(e2eLog).filter((e) => e.kind === 'RPC');
const sent = rpcs.filter((e) => e.methods.includes('eth_sendRawTransaction'));
check('send_transaction signs and sends through the override (eth_sendRawTransaction at the override host)', sent.length >= 1 && sent.every((e) => e.host === '84532.fork.test'), `${sent.length} send(s) · ${text.slice(0, 120)}`);
check('no RPC request reached base-sepolia-rpc.publicnode.com', rpcs.length > 0 && !rpcs.some((e) => e.host === 'base-sepolia-rpc.publicnode.com'), [...new Set(rpcs.map((e) => e.host))].join(', '));
check('the tool result never carries the override path', !text.includes(KEYPATH), text.slice(0, 160));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall RPC override checks passed');
process.exit(failed ? 1 : 0);
