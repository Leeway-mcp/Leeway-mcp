// Idempotency keys on the signing tools (src/idempotency.js): the module alone, then the real MCP server with the chain
// stub (LEEWAY_EXECUTION=on, a throwaway key, every broadcast recorded and refused by the stub): replay, conflict,
// parked with the same approval id, the approved retry once, a process that died between sending and recording
// (the key stays "running": refused, never run again), key validation, expiry and scopes. Red team T regressions: a
// damaged store fails closed, atomic writes with .bak, compact outcomes, running records never expire, no purge on a
// clock jump, the short approval id, an outcome committed before a later failure, caps, the lock. Offline.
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
  LEEWAY_IDEMPOTENCY: path.join(STATE, 'idempotency'), LEEWAY_GRANTS: path.join(STATE, 'grants.json'), LEEWAY_SESSIONS: path.join(STATE, 'sessions.json'),
  LEEWAY_INTENTS: path.join(STATE, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(STATE, 'owner-key.json'), LEEWAY_VERIFIED_DIR: path.join(STATE, 'verified'),
  LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '', LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
  STUB_LOG: path.join(STATE, 'stub.jsonl'),
};
// the module under test reads its paths at import: same files as the server below
Object.assign(process.env, ENV);
const I = await import('../src/idempotency.js');
const P = await import('../src/policy.js');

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
  const otherBytes = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'blocked', reason: `approval ${A1} was granted for different parameters` }));
  check('an approved retry with other bytes than approved leaves the key resumable too', otherBytes.status === 'blocked' && runs === 7 && I.idempotencyRecord(scope, 'u-2').approvalId === A1);
  const short = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: 'abcdef' }, fn({ status: 'blocked', reason: `approval ${A1} is pending` }));
  check('the short (6-character) form of the approval id is the same approval, not a conflict', short.status === 'blocked' && !short.idempotency && runs === 8);
  const done = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'sent', tx_hash: '0xdd', approved_by: A1 }));
  const done2 = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params, approvalId: A1 }, fn({ status: 'sent', tx_hash: '0xee' }));
  check('the approved retry runs once; the same call again is replayed', done.tx_hash === '0xdd' && done2.tx_hash === '0xdd' && done2.idempotency.state === 'replayed' && runs === 9);
  const done3 = await I.withIdempotency({ key: 'u-2', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xff' }));
  check('after it ran, the key without an approval id replays the sent outcome too', done3.tx_hash === '0xdd' && runs === 9);

  // the process died between sending and recording: the key is still "running"
  I.markRunningForTest({ key: 'u-3', scope, tool: 't', params });
  const crashed = await I.withIdempotency({ key: 'u-3', scope, tool: 't', params }, fn({ status: 'sent' }));
  check('a key left running by a crash is refused as outcome unknown; nothing runs again', crashed.status === 'blocked' && crashed.idempotency.state === 'in_flight' && /outcome unknown/.test(crashed.reason) && runs === 9, crashed.reason);
  check('a running key with other arguments is a conflict, not a run', (await I.withIdempotency({ key: 'u-3', scope, tool: 't', params: { ...params, value: '9' } }, fn({ status: 'sent' }))).idempotency.state === 'conflict' && runs === 9);

  // concurrency in one process: the second identical call sees the first running
  let release;
  const slow = I.withIdempotency({ key: 'u-4', scope, tool: 't', params }, () => new Promise((ok) => { release = () => ok({ status: 'sent', tx_hash: '0x44' }); }));
  await new Promise((r) => setTimeout(r, 20));
  const parallel = await I.withIdempotency({ key: 'u-4', scope, tool: 't', params }, fn({ status: 'sent' }));
  release();
  check('a parallel call under a running key is refused (in flight), never a second run', parallel.idempotency?.state === 'in_flight' && (await slow).tx_hash === '0x44' && runs === 9);
  check('once the first finished, the key replays its outcome', (await I.withIdempotency({ key: 'u-4', scope, tool: 't', params }, fn({ status: 'sent' }))).tx_hash === '0x44');

  // errors: recorded and replayed (fail closed), unless the caller releases the key on errors
  let e1 = null, e2 = null;
  try { await I.withIdempotency({ key: 'u-5', scope, tool: 't', params }, async () => { runs++; throw new Error('merchant gone after the authorization left'); }); } catch (e) { e1 = e; }
  try { await I.withIdempotency({ key: 'u-5', scope, tool: 't', params }, fn({ status: 'sent' })); } catch (e) { e2 = e; }
  check('a thrown error is recorded and replayed under the key (an executor may throw after it sent)', /merchant gone/.test(e1?.message) && /merchant gone/.test(e2?.message) && /replayed/.test(e2?.message) && runs === 10);
  let e3 = null;
  const vouched = Object.assign(new Error('before any forward'), { sentNothing: true });
  try { await I.withIdempotency({ key: 'u-6', scope, tool: 't', params, releaseOn: (e) => e?.sentNothing === true }, async () => { runs++; throw vouched; }); } catch (e) { e3 = e; }
  check('an error the caller vouches for (releaseOn) releases the key: it sent nothing', /before any forward/.test(e3?.message) && I.idempotencyRecord(scope, 'u-6') === null && (await I.withIdempotency({ key: 'u-6', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x66' }))).tx_hash === '0x66');
  let e4 = null;
  try { await I.withIdempotency({ key: 'u-7', scope, tool: 't', params, releaseOn: (e) => e?.sentNothing === true }, async () => { runs++; throw new Error('EISDIR after the forward'); }); } catch (e) { e4 = e; }
  let e4b = null;
  try { await I.withIdempotency({ key: 'u-7', scope, tool: 't', params, releaseOn: (e) => e?.sentNothing === true }, fn({ status: 'sent' })); } catch (e) { e4b = e; }
  check('an error nobody vouched for is recorded, never released: the same key replays it, nothing runs again', /EISDIR/.test(e4?.message) && /EISDIR/.test(e4b?.message) && /replayed/.test(e4b?.message) && I.idempotencyRecord(scope, 'u-7').error);

  // a custom result shape (the firewall's JSON-RPC answers)
  const rpcOut = (r) => (r?.error?.code === -32040 ? { parked: true, resumable: false, approvalId: r.error.data.approval_id } : { parked: false, resumable: false, approvalId: null });
  const fw = { key: 'u-8', scope: I.firewallScope(null, 'bot'), tool: 'eth_sendTransaction', params, outcomeOf: rpcOut, refuse: (reason) => ({ error: { code: -32041, message: reason } }), replay: (r) => ({ ...r, id: 99 }) };
  const r1 = await I.withIdempotency(fw, fn({ jsonrpc: '2.0', id: 1, error: { code: -32040, message: 'parked', data: { leeway: 'needs_approval', approval_id: A1 } } }));
  const r2 = await I.withIdempotency(fw, fn({ jsonrpc: '2.0', id: 2, result: '0x' }));
  check('custom shapes: a parked JSON-RPC answer is replayed (compact) with the new request id', r1.error.code === -32040 && r2.error?.code === -32040 && r2.error.data.approval_id === A1 && r2.id === 99 && I.idempotencyRecord(fw.scope, 'u-8').approvalId === A1);
  check('firewall scopes separate clients', (await I.withIdempotency({ ...fw, scope: I.firewallScope(null, 'other') }, fn({ result: '0xok' }))).result === '0xok');
  check('withoutKeys strips approval_id and idempotency_key only', JSON.stringify(I.withoutKeys({ a: 1, approval_id: 'x', idempotency_key: 'y' })) === '{"a":1}');
}

/* ---------------- 1b. red team T regressions: the store ---------------- */
{
  const scope = I.toolScope('rt');
  const params = { chain: 'base-sepolia', to: '0x2', value: '1', data: '0x' };
  let runs = 0;
  const fn = (out) => async () => { runs++; return out; };
  // a damaged record fails closed
  I.markRunningForTest({ key: 'rt-1', scope, tool: 't', params });
  const f1 = I.recordFileForTest(scope, 'rt-1');
  const txt = fs.readFileSync(f1, 'utf8');
  fs.writeFileSync(f1, txt.slice(0, Math.floor(txt.length / 2))); // a write cut in half
  const c1 = await I.withIdempotency({ key: 'rt-1', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xdup' }));
  check('a truncated record refuses its key (fail closed): nothing runs, no "new key"', c1.status === 'blocked' && c1.idempotency.state === 'store_unreadable' && runs === 0, c1.reason);
  fs.writeFileSync(f1, '{"items": "garbage"}');
  check('a wrong-shaped record refuses its key too', (await I.withIdempotency({ key: 'rt-1', scope, tool: 't', params }, fn({ status: 'sent' }))).idempotency?.state === 'store_unreadable' && runs === 0);
  check('the refusal is in the ledger and doctor sees the file', ledger().some((e) => e.kind === 'idempotency_refused' && e.by === 'store_unreadable') && I.idempotencyHealth().corrupt.includes(f1));
  fs.rmSync(f1);
  check('other keys are unaffected by one damaged record', (await I.withIdempotency({ key: 'rt-1b', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x1b' }))).tx_hash === '0x1b' && runs === 1);

  // atomic writes, .bak, compact outcomes, permissions
  await I.withIdempotency({ key: 'rt-2', scope, tool: 't', params }, fn({ status: 'paid', tx_hash: '0x22', body: 'x'.repeat(5000), simulation: { asset_changes: [1, 2, 3] }, receipt: { success: true, transaction: '0xabc', payer: 'p' } }));
  const f2 = I.recordFileForTest(scope, 'rt-2');
  check('the running version is kept as .bak next to the finished record; no tmp file remains', fs.existsSync(`${f2}.bak`) && JSON.parse(fs.readFileSync(`${f2}.bak`, 'utf8')).state === 'running' && !fs.readdirSync(path.dirname(f2)).some((n) => n.endsWith('.tmp')));
  const rec2 = I.idempotencyRecord(scope, 'rt-2');
  check('records hold a compact outcome (status, hash, receipt tx, digest), never bodies or simulations', rec2.outcome.status === 'paid' && rec2.outcome.tx_hash === '0x22' && rec2.outcome.receipt.transaction === '0xabc' && !('body' in rec2.outcome) && !('simulation' in rec2.outcome) && !('payer' in rec2.outcome.receipt) && /^[0-9a-f]{64}$/.test(rec2.outcome.result_sha256) && fs.statSync(f2).size < 1500, String(fs.statSync(f2).size));
  const rp2 = await I.withIdempotency({ key: 'rt-2', scope, tool: 't', params }, fn({ status: 'sent' }));
  check('a replay returns the compact outcome with the marker', rp2.tx_hash === '0x22' && rp2.idempotency.state === 'replayed' && !('body' in rp2) && runs === 2);
  if (process.platform !== 'win32') check('record files are mode 0600', (fs.statSync(f2).mode & 0o077) === 0, (fs.statSync(f2).mode & 0o777).toString(8));
  else check('record files are written with mode 0600 (Windows: ACLs not checked)', true);

  // expiry: running never; finished by both clocks; no purge on a clock jump; parked while the approval lives
  const T = Date.now();
  I.markRunningForTest({ key: 'rt-3', scope, tool: 't', params, now: T - 10 * I.KEY_TTL_MS });
  const f3 = I.recordFileForTest(scope, 'rt-3');
  const oldTime = new Date(T - 10 * I.KEY_TTL_MS);
  fs.utimesSync(f3, oldTime, oldTime);
  const f4 = I.recordFileForTest(scope, 'rt-4'); // a finished record, 10 days old by every clock
  fs.writeFileSync(f4, JSON.stringify({ v: 1, key: 'rt-4', scope, tool: 't', hash: 'h', state: 'done', startedAt: oldTime.toISOString(), finishedAt: oldTime.toISOString(), op: 0, outcome: { status: 'blocked' } }));
  fs.utimesSync(f4, oldTime, oldTime);
  const f5 = I.recordFileForTest(scope, 'rt-5'); // finished with a transaction hash, 3 days old (inside the 7-day window)
  const threeDays = new Date(T - 3 * I.KEY_TTL_MS);
  fs.writeFileSync(f5, JSON.stringify({ v: 1, key: 'rt-5', scope, tool: 't', hash: 'h', state: 'done', startedAt: threeDays.toISOString(), finishedAt: threeDays.toISOString(), op: 0, outcome: { status: 'sent', tx_hash: '0x55' } }));
  fs.utimesSync(f5, threeDays, threeDays);
  // the operation clock: 10 days of observed operation
  const meta = JSON.parse(fs.readFileSync(I.metaFileForTest(), 'utf8'));
  fs.writeFileSync(I.metaFileForTest(), JSON.stringify({ ...meta, op: 10 * I.KEY_TTL_MS, lastAt: T - 1000, inserts: 0 }));
  I.maintainForTest(scope, T);
  check('maintenance: a finished record older than 24 h (by the wall clock and the operation clock) is purged', !fs.existsSync(f4));
  check('maintenance: a running record is never purged, however old', fs.existsSync(f3) && (await I.withIdempotency({ key: 'rt-3', scope, tool: 't', params }, fn({ status: 'sent' }))).idempotency?.state === 'in_flight' && runs === 2);
  check('maintenance: a finished record with a transaction hash stays 7 days', fs.existsSync(f5));
  // a clock jump: 30 days forward on the wall clock, but the operation clock advanced by at most an hour
  fs.writeFileSync(I.metaFileForTest(), JSON.stringify({ op: 0, lastAt: T, inserts: 0 }));
  I.maintainForTest(scope, T + 30 * I.KEY_TTL_MS);
  check('a clock jump forwards purges nothing (the operation clock advanced one hour at most)', fs.existsSync(f5) && fs.existsSync(f3) && fs.existsSync(f2));
  fs.writeFileSync(I.metaFileForTest(), JSON.stringify({ op: 10 * I.KEY_TTL_MS, lastAt: T + 30 * I.KEY_TTL_MS, inserts: 0 }));
  I.maintainForTest(scope, T - 5 * I.KEY_TTL_MS);
  check('a clock step backwards purges nothing', fs.existsSync(f5) && fs.existsSync(f3));
  // parked: kept while the approval is pending in approvals.json, whatever the clocks say
  const { createApproval } = await import('../src/approvals.js');
  const ap = createApproval({ kind: 'tx', params: { a: 1 }, summary: 's', valueUsd: 1, reasons: ['r'] });
  const f6 = I.recordFileForTest(scope, 'rt-6');
  fs.writeFileSync(f6, JSON.stringify({ v: 1, key: 'rt-6', scope, tool: 't', hash: 'h', state: 'done', startedAt: oldTime.toISOString(), finishedAt: oldTime.toISOString(), op: 0, approvalId: ap.id, outcome: { status: 'pending_approval', approval_id: ap.id } }));
  fs.utimesSync(f6, oldTime, oldTime);
  fs.writeFileSync(I.metaFileForTest(), JSON.stringify({ op: 10 * I.KEY_TTL_MS, lastAt: T - 1000, inserts: 0 }));
  I.maintainForTest(scope, T);
  check('a parked record is kept while its approval is still pending', fs.existsSync(f6));

  // an outcome committed before a later failure (the firewall after the forward): the key is never released
  let forwards = 0;
  const fwScope = I.firewallScope(null, 'bot');
  const guardLike = async (ctx) => { forwards++; ctx.commit({ jsonrpc: '2.0', id: 1, result: '0xhash' }); throw new Error('ledger is locked'); };
  const fwOpts = { key: 'fw-1', scope: fwScope, tool: 'eth_sendTransaction', params: { to: '0x1' }, releaseOn: (e) => e?.refusal === true, refuse: (reason, idem) => ({ error: { code: -32041, message: reason, data: { idempotency: idem } } }), replay: (o, idem) => ({ ...o, idem }), onError: (message, idem) => ({ error: { code: -32050, message }, idem }) };
  let eFw = null;
  try { await I.withIdempotency(fwOpts, guardLike); } catch (e) { eFw = e; }
  const recFw = I.idempotencyRecord(fwScope, 'fw-1');
  const again = await I.withIdempotency(fwOpts, guardLike);
  check('a post-forward exception cannot release a committed key: the record is done, flagged, and the same key replays the hash', /ledger is locked/.test(eFw?.message) && recFw.state === 'done' && recFw.outcome.result === '0xhash' && recFw.flags?.completion_error && again.result === '0xhash' && again.idem.state === 'replayed' && forwards === 1, JSON.stringify(recFw).slice(0, 200));
  // the real ledger write failing after the forward: the flag that doctor reports
  const ledgerDir = ENV.LEEWAY_LEDGER_LOG;
  const REAL = '0x' + 'ab'.repeat(32);
  const guardReal = async (ctx) => { forwards++; ctx.commit({ jsonrpc: '2.0', id: 1, result: REAL }); try { P.record({ valueUsd: 1, counterparty: '0x1', memo: 'firewall eth_sendTransaction', policy: { decision: 'allow' } }); } catch (e) { ctx.flag('ledger_write_failed', e.message); } return { jsonrpc: '2.0', id: 1, result: REAL }; };
  const saved = fs.readFileSync(ledgerDir);
  fs.rmSync(ledgerDir); fs.mkdirSync(ledgerDir); // the ledger file cannot be appended (EISDIR stands in for ENOSPC / EACCES)
  let first;
  try { first = await I.withIdempotency({ ...fwOpts, key: 'fw-2' }, guardReal); } finally { fs.rmSync(ledgerDir, { recursive: true, force: true }); fs.writeFileSync(ledgerDir, saved); }
  const second = await I.withIdempotency({ ...fwOpts, key: 'fw-2' }, guardReal);
  const h = I.idempotencyHealth();
  check('a ledger write failure after the forward keeps the key completed with ledger_write_failed; the replay returns the hash, doctor reports the gap', first.result === REAL && second.result === REAL && second.idem.state === 'replayed' && forwards === 2 && I.idempotencyRecord(fwScope, 'fw-2').flags?.ledger_write_failed && h.ledgerGaps.some((g) => g.tx === REAL), JSON.stringify(h.ledgerGaps));
  // the red team's shape: a stand-in that forwards, then throws WITHOUT committing (an executor that never learned to
  // commit): the error is recorded, the same key replays it as outcome unknown, the forward count stays 1
  let legacyForwards = 0;
  const legacy = async () => { legacyForwards++; throw new Error('EISDIR: illegal operation on a directory, write'); };
  let eL = null;
  try { await I.withIdempotency({ ...fwOpts, key: 'fw-3' }, legacy); } catch (e) { eL = e; }
  const replayedErr = await I.withIdempotency({ ...fwOpts, key: 'fw-3' }, legacy);
  check('an executor that throws after forwarding without a commit still never forwards twice: the error is kept under the key and replayed as unknown', /EISDIR/.test(eL?.message) && replayedErr.error?.code === -32050 && replayedErr.idem.state === 'replayed' && legacyForwards === 1, JSON.stringify(replayedErr).slice(0, 160));

  // the lock: taken over from a dead holder, never from a live one on a fresh lock
  const lock = path.join(I.idempotencyDir, '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() }));
  const t0 = Date.now();
  await I.withIdempotency({ key: 'rt-7', scope, tool: 't', params }, fn({ status: 'sent' }));
  check('a lock held by a dead process is taken over at once', Date.now() - t0 < 2000 && !fs.existsSync(lock));
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const t1 = Date.now();
  let lockErr = null;
  try { await I.withIdempotency({ key: 'rt-8', scope, tool: 't', params }, fn({ status: 'sent' })); } catch (e) { lockErr = e; }
  check('a fresh lock held by a live process is not taken over (the waiter gives up after its wait, nothing runs)', /store is locked/.test(lockErr?.message) && Date.now() - t1 >= 10_000 && I.idempotencyRecord(scope, 'rt-8') === null, `${Date.now() - t1} ms`);
  fs.rmSync(lock, { force: true });

  // caps: 1 000 records per scope, the oldest finished evicted, running ones never
  const capScope = I.toolScope('cap');
  I.markRunningForTest({ key: 'cap-running', scope: capScope, tool: 't', params });
  const tCap = Date.now();
  for (let i = 0; i < I.MAX_PER_SCOPE + 20; i++) await I.withIdempotency({ key: `cap-${i}`, scope: capScope, tool: 't', params: { i } }, fn({ status: 'blocked', reason: 'cheap refusal' }));
  const names = fs.readdirSync(I.idempotencyDir).filter((n) => /\.json$/.test(n));
  const capPrefix = path.basename(I.recordFileForTest(capScope, 'x')).slice(0, 17);
  const inCap = names.filter((n) => n.startsWith(capPrefix)).length;
  check(`per-scope cap: ${I.MAX_PER_SCOPE + 21} inserts leave at most ${I.MAX_PER_SCOPE} records for the scope, the oldest finished evicted`, inCap <= I.MAX_PER_SCOPE && !fs.existsSync(I.recordFileForTest(capScope, 'cap-0')) && fs.existsSync(I.recordFileForTest(capScope, `cap-${I.MAX_PER_SCOPE + 19}`)), `${inCap} records, ${Date.now() - tCap} ms`);
  check('the running record survived the eviction', fs.existsSync(I.recordFileForTest(capScope, 'cap-running')) && (await I.withIdempotency({ key: 'cap-running', scope: capScope, tool: 't', params }, fn({ status: 'sent' }))).idempotency?.state === 'in_flight');
  check('other scopes were not evicted', fs.existsSync(f2) && fs.existsSync(f5));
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
  check('the same call again with the key: the recorded outcome (compact), nothing signed again', s2.status === 'failed' && s2.idempotency?.state === 'replayed' && s2.reason === s1.reason && /^[0-9a-f]{64}$/.test(s2.result_sha256) && sends() === 1);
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
  // a wrong id under the key is a conflict; the gate itself knows only full ids, so a short id that matches the parked
  // record is passed through, refused by the gate as unknown, and leaves the key parked (nothing ran)
  const wrongId = await call('send_transaction', tx('0.003', { idempotency_key: 'k2', approval_id: 'FFFFFFFFFFFFFFFF' }));
  const shortId = await call('send_transaction', tx('0.003', { idempotency_key: 'k2', approval_id: p1.approval_id.slice(0, 6) }));
  check('another approval id under the key is a conflict; a blocked retry leaves the key parked', wrongId.idempotency?.state === 'conflict' && shortId.status === 'blocked' && !shortId.idempotency && sends() === 2 && I.idempotencyRecord(I.toolScope(null), 'k2').approvalId === p1.approval_id, shortId.reason);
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
  // a damaged record on the server side: refused, not a new key
  const f = I.recordFileForTest(I.toolScope(null), 'k1');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 20));
  const dmg = await call('send_transaction', tx('0.001', { idempotency_key: 'k1' }));
  check('a damaged record on the server refuses the key (fail closed), nothing is signed', dmg.status === 'blocked' && dmg.idempotency?.state === 'store_unreadable' && sends() === 3, dmg.reason);
  const bad = await call('send_transaction', tx('0.001', { idempotency_key: 'has space' }));
  check('an invalid key is refused by the schema before anything runs', bad._isError && sends() === 3, bad._text?.slice(0, 120));
  const long = await call('send_transaction', tx('0.001', { idempotency_key: 'a'.repeat(129) }));
  check('a key over 128 characters is refused', long._isError && sends() === 3);
  // the record never leaks into the ledger entry or the approval parameters
  check('the key is not part of the approval parameters (approvals bind the action, not the key)', !fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8').includes('k2'));
  check('the store is a folder next to approvals.json with one hashed file per record (no key or scope in a name)', fs.statSync(ENV.LEEWAY_IDEMPOTENCY).isDirectory() && fs.readdirSync(ENV.LEEWAY_IDEMPOTENCY).filter((n) => n.endsWith('.json') && !n.startsWith('.')).every((n) => /^[0-9a-f]{16}-[0-9a-f]{32}\.json$/.test(n)));
} catch (e) {
  check(`server run threw: ${e?.stack ?? e}`, false);
} finally {
  await client.close().catch(() => {});
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
console.log(failed ? `\n${failed} idempotency check(s) FAILED` : '\nall idempotency checks passed');
process.exit(failed ? 1 : 0);
