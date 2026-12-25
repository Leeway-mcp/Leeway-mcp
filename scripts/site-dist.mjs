#!/usr/bin/env node
// The site as it should be served: site/ copied into a dist folder without the Mini App's tests, dev pages and
// build-only files. The web container serves the dist output, never site/ itself (deploy/leeway-web/README.md,
// "Deploying the Mini App").
//
// Left out (paths under site/):
//   app/**/test/        unit tests, smokes, fixtures, their dev pages (island test/dev.html, ...)
//   app/**/dev/         dev and tuning pages (app/dev/ living style page, core/sound/dev/ sound board, console/dev/, ...)
//   app/**/dev.html     a screen's dev page next to it, and its dev.js / dev.css (it loads that screen's test/ files)
//   *.test.mjs, *.smoke.mjs, *.browser.mjs, *.fixture.*   anywhere
//   build-only          app/engine/build.mjs, app/engine/stubs/, app/screens/verify/build.mjs, app/screens/verify/stubs/
//                       (the generated bundles leeway-engine.js and ledger-tools.js ship; their inputs do not)
// Kept on purpose: app/screens/allowances/wallet/ (the wallet hand-off page) when it exists.
// Changed in the copy: app/shell/dist.js says DIST = true (the local demo stays off in the dist).
//
// It fails (exit 1) when:
//   - a file that matches an exclusion would still ship (or is found in the output after a copy);
//   - a shipped file imports, loads or links an excluded file (static and dynamic imports with a literal path,
//     export-from, new URL('…', import.meta.url), HTML src/href, CSS @import and url());
//   - a kept-on-purpose folder is missing from the output;
//   - app/release.json (the Mini App's version source, read by app/core/data.js) is missing, malformed or not the
//     homepage's "latest release" badge (review 18ba F11).
//
// Run:
//   node scripts/site-dist.mjs --check                 checks only, writes nothing (CI)
//   node scripts/site-dist.mjs [--out dist/site]       writes the dist folder (default dist/site, git-ignored)
//   --site <dir>                                       another site folder (the tests use a fixture)
// Zero dependencies, Node 18+.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKER = '.site-dist';

const BUILD_ONLY = Object.freeze(['app/engine/build.mjs', 'app/screens/verify/build.mjs']);
const BUILD_ONLY_DIRS = Object.freeze(['app/engine/stubs/', 'app/screens/verify/stubs/']);
export const KEEP_DIRS = Object.freeze(['app/screens/allowances/wallet/']);
// the Mini App reads the latest release from this small file instead of the homepage; it must say what the homepage says
export const RELEASE_FILE = 'app/release.json';
// the homepage's badge: the same pattern as check-site-claims' (i18n-claims.mjs) and app/core/data.js HOME_LATEST
export const HOME_LATEST = /<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*latest release/i;

/** Problems with app/release.json against the homepage, for a site folder (none when there is no Mini App). */
export function releaseProblems(siteDir, ship) {
  const out = [];
  const read = (rel) => { try { return fs.readFileSync(path.join(siteDir, ...rel.split('/')), 'utf8'); } catch { return null; } };
  const dataJs = ship.includes('app/core/data.js') ? read('app/core/data.js') : null;
  const wanted = dataJs != null && dataJs.includes("site('app/release.json')");
  if (!ship.includes(RELEASE_FILE)) { if (wanted) out.push(`${RELEASE_FILE} is missing: app/core/data.js reads the latest release from it`); return out; }
  let doc = null;
  try { doc = JSON.parse(read(RELEASE_FILE)); } catch { /* below */ }
  const v = doc && typeof doc === 'object' && typeof doc.version === 'string' && /^\d+\.\d+\.\d+$/.test(doc.version) ? doc.version : null;
  if (!v) { out.push(`${RELEASE_FILE} must be {"version": "x.y.z"}`); return out; }
  const home = read('index.html');
  const badge = home ? home.match(HOME_LATEST)?.[1] ?? null : null;
  if (badge && badge !== v) out.push(`${RELEASE_FILE} says ${v} but the homepage's "latest release" badge says ${badge}: set it to ${badge}`);
  return out;
}
// Shipped files allowed to import() a left-out file: code that runs only on a loopback host. shell/demo.js (?demo=1
// on 127.0.0.1 / localhost) answers from the screens' test fixtures; served from the dist it never runs (a deployed
// host is not loopback), so its fixtures are not needed there. A static import from these files still fails.
export const LOCAL_ONLY = Object.freeze(['app/shell/demo.js']);
// The dist copy says it is one: app/shell/dist.js is `DIST = false` in site/ and is written `DIST = true` in the output,
// so the demo stays off there (?demo=1 is the plain app) instead of asking for fixtures that are not served.
export const DIST_FLAG = 'app/shell/dist.js';
const DIST_FALSE = /^export const DIST = false;$/m;
export const DIST_TRUE = '// written by scripts/site-dist.mjs: this is the dist copy (shell/demo.js stays off)\nexport const DIST = true;\n';

/** Why `rel` (posix, relative to site/) is left out, or null when it ships. */
export function excludedBy(rel) {
  const r = String(rel).replace(/\\/g, '/').replace(/^\.?\//, '');
  const parts = r.split('/');
  const base = parts.at(-1);
  if (parts[0] === 'app') {
    const dirs = parts.slice(1, -1);
    if (dirs.includes('test')) return 'app/**/test/';
    if (dirs.includes('dev')) return 'app/**/dev/';
    if (/^dev\.(?:html|js|mjs|css)$/.test(base)) return 'app/**/dev.{html,js,css}';
    // a package.json under app/ only tells Node (the tests) that the .js files are modules; the browser never reads it
    if (base === 'package.json') return 'app/**/package.json';
  }
  if (/\.(?:test|smoke|browser)\.mjs$/.test(base)) return '*.test/.smoke/.browser.mjs';
  if (/\.fixture\./.test(base)) return '*.fixture.*';
  if (BUILD_ONLY.includes(r)) return 'build-only';
  if (BUILD_ONLY_DIRS.some((d) => r.startsWith(d))) return 'build-only';
  return null;
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue; // nothing in site/ is a link; never follow one out of it
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(p, base, out); }
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

const strip = (s) => s.split(/[?#]/)[0];
/** Every literal local reference in a file's text: [{ spec, line }]. */
export function referencesOf(rel, text) {
  const ext = path.posix.extname(rel);
  const refs = [];
  const add = (spec, index, kind) => { if (spec && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|mailto:)/i.test(spec)) refs.push({ spec: strip(spec), kind, line: text.slice(0, index).split('\n').length }); };
  // comments are stripped first in JS/CSS, so a path named in a comment is not a load
  const code = /\.(?:m?js|css)$/.test(ext) ? text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length)) : text;
  if (/\.m?js$/.test(ext)) {
    for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'"`;]*?\sfrom\s*)?(['"])([^'"\n]+)\1/g)) add(m[2], m.index, 'static');
    for (const m of code.matchAll(/\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g)) add(m[2], m.index, 'dynamic');
    for (const m of code.matchAll(/\bnew\s+URL\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)/g)) add(m[2], m.index, 'url');
  } else if (ext === '.html' || ext === '.htm') {
    for (const m of code.matchAll(/\b(?:src|href)\s*=\s*(['"])([^'"]+)\1/gi)) add(m[2], m.index, 'html');
  } else if (ext === '.css') {
    for (const m of code.matchAll(/@import\s+(?:url\(\s*)?(['"])([^'"]+)\1/g)) add(m[2], m.index, 'css');
    for (const m of code.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) add(m[2], m.index, 'css');
  }
  return refs;
}

/** site-relative path a reference from `rel` points at, or null when it leaves the site or is not a path. */
export function resolveRef(rel, spec) {
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null; // bare specifiers: none in site/, never a file here
  const p = spec.startsWith('/') ? path.posix.normalize(spec.slice(1)) : path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
  if (p.startsWith('..')) return null;
  return p.replace(/\/$/, '/index.html');
}

/** The plan for a site folder: { ship, left: [{ rel, why }], problems: [string] }. */
export function plan(siteDir) {
  const all = walk(siteDir);
  const ship = [], left = [], problems = [], localOnly = [];
  for (const rel of all) { const why = excludedBy(rel); if (why) left.push({ rel, why }); else ship.push(rel); }
  for (const rel of ship) {
    if (!/\.(?:m?js|html?|css)$/.test(rel)) continue;
    let text;
    try { text = fs.readFileSync(path.join(siteDir, rel), 'utf8'); } catch { continue; }
    for (const { spec, line, kind } of referencesOf(rel, text)) {
      const to = resolveRef(rel, spec);
      if (!to) continue;
      const why = excludedBy(to);
      if (why && kind === 'dynamic' && LOCAL_ONLY.includes(rel)) { localOnly.push(`${rel}:${line} ${spec}`); continue; }
      if (why) problems.push(`${rel}:${line} loads ${spec}, which is left out of the dist (${why})`);
    }
  }
  for (const d of KEEP_DIRS) {
    const has = all.some((r) => r.startsWith(d));
    if (has && !ship.some((r) => r.startsWith(d))) problems.push(`${d} must ship (kept on purpose) but nothing in it would`);
  }
  for (const rel of ship) if (excludedBy(rel)) problems.push(`${rel} would ship but matches ${excludedBy(rel)}`);
  problems.push(...releaseProblems(siteDir, ship));
  // the demo's fixtures are left out, so the dist must turn the demo off (only where the demo exists)
  if (ship.includes(LOCAL_ONLY[0])) {
    let flag = null;
    try { flag = fs.readFileSync(path.join(siteDir, DIST_FLAG), 'utf8'); } catch { /* missing */ }
    if (flag == null || !DIST_FALSE.test(flag)) problems.push(`${DIST_FLAG} must exist with \`export const DIST = false;\` (the dist copy gets DIST = true)`);
  }
  return { ship, left, problems, localOnly };
}

/** Copies the plan into `outDir` (emptied first; only a folder this script made, or a new one). -> problems found after. */
export function writeDist(siteDir, outDir, p) {
  if (fs.existsSync(outDir)) {
    const entries = fs.readdirSync(outDir);
    if (entries.length && !entries.includes(MARKER)) throw new Error(`${outDir} exists and was not made by site-dist (no ${MARKER}): refusing to empty it`);
    // its contents, not the folder: the folder may be a container's bind mount
    for (const e of entries) fs.rmSync(path.join(outDir, e), { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const rel of p.ship) {
    const to = path.join(outDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (rel === DIST_FLAG) fs.writeFileSync(to, DIST_TRUE);
    else fs.copyFileSync(path.join(siteDir, ...rel.split('/')), to);
  }
  fs.writeFileSync(path.join(outDir, MARKER), 'made by scripts/site-dist.mjs; safe to delete\n');
  const after = [];
  for (const rel of walk(outDir)) if (rel !== MARKER && excludedBy(rel)) after.push(`${rel} is in the output but matches ${excludedBy(rel)}`);
  if (p.ship.includes(DIST_FLAG) && fs.readFileSync(path.join(outDir, ...DIST_FLAG.split('/')), 'utf8') !== DIST_TRUE) after.push(`${DIST_FLAG} in the output does not say DIST = true`);
  for (const d of KEEP_DIRS) if (p.ship.some((r) => r.startsWith(d)) && !fs.existsSync(path.join(outDir, ...d.split('/')))) after.push(`${d} is missing from the output`);
  return after;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
  const check = argv.includes('--check');
  const siteDir = path.resolve(opt('--site', path.join(repo, 'site')));
  const outDir = path.resolve(opt('--out', path.join(repo, 'dist', 'site')));
  if (!fs.existsSync(siteDir)) { console.error(`no site folder at ${siteDir}`); process.exit(2); }
  const p = plan(siteDir);
  const byWhy = {};
  for (const x of p.left) byWhy[x.why] = (byWhy[x.why] || 0) + 1;
  let problems = [...p.problems];
  if (!check && !problems.length) problems = problems.concat(writeDist(siteDir, outDir, p));
  for (const x of problems) console.log(`✕ ${x}`);
  console.log(`site-dist${check ? ' --check' : ''}: ${p.ship.length} files ship, ${p.left.length} left out (${Object.entries(byWhy).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`);
  if (p.localOnly.length) console.log(`(loopback-only imports left out, allowed: ${p.localOnly.length} in ${[...new Set(p.localOnly.map((x) => x.split(':')[0]))].join(', ')})`);
  if (!check && !problems.length) console.log(`written to ${outDir}`);
  process.exit(problems.length ? 1 : 0);
}
