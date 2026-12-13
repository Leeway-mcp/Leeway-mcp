// Cross-process file lock for the ledger (and the grant and session files): two writers never chain onto the same
// head, and a spend's reservation (reserveSpend) is evaluated and claimed by one process at a time.
//
// The lock file holds its owner: { pid, host, token, started }. It is created atomically with its owner already in it:
// the owner is written to a private `<lock>.<pid>.<token>.new` file, which is hard-linked into place (EEXIST while the
// lock is held), so a live holder's lock is never seen empty, and a holder killed at any instant leaves a readable owner
// or no lock at all (red team AK-1). Where hard links are not available (FAT, some network shares) the lock is created
// with an exclusive open and then written; a write that fails removes the file again. The owner refreshes the file's
// mtime (heartbeat) while it works (lockHeartbeat, called from long loops such as policy-file budget counting). A waiter
// breaks a lock only when it is certainly abandoned: its owner process is gone (same host); it names this process's
// pid, is not held here and was taken before this process started (a previous process with the same pid); it has no
// readable owner and is older than LOCK.emptyGraceMs (a holder killed between creating and writing it, in an older
// version or on a file system without hard links); or its heartbeat is older than LOCK.staleMs.
// A lock whose owner is alive with a fresh heartbeat is never deleted, however long it is held (red team AA-1: a waiter
// that deleted a live lock after 5 s let a second process reserve the same budget). A waiter that cannot take the lock
// within LOCK.waitMs gets LockBusyError, and the caller refuses the spend (fail closed); a spend that already happened is
// journalled instead and reaches the ledger with the next write (policy.js journalSpend). The owner removes the file only
// if it still holds its own token. Re-entrant within one process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const LOCK = { waitMs: 15000, staleMs: 30000, heartbeatMs: 1000, pollMs: 10, emptyGraceMs: 3000 };
const BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']); // Windows reports a lock file being deleted as EPERM/EBUSY
// no hard links on this file system (Windows reports FAT's ERROR_INVALID_FUNCTION as EISDIR)
const NOLINK = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL', 'EISDIR']);
const HOST = os.hostname();
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000); // when this process started
const held = new Map(); // lock file -> { token, beat }
const noLinkDirs = new Set(); // directories where a hard link failed: exclusive open and write there
let lastBusy = null; // the code of the last failed create (EEXIST when held; EPERM/EACCES also when the folder denies writes)

export class LockBusyError extends Error {
  // the ledger's lock says "ledger is locked" (callers and tests match it); any other lock names its own file
  // `denied`: the lock file does not exist and creating it failed with EPERM/EACCES for the whole wait, so nobody holds
  // it: this user cannot write that folder (hands-on review 1.5.0, P3-7). Still ELOCKBUSY: callers fail closed alike.
  constructor(file, denied = null) { super(`${/^ledger\b/.test(path.basename(String(file))) ? 'ledger' : path.basename(String(file)).replace(/\.lock$/, '')} is locked: ${denied ? `the lock file ${file} cannot be created (${denied}, permission denied): check that this user can write to ${path.dirname(String(file))}` : `${file} is held by a running process (its heartbeat is fresh)`}`); this.code = 'ELOCKBUSY'; }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
/** The lock file's owner and age, { gone } when it no longer exists, or null when it cannot be read right now. */
function inspect(file) {
  try {
    const st = fs.statSync(file);
    let owner = null;
    try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); if (o && typeof o === 'object') owner = o; } catch { /* being written, or a lock of an older version (empty) */ }
    return { mtimeMs: st.mtimeMs, owner, file };
  } catch (e) { return e.code === 'ENOENT' ? { gone: true } : null; }
}
/** Whether a lock held by someone else is certainly abandoned. */
export function abandoned(info, now = Date.now()) {
  if (!info || info.gone) return false;
  const o = info.owner;
  if (o && o.host === HOST && Number.isInteger(o.pid) && o.pid > 0) {
    if (o.pid !== process.pid && !alive(o.pid)) return true; // its process is gone
    // our own pid on a lock this process does not hold, taken before this process started: a previous process that had
    // this pid (pid reuse after a crash or a restart). A lock another thread of this process took is newer than that.
    if (o.pid === process.pid && !(info.file && held.has(info.file)) && Date.parse(o.started) < STARTED_AT) return true;
  }
  if (!o && now - info.mtimeMs > LOCK.emptyGraceMs) return true; // empty or unreadable long after any write
  return now - info.mtimeMs > LOCK.staleMs; // no heartbeat for staleMs: hung or another host's crash
}
// Moves the abandoned lock aside, and puts it back when it turns out to be a newer lock someone took in between.
// Breakers take turns (red team AE): one waiter at a time holds `<lock>.breaking` (an atomic mkdir) and inspects the lock
// again under it, so a waiter acting on what it read earlier never moves a lock another waiter took after the first
// break (three waiters: two break the same abandoned lock, a third takes it in between). Only breakers remove a lock
// whose owner is gone, so the lock read under the guard is the one moved. A guard left by a breaker that died is
// cleared after LOCK.staleMs. Exported for tests.
export function breakLock(file, info) {
  const guard = `${file}.breaking`;
  try { fs.mkdirSync(guard); } catch (e) {
    if (e.code === 'EEXIST') { try { if (Date.now() - fs.statSync(guard).mtimeMs > LOCK.staleMs) fs.rmdirSync(guard); } catch { /* gone, or in use */ } }
    return;
  }
  try {
    const now = inspect(file);
    if (!now || now.gone || !abandoned(now) || (now.owner?.token ?? null) !== (info?.owner?.token ?? null)) return;
    const aside = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.stale`;
    try { fs.renameSync(file, aside); } catch { return; }
    let o = null;
    try { o = JSON.parse(fs.readFileSync(aside, 'utf8')); } catch { /* empty */ }
    if ((o?.token ?? null) !== (now.owner?.token ?? null)) { try { fs.linkSync(aside, file); } catch { /* a lock exists again: that one stands */ } }
    try { fs.rmSync(aside, { force: true }); } catch { /* left for later */ }
  } finally {
    sweepNew(file);
    try { fs.rmdirSync(guard); } catch { /* cleared as stale by another waiter */ }
  }
}
// Removes the private `<lock>.<pid>.<token>.new` files left by processes on this host that are gone (killed while
// waiting for the lock). Run by breakers under the guard.
function sweepNew(file) {
  const dir = path.dirname(file), base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const m = n.startsWith(`${base}.`) ? /^\.(\d+)\.[0-9a-f]+\.new$/.exec(n.slice(base.length)) : null;
    if (!m || Number(m[1]) === process.pid) continue;
    const p = path.join(dir, n);
    try {
      let o = null;
      try { o = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* unreadable */ }
      const gone = o ? o.host === HOST && o.pid === Number(m[1]) && !alive(o.pid) : Date.now() - fs.statSync(p).mtimeMs > LOCK.staleMs;
      if (gone) fs.rmSync(p, { force: true });
    } catch { /* gone, or in use */ }
  }
}
// One attempt to create the lock with its owner in it: true when taken, false when someone holds it (or removes it).
function create(file, tmp, body) {
  const dir = path.dirname(file);
  if (tmp && !noLinkDirs.has(dir)) {
    try {
      const t = Date.now() / 1000;
      fs.utimesSync(tmp, t, t); // the lock's age counts from now, not from when the private file was written
      fs.linkSync(tmp, file);
      try { const t2 = Date.now() / 1000; fs.utimesSync(file, t2, t2); } catch { /* the release copes */ }
      return true;
    } catch (e) {
      const noLink = NOLINK.has(e.code) || ((e.code === 'EPERM' || e.code === 'EACCES') && inspect(file)?.gone === true);
      if (!noLink) { if (BUSY.has(e.code)) { lastBusy = e.code; return false; } throw e; }
      noLinkDirs.add(dir);
    }
  }
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch (e) { if (BUSY.has(e.code)) { lastBusy = e.code; return false; } throw e; }
  try { fs.writeSync(fd, body); } catch (e) {
    try { fs.closeSync(fd); } catch { /* */ }
    try { fs.rmSync(file, { force: true }); } catch { /* an empty lock is broken after LOCK.emptyGraceMs */ }
    throw e;
  }
  fs.closeSync(fd);
  return true;
}

/**
 * Runs fn while holding `file` (see above). Throws LockBusyError when the lock cannot be taken in LOCK.waitMs, or in
 * `waitMs` when given (a best-effort caller that must not wait long, e.g. passkeys.js notePasskeyUse).
 */
export function withFileLock(fn, file, { waitMs = null } = {}) {
  if (held.has(file)) return fn(); // re-entrant: this process already holds it
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(12).toString('hex');
  const body = JSON.stringify({ pid: process.pid, host: HOST, token, started: new Date().toISOString() });
  let tmp = noLinkDirs.has(path.dirname(file)) ? null : `${file}.${process.pid}.${token}.new`;
  if (tmp) { try { fs.writeFileSync(tmp, body, { flag: 'wx' }); } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* */ } tmp = null; } }
  const deadline = Date.now() + (Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : LOCK.waitMs);
  try {
    lastBusy = null;
    for (;;) {
      if (create(file, tmp, body)) break;
      const info = inspect(file);
      if (Date.now() > deadline) throw new LockBusyError(file, info?.gone && (lastBusy === 'EPERM' || lastBusy === 'EACCES') ? lastBusy : null);
      if (abandoned(info)) { breakLock(file, info); continue; }
      lockHeartbeat(); // locks this process already holds stay fresh while it waits for this one (approvals.js)
      sleep(LOCK.pollMs);
    }
  } finally { if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch { /* swept later by a breaker */ } } }
  held.set(file, { token, beat: Date.now() });
  try { return fn(); } finally {
    held.delete(file);
    // remove it only while it is still ours (a lock broken while we held it belongs to someone else now)
    for (let i = 0; i < 5; i++) {
      try {
        const o = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (o?.token === token) fs.rmSync(file, { force: true });
        break;
      } catch (e) { if (e.code === 'ENOENT') break; sleep(5); }
    }
  }
}

/**
 * Who holds lock `file` right now, for doctor (round 3): null when it is free or this process holds it; else { pid, host,
 * ageMs (since it was taken, or since its last change when the owner is unreadable), heartbeatMs (since the last
 * heartbeat), abandoned (a waiter would break it) }.
 */
export function lockHolder(file, now = Date.now()) {
  if (held.has(file)) return null;
  const info = inspect(file);
  if (!info || info.gone) return null;
  const o = info.owner, started = Date.parse(o?.started);
  return { pid: Number.isInteger(o?.pid) ? o.pid : null, host: typeof o?.host === 'string' ? o.host : null, ageMs: Math.max(0, now - (Number.isFinite(started) ? started : info.mtimeMs)), heartbeatMs: Math.max(0, now - info.mtimeMs), abandoned: abandoned(info, now) };
}

/** Refreshes the heartbeat of every lock this process holds (at most once per LOCK.heartbeatMs). Cheap to call often. */
export function lockHeartbeat() {
  if (!held.size) return;
  const now = Date.now();
  for (const [file, h] of held) {
    if (now - h.beat < LOCK.heartbeatMs) continue;
    h.beat = now;
    try { fs.utimesSync(file, now / 1000, now / 1000); } catch { /* gone: the release will see it */ }
  }
}
