// core/compat.js: in a context where the iOS 15.0-15.3 web view's gaps are recreated (the methods deleted), it adds
// them back with the standard behaviour, and it leaves native ones alone.
// Run: node site/app/core/test/compat.test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'compat.js'), 'utf8');
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { if (ok) { pass++; console.log(`✓ ${name}`); } else { fail++; console.log(`✕ ${name}${extra ? `  · ${extra}` : ''}`); } };

check('compat.js is a plain script (no import or export), so it runs before anything else', !/^\s*(?:import|export)\b/m.test(src));
const main = fs.readFileSync(path.join(here, '..', '..', 'main.js'), 'utf8');
check('main.js imports it first', /^import\s/m.exec(main)?.index === main.indexOf("import './core/compat.js';"));

const ctx = vm.createContext({});
vm.runInContext(`delete Array.prototype.at; delete String.prototype.at; delete Object.getPrototypeOf(Int8Array.prototype).at;
  delete Object.hasOwn; delete Array.prototype.findLast; delete Array.prototype.findLastIndex;`, ctx);
check('the gaps are recreated', vm.runInContext('[typeof [].at, typeof "".at, typeof Object.hasOwn, typeof [].findLast, typeof [].findLastIndex, typeof new Uint8Array(1).at].join()', ctx) === 'undefined,undefined,undefined,undefined,undefined,undefined');
vm.runInContext(src, ctx);
const run = (code) => vm.runInContext(code, ctx);
const same = (code) => { const a = JSON.stringify(run(code)); const b = JSON.stringify(eval(code)); return [a === b, `${a} vs ${b}`]; };
for (const code of [
  '[1, 2, 3].at(0)', '[1, 2, 3].at(-1)', '[1, 2, 3].at(3)', '[1, 2, 3].at(-4)', '[1, 2, 3].at(1.7)', '[1, 2, 3].at("x")', '[].at(0) === undefined',
  '"abc".at(-1)', '"abc".at(5) === undefined', '"".at(0) === undefined', 'Array.from(new Uint8Array([5, 6, 7]).at(-2).toString())',
  'Object.hasOwn({ a: 1 }, "a")', 'Object.hasOwn({ a: 1 }, "toString")', 'Object.hasOwn(Object.create(null), "x")', 'Object.hasOwn("ab", "length")',
  '[1, 2, 3, 4].findLast((x) => x % 2)', '[1, 2, 3, 4].findLastIndex((x) => x % 2)', '[1, 2].findLast((x) => x > 5) === undefined', '[1, 2].findLastIndex((x) => x > 5)',
]) { const [ok, extra] = same(code); check(`same as native: ${code}`, ok, extra); }
check('Object.hasOwn(null) throws a TypeError, as native', (() => { try { run('Object.hasOwn(null, "a")'); return false; } catch (e) { return e?.constructor?.name === 'TypeError'; } })());
check('added methods are not enumerable (for…in over an array is unchanged)', run('(() => { const k = []; for (const x in [1]) k.push(x); return k.join(); })()') === '0');
// native ones are kept
const ctx2 = vm.createContext({});
const nativeAt = vm.runInContext('Array.prototype.at', ctx2);
vm.runInContext(src, ctx2);
check('a native method is left as it is', vm.runInContext('Array.prototype.at', ctx2) === nativeAt);

console.log(`\ncompat: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
