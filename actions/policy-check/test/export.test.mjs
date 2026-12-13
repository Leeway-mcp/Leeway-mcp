// Tests of scripts/export-action-repo.mjs (TASKS 1.5): the standalone repository it writes for GitHub Marketplace has
// action.yml at the root, README, LICENSE, src/ and test/, and nothing else (no workflow, no other YAML); the action's
// own node --test suite passes inside that layout, against an engine found the way the standalone repository finds it
// (here: this checkout's server/ through POLICY_CHECK_ENGINE, there: node_modules/leeway-mcp); the leeway-version
// default is an exact version, the same in action.yml, src/leeway.mjs and the exported package.json; and the export
// refuses what it should. This file is not exported (it tests the monorepo's script).
//   node --test actions/policy-check/test/export.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportActionRepo, inputDefault, rewriteReadme, listFiles, previousExport } from '../../../scripts/export-action-repo.mjs';
import { DEFAULT_LEEWAY_VERSION } from '../src/leeway.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const actionDir = path.resolve(here, '..');
const repoRoot = path.resolve(actionDir, '..', '..');
const script = path.join(repoRoot, 'scripts', 'export-action-repo.mjs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-action-export-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const SUITE = ['test/action.test.mjs', 'test/diff-soundness.test.mjs', 'test/diff.test.mjs'];

const out = path.join(scratch, 'policy-check-action');
const result = exportActionRepo({ outDir: out });
const files = listFiles(out);

// an environment for the suite run inside the export: scratch HOME and temp, none of the runner's LEEWAY_* or the
// parent test runner's NODE_TEST_CONTEXT (with it, the child would report to this runner instead of running on its own)
function childEnv(extra = {}) {
  const home = path.join(scratch, 'home');
  const tmp = path.join(scratch, 'tmp');
  for (const d of [home, tmp]) fs.mkdirSync(d, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LEEWAY_|NODE_TEST_CONTEXT$|POLICY_CHECK_ENGINE$|GITHUB_|INPUT_)/i.test(k)));
  return { ...env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp, LEEWAY_CONFIG: 'none', ...extra };
}

test('layout: action.yml at the root, README, LICENSE, package.json, EXPORT.json, src/ and test/ only', () => {
  const top = [...new Set(files.map((f) => f.split('/')[0]))].sort();
  assert.deepEqual(top, ['.gitignore', 'EXPORT.json', 'LICENSE', 'README.md', 'action.yml', 'engine', 'package-lock.json', 'package.json', 'src', 'test']);
  assert.deepEqual(files.filter((f) => f.startsWith('engine/')), ['engine/package-lock.json', 'engine/package.json']);
  assert.equal(fs.readFileSync(path.join(out, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.ok(files.includes('action.yml') && files.includes('src/main.mjs') && files.includes('test/engine.mjs') && files.includes('test/fixtures/loosen/base.json'));
  assert.deepEqual(result.files, [...files].sort());
});

test('no workflow and no YAML besides action.yml; the monorepo-only export test stays behind', () => {
  assert.ok(!fs.existsSync(path.join(out, '.github')), 'no .github folder');
  assert.deepEqual(files.filter((f) => /\.ya?ml$/i.test(f)), ['action.yml']);
  assert.ok(!files.some((f) => /(^|\/)\.github\/|workflows?\//i.test(f)));
  assert.ok(!files.includes('test/export.test.mjs'));
  assert.deepEqual(files.filter((f) => f.split('/').some((p) => p.startsWith('.'))), ['.gitignore'], 'no dotfile but .gitignore');
});

test('action.yml and the source files are copied byte for byte; LICENSE is the MIT text of the monorepo', () => {
  for (const f of files.filter((x) => x === 'action.yml' || x.startsWith('src/') || x.startsWith('test/') || x.startsWith('engine/'))) {
    assert.equal(sha(path.join(out, f)), sha(path.join(actionDir, f)), f);
  }
  assert.equal(fs.readFileSync(path.join(out, 'LICENSE'), 'utf8'), fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8'));
  assert.match(fs.readFileSync(path.join(out, 'LICENSE'), 'utf8'), /^MIT License/);
});

test('EXPORT.json names the source and the sha256 of every other file', () => {
  const m = JSON.parse(fs.readFileSync(path.join(out, 'EXPORT.json'), 'utf8'));
  assert.equal(m.from, 'Leeway-mcp/Leeway-mcp');
  assert.equal(m.path, 'actions/policy-check');
  assert.match(String(m.commit), /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(m.files).sort(), files.filter((f) => f !== 'EXPORT.json').sort());
  for (const [f, h] of Object.entries(m.files)) assert.equal(h, sha(path.join(out, f)), f);
});

test('README: no monorepo-relative path left, uses the standalone repository', () => {
  const md = fs.readFileSync(path.join(out, 'README.md'), 'utf8');
  assert.doesNotMatch(md, /\]\(\.\.\//, 'no relative link out of the repository');
  assert.doesNotMatch(md, /actions\/policy-check\//, 'no monorepo path to the action files');
  assert.doesNotMatch(md, /uses: Leeway-mcp\/Leeway-mcp\//);
  assert.match(md, /uses: Leeway-mcp\/policy-check-action@v1\.0\.0/);
  assert.match(md, /https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/docs\/POLICY\.md#why-the-file-can-only-restrict/);
  assert.match(md, /^# Leeway policy check \(GitHub Action\)\r?\n\r?\n> Standalone copy of/);
  assert.match(md, /node src\/anonymise\.mjs/);
});

test('leeway-version defaults to an exact version, the same in action.yml, src/leeway.mjs and package.json', () => {
  const yml = fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8');
  const def = inputDefault(yml, 'leeway-version');
  assert.match(def, /^\d+\.\d+\.\d+$/, 'exact X.Y.Z, never latest or next');
  assert.equal(def, DEFAULT_LEEWAY_VERSION);
  assert.equal(result.leewayVersion, def);
  const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.devDependencies, { 'leeway-mcp': def });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.private, true);
  assert.equal(pkg.scripts.test, `node --test ${SUITE.join(' ')}`);
  const server = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server', 'package.json'), 'utf8')).version;
  const n = (v) => v.split('.').map(Number);
  const [a, b] = [n(def), n(server)];
  assert.ok(a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] <= b[2]))), `default ${def} is not newer than this checkout's leeway-mcp ${server}`);
});

test('package-lock.json: the locked engine as dev dependencies, so `npm ci` installs exactly that tree; engine/ is in sync with the server lockfile', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(out, 'package-lock.json'), 'utf8'));
  const engine = JSON.parse(fs.readFileSync(path.join(actionDir, 'engine', 'package-lock.json'), 'utf8'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, pkg.name);
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
  assert.equal(lock.packages['node_modules/leeway-mcp'].version, DEFAULT_LEEWAY_VERSION);
  const keys = Object.keys(engine.packages).filter(Boolean);
  assert.deepEqual(Object.keys(lock.packages).filter(Boolean), keys);
  for (const k of keys) assert.deepEqual(lock.packages[k], { ...engine.packages[k], dev: true }, k);
  assert.ok(keys.filter((k) => k !== 'node_modules/leeway-mcp').every((k) => /^sha512-/.test(engine.packages[k].integrity)));
  const r = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'action-engine-lock.mjs'), '--check'], { encoding: 'utf8', env: childEnv() });
  assert.equal(r.status, 0, r.stderr);
});

test('inside the exported layout, without an engine, the suite stops with a clear message (it never tests the monorepo by accident)', () => {
  const r = spawnSync(process.execPath, ['--test', 'test/diff.test.mjs'], { cwd: out, env: childEnv(), encoding: 'utf8', timeout: 120000 });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}\n${r.stderr}`, /no leeway-mcp engine found/);
});

test('the action\'s node --test suite passes inside the exported layout', { timeout: 15 * 60 * 1000 }, () => {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...SUITE], { cwd: out, env: childEnv({ POLICY_CHECK_ENGINE: path.join(repoRoot, 'server') }), encoding: 'utf8', timeout: 14 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const tail = `${r.stdout}\n${r.stderr}`.slice(-3000);
  assert.equal(r.status, 0, tail);
  const pass = Number(r.stdout.match(/^ℹ pass (\d+)$/m)?.[1] ?? 0);
  assert.equal(Number(r.stdout.match(/^ℹ fail (\d+)$/m)?.[1] ?? -1), 0, tail);
  assert.ok(pass >= 30, `only ${pass} tests passed`);
});

test('refusals: a non-empty folder, --force on a folder that is not an export, the action folder itself', () => {
  const busy = path.join(scratch, 'busy');
  fs.mkdirSync(busy);
  fs.writeFileSync(path.join(busy, 'keep.txt'), 'mine');
  assert.throws(() => exportActionRepo({ outDir: busy }), /not empty/);
  assert.throws(() => exportActionRepo({ outDir: busy, force: true }), /no EXPORT\.json/);
  assert.equal(fs.readFileSync(path.join(busy, 'keep.txt'), 'utf8'), 'mine', 'nothing deleted');
  assert.throws(() => exportActionRepo({ outDir: path.join(actionDir, 'out') }), /inside the action folder/);
  assert.throws(() => exportActionRepo({ outDir: path.join(scratch, 'x'), repo: 'not a repo' }), /bad repository/);
  assert.throws(() => exportActionRepo({ outDir: path.join(scratch, 'x'), ref: 'main' }), /bad ref/);
});

test('--force replaces a previous export of this action: only the files its EXPORT.json lists; .git and node_modules kept', () => {
  const again = path.join(scratch, 'again');
  exportActionRepo({ outDir: again });
  fs.mkdirSync(path.join(again, '.git'));
  fs.writeFileSync(path.join(again, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(again, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(again, 'node_modules', 'x', 'index.js'), '1');
  fs.writeFileSync(path.join(again, 'src', 'main.mjs'), '// edited in the clone\n');
  fs.rmSync(path.join(again, 'test', 'fixtures', 'tighten'), { recursive: true });
  exportActionRepo({ outDir: again, force: true });
  assert.equal(sha(path.join(again, 'src', 'main.mjs')), sha(path.join(actionDir, 'src', 'main.mjs')), 'a listed file is replaced');
  assert.ok(fs.existsSync(path.join(again, 'test', 'fixtures', 'tighten', 'base.json')), 'a missing listed file is written again');
  assert.equal(fs.readFileSync(path.join(again, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  assert.equal(fs.readFileSync(path.join(again, 'node_modules', 'x', 'index.js'), 'utf8'), '1');
});

test('--force refuses, deleting nothing: a foreign EXPORT.json, a file the export did not write, a manifest with odd paths', () => {
  // any folder that merely holds a file named EXPORT.json (the red team's case: a bank export next to tax files)
  const docs = path.join(scratch, 'docs-like');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'EXPORT.json'), '{"unrelated":"bank export"}');
  fs.writeFileSync(path.join(docs, 'taxes-2026.xlsx'), 'data');
  assert.throws(() => exportActionRepo({ outDir: docs, force: true }), /is not an export of Leeway-mcp\/Leeway-mcp actions\/policy-check/);
  assert.deepEqual(fs.readdirSync(docs).sort(), ['EXPORT.json', 'taxes-2026.xlsx']);
  // a real previous export, plus a file of the user's
  const mixed = path.join(scratch, 'mixed');
  exportActionRepo({ outDir: mixed });
  fs.writeFileSync(path.join(mixed, 'notes.md'), 'mine');
  fs.writeFileSync(path.join(mixed, 'src', 'extra.mjs'), 'mine');
  const before = listFiles(mixed);
  assert.throws(() => exportActionRepo({ outDir: mixed, force: true }), /holds files the previous export did not write \(notes\.md, src\/extra\.mjs\)/);
  assert.deepEqual(listFiles(mixed), before, 'nothing deleted');
  // a manifest of this action that lists a path outside the export
  const odd = path.join(scratch, 'odd');
  exportActionRepo({ outDir: odd });
  const m = JSON.parse(fs.readFileSync(path.join(odd, 'EXPORT.json'), 'utf8'));
  m.files['../outside.txt'] = '0'.repeat(64);
  fs.writeFileSync(path.join(odd, 'EXPORT.json'), JSON.stringify(m));
  assert.throws(() => exportActionRepo({ outDir: odd, force: true }), /lists paths an export never writes/);
  assert.ok(fs.existsSync(path.join(odd, 'action.yml')));
  // another action's export
  m.path = 'actions/other';
  delete m.files['../outside.txt'];
  fs.writeFileSync(path.join(odd, 'EXPORT.json'), JSON.stringify(m));
  assert.throws(() => previousExport(odd, 'policy-check'), /is not an export of/);
  // the CLI, as the red team ran it
  const r = spawnSync(process.execPath, [script, docs, '--force'], { encoding: 'utf8', env: childEnv() });
  assert.equal(r.status, 1);
  assert.ok(fs.existsSync(path.join(docs, 'taxes-2026.xlsx')));
});

test('refusals in the source: `latest` as default, an unknown file (a workflow), a symlink', () => {
  const copy = (name) => {
    const dir = path.join(scratch, name, 'actions', 'policy-check');
    fs.cpSync(actionDir, dir, { recursive: true });
    return dir;
  };
  const lic = path.join(repoRoot, 'LICENSE');
  const a = copy('src-latest');
  fs.writeFileSync(path.join(a, 'action.yml'), fs.readFileSync(path.join(a, 'action.yml'), 'utf8').replace(/(  leeway-version:\n(?: {4}.*\n)*? {4}default: )"[^"]*"/, '$1latest'));
  assert.equal(inputDefault(fs.readFileSync(path.join(a, 'action.yml'), 'utf8'), 'leeway-version'), 'latest');
  assert.throws(() => exportActionRepo({ outDir: path.join(scratch, 'o1'), actionDir: a, licenseFile: lic }), /exact X\.Y\.Z/);
  const b = copy('src-workflow');
  fs.mkdirSync(path.join(b, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(b, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  assert.throws(() => exportActionRepo({ outDir: path.join(scratch, 'o2'), actionDir: b, licenseFile: lic }), /files the export does not know: \.github\/workflows\/ci\.yml/);
  const c = copy('src-link');
  let linked = true;
  try { fs.symlinkSync(path.join(repoRoot, 'LICENSE'), path.join(c, 'src', 'link.mjs')); } catch { linked = false; }
  if (linked) assert.throws(() => exportActionRepo({ outDir: path.join(scratch, 'o3'), actionDir: c, licenseFile: lic }), /symlink/);
  for (const o of ['o1', 'o2', 'o3']) assert.ok(!fs.existsSync(path.join(scratch, o)) || fs.readdirSync(path.join(scratch, o)).length === 0, `${o} stays empty`);
});

test('README rewrite: reference links, HTML links, angle brackets and quoted uses; absolute URLs kept; anything left over stops the export', () => {
  const md = '# T\n\nSee [a][ref] and <a href="../../docs/Y.md">y</a>, ![i](<../../site/i.png>).\n\n[ref]: ../../docs/Z.md#z\n\n```yaml\n- uses: "Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0"\n```\n\nAbsolute: https://github.com/Leeway-mcp/Leeway-mcp/tree/main/actions/policy-check/src\n';
  const t = rewriteReadme(md, { name: 'policy-check', repo: 'Leeway-mcp/policy-check-action', ref: 'v1' });
  assert.match(t, /^\[ref\]: https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/docs\/Z\.md#z$/m);
  assert.match(t, /href="https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/docs\/Y\.md"/);
  assert.match(t, /!\[i\]\(https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/site\/i\.png\)/);
  assert.match(t, /- uses: "Leeway-mcp\/policy-check-action@v1"/);
  assert.match(t, /tree\/main\/actions\/policy-check\/src/, 'an absolute URL keeps its path');
  assert.throws(() => rewriteReadme('# T\n\nSee [x](../other.md).\n', { name: 'policy-check', repo: 'Leeway-mcp/policy-check-action', ref: 'v1' }), /monorepo-relative link or path/);
  assert.throws(() => rewriteReadme('# T\n\n[r]: ../x.md\n', { name: 'policy-check', repo: 'Leeway-mcp/policy-check-action', ref: 'v1' }), /monorepo-relative/);
});

test('README rewrite on a sample, and the CLI without arguments', () => {
  const md = '# T\n\nSee [docs](../../docs/X.md#y).\n\n```yaml\n- uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0\n```\n\n`node actions/policy-check/src/main.mjs`\n';
  const t = rewriteReadme(md, { name: 'policy-check', repo: 'Leeway-mcp/policy-check-action', ref: 'v1' });
  assert.match(t, /\(https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/docs\/X\.md#y\)/);
  assert.match(t, /- uses: Leeway-mcp\/policy-check-action@v1\n/);
  assert.match(t, /`node src\/main\.mjs`/);
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: childEnv() });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: node scripts\/export-action-repo\.mjs <out-dir>/);
});
