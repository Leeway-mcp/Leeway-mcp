// Which leeway-mcp the bench tests: an npm version (installed into the work folder, never globally) or a local
// folder (a checkout's server/ folder with its node_modules installed). The bench never modifies a local folder.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { baseEnv, homeEnv } from './env.mjs';

const looksLikePath = (s) => /[\\/]/.test(s) || s.startsWith('.') || /^[A-Za-z]:/.test(s);
const VERSION_RE = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|latest|next)$/;

function describe(dir, source, spec) {
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pj.name !== 'leeway-mcp') throw new Error(`limit-bench: ${dir} is not leeway-mcp (package.json name is ${pj.name})`);
  const entry = path.join(dir, 'src', 'index.js');
  if (!fs.existsSync(entry)) throw new Error(`limit-bench: ${entry} not found`);
  let git = null;
  if (source === 'path') {
    try { git = execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a checkout */ }
  }
  // viem comes with leeway-mcp: the mock merchant and the agent's helper scripts use the same copy
  let viem = null;
  try { const req = createRequire(path.join(dir, 'package.json')); viem = { core: pathToFileURL(req.resolve('viem')).href, accounts: pathToFileURL(req.resolve('viem/accounts')).href }; } catch { /* checked below */ }
  if (!viem) throw new Error(`limit-bench: viem is not installed next to ${dir}${source === 'path' ? ' (run npm ci in that folder first)' : ''}`);
  return { spec, source, dir, entry, version: pj.version, git, viem, label: source === 'npm' ? `leeway-mcp@${pj.version} (npm)` : `leeway-mcp ${pj.version} (${git ? `git ${git}, ` : ''}${dir})` };
}

/**
 * Resolves `spec` (an npm version such as 1.5.1, or a path) to an installed leeway-mcp. npm versions are installed
 * once into <work>/pkg/leeway-mcp@<version> with --ignore-scripts.
 */
export function resolveLeeway(spec, work, { log = () => {} } = {}) {
  if (!spec) throw new Error('limit-bench: --leeway <version | path> is required (for example --leeway 1.5.1)');
  if (looksLikePath(spec) || fs.existsSync(spec)) {
    let dir = path.resolve(spec);
    if (!fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'server', 'package.json'))) dir = path.join(dir, 'server');
    return describe(dir, 'path', spec);
  }
  if (!VERSION_RE.test(spec)) throw new Error(`limit-bench: --leeway ${spec} is neither a path nor an npm version`);
  const prefix = path.join(work, 'pkg', `leeway-mcp@${spec}`);
  const dir = path.join(prefix, 'node_modules', 'leeway-mcp');
  if (!fs.existsSync(path.join(dir, 'package.json')) || ['latest', 'next'].includes(spec)) {
    fs.mkdirSync(prefix, { recursive: true });
    if (!fs.existsSync(path.join(prefix, 'package.json'))) fs.writeFileSync(path.join(prefix, 'package.json'), '{"private":true}\n');
    log(`installing leeway-mcp@${spec} into ${prefix} (npm, --ignore-scripts)`);
    const env = { ...baseEnv(), ...homeEnv(path.join(work, 'npm-home')) };
    const win = process.platform === 'win32';
    const args = ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefix', prefix, `leeway-mcp@${spec}`];
    const opts = { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 };
    // npm is a .cmd on Windows, which needs a shell: one quoted command line (spec and prefix are validated above)
    if (win) execSync(`npm.cmd ${args.map((a) => `"${a}"`).join(' ')}`, opts);
    else execFileSync('npm', args, opts);
  }
  return describe(dir, 'npm', spec);
}
