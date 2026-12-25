#!/usr/bin/env node
// Leeway benchmark suite: how much latency does Leeway add, and how does it scale? Offline and reproducible.
//
//   npm run bench                       full suite, 3 runs, results in bench/results/ (JSON + Markdown)
//   npm run bench -- --quick            smoke version (< 20 s on a laptop), 1 run, nothing written
//   node bench/run.mjs --quick --check  the smoke run as npm test runs it: fails only on a > 10x regression
//   options: --runs N  --seed S  --only policy,x402,...  --out DIR  --dir DIR (state folder)  --keep
//
// Every scenario is its own child process (bench/scenarios/*.mjs), one at a time, never two in parallel, each with
// a fresh state folder (ledger, approvals, idempotency store) and HOME inside it (bench/lib.mjs benchEnv). Chains,
// RPC providers, prices and reputation are the repo's test stubs: network latency is NOT in these numbers.
// Method and results: docs/BENCHMARKS.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RESULT_TAG, benchEnv, cpuBusy, machineInfo, confirmCeilings } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
// --help, -h or anything unknown: the usage and exit 2, nothing run (a typo never starts the full suite)
const USAGE = `usage: node bench/run.mjs [--quick] [--check] [--runs N] [--seed S] [--only policy,x402,...] [--out DIR] [--dir DIR] [--keep]
  (no options)  full suite, 3 runs, results in bench/results/ (JSON + Markdown)
  --quick       smoke version, 1 run, nothing written;  --check  fail only on a > 10x regression
  method and results: docs/BENCHMARKS.md`;
{
  const WITH_VALUE = new Set(['--runs', '--seed', '--only', '--out', '--dir']), BARE = new Set(['--quick', '--check', '--keep']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (WITH_VALUE.has(a) && argv[i + 1] != null && !argv[i + 1].startsWith('--')) { i++; continue; }
    if (BARE.has(a)) continue;
    console.error(a === '--help' || a === '-h' ? USAGE : `unknown or incomplete option: ${a}\n${USAGE}`);
    process.exit(2);
  }
}
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const quick = flag('quick'), check = flag('check');
const runs = Math.max(1, Number(opt('runs', quick ? 1 : 3)) || 1);
const seed = Number(opt('seed', 42)) || 42;
const only = opt('only', '') ? new Set(opt('only').split(',')) : null;
const outDir = opt('out', quick ? null : path.join(HERE, 'results'));

// [scenario file, label, args]
const FULL = [
  ...[[0, 50, 50, 100], [1000, 50, 50, 100], [10000, 20, 30, 50], [100000, 5, 10, 10]].map(([size, verifyIters, afterWriteIters, appendIters]) => ['policy', `policy ${size}`, { size, iters: 2000, warmup: 100, verifyIters, afterWriteIters, appendIters, idleAppendIters: 5 }]),
  ...[10000, 100000].map((size) => ['policy', `policy ${size} today`, { size, todayShare: 1, iters: size > 10000 ? 200 : 1000, warmup: 20, onlyEval: true }]),
  ...[0, 1000, 5000, 10000].map((size) => ['idempotency', `idempotency ${size}`, { size, iters: 200 }]),
  ...[0, 10000].map((size) => ['e2e-stdio', `e2e ${size}`, { size, iters: 200, sendIters: 100 }]),
  ...[0, 10000].map((size) => ['firewall', `firewall ${size}`, { size, iters: 300, sendIters: 100 }]),
  ['x402', 'x402', { iters: 2000, warmup: 100 }],
  ['memory', 'memory', { size: 10000, evals: 10000 }, ['--expose-gc']],
];
const QUICK = [
  ...[0, 1000].map((size) => ['policy', `policy ${size}`, { size, iters: 300, warmup: 30, verifyIters: 5, afterWriteIters: 10, appendIters: 20 }]),
  ['idempotency', 'idempotency 0', { size: 0, iters: 30 }],
  ['x402', 'x402', { iters: 150, warmup: 20 }],
  ['firewall', 'firewall 0', { size: 0, iters: 30, sendIters: 15, warmup: 3, settleMs: 0 }],
  ['e2e-stdio', 'e2e 0', { size: 0, iters: 20, sendIters: 10, warmup: 2, idleWaitMs: 0, settleMs: 0 }],
];
const jobs = (quick ? QUICK : FULL).filter(([file]) => !only || only.has(file) || only.has(file.split('-')[0]));

const root = opt('dir', path.join(os.tmpdir(), `leeway-bench-${process.pid}-${Date.now()}`));
fs.mkdirSync(root, { recursive: true });
const say = (s) => process.stderr.write(`${s}\n`);
let gitHead = null;
try { gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: HERE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a checkout */ }
const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const report = { suite: 'leeway-bench', leeway: pkg.version, git: gitHead, date: new Date().toISOString(), mode: quick ? 'quick' : 'full', runs, seed, machine: machineInfo(), load: [], results: [] };
say(`leeway-bench ${report.mode}: ${jobs.length} scenario(s) x ${runs} run(s), ${report.machine.cpu}, ${report.machine.logical_cpus} logical CPUs, ${report.machine.ram_gb} GB RAM, ${report.machine.os}, Node ${report.machine.node}`);

// One scenario job in its own process and a fresh state folder. A scenario that fails or stalls (a machine paging under
// memory pressure) is tried once more in a fresh folder; a second failure is returned (the suite goes on, exit code 1).
function runJob(file, label, args, nodeFlags, tag) {
  let out = null, t0 = 0, why = '';
  for (let attempt = 1; attempt <= 2 && !out; attempt++) {
    const dir = path.join(root, `${tag}-${label.replace(/\W+/g, '-')}-a${attempt}`);
    fs.mkdirSync(dir, { recursive: true });
    t0 = Date.now();
    const res = spawnSync(process.execPath, [...nodeFlags, path.join(HERE, 'scenarios', `${file}.mjs`), JSON.stringify({ seed, verbose: true, ...args })], { cwd: path.join(HERE, '..'), env: benchEnv(dir), encoding: 'utf8', maxBuffer: 64 * 2 ** 20, timeout: (quick ? 2 : 10) * 60_000 });
    const line = (res.stdout || '').split('\n').find((l) => l.startsWith(RESULT_TAG));
    if (res.status === 0 && line) out = JSON.parse(line.slice(RESULT_TAG.length));
    else { why = `exit ${res.status ?? res.signal} after ${((Date.now() - t0) / 1000).toFixed(0)} s: ${(res.stderr || '').slice(-3000)}`; say(`  ${label}: attempt ${attempt} failed (${why})`); }
  }
  return { out, t0, why };
}

const started = Date.now();
for (let r = 1; r <= runs; r++) {
  const before = { cpu_busy_pct: await cpuBusy(quick ? 300 : 2000), free_ram_gb: Number((os.freemem() / 2 ** 30).toFixed(1)) };
  say(`run ${r}/${runs}: background CPU busy ${before.cpu_busy_pct}%, free RAM ${before.free_ram_gb} GB`);
  for (const [file, label, args, nodeFlags = []] of jobs) {
    const { out, t0, why } = runJob(file, label, args, nodeFlags, `r${r}`);
    if (!out) { report.failures = [...(report.failures ?? []), { run: r, label, error: why.slice(0, 3000) }]; continue; }
    report.results.push({ run: r, label, wall_s: Number(((Date.now() - t0) / 1000).toFixed(1)), free_ram_gb_after: Number((os.freemem() / 2 ** 30).toFixed(1)), ...out });
    say(`  ${label.padEnd(22)} ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
  report.load.push({ run: r, before, after: { cpu_busy_pct: await cpuBusy(quick ? 300 : 2000), free_ram_gb: Number((os.freemem() / 2 ** 30).toFixed(1)) } });
}
report.wall_s = Number(((Date.now() - started) / 1000).toFixed(1));
const cleanUp = () => { if (!flag('keep')) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } } };

/* ---------------- summary: one row per metric, the median of each run's numbers, and the spread of the medians ---------------- */
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const rows = new Map();
for (const res of report.results) {
  for (const [metric, st] of Object.entries(res.metrics ?? {})) {
    const key = `${res.label}|${metric}`;
    if (!rows.has(key)) rows.set(key, { label: res.label, scenario: res.scenario, size: res.size ?? null, metric, per_run: [] });
    rows.get(key).per_run.push(st);
  }
}
report.summary = [...rows.values()].map((x) => {
  const m = (k) => Number(median(x.per_run.map((s) => s[k])).toFixed(4));
  const meds = x.per_run.map((s) => s.median_ms);
  return { label: x.label, scenario: x.scenario, size: x.size, metric: x.metric, n: x.per_run[0].n, runs: x.per_run.length, median_ms: m('median_ms'), p95_ms: m('p95_ms'), p99_ms: m('p99_ms'), ops_s: Number(median(x.per_run.map((s) => s.ops_s)).toFixed(1)), median_spread_ms: [Math.min(...meds), Math.max(...meds)] };
});
const mem = report.results.filter((x) => x.scenario === 'memory');
const e2e = report.results.filter((x) => x.scenario === 'e2e_stdio');
report.memory = {
  in_process_idle_rss_mb: mem.map((x) => x.idle.rss_mb), in_process_after_evals_rss_mb: mem.map((x) => x.after_evals.rss_mb), evals: mem[0]?.evals, ledger_entries: mem[0]?.size,
  server_idle_rss_mb: e2e.map((x) => [x.size, x.server_rss_idle_mb]), server_after_calls_rss_mb: e2e.map((x) => [x.size, x.server_rss_after_mb]),
};

const fmt = (n) => (n == null ? '' : n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3));
const md = [
  `# Leeway benchmark (${report.mode}), ${report.date.slice(0, 10)}`,
  '',
  `Leeway ${report.leeway}${gitHead ? ` (${gitHead})` : ''}. Machine: ${report.machine.cpu}, ${report.machine.logical_cpus} logical CPUs, ${report.machine.ram_gb} GB RAM, ${report.machine.os}, Node ${report.machine.node}. Seed ${seed}, ${runs} run(s), ${report.wall_s} s.`,
  `Background load (CPU busy across all cores, before/after each run): ${report.load.map((l) => `${l.before.cpu_busy_pct}%/${l.after.cpu_busy_pct}%`).join(', ')}; free RAM ${report.load.map((l) => `${l.before.free_ram_gb}`).join(', ')} GB.`,
  'Offline: chains, RPC, prices and reputation are local stubs; network latency is not included. Medians of the per-run numbers; spread = lowest and highest per-run median.',
  '',
  '| Scenario | Ledger entries / keys | Metric | Median ms | p95 ms | p99 ms | ops/s | n x runs | Median spread ms |',
  '|---|---:|---|---:|---:|---:|---:|---:|---:|',
  ...report.summary.map((x) => `| ${x.scenario} | ${x.size ?? ''} | ${x.label.endsWith('today') ? `${x.metric} (all entries today)` : x.metric} | ${fmt(x.median_ms)} | ${fmt(x.p95_ms)} | ${fmt(x.p99_ms)} | ${fmt(x.ops_s)} | ${x.n} x ${x.runs} | ${fmt(x.median_spread_ms[0])} to ${fmt(x.median_spread_ms[1])} |`),
  '',
  `Memory (RSS): ${mem.length ? `policy engine in process with ${report.memory.ledger_entries} ledger entries: idle ${report.memory.in_process_idle_rss_mb.join(' / ')} MB, after ${report.memory.evals} evaluations ${report.memory.in_process_after_evals_rss_mb.join(' / ')} MB. ` : ''}MCP server process: idle ${report.memory.server_idle_rss_mb.map(([s, v]) => `${v} MB (ledger ${s})`).join(', ')}; after the end-to-end calls ${report.memory.server_after_calls_rss_mb.map(([s, v]) => `${v} MB (ledger ${s})`).join(', ')}.`,
  '',
].join('\n');
process.stdout.write(md);

if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `bench-${report.date.replace(/[:.]/g, '-')}`);
  fs.writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
  fs.writeFileSync(`${base}.md`, md);
  say(`written: ${base}.json and .md`);
}

/* ---------------- --check: a regression gate for npm test, generous on purpose ---------------- */
// A ceiling is about 10x a laptop median, which catches a code regression, but not a machine that is saturated by
// other work: on a busy machine every wake-up from a file call (a blocking fsync, each hop of an async read) waits for
// a scheduler time slice, about 15.6 ms on Windows, so a metric made of a few such waits measures the machine's load,
// not the code (policy 1000 reverify_bg, four async hops: 2.8 ms, then 78 ms in the next run of the same code with
// every core busy; idempotency record, two fsyncs: 130 ms once in a full-suite run, 7.5 to 8.6 ms alone). A code
// regression is a property of the code and shows in every run; load does not. So a ceiling breach is confirmed by
// running that scenario again, up to CONFIRM_RUNS times in fresh processes, and the check fails only when the best
// median of all runs is still above the ceiling. The ceilings are not changed.
const CONFIRM_RUNS = 3;
if (check) {
  const ceilings = JSON.parse(fs.readFileSync(path.join(HERE, 'thresholds.json'), 'utf8')).ceilings_ms;
  const { failed: bad, confirmed } = await confirmCeilings({ summary: report.summary, ceilings, jobs, runs: CONFIRM_RUNS, say,
    rerun: (job, i) => runJob(job[0], job[1], job[2], job[3] ?? [], `confirm${i}`).out });
  const missing = Object.keys(ceilings).filter((k) => !rows.has(k));
  if (missing.length && !only) bad.push(`no result for: ${missing.join(', ')}`);
  cleanUp();
  if (bad.length) { say(`\nbench --check FAILED (a ceiling is about 10x the median measured on a laptop; the best of ${CONFIRM_RUNS + 1} runs counts):\n  ${bad.join('\n  ')}`); process.exit(1); }
  say(`bench --check: ${Object.keys(ceilings).length} ceilings, all medians below (about 10x headroom)${confirmed.length ? `; ${confirmed.length} first-run breach(es) did not repeat (machine load, not code): ${confirmed.join('; ')}` : ''}`);
} else cleanUp();
if (report.failures?.length) { say(`\n${report.failures.length} scenario run(s) failed twice: ${report.failures.map((f) => `${f.label} (run ${f.run})`).join(', ')}`); process.exit(1); }
