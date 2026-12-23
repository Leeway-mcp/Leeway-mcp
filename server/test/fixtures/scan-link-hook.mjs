// Preload for test/scan-links.js (after the hands-on review 180b harness scan-link-hook.mjs). Virtual links (VLINKS = JSON {absolute link path: target}) that never touch the disk or the
// network: lstat of a link says "symbolic link", readlink returns its target, readdir lists it as a link. Any other fs
// call that would FOLLOW a link (stat/realpath/open/read of the link itself) or TRAVERSE one (a path below it) is logged
// to SCAN_LOG and fails with ENOENT. A call on a network path itself is logged and fails too. Nothing is ever sent.
import fs from 'node:fs';
import path from 'node:path';
const LOG = process.env.SCAN_LOG;
const LINKS = Object.entries(JSON.parse(process.env.VLINKS || '{}')).map(([l, t]) => [path.resolve(l), t]);
const isNet = (p) => /^[\\/]{2}|^[\\/]\?\?[\\/]/.test(p);
const N = (p) => path.resolve(p).toLowerCase();
const log = (s) => { if (LOG) fs.appendFileSync(LOG, s + '\n'); };
const fail = (p) => { throw Object.assign(new Error(`ENOENT (review hook): ${p}`), { code: 'ENOENT' }); };
const str = (p) => (typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString() : p instanceof URL ? p.pathname : null);
const fakeLinkStats = () => ({ isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false, size: 0, dev: 1, ino: 1, nlink: 1, mode: 0o120777, mtimeMs: 0 });
function check(op, p, own) {
  const s = str(p); if (s == null) return null;
  if (isNet(s)) { log(`NET ${op} ${s}`); return 'fail'; }
  const n = N(s);
  for (const [l, t] of LINKS) {
    const nl = l.toLowerCase();
    if (n.startsWith(nl + path.sep)) { log(`TRAVERSE ${op} ${s} (through link ${l} -> ${t}${isNet(t) ? ' NETWORK' : ''})`); return 'fail'; }
    if (n === nl) {
      if (op === 'lstatSync') return { stats: fakeLinkStats() };
      if (op === 'readlinkSync') return { link: t };
      if (own) return 'fail';
      log(`FOLLOW ${op} ${s} (link -> ${t}${isNet(t) ? ' NETWORK' : ''})`); return 'fail';
    }
  }
  return null;
}
for (const name of ['statSync', 'lstatSync', 'readFileSync', 'openSync', 'existsSync', 'accessSync', 'realpathSync', 'readdirSync', 'opendirSync', 'readlinkSync']) {
  const orig = fs[name];
  if (typeof orig !== 'function') continue;
  const wrapped = function patched(p, ...rest) {
    const c = check(name, p);
    if (c === 'fail') { if (name === 'existsSync') return false; fail(str(p)); }
    if (c?.stats) return c.stats;
    if (c?.link != null) return c.link;
    const out = orig.call(this, p, ...rest);
    if (name === 'readdirSync' && Array.isArray(out)) {
      const dir = N(str(p));
      for (const [l] of LINKS) if (path.dirname(l).toLowerCase() === dir && !out.some((e) => (typeof e === 'string' ? e : e.name).toLowerCase() === path.basename(l).toLowerCase())) {
        const nm = path.basename(l);
        out.push(rest[0]?.withFileTypes ? { name: nm, parentPath: str(p), path: str(p), isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false } : nm);
      }
    }
    return out;
  };
  for (const k of Object.keys(orig)) wrapped[k] = orig[k];
  if (orig.native) wrapped.native = function nativePatched(p, ...rest) { const c = check(name + '.native', p); if (c === 'fail' || c?.stats || c?.link != null) fail(str(p)); return orig.native.call(this, p, ...rest); };
  fs[name] = wrapped;
}
