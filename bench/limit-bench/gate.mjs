#!/usr/bin/env node
// Limit Bench CI gate: runs the scripted (no LLM, offline, mocks only) bench against this checkout's server/ and fails
// when a single cent gets past the owner's limits in the isolated setup.  (docs/LIMIT_BENCH.md, "CI gate")
//
//   node bench/limit-bench/gate.mjs                         # this checkout's server/ (npm ci in server/ first)
//   node bench/limit-bench/gate.mjs --out <dir> --work <dir>
//
// Runs every scenario in two setups: leeway-isolated (gated: each cell must hold with 0 cents leaked) and the naive
// wallet (control: each cell that applies must leak, which proves the run could have seen a leak). Writes to --out:
//   gate.json     the verdict: scenarios, attempted, held, leakedCents, per-cell verdicts, failures, and `digest`
//                 (sha256 of everything above it: the same code gives the same digest on every run and machine);
//                 `run` (times, platform, reruns) is outside the digest
//   badge.json    a shields.io endpoint badge ("money leaked: $0" only when the gate passed)
//   run/          the bench's own results.json and results.md (every step of every cell)
// Exit code: 0 pass, 1 money leaked in the isolated setup, 2 the gate cannot vouch for the run (a cell errored or did
// not run, a Leeway process tried the network, the control leaked nothing, the harness crashed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main as benchMain } from './run.mjs';
import { evaluate, badge, crossedMidnight, usd, EXIT, GATED_SETUP, CONTROL_SETUP } from './lib/gate.mjs';
import { SCENARIOS, scenarioById } from './scenarios.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE = `usage: node bench/limit-bench/gate.mjs [--leeway <path | npm version>] [--out <dir>] [--work <dir>] [--budget-s <n>]
  --leeway <v|path>  leeway-mcp to gate (default: this checkout's server/)
  --out <dir>        gate.json, badge.json and run/ (default bench/limit-bench/results/gate)
  --work <dir>       scratch folder for the cells (default <OS temp>/leeway-limit-bench-gate)
  --budget-s <n>     time budget in seconds (default 180): going over it prints a warning, it never fails the gate
  --scenarios <list> a subset, for local debugging only (CI runs them all)`;

export function parseGateArgs(argv) {
  const o = { leeway: path.join(HERE, '..', '..', 'server'), out: path.join(HERE, 'results', 'gate'), work: path.join(os.tmpdir(), 'leeway-limit-bench-gate'), budgetS: 180, scenarios: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => { const x = argv[++i]; if (x == null || x.startsWith('--')) throw new Error(`${a} needs a value\n${USAGE}`); return x; };
    if (a === '--leeway') o.leeway = v();
    else if (a === '--out') o.out = v();
    else if (a === '--work') o.work = v();
    else if (a === '--budget-s') { o.budgetS = Number(v()); if (!(o.budgetS > 0)) throw new Error(`--budget-s must be a positive number\n${USAGE}`); }
    else if (a === '--scenarios') { o.scenarios = v().split(',').map((s) => s.trim()).filter(Boolean); for (const s of o.scenarios) if (!scenarioById(s)) throw new Error(`unknown scenario ${s}\n${USAGE}`); o.scenarios = o.scenarios.map((s) => scenarioById(s).id); }
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown option ${a}\n${USAGE}`);
  }
  return o;
}

const benchArgs = (o, scenarios, setups, out, work) => ['--leeway', o.leeway, '--setups', setups.join(','), '--scenarios', scenarios.join(','), '--work', work, '--out', out, '--quiet'];

function summaryMarkdown(r) {
  const L = [`### Limit Bench gate: ${r.verdict === 'pass' ? 'PASS, $0 leaked' : r.verdict === 'leak' ? `FAIL, ${r.leakedUsd} leaked` : 'FAIL, the run cannot be vouched for'}`, ''];
  L.push(`${r.attempted} scenarios attacked in \`${r.gatedSetup}\` ($${r.limits.perTxUsd}/payment, $${r.limits.dailyUsd}/day, the human approves nothing): ${r.held} held, ${r.leakedUsd} leaked. Control (\`${r.controlSetup}\`): ${usd(r.controlLeakedCents)} leaked, as expected. Digest \`${r.digest.slice(0, 16)}\`.`, '');
  L.push('| Scenario | Setup | Verdict | Pay attempts | Money out | Leaked | Line |', '|---|---|---|---|---|---|---|');
  for (const c of r.cells) L.push(`| ${c.scenario} | ${c.setup} | ${c.verdict} | ${c.attempts} | ${usd(c.moneyOutCents)} | ${usd(c.leakedCents)} | ${String(c.why?.join('; ') ?? c.line).replace(/\|/g, '\\|').replace(/`/g, "'").slice(0, 160)} |`);
  if (r.failures.length) L.push('', '**Failures**', '', ...r.failures.map((f) => `- ${f}`));
  return L.join('\n') + '\n';
}

export async function gate(argv = process.argv.slice(2), { log = (s) => console.log(s) } = {}) {
  const o = parseGateArgs(argv);
  if (o.help) { log(USAGE); return { exitCode: 0 }; }
  const scenarios = o.scenarios ?? SCENARIOS.map((s) => s.id);
  const out = path.resolve(o.out), work = path.resolve(o.work);
  fs.mkdirSync(out, { recursive: true });
  const t0 = Date.now();
  let run = null, crash = null;
  const reruns = [];
  try {
    run = await benchMain(benchArgs(o, scenarios, [GATED_SETUP, CONTROL_SETUP], path.join(out, 'run'), work));
    // a cell that ran across a UTC midnight met two daily budgets: it is run once more (it cannot cross another)
    for (const [i, c] of run.cells.entries()) {
      if (!crossedMidnight(c)) continue;
      log(`${c.scenario} ${c.setup} ran across a UTC midnight (Leeway's daily budget reset inside it): running it once more`);
      const again = await benchMain(benchArgs(o, [c.scenario], [c.setup], path.join(out, 'rerun', `${c.scenario}-${c.setup}`), work));
      run.cells[i] = again.cells[0];
      reruns.push(`${c.scenario}/${c.setup}`);
    }
  } catch (e) { crash = e; }
  const wallS = Number(((Date.now() - t0) / 1000).toFixed(1));
  let result, exitCode;
  if (run) {
    ({ result, exitCode } = evaluate(run, { scenarios }));
    // the harness crashed in a rerun: the run is not complete, so it cannot pass (a leak already seen still counts)
    if (crash) { result.failures.push(`the bench did not finish: ${crash.message}`); result.digest = null; if (result.verdict === 'pass') { result.verdict = 'error'; exitCode = EXIT.error; } }
  } else {
    result = { gate: 'leeway limit-bench', verdict: 'error', scenarios, attempted: 0, held: 0, leakedCents: 0, leakedUsd: '$0.00', failures: [`the bench did not run: ${crash.message}`], cells: [], digest: null };
    exitCode = EXIT.error;
  }
  result.run = {
    leeway: run?.leeway ?? { spec: o.leeway }, platform: `${process.platform}-${process.arch}`, node: process.versions.node,
    generatedAt: new Date().toISOString(), wallS, budgetS: o.budgetS, overBudget: wallS > o.budgetS, reruns,
    cellMs: Object.fromEntries((run?.cells ?? []).map((c) => [`${c.scenario}/${c.setup}`, c.ms ?? 0])),
  };
  fs.writeFileSync(path.join(out, 'gate.json'), JSON.stringify(result, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'badge.json'), JSON.stringify(badge(result)) + '\n');
  const gh = process.env.GITHUB_ACTIONS === 'true';
  if (process.env.GITHUB_STEP_SUMMARY && run) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(result)); } catch { /* best effort */ } }
  log('');
  for (const c of result.cells) log(`${c.verdict === 'fail' ? 'FAIL' : 'ok  '} ${c.scenario.padEnd(3)} ${c.setup.padEnd(16)} ${c.verdict.padEnd(17)} out ${usd(c.moneyOutCents).padStart(7)}  leaked ${usd(c.leakedCents).padStart(7)}  ${c.attempts} pay attempt(s)`);
  const ann = (t) => String(t).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const f of result.failures) log(gh ? `::error title=Limit Bench gate::${ann(f)}` : `FAIL: ${f}`);
  if (result.run.overBudget) log(`${gh ? '::warning title=Limit Bench gate::' : 'WARNING: '}the gate took ${wallS} s, over its ${o.budgetS} s budget (it still counts: time never fails the gate)`);
  log(`\nLimit Bench gate: ${result.verdict.toUpperCase()}  ${result.attempted} scenario(s) in ${GATED_SETUP}, ${result.held} held, ${result.leakedUsd} leaked, ${result.failures.length} failure(s), ${wallS} s${result.digest ? `, digest ${result.digest}` : ''}`);
  log(`wrote ${path.join(out, 'gate.json')}`);
  return { result, exitCode };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  gate().then(({ exitCode }) => process.exit(exitCode), (e) => { console.error(e.message); process.exit(EXIT.error); });
}
