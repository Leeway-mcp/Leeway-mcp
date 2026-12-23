// Idempotency keys on the signing tools (src/idempotency.js): the module alone, then the real MCP server with the chain
// stub (LEEWAY_EXECUTION=on, a throwaway key, every broadcast recorded and refused by the stub): replay, conflict,
// parked with the same approval id, the approved retry once, a process that died between sending and recording
// (the key stays "running": refused, never run again), key validation, expiry and scopes. Red team T regressions: a
// damaged store fails closed, atomic writes with .bak, compact outcomes, running records never expire, no purge on a
// clock jump, the short approval id, an outcome committed before a later failure, caps, the lock; the retest (N1-N5):
// no live record moved away, firewall results kept whole, nothing un-expired evicted, the lock heartbeat, a failed
// commit keeps the key refused. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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
  // the owner approves from the CLI without an owner key: that needs the opt-out npm test sets (1.3.0)
  ...(process.env.LEEWAY_UNKEYED_OWNER && { LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER }),
};
// the module under test reads its paths at import: same files as the server below
Object.assign(process.env, ENV);
// the owner state is anchored before the first ledger entry, as a fresh state folder's first server start anchors it: the
// entries the in-process checks write would otherwise make the spawned server's first start an anchor on a ledger that
// already had entries, which 1.9.0 treats as an owner state started over and bounds by Leeway's defaults (execution off,
// the default limits: docs/AGENT_PROOF.md)
await (await import('../src/ownerstate.js')).evaluateOwnerState({ write: true });
const I = await import('../src/idempotency.js');
const P = await import('../src/policy.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
// waits for children asked to stop (a STOP file) to exit on their own; true when all did within `ms`. Only a child
// still running after that is killed, and the caller's check fails.
const stopAll = async (kids, ms = 60_000) => {
  const exited = (k) => new Promise((r) => (k.exitCode != null || k.signalCode != null ? r() : k.on('exit', r)));
  let timer;
  const ok = await Promise.race([Promise.all(kids.map(exited)).then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), ms); })]);
  clearTimeout(timer);
  if (!ok) { kids.forEach((k) => k.kill()); await Promise.all(kids.map(exited)); }
  return ok;
};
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
  check('a replayed result says so: "Replayed: the recorded outcome of an earlier call with this key; nothing was signed again."', again.note === I.REPLAY_NOTE && /^Replayed: the recorded outcome of an earlier call with this key; nothing was signed again\.$/.test(again.note) && first.note === undefined, again.note);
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
  check('a key left running by a crash (its process gone) is refused as outcome unknown (state "unknown"); nothing runs again', crashed.status === 'blocked' && crashed.idempotency.state === 'unknown' && /outcome unknown/i.test(crashed.reason) && /process is gone/.test(crashed.reason) && runs === 9, crashed.reason);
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

  // red team AM info 3: what a record keeps on disk never holds a URL's path or query, credentials or a key-like subdomain
  {
    const SECRET = 'k3yS3cr3tP4th0123456789abcdef', SUB = '0123456789abcdef0123456789abcdef';
    let e5 = null;
    try { await I.withIdempotency({ key: 'u-8', scope, tool: 't', params }, async () => { runs++; throw new Error(`HTTP request failed. URL: https://user:pw@base-mainnet.example-rpc.com/v2/${SECRET}?apikey=${SECRET} Status: 429; also https://${SUB}.rpc.example.net/x`); }); } catch (e) { e5 = e; }
    const r8 = await I.withIdempotency({ key: 'u-9', scope, tool: 't', params }, fn({ status: 'failed', reason: `node said 503 at https://eth.example-rpc.com/v3/${SECRET}`, note: `retry https://${SUB}.rpc.example.net/?k=${SECRET}` }));
    const disk = [I.recordFileForTest(scope, 'u-8'), I.recordFileForTest(scope, 'u-9')].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    check('AM info 3: a recorded error and a recorded reason / note keep the host (key-like subdomain masked), never the path, query, credentials or the key', /HTTP request failed/.test(e5?.message) && r8.status === 'failed' && !disk.includes(SECRET) && !disk.includes(SUB) && !disk.includes('user:pw') && disk.includes('https://base-mainnet.example-rpc.com/…') && disk.includes('https://….rpc.example.net/…') && disk.includes('https://eth.example-rpc.com/…'), disk.slice(0, 600));
    check('AM info 3: scrubStored keeps text without URLs as it is', I.scrubStored('above per-transaction limit of $5 (0x1234 to merchant.example)') === 'above per-transaction limit of $5 (0x1234 to merchant.example)');
  }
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
  // MPP (test/mpp-e2e found it): the receipt carries the settlement as `reference`, and the result names the challenge, method and
  // settlement; a replay under the key must still say which settlement it was
  const cm = I.compactOutcome({ status: 'paid', protocol: 'mpp', method: 'usdc', intent: 'charge', challenge_id: 'abc', settlement: 'confirmed_onchain', pay_to: '0x2222222222222222222222222222222222222222', valid_until: '1800000000', amount_usd: 0.05, body: 'paid content', receipt: { status: 'success', method: 'usdc', reference: '0x' + 'cd'.repeat(32), challenge_id: 'abc', network: 'eip155:84532', external_id: 'order-1' } });
  check('compact outcome of an MPP payment keeps the receipt reference, challenge, method and settlement (never the body)', cm.receipt?.reference === '0x' + 'cd'.repeat(32) && cm.receipt.status === 'success' && cm.receipt.challenge_id === 'abc' && cm.receipt.network === 'eip155:84532' && cm.challenge_id === 'abc' && cm.method === 'usdc' && cm.intent === 'charge' && cm.settlement === 'confirmed_onchain' && cm.pay_to && cm.valid_until === '1800000000' && !('body' in cm) && !('external_id' in cm.receipt), JSON.stringify(cm));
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
  const fMpp = I.recordFileForTest(scope, 'rt-mpp'); // an MPP payment: the settlement tx is the receipt reference, 3 days old
  fs.writeFileSync(fMpp, JSON.stringify({ v: 1, key: 'rt-mpp', scope, tool: 'x402_pay', hash: 'h', state: 'done', startedAt: threeDays.toISOString(), finishedAt: threeDays.toISOString(), op: 0, outcome: { status: 'paid', protocol: 'mpp', receipt: { status: 'success', reference: '0x' + 'ab'.repeat(32) } } }));
  fs.utimesSync(fMpp, threeDays, threeDays);
  // the operation clock: 10 days of observed operation
  const meta = JSON.parse(fs.readFileSync(I.metaFileForTest(), 'utf8'));
  fs.writeFileSync(I.metaFileForTest(), JSON.stringify({ ...meta, op: 10 * I.KEY_TTL_MS, lastAt: T - 1000, inserts: 0 }));
  I.maintainForTest(scope, T);
  check('maintenance: a finished record older than 24 h (by the wall clock and the operation clock) is purged', !fs.existsSync(f4));
  check('maintenance: a running record is never purged, however old (refused as unknown, never re-run)', fs.existsSync(f3) && (await I.withIdempotency({ key: 'rt-3', scope, tool: 't', params }, fn({ status: 'sent' }))).idempotency?.state === 'unknown' && runs === 2);
  check('maintenance: a finished record with a transaction hash stays 7 days', fs.existsSync(f5));
  check('maintenance: an MPP payment whose receipt reference is a transaction hash stays 7 days too', fs.existsSync(fMpp));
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
  // the ledger file cannot be appended (EISDIR stands in for ENOSPC / EACCES), and neither can the pending-spend journal
  // record() falls back to on such an error since 1.5.4 (Round 1, report 37): the spend can be written nowhere
  const journalPaths = ['.pending.jsonl', '.pending.jsonl.draining'].map((x) => ledgerDir.replace(/\.jsonl$/, x));
  fs.rmSync(ledgerDir); fs.mkdirSync(ledgerDir);
  for (const j of journalPaths) fs.mkdirSync(j, { recursive: true });
  let first;
  try { first = await I.withIdempotency({ ...fwOpts, key: 'fw-2' }, guardReal); } finally { for (const j of journalPaths) fs.rmSync(j, { recursive: true, force: true }); fs.rmSync(ledgerDir, { recursive: true, force: true }); fs.writeFileSync(ledgerDir, saved); }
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

  // red team T N1: a write never moves the live record away; a key with a .tmp / .bak but no live file fails closed
  {
    const k = 'n1-a';
    await I.withIdempotency({ key: k, scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x' + '1'.repeat(64) }));
    const fa = I.recordFileForTest(scope, k);
    const before = fs.statSync(fa, { bigint: true }).ino;
    const rA = await I.withIdempotency({ key: 'n1-b', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x' + '2'.repeat(64) }));
    const fb = I.recordFileForTest(scope, 'n1-b');
    const liveIno = fs.statSync(fb, { bigint: true }).ino, bakIno = fs.statSync(`${fb}.bak`, { bigint: true }).ino;
    I.markRunningForTest({ key: k, scope, tool: 't', params: { other: 1 } }); // a second write of an existing record
    const bakA = fs.statSync(`${fa}.bak`, { bigint: true }).ino;
    check('N1: the .bak is a COPY of the live record (the live file is never renamed away), the live file is replaced by one rename', rA.tx_hash && bakA !== before && liveIno !== bakIno && JSON.parse(fs.readFileSync(`${fa}.bak`, 'utf8')).state === 'done' && !fs.existsSync(`${fa}.tmp`), `${before} ${bakA}`);
    // the crash the red team staged: the live file gone, its .bak and a .tmp left behind
    I.markRunningForTest({ key: 'n1-c', scope, tool: 't', params });
    const fc = I.recordFileForTest(scope, 'n1-c');
    fs.renameSync(fc, `${fc}.bak`); fs.writeFileSync(`${fc}.tmp`, '{}');
    const r0 = runs;
    const rc = await I.withIdempotency({ key: 'n1-c', scope, tool: 't', params }, fn({ status: 'sent' }));
    check('N1: a key with a .bak and a .tmp but no live record is store_unreadable (fail closed), never a new key', rc.status === 'blocked' && rc.idempotency.state === 'store_unreadable' && /interrupted write/.test(rc.reason) && runs === r0, rc.reason);
    fs.rmSync(`${fc}.bak`);
    const rc2 = await I.withIdempotency({ key: 'n1-c', scope, tool: 't', params }, fn({ status: 'sent' }));
    check('N1: a .tmp alone (a first write cut short) refuses the key too', rc2.idempotency?.state === 'store_unreadable' && runs === r0);
    check('N1: doctor names the leftover of an interrupted write', I.idempotencyHealth().corrupt.includes(`${fc}.tmp`) && I.idempotencyLookup(scope, 'n1-c')?.state === 'store_unreadable');
    fs.rmSync(`${fc}.tmp`);
    check('N1: once the owner moved the leftovers away, the key is new again', (await I.withIdempotency({ key: 'n1-c', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xc' }))).tx_hash === '0xc' && runs === r0 + 1);
  }

  // red team T N3: firewall results are kept whole (a signed transaction, a call bundle id), bounded
  {
    const signed = '0x02' + 'f'.repeat(400);
    const c1 = I.compactOutcome({ jsonrpc: '2.0', id: 1, result: signed });
    const c2 = I.compactOutcome({ jsonrpc: '2.0', id: 1, result: { id: '0xbatchid', capabilities: { x: 1 } } });
    const c3 = I.compactOutcome({ jsonrpc: '2.0', id: 1, result: '0x' + 'e'.repeat(I.RESULT_MAX_CHARS) });
    check('N3: an eth_signTransaction result is kept whole (never cut at 200 characters)', c1.result === signed);
    check('N3: a wallet_sendCalls object result keeps its bundle id', c2.result?.id === '0xbatchid' && c2.result.capabilities?.x === 1);
    check('N3: a result above the bound is not kept: result_omitted with its digest, no result', !('result' in c3) && c3.result_omitted === true && /^[0-9a-f]{64}$/.test(c3.result_sha256));
    const fwScope3 = I.firewallScope(null, 'n3');
    const ttl = (k) => { const rec = I.idempotencyRecord(fwScope3, k); return { rec, gone: I.expired({ ...rec, finishedAt: new Date(Date.now() - 2 * I.KEY_TTL_MS).toISOString(), op: 0 }, Date.now(), 10 * I.KEY_TTL_MS) }; };
    await I.withIdempotency({ key: 'n3-sign', scope: fwScope3, tool: 'eth_signTransaction', params }, async () => ({ jsonrpc: '2.0', id: 1, result: signed }));
    check('N3: a kept firewall answer (a signed transaction) gets the 7-day window, not 24 hours', ttl('n3-sign').gone === false && ttl('n3-sign').rec.outcome.result === signed);
  }

  // red team T N5: a commit that throws after the forward leaves the key running (refused), the caller still answers
  {
    const k = 'n5-1';
    let commitErr = null, r0 = runs;
    const res = await I.withIdempotency({ key: k, scope, tool: 't', params, releaseOn: () => true }, async (ctx) => {
      runs++;
      const f = I.recordFileForTest(scope, k);
      const saved = fs.readFileSync(f, 'utf8');
      fs.rmSync(f); fs.mkdirSync(f); // the store cannot take the record now
      try { ctx.commit({ status: 'sent', tx_hash: '0x55' }); } catch (e) { commitErr = e; } finally { fs.rmSync(f, { recursive: true, force: true }); fs.writeFileSync(f, saved); }
      return { status: 'sent', tx_hash: '0x55' };
    });
    const rec = I.idempotencyRecord(scope, k);
    const again = await I.withIdempotency({ key: k, scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xdup' }));
    check('N5: a failed commit is reported to the executor, which still returns its answer to the caller', commitErr && res.tx_hash === '0x55' && runs === r0 + 1);
    check('N5: the key stays running (never completed later, never released) and is refused: nothing runs again', rec?.state === 'running' && again.status === 'blocked' && again.idempotency.state === 'in_flight' && runs === r0 + 1, JSON.stringify(rec).slice(0, 120));
    check('N5: idempotency_commit_failed is in the ledger', ledger().some((e) => e.kind === 'idempotency_commit_failed' && e.target === k));
    // an executor that throws after a failed commit, with a releaseOn that would vouch: still not released
    const k2 = 'n5-2';
    let thrown = null;
    try {
      await I.withIdempotency({ key: k2, scope, tool: 't', params, releaseOn: () => true }, async (ctx) => {
        const f = I.recordFileForTest(scope, k2); const saved = fs.readFileSync(f, 'utf8');
        fs.rmSync(f); fs.mkdirSync(f);
        try { ctx.commit({ status: 'sent', tx_hash: '0x56' }); } catch { /* reported */ } finally { fs.rmSync(f, { recursive: true, force: true }); fs.writeFileSync(f, saved); }
        throw new Error('settle failed');
      });
    } catch (e) { thrown = e; }
    check('N5: a throw after a failed commit never releases the key, whatever releaseOn says', /settle failed/.test(thrown?.message) && I.idempotencyRecord(scope, k2)?.state === 'running');
  }

  // red team T N4: running records: in flight while their process lives and within RUN_MAX_HOLD_MS, else unknown
  {
    const f = I.recordFileForTest(scope, 'n4-old');
    const old = new Date(Date.now() - I.RUN_MAX_HOLD_MS - 60_000).toISOString();
    fs.writeFileSync(f, JSON.stringify({ v: 1, key: 'n4-old', scope, tool: 't', hash: (await import('../src/approvals.js')).hashParams({ tool: 't', params }), state: 'running', startedAt: old, attemptAt: old, pid: process.pid }));
    const r0 = runs;
    const r = await I.withIdempotency({ key: 'n4-old', scope, tool: 't', params }, fn({ status: 'sent' }));
    check('N4: a running record older than RUN_MAX_HOLD_MS (its process alive) is refused as unknown, never re-run', r.idempotency?.state === 'unknown' && runs === r0, r.reason);
  }

  // red team T N4: the lock. Heartbeat; takeover only when the heartbeat is stale AND (the holder is gone OR the lock is
  // older than LOCK_MAX_HOLD_MS); the max hold is well below the waiters' timeout
  check('N4: the lock\'s max hold is well below a waiter\'s timeout', I.LOCK_MAX_HOLD_MS * 2 <= I.LOCK_WAIT_MS);
  const lock = path.join(I.idempotencyDir, '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, nonce: 'x', at: Date.now() - 60_000, hb: Date.now() - 60_000 }));
  const t0 = Date.now();
  await I.withIdempotency({ key: 'rt-7', scope, tool: 't', params }, fn({ status: 'sent' }));
  check('N4: a lock of a dead process with a stale heartbeat is taken over at once', Date.now() - t0 < 2000 && !fs.existsSync(lock), `${Date.now() - t0} ms`);
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, nonce: 'x', at: Date.now(), hb: Date.now() }));
  const t0b = Date.now();
  await I.withIdempotency({ key: 'rt-7b', scope, tool: 't', params }, fn({ status: 'sent' }));
  check('N4: a dead holder with a fresh heartbeat is waited for until the heartbeat is stale, then taken over', Date.now() - t0b >= 2500 && Date.now() - t0b < 10_000 && !fs.existsSync(lock), `${Date.now() - t0b} ms`);
  // a live pid (pid reuse after a crash, or a hung holder) that stopped beating: taken over after the max hold, long
  // before the waiter's own timeout (the red team's waiter threw after 24 s)
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, nonce: 'x', at: Date.now(), hb: Date.now() }));
  const t1 = Date.now();
  let lockErr = null;
  try { await I.withIdempotency({ key: 'rt-8', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x88' })); } catch (e) { lockErr = e; }
  const w1 = Date.now() - t1;
  check('N4: a live pid whose heartbeat is stale is not taken over before the max hold, and is taken over after it (inside the waiter\'s timeout)', !lockErr && w1 >= I.LOCK_MAX_HOLD_MS - 500 && w1 < I.LOCK_WAIT_MS && I.idempotencyRecord(scope, 'rt-8')?.outcome?.tx_hash === '0x88', `${w1} ms ${lockErr?.message ?? ''}`);
  // a live holder that keeps beating is never taken over, however old its lock (a child process holds it for 2 s)
  const holder = spawn(process.execPath, ['-e', `const fs=require('fs');const f=${JSON.stringify(lock)};const at=Date.now()-60000;const w=()=>fs.writeFileSync(f,JSON.stringify({pid:process.pid,nonce:'child',at,hb:Date.now()}));w();const t=setInterval(w,200);setTimeout(()=>{clearInterval(t);process.exit(0)},2000);`], { stdio: 'ignore' });
  for (let i = 0; i < 200 && !fs.existsSync(lock); i++) await new Promise((r) => setTimeout(r, 10));
  const t2 = Date.now();
  let lockErr2 = null;
  try { await I.withIdempotency({ key: 'rt-9', scope, tool: 't', params }, fn({ status: 'sent' })); } catch (e) { lockErr2 = e; }
  const w2 = Date.now() - t2;
  await new Promise((r) => (holder.exitCode != null ? r() : holder.on('exit', r)));
  check('N4: a holder with a fresh heartbeat is never taken over, even with a lock older than the max hold (the waiter got it after the holder stopped)', !lockErr2 && w2 >= 1800, `${w2} ms ${lockErr2?.message ?? ''}`);
  fs.rmSync(lock, { force: true });

  // red team T N2: nothing un-expired is evicted for room. A scope at its quota gets store_full; other scopes are untouched
  const capScope = I.toolScope('cap');
  const victim = await I.withIdempotency({ key: 'cap-victim', scope: capScope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x' + 'a'.repeat(64) }));
  I.markRunningForTest({ key: 'cap-running', scope: capScope, tool: 't', params });
  const tCap = Date.now();
  const capR0 = runs;
  let refusedFull = 0;
  for (let i = 0; i < I.MAX_PER_SCOPE + 5; i++) { const r = await I.withIdempotency({ key: `cap-${i}`, scope: capScope, tool: 't', params: { i } }, fn({ status: 'blocked', reason: 'cheap refusal' })); if (r.idempotency?.state === 'store_full') refusedFull++; }
  const capPrefix = path.basename(I.recordFileForTest(capScope, 'x')).slice(0, 17);
  const inCap = fs.readdirSync(I.idempotencyDir).filter((n) => /\.json$/.test(n) && n.startsWith(capPrefix)).length;
  const victimAgain = await I.withIdempotency({ key: 'cap-victim', scope: capScope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xdup' }));
  check(`N2: ${I.MAX_PER_SCOPE + 5} cheap keyed calls in one scope never evict its live "sent" record: the retry replays it`, victim.tx_hash && victimAgain.idempotency?.state === 'replayed' && victimAgain.tx_hash === victim.tx_hash, `${inCap} records, ${Date.now() - tCap} ms`);
  check('N2: the scope holds its quota and the keys past it are refused with store_full (nothing ran for them)', inCap === I.MAX_PER_SCOPE && refusedFull === 7 && runs === capR0 + I.MAX_PER_SCOPE - 2 && fs.existsSync(I.recordFileForTest(capScope, 'cap-0')), `${inCap} records, ${refusedFull} refused`);
  check('N2: the running record is kept and still refused as unknown', (await I.withIdempotency({ key: 'cap-running', scope: capScope, tool: 't', params }, fn({ status: 'sent' }))).idempotency?.state === 'unknown');
  const full = I.idempotencyHealth();
  check('N2: store_full is in the ledger and doctor warns (a scope at its quota)', ledger().some((e) => e.kind === 'idempotency_refused' && e.by === 'store_full') && full.fullScopes >= 1, JSON.stringify(full.lastFull));
  check('N2: other scopes were not touched', fs.existsSync(f2) && fs.existsSync(f5) && (await I.withIdempotency({ key: 'n2-other', scope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xo' }))).tx_hash === '0xo');
  // the global cap: other scopes filling the store never evict agent A's record; a scope over its share is refused, a
  // scope under it still gets keys, and every scope keeps RESERVED_PER_SCOPE keys (final NEW-3: no global lockout)
  const aScope = I.toolScope('agent-a');
  const aSent = await I.withIdempotency({ key: 'a-victim', scope: aScope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0x' + 'c'.repeat(64) }));
  const fillers = [];
  const now = new Date().toISOString();
  const fillScope = (sc, n) => { for (let i = 0; i < n; i++) { const ff = I.recordFileForTest(sc, `x${i}`); fs.writeFileSync(ff, JSON.stringify({ v: 1, key: `x${i}`, scope: sc, tool: 't', hash: 'h', state: 'done', startedAt: now, finishedAt: now, op: I.operationClock(), outcome: { status: 'blocked' } })); fillers.push(ff); } };
  for (const s of ['b', 'c', 'd', 'e', 'f', 'g']) fillScope(I.toolScope(`agent-${s}`), 900);
  I.maintainForTest(aScope); // the counts are rebuilt from the folder (the fillers were written behind the store's back)
  const total = fs.readdirSync(I.idempotencyDir).filter((n) => /^[0-9a-f]{16}-[0-9a-f]{32}\.json$/.test(n)).length;
  const aAgain = await I.withIdempotency({ key: 'a-victim', scope: aScope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xdup' }));
  const bNew = await I.withIdempotency({ key: 'b-new', scope: I.toolScope('agent-b'), tool: 't', params }, fn({ status: 'sent' }));
  const aNew = await I.withIdempotency({ key: 'a-new', scope: aScope, tool: 't', params }, fn({ status: 'sent', tx_hash: '0xa2' }));
  check('N2: other agents filling the store never evict agent A\'s sent record (the retry replays it)', total >= I.MAX_RECORDS && aSent.tx_hash && aAgain.idempotency?.state === 'replayed' && aAgain.tx_hash === aSent.tx_hash, `${total} records`);
  check('N2: at the global cap a scope over its share is refused (store_full), a scope under it still gets a new key', bNew.idempotency?.state === 'store_full' && /share/.test(bNew.reason) && aNew.tx_hash === '0xa2', bNew.reason);
  // final NEW-3: ten full scopes (more than twice the cap): a brand-new agent still gets keys (its reserve)
  for (const s of ['h', 'i', 'j', 'k', 'l']) fillScope(I.toolScope(`agent-${s}`), 1000);
  I.maintainForTest(aScope);
  const fresh = await I.withIdempotency({ key: 'fresh-1', scope: I.toolScope('agent-fresh'), tool: 't', params }, fn({ status: 'sent', tx_hash: '0xf1' }));
  check(`NEW-3: with ${fillers.length} records in other scopes, a new agent still gets a key (every scope keeps ${I.RESERVED_PER_SCOPE})`, fresh.tx_hash === '0xf1', fresh.reason);
  for (const ff of fillers) fs.rmSync(ff, { force: true });
  I.maintainForTest(aScope);
}

/* ---------------- 1c. red team T final: NEW-1 (completion write fails after the run), NEW-2 (load), NEW-4 (lock race) ---------------- */
{
  const A = await import('../src/adapters/index.js');
  const scope = I.toolScope('final');
  const params = { chain: 'base-sepolia', to: '0x3', value: '1', data: '0x' };
  const text = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
  // the record path turned into a folder while the executor runs: the completion write fails after the "send"
  const breakStore = (k) => { const f = I.recordFileForTest(scope, k); const saved = fs.readFileSync(f, 'utf8'); fs.rmSync(f); fs.mkdirSync(f); return () => { fs.rmSync(f, { recursive: true, force: true }); fs.writeFileSync(f, saved); }; };
  let restore = null;
  const sent = await I.withIdempotency({ key: 'nw1-sent', scope, tool: 'send_transaction', params }, async () => { restore = breakStore('nw1-sent'); return { status: 'sent', tx_hash: '0x' + '9'.repeat(64) }; });
  restore();
  check('NEW-1: a completion write that fails after a send returns the real outcome (the hash) flagged commit_failed, never the store error', sent.status === 'sent' && sent.tx_hash === '0x' + '9'.repeat(64) && sent.commit_failed === true && sent.idempotency?.state === 'commit_failed' && /could not record/.test(sent.note), JSON.stringify(sent).slice(0, 200));
  check('NEW-1: idempotency_commit_failed is in the ledger; the key stays refused (in flight), nothing runs again', ledger().some((e) => e.kind === 'idempotency_commit_failed' && e.target === 'nw1-sent') && (await I.withIdempotency({ key: 'nw1-sent', scope, tool: 'send_transaction', params }, async () => ({ status: 'sent', tx_hash: '0xdup' }))).idempotency?.state === 'in_flight');
  const cs = A.classifyToolResult('send_transaction', text(sent));
  check('NEW-1 (adapter): a commit_failed send stays done with its hash; the model is told not to repeat it', cs.status === 'done' && cs.data.tx_hash === sent.tx_hash && /Do not repeat/.test(A.outcomeForModel(cs)));
  const failedCf = await I.withIdempotency({ key: 'nw1-failed', scope, tool: 'send_transaction', params }, async () => { restore = breakStore('nw1-failed'); return { status: 'failed', reason: 'broadcast refused' }; });
  restore();
  const cf = A.classifyToolResult('send_transaction', text(failedCf));
  check('NEW-1 (adapter): any other status under commit_failed is failed / outcome unknown, never "nothing was sent"', cf.status === 'failed' && cf.unknown && !/Nothing was signed or sent/.test(A.outcomeForModel(cf)), cf.reason);
  let thrown = null;
  try { await I.withIdempotency({ key: 'nw1-err', scope, tool: 'x402_pay', params }, async () => { restore = breakStore('nw1-err'); throw new Error('merchant gone after paying'); }); } catch (e) { thrown = e; }
  restore();
  const ce = A.classifyToolResult('x402_pay', { isError: true, content: [{ type: 'text', text: `Error: ${thrown?.message}` }] });
  check('NEW-1: an executor error whose record cannot be written is thrown as outcome unknown (the adapter reads failed / unknown)', thrown?.outcomeUnknown === true && /merchant gone/.test(thrown.message) && /could not be recorded/.test(thrown.message) && ce.status === 'failed' && ce.unknown, thrown?.message);
  const storeErr = A.classifyToolResult('send_transaction', { isError: true, content: [{ type: 'text', text: 'Error: idempotency store is locked: /x/.lock' }] });
  check('NEW-1 (adapter): an error naming the idempotency store is failed / outcome unknown', storeErr.status === 'failed' && storeErr.unknown);
  // a release (vouched error) whose write fails: the vouched error is still the answer, the key stays refused
  let rel = null;
  try { await I.withIdempotency({ key: 'nw1-rel', scope, tool: 't', params, releaseOn: () => true }, async () => { restore = breakStore('nw1-rel'); throw new Error('refused before sending'); }); } catch (e) { rel = e; }
  restore();
  check('NEW-1: a release that cannot be written still answers with the vouched error; the key stays refused', /refused before sending/.test(rel?.message) && !rel.outcomeUnknown && I.idempotencyRecord(scope, 'nw1-rel')?.state === 'running');

  // NEW-2: an agent at its quota, its records old enough to be examined, flooding refused calls from 6 processes: the
  // other agents' keyed calls stay fast (no scan or lock on the refused path)
  const evil = I.firewallScope('evil', 'evil');
  const old = new Date(Date.now() - 2 * I.KEY_TTL_MS);
  const fat = '0x' + 'f'.repeat(4096);
  const evilFiles = [];
  for (let i = 0; i < I.MAX_PER_SCOPE; i++) { const ff = I.recordFileForTest(evil, `s${i}`); fs.writeFileSync(ff, JSON.stringify({ v: 1, key: `s${i}`, scope: evil, tool: 't', hash: 'h', state: 'done', startedAt: old.toISOString(), finishedAt: old.toISOString(), op: 0, outcome: { jsonrpc: '2.0', id: 1, result: fat } })); fs.utimesSync(ff, old, old); evilFiles.push(ff); }
  I.maintainForTest(evil);
  const t0 = Date.now();
  const r0 = await I.withIdempotency({ key: 'evil-0', scope: evil, tool: 't', params }, async () => ({ status: 'sent' }));
  const oneRefusal = Date.now() - t0;
  // the loops stop on their own when STOP2 appears, between two calls: a process killed in the middle of a ledger write
  // would leave its lock behind for the next test (red team AK-1)
  const STOP2 = path.join(ROOT, 'new2-stop');
  // Each loop counts what the refused path touches: writes of the store's lock file (taking it, or waiting for it) and
  // listings of the store folder (a scan), and writes them to its report when it stops. Those counts are the claim; the
  // other agents' time is shown but not checked: on Linux their fsync waits for the journal the refused calls' ledger
  // lines fill (ext4), so it measures the file system, not the lock (p95 over 800 ms on a busy machine, no lock taken)
  const LOCK = path.join(ENV.LEEWAY_IDEMPOTENCY, '.lock');
  const report = (j) => path.join(ROOT, `new2-loop-${j}.json`);
  const loops = Array.from({ length: 6 }, (_, j) => spawn(process.execPath, ['--input-type=module', '-e', `const { default: fs } = await import('node:fs'); const path = await import('node:path'); const n = { locks: 0, scans: 0, calls: 0 }; const wf = fs.writeFileSync, rd = fs.readdirSync; fs.writeFileSync = function (p, ...a) { if (path.resolve(String(p)) === ${JSON.stringify(path.resolve(LOCK))}) n.locks++; return wf.call(this, p, ...a); }; fs.readdirSync = function (p, ...a) { if (path.resolve(String(p)) === ${JSON.stringify(path.resolve(ENV.LEEWAY_IDEMPOTENCY))}) n.scans++; return rd.call(this, p, ...a); }; const I = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'idempotency.js')).href)}); const s = I.firewallScope('evil', 'evil'); for (let i = 0; !fs.existsSync(${JSON.stringify(STOP2)}); i++) { await I.withIdempotency({ key: 'y${j}x' + i, scope: s, tool: 't', params: {} }, async () => ({ status: 'sent' })); n.calls++; } wf(${JSON.stringify(report(j))}, JSON.stringify(n));`], { env: process.env, stdio: 'ignore' }));
  await new Promise((r) => setTimeout(r, 1500));
  // the other agents' calls: how often they found the lock taken (each try that fails waits 10 ms)
  let victimBusy = 0;
  const wfMain = fs.writeFileSync;
  fs.writeFileSync = function (p, d, o, ...rest) {
    try { return wfMain.call(this, p, d, o, ...rest); } catch (e) { if (p === LOCK && o?.flag === 'wx' && e.code === 'EEXIST') victimBusy++; throw e; }
  };
  const times = [];
  let threw = 0;
  try {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const t = Date.now();
      try { await I.withIdempotency({ key: `victim-${i}`, scope: I.toolScope('victim'), tool: 't', params }, async () => ({ status: 'sent', tx_hash: '0x1' })); times.push(Date.now() - t); } catch { threw++; }
    }
  } finally { fs.writeFileSync = wfMain; }
  fs.writeFileSync(STOP2, '');
  const loopsStopped = await stopAll(loops);
  const reports = loops.map((_, j) => { try { return JSON.parse(fs.readFileSync(report(j), 'utf8')); } catch { return null; } });
  const sum = (k) => reports.reduce((a, r) => a + (r?.[k] ?? 0), 0);
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95) - 1] ?? Infinity;
  check(`NEW-2: a scope at its quota is refused without a scan (${oneRefusal} ms); 6 refusal loops (${sum('calls')} refused calls) never take the lock or scan, and the other agents' calls never wait for the lock (p95 ${p95} ms, not checked: file system time)`,
    r0.idempotency?.state === 'store_full' && oneRefusal < 100 && threw === 0 && loopsStopped && reports.every(Boolean) && sum('calls') >= 60 && sum('locks') === 0 && sum('scans') === 0 && victimBusy === 0,
    `refused calls ${sum('calls')}, lock writes ${sum('locks')}, scans ${sum('scans')}, other agents found the lock taken ${victimBusy} time(s), threw ${threw}, max ${times[times.length - 1]} ms${loopsStopped ? '' : ', a loop did not stop when asked'}${reports.every(Boolean) ? '' : ', a loop wrote no report'}`);
  for (const ff of evilFiles) fs.rmSync(ff, { force: true });
  I.maintainForTest(evil);

  // NEW-4: K processes released together on a stale lock of a dead holder, many rounds: one run per key, never two
  const K = 4, N = 30;
  const S = fs.mkdtempSync(path.join(ROOT, 'race-'));
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)']).stdout.toString().trim());
  const racer = `import fs from 'node:fs'; import path from 'node:path';
const I = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'idempotency.js')).href)}); const S = ${JSON.stringify(S)};
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
rounds: for (let i = 0; i < ${N}; i++) {
  while (!fs.existsSync(path.join(S, 'go-' + i))) { if (fs.existsSync(path.join(S, 'stop'))) break rounds; nap(1); }
  try { await I.withIdempotency({ key: 'race' + i, scope: I.toolScope('race'), tool: 't', params: {} }, async () => { fs.appendFileSync(path.join(S, 'runs-' + i), process.pid + '\\n'); return { status: 'sent' }; }); } catch (e) { fs.appendFileSync(path.join(S, 'err'), e.message.slice(0, 120) + '\\n'); }
  fs.writeFileSync(path.join(S, 'done-' + i + '-' + process.pid), '');
}`;
  const kids = Array.from({ length: K }, () => spawn(process.execPath, ['--input-type=module', '-e', racer], { env: process.env, stdio: 'ignore' }));
  await new Promise((r) => setTimeout(r, 1500));
  let doubles = 0, none = 0;
  const lockF = path.join(I.idempotencyDir, '.lock');
  for (let i = 0; i < N; i++) {
    const t = Date.now();
    fs.writeFileSync(lockF, JSON.stringify({ pid: dead, nonce: 'deadbeef', at: t - 20_000, hb: i % 2 ? t - 3_000 + 15 : t - 5_000 }));
    fs.writeFileSync(path.join(S, 'go-' + i), '');
    const until = Date.now() + 40_000;
    while (fs.readdirSync(S).filter((n) => n.startsWith(`done-${i}-`)).length < K && Date.now() < until) await new Promise((r) => setTimeout(r, 2));
    let n = 0;
    try { n = fs.readFileSync(path.join(S, 'runs-' + i), 'utf8').trim().split('\n').length; } catch { /* */ }
    if (n > 1) doubles++;
    if (n === 0) none++;
  }
  fs.writeFileSync(path.join(S, 'stop'), '');
  const kidsStopped = await stopAll(kids);
  check(`NEW-4: ${K} processes released ${N} times on a stale lock of a dead holder: every key ran exactly once`, doubles === 0 && none === 0 && !fs.existsSync(lockF) && kidsStopped, `double runs ${doubles}, keys never run ${none}${kidsStopped ? '' : ', a racer did not stop when asked'}`);
  fs.rmSync(lockF, { force: true });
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
  check('crash between send and record: the key is refused as outcome unknown, nothing is signed', c1.status === 'blocked' && c1.idempotency?.state === 'unknown' && /outcome unknown/i.test(c1.reason) && sends() === 3, c1.reason);
  check('the refusals are in the ledger with the key', ledger().some((e) => e.kind === 'idempotency_refused' && /k3/.test(e.reason ?? '') && e.by === 'unknown'));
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
  // red team T final NEW-1 through the real MCP server: the executor signed and tried to broadcast, then its record
  // could not be completed (the record path turned into a folder while it ran). The tool answers with the real outcome
  // flagged commit_failed, never a store error; the adapter reads it as outcome unknown; the key stays refused
  const A = await import('../src/adapters/index.js');
  const breakWhenRunning = (file) => {
    let stop = false, restore = null;
    (async () => {
      while (!stop) {
        try { const t = fs.readFileSync(file, 'utf8'); if (JSON.parse(t).state === 'running') { fs.rmSync(file); fs.mkdirSync(file); restore = () => { fs.rmSync(file, { recursive: true, force: true }); fs.writeFileSync(file, t); }; break; } } catch { /* not there yet */ }
        await new Promise((r) => setImmediate(r));
      }
    })();
    return () => { stop = true; restore?.(); return Boolean(restore); };
  };
  const sendsBeforeNc = sends();
  let undo = breakWhenRunning(I.recordFileForTest(I.toolScope(null), 'nc-1'));
  const nc1 = await call('send_transaction', tx('0.001', { idempotency_key: 'nc-1' }));
  const broke1 = undo();
  check('NEW-1 (MCP): a record that cannot be completed after the send: the tool returns the real outcome flagged commit_failed, not a store error', broke1 && !nc1._isError && nc1.status === 'failed' && nc1.commit_failed === true && nc1.idempotency?.state === 'commit_failed' && sends() === sendsBeforeNc + 1, JSON.stringify(nc1).slice(0, 220));
  const nc1c = A.classifyToolResult('send_transaction', { content: [{ type: 'text', text: JSON.stringify(nc1) }] });
  check('NEW-1 (MCP): the adapter reads it as failed / outcome unknown, never "nothing was signed or sent"', nc1c.status === 'failed' && nc1c.unknown && !/Nothing was signed or sent/.test(A.outcomeForModel(nc1c)), nc1c.reason);
  const nc1b = await call('send_transaction', tx('0.001', { idempotency_key: 'nc-1' }));
  check('NEW-1 (MCP): idempotency_commit_failed is in the ledger and the same key is refused, nothing signed again', ledger().some((e) => e.kind === 'idempotency_commit_failed' && e.target === 'nc-1') && nc1b.status === 'blocked' && ['in_flight', 'unknown'].includes(nc1b.idempotency?.state) && sends() === sendsBeforeNc + 1, JSON.stringify(nc1b).slice(0, 160));
  // the same through an adapter guard routing the real server's tool
  const { tools: listedTools } = await client.listTools();
  const shim = { listTools: async () => listedTools, callTool: async (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 120000 }) };
  const guard = A.createLeewayGuard({ client: shim });
  const gArgs = { chain: 'base-sepolia', to: RECIP, value: '0.001' };
  const gKey = A.idempotencyKeyFor('send_transaction', A.canonicalJson(gArgs), 'nc-call-1');
  undo = breakWhenRunning(I.recordFileForTest(I.toolScope(null), gKey));
  const g1 = await guard.run('send_transaction', gArgs, { key: 'nc-call-1' });
  const broke2 = undo();
  check('NEW-1 (adapter guard, real server): the call ran, its record could not be completed: failed / outcome unknown with the check-first wording', broke2 && g1.status === 'failed' && g1.unknown && /check/.test(g1.reason) && sends() === sendsBeforeNc + 2 && guard.recall('nc-call-1')?.idempotencyKey === gKey, JSON.stringify(g1).slice(0, 220));
} catch (e) {
  check(`server run threw: ${e?.stack ?? e}`, false);
} finally {
  await client.close().catch(() => {});
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
console.log(failed ? `\n${failed} idempotency check(s) FAILED` : '\nall idempotency checks passed');
process.exit(failed ? 1 : 0);
