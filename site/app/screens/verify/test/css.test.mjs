// The two Explore stylesheets: every selector is scoped under its screen (.scr-merchants, .scr-verify; CONTRACT.md),
// the shared block is the same in both with the scope swapped, no inline style or url() to another origin, and every
// xp- class the screens use has a rule. Run: node site/app/screens/verify/test/css.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCREENS = path.resolve(HERE, '..', '..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const read = (f) => fs.readFileSync(path.join(SCREENS, f), 'utf8');
const sheets = { merchants: read('merchants/merchants.css'), verify: read('verify/verify.css') };
// (line endings are not checked here: a Windows checkout with core.autocrlf turns them into CRLF; the repo holds LF)

// selectors: strip comments and @keyframes blocks, then every selector list before "{" (outside @-rule headers)
function selectors(css) {
  let s = css.replace(/\/\*[\s\S]*?\*\//g, '');
  s = s.replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
  const out = [];
  const re = /([^{};]+)\{/g;
  let m;
  while ((m = re.exec(s))) { const sel = m[1].trim(); if (!sel || sel.startsWith('@')) continue; out.push(...sel.split(',').map((x) => x.trim()).filter(Boolean)); }
  return out;
}
for (const [id, css] of Object.entries(sheets)) {
  const sels = selectors(css);
  const bad = sels.filter((x) => !x.startsWith(`.scr-${id}`));
  check(`${id}.css: all ${sels.length} selectors start with .scr-${id}`, sels.length > 50 && !bad.length, bad.slice(0, 8).join(' | '));
  check(`${id}.css: no url() to another origin, no @import, no expression()`, !/url\(\s*['"]?(https?:)?\/\//i.test(css) && !/@import/i.test(css) && !/expression\(/i.test(css));
}
const block = (css) => { const a = css.indexOf('/* ==== xp shared'); const b = css.indexOf('/* ==== end xp shared ==== */'); return a >= 0 && b > a ? css.slice(css.indexOf('\n', a) + 1, b) : null; };
const bm = block(sheets.merchants), bv = block(sheets.verify);
check('the shared block is in both sheets', bm && bv);
check('the shared block is identical with the scope swapped', bm && bv && bm.replaceAll('.scr-merchants', '.scr-verify') === bv, (() => { if (!bm || !bv) return ''; const a = bm.replaceAll('.scr-merchants', '.scr-verify').split('\n'), b = bv.split('\n'); const i = a.findIndex((l, k) => l !== b[k]); return `line ${i + 1}: ${a[i]} ≠ ${b[i]}`; })());

// every xp- class the screen code builds has a rule in its sheet (h('tag.xp-a.xp-b') and class names in strings)
const classesIn = (js) => new Set([...js.matchAll(/[.'"`\s](xp-[a-z0-9]+(?:__[a-z0-9-]+|--[a-z0-9-]+|-[a-z0-9]+)*)/g)].map((m) => m[1]));
const MARKERS = new Set(['xp-in', 'xp-bar', 'xp-day', 'xp-verdict', 'xp-ep', 'xp-row', 'xp-view', 'xp-index', 'xp-head--detail', 'xp-tone', 'xp-tone-bg']); // structural hooks for tests, styled through their children; xp-tone and xp-tone-bg: prefixes of `xp-tone--${tone}`
for (const [id, files] of Object.entries({ merchants: ['merchants/index.js', 'merchants/radar-view.js', 'merchants/dom.js'], verify: ['verify/index.js', 'merchants/dom.js'] })) {
  const used = new Set(files.flatMap((f) => [...classesIn(read(f))]));
  const missing = [...used].filter((c) => !MARKERS.has(c) && !c.startsWith('xp-tone--') && !c.startsWith('xp-pill--') && !c.startsWith('xp-stamp--') && !c.startsWith('xp-check--') && !c.startsWith('xp-step--') && !new RegExp(`\\.${c.replace(/[-_]/g, '\\$&')}(?![a-z0-9_-])`).test(sheets[id]));
  check(`${id}: every xp- class the screen builds has a rule`, !missing.length, missing.join(' '));
}
// no inline style attributes in the screens (CSP: style-src 'self'; values go through CSSOM custom properties)
for (const f of ['merchants/index.js', 'merchants/dom.js', 'verify/index.js']) check(`${f}: no inline style attribute or innerHTML`, !/\bstyle\s*:\s*['"`]|setAttribute\(\s*['"]style|\.innerHTML\s*=|insertAdjacentHTML/.test(read(f)));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
