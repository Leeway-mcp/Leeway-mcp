// Invariant fuzzer for the money-critical core (test/fuzz/harness.mjs has the generator, the oracle and the invariants).
// Seeded and replayable: every failure prints its seed, the invariant, the step and a replay command.
//   node test/invariant-fuzz.js                      CI mode: seeds from a fixed base, as many as start within 40 s (npm test)
//   node test/invariant-fuzz.js --seed 123 --trace   replay one seed, printing every step
//   node test/invariant-fuzz.js --seeds 200 --ops 120 --budget 0 --shrink   longer runs (scripts/invariant-fuzz-long.mjs)
//   node test/invariant-fuzz.js --replay ops.json    a saved (shrunk) operation list: { cfg, ops }
// Every run lives in a scratch folder under LEEWAY_FUZZ_DIR (default: the system temp folder), with its own HOME,
// APPDATA, LOCALAPPDATA and TEMP: nothing is read from or written to the real ~/.leeway-mcp. Offline: the x402
// merchants are local, test/fixtures/chain-stub.mjs answers RPC in-process and refuses every broadcast.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configFor, generate, runCase, shrink, INVARIANTS } from './fuzz/harness.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const flag = (k) => argv.includes(k);
if (flag('--help') || flag('-h')) { console.log('usage: node test/invariant-fuzz.js [--seed n | --seeds n --base n] [--ops n] [--budget ms] [--replay file] [--shrink] [--trace] [--out file]'); process.exit(0); }
{ const valued = ['--base', '--budget', '--ops', '--out', '--replay', '--seed', '--seeds'], known = [...valued, '--shrink', '--trace'];
  const bad = argv.filter((a, i) => a.startsWith('-') && !known.includes(a) && !valued.includes(argv[i - 1]));
  if (bad.length) { console.error(`unknown option ${bad.join(' ')} (try --help)`); process.exit(2); } }
const root = path.join(process.env.LEEWAY_FUZZ_DIR || path.join(os.tmpdir(), 'leeway-fuzz'), `run-${Date.now().toString(36)}`);
fs.mkdirSync(root, { recursive: true });

const trace = flag('--trace');
const nOps = Number(arg('--ops', 60));
const budgetMs = Number(arg('--budget', 40_000)); // CI mode: no new seed starts after 40 s (a run takes ~5-10 s)
// CI mode's fixed seeds: the first four start on probation, as `leeway-mcp stdio` and from the modules, and reach the 1.9.0
// paths (a breaker stop, an agent stop, a resume signed on probation, the keystore wallet on Windows)
const base = Number(arg('--base', 7048));
const single = arg('--seed', null);
const seeds = single != null ? [Number(single)] : Array.from({ length: Number(arg('--seeds', 1000)) }, (_, i) => base + i);
const replay = arg('--replay', null);
const doShrink = flag('--shrink');
const out = arg('--out', null);

let failures = 0, runs = 0, steps = 0, spends = 0, paid = 0, crashes = 0;
// the 1.9.0 paths a run went through: breaker stops written, agent stops written, resumes signed on probation, keystore runs
const seen = { breakerStops: 0, selfStops: 0, probationResumes: 0, keystoreRuns: 0 };
const started = Date.now();
const found = [];

async function one(cfg, ops, label) {
  const r = await runCase(cfg, ops, { root, trace });
  runs++; steps += r.stats.steps; spends += r.stats.spends; paid += r.stats.paid; crashes += r.stats.crashes;
  seen.breakerStops += r.stats.breakerStops ?? 0; seen.selfStops += r.stats.selfStops ?? 0; seen.probationResumes += r.stats.probationResumes ?? 0; if (r.stats.wallet === 'keystore') seen.keystoreRuns++;
  if (r.ok) { if (!trace) process.stdout.write('.'); return r; }
  failures++;
  const v = r.violations[0];
  console.log(`\n✕ ${label}: [${v.inv}] at step ${v.step}: ${v.detail}`);
  console.log(`  invariant: ${INVARIANTS[v.inv] ?? v.inv}`);
  console.log(`  op: ${JSON.stringify(ops[v.step - 1] ?? null)}`);
  console.log(`  replay: node test/invariant-fuzz.js --seed ${cfg.seed} --ops ${ops.length} --trace   (state kept in ${r.dir})`);
  const rec = { seed: cfg.seed, inv: v.inv, step: v.step, detail: v.detail, cfg, ops: ops.slice(0, v.step) };
  if (doShrink && v.inv !== 'harness') {
    const min = await shrink(cfg, rec.ops, v.inv, { root, say: (s) => console.log(s) });
    rec.minimal = min;
    console.log(`  minimal (${min.length} ops): ${JSON.stringify(min)}`);
  }
  found.push(rec);
  return r;
}

if (replay) {
  const { cfg, ops } = JSON.parse(fs.readFileSync(replay, 'utf8'));
  await one(cfg, ops, `replay ${replay}`);
} else {
  for (const seed of seeds) {
    if (budgetMs > 0 && Date.now() - started > budgetMs) break;
    const cfg = configFor(seed);
    await one(cfg, generate(seed, nOps, cfg), `seed ${seed}`);
  }
}
if (out) fs.writeFileSync(out, JSON.stringify({ runs, steps, spends, paid, crashes, seen, failures, found, ms: Date.now() - started }, null, 2));
try { if (!failures) fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${runs} run(s), ${steps} steps, ${spends} signed spends (${paid} x402 payments received, ${crashes} crashes) in ${Math.round((Date.now() - started) / 1000)} s`);
console.log(`1.9.0 paths: ${seen.breakerStops} breaker stop(s), ${seen.selfStops} agent stop(s), ${seen.probationResumes} resume(s) signed on probation, ${seen.keystoreRuns} keystore run(s)`);
console.log(failures ? `${failures} run(s) violated an invariant` : `all ${Object.keys(INVARIANTS).length} invariants held`);
process.exit(failures ? 1 : 0);
