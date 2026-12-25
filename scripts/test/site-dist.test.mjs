// Offline tests of scripts/site-dist.mjs (the served copy of site/ without the Mini App's tests, dev pages and build
// inputs): the exclusion rules, the import scan, the failures it must raise, the copy, and the real site/ passing.
// Run: node --test scripts/test/site-dist.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { excludedBy, referencesOf, resolveRef, plan, writeDist, DIST_TRUE } from '../site-dist.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const made = [];
const scratch = () => { const d = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'site-dist-')); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const site = (files) => {
  const d = scratch();
  for (const [rel, text] of Object.entries(files)) { const p = path.join(d, 'site', ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  return { root: d, dir: path.join(d, 'site') };
};

test('rules: tests, dev folders and pages, test/smoke/browser files, fixtures and build inputs are left out', () => {
  for (const rel of ['app/core/test/a.mjs', 'app/screens/island/test/dev.html', 'app/core/sound/dev/index.html', 'app/dev/index.html',
    'app/screens/daily/dev.html', 'app/screens/check/dev.js', 'x/y.test.mjs', 'app/z.smoke.mjs', 'app/core/q.browser.mjs', 'app/a.fixture.json',
    'app/engine/build.mjs', 'app/engine/stubs/otel.js', 'app/screens/verify/build.mjs', 'app/screens/verify/stubs/verified.js', 'app/engine/package.json', 'app/screens/lab/package.json']) assert.ok(excludedBy(rel), rel);
  for (const rel of ['index.html', 'app/main.js', 'app/engine/leeway-engine.js', 'app/screens/verify/ledger-tools.js', 'app/core/sound/index.js',
    'app/screens/allowances/wallet/index.html', 'app/screens/allowances/wallet/wallet.js', 'docs/img/npm-test.jpg', 'developers.html', 'devs.css', 'bounties/demo/latest.json']) assert.equal(excludedBy(rel), null, rel);
});

test('scan: static and dynamic imports, export-from, new URL, HTML src/href, CSS @import/url; comments and remote URLs ignored', () => {
  const js = "import a from './a.js';\nimport { b } from \"../b.js\";\nexport * from './c.js';\nconst d = import('./d.js');\nconst e = new URL('./e.css', import.meta.url);\n// import x from './in-comment.js';\n/* import('./also-comment.js') */\nimport 'https://cdn.example/x.js';\n";
  assert.deepEqual(referencesOf('app/m.js', js).map((r) => `${r.kind}:${r.spec}`), ['static:./a.js', 'static:../b.js', 'static:./c.js', 'dynamic:./d.js', 'url:./e.css']);
  assert.deepEqual(referencesOf('app/i.html', '<script src="./main.js?v=1"></script><link href="/app/app.css"><a href="https://t.me/x">').map((r) => r.spec), ['./main.js', '/app/app.css']);
  assert.deepEqual(referencesOf('app/s.css', "@import './t.css';\n.a{background:url(img/a.png)}\n.b{background:url('data:image/png;base64,AA')}").map((r) => r.spec), ['./t.css', 'img/a.png']);
  assert.equal(resolveRef('app/screens/x/index.js', '../../core/test/f.js'), 'app/core/test/f.js');
  assert.equal(resolveRef('app/index.html', '/app/'), 'app/index.html');
  assert.equal(resolveRef('app/a.js', '../../outside.js'), null);
});

test('fails: a shipped file that imports, loads or links a left-out file', () => {
  const s = site({
    'app/main.js': "import { x } from './core/sound/dev/dev.js';\nexport const y = () => import('./screens/island/test/dev.js');\n",
    'app/index.html': '<script type="module" src="./screens/daily/dev.html"></script>',
    'app/core/sound/dev/dev.js': 'export const x = 1;', 'app/screens/island/test/dev.js': '', 'app/screens/daily/dev.html': '',
  });
  const p = plan(s.dir);
  assert.equal(p.problems.length, 3, p.problems.join('\n'));
  assert.ok(p.problems.some((x) => /main\.js:1 loads .*sound\/dev\/dev\.js/.test(x)));
  assert.ok(p.problems.some((x) => /main\.js:2 loads .*island\/test\/dev\.js/.test(x)));
  assert.ok(p.problems.some((x) => /index\.html:1 loads .*daily\/dev\.html/.test(x)));
});

const FLAG = { 'app/shell/dist.js': 'export const DIST = false;\n' };
test('loopback-only: shell/demo.js may import() test fixtures, but not import them statically', () => {
  const ok = plan(site({ ...FLAG, 'app/shell/demo.js': "export const f = () => import('../screens/crew/test/fixtures.js');", 'app/screens/crew/test/fixtures.js': '' }).dir);
  assert.equal(ok.problems.length, 0); assert.equal(ok.localOnly.length, 1);
  const bad = plan(site({ ...FLAG, 'app/shell/demo.js': "import { s } from '../screens/crew/test/fixtures.js';", 'app/screens/crew/test/fixtures.js': '' }).dir);
  assert.equal(bad.problems.length, 1);
});

test('the dist turns the demo off: shell/dist.js must say DIST = false in site/ and says DIST = true in the output', () => {
  const none = plan(site({ 'app/shell/demo.js': '' }).dir);
  assert.ok(none.problems.some((x) => /shell\/dist\.js must exist/.test(x)));
  const s = site({ ...FLAG, 'app/shell/demo.js': "import { DIST } from './dist.js';" });
  const p = plan(s.dir);
  assert.deepEqual(p.problems, []);
  const out = path.join(s.root, 'dist');
  assert.deepEqual(writeDist(s.dir, out, p), []);
  assert.equal(fs.readFileSync(path.join(out, 'app', 'shell', 'dist.js'), 'utf8'), DIST_TRUE);
  assert.equal(fs.readFileSync(path.join(s.dir, 'app', 'shell', 'dist.js'), 'utf8'), FLAG['app/shell/dist.js'], 'site/ is never changed');
});

test('copy: the output has every shipped file, none left out, the wallet page; a folder it did not make is never emptied', () => {
  const s = site({ 'index.html': 'home', 'app/main.js': "import './ds/ui.js';", 'app/ds/ui.js': '', 'app/core/test/t.mjs': '', 'app/screens/allowances/wallet/index.html': 'w', 'app/engine/build.mjs': '' });
  const out = path.join(s.root, 'dist');
  const p = plan(s.dir);
  assert.deepEqual(writeDist(s.dir, out, p), []);
  assert.ok(fs.existsSync(path.join(out, 'app', 'screens', 'allowances', 'wallet', 'index.html')));
  assert.ok(!fs.existsSync(path.join(out, 'app', 'core', 'test')) && !fs.existsSync(path.join(out, 'app', 'engine', 'build.mjs')));
  assert.equal(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), 'home');
  assert.deepEqual(writeDist(s.dir, out, p), [], 'a second run replaces its own output');
  const other = path.join(s.root, 'mine'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'keep.txt'), 'x');
  assert.throws(() => writeDist(s.dir, other, p), /not made by site-dist/);
  assert.ok(fs.existsSync(path.join(other, 'keep.txt')));
});

test('the real site/: nothing left out is loaded by a shipped file, and the Mini App entry ships', () => {
  const p = plan(path.join(ROOT, 'site'));
  assert.deepEqual(p.problems, []);
  for (const rel of ['app/index.html', 'app/main.js', 'app/core/sound/index.js', 'app/screens/index.js']) assert.ok(p.ship.includes(rel), rel);
  assert.ok(!p.ship.some((r) => /\/(?:test|dev)\//.test(r)));
});

// review 18ba F11: the Mini App reads the latest release from app/release.json, not the 166 KB homepage
const BADGE = (v) => `<p><b>v${v}</b> <span>on npm · <a href="https://www.npmjs.com/package/leeway-mcp">latest release</a></span></p>`;
const READS = { 'app/core/data.js': "getRelease: (o) => load('release', site('app/release.json'), 'json')\n" };
test('release file: app/release.json equal to the homepage badge passes', () => {
  const p = plan(site({ ...FLAG, ...READS, 'index.html': BADGE('1.9.0'), 'app/release.json': '{"version":"1.9.0"}\n' }).dir);
  assert.deepEqual(p.problems, []);
  assert.ok(p.ship.includes('app/release.json'));
});
test('release file: a version other than the homepage badge fails', () => {
  const p = plan(site({ ...FLAG, ...READS, 'index.html': BADGE('1.10.0'), 'app/release.json': '{"version":"1.9.0"}\n' }).dir);
  assert.equal(p.problems.length, 1, p.problems.join('\n'));
  assert.match(p.problems[0], /release\.json says 1\.9\.0 .* badge says 1\.10\.0/);
});
test('release file: missing while data.js reads it, or malformed, fails', () => {
  const miss = plan(site({ ...FLAG, ...READS, 'index.html': BADGE('1.9.0') }).dir);
  assert.equal(miss.problems.length, 1, miss.problems.join('\n'));
  assert.match(miss.problems[0], /release\.json is missing/);
  for (const bad of ['{"version":"v1.9"}', 'not json', '[]']) {
    const p = plan(site({ ...FLAG, ...READS, 'index.html': BADGE('1.9.0'), 'app/release.json': bad }).dir);
    assert.equal(p.problems.length, 1, bad);
    assert.match(p.problems[0], /must be \{"version": "x\.y\.z"\}/);
  }
});
test('release file: the real site/ ships app/release.json equal to the homepage badge', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'site', 'app', 'release.json'), 'utf8'));
  const badge = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8').match(/<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*latest release/i)?.[1];
  assert.equal(doc.version, badge);
});
