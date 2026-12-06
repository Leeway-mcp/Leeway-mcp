// Idempotency keys on the signing tools (src/idempotency.js): the module alone, then the real MCP server with the chain
// stub (LEEWAY_EXECUTION=on, a throwaway key, every broadcast recorded and refused by the stub): replay, conflict,
// parked with the same approval id, the approved retry once, a process that died between sending and recording
// (the key stays "running": refused, never run again), key validation, expiry and scopes. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-idem-'));
const STATE = path.join(ROOT, 'state');
fs.mkdirSync(STATE, { recursive: true });
const PK = generatePrivateKey();
const ENV = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: ROOT, USERPROFILE: ROOT, LEEWAY_CONFIG: 'none',
  LEEWAY_AGENT_KEY: PK, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_LEDGER: path.join(STATE, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(STATE, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(STATE, 'approvals.json'),
  LEEWAY_IDEMPOTENCY: path.join(STATE, 'idempotency.json'), LEEWAY_GRANTS: path.join(STATE, 'grants.json'), LEEWAY_SESSIONS: path.join(STATE, 'sessions.json'),
  LEEWAY_INTENTS: path.join(STATE, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(STATE, 'owner-key.json'), LEEWAY_VERIFIED_DIR: path.join(STATE, 'verified'),
  LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '', LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
  STUB_LOG: path.join(STATE, 'stub.jsonl'),
};
// the module under test reads its paths at import: same files as the server below
Object.assign(process.env, ENV);
const I = await import('../src/idempotency.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ledger = () => (fs.existsSync(ENV.LEEWAY_LEDGER_LOG) ? fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const A1 = 'ABCDEF0123456789';

/* ---------------- 1. the module ---------------- */
{
  const scope = I.toolScope(null);
  let runs = 0;
  const fn = (out) => async () => { runs++; return out; };
  const params = { chain: 'base-sepolia', to: '0x1', value: '1', data: '0x' };
  let threw = null;
  try { await I.withIdempotency({ key: 'bad key!', scope, tool: 't', params }, fn({ status: 'sent' })); } catch (e) { threw = e; }
  check('an invalid key throws before anything runs', /idempotency_key is invalid/.test(threw?.message) && runs === 0);
  check('no key: the call just runs', (await I.withIdempotency({ key: null, scope, tool: 't', params }, fn({ status: 'sent' }))).status === 'sent' && runs === 1);
  const first = await I.withIdempotency({ key: 'u-1', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xaa' }));
  const again = await I.withIdempotency({ key: 'u-1', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xbb' }));
  check('the same key and arguments replay the recorded outcome; the call does not run again', first.tx_hash === '0xaa' && again.tx_hash === '0xaa' && again.idempotency?.state === 'replayed' && runs === 2);
  check('the recorded outcome carries no idempotency marker the first time', first.idempotency === undefined);
  const other = await I.withIdempotency({ key: 'u-1', scope, tool: 't', params: { ...params, value: '2' } }, fn({ status: 'sent' }));
  check('the same key with other arguments is refused, nothing runs', other.status === 'blocked' && /different call/.test(other.reason) && other.idempotency.state === 'conflict' && runs === 2, other.reason);
  const otherTool = await I.withIdempotency({ key: 'u-1', scope, tool: 'swap', params }, fn({ status: 'sent' }));
  check('the same key for another tool is refused', otherTool.status === 'blocked' && /\(t\)/.test(otherTool.reason) && runs === 2);
  check('the refusal is written to the ledger (idempotency_refused)', ledger().filter((e) => e.kind === 'idempotency_refused').length === 2);
  const elsewhere = await I.withIdempotency({ key: 'u-1', scope: I.toolScope('agent-b'), tool: 't', params: { ...params, value: '2' } }, fn({ status: 'sent', tx_hash: '0xcc' }));
  check('keys are scoped per agent: another agent\'s identical key is its own key', elsewhere.tx_hash === '0xcc' && runs === 3);

  // parked, then the approved retry, once
  const p1 = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params }, fn({ status: 'pending_approval', approval_id: A1.toLowerCase() }));
  const p2 = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params }, fn({ status: 'pending_approval', approval_id: 'FFFFFFFFFFFFFFFF' }));
  check('a parked call asked again stays parked with the SAME approval id (no second request)', p1.status === 'pending_approval' && p2.approval_id === A1.toLowerCase() && p2.idempotency.state === 'replayed' && runs === 4);
  const wrong = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: 'FFFFFFFFFFFFFFFF' }, fn({ status: 'sent' }));
  check('presenting another approval id under that key is refused', wrong.status === 'blocked' && /parked as approval ABCDEF0123456789, not FFFFFFFFFFFFFFFF/.test(wrong.reason) && runs === 4);
  const early = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'blocked', reason: `approval ${A1} is pending` }));
  check('the approved retry before the owner decided runs (Leeway says still pending) and the key stays the parked call', early.status === 'blocked' && runs === 5 && I.idempotencyRecord(scope, 'u-2').approvalId === A1);
  const unused = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'failed', reason: 'no gas', approval_used: false }));
  check('an approved retry the node refused before the approval was used leaves the key resumable', unused.status === 'failed' && runs === 6 && I.idempotencyRecord(scope, 'u-2').approvalId === A1);
  const done = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'sent', tx_hash: '0xdd', approved_by: A1 }));
  const done2 = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'sent', tx_hash: '0xee' }));
  check('the approved retry runs once; the same call again is replayed', done.tx_hash === '0xdd' && done2.tx_hash === '0xdd' && done2.idempotency.state === 'replayed' && runs === 7);
  const done3 = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xff' }));
  check('after it ran, the key without an approval id replays the sent outcome too', done3.tx_hash === '0xdd' && runs === 7);

  // the process died between sending and recording: the key is still "running"
  I.markRunningForTest({ key: 'u-3', scope, tool: 't', params });
  const crashed = await I.withIdempotency({ key: 'u-3', scope, tool: 't', params }, fn({ status: 'sent' }));
  check('a key left running by a crash is refused as outcome unknown; nothing runs again', crashed.status === 'blocked' && crashed.idempotency.state === 'in_flight' && /outcome unknown/.test(crashed.reason) && runs === 7, crashed.reason);
  check('a running key with other arguments is a conflict, not a run', (await I.withIdempotency({ key: 'u-3', scope, tool: 't', params: { ...params, value: '9' } }, fn({ status: 'sent' }))).idempotency.state === 'conflict' && runs === 7);

  // concurrency in one process: the second identical call sees the first running
  let release;
  const slow = I.withIdempotency({ key: 'u-4', scope, tool: 't', params }, () => new Promise((ok) => { release = () => ok({ status: 'sent', tx_hash: '0x44' }); }));
  await new Promise((r) => setTimeout(r, 20));
  const parallel = await I.withIdempotency({ key: 'u-4', scope, tool: 't', params }, fn({ status: 'sent' }));
  release();
  check('a parallel call under a running key is refused (in flight), never a second run', parallel.idempotency?.state === 'in_flight' && (await slow).tx_hash === '0x44' && runs === 7);
  check('once the first finished, the key replays its outcome', (await I.withIdempotency({ key: 'u-4', scope, tool: 't', params }, fn({ status: 'sent' }))).tx_hash === '0x44');

  // errors: recorded and replayed (fail closed), unless the caller releases the key on errors
  let e1 = null, e2 = null;
  try { await I.withIdempotency({ key: 'u-5', scope, tool: 't', params }, async () => { runs++; throw new Error('merchant gone after the authorization left'); }); } catch (e) { e1 = e; }
  try { await I.withIdempotency({ key: 'u-5', scope, tool: 't', params }, fn({ status: 'sent' })); } catch (e) { e2 = e; }
  check('a thrown error is recorded and replayed under the key (an executor may throw after it sent)', /merchant gone/.test(e1?.message) && /merchant gone/.test(e2?.message) && /replayed/.test(e2?.message) && runs === 8);
  let e3 = null;
  try { await I.withIdempotency({ key: 'u-6', scope, tool: 't', params, recordErrors: false }, async () => { runs++; throw new Error('before any forward'); }); } catch (e) { e3 = e; }
  check('with recordErrors: false the key is released on an error (the firewall throws only before forwarding)', /before any forward/.test(e3?.message) && I.idempotencyRecord(scope, 'u-6') === null && (await I.withIdempotency({ key: 'u-6', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x66' }))).tx_hash === '0x66');

  // expiry: after 24 hours the key is a new key
  const T = Date.now();
  await I.withIdempotency({ key: 'u-7', scope, tool: 't', params, now: T }, fn({ status: 'sent', tx_hash: '0x77' }));
  const fresh = await I.withIdempotency({ key: 'u-7', scope, tool: 't', params: { ...params, value: '3' }, now: T + I.KEY_TTL_MS + 1000 }, fn({ status: 'sent', tx_hash: '0x78' }));
  check('a key expires after 24 hours: the same key is new again', fresh.tx_hash === '0x78' && !fresh.idempotency);

  // a custom result shape (the firewall's JSON-RPC answers)
  const rpcOut = (r) => (r?.error?.code === -32040 ? { parked: true, resumable: false, approvalId: r.error.data.approval_id } : { parked: false, resumable: false, approvalId: null });
  const fw = { key: 'u-8', scope: I.firewallScope(null, 'bot'), tool: 'eth_sendTransaction', params, outcomeOf: rpcOut, refuse: (reason) => ({ error: { code: -32041, message: reason } }), replay: (r) => ({ ...r, id: 99 }) };
  const r1 = await I.withIdempotency(fw, fn({ jsonrpc: '2.0', id: 1, error: { code: -32040, data: { approval_id: A1 } } }));
  const r2 = await I.withIdempotency(fw, fn({ jsonrpc: '2.0', id: 2, result: '0x' }));
  check('custom shapes: a parked JSON-RPC answer is replayed with the new request id', r1.error.code === -32040 && r2.error?.code === -32040 && r2.id === 99 && I.idempotencyRecord(fw.scope, 'u-8').approvalId === A1);
  check('firewall scopes separate clients', (await I.withIdempotency({ ...fw, scope: I.firewallScope(null, 'other') }, fn({ result: '0xok' }))).result === '0xok');
  check('withoutKeys strips approval_id and idempotency_key only', JSON.stringify(I.withoutKeys({ a: 1, approval_id: 'x', idempotency_key: 'y' })) === '{"a":1}');
}

/* ---------------- 2. the MCP server (chain stub, execution on, a throwaway key) ---------------- */
const RECIP = '0x1234567890123456789012345678901234567890';
const stub = () => (fs.existsSync(ENV.STUB_LOG) ? fs.readFileSync(ENV.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sends = () => stub().filter((s) => s.kind === 'BROADCAST_ATTEMPT_REFUSED').length;
const approvals = () => { try { return JSON.parse(fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8')).items.length; } catch { return 0; } };
const approve = (id) => spawnSync(process.execPath, [SERVER, 'approve', id], { env: ENV, encoding: 'utf8', timeout: 30000 });
const client = new Client({ name: 'leeway-idem-test', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env: ENV, stderr: 'pipe' }));
const call = async (name, args) => { let r; try { r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 }); } catch (e) { return { _isError: true, _text: String(e?.message ?? e) }; } const t = r.content?.[0]?.text ?? ''; try { return r.isError ? { _isError: true, _text: t } : JSON.parse(t); } catch { return { _text: t, _isError: Boolean(r.isError) }; } };
try {
  const { tools } = await client.listTools();
  check('the four signing tools take idempotency_key; approval_status does not', ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'].every((n) => tools.find((t) => t.name === n)?.inputSchema.properties.idempotency_key) && !tools.find((t) => t.name === 'approval_status').inputSchema.properties.idempotency_key);
  const tx = (value, extra = {}) => ({ chain: 'base-sepolia', to: RECIP, value, ...extra });
  // ETH is $3000 in the stub: 0.001 ETH = $3 (allowed, under the $5 per-transaction limit), 0.003 ETH = $9 (parked)
  const s1 = await call('send_transaction', tx('0.001', { idempotency_key: 'k1' }));
  check('a signed call runs (the stub records and refuses the broadcast: failed)', s1.status === 'failed' && sends() === 1, JSON.stringify(s1).slice(0, 200));
  const s2 = await call('send_transaction', tx('0.001', { idempotency_key: 'k1' }));
  check('the same call again with the key: the recorded outcome, nothing signed again', s2.status === 'failed' && s2.idempotency?.state === 'replayed' && s2.reason === s1.reason && sends() === 1);
  const s3 = await call('send_transaction', tx('0.002', { idempotency_key: 'k1' }));
  check('the same key with another value is refused and nothing is signed', s3.status === 'blocked' && s3.idempotency?.state === 'conflict' && sends() === 1, s3.reason);
  const nokey = await call('send_transaction', tx('0.001'));
  check('without a key every call is a new call', nokey.status === 'failed' && sends() === 2);

  const n0 = approvals();
  const p1 = await call('send_transaction', tx('0.003', { idempotency_key: 'k2' }));
  check('an over-limit call is parked', p1.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(p1.approval_id ?? '') && approvals() === n0 + 1, JSON.stringify(p1).slice(0, 200));
  const p2 = await call('send_transaction', tx('0.003', { idempotency_key: 'k2' }));
  check('asked again with the key: the same approval id, no second request to the owner', p2.status === 'pending_approval' && p2.approval_id === p1.approval_id && p2.idempotency?.state === 'replayed' && approvals() === n0 + 1);
  const pNo = await call('send_transaction', tx('0.003'));
  check('(the same call without a key files a second request: the key is what deduplicates)', pNo.status === 'pending_approval' && pNo.approval_id !== p1.approval_id && approvals() === n0 + 2);
  const early = await call('send_transaction', tx('0.003', { idempotency_key: 'k2', approval_id: p1.approval_id }));
  check('the approved retry before the owner decided: still pending, the key stays resumable', early.status === 'blocked' && /is pending/.test(early.reason) && sends() === 2, early.reason);
  const ap = approve(p1.approval_id);
  check('the owner approves from the CLI', ap.status === 0 && /approved/.test(ap.stdout), ap.stderr);
  const r1 = await call('send_transaction', tx('0.003', { idempotency_key: 'k2', approval_id: p1.approval_id }));
  check('the approved retry runs once (signed; the stub refuses the broadcast)', r1.status === 'failed' && r1.approval_used === true && sends() === 3, JSON.stringify(r1).slice(0, 200));
  const r2 = await call('send_transaction', tx('0.003', { idempotency_key: 'k2', approval_id: p1.approval_id }));
  check('the approved retry asked again is replayed: the approval is not used twice, nothing is signed again', r2.status === 'failed' && r2.idempotency?.state === 'replayed' && sends() === 3);
  const r3 = await call('send_transaction', tx('0.003', { idempotency_key: 'k2' }));
  check('the key without the approval id now replays the final outcome too', r3.idempotency?.state === 'replayed' && sends() === 3);

  // the process died between sending and recording (simulated: the record is left "running")
  I.markRunningForTest({ key: 'k3', scope: I.toolScope(null), tool: 'send_transaction', params: { chain: 'base-sepolia', to: RECIP, value: '0.001', data: '0x' } });
  const c1 = await call('send_transaction', tx('0.001', { idempotency_key: 'k3' }));
  check('crash between send and record: the key is refused as outcome unknown, nothing is signed', c1.status === 'blocked' && c1.idempotency?.state === 'in_flight' && /outcome unknown/.test(c1.reason) && sends() === 3, c1.reason);
  check('the refusals are in the ledger with the key', ledger().some((e) => e.kind === 'idempotency_refused' && /k3/.test(e.reason ?? '') && e.by === 'in_flight'));
  const bad = await call('send_transaction', tx('0.001', { idempotency_key: 'has space' }));
  check('an invalid key is refused by the schema before anything runs', bad._isError && sends() === 3, bad._text?.slice(0, 120));
  const long = await call('send_transaction', tx('0.001', { idempotency_key: 'a'.repeat(129) }));
  check('a key over 128 characters is refused', long._isError && sends() === 3);
  // the record never leaks into the ledger entry or the approval parameters
  check('the key is not part of the approval parameters (approvals bind the action, not the key)', !fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8').includes('k2'));
  check('the store file is next to approvals.json and bounded to this scope', fs.existsSync(ENV.LEEWAY_IDEMPOTENCY) && Object.keys(JSON.parse(fs.readFileSync(ENV.LEEWAY_IDEMPOTENCY, 'utf8')).items).every((k) => /^agent:[^\u0000]*(\|client:[^\u0000]*)?\u0000/.test(k)));
} catch (e) {
  check(`server run threw: ${e?.stack ?? e}`, false);
} finally {
  await client.close().catch(() => {});
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
console.log(failed ? `\n${failed} idempotency check(s) FAILED` : '\nall idempotency checks passed');
process.exit(failed ? 1 : 0);
