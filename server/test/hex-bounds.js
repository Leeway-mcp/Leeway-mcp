// Hex bounds (red team): every check of 0x hex that comes from outside (MCP tool arguments, Firewall request bodies,
// framework adapter input, Leeway Verified documents, RPC answers, the spend-permission file and signature) answers
// oversized or malformed hex with its ordinary validation error, in bounded time: never a RangeError from a regex that
// repeats a group over the input (/^0x([0-9a-f]{2})*$/ overflows the regex stack from a few megabytes on).
// Offline: the chain stub answers RPC and APIs; the Firewall runs as a child process against a fake node in this process.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-hexbounds-'));
const SENDER = '0x1111111111111111111111111111111111111111';
const TARGET = '0x5555555555555555555555555555555555555555';
const RECIP = '0x1234567890123456789012345678901234567890';

for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') || k.startsWith('STUB_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_SP_FILE: path.join(dir, 'spend-permission.json'),
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_PROFILE: 'full', LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${TARGET}`,
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

// inputs: valid hex up to the last character, then an odd length or a non-hex tail; and well-formed but oversized hex
const MB = 1024 * 1024;
const bytes = (chars) => '0x' + 'ab'.repeat(Math.max(0, Math.floor((chars - 2) / 2)));
const SHAPES = (chars) => ({ odd: bytes(chars) + 'a', nonhex: bytes(chars) + 'zz', huge: bytes(chars) });
const SIZES = [5 * MB, 16 * MB];
const short = (e) => `${e?.constructor?.name ?? typeof e}: ${String(e?.message ?? e).slice(0, 90)}`;
const show = (v) => { try { return v instanceof Set ? `Set(${v.size})` : String(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x))).slice(0, 110); } catch { return typeof v; } };
const isOverflow =(e) => e instanceof RangeError || /Maximum call stack|RangeError/.test(String(e?.message ?? e));

// Bounded time: a regex that backtracks or repeats a group over megabytes takes seconds to minutes (or overflows, which
// isOverflow checks apart). The bound leaves room for a loaded 2-CPU runner: the 1 MB Firewall round trip took 1158 ms
// on 2 CPUs beside a busy-loop against 0.6-0.7 s idle, so a 1000 ms bound failed on load alone.
const BOUND_MS = 5000;
/** Runs `fn` (sync or async) and times it: { ms, value } or { ms, error }. */
async function timed(fn) {
  const t = performance.now();
  try { const value = await fn(); return { ms: performance.now() - t, value }; } catch (error) { return { ms: performance.now() - t, error }; }
}
/** One entry point and one input: `expect(outcome)` says whether the answer is the field's ordinary validation error. */
async function bounded(name, fn, expect) {
  const r = await timed(fn);
  const ok = !isOverflow(r.error) && r.ms < BOUND_MS && expect(r);
  check(name, ok, `${Math.round(r.ms)} ms, ${r.error ? short(r.error) : show(r.value)}`);
}
const throwsLike = (re) => (r) => Boolean(r.error) && re.test(String(r.error.message));

const realFetch = globalThis.fetch; // the Firewall child process is reached over loopback, past the stub
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC and APIs answered locally, broadcasts refused
const { isHexBytes, MAX_HEX_DATA } = await import('../src/hex.js');
const { txObject, canonicalTypedData, CanonError } = await import('../src/canonical.js');
const OL = await import('../src/onchainLimits.js');
const { shapeErrors } = await import('../src/verified-core.js');
const { accountTargets, clearAccountProbeCache } = await import('../src/contracts.js');
const { rolesIdentity } = await import('../src/signers/safe.js');
const { firewallSend } = await import('../src/adapters/firewall.js');
const { createServer } = await import('../src/tools.js');

/* ---------------- the helper ---------------- */
check('isHexBytes: whole bytes in either case, 0x required, odd lengths and non-hex refused',
  isHexBytes('0x') && isHexBytes('0xAbCd') && !isHexBytes('0xabc') && !isHexBytes('abcd') && !isHexBytes('0X12') && !isHexBytes('0x12zz') && !isHexBytes(null) && !isHexBytes(12));
check('isHexBytes: min bytes and max characters', !isHexBytes('0x', { min: 1 }) && isHexBytes('0x00', { min: 1 }) && isHexBytes('0x0000', { max: 6 }) && !isHexBytes('0x000000', { max: 6 }));
{
  const r = await timed(() => isHexBytes(bytes(64 * MB) + 'a'));
  check('isHexBytes answers false for 64 MB of odd-length hex without overflowing', r.value === false && r.ms < BOUND_MS, `${Math.round(r.ms)} ms`);
}

/* ---------------- Firewall request validation (canonical.js), in process ---------------- */
const canon = (re) => (r) => r.error instanceof CanonError && re.test(r.error.message);
for (const size of SIZES) for (const [shape, data] of Object.entries(SHAPES(size))) {
  const mb = `${size / MB} MB ${shape}`;
  await bounded(`canonical txObject: ${mb} "data" is refused as malformed hex bytes`, () => txObject({ from: SENDER, to: RECIP, data }), canon(/"data" must be 0x-prefixed hex bytes/));
  await bounded(`canonical txObject: ${mb} "input" is refused as malformed hex bytes`, () => txObject({ from: SENDER, to: RECIP, input: data }), canon(/"input" must be 0x-prefixed hex bytes/));
  const typed = { types: { Note: [{ name: 'blob', type: 'bytes' }] }, primaryType: 'Note', domain: { name: 'x', chainId: 84532 }, message: { blob: data } };
  await bounded(`canonical typed data: ${mb} bytes field is refused as malformed hex bytes`, () => canonicalTypedData(typed), canon(/\(bytes\) must be 0x hex bytes/));
}
check('canonical txObject still takes calldata up to the cap', txObject({ from: SENDER, to: RECIP, data: bytes(MAX_HEX_DATA) }).data.length === MAX_HEX_DATA);

/* ---------------- MCP tool arguments (tools.js zod schemas) ---------------- */
const server = createServer({});
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'leeway-hex-bounds-test', version: '0.0.1' });
await Promise.all([server.connect(a), client.connect(b)]);
const toolText = async (name, args) => {
  try { const r = await client.callTool({ name, arguments: args }); return { isError: Boolean(r.isError), text: r.content?.map((c) => c.text).join('\n') ?? '' }; } catch (e) { return { isError: true, text: String(e?.message ?? e) }; }
};
const { tools } = await client.listTools();
const dataSchema = (t) => tools.find((x) => x.name === t)?.inputSchema?.properties?.data;
check('simulate_tx and send_transaction advertise a linear data pattern and the length cap', ['simulate_tx', 'send_transaction'].every((t) => dataSchema(t)?.pattern === '^0x[0-9a-fA-F]*$' && dataSchema(t)?.maxLength === MAX_HEX_DATA), JSON.stringify(dataSchema('simulate_tx')));
for (const size of SIZES) for (const [shape, data] of Object.entries(SHAPES(size))) {
  const mb = `${size / MB} MB ${shape}`;
  await bounded(`MCP simulate_tx: ${mb} data is an input validation error`, () => toolText('simulate_tx', { chain: 'base-sepolia', from: SENDER, to: RECIP, data }), (r) => r.value?.isError && /must be 0x-prefixed hex calldata/.test(r.value.text) && !/RangeError|call stack/.test(r.value.text));
  await bounded(`MCP send_transaction: ${mb} data is an input validation error`, () => toolText('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '0', data }), (r) => r.value?.isError && /must be 0x-prefixed hex/.test(r.value.text) && !/RangeError|call stack/.test(r.value.text));
}
{
  const r = await toolText('simulate_tx', { chain: 'base-sepolia', from: SENDER, to: RECIP, data: '0xabc' });
  check('MCP simulate_tx: an odd-length calldata is the same input validation error', r.isError && /must be 0x-prefixed hex calldata/.test(r.text), r.text.slice(0, 120));
  const ok = await toolText('simulate_tx', { chain: 'base-sepolia', from: SENDER, to: RECIP, data: '0x', value: '0' });
  check('MCP simulate_tx: well-formed calldata still passes validation', !/must be 0x-prefixed hex/.test(ok.text), ok.text.slice(0, 120));
}
await client.close();

/* ---------------- framework adapter input (adapters/firewall.js) ---------------- */
const guard = firewallSend({ url: 'http://127.0.0.1:9', from: SENDER, chainId: 84532 });
check('firewallSend advertises a linear data pattern and the length cap', guard.inputSchema.properties.data.pattern === '^0x[0-9a-fA-F]*$' && guard.inputSchema.properties.data.maxLength === MAX_HEX_DATA);
for (const size of SIZES) for (const [shape, data] of Object.entries(SHAPES(size))) {
  await bounded(`firewallSend: ${size / MB} MB ${shape} data is refused before anything is sent`, () => guard.run({ to: RECIP, value: '0', data }), (r) => r.value?.status === 'refused' && /"data" must be 0x-prefixed hex/.test(r.value.reason));
}

/* ---------------- spend permission file and signature (onchainLimits.js) ---------------- */
const perm = { account: SENDER, spender: RECIP, token: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', allowance: '1000000', period: 86400, start: 1700000000, end: 1800000000, salt: '0' };
for (const size of SIZES) for (const shape of ['odd', 'nonhex']) {
  const data = SHAPES(size)[shape];
  await bounded(`buildPermission: ${size / MB} MB ${shape} extraData is refused`, () => OL.buildPermission({ ...perm, extraData: data }), throwsLike(/extraData must be 0x-hex bytes/));
  await bounded(`verifyPermissionSignature: ${size / MB} MB ${shape} signature is not valid`, () => OL.verifyPermissionSignature({ permission: OL.buildPermission(perm), chainId: 84532, signature: data }), (r) => r.value?.valid === false && /signature must be 0x-prefixed hex/.test(r.value.reason));
}
fs.writeFileSync(process.env.LEEWAY_SP_FILE, JSON.stringify({ chain: 'base-sepolia', permission: { ...perm, extraData: SHAPES(16 * MB).odd } }));
await bounded('loadPermission: a 16 MB odd-length extraData in the permission file is refused', () => OL.loadPermission(process.env.LEEWAY_SP_FILE), throwsLike(/extraData must be 0x-hex bytes/));
check('buildPermission still takes well-formed extraData', OL.buildPermission({ ...perm, extraData: '0xAbCd' }).extraData === '0xAbCd');

/* ---------------- Leeway Verified documents (verified-core.js, also in the site and Leeway Guard) ---------------- */
const qperm = { account: SENDER, spender: RECIP, token: perm.token, allowance: '1000000', period: 86400, start: 1700000000, end: 1800000000, salt: '0' };
for (const size of SIZES) for (const shape of ['odd', 'nonhex']) {
  const env = { payload: { onchain: { disclosed: true, permission: { ...qperm, extraData: SHAPES(size)[shape] } } }, signature: {} };
  await bounded(`Verified shapeErrors: ${size / MB} MB ${shape} disclosed extraData is a shape error`, () => shapeErrors(env), (r) => Array.isArray(r.value) && r.value.includes('onchain.permission (disclosed) must be the full SpendPermission struct'));
}
check('Verified shapeErrors: well-formed extraData is not a permission shape error', !shapeErrors({ payload: { onchain: { disclosed: true, permission: { ...qperm, extraData: '0x' } } }, signature: {} }).includes('onchain.permission (disclosed) must be the full SpendPermission struct'));

/* ---------------- RPC answers (contracts.js probes, signers/safe.js eth_getCode) ---------------- */
for (const size of SIZES) for (const shape of ['odd', 'nonhex']) {
  const answer = SHAPES(size)[shape];
  const rpc = async (chain, method) => (method === 'eth_getCode' ? '0x6001' : answer);
  await bounded(`smart-account probes: ${size / MB} MB ${shape} eth_call answers read as "not an account"`, () => { clearAccountProbeCache(); return accountTargets('base-sepolia', [{ to: TARGET, data: '0x12345678' }], { from: SENDER, rpc }); }, (r) => r.value instanceof Set && !r.value.has(TARGET));
  await bounded(`Roles modifier identity: ${size / MB} MB ${shape} eth_getCode answer is refused`, () => rolesIdentity(async () => answer, 'base-sepolia', TARGET), throwsLike(/eth_getCode answered no bytecode/));
}

/* ---------------- Firewall over HTTP (body cap, then the same checks) ---------------- */
const forwarded = [];
const up = http.createServer((req, res) => {
  let s = '';
  req.on('data', (c) => { s += c; });
  req.on('end', () => {
    const j = JSON.parse(s);
    forwarded.push(j.method);
    const result = { eth_chainId: '0x14a34', eth_call: '0x' + '00'.repeat(32), eth_getBalance: '0xde0b6b3a7640000' }[j.method];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ? { jsonrpc: '2.0', id: j.id, result } : { jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'not found' } }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const childEnv = { ...process.env, LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false' };
delete childEnv.LEEWAY_AGENT_KEY;
const proxy = await new Promise((ok, no) => {
  const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', `http://127.0.0.1:${up.address().port}`, '--port', String(port)], { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
  child.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(child); } });
  child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
});
let id = 1;
const post = async (body) => {
  const r = await realFetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json };
};
const rpcCall = (method, params) => post(JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }));
const rpcError = (code, re) => (r) => r.value?.json?.error?.code === code && re.test(r.value.json.error.message);
try {
  // the largest hex that fits under the 1 MB body cap, malformed at the very end
  const FIT = 1_000_000;
  // the proxy stops reading at 1 MB and drops the connection (a client may see the 413 or only the reset)
  await bounded('Firewall: a 5 MB body is refused by the body cap before any hex check, nothing forwarded', () => post(JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'eth_sendRawTransaction', params: [SHAPES(5 * MB).odd] })).catch((e) => ({ reset: String(e?.cause?.code ?? e?.message) })),
    (r) => (r.value?.status === 413 || Boolean(r.value?.reset)) && !forwarded.includes('eth_sendRawTransaction'));
  for (const [shape, hex] of Object.entries(SHAPES(FIT))) {
    if (shape === 'huge') continue;
    await bounded(`Firewall eth_sendRawTransaction: 1 MB ${shape} raw transaction is invalid params`, () => rpcCall('eth_sendRawTransaction', [hex]), rpcError(-32602, /params must be \[signed transaction as 0x hex\]/));
    await bounded(`Firewall eth_sendTransaction: 1 MB ${shape} data is invalid params`, () => rpcCall('eth_sendTransaction', [{ from: SENDER, to: RECIP, data: hex }]), rpcError(-32602, /"data" must be 0x-prefixed hex bytes/));
    const typed = { types: { Note: [{ name: 'blob', type: 'bytes' }] }, primaryType: 'Note', domain: { name: 'x', chainId: 84532 }, message: { blob: hex } };
    await bounded(`Firewall eth_signTypedData_v4: 1 MB ${shape} bytes field is invalid params`, () => rpcCall('eth_signTypedData_v4', [SENDER, JSON.stringify(typed)]), rpcError(-32602, /\(bytes\) must be 0x hex bytes/));
    await bounded(`Firewall personal_sign: a 1 MB ${shape} message is decided like any message (no internal error)`, () => rpcCall('personal_sign', [hex, SENDER]), (r) => r.value?.status === 200 && r.value.json?.error?.code !== -32603 && r.value.json?.error?.code !== undefined);
  }
  check('Firewall: no malformed request reached the upstream node', !forwarded.some((m) => m !== 'eth_chainId' && m !== 'eth_call' && m !== 'eth_getBalance'), forwarded.join(', '));
} finally {
  proxy.kill();
  up.close();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
