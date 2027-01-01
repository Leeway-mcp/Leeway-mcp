// Runs the leeway-mcp CLI (`policy check --json`, `policy test`, `policy replay --json`) in an isolated environment:
// its own HOME and state paths under the action's temp folder, LEEWAY_CONFIG=none, and from the runner's environment
// only what a process needs to start (an allowlist: no INPUT_GITHUB_TOKEN, GITHUB_*, ACTIONS_*, RUNNER_*, NODE_OPTIONS
// or LEEWAY_*), so nothing the job set, no token, and no ~/.leeway-mcp of a self-hosted runner reaches the CLI.
// npm, which installs the CLI, gets the same allowlist plus its own settings (npm_config_*, proxies, CA certificates).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSION_RE = /^(latest|next|\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/;
// The leeway-mcp release this action is tested with, and the default of its `leeway-version` input (action.yml says
// the same; test/export.test.mjs checks both). An exact version, never `latest`: a new leeway-mcp release cannot
// change what an unchanged workflow checks, and a compromised `latest` on npm is not picked up by default.
export const DEFAULT_LEEWAY_VERSION = '1.14.0';
/** engine/package.json + engine/package-lock.json: leeway-mcp@DEFAULT_LEEWAY_VERSION with every dependency locked. */
export const ENGINE_LOCK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engine');

/** Variables of the runner a child process may see (compared upper-case): what Node, npm and a shell need to start. */
export const PASS_ENV = Object.freeze(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TERM']);
/** For npm only, on top of PASS_ENV: its home and config, proxies and CA certificates of a self-hosted runner. */
const NPM_ENV = /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|NPM_CONFIG_[A-Z0-9_]+|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/;
const pick = (base, allow) => Object.fromEntries(Object.entries(base).filter(([k, v]) => v !== undefined && allow(k.toUpperCase())));
/** The runner's environment reduced to PASS_ENV (and, for npm, NPM_ENV). */
export const passEnv = (base = process.env, { npm = false } = {}) => pick(base, (k) => PASS_ENV.includes(k) || (npm && NPM_ENV.test(k)));

/** The environment the CLI runs in. */
export function isolatedEnv(root, base = process.env) {
  const home = path.join(root, 'home'), state = path.join(root, 'state');
  for (const d of [home, state, path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
  const env = passEnv(base);
  return Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(state, 'ledger.json'),
    LEEWAY_GRANTS: path.join(state, 'grants.json'),
    LEEWAY_APPROVALS: path.join(state, 'approvals.json'),
    LEEWAY_SESSIONS: path.join(state, 'sessions.json'),
    NO_COLOR: '1',
  });
}

/** The locked engine (engine/package.json and package-lock.json) when it pins exactly `version`, else null. */
export function lockedEngine(version, dir = ENGINE_LOCK_DIR) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    if (pkg.dependencies?.['leeway-mcp'] !== version || lock.packages?.['node_modules/leeway-mcp']?.version !== version || lock.packages?.['']?.dependencies?.['leeway-mcp'] !== version) return null;
    return { dir, pkg, lock };
  } catch { return null; }
}

/**
 * Installs leeway-mcp@<version> into `<root>/pkg` (no scripts, no dev dependencies) and returns the command that runs
 * its CLI with this Node, plus the version npm resolved. The default version installs with `npm ci` from the action's
 * engine/package-lock.json, so every dependency of leeway-mcp is the locked one (with its integrity); another version
 * is a plain `npm install`, where only leeway-mcp itself is pinned.
 */
export function installLeeway(version, root, { log = () => {}, base = process.env, engineDir = ENGINE_LOCK_DIR } = {}) {
  if (!VERSION_RE.test(version)) throw new Error(`leeway-version must be latest, next or a version like 1.3.0 (got ${JSON.stringify(version)})`);
  const prefix = path.join(root, 'pkg');
  fs.mkdirSync(prefix, { recursive: true });
  const locked = lockedEngine(version, engineDir);
  let args;
  if (locked) {
    fs.copyFileSync(path.join(locked.dir, 'package.json'), path.join(prefix, 'package.json'));
    fs.copyFileSync(path.join(locked.dir, 'package-lock.json'), path.join(prefix, 'package-lock.json'));
    log(`installing leeway-mcp@${version} from the action's lockfile (npm ci)`);
    args = ['ci', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--loglevel=error'];
  } else {
    fs.writeFileSync(path.join(prefix, 'package.json'), '{"private":true}\n');
    log(`installing leeway-mcp@${version} (not the action's locked version: its dependencies are resolved by npm now)`);
    args = ['install', '--prefix', prefix, '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--loglevel=error', `leeway-mcp@${version}`];
  }
  const env = passEnv(base, { npm: true });
  // npm is npm.cmd on Windows, which only a shell runs: one command line, the prefix quoted (the version is checked above)
  const r = process.platform === 'win32'
    ? spawnSync(args.map((a) => (a === prefix ? `"${a}"` : a)).reduce((line, a) => `${line} ${a}`, 'npm'), { encoding: 'utf8', shell: true, timeout: 300000, env })
    : spawnSync('npm', args, { encoding: 'utf8', timeout: 300000, env });
  if (r.status !== 0) throw new Error(`npm install leeway-mcp@${version} failed: ${(r.stderr || r.stdout || String(r.error ?? '')).trim().slice(-2000)}`);
  const pkgDir = path.join(prefix, 'node_modules', 'leeway-mcp');
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  return { command: [process.execPath, path.join(pkgDir, 'src', 'index.js')], version: pkg.version };
}

/** A runner for one CLI command line (an array: executable, then its first arguments). */
export function leewayRunner(command, env, { cwd = process.cwd(), timeout = 120000 } = {}) {
  // asynchronous, so that the base and the head version are checked (and replayed) side by side
  const run = (args) => new Promise((resolve, reject) => {
    const p = spawn(command[0], [...command.slice(1), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    let size = 0;
    const take = (list) => (d) => { size += d.length; if (size > 64 * 1024 * 1024) p.kill(); else list.push(d); };
    p.stdout.on('data', take(out));
    p.stderr.on('data', take(err));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; p.kill(); }, timeout);
    p.on('error', (e) => { clearTimeout(timer); reject(new Error(`could not run ${command.join(' ')}: ${e.message}`)); });
    p.on('close', (status) => { clearTimeout(timer); resolve({ status: timedOut ? null : status, stdout: Buffer.concat(out).toString('utf8'), stderr: `${Buffer.concat(err).toString('utf8')}${timedOut ? `
leeway-mcp ${args.slice(0, 2).join(' ')} did not finish within ${timeout / 1000} s and was stopped` : ''}` }); });
  });
  return {
    async version() {
      // the package.json next to src/index.js, else ask the CLI (one more process start)
      try { const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(command[1]), '..', 'package.json'), 'utf8')); if (pkg.name === 'leeway-mcp' && pkg.version) return pkg.version; } catch { /* ask the CLI */ }
      const r = await run(['--version']);
      const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(r.stdout + r.stderr);
      return m ? m[1] : null;
    },
    /** `policy check --json`: {ok, doc, sha256, warnings, errors}. */
    async check(file, label = file) {
      const r = await run(['policy', 'check', '--json', '--policy', file]);
      const fix = (s) => s.split(file).join(label);
      const warnings = r.stderr.split(/\r?\n/).filter((l) => l.startsWith('warning: ')).map((l) => fix(l.slice(9)));
      if (r.status === 0) {
        try {
          const j = JSON.parse(r.stdout);
          return { ok: true, doc: j.policy, sha256: j.sha256, warnings, errors: [] };
        } catch (e) { return { ok: false, doc: null, sha256: null, warnings, errors: [`could not read the output of policy check --json: ${e.message}`] }; }
      }
      const lines = r.stderr.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('warning: '));
      const errors = lines.filter((l) => /^\s/.test(l)).map((l) => fix(l.trim()));
      return { ok: false, doc: null, sha256: null, warnings, errors: errors.length ? errors : lines.map(fix) };
    },
    /** `policy test <dir> --policy <file>`: {status, passed, failed, invalid, total, output}. */
    async test(dir, file, label = file) {
      const r = await run(['policy', 'test', dir, '--policy', file]);
      const output = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).split(file).join(label).trim();
      const lines = r.stdout.split(/\r?\n/);
      const total = Number(/· (\d+) cases?/.exec(lines[0] ?? '')?.[1] ?? 0);
      const passed = lines.filter((l) => l.startsWith('✓ ')).length;
      const sum = /(\d+) mismatch\(es\), (\d+) invalid case\(s\)/.exec(r.stdout);
      return { status: r.status, total, passed, failed: sum ? Number(sum[1]) : 0, invalid: sum ? Number(sum[2]) : r.status === 2 ? 1 : 0, output };
    },
    /**
     * `policy replay --json` of `ledgerFile` under `file`. The ledger is copied into the isolated state folder (the
     * CLI reads LEEWAY_LEDGER's .jsonl next to it), so the repository file is never opened by the CLI itself.
     */
    async replay(file, ledgerFile, { since = null, label = file } = {}) {
      const state = path.dirname(env.LEEWAY_LEDGER);
      fs.copyFileSync(ledgerFile, path.join(state, 'ledger.jsonl')); // the same bytes for every replay of a run
      const r = await run(['policy', 'replay', '--policy', file, '--json', '--limit', '0', ...(since ? ['--since', since] : [])]);
      if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout).split(file).join(label).trim().slice(-2000) };
      try { return { ok: true, ...JSON.parse(r.stdout) }; } catch (e) { return { ok: false, error: `could not read the output of policy replay --json: ${e.message}` }; }
    },
  };
}
