// setup/qr.js is a copy of Leeway's own QR encoder (server/src/ownerconsole/qr.js on next/1.10-owner-console-polish).
// This keeps the copy identical to that file when the branch is in the clone, and checks the symbols it makes.
// Run: node site/app/screens/setup/test/qr.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../..');
const file = path.join(here, '..', 'qr.js');
const Q = await import(pathToFileURL(file).href);
const M = await import(pathToFileURL(path.join(here, '..', 'model.js')).href);

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) { passed++; console.log(`✓ ${name}`); } else { failed++; console.log(`✕ ${name}${extra ? `  · ${extra}` : ''}`); } };

const text = fs.readFileSync(file, 'utf8');
const MARK = '// --- source below ---\n';
const body = text.slice(text.indexOf(MARK) + MARK.length);
check('the copy has its header and the source marker', text.indexOf(MARK) > 0 && text.slice(0, text.indexOf(MARK)).split('\n').every((l) => l === '' || l.startsWith('//')));
check('no CR bytes', !text.includes('\r'));
let src = null;
try { src = execFileSync('git', ['-C', root, 'show', 'next/1.10-owner-console-polish:server/src/ownerconsole/qr.js'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { src = null; }
if (src != null) check('identical to server/src/ownerconsole/qr.js on next/1.10-owner-console-polish', body === src.replace(/\r\n/g, '\n'));
else console.log('- skipped: next/1.10-owner-console-polish is not in this clone');

// the symbols: size 17 + 4v, the three finder patterns, the timing rows, deterministic
const finder = (q, x0, y0) => {
  for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
    const ring = x === 0 || y === 0 || x === 6 || y === 6, core = x >= 2 && x <= 4 && y >= 2 && y <= 4;
    if (Boolean(q.modules[y0 + y][x0 + x]) !== (ring || core)) return false;
  }
  return true;
};
const cl = M.clientById('cursor');
const samples = [M.SETUP_CMD, M.setupCommand({ client: 'claude-code' }), M.claudeAdd(M.clientEnv({ ...M.defaults(), profile: 'payments', telegram: true, chatId: '123456789' })), M.configFile(cl, M.clientEnv({ ...M.defaults(), profile: 'full', network: 'mainnet', chains: [...M.MAINNETS], pubkey: `MCowBQYDK2VwAyEA${'A'.repeat(43)}=` }))];
for (const s of samples) {
  const q = Q.encodeQr(s, { ecl: 'M' });
  const n = q.size;
  check(`${s.length} bytes: version ${q.version}, ${n}x${n}`, n === 17 + 4 * q.version && q.modules.length === n && q.modules.every((r) => r.length === n));
  check(`${s.length} bytes: three finder patterns`, finder(q, 0, 0) && finder(q, n - 7, 0) && finder(q, 0, n - 7));
  let timing = true;
  for (let i = 8; i < n - 8; i++) if (Boolean(q.modules[6][i]) !== (i % 2 === 0) || Boolean(q.modules[i][6]) !== (i % 2 === 0)) timing = false;
  check(`${s.length} bytes: timing patterns`, timing);
  check(`${s.length} bytes: the dark module`, Boolean(q.modules[n - 8][8]));
  check(`${s.length} bytes: same input, same symbol`, JSON.stringify(Q.encodeQr(s, { ecl: 'M' }).modules) === JSON.stringify(q.modules));
}
check('the longest config the wizard can make fits one code', samples.every((s) => { try { Q.encodeQr(s, { ecl: 'M' }); return true; } catch { return false; } }));
check('too long for any version: refused', (() => { try { Q.encodeQr('x'.repeat(4000), { ecl: 'H' }); return false; } catch { return true; } })());

console.log(`\nsetup qr: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
