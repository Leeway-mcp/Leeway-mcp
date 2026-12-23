// Test fixture, loaded with `node --import` (test/try-gateway.js): records every path the process writes, creates,
// renames or removes through node:fs (sync, callback and promise forms), and every path it reads, stats or lists, then
// writes the lists as JSON to FS_TRACE_OUT when the process exits. Module loading does not go through these functions,
// so the lists are what the program itself touched.
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const OUT = process.env.FS_TRACE_OUT;
const writes = new Set(), reads = new Set();
const writeFileSync = fs.writeFileSync.bind(fs);
const p = (x) => {
  if (x == null || typeof x === 'number') return null; // a file descriptor: its path was recorded when it was opened
  try { return path.resolve(x instanceof URL ? x.pathname.replace(/^\/([A-Za-z]:)/, '$1') : String(x)); } catch { return null; }
};
const add = (set, ...xs) => { for (const x of xs) { const v = p(x); if (v) set.add(v); } };
const WRITE1 = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'truncateSync', 'utimesSync', 'chmodSync', 'createWriteStream', 'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'truncate', 'utimes', 'chmod'];
const WRITE2 = ['renameSync', 'copyFileSync', 'linkSync', 'symlinkSync', 'cpSync', 'rename', 'copyFile', 'link', 'symlink', 'cp'];
const READ1 = ['readFileSync', 'existsSync', 'statSync', 'lstatSync', 'readdirSync', 'accessSync', 'realpathSync', 'readlinkSync', 'opendirSync', 'createReadStream', 'readFile', 'stat', 'lstat', 'readdir', 'access', 'realpath', 'readlink', 'opendir', 'watch', 'watchFile'];
const { O_WRONLY, O_RDWR, O_CREAT, O_APPEND, O_TRUNC } = fs.constants;
const WRITE_FLAGS = O_WRONLY | O_RDWR | O_CREAT | O_APPEND | O_TRUNC;
const wrap = (obj, name, fn) => {
  const orig = obj[name];
  if (typeof orig !== 'function') return;
  obj[name] = function traced(...args) { fn(args); return orig.apply(this, args); };
};
for (const target of [fs, fs.promises]) {
  for (const n of WRITE1) wrap(target, n, (a) => add(writes, a[0]));
  for (const n of WRITE2) wrap(target, n, (a) => { add(writes, a[1]); add(reads, a[0]); });
  for (const n of READ1) wrap(target, n, (a) => add(reads, a[0]));
  for (const n of ['openSync', 'open']) wrap(target, n, (a) => { const f = a[1] ?? 'r'; add(typeof f === 'number' ? (f & WRITE_FLAGS ? writes : reads) : /[wax+]/.test(String(f)) ? writes : reads, a[0]); });
}
syncBuiltinESMExports(); // named imports (import { writeFileSync } from 'node:fs') see the wrappers too
process.on('exit', () => { if (OUT) writeFileSync(OUT, JSON.stringify({ writes: [...writes], reads: [...reads] })); });
