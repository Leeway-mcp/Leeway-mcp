#!/usr/bin/env node
// Pack-first release of leeway-mcp (docs/releases/PACK-FIRST.md): the tarball is packed once, its sha512 is pinned in
// actions/leeway-scan (INTEGRITY) in the commit that gets the tag, and exactly that file is what `npm publish` uploads.
// The classic flow (npm publish from server/, INTEGRITY pinned after the publish) keeps working; this script is only
// used when the owner chooses pack-first. It never publishes and never pushes: it prints the commands for the owner.
//
//   node scripts/release-pack.mjs pack [--out <dir>]     clean clone only: npm pack server/ into <dir> (default
//                                                        ../leeway-release-pack), write <tarball>.release.json
//   node scripts/release-pack.mjs pin <record.json>      write INTEGRITY['<version>'] in actions/leeway-scan/src/main.mjs
//   node scripts/release-pack.mjs check <record.json>    before `npm publish <tarball>`: the tarball, the pin in HEAD,
//                                                        HEAD's server/ and the tag all agree; prints the publish command
//   node scripts/release-pack.mjs verify-published <version> [--registry <url>]
//                                                        after the publish (and in release.yml when vars.LEEWAY_PACK_FIRST
//                                                        is 'true'): npm's tarball is the pinned one, and its files are
//                                                        this checkout's packed server/ (line endings normalized)
//
// Why the last one exists: npm records `gitHead` only when it packs a git checkout itself; `npm publish <tarball>`
// sends the package.json inside the tarball, which has none. release.yml's registry job then proves "built from this
// commit" by content instead: the pinned integrity (bytes) and a file-by-file comparison (contents).
// Node built-ins plus npm on PATH; offline except `npm pack leeway-mcp@<version>` in verify-published.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SCAN_MAIN = path.join('actions', 'leeway-scan', 'src', 'main.mjs');
export const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

/* ---------- pure helpers (tested in scripts/test/release-pack.test.mjs) ---------- */

/**
 * The text of main.mjs with INTEGRITY['<version>'] = integrity: an existing entry is replaced, a new one goes last.
 * Throws when the table is not where it is expected, or the version or integrity is malformed.
 */
export function pinIntegrityText(text, version, integrity) {
  if (!VERSION_RE.test(version)) throw new Error(`not an X.Y.Z version: ${version}`);
  if (!INTEGRITY_RE.test(integrity)) throw new Error('not a sha512 integrity as npm prints it');
  const m = /(export const INTEGRITY = Object\.freeze\(\{\n)([\s\S]*?)(\n?\}\);)/.exec(text);
  if (!m) throw new Error(`no INTEGRITY table in ${SCAN_MAIN}`);
  const entries = m[2].split('\n').filter((l) => l.trim());
  const line = `  '${version}': '${integrity}',`;
  const re = new RegExp(`^\\s*'${version.replace(/\./g, '\\.')}':`);
  const at = entries.findIndex((l) => re.test(l));
  if (at >= 0) entries[at] = line; else entries.push(line);
  if (!entries.every((l) => /^ {2}'\d+\.\d+\.\d+': 'sha512-[A-Za-z0-9+/]{86}==',$/.test(l))) throw new Error('the INTEGRITY table holds a line this script does not understand: edit it by hand');
  return text.slice(0, m.index) + m[1] + entries.join('\n') + '\n});' + text.slice(m.index + m[0].length);
}

/** INTEGRITY['<version>'] as written in a main.mjs text, or null. */
export function pinnedIntegrity(text, version) {
  const m = /export const INTEGRITY = Object\.freeze\(\{\n([\s\S]*?)\n?\}\);/.exec(text);
  if (!m) return null;
  for (const l of m[1].split('\n')) {
    const e = /^\s*'([^']+)':\s*'([^']+)',?\s*$/.exec(l);
    if (e && e[1] === version) return e[2];
  }
  return null;
}

/** Text files compare with CRLF read as LF: a Windows clone (core.autocrlf) packs .md and .json with CRLF. */
const normalize = (buf) => (buf.includes(0) ? buf : Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'));

/**
 * Compares two { relPath: Buffer } maps (a tarball's package/ files and the expected files). Returns a list of
 * differences (empty when they hold the same paths with the same contents, line endings aside).
 */
export function compareFiles(got, want) {
  const diffs = [];
  for (const k of Object.keys(want).sort()) if (!(k in got)) diffs.push(`missing from the tarball: ${k}`);
  for (const k of Object.keys(got).sort()) {
    if (!(k in want)) diffs.push(`not expected in the tarball: ${k}`);
    else if (!normalize(got[k]).equals(normalize(want[k]))) diffs.push(`differs: ${k}`);
  }
  return diffs;
}

/* ---------- helpers with side effects ---------- */

const die = (msg) => { console.error(`release-pack: ${msg}`); process.exit(1); };
const git = (args, cwd = ROOT) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim()}`);
  return r.stdout.trim();
};
// npm.cmd needs a shell on Windows: one quoted command line (the arguments are ours: flags, versions and paths)
const npm = (args, cwd, env = process.env) => (process.platform === 'win32'
  ? spawnSync(`npm ${args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a}"` : a)).join(' ')}`, { cwd, env, encoding: 'utf8', shell: true, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  : spawnSync('npm', args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
const parseNpmJson = (out) => { try { return JSON.parse(out.slice(out.indexOf('['))); } catch { return null; } };
const scan = async () => import(pathToFileURL(path.join(ROOT, SCAN_MAIN)).href);
const serverVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'package.json'), 'utf8')).version;
const readRecord = (file) => {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!VERSION_RE.test(r.version ?? '') || !INTEGRITY_RE.test(r.integrity ?? '') || !/^[0-9a-f]{40}$/.test(r.commit ?? '') || !/^[0-9a-f]{40}$/.test(r.serverTree ?? '')) throw new Error(`${file} is not a release-pack record`);
  return { ...r, tarball: path.resolve(path.dirname(file), r.file) };
};

/** The files `npm pack` would put in the package from server/ of this checkout (prepack copies run first). */
export function expectedFiles(root = ROOT) {
  const server = path.join(root, 'server');
  const copy = spawnSync(process.execPath, [path.join(server, 'scripts', 'copy-changelog.mjs')], { cwd: server, encoding: 'utf8' });
  if (copy.status !== 0) throw new Error(`prepack copies failed: ${copy.stderr}`);
  const dry = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], server);
  const info = parseNpmJson(dry.stdout ?? '');
  if (dry.status !== 0 || !info?.[0]?.files) throw new Error(`npm pack --dry-run failed: ${(dry.stderr || '').slice(-400)}`);
  return Object.fromEntries(info[0].files.map((f) => [f.path, fs.readFileSync(path.join(server, ...f.path.split('/')))]));
}

/** The regular files of a tarball as { relPath: Buffer }, through the scan action's own safe extractor. */
async function tarballFiles(bytes) {
  const { extractTarball } = await scan();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-release-pack-'));
  try {
    extractTarball(bytes, dir);
    const out = {};
    const walk = (rel) => { for (const n of fs.readdirSync(path.join(dir, rel))) { const r = rel ? `${rel}/${n}` : n; if (fs.statSync(path.join(dir, r)).isDirectory()) walk(r); else out[r] = fs.readFileSync(path.join(dir, r)); } };
    walk('');
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* ---------- commands ---------- */

async function cmdPack(args) {
  const outArg = args.indexOf('--out');
  const out = path.resolve(outArg >= 0 ? args[outArg + 1] : path.join(ROOT, '..', 'leeway-release-pack'));
  if (fs.existsSync(path.join(ROOT, '.git')) && fs.statSync(path.join(ROOT, '.git')).isFile()) die('this is a git worktree: pack from a regular clone (docs/releases/PACK-FIRST.md)');
  const dirty = git(['status', '--porcelain']);
  if (dirty) die(`the working tree is not clean:\n${dirty}`);
  const version = serverVersion();
  if (!VERSION_RE.test(version)) die(`server/package.json version ${version} is not a plain X.Y.Z`);
  fs.mkdirSync(out, { recursive: true });
  const p = npm(['pack', '--json', '--pack-destination', out], path.join(ROOT, 'server'));
  const info = parseNpmJson(p.stdout ?? '');
  if (p.status !== 0 || !info?.[0]?.filename) die(`npm pack failed: ${(p.stderr || '').slice(-800)}`);
  const file = path.join(out, path.basename(info[0].filename));
  const { integrityOf } = await scan();
  const integrity = integrityOf(fs.readFileSync(file));
  if (info[0].integrity !== integrity) die(`npm pack reported ${info[0].integrity}, the file hashes to ${integrity}`);
  if (git(['status', '--porcelain'])) die('npm pack changed tracked files (prepack): commit nothing, find out why');
  const record = { version, integrity, file: path.basename(file), commit: git(['rev-parse', 'HEAD']), serverTree: git(['rev-parse', 'HEAD:server']), files: info[0].files.length, packedWith: `npm ${npm(['--version'], ROOT).stdout.trim()}, Node ${process.versions.node}, ${process.platform}` };
  const recFile = `${file}.release.json`;
  fs.writeFileSync(recFile, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`packed leeway-mcp ${version}: ${file}\n  integrity ${integrity}\n  record    ${recFile}\nnext: node scripts/release-pack.mjs pin "${recFile}"`);
}

async function cmdPin(args) {
  if (!args[0]) die('pin takes <record.json>');
  const rec = readRecord(args[0]);
  const { integrityOf } = await scan();
  if (integrityOf(fs.readFileSync(rec.tarball)) !== rec.integrity) die(`${rec.tarball} no longer hashes to the recorded integrity`);
  if (git(['rev-parse', 'HEAD:server']) !== rec.serverTree) die('server/ in HEAD is not the server/ the tarball was packed from');
  const file = path.join(ROOT, SCAN_MAIN);
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, pinIntegrityText(before, rec.version, rec.integrity));
  const def = /export const DEFAULT_VERSION = '([^']+)';/.exec(before)?.[1];
  console.log(`pinned INTEGRITY['${rec.version}'] in ${SCAN_MAIN}${def !== rec.version ? `\n  note: DEFAULT_VERSION is ${def}, not ${rec.version}` : ''}`);
  console.log(`next:\n  node --test actions/leeway-scan/test/action.test.mjs\n  git commit -m "Leeway scan action: pin the leeway-mcp ${rec.version} tarball integrity" -- ${SCAN_MAIN.replace(/\\/g, '/')}\n  git tag -a v${rec.version} -m "Leeway MCP ${rec.version}"\n  node scripts/release-pack.mjs check "${args[0]}"`);
}

async function cmdCheck(args) {
  if (!args[0]) die('check takes <record.json>');
  const rec = readRecord(args[0]);
  const { integrityOf } = await scan();
  const problems = [];
  if (git(['status', '--porcelain'])) problems.push('the working tree is not clean');
  if (integrityOf(fs.readFileSync(rec.tarball)) !== rec.integrity) problems.push(`${rec.tarball} does not hash to the recorded integrity`);
  if (git(['rev-parse', 'HEAD:server']) !== rec.serverTree) problems.push('server/ in HEAD differs from the packed server/');
  const pinned = pinnedIntegrity(git(['show', `HEAD:${SCAN_MAIN.replace(/\\/g, '/')}`]), rec.version);
  if (pinned !== rec.integrity) problems.push(`HEAD's ${SCAN_MAIN} pins ${pinned ?? 'nothing'} for ${rec.version}, the tarball is ${rec.integrity}`);
  const tags = git(['tag', '--points-at', 'HEAD']).split('\n');
  if (!tags.includes(`v${rec.version}`)) problems.push(`HEAD carries no tag v${rec.version} (git tag -a v${rec.version} -m "Leeway MCP ${rec.version}")`);
  if (problems.length) die(`not ready to publish:\n  ${problems.join('\n  ')}`);
  console.log(`ready: HEAD ${git(['rev-parse', '--short', 'HEAD'])} (v${rec.version}) pins exactly this tarball.\npublish it (your npm login and 2FA):\n  npm publish "${rec.tarball}" --access public\nthen: node scripts/release-pack.mjs verify-published ${rec.version}, push main and the tag (docs/releases/PACK-FIRST.md)`);
}

async function cmdVerifyPublished(args) {
  const version = args[0];
  if (!VERSION_RE.test(version ?? '')) die('verify-published takes an X.Y.Z version');
  const regArg = args.indexOf('--registry');
  const registry = regArg >= 0 ? args[regArg + 1] : 'https://registry.npmjs.org/';
  const pinned = pinnedIntegrity(fs.readFileSync(path.join(ROOT, SCAN_MAIN), 'utf8'), version);
  if (!pinned) die(`${SCAN_MAIN} of this checkout pins no integrity for ${version}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-verify-published-'));
  try {
    const p = npm(['pack', `leeway-mcp@${version}`, '--json', '--pack-destination', dir, '--registry', registry], dir);
    const info = parseNpmJson(p.stdout ?? '');
    if (p.status !== 0 || !info?.[0]?.filename) die(`npm pack leeway-mcp@${version} failed: ${(p.stderr || '').slice(-400)}`);
    const bytes = fs.readFileSync(path.join(dir, path.basename(info[0].filename)));
    const { integrityOf } = await scan();
    const got = integrityOf(bytes);
    if (got !== pinned) die(`npm's leeway-mcp@${version} is ${got}, this commit pins ${pinned}`);
    const want = expectedFiles();
    const diffs = compareFiles(await tarballFiles(bytes), want);
    if (diffs.length) die(`npm's leeway-mcp@${version} is not this checkout's server/:\n  ${diffs.slice(0, 20).join('\n  ')}`);
    console.log(`npm's leeway-mcp@${version} is the tarball this commit pins (${got.slice(0, 19)}…), and its ${Object.keys(want).length} files are this checkout's server/`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const COMMANDS = { pack: cmdPack, pin: cmdPin, check: cmdCheck, 'verify-published': cmdVerifyPublished };

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!COMMANDS[cmd]) die(`usage: node scripts/release-pack.mjs ${Object.keys(COMMANDS).join('|')} ... (see the header of this file)`);
  await COMMANDS[cmd](rest).catch((e) => die(e.message));
}
