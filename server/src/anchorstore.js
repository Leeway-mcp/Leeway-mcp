// Anchor copies outside the state folder (1.5.2, red team F2a): the ledger's high-water mark (the highest entry seq and its
// hash any process wrote) and a copy of the owner state (ownerstate.js), kept in two folders of the OS user's profile
// that are not the ledger's folder:
//   Windows  %USERPROFILE%\AppData\Local\leeway-mcp  and  %USERPROFILE%\AppData\Roaming\leeway-mcp
//   macOS    ~/Library/Application Support/leeway-mcp  and  ~/Library/Preferences/leeway-mcp
//   Linux    ~/.local/state/leeway-mcp  and  ~/.config/leeway-mcp
// Both are derived from the home folder (not from LOCALAPPDATA / XDG_* variables), one file per ledger and machine, named
// after the ledger's absolute path and the host name (a roaming profile or a synced ~/.config carries a copy to another
// machine, where a ledger with the same path is another ledger: hands-on review 1.5.2, P3-6). Only the default ledger (no LEEWAY_LEDGER / LEEWAY_LEDGER_LOG) is anchored this way: a custom
// ledger path is a deliberate setup (a Docker volume, a test folder), and its folder is reset with it.
//
// What this is: defense in depth. A process that restarts no longer forgets the head it wrote, so a ledger truncated or
// rebuilt together with its head marker (ledger.head.json) is caught at the next start, not only while the server that
// saw it runs. What it is not: a boundary. Anything running as the same OS user can rewrite these copies too; only OS-user
// or container isolation (docs/ISOLATION.md) keeps an agent away from all of them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** The two anchor folders for this OS user (derived from the home folder). */
export function anchorDirs(home = os.homedir(), platform = process.platform) {
  if (platform === 'win32') return [path.join(home, 'AppData', 'Local', 'leeway-mcp'), path.join(home, 'AppData', 'Roaming', 'leeway-mcp')];
  if (platform === 'darwin') return [path.join(home, 'Library', 'Application Support', 'leeway-mcp'), path.join(home, 'Library', 'Preferences', 'leeway-mcp')];
  return [path.join(home, '.local', 'state', 'leeway-mcp'), path.join(home, '.config', 'leeway-mcp')];
}
const norm = (f) => (process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f));
const nameOf = (ledgerFile) => `anchor-${createHash('sha256').update(`${os.hostname()}\n${norm(ledgerFile)}`).digest('hex').slice(0, 16)}.json`;
/** The anchor files of one ledger. */
export const anchorFiles = (ledgerFile) => anchorDirs().map((d) => path.join(d, nameOf(ledgerFile)));

function readOne(f) {
  try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : null; } catch { return null; }
}
/**
 * What the anchor copies of `ledgerFile` say, merged: `hwm` the highest {seq, hash, at} any copy holds (null when none),
 * `owner` the owner state copy of the copy with the most records (null when none), `owners` every copy's owner state (the
 * caller tries each: one copy padded with junk must not hide a good one, hands-on re-review P3-1), `resetSeen` the lowest
 * owner-reset ledger seq the copies say was accepted (0 when a copy has none), `eras` each copy's record of the ledger
 * marker's era ({lwSince: the last entry before it, entry1: the hash of ledger entry 1 it was written for}; policy.js
 * LEDGER_MARK, 1.12; the caller uses only those of its own ledger), `files` the copies found.
 */
export function readAnchors(ledgerFile) {
  let hwm = null, owner = null, resetSeen = null;
  const eras = [];
  const files = [], owners = [];
  for (const f of anchorFiles(ledgerFile)) {
    const d = readOne(f);
    if (!d) continue;
    files.push(f);
    const h = d.hwm;
    if (h && Number.isSafeInteger(h.seq) && h.seq >= 0 && typeof h.hash === 'string' && /^[0-9a-f]{64}$/.test(h.hash) && (!hwm || h.seq > hwm.seq)) hwm = { seq: h.seq, hash: h.hash, at: String(h.at ?? '') };
    const o = d.owner;
    if (o && Array.isArray(o.records)) {
      const c = { records: o.records.filter((r) => r && typeof r === 'object').slice(0, 10_000), file: f };
      owners.push(c);
      if (!owner || c.records.length > owner.records.length) owner = c;
    }
    const seen = Number.isSafeInteger(d.resetSeen) && d.resetSeen > 0 ? d.resetSeen : 0;
    resetSeen = resetSeen == null ? seen : Math.min(resetSeen, seen);
    if (Number.isSafeInteger(d.lwSince) && d.lwSince >= 0) eras.push({ lwSince: d.lwSince, entry1: typeof d.lwEntry1 === 'string' ? d.lwEntry1 : null });
  }
  return { hwm, owner, owners, resetSeen: resetSeen ?? 0, eras, files };
}
// one copy, replaced in one step (temp file + rename); best effort
function writeOne(f, update) {
  const cur = readOne(f) ?? {};
  const next = update(cur);
  if (!next) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...next, ledger: norm(next.ledger), host: os.hostname() }), { mode: 0o600 });
  try { fs.renameSync(tmp, f); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } throw e; }
}
/**
 * Records the ledger's head in every copy. `force` (an owner's acknowledge-rewind) may move it backwards; otherwise a copy
 * that already holds a later seq keeps it. Returns the number of copies written (failures are skipped).
 */
export function writeHwm(ledgerFile, { seq, hash, at }, { force = false } = {}) {
  let n = 0;
  for (const f of anchorFiles(ledgerFile)) {
    try {
      writeOne(f, (cur) => {
        if (!force && cur.hwm && Number.isSafeInteger(cur.hwm.seq) && cur.hwm.seq >= seq) return null;
        return { ...cur, v: 1, ledger: ledgerFile, hwm: { seq, hash, at } };
      });
      n++;
    } catch { /* best effort: the other copy, the head marker and the ledger itself remain */ }
  }
  return n;
}
/**
 * Records the ledger marker's era (`lwSince`: the seq of the last entry before it, policy.js LEDGER_MARK) in every copy
 * that has none for this ledger (`entry1`: the hash of its entry 1, review V1 F8) or a later one. Older versions keep
 * the fields when they rewrite a copy with its other fields (their owner-state reset drops them). Best effort.
 */
export function writeEraCopies(ledgerFile, since, entry1) {
  let n = 0;
  for (const f of anchorFiles(ledgerFile)) {
    try {
      writeOne(f, (cur) => (cur.lwEntry1 === entry1 && Number.isSafeInteger(cur.lwSince) && cur.lwSince >= 0 && cur.lwSince <= since ? null : { ...cur, v: 1, ledger: ledgerFile, lwSince: since, lwEntry1: entry1 }));
      n++;
    } catch { /* best effort */ }
  }
  return n;
}
/** Records the owner state records (ownerstate.js) in every copy. */
export function writeOwnerCopy(ledgerFile, records) {
  for (const f of anchorFiles(ledgerFile)) {
    try { writeOne(f, (cur) => ({ ...cur, v: 1, ledger: ledgerFile, owner: { records } })); } catch { /* best effort */ }
  }
}
/**
 * The owner accepted the owner-state reset at ledger entry `seq` (`leeway-mcp owner-state accept-reset`): every copy
 * records it, so later starts stop warning about it. Returns the copies written.
 */
export function acceptResetCopies(ledgerFile, seq) {
  const out = [];
  for (const f of anchorFiles(ledgerFile)) {
    try { writeOne(f, (cur) => ({ ...cur, v: 1, ledger: ledgerFile, resetSeen: seq })); out.push(f); } catch { /* best effort */ }
  }
  return out;
}
/**
 * The owner's reset (`leeway-mcp owner-state reset`): drops the owner state (and the accepted reset) from every copy and sets the head they hold to
 * `hwm` (the ledger as it is now, the reset entry included). The ledger marker's era (`lwSince`) is kept: a reset starts
 * the owner state over, not the ledger. Returns the copies written.
 */
export function resetAnchorCopies(ledgerFile, hwm) {
  const out = [];
  for (const f of anchorFiles(ledgerFile)) {
    try { writeOne(f, (cur) => ({ v: 1, ledger: ledgerFile, hwm, ...(Number.isSafeInteger(cur.lwSince) && cur.lwSince >= 0 && { lwSince: cur.lwSince, ...(typeof cur.lwEntry1 === 'string' && { lwEntry1: cur.lwEntry1 }) }) })); out.push(f); } catch { /* best effort */ }
  }
  return out;
}
/** Copies of `ledgerFile` that exist but cannot be read or parsed (doctor: a copy made unreadable hides nothing silently). */
export function unreadableAnchors(ledgerFile) {
  return anchorFiles(ledgerFile).filter((f) => { try { fs.statSync(f); } catch { return false; } return readOne(f) == null; });
}

/* the ledger marker's era (policy.js LEDGER_MARK, review V1 F7): `lwSince` also in files of its own next to the copies,
 * which no older version writes, rewrites or deletes (its owner-state reset rewrites the anchor copies without the field).
 * Each is bound to its ledger by the hash of ledger entry 1 (`entry1`, review V1 F8: a state folder deleted and started over
 * leaves these files behind; one written for another ledger is not used, and is replaced). Written once: a file that
 * holds a well-formed value for this ledger is never changed; the reader takes the lowest value of all places */
const eraNameOf = (ledgerFile) => nameOf(ledgerFile).replace(/^anchor-/, 'era-');
/** The era files of one ledger, outside the state folder. */
export const eraCopyFiles = (ledgerFile) => anchorDirs().map((d) => path.join(d, eraNameOf(ledgerFile)));
const eraOf = (d, entry1) => (d && typeof entry1 === 'string' && d.entry1 === entry1 && Number.isSafeInteger(d.lwSince) && d.lwSince >= 0 ? d.lwSince : null);
/** The lowest `lwSince` the era files written for this ledger (`entry1`) hold (null when none). */
export function readEraCopies(ledgerFile, entry1) {
  let low = null;
  for (const f of eraCopyFiles(ledgerFile)) { const v = eraOf(readOne(f), entry1); if (v != null && (low == null || v < low)) low = v; }
  return low;
}
/** Records `since` in every era file that has no well-formed value for this ledger yet (never rewrites one that has). */
export function writeEraFiles(ledgerFile, since, entry1, at = new Date().toISOString()) {
  let n = 0;
  if (typeof entry1 !== 'string') return n;
  for (const f of eraCopyFiles(ledgerFile)) {
    try { writeOne(f, (cur) => (eraOf(cur, entry1) != null ? null : { v: 1, ledger: ledgerFile, lwSince: since, entry1, at })); n++; } catch { /* best effort */ }
  }
  return n;
}

/* the stop switch (policy.js stopSpending): the stop in force, copied outside the state folder in files of their own, so an
 * owner-state reset (resetAnchorCopies) leaves them alone and a ledger cut back to before the stop still reads stopped */
const stopNameOf = (ledgerFile) => nameOf(ledgerFile).replace(/^anchor-/, 'stop-');
/** The stop copy files of one ledger. */
export const stopCopyFiles = (ledgerFile) => anchorDirs().map((d) => path.join(d, stopNameOf(ledgerFile)));
/** Records `stop` ({seq, hash, at, by, reason, until}) in every copy, or clears them with null. Returns the copies written. */
export function writeStopCopies(ledgerFile, stop) {
  let n = 0;
  for (const f of stopCopyFiles(ledgerFile)) {
    try { writeOne(f, (cur) => ({ ...cur, v: 1, ledger: ledgerFile, stop: stop ?? null })); n++; } catch { /* best effort */ }
  }
  return n;
}
/** The stops the copies hold (each well-formed one; the caller decides which still holds). */
export function readStopCopies(ledgerFile) {
  const out = [];
  for (const f of stopCopyFiles(ledgerFile)) {
    const s = readOne(f)?.stop;
    if (s && Number.isSafeInteger(s.seq) && s.seq > 0 && typeof s.hash === 'string' && /^[0-9a-f]{64}$/.test(s.hash)) out.push({ seq: s.seq, hash: s.hash, at: String(s.at ?? ''), by: String(s.by ?? 'unknown').slice(0, 48), reason: String(s.reason ?? '').slice(0, 160), until: typeof s.until === 'string' && Number.isFinite(Date.parse(s.until)) ? new Date(Date.parse(s.until)).toISOString() : null, file: f });
  }
  return out;
}
