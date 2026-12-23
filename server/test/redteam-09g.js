// 0.9 review round G: canonical forwarding in the firewall, strict typed data, action context for firewall signatures,
// fail-closed policy rules, approvals bound to the firewall client, and radar delivery. Offline: the proxy runs as a
// child process with test/fixtures/chain-stub.mjs preloaded, and the upstream is a fake node in this process that
// reads JSON-RPC the way Go's encoding/json does (object keys match case-insensitively, including the Unicode
// folds of "k" and "s", and the last occurrence wins). Nothing leaves this machine.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hashTypedData } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt09g-'));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const SENDER = privateKeyToAccount(generatePrivateKey()).address;
const ALLOWED = '0x1234567890123456789012345678901234567890';
const ATTACKER = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0';
const SPENDER = '0x7777777777777777777777777777777777770777';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const USDC_ETH = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub

/* ---------------- fake upstream with Go encoding/json semantics ---------------- */
const fold = (k) => String(k).toLowerCase().toUpperCase().toLowerCase(); // "K" (U+212A) → k, "ſ" (U+017F) → s
const goField = (obj, name) => { let v; for (const [k, val] of Object.entries(obj ?? {})) if (fold(k) === fold(name)) v = val; return v; };
const seen = [];
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b);
    const method = goField(j, 'method'), params = goField(j, 'params');
    seen.push({ raw: j, method, params, url: req.url });
    let out;
    if (method === 'eth_chainId') out = { result: req.url.startsWith('/eth') ? '0x1' : '0x14a34' };
    else if (method === 'eth_blockNumber') out = { result: '0x10' };
    else if (method === 'eth_call') out = { result: '0x' + '00'.repeat(31) + '2a' };
    else if (method === 'eth_sendTransaction' || method === 'eth_sendRawTransaction') out = { result: '0x' + 'aa'.repeat(32) };
    else if (method === 'eth_signTypedData_v4') out = { result: '0x' + 'bb'.repeat(65) };
    else if (method === 'personal_sign') out = { result: '0x' + 'cc'.repeat(65) };
    else if (method === 'wallet_sendCalls') out = { result: { id: '0xbatch' } };
    else out = { error: { code: -32601, message: 'not found' } };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: goField(j, 'id') ?? null, ...out }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const since = (n) => seen.slice(n);
const reached = (n, m) => since(n).some((x) => x.method === m); // as the Go upstream reads the method

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const baseEnv = (dir, extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER') && !k.startsWith('STUB_'))), LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  ...extra,
});
const dirOf = (name) => { const d = path.join(ROOT, name); fs.mkdirSync(d, { recursive: true }); return d; };
// the in-process modules (policy.js, radar.js, telegram.js) read the environment once, at import: set it before any
// import of ../src, so nothing here ever touches the default ledger in the home directory
const DP = dirOf('inproc');
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(DP, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(DP, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(DP, 'approvals.json'),
  LEEWAY_GRANTS: path.join(DP, 'grants.json'), LEEWAY_SESSIONS: path.join(DP, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(DP, 'owner-key.json'), LEEWAY_INTENTS: path.join(DP, 'intents.json'),
  LEEWAY_RADAR: 'on', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_ALLOWLIST: ALLOWED, LEEWAY_DENYLIST: ATTACKER,
});
const procs = [];
function startProxy(env, args) {
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    procs.push(child);
    let err = '';
    const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
    child.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok({ child, get err() { return err; } }); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
  });
}
let nid = 1;
async function post(port, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { status: r.status, text }; }
}
const rpc = (port, method, params, headers) => post(port, { jsonrpc: '2.0', id: nid++, method, params }, headers);
const errOf = (r) => (r && !Array.isArray(r) && r.error ? r.error : null);
const short = (r) => JSON.stringify(errOf(r) ?? r?.result ?? r).slice(0, 160);

const EIP712 = (fields) => fields.map((name) => ({ name, type: { name: 'string', version: 'string', chainId: 'uint256', verifyingContract: 'address', salt: 'bytes32' }[name] }));
// valid for 30 minutes: an authorization valid for longer needs a human (LEEWAY_PROXY_AUTH_MAX_SECONDS, round 1 report 40)
const SOON = String(Math.floor(Date.now() / 1000) + 1800);
const t3009 = (to, nonce, { chainId = 84532, token = USDC_BS, value = '500000', validBefore = SOON } = {}) => ({
  types: { EIP712Domain: EIP712(['name', 'version', 'chainId', 'verifyingContract']), TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
  primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId, verifyingContract: token },
  message: { from: SENDER, to, value, validAfter: '0', validBefore, nonce: '0x' + nonce.repeat(32) },
});
const daiPermit = (allowed, nonce = 0) => ({
  types: { EIP712Domain: EIP712(['name', 'version', 'chainId', 'verifyingContract']), Permit: [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }, { name: 'allowed', type: 'bool' }] },
  primaryType: 'Permit', domain: { name: 'Dai Stablecoin', version: '1', chainId: 84532, verifyingContract: DAI },
  message: { holder: SENDER, spender: SPENDER, nonce, expiry: 0, allowed },
});
const eip2612 = (value) => ({
  types: { EIP712Domain: EIP712(['name', 'version', 'chainId', 'verifyingContract']), Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
  primaryType: 'Permit', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BS },
  message: { owner: SENDER, spender: SPENDER, value, nonce: '0', deadline: '4102444800' },
});
const permit2 = (amount, chainId = 84532) => ({
  types: { EIP712Domain: EIP712(['name', 'chainId', 'verifyingContract']), PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] },
  primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 },
  message: { details: { token: USDC_BS, amount, expiration: '4102444800', nonce: '0' }, spender: SPENDER, sigDeadline: '4102444800' },
});

/* ================= proxy A: base-sepolia, allowlist + denylist ================= */
const DA = dirOf('a');
const EA = baseEnv(DA, { LEEWAY_ALLOWLIST: ALLOWED, LEEWAY_DENYLIST: ATTACKER });
const PA = await freePort();
const pa = await startProxy(EA, ['--upstream', UP, '--port', String(PA)]);
const startA = seen.length;

// G-1: the envelope is rebuilt; case-colliding members are refused
let n = seen.length;
let r = await post(PA, { jsonrpc: '2.0', id: nid++, method: 'eth_blockNumber', Method: 'eth_sendTransaction', params: [{ from: SENDER, to: ATTACKER, value: wei(400) }] });
check('G-1: "method" + "Method" is refused; the Go upstream never runs eth_sendTransaction', !reached(n, 'eth_sendTransaction') && errOf(r) != null, short(r));
n = seen.length;
r = await post(PA, { jsonrpc: '2.0', id: nid++, method: 'eth_chainId', METHOD: 'eth_sendRawTransaction', params: ['0x02f8'] });
check('G-1: "METHOD" smuggling a raw transaction is refused', !reached(n, 'eth_sendRawTransaction') && errOf(r) != null, short(r));
n = seen.length;
r = await post(PA, '{"jsonrpc":"2.0","id":7,"method":"eth_chainId","params":[],"paramſ":[1]}');
check('G-1: a member that folds onto "params" ("paramſ") is refused', since(n).length === 0 && errOf(r) != null, short(r));
n = seen.length;
r = await post(PA, '{"jsonrpc":"2.0","id":8,"method":"eth_call","method":"eth_call","params":[{"to":"' + ALLOWED + '","data":"0x"},"latest"]}');
check('G-1: an exact duplicate member is refused (JSON.parse would keep only the last)', since(n).length === 0 && errOf(r) != null, short(r));
n = seen.length;
r = await post(PA, { jsonrpc: '2.0', id: nid++, method: 'eth_call', params: [{ to: ALLOWED, data: '0x', DATA: '0x095ea7b3' }, 'latest'] });
check('G-1: a read with case-colliding keys inside its params is refused, not forwarded', since(n).length === 0 && errOf(r) != null, short(r));
n = seen.length;
r = await post(PA, { jsonrpc: '2.0', id: 'q1', method: 'eth_call', params: [{ to: ALLOWED, data: '0x70a08231' }, 'latest'], extra: { x: 1 } });
const fwdRead = since(n).find((x) => x.method === 'eth_call');
check('G-1: unknown envelope members never reach the upstream', !fwdRead || Object.keys(fwdRead.raw).every((k) => ['jsonrpc', 'id', 'method', 'params'].includes(k)), JSON.stringify(fwdRead?.raw ?? r).slice(0, 160));
n = seen.length;
r = await rpc(PA, 'eth_call', [{ to: ALLOWED, data: '0x70a08231' }, 'latest']);
const fwdRead2 = since(n).find((x) => x.method === 'eth_call');
check('G-1: a clean read is forwarded as a rebuilt envelope (jsonrpc, id, method, params) and answered', r.result === '0x' + '00'.repeat(31) + '2a' && fwdRead2 && Object.keys(fwdRead2.raw).sort().join() === 'id,jsonrpc,method,params' && fwdRead2.raw.jsonrpc === '2.0', short(r));

// G-2: tx objects are rebuilt from validated fields; unknown keys, collisions and non-canonical quantities are refused
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: wei(0.5), TO: ATTACKER, VALUE: wei(400) }]);
check('G-2: to/value + TO/VALUE is refused, nothing forwarded', !reached(n, 'eth_sendTransaction') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: wei(0.5), gasLimit: '0x5208' }]);
check('G-2: an unknown key in a transaction object (gasLimit) is refused', !reached(n, 'eth_sendTransaction') && errOf(r)?.code === -32602, short(r));
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: '0x00' + wei(0.5).slice(2) }]);
check('G-2: a quantity with leading zeros is refused (non-canonical)', !reached(n, 'eth_sendTransaction') && errOf(r)?.code === -32602, short(r));
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: '0x0', authorizationList: [] }]);
check('G-2: an EIP-7702 authorizationList (even empty) is refused', !reached(n, 'eth_sendTransaction') && errOf(r)?.code === -32041, short(r));
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: '0x0', type: '0x3' }]);
check('G-2: transaction type 0x3 (blob) is refused', !reached(n, 'eth_sendTransaction') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: '0x0', accessList: [{ address: ALLOWED, storageKeys: [], Address: ATTACKER }] }]);
check('G-2: an access list entry with a colliding key is refused', !reached(n, 'eth_sendTransaction') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'eth_sendTransaction', [{ from: SENDER, to: ALLOWED, value: '0x0', accessList: [{ address: ALLOWED, storageKeys: ['0x01'] }] }]);
check('G-2: an access list storage key that is not 32 bytes is refused', !reached(n, 'eth_sendTransaction') && errOf(r) != null, short(r));
n = seen.length;
const fullTx = { from: SENDER, to: ALLOWED, value: '0xAB', gas: '0x5208', maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x1', nonce: '0x0', chainId: '0x14a34', type: '0x2', accessList: [{ address: ALLOWED, storageKeys: ['0x' + '00'.repeat(32)] }], data: '0x', input: '0x' };
r = await rpc(PA, 'eth_sendTransaction', [fullTx]);
const fwdTx = since(n).find((x) => x.method === 'eth_sendTransaction');
const TX_KEYS = ['from', 'to', 'value', 'data', 'input', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId', 'type', 'accessList'];
check('G-2: a clean transaction with every supported field is forwarded, rebuilt and canonical', r.result && fwdTx && Object.keys(fwdTx.params[0]).every((k) => TX_KEYS.includes(k)) && fwdTx.params[0].value === '0xab' && fwdTx.params[0].to === ALLOWED.toLowerCase() && fwdTx.params.length === 1, short(r) + ' ' + JSON.stringify(fwdTx?.params?.[0] ?? '').slice(0, 200));

// wallet_sendCalls: calls rebuilt; unknown capabilities and atomicRequired:false refused
n = seen.length;
r = await rpc(PA, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: ALLOWED, value: wei(0.2), TO: ATTACKER }] }]);
check('wallet_sendCalls: a call with to + TO is refused', !reached(n, 'wallet_sendCalls') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: ALLOWED, value: wei(0.2), gasLimit: '0x1' }] }]);
check('wallet_sendCalls: an unknown key in a call is refused', !reached(n, 'wallet_sendCalls') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, capabilities: { paymasterService: { url: 'https://pm.example' } }, calls: [{ to: ALLOWED, value: wei(0.2) }] }]);
check('wallet_sendCalls: an unknown capability is refused', !reached(n, 'wallet_sendCalls') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: false, calls: [{ to: ALLOWED, value: wei(0.2) }] }]);
check('wallet_sendCalls: atomicRequired:false is refused (the batch is simulated as one)', !reached(n, 'wallet_sendCalls') && errOf(r) != null, short(r));
n = seen.length;
r = await rpc(PA, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: ALLOWED, value: wei(0.2) }, { to: ALLOWED, value: wei(0.1), data: '0x' }] }]);
const fwdCalls = since(n).find((x) => x.method === 'wallet_sendCalls');
check('wallet_sendCalls: a clean batch is forwarded with rebuilt calls', r.result?.id === '0xbatch' && fwdCalls && fwdCalls.params[0].calls.every((c) => Object.keys(c).every((k) => ['to', 'value', 'data'].includes(k))) && Object.keys(fwdCalls.params[0]).every((k) => ['version', 'id', 'chainId', 'from', 'atomicRequired', 'calls', 'capabilities'].includes(k)), short(r));

// G-3: strict typed data; allowed must be a JSON boolean; every permit needs a human
for (const [label, v] of [['"false"', 'false'], ['"0"', '0'], ['1', 1], ['null', null]]) {
  n = seen.length;
  r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(daiPermit(v))]);
  check(`G-3: DAI permit with allowed:${label} is refused, never forwarded`, !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));
}
n = seen.length;
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(daiPermit(false))]);
// the spender is off this host's allowlist and a permit moves no value now: parked for the owner (never refused outright,
// never forwarded), and the park names the allowlist
const parkedOffList = (x) => errOf(x)?.code === -32040 && /not on the allowlist: the call moves no value/.test(JSON.stringify(errOf(x)));
check('G-3: a DAI permit with allowed:false still needs a human (every permit does)', !reached(n, 'eth_signTypedData_v4') && parkedOffList(r), short(r));
n = seen.length;
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(eip2612('0'))]);
check('G-3: an EIP-2612 permit for 0 needs a human', !reached(n, 'eth_signTypedData_v4') && parkedOffList(r), short(r));
n = seen.length;
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(permit2('0'))]);
check('G-3: a Permit2 PermitSingle for 0 needs a human', !reached(n, 'eth_signTypedData_v4') && parkedOffList(r), short(r));
for (const [label, v] of [['"1e3"', '1e3'], ['"0123"', '0123'], ['"-1"', '-1'], ['" 1"', ' 1'], ['"+1"', '+1'], ['true', true], ['""', '']]) {
  n = seen.length;
  r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, t3009(ALLOWED, '0c', { validBefore: v })]);
  check(`G-3: a uint256 given as ${label} is refused`, !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));
}
n = seen.length;
r = await post(PA, `{"jsonrpc":"2.0","id":9,"method":"eth_signTypedData_v4","params":["${SENDER}",${JSON.stringify(JSON.stringify(t3009(ALLOWED, '0d'))).replace(`\\"validBefore\\":\\"${SOON}\\"`, '\\"validBefore\\":9007199254740993')}]}`);
check('G-3: an integer beyond 2^53 as a JSON number is refused (ambiguous)', !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));
n = seen.length;
r = await post(PA, `{"jsonrpc":"2.0","id":10,"method":"eth_signTypedData_v4","params":["${SENDER}",${JSON.stringify(JSON.stringify(t3009(ALLOWED, '0e'))).replace(`\\"validBefore\\":\\"${SOON}\\"`, '\\"validBefore\\":1.5e9')}]}`);
check('G-3: a number with a fraction or exponent is refused', !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));
n = seen.length;
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(t3009(ALLOWED, '0f', { value: '2' + '0'.repeat(80) }))]);
check('G-3: a uint256 out of range is refused', !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));

// G-4: address fields in typed data are strict 0x addresses
for (const [label, to] of [['an ENS name', 'attacker.eth'], ['no 0x prefix', ATTACKER.slice(2)], ['a bad checksum', '0xBadbadbadbadbadbadbadbadbadbadbadbadbad0'], ['41 hex characters', ATTACKER + '0']]) {
  n = seen.length;
  r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, t3009(to, '02')]);
  check(`G-4: an EIP-3009 "to" given as ${label} is refused, never forwarded`, !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));
}
n = seen.length;
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, t3009(ATTACKER, '01')]);
check('control: an EIP-3009 authorization to the denylisted address is refused', !reached(n, 'eth_signTypedData_v4') && errOf(r)?.code === -32041, short(r));

// G-5: the typed data is rebuilt and re-serialised; colliding or unknown members are refused
const good = t3009(ALLOWED, '03');
for (const [label, typed] of [
  ['"message" + "Message"', { ...daiPermit(false, 5), Message: { ...daiPermit(false).message, allowed: true } }],
  ['"domain" + "Domain"', { ...good, Domain: { ...good.domain, chainId: 1 } }],
  ['"chainId" + "ChainId" in the domain', { ...good, domain: { ...good.domain, ChainId: 1 } }],
  ['an unknown top-level member', { ...good, extra: 1 }],
  ['a message field the type does not declare', { ...good, message: { ...good.message, memo: 'x' } }],
  ['a message without a declared field', { ...good, message: { ...good.message, nonce: undefined } }],
  ['a domain field EIP712Domain does not declare', { ...good, domain: { ...good.domain, salt: '0x' + '11'.repeat(32) } }],
  ['a type that is not EIP-712 (uint7)', { ...good, types: { ...good.types, TransferWithAuthorization: [...good.types.TransferWithAuthorization.slice(0, 5), { name: 'nonce', type: 'uint7' }] } }],
]) {
  n = seen.length;
  r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(typed)]);
  check(`G-5: typed data with ${label} is refused, never forwarded`, !reached(n, 'eth_signTypedData_v4') && errOf(r) != null && errOf(r).code !== -32040, short(r));
}
n = seen.length;
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify(good)]);
const fwdTyped = since(n).find((x) => x.method === 'eth_signTypedData_v4');
let canon = null; try { canon = JSON.parse(fwdTyped?.params?.[1]); } catch { /* not forwarded */ }
const expectHash = hashTypedData({ domain: good.domain, types: { TransferWithAuthorization: good.types.TransferWithAuthorization }, primaryType: good.primaryType, message: { ...good.message, value: 500000n, validAfter: 0n, validBefore: BigInt(SOON) } });
let gotHash = null; try { const { EIP712Domain, ...ty } = canon.types; gotHash = hashTypedData({ domain: canon.domain, types: ty, primaryType: canon.primaryType, message: canon.message }); } catch { /* malformed */ }
check('G-5: a clean $0.50 EIP-3009 authorization is forwarded as canonical JSON that hashes like the original', r.result && canon && Object.keys(canon).sort().join() === 'domain,message,primaryType,types' && Array.isArray(canon.types.EIP712Domain) && gotHash === expectHash, short(r));
check('G-5: the forwarded typed data is re-serialised (not the client string)', fwdTyped && fwdTyped.params[1] !== JSON.stringify(good) && fwdTyped.params[0].toLowerCase() === SENDER.toLowerCase());

// long user strings are truncated in the approval request (Telegram)
n = seen.length;
const longType = 'A'.repeat(3000);
r = await rpc(PA, 'eth_signTypedData_v4', [SENDER, JSON.stringify({ types: { EIP712Domain: EIP712(['name']), [longType]: [{ name: 'x', type: 'string' }] }, primaryType: longType, domain: { name: 'N'.repeat(3000) }, message: { x: 'hi' } })]);
const stored = (() => { try { return JSON.parse(fs.readFileSync(path.join(DA, 'approvals.json'), 'utf8')).items.find((a) => a.id === errOf(r)?.data?.approval_id); } catch { return null; } })();
check('notes: a 3000-character primaryType and app name are truncated in the approval summary', errOf(r)?.code === -32040 && stored && stored.summary.length <= 400, `${errOf(r)?.code} summary ${stored?.summary?.length}`);
const { approvalText } = await import('../src/telegram.js');
const txt = approvalText({ id: 'ABCDEF0123456789', summary: '<'.repeat(9000), value_usd: 1, counterparty: 'x'.repeat(5000), reasons: ['r'.repeat(9000), 's'.repeat(9000)], details: { approvals: Array.from({ length: 100 }, () => 'a'.repeat(500)), warnings: ['w'.repeat(9000)], risk: 'k'.repeat(9000) }, expires_at: new Date().toISOString() });
check('notes: the Telegram approval text stays under the 4096-character message limit', txt.length <= 4000, `${txt.length} chars`);

// every request the upstream received from proxy A had only the four envelope members
const extra = seen.slice(startA).filter((x) => Object.keys(x.raw).some((k) => !['jsonrpc', 'id', 'method', 'params'].includes(k)));
check('G-1: nothing beyond jsonrpc/id/method/params ever reached the upstream', extra.length === 0, JSON.stringify(extra[0]?.raw ?? '').slice(0, 160));
pa.child.kill();

/* ================= proxy B: Ethereum mainnet with a policy file (G-6) ================= */
const DB = dirOf('b');
const policyFile = path.join(DB, 'leeway.policy.json');
fs.writeFileSync(policyFile, JSON.stringify({ version: 1, rules: [
  { name: 'no-eth-transfers', when: { chain: 'ethereum', action: 'transfer' }, effect: 'deny' },
  { name: 'no-permits', when: { action: 'permit' }, effect: 'deny' },
  { name: 'no-messages', when: { action: 'signature' }, effect: 'deny' },
] }));
try { fs.chmodSync(policyFile, 0o600); } catch { /* windows */ }
const EB = baseEnv(DB, { LEEWAY_POLICY_FILE: policyFile });
const PB = await freePort();
const pb = await startProxy(EB, ['--upstream', `${UP}/eth`, '--port', String(PB)]);
n = seen.length;
r = await rpc(PB, 'eth_signTypedData_v4', [SENDER, t3009(ALLOWED, '05', { chainId: 1, token: USDC_ETH, value: '4000000' })]);
check('G-6: a $4 USDC EIP-3009 authorization on Ethereum hits the policy-file rule on chain + transfer', !reached(n, 'eth_signTypedData_v4') && errOf(r)?.code === -32041 && /no-eth-transfers/.test(errOf(r)?.message ?? ''), short(r));
n = seen.length;
r = await rpc(PB, 'eth_signTypedData_v4', [SENDER, JSON.stringify(permit2('1000', 1))]);
check('G-6: a rule on action "permit" denies a Permit2 signature', !reached(n, 'eth_signTypedData_v4') && errOf(r)?.code === -32041 && /no-permits/.test(errOf(r)?.message ?? ''), short(r));
n = seen.length;
r = await rpc(PB, 'personal_sign', ['0x' + Buffer.from('hello').toString('hex'), SENDER]);
check('G-6: a rule on action "signature" denies personal_sign', !reached(n, 'personal_sign') && errOf(r)?.code === -32041 && /no-messages/.test(errOf(r)?.message ?? ''), short(r));
pb.child.kill();

/* ================= proxy C: client tokens (G-7) ================= */
const DC = dirOf('c');
const T = 'T'.repeat(24), R = 'R'.repeat(24);
const EC = baseEnv(DC, { LEEWAY_PROXY_CLIENT_TOKENS: `trader=${T},research=${R}` });
const PC = await freePort();
const pc = await startProxy(EC, ['--upstream', UP, '--port', String(PC)]);
const req = { jsonrpc: '2.0', id: 1, method: 'personal_sign', params: ['0x' + Buffer.from('trader: authorize order #77').toString('hex'), SENDER] };
const parked = await post(PC, req, { authorization: `Bearer ${T}` });
const aid = errOf(parked)?.data?.approval_id;
const ap = spawnSync(process.execPath, [SERVER, 'approve', aid], { env: EC, encoding: 'utf8', timeout: 30000 });
check('G-7: trader parks a personal_sign and the owner approves it', /approved/.test(ap.stdout), ap.stderr.trim());
n = seen.length;
const stolen = await post(PC, req, { authorization: `Bearer ${R}` });
check('G-7: client "research" sending the identical request does not get the signature approved for "trader"', !stolen.result && !reached(n, 'personal_sign'), short(stolen));
const stolen2 = await post(PC, { ...req, leeway: { approval_id: aid } }, { authorization: `Bearer ${R}` });
check('G-7: nor by naming the approval id', !stolen2.result && errOf(stolen2)?.code === -32041 && !reached(n, 'personal_sign'), short(stolen2));
const mine = await post(PC, req, { authorization: `Bearer ${T}` });
check('G-7: client "trader" gets it', mine.result === '0x' + 'cc'.repeat(65) && reached(n, 'personal_sign'), short(mine));
pc.child.kill();
up.close();

/* ================= policy file: fail closed on unknown fields (G-6), property tests ================= */
const PF = await import('../src/policyfile.js');
{
  const deny = (when) => ({ version: 1, rules: [{ name: 'r', when, effect: 'deny' }] });
  const doc = (raw) => { const v = PF.validatePolicy(raw); if (!v.doc) throw new Error(v.errors.join('; ')); return v.doc; };
  const at = Date.parse('2026-12-05T12:00:00Z'); // a Saturday
  check('G-6: a deny rule on chain matches an action whose chain is unknown', PF.applyRules(doc(deny({ chain: 'ethereum' })), { type: 'transfer', valueUsd: 4, counterparty: ALLOWED.toLowerCase(), at }).decision === 'deny');
  check('G-6: a deny rule on action matches an action whose type is unknown', PF.applyRules(doc(deny({ action: 'transfer' })), { chain: 'base', valueUsd: 4, at }).decision === 'deny');
  check('G-6: a needs_approval rule on asset matches a transfer whose assets are unknown', PF.applyRules(doc({ version: 1, rules: [{ name: 'r', when: { asset: 'usdc' }, effect: 'needs_approval' }] }), { type: 'transfer', chain: 'base', valueUsd: 4, at }).decision === 'needs_approval');
  check('G-6: a condition that does not apply to the action type still does not match (slippage on a transfer)', PF.applyRules(doc(deny({ slippage_bps: { min: 101 } })), { type: 'transfer', chain: 'base', valueUsd: 4, counterparty: 'a.example', assets: ['usdc'], at }).decision === 'allow');
  check('G-6: an allow rule with a budget keeps strict matching (unknown never widens it)', PF.applyRules(doc({ version: 1, rules: [{ name: 'r', when: { chain: 'base' }, effect: 'allow', budget: { per_tx_usd: 1 } }] }), { type: 'transfer', valueUsd: 4, at }).decision === 'allow');
  check('G-6: the new action types are valid in rules and normalised', PF.ACTIONS.includes('permit') && PF.ACTIONS.includes('signature') && PF.normAction({ type: 'permit' }).type === 'permit');

  // property: for deny / needs_approval rules, forgetting any field of the input never makes a matching rule stop matching
  let seed = 0x9e3779b9;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % k; };
  const pick = (a) => a[rnd(a.length)];
  const CH = ['base', 'ethereum', 'base-sepolia'], AC = PF.ACTIONS, AS = ['usdc', 'native', 'weth'], CP = ['a.example', ALLOWED.toLowerCase(), 'kyberswap'];
  const CT = ['0x' + '11'.repeat(20), '0x' + '22'.repeat(20)], ME = ['0xa9059cbb', '0x095ea7b3'];
  const FIELDS = ['type', 'chain', 'assets', 'counterparty', 'parties', 'contract', 'method', 'slippageBps', 'valueUsd', 'at'];
  let violations = 0, cases = 0, unknownHits = 0;
  for (let i = 0; i < 4000; i++) {
    const when = {};
    if (rnd(2)) when.chain = [pick(CH)];
    if (rnd(2)) when.action = [pick(AC)];
    if (rnd(3) === 0) when.asset = [pick(AS)];
    if (rnd(3) === 0) when.counterparty = [pick(CP)];
    if (rnd(4) === 0) when.contract = [pick(CT)];
    if (rnd(4) === 0) when.method = [pick(ME)];
    if (rnd(4) === 0) when.usd = { min: rnd(10) };
    if (rnd(5) === 0) when.slippage_bps = { min: rnd(200) };
    if (rnd(6) === 0) when.days = ['sat', 'sun'];
    if (rnd(6) === 0) when.utc_hours = { from: 10, to: 14 };
    const rule = { name: 'r', when, effect: pick(['deny', 'needs_approval']) };
    const input = { type: pick(AC), chain: pick(CH), assets: [pick(AS)], counterparty: pick(CP), parties: [], contract: pick(CT), method: pick(ME), slippageBps: rnd(300), valueUsd: rnd(20), at };
    const full = PF.matchRule(rule, input, { failClosed: true }).matched;
    // forget fields the action really has (with the type known, only those every action of the type carries: a native
    // transfer has no method by nature, that is not missing information); forgetting the type makes every field unknown
    const drop = { ...input };
    const REQUIRED = { asset: 'assets', counterparty: 'counterparty', contract: 'contract', method: 'method', slippage_bps: 'slippageBps' };
    const APPLIES = { asset: ['transfer', 'revoke', 'swap', 'x402', 'permit'], counterparty: ['transfer', 'contract_call', 'revoke', 'swap', 'x402', 'permit'], contract: ['contract_call', 'revoke'], method: ['contract_call', 'revoke'], slippage_bps: ['swap'] };
    const forgetType = rnd(4) === 0;
    for (const f of FIELDS) {
      if (rnd(3) !== 0) continue;
      const cond = Object.keys(REQUIRED).find((k) => REQUIRED[k] === f || (k === 'counterparty' && f === 'parties'));
      if (forgetType || !cond || APPLIES[cond].includes(input.type)) delete drop[f];
    }
    if (forgetType) delete drop.type;
    const partial = PF.matchRule(rule, drop, { failClosed: true }).matched;
    cases++;
    if (full && !partial) violations++;
    if (!full && partial) unknownHits++;
    // and applyRules agrees: never looser with less information
    const d1 = PF.applyRules({ rules: [rule] }, input).decision, d2 = PF.applyRules({ rules: [rule] }, drop).decision;
    if (PF.rank(d2) < PF.rank(d1)) violations++;
  }
  check(`G-6 property: over ${cases} random rules and inputs, forgetting fields never loosens a deny or needs_approval rule`, violations === 0 && unknownHits > 0, `${violations} violations, ${unknownHits} rules newly matched on unknown fields`);
  // property: with the type known, a condition on a field that does not apply to the type never matches through being unknown
  let naViolations = 0;
  for (const type of PF.ACTIONS) {
    const input = { type, chain: 'base', valueUsd: 1, at };
    if (type !== 'swap' && PF.matchRule({ name: 'r', when: { slippage_bps: { min: 0 } }, effect: 'deny' }, input, { failClosed: true }).matched) naViolations++;
    if (!['contract_call', 'revoke'].includes(type) && PF.matchRule({ name: 'r', when: { method: ['0xa9059cbb'] }, effect: 'deny' }, input, { failClosed: true }).matched) naViolations++;
  }
  check('G-6 property: conditions that do not apply to a known action type never match it', naViolations === 0, `${naViolations}`);
}

/* ================= in-process: evaluateEnv (G-4), radar delivery and the event cap (G-8), the pause ================= */
const P = await import('../src/policy.js');
const RD = await import('../src/radar.js');

// G-4: a spend with no counterparty never passes a configured allowlist / denylist silently
const e1 = P.evaluate({ valueUsd: 4, recipient: '', parties: [] });
check('G-4: a $4 spend with an empty counterparty and an allowlist configured needs approval (never allow)', e1.decision === 'needs_approval', `${e1.decision}: ${e1.reasons.join('; ')}`);
const e2 = P.evaluate({ valueUsd: 0.5, recipient: '' });
check('G-4: the same within the micro-allowance needs approval too', e2.decision === 'needs_approval', `${e2.decision}: ${e2.reasons.join('; ')}`);
check('G-4: a $0 action with no counterparty is unchanged (allowed)', P.evaluate({ valueUsd: 0, recipient: '' }).decision === 'allow');
check('G-4: a named allowlisted counterparty is unchanged (allowed)', P.evaluate({ valueUsd: 4, recipient: ALLOWED }).decision === 'allow');

// G-8: severity order, no rate limit for high alerts, held-back alerts are queued, not marked sent
const now = Date.now();
for (let i = 0; i < 10; i++) P.record({ valueUsd: 0.01, counterparty: `m${i}.example`, memo: `x402 m${i}.example`, now: now - 60_000 + i });
for (let i = 0; i < 6; i++) P.recordEvent('policy_denied', { usd: 400, counterparty: ATTACKER, reasons: ['denylist'] }, now - 30_000 + i);
const delivered = [];
const send = async (m) => { delivered.push(m.html.split('\n')[0].replace(/<[^>]+>/g, '')); return ['telegram']; };
RD.resetState();
const cfg1 = { ...RD.radarConfig, pauseOn: [], digestHour: null };
const res1 = await RD.check({ now, cfg: cfg1, send });
check('G-8: the high-severity denial_burst is delivered, and first', /burst of denials/.test(delivered[0] ?? ''), delivered.slice(0, 3).join(' | '));
check('G-8: no high-severity alert is held back', !RD.radarState().alerts.some((a) => a.severity === 'high' && /held back/.test(a.delivery ?? '')));
const held = res1.alerts.filter((a) => !res1.delivered.some((d) => d.key === a.key)).map((a) => a.key);
check('G-8: alerts held back by the rate limit are not marked as sent', held.length > 0 && held.every((k) => !RD.radarState().sent[k]), `${held.length} held`);
const before = delivered.length;
await RD.check({ now: now + 61 * 60_000, cfg: cfg1, send });
check('G-8: queued alerts are delivered on a later pass once the rate limit allows', delivered.length > before && delivered.slice(before).some((h) => /first-ever counterparty/.test(h)), `${delivered.length - before} more`);
// a full rate-limit budget never holds a ledger or denial alert
RD.resetState();
const cfgTight = { ...cfg1, maxAlertsPerHour: 1 };
delivered.length = 0;
await RD.check({ now, cfg: cfgTight, send });
check('G-8: with a budget of one alert an hour, denial_burst is still delivered', delivered.some((h) => /burst of denials/.test(h)), delivered.join(' | ').slice(0, 160));

// event cap: a flood of parked requests does not hide a burst of denials; a flood of denials stays bounded and counted
const T0 = now + 2 * 24 * 3600_000;
for (let i = 0; i < 620; i++) P.recordEvent('approval_requested', { usd: 1, counterparty: 'a.example', approval: (i.toString(16).toUpperCase()).padStart(16, '0') }, T0 + i);
for (let i = 0; i < 6; i++) P.recordEvent('policy_denied', { usd: 400, counterparty: ATTACKER }, T0 + 1000 + i);
const det = RD.detect({ now: T0 + 2000, cfg: cfg1 });
check('G-8: 620 parked requests within the hour do not blind denial_burst', det.some((a) => a.rule === 'denial_burst'), det.map((a) => a.rule).join(','));
const T1 = now + 4 * 24 * 3600_000;
const linesBefore = fs.readFileSync(path.join(DP, 'ledger.jsonl'), 'utf8').trim().split('\n').length;
for (let i = 0; i < 700; i++) P.recordEvent('policy_denied', { usd: 1, counterparty: ATTACKER }, T1 + i);
P.flushDroppedEvents?.(T1 + 120_000);
const lines = fs.readFileSync(path.join(DP, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).slice(linesBefore).filter((e) => e.kind === 'policy_denied');
const counted = lines.reduce((a, e) => a + (e.aggregate ? 0 : 1) + (e.dropped || 0), 0);
check('G-8: 700 denials in an hour write at most a few more than the cap, and every one is counted', lines.length <= 610 && counted === 700, `${lines.length} lines, ${counted} counted`);
check('G-8: the ledger still verifies with aggregate entries', P.verifyLedger().ok);

// radar pause: other processes read it from the ledger, not only from ledger.pause.json
P.setRadarPause({ rules: ['denial_burst'], minutes: 30, seqs: [1] }, Date.now());
fs.rmSync(P.stateFiles.radarPause, { force: true });
const childPause = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'policy.js')).href)}); const p = P.radarPause(); const d = P.evaluate({ valueUsd: 0.5, recipient: ${JSON.stringify(ALLOWED)} }); console.log(JSON.stringify({ pause: p, decision: d.decision }));`], { env: process.env, encoding: 'utf8', timeout: 30000 });
let cp = null; try { cp = JSON.parse(childPause.stdout.trim().split('\n').at(-1)); } catch { /* none */ }
check('notes: with ledger.pause.json deleted, another process still sees the radar pause (from the ledger)', cp?.pause?.rules?.includes('denial_burst') && cp?.decision === 'needs_approval', childPause.stdout.trim().slice(0, 200) || childPause.stderr.trim().slice(0, 200));

for (const c of procs) { try { c.kill(); } catch { /* gone */ } }
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nround G checks passed (${passed})`);
process.exit(failed ? 1 : 0);
