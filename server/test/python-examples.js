// The Python adapter examples (examples/adapters/python/*): offline, they must reference only tool names and parameters
// this server has (read from the server's own tool list), the copies of leeway_mcp.py must be identical, the
// requirements pinned, and the guard must be the leeway-guard package (python/leeway-guard). With
// LEEWAY_PYTHON_EXAMPLES=<python executable of a venv holding each folder's requirements> the examples also run against
// this repository's server: read-only (offline) and --spend (Base Sepolia reads: network). A folder whose framework
// cannot share that venv (crewai needs openai<3, the Agents SDK openai>=3) takes its own python from
// LEEWAY_PYTHON_EXAMPLES_<FOLDER> (LEEWAY_PYTHON_EXAMPLES_CREWAI, LEEWAY_PYTHON_EXAMPLES_PYDANTIC_AI, ...).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PY_DIR = path.join(HERE, '..', '..', 'examples', 'adapters', 'python');
const FOLDERS = ['openai-agents', 'langchain', 'pydantic-ai', 'crewai'];
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-pyex-'));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// the server's tools and schemas (full profile: every signing tool registered; nothing is executed)
const env = { ...process.env, LEEWAY_CONFIG: 'none', HOME: ROOT, USERPROFILE: ROOT, LEEWAY_LEDGER: path.join(ROOT, 'l.json'), LEEWAY_GRANTS: path.join(ROOT, 'l-grants.json'), LEEWAY_SESSIONS: path.join(ROOT, 'l-sessions.json'), LEEWAY_APPROVALS: path.join(ROOT, 'a.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(ROOT, 'k.json'), LEEWAY_EXECUTION: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '' };
const client = new Client({ name: 'leeway-pyex', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: 'pipe' }));
const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
await client.close();
check('the server lists its tools', tools.size >= 30);

const read = (f) => fs.readFileSync(f, 'utf8');
const files = FOLDERS.flatMap((d) => fs.readdirSync(path.join(PY_DIR, d)).filter((f) => f.endsWith('.py')).map((f) => path.join(PY_DIR, d, f)));
check('every example folder has agent.py, leeway_mcp.py, requirements.txt and README.md', FOLDERS.every((d) => ['agent.py', 'leeway_mcp.py', 'requirements.txt', 'README.md'].every((f) => fs.existsSync(path.join(PY_DIR, d, f)))));
check('the shared helper is the same file in every folder', FOLDERS.every((d) => read(path.join(PY_DIR, d, 'leeway_mcp.py')) === read(path.join(PY_DIR, 'openai-agents', 'leeway_mcp.py'))));
// pinned frameworks, plus the leeway-guard package from this repository (until it is on PyPI: then leeway-guard==<v>)
const LOCAL_GUARD = '../../../../python/leeway-guard';
check('requirements are pinned (==), and the guard is the leeway-guard package', FOLDERS.every((d) => {
  const lines = read(path.join(PY_DIR, d, 'requirements.txt')).trim().split(/\r?\n/);
  return lines.every((l) => /==\d/.test(l) || l === LOCAL_GUARD) && lines.some((l) => l === LOCAL_GUARD || /^leeway-guard==\d/.test(l));
}) && fs.existsSync(path.join(PY_DIR, 'openai-agents', LOCAL_GUARD, 'pyproject.toml')));
check('the examples use the package\'s bindings (no guard of their own)', /from leeway_guard\.openai_agents import leeway_function_tools, leeway_interruption/.test(read(path.join(PY_DIR, 'openai-agents', 'agent.py'))) && /from leeway_guard\.langchain import leeway_langchain_tools/.test(read(path.join(PY_DIR, 'langchain', 'agent.py'))) && /from leeway_guard\.pydantic_ai import leeway_approvals, leeway_pydantic_ai_tools/.test(read(path.join(PY_DIR, 'pydantic-ai', 'agent.py'))) && /from leeway_guard\.crewai import leeway_crewai_parked, leeway_crewai_tools/.test(read(path.join(PY_DIR, 'crewai', 'agent.py'))) && FOLDERS.every((d) => !/class LeewayGuard|def derive_key|idempotency_key_for/.test(read(path.join(PY_DIR, d, 'agent.py')))) && !/class LeewayGuard|def derive_key/.test(read(path.join(PY_DIR, 'openai-agents', 'leeway_mcp.py'))));

// tool names the examples name: the READ_TOOLS / SIGNING_TOOLS tuples, scripted calls ("tool", {args}), direct calls
const named = new Map(); // name -> [{ file, args: [keys] }]
for (const f of files) {
  const src = read(f);
  for (const m of src.matchAll(/(?:READ_TOOLS|SIGNING_TOOLS)\s*=\s*\(([^)]*)\)/g)) for (const n of m[1].matchAll(/"([a-z0-9_]+)"/g)) named.set(n[1], [...(named.get(n[1]) ?? []), { file: f, args: [] }]);
  for (const m of src.matchAll(/\(\s*"([a-z0-9_]+)"\s*,\s*\{([^}]*)\}\s*\)/g)) named.set(m[1], [...(named.get(m[1]) ?? []), { file: f, args: [...m[2].matchAll(/"([a-z0-9_]+)"\s*:/g)].map((k) => k[1]) }]);
  for (const m of src.matchAll(/\.(?:call|run|call_tool)\(\s*"([a-z0-9_]+)"\s*,\s*\{([^}]*)\}/g)) named.set(m[1], [...(named.get(m[1]) ?? []), { file: f, args: [...m[2].matchAll(/"([a-z0-9_]+)"\s*:/g)].map((k) => k[1]) }]);
}
check('the examples name tools (the check sees them)', named.size >= 6, [...named.keys()].join(', '));
for (const [name, uses] of named) {
  const t = tools.get(name);
  check(`"${name}" is a real tool`, Boolean(t), uses.map((u) => path.relative(PY_DIR, u.file)).join(', '));
  if (!t) continue;
  const props = Object.keys(t.inputSchema?.properties ?? {});
  for (const u of uses) for (const a of u.args) check(`${name}.${a} is a real parameter`, props.includes(a), path.relative(PY_DIR, u.file));
}
for (const name of ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance']) {
  const props = Object.keys(tools.get(name)?.inputSchema?.properties ?? {});
  check(`the guard's attached parameters exist on ${name} (approval_id, idempotency_key)`, props.includes('approval_id') && props.includes('idempotency_key'));
}
const helper = read(path.join(PY_DIR, 'openai-agents', 'leeway_mcp.py'));
const pkgKeys = read(path.join(HERE, '..', '..', 'python', 'leeway-guard', 'src', 'leeway_guard', 'keys.py'));
check('the package strips approval_id and idempotency_key from the model\'s arguments and schemas', /_STRIPPED_ARGS = \("approval_id", "idempotency_key", "leeway"\)/.test(pkgKeys) && /s\["additionalProperties"\] = False/.test(pkgKeys));
check('the helper passes only LEEWAY_* settings and what a child needs, never an LLM key', !/OPENAI_API_KEY/.test(helper) && /LEEWAY_EXECUTION": "on" if execution else "off"/.test(helper));
check('the examples are read-only unless --spend is given', files.filter((f) => f.endsWith('agent.py')).every((f) => /L\.execution_on\(\)/.test(read(f))) && /"--spend" in sys\.argv/.test(helper));

/* ---------------- the guard's key gate (offline, standard library only: any python 3.10+) ---------------- */
// P2-4 (1.0.1 review): a server before 1.0.1 ignores idempotency_key, so the guard sends it only to a tool whose
// inputSchema lists it and otherwise warns once
const SYS_PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'], { encoding: 'utf8', timeout: 20_000 }).status === 0);
if (!SYS_PY) console.log('(no python 3.10+ on PATH: the guard key-gate checks are skipped)');
else {
  // the package's core imports with the standard library only (mcp is needed to connect, not to route)
  const gate = `
import asyncio, json, logging, sys
sys.path.insert(0, sys.argv[1])
from leeway_guard import LeewayGuard
class Warnings(logging.Handler):
    def __init__(self):
        super().__init__(); self.seen = []
    def emit(self, record):
        self.seen.append(record.getMessage())
async def main():
    out = {}
    for label, schema in (("old", {"type": "object", "properties": {"url": {"type": "string"}}}), ("new", {"type": "object", "properties": {"url": {"type": "string"}, "idempotency_key": {"type": "string"}}})):
        sent = []
        class Client:
            async def list_tools(self):
                return [{"name": "x402_pay", "inputSchema": schema}, {"name": "approval_status", "inputSchema": {"type": "object"}}]
            async def call_tool(self, name, args, *, timeout=None):
                sent.append(dict(args))
                return {"content": [{"type": "text", "text": json.dumps({"status": "paid", "tx": "0x1"})}]}
        h = Warnings(); log = logging.getLogger("leeway_guard"); log.addHandler(h)
        g = LeewayGuard(Client())
        await g.run("x402_pay", {"url": "https://a.example/1"}, key="call-1")
        await g.run("x402_pay", {"url": "https://a.example/2"}, key="call-2")
        log.removeHandler(h)
        out[label] = {"keys": ["idempotency_key" in a for a in sent], "warnings": h.seen}
    print(json.dumps(out))
asyncio.run(main())
`;
  const r = spawnSync(SYS_PY, ['-I', '-c', gate, path.join(HERE, '..', '..', 'python', 'leeway-guard', 'src')], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' } });
  let res = null;
  try { res = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { res = null; }
  check('leeway-guard: against a server before 1.0.1 (no idempotency_key in the schema) the guard sends no key and warns once', res && res.old.keys.every((k) => k === false) && res.old.warnings.length === 1 && res.old.warnings[0].includes('this Leeway server is older than 1.0.1; idempotency keys are ignored'), (r.stderr || r.stdout).slice(-300));
  check('leeway-guard: against a 1.0.1 server the guard sends idempotency_key on every signing call, with no warning', res && res.new.keys.length === 2 && res.new.keys.every(Boolean) && res.new.warnings.length === 0);
}

/* ---------------- run them (opt-in: a venv with each folder's requirements) ---------------- */
const PY = process.env.LEEWAY_PYTHON_EXAMPLES;
const pyFor = (d) => process.env[`LEEWAY_PYTHON_EXAMPLES_${d.toUpperCase().replace(/-/g, '_')}`] || PY;
// how each framework shows the parked call, and what it says after the app's approve (CrewAI has no approve step)
const PARKED_SHOWN = { 'openai-agents': /Agents SDK interruption:/, langchain: /LangGraph interrupt:/, 'pydantic-ai': /Pydantic AI deferred tool call:/, crewai: /Still waiting for the owner after the run:/ };
const STILL_PENDING = { 'openai-agents': /has not approved yet/, langchain: /has not approved yet/, 'pydantic-ai': /has not approved yet/, crewai: /"status": "pending_owner_approval"[\s\S]*CrewAI cannot pause for the owner here/ };
if (!FOLDERS.some(pyFor)) console.log('\n(set LEEWAY_PYTHON_EXAMPLES=<python executable> to run the examples; read-only is offline, --spend needs network)');
else {
  const runEnv = { ...process.env, LEEWAY_MCP_COMMAND: JSON.stringify([process.execPath, SERVER]), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', LEEWAY_DEMO_STATE: '' };
  delete runEnv.OPENAI_API_KEY; // the scripted models, always
  delete runEnv.LEEWAY_DEMO_STATE;
  for (const d of FOLDERS) {
    const py = pyFor(d);
    if (!py) { console.log(`(${d}: no python for it, LEEWAY_PYTHON_EXAMPLES_${d.toUpperCase().replace(/-/g, '_')}: not run)`); continue; }
    const cwd = path.join(PY_DIR, d);
    const ro = spawnSync(py, ['agent.py'], { cwd, env: runEnv, encoding: 'utf8', timeout: 240_000 });
    check(`${d}: read-only run exits 0 and shows deny and needs_approval from policy_check`, ro.status === 0 && /"decision": "deny"/.test(ro.stdout) && /"decision": "needs_approval"/.test(ro.stdout) && /read-only/.test(ro.stdout), (ro.stderr || ro.stdout).slice(-600));
    const sp = spawnSync(py, ['agent.py', '--spend'], { cwd, env: runEnv, encoding: 'utf8', timeout: 400_000 });
    check(`${d}: --spend run exits 0, the $60 payment is refused and the $0.80 one parked in the framework's own flow`, sp.status === 0 && /refused_by_leeway/.test(sp.stdout) && /pending_owner_approval/.test(sp.stdout) && PARKED_SHOWN[d].test(sp.stdout) && /approval [0-9A-F]{16}|"approval_id": "[0-9A-F]{16}"/.test(sp.stdout), (sp.stderr || sp.stdout).slice(-800));
    // after the app's approve the tool looks again and Leeway's answer is "the owner has not approved yet", not a payment
    check(`${d}: approving in the app does not approve the spend (still pending after the app's approve)`, STILL_PENDING[d].test(sp.stdout) && !/"status": "paid"/.test(sp.stdout), sp.stdout.slice(-400));
  }
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows */ }
console.log(failed ? `\n${failed} python example check(s) FAILED` : '\nall python example checks passed');
process.exit(failed ? 1 : 0);
