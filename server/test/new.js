// `leeway-mcp new` (new.js, dispatched early by new-entry.js). Offline. Checks:
//   - template names: only the names this version ships; "..", absolute paths, Windows and UNC paths, other case,
//     prototype names and anything else refused before a path is built, and nothing is created
//   - the copy: every file, byte for byte (package.json: leeway-mcp pinned to the running version, the project named
//     after its folder; _gitignore -> .gitignore); a new folder or an empty one, never a non-empty one, a file, a missing
//     parent, a symlink / junction target, a target behind a symlink / junction, or Leeway's own state folder
//   - existing files are never overwritten (and every write is O_EXCL)
//   - a template holding a symlink, too many bytes, or no pinned leeway-mcp is refused before anything is written
//   - Windows and POSIX paths through the pure helpers (path.win32 / path.posix)
//   - no socket, DNS, HTTP or fetch, and no write outside the target: guarded in this process and in the CLI child
//   - nothing is written under the scratch HOME's .leeway-mcp (a broken config.env there does not stop `new`)
//   - the size budget of server/templates, and `templates` in package.json "files"
//   - the manifest: a template folder holding anything its manifest entry does not list (.env, node_modules, a lockfile,
//     state/, any other file) or a listed file that differs is refused before anything is written; prepack runs
//     scripts/check-templates.mjs, which passes on the shipped templates (tracked files only, no secret)
//   - the copy is built in a temporary folder next to the target and renamed into place: a folder swapped for a junction
//     during the copy stops it with nothing written outside and nothing left behind; a current folder reached through a
//     junction works; a project named after one of its own dependencies (leeway-mcp) is refused
//   - the secret scanner catches every known shape (hex keys with and without 0x, bot tokens, sk-/ghp_ keys, seed
//     phrases, passphrases, webhook URLs); the mainnet list comes from data.js; settings.ts is pinned by its SHA-256
// HOME, USERPROFILE, APPDATA, LOCALAPPDATA and the temp folders point into a scratch folder before new.js is imported.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, '..');
const INDEX = path.join(SERVER, 'src', 'index.js');
// realpathSync.native: the canonical long path. GitHub's Windows runners set TEMP to an 8.3 short name (C:\Users\RUNNER~1\...),
// which the JavaScript realpathSync keeps; `leeway-mcp new` resolves with realpathSync.native, so a short scratch path
// made the write guard read every write of `new` as outside demo/ (the nightly Windows failure since 2026-12-14).
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-new-')));
const isoHome = path.join(scratch, 'home');
for (const d of ['AppData/Local', 'AppData/Roaming', '../tmp']) fs.mkdirSync(path.join(isoHome, d), { recursive: true });
Object.assign(process.env, {
  HOME: isoHome, USERPROFILE: isoHome, APPDATA: path.join(isoHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(isoHome, 'AppData', 'Local'),
  TEMP: path.join(scratch, 'tmp'), TMP: path.join(scratch, 'tmp'), TMPDIR: path.join(scratch, 'tmp'), LEEWAY_CONFIG: 'none',
});
if (path.resolve(os.homedir()) !== path.resolve(isoHome)) { console.error(`refusing to run: os.homedir() is still ${os.homedir()}`); process.exit(1); }

const N = await import('../src/new.js');
const CT = await import('../scripts/check-templates.mjs');
const D = await import('../src/data.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version;

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
const tree = (dir) => { const out = []; const walk = (d, r) => { for (const n of fs.readdirSync(d).sort()) { const a = path.join(d, n), rel = r ? `${r}/${n}` : n; const st = fs.lstatSync(a); if (st.isDirectory() && !st.isSymbolicLink()) { out.push(`${rel}/`); walk(a, rel); } else out.push(rel); } }; if (fs.existsSync(dir)) walk(dir, ''); return out; };
const throwsWith = (fn, re) => { try { fn(); return null; } catch (e) { return re.test(e.message) ? e : null; } };
let links = true; // junctions and symlinks can be made here (Windows: junctions need no privilege)
const mkLink = (target, at) => { try { fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir'); return true; } catch (e) { links = false; console.log(`- cannot make a link here (${e.code}): link cases skipped`); return false; } };

/* ---------- fixture templates (the shipped ones are checked at the end and in test/template-*.js) ---------- */
const TPL = path.join(scratch, 'templates');
const PKG = { name: 'demo-app', private: true, type: 'module', dependencies: { 'leeway-mcp': N.VERSION_PLACEHOLDER, other: '1.2.3' } };
const files = { 'package.json': JSON.stringify(PKG, null, 2) + '\n', 'README.md': '# demo\n', _gitignore: 'node_modules/\n', 'src/index.mjs': 'console.log(1)\n', 'sub/deeper/file.txt': 'x'.repeat(1000) };
for (const [rel, data] of Object.entries(files)) write(path.join(TPL, 'demo-app', ...rel.split('/')), data);
write(path.join(TPL, 'no-pin', 'package.json'), JSON.stringify({ name: 'x', dependencies: { 'leeway-mcp': '^1.0.0' } }));
write(path.join(TPL, 'big', 'package.json'), JSON.stringify(PKG));
write(path.join(TPL, 'big', 'blob.bin'), Buffer.alloc(N.MAX_TEMPLATE_BYTES + 1));
write(path.join(TPL, 'linked', 'package.json'), JSON.stringify(PKG));
write(path.join(TPL, 'stray', 'package.json'), JSON.stringify(PKG));
write(path.join(TPL, 'stray', 'index.mjs'), 'export {};\n');
const MANIFEST = Object.fromEntries(['demo-app', 'no-pin', 'stray'].map((n) => [n, N.buildManifest(path.join(TPL, n))]));
const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
MANIFEST.big = { 'package.json': sha(path.join(TPL, 'big', 'package.json')), 'blob.bin': sha(path.join(TPL, 'big', 'blob.bin')) }; // above the size limit: buildManifest refuses it
MANIFEST.linked = { 'package.json': N.buildManifest(path.join(TPL, 'demo-app'))['package.json'] };
fs.writeFileSync(path.join(TPL, N.MANIFEST_FILE), JSON.stringify(MANIFEST));
const outsideSecret = path.join(scratch, 'outside');
write(path.join(outsideSecret, 'secret.txt'), 'not for copying');
const linkedOk = mkLink(outsideSecret, path.join(TPL, 'linked', 'escape'));
const REG = {
  'demo-app': { description: 'a demo', next: ['cd {dir}', 'npm install', 'npm start'], note: 'Testnet only.' },
  'no-pin': { description: 'x' }, big: { description: 'x' }, linked: { description: 'x' }, stray: { description: 'x' },
};
const work = path.join(scratch, 'work');
fs.mkdirSync(work);
const opts = (extra = {}) => ({ cwd: work, home: isoHome, templatesDir: TPL, templates: REG, version: VERSION, ...extra });

/* ---------- guards in this process: network refused, every write recorded ---------- */
const attempts = { net: [], write: [] };
const restore = [];
const netMod = await import('node:net'), tlsMod = await import('node:tls'), dnsMod = await import('node:dns'), httpMod = await import('node:http'), httpsMod = await import('node:https'), dgramMod = await import('node:dgram');
function guard() {
  const deny = (o, k) => { const orig = o[k]; restore.push(() => { o[k] = orig; }); o[k] = function guarded() { attempts.net.push(k); throw new Error(`new test guard: ${k}`); }; };
  for (const [o, ks] of [[netMod.default, ['connect', 'createConnection']], [netMod.default.Socket.prototype, ['connect']], [tlsMod.default, ['connect']], [dnsMod.default, ['lookup', 'resolve', 'resolve4', 'resolve6']], [dnsMod.default.promises, ['lookup', 'resolve']], [httpMod.default, ['request', 'get']], [httpsMod.default, ['request', 'get']], [dgramMod.default, ['createSocket']], [globalThis, ['fetch']]]) for (const k of ks) deny(o, k);
  const rec = (k, i = 0) => { const orig = fs[k]; restore.push(() => { fs[k] = orig; }); fs[k] = function recorded(...a) { attempts.write.push([k, String(a[i])]); return orig.apply(fs, a); }; };
  for (const k of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'symlinkSync', 'truncateSync', 'chmodSync', 'createWriteStream', 'cpSync']) rec(k);
  const openSync = fs.openSync; restore.push(() => { fs.openSync = openSync; });
  fs.openSync = function recordedOpen(p, flags = 'r', ...r) { if (!(typeof flags === 'string' && /^rs?$/.test(flags))) attempts.write.push(['openSync', String(p)]); return openSync.call(fs, p, flags, ...r); };
}
const unguard = () => { while (restore.length) restore.pop()(); };
// inside the target, or inside its temporary build folder next to it (.<name>.leeway-new-XXXXXX)
const inBuild = (root, p) => { const a = path.resolve(work, p); return path.dirname(a).toLowerCase() === path.dirname(root).toLowerCase() ? path.basename(a).startsWith(N.BUILD_PREFIX(path.basename(root))) : [...N.ancestors(a)].some((d) => path.dirname(d).toLowerCase() === path.dirname(root).toLowerCase() && path.basename(d).startsWith(N.BUILD_PREFIX(path.basename(root)))); };
const writesOutside = (root) => attempts.write.filter(([, p]) => !N.isInside(root, path.resolve(work, p)) && !inBuild(root, p));
const buildLeftovers = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /\.leeway-new-/.test(n)) : []);

/* ---------- 1. template names ---------- */
const BAD_NAMES = ['', '..', '.', '../demo-app', 'demo-app/..', 'demo-app/../big', '/etc', '/demo-app', 'C:\\demo-app', 'c:demo-app', '\\\\server\\share', '\\demo-app', 'demo-app\\', 'Demo-App', 'DEMO-APP', 'demo_app', 'demo-app ', ' demo-app', 'demo--app', '-demo', 'demo-', 'demo-app\u0000', 'demo-app%2f..', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'x402-agent', 'nope', 'a'.repeat(65)];
for (const bad of BAD_NAMES) {
  const p = N.templateNameProblem(bad, REG);
  check(`template name ${JSON.stringify(bad)} is refused`, typeof p === 'string' && p.length > 0, String(p));
}
check('template name "demo-app" is accepted', N.templateNameProblem('demo-app', REG) === null);
check('the shipped registry has no prototype names (__proto__ / constructor are not templates)', N.templateNameProblem('__proto__') !== null && N.templateNameProblem('constructor') !== null);
{
  const before = tree(work);
  let codes = [];
  for (const bad of ['..', '/etc', 'C:\\x', '../demo-app', 'nope']) { try { N.createProject(bad, 'out', opts()); codes.push('created'); } catch (e) { codes.push(e.exitCode); } }
  check('createProject refuses bad names with exit code 2 and creates nothing', codes.every((c) => c === 2) && JSON.stringify(tree(work)) === JSON.stringify(before), codes.join(','));
}

/* ---------- 2. the copy ---------- */
guard();
let res;
try { res = N.createProject('demo-app', 'My Demo', opts()); } catch (e) { res = e; }
unguard();
const target = path.join(work, 'My Demo');
check('demo-app copied into a new folder', !(res instanceof Error) && res.target === target, res?.message);
check('...every file, renamed where the package cannot carry the name (_gitignore -> .gitignore)', JSON.stringify(tree(target)) === JSON.stringify(['.gitignore', 'README.md', 'package.json', 'src/', 'src/index.mjs', 'sub/', 'sub/deeper/', 'sub/deeper/file.txt']), tree(target).join(' '));
check('...byte for byte (all but package.json)', ['README.md', 'src/index.mjs', 'sub/deeper/file.txt'].every((r) => fs.readFileSync(path.join(target, ...r.split('/')), 'utf8') === files[r]) && fs.readFileSync(path.join(target, '.gitignore'), 'utf8') === files._gitignore);
{
  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  check(`...package.json: leeway-mcp pinned to the running version exactly (${VERSION})`, pkg.dependencies['leeway-mcp'] === VERSION && pkg.dependencies.other === '1.2.3', JSON.stringify(pkg.dependencies));
  check('...package.json: the project named after its folder (npm rules)', pkg.name === 'my-demo', pkg.name);
}
check('...the result lists the files written', res.files?.length === 5 && res.version === VERSION);
check('no network call during the copy (socket, TLS, DNS, HTTP, UDP, fetch guarded)', attempts.net.length === 0, attempts.net.join(','));
check('every write of the copy is inside the new folder', attempts.write.length > 0 && writesOutside(target).length === 0, JSON.stringify(writesOutside(target)));
check('...nothing is written under the target\'s name before the finished copy is renamed into place', attempts.write.filter(([, p]) => N.isInside(target, path.resolve(work, p))).every(([k]) => k === 'chmodSync') && attempts.write.some(([k, p]) => k === 'renameSync' && inBuild(target, p)), JSON.stringify(attempts.write.filter(([, p]) => N.isInside(target, path.resolve(work, p)))));
check('...and no temporary build folder is left behind', buildLeftovers(work).length === 0, buildLeftovers(work).join(','));
check('every file is created exclusively (O_EXCL "wx" in new.js, nothing else writes)', /writeFileSync\(abs, data, \{ flag: 'wx'/.test(fs.readFileSync(path.join(SERVER, 'src', 'new.js'), 'utf8')) && (fs.readFileSync(path.join(SERVER, 'src', 'new.js'), 'utf8').match(/writeFileSync\(/g) ?? []).length === 1);
{
  attempts.write.length = 0;
  const empty = path.join(work, 'empty');
  fs.mkdirSync(empty);
  guard();
  let r2; try { r2 = N.createProject('demo-app', 'empty', opts()); } catch (e) { r2 = e; }
  unguard();
  check('an existing empty folder is used', !(r2 instanceof Error) && tree(empty).length === 8, r2?.message);
  check('...writes only inside it', writesOutside(empty).length === 0);
  const def = (() => { try { return N.createProject('demo-app', undefined, opts()); } catch (e) { return e; } })();
  check('no folder given: ./<template>', def.target === path.join(work, 'demo-app'), def.message);
  const dot = path.join(work, 'dot');
  fs.mkdirSync(dot);
  const r3 = (() => { try { return N.createProject('demo-app', '.', opts({ cwd: dot })); } catch (e) { return e; } })();
  check('"." when the current folder is empty', r3.target === dot && tree(dot).length === 8, r3.message);
}

/* ---------- 3. refusals: nothing overwritten, nothing written ---------- */
{
  const full = path.join(work, 'full');
  write(path.join(full, 'package.json'), 'MINE');
  const e = throwsWith(() => N.createProject('demo-app', 'full', opts()), /is not empty/);
  check('a non-empty folder is refused', Boolean(e) && e.exitCode === 1);
  check('...its file is untouched and nothing was added', fs.readFileSync(path.join(full, 'package.json'), 'utf8') === 'MINE' && JSON.stringify(tree(full)) === '["package.json"]');
  const hidden = path.join(work, 'hidden');
  write(path.join(hidden, '.git', 'HEAD'), 'ref');
  check('a folder holding only a dot-folder counts as non-empty', Boolean(throwsWith(() => N.createProject('demo-app', 'hidden', opts()), /is not empty/)) && JSON.stringify(tree(hidden)) === '[".git/",".git/HEAD"]');
  write(path.join(work, 'afile'), 'data');
  check('a target that is a file is refused (and stays as it was)', Boolean(throwsWith(() => N.createProject('demo-app', 'afile', opts()), /not a folder/)) && fs.readFileSync(path.join(work, 'afile'), 'utf8') === 'data');
  check('a missing parent is refused, nothing created', Boolean(throwsWith(() => N.createProject('demo-app', 'missing/parent/demo', opts()), /does not exist/)) && !fs.existsSync(path.join(work, 'missing')));
  const stateTarget = path.join(isoHome, '.leeway-mcp', 'proj');
  const e2 = (() => { try { N.createProject('demo-app', stateTarget, opts()); return null; } catch (x) { return x; } })();
  check('a folder inside ~/.leeway-mcp is refused (exit 2), and ~/.leeway-mcp is not created', e2?.exitCode === 2 && /state folder/.test(e2.message) && !fs.existsSync(path.join(isoHome, '.leeway-mcp')), e2?.message);
  check('...also ~/.leeway-mcp itself', /state folder/.test(throwsWith(() => N.createProject('demo-app', path.join(isoHome, '.leeway-mcp'), opts()), /./)?.message ?? ''));
}
{
  const before = tree(work);
  const np = throwsWith(() => N.createProject('no-pin', 'np', opts()), /does not depend on leeway-mcp/);
  check('a template without the leeway-mcp placeholder is refused before anything is written', Boolean(np) && JSON.stringify(tree(work)) === JSON.stringify(before));
  const big = throwsWith(() => N.createProject('big', 'bg', opts()), /larger than/);
  check('a template above the size limit is refused before anything is written', Boolean(big) && JSON.stringify(tree(work)) === JSON.stringify(before));
  if (linkedOk) {
    const ln = throwsWith(() => N.createProject('linked', 'ln', opts()), /symlink/);
    check('a template holding a symlink is refused before anything is written', Boolean(ln) && JSON.stringify(tree(work)) === JSON.stringify(before));
  }
  const missing = throwsWith(() => N.createProject('demo-app', 'mm', opts({ templatesDir: path.join(scratch, 'nowhere') })), /missing from this installation/);
  check('a template folder missing from the installation is refused', Boolean(missing) && !fs.existsSync(path.join(work, 'mm')));
  // untracked files left in an installation: refused before anything is written, whatever they are
  const strays = { '.env': 'OPENAI_API_KEY=x\n', 'node_modules/x/index.js': '1', 'package-lock.json': '{}', 'state/.leeway-mcp/agent-key.json': '{}', 'extra.txt': 'not listed', 'debug.log': 'x' };
  for (const [rel, data] of Object.entries(strays)) {
    const at = path.join(TPL, 'stray', ...rel.split('/'));
    write(at, data);
    const e = throwsWith(() => N.createProject('stray', 'st', opts()), /never belongs in a template|not in its manifest/);
    check(`a template holding an untracked ${rel} is refused before anything is written`, Boolean(e) && JSON.stringify(tree(work)) === JSON.stringify(before) && buildLeftovers(work).length === 0, e?.message);
    fs.rmSync(path.join(TPL, 'stray', rel.split('/')[0]), { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(TPL, 'stray', 'index.mjs'), 'export const changed = 1;\n');
  check('a template file that differs from its manifest (SHA-256) is refused', Boolean(throwsWith(() => N.createProject('stray', 'st', opts()), /differs from its manifest/)) && JSON.stringify(tree(work)) === JSON.stringify(before));
  fs.writeFileSync(path.join(TPL, 'stray', 'index.mjs'), 'export {};\n');
  fs.rmSync(path.join(TPL, 'stray', 'index.mjs'));
  check('a file listed in the manifest but missing is refused', Boolean(throwsWith(() => N.createProject('stray', 'st', opts()), /is missing index\.mjs/)) && JSON.stringify(tree(work)) === JSON.stringify(before));
  fs.writeFileSync(path.join(TPL, 'stray', 'index.mjs'), 'export {};\n');
  write(path.join(TPL, 'nomani', 'package.json'), JSON.stringify(PKG));
  const nm = throwsWith(() => N.createProject('nomani', 'st', opts({ templates: { ...REG, nomani: { description: 'x' } } })), /no entry in the template manifest/);
  check('a template with no manifest entry is refused', Boolean(nm) && JSON.stringify(tree(work)) === JSON.stringify(before));
  fs.rmSync(path.join(TPL, 'nomani'), { recursive: true, force: true });
  // a project named after one of its own dependencies: npm would refuse to install it (ENOSELF)
  for (const dep of ['leeway-mcp', 'other', 'Leeway-MCP']) {
    const e = (() => { try { N.createProject('demo-app', dep, opts()); return null; } catch (x) { return x; } })();
    check(`a folder named ${dep} (a dependency's name as the project name) is refused, exit 2, nothing created`, e?.exitCode === 2 && /own dependencies/.test(e.message) && !fs.existsSync(path.join(work, dep)), e?.message);
  }
}

/* ---------- 4. symlinks and junctions ---------- */
const elsewhere = path.join(scratch, 'elsewhere-empty');
fs.mkdirSync(elsewhere);
if (links) {
  const at = path.join(work, 'via-link');
  mkLink(elsewhere, at);
  const e = throwsWith(() => N.createProject('demo-app', 'via-link', opts()), /symlink or junction/);
  check('a target that is a symlink / junction (to an empty folder) is refused', Boolean(e), e?.message);
  check('...nothing written where it points', tree(elsewhere).length === 0);
  const e2 = throwsWith(() => N.createProject('demo-app', 'via-link/inner', opts()), /symlink or junction/);
  check('a target behind a symlink / junction (link/inner) is refused', Boolean(e2) && tree(elsewhere).length === 0, e2?.message);
  const abs = throwsWith(() => N.createProject('demo-app', path.join(at, 'deep'), opts({ cwd: scratch })), /symlink or junction/);
  check('...also given as an absolute path from another folder', Boolean(abs) && tree(elsewhere).length === 0);
  const dangling = path.join(work, 'dangling');
  if (mkLink(path.join(scratch, 'does-not-exist'), dangling)) {
    const e3 = throwsWith(() => N.createProject('demo-app', 'dangling', opts()), /symlink or junction/);
    check('a dangling symlink / junction as the target is refused, and its target is not created', Boolean(e3) && !fs.existsSync(path.join(scratch, 'does-not-exist')), e3?.message);
  }
  // the current folder reached through a link is allowed: the user is already there (process.cwd() is real)
  const r = (() => { try { return N.createProject('demo-app', 'ok', opts({ cwd: elsewhere })); } catch (x) { return x; } })();
  check('a folder inside the current one is fine (the current folder and its parents are not checked)', r.target === path.join(elsewhere, 'ok'), r.message);
  fs.rmSync(path.join(elsewhere, 'ok'), { recursive: true, force: true });
  // the current folder itself reached through a junction (cd into a junction): works, lands in the real folder
  const realCwd = path.join(scratch, 'real-cwd');
  fs.mkdirSync(realCwd);
  const viaCwd = path.join(scratch, 'cwd-link');
  if (mkLink(realCwd, viaCwd)) {
    const rj = (() => { try { return N.createProject('demo-app', 'proj', opts({ cwd: viaCwd })); } catch (x) { return x; } })();
    check('a current folder reached through a junction works (compared with its real location)', rj.target === path.join(viaCwd, 'proj') && tree(path.join(realCwd, 'proj')).length === 8, rj.message);
    check('...and leaves no temporary folder', buildLeftovers(realCwd).length === 0);
  }
  check('refused targets left no temporary build folder in the work folder', buildLeftovers(work).length === 0, buildLeftovers(work).join(','));
  // a folder swapped for a junction while the copy runs (the race the build folder closes): stopped, nothing written
  // through the junction, nothing left behind
  const outside2 = path.join(scratch, 'race-outside');
  fs.mkdirSync(outside2);
  const mk = fs.mkdirSync;
  fs.mkdirSync = function swapping(p, ...r) { const out = mk.call(fs, p, ...r); if (typeof p === 'string' && /leeway-new-.*[\\/]sub$/.test(p)) { fs.rmdirSync(p); fs.symlinkSync(outside2, p, process.platform === 'win32' ? 'junction' : 'dir'); } return out; };
  let raced;
  try { raced = N.createProject('demo-app', 'raced', opts()); } catch (x) { raced = x; } finally { fs.mkdirSync = mk; }
  check('a folder swapped for a junction during the copy stops it (no project, nothing written through the junction)', raced instanceof Error && /changed while copying/.test(raced.message) && !fs.existsSync(path.join(work, 'raced')) && tree(outside2).length === 0, raced?.message);
  check('...and its temporary build folder is removed (the junction itself, not what it points to)', buildLeftovers(work).length === 0 && fs.existsSync(outside2), buildLeftovers(work).join(','));
}

/* ---------- 5. Windows and POSIX paths (pure helpers) ---------- */
{
  const W = path.win32, P = path.posix;
  const rw = (dir, o = {}) => N.resolveTarget(dir, { cwd: 'C:\\Users\\me\\proj', home: 'C:\\Users\\me', P: W, ...o });
  const rp = (dir, o = {}) => N.resolveTarget(dir, { cwd: '/home/me/proj', home: '/home/me', P, ...o });
  check('win32: a relative folder resolves under the current one', rw('demo').target === 'C:\\Users\\me\\proj\\demo');
  check('win32: forward slashes work', rw('a/b').target === 'C:\\Users\\me\\proj\\a\\b');
  check('win32: an absolute drive path', rw('D:\\work\\demo').target === 'D:\\work\\demo');
  check('win32: a UNC path', rw('\\\\srv\\share\\demo').target === '\\\\srv\\share\\demo');
  check('win32: ~/.leeway-mcp is refused whatever the case', Boolean(rw('c:\\users\\ME\\.LEEWAY-MCP\\x').error) && Boolean(rw('..\\.leeway-mcp').error));
  check('posix: a relative folder resolves under the current one', rp('demo').target === '/home/me/proj/demo');
  check('posix: an absolute path', rp('/srv/demo').target === '/srv/demo');
  check('posix: ~/.leeway-mcp is refused, and other spellings are other folders', Boolean(rp('/home/me/.leeway-mcp/x').error) && Boolean(rp('../.leeway-mcp').error) && rp('/home/me/.Leeway-mcp').target === '/home/me/.Leeway-mcp');
  for (const bad of ['con', 'NUL', 'aux.txt', 'com1', 'lpt9.log', 'demo.', 'demo ', 'a:b', 'what?', 'x|y', 'a<b', '"q"', '`x`', '$HOME', 'line\nbreak', 'tab\there', 'bell\u0007', '', '   ']) {
    check(`win32 and posix: folder name ${JSON.stringify(bad)} is refused`, Boolean(rw(bad).error) && Boolean(rp(bad).error), JSON.stringify([rw(bad), rp(bad)]));
  }
  check('win32 and posix: a filesystem root is refused', Boolean(rw('C:\\').error) && Boolean(rp('/').error));
  check('win32: isInside is case-insensitive, posix is not', N.isInside('C:\\A\\b', 'c:\\a\\B\\c', W) && !N.isInside('/A/b', '/a/b/c', P) && N.isInside('/a/b', '/a/b/c', P) && !N.isInside('/a/b', '/a/bc', P));
  // linkOnPath with a fake lstat: the current folder and its parents are skipped, the rest checked
  const fake = (linksAt) => (p) => { if (linksAt.includes(p)) return { isSymbolicLink: () => true }; return { isSymbolicLink: () => false }; };
  check('win32: a junction below the current folder is found', N.linkOnPath('C:\\Users\\me\\proj\\link\\demo', { cwd: 'C:\\Users\\me\\proj', P: W, lstat: fake(['C:\\Users\\me\\proj\\link']) }) === 'C:\\Users\\me\\proj\\link');
  check('win32: a junction above the current folder is not (case-insensitive match of the parents)', N.linkOnPath('c:\\users\\me\\proj\\demo', { cwd: 'C:\\Users\\me\\proj', P: W, lstat: fake(['c:\\users']) }) === null);
  check('win32: a junction on another drive is found', N.linkOnPath('D:\\j\\demo', { cwd: 'C:\\Users\\me', P: W, lstat: fake(['D:\\j']) }) === 'D:\\j');
  check('posix: a symlink below the current folder is found', N.linkOnPath('/home/me/proj/l/demo', { cwd: '/home/me/proj', P, lstat: fake(['/home/me/proj/l']) }) === '/home/me/proj/l');
  check('posix: a symlinked parent of the current folder is not checked', N.linkOnPath('/home/me/proj/demo', { cwd: '/home/me/proj', P, lstat: fake(['/home']) }) === null);
  check('posix: an absolute target through a symlinked folder elsewhere is found (/tmp -> /private/tmp)', N.linkOnPath('/tmp/demo', { cwd: '/home/me', P, lstat: fake(['/tmp']) }) === '/tmp');
  check('missing folders on the path are fine (they will be created)', N.linkOnPath('/home/me/proj/new/demo', { cwd: '/home/me/proj', P, lstat: (p) => { const e = new Error('nope'); e.code = 'ENOENT'; throw e; } }) === null);
  check('the next commands quote a folder only when it needs it', N.shellArg('demo') === 'demo' && N.shellArg('my demo') === '"my demo"' && N.shellArg('C:\\work\\demo') === 'C:\\work\\demo' && N.shellArg('../a/b') === '../a/b');
  check('project names follow npm rules', N.packageName('My Demo', 'x') === 'my-demo' && N.packageName('.hidden', 'x') === 'hidden' && N.packageName('___', 'fallback') === 'fallback' && N.packageName('node_modules', 'f') === 'f');
}

/* ---------- 6. the CLI, in a child process with network and write guards ---------- */
const guardFile = path.join(scratch, 'guard.cjs');
fs.writeFileSync(guardFile, `
const fs = require('fs'), path = require('path'), net = require('net'), tls = require('tls'), dns = require('dns'), http = require('http'), https = require('https'), dgram = require('dgram'), mod = require('module');
const deny = (what) => { try { fs.writeSync(2, 'GUARD: ' + what + '\\n'); } catch {} process.exit(99); };
for (const [o, ks] of [[net, ['connect', 'createConnection']], [net.Socket.prototype, ['connect']], [tls, ['connect']], [dns, ['lookup', 'resolve', 'resolve4', 'resolve6']], [dns.promises, ['lookup', 'resolve']], [http, ['request', 'get']], [https, ['request', 'get']], [dgram, ['createSocket']]]) for (const k of ks) o[k] = () => deny('network ' + k);
globalThis.fetch = () => deny('network fetch');
const allow = process.env.GUARD_ALLOW ? path.resolve(process.env.GUARD_ALLOW) : null;
const inside = (dir, p) => { const r = path.relative(dir.toLowerCase(), path.resolve(String(p)).toLowerCase()); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
// the target, or its temporary build folder next to it (.<name>.leeway-new-XXXXXX, and the mkdtemp prefix itself)
const build = (p) => { const a = path.resolve(String(p)); for (let d = a; path.dirname(d) !== d; d = path.dirname(d)) if (path.dirname(d).toLowerCase() === path.dirname(allow).toLowerCase() && path.basename(d).startsWith('.' + path.basename(allow) + '.leeway-new-')) return true; return false; };
const ok = (p) => Boolean(allow) && (inside(allow, p) || build(p));
let inAllowed = 0; // a guarded call whose path was allowed: its own writeSync calls go through
for (const k of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'symlinkSync', 'truncateSync', 'chmodSync', 'createWriteStream', 'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'rename', 'cpSync']) { const orig = fs[k]; fs[k] = (p, ...r) => { if (!ok(p)) return deny('write ' + k + ' ' + p); inAllowed++; try { return orig(p, ...r); } finally { inAllowed--; } }; }
{ const ren = fs.renameSync; fs.renameSync = (a, b, ...r) => (ok(b) ? ren(a, b, ...r) : deny('rename to ' + b)); }
const open = fs.openSync; fs.openSync = (p, f = 'r', ...r) => (typeof f === 'string' && /^rs?$/.test(f) ? open(p, f, ...r) : ok(p) ? open(p, f, ...r) : deny('open ' + f + ' ' + p));
const ws = fs.writeSync; fs.writeSync = (fd, ...r) => (fd === 1 || fd === 2 || inAllowed ? ws(fd, ...r) : deny('writeSync fd ' + fd));
mod.syncBuiltinESMExports();
if (process.env.GUARD_SELFTEST) require('net').connect(9, '127.0.0.1');
if (process.env.GUARD_SELFTEST_WRITE) fs.writeFileSync(process.env.GUARD_SELFTEST_WRITE, 'x');
`);
const cliHome = path.join(scratch, 'cli-home');
fs.mkdirSync(path.join(cliHome, '.leeway-mcp'), { recursive: true });
fs.writeFileSync(path.join(cliHome, '.leeway-mcp', 'config.env'), 'LEEWAY_DAILY_LIMIT_USD=not-a-number\n'); // the server would refuse to start
const cliHome2 = path.join(scratch, 'cli-home-2');
fs.mkdirSync(cliHome2);
const childEnv = (home) => { const e = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') }; for (const k of Object.keys(e)) if (k.toUpperCase().startsWith('LEEWAY_')) delete e[k]; return e; };
const cliWork = path.join(scratch, 'cli-work');
fs.mkdirSync(cliWork);
const cli = (args, { home = cliHome, allow = null, extra = {} } = {}) => spawnSync(process.execPath, ['--require', guardFile, INDEX, ...args], { env: { ...childEnv(home), ...(allow && { GUARD_ALLOW: allow }), ...extra }, encoding: 'utf8', cwd: cliWork, timeout: 60_000 });
const snap = (d) => tree(d).map((r) => { const a = path.join(d, ...r.replace(/\/$/, '').split('/')); const st = fs.lstatSync(a); return `${r}:${st.isFile() ? fs.readFileSync(a, 'utf8') + ':' + st.mtimeMs : ''}`; }).join('\n');
{
  const self = cli(['new'], { extra: { GUARD_SELFTEST: '1' } });
  check('the child guard really fires on a socket connect (exit 99)', self.status === 99 && /GUARD: network/.test(self.stderr), `${self.status} ${self.stderr}`);
  const selfW = cli(['new'], { extra: { GUARD_SELFTEST_WRITE: path.join(scratch, 'stray.txt') } });
  check('the child guard really fires on a write outside the allowed folder (exit 99)', selfW.status === 99 && /GUARD: write/.test(selfW.stderr) && !fs.existsSync(path.join(scratch, 'stray.txt')), `${selfW.status} ${selfW.stderr}`);
  const beforeHome = snap(cliHome);
  const list = cli(['new']);
  check('CLI `new`: lists the templates, exit 0, no guard tripped', list.status === 0 && list.stdout.startsWith(N.NEW_USAGE) && !/GUARD/.test(list.stderr), `${list.status} ${list.stderr}`);
  check('CLI `new`: runs with a broken ~/.leeway-mcp/config.env (never loads the config)', list.status === 0 && !/not-a-number|LEEWAY_DAILY_LIMIT_USD/.test(list.stderr + list.stdout));
  const help = cli(['new', '--help']);
  check('CLI `new --help`: the help text, exit 0', help.status === 0 && /Copies a starter project/.test(help.stdout));
  for (const [args, re] of [[['new', '..'], /not a template name/], [['new', '../x'], /not a template name/], [['new', '/etc'], /not a template name/], [['new', 'C:\\x'], /not a template name/], [['new', 'nope'], /unknown template "nope"/], [['new', 'a', 'b', 'c'], /too many arguments/], [['new', '--force'], /unknown option/]]) {
    const r = cli(args);
    check(`CLI \`${args.join(' ')}\`: exit 2, nothing written`, r.status === 2 && re.test(r.stderr) && !/GUARD/.test(r.stderr) && tree(cliWork).length === 0, `${r.status} ${r.stderr}`);
  }
  // the shipped template, through the CLI: no socket, writes only in the new folder
  const demo = path.join(cliWork, 'demo');
  const made = cli(['new', 'x402-agent', 'demo'], { allow: demo });
  check('CLI `new x402-agent demo`: exit 0, no socket, writes only inside demo/ (and its temporary build folder, gone afterwards)', made.status === 0 && !/GUARD/.test(made.stderr) && JSON.stringify(fs.readdirSync(cliWork)) === '["demo"]', `${made.status} ${made.stderr}`);
  check('...prints the folder, the pinned version and the next three commands', made.stdout.includes(`Created x402-agent in ${demo}`) && made.stdout.includes(`leeway-mcp pinned to ${VERSION}`) && made.stdout.replace(/\r/g, '').includes('Next:\n  cd demo\n  npm install\n  npm start\n'), made.stdout);
  check('...the tutorial it names is a GitHub URL (the project lives outside the repository), never a relative docs/ path', made.stdout.includes('Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/x402-agent.md') && !/Tutorial: docs\//.test(made.stdout), made.stdout);
  check('every template note names its tutorial as a GitHub URL to a file that exists in docs/tutorials', Object.values(N.TEMPLATES).every((t) => { const m = /Tutorial: https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/blob\/main\/(docs\/tutorials\/[\w.-]+\.md)$/.exec(t.note); return m && fs.existsSync(path.join(N.TEMPLATES_DIR, '..', '..', ...m[1].split('/'))); }), Object.values(N.TEMPLATES).map((t) => t.note.split('Tutorial: ')[1]).join(', '));
  const shipped = tree(path.join(N.TEMPLATES_DIR, 'x402-agent')).map((r) => r.replace(/(^|\/)_gitignore$/, '$1.gitignore')).sort();
  check('...every template file, nothing else', JSON.stringify(tree(demo).sort()) === JSON.stringify(shipped), tree(demo).join(' '));
  check('...package.json: leeway-mcp pinned exactly', (() => { try { return JSON.parse(fs.readFileSync(path.join(demo, 'package.json'), 'utf8')).dependencies['leeway-mcp'] === VERSION; } catch { return false; } })());
  const before = snap(demo);
  const again = cli(['new', 'x402-agent', 'demo'], { allow: demo });
  check('CLI: a second `new x402-agent demo` is refused (exit 1) and changes nothing', again.status === 1 && /is not empty/.test(again.stderr) && snap(demo) === before, `${again.status} ${again.stderr}`);
  const elsewhere2 = path.join(scratch, 'cli-outside');
  const denied = cli(['new', 'x402-agent', elsewhere2], { allow: demo });
  check('CLI: the write guard really stops a copy outside the allowed folder (exit 99)', denied.status === 99 && /GUARD: write/.test(denied.stderr));
  const n2 = cli(['new', 'nope', 'x'], { home: cliHome2 });
  check('CLI: nothing written under the scratch HOME (.leeway-mcp kept as it was, and not created in a fresh HOME)', snap(cliHome) === beforeHome && !fs.existsSync(path.join(cliHome2, '.leeway-mcp')) && n2.status === 2);
}

/* ---------- 7. shipped templates: registry, folders, size budget, package.json ---------- */
// Package-size budget: at most four templates are planned (PLAN-1.4.0, item 2); the first one is about 44 KB unpacked
const TEMPLATES_BUDGET_BYTES = 176 * 1024; // all of server/templates together (unpacked bytes, as npm pack lists them): four templates in 1.4.0
const TEMPLATE_BUDGET_BYTES = 56 * 1024; // any one template
const WORDS = await CT.loadWordlist();
const TESTNETS = Object.entries(D.CHAINS).filter(([, c]) => c.testnet === true).map(([k]) => k).sort();
const MAINNETS = Object.keys(D.CHAINS).filter((k) => !TESTNETS.includes(k));
// the settings file of each template that signs, pinned: CHAIN base-sepolia, ALLOW_MAINNET false, OWNER_PUBKEY empty. Changing one needs this test changed too.
const SETTINGS_SHA256 = {
  'x402-agent': ['settings.ts', '948d641cb457d208f632620cb9ee5766c7a5953b1b50b6a289c236a032743c97'],
  'cloudflare-agent': ['settings.ts', '709ab5dde2fc24e9ac2b8e942fe5ac4ae1e7ea2025283830f9b9ddd76545478c'],
  'pydantic-ai': ['settings.py', '6b0c71f223a3282ebe81810399561062338eca1ab202363cffdc85a4d3d77955'],
};
const SETTINGS_FILES = new Set(['settings.ts', 'settings.py']);
{
  // the scanner itself: every shape the red team found missing is caught, and plain code is not
  const samples = { telegram: 'LEEWAY_TELEGRAM_BOT_TOKEN=7312345678:AAH3kQ9xYzAbCdEfGhIjKlMnOpQrStUvWxY', hexNo0x: 'const key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";', hex0x: 'k = 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318', openai: 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789', mnemonic: 'const words = "test test test test test test test test test test test junk";', ghp: 'const gh = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";', passphrase: 'LEEWAY_OWNER_PASSPHRASE=correct horse battery staple', webhook: 'LEEWAY_SLACK_WEBHOOK=https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX', quotedToken: "LEEWAY_HTTP_TOKEN: 'abcdef0123456789abcdef'", stripe: 'sk_live_abcdefgh1234' };
  check('the BIP-39 word list is available to the scanner (@scure/bip39)', WORDS?.size === 2048);
  const missed = Object.entries(samples).filter(([, t]) => CT.secretFindings(t, WORDS).length === 0).map(([k]) => k);
  check('the template scanner catches every known secret shape', missed.length === 0, missed.join(','));
  const plain = ["token: '',", 'LEEWAY_HTTP_TOKEN: otherToken,', "const otherToken = 'o'.repeat(32);", 'const USDC = \'0x036cbd53842c5426634e7929541ec2318f3dcf7e\';', 'Buy the forecast, the tides and the air quality report.'];
  check('...and plain code is not flagged', plain.every((t) => CT.secretFindings(t, WORDS).length === 0), plain.filter((t) => CT.secretFindings(t, WORDS).length).join(' | '));
  check('the mainnet list comes from data.js (every chain without testnet: true)', MAINNETS.includes('base') && MAINNETS.includes('ethereum') && MAINNETS.includes('robinhood') && !MAINNETS.includes('base-sepolia') && MAINNETS.length + TESTNETS.length === Object.keys(D.CHAINS).length);
  for (const tpl of ['x402-agent', 'cloudflare-agent']) {
    const leewayTs = fs.readFileSync(path.join(N.TEMPLATES_DIR, tpl, 'leeway.ts'), 'utf8');
    const tn = /export const TESTNETS: readonly string\[\] = Object\.freeze\((\[[^\]]*\])\)/.exec(leewayTs);
    check(`${tpl} leeway.ts TESTNETS is exactly the testnets of data.js`, Boolean(tn) && JSON.stringify(JSON.parse(tn[1].replace(/'/g, '"')).sort()) === JSON.stringify(TESTNETS), tn?.[1]);
    check(`${tpl} leeway.ts passes the checked chain only (LEEWAY_EXECUTION_CHAINS: assertChain())`, /const chain = assertChain\(\);/.test(leewayTs) && /LEEWAY_EXECUTION_CHAINS: chain,/.test(leewayTs) && (leewayTs.match(/LEEWAY_EXECUTION_CHAINS:/g) ?? []).length === 1);
    check(`${tpl} leeway.ts sets the owner-key opt-out for testnets only (ownerKeySettings); a mainnet needs OWNER_PUBKEY`, (leewayTs.match(/LEEWAY_UNKEYED_OWNER: 'agent-can-approve'/g) ?? []).length === 1 && /if \(TESTNETS\.includes\(chain\)\) return \{ LEEWAY_UNKEYED_OWNER: 'agent-can-approve' \};\n  const pub = validOwnerPubkey\(ownerPubkey\);\n  if \(!pub\) throw new Error\(/.test(leewayTs) && /\n    \.\.\.ownerKeySettings\(chain\),\n  \};/.test(leewayTs) && (leewayTs.match(/ownerKeySettings\(/g) ?? []).length === 2);
    check(`${tpl} leeway.ts never connects to LEEWAY_MCP_URL (url and token given as empty strings)`, /connectLeeway\(\{ url: '', token: '',/.test(leewayTs) && (leewayTs.match(/connectLeeway\(/g) ?? []).length === 1);
  }
  const setupPy = fs.readFileSync(path.join(N.TEMPLATES_DIR, 'pydantic-ai', 'leeway_setup.py'), 'utf8');
  const tnPy = /^TESTNETS: tuple\[str, \.\.\.\] = \(([^)]*)\)$/m.exec(setupPy);
  check('pydantic-ai leeway_setup.py TESTNETS is exactly the testnets of data.js', Boolean(tnPy) && JSON.stringify(JSON.parse(`[${tnPy[1]}]`).sort()) === JSON.stringify(TESTNETS), tnPy?.[1]);
  check('pydantic-ai leeway_setup.py passes the checked chain only (LEEWAY_EXECUTION_CHAINS: assert_chain())', /chain = assert_chain\(\)/.test(setupPy) && /"LEEWAY_EXECUTION_CHAINS": chain,/.test(setupPy) && (setupPy.match(/LEEWAY_EXECUTION_CHAINS"/g) ?? []).length === 1);
  check('pydantic-ai leeway_setup.py sets the owner-key opt-out for testnets only (owner_key_settings); a mainnet needs OWNER_PUBKEY', (setupPy.match(/"LEEWAY_UNKEYED_OWNER": "agent-can-approve"/g) ?? []).length === 1 && /    if chain in TESTNETS:\n        return \{"LEEWAY_UNKEYED_OWNER": "agent-can-approve"\}\n    pub = valid_owner_pubkey\(owner_pubkey\)\n    if pub is None:\n/.test(setupPy) && /\n        \*\*owner_key_settings\(chain\),\n    \}/.test(setupPy) && (setupPy.match(/owner_key_settings\(/g) ?? []).length === 2);
  check('pydantic-ai leeway_setup.py never connects to LEEWAY_MCP_URL (url given as an empty string: stdio)', /LeewayGuard\.connect\(\s*url="",/.test(setupPy) && (setupPy.match(/LeewayGuard\.connect\(/g) ?? []).length === 1);
  for (const [name, [file, pin]] of Object.entries(SETTINGS_SHA256)) {
    const got = createHash('sha256').update(fs.readFileSync(path.join(N.TEMPLATES_DIR, name, file))).digest('hex');
    check(`template ${name}: ${file} is exactly the pinned one (SHA-256 ${pin.slice(0, 12)}…)`, got === pin, got);
  }
  const problems = await CT.checkTemplates();
  check('scripts/check-templates.mjs (prepack): the shipped templates are exactly their manifest, tracked, with no secret', problems.length === 0, problems.join(' | '));
  check('package.json prepack runs scripts/check-templates.mjs', /check-templates\.mjs/.test(JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).scripts.prepack));
}
{
  const pkg = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8'));
  check('package.json "files" ships templates/', pkg.files.includes('templates'));
  const dir = N.TEMPLATES_DIR;
  const folders = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isDirectory()).sort() : [];
  check('every template folder is in the registry and every registry name has a folder', JSON.stringify(folders) === JSON.stringify(Object.keys(N.TEMPLATES).sort()), `${folders} vs ${Object.keys(N.TEMPLATES)}`);
  let total = 0;
  const sizeOf = (d) => { let s = 0; for (const r of tree(d)) { const a = path.join(d, ...r.replace(/\/$/, '').split('/')); const st = fs.lstatSync(a); if (st.isSymbolicLink()) throw new Error(`symlink ${a}`); if (st.isFile()) s += st.size; } return s; };
  for (const name of folders) {
    const s = sizeOf(path.join(dir, name));
    total += s;
    check(`template ${name}: ${s} bytes, within the ${TEMPLATE_BUDGET_BYTES}-byte budget`, s <= TEMPLATE_BUDGET_BYTES);
    const t = N.TEMPLATES[name];
    // three next commands (cd, npm install, run); pydantic-ai adds its Python install between install and run
    const steps = name === 'pydantic-ai' ? 6 : 3;
    check(`template ${name}: a valid name, a description and ${steps} next commands`, N.NAME_RE.test(name) && typeof t.description === 'string' && t.description.length <= 100 && Array.isArray(t.next) && t.next.length === steps && t.next[0] === 'cd {dir}' && t.next[1] === 'npm install' && /^npm (start|run \w+)$/.test(t.next.at(-1)));
    let tp = null; try { tp = JSON.parse(fs.readFileSync(path.join(dir, name, 'package.json'), 'utf8')); } catch { /* checked */ }
    check(`template ${name}: package.json depends on leeway-mcp "${N.VERSION_PLACEHOLDER}" (pinned on copy)`, tp?.dependencies?.['leeway-mcp'] === N.VERSION_PLACEHOLDER);
    const exact = Object.entries({ ...tp?.dependencies, ...tp?.devDependencies }).filter(([k]) => k !== 'leeway-mcp').every(([, v]) => /^\d+\.\d+\.\d+$/.test(v));
    check(`template ${name}: every other dependency pinned to an exact version`, exact);
    const hasDot = tree(path.join(dir, name)).some((r) => r.split('/').some((p) => p.startsWith('.')));
    check(`template ${name}: no dot-file (npm pack drops .gitignore and .npmrc; ship _gitignore)`, !hasDot);
    // no secret and no mainnet setting ships (scripts/check-templates.mjs secretFindings: the same scan prepack runs)
    const texts = tree(path.join(dir, name)).filter((r) => !r.endsWith('/')).map((r) => [r, fs.readFileSync(path.join(dir, name, ...r.split('/')), 'utf8')]);
    const secretish = texts.filter(([, t]) => CT.secretFindings(t, WORDS).length).map(([r, t]) => `${r}: ${CT.secretFindings(t, WORDS).join('; ')}`);
    check(`template ${name}: no key, token, passphrase, webhook URL or seed phrase in any file`, secretish.length === 0, secretish.join(' | '));
    // (test/ files are left out: they hold mainnet values on purpose, to show they are refused)
    const chainSettings = texts.filter(([r]) => !r.startsWith('test/')).flatMap(([r, t]) => [...t.matchAll(/LEEWAY_EXECUTION_CHAINS\s*(?:=\s*|:\s*['"])([a-z0-9,-]+)/gi), ...t.matchAll(/export const CHAIN(?::\s*\w+)?\s*=\s*['"]([^'"]+)['"]/g), ...t.matchAll(/^CHAIN(?::\s*\w+)?\s*=\s*['"]([^'"]+)['"]/gm)].map((m) => [r, m[1]]));
    check(`template ${name}: every chain it sets is a testnet (mainnets: data.js CHAINS without testnet: true)`, chainSettings.every(([, v]) => v.split(',').every((c) => !MAINNETS.includes(c.trim()))), JSON.stringify(chainSettings));
    check(`template ${name}: no mainnet switch turned on (ALLOW_MAINNET stays false)`, texts.every(([, t]) => !/export const ALLOW_MAINNET(?::\s*\w+)?\s*=\s*(?!\s|false;)/.test(t) && !/^ALLOW_MAINNET(?::\s*\w+)?\s*=\s*(?!\s|False[ \t]*$)/m.test(t)));
    // only settings.ts (settings.py) may set CHAIN or ALLOW_MAINNET, and only as shipped; no other file exports, re-exports or assigns them
    const setters = texts.filter(([r]) => !SETTINGS_FILES.has(r) && !r.startsWith('test/')).filter(([, t]) => /\b(?:export\s+(?:const|let|var)\s+(?:CHAIN|ALLOW_MAINNET)\b|as\s+(?:CHAIN|ALLOW_MAINNET)\b|(?:let|var)\s+(?:CHAIN|ALLOW_MAINNET)\b|^\s*(?:CHAIN|ALLOW_MAINNET)\s*=(?!=))/m.test(t)).map(([r]) => r);
    check(`template ${name}: CHAIN and ALLOW_MAINNET are set in settings.ts or settings.py only`, setters.length === 0, setters.join(','));
  }
  check(`server/templates: ${total} bytes in all, within the ${TEMPLATES_BUDGET_BYTES}-byte package budget`, total <= TEMPLATES_BUDGET_BYTES);
  check('runningVersion() is the version index.js reports', N.runningVersion() === /const VERSION = '([^']+)'/.exec(fs.readFileSync(INDEX, 'utf8'))[1]);
}

check('nothing was ever written under the scratch HOME\'s .leeway-mcp', !fs.existsSync(path.join(isoHome, '.leeway-mcp')));
try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows: retried by the OS cleanup */ }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall new checks passed');
process.exit(failed ? 1 : 0);
