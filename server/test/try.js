// `leeway-mcp try` (src/try.js, docs/TRY.md): the 60-second guided demo. Runs it through the CLI (index.js ->
// trylaunch.js -> try.js) and checks:
//   - the --yes and --no paths (paid after approval / blocked after a denial; micro-payments paid, the denylisted
//     counterparty denied, no tool raises a limit, verify_ledger ok; step 7: one budget session covers ten calls, the
//     call before it and the eleventh wait for the owner, and the kept ledger holds the session start and its spends);
//   - every "leeway" line is engine output: each printed line is a field of the tool answer it belongs to (same run,
//     --keep keeps the transcript), and those answers match what the engine says about the kept state when this test
//     loads policy.js, approvals.js and content.js on it independently; try.js holds none of the engine's phrases;
//   - the throwaway state folder is removed (and kept with --keep);
//   - the user's own ~/.leeway-mcp is never read or written, and the user's LEEWAY_* environment never reaches the demo
//     (a config file and an environment that would block every payment change nothing; no notification is attempted),
//     including LEEWAY_* variables written in mixed case (Windows treats `leeway_smtp_host` as LEEWAY_SMTP_HOST): an SMTP
//     server and a ledger log set that way receive nothing, through the CLI and with try.js run directly;
//   - NO_COLOR (with FORCE_COLOR set, colors are off), 80 columns, and --json is valid JSON;
//   - stdin that is not a terminal needs --yes or --no; bad options exit 2 and create nothing.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-test-'));
const home = path.join(root, 'home'), tmp = path.join(root, 'tmp'), real = path.join(home, '.leeway-mcp');
fs.mkdirSync(real, { recursive: true });
fs.mkdirSync(tmp);
// the user's "real" ~/.leeway-mcp: a config that would deny the demo's merchants and lift its limits if it were read
fs.writeFileSync(path.join(real, 'config.env'), 'LEEWAY_DENYLIST=weather.example,data.example\nLEEWAY_PER_TX_LIMIT_USD=1000\n');
fs.writeFileSync(path.join(real, 'ledger.jsonl'), '{"sentinel":true}\n');
fs.writeFileSync(path.join(real, 'approvals.json'), '{"items":[]}\n');
const userState = ['ledger.json', 'ledger.jsonl', 'ledger.head.json', 'grants.json', 'approvals.json', 'sessions.json'].map((f) => path.join(root, `user-${f}`));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const snapshot = (d) => Object.fromEntries(fs.readdirSync(d, { recursive: true }).sort().map((f) => {
  const p = path.join(d, f), st = fs.statSync(p);
  return [f, st.isDirectory() ? 'dir' : `${st.size} ${st.mtimeMs} ${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`];
}));
const before = JSON.stringify(snapshot(home));

// the user's environment: their own home, state files, a Telegram bot and limits. None of it may reach the demo.
const env = {
  ...process.env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  LEEWAY_LEDGER: userState[0], LEEWAY_GRANTS: userState[3], LEEWAY_APPROVALS: userState[4], LEEWAY_SESSIONS: userState[5],
  LEEWAY_DENYLIST: 'weather.example', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_TELEGRAM_BOT_TOKEN: '123456:demo-must-not-use', LEEWAY_TELEGRAM_CHAT_ID: '42',
};
delete env.LEEWAY_CONFIG; // a normal start would read ~/.leeway-mcp/config.env
delete env.NO_COLOR; delete env.FORCE_COLOR;
const run = (args, extra = {}, { direct = false, input } = {}) => {
  const t = Date.now();
  const r = spawnSync(process.execPath, direct ? ['src/try.js', ...args] : ['src/index.js', 'try', ...args], { cwd: serverDir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000, ...(input !== undefined && { input }) });
  return { ...r, ms: Date.now() - t };
};
const leftovers = () => fs.readdirSync(tmp).filter((f) => f.startsWith('leeway-try-'));
const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
const events = (t, role) => t.steps.flatMap((s) => s.events.map((e) => ({ ...e, step: s.n }))).filter((e) => !role || e.role === role);
const stepOf = (t, n) => t.steps.find((s) => s.n === n);
const leeways = (t, n) => stepOf(t, n).events.filter((e) => e.role === 'leeway');

// the transcript's display rule (src/try.js fieldLines): "key: value" (string as is, else JSON), "key:" then "- item"
const get = (o, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
const fmt = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
function underivable(e) {
  const bad = [];
  if (e.tool === 'tools/list') {
    for (const l of e.lines) {
      const m = /^tools: (\d+)$/.exec(l) || /^([a-z0-9_]+): readOnlyHint: (.+)$/.exec(l);
      if (!m || (m.length === 2 ? Number(m[1]) !== e.result.tools : fmt(e.result[m[1]]?.readOnlyHint) !== m[2])) bad.push(l);
    }
    return bad;
  }
  if (e.tool === 'ledger_export') {
    const rows = e.result?.json?.rows ?? [];
    if (e.lines[0] !== `rows: ${e.result.rows}`) bad.push(e.lines[0]);
    e.lines.slice(1).forEach((l, i) => {
      const r = rows[i];
      if (!r || !l.startsWith(`#${r.seq} ${r.kind} `) || !l.endsWith(` ${r.entry_hash.slice(0, 16)}`) || !l.includes(String(r.counterparty)) || (r.approved_by && !l.includes(`(${r.approved_by})`)) || (r.usd_value !== '' && !l.includes(`$${r.usd_value} `))) bad.push(l);
    });
    if (e.lines.length - 1 !== rows.length) bad.push(`${e.lines.length - 1} row lines for ${rows.length} rows`);
    return bad;
  }
  let list = null, idx = 0;
  for (const l of e.lines) {
    if (l.startsWith('- ')) { if (!list || list[idx++] !== l.slice(2)) bad.push(l); continue; }
    if (list && idx !== list.length) bad.push(`missing items before ${l}`);
    list = null;
    if (l.endsWith(':')) { list = get(e.result, l.slice(0, -1)); idx = 0; if (!Array.isArray(list)) bad.push(l); continue; }
    const i = l.indexOf(': ');
    if (i < 0 || fmt(get(e.result, l.slice(0, i))) !== l.slice(i + 2)) bad.push(l);
  }
  return bad;
}
// the human transcript: every line is a heading, the intro, blank, a tagged line or a continuation of one
const TAGGED = /^ {2}(script|leeway|demo|you) +(\S.*)$/, CONT = /^ {9}(\S.*)$/;
function parseHuman(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const unclassified = [], rows = [];
  let role = null, intro = true;
  for (const l of lines) {
    if (l === '') { role = null; continue; }
    if (/^Setup$|^[1-8]\/8 {2}\S/.test(l)) { intro = false; role = null; continue; }
    if (intro) continue; // the title and the two lines under it
    const t = TAGGED.exec(l), c = CONT.exec(l);
    if (t) { role = t[1]; rows.push({ role, text: t[2] }); } else if (c && role) rows[rows.length - 1].text += ` ${c[1]}`;
    else unclassified.push(l);
  }
  return { lines, rows, unclassified };
}
const tokens = (ls) => ls.join(' ').split(/\s+/).filter((w) => w && w !== '·');

/* ---------- A: --yes --keep (human): the same run's transcript is kept next to its state ---------- */
const A = run(['--yes', '--keep']);
check('A --yes --keep: exit 0', A.status === 0, `${A.status} ${A.stderr}`);
// the kept folder: the only leeway-try-* folder in this test's temp directory (the printed path may wrap)
const keptDir = leftovers().length === 1 ? path.join(tmp, leftovers()[0]) : null;
const tA = keptDir ? parseJson(fs.readFileSync(path.join(keptDir, 'transcript.json'), 'utf8')) : null;
check('A: --keep keeps the state folder with its ledger, approvals and transcript, and says where', keptDir && A.stdout.replace(/\s+/g, '').includes(keptDir.replace(/\s+/g, '')) && ['ledger.jsonl', 'approvals.json', 'transcript.json'].every((f) => fs.existsSync(path.join(keptDir, f))), keptDir);
const hA = parseHuman(A.stdout);
check('A: every printed line is a heading, a tagged line (script, leeway, demo, you) or its continuation', hA.unclassified.length === 0, JSON.stringify(hA.unclassified));
check('A: 80 columns: no line is longer', hA.lines.every((l) => l.length <= 80), hA.lines.filter((l) => l.length > 80).join(' | '));
check('A: no color when stdout is not a terminal', !A.stdout.includes('\x1b'));
check('A: steps 1 to 8 are shown', [1, 2, 3, 4, 5, 6, 7, 8].every((n) => A.stdout.includes(`\n${n}/8  `)));
const human = tokens(hA.rows.filter((r) => r.role === 'leeway').map((r) => r.text));
const fromTranscript = tA ? tokens(events(tA, 'leeway').flatMap((e) => e.lines.filter((l) => l !== ''))) : [];
check('A: the printed "leeway" lines are exactly the transcript\'s engine lines (same run, same order)', human.length > 50 && JSON.stringify(human) === JSON.stringify(fromTranscript), `${human.length} vs ${fromTranscript.length}: ${human.find((w, i) => w !== fromTranscript[i])}`);
const scriptRows = hA.rows.filter((r) => r.role === 'script').map((r) => r.text);
check('A: every tool call is shown as a script line', tA && events(tA, 'script').filter((e) => e.call && e.call !== 'tools/list').every((e) => scriptRows.includes(`-> ${e.call} ${JSON.stringify(e.args)}`)));
if (tA) {
  const bad = events(tA, 'leeway').filter((e) => e.result !== undefined).flatMap((e) => underivable(e).map((l) => `${e.tool}: ${l}`));
  check('A: every leeway line is a field of the tool answer it belongs to', bad.length === 0, bad.join(' | '));
  const paid = leeways(tA, '1/8');
  check('A: three micro-payments paid by policy', paid.length === 3 && paid.every((e) => e.result.status === 'paid' && e.result.approved_by === 'policy' && e.result.amount_usd < 0.1), JSON.stringify(paid.map((e) => e.result.status)));
  const big = leeways(tA, '2/8')[0]?.result ?? {};
  check('A: the $4 payment is pending_approval with an approval id and reasons', big.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(big.approval_id) && big.reasons?.length > 0, JSON.stringify(big));
  check('A: --yes approves it', tA.decision === 'approve' && leeways(tA, '3/8').some((e) => e.tool === 'decide' && e.result.status === 'approved' && e.result.id === big.approval_id));
  const retry = leeways(tA, '4/8')[0]?.result ?? {};
  check('A: the retry with the approval id is paid, approved by that id', retry.status === 'paid' && retry.approved_by === big.approval_id && retry.amount_usd === 4, JSON.stringify(retry));
  const drain = leeways(tA, '5/8')[0]?.result ?? {};
  check('A: the denylisted counterparty is denied', drain.status === 'blocked' && drain.policy?.decision === 'deny', JSON.stringify(drain));
  const s6 = leeways(tA, '6/8');
  const list = s6.find((e) => e.tool === 'tools/list')?.result ?? {};
  check('A: no tool can raise a limit: the listed limit / budget / policy tools are read-only', list.tools > 10 && Object.entries(list).filter(([k]) => k !== 'tools').length >= 3 && Object.entries(list).filter(([k]) => k !== 'tools').every(([, v]) => v.readOnlyHint === true), JSON.stringify(list));
  check('A: the injected tool call fails (no such tool)', /set_spending_limit/.test(s6.find((e) => e.tool === 'set_spending_limit')?.result?.error ?? ''));
  const budget = s6.find((e) => e.tool === 'my_budget')?.result ?? {};
  check('A: my_budget after the injection: the per-payment limit is unchanged', budget.perTxLimitUsd === 2 && budget.dailyLimitUsd === 10, JSON.stringify(budget));
  // step 7: ten routine calls, one owner decision (the session), the calls outside it parked
  const s7 = leeways(tA, '7/8');
  const pays7 = s7.filter((e) => e.tool === 'x402_pay').map((e) => e.result);
  const sess = s7.find((e) => e.tool === 'session start')?.result ?? {};
  check('A: step 7: before the session, a $0.25 call to news.example waits for the owner', pays7[0]?.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(pays7[0].approval_id ?? '') && pays7[0].amount_usd === undefined, JSON.stringify(pays7[0]));
  check('A: step 7: the owner starts one session: news.example only, $2.50, $0.25 per call, 10 calls', sess.status === 'active' && JSON.stringify(sess.merchants) === '["news.example"]' && sess.maxUsdTotal === 2.5 && sess.maxUsdPerPayment === 0.25 && sess.maxPayments === 10 && sess.left === '$2.50 of $2.50 left (10 of 10 payments left)', JSON.stringify(sess));
  const ten = pays7.slice(1, 11);
  check('A: step 7: ten calls paid, each covered by that session (no owner decision per call)', ten.length === 10 && ten.every((r) => r.status === 'paid' && r.amount_usd === 0.25 && r.approved_by === `session:${sess.id}` && !r.approval_id), JSON.stringify(ten.map((r) => r.approved_by)));
  check('A: step 7: the eleventh call is outside the session (used up) and waits for the owner', pays7.length === 12 && pays7[11].status === 'pending_approval' && pays7[11].reasons.some((r) => r.includes(sess.id)), JSON.stringify(pays7[11]));
  // session recap: the first call the session does not cover shows what it already bought
  const rc7 = pays7[11]?.session_recap ?? {};
  check('A: step 7: the eleventh call\'s answer carries the session recap as data (10 payments, $2.50, last 9 items, +1 more)', rc7.session === sess.id && rc7.payments === 10 && rc7.spent_usd === 2.5 && rc7.items?.length === 9 && rc7.more === 1 && rc7.items.every((x) => x.merchant === 'news.example' && x.usd === 0.25 && /^\d{4}-\d\d-\d\dT/.test(x.at)), JSON.stringify(rc7));
  const card7 = s7.find((e) => e.source)?.lines ?? [];
  const recap7 = card7.find((l) => l.startsWith('Bought under')) ?? '';
  check('A: step 7: the approval request for it is shown, with the recap line (count, total, the last 9, +1 more)', card7[0]?.includes(pays7[11]?.approval_id) && recap7.startsWith(`Bought under ${sess.id}: 10 payments, $2.50 in all · last 9, newest first (UTC): news.example $0.25 `) && recap7.endsWith('; +1 more'), recap7 || JSON.stringify(card7));
  const ls7 = s7.find((e) => e.tool === 'list_sessions')?.result?.sessions?.[0] ?? {};
  check('A: step 7: list_sessions: the session is used up, nothing left', ls7.id === sess.id && ls7.status === 'used_up' && ls7.left === '$0.00 of $2.50 left (0 of 10 payments left)', JSON.stringify(ls7));
  const sum7 = tA.steps.find((s) => s.n === '7/8').events.filter((e) => e.role === 'demo').at(-1)?.text ?? '';
  check('A: step 7: the summary line states what the answers show (10 of 10 covered, 2 waiting)', sum7.startsWith('10 of 10 calls were covered by one owner decision, the session. 2 calls outside it'), sum7);
  const v = leeways(tA, '8/8').find((e) => e.tool === 'verify_ledger')?.result ?? {};
  check('A: verify_ledger ok, chain ok', v.ok === true && v.chain_ok === true && v.entries >= 7 && /^[0-9a-f]{64}$/.test(v.head), JSON.stringify(v));
  check('A: the user\'s environment and config never reached the demo (weather.example paid, limit $2, nothing sent to Telegram, nothing refused)', paid.every((e) => e.result.status === 'paid') && budget.perTxLimitUsd === 2 && tA.network.refused.length === 0 && !JSON.stringify(big.notified_via ?? []).includes('telegram'), JSON.stringify(tA.network));

  /* ---------- the engine, loaded here on the kept state, says the same ---------- */
  Object.assign(process.env, {
    HOME: keptDir, USERPROFILE: keptDir, LEEWAY_CONFIG: 'none', ...tA.config,
    LEEWAY_LEDGER: path.join(keptDir, 'ledger.json'), LEEWAY_APPROVALS: path.join(keptDir, 'approvals.json'), LEEWAY_GRANTS: path.join(keptDir, 'grants.json'), LEEWAY_SESSIONS: path.join(keptDir, 'sessions.json'), LEEWAY_INTENTS: path.join(keptDir, 'intents.json'),
  });
  for (const k of ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_RADAR', 'LEEWAY_LEDGER_LOG', 'LEEWAY_IDEMPOTENCY']) delete process.env[k];
  const { verifyLedgerFull, evaluate } = await import('../src/policy.js');
  const { getApproval } = await import('../src/approvals.js');
  const { approvalLines, formats } = await import('../src/content.js');
  const vf = verifyLedgerFull();
  check('engine: verify_ledger on the kept ledger gives the same head and entry count', vf.ok && vf.head === v.head && vf.entries === v.entries, `${vf.head} ${vf.entries}`);
  const ledger = fs.readFileSync(path.join(keptDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rowLines = leeways(tA, '8/8').find((e) => e.tool === 'ledger_export')?.lines.slice(1) ?? [];
  check('engine: the ledger rows shown are the ledger file\'s entries, in order (seq and hash)', rowLines.length === ledger.length && ledger.every((e, i) => rowLines[i].startsWith(`#${e.seq} `) && rowLines[i].endsWith(e.hash.slice(0, 16))), `${rowLines.length} vs ${ledger.length}`);
  check('engine: spends in the ledger are the paid amounts shown', JSON.stringify(ledger.filter((e) => !e.kind).map((e) => e.valueUsd)) === JSON.stringify([...paid, ...leeways(tA, '4/8'), ...leeways(tA, '7/8').filter((e) => e.tool === 'x402_pay' && e.result.status === 'paid')].map((e) => e.result.amount_usd)));
  check('engine: the session start is in the ledger with its terms, and each covered spend names the session', ledger.some((e) => e.kind === 'session_started' && e.session === sess.id && e.maxUsdTotal === 2.5 && e.maxUsdPerPayment === 0.25) && ledger.filter((e) => !e.kind && e.session === sess.id).length === 10);
  const a = getApproval(big.approval_id);
  const card = leeways(tA, '3/8').find((e) => e.source)?.lines ?? [];
  check('engine: the approval request shown is the text approvals.js and content.js give for that approval', a && JSON.stringify(approvalLines(a, formats.cli)) === JSON.stringify(card), JSON.stringify(card));
  const after7 = leeways(tA, '7/8').filter((e) => e.tool === 'x402_pay').at(-1)?.result ?? {};
  const card7e = leeways(tA, '7/8').find((e) => e.source)?.lines ?? [];
  // (the recap line only: this process has no LEEWAY_UNKEYED_OWNER, so the session's own status line reads differently here)
  const recapOf = (ls) => ls.find((l) => l.startsWith('Bought under')) ?? null;
  const engine7 = after7.approval_id ? approvalLines(getApproval(after7.approval_id), formats.cli) : [];
  check('engine: the step 7 recap line shown is the one approvals.js and content.js give for that request', Boolean(recapOf(card7e)) && recapOf(engine7) === recapOf(card7e), `${recapOf(engine7)} vs ${recapOf(card7e)}`);
  check('engine: the denylist reason shown is the engine\'s', JSON.stringify(evaluate({ valueUsd: 0.05, merchant: 'drain.example' }).reasons) === JSON.stringify(drain.policy.reasons), JSON.stringify(drain.policy.reasons));
  check('engine: the per-payment reason shown is the engine\'s', evaluate({ valueUsd: 4, merchant: 'data.example' }).reasons[0] === big.reasons[0], big.reasons[0]);
}
const src = fs.readFileSync(path.join(serverDir, 'src', 'try.js'), 'utf8');
const phrases = ['on the denylist', 'per-transaction limit', 'approval needed', 'policy denied', 'is denied', 'not found', 'pending_approval\'', '"pending_approval"', '\'paid\'', '"paid"', 'readOnlyHint: true'];
check('try.js holds none of the engine\'s answers as text (status words, reasons, errors)', phrases.every((p) => !src.includes(p)), phrases.filter((p) => src.includes(p)).join(', '));
if (keptDir) fs.rmSync(keptDir, { recursive: true, force: true });

/* ---------- B: --no (human): denied, then removed ---------- */
const B = run(['--no']);
const hB = parseHuman(B.stdout);
check('B --no: exit 0', B.status === 0, `${B.status} ${B.stderr}`);
check('B: the owner line says deny (--no)', hB.rows.some((r) => r.role === 'you' && r.text === 'deny (--no)'));
check('B: the retry after the denial is blocked', /4\/8[\s\S]*leeway status: blocked[\s\S]*5\/8/.test(B.stdout));
check('B: 80 columns', hB.lines.every((l) => l.length <= 80), hB.lines.filter((l) => l.length > 80).join(' | '));
check('B: --no shows the session recap on the first call the session does not cover (10 payments, $2.50, +1 more)', hB.rows.some((r) => r.role === 'leeway' && /^Bought under S[0-9A-F]{16}: 10 payments, \$2\.50 in all · last 9, newest first \(UTC\): news\.example \$0\.25 .*; \+1 more$/.test(r.text)), hB.rows.filter((r) => /Bought/.test(r.text)).map((r) => r.text).join(' | '));
check('B: the state folder is removed (and the output says so)', /demo +Removed(\s|$)/m.test(B.stdout) && leftovers().length === 0, leftovers().join(','));

/* ---------- C: --yes --json ---------- */
const C = run(['--yes', '--json']);
const tC = parseJson(C.stdout);
check('C --yes --json: exit 0 and valid JSON', C.status === 0 && tC && Array.isArray(tC.steps), `${C.status} ${C.stderr}`);
check('C: --json prints nothing but the JSON (no color)', C.stdout.trim().startsWith('{') && !C.stdout.includes('\x1b'));
check('C: the state folder is removed', tC?.state.removed === true && !fs.existsSync(tC.state.dir) && leftovers().length === 0);
check('C: every leeway line is a field of its tool answer', tC && events(tC, 'leeway').filter((e) => e.result !== undefined).every((e) => underivable(e).length === 0));
check('C: offline: no request was refused and none went out', tC?.offline === true && tC.network.refused.length === 0 && tC.network.merchant > 0);
console.log(`  (--yes --json: ${C.ms} ms wall clock, ${tC?.elapsed_ms} ms inside the demo)`);
// the wall clock includes node start and loading the modules, and depends on the machine's load: shown, not asserted
check('C: --yes runs well under the budget (the demo itself < 5 s)', tC?.elapsed_ms < 5_000, `${C.ms} ms / ${tC?.elapsed_ms} ms`);

/* ---------- D: --no --json, run directly (node src/try.js) ---------- */
const D = run(['--no', '--json'], {}, { direct: true });
const tD = parseJson(D.stdout);
check('D --no --json (direct): exit 0 and valid JSON', D.status === 0 && tD, `${D.status} ${D.stderr}`);
const retryD = tD ? leeways(tD, '4/8')[0]?.result : null;
check('D: decision deny; the retry is blocked with the denial', tD?.decision === 'deny' && retryD?.status === 'blocked' && retryD.reason?.includes(leeways(tD, '2/8')[0].result.approval_id), JSON.stringify(retryD));
check('D: every leeway line is a field of its tool answer', tD && events(tD, 'leeway').filter((e) => e.result !== undefined).every((e) => underivable(e).length === 0));
check('D: the state folder is removed', tD?.state.removed === true && leftovers().length === 0);

/* ---------- colors ---------- */
const E = run(['--yes'], { FORCE_COLOR: '1' });
check('FORCE_COLOR=1: colors on', E.status === 0 && E.stdout.includes('\x1b['));
const F = run(['--yes'], { FORCE_COLOR: '1', NO_COLOR: '1' });
check('NO_COLOR=1 (even with FORCE_COLOR=1): no escape codes at all', F.status === 0 && !F.stdout.includes('\x1b') && F.stdout.includes('8/8'));

/* ---------- refusals: nothing is created ---------- */
const G = run([], {}, { input: '' });
check('no --yes / --no and stdin not a terminal: exit 2, asks for --yes or --no, no state folder', G.status === 2 && /--yes or --no/.test(G.stderr) && leftovers().length === 0, `${G.status} ${G.stderr}`);
const H = run(['--yes', '--no']);
check('--yes with --no: exit 2', H.status === 2 && leftovers().length === 0);
const I = run(['--bogus']);
check('an unknown option: exit 2 with the usage', I.status === 2 && /usage: leeway-mcp try/.test(I.stderr));
// (a normal start, so its own scratch home and state: not the user's)
const helpDir = path.join(root, 'help');
fs.mkdirSync(helpDir);
const J = spawnSync(process.execPath, ['src/index.js', 'help', 'try'], { cwd: serverDir, env: { ...env, HOME: helpDir, USERPROFILE: helpDir, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(helpDir, 'ledger.json'), LEEWAY_GRANTS: path.join(helpDir, 'grants.json'), LEEWAY_APPROVALS: path.join(helpDir, 'approvals.json'), LEEWAY_SESSIONS: path.join(helpDir, 'sessions.json') }, encoding: 'utf8' });
check('`leeway-mcp help try` shows the usage', /usage: leeway-mcp try \[--yes\|--no\] \[--json\] \[--keep\]/.test(J.stdout), J.stdout);

/* ---------- mixed-case LEEWAY_* variables (Windows: same variables as the upper-case names) ---------- */
// the owner's setup written in mixed case: an SMTP server (a capture on 127.0.0.1 here), a ledger log path and
// limits. On Windows these are LEEWAY_SMTP_HOST, LEEWAY_LEDGER_LOG, ... for every process; none may reach the demo.
// (Elsewhere they are distinct names that Leeway never reads, and the checks hold trivially.)
const smtp = { connections: 0, mails: 0 };
const capture = net.createServer((sock) => {
  smtp.connections++;
  let buf = '', inData = false;
  sock.on('error', () => {});
  sock.write('220 capture ESMTP\r\n');
  sock.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (inData) { if (line === '.') { inData = false; smtp.mails++; sock.write('250 queued\r\n'); } continue; }
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === 'DATA') { inData = true; sock.write('354 go\r\n'); } else if (verb === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); } else sock.write('250 ok\r\n');
    }
  });
});
await new Promise((r) => capture.listen(0, '127.0.0.1', r));
const ownerLog = path.join(root, 'owner-log', 'ledger.jsonl');
fs.mkdirSync(path.dirname(ownerLog));
fs.writeFileSync(path.join(path.dirname(ownerLog), 'notes.txt'), 'the owner folder\n'); // the log itself does not exist yet
const logBefore = JSON.stringify(snapshot(path.dirname(ownerLog)));
const mixed = {
  leeway_smtp_host: '127.0.0.1', Leeway_Smtp_Port: String(capture.address().port), leeway_SMTP_security: 'none',
  leeway_email_from: 'leeway@owner.example', Leeway_Email_To: 'owner@owner.example',
  Leeway_Ledger_Log: ownerLog, leeway_per_tx_limit_usd: '1000', Leeway_Denylist: 'weather.example',
};
const runAsync = (args, { direct = false } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, direct ? ['src/try.js', ...args] : ['src/index.js', 'try', ...args], { cwd: serverDir, env: { ...env, ...mixed } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => child.kill(), 60_000);
  child.on('exit', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});
for (const [label, direct] of [['CLI (index.js -> trylaunch.js)', false], ['direct (node src/try.js)', true]]) {
  const M = await runAsync(['--yes', '--json'], { direct });
  const tM = parseJson(M.stdout);
  check(`mixed case, ${label}: exit 0 and valid JSON`, M.status === 0 && tM, `${M.status} ${M.stderr}`);
  const paidM = tM ? leeways(tM, '1/8') : [];
  const budgetM = tM ? leeways(tM, '6/8').find((e) => e.tool === 'my_budget')?.result ?? {} : {};
  check(`mixed case, ${label}: the limits and denylist set that way do not apply (weather.example paid, limit $2)`, paidM.length === 3 && paidM.every((e) => e.result.status === 'paid') && budgetM.perTxLimitUsd === 2, JSON.stringify(budgetM));
  const bigM = tM ? leeways(tM, '2/8')[0]?.result ?? {} : {};
  check(`mixed case, ${label}: no email channel is used for the approval request`, !JSON.stringify(bigM.notified_via ?? []).includes('email'), JSON.stringify(bigM.notified_via));
  check(`mixed case, ${label}: the state folder is removed`, tM?.state.removed === true && leftovers().length === 0, leftovers().join(','));
}
await new Promise((r) => setTimeout(r, 300)); // a late SMTP attempt would land here
await new Promise((r) => capture.close(r));
check('mixed case: nothing connected to the SMTP server set with mixed-case names (no email sent)', smtp.connections === 0 && smtp.mails === 0, JSON.stringify(smtp));
check('mixed case: the ledger log set with a mixed-case name is never written (its folder is unchanged)', !fs.existsSync(ownerLog) && JSON.stringify(snapshot(path.dirname(ownerLog))) === logBefore);

/* ---------- the user's own ~/.leeway-mcp and state files ---------- */
check('the user\'s ~/.leeway-mcp is untouched (same files, sizes, times and contents) and nothing new is in their home', JSON.stringify(snapshot(home)) === before);
check('the user\'s own LEEWAY_LEDGER / GRANTS / APPROVALS / SESSIONS files were never created', userState.every((f) => !fs.existsSync(f)), userState.filter((f) => fs.existsSync(f)).join(', '));

fs.rmSync(root, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} try check(s) failed`); process.exit(1); }
console.log('\nall try checks passed');
