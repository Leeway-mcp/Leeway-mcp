// The Python adapter examples (examples/adapters/python/*): offline, they must reference only tool names and parameters
// this server has (read from the server's own tool list), the two copies of leeway_mcp.py must be identical and the
// requirements pinned. With LEEWAY_PYTHON_EXAMPLES=<python executable of a venv holding each folder's requirements> the
// examples also run against this repository's server: read-only (offline) and --spend (Base Sepolia reads: network).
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
const FOLDERS = ['openai-agents', 'langchain'];
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-pyex-'));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// the server's tools and schemas (full profile: every signing tool registered; nothing is executed)
const env = { ...process.env, LEEWAY_CONFIG: 'none', HOME: ROOT, USERPROFILE: ROOT, LEEWAY_LEDGER: path.join(ROOT, 'l.json'), LEEWAY_APPROVALS: path.join(ROOT, 'a.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(ROOT, 'k.json'), LEEWAY_EXECUTION: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '' };
const client = new Client({ name: 'leeway-pyex', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: 'pipe' }));
const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
await client.close();
check('the server lists its tools', tools.size >= 30);

const read = (f) => fs.readFileSync(f, 'utf8');
const files = FOLDERS.flatMap((d) => fs.readdirSync(path.join(PY_DIR, d)).filter((f) => f.endsWith('.py')).map((f) => path.join(PY_DIR, d, f)));
check('both example folders have agent.py, leeway_mcp.py and requirements.txt', FOLDERS.every((d) => ['agent.py', 'leeway_mcp.py', 'requirements.txt', 'README.md'].every((f) => fs.existsSync(path.join(PY_DIR, d, f)))));
check('the shared helper is the same file in both folders', read(path.join(PY_DIR, 'openai-agents', 'leeway_mcp.py')) === read(path.join(PY_DIR, 'langchain', 'leeway_mcp.py')));
check('requirements are pinned (==)', FOLDERS.every((d) => read(path.join(PY_DIR, d, 'requirements.txt')).trim().split(/\r?\n/).every((l) => /==\d/.test(l))));

// tool names the examples name: the READ_TOOLS / SIGNING_TOOLS tuples, scripted calls ("tool", {args}), direct calls
const named = new Map(); // name -> [{ file, args: [keys] }]
for (const f of files) {
  const src = read(f);
  for (const m of src.matchAll(/(?:READ_TOOLS|SIGNING_TOOLS)\s*=\s*\(([^)]*)\)/g)) for (const n of m[1].matchAll(/"([a-z_]+)"/g)) named.set(n[1], [...(named.get(n[1]) ?? []), { file: f, args: [] }]);
  for (const m of src.matchAll(/\(\s*"([a-z_]+)"\s*,\s*\{([^}]*)\}\s*\)/g)) named.set(m[1], [...(named.get(m[1]) ?? []), { file: f, args: [...m[2].matchAll(/"([a-z_]+)"\s*:/g)].map((k) => k[1]) }]);
  for (const m of src.matchAll(/\.(?:call|run|call_tool)\(\s*"([a-z_]+)"\s*,\s*\{([^}]*)\}/g)) named.set(m[1], [...(named.get(m[1]) ?? []), { file: f, args: [...m[2].matchAll(/"([a-z_]+)"\s*:/g)].map((k) => k[1]) }]);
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
check('the helper strips approval_id and idempotency_key from the model\'s arguments and schemas', /"approval_id", "idempotency_key"/.test(helper) && /additionalProperties"\] = False/.test(helper));
check('the helper passes only LEEWAY_* settings and what a child needs, never an LLM key', !/OPENAI_API_KEY/.test(helper) && /LEEWAY_EXECUTION": "on" if execution else "off"/.test(helper));
check('the examples are read-only unless --spend is given', files.filter((f) => f.endsWith('agent.py')).every((f) => /L\.execution_on\(\)/.test(read(f))) && /"--spend" in sys\.argv/.test(helper));

/* ---------------- run them (opt-in: a venv with each folder's requirements) ---------------- */
const PY = process.env.LEEWAY_PYTHON_EXAMPLES;
if (!PY) console.log('\n(set LEEWAY_PYTHON_EXAMPLES=<python executable> to run the examples; read-only is offline, --spend needs network)');
else {
  const runEnv = { ...process.env, LEEWAY_MCP_COMMAND: JSON.stringify([process.execPath, SERVER]), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', LEEWAY_DEMO_STATE: '' };
  delete runEnv.OPENAI_API_KEY; // the scripted models, always
  delete runEnv.LEEWAY_DEMO_STATE;
  for (const d of FOLDERS) {
    const cwd = path.join(PY_DIR, d);
    const ro = spawnSync(PY, ['agent.py'], { cwd, env: runEnv, encoding: 'utf8', timeout: 240_000 });
    check(`${d}: read-only run exits 0 and shows deny and needs_approval from policy_check`, ro.status === 0 && /"decision": "deny"/.test(ro.stdout) && /"decision": "needs_approval"/.test(ro.stdout) && /read-only/.test(ro.stdout), (ro.stderr || ro.stdout).slice(-600));
    const sp = spawnSync(PY, ['agent.py', '--spend'], { cwd, env: runEnv, encoding: 'utf8', timeout: 400_000 });
    check(`${d}: --spend run exits 0, the $60 payment is refused and the $0.80 one parked in the framework's own flow`, sp.status === 0 && /refused_by_leeway/.test(sp.stdout) && /pending_owner_approval/.test(sp.stdout) && /(interruption|interrupt):/.test(sp.stdout) && /approval [0-9A-F]{16}|"approval_id": "[0-9A-F]{16}"/.test(sp.stdout), (sp.stderr || sp.stdout).slice(-800));
    // after the app's approve the tool looks again and Leeway's answer is "the owner has not approved yet", not a payment
    check(`${d}: approving in the app does not approve the spend (still pending after the app's approve)`, /has not approved yet/.test(sp.stdout) && !/"status": "paid"/.test(sp.stdout), sp.stdout.slice(-400));
  }
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows */ }
console.log(failed ? `\n${failed} python example check(s) FAILED` : '\nall python example checks passed');
process.exit(failed ? 1 : 0);
