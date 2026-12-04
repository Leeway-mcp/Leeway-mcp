// Policy engine: the guardrail between an AI agent and money.
// Enforced server-side, so nothing in a prompt can change these limits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { CHAINS } from './data.js';
import { ownerKeyConfigured, proofFor, verifyProof } from './owner.js';
import { numEnv, configErrors, normCounterparty, counterpartyEntryError } from './config.js';
const LOCK_BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

const env = process.env;
// Canonical counterparty (lower case, IDN in ASCII, no trailing dots, no port, IPv6 in brackets): see config.js.
export { normCounterparty };
// A list entry that does not canonicalise to itself could never match: a configuration error (the server refuses to start).
const list = (name) => {
  const out = [];
  for (const s of String(env[name] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const why = counterpartyEntryError(s);
    if (why) configErrors.push(`${name} entry "${s}" is invalid: ${why}`);
    else out.push(normCounterparty(s));
  }
  return out;
};
// "api.example.com=5,0xabc...=20" -> { 'api.example.com': 5, '0xabc...': 20 }. Names are normalised, and a name
// given twice (or in two spellings: case, trailing dot, port) keeps the LOWEST budget. A malformed entry is a
// configuration error (the server refuses to start), never silently dropped.
function budgets(v) {
  const out = Object.create(null);
  for (const p of String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = p.lastIndexOf('='), name = i > 0 && !counterpartyEntryError(p.slice(0, i)) ? normCounterparty(p.slice(0, i)) : '', raw = i > 0 ? p.slice(i + 1).trim() : '';
    if (!name || /[\s=]/.test(name) || !/^[+]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) {
      configErrors.push(`LEEWAY_COUNTERPARTY_LIMITS entry "${p}" is invalid: expected <merchant host or 0x address>=<USD>`);
      continue;
    }
    const n = Number(raw);
    out[name] = name in out ? Math.min(out[name], n) : n;
  }
  return out; // no prototype: a counterparty named "constructor" has no budget unless one is set
}

// Numeric limits are validated (config.js): an invalid value refuses to start the server, and falls back to
// the most restrictive value (0) for any code that imports this module directly.
const usd = (name, def) => numEnv(name, def, { min: 0, failClosed: 0 });
// on/off switch, off when unset; any other value is a configuration error and stays off
function onOff(name) {
  const v = String(env[name] ?? '').trim().toLowerCase();
  if (['', 'off', 'false', '0', 'no'].includes(v)) return false;
  if (['on', 'true', '1', 'yes'].includes(v)) return true;
  configErrors.push(`${name}="${env[name]}" is invalid: expected on or off`);
  return false;
}
const dailyLimitUsd = usd('LEEWAY_DAILY_LIMIT_USD', 50);
export const policy = {
  dailyLimitUsd,
  perTxLimitUsd: usd('LEEWAY_PER_TX_LIMIT_USD', 25),
  hardCapUsd: usd('LEEWAY_HARD_CAP_USD', 500),
  microAllowanceUsd: usd('LEEWAY_MICRO_ALLOWANCE_USD', 1),
  maxTxPerHour: numEnv('LEEWAY_MAX_TX_PER_HOUR', 20, { min: 0, failClosed: 0 }),
  maxMicroPerHour: numEnv('LEEWAY_MAX_MICRO_PER_HOUR', 10, { min: 0, failClosed: 0 }),
  counterpartyLimits: budgets(env.LEEWAY_COUNTERPARTY_LIMITS),
  allowlist: list('LEEWAY_ALLOWLIST'),
  denylist: list('LEEWAY_DENYLIST'),
  requireApproval: (env.LEEWAY_REQUIRE_APPROVAL ?? 'true') !== 'false',
  // grants: at most 30 days; an invalid value allows no grant at all
  grantMaxHours: numEnv('LEEWAY_GRANT_MAX_HOURS', 24, { min: 0, max: 720, minExclusive: true, failClosed: 0 }),
  grantMaxUsd: usd('LEEWAY_GRANT_MAX_USD', dailyLimitUsd),
  // budget sessions (x402): longest session, and a cap on everything spent under sessions per UTC day
  sessionMaxHours: numEnv('LEEWAY_SESSION_MAX_HOURS', 24, { min: 0, max: 720, minExclusive: true, failClosed: 0 }),
  sessionDailyCapUsd: usd('LEEWAY_SESSION_DAILY_CAP_USD', dailyLimitUsd),
  // plain-http sessions on loopback (local development only); off by default
  sessionHttpLoopback: onOff('LEEWAY_SESSION_HTTP_LOOPBACK'),
};

// Proof ledger: an append-only JSONL file, one spend per line, each line hash-chained to the one
// before it, so history survives day changes and any edit is caught by verifyLedger().
// LEEWAY_LEDGER is the pre-0.6 daily JSON ledger: only read, once, to import today's entries.
const ledgerFile = env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json');
const logFile = env.LEEWAY_LEDGER_LOG || path.join(path.dirname(ledgerFile), path.basename(ledgerFile, path.extname(ledgerFile)) + '.jsonl');
const GENESIS = '0'.repeat(64);
const HOUR_MS = 60 * 60 * 1000;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const round = (n) => Number(n.toFixed(6));

// Canonical JSON: keys sorted, no whitespace. The hash covers every field except `hash`.
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');

function readLines() {
  try { return fs.readFileSync(logFile, 'utf8').split('\n').filter((s) => s.trim()); } catch { return []; }
}

// Cross-process lock so two writers never chain onto the same head. A stale lock (crashed writer) expires.
function withLock(fn, lock = logFile + '.lock') {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (!LOCK_BUSY.has(e.code)) throw e; // Windows reports a lock file that is being deleted as EPERM/EBUSY
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }); } catch { /* raced */ }
      if (i > 500) throw new Error(`ledger is locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

// Ledger cache: every line is parsed once. Later calls read only the bytes appended since (by this
// or another process), so evaluate() costs O(new lines). A shrunk file, a changed mtime at the same
// size or a changed last line means the file was rewritten: start over. verifyLedger() always reads it all.
// File clocks can be coarse (NTFS updates the write time on a timer tick, FAT keeps 2 s): two writes within one
// tick get the same mtime, so a same-size in-place edit (or its restore) would look unchanged. While the last
// write seen is that recent ("unsettled"), the bytes already ingested are compared with their running digest.
const SETTLE_MS = 2000;
let cache = null;
const emptyCache = () => ({ size: 0, mtimeMs: 0, unsettled: true, digest: createHash('sha256'), tail: Buffer.alloc(0), lines: 0, lastLine: '', valid: 0, last: null, byDay: new Map(), byGrant: new Map(), bySession: new Map(), ended: new Set(), consumed: new Set(), chainOk: true, prevHash: GENESIS, hashAtMark: undefined });
// The chain is verified as lines are ingested (each line once), so sessions can rely on it without a full
// verifyLedger() per payment. `mark` is the highest entry this process has seen; when the file is rewritten,
// the re-read must still contain that entry with the same hash, or the ledger went backwards (truncated or
// rebuilt). That is remembered for the life of the process (see ledgerRewind).
let mark = null, rewoundHere = null;
// session ids this process has seen ended: a running server never revives one, whatever the files say later
const endedSeen = new Set();
function ingest(c, line) {
  c.lines++; c.lastLine = line;
  let e = null;
  try { e = JSON.parse(line); } catch { c.chainOk = false; return; }
  if (c.chainOk) {
    if (!e || typeof e !== 'object' || e.seq !== c.lines || e.prev !== c.prevHash || e.hash !== hashOf(e)) c.chainOk = false;
    else c.prevHash = e.hash;
  }
  if (mark && c.lines === mark.seq) c.hashAtMark = e?.hash;
  // a used owner approval (see markApprovalUsed): not a spend, never counted against limits
  if (e?.kind === 'approval_used' && typeof e.approval === 'string') { c.consumed.add(e.approval); c.valid++; c.last = e; return; }
  // an ended budget session (see endSession): not a spend; the session stays ended whatever sessions.json says
  if (e?.kind === 'session_ended' && typeof e.session === 'string') { c.ended.add(e.session); endedSeen.add(e.session); c.valid++; c.last = e; return; }
  // a started budget session (see createSession): not a spend
  if (e?.kind === 'session_started' && typeof e.session === 'string') { c.valid++; c.last = e; return; }
  // a created spend grant (see createGrant): not a spend
  if (e?.kind === 'grant_created' && typeof e.grant === 'string') { c.valid++; c.last = e; return; }
  // an owner approval decided (see recordApprovalDecision): not a spend
  if (e?.kind === 'approval_decided' && typeof e.approval === 'string') { c.valid++; c.last = e; return; }
  // the owner accepted a ledger that went backwards (see acknowledgeRewind): not a spend
  if (e?.kind === 'rewind_acknowledged') { c.valid++; c.last = e; return; }
  if (!e || typeof e.valueUsd !== 'number') return;
  c.valid++; c.last = e;
  if (!c.byDay.has(e.day)) c.byDay.set(e.day, []);
  c.byDay.get(e.day).push(e);
  if (e.grant) c.byGrant.set(e.grant, round((c.byGrant.get(e.grant) ?? 0) + e.valueUsd));
  if (e.session) { const u = c.bySession.get(e.session) ?? { usd: 0, n: 0 }; c.bySession.set(e.session, { usd: round(u.usd + e.valueUsd), n: u.n + 1 }); }
}
function readAt(fd, pos, len) { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b; }
function sync() {
  let st, fd;
  try { st = fs.statSync(logFile); fd = fs.openSync(logFile, 'r'); } catch { return (cache = emptyCache()); }
  try {
    if (cache && cache.size) {
      const tail = Buffer.from(cache.lastLine + '\n');
      const moved = st.size < cache.size || (st.size === cache.size && st.mtimeMs !== cache.mtimeMs);
      let rewritten = moved || !readAt(fd, cache.size - tail.length, tail.length).equals(tail);
      // same mtime as a write seen within one clock tick: compare what was ingested, byte for byte (by digest)
      if (!rewritten && cache.unsettled && st.mtimeMs === cache.mtimeMs) {
        rewritten = createHash('sha256').update(readAt(fd, 0, cache.size)).digest('hex') !== cache.digest.copy().digest('hex');
      }
      if (rewritten) cache = null;
    }
    const fresh = !cache;
    cache ??= emptyCache();
    if (st.size > cache.size) {
      const buf = readAt(fd, cache.size, st.size - cache.size);
      const end = buf.lastIndexOf(0x0a) + 1; // complete lines only; a half-written line waits
      for (const s of buf.subarray(0, end).toString('utf8').split('\n')) if (s.trim()) ingest(cache, s);
      cache.digest.update(buf.subarray(0, end));
      cache.size += end;
      cache.tail = readAt(fd, Math.max(0, cache.size - 64), Math.min(64, cache.size));
    }
    cache.mtimeMs = st.mtimeMs;
    cache.unsettled = !(Date.now() - st.mtimeMs >= SETTLE_MS); // a clock behind the file's counts as recent

    // a re-read (the file was rewritten) that lost the highest entry seen so far, or changed it: went backwards
    if (fresh && mark && !rewoundHere && (cache.lines < mark.seq || cache.hashAtMark !== mark.hash)) {
      rewoundHere = `the ledger went backwards: entry ${mark.seq} (${String(mark.hash).slice(0, 12)}…) seen by this process is ${cache.lines < mark.seq ? `gone (${cache.lines} entries now)` : 'different now'}`;
    }
    if (cache.chainOk && cache.lines && (!mark || cache.lines >= mark.seq)) mark = { seq: cache.lines, hash: cache.prevHash };
    return cache;
  } finally { fs.closeSync(fd); }
}

// Appends one entry as a single line, chained to the last one. Callers hold the lock.
function appendEntry(body) {
  const c = sync();
  const last = c.lines ? JSON.parse(c.lastLine) : null;
  const entry = { seq: (last?.seq ?? 0) + 1, ...body, prev: last?.hash ?? GENESIS };
  entry.hash = hashOf(entry);
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
  // head marker for other processes (doctor): only ever moves forward, so a later rebuild cannot hide
  let m = null;
  try { m = JSON.parse(fs.readFileSync(headFile, 'utf8')); } catch { /* none yet */ }
  if (!(m?.seq >= entry.seq)) { try { fs.writeFileSync(headFile, JSON.stringify({ seq: entry.seq, hash: entry.hash, at: entry.at })); } catch { /* best effort */ } }
  sync();
  return entry;
}
const headFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.head.json');
const readMark = () => { try { const m = JSON.parse(fs.readFileSync(headFile, 'utf8')); return Number.isInteger(m?.seq) && typeof m.hash === 'string' ? m : null; } catch { return null; } };

// What to tell the owner about a ledger that went backwards, per case. The recovery is the same for every case:
// restore the newest copy from a backup, or accept the ledger as it is now (an owner-only terminal command).
const REWIND_RECOVERY = 'or, if you changed it on purpose and accept the ledger as it is now, run `leeway-mcp ledger acknowledge-rewind` in a terminal; then restart the server';
const REWIND_FIX = {
  process: `this running server saw a ledger entry that is gone or different now: the ledger was truncated, rebuilt or replaced while it ran. Restore the newest copy of the ledger from a backup, ${REWIND_RECOVERY}`,
  shorter: `the ledger was truncated or restored from an older copy after ledger.head.json recorded a later entry. Restore the newest copy of the ledger from a backup, ${REWIND_RECOVERY}`,
  different: `the ledger was rebuilt or replaced after ledger.head.json recorded its head. Restore the matching ledger from a backup, ${REWIND_RECOVERY}`,
  'no-marker': `ledger.head.json was deleted (or the ledger comes from another setup). Restore ledger.head.json together with the ledger from a backup, ${REWIND_RECOVERY}`,
  emptied: `the ledger was emptied or deleted (and ledger.head.json with it) while state that 0.7.5 records in the ledger still exists. Restore ledger.jsonl and ledger.head.json from a backup, ${REWIND_RECOVERY}`,
};
const rewound = (kind, detail) => ({ rewound: true, kind, detail, fix: REWIND_FIX[kind] });
// Upgrade from 0.7.4: grants created before 0.7.5 have 3-byte ids (G + 6 hex) and no grant_created ledger entry. 0.7.5
// creates 8-byte ids (G + 16 hex) and records every one in the ledger first. The id is part of what the owner signs.
const LEGACY_GRANT_ID = /^G[0-9A-F]{6}$/i;
// State that every 0.7.5 write records in the ledger first (session_started, grant_created, approval_decided): any of it
// alongside an empty ledger means the ledger was emptied. State from before 0.7.5 (legacy ids) is counted apart.
function stateNeedingEntries(t = Date.now()) {
  const live = readGrants().filter((g) => g && typeof g === 'object' && !g.revokedAt && t < Date.parse(g.expiresAt));
  const legacyGrants = live.filter((g) => LEGACY_GRANT_ID.test(String(g.id ?? ''))).length;
  return { sessions: readSessions().length, grants: live.length - legacyGrants, legacyGrants, approvals: readDecidedApprovals(t), legacyApprovals: readDecidedApprovals(t, true) };
}

/**
 * Whether the ledger went backwards: this process saw an entry that is gone or different now, or the head
 * marker (ledger.head.json, written on every append and never moved back) names an entry the ledger no longer
 * has, or the ledger is empty while state that 0.7.5 records in it exists. The hash chain alone cannot see a
 * truncated or rebuilt file. An agent that can write the state files can also rewrite the marker, so this flags
 * a rewind; it does not prove there was none. Used by doctor, list_sessions and the payment path; while it holds,
 * no approval is used and no grant or budget session covers anything.
 * @returns {{rewound: boolean, kind?: string, detail?: string, fix?: string}}
 */
export function ledgerRewind() {
  const c = readLog();
  if (rewoundHere) return rewound('process', rewoundHere);
  const m = readMark();
  // the first start of 0.7.5 writes the marker (see initHeadMarker): seq 0 on an empty ledger, the head of an older
  // ledger otherwise. A ledger with entries and no marker was rebuilt, or the marker was removed.
  if (!m && c.lines) return rewound('no-marker', `the ledger has ${c.lines} entries but no head marker (ledger.head.json is missing)`);
  if (!m || m.seq === 0) {
    if (c.lines) return { rewound: false };
    const s = stateNeedingEntries();
    const none = m ? 'its head marker records no entry' : 'there is no head marker';
    if (s.sessions) return rewound('emptied', `sessions.json lists ${s.sessions} budget session(s), but the ledger is empty and ${none}`);
    if (s.grants) return rewound('emptied', `grants.json lists ${s.grants} unexpired grant(s) created by 0.7.5, but the ledger is empty and ${none}`);
    // every 0.7.5 approval decision is recorded in the ledger too (approval_decided): a decided approval that can still
    // be used, without any ledger entry, means the ledger was emptied (and with it the record that it was used)
    if (s.approvals) return rewound('emptied', `approvals.json lists ${s.approvals} approved request(s) still inside their use window, but the ledger is empty and ${none}`);
    return { rewound: false };
  }
  if (c.lines < m.seq) return rewound('shorter', `the ledger has ${c.lines} entries, but entry ${m.seq} (${m.hash.slice(0, 12)}…) was written to it earlier (ledger.head.json)`);
  let e = null;
  try { e = JSON.parse(c.lines === m.seq ? c.lastLine : readLines()[m.seq - 1]); } catch { /* reported below */ }
  return e?.hash === m.hash ? { rewound: false } : rewound('different', `entry ${m.seq} of the ledger is not the one written earlier (ledger.head.json names ${m.hash.slice(0, 12)}…)`);
}
/** The head marker as stored (ledger.head.json), or null. For doctor. */
export const ledgerHead = () => readMark();
// The payment path: incremental chain state, this process's memory, and the head marker, checked like
// ledgerRewind (the entry at the marker's seq must carry the marker's hash, whether or not entries follow it).
// The marker normally names the last entry, so the common case reads nothing beyond the cache.
function sessionLedgerOk(c) {
  if (!c.chainOk || rewoundHere) return false;
  return !ledgerRewind().rewound;
}

// First start of 0.7.5 (no marker has ever been written):
//  - an older ledger with entries gets a marker for its head, when the chain verifies and nothing in the ledger or
//    sessions.json comes from a version that writes markers (no budget session exists, none is recorded);
//  - an empty ledger gets a seq-0 marker ("first start"), unless state that 0.7.5 records in the ledger exists
//    (sessions, grants with 0.7.5 ids, approvals 0.7.5 decided): then the ledger was emptied, and that stays a rewind.
//    Grants and approved requests from 0.7.4 (legacy ids) carry no ledger entry and are not a rewind signal.
// Otherwise a missing marker stays a rewind (ledgerRewind): deleting it while the server is stopped does not re-arm a
// rebuilt ledger. After this first start every append moves the marker forward.
function initHeadMarker() {
  try {
    if (readMark() || fs.existsSync(headFile)) return;
    const lines = readLines();
    if (!lines.length) {
      if (legacyEntries().length) return; // a pre-0.6 ledger.json is imported on the first read, which writes the marker
      // nothing is created for an install that has no state directory yet (`--version`, `doctor` on a new machine)
      if (!fs.existsSync(path.dirname(headFile))) return;
      const s = stateNeedingEntries();
      if (s.sessions || s.grants || s.approvals) return;
      withLock(() => {
        if (readMark() || fs.existsSync(headFile) || readLines().length) return;
        fs.writeFileSync(headFile, JSON.stringify({ seq: 0, hash: GENESIS, at: new Date().toISOString(), init: 'first start of 0.7.5 on an empty ledger', ...(s.legacyGrants && { legacyGrants: s.legacyGrants }), ...(s.legacyApprovals && { legacyApprovals: s.legacyApprovals }) }));
      });
      return;
    }
    if (readSessions().length) return;
    if (lines.some((l) => { try { const e = JSON.parse(l); return e?.session != null || e?.kind === 'session_ended' || e?.kind === 'grant_created' || e?.kind === 'approval_decided' || e?.kind === 'rewind_acknowledged'; } catch { return true; } })) return;
    withLock(() => {
      if (readMark() || fs.existsSync(headFile)) return;
      const v = verifyLedger();
      if (!v.ok || !v.entries) return;
      const last = JSON.parse(readLines()[v.entries - 1]);
      fs.writeFileSync(headFile, JSON.stringify({ seq: v.entries, hash: v.head, at: last.at, init: 'first start with head markers' }));
    });
  } catch { /* best effort: without a marker, sessions stay off and doctor says why */ }
}

/**
 * Owner-only (`leeway-mcp ledger acknowledge-rewind`, on a terminal): accepts the ledger as it is now after it went
 * backwards. Appends a rewind_acknowledged entry (what was detected, the previous marker, who acknowledged, and the
 * owner's signature when an owner key is configured) and moves the head marker to that entry. Refuses when the chain
 * does not verify (restore that from a backup) or when nothing went backwards. Spends, grant and session usage and
 * single-use approval records that the lost entries held are gone for good: that is what the owner accepts.
 * A running server keeps refusing until it is restarted (it remembers what it saw).
 */
export function acknowledgeRewind({ by = 'cli', signer = null, now = Date.now() } = {}) {
  return withLock(() => {
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): acknowledge-rewind only accepts a ledger whose chain is intact; restore ${v.file} from a backup`);
    const rw = ledgerRewind();
    if (!rw.rewound) throw new Error('the ledger has not gone backwards: nothing to acknowledge');
    const prev = readMark();
    const at = new Date(now).toISOString();
    const payload = { t: 'leeway-rewind-ack', v: 1, detail: rw.detail, entries: v.entries, head: v.head, at };
    const proof = signer && signer !== 'telegram' ? proofFor(signer, payload) : null;
    if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: the acknowledgement must be signed with it (run `leeway-mcp ledger acknowledge-rewind` in a terminal and enter the owner passphrase)');
    const entry = appendEntry({ at, day: dayOf(at), kind: 'rewind_acknowledged', by: String(by), detail: rw.detail, previousHead: prev ? { seq: prev.seq, hash: prev.hash } : null, ...(proof && { proof }) });
    // the marker only ever moves forward on append; here it is reset to the new head on purpose
    fs.writeFileSync(headFile, JSON.stringify({ seq: entry.seq, hash: entry.hash, at, acknowledged: true }));
    mark = { seq: entry.seq, hash: entry.hash };
    return { seq: entry.seq, detail: rw.detail, kind: rw.kind, previous: prev, signed_via: proof?.via ?? null, file: v.file };
  });
}
function append({ at, valueUsd, counterparty, memo, grant, session }) {
  return appendEntry({ at, day: dayOf(at), valueUsd, counterparty: normCounterparty(counterparty), memo: memo ?? '', ...(grant && { grant: String(grant) }), ...(session && { session: String(session) }) });
}

/**
 * Records that owner approval `id` is being used, in the hash-chained ledger, under the ledger lock, before
 * anything is signed. An approval is single-use for good: once its entry exists this refuses it again,
 * whatever approvals.json says (a flag set back to unused, a fresh process). It also refuses while the
 * ledger fails verification, so the entry cannot be edited out without stopping every approval.
 * @returns {string|null} null when recorded, otherwise why the approval may not be used
 */
export function markApprovalUsed(id, paramsHash, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) return `the spend ledger fails verification (${v.error}, entry ${v.firstBadSeq}): approvals are refused until the owner checks ${v.file}`;
    // a ledger that went backwards may have lost the record that this approval was used: no approval is used meanwhile
    const rw = ledgerRewind();
    if (rw.rewound) return rewindRefusal(rw);
    if (sync().consumed.has(String(id))) return `approval ${id} was already used`;
    const at = new Date(now).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'approval_used', approval: String(id), paramsHash: String(paramsHash) });
    return null;
  });
}
/**
 * Records that the owner approved request `id`, in the hash-chained ledger (kind approval_decided, not a spend), before
 * the decision is stored. A ledger that has decided approvals therefore always has entries and a head marker, so
 * emptying it and removing the marker while approvals.json still lists a usable approval counts as a rewind.
 */
export function recordApprovalDecision(id, paramsHash, now = Date.now()) {
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'approval_decided', approval: String(id), paramsHash: String(paramsHash) });
  });
}
// Approved requests in approvals.json still inside their use window (used or not): each one has an approval_decided
// entry. Counted from what makes an approval usable (status approved, or a use-by time or owner proof, inside the same
// window consume() checks), never from decidedAt, which consume() does not need and which can be deleted.
// Upgrade from 0.7.4: requests created before 0.7.5 have 3-byte ids (approvals.js LEGACY_ID) and, when 0.7.4 approved
// them, no approval_decided entry; they are not a rewind signal. 0.7.5 only creates 8-byte ids and never approves a
// 3-byte one (approvals.js decide: the agent requests it again), so every approved 3-byte request was decided by 0.7.4;
// the id is part of what the owner signs, so a 0.7.5 approval cannot be relabelled as a legacy one when an owner key is set.
const approvalsFile = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
const LEGACY_APPROVAL_ID = /^[0-9A-F]{6}$/i;
function readDecidedApprovals(t, legacy = false) {
  try {
    const d = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
    return (Array.isArray(d.items) ? d.items : []).filter((a) => a && typeof a === 'object' && LEGACY_APPROVAL_ID.test(String(a.id ?? '')) === legacy
      && (a.status === 'approved' || a.useBy != null || a.proof != null) && t <= Date.parse(a.useBy ?? a.expiresAt)).length;
  } catch { return 0; }
}
/** What the agent is told while the ledger reads as rewound (approvals refused, grants and sessions off). */
export const rewindRefusal = (rw) => `the spend ledger went backwards (${rw.detail}): no approval can be used and no grant or session covers anything until the owner restores the ledger from a backup or runs \`leeway-mcp ledger acknowledge-rewind\` in a terminal, then restarts the server`;
/** True when the ledger records approval `id` as used. */
export const approvalUsedInLedger = (id) => readLog().consumed.has(String(id));

// Today's entries from a pre-0.6 ledger.json, imported once into an empty log.
function legacyEntries() {
  try {
    const old = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    return old?.day === dayOf(Date.now()) && Array.isArray(old.entries) ? old.entries : [];
  } catch { return []; }
}
function importLegacy() {
  for (const e of legacyEntries()) append({ at: e.at, valueUsd: Number(e.valueUsd) || 0, counterparty: e.counterparty, memo: e.memo });
}

function readLog() {
  if (!sync().lines && legacyEntries().length) withLock(() => { if (!sync().lines) importLegacy(); });
  return sync();
}

// Totals for the UTC day of `now`, per counterparty, and the rolling 60-minute window ending at `now`.
// In-flight spends (reservations made right before signing, see reserveSpend) count like ledger
// entries, so parallel requests cannot all pass against the same remaining budget.
function stateAt(c, now, claims = readClaims()) {
  const t = new Date(now).getTime(), day = dayOf(t);
  const pending = claims.filter((x) => typeof x.at === 'number' && x.at <= t).map((x) => ({ at: new Date(x.at).toISOString(), day: dayOf(x.at), valueUsd: x.usd, counterparty: x.who || '' }));
  const today = [...(c.byDay.get(day) ?? []), ...pending.filter((e) => e.day === day)];
  const byCounterparty = {};
  for (const e of today) if (e.counterparty) byCounterparty[e.counterparty] = round((byCounterparty[e.counterparty] ?? 0) + e.valueUsd);
  const hour = [...[...new Set([dayOf(t - HOUR_MS), day])].flatMap((d) => c.byDay.get(d) ?? []), ...pending]
    .filter((e) => { const at = Date.parse(e.at); return at > t - HOUR_MS && at <= t; });
  return {
    day, today, byCounterparty,
    spentUsd: round(today.reduce((a, e) => a + e.valueUsd, 0)),
    // $0 entries (calls that moved no priced value) count as transactions, not as micro-payments
    lastHour: { transactions: hour.length, microPayments: hour.filter((e) => e.valueUsd > 0 && e.valueUsd <= policy.microAllowanceUsd).length },
  };
}

/**
 * Evaluate a proposed spend. `now` (Date or ms) is injectable for tests. `grants: false` ignores spend
 * grants (equity buys). `grantScope` narrows which grants may cover the spend: swaps pass
 * swapGrantScope(chain, sellToken), so only a grant for that exact scope matches, while limits, budgets
 * and lists still apply to the counterparty ("kyberswap"). When a grant covers the spend, `grant` is its
 * id and `coveredReasons` what it waived.
 * @returns {{decision: 'allow'|'needs_approval'|'deny', reasons: string[], remainingTodayUsd: number, counterparty: string, lastHour: {transactions: number, microPayments: number}, grantScope?: string, grant?: string, coveredReasons?: string[]}}
 */
export function evaluate({ valueUsd, recipient = '', merchant = '', flagged = false, reputationUnavailable = false, grants = true, grantScope = '', parties = [], x402 = false, x402Host = '', sessions = true, now = Date.now() }) {
  const c = readLog();
  const l = stateAt(c, now);
  const remaining = Math.max(0, policy.dailyLimitUsd - l.spentUsd);
  const who = normCounterparty(merchant || recipient);
  const reasons = [];
  let decision = 'allow';
  const deny = (r) => { decision = 'deny'; reasons.push(r); };
  const ask = (r) => { if (decision !== 'deny') decision = 'needs_approval'; reasons.push(r); };
  let velocity = false; // a velocity limit was hit: no budget session waives it

  if (!(valueUsd >= 0)) deny('value must be a non-negative number');
  if (flagged) deny('counterparty is flagged as malicious');
  if (who && policy.denylist.includes(who)) deny(`${who} is on the denylist`);
  // whoever really receives the value (x402 pay-to, token transfer recipients, allowance spenders)
  for (const p of new Set(parties.map(normCounterparty))) if (p && p !== who && policy.denylist.includes(p)) deny(`${p} is on the denylist`);
  if (valueUsd > policy.hardCapUsd) deny(`exceeds hard cap of $${policy.hardCapUsd}`);
  if (policy.allowlist.length && who && !policy.allowlist.includes(who) && valueUsd > policy.microAllowanceUsd) {
    deny(`${who} is not on the allowlist`);
  }
  if (decision !== 'deny') {
    const micro = valueUsd <= policy.microAllowanceUsd;
    const microOk = micro && l.spentUsd + valueUsd <= policy.dailyLimitUsd;
    // velocity: a loop of small spends surfaces to a human instead of quietly draining the budget
    // $0 actions count toward the transaction limit only (they are recorded too, see execute.js gate)
    if (micro && valueUsd > 0 && l.lastHour.microPayments >= policy.maxMicroPerHour) { velocity = true; ask(`more than ${policy.maxMicroPerHour} micro-payments in the last hour`); }
    if (l.lastHour.transactions >= policy.maxTxPerHour) { velocity = true; ask(`more than ${policy.maxTxPerHour} transactions in the last hour`); }
    const cap = who ? policy.counterpartyLimits[who] : undefined;
    const spentWho = l.byCounterparty[who] ?? 0;
    if (cap != null && spentWho + valueUsd > cap) ask(`above daily budget for ${who} ($${spentWho.toFixed(2)} of $${cap})`);
    if (microOk && decision === 'allow' && !reputationUnavailable) {
      reasons.push(valueUsd === 0 ? `moves no priced value (counts toward the limit of ${policy.maxTxPerHour} transactions per hour)` : `within micro-payment allowance ($${policy.microAllowanceUsd})`);
    } else if (!microOk) {
      if (valueUsd > policy.perTxLimitUsd) ask(`above per-transaction limit of $${policy.perTxLimitUsd}`);
      if (valueUsd > remaining) ask(`above remaining daily budget ($${remaining.toFixed(2)} of $${policy.dailyLimitUsd})`);
      if (decision === 'allow' && policy.requireApproval && valueUsd > policy.microAllowanceUsd) ask('owner requires approval for non-micro spends');
    }
  }
  // reputation that could not be read is unknown, not clean: a human decides, and no grant waives it
  if (reputationUnavailable) ask('counterparty reputation unavailable (reputation service down or rate-limited): the micro-allowance and grants do not apply only because reputation is unknown; retry in a minute');
  if (decision === 'allow' && !reasons.length) reasons.push('within all limits');
  const scope = String(grantScope || '').toLowerCase();
  // Budget sessions cover x402 payments only: the executor passes x402Host (sessionHostOf the paid URL) from
  // payX402 / x402_quote and nowhere else. A session never overrides a deny, never waives a velocity limit
  // or unknown reputation, and must name this exact host (or a wildcard suffix of it).
  const host = typeof x402Host === 'string' ? x402Host : '';
  const isX402 = x402 === true || Boolean(host);
  const base = { remainingTodayUsd: Number(remaining.toFixed(2)), counterparty: who, lastHour: l.lastHour, ...(scope && { grantScope: scope }), ...(isX402 && { x402: true, ...(host && { x402Host: host }) }) };
  // Only a payment that would otherwise need a human: micro-payments the policy already allows are not charged
  // to a session. A ledger that fails its chain or went backwards stops every session.
  if (sessions && host && who && normCounterparty(host) === who && decision === 'needs_approval' && !velocity && !reputationUnavailable && valueUsd > 0 && sessionLedgerOk(c)) {
    const s = matchSession(c, host, valueUsd, now);
    if (s) return { decision: 'allow', reasons: [`covered by session ${s.id} ($${s.remainingUsd.toFixed(2)} of $${s.maxUsdTotal} left, max $${s.maxUsdPerPayment} per payment, expires ${s.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`], ...(decision === 'needs_approval' && { coveredReasons: reasons }), session: s.id, ...base };
  }
  // deny is sticky above, so needs_approval here only ever carries approval-type reasons (per-tx limit, daily
  // budget, owner approval, counterparty budget): those a grant may waive. A velocity limit is never waived.
  // An x402 payment matches a grant only when its URL's canonical key (sessionHostOf: https, no credentials, no
  // trailing dot, default port) IS the grant's host: http, another port or userinfo never borrow a host's grant.
  const x402Ok = !isX402 || (host !== '' && host === who);
  const g = decision === 'needs_approval' && grants && !velocity && !reputationUnavailable && x402Ok && who && valueUsd > 0 ? matchGrant(c, scope || (SWAP_SCOPE_RE.test(who) ? '' : who), valueUsd, now) : null;
  if (g) return { decision: 'allow', reasons: [`covered by grant ${g.id} ($${g.remainingUsd.toFixed(2)} of $${g.maxUsdTotal} left, expires ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`], coveredReasons: reasons, grant: g.id, ...base };
  // a session or grant names this merchant but does not cover the payment: say why, so the agent does not just retry
  if (decision === 'needs_approval' && who && valueUsd > 0) {
    const why = uncoveredReason(c, { who, host, isX402, scope: scope || (SWAP_SCOPE_RE.test(who) ? '' : who), valueUsd, velocity, reputationUnavailable, grants, sessions, now });
    if (why) reasons.push(why);
  }
  return { decision, reasons, ...base };
}

// Why the sessions and grants that name this counterparty do not cover a payment that needs approval, or null.
function uncoveredReason(c, { who, host, isX402, scope, valueUsd, velocity, reputationUnavailable, grants, sessions, now }) {
  const bare = (h) => String(h).replace(/:\d+$/, '');
  const ss = isX402 && sessions ? readSessions().map((s) => sessionView(s, c, now)).filter((s) => s.merchants.some((m) => (host ? sessionMerchantMatches(m, host) : false) || bare(m) === bare(who) || (m.startsWith('*.') && bare(who).endsWith(m.slice(1))))) : [];
  const gs = grants ? readGrants().map((g) => grantView(g, c, now)).filter((g) => g.counterparty === (isX402 ? who : scope) || (isX402 && bare(g.counterparty) === bare(who))) : [];
  if (!ss.length && !gs.length) return null;
  const names = [...ss.map((s) => `session ${s.id}`), ...gs.map((g) => `grant ${g.id}`)].join(', ');
  const not = (what) => `${names} ${ss.length + gs.length > 1 ? 'do' : 'does'} not cover this payment: ${what}`;
  if (velocity) return not('a velocity limit was hit, and sessions and grants never waive one');
  if (reputationUnavailable) return not('the counterparty reputation is unknown, and sessions and grants never cover that');
  if (!c.chainOk || rewoundHere || ledgerRewind().rewound) return not('the spend ledger fails verification or went backwards, so no session or grant covers anything');
  if (isX402 && !host) return not(`the URL is not a plain https URL (sessions and grants cover https only; plain http only for a loopback host with LEEWAY_SESSION_HTTP_LOOPBACK=on; no credentials in the URL)`);
  const x = ss[0] ?? gs[0];
  if (ss.length && host && !ss.some((s) => s.merchants.some((m) => sessionMerchantMatches(m, host)))) return not(`it names ${ss[0].merchants.join(', ')}, not ${host} (host and port must match exactly)`);
  if (gs.length && !ss.length && isX402 && host !== who) return not(`grant ${gs[0].id} is for ${gs[0].counterparty}; an x402 payment matches a grant only for the exact https host, without another port`);
  if (x.status !== 'active') return not(`${x === ss[0] ? 'session' : 'grant'} ${x.id} is ${x.status.replace('_', ' ')}`);
  if (ss[0] && valueUsd > ss[0].maxUsdPerPayment) return not(`$${valueUsd} is above the per-payment cap of $${ss[0].maxUsdPerPayment}`);
  if (ss[0] && ss[0].paymentsLeft === 0) return not(`all ${ss[0].maxPayments} payments of session ${ss[0].id} are used`);
  if (x.remainingUsd < valueUsd) return not(`only $${x.remainingUsd} of $${x.maxUsdTotal} is left`);
  if (gs[0] && gs[0].maxUsdPerTx != null && valueUsd > gs[0].maxUsdPerTx) return not(`$${valueUsd} is above the per-transaction cap of $${gs[0].maxUsdPerTx}`);
  if (ss[0]) return not(`the daily cap for all sessions (LEEWAY_SESSION_DAILY_CAP_USD, $${policy.sessionDailyCapUsd}) would be exceeded`);
  return null;
}

/**
 * Append a spend to the proof ledger. `counterparty` is the merchant or recipient the policy evaluated.
 * A spend under a grant passes the `claim` id claimGrant() returned: the entry is appended and the claim
 * released under the same ledger lock, so the grant's room is never counted twice or not at all.
 */
export function record({ valueUsd, counterparty = '', memo, grant, session, claim, now = Date.now() }) {
  const at = new Date(now).toISOString();
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const entry = append({ at, valueUsd: Number(valueUsd) || 0, counterparty, memo, grant, session });
    if (claim) dropClaim((x) => x.id === claim);
    else if (grant) dropClaim((x) => x.grant === grant && x.pid === process.pid);
    else if (session) dropClaim((x) => x.session === session && x.pid === process.pid);
    return entry;
  });
}

/**
 * Recompute the hash chain. Any edited, removed, reordered or inserted line breaks it.
 * @returns {{ok: boolean, entries: number, firstBadSeq?: number, error?: string, head: string, file: string}} head = hash of the last valid entry
 */
export function verifyLedger() {
  const lines = readLines();
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e = null;
    try { e = JSON.parse(lines[i]); } catch { /* reported below */ }
    const why = !e || typeof e !== 'object' ? 'line is not valid JSON'
      : e.seq !== i + 1 ? `expected seq ${i + 1}, found ${e.seq}`
      : e.prev !== prev ? 'prev does not match the hash of the previous entry'
      : e.hash !== hashOf(e) ? 'hash does not match the entry'
      : null;
    if (why) return { ok: false, entries: lines.length, firstBadSeq: i + 1, error: why, head: prev, file: logFile };
    prev = e.hash;
  }
  return { ok: true, entries: lines.length, head: prev, file: logFile };
}

/** Spend today (UTC day), per-day totals for the last `days` days (max 30), current hour counts and the active policy. */
export function report({ days = 1, now = Date.now() } = {}) {
  const c = readLog();
  const l = stateAt(c, now);
  const n = Math.min(30, Math.max(1, Math.floor(days) || 1));
  const history = Array.from({ length: n }, (_, i) => {
    const day = dayOf(new Date(now).getTime() - i * 24 * HOUR_MS);
    const es = c.byDay.get(day) ?? [];
    return { day, spentUsd: round(es.reduce((a, e) => a + e.valueUsd, 0)), transactions: es.length };
  });
  const counterparties = Object.fromEntries(Object.entries(l.byCounterparty).map(([k, v]) => [k, { spentUsd: v, ...(policy.counterpartyLimits[k] != null && { limitUsd: policy.counterpartyLimits[k] }) }]));
  return {
    day: l.day, spentUsd: l.spentUsd, remainingUsd: Math.max(0, policy.dailyLimitUsd - l.spentUsd),
    entries: l.today.map(({ seq, at, valueUsd, counterparty, memo, grant, session }) => ({ seq, at, valueUsd, counterparty, memo, grant, ...(session && { session }) })),
    counterparties,
    lastHour: { ...l.lastHour, maxTransactions: policy.maxTxPerHour, maxMicroPayments: policy.maxMicroPerHour },
    history,
    ledger: { file: logFile, entries: c.valid, head: c.last?.hash ?? GENESIS },
    grants: listGrants({ now }).filter((g) => g.status === 'active'),
    sessions: listSessions({ now }).filter((x) => x.status === 'active').map(({ id, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, spentUsd, remainingUsd, payments, paymentsLeft, expiresAt, template }) => ({ id, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, spentUsd, remainingUsd, payments, paymentsLeft, expiresAt, ...(template && { template }) })),
    policy,
  };
}

/* ---------------- spend grants ---------------- */
// A grant is the owner's time-boxed pre-approval: "up to $X to counterparty Y until T". It can only turn
// needs_approval into allow, never override a deny. Only the owner creates grants (Telegram button, CLI);
// no MCP tool writes this file. Usage is summed from ledger entries carrying the grant id, so it cannot
// drift from the proof ledger.
const grantsFile = env.LEEWAY_GRANTS || path.join(path.dirname(logFile), 'grants.json');
const COUNTERPARTY_RE = /^(0x[0-9a-f]{40}|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?)$/;
// Swap grants are scoped to one sold token on one chain: "kyberswap:<chain>:<sellTokenAddress>" (native
// coin = 0xeeee…eeee). A bare "kyberswap" grant (0.7.0 and earlier) covered every swap: it can no longer
// be created and no longer covers anything (listed with status "unscoped" until it expires).
const SWAP_SCOPE_RE = /^kyberswap:([a-z0-9-]+):(0x[0-9a-f]{40})$/;
const UNSCOPED = new Set(['kyberswap']);
/** Grant scope for a KyberSwap swap selling `sellToken` (address, or the 0xeeee… native placeholder) on `chain`. */
export const swapGrantScope = (chain, sellToken) => `kyberswap:${String(chain).toLowerCase()}:${String(sellToken).toLowerCase()}`;
const scopeOf = (counterparty) => {
  const m = SWAP_SCOPE_RE.exec(counterparty);
  if (m) return { kind: 'swap', chain: m[1], sellToken: m[2] };
  return UNSCOPED.has(counterparty) ? { kind: 'unscoped_swap' } : { kind: 'counterparty' };
};
const readGrants = () => { try { const d = JSON.parse(fs.readFileSync(grantsFile, 'utf8')); return Array.isArray(d.grants) ? d.grants : []; } catch { return []; } };
function writeGrants(grants) {
  const tmp = `${grantsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ grants }, null, 2));
  fs.renameSync(tmp, grantsFile);
}
// In-flight spends under a grant: claimed by the executor right before signing, released by record()
// (or releaseClaim() when the spend fails). Claims live in a file next to the ledger and are only written
// under the ledger lock, so two processes sharing one ledger (stdio + HTTP) cannot both reserve the last
// of a grant's room. A claim never released lapses after 10 min.
const claimsFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.claims.json');
const CLAIM_MS = 10 * 60 * 1000;
function readClaims(live = Date.now()) {
  try { const d = JSON.parse(fs.readFileSync(claimsFile, 'utf8')); return Array.isArray(d.claims) ? d.claims.filter((x) => x && x.until > live) : []; } catch { return []; }
}
// Callers hold the ledger lock. Expired claims are pruned on every write.
function writeClaims(claims) { fs.writeFileSync(claimsFile, JSON.stringify({ claims })); }
function dropClaim(pred) {
  const kept = readClaims();
  const i = kept.findIndex(pred);
  if (i >= 0) kept.splice(i, 1);
  if (i >= 0 || fs.existsSync(claimsFile)) writeClaims(kept);
  return i >= 0;
}

// What the owner signs when creating a grant (owner key mode): every field that decides what it covers.
const grantPayload = (g) => ({ t: 'leeway-grant', v: 1, id: g.id, counterparty: g.counterparty, maxUsdTotal: g.maxUsdTotal, maxUsdPerTx: g.maxUsdPerTx ?? null, expiresAt: g.expiresAt, createdAt: g.createdAt });
// with an owner key, a grant without a valid owner signature or Telegram attestation covers nothing
const unsigned = (g) => ownerKeyConfigured() && !verifyProof(grantPayload(g), g.proof);

function grantView(g, c, now, claims = readClaims()) {
  const t = new Date(now).getTime();
  const spentUsd = c.byGrant.get(g.id) ?? 0;
  const remainingUsd = Math.max(0, round(g.maxUsdTotal - spentUsd - claims.filter((x) => x.grant === g.id).reduce((a, x) => a + x.usd, 0)));
  const scope = scopeOf(g.counterparty);
  // !(t < expiry): an unparseable or missing expiry counts as expired, never as forever
  const status = g.revokedAt ? 'revoked' : !(t < Date.parse(g.expiresAt)) ? 'expired' : unsigned(g) ? 'unsigned' : scope.kind === 'unscoped_swap' ? 'unscoped' : remainingUsd <= 0 ? 'used_up' : 'active';
  const { proof, ...rest } = g;
  return { ...rest, maxUsdPerTx: g.maxUsdPerTx ?? null, scope, spentUsd, remainingUsd, status, ...(proof && { signed_via: proof.via }) };
}
function matchGrant(c, key, valueUsd, now) {
  if (!key || UNSCOPED.has(key)) return null; // a swap evaluated without its scope is never covered by a grant
  // a ledger that went backwards no longer holds what was spent under a grant: no grant covers anything
  if (rewoundHere || ledgerRewind().rewound) return null;
  const claims = readClaims();
  return readGrants().map((g) => grantView(g, c, now, claims))
    .filter((g) => g.status === 'active' && g.counterparty === key && g.remainingUsd >= valueUsd && (g.maxUsdPerTx == null || valueUsd <= g.maxUsdPerTx))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))[0] ?? null;
}

/**
 * Re-checks a grant right before signing and reserves `valueUsd` of its room. The check and the reservation
 * happen under the cross-process ledger lock, against the ledger and every process's open claims.
 * @returns {string|false} a claim id to pass to record() (or releaseClaim()), or false if the grant no longer covers it
 */
export function claimGrant(id, valueUsd, now = Date.now()) {
  const g = readGrants().find((x) => x.id === id);
  if (!g || !(valueUsd > 0)) return false;
  if (!(Date.now() < Date.parse(g.expiresAt))) return false; // the real clock, whatever `now` says
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const claims = readClaims();
    const v = grantView(g, sync(), now, claims);
    if (v.status !== 'active' || v.remainingUsd < valueUsd || (v.maxUsdPerTx != null && valueUsd > v.maxUsdPerTx)) return false;
    const claim = { id: 'C' + randomBytes(6).toString('hex'), grant: id, usd: Number(valueUsd), who: g.counterparty, at: Date.now(), pid: process.pid, until: Date.now() + CLAIM_MS };
    writeClaims([...claims, claim]);
    return claim.id;
  });
}

/**
 * Re-evaluates a spend the policy allowed and reserves it, right before signing, under the cross-process
 * ledger lock. The reservation counts against the daily budget, counterparty budgets, velocity limits and
 * (if a grant covers it) the grant's room until record() or releaseClaim() drops it, so parallel requests
 * in this or any other process cannot all pass against the same remaining budget.
 * `prior` is the evaluation the caller acted on: a grant is used only if `prior` was covered by one.
 * @returns {{claim?: string, grant?: string, policy: object}} `claim` when it is still allowed, otherwise the new evaluation
 */
export function reserveSpend(prior, valueUsd, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const args = { valueUsd, merchant: prior?.counterparty || '', grants: Boolean(prior?.grant), grantScope: prior?.grantScope || '', now };
    // a session is used only if `prior` was covered by one, and only while the ledger's chain holds and it did
    // not go backwards (checked incrementally in evaluate, see sessionLedgerOk): editing or deleting session
    // spends or a session_ended entry stops every session instead of freeing budget
    // an x402 spend is re-evaluated as one (its canonical host decides whether a grant may cover it)
    const p = evaluate({ ...args, x402: Boolean(prior?.x402), x402Host: prior?.x402Host || '', sessions: Boolean(prior?.session) });
    if (p.decision !== 'allow') return { policy: p };
    const claims = readClaims();
    const claim = { id: 'C' + randomBytes(6).toString('hex'), ...(p.grant && { grant: p.grant }), ...(p.session && { session: p.session }), usd: Number(valueUsd), who: p.counterparty, at: new Date(now).getTime(), pid: process.pid, until: Date.now() + CLAIM_MS };
    writeClaims([...claims, claim]);
    return { claim: claim.id, ...(p.grant && { grant: p.grant }), ...(p.session && { session: p.session }), policy: p };
  });
}

/** Releases the claim of a spend that did not happen (failed payment or swap). True if it was still open. */
export function releaseClaim(claim) {
  if (!claim) return false;
  return withLock(() => dropClaim((x) => x.id === claim));
}

/**
 * Owner-only: create a grant. Never exposed as an MCP tool.
 * Limits: hours <= LEEWAY_GRANT_MAX_HOURS, maxUsdTotal <= LEEWAY_GRANT_MAX_USD (and the hard cap).
 */
export function createGrant({ counterparty, maxUsdTotal, maxUsdPerTx, hours, createdVia = 'owner', signer = null, now = Date.now() }) {
  const who = normCounterparty(counterparty);
  const total = Number(maxUsdTotal), perTx = maxUsdPerTx == null ? null : Number(maxUsdPerTx), h = Number(hours);
  const maxUsd = Math.min(policy.grantMaxUsd, policy.hardCapUsd);
  if (UNSCOPED.has(who)) throw new Error('swap grants are scoped to the sold token: use kyberswap:<chain>:<sellTokenAddress> (0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee for the native coin)');
  const swap = SWAP_SCOPE_RE.exec(who);
  if (swap && !CHAINS[swap[1]]) throw new Error(`unknown chain "${swap[1]}" in swap grant scope`);
  if (!swap && !COUNTERPARTY_RE.test(who)) throw new Error(`counterparty must be a merchant host, a 0x address or kyberswap:<chain>:<sellTokenAddress>, got "${counterparty}"`);
  if (policy.denylist.includes(who) || (swap && policy.denylist.includes('kyberswap'))) throw new Error(`${swap ? 'kyberswap' : who} is on the denylist`);
  if (!(total > 0)) throw new Error('grant amount must be a positive USD value');
  if (total > maxUsd) throw new Error(`grant amount $${total} is above LEEWAY_GRANT_MAX_USD ($${maxUsd})`);
  if (perTx != null && !(perTx > 0 && perTx <= total)) throw new Error('per-transaction cap must be positive and at most the grant amount');
  if (!(h > 0)) throw new Error('grant duration must be a positive number of hours');
  if (h > policy.grantMaxHours) throw new Error(`grant duration ${h}h is above LEEWAY_GRANT_MAX_HOURS (${policy.grantMaxHours}h)`);
  const t = new Date(now).getTime();
  const g = { id: 'G' + randomBytes(8).toString('hex').toUpperCase(), counterparty: who, maxUsdTotal: round(total), ...(perTx != null && { maxUsdPerTx: round(perTx) }), expiresAt: new Date(t + h * HOUR_MS).toISOString(), createdAt: new Date(t).toISOString(), createdVia: String(createdVia) };
  const proof = proofFor(signer, grantPayload(g));
  if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: grants must be signed with it (run `leeway-mcp grant ...` in a terminal and enter the owner passphrase) or come from the Telegram owner chat');
  if (proof) g.proof = proof;
  // recorded in the ledger first (kind grant_created, not a spend), like a session start: a ledger with live grants
  // always has entries and a head marker, so emptying it and removing the marker is seen as a rewind (ledgerRewind)
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(t).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'grant_created', grant: g.id });
  });
  withLock(() => writeGrants([...readGrants().filter((x) => t - Date.parse(x.expiresAt) < 7 * 24 * HOUR_MS), g]), grantsFile + '.lock');
  return grantView(g, readLog(), now);
}

/** Owner-only: revoke a grant. Spends already recorded under it stay in the ledger. */
export function revokeGrant(id, by = 'owner', now = Date.now()) {
  const key = String(id).trim().toUpperCase();
  return withLock(() => {
    const all = readGrants();
    const g = all.find((x) => x.id === key);
    if (!g) throw new Error(`no grant with id ${id}`);
    if (g.revokedAt) throw new Error(`grant ${g.id} is already revoked`);
    Object.assign(g, { revokedAt: new Date(now).toISOString(), revokedBy: String(by) });
    writeGrants(all);
    return grantView(g, readLog(), now);
  }, grantsFile + '.lock');
}

/**
 * Active grants, plus those that expired, ran out or were revoked in the last `sinceHours` hours, and
 * pre-0.7.1 unscoped swap grants until they expire. Newest first. `scope` says what each grant covers.
 */
export function listGrants({ now = Date.now(), sinceHours = 24 } = {}) {
  const c = readLog(), t = new Date(now).getTime(), claims = readClaims();
  return readGrants().map((g) => grantView(g, c, now, claims))
    .filter((g) => g.status === 'active' || g.status === 'unscoped' || !(t - Math.min(t, Date.parse(g.revokedAt ?? g.expiresAt)) >= sinceHours * HOUR_MS))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/* ---------------- budget sessions (x402) ---------------- */
// A budget session is an owner-signed spend grant scoped to x402 payments: "up to $B in total, at most $P per
// payment, to these merchant hosts, until T (and at most N payments)". It closes the approval gap for cents-sized
// paywalls without widening anything else: only payX402 / x402_quote pass the host a session can match (see
// evaluate), so send_transaction, swaps, allowances, rights and contract calls are never covered. Like grants,
// it only turns needs_approval into allow (never a deny), never waives a velocity limit or unknown reputation,
// and is created only by the owner (CLI, Telegram): no MCP tool writes sessions.json. Usage is summed from
// ledger entries carrying the session id, in-flight payments are reserved under the ledger lock (claims), and
// ending a session is written to the hash-chained ledger as well.
const sessionsFile = env.LEEWAY_SESSIONS || path.join(path.dirname(logFile), 'sessions.json');
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const LOOPBACK = (h) => h === 'localhost' || /^127(\.\d{1,3}){3}$/.test(h);
// Public Suffix List (ICANN + private sections), vendored and pinned: src/public_suffix_list.dat, refreshed
// only by scripts/update-psl.mjs. A wildcard on a public suffix, or on a name above one (amazonaws.com sits above
// s3.amazonaws.com), would cover hosts that belong to strangers. Missing or unreadable list: no wildcard at all.
const PSL_LOCAL = ['modal.run', 'gradio.live', 'loca.lt', 'localtunnel.me', 'serveo.net', 'pinggy.link', 'lhr.life', 'glitch.me'];
const PSL = (() => {
  const out = { version: null, count: 0, local: 0, private: false, rules: new Set(), wild: new Set(), except: new Set(), above: new Set() };
  try {
    const text = fs.readFileSync(new URL('./public_suffix_list.dat', import.meta.url), 'utf8');
    for (const raw of text.split('\n')) {
      const l = raw.trim();
      if (l === '// ===BEGIN PRIVATE DOMAINS===') out.private = true;
      if (!l || l.startsWith('//')) continue;
      const ex = l.startsWith('!'), wc = l.startsWith('*.');
      const ascii = domainToASCII(l.replace(/^!|^\*\./, ''));
      if (!ascii) continue;
      out.count++;
      if (ex) { out.except.add(ascii); continue; }
      (wc ? out.wild : out.rules).add(ascii);
      const labels = ascii.split('.'); // every name above a suffix (and a wildcard rule's own parent)
      for (let k = wc ? 0 : 1; k < labels.length; k++) out.above.add(labels.slice(k).join('.'));
    }
    out.version = /^\/\/ VERSION: (\S+)/m.exec(text)?.[1] ?? null;
    // Local supplement: shared hosts that hand out subdomains to anyone but are not on the upstream list (checked
    // against the 2026-12-03 list). Treated like private-section rules; only ever refuses more wildcards.
    for (const s of PSL_LOCAL) {
      out.rules.add(s); out.local++;
      const labels = s.split('.');
      for (let k = 1; k < labels.length; k++) out.above.add(labels.slice(k).join('.'));
    }
  } catch { /* fail closed below */ }
  return out;
})();
const isPublicSuffix = (h) => !PSL.except.has(h) && (!h.includes('.') || PSL.rules.has(h) || PSL.wild.has(h.slice(h.indexOf('.') + 1)));
/** Version and size of the vendored Public Suffix List. */
export const publicSuffixList = () => ({ version: PSL.version, rules: PSL.count, private: PSL.private, local: PSL.local });
const SESSION_MAX_MERCHANTS = 20;
const SESSION_MAX_PAYMENTS = 100000;

/**
 * The exact merchant key a session must name for an x402 payment to `url`: host[:port] as the WHATWG URL
 * parser canonicalises it (lower case, IDN as punycode, default port dropped). null when no session may cover
 * the URL at all: unparseable, credentials in the URL, a host with a trailing dot, an IPv6 literal, or not
 * https (plain http only on loopback, so nobody on the path can swap the pay-to under a session).
 */
export function sessionHostOf(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  const h = u.hostname;
  if (u.username || u.password || !HOST_RE.test(h)) return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK(h) && policy.sessionHttpLoopback)) return null;
  return u.port ? `${h}:${u.port}` : h;
}

/**
 * Owner input -> canonical merchant pattern: "api.example.com", "api.example.com:8443" (that port only) or
 * "*.api.example.com" (any subdomain of api.example.com, default port only, not api.example.com itself).
 * IDNs are stored as punycode. Throws on anything else: paths, credentials, trailing dots, inner or bare
 * wildcards, wildcards on IP addresses, on a single label or on a shared hosting suffix.
 */
export function normSessionMerchant(raw) {
  let s = String(raw ?? '').trim();
  const bad = (why) => { throw new Error(`invalid session merchant "${raw}": ${why}`); };
  if (!s) bad('empty');
  const wild = s.startsWith('*.');
  if (wild) s = s.slice(2);
  if (s.includes('*')) bad('a wildcard is only allowed as a leading "*." label');
  if (/[\s/\\@?#%]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) bad('give a host name only (no scheme, path, credentials or spaces)');
  if (/\.(:\d+)?$/.test(s)) bad('remove the trailing dot');
  let u;
  try { u = new URL(`https://${s}`); } catch { bad('not a valid host name'); }
  const h = u.hostname;
  if (!HOST_RE.test(h)) bad('not a valid host name (IPv6 literals are not supported)');
  if (wild) {
    if (u.port || /:\d+$/.test(s)) bad('a wildcard pattern cannot name a port');
    if (IPV4_RE.test(h)) bad('a wildcard cannot cover an IP address');
    if (h.split('.').length < 2 || /^\d+$/.test(h.split('.').at(-1))) bad('a wildcard needs at least two labels after "*."');
    if (!PSL.version || !PSL.private) bad('the public suffix list could not be loaded, so no wildcard is allowed');
    if (isPublicSuffix(h) || PSL.above.has(h)) bad(`${h} is or sits above a public suffix (Public Suffix List): anyone can get a subdomain there`);
    return `*.${h}`;
  }
  return u.port ? `${h}:${u.port}` : h;
}

/** True when merchant pattern `p` (normSessionMerchant) covers exact key `key` (sessionHostOf). */
export const sessionMerchantMatches = (p, key) => {
  if (typeof p !== 'string' || typeof key !== 'string' || !key) return false;
  if (!p.startsWith('*.')) return p === key;
  const suffix = p.slice(1); // ".api.example.com"
  return !key.includes(':') && key.length > suffix.length && key.endsWith(suffix);
};

// Built-in templates the owner can start by name; LEEWAY_SESSION_TEMPLATES adds or overrides them:
// "name=budget/perPayment/hours[/maxPayments][@merchant|merchant...]", comma-separated. An invalid entry is a
// configuration error (the server refuses to start) and is never offered.
const BUILTIN_TEMPLATES = {
  'data-apis': { budgetUsd: 1, perPaymentUsd: 0.05, hours: 24, maxPayments: null, merchants: [], description: '$1/day, $0.05 per call' },
  research: { budgetUsd: 5, perPaymentUsd: 0.25, hours: 24, maxPayments: null, merchants: [], description: '$5/day, $0.25 per call' },
};
function parseTemplates(v) {
  const out = {};
  for (const item of String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([a-z0-9][a-z0-9_-]{0,31})=(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)(?:\/(\d+))?(?:@(.+))?$/i.exec(item);
    try {
      if (!m) throw new Error('expected name=budget/perPayment/hours[/maxPayments][@merchant|merchant]');
      const [, name, b, pp, h, n, ms] = m;
      const t = { budgetUsd: Number(b), perPaymentUsd: Number(pp), hours: Number(h), maxPayments: n ? Number(n) : null, merchants: ms ? ms.split('|').map(normSessionMerchant) : [] };
      if (!(t.budgetUsd > 0 && t.perPaymentUsd > 0 && t.perPaymentUsd <= t.budgetUsd && t.hours > 0)) throw new Error('budget, per-payment cap and hours must be positive, per-payment at most the budget');
      if (t.maxPayments != null && !(t.maxPayments >= 1 && t.maxPayments <= SESSION_MAX_PAYMENTS)) throw new Error(`max payments must be 1..${SESSION_MAX_PAYMENTS}`);
      t.description = `$${t.budgetUsd} per ${t.hours}h, $${t.perPaymentUsd} per call${t.maxPayments ? `, at most ${t.maxPayments} calls` : ''}`;
      out[name.toLowerCase()] = t;
    } catch (e) { configErrors.push(`LEEWAY_SESSION_TEMPLATES entry "${item}" is invalid: ${e.message}`); }
  }
  return out;
}
const sessionTemplatesAll = { ...BUILTIN_TEMPLATES, ...parseTemplates(env.LEEWAY_SESSION_TEMPLATES) };
/** Session templates by name (built-in plus LEEWAY_SESSION_TEMPLATES). */
export const sessionTemplates = () => Object.entries(sessionTemplatesAll).map(([name, t]) => ({ name, ...t, merchants: [...t.merchants] }));

const readSessions = () => { try { const d = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')); return Array.isArray(d.sessions) ? d.sessions.filter((x) => x && typeof x === 'object') : []; } catch { return []; } };
function writeSessions(sessions) {
  fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
  const tmp = `${sessionsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sessions }, null, 2));
  fs.renameSync(tmp, sessionsFile);
}
// What the owner signs when starting a session (owner key mode): every field that decides what it covers.
const sessionPayload = (s) => ({ t: 'leeway-session', v: 1, id: s.id, scope: 'x402', merchants: s.merchants, maxUsdTotal: s.maxUsdTotal, maxUsdPerPayment: s.maxUsdPerPayment, maxPayments: s.maxPayments ?? null, expiresAt: s.expiresAt, createdAt: s.createdAt });
// a stored session that is not well formed covers nothing (a hand-edited file, a future format)
const wellFormed = (s) => /^S[0-9A-F]{16}$/.test(s.id) && Date.parse(s.expiresAt) - Date.parse(s.createdAt) <= policy.sessionMaxHours * HOUR_MS + 1000 && Array.isArray(s.merchants) && s.merchants.length > 0 && s.merchants.length <= SESSION_MAX_MERCHANTS && s.merchants.every((m) => { try { return normSessionMerchant(m) === m; } catch { return false; } })
  && s.maxUsdTotal > 0 && s.maxUsdPerPayment > 0 && s.maxUsdPerPayment <= s.maxUsdTotal && (s.maxPayments == null || (Number.isInteger(s.maxPayments) && s.maxPayments >= 1));

function sessionView(s, c, now, claims = readClaims()) {
  const t = new Date(now).getTime();
  const used = c.bySession.get(s.id) ?? { usd: 0, n: 0 };
  const open = claims.filter((x) => x.session === s.id);
  const remainingUsd = Math.max(0, round(Number(s.maxUsdTotal) - used.usd - open.reduce((a, x) => a + x.usd, 0)));
  const paymentsLeft = s.maxPayments == null ? null : Math.max(0, s.maxPayments - used.n - open.length);
  if (s.endedAt || c.ended.has(s.id)) endedSeen.add(s.id);
  const ended = endedSeen.has(s.id);
  const status = !wellFormed(s) ? 'invalid' : ended ? 'ended' : !(t < Date.parse(s.expiresAt)) ? 'expired'
    : ownerKeyConfigured() && !verifyProof(sessionPayload(s), s.proof) ? 'unsigned'
    : remainingUsd <= 0 || paymentsLeft === 0 ? 'used_up' : 'active';
  const { proof, ...rest } = s;
  return { ...rest, scope: 'x402', maxPayments: s.maxPayments ?? null, spentUsd: used.usd, payments: used.n, inFlight: open.length, remainingUsd, paymentsLeft, status, ...(proof && { signed_via: proof.via }) };
}
function matchSession(c, key, valueUsd, now) {
  const claims = readClaims();
  // LEEWAY_SESSION_DAILY_CAP_USD: everything spent (or in flight) under any session today, this payment included
  const day = dayOf(new Date(now).getTime());
  const today = (c.byDay.get(day) ?? []).filter((e) => e.session).reduce((a, e) => a + e.valueUsd, 0) + claims.filter((x) => x.session).reduce((a, x) => a + x.usd, 0);
  if (round(today + valueUsd) > policy.sessionDailyCapUsd) return null;
  return readSessions().map((s) => sessionView(s, c, now, claims))
    .filter((s) => s.status === 'active' && s.merchants.some((m) => sessionMerchantMatches(m, key)) && valueUsd <= s.maxUsdPerPayment && s.remainingUsd >= valueUsd && (s.paymentsLeft == null || s.paymentsLeft >= 1))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))[0] ?? null;
}

/**
 * Owner-only: start a budget session. Never exposed as an MCP tool. `template` (a name from sessionTemplates())
 * fills in what is not given. Limits: hours <= LEEWAY_GRANT_MAX_HOURS, budget <= LEEWAY_GRANT_MAX_USD (and the
 * hard cap), per-payment cap <= budget, 1..20 merchants. With an owner key, `signer` (the unlocked owner key or
 * 'telegram') is required.
 */
export function createSession({ merchants, budgetUsd, perPaymentUsd, hours, maxPayments, template, createdVia = 'owner', signer = null, now = Date.now() } = {}) {
  let tpl = null;
  if (template != null && template !== '') {
    tpl = sessionTemplatesAll[String(template).trim().toLowerCase()];
    if (!tpl) throw new Error(`unknown session template "${template}" (available: ${Object.keys(sessionTemplatesAll).join(', ')})`);
  }
  const given = (v) => v != null && v !== '';
  const list = (Array.isArray(merchants) ? merchants : given(merchants) ? String(merchants).split(',') : tpl?.merchants ?? []).map((m) => String(m).trim()).filter(Boolean);
  const pats = [...new Set(list.map(normSessionMerchant))];
  const total = Number(given(budgetUsd) ? budgetUsd : tpl?.budgetUsd), per = Number(given(perPaymentUsd) ? perPaymentUsd : tpl?.perPaymentUsd), h = Number(given(hours) ? hours : tpl?.hours);
  const n = given(maxPayments) ? Number(maxPayments) : tpl?.maxPayments ?? null;
  const maxUsd = Math.min(policy.grantMaxUsd, policy.hardCapUsd);
  if (!pats.length) throw new Error('a session needs at least one merchant host (--merchant api.example.com, a comma list, or *.api.example.com)');
  if (pats.length > SESSION_MAX_MERCHANTS) throw new Error(`a session covers at most ${SESSION_MAX_MERCHANTS} merchants`);
  for (const p of pats) if (!p.startsWith('*.') && policy.denylist.includes(normCounterparty(p))) throw new Error(`${normCounterparty(p)} is on the denylist`);
  if (!(total > 0)) throw new Error('session budget must be a positive USD value');
  if (total > maxUsd) throw new Error(`session budget $${total} is above LEEWAY_GRANT_MAX_USD ($${maxUsd})`);
  if (!(per > 0 && per <= total)) throw new Error('per-payment cap must be positive and at most the session budget');
  if (!(h > 0)) throw new Error('session duration must be a positive number of hours');
  if (h > policy.sessionMaxHours) throw new Error(`session duration ${h}h is above LEEWAY_SESSION_MAX_HOURS (${policy.sessionMaxHours}h)`);
  if (n != null && !(Number.isInteger(n) && n >= 1 && n <= SESSION_MAX_PAYMENTS)) throw new Error(`max payments must be a whole number from 1 to ${SESSION_MAX_PAYMENTS}`);
  const t = new Date(now).getTime();
  const s = { id: 'S' + randomBytes(8).toString('hex').toUpperCase(), scope: 'x402', merchants: pats, maxUsdTotal: round(total), maxUsdPerPayment: round(per), maxPayments: n, expiresAt: new Date(t + h * HOUR_MS).toISOString(), createdAt: new Date(t).toISOString(), createdVia: String(createdVia), ...(tpl && { template: String(template).trim().toLowerCase() }) };
  const proof = proofFor(signer, sessionPayload(s));
  if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: sessions must be signed with it (run `leeway-mcp session start ...` in a terminal and enter the owner passphrase) or come from the Telegram owner chat');
  if (proof) s.proof = proof;
  // recorded in the ledger first (kind session_started, not a spend): a ledger that has sessions always has entries
  // and a head marker, so emptying it and removing the marker is seen as a rewind too (ledgerRewind)
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(t).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'session_started', session: s.id });
  });
  withLock(() => writeSessions([...readSessions().filter((x) => !(t - Date.parse(x.expiresAt) >= 7 * 24 * HOUR_MS)), s]), sessionsFile + '.lock');
  return sessionView(s, readLog(), now);
}

/**
 * Owner-only: end a session now. Payments already recorded (or in flight) under it stay in the ledger. The end
 * is written to sessions.json and, durably, to the hash-chained ledger (kind session_ended), so restoring the
 * file does not bring the session back. Ending needs no signature: it only takes permission away.
 */
export function endSession(id, by = 'owner', now = Date.now()) {
  const key = String(id).trim().toUpperCase();
  const v = withLock(() => {
    const all = readSessions();
    const s = all.find((x) => x.id === key);
    if (!s) throw new Error(`no session with id ${id}`);
    if (s.endedAt || readLog().ended.has(key) || endedSeen.has(key)) throw new Error(`session ${key} has already ended`);
    endedSeen.add(key);
    Object.assign(s, { endedAt: new Date(now).toISOString(), endedBy: String(by) });
    writeSessions(all);
    return s;
  }, sessionsFile + '.lock');
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'session_ended', session: key, by: String(by) });
  });
  return sessionView(v, readLog(), now);
}

/** Active sessions plus those that ended, expired or ran out in the last `sinceHours` hours. Newest first. */
export function listSessions({ now = Date.now(), sinceHours = 24 } = {}) {
  const c = readLog(), t = new Date(now).getTime(), claims = readClaims();
  return readSessions().map((s) => sessionView(s, c, now, claims))
    .filter((s) => s.status === 'active' || !(t - Math.min(t, Date.parse(s.endedAt ?? s.expiresAt)) >= sinceHours * HOUR_MS))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Sessions whose end the ledger and sessions.json disagree on, for `doctor`: the ledger records session_ended but
 * the file lost endedAt (edited to revive it: a running server keeps it ended, a fresh one too while that ledger
 * entry exists), or the file says ended without a ledger entry (the entry was removed). endedAt is not part of
 * what the owner signs, so the two records are compared instead.
 * @returns {{id: string, problem: string}[]}
 */
export function sessionEndMismatches() {
  const c = readLog();
  const out = [];
  for (const s of readSessions()) {
    if (typeof s.id !== 'string') continue;
    if (c.ended.has(s.id) && !s.endedAt) out.push({ id: s.id, problem: 'the ledger records it as ended, but sessions.json has no endedAt (the file was edited)' });
    else if (s.endedAt && !c.ended.has(s.id)) out.push({ id: s.id, problem: `sessions.json says it ended at ${s.endedAt}, but the ledger has no session_ended entry for it (the ledger was rebuilt)` });
  }
  return out;
}

/** Paths of the state files, for `doctor`. */
export const stateFiles = { ledgerLog: logFile, grantsFile, sessionsFile, ledgerHead: headFile };

initHeadMarker();
