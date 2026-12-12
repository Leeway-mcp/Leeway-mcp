// Where the tests find the leeway-mcp engine (its CLI and src/policyfile.js), so the same tests run in this monorepo
// and in the standalone action repository that scripts/export-action-repo.mjs writes:
//   1. POLICY_CHECK_ENGINE, a leeway-mcp package directory (the one holding package.json and src/), when set;
//   2. in the monorepo (this folder is <repo>/actions/policy-check): <repo>/server;
//   3. in the standalone repository: node_modules/leeway-mcp, the exact devDependency in its package.json.
// Whatever is found must be a package named leeway-mcp with src/index.js and src/policyfile.js, or the tests stop with
// a message instead of testing something else.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const actionDir = path.resolve(here, '..');

const isEngine = (dir) => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg.name === 'leeway-mcp' && fs.existsSync(path.join(dir, 'src', 'index.js')) && fs.existsSync(path.join(dir, 'src', 'policyfile.js'));
  } catch { return false; }
};

function findEngine() {
  const fromEnv = process.env.POLICY_CHECK_ENGINE;
  if (fromEnv) {
    const dir = path.resolve(fromEnv);
    if (!isEngine(dir)) throw new Error(`POLICY_CHECK_ENGINE=${fromEnv} is not a leeway-mcp package directory (package.json, src/index.js, src/policyfile.js)`);
    return dir;
  }
  const inMonorepo = path.basename(actionDir) === 'policy-check' && path.basename(path.dirname(actionDir)) === 'actions';
  const monorepo = path.resolve(actionDir, '..', '..', 'server');
  if (inMonorepo && isEngine(monorepo)) return monorepo;
  const installed = path.join(actionDir, 'node_modules', 'leeway-mcp');
  if (isEngine(installed)) return installed;
  throw new Error('no leeway-mcp engine found: run `npm ci --ignore-scripts` in the action repository, or set POLICY_CHECK_ENGINE to a leeway-mcp package directory');
}

export const ENGINE_DIR = findEngine();
/** The CLI entry point, run as `node <ENGINE>`. */
export const ENGINE = path.join(ENGINE_DIR, 'src', 'index.js');
/** Imports a module of the engine, e.g. importEngine('policyfile.js'). */
export const importEngine = (rel) => import(pathToFileURL(path.join(ENGINE_DIR, 'src', rel)).href);
