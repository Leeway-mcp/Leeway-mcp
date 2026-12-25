// Ledger segments (docs/LEDGER-SCALE.md): a long-running install can rotate its hash-chained ledger into sealed segment
// files, so no single file grows without bound and backups copy only the newest file. Rotation is opt-in
// (LEEWAY_LEDGER_ROTATE_MB, or `leeway-mcp ledger rotate`) and changes nothing about the chain: the ledger
// is still ONE chain of entries, seq 1, 2, 3, ... each `prev` the hash of the entry before it, only stored in several
// files. Read in order, the files are exactly the bytes a single ledger.jsonl would hold.
//
//   <state>/ledger.jsonl                      the active file: appends go here (as before rotation)
//   <state>/ledger.segments/ledger.000001.jsonl  sealed segment 1: entries 1..a (a byte copy of the active file then)
//   <state>/ledger.segments/ledger.000002.jsonl  sealed segment 2: entries a+1..b
//
// A rotation copies the active file into the next segment, then replaces the active file with one line: a
// `ledger_rotated` entry, chained to the last entry like any other append, that names the segment it sealed (number,
// file name, first and last seq, byte length, SHA-256 and last hash). Each segment after the first therefore starts
// with the entry that names the segment before it, and the files are found by following those entries back from the
// active file. A segment no entry names is not part of the ledger (a crash between the copy and the switch leaves one:
// the next rotation overwrites it).
//
// Tamper evidence is the chain's own: every line of every file is chain-checked in order, so an edited, removed,
// reordered or replaced segment breaks the chain, and a missing one leaves a gap (the next file does not start at the
// seq the chain expects), which fails verification and stops spending. The head marker, the copies outside the state
// folder and the Telegram pin compare the head as before. An older Leeway reads only ledger.jsonl: its first line is
// entry N+1, not entry 1, so the chain fails at line 1 and the head marker reads as a rewind: spending stops (fail
// closed). `leeway-mcp ledger join --out <file>` writes the single-file ledger back (for an older version, or a tool
// that takes one ledger.jsonl).
//
// No dependency on policy.js (ledgerscan.js uses it too).
import fs from 'node:fs';
import path from 'node:path';

export const ROTATED_KIND = 'ledger_rotated';
const MAX_FIRST_LINE = 1 << 20; // policy.js MAX_LINE
// the highest segment number a reader follows (rotationLink); rotateLedger never writes a higher one (red team rt-ledger F3)
export const MAX_SEGMENTS = 1_000_000;
const stem = (log) => path.basename(log, path.extname(log));
/** The folder sealed segments of ledger file `log` live in. */
export const segmentsDirOf = (log) => path.join(path.dirname(log), `${stem(log)}.segments`);
/** The file name of segment `n` of ledger file `log` (ledger.000001.jsonl). */
export const segmentName = (log, n) => `${stem(log)}.${String(n).padStart(6, '0')}${path.extname(log) || '.jsonl'}`;
export const segmentPath = (log, n) => path.join(segmentsDirOf(log), segmentName(log, n));

// The first line of open file `fd` (at most MAX_FIRST_LINE bytes), or null when there is none yet
function firstLineOf(fd) {
  const buf = Buffer.alloc(64 * 1024);
  let text = Buffer.alloc(0), pos = 0;
  for (;;) {
    // a rotation entry is well under 1 KiB: the first read is small (this runs on every scan of the ledger's files)
    const n = fs.readSync(fd, buf, 0, pos ? buf.length : 2048, pos);
    if (!n) return null;
    const i = buf.subarray(0, n).indexOf(0x0a);
    if (i >= 0) return Buffer.concat([text, buf.subarray(0, i)]).toString('utf8');
    text = Buffer.concat([text, buf.subarray(0, n)]);
    pos += n;
    if (text.length > MAX_FIRST_LINE) return null;
  }
}
const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
/**
 * The segment a ledger line names when it is a `ledger_rotated` entry of the expected shape, else null:
 * { n, name, firstSeq, lastSeq, bytes, sha256, lastHash, seq } (`seq`: the rotated entry's own seq).
 */
export function rotationLink(line, log) {
  let e;
  try { e = JSON.parse(line); } catch { return null; }
  const s = e?.segment;
  if (e?.kind !== ROTATED_KIND || !s || typeof s !== 'object') return null;
  if (!Number.isSafeInteger(s.n) || s.n < 1 || s.n > MAX_SEGMENTS || s.name !== segmentName(log, s.n)) return null;
  if (!Number.isSafeInteger(s.firstSeq) || !Number.isSafeInteger(s.lastSeq) || s.firstSeq < 1 || s.lastSeq < s.firstSeq) return null;
  if (!Number.isSafeInteger(s.bytes) || s.bytes < 1 || !isHex64(s.sha256) || !isHex64(s.lastHash) || !Number.isSafeInteger(e.seq)) return null;
  return { n: s.n, name: s.name, firstSeq: s.firstSeq, lastSeq: s.lastSeq, bytes: s.bytes, sha256: s.sha256, lastHash: s.lastHash, seq: e.seq };
}

/**
 * The sealed segments of ledger file `log`, oldest first, found by following the `ledger_rotated` entries back from
 * the active file (open as `fd`, or opened here). Never throws for a missing segment: it is reported in `missing`
 * ({ name, n, namedBy }: the segment the entry at seq `namedBy` names), and the segments found after it are the ones
 * returned (the chain then fails where the gap is). A segment whose size is not the one its entry records is reported
 * in `mismatch` the same way. A read error other than a missing file throws.
 * @returns {{ segments: {n: number, name: string, file: string, link: object}[], missing: object|null, mismatch: object|null }}
 */
export function ledgerSegments(log, { fd = null } = {}) {
  const segments = [];
  let missing = null, mismatch = null, own = null;
  try {
    if (fd == null) { try { fd = own = fs.openSync(log, 'r'); } catch (e) { if (e.code === 'ENOENT') return { segments, missing, mismatch }; throw e; } }
    let line = firstLineOf(fd), want = Infinity;
    for (let k = 0; k < MAX_SEGMENTS && line != null; k++) {
      const link = rotationLink(line, log);
      if (!link || link.n >= want) break; // the first file of the ledger (or a link that does not go back: not followed)
      want = link.n;
      const file = segmentPath(log, link.n);
      let sfd;
      try { sfd = fs.openSync(file, 'r'); } catch (e) { if (e.code === 'ENOENT') { missing = { name: link.name, n: link.n, namedBy: link.seq }; break; } throw e; }
      try {
        const size = fs.fstatSync(sfd).size;
        if (size !== link.bytes) { mismatch = { name: link.name, n: link.n, namedBy: link.seq, bytes: size, want: link.bytes }; break; }
        segments.unshift({ n: link.n, name: link.name, file, link });
        line = firstLineOf(sfd);
      } finally { fs.closeSync(sfd); }
    }
  } finally { if (own != null) fs.closeSync(own); }
  return { segments, missing, mismatch };
}

/** Whether ledger file `log` has been rotated (its active file starts with a `ledger_rotated` entry). */
export function isRotated(log) {
  let fd;
  try { fd = fs.openSync(log, 'r'); } catch { return false; }
  try { const l = firstLineOf(fd); return l != null && rotationLink(l, log) != null; } finally { fs.closeSync(fd); }
}

/**
 * The files of the logical ledger in order (sealed segments, then the active file). A ledger that was never rotated is
 * [log]. A list only: a reader that opens the active file by path after reading the segments can miss the entries a
 * rotation sealed in between (ledgerscan.js opens the active file first and passes its handle to ledgerSegments).
 */
export function ledgerFilesOf(log) {
  try { return [...ledgerSegments(log).segments.map((s) => s.file), log]; } catch { return [log]; }
}
