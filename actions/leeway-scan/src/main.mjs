#!/usr/bin/env node
// Leeway scan: a GitHub Action (composite, action.yml) that runs `leeway-mcp scan --repo` on the checkout and hands
// the SARIF to the upload step. This script:
//   1. checks the inputs (an exact leeway-mcp version, a fail-on level, a path inside the workspace);
//   2. installs leeway-mcp@<version> into a temp folder with --ignore-scripts and an allowlisted environment (no
//      token of the job, no LEEWAY_* of the runner, its own HOME and npm cache), unless leeway-command names a CLI;
//   3. runs the scan with an even smaller allowlisted environment: PATH, the OS basics, its own HOME and temp folders,
//      LEEWAY_CONFIG=none. GITHUB_TOKEN, ACTIONS_* and every other variable of the job never reach it;
//   4. prints the text report with workflow commands switched off (::stop-commands:: with a random token), so a file
//      or server name in the repository cannot become a workflow command;
//   5. rewrites the SARIF URIs to be relative to the repository root (when `path` is a subfolder) and sets the outputs;
//      the job summary holds counts and rule ids only, never a name from the repository.
// It exits 0 when it could run the scan (the composite's last step fails the job on findings), 2 on an error.
//
// Inputs come from INPUT_* (action.yml). Locally: INPUT_LEEWAY_COMMAND='["node","server/src/index.js"]' \
//   GITHUB_WORKSPACE=<repo> node actions/leeway-scan/src/main.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_VERSION = '1.4.0';
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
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
    leewayCommand: input('leeway-command', ''),
    maxFiles: input('max-files', ''),
    maxSeconds: input('max-seconds', ''),
    workspace: path.resolve(env.GITHUB_WORKSPACE || process.cwd()),
    tempRoot: env.RUNNER_TEMP || os.tmpdir(),
  };
}

/** Checks the inputs; returns a list of problems (empty when fine). */
export function checkInputs(inp) {
  const errors = [];
  if (!VERSION_RE.test(inp.leewayVersion)) errors.push(`leeway-version must be an exact version such as ${DEFAULT_VERSION} (got ${JSON.stringify(inp.leewayVersion.slice(0, 40))}): a moving tag like latest is not accepted, so a run is reproducible`);
  if (!FAIL_ON.includes(inp.failOn)) errors.push(`fail-on must be one of ${FAIL_ON.join(', ')}`);
  for (const [k, v] of [['max-files', inp.maxFiles], ['max-seconds', inp.maxSeconds]]) if (v && !/^[1-9]\d{0,8}$/.test(v)) errors.push(`${k} must be a whole number above 0`);
  const target = path.resolve(inp.workspace, inp.path);
  const rel = path.relative(inp.workspace, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) errors.push('path must be inside the workspace (the checkout)');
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
  if (kind === 'install') Object.assign(env, { npm_config_cache: path.join(root, 'npm-cache'), npm_config_userconfig: path.join(root, 'npmrc'), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' });
  return env;
}

/** Installs leeway-mcp@<version> into <root>/pkg (no scripts, no dev dependencies); returns the CLI command line. */
export function installLeeway(version, root, base, { log = () => {} } = {}) {
  if (!VERSION_RE.test(version)) throw new Error('leeway-version must be an exact version');
  const prefix = path.join(root, 'pkg');
  fs.mkdirSync(prefix, { recursive: true });
  fs.writeFileSync(path.join(prefix, 'package.json'), '{"private":true}\n');
  fs.writeFileSync(path.join(root, 'npmrc'), '');
  log(`installing leeway-mcp@${version} (--ignore-scripts)`);
  const args = ['install', '--prefix', prefix, '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--loglevel=error', `leeway-mcp@${version}`];
  const env = childEnv(root, base, 'install');
  // npm is npm.cmd on Windows, which only a shell runs: one command line, the prefix quoted (the version is checked above)
  const r = process.platform === 'win32'
    ? spawnSync(['npm', ...args.map((a) => (a === prefix ? `"${a}"` : a))].join(' '), { encoding: 'utf8', shell: true, timeout: 300000, env, cwd: prefix })
    : spawnSync('npm', args, { encoding: 'utf8', timeout: 300000, env, cwd: prefix });
  if (r.status !== 0) throw new Error(`npm install leeway-mcp@${version} failed: ${(r.stderr || r.stdout || String(r.error ?? '')).trim().slice(-1500)}`);
  const pkgDir = path.join(prefix, 'node_modules', 'leeway-mcp');
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  if (pkg.version !== version) throw new Error(`npm installed leeway-mcp ${pkg.version}, not ${version}`);
  return [process.execPath, path.join(pkgDir, 'src', 'index.js')];
}

/** The CLI command line of leeway-command: a JSON array, or words separated by spaces ("node" is this Node). */
export function parseCommand(s, workspace) {
  const words = s.startsWith('[') ? JSON.parse(s) : s.split(/\s+/);
  if (!Array.isArray(words) || !words.length || !words.every((w) => typeof w === 'string' && w)) throw new Error('leeway-command must be a JSON array of strings or words separated by spaces');
  return words.map((x, i) => (i === 0 && x === 'node' ? process.execPath : i > 0 && !x.startsWith('-') && !path.isAbsolute(x) && fs.existsSync(path.resolve(workspace, x)) ? path.resolve(workspace, x) : x));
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
    setOutputs(env, { result: 'error', 'exit-code': 2, 'sarif-file': '', findings: '' });
    return { code: 2, result: 'error' };
  }
  const root = fs.mkdtempSync(path.join(inp.tempRoot, 'leeway-scan-'));
  const target = path.resolve(inp.workspace, inp.path);
  const relDir = path.relative(inp.workspace, target).replace(/\\/g, '/');
  try {
    const command = inp.leewayCommand ? parseCommand(inp.leewayCommand, inp.workspace) : installLeeway(inp.leewayVersion, root, env, { log });
    const sarifFile = path.join(root, 'leeway-scan.sarif');
    const args = ['scan', '--repo', target, '--format', 'text', '--sarif', sarifFile, '--fail-on', inp.failOn,
      ...(inp.maxFiles ? ['--max-files', inp.maxFiles] : []), ...(inp.maxSeconds ? ['--max-seconds', inp.maxSeconds] : [])];
    const timeout = ((Number(inp.maxSeconds) || 120) + 120) * 1000;
    const r = spawnSync(command[0], [...command.slice(1), ...args], { cwd: root, env: childEnv(path.join(root, 'cli'), env, 'scan'), encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    log('::group::Leeway scan report');
    logUntrusted(log, `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`);
    log('::endgroup::');
    const status = r.status;
    if (status !== 0 && status !== 1) {
      log(`::error title=Leeway scan::${escapeData(r.error ? `the scan did not run: ${r.error.code || r.error.message}` : `the scan stopped with exit code ${status ?? 'none (timed out)'}; the report above says why`)}`);
      setOutputs(env, { result: 'error', 'exit-code': status ?? 2, 'sarif-file': '', findings: '' });
      return { code: 0, result: 'error' };
    }
    let doc;
    try { doc = JSON.parse(fs.readFileSync(sarifFile, 'utf8')); } catch (e) { throw new Error(`the scan wrote no readable SARIF file (${e.code || e.message})`); }
    if (doc.version !== '2.1.0' || !Array.isArray(doc.runs)) throw new Error('the scan wrote a SARIF file of an unknown version');
    rebaseSarif(doc, relDir);
    const upload = path.join(inp.tempRoot, `leeway-scan-${crypto.randomBytes(6).toString('hex')}.sarif`);
    fs.writeFileSync(upload, `${JSON.stringify(doc, null, 2).replace(/##\[/g, '##\\u005b')}\n`, { flag: 'wx' });
    const c = countSarif(doc);
    const result = status === 0 ? 'pass' : 'fail';
    setOutputs(env, { result, 'exit-code': status, 'sarif-file': upload, findings: c.total, critical: c.by.critical, high: c.by.high, medium: c.by.medium, low: c.by.low });
    if (env.GITHUB_STEP_SUMMARY) {
      const rows = Object.entries(c.rules).sort().map(([id, n]) => `| [${id}](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCAN.md#${id.toLowerCase()}) | ${n} |`);
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [
        `### Leeway scan: ${result === 'pass' ? 'passed' : `findings at ${inp.failOn} or above`}`,
        '',
        `${c.total} finding${c.total === 1 ? '' : 's'}: ${SEVERITIES.map((s) => `${c.by[s]} ${s}`).join(', ')}. Fail on: ${inp.failOn}.${c.complete ? '' : ' **The scan stopped at a limit: see the log.**'}`,
        '',
        ...(rows.length ? ['| Rule | Findings |', '|---|---|', ...rows, ''] : []),
        'File names and details are in the log and in code scanning (when the SARIF upload ran). Heuristic: it reads what files say; it is not a security audit.',
        '',
      ].join('\n'));
    }
    return { code: 0, result };
  } catch (e) {
    log(`::error title=Leeway scan::${escapeData(e.message)}`);
    setOutputs(env, { result: 'error', 'exit-code': 2, 'sarif-file': '', findings: '' });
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
