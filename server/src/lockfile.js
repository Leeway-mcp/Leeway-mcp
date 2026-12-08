// Cross-process file lock for the ledger (and the grant and session files): two writers never chain onto the same
// head, and a spend's reservation (reserveSpend) is evaluated and claimed by one process at a time.
//
// The lock file holds its owner: { pid, host, token, started }. The owner refreshes the file's mtime (heartbeat) while
// it works (lockHeartbeat, called from long loops such as policy-file budget counting). A waiter breaks a lock only
// when it is certainly abandoned: its owner process is gone (same host), or its heartbeat is older than LOCK.staleMs.
// A lock whose owner is alive with a fresh heartbeat is never deleted, however long it is held (red team AA-1: a waiter
// that deleted a live lock after 5 s let a second process reserve the same budget). A waiter that cannot take the lock
// within LOCK.waitMs gets LockBusyError, and the caller refuses the spend (fail closed); a spend that already happened is
// journalled instead and reaches the ledger with the next write (policy.js journalSpend). The owner removes the file only
// if it still holds its own token. Re-entrant within one process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const LOCK = { waitMs: 15000, staleMs: 30000, heartbeatMs: 1000, pollMs: 10 };
const BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']); // Windows reports a lock file being deleted as EPERM/EBUSY
const HOST = os.hostname();
const held = new Map(); // lock file -> { token, beat }

export class LockBusyError extends Error {
  constructor(file) { super(`ledger is locked: ${file} is held by a running process (its heartbeat is fresh)`); this.code = 'ELOCKBUSY'; }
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
    return { mtimeMs: st.mtimeMs, owner };
  } catch (e) { return e.code === 'ENOENT' ? { gone: true } : null; }
}
/** Whether a lock held by someone else is certainly abandoned. */
export function abandoned(info, now = Date.now()) {
  if (!info || info.gone) return false;
  const o = info.owner;
  if (o && o.host === HOST && Number.isInteger(o.pid) && o.pid > 0 && o.pid !== process.pid && !alive(o.pid)) return true; // its process is gone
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
  } finally { try { fs.rmdirSync(guard); } catch { /* cleared as stale by another waiter */ } }
}

/** Runs fn while holding `file` (see above). Throws LockBusyError when the lock cannot be taken in LOCK.waitMs. */
export function withFileLock(fn, file) {
  if (held.has(file)) return fn(); // re-entrant: this process already holds it
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + LOCK.waitMs;
  for (;;) {
    let fd = null;
    try { fd = fs.openSync(file, 'wx'); } catch (e) {
      if (!BUSY.has(e.code)) throw e;
      const info = inspect(file);
      if (Date.now() > deadline) throw new LockBusyError(file);
      if (abandoned(info)) { breakLock(file, info); continue; }
      sleep(LOCK.pollMs);
      continue;
    }
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: HOST, token, started: new Date().toISOString() })); } finally { fs.closeSync(fd); }
    break;
  }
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
