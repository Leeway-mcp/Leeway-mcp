// `leeway-mcp new [<template>] [<dir>]`: copy a starter project that ships inside this package into a new or empty
// folder. Run by new-entry.js before index.js loads anything else, so it never reads the config file, the ledger or any
// other Leeway state, and it loads only Node built-ins. It makes no network call and writes only inside the target
// folder (plus creating that folder itself).
//
//   leeway-mcp new                       list the templates
//   leeway-mcp new <template> [<dir>]    copy <template> into <dir> (default: a folder named after the template)
//
// The rules (test/new.js checks each one):
//   - a template name is one of TEMPLATES below, nothing else: no path, no "..", no absolute path, no other folder
//   - the target folder must not exist yet (its parent must) or be an empty folder; a non-empty folder is refused,
//     so no existing file is ever overwritten; every file is created with O_EXCL ('wx') as well
//   - the target, and every folder on the way to it that is not the current folder or one of its parents, must not be a
//     symlink or junction: the copy lands where the path says, never somewhere a link points to
//   - nothing is written inside Leeway's own state folder (~/.leeway-mcp)
//   - the template's `leeway-mcp` dependency is rewritten to the exact version running this command
//   - the template folder itself must hold only regular files and folders (a symlink in it stops the copy), and exactly
//     the files its entry in templates/manifest.json lists, each with that SHA-256: an untracked file left in the
//     installation (.env, node_modules, a lockfile, a state folder) stops the copy instead of landing in the project
//   - the project is built in an owner-only temporary folder next to the target and renamed into place, so nothing is
//     ever written under the target's name before the whole copy is checked
//   - a project name npm cannot install (the name of one of its own dependencies, such as leeway-mcp) is refused
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Where the templates ship: server/templates in the repository, <package>/templates once installed. */
export const TEMPLATES_DIR = path.join(HERE, '..', 'templates');

/**
 * The templates this version ships. A name is looked up here, never on disk, so an unknown name is refused before any
 * path is built from it. `next`: the commands printed after the copy ({dir} = the folder as given, {version} = this
 * leeway-mcp version); `note`: one line ({version} too). Tutorial links are GitHub URLs: the project lives outside the repository.
 */
export const TEMPLATES = Object.freeze({
  'x402-agent': Object.freeze({
    description: 'TypeScript agent on the Vercel AI SDK paying x402 on Base Sepolia, with a budget session',
    next: ['cd {dir}', 'npm install', 'npm start'],
    note: 'Testnet only (Base Sepolia); a local merchant stub; a throwaway wallet that holds nothing. Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/x402-agent.md',
  }),
  'pydantic-ai': Object.freeze({
    description: 'Python agent on Pydantic AI paying x402 on Base Sepolia; parked payments become deferred calls',
    // leeway-guard is not on PyPI yet: it is installed from the repository at this version's tag, then the rest
    next: ['cd {dir}', 'npm install', 'git clone --branch v{version} https://github.com/Leeway-mcp/Leeway-mcp', 'pip install "./Leeway-mcp/python/leeway-guard[pydantic-ai]"', 'pip install -r requirements.txt', 'npm start'],
    note: 'Python 3.11+ (a venv is best). leeway-guard is not on PyPI yet: the steps below install it from the v{version} tag. Testnet only. Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/pydantic-ai.md',
  }),
  'cloudflare-agent': Object.freeze({
    description: 'Cloudflare Agents withX402Client paying paid MCP tools through Leeway on Base Sepolia (preview)',
    next: ['cd {dir}', 'npm install', 'npm start'],
    note: 'Preview: uses Leeway\'s paid MCP tools (LEEWAY_PAID_MCP=preview). Node.js 22.18+. Testnet only. Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/cloudflare-agent.md',
  }),
  'mcp-budget': Object.freeze({
    description: 'Claude Code, Cursor and VS Code configs: the payments profile, testnet limits, one budget session',
    next: ['cd {dir}', 'npm install', 'npm run check'],
    note: 'Configuration only; signing on Base Sepolia only; no key or token in any file. Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/mcp-clients.md',
  }),
});

/** Template names: lower-case letters, digits and single dashes. Anything else is refused before the lookup. */
export const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Largest template this command copies (all files together), and most files: a sanity limit, the test budget is lower. */
export const MAX_TEMPLATE_BYTES = 1024 * 1024;
export const MAX_TEMPLATE_FILES = 200;
/** Files a published package cannot carry under their real name (npm drops .gitignore, .npmrc): renamed on copy. */
// (mcp-budget: the project-scope MCP configs of Claude Code, Cursor and VS Code live in dot-names too)
export const RENAMES = Object.freeze({ _gitignore: '.gitignore', '_mcp.json': '.mcp.json', _cursor: '.cursor', _vscode: '.vscode' });
/** Per-template list of files and their SHA-256 (written by scripts/check-templates.mjs --write). */
export const MANIFEST_FILE = 'manifest.json';
/** Names that never belong in a template, whatever the manifest says: dot-entries, installs, lockfiles, run state. */
export const JUNK_RE = /^(\..*|node_modules|state|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|.*\.log)$/i;
/** Prefix of the temporary build folder, next to the target: .<name>.leeway-new-XXXXXX */
export const BUILD_PREFIX = (base) => `.${base}.leeway-new-`;
/** Placeholder for the leeway-mcp dependency in a template's package.json; `new` writes the running version instead. */
export const VERSION_PLACEHOLDER = '0.0.0-set-by-leeway-mcp-new';

export const NEW_USAGE = 'usage: leeway-mcp new [<template>] [<dir>]';
/** Printed after every copy: a starter project runs Leeway as the agent's own child process, so never isolated. */
export const ISOLATION_NOTE = Object.freeze([
  'Before real money: this project starts Leeway as a child process of the agent, as your OS user. That is not',
  'isolation: an agent with a shell as your user can read the wallet key and rewrite Leeway\'s files. On a mainnet the',
  'server prints a NOT ISOLATED banner at every start. Run Leeway in Docker (HTTP mode) or as a separate OS user first:',
  'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/AGENT_PROOF.md',
]);
const HELP = `${NEW_USAGE}

Copies a starter project that ships inside leeway-mcp into a new or empty folder.

  leeway-mcp new                     list the templates
  leeway-mcp new <template> [<dir>]  copy <template> into <dir> (default: ./<template>)

The folder must not exist yet (its parent must) or must be empty: nothing is ever overwritten.
No network, no config file, no Leeway state is read or written; the project's leeway-mcp
dependency is pinned to this version.
`;

/** The running leeway-mcp version, from this package's own package.json (read as a file, no Leeway module loaded). */
export function runningVersion(pkgFile = path.join(HERE, '..', 'package.json')) {
  const v = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version;
  if (typeof v !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)) throw new Error(`cannot read this package's version (${JSON.stringify(v)})`);
  return v;
}

/** Why `name` is not a template name this version ships, or null when it is one. */
export function templateNameProblem(name, templates = TEMPLATES) {
  if (typeof name !== 'string' || !name) return 'no template name given';
  if (name.length > 64 || !NAME_RE.test(name)) return `"${printable(name)}" is not a template name (lower-case letters, digits and dashes only; no path)`;
  if (!Object.hasOwn(templates, name)) return `unknown template "${name}"`;
  return null;
}

// a name or path as it may be shown in a terminal: control characters and bidi controls replaced
const printable = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '?').slice(0, 200);

// Windows device names: a file or folder called CON, NUL, COM1 ... opens the device instead (refused on every platform,
// so a project made on Linux can still be checked out on Windows)
const DEVICE_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * The target folder for a `dir` argument, as a pure function of the arguments (no disk access), with the path module of
 * the platform (path.win32 or path.posix): refuses an empty value, control characters, characters that would need
 * shell quoting rules to print (" ` $), a Windows device name, and a folder inside ~/.leeway-mcp.
 * @returns {{ target: string } | { error: string }}
 */
export function resolveTarget(dir, { cwd = process.cwd(), home = os.homedir(), P = path } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) return { error: 'the folder name is empty' };
  if (/[\u0000-\u001f\u007f]/.test(dir)) return { error: 'the folder name holds a control character' };
  if (/["`$]/.test(dir)) return { error: 'the folder name holds " ` or $: choose a name without them' };
  const target = P.resolve(cwd, dir);
  if (P.dirname(target) === target) return { error: `${printable(target)} is a filesystem root` };
  // the names the user typed (not the folders above the current one): usable on every platform
  const typed = dir.split(/[\\/]+/).filter((p, i) => p && p !== '.' && p !== '..' && !(i === 0 && /^[A-Za-z]:$/.test(p)));
  for (const part of typed) {
    if (DEVICE_RE.test(part) || /[<>:|?*]/.test(part)) return { error: `"${printable(part)}" is not a usable folder name` };
    if (/[. ]$/.test(part)) return { error: `"${printable(part)}" ends with a dot or a space (Windows drops them)` };
  }
  if (isInside(P.join(home, '.leeway-mcp'), target, P)) return { error: `${printable(target)} is inside Leeway's state folder (${printable(P.join(home, '.leeway-mcp'))}): choose another folder` };
  return { target };
}

/** True when `p` is `dir` itself or lies inside it (case-insensitive with path.win32). */
export function isInside(dir, p, P = path) {
  const norm = (s) => (P === path.win32 ? P.resolve(s).toLowerCase() : P.resolve(s));
  const rel = P.relative(norm(dir), norm(p));
  return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel));
}

/** Every folder from `p` up to the root, `p` first. */
export function ancestors(p, P = path) {
  const out = [];
  for (let d = P.resolve(p); ; d = P.dirname(d)) { out.push(d); if (P.dirname(d) === d) break; }
  return out;
}

/**
 * The first symlink or junction on the way to `target`, or null. The current folder and its parents are not checked
 * (the user is already there: process.cwd() is a real path); every other existing folder on the path is.
 */
export function linkOnPath(target, { cwd = process.cwd(), P = path, lstat = fs.lstatSync } = {}) {
  const key = (s) => (P === path.win32 ? s.toLowerCase() : s);
  const here = new Set(ancestors(cwd, P).map(key));
  for (const d of ancestors(target, P).reverse()) {
    if (here.has(key(d))) continue;
    let st;
    try { st = lstat(d); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (st.isSymbolicLink()) return d;
  }
  return null;
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * Walk a template folder: [{ rel (forward slashes), abs, size }] and the folders. Refuses a symlink, anything that is not a
 * regular file or folder, a name that never belongs in a template (JUNK_RE) and a template above the size limits.
 */
function walkTemplate(dir) {
  const files = [], dirs = [];
  let bytes = 0;
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const a = path.join(abs, name), r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(a);
      if (st.isSymbolicLink()) throw new Error(`the template holds a symlink (${r}): refusing to copy it`);
      if (JUNK_RE.test(name)) throw new Error(`the template holds ${r}, which never belongs in a template (a dot-entry, node_modules, a lockfile, a log or a state folder left in this installation?): refusing to copy it`);
      if (st.isDirectory()) { dirs.push(r); walk(a, r); continue; }
      if (!st.isFile()) throw new Error(`the template holds ${r}, which is not a regular file`);
      bytes += st.size;
      if (files.length + 1 > MAX_TEMPLATE_FILES || bytes > MAX_TEMPLATE_BYTES) throw new Error(`the template is larger than ${MAX_TEMPLATE_FILES} files or ${MAX_TEMPLATE_BYTES} bytes`);
      files.push({ rel: r, abs: a, size: st.size });
    }
  };
  walk(dir, '');
  return { files, dirs };
}

/** { rel: sha256 } for every file of a template folder (the walk's refusals apply). For the manifest script and tests. */
export function buildManifest(dir) {
  return Object.fromEntries(walkTemplate(dir).files.map((f) => [f.rel, sha256(fs.readFileSync(f.abs))]));
}

/** The manifest of every template under `templatesDir`: { <template>: { <rel>: <sha256> } }. */
export function readManifest(templatesDir) {
  const file = path.join(templatesDir, MANIFEST_FILE);
  let m;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read the template manifest ${printable(file)} (${e.code ?? e.message})`); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`the template manifest ${printable(file)} is not an object`);
  return m;
}

/**
 * The files of a template, read into memory: [{ rel (forward slashes), data (Buffer) }] plus the folders. `manifest`:
 * { rel: sha256 }, the exact list of files the template ships. Refuses a symlink, anything that is not a regular file or
 * folder, a junk name (JUNK_RE), a file the manifest does not list, a listed file that is missing or differs, and a
 * template above the size limits.
 */
export function readTemplate(dir, manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('the template has no entry in the template manifest');
  const { files: found, dirs } = walkTemplate(dir);
  const files = [];
  for (const f of found) {
    if (!Object.hasOwn(manifest, f.rel)) throw new Error(`the template holds ${f.rel}, which is not in its manifest (an untracked file in this installation?): refusing to copy it`);
    const data = fs.readFileSync(f.abs);
    if (sha256(data) !== manifest[f.rel]) throw new Error(`the template's ${f.rel} differs from its manifest (SHA-256): refusing to copy it`);
    files.push({ rel: f.rel, data });
  }
  const missing = Object.keys(manifest).filter((r) => !found.some((f) => f.rel === r));
  if (missing.length) throw new Error(`the template is missing ${missing.map(printable).join(', ')} (listed in its manifest)`);
  return { files, dirs };
}

/** A project name for package.json from the folder name (npm's rules), or `fallback`. */
export function packageName(folder, fallback) {
  const n = String(folder).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+/, '').replace(/-+$/, '').slice(0, 64);
  return n && !/^(node_modules|favicon\.ico)$/.test(n) ? n : fallback;
}

/**
 * Why `name` cannot be the project's package name, or null: npm refuses to install a project that depends on a package
 * of its own name (ENOSELF), so the name of any dependency of the template (and leeway-mcp itself) is refused.
 */
export function reservedNameProblem(name, pkg) {
  const deps = new Set(['leeway-mcp', ...Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies, ...pkg?.optionalDependencies })]);
  return deps.has(name) ? `the project would be named "${name}", the name of one of its own dependencies (npm refuses to install it): choose another folder name` : null;
}

/** package.json of a template with the leeway-mcp dependency pinned to `version` and the project named after its folder. */
export function rewritePackageJson(text, { version, name }) {
  const pkg = JSON.parse(text);
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : null;
  if (!deps || deps['leeway-mcp'] !== VERSION_PLACEHOLDER) throw new Error(`the template's package.json does not depend on leeway-mcp "${VERSION_PLACEHOLDER}"`);
  deps['leeway-mcp'] = version;
  if (name) pkg.name = name;
  return JSON.stringify(pkg, null, 2) + '\n';
}

/** How to type the folder in a shell: as given, in double quotes when it holds a space or a shell character. */
export const shellArg = (s) => (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s}"`);

/**
 * Copy a template. Returns { target, files: [rel...], version } or throws an Error whose message is meant for the user
 * (err.exitCode: 2 for a usage problem, 1 for a refused or failed copy).
 */
export function createProject(name, dir, { cwd = process.cwd(), home = os.homedir(), templatesDir = TEMPLATES_DIR, templates = TEMPLATES, version = runningVersion() } = {}) {
  const fail = (msg, exitCode = 1) => Object.assign(new Error(msg), { exitCode });
  const bad = templateNameProblem(name, templates);
  if (bad) throw fail(bad, 2);
  const r = resolveTarget(dir ?? name, { cwd, home });
  if (r.error) throw fail(r.error, 2);
  const { target } = r;
  const source = path.join(templatesDir, name);
  if (!fs.existsSync(source) || !fs.lstatSync(source).isDirectory()) throw fail(`template ${name} is missing from this installation (${printable(source)})`);
  // everything read, renamed, rewritten and checked before anything is written
  let tpl;
  try {
    const manifest = readManifest(templatesDir);
    tpl = readTemplate(source, Object.hasOwn(manifest, name) ? manifest[name] : null);
  } catch (e) { throw fail(`template ${name}: ${e.message}`); }
  const outName = (rel) => rel.split('/').map((p) => RENAMES[p] ?? p).join('/');
  const pkgFile = tpl.files.find((f) => f.rel === 'package.json');
  if (!pkgFile) throw fail(`template ${name} has no package.json`);
  const projectName = packageName(path.basename(target), name);
  const reserved = reservedNameProblem(projectName, JSON.parse(pkgFile.data.toString('utf8')));
  if (reserved) throw fail(reserved, 2);
  const outFiles = tpl.files.map((f) => ({ rel: outName(f.rel), data: f.rel === 'package.json' ? rewritePackageJson(f.data.toString('utf8'), { version, name: projectName }) : f.data }));
  const outDirs = tpl.dirs.map(outName);
  if (new Set(outFiles.map((f) => f.rel.toLowerCase())).size !== outFiles.length) throw fail(`template ${name} has two files that differ only in case or by a rename`);

  const link = linkOnPath(target, { cwd });
  if (link) throw fail(`${printable(link)} is a symlink or junction: refusing to write through it (give the real path of the folder)`);
  const parent = path.dirname(target), base = path.basename(target);
  let pst;
  try { pst = fs.statSync(parent); } catch { throw fail(`the parent folder ${printable(parent)} does not exist: create it first`); }
  if (!pst.isDirectory()) throw fail(`${printable(parent)} is not a folder`);
  // the parent's real location must be the one its path names: links are allowed only in the current folder and the
  // folders above it (where the user already is), so compare with the real current folder plus the rest of the path.
  // Checked before anything is created; also catches a Windows 8.3 short name on the way.
  const key = (s) => (process.platform === 'win32' ? path.resolve(s).toLowerCase() : path.resolve(s));
  const real = (p) => fs.realpathSync.native(p);
  const here = new Set(ancestors(cwd).map(key));
  const anchor = ancestors(parent).find((d) => here.has(key(d))) ?? ancestors(parent).at(-1);
  const parentReal = real(parent);
  const expected = path.join(real(anchor), path.relative(anchor, parent));
  if (key(parentReal) !== key(expected)) throw fail(`${printable(parent)} resolves to ${printable(parentReal)}: refusing to write through a link or an alias (give the real path of the folder)`);
  const dest = path.join(parentReal, base);
  let tst = null;
  try { tst = fs.lstatSync(dest); } catch (e) { if (e.code !== 'ENOENT') throw fail(`cannot check ${printable(target)}: ${e.message}`); }
  if (tst) {
    if (tst.isSymbolicLink()) throw fail(`${printable(target)} is a symlink or junction: refusing to write through it`);
    if (!tst.isDirectory()) throw fail(`${printable(target)} exists and is not a folder`);
    if (fs.readdirSync(dest).length) throw fail(`${printable(target)} is not empty: choose a new or empty folder (nothing was written)`);
    if (key(real(dest)) !== key(dest)) throw fail(`${printable(target)} resolves to ${printable(real(dest))}: refusing to write through a link or an alias`);
  }
  // Leeway's state folder, by its real location too (an 8.3 alias or a link to it is the same folder)
  const homeReal = (() => { try { return real(home); } catch { return path.resolve(home); } })();
  const stateReal = (() => { try { return real(path.join(home, '.leeway-mcp')); } catch { return path.join(homeReal, '.leeway-mcp'); } })();
  if (isInside(stateReal, dest) || isInside(path.join(homeReal, '.leeway-mcp'), dest)) throw fail(`${printable(target)} is inside Leeway's state folder (${printable(stateReal)}): choose another folder`, 2);

  // build the whole project in an owner-only temporary folder next to the target, check it, then rename it into place
  let build;
  try { build = fs.mkdtempSync(path.join(parentReal, BUILD_PREFIX(base))); } catch (e) { throw fail(`cannot create a temporary folder in ${printable(parent)}: ${e.message}`); }
  const realDir = (abs) => {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory() || key(real(abs)) !== key(abs)) throw fail(`${printable(abs)} changed while copying (not a plain folder any more): stopped`);
  };
  const under = (root, rel) => {
    const abs = path.join(root, ...rel.split('/'));
    if (!isInside(root, abs) || abs === root) throw fail(`refusing to write ${printable(rel)} outside the project folder`);
    return abs;
  };
  try {
    if (process.platform !== 'win32') fs.chmodSync(build, 0o700);
    realDir(build);
    for (const d of outDirs) {
      const abs = under(build, d);
      realDir(path.dirname(abs));
      fs.mkdirSync(abs); // not recursive: fails if anything already sits there
      realDir(abs);
    }
    for (const { rel, data } of outFiles) {
      const abs = under(build, rel);
      realDir(path.dirname(abs));
      fs.writeFileSync(abs, data, { flag: 'wx', mode: 0o644 }); // O_EXCL: never an existing file, never through a link
    }
    // the finished tree must be exactly what was written: plain folders and files, nothing else, nothing linked
    const want = new Map([...outDirs.map((d) => [d, -1]), ...outFiles.map((f) => [f.rel, f.data.length])]);
    const seen = [];
    const walk = (abs, rel) => {
      realDir(abs);
      for (const n of fs.readdirSync(abs)) {
        const a = path.join(abs, n), r = rel ? `${rel}/${n}` : n;
        const st = fs.lstatSync(a);
        if (!want.has(r) || st.isSymbolicLink()) throw fail(`${printable(r)} appeared in the project while copying: stopped`);
        if (want.get(r) === -1) { if (!st.isDirectory()) throw fail(`${printable(r)} changed while copying: stopped`); walk(a, r); } else if (!st.isFile() || st.size !== want.get(r)) throw fail(`${printable(r)} changed while copying: stopped`);
        seen.push(r);
      }
    };
    walk(build, '');
    if (seen.length !== want.size) throw fail('the project is incomplete after the copy: stopped');
    // into place: a new target is the renamed folder itself (fails if anything appeared there meanwhile); an existing
    // empty one gets the top-level entries (a rename never writes through a link at its destination)
    if (!tst) {
      try { fs.renameSync(build, dest); } catch (e) { throw fail(`cannot create ${printable(target)}: ${['EEXIST', 'ENOTEMPTY', 'EPERM', 'ENOTDIR', 'EACCES'].includes(e.code) ? 'something appeared there while copying' : e.message}`); }
      build = null;
      if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
    } else {
      realDir(dest);
      if (fs.readdirSync(dest).length) throw fail(`${printable(target)} is not empty any more: stopped (nothing was written there)`);
      for (const n of fs.readdirSync(build)) fs.renameSync(path.join(build, n), path.join(dest, n));
      fs.rmdirSync(build);
      build = null;
    }
    realDir(dest);
  } finally {
    if (build) removeTree(build);
  }
  return { target, files: outFiles.map((f) => f.rel), version };
}

/** Delete a folder this command made, never following a link: a link is removed itself, not what it points to. */
function removeTree(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch { return; }
  if (st.isSymbolicLink()) { try { fs.unlinkSync(dir); } catch { try { fs.rmdirSync(dir); } catch { /* left */ } } return; }
  if (!st.isDirectory()) { try { fs.unlinkSync(dir); } catch { /* left */ } return; }
  for (const n of fs.readdirSync(dir)) removeTree(path.join(dir, n));
  try { fs.rmdirSync(dir); } catch { /* left */ }
}

/** The template list as printed by `leeway-mcp new`. */
export function listText(templates = TEMPLATES) {
  const names = Object.keys(templates);
  if (!names.length) return `${NEW_USAGE}\n\nThis version of leeway-mcp ships no templates.\n`;
  const w = Math.max(...names.map((n) => n.length));
  return `${NEW_USAGE}\n\nTemplates:\n${names.map((n) => `  ${n.padEnd(w)}  ${templates[n].description}`).join('\n')}\n\nExample: leeway-mcp new ${names[0]} my-agent\n`;
}

function writeOut(fd, text) {
  // synchronous, so the process can exit right after (new-entry.js)
  fs.writeSync(fd, text);
}

/** The command: returns the exit code (0 done or listed, 1 refused or failed, 2 usage). Synchronous. */
export function newMain(args, { stdout = 1, stderr = 2, cwd = process.cwd(), home = os.homedir(), templatesDir = TEMPLATES_DIR, templates = TEMPLATES } = {}) {
  if (args.includes('--help') || args.includes('-h')) { writeOut(stdout, HELP); return 0; }
  const opts = args.filter((a) => a.startsWith('-') && a !== '--list');
  if (opts.length) { writeOut(stderr, `leeway-mcp new: unknown option "${printable(opts[0])}"\n${NEW_USAGE}\n`); return 2; }
  const pos = args.filter((a) => a !== '--list');
  if (!pos.length) { writeOut(stdout, listText(templates)); return 0; }
  if (pos.length > 2) { writeOut(stderr, `leeway-mcp new: too many arguments\n${NEW_USAGE}\n`); return 2; }
  const [name, dir] = pos;
  let res;
  try {
    res = createProject(name, dir, { cwd, home, templatesDir, templates });
  } catch (e) {
    const usage = e.exitCode === 2 && templateNameProblem(name, templates) ? `\n\n${listText(templates).replace(`${NEW_USAGE}\n\n`, '')}` : '';
    writeOut(stderr, `leeway-mcp new: ${e.message}${usage}\n`);
    return e.exitCode ?? 1;
  }
  const t = templates[name];
  const shown = dir ?? name;
  const next = (t.next ?? ['cd {dir}']).map((c) => c.replace('{dir}', shellArg(shown)).replaceAll('{version}', res.version));
  writeOut(stdout, [
    `Created ${name} in ${printable(res.target)}`,
    `  ${res.files.length} files; leeway-mcp pinned to ${res.version}`,
    ...(t.note ? [`  ${t.note.replaceAll('{version}', res.version)}`] : []),
    '',
    'Next:',
    ...next.map((c) => `  ${c}`),
    '',
    ...ISOLATION_NOTE,
    '',
  ].join('\n'));
  return 0;
}
