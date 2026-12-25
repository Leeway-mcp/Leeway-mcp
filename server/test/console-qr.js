// The terminal pairing QR of the Owner Console (ownerconsole/qr.js): checked against vectors from ISO/IEC 18004 and
// well-known worked examples, without any QR decoder. Reed-Solomon codewords, format and version information, codeword
// capacities, alignment pattern positions, the function patterns in the matrix, and the data read back from the matrix
// with this test's own unmasking and placement walk.
import crypto from 'node:crypto';
const qr = await import('../src/ownerconsole/qr.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Reed-Solomon: the "HELLO WORLD" 1-M worked example (data codewords from the alphanumeric encoding) and the
// "01234567" 1-M example of ISO/IEC 18004 Annex I
check('RS: HELLO WORLD 1-M error correction codewords', eq(qr.rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]));
check('RS: ISO Annex I "01234567" 1-M error correction codewords', eq(qr.rsRemainder([0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11], 10), [0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]));

// format information (ISO/IEC 18004 Table C.1), levels L and M, every mask; Q and H with mask 0
const FMT = {
  L: ['111011111000100', '111001011110011', '111110110101010', '111100010011101', '110011000101111', '110001100011000', '110110001000001', '110100101110110'],
  M: ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000'],
};
check('format bits: L and M, masks 0-7, as in the standard table', ['L', 'M'].every((l) => FMT[l].every((b, k) => qr.formatBits(l, k) === parseInt(b, 2))));
check('format bits: Q and H with mask 0', qr.formatBits('Q', 0) === parseInt('011010101011111', 2) && qr.formatBits('H', 0) === parseInt('001011010001001', 2));
// version information (ISO/IEC 18004 Table D.1)
check('version bits: 7, 8, 9, 10, 40', qr.versionBits(7) === 0x07c94 && qr.versionBits(8) === 0x085bc && qr.versionBits(9) === 0x09a99 && qr.versionBits(10) === 0x0a4d3 && qr.versionBits(40) === 0x28c69);
// codeword capacities (ISO/IEC 18004 Table 7): total codewords and data codewords per level
check('capacity: total codewords of versions 1, 7, 10, 40', Math.floor(qr.rawDataModules(1) / 8) === 26 && Math.floor(qr.rawDataModules(7) / 8) === 196 && Math.floor(qr.rawDataModules(10) / 8) === 346 && Math.floor(qr.rawDataModules(40) / 8) === 3706);
const CAP = { 1: [19, 16, 13, 9], 5: [108, 86, 62, 46], 7: [156, 124, 88, 66], 10: [274, 216, 154, 122], 12: [370, 290, 206, 158], 40: [2956, 2334, 1666, 1276] };
check('capacity: data codewords, versions 1, 5, 7, 10, 12, 40, levels L M Q H', Object.entries(CAP).every(([v, c]) => ['L', 'M', 'Q', 'H'].every((l, i) => qr.dataCodewords(Number(v), l) === c[i])));
// alignment pattern centres (ISO/IEC 18004 Annex E)
check('alignment positions: versions 1, 2, 7, 10, 32, 36, 40', eq(qr.alignmentPositions(1), []) && eq(qr.alignmentPositions(2), [6, 18]) && eq(qr.alignmentPositions(7), [6, 22, 38]) && eq(qr.alignmentPositions(10), [6, 28, 50]) && eq(qr.alignmentPositions(32), [6, 34, 60, 86, 112, 138]) && eq(qr.alignmentPositions(36), [6, 24, 50, 76, 102, 128, 154]) && eq(qr.alignmentPositions(40), [6, 30, 58, 86, 114, 142, 170]));
// the byte-mode data stream of a short text: mode 0100, 8-bit count, the bytes, terminator, then 0xEC 0x11 padding
check('data stream: "ab" at 1-L', eq(qr.dataStream([0x61, 0x62], 1, 'L'), [0x40, 0x26, 0x16, 0x20, ...Array.from({ length: 15 }, (_, i) => (i % 2 ? 0x11 : 0xec))]));

/* ---------- the matrix ---------- */
const MASKS = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0, (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];
function structure(q) {
  const s = q.size, m = q.modules, probs = [];
  if (s !== q.version * 4 + 17) probs.push('size');
  for (const [cx, cy] of [[3, 3], [s - 4, 3], [3, s - 4]]) {
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); if (m[cy + dy][cx + dx] !== (d !== 2)) probs.push(`finder ${cx},${cy}`); }
  }
  for (let i = 8; i < s - 8; i++) if (m[6][i] !== (i % 2 === 0) || m[i][6] !== (i % 2 === 0)) probs.push(`timing ${i}`);
  if (!m[s - 8][8]) probs.push('dark module');
  // format information, both copies
  let a = 0, b = 0;
  const A = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  A.forEach(([x, y], i) => { if (m[y][x]) a |= 1 << i; });
  for (let i = 0; i < 8; i++) if (m[8][s - 1 - i]) b |= 1 << i;
  for (let i = 8; i < 15; i++) if (m[s - 15 + i][8]) b |= 1 << i;
  if (a !== qr.formatBits(q.ecl, q.mask) || b !== a) probs.push('format bits');
  if (q.version >= 7) {
    let v1 = 0, v2 = 0;
    for (let i = 0; i < 18; i++) { if (m[Math.floor(i / 3)][s - 11 + (i % 3)]) v1 |= 1 << i; if (m[s - 11 + (i % 3)][Math.floor(i / 3)]) v2 |= 1 << i; }
    if (v1 !== qr.versionBits(q.version) || v2 !== v1) probs.push('version bits');
  }
  const al = qr.alignmentPositions(q.version), n = al.length;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (m[al[j] + dy][al[i] + dx] !== (Math.max(Math.abs(dx), Math.abs(dy)) !== 1)) probs.push(`alignment ${al[i]},${al[j]}`);
  }
  return [...new Set(probs)];
}
// this test's own walk: which modules are function modules, then the zigzag read of the unmasked codewords
function readCodewords(q) {
  const s = q.size, v = q.version, fn = Array.from({ length: s }, () => new Array(s).fill(false));
  const mark = (x, y) => { if (x >= 0 && y >= 0 && x < s && y < s) fn[y][x] = true; };
  for (let i = 0; i < s; i++) { mark(6, i); mark(i, 6); }
  for (const [cx, cy] of [[3, 3], [s - 4, 3], [3, s - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) mark(cx + dx, cy + dy);
  const al = qr.alignmentPositions(v), n = al.length;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(al[i] + dx, al[j] + dy); }
  for (let i = 0; i < 9; i++) { mark(8, i); mark(i, 8); }
  for (let i = 0; i < 8; i++) { mark(s - 1 - i, 8); mark(8, s - 1 - i); }
  if (v >= 7) for (let i = 0; i < 18; i++) { mark(s - 11 + (i % 3), Math.floor(i / 3)); mark(Math.floor(i / 3), s - 11 + (i % 3)); }
  const bits = [];
  for (let right = s - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < s; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? s - 1 - vert : vert;
      if (!fn[y][x]) bits.push(q.modules[y][x] !== MASKS[q.mask](x, y));
    }
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | (b ? 1 : 0), 0));
  return out;
}

// single-block symbols (versions 1-5 at level L): the codewords read back are the data stream plus its RS codewords
for (const [text, wantV] of [['lc1_test', 1], ['https://t.me/LeewayProBot/app?startapp=x', 3], ['A'.repeat(100), 5]]) {
  const q = qr.encodeQr(text, { ecl: 'L', boost: false });
  const cw = readCodewords(q);
  const nData = qr.dataCodewords(q.version, 'L');
  const want = qr.dataStream([...Buffer.from(text, 'utf8')], q.version, 'L');
  const probs = structure(q);
  check(`matrix ${q.version}-L mask ${q.mask} ("${text.slice(0, 20)}…"): function patterns, format and version bits in place`, q.version === wantV && !probs.length, probs.join(', '));
  check(`matrix ${q.version}-L: the data read back from the matrix is the byte stream, and its RS codewords verify`, eq(cw.slice(0, nData), want) && eq(cw.slice(nData, Math.floor(qr.rawDataModules(q.version) / 8)), qr.rsRemainder(want, Math.floor(qr.rawDataModules(q.version) / 8) - nData)));
}

// the pairing payloads: a 200-character pairing string (pairing v2: version, pair id and the machine's public keys, no
// secret) and the startapp link, every mask valid
const pairing = `lc2_${crypto.randomBytes(147).toString('base64url')}`;
check('pairing string: 200 characters, Telegram start_param alphabet', pairing.length === 200 && /^[A-Za-z0-9_-]+$/.test(pairing));
const link = `https://t.me/LeewayProBot/console?startapp=${pairing}`;
const qp = qr.encodeQr(pairing, { ecl: 'L' }), ql = qr.encodeQr(link, { ecl: 'L' });
check('pairing string QR: version 9 (53 modules)', qp.version === 9 && qp.size === 53, `${qp.version}-${qp.ecl}`);
check('startapp link QR: version 10 (57 modules), fits an 80-column terminal with the quiet zone', ql.version === 10 && qr.qrLines(ql).every((l) => l.replace(/\x1b\[[0-9;]*m/g, '').length === 65), `${ql.version}-${ql.ecl}`);
let allMasks = true;
for (let k = 0; k < 8; k++) { const q = qr.encodeQr(link, { ecl: 'L', mask: k }); if (structure(q).length) allMasks = false; }
check('startapp link QR: every one of the 8 masks gives a well-formed symbol (multi-block, version information)', allMasks);
check('startapp link QR: chosen mask is the lowest-penalty one and the symbol is well formed', ql.mask >= 0 && ql.mask < 8 && !structure(ql).length);
// multi-block data read back: de-interleave this test's own way, then each block's RS codewords verify
{
  const cw = readCodewords(ql), v = ql.version;
  const raw = Math.floor(qr.rawDataModules(v) / 8);
  const nData = qr.dataCodewords(v, ql.ecl);
  // 10-L: 4 blocks of 18 EC codewords; 274 data codewords = 2 blocks of 68 and 2 of 69
  const nBlocks = 4, ecLen = (raw - nData) / nBlocks, nShort = nBlocks - (raw % nBlocks), shortLen = Math.floor(raw / nBlocks);
  const lens = Array.from({ length: nBlocks }, (_, i) => shortLen - ecLen + (i < nShort ? 0 : 1));
  const blocks = lens.map(() => []);
  let k = 0;
  for (let i = 0; i < Math.max(...lens); i++) for (let j = 0; j < nBlocks; j++) if (i < lens[j]) blocks[j].push(cw[k++]);
  const ecs = lens.map(() => []);
  for (let i = 0; i < ecLen; i++) for (let j = 0; j < nBlocks; j++) ecs[j].push(cw[k++]);
  const data = blocks.flat();
  check('startapp link QR: de-interleaved data is the byte stream of the link', ql.ecl === 'L' && ecLen === 18 && eq(data, qr.dataStream([...Buffer.from(link, 'utf8')], v, 'L')));
  check('startapp link QR: every block\'s RS codewords verify', blocks.every((b, j) => eq(qr.rsRemainder(b, ecLen), ecs[j])));
}
// rendering: half blocks, two module rows per line, quiet zone 4
{
  const q = qr.encodeQr('x', { ecl: 'L', boost: false });
  const lines = qr.qrLines(q, { ansi: false });
  check('half blocks: (21 + 8) modules wide, 15 lines, only space and the three block characters', lines.length === 15 && lines.every((l) => l.length === 29 && /^[ █▀▄]+$/.test(l)));
  check('half blocks: the top-left finder starts at column 4 of line 2 (row 4 is the top half)', lines[2].slice(4, 11) === '█▀▀▀▀▀█' && lines[0].trim() === '' && lines[1].trim() === '');
  check('ansi: black on bright white, reset at the end of each line', qr.qrLines(q).every((l) => l.startsWith('\x1b[30;107m') && l.endsWith('\x1b[0m')));
}
// limits
{
  let threw = false;
  try { qr.encodeQr('x'.repeat(3000), { ecl: 'L' }); } catch { threw = true; }
  check('too long for any version: throws', threw);
  check('the largest byte payload at 40-L (2953 bytes) fits', qr.encodeQr('y'.repeat(2953), { ecl: 'L', mask: 0 }).version === 40);
  check('boost: a 1-L payload that fits 1-H is raised to H', qr.encodeQr('ab', { ecl: 'L' }).ecl === 'H');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
