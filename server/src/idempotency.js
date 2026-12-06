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
//                                with the same key runs the approved retry, once, and records its outcome
//   same key, other arguments    refused and recorded in the ledger (idempotency_refused): a key covers one call
//   key still "running"          refused: the first call is in flight, or the process died between sending and
//                                recording. Nothing runs again; the client checks the ledger, the approvals or the
//                                explorer, then uses a new key. Fail closed: never "nothing was sent"
//
// The store (red team T): one small file per (scope, key) in a folder next to approvals.json (LEEWAY_IDEMPOTENCY),
// written atomically (tmp + fsync + rename, mode 0600) with the previous version kept as .bak; a record that cannot be
// read refuses its key (never "unknown key": a damaged store fails closed) and is reported by `doctor`. The decision
// (new / replay / resume / refuse) runs under a cross-process lock that carries the holder's pid and is only taken
// over from a dead holder. The record is written as `running` BEFORE the call runs and completed after, and an
// executor can commit the outcome the moment it knows it (the firewall does, right after the upstream answered,
// before any ledger write), so a later failure can never release the key. Records hold a compact outcome (status,
// hashes, approval id, a short reason, a digest of the full result), never paid content or simulation details.
//
// Lifetime: a `running` record is never purged by time. A finished record goes 24 hours after it finished; one that
// names a transaction stays 7 days; a parked one stays until its approval is settled (used, denied, expired, gone).
// The clock is not trusted alone: a step backwards, or a jump forwards of more than a day since the store was last
// written, purges nothing. Caps: 5 000 records, 1 000 per scope, oldest finished first (running records never).
// Keys are scoped: in multi-agent mode to the agent, at the firewall also to the client name.
//
// What the key is NOT: it never widens anything. The approval, the ledger reservation and single use work exactly as
// without it; a replayed outcome is the outcome that was recorded, and a conflict or an unknown state is a refusal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { recordEvent } from './policy.js';
import { hashParams, getApprovalRecord } from './approvals.js';

const env = process.env;
const approvalsFile = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
/** The store: a folder of one JSON file per (scope, key). */
export const idempotencyDir = env.LEEWAY_IDEMPOTENCY || path.join(path.dirname(approvalsFile), 'idempotency');
/** Client-supplied keys: 1 to 128 characters, letters, digits, "_", ".", ":" or "-" (the first one a letter or digit). */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const KEY_RULE = 'an idempotency key is 1 to 128 characters: letters, digits, "_", ".", ":" or "-"';
/** How long a finished record answers for its call (longer with a transaction hash, open-ended while running or parked). */
export const KEY_TTL_MS = 24 * 3600_000;
export const TX_TTL_MS = 7 * 24 * 3600_000;
export const MAX_RECORDS = 5000;
export const MAX_PER_SCOPE = 1000;
const LOCK_STALE_MS = 30_000; // a lock whose holder is alive is never taken over before this; a dead holder's at once
const MAINTENANCE_EVERY = 50; // inserts between two maintenance passes (readdir + stat), also forced near the caps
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
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? { rec: null } : { corrupt: true, error: `${e.code ?? e.message}` }; }
  try {
    const rec = JSON.parse(text);
    if (!rec || typeof rec !== 'object' || typeof rec.key !== 'string' || typeof rec.hash !== 'string' || !['running', 'done'].includes(rec.state)) return { corrupt: true, error: 'not a record' };
    return { rec };
  } catch (e) { return { corrupt: true, error: `unreadable JSON (${String(e.message).slice(0, 60)})` }; }
}
/** Write one record atomically (tmp, fsync, rename), mode 0600, keeping the previous version as .bak. */
function writeRecord(file, rec) {
  ensureDir();
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(rec)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (fs.existsSync(file)) fs.renameSync(file, `${file}.bak`); } catch { /* the .bak is best effort */ }
  fs.renameSync(tmp, file);
}
const removeRecord = (file) => { for (const f of [file, `${file}.bak`]) try { fs.rmSync(f, { force: true }); } catch { /* gone */ } };

// cross-process lock around every decision: a file holding { pid, at }; taken over only from a dead holder, or when
// it is older than LOCK_STALE_MS (a holder that hung); a live holder of a fresh lock is never overtaken
const pidAlive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function locked(fn) {
  ensureDir();
  const lock = path.join(idempotencyDir, '.lock');
  for (let i = 0; ; i++) {
    try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 }); break; } catch (e) {
      if (!LOCK_BUSY.has(e.code)) throw e; // Windows reports a lock file that is being deleted as EPERM/EBUSY
      let holder = null, age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; holder = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { holder = null; }
      const dead = holder && Number.isInteger(holder.pid) && holder.pid !== process.pid && !pidAlive(holder.pid);
      if (dead || age > LOCK_STALE_MS) { try { fs.rmSync(lock, { force: true }); } catch { /* raced */ } }
      if (i > 1500) throw new Error(`idempotency store is locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } }
}

/** The scope an MCP tool call runs in: the bound agent (multi-agent mode) or the single-agent server. */
export const toolScope = (agentBindId) => (agentBindId != null && agentBindId !== '' ? `agent:${agentBindId}` : 'agent:');
/** The scope a firewall request runs in: the authenticated agent and the client token's name. */
export const firewallScope = (agentBindId, client) => `${toolScope(agentBindId)}|client:${client ?? ''}`;

const info = (r, state, key) => ({ key, state, ...(r?.startedAt && { started_at: r.startedAt }), ...(r?.finishedAt && { finished_at: r.finishedAt }), ...(r?.approvalId && { approval_id: r.approvalId }), ...(r?.flags && Object.keys(r.flags).length && { flags: Object.keys(r.flags) }) });
const cut = (v, n) => (v == null ? undefined : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n));
const stable = (v) => { try { return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)) ?? 'undefined'; } catch { return 'unserializable'; } };

/**
 * The compact outcome kept in a record: what a client needs to know what happened (status, hashes, approval id, a
 * short reason, the receipt's transaction) and a digest of the full result; never paid content, bodies or simulations.
 * JSON-RPC answers (the firewall) keep `result` when it is a short string (a hash) and a trimmed `error`.
 */
export function compactOutcome(result) {
  if (result == null || typeof result !== 'object' || Array.isArray(result)) return { value: typeof result === 'string' ? cut(result, 200) : result ?? null, result_sha256: sha(stable(result)) };
  const o = { result_sha256: sha(stable(result)) };
  for (const k of ['status', 'tx_hash', 'hash', 'user_op_hash', 'onchain_status', 'approval_id', 'approved_by', 'approval_used', 'broadcast', 'http_status', 'protocol', 'scheme', 'network', 'amount_usd', 'charged_usd', 'value_usd', 'expires_at', 'step', 'jsonrpc', 'id']) if (result[k] !== undefined && (typeof result[k] !== 'object' || result[k] === null)) o[k] = typeof result[k] === 'string' ? cut(result[k], 200) : result[k];
  for (const k of ['reason', 'note', 'next']) if (typeof result[k] === 'string') o[k] = cut(result[k], 500);
  if (Array.isArray(result.reasons)) o.reasons = result.reasons.slice(0, 5).map((r) => cut(r, 200));
  if (result.receipt && typeof result.receipt === 'object') o.receipt = { ...(result.receipt.success !== undefined && { success: result.receipt.success }), ...(result.receipt.transaction && { transaction: cut(result.receipt.transaction, 200) }), ...(result.receipt.network && { network: cut(result.receipt.network, 80) }) };
  if (typeof result.result === 'string') o.result = cut(result.result, 200);
  else if (result.result !== undefined) o.result_type = Array.isArray(result.result) ? 'array' : typeof result.result;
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
const txOf = (c) => c?.tx_hash ?? c?.hash ?? c?.user_op_hash ?? c?.receipt?.transaction ?? (typeof c?.result === 'string' && /^0x[0-9a-fA-F]{64}$/.test(c.result) ? c.result : null);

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
export async function withIdempotency({ key, scope, tool, params, approvalId = null, outcomeOf = toolOutcome, refuse = defaultRefuse, replay = defaultReplay, onError = defaultError, releaseOn = null, now = Date.now(), agentId = null }, fn) {
  if (key == null || key === '') return fn({ commit: () => {}, flag: () => {} });
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error(`idempotency_key is invalid: ${KEY_RULE}. Nothing was run`);
  const hash = hashParams({ tool: String(tool), params });
  const file = fileOf(scope, key);
  const wanted = approvalId ? String(approvalId).toUpperCase() : null;
  const sameApproval = (stored) => Boolean(stored && wanted && (wanted.length === 16 ? stored === wanted : stored.startsWith(wanted)));
  // decide under the lock: new key (mark running), replay, resume, or refusal
  const decision = locked(() => {
    const { rec: r, corrupt, error } = readRecord(file);
    if (corrupt) return { refused: 'store_unreadable', r: null, reason: `the idempotency record for key "${key}" cannot be read (${error}): refused, nothing was run. The outcome of an earlier call may be unknown: check spending_report, list_approvals or the explorer; the owner can restore the record from its .bak or move it away (doctor shows the file)` };
    const mark = (previous = null) => {
      if (!r) { const full = maintain(scope, now); if (full) return { refused: 'store_full', r: null, reason: `the idempotency store is full (${full}): refused, nothing was run. Finished records expire by themselves; running ones mean calls whose outcome is unknown` }; }
      writeRecord(file, { v: 1, key, scope, tool: String(tool), hash, state: 'running', startedAt: r?.startedAt ?? new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: process.pid, ...(previous && { previous }) });
      return { run: true };
    };
    if (!r) return mark();
    if (r.hash !== hash || r.tool !== String(tool)) return { refused: 'conflict', r, reason: `idempotency key "${key}" was already used for a different call${r.tool !== String(tool) ? ` (${r.tool})` : ''}: refused, nothing was run. One key covers one call; use a new key for a new call` };
    if (r.state === 'running') return { refused: 'in_flight', r, reason: `idempotency key "${key}" is still running, or its process stopped between sending and recording (started ${r.attemptAt ?? r.startedAt}): outcome unknown, nothing was run again. Check spending_report, list_approvals or the explorer, then use a new key` };
    if (r.error) return { error: r.error, r };
    if (r.approvalId) {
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
  const flags = {};
  const current = () => { const { rec } = readRecord(file); return rec ?? { v: 1, key, scope, tool: String(tool), hash, startedAt: new Date(now).toISOString() }; };
  const finalize = (r, result, done) => {
    const o = outcomeOf(result);
    // an approved retry that did not run (owner undecided, node refused before the approval was used, other bytes than
    // approved): the key stays the parked call, so the next call with the approval id can still run it
    if (r.previous && o.resumable) return { ...r.previous, attemptAt: done, lastAttempt: compactOutcome(result), ...(Object.keys(flags).length && { flags: { ...(r.previous.flags ?? {}), ...flags } }) };
    const { previous: _p, error: _e, ...rest } = r;
    return { ...rest, state: 'done', finishedAt: done, op: operationClock(), outcome: compactOutcome(result), approvalId: o.parked ? o.approvalId : undefined, ...(Object.keys(flags).length && { flags }) };
  };
  const ctx = {
    commit(result) {
      if (committed) return;
      committed = true;
      locked(() => writeRecord(file, finalize(current(), result, new Date().toISOString())));
    },
    flag(name, detail = true) {
      flags[String(name)] = typeof detail === 'string' ? cut(detail, 300) : detail;
      if (committed) locked(() => { const r = current(); writeRecord(file, { ...r, flags: { ...(r.flags ?? {}), ...flags } }); });
    },
  };
  let result, error = null, thrown = null;
  try { result = await fn(ctx); } catch (e) { thrown = e; error = String(e?.message ?? e).slice(0, 2000); }
  if (committed) {
    // the outcome was committed before the error: the record stays done; the trouble after it is a flag, not a release
    if (error) { ctx.flag('completion_error', error); throw thrown; }
    return result;
  }
  const done = new Date().toISOString();
  if (error && releaseOn && releaseOn(thrown)) {
    // the caller vouches this error sent nothing: the key is released, or goes back to the parked call it was resuming
    locked(() => { const { rec } = readRecord(file); if (rec?.previous) writeRecord(file, { ...rec.previous, attemptAt: done }); else if (rec?.state === 'running') removeRecord(file); });
    throw thrown;
  }
  if (error) {
    // an error nobody vouched for: the call may have sent before it threw, so the key keeps it (replayed as unknown)
    locked(() => { const { previous: _p, outcome: _o, approvalId: _a, ...rest } = current(); writeRecord(file, { ...rest, state: 'done', finishedAt: done, op: operationClock(), error, ...(Object.keys(flags).length && { flags }) }); });
    throw thrown;
  }
  locked(() => writeRecord(file, finalize(current(), result, done)));
  return result;
}

const defaultRefuse = (reason, idem) => ({ status: 'blocked', reason, idempotency: idem });
const defaultReplay = (outcome, idem) => (outcome && typeof outcome === 'object' && !Array.isArray(outcome) ? { ...outcome, idempotency: idem } : outcome);
const defaultError = (message, idem) => { throw new Error(`${message} (idempotency key "${idem.key}": the recorded outcome, replayed; nothing was run again. Use a new key for a new attempt)`); };

/* ---------------- maintenance: expiry and caps ---------------- */

const readMeta = () => { try { return JSON.parse(fs.readFileSync(metaFile(), 'utf8')); } catch { return { lastAt: 0, inserts: 0 }; } };
const writeMeta = (m) => { try { fs.writeFileSync(metaFile(), JSON.stringify(m), { mode: 0o600 }); } catch { /* best effort */ } };
const listRecords = () => { try { return fs.readdirSync(idempotencyDir).filter((n) => RECORD_NAME.test(n)); } catch { return []; } };
const scopePrefix = (scope) => sha(scope ?? '').slice(0, 16) + '-';

/**
 * The store's operation clock: milliseconds of observed operation, advanced on every insert by the wall-clock time
 * since the last insert, capped at one hour per step. A clock jump forwards adds at most an hour; a step backwards adds
 * nothing. A record expires only when both the wall clock AND this clock say it is old enough, so no jump purges.
 */
const OP_STEP_MAX_MS = 3600_000;
export const operationClock = () => readMeta().op ?? 0;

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
  return old(txOf(rec.outcome) ? TX_TTL_MS : KEY_TTL_MS);
}

/**
 * Under the lock, before a new record is inserted: advance the operation clock, expire finished records (never running
 * ones) and keep the caps. Returns a reason when the store is full and nothing finished can make room, else null.
 */
function maintain(scope, now) {
  const meta = readMeta();
  const names = listRecords();
  const inScope = names.filter((n) => n.startsWith(scopePrefix(scope))).length;
  const due = (meta.inserts ?? 0) % MAINTENANCE_EVERY === 0 || names.length >= MAX_RECORDS - 50 || inScope >= MAX_PER_SCOPE - 10;
  const step = meta.lastAt ? Math.min(Math.max(now - meta.lastAt, 0), OP_STEP_MAX_MS) : 0;
  const op = (meta.op ?? 0) + step;
  writeMeta({ lastAt: now, op, inserts: (meta.inserts ?? 0) + 1 });
  if (!due) return null;
  // candidates by file time (a finished record's mtime is its completion), oldest first; read only those
  const entries = names.map((n) => { const f = path.join(idempotencyDir, n); try { return { n, f, mtime: fs.statSync(f).mtimeMs }; } catch { return null; } }).filter(Boolean).sort((a, b) => a.mtime - b.mtime);
  let total = entries.length, scoped = inScope;
  const mine = (e) => e.n.startsWith(scopePrefix(scope));
  const drop = (e) => { removeRecord(e.f); total--; if (mine(e)) scoped--; };
  for (const e of entries) { if (now - e.mtime <= KEY_TTL_MS) break; const { rec } = readRecord(e.f); if (rec && expired(rec, now, op)) drop(e); }
  // caps: oldest finished records first, never a running one; a parked record only when its approval is no longer pending
  const evictable = (rec) => rec && rec.state === 'done' && (!rec.approvalId || getApprovalRecord(rec.approvalId)?.status !== 'pending');
  for (const e of entries) {
    if (total < MAX_RECORDS && scoped < MAX_PER_SCOPE) break;
    if (!fs.existsSync(e.f)) continue;
    if (total < MAX_RECORDS && !mine(e)) continue; // only this scope is over its cap: evict from it alone
    const { rec } = readRecord(e.f);
    if (evictable(rec)) drop(e);
  }
  if (total >= MAX_RECORDS) return `${total} records, none finished to make room`;
  if (scoped >= MAX_PER_SCOPE) return `${scoped} records for this agent, none finished to make room`;
  return null;
}

/* ---------------- lookups ---------------- */

/** The stored record of a key in a scope, or null; `{ corrupt: true }` when its file cannot be read. For tests and the lookup method. */
export function idempotencyRecord(scope, key) { const { rec, corrupt, error } = readRecord(fileOf(scope, key)); return corrupt ? { corrupt: true, error } : rec; }
/** What a client may read about its own key (the firewall's `leeway_idempotency`): state, approval id, the compact outcome. */
export function idempotencyLookup(scope, key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return null;
  const r = idempotencyRecord(scope, key);
  if (!r) return null;
  if (r.corrupt) return { key, state: 'store_unreadable' };
  return { key, state: r.state, started_at: r.startedAt, ...(r.finishedAt && { finished_at: r.finishedAt }), ...(r.approvalId && { approval_id: r.approvalId }), ...(r.outcome && { outcome: r.outcome }), ...(r.error && { error: r.error }), ...(r.flags && { flags: Object.keys(r.flags) }) };
}
/** For `doctor`: the store's health (reads every record). */
export function idempotencyHealth() {
  const names = listRecords();
  const out = { dir: idempotencyDir, records: names.length, running: 0, parked: 0, corrupt: [], ledgerGaps: [], oldestRunning: null, mode: null };
  for (const n of names) {
    const f = path.join(idempotencyDir, n);
    const { rec, corrupt } = readRecord(f);
    if (corrupt) { out.corrupt.push(f); continue; }
    if (rec.state === 'running') { out.running++; if (!out.oldestRunning || rec.startedAt < out.oldestRunning) out.oldestRunning = rec.startedAt; }
    if (rec.approvalId) out.parked++;
    if (rec.flags?.ledger_write_failed) out.ledgerGaps.push({ tool: rec.tool, finished_at: rec.finishedAt, tx: txOf(rec.outcome), detail: rec.flags.ledger_write_failed });
  }
  try { out.mode = fs.statSync(idempotencyDir).mode & 0o777; } catch { out.mode = null; }
  return out;
}
/** For tests: mark a key as running without a call behind it (what a process that died between sending and recording leaves). */
export function markRunningForTest({ key, scope, tool, params, now = Date.now() }) {
  locked(() => writeRecord(fileOf(scope, key), { v: 1, key, scope, tool: String(tool), hash: hashParams({ tool: String(tool), params }), state: 'running', startedAt: new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: 0 }));
}
/** For tests: the file of a record, and a maintenance pass at a given time. */
export const recordFileForTest = (scope, key) => fileOf(scope, key);
export const maintainForTest = (scope, now = Date.now()) => locked(() => maintain(scope, now));
export const metaFileForTest = () => metaFile();
/** Strip the key fields a client sends from a tool's arguments: they are never part of the action. */
export const withoutKeys = (args) => { const { approval_id: _a, idempotency_key: _k, ...rest } = args ?? {}; return rest; };
