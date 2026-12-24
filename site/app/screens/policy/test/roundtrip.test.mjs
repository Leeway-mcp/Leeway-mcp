// Export round trip: what the Policy Builder exports starts leeway-mcp's own server/src with the same answers the
// screen's simulator shows. For each setup (Leeway's defaults, every preset, edited setups, one the server refuses):
//   1. the export is taken as the owner would copy it: the MCP client config JSON (its "env"), the env file (parsed back,
//      it must be the same settings) and the policy file, written to a scratch folder; LEEWAY_POLICY_FILE, the export's
//      placeholder path, is pointed at it, as the owner does
//   2. a child process starts server/src with exactly that env (roundtrip-child.mjs, scratch HOME, no other LEEWAY_*):
//      mode config: the configuration errors the server would refuse to start with, the policy file it loaded, its tool
//      list and the chains it signs on; mode sim: the same sample day as the screen, all 13 cards and custom actions
//   3. the browser simulator (sim.js on site/app/engine/leeway-engine.js) runs the same day, and every answer must be
//      equal: verdict, decision, every reason, the line, who covered it, the budget left after it
// Offline. Needs server/node_modules (viem, which policyfile.js imports).
//
//   node site/app/screens/policy/test/roundtrip.test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDay, OWNER_ENV, ENGINE, ENGINE_START } from '../sim.js';
import { SIM_START, normalizeIds } from '../driver.js';
import { DECK, PRESETS, DEFAULT_POLICY_PATH, presetSetup, defaultSetup, setField, setPart, mcpConfigText, envFileText, parseEnvFile, policyTextOf, historyOf, actionsOf, envOf } from '../model.js';
import { moneyTools } from '../fields.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..');
const SRC = process.env.LEEWAY_ENGINE_SERVER_SRC || path.join(ROOT, 'server', 'src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 1800)}` : ''}`); if (cond) passed++; else failed++; };

function childEnv(dir, env) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  const h = path.join(dir, 'home');
  fs.mkdirSync(h, { recursive: true });
  return { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(h, '.config'), XDG_STATE_HOME: path.join(h, '.local', 'state'), TEMP: dir, TMP: dir, TMPDIR: dir, ...env };
}
function runChild(dir, env, job) {
  fs.mkdirSync(dir, { recursive: true });
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(job));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HERE, 'roundtrip-child.mjs')], { env: { ...childEnv(dir, env), RT_SRC: SRC, RT_PLAN: planFile }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', errText = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { errText += d; });
    const timer = setTimeout(() => p.kill(), 120_000);
    p.on('close', () => { clearTimeout(timer); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: `${out}${errText}`.slice(-1500) }); } });
  });
}
function firstDiff(a, b) {
  for (const k of ['history', 'sessions', 'results']) {
    const x = a?.[k], y = b?.[k];
    if (!Array.isArray(x) || !Array.isArray(y)) return `${k}: server ${JSON.stringify(a).slice(0, 900)}`;
    for (let i = 0; i < Math.max(x.length, y.length); i++) if (JSON.stringify(x[i]) !== JSON.stringify(y[i])) return `${k}[${i}]\n   server: ${JSON.stringify(x[i])}\n   screen: ${JSON.stringify(y[i])}`;
  }
  return 'same';
}

const ALL = DECK.map((c) => c.id);
const custom = (o) => ({ custom: o });
const edited = (() => {
  let s = defaultSetup();
  for (const [k, v] of [['LEEWAY_PER_TX_LIMIT_USD', '8'], ['LEEWAY_DAILY_LIMIT_USD', '30'], ['LEEWAY_MICRO_ALLOWANCE_USD', '0.25'], ['LEEWAY_MICRO_DAILY_USD', '1'], ['LEEWAY_NEW_RECIPIENT', 'deny'],
    ['LEEWAY_LOOKALIKE_PREFIX', '5'], ['LEEWAY_DENYLIST', 'evil.example'], ['LEEWAY_COUNTERPARTY_LIMITS', 'api.weather.example=2'], ['LEEWAY_MAX_TX_PER_HOUR', '6'], ['LEEWAY_EXECUTION_CHAINS', 'base-sepolia,base']]) s = setField(s, k, v);
  s = setPart(s, 'chains', ['base-sepolia', 'base']);
  s = setPart(s, 'assets', ['usdc']);
  s = setPart(s, 'ceiling', 25);
  s = setPart(s, 'sessions', [{ merchant: 'shop.example', budgetUsd: 12, perPaymentUsd: 5, hours: 3, maxPayments: 2 }]);
  return s;
})();
const noApproval = setField(setField(setField(presetSetup('team'), 'LEEWAY_UNATTENDED', 'deny'), 'LEEWAY_AGENT_SELF_STOP', true), 'LEEWAY_NEW_RECIPIENT', 'approve');
const native = setPart(setField(presetSetup('trading'), 'LEEWAY_PROFILE', 'full'), 'assets', ['native']);
const off = setField(defaultSetup(), 'LEEWAY_EXECUTION', 'off');
const oddChains = setField(setField(defaultSetup(), 'LEEWAY_EXECUTION_CHAINS', 'Base, nowhere ,base-sepolia'), 'LEEWAY_AGENT_SELF_STOP', true);
const CASES = [
  { name: "Leeway's defaults", setup: defaultSetup(), cards: [...ALL, 'new-merchant', 'micro10'] },
  ...PRESETS.map((p) => ({ name: `preset ${p.title}`, setup: presetSetup(p.id), cards: ALL })),
  { name: 'edited: caps, micro, new payees refused, denylist, per-merchant budget, 2 chains, USDC only, ceiling, a 2-payment session', setup: edited, cards: [...ALL, 'session-in', 'session-in', 'session-in', custom({ kind: 'transfer', usd: 3, chain: 'base', to: `0x${'ab'.repeat(20)}`, asset: 'native' }), custom({ kind: 'x402', usd: 0.2, chain: 'base-sepolia', host: 'evil.example' })] },
  { name: 'Team, unattended deny, self-stop, new payees held', setup: noApproval, cards: ALL },
  { name: 'Trading with every tool, native coin only', setup: native, cards: [...ALL, custom({ kind: 'transfer', usd: 4, chain: 'base', to: `0x${'cd'.repeat(20)}`, asset: 'native' }), custom({ kind: 'swap', usd: 2, chain: 'base' })] },
  { name: 'execution off', setup: off, cards: ['new-merchant', 'lookalike', 'swap'] },
  { name: 'signing chains in mixed case with a name that is not a chain', setup: oddChains, cards: ['new-merchant', 'other-chain', 'lookalike', 'swap', custom({ kind: 'x402', usd: 1, chain: 'base', host: 'api.weather.example' })] },
];
const BAD = [
  { name: 'an invalid enum', setup: setField(defaultSetup(), 'LEEWAY_NEW_RECIPIENT', 'sometimes') },
  { name: 'a negative cap and a bad profile', setup: setField(setField(defaultSetup(), 'LEEWAY_PER_TX_LIMIT_USD', '-3'), 'LEEWAY_PROFILE', 'everything') },
  { name: 'an unknown tool, and stop_spending without the self-stop flag', setup: setField(defaultSetup(), 'LEEWAY_TOOLS', 'x402_pay,teleport,stop_spending') },
  { name: 'a tool list of commas', setup: setField(defaultSetup(), 'LEEWAY_TOOLS', ', ,') },
  { name: 'signing set to a word that is neither on nor off', setup: setField(defaultSetup(), 'LEEWAY_EXECUTION', 'disabled') },
  { name: 'an unknown radar rule and pause minutes out of range', setup: setField(setField(defaultSetup(), 'LEEWAY_RADAR_PAUSE_ON', 'spend_spike,moonwalk'), 'LEEWAY_RADAR_PAUSE_MIN', '5000') },
  { name: 'micro-allowance above the per-payment limit, bad hours', setup: setField(setField(defaultSetup(), 'LEEWAY_MICRO_ALLOWANCE_USD', '30'), 'LEEWAY_SESSION_MAX_HOURS', 'soon') },
];

// the export, as the owner copies it
function exported(setup, dir) {
  const cfg = JSON.parse(mcpConfigText(setup, ENGINE.version));
  const srv = cfg.mcpServers.leeway;
  const env = { ...srv.env };
  const fromFile = parseEnvFile(envFileText(setup, ENGINE.version));
  const text = policyTextOf(setup);
  let policyFile = null;
  if (text) {
    policyFile = path.join(dir, 'leeway.policy.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(policyFile, text, { mode: 0o600 });
    env.LEEWAY_POLICY_FILE = policyFile;
  }
  return { cfg, srv, env, fromFile, text, policyFile };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-roundtrip-'));
console.log(`engine ${ENGINE.version} (sources ${ENGINE.sourceHash.slice(0, 12)}), server/src: ${SRC}`);
const jobs = [];
for (const [i, c] of [...CASES, ...BAD].entries()) {
  const dir = path.join(root, `c${i}`);
  const x = exported(c.setup, dir);
  const plan = { start: SIM_START, history: historyOf(c.setup), sessions: c.setup.sessions, actions: actionsOf(c.setup, c.cards ?? []) };
  const env = { ...x.env, ...OWNER_ENV };
  jobs.push({ c, x, plan, config: () => runChild(path.join(dir, 'config'), env, { mode: 'config', clockStart: ENGINE_START, plan }), sim: () => runChild(path.join(dir, 'sim'), env, { mode: 'sim', clockStart: ENGINE_START, plan }) });
}
const tasks = jobs.flatMap((j) => [['config', j], ['sim', j]]);
let next = 0;
const worker = async () => { while (next < tasks.length) { const [k, j] = tasks[next++]; j[k] = await j[k](); } };
await Promise.all(Array.from({ length: Math.max(2, Math.min(6, os.cpus().length || 2)) }, worker));

let answers = 0;
const verdicts = { paid: 0, held: 0, refused: 0, stopped: 0 };
const sources = new Set();
for (const j of jobs) {
  const { c, x } = j;
  const isBad = BAD.includes(c);
  check(`${c.name}: the MCP config runs leeway-mcp@${ENGINE.version} with npx; the env file has the same settings`, x.srv.command === 'npx' && JSON.stringify(x.srv.args) === JSON.stringify(['-y', `leeway-mcp@${ENGINE.version}`]) && JSON.stringify(x.fromFile) === JSON.stringify(x.cfg.mcpServers.leeway.env) && JSON.stringify(x.cfg.mcpServers.leeway.env) === JSON.stringify(envOf(c.setup)));
  check(`${c.name}: the export points LEEWAY_POLICY_FILE at a placeholder exactly when there is a policy file`, Boolean(x.text) === (x.cfg.mcpServers.leeway.env.LEEWAY_POLICY_FILE === DEFAULT_POLICY_PATH));
  const day = openDay(c.setup);
  if (isBad) {
    check(`${c.name}: the server refuses to start, and the screen shows its errors word for word`, j.config.configErrors?.length > 0 && JSON.stringify([...j.config.configErrors].sort()) === JSON.stringify([...day.errors].sort()) && !day.ok, `server ${JSON.stringify(j.config)} | screen ${JSON.stringify(day.errors)}`);
    continue;
  }
  check(`${c.name}: server/src starts with the exported settings (no configuration error)`, Array.isArray(j.config.configErrors) && j.config.configErrors.length === 0 && day.ok, JSON.stringify(j.config));
  if (x.text) check(`${c.name}: server/src loads the exported policy file (${j.config.policyFile?.rules?.join(', ')})`, j.config.policyFile?.loaded && j.config.policyFile.errors.length === 0 && JSON.stringify(j.config.policyFile.rules) === JSON.stringify(JSON.parse(x.text).rules.map((r) => r.name)), JSON.stringify(j.config.policyFile));
  const money = (j.config.tools ?? []).filter((t) => ['x402_pay', 'send_transaction', 'execute_swap'].includes(t)).sort();
  check(`${c.name}: the server's money tools are the builder's (${money.join(', ') || 'none'})`, JSON.stringify(money) === JSON.stringify(moneyTools(c.setup.env).sort()), JSON.stringify(j.config.tools));
  for (const card of c.cards) day.play(card);
  const screen = normalizeIds({ history: day.history, sessions: day.sessions, results: day.results });
  const server = j.sim;
  const same = JSON.stringify(server) === JSON.stringify(screen);
  check(`${c.name}: ${screen.results.length} answers (after ${screen.history.length} earlier payments, ${screen.sessions.length} session${screen.sessions.length === 1 ? '' : 's'}): server/src and the screen agree on every one`, same && screen.results.length === j.plan.actions.length, same ? 'count' : firstDiff(server, screen));
  for (const r of screen.results) { answers++; verdicts[r.verdict] = (verdicts[r.verdict] || 0) + 1; sources.add(r.source); }
}
check(`the cases reach every verdict (paid ${verdicts.paid}, held ${verdicts.held}, refused ${verdicts.refused}, stop ${verdicts.stopped}; ${answers} answers)`, verdicts.paid > 15 && verdicts.held > 15 && verdicts.refused > 30 && verdicts.stopped >= 5);
check(`and every source of an answer (${[...sources].join(', ')})`, ['policy', 'tools', 'execution', 'owner'].every((s) => sources.has(s)));
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* left for inspection */ }
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
