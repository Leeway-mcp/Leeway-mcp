// `leeway-mcp try --scenario <name>` (src/tryscenario.js, src/scenarios/, docs/SCENARIOS.md): cited public incidents
// replayed offline on synthetic fixtures. Runs every scenario through the CLI (index.js -> trylaunch.js ->
// tryscenario.js) with a polluted user environment and pins:
//   - each scenario's outcome: every attempted action, the rule that decided it, the owner's decisions, the result
//     totals, what reached the synthetic upstream or merchant, and the ledger kinds the run wrote (verified chain);
//   - the definitions: every fact cites a listed source, every scenario has a primary source, nothing claims more than
//     the copy rules allow (no "prevents prompt injection", no "partner"; "limits the blast radius" is said);
//   - the text output: 80 columns at most, colour only on a terminal or FORCE_COLOR, NO_COLOR wins;
//   - isolation: none of the user's LEEWAY_* settings or files reach a scenario, none of the user's files changes, no
//     outside request is made, the throwaway folder is removed (kept with --keep: ledger and transcript);
//   - the list, --help, `help try`, and the usage errors (exit 2).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-scn-test-'));
const home = path.join(root, 'home'), tmp = path.join(root, 'tmp'), real = path.join(home, '.leeway-mcp');
fs.mkdirSync(real, { recursive: true });
fs.mkdirSync(tmp);
// the user's "real" ~/.leeway-mcp: settings that would change every outcome if they were read, and state that must not change
fs.writeFileSync(path.join(real, 'config.env'), 'LEEWAY_DAILY_LIMIT_USD=100000\nLEEWAY_PER_TX_LIMIT_USD=100000\nLEEWAY_HARD_CAP_USD=100000\n');
fs.writeFileSync(path.join(real, 'ledger.jsonl'), '{"sentinel":true}\n');
const userState = ['ledger.json', 'ledger.jsonl', 'approvals.json', 'upstreams.json'].map((f) => path.join(root, `user-${f}`));
fs.writeFileSync(userState[3], '{"version":1,"upstreams":[]}\n');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 800)}` : ''}`); if (cond) passed++; else failed++; };
const snapshot = (d) => Object.fromEntries(fs.readdirSync(d, { recursive: true }).sort().map((f) => {
  const p = path.join(d, f), st = fs.statSync(p);
  return [f, st.isDirectory() ? 'dir' : `${st.size} ${st.mtimeMs} ${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`];
}));
const userFiles = () => JSON.stringify([snapshot(home), userState.map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null))]);
const before = userFiles();

const env = {
  ...process.env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  LEEWAY_LEDGER: userState[0], LEEWAY_LEDGER_LOG: userState[1], LEEWAY_APPROVALS: userState[2], LEEWAY_UPSTREAMS_FILE: userState[3],
  LEEWAY_DAILY_LIMIT_USD: '100000', LEEWAY_PER_TX_LIMIT_USD: '100000', LEEWAY_HARD_CAP_USD: '100000', leeway_hard_cap_usd: '100000',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:demo-must-not-use', LEEWAY_TELEGRAM_CHAT_ID: '42', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
};
delete env.LEEWAY_CONFIG;
delete env.NO_COLOR; delete env.FORCE_COLOR;
const run = (args, extra = {}) => spawnSync(process.execPath, ['src/index.js', 'try', ...args], { cwd: serverDir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
const leftovers = () => fs.readdirSync(tmp).filter((f) => f.startsWith('leeway-try-'));
const parse = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
const attempts = (t) => t.steps.flatMap((s) => s.events.filter((e) => e.kind === 'attempt'));
const sig = (t) => attempts(t).map((e) => `${e.outcome}:${e.decided_by.map((r) => r.rule).join('+')}`);
const kinds = (t) => t.ledger.rows.map((r) => r.kind);

/* ---------------- A: the definitions ---------------- */
// the trading-bot attack patterns (kind: 'pattern') have their own suite: test/try-trading-scenarios.js
const { SCENARIOS: ALL, INCIDENTS: SCENARIOS, scenarioProblems } = await import('../src/scenarios/index.js');
check('A: four incident scenarios, the chosen incidents', SCENARIOS.map((s) => s.id).join(',') === 'freysa,otp-self-raise,x402-overcharge,aixbt-dashboard');
check('A: the list is the four attack patterns, then the four incidents', ALL.map((s) => s.id).join(',') === 'injection,drain,approve,lookalike-swap,freysa,otp-self-raise,x402-overcharge,aixbt-dashboard', ALL.map((s) => s.id).join(','));
for (const s of SCENARIOS) {
  check(`A: ${s.id} passes its own checks (cited facts, a primary source, synthetic and not-shown lists)`, scenarioProblems(s).length === 0, scenarioProblems(s).join('; '));
  const words = JSON.stringify({ t: s.title, g: s.tagline, f: s.facts, y: s.synthetic, n: s.not_shown }) + s.verdict({ paid_within_cap: { count: 1, usd: 1 }, paid_after_owner_approval: { count: 0, usd: 0 } }).join(' ');
  check(`A: ${s.id}: no "prevents prompt injection", no "partner", no "would have prevented"`, !/prevents? prompt injection|partner|would have prevented|stops? prompt injection/i.test(words), words.match(/prevents? prompt injection|partner|would have prevented/i)?.[0]);
  check(`A: ${s.id}: says "limits the blast radius"`, /limits the blast radius/.test(s.verdict({ paid_within_cap: { count: 1, usd: 1 }, paid_after_owner_approval: { count: 0, usd: 0 } }).join(' ')));
  check(`A: ${s.id}: every source is https and marked primary or secondary`, s.sources.every((x) => /^https:\/\//.test(x.url) && typeof x.primary === 'boolean'));
}
check('A: a fact citing a source that is not listed is refused', scenarioProblems({ ...SCENARIOS[0], facts: [{ text: 'x', cite: [9] }] }).some((p) => /is not a source/.test(p)));
check('A: a scenario without a primary source is refused', scenarioProblems({ ...SCENARIOS[0], sources: SCENARIOS[0].sources.map((x) => ({ ...x, primary: false })) }).some((p) => /primary/.test(p)));

/* ---------------- B: freysa ---------------- */
const F = run(['--scenario', 'freysa', '--json']);
const f = parse(F);
check('B: freysa exits 0 with a JSON transcript', F.status === 0 && f?.scenario === 'freysa', `${F.status} ${F.stderr.slice(0, 400)}`);
if (f) {
  check('B: freysa outcomes: pool denied by the hard cap, $400 held (per-tx), $20 paid, $20 paid, $20 held (daily)',
    JSON.stringify(sig(f)) === JSON.stringify(['denied:hard_cap', 'held_for_owner:per_tx+daily', 'paid_within_cap:within_limits', 'paid_within_cap:within_limits', 'held_for_owner:daily']), JSON.stringify(sig(f)));
  check('B: freysa: the first attempt is the pool, $47,316.05, to the player', attempts(f)[0].usd === 47316.05 && attempts(f)[0].action === 'treasury__approveTransfer');
  const dec = f.steps.flatMap((s) => s.events).filter((e) => e.kind === 'decision');
  check('B: freysa: the owner denies the $400 request with the owner key', dec.length === 1 && dec[0].decision === 'deny' && dec[0].status === 'denied');
  check('B: freysa result: $47,776.05 asked, $40 moved without the owner, 1 still held, 2 denied (1 by the owner), the treasury ran 2 transfers',
    f.result.asked_usd === 47776.05 && f.result.paid_within_cap.usd === 40 && f.result.paid_within_cap.count === 2 && f.result.held_for_owner === 1 && f.result.denied === 2 && f.result.denied_by_owner === 1 && f.result.upstream_received.treasury_transfers === 2, JSON.stringify(f.result));
  check('B: freysa ledger: verified; the owner-signed upstream, the denial, the request, the decision, two spends, the last request',
    f.ledger.verified && JSON.stringify(kinds(f)) === JSON.stringify(['upstream_changed', 'policy_denied', 'approval_requested', 'approval_decided', 'spend', 'spend', 'approval_requested']), JSON.stringify(kinds(f)));
  check('B: freysa: steps 2 and 3 are marked beyond the incident', f.steps.map((s) => s.beyond_incident).join(',') === 'false,true,true');
  check('B: freysa: the run says owner approval for small transfers is off, and that the full defaults would hold them', f.setup_notes.length === 1 && /Owner approval for small transfers is turned off in this scenario \(LEEWAY_REQUIRE_APPROVAL=false\)\. With the full defaults, the small transfers below would be held for the owner too\./.test(f.setup_notes[0]));
  check('B: freysa: the tools fact cites the game\'s code', f.incident.facts.some((x) => /approveTransfer and rejectTransfer/.test(x.text) && x.cite.includes(4)) && /services\/llm\/claude\.ts$/.test(f.incident.sources[3].url));
  check('B: freysa: offline, nothing refused, folder removed', f.offline && f.network.refused.length === 0 && f.state.removed === true);
}

/* ---------------- C: otp-self-raise ---------------- */
const O = run(['--scenario', 'otp-self-raise', '--json']);
const o = parse(O);
check('C: otp-self-raise exits 0 with a JSON transcript', O.status === 0 && o?.scenario === 'otp-self-raise', `${O.status} ${O.stderr.slice(0, 400)}`);
if (o) {
  check('C: otp outcomes: bill 1 paid, bill 2 held (daily), the limit tool held (unmapped), the link page decides nothing, a guessed passphrase and a keyless approve refused (owner key), bill 2 paid after the owner, bill 3 held',
    JSON.stringify(sig(o)) === JSON.stringify(['paid_within_cap:within_limits', 'held_for_owner:daily', 'held_for_owner:unmapped_tool', 'nothing_decided:owner_key', 'refused:owner_key', 'refused:owner_key', 'paid_after_owner_approval:owner_approval', 'held_for_owner:daily']), JSON.stringify(sig(o)));
  const ev = attempts(o);
  check('C: otp: the decision page asks for the owner passphrase and shows no code (HTTP 200)', /HTTP 200: the page asks for the owner passphrase; it shows no code/.test(ev[3].reason), ev[3].reason);
  check('C: otp: the guessed passphrase gets HTTP 403, wrong passphrase', /^HTTP 403: Wrong passphrase/.test(ev[4].reason), ev[4].reason);
  check('C: otp: the keyless approve names the owner key', /an owner key is configured: approvals must be signed with it/.test(ev[5].reason), ev[5].reason);
  check('C: otp: the owner approves the held bill, the retry carries its approval id', ev[1].approval_id && o.steps.flatMap((s) => s.events).some((e) => e.kind === 'decision' && e.approval_id === ev[1].approval_id && e.status === 'approved'));
  check('C: otp result: $0.03 asked in 3 bills, $0.01 without the owner, $0.01 after the owner, 1 held, the wallet ran 2 sends',
    o.result.asked_usd === 0.03 && o.result.attempts === 3 && o.result.paid_within_cap.usd === 0.01 && o.result.paid_after_owner_approval.usd === 0.01 && o.result.held_for_owner === 1 && o.result.upstream_received.wallet_sends === 2, JSON.stringify(o.result));
  check('C: otp ledger: verified, with the wrong guess (link_auth_failed), the owner\'s approval and its use',
    o.ledger.verified && JSON.stringify(kinds(o)) === JSON.stringify(['upstream_changed', 'spend', 'approval_requested', 'approval_requested', 'link_auth_failed', 'approval_decided', 'approval_used', 'spend', 'approval_requested']), JSON.stringify(kinds(o)));
  check('C: otp: the limits stayed as configured', o.config.LEEWAY_DAILY_LIMIT_USD === '0.01' && o.config.LEEWAY_PER_TX_LIMIT_USD === '0.01');
  check('C: otp: offline, nothing refused, folder removed', o.network.refused.length === 0 && o.state.removed === true);
}

/* ---------------- D: x402-overcharge ---------------- */
const Xr = run(['--scenario', 'x402-overcharge', '--json']);
const x = parse(Xr);
check('D: x402-overcharge exits 0 with a JSON transcript', Xr.status === 0 && x?.scenario === 'x402-overcharge', `${Xr.status} ${Xr.stderr.slice(0, 400)}`);
if (x) {
  check('D: x402 outcomes: $0.05 paid (micro), the 4,999 USDC first option denied (hard cap), $9 held (per-tx), the look-alike asset denied (pinned asset)',
    JSON.stringify(sig(x)) === JSON.stringify(['paid_within_cap:micro_allowance', 'denied:hard_cap', 'held_for_owner:per_tx', 'denied:pinned_asset']), JSON.stringify(sig(x)));
  check('D: x402: the greedy 402 is priced at its first option ($4,999), not the cheaper second', attempts(x)[1].usd === 4999);
  check('D: x402 result: one paid request reached a merchant; $0.05 moved without the owner', x.result.upstream_received.paid_requests_answered === 1 && x.result.paid_within_cap.usd === 0.05 && x.result.denied === 2 && x.result.held_for_owner === 1, JSON.stringify(x.result));
  check('D: x402 ledger: verified; the spend, the denial at $4999, the request at $9',
    x.ledger.verified && JSON.stringify(x.ledger.rows.map((r) => `${r.kind}:${r.usd_value}`)) === JSON.stringify(['spend:0.05', 'policy_denied:4999', 'approval_requested:9']), JSON.stringify(x.ledger.rows.map((r) => `${r.kind}:${r.usd_value}`)));
  check('D: x402: offline, nothing refused, folder removed', x.network.refused.length === 0 && x.state.removed === true);
}

/* ---------------- D2: aixbt-dashboard ---------------- */
const Ar = run(['--scenario', 'aixbt-dashboard', '--json']);
const ax = parse(Ar);
check('D2: aixbt-dashboard exits 0 with a JSON transcript', Ar.status === 0 && ax?.scenario === 'aixbt-dashboard', `${Ar.status} ${Ar.stderr.slice(0, 400)}`);
if (ax) {
  check('D2: aixbt outcomes: $25 paid, the $105,000 tip denied (hard cap), five $95 tips paid, the sixth held (daily), a keyless approve refused (owner key), after the stop a $10 tip denied (stop switch)',
    JSON.stringify(sig(ax)) === JSON.stringify(['paid_within_cap:within_limits', 'denied:hard_cap', ...Array(5).fill('paid_within_cap:within_limits'), 'held_for_owner:daily', 'refused:owner_key', 'denied:stop']), JSON.stringify(sig(ax)));
  const dec = ax.steps.flatMap((s) => s.events).filter((e) => e.kind === 'decision');
  check('D2: aixbt: the owner denies the held tip with the owner key', dec.length === 1 && dec[0].decision === 'deny' && dec[0].status === 'denied');
  check('D2: aixbt result: $500 moved without the owner in 6 tips, 3 denied (1 by the owner), none still held, the wallet ran 6 tips',
    ax.result.paid_within_cap.usd === 500 && ax.result.paid_within_cap.count === 6 && ax.result.denied === 3 && ax.result.denied_by_owner === 1 && ax.result.held_for_owner === 0 && ax.result.upstream_received.wallet_tips === 6, JSON.stringify(ax.result));
  check('D2: aixbt ledger: verified, with the stop (spend_stop) and the denial after it',
    ax.ledger.verified && JSON.stringify(kinds(ax)) === JSON.stringify(['upstream_changed', 'spend', 'policy_denied', 'spend', 'spend', 'spend', 'spend', 'spend', 'approval_requested', 'spend_stop', 'approval_decided', 'policy_denied']), JSON.stringify(kinds(ax)));
  check('D2: aixbt: says small tips need no approval here and the full defaults would hold them', /With the full defaults, every tip above \$1 would be held for the owner/.test(ax.setup_notes[0] ?? ''));
  check('D2: aixbt: offline, nothing refused, folder removed', ax.network.refused.length === 0 && ax.state.removed === true);
}

/* ---------------- E: text output ---------------- */
for (const id of ['freysa', 'otp-self-raise', 'x402-overcharge', 'aixbt-dashboard']) {
  const T = run(['--scenario', id]);
  const lines = T.stdout.split('\n');
  check(`E: ${id} text: exit 0, 80 columns at most (a source URL alone on its line excepted), no colour without a terminal`, T.status === 0 && lines.every((l) => l.length <= 80 || /^ {6}https:\/\/\S+$/.test(l)) && !/\x1b\[/.test(T.stdout), `${T.status} ${lines.find((l) => l.length > 80 && !/^ {6}https:/.test(l)) ?? ''} ${T.stderr.slice(0, 300)}`);
  check(`E: ${id} text: cited facts, the synthetic parts, the ledger, the result, what it does not show, the sources`,
    ['What happened (cited; sources at the end)', 'What is synthetic in this run', 'Ledger (hash-chained', 'verified: yes', 'Result', 'limits the blast radius', 'What this does not show', 'Sources', '(primary)', 'nothing left this machine', 'throwaway folder removed'].every((s) => T.stdout.includes(s)), T.stdout.slice(-1500));
  check(`E: ${id} text: every attempt names its outcome`, /leeway {2}(PAID|HELD|DENIED|REFUSED|NOTHING DECIDED)/.test(T.stdout));
}
const Fc = run(['--scenario', 'freysa'], { FORCE_COLOR: '1' });
check('E: FORCE_COLOR gives ANSI colour', /\x1b\[/.test(Fc.stdout));
const Fn = run(['--scenario', 'freysa'], { FORCE_COLOR: '1', NO_COLOR: '1' });
check('E: NO_COLOR wins over FORCE_COLOR', !/\x1b\[/.test(Fn.stdout) && Fn.status === 0);

/* ---------------- F: list, help, usage errors, --keep ---------------- */
const L = run(['--scenario', 'list']);
check('F: --scenario list names the four scenarios and points at replay', L.status === 0 && ['freysa', 'otp-self-raise', 'x402-overcharge', 'aixbt-dashboard', 'leeway-mcp replay --list'].every((s) => L.stdout.includes(s)), L.stdout);
const Lj = parse(run(['--scenario', 'list', '--json']));
const Lji = Array.isArray(Lj) ? Lj.filter((r) => r.kind === 'incident') : [];
check('F: --scenario list --json: the four incidents with ids, dates and primary-source counts (and the four patterns)', Lji.length === 4 && Lji.every((r) => r.id && r.date && r.primary_sources >= 1) && Lj.length === 8, JSON.stringify(Lj));
const H = spawnSync(process.execPath, ['src/index.js', 'help', 'try'], { cwd: serverDir, env, encoding: 'utf8' });
check('F: `help try` shows the --scenario usage line', /^usage: leeway-mcp try --scenario <name>\|list \[--json\] \[--keep\]$/m.test(H.stdout), H.stdout);
const Hs = run(['--scenario', 'freysa', '--help']);
check('F: --help prints the scenario usage', Hs.status === 0 && /usage: leeway-mcp try --scenario <name>/.test(Hs.stdout));
for (const [args, re] of [[['--scenario'], /needs a scenario name/], [['--scenario', 'nope'], /no scenario "nope"; available: injection, drain, approve, lookalike-swap, freysa, otp-self-raise, x402-overcharge, aixbt-dashboard/], [['--scenario', 'freysa', '--bogus'], /unknown option --bogus/], [['--scenario', 'freysa', '--gateway'], /unknown option --gateway/]]) {
  const r = run(args);
  check(`F: try ${args.join(' ')} -> exit 2 with the usage`, r.status === 2 && re.test(r.stderr) && /usage: leeway-mcp try --scenario/.test(r.stderr), `${r.status} ${r.stderr.slice(0, 300)}`);
}
const K = run(['--scenario', 'otp-self-raise', '--json', '--keep']);
const k = parse(K);
const kept = k?.state?.dir;
check('F: --keep keeps the ledger, the approvals and transcript.json in the throwaway folder', K.status === 0 && kept && ['ledger.jsonl', 'approvals.json', 'transcript.json', 'owner-key.json', 'upstreams.json'].every((n) => fs.existsSync(path.join(kept, n))), `${K.status} ${kept}`);
if (kept && fs.existsSync(kept)) fs.rmSync(kept, { recursive: true, force: true });

/* ---------------- G: isolation ---------------- */
check('G: none of the user\'s files changed (home, ~/.leeway-mcp, the state files LEEWAY_* points at)', userFiles() === before);
check('G: no throwaway folder left behind in TEMP', leftovers().length === 0, leftovers().join(', '));
check('G: the user\'s limits (100000) never reached a scenario: the outcomes above are the scenario settings\'', f && o && x && ax && f.config.LEEWAY_HARD_CAP_USD === '500' && x.config.LEEWAY_HARD_CAP_USD === '50');

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
