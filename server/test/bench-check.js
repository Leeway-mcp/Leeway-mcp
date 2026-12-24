// bench/run.mjs --check: a ceiling breach is confirmed by running the scenario again, and the check fails only when the
// best median of every run is still above the ceiling (a code regression repeats, machine load does not). Offline, in
// process: confirmCeilings with a fake rerun, no scenario is started.
import { confirmCeilings } from '../bench/lib.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const jobs = [['policy', 'policy 1000', {}], ['idempotency', 'idempotency 0', {}]];
const ceilings = { 'policy 1000|reverify_bg': 20, 'policy 1000|verify': 300, 'idempotency 0|record': 100 };
const row = (label, metric, median_ms) => ({ label, metric, median_ms });
const fakeRerun = (seq) => { const calls = []; return { calls, rerun: async (job, i) => { calls.push([job[1], i]); const m = seq[job[1]]?.[i - 1]; return m == null ? null : { metrics: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { median_ms: v }])) }; } }; };

{
  const f = fakeRerun({});
  const r = await confirmCeilings({ summary: [row('policy 1000', 'reverify_bg', 2.8), row('policy 1000', 'verify', 30), row('idempotency 0', 'record', 9)], ceilings, jobs, runs: 3, rerun: f.rerun });
  check('nothing above a ceiling: no confirm run, nothing failed', f.calls.length === 0 && r.failed.length === 0 && r.confirmed.length === 0);
}
{
  // the load case seen on a saturated laptop: 78 ms in the first run, 2.9 ms in the next one
  const f = fakeRerun({ 'policy 1000': [{ reverify_bg: 2.9, verify: 31 }, { reverify_bg: 3.1 }] });
  const r = await confirmCeilings({ summary: [row('policy 1000', 'reverify_bg', 78), row('policy 1000', 'verify', 30)], ceilings, jobs, runs: 3, rerun: f.rerun });
  check('a breach that does not repeat passes after ONE confirm run', r.failed.length === 0 && f.calls.length === 1 && r.confirmed.length === 1 && /reverify_bg: medians 78, 2\.9 ms, ceiling 20 ms/.test(r.confirmed[0]), JSON.stringify(r));
}
{
  // a real 10x regression: every run is above the ceiling
  const f = fakeRerun({ 'idempotency 0': [{ record: 140 }, { record: 135 }, { record: 150 }] });
  const r = await confirmCeilings({ summary: [row('idempotency 0', 'record', 130)], ceilings, jobs, runs: 3, rerun: f.rerun });
  check('a breach that repeats in every run fails, after all confirm runs', r.failed.length === 1 && f.calls.length === 3 && /record: medians 130, 140, 135, 150 ms, ceiling 100 ms/.test(r.failed[0]), JSON.stringify(r));
  check('the ceiling itself is never changed', ceilings['idempotency 0|record'] === 100);
}
{
  const f = fakeRerun({ 'idempotency 0': [{ record: 120 }, { record: 99 }] });
  const r = await confirmCeilings({ summary: [row('idempotency 0', 'record', 130)], ceilings, jobs, runs: 3, rerun: f.rerun });
  check('the best run counts: one run below the ceiling passes, later runs are skipped', r.failed.length === 0 && f.calls.length === 2);
}
{
  const f = fakeRerun({ 'policy 1000': [null, null, null] });
  const r = await confirmCeilings({ summary: [row('policy 1000', 'reverify_bg', 78)], ceilings, jobs, runs: 3, rerun: f.rerun });
  check('confirm runs that crash prove nothing: still failed', r.failed.length === 1 && f.calls.length === 3);
}
{
  const f = fakeRerun({ 'policy 1000': [{ reverify_bg: 3, verify: 400 }, { verify: 410 }, { verify: 420 }] });
  const r = await confirmCeilings({ summary: [row('policy 1000', 'reverify_bg', 78), row('policy 1000', 'verify', 400)], ceilings, jobs, runs: 3, rerun: f.rerun });
  check('two breaches in one scenario are judged apart (load on one, regression on the other)', r.failed.length === 1 && /verify: medians 400, 400, 410, 420/.test(r.failed[0]) && r.confirmed.length === 1 && /reverify_bg/.test(r.confirmed[0]), JSON.stringify(r));
}
{
  const f = fakeRerun({});
  const r = await confirmCeilings({ summary: [row('firewall 0', 'start', 99999)], ceilings: { 'firewall 0|start': 20000 }, jobs, runs: 3, rerun: f.rerun });
  check('a breach with no job to rerun fails (never passes by default)', r.failed.length === 1 && f.calls.length === 0);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
