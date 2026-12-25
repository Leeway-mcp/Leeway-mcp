// Crash-safe file writes for the crew service's JSON state (console-relay.json, daily.json): the bytes go to a temp
// file next to the target, are flushed to disk (fsync), and only then renamed over the target, so a crash or a power
// cut leaves either the old file or the new one, never half of one. Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';

let seq = 0;

/**
 * Writes `data` to `file` atomically. mode: file mode of the new file (0o600 for anything with ids or hashes).
 * The directory is fsynced after the rename where the platform allows it (not on Windows), so the rename itself
 * survives a crash. Throws on failure; the temp file is removed.
 */
export function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${++seq}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeSync(fd, typeof data === 'string' ? data : Buffer.from(data));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* already failing */ }
    try { fs.unlinkSync(tmp); } catch { /* not there */ }
    throw e;
  }
  if (process.platform !== 'win32') {
    try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* some filesystems refuse a directory fsync */ }
  }
}

/**
 * Leftover temp files of earlier processes next to `file` (a crash between write and rename): removed at start.
 * Both names: this module's ".<name>.<pid>.<n>.tmp" and the older "<name>.<pid>.tmp".
 */
export function cleanStaleTemps(file) {
  const dir = path.dirname(file); const b = path.basename(file);
  const ours = (f) => f.endsWith('.tmp') && (f.startsWith(`.${b}.`) || (f.startsWith(`${b}.`) && /^\d+$/.test(f.slice(b.length + 1, -4))));
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const f of names) if (ours(f)) { try { fs.unlinkSync(path.join(dir, f)); n++; } catch { /* in use */ } }
  return n;
}
