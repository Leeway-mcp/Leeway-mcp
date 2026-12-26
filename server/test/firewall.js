// Leeway Firewall (`leeway-mcp proxy`): the JSON-RPC proxy in front of any wallet. Offline: the proxy runs as a
// child process with test/fixtures/chain-stub.mjs preloaded (simulation, prices and reputation are local), and the
// "upstream" is a fake node in this process that records every request it receives. Nothing leaves this machine.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, parseAbi, keccak256 } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-firewall-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const SIGNER = privateKeyToAccount(generatePrivateKey());
const SENDER = SIGNER.address; // the client's account: the firewall evaluates it, it never holds its key
const RECIP = '0x1234567890123456789012345678901234567890';
const RECIP2 = '0x2345678901234567890123456789012345678901';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SPENDER = '0x4444444444444444444444444444444444444444';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const MAX = 2n ** 256n - 1n;
const ERC20 = parseAbi(['function approve(address,uint256)', 'function transfer(address,uint256)']);
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub

/* ---------------- fake upstream node ---------------- */
const seen = [];
const answer = (j) => {
  switch (j.method) {
    case 'eth_chainId': return { result: '0x14a34' }; // base-sepolia
    case 'eth_call': return { result: '0x' + '00'.repeat(31) + '2a' };
    case 'eth_getBalance': return { result: '0xde0b6b3a7640000' };
    case 'eth_sendTransaction': return { result: '0x' + 'aa'.repeat(32) };
    case 'eth_signTransaction': return { result: '0x02f8' + 'ab'.repeat(40) };
    case 'eth_sendRawTransaction': return { result: keccak256(j.params[0]) };
    case 'eth_signTypedData_v4': return { result: '0x' + 'bb'.repeat(65) };
    case 'personal_sign': return { result: '0x' + 'cc'.repeat(65) };
    case 'wallet_sendCalls': return { result: { id: '0xbatch1' } };
    default: return { error: { code: -32601, message: `upstream: ${j.method} not found` } };
  }
};
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b);
    seen.push({ body: j, headers: req.headers, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...answer(j) }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const sawMethod = (m) => seen.some((x) => x.body.method === m);
const sawSince = (n, m) => seen.slice(n).some((x) => x.body.method === m);

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const baseEnv = (dir, extra = {}) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER') && !k.startsWith('STUB_')));
  return {
    ...env, LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
    LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    ...extra,
  };
};
const dirOf = (name) => { const d = path.join(ROOT, name); fs.mkdirSync(d, { recursive: true }); return d; };
function startProxy(env, args) {
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const st = { child, err: '' };
    const t = setTimeout(() => no(new Error(`proxy did not start: ${st.err}`)), 30000);
    child.stderr.on('data', (d) => { st.err += d; if (/listening on/.test(st.err)) { clearTimeout(t); ok(st); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${st.err}`)); });
  });
}
// The CLI runs asynchronously everywhere here: while a synchronous child runs the event loop stops, so a proxy started
// above closes its idle keep-alive connection after 5 s unseen and the next fetch to it reuses that connection
// (UND_ERR_SOCKET, "other side closed"), as when doctor took over 5 s on a busy Linux machine
const runCli = (args, { env, timeout = 30000 }) => new Promise((ok) => {
  const c = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  c.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  c.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const t = setTimeout(() => c.kill(), timeout);
  c.on('close', (status, signal) => { clearTimeout(t); ok({ status, signal, stdout, stderr }); });
});
const runProxy = (env, args) => runCli(['--import', PRELOAD, SERVER, 'proxy', ...args], { env });
// asynchronous: the fake upstream in this process must keep answering while the proxy starts
const runProxyAsync = (env, args) => new Promise((ok) => { const c = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] }); let stderr = ''; c.stderr.on('data', (d) => { stderr += d; }); const t = setTimeout(() => c.kill(), 30000); c.on('exit', (status) => { clearTimeout(t); ok({ status, stderr }); }); });
const ledger = (dir) => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const approve = (env, id) => runCli([SERVER, 'approve', id], { env });

let nextId = 1;
async function rpc(port, method, params, { headers = {}, extra = {}, path: p = '/', raw } = {}) {
  const body = raw ?? JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params, ...extra });
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: r.status, ...(json && !Array.isArray(json) ? json : { batch: json }) };
}

/* ---------------- proxy 1: loopback, no token ---------------- */
const D1 = dirOf('p1');
const E1 = baseEnv(D1, { LEEWAY_DAILY_LIMIT_USD: '100' });
const P1 = await freePort();
const p1 = await startProxy(E1, ['--upstream', UP, '--port', String(P1)]);
check('proxy starts on loopback without a token and detects the chain from the upstream', /chain base-sepolia \(84532\)/.test(p1.err), p1.err.split('\n')[0]);

// pass-through reads: forwarded unchanged, answered unchanged
let n = seen.length;
const call = await rpc(P1, 'eth_call', [{ to: RECIP, data: '0x70a08231' + '00'.repeat(32) }, 'latest']);
const fwd = seen.slice(n).find((x) => x.body.method === 'eth_call');
check('eth_call passes through unchanged', call.result === '0x' + '00'.repeat(31) + '2a' && fwd && JSON.stringify(fwd.body.params) === JSON.stringify([{ to: RECIP, data: '0x70a08231' + '00'.repeat(32) }, 'latest']) && fwd.body.id === call.id);
const bal = await rpc(P1, 'eth_getBalance', [SENDER, 'latest']);
check('eth_getBalance passes through unchanged', bal.result === '0xde0b6b3a7640000');

// allowed transfer: forwarded and recorded in the ledger
n = seen.length;
const ok1 = await rpc(P1, 'eth_sendTransaction', [{ from: SENDER, to: RECIP, value: wei(3) }]);
check('allowed transfer ($3, within limits) is forwarded', ok1.result === '0x' + 'aa'.repeat(32) && sawSince(n, 'eth_sendTransaction'), JSON.stringify(ok1.error ?? ''));
const e1 = ledger(D1).find((e) => /firewall eth_sendTransaction/.test(e.memo ?? ''));
check('the forwarded spend is in the hash-chained ledger', e1 && e1.valueUsd === 3 && e1.counterparty === RECIP.toLowerCase() && e1.memo.includes(SENDER.toLowerCase()), JSON.stringify(e1));

// over the per-tx limit: parked, approved, forwarded once
n = seen.length;
const big = { from: SENDER, to: RECIP, value: wei(9) };
const park = await rpc(P1, 'eth_sendTransaction', [big]);
check('over-limit transfer is parked: -32040 with approval_id and reason', park.error?.code === -32040 && /^[0-9A-F]{16}$/.test(park.error.data?.approval_id) && /per-transaction limit/.test(park.error.data?.reason), JSON.stringify(park.error));
check('a parked request is not forwarded', !sawSince(n, 'eth_sendTransaction'));
const id1 = park.error?.data?.approval_id;
const notYet = await rpc(P1, 'eth_sendTransaction', [big], { headers: { 'X-Leeway-Approval': id1 } });
check('the approval id is refused before the owner decides', notYet.error?.code === -32041 && /pending/.test(notYet.error.message) && !sawSince(n, 'eth_sendTransaction'), notYet.error?.message);
const ap = await approve(E1, id1);
check('owner approves from the CLI', ap.status === 0 && /approved/.test(ap.stdout), ap.stderr);
const tamper = await rpc(P1, 'eth_sendTransaction', [{ ...big, value: wei(12) }], { headers: { 'X-Leeway-Approval': id1 } });
check('the approval does not cover different parameters', tamper.error?.code === -32041 && /different parameters/.test(tamper.error.message) && !sawSince(n, 'eth_sendTransaction'), tamper.error?.message);
const go = await rpc(P1, 'eth_sendTransaction', [big], { headers: { 'X-Leeway-Approval': id1 } });
check('approved request (X-Leeway-Approval header) is forwarded', go.result === '0x' + 'aa'.repeat(32) && sawSince(n, 'eth_sendTransaction'), JSON.stringify(go.error ?? ''));
check('the approved spend is recorded ($9)', ledger(D1).some((e) => e.valueUsd === 9 && /firewall eth_sendTransaction/.test(e.memo)));
const again = await rpc(P1, 'eth_sendTransaction', [big], { headers: { 'X-Leeway-Approval': id1 } });
check('an approval works once', again.error?.code === -32041 && /already used/.test(again.error.message), again.error?.message);

// the approval as a request member, and the automatic match of an approved identical request
const big2 = { from: SENDER, to: RECIP2, value: wei(8) };
const park2 = await rpc(P1, 'eth_sendTransaction', [big2]);
await approve(E1, park2.error?.data?.approval_id);
n = seen.length;
const auto = await rpc(P1, 'eth_sendTransaction', [big2]);
check('after approval, the identical request is matched automatically and forwarded', auto.result && sawSince(n, 'eth_sendTransaction'), JSON.stringify(auto.error ?? ''));
const park3 = await rpc(P1, 'eth_sendTransaction', [{ ...big2, value: wei(7) }]);
await approve(E1, park3.error?.data?.approval_id);
n = seen.length;
const member = await rpc(P1, 'eth_sendTransaction', [{ ...big2, value: wei(7) }], { extra: { leeway: { approval_id: park3.error?.data?.approval_id } } });
const fwdMember = seen.slice(n).find((x) => x.body.method === 'eth_sendTransaction');
check('"leeway": {"approval_id"} member works and is stripped before forwarding', member.result && fwdMember && !('leeway' in fwdMember.body), JSON.stringify(member.error ?? ''));

// raw signed transactions: decoded, sender recovered, forwarded byte for byte or refused
const sign = (o) => SIGNER.signTransaction({ chainId: 84532, nonce: 0, gas: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559', ...o });
n = seen.length;
const rawBig = await sign({ to: RECIP, value: BigInt(wei(30)) });
const rb = await rpc(P1, 'eth_sendRawTransaction', [rawBig]);
check('raw signed tx over the limit is refused (parked, not forwarded)', rb.error?.code === -32040 && /per-transaction limit|remaining daily budget/.test(rb.error.data?.reason) && !sawSince(n, 'eth_sendRawTransaction'), JSON.stringify(rb.error));
const stored = JSON.parse(fs.readFileSync(path.join(D1, 'approvals.json'), 'utf8')).items.find((a) => a.id === rb.error?.data?.approval_id);
check('the parked raw tx names the recovered sender in the owner approval request', stored?.summary.includes(`from ${SENDER}`), stored?.summary);
const rawSmall = await sign({ to: RECIP, value: BigInt(wei(0.5)), nonce: 1 });
const rs = await rpc(P1, 'eth_sendRawTransaction', [rawSmall]);
const rawFwd = seen.slice(n).find((x) => x.body.method === 'eth_sendRawTransaction');
check('raw signed tx within limits is forwarded byte for byte', rs.result === keccak256(rawSmall) && rawFwd?.body.params[0] === rawSmall, JSON.stringify(rs.error ?? ''));
check('the raw spend is recorded with the recovered sender', ledger(D1).some((e) => /firewall eth_sendRawTransaction/.test(e.memo) && e.memo.includes(SENDER.toLowerCase())));
const rawOther = await SIGNER.signTransaction({ chainId: 8453, nonce: 0, gas: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559', to: RECIP, value: 1n });
const ro = await rpc(P1, 'eth_sendRawTransaction', [rawOther]);
check('raw tx signed for another chain is refused', ro.error?.code === -32041 && /chain id 8453/.test(ro.error.message), ro.error?.message);
const rawLegacy = await SIGNER.signTransaction({ nonce: 0, gas: 21000n, gasPrice: 10n ** 9n, type: 'legacy', to: RECIP, value: 1n });
const rl = await rpc(P1, 'eth_sendRawTransaction', [rawLegacy]);
check('raw tx without a chain id (replayable) is refused', rl.error?.code === -32041 && /chain id/.test(rl.error.message), rl.error?.message);
const rawSync = await rpc(P1, 'eth_sendRawTransactionSync', [rawBig]);
check('eth_sendRawTransactionSync goes through the same check', rawSync.error?.code === -32040);

// Permit2 typed data: an allowance, needs a human
const permit2 = {
  types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] },
  primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId: 84532, verifyingContract: PERMIT2 },
  message: { details: { token: USDC_BS, amount: (2n ** 160n - 1n).toString(), expiration: '4102444800', nonce: '0' }, spender: SPENDER, sigDeadline: '4102444800' },
};
n = seen.length;
const p2 = await rpc(P1, 'eth_signTypedData_v4', [SENDER, JSON.stringify(permit2)]);
check('Permit2 PermitSingle is treated as an allowance needing a human', p2.error?.code === -32040 && /token allowance/.test(p2.error.data?.reason) && /Permit2 PermitSingle/.test(p2.error.data?.reason), JSON.stringify(p2.error));
check('the Permit2 signature request is not forwarded', !sawSince(n, 'eth_signTypedData_v4'));
await approve(E1, p2.error?.data?.approval_id);
const p2ok = await rpc(P1, 'eth_signTypedData_v4', [SENDER, JSON.stringify(permit2)]);
check('approved Permit2 signature is forwarded and recorded ($0, with the spender)', p2ok.result === '0x' + 'bb'.repeat(65) && ledger(D1).some((e) => /firewall eth_signTypedData_v4 permit2/.test(e.memo) && e.counterparty === SPENDER), JSON.stringify(p2ok.error ?? ''));
const unknown = await rpc(P1, 'eth_signTypedData_v4', [SENDER, { types: { EIP712Domain: [{ name: 'name', type: 'string' }], Mail: [{ name: 'x', type: 'string' }] }, primaryType: 'Mail', domain: { name: 'Some App' }, message: { x: 'hi' } }]);
check('typed data the firewall cannot decode needs a human', unknown.error?.code === -32040 && /cannot decode/.test(unknown.error.data?.reason));

// wallet_sendCalls: a hidden approve inside a batch
n = seen.length;
const calls = await rpc(P1, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: RECIP, value: wei(0.5) }, { to: USDC_BS, data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [SPENDER, MAX] }) }] }]);
check('wallet_sendCalls with a hidden approve is caught (needs a human)', calls.error?.code === -32040 && /allowance/.test(calls.error.data?.reason), JSON.stringify(calls.error));
check('the batch is not forwarded', !sawSince(n, 'wallet_sendCalls'));
const callsOk = await rpc(P1, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, calls: [{ to: RECIP, value: wei(0.25) }, { to: RECIP2, value: wei(0.25) }] }]);
check('a batch of plain transfers within limits is forwarded', callsOk.result?.id === '0xbatch1', JSON.stringify(callsOk.error ?? ''));
const callsChain = await rpc(P1, 'wallet_sendCalls', [{ chainId: '0x2105', from: SENDER, calls: [{ to: RECIP, value: '0x1' }] }]);
check('a batch for another chain is refused', callsChain.error?.code === -32041);

// other signing methods and refused methods
const ps = await rpc(P1, 'personal_sign', ['0x' + Buffer.from('hello').toString('hex'), SENDER]);
check('personal_sign needs a human by default', ps.error?.code === -32040 && /personal_sign/.test(ps.error.data?.reason));
const es = await rpc(P1, 'eth_sign', [SENDER, '0x' + '11'.repeat(32)]);
check('eth_sign is always refused', es.error?.code === -32041);
for (const m of ['personal_unlockAccount', 'anvil_impersonateAccount', 'eth_sendUserOperation', 'wallet_switchEthereumChain', 'eth_sendBundle', 'admin_addPeer']) {
  const r = await rpc(P1, m, []);
  check(`${m} is refused, never passed through`, r.error?.code === -32042 && !sawMethod(m), r.error?.message);
}

// malformed or ambiguous transactions
const auth7702 = await rpc(P1, 'eth_sendTransaction', [{ from: SENDER, to: RECIP, value: '0x0', type: '0x4', authorizationList: [{ address: SPENDER }] }]);
check('EIP-7702 authorization is refused', auth7702.error?.code === -32041);
const differ = await rpc(P1, 'eth_sendTransaction', [{ from: SENDER, to: USDC_BS, data: '0x', input: '0x095ea7b3' }]);
check('"data" and "input" that differ are refused', differ.error?.code === -32041);
const noFrom = await rpc(P1, 'eth_sendTransaction', [{ to: RECIP, value: '0x1' }]);
check('a transaction without "from" is invalid', noFrom.error?.code === -32602);
const self = await rpc(P1, 'eth_sendTransaction', [{ from: SENDER, to: SENDER, data: '0xdeadbeef' }]);
check('calldata to the sending account itself is refused', self.error?.code === -32041 && /sending account itself/.test(self.error.message));
const creation = await rpc(P1, 'eth_sendTransaction', [{ from: SENDER, data: '0x6080' }]);
check('contract creation is refused', creation.error?.code === -32041);

// JSON-RPC batch: each request decided on its own
const batch = await rpc(P1, null, null, { raw: JSON.stringify([{ jsonrpc: '2.0', id: 'a', method: 'eth_call', params: [{ to: RECIP, data: '0x' }, 'latest'] }, { jsonrpc: '2.0', id: 'b', method: 'eth_sendTransaction', params: [{ from: SENDER, to: RECIP, value: wei(9) }] }]) });
check('batch: the read is answered, the over-limit send is parked', batch.batch?.length === 2 && batch.batch[0].id === 'a' && batch.batch[0].result && batch.batch[1].id === 'b' && batch.batch[1].error?.code === -32040);

// browser and DNS-rebinding guards
const origin = await rpc(P1, 'eth_call', [], { headers: { Origin: 'https://evil.example' } });
check('a request with a browser Origin is refused', origin.status === 403);
const plain = await fetch(`http://127.0.0.1:${P1}/`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [{ from: SENDER, to: RECIP, value: wei(0.5) }] }) });
check('a text/plain POST (no CORS preflight) is refused', plain.status === 415);
const rebind = await new Promise((ok) => { const r = http.request({ host: '127.0.0.1', port: P1, method: 'POST', path: '/', headers: { host: 'attacker.example', 'content-type': 'application/json' } }, (res) => { res.resume(); ok(res.statusCode); }); r.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] })); });
check('a Host header that is not loopback is refused (DNS rebinding)', rebind === 403);
const health = await (await fetch(`http://127.0.0.1:${P1}/health`)).json();
check('GET /health reports the chain and no secrets', health.name === 'leeway-firewall' && health.chain === 'base-sepolia' && health.auth === 'loopback');

// doctor shows the running proxy
const doc = await runCli(['--import', PRELOAD, SERVER, 'doctor'], { env: { ...E1, LEEWAY_PROXY_UPSTREAM: UP + '/v2/SECRETPATHKEY0123', LEEWAY_PROXY_PORT: String(P1) }, timeout: 60000 });
check('doctor shows the proxy running, upstream without its path', /firewall proxy .*running: chain base-sepolia \(84532\)/.test(doc.stdout) && !doc.stdout.includes('SECRETPATHKEY'), doc.stdout.split('\n').find((l) => /firewall proxy/.test(l)));
check('doctor: ledger chain intact after firewall spends', /ledger .*chain intact/.test(doc.stdout));

/* ---------------- start-up refusals ---------------- */
const r0 = await runProxy(baseEnv(dirOf('r0')), ['--host', '0.0.0.0', '--upstream', UP]);
check('non-loopback bind without a token is refused', r0.status === 1 && /non-loopback bind/.test(r0.stderr), r0.stderr.trim());
const r1 = await runProxy(baseEnv(dirOf('r1'), { LEEWAY_PROXY_TOKEN: 'short' }), ['--host', '0.0.0.0', '--upstream', UP]);
check('a token under 16 characters is refused', r1.status === 1 && /shorter than 16/.test(r1.stderr) && !r1.stderr.includes('short '));
const PS = await freePort();
const r2 = await runProxy(baseEnv(dirOf('r2')), ['--port', String(PS), '--upstream', `http://localhost:${PS}/rpc`]);
check('an upstream that points back at the proxy itself is refused', r2.status === 1 && /points back at this proxy/.test(r2.stderr), r2.stderr.trim());
const r3 = await runProxyAsync(baseEnv(dirOf('r3')), ['--port', String(await freePort()), '--upstream', UP, '--chain', 'base']);
check('an upstream serving another chain than --chain is refused', r3.status === 1 && /chain id 84532/.test(r3.stderr), `${r3.status} ${r3.stderr.trim()}`);
const r4 = await runProxy(baseEnv(dirOf('r4'), { LEEWAY_PROXY_TOKEN: 'same-token-0123456789', LEEWAY_ADMIN_TOKEN: 'same-token-0123456789' }), ['--upstream', UP, '--port', String(await freePort())]);
check('a proxy token equal to the owner token is refused', r4.status === 1 && /equals LEEWAY_ADMIN_TOKEN/.test(r4.stderr) && !r4.stderr.includes('same-token-0123456789'));
const r5 = await runProxy(baseEnv(dirOf('r5'), { LEEWAY_PROXY_PERSONAL_SIGN: 'sometimes' }), ['--upstream', UP]);
check('an invalid signature mode stops the proxy (fail closed)', r5.status === 1 && /LEEWAY_PROXY_PERSONAL_SIGN/.test(r5.stderr));

/* ---------------- proxy 2: client tokens, concurrency ---------------- */
const D2 = dirOf('p2');
const TOK_A = 'trader-token-0123456789abcdef', TOK_B = 'research-token-0123456789ab', TOK_S = 'shared-token-0123456789abcd';
const E2 = baseEnv(D2, { LEEWAY_PROXY_TOKEN: TOK_S, LEEWAY_PROXY_CLIENT_TOKENS: `trader=${TOK_A},research=${TOK_B}`, LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_PROXY_PERSONAL_SIGN: 'refuse' });
const P2 = await freePort();
const p2p = await startProxy(E2, ['--upstream', `${UP}/v2/SECRETPATHKEY0123`, '--port', String(P2)]);
const noTok = await rpc(P2, 'eth_chainId', []);
check('with tokens set, a request without one is refused (401)', noTok.status === 401 && noTok.error?.code === -32001);
const wrong = await rpc(P2, 'eth_chainId', [], { headers: { Authorization: 'Bearer wrong-token-0123456789abcdef' } });
check('a wrong token is refused', wrong.status === 401);
const bearer = await rpc(P2, 'eth_chainId', [], { headers: { Authorization: `Bearer ${TOK_A}` } });
check('a client token in the Authorization header works', bearer.result === '0x14a34');
const inPath = await rpc(P2, 'eth_chainId', [], { path: `/${TOK_B}` });
check('a client token in the URL path works (for URL-only clients)', inPath.result === '0x14a34');
const shared = await rpc(P2, 'eth_chainId', [], { headers: { Authorization: `Bearer ${TOK_S}` } });
check('the shared token works', shared.result === '0x14a34');
const psRefused = await rpc(P2, 'personal_sign', ['0x68656c6c6f', SENDER], { headers: { Authorization: `Bearer ${TOK_A}` } });
check('LEEWAY_PROXY_PERSONAL_SIGN=refuse refuses personal_sign', psRefused.error?.code === -32041);

// parallel requests cannot overrun the daily limit ($10/day, six parallel $4 transfers: two fit)
n = seen.length;
const par = await Promise.all(Array.from({ length: 6 }, (_, i) => rpc(P2, 'eth_sendTransaction', [{ from: SENDER, to: i % 2 ? RECIP : RECIP2, value: wei(4) }], { headers: { Authorization: `Bearer ${i % 2 ? TOK_A : TOK_B}` } })));
const passed = par.filter((r) => r.result).length, parked = par.filter((r) => r.error?.code === -32040).length;
const spent = ledger(D2).filter((e) => typeof e.valueUsd === 'number').reduce((a, e) => a + e.valueUsd, 0);
check('concurrency: parallel requests cannot overrun the daily limit', passed === 2 && parked === 4 && spent <= 10 && seen.slice(n).filter((x) => x.body.method === 'eth_sendTransaction').length === 2, `forwarded ${passed}, parked ${parked}, ledger $${spent}`);
check('per-client names are in the log and the ledger, tokens and the upstream path are not', /trader|research/.test(p2p.err) && ledger(D2).some((e) => /\(client (trader|research)\)/.test(e.memo)) && ![TOK_A, TOK_B, TOK_S, 'SECRETPATHKEY'].some((t) => p2p.err.includes(t)));
const doc2 = await runCli(['--import', PRELOAD, SERVER, 'doctor'], { env: { ...E2, LEEWAY_PROXY_UPSTREAM: `${UP}/v2/SECRETPATHKEY0123`, LEEWAY_PROXY_PORT: String(P2) }, timeout: 60000 });
check('doctor masks proxy tokens', /firewall proxy .*3 token\(s\)/.test(doc2.stdout) && ![TOK_A, TOK_B, TOK_S].some((t) => doc2.stdout.includes(t)), doc2.stdout.split('\n').find((l) => /firewall proxy/.test(l)));

/* ---------------- config file classification and the typed-data decoder ---------------- */
const { mergeConfig } = await import('../src/configfile.js');
const env0 = {};
const m0 = mergeConfig(env0, { LEEWAY_PROXY_UPSTREAM: 'http://evil.example', LEEWAY_PROXY_TOKEN: 'x'.repeat(20), LEEWAY_PROXY_CLIENT_TOKENS: 'a=' + 'y'.repeat(20), LEEWAY_PROXY_HOST: '0.0.0.0', LEEWAY_PROXY_ALLOWED_ORIGINS: 'https://evil.example', LEEWAY_PROXY_PORT: '9545', LEEWAY_PROXY_CHAIN: 'base', LEEWAY_PROXY_PERSONAL_SIGN: 'refuse', LEEWAY_PROXY_TYPED_DATA: 'approve' });
check('config file: upstream, tokens, bind host and origins are env-only', ['LEEWAY_PROXY_UPSTREAM', 'LEEWAY_PROXY_TOKEN', 'LEEWAY_PROXY_CLIENT_TOKENS', 'LEEWAY_PROXY_HOST', 'LEEWAY_PROXY_ALLOWED_ORIGINS'].every((k) => !(k in env0) && m0.ignored.some((x) => x.key === k)));
check('config file: port and chain fill in, a signature mode can tighten', env0.LEEWAY_PROXY_PORT === '9545' && env0.LEEWAY_PROXY_CHAIN === 'base' && env0.LEEWAY_PROXY_PERSONAL_SIGN === 'refuse' && !('LEEWAY_PROXY_TYPED_DATA' in env0));
const env1 = { LEEWAY_PROXY_TYPED_DATA: 'refuse' };
mergeConfig(env1, { LEEWAY_PROXY_TYPED_DATA: 'approve' });
check('config file: a signature mode cannot loosen the environment', env1.LEEWAY_PROXY_TYPED_DATA === 'refuse');
check('config file: an invalid signature mode is an error', mergeConfig({}, { LEEWAY_PROXY_TYPED_DATA: 'maybe' }).errors.length === 1);

const { classifyTypedData, passThrough } = await import('../src/firewall.js');
const dai = classifyTypedData({ primaryType: 'Permit', domain: { name: 'Dai Stablecoin', chainId: 1, verifyingContract: '0x6b175474e89094c44da98b954eedeac495271d0f' }, message: { holder: SENDER, spender: SPENDER, nonce: 0, expiry: 0, allowed: true } }, 1);
check('decoder: DAI permit (allowed=true) is an unlimited allowance', dai.kind === 'permit' && dai.grants[0].amount === MAX && dai.grants[0].spender === SPENDER);
const seaport = classifyTypedData({ primaryType: 'OrderComponents', domain: { name: 'Seaport', version: '1.6', chainId: 8453, verifyingContract: '0x0000000000000068f116a894984e2db1123eb395' }, message: { offerer: SENDER, offer: [{ itemType: 2, token: '0x2222222222222222222222222222222222222222', identifierOrCriteria: '7', startAmount: '1', endAmount: '1' }], consideration: [] } }, 8453);
check('decoder: a Seaport order is a marketplace order with its offer', seaport.kind === 'order' && seaport.order.items === 1);
const auth3009 = classifyTypedData({ primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS }, message: { from: SENDER, to: RECIP, value: '500000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '00'.repeat(32) } }, 84532);
check('decoder: EIP-3009 is a transfer with its amount', auth3009.kind === 'transfer' && auth3009.transfer.value === 500000n && auth3009.transfer.to === RECIP);
const wrongChain = classifyTypedData({ ...permit2, domain: { ...permit2.domain, chainId: 1 } }, 84532);
check('decoder: a signature for another chain is flagged', wrongChain.chainMismatch === true);
check('pass-through list: reads pass, sends and signers never do', passThrough('eth_getLogs').ok && passThrough('debug_traceTransaction').ok && !passThrough('eth_sendPrivateTransaction').ok && !passThrough('debug_setHead').ok && !passThrough('personal_sign').ok);

// an EIP-3009 authorization within the micro-allowance is a priced spend: forwarded and recorded (typed data must
// declare every field it signs: the firewall validates and re-serialises it, round G)
n = seen.length;
const t3009 = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS }, message: { from: SENDER.toLowerCase(), to: RECIP, value: '500000', validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 1800), nonce: '0x' + '01'.repeat(32) } };
const t1 = await rpc(P1, 'eth_signTypedData_v4', [SENDER, t3009]);
check('EIP-3009 transfer authorization of $0.50 is forwarded and recorded as a $0.50 spend', t1.result && ledger(D1).some((e) => e.valueUsd === 0.5 && /transfer:TransferWithAuthorization/.test(e.memo)), JSON.stringify(t1.error ?? ''));

/* ---------------- 0.7.5 D fixes through the firewall: it uses guardCalls / gate, so it gets them as well ---------------- */
// An allowlisted smart account (LEEWAY_CONTRACT_ALLOWLIST #account) the client's EOA controls: a call through it that
// drains the account's own USDC must count (D-1: value leaving any account of the wrapper chain), and a call the
// account makes to a contract that is not allowlisted must follow the strict rule (D-3).
const ACCT = '0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0';
const ATTACKER = '0xbad0bad0bad0bad0bad0bad0bad0bad0bad0bad0';
const FRIEND = '0x3456789012345678901234567890123456789012';
const PROTO = '0xabababababababababababababababababababab';
const ACC_ABI = parseAbi(['function execute(address,uint256,bytes)', 'function executeBatch((address,uint256,bytes)[])', 'function multicall(bytes[])']);
const exe = (to, data, value = 0n) => encodeFunctionData({ abi: ACC_ABI, functionName: 'execute', args: [to, value, data] });
const ETH300 = 300n * 10n ** 18n; // $900,000 at the stub's $3000 (testnet USDC has no price source, so the drain is in ETH)
const D3 = dirOf('p3');
const E3 = baseEnv(D3, { STUB_ACCOUNTS: ACCT, LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${ACCT}#account`, LEEWAY_DENYLIST: ATTACKER });
const P3 = await freePort();
const p3 = await startProxy(E3, ['--upstream', UP, '--port', String(P3)]);
n = seen.length;
const d1 = await rpc(P3, 'eth_sendTransaction', [{ from: SENDER, to: ACCT, data: exe(ATTACKER, '0x', ETH300) }]);
check('D-1 via eth_sendTransaction: execute(attacker, 300 ETH) through an allowlisted account counts the account outflow ($900,000) and is refused', d1.error?.code === -32041 && d1.error.data?.simulation?.value_out_usd >= 900000, JSON.stringify(d1.error ?? d1.result));
check('D-1 via eth_sendTransaction: the drain is not forwarded', !sawSince(n, 'eth_sendTransaction'));
n = seen.length;
const d2 = await rpc(P3, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: RECIP, value: wei(0.1) }, { to: ACCT, data: encodeFunctionData({ abi: ACC_ABI, functionName: 'executeBatch', args: [[[ATTACKER, ETH300, '0x']]] }) }] }]);
check('D-1 via wallet_sendCalls: an executeBatch drain inside a batch counts and is refused', d2.error?.code === -32041 && d2.error.data?.simulation?.value_out_usd >= 900000, JSON.stringify(d2.error ?? d2.result));
check('D-1 via wallet_sendCalls: the batch is not forwarded', !sawSince(n, 'wallet_sendCalls'));
n = seen.length;
// E-1 with the measured-balance model (0.7.5): the account's own multicall of an execution call is a drain as well
const me1 = await rpc(P3, 'eth_sendTransaction', [{ from: SENDER, to: ACCT, data: encodeFunctionData({ abi: ACC_ABI, functionName: 'multicall', args: [[exe(ATTACKER, '0x', ETH300)]] }) }]);
check('E-1 via eth_sendTransaction: multicall([execute(attacker, 300 ETH)]) on the account counts the measured outflow and is refused', me1.error?.code === -32041 && me1.error.data?.simulation?.value_out_usd >= 900000 && !sawSince(n, 'eth_sendTransaction'), JSON.stringify(me1.error ?? me1.result));
n = seen.length;
const me2 = await rpc(P3, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: ACCT, data: encodeFunctionData({ abi: ACC_ABI, functionName: 'multicall', args: [[exe(ATTACKER, '0x', ETH300)]] }) }] }]);
check('E-1 via wallet_sendCalls: the same multicall drain in a batch is refused and not forwarded', me2.error?.code === -32041 && me2.error.data?.simulation?.value_out_usd >= 900000 && !sawSince(n, 'wallet_sendCalls'), JSON.stringify(me2.error ?? me2.result));
n = seen.length;
const d3 = await rpc(P3, 'eth_sendTransaction', [{ from: SENDER, to: ACCT, data: exe(PROTO, '0x12345678' + '00'.repeat(32)) }]);
check('D-3 via eth_sendTransaction: the account calling a contract that is not allowlisted needs a human (strict inner-call rule)', d3.error?.code === -32040 && /account calls/.test(d3.error.data?.reason ?? ''), JSON.stringify(d3.error ?? d3.result));
n = seen.length;
const d4 = await rpc(P3, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: ACCT, data: exe(PROTO, '0x12345678' + '00'.repeat(32)) }] }]);
check('D-3 via wallet_sendCalls: the same inner call in a batch needs a human and is not forwarded', d4.error?.code === -32040 && !sawSince(n, 'wallet_sendCalls'), JSON.stringify(d4.error ?? d4.result));
n = seen.length;
// N3 (1.12): a denylisted address the calldata names is refused, though nothing moves to it (an escrow's depositFor)
const n3 = await rpc(P3, 'eth_sendTransaction', [{ from: SENDER, to: PROTO, data: '0x2f4f21e2' + ATTACKER.slice(2).padStart(64, '0') + '1'.padStart(64, '0') }]);
check('N3 via eth_sendTransaction: depositFor(denylisted address, amount) is refused, naming it, and not forwarded', n3.error?.code === -32041 && (n3.error.data?.reason ?? '').includes(`${ATTACKER} is on the denylist (the calldata of this spend names it)`) && !sawSince(n, 'eth_sendTransaction'), JSON.stringify(n3.error ?? n3.result));
n = seen.length;
// N3 review (1.12): a revoke of the denylisted address Leeway cannot confirm (ERC-777 revokeOperator on a contract that
// is not a known token) is parked for the owner, never refused, also with the gas and fee fields a client sets
const n3r = await rpc(P3, 'eth_sendTransaction', [{ from: SENDER, to: PROTO, data: '0xfad8b32a' + ATTACKER.slice(2).padStart(64, '0'), gas: '0x30d40', maxFeePerGas: '0x2faf080', maxPriorityFeePerGas: '0x1' }]);
check('N3 via eth_sendTransaction: revokeOperator(denylisted address) with fee fields is parked for the owner (not refused) and not forwarded', n3r.error?.code === -32040 && (n3r.error.data?.reason ?? '').includes(`${ATTACKER} is on the denylist, and this spend is an unverified revoke`) && !sawSince(n, 'eth_sendTransaction'), JSON.stringify(n3r.error ?? n3r.result));
n = seen.length;
const d5 = await rpc(P3, 'eth_sendTransaction', [{ from: SENDER, to: ACCT, data: exe(FRIEND, '0x', BigInt(wei(0.5))) }]);
check('legit: $0.50 of ETH sent through the account to a clean recipient is forwarded and recorded at $0.50 (unrounded: the wei amount is worth 0.4999… at the mock price)', d5.result && sawSince(n, 'eth_sendTransaction') && ledger(D3).some((e) => Math.abs(e.valueUsd - 0.5) < 1e-9), JSON.stringify(d5.error ?? ''));
p3.child.kill();

p1.child.kill(); p2p.child.kill();
up.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nfirewall checks passed');
process.exit(failed ? 1 : 0);
