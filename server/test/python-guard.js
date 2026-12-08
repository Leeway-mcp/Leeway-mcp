// The Python package python/leeway-guard: its idempotency keys must equal the JS adapters' (the shared vectors file,
// written by scripts/python-guard-vectors.mjs, checked here against canonicalJson / idempotencyKeyFor), then its own
// pytest suite runs (offline: a fake Leeway MCP server process, the framework bindings with scripted models, and this
// repository's server with the chain stub) when a Python 3.10+ with `mcp` and `pytest` is available:
// LEEWAY_PYTHON_GUARD=<python executable> (e.g. a venv with `pip install -e python/leeway-guard[test]`), else
// python3 / python on PATH. Without one the pytest part is skipped with a message (the vectors are always checked).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalJson, idempotencyKeyFor, modelArgs } from '../src/adapters/index.js';
import { VECTORS, build } from '../scripts/python-guard-vectors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, '..', '..', 'python', 'leeway-guard');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------------- the shared key vectors ---------------- */
const file = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));
check('the vectors file is what scripts/python-guard-vectors.mjs produces', JSON.stringify(file) === JSON.stringify(build()));
check('there are vectors', file.cases.length >= 12, String(file.cases.length));
for (const c of file.cases) {
  const canonical = canonicalJson(modelArgs(JSON.parse(c.args_json)));
  check(`vector "${c.name}": JS canonical form and key match`, canonical === c.canonical && idempotencyKeyFor(c.tool, canonical, c.call_id) === c.key, c.key);
}
check('every key fits Leeway\'s key rule (1-128 of letters, digits, _ . : -)', file.cases.every((c) => /^[A-Za-z0-9_.:-]{1,128}$/.test(c.key)));

/* ---------------- package layout and pins ---------------- */
const pyproject = fs.readFileSync(path.join(PKG, 'pyproject.toml'), 'utf8');
check('pyproject: name leeway-guard, Python >=3.10, MIT, mcp the only runtime dependency', /^name = "leeway-guard"$/m.test(pyproject) && /^requires-python = ">=3\.10"$/m.test(pyproject) && /^license = "MIT"$/m.test(pyproject) && /^dependencies = \["mcp>=1\.30,<3"\]$/m.test(pyproject));
check('pyproject: the framework integrations are optional extras', /^openai-agents = \[/m.test(pyproject) && /^langchain = \[/m.test(pyproject) && /^pydantic-ai = \[/m.test(pyproject) && /^crewai = \[/m.test(pyproject));
check('pyproject: the test extras pin the framework versions the binding tests ran with', /^test-pydantic-ai = \[.*"pydantic-ai-slim==\d+\.\d+\.\d+/m.test(pyproject) && /^test-crewai = \[.*"crewai==\d+\.\d+\.\d+"/m.test(pyproject));
const client = fs.readFileSync(path.join(PKG, 'src', 'leeway_guard', 'client.py'), 'utf8');
const serverVersion = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
const pinned = /^LEEWAY_MCP_VERSION = "([^"]+)"$/m.exec(client)?.[1];
check('the default stdio command pins a released leeway-mcp (not @latest)', /^\d+\.\d+\.\d+$/.test(pinned ?? '') && !/leeway-mcp@latest/.test(client), `pinned ${pinned}, server ${serverVersion}`);
// the pin moves with server releases (docs/PYPI.md): never ahead of this repository's server, and at least 1.1.0,
// the first leeway-mcp that reports a partly sent batch as status "partial" (Outcome.partial)
const semver = (v) => String(v ?? '').split('.').map(Number);
const cmp = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0); return 0; };
check('the pin is at least 1.1.0 (status "partial") and not ahead of server/package.json', cmp(pinned, '1.1.0') >= 0 && cmp(pinned, serverVersion) <= 0, `pinned ${pinned}, server ${serverVersion}`);
// one pin: every doc that names the guard's default server names this one
const ROOT = path.join(HERE, '..', '..');
const pinDocs = ['python/leeway-guard/README.md', 'docs/ADAPTERS.md', 'examples/adapters/python/README.md', 'docs/tutorials/python.md'];
const stale = pinDocs.flatMap((f) => [...fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(/leeway-mcp@(\d+\.\d+\.\d+)/g)].filter((m) => m[1] !== pinned).map((m) => `${f}: ${m[0]}`));
check('the README and the Python docs name the pinned release, no other', stale.length === 0 && fs.readFileSync(path.join(PKG, 'README.md'), 'utf8').includes(`npx -y leeway-mcp@${pinned}`), stale.join(', '));
// the README is PyPI's long description: no relative links (they break on pypi.org), and every link into this
// repository names a file or folder that exists
const readme = fs.readFileSync(path.join(PKG, 'README.md'), 'utf8');
const relative = [...readme.matchAll(/\]\((?!https:\/\/|http:\/\/)([^)]+)\)/g)].map((m) => m[1]);
check('the package README has no relative links (PyPI long description)', relative.length === 0, relative.join(', '));
const repoLinks = [...readme.matchAll(/https:\/\/github\.com\/Leeway-mcp\/Leeway-mcp\/(?:blob|tree)\/main\/([^)>#\s]+)/g)].map((m) => m[1]);
const missing = repoLinks.filter((p) => !fs.existsSync(path.join(ROOT, p)));
check('every repository link in the package README exists on this branch', repoLinks.length > 0 && missing.length === 0, missing.join(', ') || `${repoLinks.length} links`);
const pyver = /^version = "([^"]+)"$/m.exec(pyproject)?.[1];
const initver = /^__version__ = "([^"]+)"$/m.exec(fs.readFileSync(path.join(PKG, 'src', 'leeway_guard', '__init__.py'), 'utf8'))?.[1];
check('pyproject version equals leeway_guard.__version__ (the PyPI workflow checks the tag against both)', !!pyver && pyver === initver, `${pyver} / ${initver}`);
const signing = /SIGNING_TOOLS: tuple\[str, \.\.\.\] = \(([^)]*)\)/.exec(fs.readFileSync(path.join(PKG, 'src', 'leeway_guard', 'outcomes.py'), 'utf8'))?.[1] ?? '';
const { SIGNING_TOOLS } = await import('../src/adapters/index.js');
check('the Python signing tools are the JS adapters\' SIGNING_TOOLS', JSON.stringify([...signing.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1])) === JSON.stringify([...SIGNING_TOOLS]));

/* ---------------- the pytest suite (only with a suitable Python) ---------------- */
const probe = 'import sys; import mcp, pytest; sys.exit(0 if sys.version_info >= (3, 10) else 3)';
const candidates = process.env.LEEWAY_PYTHON_GUARD ? [process.env.LEEWAY_PYTHON_GUARD] : ['python3', 'python'];
const PY = candidates.find((p) => spawnSync(p, ['-c', probe], { encoding: 'utf8', timeout: 60_000 }).status === 0);
if (!PY) {
  console.log(`\n(skipped: the leeway-guard pytest suite needs Python 3.10+ with mcp and pytest${process.env.LEEWAY_PYTHON_GUARD ? ` (LEEWAY_PYTHON_GUARD=${process.env.LEEWAY_PYTHON_GUARD} does not have them)` : ' on PATH; or set LEEWAY_PYTHON_GUARD=<python of a venv with: pip install -e python/leeway-guard[test]>'}; the key vectors above were checked)`);
} else {
  const r = spawnSync(PY, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'tests'], {
    cwd: PKG, encoding: 'utf8', timeout: 900_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', OPENAI_AGENTS_DISABLE_TRACING: '1' },
  });
  const tail = (r.stdout || '').trim().split('\n').slice(-3).join(' | ');
  check(`pytest python/leeway-guard (${PY})`, r.status === 0, r.status === 0 ? tail : `${tail}\n${(r.stdout || '').slice(-3000)}${(r.stderr || '').slice(-1500)}`);
}

console.log(failed ? `\n${failed} python guard check(s) FAILED` : '\nall python guard checks passed');
process.exit(failed ? 1 : 0);
