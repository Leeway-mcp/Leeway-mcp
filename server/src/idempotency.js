// Idempotency keys for the signing paths: the MCP tools send_transaction, execute_swap, x402_pay and revoke_allowance,
// and the Leeway Firewall's sends (eth_sendTransaction, eth_signTransaction, eth_sendRawTransaction, wallet_sendCalls).
//
// A client that may lose the answer to a signing call (a timeout, a broken connection, a crash of its own process)
// cannot know whether Leeway ran it. With an optional, client-supplied `idempotency_key` it can ask the same call
// again and get the recorded outcome instead of a second spend:
//
//   first call with key K        the call runs; its outcome (sent / paid / failed / blocked / parked with its
//                                approval id) is recorded under K, bound to the exact arguments
//   same key, same arguments     the recorded outcome comes back; nothing runs again. A parked call stays parked with
//                                the SAME approval id (no second request to the owner); presenting that approval id
//                                with the same key runs the approved retry, once, and records its outcome. A parked
//                                call whose approval was settled unused (voided, 1.11: an x402_mcp_pay approval refused
//                                for other pins than it was asked against) is released: the same key runs the call again
//                                (a fresh request for the owner), never the parked one with the settled approval id
//   same key, other arguments    refused and recorded in the ledger (idempotency_refused): a key covers one call
//   key still "running"          refused: the first call is in flight, or the process died between sending and
//                                recording. Nothing runs again; the client checks the ledger, the approvals or the
//                                explorer, then uses a new key. Fail closed: never "nothing was sent"
//
// The store (red team T): one small file per (scope, key) in a folder next to approvals.json (LEEWAY_IDEMPOTENCY).
// A write goes to a tmp file (fsync), copies the live version to .bak, then replaces the live file in one rename: the
// live file is never moved away, so a crash leaves the old or the new version, never none. A record that cannot be
// read, or a key with a .tmp / .bak but no live file (an interrupted write), refuses its key (never "unknown key": a
// damaged store fails closed) and is reported by `doctor`. The decision (new / replay / resume / refuse) runs under a
// cross-process lock that names its holder's pid and carries a heartbeat; it is taken over only when the heartbeat is
// stale AND the holder is gone or has held it longer than LOCK_MAX_HOLD_MS (well below a waiter's LOCK_WAIT_MS). The
// record is written as `running` BEFORE the call runs and completed after, and an executor can commit the outcome the
// moment it knows it (the firewall does, right after the upstream answered, before any ledger write), so a later
// failure can never release the key; a commit that fails leaves the key running (refused, `idempotency_commit_failed`
// in the ledger). A running record whose process is gone, or older than RUN_MAX_HOLD_MS, is refused as `unknown`.
// Records hold a compact outcome (status, hashes, approval id, a short reason, a digest of the full result), never paid
// content or simulation details; a JSON-RPC result is kept whole up to RESULT_MAX_CHARS, else only as its digest (a
// replay then answers "outcome retained only as a hash", never a success with altered data).
//
// A signed payment header x402_authorize handed out (outcome `result` with a `valid_until`, 1.11 "Pay from code"), and the
// signed payload x402_mcp_pay hands out (status authorized, `result` the payload), are kept only while the merchant can
// still settle it (red team 1.11 RT-7): HEADER_GRACE_MS after its valid_until (minutes, as
// Leeway signs x402 authorizations for at most 300 s) it is taken out of the record and its .bak, and the record stays
// as a tombstone for the usual 24 hours: the same key replays "authorized, header expired", never a second payment.
// The deadlines are listed in the meta file and swept on the next store operation and by a timer in the process that
// wrote them; a replay or lookup past the deadline never returns the header, even before the sweep.
// Lifetime: a `running` record is never purged by time. A finished record goes 24 hours after it finished; one that
// names a transaction, keeps a firewall answer or recorded an error (outcome unknown) stays 7 days; a parked one stays
// until its approval is settled (used, denied, expired, gone). The clock is not trusted alone: a step backwards, or a
// jump forwards of more than a day since the store was last written, purges nothing. Only expired records are ever
// dropped: a scope holding MAX_PER_SCOPE records (or more than its share of a store at MAX_RECORDS) gets no new key
// (`store_full`, a ledger event, a `doctor` warning) until its own records expire; nothing is evicted for room.
// Keys are scoped: in multi-agent mode to the agent, at the firewall also to the client name.
//
// What the key is NOT: it never widens anything. The approval, the ledger reservation and single use work exactly as
// without it; a replayed outcome is the outcome that was recorded, and a conflict or an unknown state is a refusal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runWithIdempotencyKey } from './idempotency-context.js';
import { recordEvent, ledgerApprovalVoid } from './policy.js';
import { hashParams, getApprovalRecord } from './approvals.js';
import { scrubRpcUrls } from './data.js';
import { maskKeyHost } from './rpcenv.js';

const env = process.env;
const approvalsFile = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
/** The store: a folder of one JSON file per (scope, key). */
export const idempotencyDir = env.LEEWAY_IDEMPOTENCY || path.join(path.dirname(approvalsFile), 'idempotency');
/** Client-supplied keys: 1 to 128 characters, letters, digits, "_", ".", ":" or "-" (the first one a letter or digit). */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const KEY_RULE = 'an idempotency key is 1 to 128 characters: letters, digits, "_", ".", ":" or "-"';
/** How long a finished record answers for its call (longer with a transaction hash, open-ended while running or parked). */
export const KEY_TTL_MS = 24 * 3600_000;
/** How long after its valid_until a handed-out payment header stays in its record (x402_authorize, red team 1.11 RT-7). */
export const HEADER_GRACE_MS = 60_000;
export const TX_TTL_MS = 7 * 24 * 3600_000;
export const MAX_RECORDS = 5000;
export const MAX_PER_SCOPE = 1000;
/** A JSON-RPC result (a signed transaction, a call bundle id) is kept whole up to this many characters; above, as a digest. */
export const RESULT_MAX_CHARS = 262_144;
/** The lock: held for a few file operations; taken over only after LOCK_MAX_HOLD_MS (or a gone holder) with a stale heartbeat. */
export const LOCK_MAX_HOLD_MS = 10_000;
export const LOCK_WAIT_MS = 30_000;
const LOCK_BEAT_MS = 500, LOCK_BEAT_STALE_MS = 3_000;
/** A `running` record older than this (or whose process is gone) is refused as `unknown`: the call stopped unrecorded. */
export const RUN_MAX_HOLD_MS = 15 * 60_000;
/** Every scope keeps this many keys that a full store never takes away (a new agent always gets keys). */
export const RESERVED_PER_SCOPE = 50;
/** Expiry passes: at most one per SCAN_EVERY_MS across processes, each holding the lock for SCAN_BUDGET_MS at most. */
export const SCAN_EVERY_MS = 60_000;
const SCAN_BUDGET_MS = 150;
// a pass always examines at least this many records (a slow folder listing never stalls expiry), then stops on budget
const SCAN_MIN_CHUNK = 16;
const LOCK_BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const ensureDir = () => fs.mkdirSync(idempotencyDir, { recursive: true, mode: 0o700 });
/** The record file of (scope, key): the scope and the key hashed, so a file name never carries either. */
const fileOf = (scope, key) => path.join(idempotencyDir, `${sha(scope ?? '').slice(0, 16)}-${sha(key).slice(0, 32)}.json`);
const metaFile = () => path.join(idempotencyDir, '.meta.json');
const RECORD_NAME = /^[0-9a-f]{16}-[0-9a-f]{32}\.json$/;

/** Read one record: { rec } (null rec when absent) or { corrupt: true, error } when the file exists and cannot be read. */
function readRecord(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') return { corrupt: true, error: `${e.code ?? e.message}` };
    // no live file: a new key, unless an interrupted write left its .tmp or .bak (red team T N1): then fail closed
    const left = leftovers(file);
    return left.length ? { corrupt: true, error: `no record file, but ${left.join(' and ')} left by an interrupted write` } : { rec: null };
  }
  try {
    const rec = JSON.parse(text);
    if (!rec || typeof rec !== 'object' || typeof rec.key !== 'string' || typeof rec.hash !== 'string' || !['running', 'done'].includes(rec.state)) return { corrupt: true, error: 'not a record' };
    return { rec };
  } catch (e) { return { corrupt: true, error: `unreadable JSON (${String(e.message).slice(0, 60)})` }; }
}
const TMP = (file) => `${file}.tmp`, BAK = (file) => `${file}.bak`;
const leftovers = (file) => [TMP(file), BAK(file)].filter((f) => fs.existsSync(f)).map((f) => `its ${f.slice(-4)}`);
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']); // Windows: a scanner or reader holding the file a moment
/**
 * Write one record, mode 0600 (red team T N1): the new version to a tmp file (fsync), the live version COPIED to .bak,
 * then the tmp renamed over the live file. The rename replaces the live file in one step (POSIX rename(2); Windows
 * MoveFileEx with REPLACE_EXISTING): the live file is never moved away, so a crash leaves the old or the new version.
 * Writes happen under the lock only, so one tmp name per record is enough.
 */
/** The lock this process holds still carries its nonce: a displaced holder must not write (red team T final NEW-4). */
function assertHeld() {
  if (held && readLock(held.lock)?.nonce !== held.nonce) throw new Error('idempotency store lock lost to another process: nothing was written');
}
function writeRecord(file, rec) {
  ensureDir();
  assertHeld();
  const tmp = TMP(file);
  try { fs.rmSync(tmp, { force: true }); } catch { /* opened exclusively below */ }
  const fd = fs.openSync(tmp, 'wx', 0o600); // exclusive: never follows a planted link
  try { fs.writeSync(fd, JSON.stringify(rec)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (fs.existsSync(file)) fs.copyFileSync(file, BAK(file)); } catch { /* the .bak is best effort */ }
  try { assertHeld(); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* */ } throw e; }
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); break; } catch (e) { if (!RETRY.has(e.code) || i >= 5) throw e; sleepMs(20); }
  }
  if (process.platform !== 'win32') { try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* best effort */ } }
}
/** Remove a record: its .tmp and .bak first, the live file last (a crash in between leaves a readable record). */
const removeRecord = (file) => { for (const f of [TMP(file), BAK(file), file]) try { fs.rmSync(f, { force: true }); } catch { /* gone */ } };

// cross-process lock around every decision (red team T N4): a file holding { pid, nonce, at, hb }, created exclusively.
// The holder refreshes `hb` (the heartbeat) during long passes. A waiter takes it over only when the heartbeat is stale
// AND (the holder's pid is gone OR the lock is older than LOCK_MAX_HOLD_MS), so a crashed holder whose pid was reused
// blocks for LOCK_MAX_HOLD_MS at most, well inside LOCK_WAIT_MS. A takeover renames the lock to a unique name first and
// puts it back, by an exclusive create only, if what it moved is not the lock it judged; a holder writes a record only
// while the lock still carries its nonce, and removes the lock only then.
export const pidAlive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
let held = null; // { lock, nonce, at, beatAt } while this process holds the lock
const lockBody = (h, hb) => JSON.stringify({ pid: process.pid, nonce: h.nonce, at: h.at, hb });
/** Refresh the heartbeat of the lock this process holds (cheap: at most every LOCK_BEAT_MS). */
function beat() {
  if (!held) return;
  const t = Date.now();
  if (t - held.beatAt < LOCK_BEAT_MS) return;
  held.beatAt = t;
  if (readLock(held.lock)?.nonce !== held.nonce) return; // taken over (this holder hung): never overwrite another's lock
  try { fs.writeFileSync(held.lock, lockBody(held, t), { mode: 0o600 }); } catch { /* best effort */ }
}
/** What a lock file says: { raw, pid, nonce, at, hb } (times fall back to the file's mtime), or null when absent. */
function readLock(file) {
  let raw, mtime;
  try { raw = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { return null; }
  let j = null;
  try { j = JSON.parse(raw); } catch { /* being written, or damaged: judged by its mtime */ }
  const num = (v) => (Number.isFinite(v) ? v : mtime);
  return { raw, pid: Number.isInteger(j?.pid) ? j.pid : null, nonce: typeof j?.nonce === 'string' ? j.nonce : null, at: num(j?.at), hb: num(j?.hb ?? j?.at) };
}
function takeoverAllowed(seen, t) {
  if (t - Math.max(seen.hb, seen.at) <= LOCK_BEAT_STALE_MS) return false; // a fresh heartbeat: never
  const gone = seen.pid != null && seen.pid !== process.pid && !pidAlive(seen.pid);
  return gone || t - seen.at > LOCK_MAX_HOLD_MS;
}
function takeOver(lock, seen) {
  const aside = `${lock}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.stale`;
  try { fs.renameSync(lock, aside); } catch { return; } // gone or raced: retry the create
  let moved = null;
  try { moved = fs.readFileSync(aside, 'utf8'); } catch { /* */ }
  if (moved !== seen.raw) {
    // another waiter took over first and this rename moved ITS fresh lock: put it back, but only by an exclusive
    // create (link, else open "wx"), never by a rename that could replace a lock a third waiter made meanwhile
    // (red team T final NEW-4). If a newer lock won, the displaced holder sees its nonce gone and writes nothing
    let back = false;
    try { fs.linkSync(aside, lock); back = true; } catch (e) { if (e.code === 'EEXIST') back = true; }
    if (!back && moved != null) { try { fs.writeFileSync(lock, moved, { flag: 'wx', mode: 0o600 }); } catch { /* a newer lock exists */ } }
  }
  try { fs.rmSync(aside, { force: true }); } catch { /* */ }
}
function locked(fn) {
  ensureDir();
  const lock = path.join(idempotencyDir, '.lock');
  const start = Date.now();
  const me = { lock, nonce: crypto.randomBytes(8).toString('hex'), at: 0, beatAt: 0 };
  for (;;) {
    const t = Date.now();
    me.at = t; me.beatAt = t;
    try { fs.writeFileSync(lock, lockBody(me, t), { flag: 'wx', mode: 0o600 }); break; } catch (e) {
      if (!LOCK_BUSY.has(e.code)) throw e; // Windows reports a lock file that is being deleted as EPERM/EBUSY
      const seen = readLock(lock);
      if (seen && takeoverAllowed(seen, t)) takeOver(lock, seen);
      if (t - start > LOCK_WAIT_MS) throw new Error(`idempotency store is locked: ${lock}${seen?.pid ? ` (held by pid ${seen.pid}, heartbeat ${Math.round((t - seen.hb) / 1000)} s ago)` : ''}`);
      sleepMs(10);
    }
  }
  held = me;
  try { return fn(); } finally {
    held = null;
    const cur = readLock(lock);
    if (cur && cur.nonce === me.nonce) { try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } }
  }
}

/** The scope an MCP tool call runs in: the bound agent (multi-agent mode) or the single-agent server. */
export const toolScope = (agentBindId) => (agentBindId != null && agentBindId !== '' ? `agent:${agentBindId}` : 'agent:');
/** The scope a firewall request runs in: the authenticated agent and the client token's name. */
export const firewallScope = (agentBindId, client) => `${toolScope(agentBindId)}|client:${client ?? ''}`;

const info = (r, state, key) => ({ key, state, ...(r?.startedAt && { started_at: r.startedAt }), ...(r?.finishedAt && { finished_at: r.finishedAt }), ...(r?.approvalId && { approval_id: r.approvalId }), ...(r?.flags && Object.keys(r.flags).length && { flags: Object.keys(r.flags) }) });
// Text a record keeps on disk (reasons, notes, errors, flags) never keeps an RPC override or another endpoint that may
// carry an API key, nor any URL's path, query or credentials, nor a subdomain that looks like a key: scrubbed before the
// cut, so a secret is never left half visible (red team AM, info 3)
const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)(?:[^\s/?#@"<>]*@)?([^\s/?#"<>]+)([^\s"<>]*)/gi;
export const scrubStored = (v) => scrubRpcUrls(String(v)).replace(URL_IN_TEXT, (m, scheme, host, rest) => `${scheme}${maskKeyHost(host)}${rest && rest !== '/' ? '/…' : ''}`);
const cut = (v, n) => (v == null ? undefined : scrubStored(String(v).slice(0, 4 * n)).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n));
const stable = (v) => { try { return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)) ?? 'undefined'; } catch { return 'unserializable'; } };

/**
 * The compact outcome kept in a record: what a client needs to know what happened (status, hashes, approval id, a
 * short reason, the receipt's transaction: x402 `transaction`, MPP `reference` with the challenge and settlement) and
 * a digest of the full result; never paid content, bodies or simulations.
 * JSON-RPC answers (the firewall) keep `result` WHOLE (a hash, a signed transaction, a call bundle id or object) up to
 * RESULT_MAX_CHARS, never cut: a replay returns exactly what the first answer said. A larger result is kept only as its
 * digest (`result_omitted`), and the firewall answers its replay with -32050 "outcome retained only as a hash", never
 * a success with altered data (red team T N3). Errors are kept trimmed.
 */
export function compactOutcome(result) {
  if (result == null || typeof result !== 'object' || Array.isArray(result)) return { value: typeof result === 'string' ? cut(result, 200) : result ?? null, result_sha256: sha(stable(result)) };
  const o = { result_sha256: sha(stable(result)) };
  for (const k of ['status', 'tx_hash', 'hash', 'user_op_hash', 'onchain_status', 'approval_id', 'approved_by', 'approval_used', 'broadcast', 'http_status', 'protocol', 'scheme', 'network', 'amount_usd', 'charged_usd', 'value_usd', 'expires_at', 'step', 'jsonrpc', 'id', 'method', 'intent', 'challenge_id', 'settlement', 'pay_to', 'valid_until', 'merchant']) if (result[k] !== undefined && (typeof result[k] !== 'object' || result[k] === null)) o[k] = typeof result[k] === 'string' ? cut(result[k], 200) : result[k];
  for (const k of ['reason', 'note', 'next']) if (typeof result[k] === 'string') o[k] = cut(result[k], 500);
  if (Array.isArray(result.reasons)) o.reasons = result.reasons.slice(0, 5).map((r) => cut(r, 200));
  if (result.receipt && typeof result.receipt === 'object') o.receipt = { ...(result.receipt.success !== undefined && { success: result.receipt.success }), ...(result.receipt.transaction && { transaction: cut(result.receipt.transaction, 200) }), ...(result.receipt.network && { network: cut(result.receipt.network, 80) }), ...(typeof result.receipt.reference === 'string' && { reference: cut(result.receipt.reference, 200) }), ...(typeof result.receipt.status === 'string' && { status: cut(result.receipt.status, 32) }), ...(typeof result.receipt.challenge_id === 'string' && { challenge_id: cut(result.receipt.challenge_id, 80) }) };
  if (result.result !== undefined) {
    const text = typeof result.result === 'string' ? result.result : stable(result.result);
    if (text.length <= RESULT_MAX_CHARS && text !== 'unserializable') o.result = typeof result.result === 'string' ? result.result : JSON.parse(text);
    else { o.result_omitted = true; o.result_type = Array.isArray(result.result) ? 'array' : result.result === null ? 'null' : typeof result.result; o.result_chars = text.length; }
  }
  if (result.error && typeof result.error === 'object') {
    const d = result.error.data && typeof result.error.data === 'object' ? result.error.data : null;
    o.error = { code: result.error.code, message: cut(result.error.message, 500), ...(d && { data: { ...(d.leeway !== undefined && { leeway: d.leeway }), ...(d.approval_id && { approval_id: cut(d.approval_id, 32) }), ...(d.reason && { reason: cut(d.reason, 500) }), ...(Array.isArray(d.reasons) && { reasons: d.reasons.slice(0, 5).map((r) => cut(r, 200)) }), ...(d.expires_at && { expires_at: cut(d.expires_at, 40) }), ...(d.next && { next: cut(d.next, 500) }) } }) };
  }
  return o;
}

/**
 * How a tool result reads: parked (with its approval id), still pending (an id presented too early, or other bytes
 * than approved: the parked call stays resumable), or final. Tool results are the executors' objects; the firewall
 * passes its own reader.
 */
export function toolOutcome(result) {
  if (!result || typeof result !== 'object') return { parked: false, resumable: false, approvalId: null };
  if (result.status === 'pending_approval' && typeof result.approval_id === 'string') return { parked: true, resumable: false, approvalId: result.approval_id.toUpperCase() };
  // a blocked answer ran nothing (the owner has not decided, other bytes than approved, a wrong id, a policy deny on the
  // retry): an approved retry that was blocked leaves the key the parked call it was; so does a failure before the
  // approval was used
  const blocked = result.status === 'blocked';
  const unused = result.status === 'failed' && result.approval_used === false;
  return { parked: false, resumable: blocked || unused, approvalId: null };
}
/** A firewall answer whose result was kept (or retained only as a hash): it may name a transaction the client holds. */
const keepsAnswer = (c) => Boolean(c && c.jsonrpc !== undefined && !c.error && (Object.hasOwn(c, 'result') || c.result_omitted));
const txOf = (c) => c?.tx_hash ?? c?.hash ?? c?.user_op_hash ?? c?.receipt?.transaction ?? (typeof c?.receipt?.reference === 'string' && /^0x[0-9a-fA-F]{64}$/.test(c.receipt.reference) ? c.receipt.reference : null) ?? (typeof c?.result === 'string' && /^0x[0-9a-fA-F]{64}$/.test(c.result) ? c.result : null);

const fullReason = (full) => `the idempotency store is full (${full}): refused, nothing was run. No record is evicted for room (an evicted key could run again); finished records expire by themselves (24 hours, 7 days with a transaction or an unknown outcome), running ones mean calls whose outcome is unknown.`;
const refusedEvent = (why, reason, key, agentId) => recordEvent('idempotency_refused', { reason: String(reason).slice(0, 160), by: why, target: key.slice(0, 64), ...(agentId && { agentId }) });

/**
 * Run `fn` once under an idempotency key. With no key, `fn` runs as before.
 *
 * `fn(ctx)` may call `ctx.commit(result)` the moment the outcome is known (the firewall does right after the upstream
 * answered, before the ledger write): the record is completed then, and nothing that happens afterwards (a ledger
 * error, an exception) can release the key; `ctx.flag(name, detail)` adds a flag to the record (`ledger_write_failed`).
 *
 * @param {object} o
 * @param {string|null} o.key          the client's key (validated here; invalid keys throw before anything runs)
 * @param {string} o.scope             toolScope() / firewallScope()
 * @param {string} o.tool              the tool or method the key is for (part of what the key is bound to)
 * @param {object} o.params            the call's arguments, without approval_id and idempotency_key (bound by hash)
 * @param {string|null} [o.approvalId] the approval id presented with this call (16 or 6 hex characters)
 * @param {Function} [o.outcomeOf]     reads a result: { parked, resumable, approvalId } (default: tool results)
 * @param {Function} [o.refuse]        builds a refusal (reason, info) in the caller's shape (default: a blocked tool result)
 * @param {Function} [o.replay]        annotates a replayed compact outcome (outcome, info) (default: adds `idempotency`)
 * @param {Function} [o.onError]       builds the result of a replayed error (message, info) (default: throws)
 * @param {Function} [o.releaseOn]     `(error) => boolean`: which errors thrown BEFORE a commit release the key instead of
 *                                     being recorded. Default: none (an executor can throw after it sent, so an unknown
 *                                     error is recorded and replayed as "outcome unknown"). The firewall releases only on
 *                                     its own deliberate refusals, which forward nothing
 * @param {number} [o.now]
 * @param {(ctx: {commit: Function, flag: Function}) => Promise<any>} fn
 */
export async function withIdempotency({ key, scope, tool, params, approvalId = null, outcomeOf = toolOutcome, refuse = defaultRefuse, replay = defaultReplay, onError = defaultError, releaseOn = null, onCommitFailed = defaultCommitFailed, now = Date.now(), agentId = null }, fn) {
  if (key == null || key === '') return fn({ commit: () => {}, flag: () => {} });
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error(`idempotency_key is invalid: ${KEY_RULE}. Nothing was run`);
  const hash = hashParams({ tool: String(tool), params });
  const file = fileOf(scope, key);
  const wanted = approvalId ? String(approvalId).toUpperCase() : null;
  const sameApproval = (stored) => Boolean(stored && wanted && (wanted.length === 16 ? stored === wanted : stored.startsWith(wanted)));
  // a scope already full refuses a new key before the lock (no scan, no wait)
  const early = fullBeforeLock(file, scope, now);
  if (early) {
    refusedEvent('store_full', fullReason(early), key, agentId);
    return refuse(fullReason(early), info(null, 'store_full', key));
  }
  // decide under the lock: new key (mark running), replay, resume, or refusal
  const decision = locked(() => {
    try { sweepHeaders(now); } catch { /* best effort: a replay below never returns an expired header anyway */ }
    const { rec: r0, corrupt, error } = readRecord(file);
    const r = shownRecord(r0, now);
    if (corrupt) return { refused: 'store_unreadable', r: null, reason: `the idempotency record for key "${key}" cannot be read (${error}): refused, nothing was run. The outcome of an earlier call may be unknown: check spending_report, list_approvals or the explorer; the owner can restore the record from its .bak or move it away (doctor shows the file)` };
    const mark = (previous = null) => {
      if (!r) { const full = admit(scope, now); if (full) return { refused: 'store_full', r: null, reason: fullReason(full) }; }
      writeRecord(file, { v: 1, key, scope, tool: String(tool), hash, state: 'running', startedAt: r?.startedAt ?? new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: process.pid, ...(previous && { previous }) });
      return { run: true };
    };
    if (!r) return mark();
    if (r.hash !== hash || r.tool !== String(tool)) return { refused: 'conflict', r, reason: `idempotency key "${key}" was already used for a different call${r.tool !== String(tool) ? ` (${r.tool})` : ''}: refused, nothing was run. One key covers one call; use a new key for a new call` };
    if (r.state === 'running') {
      // a running record whose process is gone, or that is older than RUN_MAX_HOLD_MS, will never be completed:
      // `unknown` (red team T N4). Both are refusals: a running key never runs again
      const age = now - Date.parse(r.attemptAt ?? r.startedAt);
      if (!pidAlive(r.pid) || !(age <= RUN_MAX_HOLD_MS)) return { refused: 'unknown', r, reason: `idempotency key "${key}" was left running (started ${r.attemptAt ?? r.startedAt}${!pidAlive(r.pid) ? ', its process is gone' : ''}): the call stopped between sending and recording, or its outcome could not be recorded. Outcome unknown, nothing was run again. Check spending_report, list_approvals or the explorer, then use a new key` };
      return { refused: 'in_flight', r, reason: `idempotency key "${key}" is still running, or its process stopped between sending and recording (started ${r.attemptAt ?? r.startedAt}): outcome unknown, nothing was run again. Check spending_report, list_approvals or the explorer, then use a new key` };
    }
    if (r.error) return { error: r.error, r };
    if (r.approvalId) {
      // parked, its approval settled unused (approvals.js voidApproval): released, the call runs again as for a new key
      // (the record is replaced, so the store's count is unchanged). It can never pay with that approval id any more
      if (!wanted && voidedApproval(r.approvalId)) {
        writeRecord(file, { v: 1, key, scope, tool: String(tool), hash, state: 'running', startedAt: new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: process.pid });
        return { run: true };
      }
      // parked: the same call again is the same parked call; with its approval id it is the approved retry (once)
      if (!wanted) return { replay: r.outcome, r };
      if (sameApproval(r.approvalId)) return mark(r);
      return { refused: 'conflict', r, reason: `idempotency key "${key}" belongs to a call parked as approval ${r.approvalId}, not ${wanted}: refused, nothing was run` };
    }
    return { replay: r.outcome, r };
  });
  if (decision.refused) {
    refusedEvent(decision.refused, decision.reason, key, agentId);
    return refuse(decision.reason, info(decision.r, decision.refused, key));
  }
  if (decision.error) return onError(decision.error, info(decision.r, 'replayed', key));
  if (!decision.run) return replay(decision.replay, info(decision.r, 'replayed', key));

  // the call runs outside the lock (it may take minutes); whatever it returns, commits or throws is recorded
  let committed = false; // the executor committed its outcome before returning
  let commitFailed = null; // a commit that could not be written: the key stays running (refused), never completed later
  const flags = {};
  const current = () => { const { rec } = readRecord(file); return rec ?? { v: 1, key, scope, tool: String(tool), hash, startedAt: new Date(now).toISOString() }; };
  const finalize = (r, result, done) => {
    const o = outcomeOf(result);
    // an approved retry that did not run (owner undecided, node refused before the approval was used, other bytes than
    // approved): the key stays the parked call, so the next call with the approval id can still run it
    if (r.previous && o.resumable) return { ...r.previous, attemptAt: done, lastAttempt: compactOutcome(result), ...(Object.keys(flags).length && { flags: { ...(r.previous.flags ?? {}), ...flags } }) };
    const { previous: _p, error: _e, ...rest } = r;
    const outcome = compactOutcome(result);
    const redactAt = headerDeadline(outcome);
    return { ...rest, state: 'done', finishedAt: done, op: operationClock(), outcome, approvalId: o.parked ? o.approvalId : undefined, ...(redactAt && { redactAt: new Date(redactAt).toISOString() }), ...(Object.keys(flags).length && { flags }) };
  };
  // a record that holds a payment header: its deadline goes into the meta list (under the lock) and a timer sweeps it
  const noteDeadline = (rec) => {
    const at = Date.parse(rec?.redactAt);
    if (!Number.isFinite(at)) return;
    noteRedaction(file, at);
    scheduleSweep(at);
  };
  const ctx = {
    commit(result) {
      if (committed || commitFailed) return;
      try {
        locked(() => { const rec = finalize(current(), result, new Date().toISOString()); writeRecord(file, rec); noteDeadline(rec); });
        committed = true;
      } catch (e) {
        // the outcome is out but not recorded (red team T N5): the key stays running, so it is refused as outcome
        // unknown and never runs again; the caller still settles and answers. Thrown so the caller knows
        commitFailed = String(e?.message ?? e).split('\n')[0].slice(0, 300);
        recordEvent('idempotency_commit_failed', { reason: commitFailed.slice(0, 160), by: String(tool).slice(0, 64), target: key.slice(0, 64), ...(agentId && { agentId }) });
        throw e;
      }
    },
    flag(name, detail = true) {
      flags[String(name)] = typeof detail === 'string' ? cut(detail, 300) : detail;
      // best effort: a flag that cannot be written never turns an answered call into an error
      if (committed) { try { locked(() => { const r = current(); writeRecord(file, { ...r, flags: { ...(r.flags ?? {}), ...flags } }); }); } catch { /* the record stays done, unflagged */ } }
    },
  };
  // a completion write that fails AFTER the executor ran (red team T final NEW-1: a lock timeout, a full disk, EPERM):
  // the key stays running (refused as outcome unknown, never re-run), the ledger gets idempotency_commit_failed, and the
  // caller gets the executor's real outcome flagged commit_failed, never the store error ("nothing was sent")
  const completionFailed = (e) => {
    const why = String(e?.message ?? e).split('\n')[0].slice(0, 300);
    try { recordEvent('idempotency_commit_failed', { reason: why.slice(0, 160), by: String(tool).slice(0, 64), target: key.slice(0, 64), ...(agentId && { agentId }) }); } catch { /* best effort */ }
    return why;
  };
  const unknownError = (orig, why) => Object.assign(new Error(`${String(orig?.message ?? orig)} (idempotency key "${key}": the outcome could not be recorded (${why}); outcome unknown, Leeway may have run it: check spending_report, list_approvals or the explorer before a new attempt)`), { outcomeUnknown: true, cause: orig });
  let result, error = null, thrown = null;
  try { result = await runWithIdempotencyKey({ key, scope: scope ?? '', tool: String(tool) }, () => fn(ctx)); } catch (e) { thrown = e; error = scrubStored(String(e?.message ?? e).slice(0, 8000)).slice(0, 2000); }
  if (commitFailed) {
    // the record stays `running`: refused (in flight, then unknown), never released, never re-run
    if (thrown) throw thrown;
    return result;
  }
  if (committed) {
    // the outcome was committed before the error: the record stays done; the trouble after it is a flag, not a release
    if (error) { ctx.flag('completion_error', error); throw thrown; }
    return result;
  }
  const done = new Date().toISOString();
  if (error && releaseOn && releaseOn(thrown)) {
    // the caller vouches this error sent nothing: the key is released, or goes back to the parked call it was resuming.
    // A release that cannot be written leaves the key running (refused): the vouched error is still the answer
    try {
      locked(() => { const { rec } = readRecord(file); if (rec?.previous) writeRecord(file, { ...rec.previous, attemptAt: done }); else if (rec?.state === 'running') { removeRecord(file); countAdjust(scope, -1); } });
    } catch (e) { completionFailed(e); }
    throw thrown;
  }
  if (error) {
    // an error nobody vouched for: the call may have sent before it threw, so the key keeps it (replayed as unknown)
    try {
      locked(() => { const { previous: _p, outcome: _o, approvalId: _a, ...rest } = current(); writeRecord(file, { ...rest, state: 'done', finishedAt: done, op: operationClock(), error, ...(Object.keys(flags).length && { flags }) }); });
    } catch (e) { throw unknownError(thrown, completionFailed(e)); }
    throw thrown;
  }
  try {
    locked(() => { const rec = finalize(current(), result, done); writeRecord(file, rec); noteDeadline(rec); });
  } catch (e) {
    return onCommitFailed(result, { key, state: 'commit_failed', reason: completionFailed(e) });
  }
  return result;
}

/* ---------------- payment headers: kept only while they can settle (red team 1.11 RT-7) ---------------- */
/**
 * When a compact outcome's payment header may go (ms), or null when it holds none: an x402_authorize header
 * (result.value) or the signed payload x402_mcp_pay hands out (status authorized, result the payload object).
 */
function headerDeadline(outcome) {
  if (!outcome || typeof outcome.result !== 'object' || outcome.result === null) return null;
  if (typeof outcome.result.value !== 'string' && outcome.status !== 'authorized') return null;
  const until = Date.parse(outcome.valid_until);
  // a header without a readable valid_until: the shortest window Leeway signs (it never signs one for longer than 300 s
  // except Circle Gateway, which always states its valid_until)
  return (Number.isFinite(until) ? until : (Date.parse(outcome.at ?? '') || Date.now()) + 300_000) + HEADER_GRACE_MS;
}
export const HEADER_EXPIRED_NOTE = 'The payment header expired and is no longer kept (Leeway keeps it only while the merchant can settle it). The payment stays recorded as spent: nothing was signed again. Use a new idempotency key for a new payment.';
/** The outcome without its payment header, once its deadline passed. */
function withoutHeader(outcome) {
  if (!outcome || typeof outcome !== 'object' || outcome.result === undefined) return outcome;
  const { result: _r, ...rest } = outcome;
  return { ...rest, header_expired: true, note: HEADER_EXPIRED_NOTE };
}
/** A record as it may be shown: its header taken out when its deadline has passed. */
const shownRecord = (rec, now = Date.now()) => (rec && rec.redactAt && now >= Date.parse(rec.redactAt) ? { ...rec, outcome: withoutHeader(rec.outcome) } : rec);
const REDACT_MAX = 10_000;
/** Under the lock: remember that `file` holds a header until `at`. Best effort, like the rest of the meta file. */
function noteRedaction(file, at) {
  const meta = readMeta();
  const list = (Array.isArray(meta.redact) ? meta.redact : []).filter((x) => x && typeof x.f === 'string' && x.f !== path.basename(file));
  list.push({ f: path.basename(file), at });
  writeMeta({ ...meta, redact: list.slice(-REDACT_MAX) });
}
/** Under the lock: take the header out of every record whose deadline passed (and of its .bak); returns how many. */
function sweepHeaders(now = Date.now()) {
  const meta = readMetaOrNull();
  const list = Array.isArray(meta?.redact) ? meta.redact : [];
  if (!list.some((x) => x && Number(x.at) <= now)) return 0;
  let n = 0;
  const keep = [];
  for (const x of list) {
    if (!x || typeof x.f !== 'string' || !RECORD_NAME.test(x.f)) continue;
    if (Number(x.at) > now) { keep.push(x); continue; }
    const f = path.join(idempotencyDir, x.f);
    const { rec } = readRecord(f);
    if (rec && rec.redactAt) {
      const { redactAt: _a, ...rest } = rec;
      const clean = { ...rest, outcome: withoutHeader(rec.outcome), headerExpiredAt: new Date(now).toISOString() };
      try { writeRecord(f, clean); writeRecord(f, clean); n++; } catch { keep.push(x); continue; } // twice: the .bak holds the clean copy too
    }
  }
  writeMeta({ ...meta, redact: keep });
  return n;
}
let sweepTimer = null, sweepAt = Infinity;
function scheduleSweep(at) {
  if (at >= sweepAt && sweepTimer) return;
  if (sweepTimer) clearTimeout(sweepTimer);
  sweepAt = at;
  sweepTimer = setTimeout(() => {
    sweepTimer = null; sweepAt = Infinity;
    try { locked(() => sweepHeaders(Date.now())); } catch { /* the next store operation sweeps */ }
    const next = (readMetaOrNull()?.redact ?? []).map((x) => Number(x?.at)).filter(Number.isFinite).sort((a, b) => a - b)[0];
    if (next) scheduleSweep(next);
  }, Math.max(0, Math.min(at - Date.now() + 50, 2 ** 31 - 1)));
  sweepTimer.unref?.();
}
/** For tests: sweep the header deadlines at `now`, under the lock. */
export const sweepHeadersForTest = (now = Date.now()) => locked(() => sweepHeaders(now));

/**
 * x402_authorize_outcome (red team 1.11 RT-6): marks a finished record once with `flag` (under the lock). Returns
 * { rec } with the record as it was (header taken out when expired), { already: true } when the flag was set before,
 * or { missing: true } when no finished record exists for the key.
 */
export function flagRecordOnce(scope, key, tool, flag, detail = true) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return { missing: true };
  const file = fileOf(scope, key);
  return locked(() => {
    const { rec, corrupt } = readRecord(file);
    if (corrupt || !rec || rec.state !== 'done' || rec.tool !== String(tool)) return { missing: true, ...(corrupt && { corrupt: true }) };
    if (rec.flags?.[flag]) return { already: true, rec: shownRecord(rec) };
    writeRecord(file, { ...rec, flags: { ...(rec.flags ?? {}), [flag]: detail } });
    return { rec: shownRecord(rec) };
  });
}

/**
 * The executor's real outcome when its record could not be written: a tool result keeps its status (a send stays sent,
 * with its hash) and gains `commit_failed: true`, `idempotency: {state: "commit_failed"}` and a note; the adapters read
 * any other status under commit_failed as "outcome unknown, check before retrying". JSON-RPC answers (the firewall)
 * come back unchanged: the firewall commits its forwarded answers itself, so this path only carries its refusals.
 */
const defaultCommitFailed = (result, idem) => (result && typeof result === 'object' && !Array.isArray(result) && typeof result.status === 'string'
  ? { ...result, commit_failed: true, idempotency: idem, note: `${result.note ? `${result.note} ` : ''}Leeway ran this call, but could not record its outcome under the idempotency key (${idem.reason}): the outcome above is what happened. Do not repeat the call; check spending_report before any new attempt.` }
  : result);

const defaultRefuse = (reason, idem) => ({ status: 'blocked', reason, idempotency: idem });
export const REPLAY_NOTE = 'Replayed: the recorded outcome of an earlier call with this key; nothing was signed again.';
const defaultReplay = (outcome, idem) => (outcome && typeof outcome === 'object' && !Array.isArray(outcome) ? { ...outcome, idempotency: idem, note: `${REPLAY_NOTE}${outcome.note ? ` ${outcome.note}` : ''}` } : outcome);
const defaultError = (message, idem) => { throw new Error(`${message} (idempotency key "${idem.key}": the recorded outcome, replayed; nothing was run again. Use a new key for a new attempt)`); };

/* ---------------- maintenance: expiry and caps ---------------- */

const readMetaOrNull = () => { try { const m = JSON.parse(fs.readFileSync(metaFile(), 'utf8')); return m && typeof m === 'object' ? m : null; } catch { return null; } };
const readMeta = () => readMetaOrNull() ?? { lastAt: 0, inserts: 0 };
/** The meta file (operation clock, per-scope counts, the expiry cursor), replaced atomically under the lock. */
const writeMeta = (m) => {
  try {
    const tmp = `${metaFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m), { mode: 0o600 });
    for (let i = 0; ; i++) { try { fs.renameSync(tmp, metaFile()); break; } catch (e) { if (!RETRY.has(e.code) || i >= 5) throw e; sleepMs(20); } }
  } catch { /* best effort: the counts are rebuilt by the next pass */ }
};
const listRecords = () => { try { return fs.readdirSync(idempotencyDir).filter((n) => RECORD_NAME.test(n)); } catch { return []; } };
const scopePrefix = (scope) => sha(scope ?? '').slice(0, 16) + '-';

/**
 * The store's operation clock: milliseconds of observed operation, advanced on every insert by the wall-clock time
 * since the last insert, capped at one hour per step. A clock jump forwards adds at most an hour; a step backwards adds
 * nothing. A record expires only when both the wall clock AND this clock say it is old enough, so no jump purges.
 */
const OP_STEP_MAX_MS = 3600_000;
export const operationClock = () => readMeta().op ?? 0;

// an approval settled unused (approvals.js voidApproval): the ledger's approval_voided entry, never a `voided` field in
// approvals.json (red team RT-F3-4). A ledger that cannot be read counts as not settled: the parked record stays
const voidedApproval = (id) => { try { return Boolean(ledgerApprovalVoid(String(id).toUpperCase())); } catch { return false; } };

/** Whether a finished record may go: by the wall clock, the operation clock, its kind, and the approval it waits for. */
export function expired(rec, now = Date.now(), op = operationClock()) {
  if (!rec || rec.state !== 'done') return false;
  const finished = Date.parse(rec.finishedAt ?? rec.attemptAt ?? rec.startedAt);
  if (!Number.isFinite(finished) || now < finished) return false;
  const old = (ttl) => now - finished > ttl && op - (rec.op ?? 0) > ttl;
  if (rec.approvalId) {
    // parked: stays until its approval is settled (used, denied, expired) or no longer stored
    const a = getApprovalRecord(rec.approvalId);
    if (a && (a.status === 'pending' || (a.status === 'approved' && !a.used))) return false;
    return old(KEY_TTL_MS);
  }
  // a transaction, a kept firewall answer (a signed transaction, a bundle id) or an unknown outcome (a recorded error):
  // the longer window
  return old(txOf(rec.outcome) || rec.error || keepsAnswer(rec.outcome) ? TX_TTL_MS : KEY_TTL_MS);
}

/**
 * Whether a scope may take a new key, from the per-scope counts cached in the meta file (red team T final NEW-2: no
 * scan on the hot path). Nothing un-expired is ever evicted for room (red team T N2), so a full scope is refused:
 *  - a scope holding MAX_PER_SCOPE records;
 *  - with MAX_RECORDS or more in the store, a scope holding its share (MAX_RECORDS / scopes present) or more,
 * but never a scope under RESERVED_PER_SCOPE: other scopes filling the store never lock a new or quiet agent out
 * (NEW-3). The store is bounded by about MAX_RECORDS + scopes x RESERVED_PER_SCOPE; scopes are the configured agents
 * and firewall clients.
 */
function quotaFull(meta, prefix16) {
  const counts = meta?.counts ?? {};
  const scoped = counts[prefix16] ?? 0, total = meta?.total ?? 0;
  if (scoped >= MAX_PER_SCOPE) return `${scoped} unexpired records under this agent's keys (quota ${MAX_PER_SCOPE})`;
  if (scoped < RESERVED_PER_SCOPE || total < MAX_RECORDS) return null;
  const scopes = Object.values(counts).filter((c) => c > 0).length || 1;
  const share = Math.max(RESERVED_PER_SCOPE, Math.floor(MAX_RECORDS / scopes));
  return scoped >= share ? `${total} unexpired records in the store (cap ${MAX_RECORDS}), ${scoped} of them under this agent's keys (share ${share} of ${scopes} scopes)` : null;
}
const scanDue = (meta, now) => !meta?.counts || typeof meta.total !== 'number' || !(Math.abs(now - (meta.scanAt ?? 0)) < SCAN_EVERY_MS);

/**
 * One expiry pass, under the lock: the counts are rebuilt from the folder (readdir), then records are examined in name
 * order from where the last pass stopped, a stat each, a read only for those whose file is older than KEY_TTL_MS, and
 * dropped only when EXPIRED (never a running one). The budget covers the whole pass, the folder listing included: it
 * stops once SCAN_BUDGET_MS is spent (after at least SCAN_MIN_CHUNK records) and the next pass continues from the cursor.
 */
function scan(meta, now, op, budget = SCAN_BUDGET_MS) {
  const t0 = Date.now();
  const names = listRecords().sort();
  const counts = {};
  for (const n of names) counts[n.slice(0, 16)] = (counts[n.slice(0, 16)] ?? 0) + 1;
  let total = names.length;
  const from = typeof meta?.cursor === 'string' ? names.findIndex((n) => n > meta.cursor) : 0;
  let cursor = null;
  for (let k = 0, i = Math.max(from, 0); k < names.length; k++, i = (i + 1) % names.length) {
    if (k >= SCAN_MIN_CHUNK && Date.now() - t0 > budget) { cursor = names[(i + names.length - 1) % names.length]; break; }
    beat();
    const n = names[i], f = path.join(idempotencyDir, n);
    let mtime;
    try { mtime = fs.statSync(f).mtimeMs; } catch { continue; }
    if (now - mtime <= KEY_TTL_MS) continue; // a record finished within a day never expires yet
    const { rec } = readRecord(f);
    if (rec && expired(rec, now, op)) { removeRecord(f); counts[n.slice(0, 16)]--; total--; }
  }
  return { counts, total, cursor };
}

/**
 * Under the lock, before a new record is inserted: advance the operation clock, run an expiry pass when one is due
 * (at most every SCAN_EVERY_MS), check the quota from the counts, and count the new record. Returns a reason when the
 * scope may not take a new key (`store_full`), recorded in the meta for `doctor`.
 */
function admit(scope, now) {
  const meta = readMeta();
  const prefix = scopePrefix(scope).slice(0, 16);
  const step = meta.lastAt ? Math.min(Math.max(now - meta.lastAt, 0), OP_STEP_MAX_MS) : 0;
  const op = (meta.op ?? 0) + step;
  let { counts, total, cursor = null, scanAt = 0 } = meta;
  if (scanDue(meta, now)) { ({ counts, total, cursor } = scan(meta, now, op)); scanAt = now; }
  const full = quotaFull({ counts, total }, prefix);
  if (!full) { counts = { ...counts, [prefix]: (counts[prefix] ?? 0) + 1 }; total += 1; }
  writeMeta({ ...meta, lastAt: now, op, inserts: (meta.inserts ?? 0) + 1, counts, total, cursor, scanAt, ...(full && { full: { at: new Date(now).toISOString(), reason: full, scope: prefix, count: (meta.full?.count ?? 0) + 1 } }) });
  return full;
}
/** Under the lock: a record removed outside a pass (a released key) leaves the counts. */
function countAdjust(scope, delta) {
  const meta = readMetaOrNull();
  if (!meta?.counts) return;
  const prefix = scopePrefix(scope).slice(0, 16);
  writeMeta({ ...meta, counts: { ...meta.counts, [prefix]: Math.max(0, (meta.counts[prefix] ?? 0) + delta) }, total: Math.max(0, (meta.total ?? 0) + delta) });
}
/**
 * Before the lock, for a new key: a scope the cached counts already show as full is refused without taking the lock
 * or scanning anything (a flood of refused calls never slows other agents). Safe without the lock: a refusal runs
 * nothing. Falls through to the locked path when the record exists, the meta is unreadable or a pass is due.
 */
function fullBeforeLock(file, scope, now) {
  if (fs.existsSync(file) || leftovers(file).length) return null;
  const meta = readMetaOrNull();
  if (!meta || scanDue(meta, now)) return null;
  return quotaFull(meta, scopePrefix(scope).slice(0, 16));
}

/* ---------------- lookups ---------------- */

/** The stored record of a key in a scope, or null; `{ corrupt: true }` when its file cannot be read. For tests and the lookup method. */
export function idempotencyRecord(scope, key) { const { rec, corrupt, error } = readRecord(fileOf(scope, key)); return corrupt ? { corrupt: true, error } : rec; }
/** What a client may read about its own key (the firewall's `leeway_idempotency`): state, approval id, the compact outcome. */
export function idempotencyLookup(scope, key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return null;
  // under the lock: never between the tmp and the rename of a first write
  const r = shownRecord(locked(() => idempotencyRecord(scope, key)));
  if (!r) return null;
  if (r.corrupt) return { key, state: 'store_unreadable' };
  return { key, state: r.state, started_at: r.startedAt, ...(r.finishedAt && { finished_at: r.finishedAt }), ...(r.approvalId && { approval_id: r.approvalId }), ...(r.outcome && { outcome: r.outcome }), ...(r.error && { error: r.error }), ...(r.flags && { flags: Object.keys(r.flags) }) };
}
/** For `doctor`: the store's health (reads every record). */
export function idempotencyHealth() {
  const names = listRecords();
  const out = { dir: idempotencyDir, records: names.length, running: 0, parked: 0, corrupt: [], ledgerGaps: [], oldestRunning: null, mode: null, fullScopes: 0, storeFull: false, lastFull: null };
  const perScope = new Map();
  for (const n of names) {
    const f = path.join(idempotencyDir, n);
    perScope.set(n.slice(0, 16), (perScope.get(n.slice(0, 16)) ?? 0) + 1);
    const { rec, corrupt } = readRecord(f);
    if (corrupt) { out.corrupt.push(f); continue; }
    if (rec.state === 'running') { out.running++; if (!out.oldestRunning || rec.startedAt < out.oldestRunning) out.oldestRunning = rec.startedAt; }
    if (rec.approvalId) out.parked++;
    if (rec.flags?.ledger_write_failed) out.ledgerGaps.push({ tool: rec.tool, finished_at: rec.finishedAt, tx: txOf(rec.outcome), detail: rec.flags.ledger_write_failed });
  }
  // a .tmp or .bak with no live record: an interrupted write; its key is refused (store_unreadable) until the owner
  // restores the record from the .bak or moves the leftovers away
  let all = [];
  try { all = fs.readdirSync(idempotencyDir); } catch { /* none */ }
  const liveSet = new Set(names);
  for (const n of all) { const m = /^([0-9a-f]{16}-[0-9a-f]{32}.json).(tmp|bak)$/.exec(n); if (m && !liveSet.has(m[1])) out.corrupt.push(path.join(idempotencyDir, n)); }
  out.fullScopes = [...perScope.values()].filter((c) => c >= MAX_PER_SCOPE).length;
  out.storeFull = names.length >= MAX_RECORDS;
  const full = readMeta().full;
  if (full && Number.isFinite(Date.parse(full.at)) && Date.now() - Date.parse(full.at) < KEY_TTL_MS) out.lastFull = full;
  try { out.mode = fs.statSync(idempotencyDir).mode & 0o777; } catch { out.mode = null; }
  return out;
}
/** For tests: mark a key as running without a call behind it (what a process that died between sending and recording leaves). */
export function markRunningForTest({ key, scope, tool, params, now = Date.now() }) {
  locked(() => { if (!fs.existsSync(fileOf(scope, key))) countAdjust(scope, +1); }); // a new record is counted
  locked(() => writeRecord(fileOf(scope, key), { v: 1, key, scope, tool: String(tool), hash: hashParams({ tool: String(tool), params }), state: 'running', startedAt: new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: 0 }));
}
/** For tests: the file of a record, and a maintenance pass at a given time. */
export const recordFileForTest = (scope, key) => fileOf(scope, key);
export const maintainForTest = (scope, now = Date.now()) => locked(() => { const meta = readMeta(); const step = meta.lastAt ? Math.min(Math.max(now - meta.lastAt, 0), OP_STEP_MAX_MS) : 0; const op = (meta.op ?? 0) + step; const r = scan({}, now, op, Infinity); writeMeta({ ...meta, lastAt: now, op, counts: r.counts, total: r.total, cursor: null, scanAt: now }); });
export const metaFileForTest = () => metaFile();
/** For tests and the bench: one expiry pass with the default budget, under the lock; its time, records examined and cursor. */
export const scanForTest = (now = Date.now(), budget = SCAN_BUDGET_MS) => locked(() => { const meta = readMeta(); const t0 = Date.now(); const r = scan(meta, now, meta.op ?? 0, budget); const ms = Date.now() - t0; writeMeta({ ...meta, counts: r.counts, total: r.total, cursor: r.cursor, scanAt: now }); return { ms, total: r.total, cursor: r.cursor }; });
/** Strip the key fields a client sends from a tool's arguments: they are never part of the action. */
export const withoutKeys = (args) => { const { approval_id: _a, idempotency_key: _k, ...rest } = args ?? {}; return rest; };
