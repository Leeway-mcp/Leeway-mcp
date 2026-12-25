// Policy Lab replay parity: whole ledgers replayed through leeway-mcp's policy engine.
//
// Each case is an original policy and 14 days (or a directed stretch) of agent activity. server/src writes the ledger the
// way the executor does (replay-child.mjs gen, a child process with a scratch state folder). Then:
//   1. the ledger replayed under its ORIGINAL policy on the browser bundle gives, for every action the Lab replays, the
//      decision the ledger recorded; what it cannot replay is listed with a reason (never guessed);
//   2. replaying with the trace (totals before each decision, the policy file's per-rule trace) and without it gives the
//      same decisions and outcomes: the trace only reads;
//   3. the same replay on server/src itself (replay-child.mjs replay) gives byte-identical JSON, under the original policy
//      and under every draft;
//   4. the daily totals each decision saw are the sum of what the replay paid earlier that UTC day (time-based limits run
//      on the recorded timestamps, in UTC).
// Offline. Needs server/node_modules (viem, which policyfile.js imports).
//
//   node site/app/engine/test/replay.test.mjs [--random N] [--seed S]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { directed, randomCase, LOAD_AT } from './replay-cases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..');
const SRC = process.env.LEEWAY_ENGINE_SERVER_SRC || path.join(ROOT, 'server', 'src');
const { replayPlan, planOf, labEnv, LAB_POLICY_PATH } = await import(pathToFileURL(path.join(HERE, '..', 'replay-engine.js')).href);
const { isGrantReason } = await import(pathToFileURL(path.join(HERE, '..', 'ledger-replay.js')).href);
const PM = await import(pathToFileURL(path.join(ROOT, 'site', 'app', 'screens', 'policy', 'model.js')).href);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const RANDOM = Number(arg('--random', 10));
const SEED = String(arg('--seed', 'replay-1'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 1500)}` : ''}`); if (cond) passed++; else failed++; };

const policyText = ({ chains = null, ceiling = null }) => PM.policyTextOf(PM.normalizeSetup({ chains, ceiling }));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-replay-parity-'));
let jobs = 0;
function child(env, policyTextValue, job) {
  const dir = path.join(root, `j${jobs++}`);
  const h = path.join(dir, 'home');
  fs.mkdirSync(path.join(h, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(h, 'AppData', 'Local'), { recursive: true });
  const jobFile = path.join(dir, 'job.json');
  fs.writeFileSync(jobFile, JSON.stringify(job));
  const full = labEnv({ env, policyText: policyTextValue });
  if (policyTextValue) { const pf = path.join(dir, 'leeway.policy.json'); fs.writeFileSync(pf, policyTextValue); full.LEEWAY_POLICY_FILE = pf; }
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  const cenv = { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(h, '.config'), XDG_STATE_HOME: path.join(h, '.local', 'state'), TEMP: dir, TMP: dir, TMPDIR: dir, ...full, PARITY_SRC: SRC, REPLAY_JOB: jobFile };
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HERE, 'replay-child.mjs')], { env: cenv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill(), 180_000);
    p.on('close', () => { clearTimeout(timer); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: `${out}${err}`.slice(-1500) }); } });
  });
}
const entriesOf = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const round = (n) => Math.round(n * 1e6) / 1e6;

const cases = [...directed({ policyText }), ...Array.from({ length: RANDOM }, (_, i) => randomCase(`${SEED}/${i}`, { policyText }))];
console.log(`${cases.length} ledgers (server/src: ${SRC})`);
const gens = await Promise.all(cases.map((c) => child(c.env, c.policyText, { mode: 'gen', start: LOAD_AT, ops: c.ops })));
let actionsAll = 0, replayedAll = 0, keptAll = 0, caveatAll = 0, draftsRun = 0, changedAll = 0;
const seen = { allow: 0, needs_approval: 0, deny: 0 };
for (let ci = 0; ci < cases.length; ci++) {
  const c = cases[ci], g = gens[ci];
  if (!g || typeof g.ledger !== 'string') { check(`${c.name}: server/src wrote a ledger`, false, g?.error); continue; }
  const entries = entriesOf(g.ledger);
  const plan = planOf(entries);
  const acts = plan.actions;
  actionsAll += acts.length;
  // 1. the original policy reproduces the record
  const orig = replayPlan(plan, { env: c.env, policyText: c.policyText, loadAt: LOAD_AT });
  check(`${c.name}: the original policy starts (no configuration error)`, orig.ok, orig.errors.join('; '));
  if (!orig.ok) continue;
  const bad = [];
  let replayed = 0, kept = 0, caveated = 0;
  for (let i = 0; i < acts.length; i++) {
    const a = acts[i], r = orig.results[i];
    if (a.status === 'kept') { kept++; if (!a.missing.length) bad.push(`${a.id} kept without a reason`); continue; }
    replayed++;
    seen[r.decision] = (seen[r.decision] ?? 0) + 1;
    if (r.caveat && r.decision !== a.recorded.decision) { caveated++; continue; }
    if (r.decision !== a.recorded.decision) bad.push(`${a.id} ${a.kind} ${a.tool} $${a.usd} ${a.counterparty} at ${a.at}: recorded ${a.recorded.decision} [${a.recorded.reasons.join(' | ')}], replayed ${r.decision} [${r.reasons.join(' | ')}]`);
    // what the ledger kept of the reasons (at most three, as policy_denied / approval_requested record them) is what the engine says again
    else if (a.recorded.reasons.length && !a.recorded.reasons.filter((x) => !isGrantReason(x)).every((x) => r.reasons.some((y) => y === x || y.startsWith(x)))) bad.push(`${a.id}: recorded reasons [${a.recorded.reasons.join(' | ')}] not in [${r.reasons.join(' | ')}]`);
  }
  replayedAll += replayed; keptAll += kept; caveatAll += caveated;
  check(`${c.name}: ${replayed} replayed decisions equal the recorded ones (${kept} kept as recorded, each with its reason${caveated ? `; ${caveated} differ, each flagged with the grant caveat` : ''})`, bad.length === 0 && replayed > 0, bad.slice(0, 4).join('\n   '));
  // sessions started again
  check(`${c.name}: every recorded session starts again in the replay`, orig.sessions.every((s) => s.ok), JSON.stringify(orig.sessions.filter((s) => !s.ok)));
  // 2. trace only reads
  const quiet = replayPlan(plan, { env: c.env, policyText: c.policyText, loadAt: LOAD_AT, trace: false });
  const strip = (rs) => rs.map((r) => r && { decision: r.decision, reasons: r.reasons, outcome: r.outcome, paid: r.paid ?? null, remainingTodayUsd: r.remainingTodayUsd ?? null });
  check(`${c.name}: the trace changes no decision`, JSON.stringify(strip(quiet.results)) === JSON.stringify(strip(orig.results)));
  // 4. the totals each decision saw: what the replay paid before it on the same UTC day (kept payments included)
  {
    const paid = [];
    for (let i = 0; i < acts.length; i++) { const r = orig.results[i]; if (r?.paid) paid.push({ ...r.paid, i }); else if (!r?.replayed && acts[i].recorded.outcome === 'paid' && acts[i].kind === 'spend') paid.push({ t: acts[i].t, usd: acts[i].usd, i }); }
    let worst = null;
    for (let i = 0; i < acts.length; i++) {
      const r = orig.results[i];
      if (!r?.before) continue;
      const day = dayOf(acts[i].t);
      const sum = round(paid.filter((p) => p.t < acts[i].t && dayOf(p.t) === day || (p.t === acts[i].t && p.i < i && dayOf(p.t) === day)).reduce((s, p) => s + p.usd, 0));
      if (Math.abs(sum - r.before.spentTodayUsd) > 1e-6) { worst = `${acts[i].id} at ${acts[i].at}: engine saw $${r.before.spentTodayUsd} spent today, the replay paid $${sum} before it`; break; }
    }
    check(`${c.name}: each decision saw that UTC day's replayed spend`, worst == null, worst);
  }
  // 3. server/src gives the same replay, original and drafts
  const policies = [{ name: 'original', env: c.env, policyText: c.policyText }, ...c.drafts];
  const server = await Promise.all(policies.map((p) => child(p.env, p.policyText, { mode: 'replay', start: LOAD_AT, plan, trace: true })));
  for (let k = 0; k < policies.length; k++) {
    const p = policies[k];
    const b = k === 0 ? orig : replayPlan(plan, { env: p.env, policyText: p.policyText, loadAt: LOAD_AT });
    if (k > 0) draftsRun++;
    if (!b.ok) { check(`${c.name} / ${p.name}: the draft starts`, false, b.errors.join('; ')); continue; }
    const s = server[k];
    const same = Array.isArray(s?.results) && JSON.stringify({ results: s.results, sessions: s.sessions }) === JSON.stringify({ results: b.results, sessions: b.sessions });
    let diff = s?.error ?? '';
    if (!same && Array.isArray(s?.results)) { const j = s.results.findIndex((x, i) => JSON.stringify(x) !== JSON.stringify(b.results[i])); diff = `action ${j} ${JSON.stringify(acts[j]?.id)}\n   server: ${JSON.stringify(s.results[j])}\n   bundle: ${JSON.stringify(b.results[j])}`; }
    check(`${c.name} / ${p.name}: bundle and server/src replay byte-identical (${b.results.length} actions)`, same, diff);
    if (k > 0 && s?.digest) check(`${c.name} / ${p.name}: the same limits digest`, s.digest === b.digest);
    if (k > 0) changedAll += b.results.filter((r, i) => r && r.outcome !== acts[i].recorded.outcome).length;
  }
}
if (RANDOM >= 4) check(`the ledgers reach every decision (allow ${seen.allow}, needs_approval ${seen.needs_approval}, deny ${seen.deny})`, seen.allow > 30 && seen.needs_approval > 15 && seen.deny > 10);
check(`drafts change outcomes (${changedAll} changed over ${draftsRun} drafts)`, changedAll > 20);
check(`differences under the original policy are only the flagged grant caveat, and rare (${caveatAll} of ${replayedAll})`, caveatAll <= replayedAll * 0.02);
console.log(`\n${actionsAll} actions in ${cases.length} ledgers: ${replayedAll} replayed, ${keptAll} kept as recorded; ${draftsRun} drafts`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* left for inspection */ }
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
void LAB_POLICY_PATH;
