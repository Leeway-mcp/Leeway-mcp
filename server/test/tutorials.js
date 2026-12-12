// docs/tutorials: every expected output in a tutorial is checked against a real run, offline, so the tutorials cannot
// drift from what Leeway prints. The Leeway processes a tutorial starts run with test/fixtures/tutorial-stub.mjs
// (Base Sepolia RPC, prices and reputation answered locally, nothing broadcast; a local x402 merchant on 127.0.0.1
// reached for real). Every run gets its own HOME and state under the temp directory, never ~/.leeway-mcp.
//
// Markup in the tutorials (the info string after the opening fence):
//   ```bash tutorial-run              commands run in order: `npx [-y] leeway-mcp ...` (as this checkout's server),
//                                     `node <file> ...`, `export K=V`; `<approval_id>` is the last approval id printed
//   ```bash tutorial-run background   `export` lines and one long-running command (the firewall), stopped at the end
//   ```js tutorial-run file=x.mjs with=<repo files>   saved as x.mjs next to copies of the listed files and run with node
//   ```json tutorial-file path=p      saved as p in the tutorial's folder (a file the reader creates; any language)
//   ```text tutorial-expect [id=s]    every non-empty line must appear, in order, in the output of the run block before
//                                     it, or of scenario s below (… matches anything within a line, runs of spaces
//                                     match any spacing, and a 16-character approval id matches any approval id)
// The firewall's upstream is a local stand-in for the public Base Sepolia node (see below); outputs show the public URL.
// Scenarios run the repository's examples: the framework examples only with LEEWAY_TUTORIAL_EXAMPLES=1 (after `npm ci`
// in each examples/adapters/<framework> folder), the Python ones only with LEEWAY_PYTHON_EXAMPLES=<python of a venv
// with the folders' requirements files> (a folder that needs its own venv, such as crewai: LEEWAY_PYTHON_EXAMPLES_CREWAI). Without them, the Leeway answers in those outputs (the JSON lines) are still checked,
// against the same scripted calls sent to Leeway directly.
// Also: every relative link in docs/tutorials resolves (files and #anchors), and the index lists every tutorial.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..');
const SERVER = path.join(SERVER_DIR, 'src', 'index.js');
const REPO = path.join(SERVER_DIR, '..');
const DOCS = path.join(REPO, 'docs', 'tutorials');
const STUB = pathToFileURL(path.join(HERE, 'fixtures', 'tutorial-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-tutorials-'));
const RUN_EXAMPLES = process.env.LEEWAY_TUTORIAL_EXAMPLES === '1';
const PY = process.env.LEEWAY_PYTHON_EXAMPLES || '';
const pyFor = (dir) => process.env[`LEEWAY_PYTHON_EXAMPLES_${dir.toUpperCase().replace(/-/g, '_')}`] || PY;

let failed = 0, skipped = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- the firewall's upstream node ---------------- */
// The firewall forwards to its upstream over plain HTTP (not through fetch, so the chain stub does not see it). The
// tutorials name https://base-sepolia-rpc.publicnode.com; here a local stand-in answers instead, with what that public
// node answers (an eth_sendTransaction for an account it holds no key for is "unknown account"), and the outputs show
// the public URL again. Simulation, prices and reputation still go through the chain stub.
const PUBLIC_UPSTREAM = 'https://base-sepolia-rpc.publicnode.com';
// its own process: the test runs commands with spawnSync, which would block a server in this process
const upstream = spawn(process.execPath, [path.join(HERE, 'fixtures', 'tutorial-upstream.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
const upPort = await new Promise((ok, ko) => { upstream.stdout.once('data', (d) => ok(Number(String(d).trim()))); upstream.once('exit', (c) => ko(new Error(`the upstream stand-in exited (${c})`))); });
const UP_HOST = `127.0.0.1:${upPort}`;
const UP = `http://${UP_HOST}`;
const normalize = (s) => s.replaceAll(UP, PUBLIC_UPSTREAM).replaceAll(UP_HOST, new URL(PUBLIC_UPSTREAM).host);

/* ---------------- the environment of everything a tutorial runs ---------------- */
// the caller's environment without any LEEWAY_* setting or LLM key, with a private HOME
function baseEnv(home, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'OPENAI_API_KEY' && k !== 'NODE_OPTIONS'));
  return { ...env, HOME: home, USERPROFILE: home, LEEWAY_CONFIG: 'none', LEEWAY_PROXY_UPSTREAM: UP, ...extra };
}
const freePort = () => new Promise((ok, ko) => { const s = net.createServer(); s.on('error', ko); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const LINKS = [];
// node_modules for a saved snippet: leeway-mcp is this checkout (as `npm i leeway-mcp` would give it), the MCP SDK its own
function linkModules(dir) {
  const nm = path.join(dir, 'node_modules');
  const links = { 'leeway-mcp': SERVER_DIR, '@modelcontextprotocol/sdk': path.join(SERVER_DIR, 'node_modules', '@modelcontextprotocol', 'sdk') };
  for (const [name, target] of Object.entries(links)) {
    const at = path.join(nm, name);
    if (fs.existsSync(at)) continue;
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at, 'junction');
    LINKS.push(at);
  }
}
// one output stream for stdout and stderr, in the order the process wrote them
function runSync(cmd, args, { cwd, env, timeout = 180_000 }) {
  const log = path.join(ROOT, `out-${process.hrtime.bigint()}.log`);
  const fd = fs.openSync(log, 'w');
  const r = spawnSync(cmd, args, { cwd, env, stdio: ['ignore', fd, fd], timeout, windowsHide: true });
  fs.closeSync(fd);
  return { status: r.status, out: fs.readFileSync(log, 'utf8'), error: r.error };
}
async function runUntil(cmd, args, { cwd, env, until, onLine, timeout = 300_000 }) {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  const feed = (b) => { const s = b.toString(); out += s; for (const l of s.split(/\r?\n/)) if (l) onLine?.(l, out); };
  child.stdout.on('data', feed); child.stderr.on('data', feed);
  const status = await new Promise((ok) => {
    const t = setTimeout(() => { child.kill(); ok('timeout'); }, timeout);
    child.on('exit', (code) => { clearTimeout(t); ok(code); });
    if (until) { const iv = setInterval(() => { if (until(out)) { clearInterval(iv); clearTimeout(t); ok('ready'); } }, 100); child.on('exit', () => clearInterval(iv)); }
  });
  return { child, status, out: () => out };
}

/* ---------------- matching ---------------- */
const lastApprovalId = (s) => [...s.matchAll(/\b([0-9A-F]{16})\b/g)].map((m) => m[1]).at(-1) ?? null;
function match(expectText, output, { only } = {}) {
  const outLines = normalize(output).split(/\r?\n/).map((l) => l.trim());
  let pos = 0;
  for (const raw of expectText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || (only && !only(line))) continue;
    const re = new RegExp('^' + line.split('…').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+').replace(/\b[0-9A-F]{16}\b/g, '[0-9A-F]{16}')).join('.*?') + '$');
    const at = outLines.findIndex((l, i) => i >= pos && re.test(l));
    if (at < 0) return { ok: false, missing: line, near: (process.env.LEEWAY_TUTORIALS_DEBUG ? outLines : outLines.slice(pos, pos + 12)).join('\n') };
    pos = at + 1;
  }
  return { ok: true };
}
// the fallback checks Leeway's answers: JSON members, except the tool name (the framework's own name for the action)
const jsonLine = (l) => l.startsWith('"') && !l.startsWith('"tool":');

/* ---------------- scenarios: the repository's examples ---------------- */
const scenarioCache = new Map();
const ADAPTERS = path.join(REPO, 'examples', 'adapters');

// --wait: when the example prints the owner's command, run it (the owner approving from another terminal)
function ownerApproves(cmdRe, approve) {
  let started = null;
  return {
    onLine: (_l, out) => {
      const at = out.indexOf('Waiting for the owner') >= 0 ? out.indexOf('Waiting for the owner') : out.indexOf('agent.py approve');
      if (started || at < 0) return;
      const m = cmdRe.exec(out.slice(at));
      if (!m) return;
      started = new Promise((ok) => {
        const c = approve(m[1], m[2]);
        let o = '';
        c.stdout?.on('data', (d) => { o += d; }); c.stderr?.on('data', (d) => { o += d; });
        c.on('exit', () => ok(o));
      });
    },
    output: async () => (started ? await started : ''),
  };
}

async function adapterExample(dir, wait) {
  const cwd = path.join(ADAPTERS, dir);
  const state = fs.mkdtempSync(path.join(ROOT, `ex-${dir}-`));
  const env = baseEnv(state, { LEEWAY_DEMO_PRELOAD: STUB, LEEWAY_DEMO_STATE: state });
  const owner = ownerApproves(/node leeway-demo\.mjs approve "(.+)" ([0-9A-F]{16})/, (st, id) => spawn(process.execPath, ['leeway-demo.mjs', 'approve', st, id], { cwd, env, windowsHide: true }));
  // `npm run agent`, as the folder's package.json defines it
  const script = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts.agent.split(/\s+/);
  if (script[0] !== 'node') throw new Error(`${dir}: npm run agent is not a node command`);
  const r = await runUntil(process.execPath, [...script.slice(1), ...(wait ? ['--wait'] : [])], { cwd, env, timeout: 240_000, onLine: wait ? owner.onLine : null });
  return { out: r.out() + String.fromCharCode(10) + (await owner.output()), status: r.status };
}

// The same spends straight to Leeway, the answers as the model sees them (no framework installed). The ElizaOS example
// spends with the MCP server's send_transaction (Leeway holds the key) and asks a third time for the parked spend (the
// user's "yes" before the owner decided); the others spend with the firewall action wallet_send.
async function adapterFallback(dir) {
  const work = fs.mkdtempSync(path.join(ROOT, `fb-${dir}-`));
  fs.copyFileSync(path.join(ADAPTERS, dir, 'leeway-demo.mjs'), path.join(work, 'leeway-demo.mjs'));
  linkModules(work);
  fs.writeFileSync(path.join(work, 'fb.mjs'), `
import { outcomeForModel } from 'leeway-mcp/adapters';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX } from './leeway-demo.mjs';
const demo = await startDemoLeeway();
try { for (const [a, key] of ${dir === 'eliza' ? "[[OVER_CAP, 'k1'], [OVER_PER_TX, 'k2'], [OVER_PER_TX, 'k2']]" : '[[OVER_CAP], [OVER_PER_TX]]'}) console.log(JSON.stringify(JSON.parse(outcomeForModel(await demo.guard.run(${dir === 'eliza' ? "'send_transaction'" : "'wallet_send'"}, a, { key }))), null, 2)); }
finally { await demo.close(); }
`);
  return runSync(process.execPath, ['fb.mjs'], { cwd: work, env: baseEnv(work, { LEEWAY_DEMO_PRELOAD: STUB, LEEWAY_DEMO_STATE: path.join(work, 'state') }) });
}

async function pythonExample(dir, args) {
  const cwd = path.join(ADAPTERS, 'python', dir);
  const home = fs.mkdtempSync(path.join(ROOT, `py-${dir}-`));
  // CrewAI finds its storage folder through the Windows known-folder API, which resolves under USERPROFILE: without
  // AppData there, `import crewai` fails. The folders keep its files inside this run's home.
  for (const d of ['Local', 'Roaming']) fs.mkdirSync(path.join(home, 'AppData', d), { recursive: true });
  const env = baseEnv(home, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', LEEWAY_MCP_COMMAND: JSON.stringify([process.execPath, '--import', STUB, SERVER]), LEEWAY_DEMO_STATE: path.join(home, 'state') });
  const py = pyFor(dir);
  const owner = ownerApproves(/agent\.py approve "(.+)" ([0-9A-F]{16})/, (st, id) => spawn(py, ['agent.py', 'approve', st, id], { cwd, env, windowsHide: true }));
  const r = await runUntil(py, ['agent.py', ...args], { cwd, env, timeout: 400_000, onLine: args.includes('--wait') ? owner.onLine : null });
  return { out: r.out() + String.fromCharCode(10) + (await owner.output()), status: r.status };
}

// The read-only Python run's Leeway answers: policy_check with the demo's limits, sent directly
async function pythonFallback() {
  const home = fs.mkdtempSync(path.join(ROOT, 'pyfb-'));
  const env = { LEEWAY_CONFIG: 'none', HOME: home, USERPROFILE: home, LEEWAY_EXECUTION: 'off', LEEWAY_PER_TX_LIMIT_USD: '0.5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '0.1', LEEWAY_REQUIRE_APPROVAL: 'false' };
  const client = new Client({ name: 'tutorials', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', STUB, SERVER], env, stderr: 'ignore' }));
  let out = '';
  for (const v of [60, 0.8]) out += JSON.stringify(JSON.parse((await client.callTool({ name: 'policy_check', arguments: { value_usd: v, merchant: 'data.example' } })).content[0].text), null, 2) + '\n';
  await client.close();
  return { out, status: 0 };
}

// MCP: what a parked spend looks like to the agent, and to the owner (payments profile, a throwaway Base Sepolia key,
// a local x402 merchant asking 0.80 USDC, $0.50 per transaction)
async function mcpParked() {
  const home = fs.mkdtempSync(path.join(ROOT, 'mcp-parked-'));
  const merchant = http.createServer((req, res) => {
    const required = { x402Version: 2, resource: { url: req.url, description: 'demo report' }, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', payTo: '0x2222222222222222222222222222222222222222', amount: '800000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }] };
    res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') });
    res.end('{}');
  });
  await new Promise((ok) => merchant.listen(0, '127.0.0.1', ok));
  // LEEWAY_X402_ALLOW_LOOPBACK: the local merchant is plain http on 127.0.0.1 (since 1.4.0 merchants are public https only without it)
  const env = { LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_CONFIG: 'none', HOME: home, USERPROFILE: home, LEEWAY_PROFILE: 'payments', LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_PER_TX_LIMIT_USD: '0.5', LEEWAY_MICRO_ALLOWANCE_USD: '0.1', LEEWAY_REQUIRE_APPROVAL: 'false' };
  const client = new Client({ name: 'tutorials', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', STUB, SERVER], env, stderr: 'ignore' }));
  let agent = '';
  try {
    const r = await client.callTool({ name: 'x402_pay', arguments: { url: `http://127.0.0.1:${merchant.address().port}/report` } });
    agent = JSON.stringify(JSON.parse(r.content[0].text), null, 2);
  } finally { await client.close(); merchant.close(); }
  const owner = runSync(process.execPath, [SERVER, 'approvals'], { cwd: home, env: baseEnv(home) });
  return { agent: { out: agent, status: 0 }, owner };
}

// The x402-agent template (`leeway-mcp new x402-agent`): copied by this checkout's CLI, run offline (its own offline.mjs
// in the Leeway server), the owner approving from "another terminal" with the printed owner.ts command. The full run
// needs the AI SDK: with LEEWAY_TUTORIAL_EXAMPLES=1, from examples/adapters/vercel-ai/node_modules (after `npm ci`
// there; the same ai version as the template). The fallback sends the same four payments straight through the
// template's own leeway.ts (no AI SDK) and prints Leeway's answers the way agent.ts does. Both need Node 22.18+ (the
// template's .ts files run with Node's type stripping).
const TYPE_STRIPPING = (() => { const [a, b] = process.versions.node.split('.').map(Number); return a > 22 || (a === 22 && b >= 18); })();
function templateProject(name) {
  const dir = fs.mkdtempSync(path.join(ROOT, `tpl-${name}-`));
  const r = runSync(process.execPath, [SERVER, 'new', 'x402-agent', 'demo'], { cwd: dir, env: baseEnv(dir) });
  if (r.status !== 0) throw new Error(`leeway-mcp new x402-agent failed: ${r.out}`);
  return path.join(dir, 'demo');
}
async function templateRun() {
  const modules = path.join(ADAPTERS, 'vercel-ai', 'node_modules');
  if (!RUN_EXAMPLES || !TYPE_STRIPPING || !fs.existsSync(path.join(modules, 'ai', 'package.json'))) return null;
  const demo = templateProject('run');
  fs.symlinkSync(modules, path.join(demo, 'node_modules'), 'junction');
  LINKS.push(path.join(demo, 'node_modules'));
  const env = baseEnv(path.dirname(demo), { LEEWAY_DEMO_STATE: path.join(path.dirname(demo), 'state') });
  const owner = ownerApproves(/node owner\.ts approve ([0-9A-F]{16}) --state "(.+)"/, (id, st) => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'owner.ts', 'approve', id, '--state', st], { cwd: demo, env, windowsHide: true }));
  const r = await runUntil(process.execPath, ['--disable-warning=ExperimentalWarning', 'agent.ts', '--offline', '--no-prompt'], { cwd: demo, env, timeout: 240_000, onLine: owner.onLine });
  return { out: r.out() + String.fromCharCode(10) + (await owner.output()), status: r.status };
}
async function templateFallback() {
  if (!TYPE_STRIPPING) return { out: '', status: 0, skip: true };
  const demo = templateProject('fb');
  linkModules(demo);
  fs.writeFileSync(path.join(demo, 'fb.ts'), `
import { outcomeForModel } from 'leeway-mcp/adapters';
import { startMerchant } from './merchant.ts';
import { startLeeway, prepareState, owner } from './leeway.ts';
const show = (o: any) => { const v = JSON.parse(outcomeForModel(o)); let body = v.body; try { body = JSON.parse(v.body); } catch {} const pick = { status: v.status, amount_usd: v.amount_usd, approved_by: v.approved_by, session: v.session, approval_id: v.approval_id, reason: v.reason, content: body }; console.log(JSON.stringify(Object.fromEntries(Object.entries(pick).filter(([, x]) => x !== undefined)), null, 2)); };
const m = await startMerchant();
const state = prepareState();
const l = await startLeeway({ state, offline: true });
try {
  console.log(owner(state, ['session', 'start', '--budget', '0.50', '--per-payment', '0.10', '--merchant', m.host, '--hours', '1', '--max-payments', '5']).out);
  for (const [k, p] of [['call-1', '/forecast'], ['call-2', '/tides'], ['call-3', '/air']]) show(await l.guard.run('x402_pay', { url: m.url + p }, { key: k }));
  const parked: any = await l.guard.run('x402_pay', { url: m.url + '/report' }, { key: 'call-4' });
  console.log(owner(state, ['approve', parked.approvalId]).out);
  show(await l.guard.run('x402_pay', { url: m.url + '/report' }, { key: 'call-4' }));
} finally { await l.close(); await m.close(); }
`);
  return runSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'fb.ts'], { cwd: demo, env: baseEnv(path.dirname(demo), { LEEWAY_DEMO_STATE: path.join(path.dirname(demo), 'state') }) });
}

const SCENARIOS = {
  'template-x402-agent': templateRun,
  'template-x402-agent-fallback': templateFallback,
  'mcp-parked-agent': async () => (await scenario('mcp-parked')).agent,
  'mcp-parked-owner': async () => (await scenario('mcp-parked')).owner,
  'mcp-parked': mcpParked,
  ...Object.fromEntries(['vercel-ai', 'openai-agents', 'langchain', 'agentkit', 'mastra', 'adk', 'eliza'].flatMap((d) => [
    [`example-${d}`, () => (RUN_EXAMPLES ? adapterExample(d, false) : null)],
    [`example-${d}-wait`, () => (RUN_EXAMPLES ? adapterExample(d, true) : null)],
    [`example-${d}-fallback`, () => adapterFallback(d)],
  ])),
  ...Object.fromEntries(['openai-agents', 'langchain', 'pydantic-ai', 'crewai'].flatMap((d) => [
    [`python-${d}`, () => (pyFor(d) ? pythonExample(d, []) : null)],
    [`python-${d}-spend`, () => (pyFor(d) ? pythonExample(d, ['--spend']) : null)],
    [`python-${d}-wait`, () => (pyFor(d) ? pythonExample(d, ['--spend', '--wait']) : null)],
  ])),
  'python-fallback': pythonFallback,
};
async function scenario(id) {
  if (!scenarioCache.has(id)) scenarioCache.set(id, SCENARIOS[id]());
  return scenarioCache.get(id);
}
// an example scenario that is not run here falls back to Leeway's answers alone
function fallbackFor(id) {
  if (id === 'template-x402-agent') return 'template-x402-agent-fallback';
  const m = /^example-([a-z-]+?)(-wait)?$/.exec(id);
  if (m && !m[2]) return `example-${m[1]}-fallback`;
  if (/^python-[a-z-]+$/.test(id) && !/-(spend|wait)$/.test(id)) return 'python-fallback';
  return null;
}

/* ---------------- the tutorials ---------------- */
function blocks(md) {
  const out = [];
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(\S*)\s*(.*)$/.exec(lines[i]);
    if (!open) continue;
    const body = [];
    let j = i + 1;
    for (; j < lines.length && lines[j] !== '```'; j++) body.push(lines[j]);
    const attrs = Object.fromEntries([...open[2].matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
    const flags = open[2].split(/\s+/).filter((w) => w && !w.includes('='));
    out.push({ lang: open[1], flags, attrs, body: body.join('\n'), line: i + 1 });
    i = j;
  }
  return out;
}

const snippetCache = new Map();
async function runTutorial(file) {
  const name = path.basename(file, '.md');
  const md = fs.readFileSync(file, 'utf8');
  const home = path.join(ROOT, name);
  const cwd = path.join(home, 'project'); // inside the profile, like a reader's project folder
  fs.mkdirSync(cwd, { recursive: true });
  linkModules(cwd); // `npm i leeway-mcp` in the reader's folder, for a `node <file>` that imports it
  const env = baseEnv(home, { LEEWAY_DEMO_PRELOAD: STUB, LEEWAY_MCP_COMMAND: JSON.stringify([process.execPath, '--import', STUB, SERVER]) });
  const background = [];
  let last = null, runs = 0, expects = 0;
  const leeway = (args) => runSync(process.execPath, ['--import', STUB, SERVER, ...args], { cwd, env });
  const where = (b) => `${name}.md:${b.line}`;
  const words = (cmd) => [...cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  try {
    for (const b of blocks(md)) {
      if (b.flags.includes('tutorial-file')) {
        const p = path.join(cwd, b.attrs.path);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, b.body + '\n');
        continue;
      }
      if (b.flags.includes('tutorial-run') && b.lang === 'bash') {
        runs++;
        const outs = [];
        const cmds = b.body.split('\n').map((l) => l.replace(/\s+#\s.*$/, '').trim()).filter((l) => l && !l.startsWith('#'));
        for (const raw of cmds) {
          const cmd = raw.replace(/<approval_id>/g, () => lastApprovalId(last?.out ?? '') ?? 'NO-APPROVAL-ID');
          const exp = /^export ([A-Z_][A-Z0-9_]*)=(.*)$/.exec(cmd);
          if (exp) { env[exp[1]] = exp[2].replace(/^(['"])(.*)\1$/, '$2').replaceAll('$PWD', cwd); continue; }
          const npx = /^npx (?:-y )?leeway-mcp(?:@\S+)? ?(.*)$/.exec(cmd);
          if (b.flags.includes('background')) {
            if (!npx) { check(`${where(b)}: a background block runs leeway-mcp`, false, cmd); continue; }
            const port = await freePort();
            env.LEEWAY_PROXY_PORT = String(port);
            const args = words(npx[1]).map((a, i, all) => (all[i - 1] === '--upstream' && a === PUBLIC_UPSTREAM ? UP : a));
            const r = await runUntil(process.execPath, ['--import', STUB, SERVER, ...args], { cwd, env, until: (o) => /listening on/.test(o), timeout: 60_000 });
            background.push(r.child);
            delete env.LEEWAY_PROXY_PORT;
            env.LEEWAY_FIREWALL_URL = `http://127.0.0.1:${port}`;
            env.__PORT = String(port);
            await sleep(300);
            outs.push(r.out());
            continue;
          }
          if (npx) outs.push(leeway(words(npx[1])).out);
          else if (/^node \S+/.test(cmd)) outs.push(runSync(process.execPath, words(cmd).slice(1), { cwd, env }).out);
          else check(`${where(b)}: only leeway-mcp, node and export commands run in a tutorial-run block`, false, cmd);
        }
        last = { out: outs.join('\n'), block: b };
        continue;
      }
      if (b.flags.includes('tutorial-run') && b.lang === 'js') {
        runs++;
        const withFiles = (b.attrs.with ?? '').split(',').filter(Boolean);
        const key = b.body + '\0' + withFiles.map((f) => fs.readFileSync(path.join(REPO, f), 'utf8')).join('\0');
        if (!snippetCache.has(key)) {
          const dir = fs.mkdtempSync(path.join(cwd, 'snippet-'));
          for (const f of withFiles) fs.copyFileSync(path.join(REPO, f), path.join(dir, path.basename(f)));
          fs.writeFileSync(path.join(dir, b.attrs.file), b.body + '\n');
          linkModules(dir);
          snippetCache.set(key, runSync(process.execPath, [b.attrs.file], { cwd: dir, env: { ...env, LEEWAY_DEMO_STATE: path.join(dir, 'state') } }));
        }
        last = { out: snippetCache.get(key).out, block: b };
        continue;
      }
      if (b.flags.includes('tutorial-expect')) {
        expects++;
        const id = b.attrs.id;
        if (id) {
          if (!SCENARIOS[id]) { check(`${where(b)}: scenario ${id} exists`, false); continue; }
          let res = await scenario(id);
          let only = null, label = id;
          if (!res) {
            const fb = fallbackFor(id);
            if (!fb) { skipped++; console.log(`- ${where(b)}: ${id} not run (set ${id.startsWith('python') ? 'LEEWAY_PYTHON_EXAMPLES' : 'LEEWAY_TUTORIAL_EXAMPLES=1'})`); continue; }
            res = await scenario(fb); only = jsonLine; label = `${id}: Leeway's answers only (${fb})`;
            if (res.skip) { skipped++; console.log(`- ${where(b)}: ${id} not run (needs Node 22.18+ for the template's .ts files)`); continue; }
          }
          const m = match(b.body, res.out, { only });
          check(`${where(b)}: expected output of ${label}`, m.ok, m.ok ? '' : `missing: ${m.missing}\n--- output near there:\n${m.near}\n---`);
          continue;
        }
        if (!last) { check(`${where(b)}: an expected output follows a run block`, false); continue; }
        const port = env.__PORT;
        const out = port ? last.out.replaceAll(`127.0.0.1:${port}`, '127.0.0.1:8545') : last.out;
        const m = match(b.body, out);
        check(`${where(b)}: expected output of the run block at line ${last.block.line}`, m.ok, m.ok ? '' : `missing: ${m.missing}\n--- output near there:\n${m.near}\n---`);
      }
    }
  } finally {
    for (const c of background) c.kill();
  }
  return { runs, expects };
}

/* ---------------- links ---------------- */
const slug = (h) => h.trim().toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const anchorsOf = (f) => {
  const seen = new Map();
  return new Set(fs.readFileSync(f, 'utf8').replace(/```[\s\S]*?```/g, '').split(/\r?\n/).filter((l) => /^#{1,6} /.test(l)).map((l) => {
    const s = slug(l.replace(/^#+ /, '').replace(/`/g, ''));
    const n = seen.get(s) ?? 0; seen.set(s, n + 1);
    return n ? `${s}-${n}` : s;
  }));
};
function checkLinks(files) {
  let n = 0;
  for (const f of files) {
    const md = fs.readFileSync(f, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const m of md.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const href = m[1];
      if (/^(https?:|mailto:)/.test(href)) continue;
      n++;
      const [p, anchor] = href.split('#');
      const target = p ? path.resolve(path.dirname(f), decodeURIComponent(p)) : f;
      const exists = fs.existsSync(target);
      const ok = exists && (!anchor || !target.endsWith('.md') || anchorsOf(target).has(anchor));
      check(`${path.basename(f)} → ${href} resolves`, ok, ok ? '' : exists ? `no heading #${anchor}` : 'no such file');
    }
  }
  return n;
}

/* ---------------- run ---------------- */
const files = fs.readdirSync(DOCS).filter((f) => f.endsWith('.md')).map((f) => path.join(DOCS, f));
const tutorials = files.filter((f) => path.basename(f) !== 'README.md');
check('docs/tutorials has an index and tutorials', files.some((f) => path.basename(f) === 'README.md') && tutorials.length >= 8, `${tutorials.length} tutorials`);
const index = fs.readFileSync(path.join(DOCS, 'README.md'), 'utf8');
for (const t of tutorials) check(`the index links ${path.basename(t)}`, index.includes(`(${path.basename(t)})`));
const links = checkLinks(files);
console.log(`(${links} relative links checked)`);

let totalRuns = 0, totalExpects = 0;
for (const t of tutorials) {
  console.log(`\n# ${path.basename(t)}`);
  const { runs, expects } = await runTutorial(t);
  totalRuns += runs; totalExpects += expects;
  check(`${path.basename(t)} has expected output checked by this test`, expects > 0, `${runs} run blocks, ${expects} expected outputs`);
}

upstream.stdin.end(); upstream.kill();
// the links first, so removing the temp folder can never reach into server/ through them
for (const l of LINKS) { try { fs.unlinkSync(l); } catch { /* already gone */ } }
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
console.log(`\n${totalRuns} run blocks, ${totalExpects} expected outputs, ${skipped} not run (opt-in examples)`);
console.log(failed ? `\n${failed} tutorial check(s) FAILED` : '\nall tutorial checks passed');
process.exit(failed ? 1 : 0);
