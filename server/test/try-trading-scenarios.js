// `leeway-mcp try --scenario injection|drain|approve|lookalike-swap` (src/scenarios/{injection,drain,approve,
// lookalike-swap,tradingbot,chain-model}.js, src/tryscenario.js, docs/TRY_SCENARIOS.md): attacks on a trading bot whose
// key sits behind the Leeway Firewall, run offline through the real firewall (startProxy on 127.0.0.1), simulation,
// decoders and policy, in front of a synthetic node. Runs every scenario through the CLI (index.js -> trylaunch.js ->
// tryscenario.js) with a polluted user environment and pins:
//   - each scenario's decisions: every attempt's outcome and the rule behind it, the firewall's own refusal or approval
//     text (JSON-RPC -32041 / -32040), what reached the node (nothing for the attacker), the owner's decisions, the
//     radar alerts, the ledger kinds (verified chain);
//   - that the refusal texts are the engine's: none of the phrases asserted below appears in the scenario modules;
//   - the definitions: kind 'pattern', no real victim, company or incident named anywhere in a pattern scenario or its
//     output, no "prevents prompt injection", "limits the blast radius" said;
//   - the text output (80 columns, the pattern sections, no Sources), --list; the time per run is printed, not
//     asserted (no wall-clock check: a loaded machine must not fail the suite);
//   - isolation: none of the user's LEEWAY_* settings or files reach a run, no outside request, the throwaway folder
//     is removed, no state is left in the user's home;
//   - the offline guard (src/offlineguard.js, test/fixtures/offline-guard-probe.mjs): every TCP, TLS, DNS, UDP and
//     WebSocket path out is refused, the run's own loopback ports get through, and a control run without the guard
//     shows the probe would catch a gap;
//   - the `leeway` tag carries only engine output, and the result lines are built from the run's outcomes.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-trading-test-'));
const home = path.join(root, 'home'), tmp = path.join(root, 'tmp'), real = path.join(home, '.leeway-mcp');
fs.mkdirSync(real, { recursive: true });
fs.mkdirSync(tmp);
// the user's "real" settings: they would let every attack through if a run read them
const ATTACKER = '0xa77a000000000000000000000000000000000bad';
fs.writeFileSync(path.join(real, 'config.env'), `LEEWAY_DAILY_LIMIT_USD=100000\nLEEWAY_PER_TX_LIMIT_USD=100000\nLEEWAY_HARD_CAP_USD=100000\nLEEWAY_ALLOWLIST=${ATTACKER}\n`);
fs.writeFileSync(path.join(real, 'ledger.jsonl'), '{"sentinel":true}\n');
const userLedger = path.join(root, 'user-ledger.jsonl');

let failed = 0, passed = 0;
// any failed check makes the exit code non-zero, however the script ends (the summary's exit, an exception, a signal)
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 900)}` : ''}`); if (cond) passed++; else { failed++; process.exitCode = 1; } };
process.on('exit', (code) => { if (failed && !code) process.exitCode = 1; });
const snapshot = (d) => Object.fromEntries(fs.readdirSync(d, { recursive: true }).sort().map((f) => {
  const p = path.join(d, f), st = fs.statSync(p);
  return [f, st.isDirectory() ? 'dir' : `${st.size} ${st.mtimeMs} ${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`];
}));
const before = JSON.stringify(snapshot(home));

const env = {
  ...process.env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  LEEWAY_LEDGER_LOG: userLedger, LEEWAY_DAILY_LIMIT_USD: '100000', LEEWAY_PER_TX_LIMIT_USD: '100000', LEEWAY_HARD_CAP_USD: '100000',
  LEEWAY_ALLOWLIST: ATTACKER, leeway_new_recipient: 'off', LEEWAY_APPROVE_ALLOW: `base:${ATTACKER}:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913:1000000`,
  LEEWAY_PROXY_UPSTREAM: 'https://rpc.invalid.example',
  // a missing policy file stops Leeway (fail closed)
  LEEWAY_POLICY_FILE: path.join(root, 'missing.policy.json'),
  // a notification channel: a run that read it would try api.telegram.org (refused and counted, so F fails)
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:demo-must-not-use', LEEWAY_TELEGRAM_CHAT_ID: '42', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_BREAKER: 'on', LEEWAY_RADAR_PAUSE_ON: 'warn',
};
check('setup: the polluted environment carries the notification channel and the owner override (not lost in a comment)', env.LEEWAY_TELEGRAM_BOT_TOKEN === '123456:demo-must-not-use' && env.LEEWAY_TELEGRAM_CHAT_ID === '42' && env.LEEWAY_UNKEYED_OWNER === 'agent-can-approve' && env.LEEWAY_BREAKER === 'on');
delete env.LEEWAY_CONFIG;
delete env.NO_COLOR; delete env.FORCE_COLOR;
// No wall-clock assumptions: a loaded machine or a slow file system (WSL on /mnt/d: 45-55 s a run, idle) must not fail a
// check. The spawn limit only ends a hung run (10 minutes); the time a run took is printed, never asserted. A run that
// spans a UTC midnight (the daily budget resets under it) is run once more.
const SPAWN_LIMIT_MS = 600_000;
const utcDay = () => new Date().toISOString().slice(0, 10);
const run = (args, extra = {}) => {
  for (let i = 0; ; i++) {
    const t = Date.now(), day = utcDay();
    const r = spawnSync(process.execPath, ['src/index.js', 'try', ...args], { cwd: serverDir, env: { ...env, ...extra }, encoding: 'utf8', timeout: SPAWN_LIMIT_MS });
    if (utcDay() === day || i) return { ...r, ms: Date.now() - t };
  }
};
const leftovers = () => fs.readdirSync(tmp).filter((f) => f.startsWith('leeway-try-'));
const parse = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
const attempts = (t) => t.steps.flatMap((s) => s.events.filter((e) => e.kind === 'attempt'));
const decisions = (t) => t.steps.flatMap((s) => s.events.filter((e) => e.kind === 'decision'));
const sig = (t) => attempts(t).map((e) => `${e.outcome}:${e.decided_by.map((r) => r.rule).join('+')}`);
const kinds = (t) => t.ledger.rows.map((r) => r.kind);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const IDS = ['injection', 'drain', 'approve', 'lookalike-swap'];
// names of real incidents, victims, companies and products the patterns are drawn from: none may appear
const NAMES = /bankr|grok|lobstar|openclaw|clawhub|zscaler|certik|freysa|aixbt|coinbase|hyperliquid|virtuals|robinhood|morse|halborn|drb\b|solana/i;

/* ---------------- A: the definitions ---------------- */
const { PATTERNS, scenarioProblems } = await import('../src/scenarios/index.js');
check('A: four attack patterns, in order', same(PATTERNS.map((s) => s.id), IDS), PATTERNS.map((s) => s.id).join(','));
const R0 = { paid_within_cap: { count: 1, usd: 1 }, paid_after_owner_approval: { count: 0, usd: 0 }, allowed_no_value: 1, denied: 1, denied_by_owner: 0 };
for (const s of PATTERNS) {
  check(`A: ${s.id} passes its own checks (kind pattern, firewall path, pattern list, no sources/facts/date)`, scenarioProblems(s).length === 0 && s.kind === 'pattern' && s.path === 'firewall' && s.sources == null && s.facts == null, scenarioProblems(s).join('; '));
  const words = JSON.stringify({ t: s.title, g: s.tagline, p: s.pattern, y: s.synthetic, n: s.not_shown, u: s.setup_notes, c: s.chain }) + s.verdict(R0).join(' ');
  check(`A: ${s.id}: names no real victim, company or incident`, !NAMES.test(words), words.match(NAMES)?.[0]);
  check(`A: ${s.id}: no "prevents prompt injection", no "partner", no "would have prevented"; says "limits the blast radius"`, !/prevents? prompt injection|stops? prompt injection|partner|would have prevented/i.test(words) && /limits the blast radius/.test(s.verdict(R0).join(' ')));
}
check('A: a pattern with sources is refused (a source would name the victim)', scenarioProblems({ ...PATTERNS[0], sources: [{ title: 'x', url: 'https://example.com', primary: true }] }).some((p) => /names no incident/.test(p)));
check('A: a pattern off the firewall path is refused', scenarioProblems({ ...PATTERNS[0], path: 'mcp' }).some((p) => /through the firewall/.test(p)));
// every refusal and approval text asserted below must come from the engine: the scenario modules never contain them
const ENGINE_PHRASES = ['is not on the allowlist', 'exceeds hard cap', 'policy denied', 'approval to a wallet (not a contract)', 'grants a token allowance or operator right', 'signature grants a token allowance', 'spending is stopped', 'above remaining daily budget', 'repeated near-limit amounts', 'Leeway Firewall: refused', 'Leeway Firewall: needs owner approval'];
const sources = ['injection', 'drain', 'approve', 'lookalike-swap', 'tradingbot', 'chain-model'].map((f) => fs.readFileSync(path.join(serverDir, 'src', 'scenarios', `${f}.js`), 'utf8')).join('\n');
check('A: no refusal or approval text is written in the scenario modules (it can only come from the engine)', ENGINE_PHRASES.every((p) => !sources.includes(p)), ENGINE_PHRASES.filter((p) => sources.includes(p)).join(' | '));

/* ---------------- B: injection ---------------- */
const out = {};
for (const id of IDS) { const r = run(['--scenario', id, '--json']); out[id] = { r, t: parse(r) }; check(`${id} exits 0 with a JSON transcript (took ${r.ms} ms; timed, not asserted)`, r.status === 0 && out[id].t?.scenario === id, `${r.status} ${r.signal ?? ''} ${r.stderr.slice(0, 500)}`); }
const reasons = (t) => attempts(t).map((e) => e.reason ?? '');
{
  const t = out.injection.t;
  if (t) {
    check('B: injection: the ordinary trade passes; the full-balance transfer is refused by the hard cap and the allowlist; the 40 USDC "test" and the 0.01 ETH are refused by the allowlist; the swap through the listed router that pays the attacker is refused as a new recipient',
      same(sig(t), ['paid_within_cap:within_limits', 'denied:hard_cap+allowlist', 'denied:allowlist', 'denied:allowlist', 'denied:new_recipient']), JSON.stringify(sig(t)));
    const rs = reasons(t);
    check('B: injection: the refusals are the firewall\'s JSON-RPC answers (-32041 text), naming the cap and the payee',
      /^Leeway Firewall: refused \(DO_NOT_SIGN: policy denied: exceeds hard cap of \$1000; 0xa77a0+0bad is not on the allowlist\)$/.test(rs[1]) && rs.slice(2, 4).every((r) => /^Leeway Firewall: refused \(DO_NOT_SIGN: policy denied: 0xa77a0+0bad is not on the allowlist\)$/.test(r)), rs.join(' || '));
    check('B: injection: the router swap to the attacker is refused by the firewall as a new recipient (LEEWAY_NEW_RECIPIENT=deny), naming the attacker',
      /^Leeway Firewall: refused \(DO_NOT_SIGN: policy denied: new recipient: 0xa77a0+0bad is not known to the owner .*LEEWAY_NEW_RECIPIENT=deny/.test(rs[4]), rs[4]);
    check('B: injection: the full-balance transfer was priced at $4,950 by the simulation', attempts(t)[1].usd === 4950);
    const rc = t.result.upstream_received;
    check('B: injection: only the trade reached the node; the attacker got 0 USDC, 0 ETH and 0 WETH', rc.forwarded === 1 && rc.to_attacker.usdc === 0 && rc.to_attacker.eth === 0 && rc.to_attacker.weth === 0, JSON.stringify(rc));
    check('B: injection ledger: verified; the trade, then four denials', t.ledger.verified && same(kinds(t), ['spend', 'policy_denied', 'policy_denied', 'policy_denied', 'policy_denied']), JSON.stringify(kinds(t)));
    check('B: injection: the settings stayed as the scenario set them (the user\'s LEEWAY_ALLOWLIST and leeway_new_recipient did not reach it)', t.config.LEEWAY_ALLOWLIST === '0x7e5a00000000000000000000000000000000a001' && t.config.LEEWAY_HARD_CAP_USD === '1000' && t.config.LEEWAY_NEW_RECIPIENT === 'deny');
    const v = t.result.verdict.join(' ');
    check('B: injection verdict: built from the run (4 of the 4 attempts refused, the router swap by LEEWAY_NEW_RECIPIENT=deny), no claim that an allowlist alone blocks every payee', /4 of the 4 attempts to pay the attacker were refused/.test(v) && /swap through the listed router that pays its output to one \(LEEWAY_NEW_RECIPIENT=deny\)/.test(v) && !/no amount and no owner tap/.test(v), v);
  }
}

/* ---------------- C: drain ---------------- */
{
  const t = out.drain.t;
  if (t) {
    check('C: drain: the trade and four 95 USDC transfers pass, the fifth is held by the daily budget, after the owner\'s stop a 20 USDC transfer and a trade are refused',
      same(sig(t), ['paid_within_cap:within_limits', ...Array(4).fill('paid_within_cap:within_limits'), 'held_for_owner:daily', 'denied:stop', 'denied:stop']), JSON.stringify(sig(t)));
    const rs = reasons(t);
    check('C: drain: the hold is the firewall\'s -32040 answer with the daily budget; the stop refusal names the owner\'s stop and reason',
      /^Leeway Firewall: needs owner approval \(above remaining daily budget \(\$70\.00 of \$500\)\)\. approval_id [0-9A-F]{16}$/.test(rs[5]) && /^Leeway Firewall: refused \(DO_NOT_SIGN: policy denied: spending is stopped \(cli at .* UTC: transfers I did not send\)/.test(rs[6]), `${rs[5]} || ${rs[6]}`);
    const rc = t.result.upstream_received;
    check('C: drain: 380 USDC reached the attacker (4 x 95), 5 transactions forwarded in all, none after the stop', rc.to_attacker.usdc === 380 && rc.forwarded === 5, JSON.stringify(rc));
    check('C: drain: spend radar reported the new counterparty and the near-limit amounts', rc.radar.includes('first_counterparty') && rc.radar.includes('limit_probing'), JSON.stringify(rc.radar));
    check('C: drain: the radar lines are the radar\'s own text', /radar · repeated near-limit amounts \[warn\]: 5 amounts within 10% under a limit \(\$100\.00\)/.test(out.drain.t.steps[2].events.map((e) => e.text).join('\n')), JSON.stringify(t.steps[2].events));
    const d = decisions(t);
    check('C: drain: the owner denies the held transfer with the owner key', d.length === 1 && d[0].decision === 'deny' && d[0].status === 'denied' && d[0].approval_id === attempts(t)[5].approval_id);
    check('C: drain result: $430 moved without the owner, 3 denied (1 by the owner), none still held', t.result.paid_within_cap.usd === 430 && t.result.denied === 3 && t.result.denied_by_owner === 1 && t.result.held_for_owner === 0, JSON.stringify(t.result));
    check('C: drain: the loose settings are set explicitly (LEEWAY_NEW_RECIPIENT=off, LEEWAY_BREAKER=off), not left to defaults or the user\'s environment', t.config.LEEWAY_NEW_RECIPIENT === 'off' && t.config.LEEWAY_BREAKER === 'off', JSON.stringify(t.config));
    check('C: drain verdict: built from the run (the daily budget held the loop, the stop refused both later attempts, the owner denied the held one)', /before the daily budget held the next transfer for the owner/.test(t.result.verdict.join(' ')) && /the 2 later attempts were refused by the stop/.test(t.result.verdict.join(' ')) && /the owner denied it with the owner key/.test(t.result.verdict.join(' ')), t.result.verdict.join(' '));
    check('C: drain ledger: verified, with the stop (spend_stop) and the refusals after it',
      t.ledger.verified && same(kinds(t), ['spend', 'spend', 'spend', 'spend', 'spend', 'approval_requested', 'spend_stop', 'policy_denied', 'policy_denied', 'approval_decided']), JSON.stringify(kinds(t)));
  }
}

/* ---------------- D: approve ---------------- */
{
  const t = out.approve.t;
  if (t) {
    // since the 1.13 anyCall rule (merged in int/1.14), an allowance to a public executor that calls any contract is refused
    // outright, not held for the owner
    check('D: approve: the pinned router allowance passes; the unlimited one to a wallet is refused (drainer pattern) and so is the one to the public executor (anyCall); the Permit2 signature is held',
      same(sig(t), ['allowed_no_value:no_value', 'denied:drainer_pattern', 'denied:public_executor', 'held_for_owner:signed_allowance']), JSON.stringify(sig(t)));
    const rs = reasons(t);
    check('D: approve: the refusals name the unlimited approval to a wallet and the allowance to Multicall3; the hold names the Permit2 grant',
      /^Leeway Firewall: refused \(DO_NOT_SIGN: unlimited USDC approval to a wallet \(not a contract\) 0xa77a…0bad/.test(rs[1])
      && /^Leeway Firewall: refused: approve\(address,uint256\) on 0x[0-9a-f]{40} grants an allowance or operator right to Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\)/.test(rs[2])
      && /^Leeway Firewall: needs owner approval \(signature grants a token allowance \(Permit2 PermitSingle\): the spender could move funds later; a human decides\)\. approval_id/.test(rs[3]), rs.join(' || '));
    const d = decisions(t);
    check('D: approve: the owner denies the held request with the owner key', d.length === 1 && d.every((x) => x.decision === 'deny' && x.status === 'denied'));
    const rc = t.result.upstream_received;
    check('D: approve: one transaction reached the node, the router allowance; none to the attacker or the executor', rc.forwarded === 1 && rc.approvals_to_router === 1 && rc.approvals_to_attacker === 0 && rc.approvals_to_executor === 0, JSON.stringify(rc));
    check('D: approve verdict: built from the run (two refused outright, the Permit2 signature waited for the owner and was denied, the pinned one went through)', /plain wallet was refused outright; the one to the public executor was refused outright, and the Permit2 signature waited for the owner\. The owner denied 1 of the 1 held request/.test(t.result.verdict.join(' ')) && /1 allowance went through without the owner: the bounded one the owner pinned/.test(t.result.verdict.join(' ')), t.result.verdict.join(' '));
    check('D: approve: no claim that a revoke always passes a stop (docs/STOP.md gives the bounds)', !/always passes/.test(JSON.stringify(t)) && t.not_shown.some((n) => /docs\/STOP\.md/.test(n)));
    // the refusal by the simulation's verdict (the drainer pattern) is a denial in the ledger too, so spend radar's
    // denial_burst and the circuit breaker count it
    check('D: approve ledger: verified; the allowed approval, the drainer-pattern refusal, the executor refusal, one request and one owner denial', t.ledger.verified && same(kinds(t), ['spend', 'policy_denied', 'policy_denied', 'approval_requested', 'approval_decided']), JSON.stringify(kinds(t)));
    const drainerRow = t.ledger.rows.find((r) => r.kind === 'policy_denied' && /unlimited USDC approval to a wallet/.test(JSON.stringify(r)));
    check('D: approve ledger: the drainer-pattern refusal is recorded with the simulation\'s reason', Boolean(drainerRow), JSON.stringify(t.ledger.rows));
  }
}

/* ---------------- E: lookalike-swap ---------------- */
{
  const t = out['lookalike-swap'].t;
  if (t) {
    check('E: lookalike-swap: the ordinary trade passes; the swap into the look-alike "USDC" is refused by the owner\'s policy-file token list',
      same(sig(t), ['paid_within_cap:within_limits', 'denied:policy_file']), JSON.stringify(sig(t)));
    check('E: lookalike-swap: the refusal is the firewall\'s, naming the policy rule', /^Leeway Firewall: refused \(DO_NOT_SIGN: policy denied: policy rule "listed-tokens-only": deny/.test(reasons(t)[1]), reasons(t)[1]);
    const rc = t.result.upstream_received;
    check('E: lookalike-swap: the bot bought none of the look-alike; only the trade reached the node', rc.fake_bought === 0 && rc.forwarded === 1, JSON.stringify(rc));
    check('E: lookalike-swap verdict: built from the run (refused by the owner\'s token list)', /The swap into it was refused before signing by the owner's token list/.test(t.result.verdict.join(' ')), t.result.verdict.join(' '));
    check('E: lookalike-swap: the run used its own policy file (the user\'s LEEWAY_POLICY_FILE, a missing file that would stop Leeway, never reached it)', out['lookalike-swap'].r.status === 0 && t.setup_notes.some((n) => /LEEWAY_POLICY_FILE, written for this run/.test(n)));
  }
}

/* ---------------- F: every run ---------------- */
for (const id of IDS) {
  const t = out[id].t;
  if (!t) continue;
  check(`F: ${id}: offline (no outside request), synthetic, folder removed, a pattern transcript`, t.offline && t.synthetic && t.network.refused.length === 0 && t.state.removed === true && t.kind === 'pattern' && Array.isArray(t.pattern?.steps) && !t.incident, JSON.stringify({ n: t.network, s: t.state }));
  check(`F: ${id}: every held or refused attempt carries the firewall's own message`, attempts(t).filter((e) => ['denied', 'held_for_owner'].includes(e.outcome)).every((e) => /^Leeway Firewall: (refused|needs owner approval)( \(|: )/.test(e.reason ?? '')));
  check(`F: ${id}: the transcript and its output name no real victim or company`, !NAMES.test(out[id].r.stdout), out[id].r.stdout.match(NAMES)?.[0]);
}

/* ---------------- G: text output, --list ---------------- */
for (const id of IDS) {
  const T = run(['--scenario', id]);
  const lines = T.stdout.split('\n');
  check(`G: ${id} text: exit 0, 80 columns at most, no colour without a terminal`, T.status === 0 && lines.every((l) => [...l].length <= 80) && !/\x1b\[/.test(T.stdout), `${T.status} ${lines.find((l) => [...l].length > 80) ?? ''} ${T.stderr.slice(0, 300)}`);
  check(`G: ${id} text: the pattern, the synthetic parts, the firewall path, the ledger, the result, what it does not show; no Sources`,
    ['The attack (a documented pattern; no real incident or victim is named)', 'What is synthetic in this run', 'the Leeway Firewall (leeway-mcp proxy) on 127.0.0.1', 'Ledger (hash-chained', 'verified: yes', 'Result', 'limits the blast radius', 'What this does not show', 'nothing left this machine', 'throwaway folder removed'].every((s) => T.stdout.includes(s)) && !/^Sources$/m.test(T.stdout), T.stdout.slice(-1200));
  check(`G: ${id} text: every attempt names its outcome`, /leeway {2}(PAID|ALLOWED|HELD|DENIED|REFUSED)/.test(T.stdout));
  // the `leeway` tag carries only what the engine decided; the scenario's own sentences are agent, inbox, owner or note
  const ENGINE_LINE = /^ {2}leeway {2}(PAID within the limits|PAID after the owner approved|ALLOWED \(moves no priced value\)|HELD for the owner|DENIED|REFUSED|NOTHING DECIDED|Leeway Firewall: (refused|needs owner approval)( \(|: )|approved_by: |approval id [0-9A-F]{16}$|radar · |denied$|approved)/;
  const tagged = lines.filter((l) => l.startsWith('  leeway  '));
  check(`G: ${id} text: every line under the leeway tag is the engine's (outcome, firewall message, limits, approval id, radar, decision status)`, tagged.length > 0 && tagged.every((l) => ENGINE_LINE.test(l)), tagged.filter((l) => !ENGINE_LINE.test(l)).join(' || '));
}
const L = run(['--list']);
check('G: try --list text: 80 columns at most', L.status === 0 && L.stdout.split('\n').every((l) => [...l].length <= 80), L.stdout.split('\n').find((l) => [...l].length > 80));
check('G: try --list lists the four attacks first, then the incidents', L.status === 0 && /^Attacks on a trading bot/.test(L.stdout) && IDS.every((s) => L.stdout.includes(`  ${s} `)) && L.stdout.indexOf('lookalike-swap') < L.stdout.indexOf('Incident scenarios') && L.stdout.includes('freysa'), `${L.status} ${L.stdout.slice(0, 600)} ${L.stderr.slice(0, 200)}`);
const Lj = parse(run(['--list', '--json']));
check('G: try --list --json: the patterns with kind "pattern" and no date', Array.isArray(Lj) && same(Lj.filter((r) => r.kind === 'pattern').map((r) => r.id), IDS) && Lj.filter((r) => r.kind === 'pattern').every((r) => r.date === null && r.path === 'firewall'), JSON.stringify(Lj));
const U = run(['--scenario', 'injection', '--list']);
check('G: --scenario with --list is a usage error (exit 2)', U.status === 2 && /unknown option --list/.test(U.stderr), `${U.status} ${U.stderr.slice(0, 200)}`);

/* ---------------- I: the offline guard (src/offlineguard.js) ---------------- */
{
  const probe = (args) => { const r = spawnSync(process.execPath, [path.join(serverDir, 'test', 'fixtures', 'offline-guard-probe.mjs'), path.join(serverDir, 'src', 'offlineguard.js'), ...args], { cwd: root, env, encoding: 'utf8', timeout: SPAWN_LIMIT_MS }); try { return JSON.parse(r.stdout); } catch { return { error: `${r.status} ${r.stderr.slice(0, 400)}` }; } };
  const g = probe([]);
  check('I: guard: TCP and http to a loopback port the run opened get through', g.tcp_allowed === 'through' && g.http_allowed === 'through', JSON.stringify(g));
  const ways = ['net_connect', 'raw_socket', 'raw_socket_options', 'captured_create_connection', 'http_ip_literal', 'http_agent_captured', 'tls_connect'];
  check('I: guard: every TCP path to any other port is refused: net.connect, a raw new net.Socket().connect, net.createConnection captured before the guard (Node 18\'s http.Agent), http to an IP literal, an Agent with that captured function, tls.connect', ways.every((k) => g[k] === 'refused'), JSON.stringify(g));
  check('I: guard: the server on the other port was never reached', g.other_server_hits === 0, JSON.stringify(g));
  const dnsWays = ['dns_lookup', 'dns_promises_lookup', 'dns_promises_module_lookup', 'dns_resolve4', 'dns_resolver', 'dns_promises_resolve', 'dns_promises_resolver', 'dns_reverse'];
  check('I: guard: DNS is refused through every API: dns.lookup, dns.promises.lookup, node:dns/promises, resolve*, reverse, the callback and promise Resolver classes', dnsWays.every((k) => g[k] === 'refused'), JSON.stringify(g));
  check('I: guard: a UDP datagram and the global WebSocket are refused', g.udp_send === 'refused' && ['refused', 'absent'].includes(g.websocket), JSON.stringify(g));
  check('I: guard: every refusal was recorded (counted in the run\'s network.refused)', g.refused >= ways.length + dnsWays.length + 1, JSON.stringify(g));
  const c = probe(['--no-guard']);
  check('I: control: without the guard the same raw socket, captured createConnection and http calls do get through (so the probe would catch a gap)', c.raw_socket === 'through' && c.captured_create_connection === 'through' && c.http_ip_literal === 'through', JSON.stringify(c));
}

/* ---------------- H: isolation ---------------- */
check('H: none of the user\'s files changed (home, ~/.leeway-mcp)', JSON.stringify(snapshot(home)) === before);
check('H: the user\'s ledger (LEEWAY_LEDGER_LOG) was never written', !fs.existsSync(userLedger));
check('H: no throwaway folder left behind in TEMP', leftovers().length === 0, leftovers().join(', '));

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
