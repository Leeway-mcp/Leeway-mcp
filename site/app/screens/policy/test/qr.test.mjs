// The QR encoder of the export (qr.js) against reference matrices from the python qrcode library (test/qr-vectors.json:
// byte mode, every error correction level, versions 1 to 40, each with a set mask and with the mask qr.js picks). The
// matrices are compared module for module (a hash for the large ones). Offline.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeQr, qrPath, dataCapacity } from '../qr.js';
import { shareLink, presetSetup, mcpConfigText } from '../model.js';
import { PRESETS } from '../presets.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const rowsOf = (q) => q.modules.map((r) => r.map((v) => (v ? '1' : '0')).join(''));

const { vectors } = JSON.parse(fs.readFileSync(path.join(HERE, 'qr-vectors.json'), 'utf8'));
const versions = new Set();
for (const v of vectors) {
  const text = v.text ?? `${v.prefix ?? ''}${v.repeat.repeat(v.n)}`;
  const q = encodeQr(text, { ecl: v.ecl, mask: v.mask });
  const rows = rowsOf(q);
  versions.add(v.version);
  const hash = crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
  check(`${v.ecl} version ${v.version} mask ${v.mask}, ${Buffer.byteLength(text)} bytes: the reference matrix${v.rows ? ' (module for module)' : ''}`, q.version === v.version && q.size === 17 + 4 * v.version && hash === v.sha256 && (!v.rows || JSON.stringify(rows) === JSON.stringify(v.rows)));
  if (v.auto) check(`  and qr.js picks mask ${v.mask} by itself`, encodeQr(text, { ecl: v.ecl }).mask === v.mask);
}
check(`the vectors span versions 1 to 40 (${versions.size} versions)`, versions.has(1) && versions.has(40) && versions.size >= 12);
check('byte capacity: 17 at 1-L, 2953 at 40-L, 1273 at 40-H', dataCapacity(1, 'L') - 2 === 17 && dataCapacity(40, 'L') - 3 === 2953 && dataCapacity(40, 'H') - 3 === 1273);
let threw = false;
try { encodeQr('q'.repeat(2954), { ecl: 'L' }); } catch { threw = true; }
check('a text over 2953 bytes is refused, never truncated', threw);
const big = encodeQr('q'.repeat(2953), { ecl: 'L' });
check('2953 bytes fit version 40-L', big.version === 40);
const p = qrPath(encodeQr('hi', { ecl: 'M' }), 4);
check('qrPath: one path of unit squares, the view box with the quiet zone', /^M\d/.test(p.d) && p.viewBox === '0 0 29 29');
// what the screen encodes: the share link of each preset, the MCP config of each preset
for (const pr of PRESETS) {
  const link = shareLink(presetSetup(pr.id));
  const q = encodeQr(link, { ecl: 'M' });
  check(`${pr.title}: the link (${link.length} characters) is a QR code of version ${q.version}, small enough to scan from a phone`, q.version <= 6);
  const cfg = encodeQr(mcpConfigText(presetSetup(pr.id), '1.9.0'), { ecl: 'L' });
  check(`${pr.title}: the MCP config fits a QR code (version ${cfg.version})`, cfg.version <= 40);
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
