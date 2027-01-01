#!/usr/bin/env node
// Leeway scan: a GitHub Action (composite, action.yml) that runs `leeway-mcp scan --repo` on the checkout and hands
// the SARIF to the upload step. This script:
//   1. checks the inputs (an exact leeway-mcp version with a pinned tarball integrity, a fail-on level, a path whose
//      real location is inside the workspace, leeway-command only as absolute paths outside the workspace by their real
//      location, whatever the event, and never on a pull request event);
//   2. fetches the leeway-mcp@<version> tarball with `npm pack` (explicit --registry, empty global and user npmrc, an
//      allowlisted environment), checks its sha512 against the integrity pinned here, and unpacks it itself (regular
//      files under package/ only). Nothing is installed: the scan is dependency-free (Node built-ins only) and runs
//      from the tarball's src/scan-entry.js, so no dependency of leeway-mcp is ever resolved or loaded;
//   3. runs the scan with an even smaller allowlisted environment: PATH, the OS basics, its own HOME and temp folders,
//      LEEWAY_CONFIG=none. GITHUB_TOKEN, ACTIONS_* and every other variable of the job never reach it;
//   4. prints the text report with workflow commands switched off (::stop-commands:: with a random token), so a file
//      or server name in the repository cannot become a workflow command;
//   5. rewrites the SARIF URIs to be relative to the repository root (when `path` is a subfolder) and sets the outputs;
//      the job summary holds counts and rule ids only, never a name from the repository.
// It exits 0 when it could run the scan (the composite's last step fails the job on findings or an incomplete scan,
// through the fail-job output), 2 on an error.
//
// Inputs come from INPUT_* (action.yml). Locally: INPUT_LEEWAY_COMMAND='["node","/abs/path/server/src/index.js"]' \
//   GITHUB_WORKSPACE=<repo> node actions/leeway-scan/src/main.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_VERSION = '1.14.0';
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';
// The sha512 integrity (npm's dist.integrity: `npm view leeway-mcp@<version> dist.integrity`) of every leeway-mcp
// tarball this release of the action accepts. A version is filled in once it is published (the release checklist):
// until then it can only run with the leeway-integrity input (or leeway-command).
export const INTEGRITY = Object.freeze({
  '1.4.0': 'sha512-9zbtNXV2LdF1ztxeydBNu5uwtWFCAXbPf7Ud+lD2X/WwZdy8qHddydVgHSEGkMpGEa83Em30RLD4VhQAdyacIg==',
  '1.5.1': 'sha512-Poji2++hn5m5KfVGgYR1EtCdOe//lcF4g3uaXJq2OSoBKb0PmkKLpQh/mpLxwitflfTQZvBW7exUwJS6iCjTuQ==',
  '1.5.2': 'sha512-XqqqyDkyhk+KFzHmb8nar25eWp5oV1mKgcoPW53S5t1J8ozfUiJO23kmZT8GEtLMbQwmyBcXxRAwSwxo/vPxBQ==',
  '1.5.3': 'sha512-qUpcsE2V0xkg0O4dP27ZamjyRrvuBydgt3PkonR9lvkQWGodYQFBs3tFDYRJvrUofVqDsZcSN8K4m0opTtPW2Q==',
  '1.5.4': 'sha512-btEgmLs4SdscsP0a4dLNsnro1h1QSr5t3/pWbaiYEhfpx+sbLUtCiu3khC11hFLzUYm7wEcUvXkRlJGbE9dTaA==',
  '1.9.0': 'sha512-Uf1dNOcOlC+yzLr6LIKcRjT8lWAkex1dwGfMw05K6GLIU5AGDrViK6vul3Q9rGBiGgxkwEhuhZT83Uz+hviukA==',
  '1.9.1': 'sha512-d9EQNab5wLdTsca1s2V23HDMs53NaNA4DYvTjOGmIkxWRJ4JBB5Hp5tDEJGd8KCX1lnAdn5NHO78DWQgbwFWJQ==',
  '1.14.0': 'sha512-wxLHmFK20QV3XNbcYykZjzu6SqGR4rE2CTYCEy08VToj/gomPZoBHwyXMONjBHTh0giqHJHDcbBBuYz2rY7paA==',
});
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
const REGISTRY_RE = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;
const FAIL_ON = ['critical', 'high', 'medium', 'low', 'none'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/** Workflow-command data escaping (the runner's own rules: % CR LF). */
export const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export function readInputs(env) {
  const input = (name, def = '') => { const v = env[`INPUT_${name.toUpperCase().replace(/[ -]/g, '_')}`]; return v != null && v.trim() !== '' ? v.trim() : def; };
  return {
    path: input('path', '.'),
    failOn: input('fail-on', 'high').toLowerCase(),
    leewayVersion: input('leeway-version', DEFAULT_VERSION),
    leewayIntegrity: input('leeway-integrity', ''),
    registry: input('npm-registry', DEFAULT_REGISTRY),
    leewayCommand: input('leeway-command', ''),
    maxFiles: input('max-files', ''),
    maxSeconds: input('max-seconds', ''),
    allowIncomplete: input('allow-incomplete', 'false').toLowerCase(),
    category: input('category', ''),
    event: env.GITHUB_EVENT_NAME || '',
    workspace: path.resolve(env.GITHUB_WORKSPACE || process.cwd()),
    tempRoot: env.RUNNER_TEMP || os.tmpdir(),
  };
}

/** The pinned integrity of a version: this action's table, else the leeway-integrity input. */
export const integrityFor = (inp) => (Object.prototype.hasOwnProperty.call(INTEGRITY, inp.leewayVersion) ? INTEGRITY[inp.leewayVersion] : inp.leewayIntegrity || null);

const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const within = (child, parent) => { const rel = path.relative(parent, child); return norm(child) === norm(parent) || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)); };

/** The real location of p: the real path of its deepest existing folder or file, plus the rest of p. */
export function realLocation(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...[...rest].reverse()); } catch { /* not there: try the parent */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur));
    cur = up;
  }
}

/** Checks the inputs; returns a list of problems (empty when fine). */
export function checkInputs(inp) {
  const errors = [];
  if (!VERSION_RE.test(inp.leewayVersion)) errors.push(`leeway-version must be an exact version such as ${DEFAULT_VERSION} (got ${JSON.stringify(inp.leewayVersion.slice(0, 40))}): a moving tag like latest is not accepted, so a run is reproducible`);
  if (!FAIL_ON.includes(inp.failOn)) errors.push(`fail-on must be one of ${FAIL_ON.join(', ')}`);
  for (const [k, v] of [['max-files', inp.maxFiles], ['max-seconds', inp.maxSeconds]]) if (v && !/^[1-9]\d{0,8}$/.test(v)) errors.push(`${k} must be a whole number above 0`);
  if (!['true', 'false'].includes(inp.allowIncomplete)) errors.push('allow-incomplete must be true or false');
  if (inp.category && !/^[A-Za-z0-9._/-]{1,100}$/.test(inp.category)) errors.push('category may hold letters, digits, . _ / - only');
  if (inp.leewayCommand) {
    // the CLI that scans must not come from the code under review: a pull request can change any file of the checkout
    if (/^pull_request/.test(inp.event)) errors.push(`leeway-command is refused on ${inp.event} events: on a pull request the checkout is the pull request's code, which would then replace the scanner. Use leeway-version`);
    let words = null;
    try { words = parseCommand(inp.leewayCommand); } catch (e) { errors.push(e.message); }
    // whatever the event: the checkout can hold code under review (an issue_comment or workflow_run job may check out a
    // pull request), so no item may lie inside the workspace, by its path or by its real location (a link into it)
    const realWs = realLocation(inp.workspace);
    const inWs = (words ?? []).map((w, i) => (within(path.resolve(w), inp.workspace) || within(realLocation(w), realWs) ? i + 1 : 0)).filter(Boolean);
    if (inWs.length) errors.push(`leeway-command must not name anything inside the workspace (the checkout), by its path or its real location (item ${inWs.join(', ')}): the checkout may hold the code under review. Put the CLI outside it (for example under RUNNER_TEMP) or use leeway-version`);
  } else {
    if (inp.leewayIntegrity && !INTEGRITY_RE.test(inp.leewayIntegrity)) errors.push('leeway-integrity must be a sha512 integrity as npm prints it (sha512-<88 base64 characters>)');
    else if (VERSION_RE.test(inp.leewayVersion) && !integrityFor(inp)) errors.push(`leeway-mcp ${inp.leewayVersion} has no pinned tarball integrity in this release of the action${Object.keys(INTEGRITY).length ? ` (it pins ${Object.keys(INTEGRITY).join(', ')})` : ''}: set leeway-integrity to \`npm view leeway-mcp@${inp.leewayVersion} dist.integrity\`, or use a version it pins`);
    if (!REGISTRY_RE.test(inp.registry)) errors.push('npm-registry must be an https:// URL (host, optional port and path; no user info, query or spaces)');
  }
  const target = path.resolve(inp.workspace, inp.path);
  if (!within(target, inp.workspace)) errors.push('path must be inside the workspace (the checkout)');
  else {
    // the real location too: a symlink or junction inside the checkout must not lead the scan out of it
    let realTarget = null, realWs = null;
    try { realWs = fs.realpathSync.native(inp.workspace); realTarget = fs.realpathSync.native(target); } catch (e) { errors.push(`path ${JSON.stringify(inp.path.slice(0, 80))} cannot be scanned (${e.code || e.message})`); }
    if (realTarget && realWs && !within(realTarget, realWs)) errors.push('path must be inside the workspace (the checkout): it is a link to a folder outside it');
  }
  return errors;
}

// the variables a CLI on Linux, macOS or Windows needs to start, and nothing else of the job
const BASE_KEYS = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'SystemDrive', 'SYSTEMDRIVE', 'LANG', 'LC_ALL', 'TZ'];
// npm behind a proxy (self-hosted runners) needs these to install; the scan itself opens no connection
const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'];
/**
 * The environment of a child: an allowlist of the job's variables plus its own home, temp and npm folders under
 * `root`. `kind` 'install' also keeps the proxy variables.
 */
export function childEnv(root, base, kind = 'scan') {
  const home = path.join(root, 'home'), tmp = path.join(root, 'tmp');
  for (const d of [home, tmp, path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming'), path.join(root, 'npm-cache')]) fs.mkdirSync(d, { recursive: true });
  const keep = kind === 'install' ? [...BASE_KEYS, ...PROXY_KEYS] : BASE_KEYS;
  const env = {};
  for (const k of keep) if (typeof base[k] === 'string') env[k] = base[k];
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: tmp, TMP: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
    LEEWAY_CONFIG: 'none', NO_COLOR: '1',
  });
  if (kind === 'install') {
    for (const f of ['npmrc', 'npmrc-global']) if (!fs.existsSync(path.join(root, f))) fs.writeFileSync(path.join(root, f), '');
    // empty user and global npmrc: no registry, token or script setting of the runner applies
    Object.assign(env, { npm_config_cache: path.join(root, 'npm-cache'), npm_config_userconfig: path.join(root, 'npmrc'), npm_config_globalconfig: path.join(root, 'npmrc-global'), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' });
  }
  return env;
}

/** `npm pack leeway-mcp@<version>` into dir (no install, no script); returns the tarball path. */
export function npmPack(version, dir, env, registry) {
  if (!VERSION_RE.test(version) || !REGISTRY_RE.test(registry)) throw new Error('bad version or registry');
  const args = ['pack', `leeway-mcp@${version}`, '--pack-destination', dir, `--registry=${registry}`, '--ignore-scripts', '--loglevel=error'];
  // npm is npm.cmd on Windows, which only a shell runs: one command line, the folder quoted (version and registry are
  // checked against strict patterns above)
  const r = process.platform === 'win32'
    ? spawnSync(['npm', ...args.map((x) => (x === dir ? `"${x}"` : x))].join(' '), { encoding: 'utf8', shell: true, timeout: 300000, env, cwd: dir })
    : spawnSync('npm', args, { encoding: 'utf8', timeout: 300000, env, cwd: dir });
  if (r.status !== 0) throw new Error(`npm pack leeway-mcp@${version} failed: ${(r.stderr || r.stdout || String(r.error ?? '')).trim().slice(-1500)}`);
  const tgz = fs.readdirSync(dir).filter((f) => f.endsWith('.tgz'));
  if (tgz.length !== 1) throw new Error(`npm pack leeway-mcp@${version} left ${tgz.length} tarballs`);
  return path.join(dir, tgz[0]);
}

/** sha512 integrity of bytes, as npm writes it. */
export const integrityOf = (buf) => `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;

/**
 * Unpacks the regular files under package/ of an npm tarball (gzip + ustar/pax) into dest. Links, devices and every
 * other entry type are skipped; a path with .., an absolute path, a drive letter or a backslash is refused.
 */
export function extractTarball(gz, dest) {
  const tar = zlib.gunzipSync(gz, { maxOutputLength: 256 * 1024 * 1024 });
  let off = 0, paxPath = null, count = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const str = (from, to) => { const x = h.subarray(from, to); const z = x.indexOf(0); return x.subarray(0, z < 0 ? x.length : z).toString('utf8'); };
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (parseInt(str(148, 156).trim(), 8) !== sum) throw new Error('the tarball has a bad header checksum');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || off + 512 + size > tar.length) throw new Error('the tarball has a bad entry size');
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const prefix = str(257, 262) === 'ustar' ? str(345, 500) : '';
    let name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); paxPath = m ? m[1] : null; continue; }
    if (type === 'g') continue;
    if (paxPath !== null) { name = paxPath; paxPath = null; }
    if (type !== '0') continue;
    if (!name.startsWith('package/')) continue;
    const rel = name.slice('package/'.length);
    const parts = rel.split('/');
    if (!rel || /[\\:<>|"?*\x00-\x1f]/.test(rel) || parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`the tarball holds an unsafe path (${JSON.stringify(rel.slice(0, 80))})`);
    const out = path.join(dest, ...parts);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body, { flag: 'wx' });
    count++;
  }
  if (!count) throw new Error('the tarball holds no file');
  return count;
}

/**
 * Fetches leeway-mcp@<version> (npm pack), checks the tarball against its pinned integrity and unpacks it into
 * <root>/pkg. Returns the command line of its dependency-free scan entry. `pack` replaces npm pack in tests.
 */
export function installLeeway(version, root, base, { log = () => {}, integrity, registry = DEFAULT_REGISTRY, pack = npmPack } = {}) {
  if (!VERSION_RE.test(version)) throw new Error('leeway-version must be an exact version');
  if (!INTEGRITY_RE.test(integrity ?? '')) throw new Error(`no pinned integrity for leeway-mcp ${version}`);
  const dir = path.join(root, 'pack');
  fs.mkdirSync(dir, { recursive: true });
  log(`fetching leeway-mcp@${version} from ${registry} (npm pack; nothing is installed)`);
  const tgz = pack(version, dir, childEnv(root, base, 'install'), registry);
  const bytes = fs.readFileSync(tgz);
  const got = integrityOf(bytes);
  if (got !== integrity) throw new Error(`the leeway-mcp ${version} tarball does not match its pinned integrity (expected ${integrity.slice(0, 19)}…, got ${got.slice(0, 19)}…): not run`);
  const pkgDir = path.join(root, 'pkg');
  extractTarball(bytes, pkgDir);
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')); } catch { /* checked below */ }
  if (pkg?.name !== 'leeway-mcp' || pkg.version !== version) throw new Error(`the tarball is not leeway-mcp ${version}`);
  const entry = path.join(pkgDir, 'src', 'scan-entry.js');
  if (!fs.existsSync(entry)) throw new Error(`leeway-mcp ${version} has no scan entry (src/scan-entry.js): scan --repo needs 1.4.0 or later`);
  log(`leeway-mcp ${version}: integrity ${got.slice(0, 19)}… matches`);
  return [process.execPath, entry];
}

/**
 * The CLI command line of leeway-command: a JSON array whose items are absolute paths ("node" as the first item is
 * this Node). Nothing is resolved against the workspace, so no file of the checkout can stand in for a word.
 */
export function parseCommand(s) {
  let words = null;
  try { words = String(s).trim().startsWith('[') ? JSON.parse(s) : null; } catch { /* checked below */ }
  if (!Array.isArray(words) || !words.length || !words.every((w) => typeof w === 'string' && w)) throw new Error('leeway-command must be a JSON array of absolute paths, for example ["node", "/path/to/leeway-mcp/server/src/index.js"]');
  const bad = words.filter((w, i) => !(i === 0 && w === 'node') && !path.isAbsolute(w));
  if (bad.length) throw new Error(`leeway-command items must be absolute paths (${JSON.stringify(bad[0].slice(0, 60))} is not)`);
  return words.map((x, i) => (i === 0 && x === 'node' ? process.execPath : x));
}

/** Logs untrusted text with workflow commands switched off, so a line of it cannot be read as one. */
export function logUntrusted(log, text) {
  const token = `leeway-${crypto.randomBytes(16).toString('hex')}`;
  log(`::stop-commands::${token}`);
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) log(line);
  log(`::${token}::`);
}

function setOutputs(env, o) {
  if (!env.GITHUB_OUTPUT) return;
  const lines = [];
  for (const [k, v] of Object.entries(o)) {
    const s = String(v ?? '');
    if (/[\r\n]/.test(s)) throw new Error(`output ${k} has a line break`);
    lines.push(`${k}=${s}`);
  }
  fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

/** URIs of the SARIF relative to the repository root, when the scanned folder is a subfolder of it. */
export function rebaseSarif(doc, relDir) {
  const prefix = relDir && relDir !== '.' ? relDir.split(/[\\/]+/).filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/') : '';
  if (!prefix) return doc;
  for (const run of doc.runs ?? []) for (const r of run.results ?? []) for (const l of r.locations ?? []) {
    const a = l.physicalLocation?.artifactLocation;
    if (a && typeof a.uri === 'string') a.uri = `${prefix}/${a.uri}`;
  }
  return doc;
}

/** Counts by severity and by rule (ids only: never a file or server name from the repository). */
export function countSarif(doc) {
  const by = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  const rules = {};
  for (const r of doc.runs?.[0]?.results ?? []) {
    const sev = SEVERITIES.includes(r.properties?.severity) ? r.properties.severity : 'low';
    by[sev]++;
    if (/^LW\d{3}$/.test(r.ruleId)) rules[r.ruleId] = (rules[r.ruleId] ?? 0) + 1;
  }
  return { total: Object.values(by).reduce((a, b) => a + b, 0), by, rules, complete: doc.runs?.[0]?.properties?.complete !== false };
}

/**
 * The whole step. @returns {{code: number, result: string}}
 * @param {{env?: object, log?: Function}} o
 */
export function run({ env = process.env, log = (s) => process.stdout.write(`${s}\n`) } = {}) {
  const inp = readInputs(env);
  const problems = checkInputs(inp);
  if (problems.length) {
    for (const p of problems) log(`::error title=Leeway scan::${escapeData(p)}`);
    setOutputs(env, { result: 'error', 'exit-code': 2, 'sarif-file': '', findings: '', 'fail-job': 'true' });
    return { code: 2, result: 'error' };
  }
  const root = fs.mkdtempSync(path.join(inp.tempRoot, 'leeway-scan-'));
  const target = path.resolve(inp.workspace, inp.path);
  const relDir = path.relative(inp.workspace, target).replace(/\\/g, '/');
  const allowIncomplete = inp.allowIncomplete === 'true';
  const category = inp.category || (relDir && relDir !== '.' ? `leeway-scan/${relDir.replace(/[^A-Za-z0-9._/-]/g, '_')}`.slice(0, 100) : 'leeway-scan');
  const failed = (o) => setOutputs(env, { result: 'error', 'exit-code': 2, 'sarif-file': '', findings: '', category, 'fail-job': 'true', ...o });
  try {
    // actions/checkout keeps the job token in .git/config unless persist-credentials: false (the scan never reads .git,
    // but nothing in the job should be able to find it)
    try { if (/extraheader/i.test(fs.readFileSync(path.join(inp.workspace, '.git', 'config'), 'utf8').slice(0, 65536))) log('::warning title=Leeway scan::The checkout keeps the job token in .git/config: set persist-credentials: false on actions/checkout (README, Usage)'); } catch { /* no .git/config */ }
    const command = inp.leewayCommand ? parseCommand(inp.leewayCommand) : installLeeway(inp.leewayVersion, root, env, { log, integrity: integrityFor(inp), registry: inp.registry });
    const sarifFile = path.join(root, 'leeway-scan.sarif');
    const args = ['scan', '--repo', target, '--format', 'text', '--sarif', sarifFile, '--fail-on', inp.failOn,
      ...(inp.maxFiles ? ['--max-files', inp.maxFiles] : []), ...(inp.maxSeconds ? ['--max-seconds', inp.maxSeconds] : []), ...(allowIncomplete ? ['--allow-incomplete'] : [])];
    const timeout = ((Number(inp.maxSeconds) || 120) + 120) * 1000;
    const r = spawnSync(command[0], [...command.slice(1), ...args], { cwd: root, env: childEnv(path.join(root, 'cli'), env, 'scan'), encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    log('::group::Leeway scan report');
    logUntrusted(log, `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`);
    log('::endgroup::');
    const status = r.status;
    if (status !== 0 && status !== 1 && status !== 3) {
      log(`::error title=Leeway scan::${escapeData(r.error ? `the scan did not run: ${r.error.code || r.error.message}` : `the scan stopped with exit code ${status ?? 'none (timed out)'}; the report above says why`)}`);
      failed({ 'exit-code': status ?? 2 });
      return { code: 0, result: 'error' };
    }
    let doc;
    try { doc = JSON.parse(fs.readFileSync(sarifFile, 'utf8')); } catch (e) { throw new Error(`the scan wrote no readable SARIF file (${e.code || e.message})`); }
    if (doc.version !== '2.1.0' || !Array.isArray(doc.runs)) throw new Error('the scan wrote a SARIF file of an unknown version');
    rebaseSarif(doc, relDir);
    const upload = path.join(inp.tempRoot, `leeway-scan-${crypto.randomBytes(6).toString('hex')}.sarif`);
    fs.writeFileSync(upload, `${JSON.stringify(doc, null, 2).replace(/##\[/g, '##\\u005b')}\n`, { flag: 'wx' });
    const c = countSarif(doc);
    // fail: findings at or above fail-on; incomplete: the scan did not cover the repository (exit 3, or exit 0 with
    // allow-incomplete); the job fails on both, unless allow-incomplete accepts an incomplete scan
    const result = status === 1 ? 'fail' : status === 3 || !c.complete ? 'incomplete' : 'pass';
    const failJob = result === 'fail' || (result === 'incomplete' && !allowIncomplete);
    setOutputs(env, { result, 'exit-code': status, 'sarif-file': upload, findings: c.total, critical: c.by.critical, high: c.by.high, medium: c.by.medium, low: c.by.low, category, 'fail-job': String(failJob) });
    if (env.GITHUB_STEP_SUMMARY) {
      const rows = Object.entries(c.rules).sort().map(([id, n]) => `| [${id}](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCAN.md#${id.toLowerCase()}) | ${n} |`);
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [
        `### Leeway scan: ${result === 'pass' ? 'passed' : result === 'fail' ? `findings at ${inp.failOn} or above` : `incomplete${allowIncomplete ? ' (accepted: allow-incomplete)' : ''}`}`,
        '',
        `${c.total} finding${c.total === 1 ? '' : 's'}: ${SEVERITIES.map((s) => `${c.by[s]} ${s}`).join(', ')}. Fail on: ${inp.failOn}.${c.complete ? '' : ' **The scan is incomplete (a limit, or an MCP config, skill or env file it could not read): see the log.**'}`,
        '',
        ...(rows.length ? ['| Rule | Findings |', '|---|---|', ...rows, ''] : []),
        'File names and details are in the log and in code scanning (when the SARIF upload ran). Heuristic: it reads what files say; it is not a security audit.',
        '',
      ].join('\n'));
    }
    return { code: 0, result, failJob };
  } catch (e) {
    log(`::error title=Leeway scan::${escapeData(e.message)}`);
    failed({});
    return { code: 2, result: 'error' };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 18 || (major === 18 && minor < 17)) { console.log(`::error::Leeway scan needs Node 18.17 or later (found ${process.versions.node}); set the node-version input`); process.exit(2); }
  process.exitCode = run().code;
}
