// Copied unchanged (below this header) from server/src/ownerconsole/qr.js on next/1.10-owner-console-polish (1e0dcfff),
// Leeway's own zero-dependency QR encoder; test/qr.test.mjs keeps the copy identical to that file when the branch is in
// the clone. Used here to show a command as a QR code; the command is always shown as text next to it.
// --- source below ---
// A small QR code encoder (byte mode, versions 1-40, error correction L/M/Q/H, automatic mask), zero dependencies, for
// the pairing QR that `leeway-mcp console pair` prints in the terminal. Written for Leeway from ISO/IEC 18004:2015
// (the codeword tables, the Reed-Solomon code over GF(256) with polynomial 0x11D, the BCH-coded format and version
// information, the placement order and the eight masks with their penalty rules); no code was copied from another QR
// library. Same licence as the rest of leeway-mcp. test/console-qr.js checks it against vectors from the standard.
//
// Only display: the pairing string the QR carries is printed as text next to it, and the code the phone shows still
// has to be typed in the terminal (PROTOCOL 2.1), so a wrong or tampered QR can at worst fail to pair.

const ECL = { L: 0, M: 1, Q: 2, H: 3 };
const ECL_FORMAT = [1, 0, 3, 2]; // the two format bits of L, M, Q, H
// error correction codewords per block, by level then version (index 0 unused)
const EC_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
// error correction blocks, by level then version
const EC_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

/** Modules available for data and error correction in version `v` (everything but the function patterns), in bits. */
export function rawDataModules(v) {
  let r = (16 * v + 128) * v + 64;
  if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; }
  return r;
}
/** Data codewords (bytes before error correction) of version `v` at level `ecl` ('L'|'M'|'Q'|'H'). */
export function dataCodewords(v, ecl) {
  const e = ECL[ecl];
  return Math.floor(rawDataModules(v) / 8) - EC_PER_BLOCK[e][v] * EC_BLOCKS[e][v];
}
/** Centre coordinates of the alignment patterns of version `v` (ascending). */
export function alignmentPositions(v) {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2, size = v * 4 + 17;
  const step = v === 32 ? 26 : Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
  const out = [6];
  for (let p = size - 7; out.length < n; p -= step) out.splice(1, 0, p);
  return out;
}

/* ---------------- Reed-Solomon over GF(256), x^8 + x^4 + x^3 + x^2 + 1 ---------------- */

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z & 0xff;
}
function rsDivisor(degree) {
  const r = new Array(degree).fill(0);
  r[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) { r[j] = gfMul(r[j], root); if (j + 1 < r.length) r[j] ^= r[j + 1]; }
    root = gfMul(root, 0x02);
  }
  return r;
}
/** The `degree` error correction codewords of `data` (bytes). */
export function rsRemainder(data, degree) {
  const div = rsDivisor(degree);
  const r = new Array(degree).fill(0);
  for (const b of data) {
    const f = b ^ r.shift();
    r.push(0);
    for (let i = 0; i < div.length; i++) r[i] ^= gfMul(div[i], f);
  }
  return r;
}

/* ---------------- format and version information (BCH) ---------------- */

/** The 15 format bits for level `ecl` and mask `mask`, masked with 0x5412. */
export function formatBits(ecl, mask) {
  const data = (ECL_FORMAT[ECL[ecl]] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}
/** The 18 version bits of version `v` (7 and up). */
export function versionBits(v) {
  let rem = v;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (v << 12) | rem;
}

/* ---------------- the symbol ---------------- */

const bit = (x, i) => ((x >>> i) & 1) !== 0;
const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

class Grid {
  constructor(v) {
    this.v = v; this.size = v * 4 + 17;
    this.m = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
    this.fn = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
  }
  set(x, y, dark) { this.m[y][x] = dark; this.fn[y][x] = true; }
  functionPatterns() {
    const s = this.size;
    for (let i = 0; i < s; i++) { this.set(6, i, i % 2 === 0); this.set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [s - 4, 3], [3, s - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < s && y >= 0 && y < s) this.set(x, y, d !== 2 && d !== 4);
      }
    }
    const al = alignmentPositions(this.v), n = al.length;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) this.set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
    this.format(0); // reserves the format areas; written for real once the mask is chosen
    if (this.v >= 7) {
      const b = versionBits(this.v);
      for (let i = 0; i < 18; i++) { const a = s - 11 + (i % 3), c = Math.floor(i / 3); this.set(a, c, bit(b, i)); this.set(c, a, bit(b, i)); }
    }
  }
  format(bits) {
    const s = this.size;
    for (let i = 0; i <= 5; i++) this.set(8, i, bit(bits, i));
    this.set(8, 7, bit(bits, 6)); this.set(8, 8, bit(bits, 7)); this.set(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i++) this.set(s - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) this.set(8, s - 15 + i, bit(bits, i));
    this.set(8, s - 8, true); // the dark module
  }
  place(codewords) {
    const s = this.size;
    let i = 0;
    for (let right = s - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < s; vert++) for (let j = 0; j < 2; j++) {
        const x = right - j, up = ((right + 1) & 2) === 0, y = up ? s - 1 - vert : vert;
        if (!this.fn[y][x] && i < codewords.length * 8) { this.m[y][x] = bit(codewords[i >>> 3], 7 - (i & 7)); i++; }
      }
    }
  }
  applyMask(k) {
    const f = MASKS[k];
    for (let y = 0; y < this.size; y++) for (let x = 0; x < this.size; x++) if (!this.fn[y][x] && f(x, y)) this.m[y][x] = !this.m[y][x];
  }
  penalty() {
    const s = this.size, m = this.m;
    let p = 0, dark = 0;
    const line = (get) => {
      // rule 1: runs of five or more of one colour; rule 3: a finder-like 1:1:3:1:1 with four light modules on a side
      let run = 1;
      for (let i = 1; i <= s; i++) {
        if (i < s && get(i) === get(i - 1)) run++;
        else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
      for (let i = 0; i + 11 <= s; i++) {
        const w = Array.from({ length: 11 }, (_, k) => get(i + k));
        const core = w[0] && !w[1] && w[2] && w[3] && w[4] && !w[5] && w[6];
        const coreR = w[4] && !w[5] && w[6] && w[7] && w[8] && !w[9] && w[10];
        if (core && !w[7] && !w[8] && !w[9] && !w[10]) p += 40;
        if (coreR && !w[0] && !w[1] && !w[2] && !w[3]) p += 40;
      }
    };
    for (let y = 0; y < s; y++) line((x) => m[y][x]);
    for (let x = 0; x < s; x++) line((y) => m[y][x]);
    // rule 2: 2x2 blocks of one colour
    for (let y = 0; y + 1 < s; y++) for (let x = 0; x + 1 < s; x++) { const c = m[y][x]; if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3; }
    // rule 4: balance of dark and light
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) if (m[y][x]) dark++;
    const total = s * s;
    p += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return p;
  }
}

/** The data codewords for `bytes` in byte mode at version `v`, level `ecl` (padded), or null when they do not fit. */
export function dataStream(bytes, v, ecl) {
  const cap = dataCodewords(v, ecl) * 8;
  const bits = [];
  const put = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  if (bytes.length >= (v < 10 ? 256 : 65536)) return null;
  put(0b0100, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  if (bits.length > cap) return null;
  put(0, Math.min(4, cap - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < cap / 8; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

/** Splits `data` into the version's blocks, adds each block's error correction, and interleaves them. */
export function interleave(data, v, ecl) {
  const e = ECL[ecl];
  const nBlocks = EC_BLOCKS[e][v], ecLen = EC_PER_BLOCK[e][v];
  const raw = Math.floor(rawDataModules(v) / 8);
  const nShort = nBlocks - (raw % nBlocks), shortLen = Math.floor(raw / nBlocks);
  const blocks = [];
  for (let i = 0, k = 0; i < nBlocks; i++) {
    const dat = data.slice(k, k + shortLen - ecLen + (i < nShort ? 0 : 1));
    k += dat.length;
    const ec = rsRemainder(dat, ecLen);
    if (i < nShort) dat.push(0);
    blocks.push(dat.concat(ec));
  }
  const out = [];
  for (let i = 0; i < blocks[0].length; i++) for (let j = 0; j < blocks.length; j++) if (i !== shortLen - ecLen || j >= nShort) out.push(blocks[j][i]);
  return out;
}

/**
 * Encodes `text` (UTF-8, byte mode). Options: `ecl` the lowest level wanted (default 'M'), `boost` (default true) raises
 * it while the same version still fits, `minVersion`/`maxVersion`, `mask` 0-7 (default: the lowest penalty).
 * Returns { version, ecl, mask, size, modules } with `modules[y][x]` true for a dark module. Throws when it does not fit.
 */
export function encodeQr(text, { ecl = 'M', boost = true, minVersion = 1, maxVersion = 40, mask = -1 } = {}) {
  if (!(ecl in ECL)) throw new Error('the error correction level is L, M, Q or H');
  const bytes = [...new TextEncoder().encode(String(text))];
  let v = minVersion, data = null;
  for (; v <= maxVersion; v++) { data = dataStream(bytes, v, ecl); if (data) break; }
  if (!data) throw new Error('the text is too long for a QR code');
  let level = ecl;
  if (boost) for (const up of ['M', 'Q', 'H']) if (ECL[up] > ECL[level] && dataStream(bytes, v, up)) level = up;
  data = dataStream(bytes, v, level);
  const g = new Grid(v);
  g.functionPatterns();
  g.place(interleave(data, v, level));
  let best = mask;
  if (best < 0) {
    let low = Infinity;
    for (let k = 0; k < 8; k++) {
      g.applyMask(k); g.format(formatBits(level, k));
      const p = g.penalty();
      if (p < low) { low = p; best = k; }
      g.applyMask(k); // a mask is its own inverse
    }
  }
  g.applyMask(best);
  g.format(formatBits(level, best));
  return { version: v, ecl: level, mask: best, size: g.size, modules: g.m.map((r) => r.slice()) };
}

/**
 * The symbol as terminal lines, two module rows per line with Unicode half blocks, inside a light quiet zone of `quiet`
 * modules. `ansi` (default true): black on bright white set explicitly, so it scans on dark and light terminal themes
 * alike; false: dark modules as blocks on the terminal's own background (needs dark text on a light background).
 */
export function qrLines(qr, { quiet = 4, ansi = true } = {}) {
  const n = qr.size + quiet * 2;
  const dark = (x, y) => { const X = x - quiet, Y = y - quiet; return X >= 0 && Y >= 0 && X < qr.size && Y < qr.size && qr.modules[Y][X]; };
  const lines = [];
  for (let y = 0; y < n; y += 2) {
    let s = '';
    for (let x = 0; x < n; x++) { const t = dark(x, y), b = y + 1 < n && dark(x, y + 1); s += t && b ? '█' : t ? '▀' : b ? '▄' : ' '; }
    lines.push(ansi ? `\x1b[30;107m${s}\x1b[0m` : s);
  }
  return lines;
}
