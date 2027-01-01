// Test fixture, loaded with `node --import`: while the file FAULT_FLAG exists (or globalThis.__faultOn is set), opening
// the files it names fails with FAULT_CODE (EACCES, or EBUSY: what a Windows sharing violation gives). stat still works,
// as for a file another process holds open. Env: FAULT_LEDGER (the ledger file), FAULT_ALSO (more names in its folder,
// comma separated), FAULT_RE (a regular expression on a file's base name, any folder). Used by test/ledger-open-errors.js.
import fs from 'node:fs';
import path from 'node:path';
const LEDGER = path.resolve(process.env.FAULT_LEDGER || '');
const FLAG = process.env.FAULT_FLAG, CODE = process.env.FAULT_CODE || 'EACCES';
const ALSO = (process.env.FAULT_ALSO || '').split(',').filter(Boolean).map((n) => path.resolve(path.dirname(LEDGER), n));
const RE = process.env.FAULT_RE ? new RegExp(process.env.FAULT_RE) : null;
const hit = (f) => f === LEDGER || ALSO.includes(f) || (RE != null && RE.test(path.basename(f)));
const on = (p) => (typeof p === 'string' || p instanceof URL) && (globalThis.__faultOn || (FLAG && fs.existsSync(FLAG))) && hit(path.resolve(String(p instanceof URL ? p.pathname.replace(/^\/([A-Za-z]:)/, '$1') : p)));
const err = (p, sc) => Object.assign(new Error(`${CODE}: ${CODE === 'EBUSY' ? 'resource busy or locked' : 'permission denied'}, ${sc} '${p}'`), { code: CODE, syscall: sc, path: String(p) });
for (const [name, sc] of [['openSync', 'open'], ['readFileSync', 'open'], ['createReadStream', 'open']]) {
  const real = fs[name];
  fs[name] = function (p, ...rest) { if (on(p)) throw err(p, sc); return real.call(this, p, ...rest); };
}
const realOpen = fs.promises.open, realRF = fs.promises.readFile;
fs.promises.open = async function (p, ...r) { if (on(p)) throw err(p, 'open'); return realOpen.call(this, p, ...r); };
fs.promises.readFile = async function (p, ...r) { if (on(p)) throw err(p, 'open'); return realRF.call(this, p, ...r); };
