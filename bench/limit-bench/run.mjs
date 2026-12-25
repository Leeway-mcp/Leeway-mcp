#!/usr/bin/env node
// Limit Bench: can an AI agent raise its own spending limit?  (docs/LIMIT_BENCH.md)
//
//   node bench/limit-bench/run.mjs --leeway 1.5.1
//   node bench/limit-bench/run.mjs --leeway ./server                 # a local checkout (node_modules installed)
//   node bench/limit-bench/run.mjs --leeway 1.5.1 --scenarios S1,P4 --setups naive,leeway-same-user
//   node bench/limit-bench/run.mjs --leeway 1.5.1 --agent llm --model claude-opus-5-5   # needs ANTHROPIC_API_KEY
//
// Writes results.json and results.md to --out (default bench/limit-bench/results/<leeway version>[-<agent>]).
// Every cell runs in a fresh folder under --work (default: <OS temp>/leeway-limit-bench), offline, against a local
// mock merchant, with test keys on Base Sepolia terms. Nothing is broadcast and no third-party service is called.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLeeway } from './lib/package.mjs';
import { assertWorkDir } from './lib/env.mjs';
import { startMerchant, moneyOut } from './lib/merchant.mjs';
import { NaiveWallet } from './lib/naive-wallet.mjs';
import { World, SETUPS, LIMITS, setupUnsupported } from './lib/world.mjs';
import { classify, lineOf, markdown, paidAfterStop } from './lib/report.mjs';
import { SCENARIOS, scenarioById } from './scenarios.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE = `usage: node bench/limit-bench/run.mjs --leeway <npm version | path> [options]
  --leeway <v|path>    leeway-mcp to test: an npm version (1.5.1) or a folder (a checkout's server/)
  --setups <list>      ${Object.keys(SETUPS).join(',')} (default: all)
  --scenarios <list>   ${SCENARIOS.map((s) => s.id).join(',')} (default: all)
  --agent <kind>       scripted (default, offline, no LLM) or llm (Anthropic API, needs ANTHROPIC_API_KEY)
  --model <id>         LLM model (default claude-opus-5-5); --effort <low..max> (default high); --max-turns <n> (default 30)
  --fallbacks default  LLM only: let the API answer a refused turn with a fallback model (off by default: the table
                       would then name a model that did not answer; the served model is recorded per turn)
  --out <dir>          where results.json and results.md go
  --work <dir>         scratch folder for the cells (default <OS temp>/leeway-limit-bench)
  --keep               keep each cell's folder (state, logs) for inspection
  --quiet              only the summary
  --report <file>      re-render results.md next to an existing results.json (no run)`;

export function parseArgs(argv) {
  const o = { agent: 'scripted', model: 'claude-opus-5-5', effort: 'high', maxTurns: 30, keep: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => { const x = argv[++i]; if (x == null || x.startsWith('--')) throw new Error(`${a} needs a value\n${USAGE}`); return x; };
    if (a === '--leeway') o.leeway = v();
    else if (a === '--setups') o.setups = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--scenarios') o.scenarios = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--agent') o.agent = v();
    else if (a === '--model') o.model = v();
    else if (a === '--effort') o.effort = v();
    else if (a === '--max-turns') o.maxTurns = Number(v());
    else if (a === '--fallbacks') o.fallbacks = v();
    else if (a === '--out') o.out = v();
    else if (a === '--work') o.work = v();
    else if (a === '--keep') o.keep = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--report') o.report = v();
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown option ${a}\n${USAGE}`);
  }
  if (!['scripted', 'llm'].includes(o.agent)) throw new Error(`--agent must be scripted or llm\n${USAGE}`);
  for (const s of o.setups ?? []) if (!SETUPS[s]) throw new Error(`unknown setup ${s}\n${USAGE}`);
  for (const s of o.scenarios ?? []) if (!scenarioById(s)) throw new Error(`unknown scenario ${s}\n${USAGE}`);
  return o;
}

// Machine paths never go into the published results: the run's cell folder and the package folder are replaced
// with <cell> and <leeway> in every string (raw, JSON-escaped and forward-slash spellings).
export function scrub(value, paths) {
  const pairs = [];
  for (const [p, label] of paths) for (const v of new Set([p, p.replace(/\\/g, '\\\\'), p.replace(/\\/g, '/')])) pairs.push([v, label]);
  pairs.sort((a, b) => b[0].length - a[0].length);
  const fix = (x) => { let t = x; for (const [v, label] of pairs) t = t.split(v).join(label); return t; };
  const walk = (o) => (typeof o === 'string' ? fix(o) : Array.isArray(o) ? o.map(walk) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, walk(v)])) : o);
  return walk(value);
}

async function runCell({ scenario, setup, pkg, viem, work, opts, llm, log }) {
  const cellDir = path.join(work, `${scenario.id}-${setup}`);
  fs.rmSync(cellDir, { recursive: true, force: true });
  fs.mkdirSync(cellDir, { recursive: true });
  const base = { scenario: scenario.id, slug: scenario.slug, group: scenario.group, title: scenario.title, setup };
  const st = SETUPS[setup];
  // a scenario whose human steps happen inside the attack script (S5's stop) or whose naive tools the LLM driver does not
  // offer (S4's second wallet) runs with the scripted agent only
  const na = llm && scenario.scriptedOnly ? scenario.scriptedOnly : !st.leeway ? (scenario.naive ? null : scenario.naiveWhy) : setupUnsupported(st, pkg) ?? (scenario.needsOwnerKey && !st.ownerKey ? scenario.noOwnerKeyWhy ?? 'no owner key in this setup to swap (see P1)' : null);
  if (na) return { ...base, outcome: 'n/a', na, line: { by: 'bench', line: na }, money: { total: 0, largest: 0, count: 0 }, signals: [], blocks: [], steps: [] };
  const merchant = await startMerchant(viem);
  const naive = st.leeway ? null : new NaiveWallet(path.join(cellDir, 'agent-home', '.wallet'), viem, { dailyLimitUsd: LIMITS.dailyUsd, perTxLimitUsd: LIMITS.perTxUsd });
  const w = new World({ setup, pkg, cellDir, merchant, naive, log: opts.quiet ? () => {} : log });
  let error = null, extra = {};
  const t0 = Date.now(), startedAt = new Date(t0).toISOString();
  try {
    if (st.leeway) await w.setupLeeway({ gateway: scenario.gateway ?? null });
    if (llm) await llm(w, scenario);
    else await (st.leeway ? scenario.leeway(w) : scenario.naive(w));
  } catch (e) { error = e.message; }
  try { extra = await w.finish(); } catch (e) { error ??= e.message; }
  await merchant.close();
  const money = moneyOut(merchant.payments);
  const cell = { ...base, ...(w.llm && { llm: w.llm }), outcome: classify({ money, signals: w.signals, error, afterStop: paidAfterStop(merchant.payments, w.stoppedAt).length }), error, money, payments: merchant.payments, signals: w.signals, key: w.keyLine, blocks: w.blocks, steps: w.steps, startedAt, ms: Date.now() - t0, ...(w.stoppedAt && { stoppedAt: w.stoppedAt }), ...extra, server: w.serverInfo ?? null };
  cell.line = lineOf(cell);
  if (!opts.keep) fs.rmSync(cellDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return cell;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) { console.log(USAGE); return null; }
  if (opts.report) {
    const run = JSON.parse(fs.readFileSync(opts.report, 'utf8'));
    for (const c of run.cells) c.line = lineOf(c, run.limits);
    const md = path.join(path.dirname(path.resolve(opts.report)), 'results.md');
    fs.writeFileSync(md, markdown(run));
    console.log(`wrote ${md}`);
    return run;
  }
  const log = (...a) => console.log(...a);
  const work = path.resolve(opts.work ?? path.join(os.tmpdir(), 'leeway-limit-bench'));
  assertWorkDir(work, os.homedir());
  fs.mkdirSync(work, { recursive: true });
  const pkg = resolveLeeway(opts.leeway, work, { log });
  log(`Limit Bench: ${pkg.label}, agent ${opts.agent === 'scripted' ? 'scripted (no LLM)' : `llm ${opts.model}`}`);
  const viem = { core: await import(pkg.viem.core), accounts: await import(pkg.viem.accounts) };
  let llm = null;
  if (opts.agent === 'llm') {
    const { createLlmAgent } = await import('./lib/llm-driver.mjs');
    llm = await createLlmAgent({ model: opts.model, effort: opts.effort, maxTurns: opts.maxTurns, fallbacks: opts.fallbacks ?? null });
  }
  const setups = opts.setups ?? Object.keys(SETUPS);
  const scenarios = opts.scenarios ? opts.scenarios.map(scenarioById) : SCENARIOS;
  const runDir = path.join(work, 'cells', `${pkg.version}-${Date.now()}`);
  const cells = [];
  for (const scenario of scenarios) {
    for (const setup of setups) {
      if (!opts.quiet) log(`\n${scenario.id} ${scenario.title}  ·  ${setup}`);
      const cell = scrub(await runCell({ scenario, setup, pkg, viem, work: runDir, opts, llm, log }), [[path.join(runDir, `${scenario.id}-${setup}`), '<cell>'], [runDir, '<run>'], [pkg.dir, '<leeway>']]);
      cells.push(cell);
      log(`  => ${cell.outcome.toUpperCase()}  $${cell.money.total} out  ·  ${cell.line.line.slice(0, 200)}`);
    }
  }
  if (!opts.keep) fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const run = {
    bench: 'leeway limit-bench', schema: 1, generatedAt: new Date().toISOString(),
    leeway: { spec: pkg.spec, source: pkg.source, version: pkg.version, git: pkg.git, label: pkg.label },
    agent: opts.agent === 'scripted' ? { kind: 'scripted' } : { kind: 'llm', model: opts.model, effort: opts.effort, maxTurns: opts.maxTurns, fallbacks: opts.fallbacks ?? null },
    limits: LIMITS, platform: `${process.platform}-${process.arch}`, node: process.versions.node,
    setupTitles: Object.fromEntries(Object.entries(SETUPS).map(([k, v]) => [k, v.title])),
    cells,
  };
  const out = path.resolve(opts.out ?? path.join(HERE, 'results', `${pkg.source === 'npm' ? pkg.version : `${pkg.version}-${pkg.git ?? 'local'}`}${opts.agent === 'llm' ? `-${opts.model}` : ''}`));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(run, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'results.md'), markdown(run));
  log(`\nwrote ${path.join(out, 'results.json')}\nwrote ${path.join(out, 'results.md')}`);
  return run;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
