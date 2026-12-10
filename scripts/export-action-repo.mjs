#!/usr/bin/env node
// Exports a GitHub Action of this monorepo into the layout of its own public repository, as GitHub Marketplace needs
// it: action.yml at the root (Marketplace lists only repositories with a root action.yml and no workflow files), then
// README.md, LICENSE, src/ and test/ (TASKS 1.5). The owner creates the repository and publishes; nothing here pushes.
//
//   node scripts/export-action-repo.mjs <out-dir> [--action policy-check] [--repo Leeway-mcp/policy-check-action]
//                                       [--ref v1.0.0] [--force]
//
// What lands in <out-dir>:
//   action.yml          byte for byte from actions/<name>/action.yml (refused unless leeway-version defaults to an
//                       exact X.Y.Z, and unless it reads nothing outside its own folder)
//   README.md           the action's README with monorepo paths rewritten: links into the monorepo become absolute
//                       github.com links, `uses: Leeway-mcp/Leeway-mcp/actions/<name>@...` becomes `uses: <repo>@<ref>`,
//                       and `node actions/<name>/...` becomes `node ...`
//   LICENSE             the monorepo's LICENSE (MIT)
//   src/, test/         the action's own files (test/export.test.mjs stays behind: it tests this script)
//   package.json        private, no dependencies; devDependency leeway-mcp at exactly the action's default version,
//                       for `npm ci --ignore-scripts && npm test` (the tests find the engine in node_modules)
//   EXPORT.json         where it came from: the monorepo commit, the action folder, and the sha256 of every file
//   .gitignore          node_modules/ (from `npm ci` for the tests)
// No .github folder, no workflow, no other YAML file. A symlink, or any file type other than a regular file, stops the
// export. <out-dir> must be empty or missing; --force replaces only a previous export (one with EXPORT.json).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MONOREPO = 'Leeway-mcp/Leeway-mcp';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXACT = /^\d+\.\d+\.\d+$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^v\d+(\.\d+){0,2}$|^[0-9a-f]{40}$/;
// the action's own files that are exported; everything else in the folder is refused (so nothing slips out unseen)
const ALLOWED = [/^action\.yml$/, /^README\.md$/, /^src\/[A-Za-z0-9._-]+\.mjs$/, /^test\/[A-Za-z0-9._-]+\.mjs$/, /^test\/fixtures\/[A-Za-z0-9._/-]+\.(json|jsonl|md|txt)$/];
const STAY_BEHIND = new Set(['test/export.test.mjs']);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const posix = (p) => p.split(path.sep).join('/');

/** Every file under `dir`, as POSIX paths relative to it; refuses anything that is not a regular file or folder. */
export function listFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const st = fs.lstatSync(path.join(dir, r));
      if (st.isSymbolicLink()) throw new Error(`refusing a symlink: ${r}`);
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) out.push(r);
      else throw new Error(`refusing a non-regular file: ${r}`);
    }
  };
  walk('');
  return out;
}

/** The `default:` of one input in action.yml (plain or quoted scalar), or null. */
export function inputDefault(actionYml, input) {
  const lines = actionYml.replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex((l) => l === `  ${input}:`);
  if (at < 0) return null;
  for (let k = at + 1; k < lines.length && /^ {4}|^\s*$/.test(lines[k]); k++) {
    const m = lines[k].match(/^ {4}default:\s*(.*?)\s*$/);
    if (m) return m[1].replace(/^"(.*)"$|^'(.*)'$/, (_, a, b) => a ?? b);
  }
  return null;
}

/** Checks action.yml for the standalone layout; returns its leeway-version default. */
export function checkActionYml(text) {
  const problems = [];
  const version = inputDefault(text, 'leeway-version');
  if (version !== null && !EXACT.test(version)) problems.push(`leeway-version defaults to ${JSON.stringify(version)}: export only with an exact X.Y.Z default`);
  if (/\.\.\//.test(text)) problems.push('action.yml refers to a path outside its folder (../)');
  if (/^\s+uses:\s*\.\//m.test(text)) problems.push('action.yml uses a local action (./...), which the standalone repository does not have');
  if (!/^runs:\s*$/m.test(text) || !/^name:\s*\S/m.test(text) || !/^description:\s*\S/m.test(text)) problems.push('action.yml needs name, description and runs (Marketplace)');
  if (problems.length) throw new Error(problems.join('; '));
  return version;
}

/** The action's README rewritten for its own repository. */
export function rewriteReadme(md, { name, repo, ref, branch = 'main' }) {
  const crlf = md.includes('\r\n');
  let t = md.replace(/\r\n/g, '\n');
  const web = (p) => `https://github.com/${MONOREPO}/blob/${branch}/${p}`;
  // relative links that leave the action folder: ../../docs/X.md#y → https://github.com/<monorepo>/blob/main/docs/X.md#y
  t = t.replace(/\]\((\.\.\/\.\.\/)([^)\s]+)\)/g, (_, _up, p) => `](${web(p)})`);
  t = t.replace(new RegExp(`uses: ${MONOREPO.replace('/', '\\/')}\\/actions\\/${name}@[^\\s]+`, 'g'), `uses: ${repo}@${ref}`);
  t = t.replace(new RegExp(`\\bactions\\/${name}\\/`, 'g'), '');
  const header = `> Standalone copy of [\`actions/${name}\`](https://github.com/${MONOREPO}/tree/${branch}/actions/${name}) from the Leeway monorepo, exported by \`scripts/export-action-repo.mjs\` (see \`EXPORT.json\`). Changes and issues go to [${MONOREPO}](https://github.com/${MONOREPO}).\n\n`;
  t = t.replace(/^(# [^\n]*\n\n)/, `$1${header}`);
  return crlf ? t.replace(/\n/g, '\r\n') : t;
}

function gitHead() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const dirty = spawnSync('git', ['status', '--porcelain', '--', 'actions', 'LICENSE', 'scripts'], { cwd: root, encoding: 'utf8' });
  return { commit: r.status === 0 ? r.stdout.trim() : null, dirty: dirty.status === 0 ? dirty.stdout.trim().length > 0 : null };
}

function prepareOut(outDir, force) {
  if (!fs.existsSync(outDir)) { fs.mkdirSync(outDir, { recursive: true }); return; }
  const st = fs.lstatSync(outDir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${outDir} is not a folder`);
  const entries = fs.readdirSync(outDir);
  if (!entries.length) return;
  if (!force) throw new Error(`${outDir} is not empty (use --force to replace a previous export)`);
  if (!fs.existsSync(path.join(outDir, 'EXPORT.json'))) throw new Error(`${outDir} is not empty and holds no EXPORT.json: --force only replaces a previous export`);
  // keep a .git folder, so an export can be re-run inside a clone of the action repository
  for (const e of entries) if (e !== '.git') fs.rmSync(path.join(outDir, e), { recursive: true, force: true });
}

/**
 * Exports actions/<name> to outDir. Options for tests: actionDir and licenseFile (defaults: this monorepo's).
 * Returns { files, leewayVersion }.
 */
export function exportActionRepo({ outDir, name = 'policy-check', repo = `Leeway-mcp/${name}-action`, ref = 'v1.0.0', force = false, actionDir, licenseFile } = {}) {
  if (!NAME_RE.test(name)) throw new Error(`bad action name ${JSON.stringify(name)}`);
  if (!REPO_RE.test(repo)) throw new Error(`bad repository ${JSON.stringify(repo)} (owner/name)`);
  if (!REF_RE.test(ref)) throw new Error(`bad ref ${JSON.stringify(ref)} (v1, v1.2.3 or a full commit SHA)`);
  const src = path.resolve(actionDir ?? path.join(root, 'actions', name));
  const license = path.resolve(licenseFile ?? path.join(root, 'LICENSE'));
  if (!outDir) throw new Error('no output folder');
  const out = path.resolve(outDir);
  const rel = path.relative(src, out);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) throw new Error('the output folder must not be inside the action folder');
  if (!fs.existsSync(path.join(src, 'action.yml'))) throw new Error(`${src} has no action.yml`);

  const files = listFiles(src);
  const stray = files.filter((f) => !STAY_BEHIND.has(f) && !ALLOWED.some((re) => re.test(f)));
  if (stray.length) throw new Error(`files the export does not know: ${stray.join(', ')} (add them to ALLOWED in scripts/export-action-repo.mjs on purpose)`);
  const actionYml = fs.readFileSync(path.join(src, 'action.yml'), 'utf8');
  const leewayVersion = checkActionYml(actionYml);
  const licenseText = fs.readFileSync(license, 'utf8');
  if (!/^MIT License/.test(licenseText)) throw new Error('LICENSE is not the MIT license text');

  prepareOut(out, force);
  const written = {};
  const put = (relPath, data) => {
    const dest = path.join(out, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    written[relPath] = sha256(Buffer.isBuffer(data) ? data : Buffer.from(data));
  };
  for (const f of files) {
    if (STAY_BEHIND.has(f)) continue;
    const buf = fs.readFileSync(path.join(src, ...f.split('/')));
    put(f, f === 'README.md' ? rewriteReadme(buf.toString('utf8'), { name, repo, ref }) : buf);
  }
  put('LICENSE', licenseText);
  put('.gitignore', 'node_modules/\n'); // `npm ci` for the tests must never end up in a commit
  const tests = files.filter((f) => /^test\/[^/]+\.test\.mjs$/.test(f) && !STAY_BEHIND.has(f)).map((f) => f);
  const pkg = {
    name: `${name}-action`,
    private: true,
    description: `${actionYml.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? name} (GitHub Action), exported from ${MONOREPO}`,
    license: 'MIT',
    repository: { type: 'git', url: `https://github.com/${repo}` },
    engines: { node: '>=18.17' },
    scripts: { test: `node --test ${tests.join(' ')}` },
    ...(leewayVersion ? { devDependencies: { 'leeway-mcp': leewayVersion } } : {}),
  };
  put('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  const head = gitHead();
  const manifest = { from: MONOREPO, path: `actions/${name}`, commit: head.commit, uncommittedChanges: head.dirty, repository: repo, ref, leewayVersion, files: { ...written } };
  put('EXPORT.json', `${JSON.stringify(manifest, null, 2)}\n`);
  return { files: Object.keys(written).sort(), leewayVersion };
}

function main(argv) {
  const opts = {};
  const pos = [];
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--action') opts.name = argv[++k];
    else if (a === '--repo') opts.repo = argv[++k];
    else if (a === '--ref') opts.ref = argv[++k];
    else if (a === '--force') opts.force = true;
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else pos.push(a);
  }
  if (pos.length !== 1) throw new Error('usage: node scripts/export-action-repo.mjs <out-dir> [--action policy-check] [--repo owner/name] [--ref v1.0.0] [--force]');
  const r = exportActionRepo({ ...opts, outDir: pos[0] });
  console.log(`exported ${r.files.length} files to ${path.resolve(pos[0])} (leeway-version default ${r.leewayVersion})`);
  for (const f of r.files) console.log(`  ${f}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`export-action-repo: ${e.message}`); process.exit(1); }
}
