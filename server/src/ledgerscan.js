// The ledger's lines that mention a needle, read in 1 MiB chunks (not the whole file at once: the ledger can be large and
// a container has 512 MB; hands-on re-review 1.5.2 P3-5). Used by the owner-state heads (ownerstate.js ledgerOwnerHeads)
// and, since 1.5.3, by the check of a rewind acknowledgement against the head pinned in the Telegram owner chat
// (policy.js tgAcknowledged), which used to read every line of the ledger at once.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { ledgerFilesOf } from './ledgersegments.js';

const CHUNK = 1 << 20;
/**
 * Calls `fn(line)` for every line of `file` that contains `needle`, in order. `fn` returning `true` stops the scan. A
 * missing or unreadable file is no lines. A line longer than `maxLine` characters is skipped whole (a forged line that
 * never ends cannot grow memory without bound). Returns whether `fn` stopped it. A read error after the open throws.
 * A rotated ledger (ledgersegments.js) is read whole: its sealed segments in order, then the active file.
 */
export function forEachLedgerLine(file, needle, fn, opts = {}) {
  for (const f of ledgerFilesOf(file)) if (scanFile(f, needle, fn, opts)) return true;
  return false;
}
function scanFile(file, needle, fn, { maxLine = 4 << 20 } = {}) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  try {
    const buf = Buffer.alloc(CHUNK), dec = new StringDecoder('utf8'); // a character split between chunks stays whole
    let rest = '', skipping = false;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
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
  } finally { fs.closeSync(fd); } // a read error after the open throws (the caller decides; never a silent partial read)
}
