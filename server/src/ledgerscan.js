// The ledger's lines that mention a needle, read in 1 MiB chunks (not the whole file at once: the ledger can be large and
// a container has 512 MB; hands-on re-review 1.5.2 P3-5). Used by the owner-state heads (ownerstate.js ledgerOwnerHeads)
// and, since 1.5.3, by the check of a rewind acknowledgement against the head pinned in the Telegram owner chat
// (policy.js tgAcknowledged), which used to read every line of the ledger at once.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { ledgerSegments } from './ledgersegments.js';

const CHUNK = 1 << 20;
/**
 * Calls `fn(line)` for every line of `file` that contains `needle`, in order. `fn` returning `true` stops the scan. A
 * missing file is no lines; a file that exists but cannot be opened (EACCES, EBUSY: another process holds it) throws, for
 * the active file and for its segments, so a caller never reads an unreadable ledger as one without those lines. A line longer than `maxLine` characters is skipped whole (a forged line that
 * never ends cannot grow memory without bound). Returns whether `fn` stopped it. A read error after the open throws.
 * A rotated ledger (ledgersegments.js) is read whole: its sealed segments in order, then the active file.
 * The active file is opened first and read through that one handle, and the segments are the ones its first entry
 * names: a rotation by another process while the scan runs (this runs outside the ledger lock) seals the file being
 * read, so every line is still seen once. Listing the files first and opening the active file by path last skipped the
 * entries a rotation sealed in between (red team rt-ledger F1: the owner-state scans then missed the anchoring entry).
 */
const missingFile = (e) => e?.code === 'ENOENT';
export function forEachLedgerLine(file, needle, fn, opts = {}) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (missingFile(e)) return false; throw e; }
  try {
    let segs = [];
    try { segs = ledgerSegments(file, { fd }).segments.map((s) => s.file); } catch (e) { if (e?.code && !missingFile(e)) throw e; segs = []; }
    for (const f of segs) if (scanFile(f, needle, fn, opts)) return true;
    return scanFd(fd, needle, fn, opts);
  } finally { fs.closeSync(fd); }
}
function scanFile(file, needle, fn, opts) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if (missingFile(e)) return false; throw e; }
  try { return scanFd(fd, needle, fn, opts); } finally { fs.closeSync(fd); }
}
// the lines of open file `fd` from its start (positioned reads, so the handle's own position does not matter). A read
// error throws (the caller decides; never a silent partial read)
function scanFd(fd, needle, fn, { maxLine = 4 << 20 } = {}) {
  const buf = Buffer.alloc(CHUNK), dec = new StringDecoder('utf8'); // a character split between chunks stays whole
  let rest = '', skipping = false, pos = 0;
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, pos);
    if (!n) break;
    pos += n;
    let text = dec.write(buf.subarray(0, n));
    if (skipping) { const i = text.indexOf('\n'); if (i < 0) continue; text = text.slice(i + 1); skipping = false; }
    const parts = (rest + text).split('\n');
    rest = parts.pop();
    for (const l of parts) if (l.length <= maxLine && l.includes(needle) && fn(l) === true) return true;
    if (rest.length > maxLine) { rest = ''; skipping = true; }
  }
  rest += dec.end();
  if (!skipping && rest && rest.length <= maxLine && rest.includes(needle) && fn(rest) === true) return true;
  return false;
}
