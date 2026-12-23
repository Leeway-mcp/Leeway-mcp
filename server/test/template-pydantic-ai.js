// The pydantic-ai template: `leeway-mcp new pydantic-ai demo` from this checkout into a scratch folder (CLI, network
// guard, HOME and temp folders in scratch, no LEEWAY_* variable), then:
//   - the files and the manifest, the pinned leeway-mcp, the printed next commands
//   - Python: every .py file compiles, and the modules that need only the standard library import
//   - when pytest is there: the project's own `npm test` (pytest), with this checkout's server linked in as
//     node_modules/leeway-mcp and this checkout's python/leeway-guard on PYTHONPATH (leeway-guard is not on PyPI yet).
//     Its end-to-end case (the offline demo: three payments covered by a session, one parked as a deferred tool call,
//     approved by the owner, the ledger verified) runs when pydantic-ai-slim and mcp are installed, and skips otherwise.
// LEEWAY_TEMPLATE_PACKAGE=<folder of an installed leeway-mcp tarball> (the nightly template run) runs `new` from that
// package and links it in as node_modules/leeway-mcp instead of this checkout's server/.
// Python: LEEWAY_TEMPLATE_PYTHON, else `python` (Windows) / `python3`. Without a Python 3.11+ (or without pytest), the
// checks that need it are skipped with the reason, unless LEEWAY_TEMPLATE_TESTS=required (CI), where that fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as N from '../src/new.js';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(SERVER, '..');
const REQUIRED = process.env.LEEWAY_TEMPLATE_TESTS === 'required';
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; return Boolean(cond); };
// the leeway-mcp that runs `new` and serves the project: this checkout, or an installed packed package
const PKG = process.env.LEEWAY_TEMPLATE_PACKAGE ? fs.realpathSync(process.env.LEEWAY_TEMPLATE_PACKAGE) : SERVER;
if (PKG !== SERVER) {
  const pv = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
  if (!check(`running from the packed package ${PKG} (leeway-mcp ${pv.version}, no test/ folder)`, pv.name === 'leeway-mcp' && pv.version === JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version && !fs.existsSync(path.join(PKG, 'test')))) process.exit(1);
}
const skip = (what, why) => { console.log(`- ${what}: ${REQUIRED ? 'required here' : 'skipped'} (${why})`); if (REQUIRED) failed++; };

// realpathSync.native: the canonical long path. GitHub's Windows runners set TEMP to an 8.3 short name (C:\Users\RUNNER~1\...),
// which the JavaScript realpathSync keeps; `leeway-mcp new` resolves with realpathSync.native, so a short scratch path
// made the write guard read every write of `new` as outside demo/ (the nightly Windows failure since 2026-12-14).
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-tpl-pyai-')));
const home = path.join(scratch, 'home'), tmp = path.join(scratch, 'tmp'), work = path.join(scratch, 'work');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming'), tmp, work]) fs.mkdirSync(d, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && !['NODE_OPTIONS', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP'].includes(k.toUpperCase())));
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: tmp, TMP: tmp, TMPDIR: tmp, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYDANTIC_AI_NO_BANNER: '1' });
const guard = path.join(scratch, 'guard.cjs');
fs.writeFileSync(guard, `const net = require('net'), tls = require('tls'), dns = require('dns'), http = require('http'), https = require('https'), mod = require('module');
const deny = (w) => { require('fs').writeSync(2, 'GUARD: ' + w + '\\n'); process.exit(99); };
for (const [o, ks] of [[net, ['connect', 'createConnection']], [net.Socket.prototype, ['connect']], [tls, ['connect']], [dns, ['lookup', 'resolve']], [http, ['request', 'get']], [https, ['request', 'get']]]) for (const k of ks) o[k] = () => deny('network ' + k);
globalThis.fetch = () => deny('network fetch');
mod.syncBuiltinESMExports();
`);
const done = (code) => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows */ } process.exit(code); };

/* ---------- 1. new ---------- */
const made = spawnSync(process.execPath, ['--require', guard, path.join(PKG, 'src', 'index.js'), 'new', 'pydantic-ai', 'demo'], { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
check('`leeway-mcp new pydantic-ai demo`: exit 0, no socket', made.status === 0 && !/GUARD/.test(made.stderr), `${made.status} ${made.stderr}`);
{
  // the Python steps in order: leeway-guard from the repository at this version's tag (not on PyPI yet), then the rest
  const v = N.runningVersion();
  const want = ['cd demo', 'npm install', `git clone --branch v${v} https://github.com/Leeway-mcp/Leeway-mcp`, 'pip install "./Leeway-mcp/python/leeway-guard[pydantic-ai]"', 'pip install -r requirements.txt', 'npm start'];
  check('...prints the Next steps with the Python install: clone at the version tag, leeway-guard from it, then requirements.txt', made.stdout.replace(/\r/g, '').includes(`Next:\n${want.map((c) => `  ${c}`).join('\n')}\n`), made.stdout);
  check('...the tutorial it names is a GitHub URL, not a path inside the repository', made.stdout.includes('Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/pydantic-ai.md') && !/Tutorial: docs\//.test(made.stdout), made.stdout);
}
const demo = path.join(work, 'demo');
const manifest = JSON.parse(fs.readFileSync(path.join(SERVER, 'templates', N.MANIFEST_FILE), 'utf8'))['pydantic-ai'] ?? {};
const want = Object.keys(manifest).map((r) => r.replace(/(^|\/)_gitignore$/, '$1.gitignore')).sort();
const tree = (d, rel = '') => fs.readdirSync(path.join(d, rel)).sort().flatMap((n) => { const r = rel ? `${rel}/${n}` : n; return fs.statSync(path.join(d, r)).isDirectory() ? tree(d, r) : [r]; });
check('the project holds exactly the manifest\'s files (_gitignore as .gitignore)', fs.existsSync(demo) && JSON.stringify(tree(demo).sort()) === JSON.stringify(want), `${fs.existsSync(demo) ? tree(demo).join(' ') : 'no demo'}`);
const version = N.runningVersion();
const pkg = JSON.parse(fs.readFileSync(path.join(demo, 'package.json'), 'utf8'));
check(`package.json pins leeway-mcp ${version} exactly and has no other dependency`, JSON.stringify(pkg.dependencies) === JSON.stringify({ 'leeway-mcp': version }) && !pkg.devDependencies);
const req = fs.readFileSync(path.join(demo, 'requirements.txt'), 'utf8');
const pins = req.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
check('requirements.txt pins every package to an exact version (==)', pins.length >= 3 && pins.every((l) => /^[A-Za-z0-9_.-]+(\[[a-z0-9,_-]+\])?==\d+(\.\d+)*$/.test(l.trim())), pins.join(' | '));
check('requirements.txt says leeway-guard is not on PyPI yet and how to install it until then', /not on PyPI yet/.test(req) && /python\/leeway-guard\[pydantic-ai\]/.test(req));
const settings = fs.readFileSync(path.join(demo, 'settings.py'), 'utf8');
check('settings.py: CHAIN "base-sepolia", ALLOW_MAINNET False', /^CHAIN: str = "base-sepolia"$/m.test(settings) && /^ALLOW_MAINNET: bool = False$/m.test(settings));
const setup = fs.readFileSync(path.join(demo, 'leeway_setup.py'), 'utf8');
// the testnets of data.js, as scan-core.js lists them (test/scan.js checks the two agree)
const { SCAN_TESTNETS } = await import('../src/scan-core.js');
check('leeway_setup.py: TESTNETS are exactly the testnets of data.js', setup.includes(`TESTNETS: tuple[str, ...] = (${SCAN_TESTNETS.map((t) => `"${t}"`).join(', ')})`), SCAN_TESTNETS.join(','));
check('leeway_setup.py: always this project\'s server over stdio (url="" and an explicit command)', /LeewayGuard\.connect\(url="", command=\["node", \*preload, str\(node_entry\(\)\)\]/.test(setup));
check('leeway_setup.py: the owner-key opt-out is set once, for testnets only, in the project\'s own settings (never taken from the shell)', (setup.match(/"LEEWAY_UNKEYED_OWNER": "agent-can-approve"/g) ?? []).length === 1 && /def owner_key_settings[^\n]*\n(?:[^\n]*\n){0,6}?    if chain in TESTNETS:\n        return \{"LEEWAY_UNKEYED_OWNER": "agent-can-approve"\}\n/.test(setup) && /def leeway_settings[\s\S]*\*\*owner_key_settings\(chain\),[\s\S]*def node_entry/.test(setup));
check('settings.py ships no owner key (OWNER_PUBKEY empty)', /^OWNER_PUBKEY: str = ""$/m.test(settings));
check('nothing written under the scratch HOME (.leeway-mcp)', !fs.existsSync(path.join(home, '.leeway-mcp')));

/* ---------- 2. Python ---------- */
const pyCmd = process.env.LEEWAY_TEMPLATE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const py = (args, opts = {}) => spawnSync(pyCmd, args, { cwd: demo, env: { ...env, ...opts.env }, encoding: 'utf8', timeout: opts.timeout ?? 120_000, windowsHide: true });
const ver = py(['-c', 'import sys; print("%d.%d" % sys.version_info[:2])']);
const [maj, min] = String(ver.stdout ?? '').trim().split('.').map(Number);
if (ver.status !== 0 || !(maj > 3 || (maj === 3 && min >= 11))) {
  skip('the Python checks', ver.status !== 0 ? `no Python at "${pyCmd}" (set LEEWAY_TEMPLATE_PYTHON)` : `Python ${ver.stdout.trim()} at "${pyCmd}" is older than 3.11`);
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall pydantic-ai template checks passed (Python part skipped)');
  done(failed ? 1 : 0);
}
const pyFiles = tree(demo).filter((r) => r.endsWith('.py'));
const comp = py(['-c', 'import sys, ast\nfor f in sys.argv[1:]:\n    ast.parse(open(f, encoding="utf-8").read(), f)\nprint("ok")', ...pyFiles]);
check(`Python ${maj}.${min}: every .py file parses (${pyFiles.length} files)`, comp.status === 0 && /ok/.test(comp.stdout), `${comp.stdout}${comp.stderr}`);
const imp = py(['-c', 'import settings, leeway_setup, merchant, owner; print(leeway_setup.assert_chain())']);
check('settings, leeway_setup, merchant and owner import with the standard library only, and the chain check passes', imp.status === 0 && imp.stdout.trim() === 'base-sepolia', `${imp.stdout}${imp.stderr}`);
const main = py(['-c', 'import leeway_setup as s\ntry:\n    s.assert_chain("base", False)\nexcept ValueError as e:\n    print("refused:", e)']);
check('a mainnet CHAIN is refused while ALLOW_MAINNET is False', /refused: settings\.py: CHAIN is "base", which is not a testnet/.test(main.stdout), `${main.stdout}${main.stderr}`);
const mainKey = py(['-c', 'import leeway_setup as s\ntry:\n    s.owner_key_settings("base", "")\nexcept ValueError as e:\n    print("refused:", e)\nprint("testnet:", s.owner_key_settings("base-sepolia", ""))']);
check('the owner-key opt-out is for testnets only: a mainnet without OWNER_PUBKEY is refused, naming "Before mainnet"', /refused: settings\.py: CHAIN "base" is not a testnet and OWNER_PUBKEY is empty: nothing was started\..*Before mainnet/.test(mainKey.stdout) && /testnet: \{'LEEWAY_UNKEYED_OWNER': 'agent-can-approve'\}/.test(mainKey.stdout), `${mainKey.stdout}${mainKey.stderr}`);
const hasPytest = py(['-c', 'import pytest']).status === 0;
if (!hasPytest) {
  skip('the project\'s npm test (pytest)', `pytest is not installed for ${pyCmd}`);
} else {
  // this checkout's server (or the packed package) as node_modules/leeway-mcp (a junction on Windows: no admin rights needed)
  fs.mkdirSync(path.join(demo, 'node_modules'));
  fs.symlinkSync(PKG, path.join(demo, 'node_modules', 'leeway-mcp'), process.platform === 'win32' ? 'junction' : 'dir');
  const pyPath = path.join(ROOT, 'python', 'leeway-guard', 'src');
  const deps = py(['-c', 'import pydantic_ai, mcp, leeway_guard.pydantic_ai; print(pydantic_ai.__version__)'], { env: { PYTHONPATH: pyPath } });
  const t0 = Date.now();
  const run = spawnSync(process.execPath, ['run.mjs', '-m', 'pytest', '-q', '-p', 'no:cacheprovider', '-rs', 'test'], { cwd: demo, env: { ...env, PYTHON: pyCmd, PYTHONPATH: pyPath }, encoding: 'utf8', timeout: 600_000, windowsHide: true });
  const out = `${run.stdout}${run.stderr}`;
  const summary = out.split(/\r?\n/).filter((l) => /passed|failed|skipped|error/i.test(l)).slice(-3).join(' | ');
  check(`the project's npm test (pytest) passes (${Math.round((Date.now() - t0) / 1000)} s): ${summary}`, run.status === 0, out.slice(-3000));
  if (deps.status === 0) check(`...including the offline run end to end (pydantic-ai ${deps.stdout.trim()})`, run.status === 0 && !/SKIPPED.*test_offline_run_end_to_end/.test(out) && /\d+ passed/.test(out), out.slice(-1500));
  else skip('the end-to-end case', `pydantic-ai-slim or mcp is not installed for ${pyCmd}`);
  check('the demo state stayed in its own folder (nothing under the scratch HOME\'s .leeway-mcp)', !fs.existsSync(path.join(home, '.leeway-mcp')));
  check('pytest left no cache or bytecode in the project', !fs.existsSync(path.join(demo, '.pytest_cache')) && !fs.existsSync(path.join(demo, '__pycache__')));
  const link = path.join(demo, 'node_modules', 'leeway-mcp');
  try { fs.unlinkSync(link); } catch { fs.rmdirSync(link); } // the link itself, never what it points to
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall pydantic-ai template checks passed');
done(failed ? 1 : 0);
