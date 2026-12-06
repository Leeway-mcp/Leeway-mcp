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
// The record is written before the call runs (so a crash leaves the key marked running) and completed after it, in
// a JSON file next to approvals.json (LEEWAY_IDEMPOTENCY) under the same kind of cross-process lock, so the stdio
// server, the HTTP server and the firewall share it and it survives restarts. Keys are scoped: in multi-agent mode to
// the agent, at the firewall also to the client name, so one agent's key never answers another's call. Keys expire
// after 24 hours (KEY_TTL_MS); an expired key is a new key.
//
// What the key is NOT: it never widens anything. The approval, the ledger reservation and single use work exactly as
// without it; a replayed outcome is the outcome that was recorded, and a conflict or an unknown state is a refusal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordEvent } from './policy.js';
import { hashParams } from './approvals.js';

const env = process.env;
const approvalsFile = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
export const idempotencyFile = env.LEEWAY_IDEMPOTENCY || path.join(path.dirname(approvalsFile), 'idempotency.json');
/** Client-supplied keys: 1 to 128 characters, letters, digits, "_", ".", ":" or "-" (the first one a letter or digit). */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const KEY_RULE = 'an idempotency key is 1 to 128 characters: letters, digits, "_", ".", ":" or "-"';
/** How long a key answers for its call. */
export const KEY_TTL_MS = 24 * 3600_000;
// Leeway's answer when an approval id is presented before the owner decided: the parked call stays resumable
const STILL_PENDING = /\bapproval [0-9A-Fa-f]{6,16} (is pending|does not have its quorum)/;
const LOCK_BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

const read = () => { try { const db = JSON.parse(fs.readFileSync(idempotencyFile, 'utf8')); return db && typeof db === 'object' && db.items && typeof db.items === 'object' ? db : { items: {} }; } catch { return { items: {} }; } };
const write = (db) => { fs.mkdirSync(path.dirname(idempotencyFile), { recursive: true }); fs.writeFileSync(idempotencyFile, JSON.stringify(db, null, 2)); };
function locked(fn, lock = idempotencyFile + '.lock') {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (!LOCK_BUSY.has(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }); } catch { /* raced */ }
      if (i > 500) throw new Error(`idempotency store is locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

/** The store key of (scope, key); the scope never collides with the key (it ends in a character the key cannot hold). */
const slot = (scope, key) => `${scope ?? ''}\u0000${key}`;
const purge = (db, now) => { for (const [k, r] of Object.entries(db.items)) if (!r || now - Date.parse(r.startedAt) > KEY_TTL_MS) delete db.items[k]; };

/** The scope an MCP tool call runs in: the bound agent (multi-agent mode) or the single-agent server. */
export const toolScope = (agentBindId) => (agentBindId != null && agentBindId !== '' ? `agent:${agentBindId}` : 'agent:');
/** The scope a firewall request runs in: the authenticated agent and the client token's name. */
export const firewallScope = (agentBindId, client) => `${toolScope(agentBindId)}|client:${client ?? ''}`;

const info = (r, state, key) => ({ key, state, ...(r?.startedAt && { started_at: r.startedAt }), ...(r?.finishedAt && { finished_at: r.finishedAt }), ...(r?.approvalId && { approval_id: r.approvalId }) });

/**
 * How a tool result reads: parked (with its approval id), still pending (an id presented too early: the parked call
 * stays resumable), or final. Tool results are the executors' objects; the firewall passes its own reader.
 */
export function toolOutcome(result) {
  if (!result || typeof result !== 'object') return { parked: false, resumable: false, approvalId: null };
  if (result.status === 'pending_approval' && typeof result.approval_id === 'string') return { parked: true, resumable: false, approvalId: result.approval_id.toUpperCase() };
  // the approved retry that did not run: the owner has not decided, or the node refused it before the approval was used
  const pending = result.status === 'blocked' && STILL_PENDING.test(String(result.reason ?? ''));
  const unused = result.status === 'failed' && result.approval_used === false;
  return { parked: false, resumable: pending || unused, approvalId: null };
}

/**
 * Run `fn` once under an idempotency key. With no key, `fn` runs as before.
 *
 * @param {object} o
 * @param {string|null} o.key          the client's key (validated here; invalid keys throw before anything runs)
 * @param {string} o.scope             toolScope() / firewallScope()
 * @param {string} o.tool              the tool or method the key is for (part of what the key is bound to)
 * @param {object} o.params            the call's arguments, without approval_id and idempotency_key (bound by hash)
 * @param {string|null} [o.approvalId] the approval id presented with this call
 * @param {Function} [o.outcomeOf]     reads a result: { parked, resumable, approvalId } (default: tool results)
 * @param {Function} [o.refuse]        builds a refusal (reason, info) in the caller's shape (default: a blocked tool result)
 * @param {Function} [o.replay]        annotates a replayed result (result, info) (default: adds `idempotency`)
 * @param {Function} [o.onError]       builds the result of a replayed error (message, info) (default: throws)
 * @param {boolean} [o.recordErrors]   whether a thrown error is recorded and replayed (default true: an MCP executor can
 *                                     throw after it sent, so fail closed). The firewall passes false: it throws only before
 *                                     forwarding, so the key is released and the same key may try again
 * @param {number} [o.now]
 * @param {() => Promise<any>} fn
 */
export async function withIdempotency({ key, scope, tool, params, approvalId = null, outcomeOf = toolOutcome, refuse = defaultRefuse, replay = defaultReplay, onError = defaultError, recordErrors = true, now = Date.now(), agentId = null }, fn) {
  if (key == null || key === '') return fn();
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error(`idempotency_key is invalid: ${KEY_RULE}. Nothing was run`);
  const hash = hashParams({ tool: String(tool), params });
  const id = slot(scope, key);
  const wanted = approvalId ? String(approvalId).toUpperCase() : null;
  // decide under the lock: new key (mark running), replay, resume, or refusal
  const decision = locked(() => {
    const db = read();
    purge(db, now);
    const r = db.items[id];
    const mark = (previous = null) => { db.items[id] = { key, scope, tool: String(tool), hash, state: 'running', startedAt: r?.startedAt ?? new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: process.pid, ...(previous && { previous }) }; write(db); return { run: true }; };
    if (!r) return mark();
    if (r.hash !== hash || r.tool !== String(tool)) return { refused: 'conflict', r, reason: `idempotency key "${key}" was already used for a different call${r.tool !== String(tool) ? ` (${r.tool})` : ''}: refused, nothing was run. One key covers one call; use a new key for a new call` };
    if (r.state === 'running') return { refused: 'in_flight', r, reason: `idempotency key "${key}" is still running, or its process stopped between sending and recording (started ${r.attemptAt ?? r.startedAt}): outcome unknown, nothing was run again. Check spending_report, list_approvals or the explorer, then use a new key` };
    if (r.error) return { error: r.error, r };
    if (r.approvalId) {
      // parked: the same call again is the same parked call; with its approval id it is the approved retry (once)
      if (!wanted) return { replay: r.result, r };
      if (wanted === r.approvalId) return mark(r);
      return { refused: 'conflict', r, reason: `idempotency key "${key}" belongs to a call parked as approval ${r.approvalId}, not ${wanted}: refused, nothing was run` };
    }
    return { replay: r.result, r };
  });
  if (decision.refused) {
    recordEvent('idempotency_refused', { reason: decision.reason.slice(0, 160), by: decision.refused, target: key.slice(0, 64), ...(agentId && { agentId }) });
    return refuse(decision.reason, info(decision.r, decision.refused, key));
  }
  if (decision.error) return onError(decision.error, info(decision.r, 'replayed', key));
  if (!decision.run) return replay(decision.replay, info(decision.r, 'replayed', key));
  // the call runs outside the lock (it may take minutes); whatever it returns or throws is recorded
  let result, error = null;
  try { result = await fn(); } catch (e) { error = String(e?.message ?? e).slice(0, 2000); }
  locked(() => {
    const db = read();
    const r = db.items[id] ?? { key, scope, tool: String(tool), hash, startedAt: new Date(now).toISOString() };
    const done = new Date().toISOString();
    if (error && !recordErrors) { if (r.previous) db.items[id] = { ...r.previous, attemptAt: done }; else delete db.items[id]; write(db); return; }
    if (error) { db.items[id] = { ...r, state: 'done', finishedAt: done, error, result: undefined, approvalId: undefined, previous: undefined }; write(db); return; }
    const o = outcomeOf(result);
    // an approved retry that did not run (owner undecided, node refused before the approval was used): the key stays
    // the parked call, so the next call with the approval id can still run it
    if (r.previous && o.resumable) { db.items[id] = { ...r.previous, attemptAt: done, lastAttempt: strip(result) }; write(db); return; }
    db.items[id] = { ...r, state: 'done', finishedAt: done, result: strip(result), approvalId: o.parked ? o.approvalId : undefined, previous: undefined };
    write(db);
  });
  if (error) throw new Error(error);
  return result;
}

// results are stored as plain JSON (bigints as strings), bounded like a tool answer
const strip = (v) => { try { return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))); } catch { return null; } };
const defaultRefuse = (reason, idem) => ({ status: 'blocked', reason, idempotency: idem });
const defaultReplay = (result, idem) => (result && typeof result === 'object' && !Array.isArray(result) ? { ...result, idempotency: idem } : result);
const defaultError = (message, idem) => { throw new Error(`${message} (idempotency key "${idem.key}": the recorded outcome, replayed; nothing was run again. Use a new key for a new attempt)`); };

/** For tests and the doctor: the stored record of a key in a scope, or null. */
export function idempotencyRecord(scope, key) { return read().items[slot(scope, key)] ?? null; }
/** For tests: mark a key as running without a call behind it (what a process that died between sending and recording leaves). */
export function markRunningForTest({ key, scope, tool, params, now = Date.now() }) {
  locked(() => { const db = read(); db.items[slot(scope, key)] = { key, scope, tool: String(tool), hash: hashParams({ tool: String(tool), params }), state: 'running', startedAt: new Date(now).toISOString(), attemptAt: new Date(now).toISOString(), pid: 0 }; write(db); });
}
/** Strip the key fields a client sends from a tool's arguments: they are never part of the action. */
export const withoutKeys = (args) => { const { approval_id: _a, idempotency_key: _k, ...rest } = args ?? {}; return rest; };
