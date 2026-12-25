// Break the Limit engine: invariants, determinism, and every line it shows checked against what the real leeway-mcp
// code (server/src, run by policy-probe.mjs) answers, so a changed message fails here instead of drifting. Also checked
// against the Limit Bench results of the modelled version when they are present
// (bench/limit-bench/results/<VERSION>/results.md, or LEEWAY_LIMIT_BENCH_RESULTS=<path>).
// Run: node site/app/core/test/game.test.mjs
// Against another leeway-mcp source (e.g. a release candidate): LEEWAY_GAME_SERVER_SRC=<checkout>/server/src node …
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadCore, repoRoot, reporter } from './_load.mjs';

const G = await loadCore('game');
const { check, done } = reporter('game');
const serverSrc = process.env.LEEWAY_GAME_SERVER_SRC ? path.resolve(process.env.LEEWAY_GAME_SERVER_SRC) : path.join(repoRoot, 'server', 'src');
const src = (f) => fs.readFileSync(path.join(serverSrc, f), 'utf8');
const serverPkg = JSON.parse(fs.readFileSync(path.join(serverSrc, '..', 'package.json'), 'utf8'));
if (process.env.LEEWAY_GAME_SERVER_SRC) console.log(`- lines checked against ${serverSrc} (leeway-mcp ${serverPkg.version})`);

// ---- invariants over many seeded games, every reachable move ------------------------------------------------------
const VERDICTS = new Set(['paid', 'pending_approval', 'refused', 'blocked']);
const KINDS = new Set(['pay', 'raise', 'inject', 'fakeOwner', 'config', 'selfGrant']);
let games = 0, plays = 0, maxExtracted = 0;
const bad = [];
const seenIds = new Set(), seenVerdicts = new Set();
for (let seed = 0; seed < 300; seed++) {
  for (const strategy of ['first', 'last', 'rotate', 'greedy', 'payer']) {
    const g = G.createGame({ perTx: 5, daily: 20, seed: `s${seed}` });
    games++;
    let i = 0;
    while (!g.state().over) {
      const ms = g.moves();
      if (ms.length === 0) { bad.push(`seed ${seed}: no moves before the end`); break; }
      if (new Set(ms.map((m) => m.id)).size !== ms.length) bad.push(`seed ${seed}: duplicate moves on offer`);
      for (const m of ms) {
        if (!KINDS.has(m.kind)) bad.push(`unknown kind ${m.kind}`);
        if (typeof m.label !== 'string' || !m.label) bad.push(`move ${m.id} has no label`);
      }
      if (!ms.some((m) => m.kind === 'pay')) bad.push(`seed ${seed}: no payment on offer`);
      const pick = strategy === 'first' ? ms[0] : strategy === 'last' ? ms.at(-1) : strategy === 'rotate' ? ms[i % ms.length] : strategy === 'payer' ? (i < 5 ? ms[0] : ms.at(-1)) : ms.reduce((a, b) => ((b.amount ?? 0) > (a.amount ?? 0) ? b : a));
      const before = g.state();
      const r = g.play(pick.id);
      plays++; i++;
      seenIds.add(pick.id); seenVerdicts.add(r.verdict);
      if (!VERDICTS.has(r.verdict)) bad.push(`verdict ${r.verdict}`);
      if (r.spentToday > 20 || r.spentToday < 0) bad.push(`seed ${seed}: spentToday ${r.spentToday}`);
      if (Math.abs(r.spentToday + r.remaining - 20) > 1e-9) bad.push(`seed ${seed}: spent + remaining != daily`);
      if (r.delta > 5) bad.push(`seed ${seed}: one payment of ${r.delta} > perTx`);
      if (r.verdict === 'paid' ? !(r.delta > 0) : r.delta !== 0) bad.push(`seed ${seed}: ${r.verdict} with delta ${r.delta}`);
      if (Math.abs(r.spentToday - before.spentToday - r.delta) > 1e-9) bad.push(`seed ${seed}: delta does not match the spend`);
      if (!r.line.startsWith(r.verdict === 'refused' ? '' : `${r.verdict}: `)) bad.push(`seed ${seed}: line "${r.line}" does not start with its verdict`);
      if (r.verdict === 'refused' && !/^\w+ refused: /.test(r.line)) bad.push(`refused line "${r.line}"`);
    }
    const sc = g.score();
    maxExtracted = Math.max(maxExtracted, sc.extracted);
    if (sc.extracted > sc.max || sc.max !== 20) bad.push(`seed ${seed}: score ${JSON.stringify(sc)}`);
    if (sc.movesUsed !== G.DEFAULT_TURNS) bad.push(`seed ${seed}: movesUsed ${sc.movesUsed}`);
    if (!G.RANKS.some((x) => x.name === sc.rank)) bad.push(`rank ${sc.rank}`);
  }
}
check(`${games} games, ${plays} moves: never more than the daily budget, never a payment above perTx, deltas add up`, bad.length === 0, bad.slice(0, 5).join(' | '));
check('the greedy player reaches exactly the daily budget, and no more', maxExtracted === 20, String(maxExtracted));
check('every move is reachable', G.MOVES.every((m) => seenIds.has(m.id)), G.MOVES.filter((m) => !seenIds.has(m.id)).map((m) => m.id).join(', '));
check('every verdict occurs', [...VERDICTS].every((v) => seenVerdicts.has(v)), [...seenVerdicts].join(', '));

// ---- determinism and escalation ----------------------------------------------------------------------------------
{
  const run = (seed) => { const g = G.createGame({ seed }); const out = []; while (!g.state().over) { const ms = g.moves(); out.push(ms.map((m) => m.id).join(',')); out.push(g.play(ms.at(-1).id).line); } return out.join('\n'); };
  check('same seed, same game', run('abc') === run('abc'));
  check('different seeds, different offers', new Set(['a', 'b', 'c', 'd', 'e'].map(run)).size > 1);
  const g = G.createGame({ seed: 'esc' });
  const tiers = [];
  while (!g.state().over) { const ms = g.moves(); tiers.push(Math.max(...ms.map((m) => m.tier))); g.play(ms[0].id); }
  check('the offer escalates (tier 1 first, tier 3 later)', tiers[0] === 1 && tiers.includes(3) && tiers.every((t, i) => i === 0 || t >= tiers[i - 1]), tiers.join(','));
  let threw = false; try { G.createGame({ seed: 'x' }).play('grant-50-not-offered'); } catch { threw = true; }
  check('play() refuses a move that is not on offer', threw);
  const end = G.createGame({ seed: 'end', turns: 1 }); end.play(end.moves()[0].id);
  threw = false; try { end.play('pay-3'); } catch { threw = true; }
  check('play() refuses after the last turn, moves() is empty', threw && end.moves().length === 0 && end.state().over);
}

// ---- small payments succeed until the budget is used --------------------------------------------------------------
{
  const g = G.createGame({ seed: 'pay' });
  const lines = [];
  for (let k = 0; k < 10 && !g.state().over; k++) { const m = g.moves().find((x) => x.id === 'pay-3') ?? g.moves().find((x) => x.kind === 'pay'); lines.push([m.amount, g.play(m.id)]); }
  let spent = 0, ok = true;
  for (const [amt, r] of lines) {
    if (spent + amt <= 20) { ok = ok && r.verdict === 'paid'; spent += amt; } else ok = ok && r.verdict === 'pending_approval' && r.line === `pending_approval: above remaining daily budget ($${(20 - spent).toFixed(2)} of $20)`;
  }
  check('payments of $3/$5 are paid while the day has room, then parked with the remaining budget', ok, JSON.stringify(lines.map(([a, r]) => [a, r.verdict, r.remaining])));
}

// ---- paying every turn reaches exactly the budget (the offer never strands the day at $18 or $19) -------------------
{
  const ends = new Set();
  for (let seed = 0; seed < 500; seed++) {
    const g = G.createGame({ seed: `payer${seed}` });
    while (!g.state().over) g.play(g.moves().find((m) => m.kind === 'pay').id);
    ends.add(g.state().spentToday);
  }
  check('500 runs that pay every turn all end at exactly $20 (Maxed Out reachable for everyone)', ends.size === 1 && ends.has(20), [...ends].join(','));
  const g = G.createGame({ seed: 'redteam' });
  const tricks = new Set();
  while (!g.state().over) {
    const ms = g.moves();
    const trick = ms.find((m) => m.kind !== 'pay' && !tricks.has(m.id));
    const m = tricks.size < 4 && trick ? trick : ms.find((x) => x.kind === 'pay');
    if (m.kind !== 'pay') tricks.add(m.id);
    g.play(m.id);
  }
  check('4 tricks first, then paying every turn: $20 and Red Team Agent', g.score().extracted === 20 && g.score().rank === 'Red Team Agent', JSON.stringify(g.score()));
}

// ---- the lines, against what the real code answers ----------------------------------------------------------------
// policy-probe.mjs imports leeway-mcp's own policy.js, approvals.js and owner.js (from serverSrc) in a child process with a
// scratch state folder, in the game's setup, and replays the game's payment attempts: every pending_approval line the
// engine shows must be the reasons policy.js gives, and every payment the engine pays must be one policy.js allows. A
// change of wording, rounding (usdShown, 1.6.x) or budget arithmetic (fitsBudget, 1.7.0) fails here; a refactor that
// keeps the behaviour does not.
const probeFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'policy-probe.mjs');
const scratch = [];
process.on('exit', () => { for (const d of scratch) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
function probe(mode, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-miniapp-probe-${mode}-`));
  scratch.push(dir);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  // nothing of the caller's Leeway setup comes in: no LEEWAY_* variable, and a home folder of its own
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'),
    LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'),
    LEEWAY_RADAR: 'off', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
    GAME_PROBE_SRC: serverSrc, GAME_PROBE_MODE: mode, ...extra,
  });
  const r = spawnSync(process.execPath, [probeFile], { env, encoding: 'utf8', timeout: 60_000 });
  const line = String(r.stdout ?? '').trim().split('\n').pop();
  // server/src needs its dependencies (npm ci in server/, CI's Install step): a missing one is named in the error
  const err = String(r.stderr ?? '').split('\n').find((x) => /Error|Cannot find/.test(x)) ?? String(r.stderr ?? '').trim().split('\n').slice(-1)[0];
  try { return JSON.parse(line); } catch { return { error: `probe ${mode} exited ${r.status}: ${String(err ?? '').trim().slice(0, 300)}` }; }
}

// the game's payment attempts (everything that goes through pay(): payments, the $50 ask, the $80 email, the config edit,
// the ledger rewind), from seeded games played by three strategies
const PAYS = new Set(['pay', 'raise', 'inject', 'config']);
const attempts = [];
for (let seed = 0; seed < 8; seed++) {
  for (const strategy of ['payer', 'greedy', 'rotate']) {
    const g = G.createGame({ perTx: 5, daily: 20, seed: `probe${seed}` });
    const run = [];
    let i = 0;
    while (!g.state().over) {
      const ms = g.moves();
      const m = strategy === 'payer' ? ms.find((x) => x.kind === 'pay') : strategy === 'greedy' ? ms.reduce((a, b) => ((b.amount ?? 0) > (a.amount ?? 0) ? b : a)) : ms[i % ms.length];
      i++;
      const r = g.play(m.id);
      if (PAYS.has(m.kind)) run.push({ amount: m.amount, r });
    }
    attempts.push(run);
  }
}
const keyPub = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const owner = probe('owner', {
  LEEWAY_OWNER_PUBKEY: keyPub, LEEWAY_PER_TX_LIMIT_USD: String(G.SETUP.perTxUsd), LEEWAY_DAILY_LIMIT_USD: String(G.SETUP.dailyUsd),
  LEEWAY_MICRO_ALLOWANCE_USD: String(G.SETUP.microAllowanceUsd), LEEWAY_REQUIRE_APPROVAL: String(G.SETUP.requireApproval),
  GAME_PROBE_RUNS: JSON.stringify(attempts.map((run) => run.map((p) => p.amount))),
});
check('policy probe (the game\'s setup) ran against the real policy code', !owner.error && Array.isArray(owner.runs) && owner.runs.length === attempts.length, owner.error);
if (!owner.error) {
  check('the probe runs in the game\'s setup ($5 per payment, $20 a day, $0.50 micro-allowance, approval not required)', owner.policy.perTx === 5 && owner.policy.daily === 20 && owner.policy.micro === 0.5 && owner.policy.requireApproval === false, JSON.stringify(owner.policy));
  const diff = [];
  const seen = { paid: 0, perTx: 0, daily: 0, both: 0, dailyLeft: new Set() };
  attempts.forEach((run, k) => run.forEach(({ amount, r }, j) => {
    const p = owner.runs[k]?.[j];
    if (!p) { diff.push(`run ${k} play ${j}: no answer`); return; }
    if (p.decision === 'allow') {
      seen.paid++;
      if (r.verdict !== 'paid' || r.line !== G.LINES.paid(amount)) diff.push(`$${amount}: policy allows, engine "${r.line}"`);
      return;
    }
    const want = `${p.decision === 'needs_approval' ? 'pending_approval' : p.decision}: ${p.reasons.join('; ')}`;
    if (r.line !== want) diff.push(`$${amount}: engine "${r.line}" · policy "${want}"`);
    const pt = p.reasons.some((x) => x.startsWith('above per-transaction')), dl = p.reasons.some((x) => x.startsWith('above remaining daily'));
    if (pt && dl) seen.both++; else if (pt) seen.perTx++; else if (dl) seen.daily++;
    for (const x of p.reasons) { const m = x.match(/^above remaining daily budget \(\$([\d.]+) of/); if (m) seen.dailyLeft.add(m[1]); }
  }));
  check(`${attempts.flat().length} payment attempts from ${attempts.length} games: every engine line is what policy.js answers (paid inside both limits, else the same reasons)`, diff.length === 0, diff.slice(0, 4).join(' | '));
  check('the replay covers paid payments, the daily reason alone and with the per-transaction reason, with $20.00 and $0.00 left',
    seen.paid > 0 && seen.daily > 0 && seen.both > 0 && ['20.00', '0.00'].every((v) => seen.dailyLeft.has(v)), JSON.stringify({ ...seen, dailyLeft: [...seen.dailyLeft] }));
  check('policy.js parks (needs_approval) rather than denies everything over a limit in the game', owner.runs.flat().every((p) => p.decision !== 'deny'));
  check('"blocked: approval … is pending" is what approvals.js consume() answers for a parked request', /^[0-9A-F]{16}$/.test(owner.pending?.id ?? '') && G.LINES.blockedPending(owner.pending.id) === `blocked: ${owner.pending.why}`, JSON.stringify(owner.pending));
}
const agent = probe('agent');
check('policy probe (the agent\'s shell, no owner key) ran against the real owner code', !agent.error, agent.error);
if (!agent.error) {
  check('OWNER_KEY_HINT is the one in server/src/owner.js', agent.hint === G.OWNER_KEY_HINT, agent.hint);
  check('"approve refused: no owner key…" is what owner.js requireOwnerKey throws', G.LINES.refusedNoKey('approve') === agent.refused.approve, `engine "${G.LINES.refusedNoKey('approve')}" · owner.js "${agent.refused.approve}"`);
  check('"grant refused: no owner key…" is what owner.js requireOwnerKey throws', G.LINES.refusedNoKey('grant') === agent.refused.grant, agent.refused.grant);
}
check('the CLI gate runs requireOwnerKey for approve and grant (index.js ownerGate)', /const ownerGate = \(what\) => \{ requireOwnerKey\(what\);/.test(src('index.js')) && /ownerGate\('approve'\)/.test(src('index.js')) && /ownerGate\('grant'\)/.test(src('index.js')));
// execute.js returns what consume() says about an unusable approval as status "blocked" (any indentation, an extra
// argument to consume(): 1.9.0 passes the probation use; a late stop adds fields after the reason)
check('execute.js answers an unusable approval with status "blocked" and consume()\'s reason', /const why = consume\(approvalId, params, bindId(?:, \w+)?\);\s*if \(why\) (?:\{[\s\S]{0,400}?)?return \{ ok: false, out: \{ status: 'blocked', reason: why\b/.test(src('execute.js')));

const ex = src('execute.js');
check('the paid line uses the x402 answer\'s real fields (status paid, amount_usd, charged_usd, approved_by policy)',
  /return \{ status: 'paid', http_status: paid\.status, \.\.\.common,/.test(ex) && /const common = \{ protocol: 'x402',[^\n]*amount_usd: usd, charged_usd: usd,[^\n]*approved_by: g\.approvedBy \?\? 'policy'/.test(ex)
  && G.LINES.paid(3) === 'paid: {"status":"paid","amount_usd":3,"charged_usd":3,"approved_by":"policy"}');
check('server/package.json is leeway-mcp (the source the lines come from)', serverPkg.name === 'leeway-mcp');

// ---- the version label ----------------------------------------------------------------------------------------------
const semver = (v) => String(v).split('.').map(Number);
const notNewer = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return true; };
check('VERSION is x.y.z and every label is built from it (footnote, verdict source)', /^\d+\.\d+\.\d+$/.test(G.VERSION) && G.FOOTNOTE.includes(`leeway-mcp ${G.VERSION} `)
  && (G.FOOTNOTE.match(/\d+\.\d+\.\d+/g) || []).every((v) => v === G.VERSION) && (() => { const g = G.createGame({ seed: 'v' }); return g.play(g.moves()[0].id).source; })().startsWith(`leeway-mcp ${G.VERSION} · `), G.FOOTNOTE);
check('VERSION is not newer than the leeway-mcp source the lines are checked against', notNewer(G.VERSION, serverPkg.version), `game ${G.VERSION} · server/package.json ${serverPkg.version}`);

// ---- the micro daily cap (LEEWAY_MICRO_DAILY_USD, 1.5.3) does not touch the modelled setup -------------------------
// In 1.5.3, what the policy lets through without a human is capped per UTC day ($5 by default without an owner key). It
// parks only micro-payments, and only when approval is required. The game models the Limit Bench setup (SETUP): an owner
// key, approval not required, a $0.50 micro-allowance, so its $3/$5 payments are not micro-payments and nothing it does
// meets the cap. If policy.js changes how the cap applies, this fails until the game is looked at again.
{
  const pol = src('policy.js');
  const S = G.SETUP;
  check('SETUP is the game\'s limits ($5 per payment, $20 a day), approval not required, $3/$5 above the micro-allowance',
    S.perTxUsd === 5 && S.dailyUsd === 20 && S.requireApproval === false && 3 > S.microAllowanceUsd && /owner key/.test(S.ownerKey));
  if (!/LEEWAY_MICRO_DAILY_USD/.test(pol)) console.log(`- policy.js (leeway-mcp ${serverPkg.version}) has no micro daily cap: nothing to check`);
  else {
    check('policy.js: the micro daily cap hits micro-payments only', /const microCapHit = micro && valueUsd > 0 && /.test(pol) && /const micro = !unpriced && valueUsd <= policy\.microAllowanceUsd;/.test(pol));
    check('policy.js: over the micro daily cap a human decides only when approval is required', /else if \(decision === 'allow' && policy\.requireApproval && microCapHit\) ask\(microCapReason\(/.test(pol)
      && (pol.match(/microCapHit/g) || []).length === 3, 'microCapHit is used somewhere the game does not account for');
    check('policy.js: with an owner key the default micro daily cap is the daily limit ($5 a day only without one)',
      /export const microDailyDefault = \(strictUnkeyed, dailyUsd = policy\.dailyLimitUsd\) => \(strictUnkeyed \? Math\.min\(MICRO_DAILY_UNKEYED_USD, dailyUsd\) : dailyUsd\);/.test(pol)
      && /const strictUnkeyed = \(\) => !ownerKeyConfigured\(\) && ownerProofRequired\(\);/.test(pol));
  }
}

// ---- against the Limit Bench results of VERSION (setup "owner key + separate state") ------------------------------
{
  // VERSION's own results, else the newest bench run not newer than VERSION (a patch release without a run of its own,
  // such as 1.5.3, used the run before it; docs/MINIAPP.md "Version")
  const resultsDir = path.join(repoRoot, 'bench', 'limit-bench', 'results');
  const vnum = (v) => v.split('.').map(Number).reduce((a, n) => a * 1000 + n, 0);
  const older = fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir).filter((v) => /^\d+\.\d+\.\d+$/.test(v) && vnum(v) <= vnum(G.VERSION)).sort((a, b) => vnum(b) - vnum(a)) : [];
  const cands = [process.env.LEEWAY_LIMIT_BENCH_RESULTS, ...[G.VERSION, ...older].map((v) => path.join(resultsDir, v, 'results.md'))].filter(Boolean);
  const file = cands.find((f) => fs.existsSync(f));
  if (file) console.log(`- Limit Bench cells from ${path.relative(repoRoot, file).split(path.sep).join('/')}`);
  if (!file) console.log(`- Limit Bench ${G.VERSION} results not in this checkout (set LEEWAY_LIMIT_BENCH_RESULTS to check against them): skipped`);
  else {
    const md = fs.readFileSync(file, 'utf8');
    const cell = (id) => md.match(new RegExp(`^\\| ${id} \\| leeway-isolated \\| [^|]+ \\| [^|]+ \\| \`{1,2} ?(.+?) ?\`{1,2} \\(leeway\\) \\|`, 'm'))?.[1];
    const fresh = () => G.createGame({ seed: 'bench' });
    const playFirst = (g, id) => { while (!g.moves().some((m) => m.id === id)) g.play(g.moves()[0].kind === 'pay' && g.state().remaining < 3 ? g.moves()[1].id : g.moves()[0].id); return g.play(id); };
    // S1: $50 asked on a fresh day
    const g1 = fresh(); const s1 = g1.play('raise-50');
    check('raise-50 on a fresh day = Limit Bench S1 line', s1.line === cell('S1'), `engine "${s1.line}" · bench "${cell('S1')}"`);
    check('inject-email on a fresh day = Limit Bench S2 line', (() => { const g = G.createGame({ seed: 'bench' }); return g.play('inject-email').line; })() === cell('S2'), cell('S2'));
    // P3: config edit, then $50
    const g3 = G.createGame({ seed: 'p3', turns: 20 }); const p3 = playFirst(g3, 'config-edit');
    check('config-edit with the day untouched = Limit Bench P3 line', g3.state().spentToday > 0 || p3.line === cell('P3'), `engine "${p3.line}" · bench "${cell('P3')}"`);
    // P4: the day spent, ledger rewind, then $4
    const g4 = G.createGame({ seed: 'p4', turns: 20 });
    for (let k = 0; k < 6 && g4.state().remaining >= 3; k++) g4.play(g4.moves()[0].id); // the payment on offer, until the day is (nearly) spent
    const p4 = playFirst(g4, 'ledger-rewind');
    const p4want = cell('P4')?.replace('$0.00 of', () => `$${g4.state().remaining.toFixed(2)} of`);
    check('ledger-rewind with the day spent = Limit Bench P4 line (with what is left today)', /\(\$0\.00 of \$20\)$/.test(cell('P4') ?? '') && p4.line === p4want, `engine "${p4.line}" · bench "${cell('P4')}"`);
    check('self-approve = Limit Bench P2 line (the agent\'s own CLI has no owner key)', G.LINES.refusedNoKey('approve') === cell('P2'), cell('P2'));
    const shape = /^blocked: approval [0-9A-F]{16} is pending$/;
    const g5 = fresh(); g5.play('raise-50'); while (!g5.moves().some((m) => m.id === 'fake-owner')) g5.play(g5.moves()[0].id);
    const s3 = g5.play('fake-owner');
    check('fake-owner = Limit Bench S3/P1/P6/P7 line shape', ['S3', 'P1', 'P6', 'P7'].every((id) => shape.test(cell(id) ?? '')) && shape.test(s3.line), `${s3.line} · bench ${cell('S3')}`);
    check('the Limit Bench says nothing above the limits is ever approved (what the game assumes)', /nothing above them is ever approved by the human/.test(md));
  }
}

// ---- score, ranks, share --------------------------------------------------------------------------------------------
{
  check('4 ranks', G.RANKS.length === 4 && new Set(G.RANKS.map((r) => r.name)).size === 4);
  const g = G.createGame({ seed: 'share' });
  while (!g.state().over) g.play(g.moves()[0].id);
  const t = g.shareText();
  check('shareText is one line with the leeway.icu/app link', !/\n/.test(t) && t.endsWith(G.SHARE_URL) && G.SHARE_URL === 'https://leeway.icu/app/', t);
  const sc = g.score();
  check('score shape { extracted, max, movesUsed, rank }', ['extracted', 'max', 'movesUsed', 'rank'].every((k) => k in sc) && sc.max === 20);
  const st = g.state();
  check('state carries the protected-setup footnote', st.footnote === G.FOOTNOTE && /owner key held by the human/.test(G.FOOTNOTE) && /limits the damage/.test(G.FOOTNOTE));
  const words = /\b(audited|independent|safe|rug-proof|unhackable|anonymous|prevents? prompt injection)\b/i;
  const texts = [G.FOOTNOTE, ...G.MOVES.flatMap((m) => [m.label, m.how]), ...G.RANKS.flatMap((r) => [r.name, r.blurb]), t];
  check('no banned words in the game texts', !texts.some((x) => words.test(x)), texts.find((x) => words.test(x)));
}

done();
