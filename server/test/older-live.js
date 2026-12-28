// Live older-version detection (1.13, olderwatch.js). This process is the running server: it imports this tree's
// modules, commits the owner state as a server start does, writes its own decisions, and runs startOlderWatch. Other
// processes write the same state folder while it runs:
//   L1 its own writes (spends, refusals, reads) never alert, and the watch computes no owner-state view for them;
//   L2 processes of this version deciding concurrently never alert;
//   L3 an older version (LEEWAY_TEST_OLDER_152: a 1.5.2 package root; simulated without it) decides concurrently: the next
//      read of this process raises the start's older-version warning once, logged and sent, with the new ranges named;
//      an older_seen_live ledger entry records it; doctor marks it; every limit is still enforced;
//   L4 more older decisions in the same incident are logged and recorded, not sent again;
//   L5 after the owner acknowledges them, the same running watch (no restart) ends the incident: an older version
//      (LEEWAY_TEST_OLDER_153, or simulated) deciding within 24 hours of the first alert alerts again, once;
//   L6 a rotation, a `ledger join`, a full re-read and a rewritten era file count the same ranges again: no alert;
//   L8 a range the start warned about that grows while nothing calls the server: the timer sees it and alerts (its new
//      entries are new);
//   L12 an older decision between the start's view and the watch: the watch's first look alerts;
//   L9 15 older decisions next to an idle server, each seen before the next: one range (the server's own record ends none);
//   L10 the wall clock steps back 1 hour or 30 days: an older decision still alerts at once, no TimeoutOverflowWarning;
//       a step forward of 25 hours does not end the incident (the gap and the incident run on the monotonic clock);
//   L11 a $0 decision of an older version, then spends in the same incident: sent again once the re-send interval passed
//       (servers: an hour), not for decisions without a spend;
//   L13 spends held for the hour when the incident's 24 hours end open the next incident and are sent (monotonic clock
//       injected);
//   L7 the real server (stdio, this tree's index.js) with a webhook: an older decision while it runs reaches the webhook
//      as an owner_alert (event older_version_live) after the next tool call, and the log says it.
// Offline; every process has its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP; throwaway owner keys only.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SELF = fileURLToPath(import.meta.url);
const SRC = path.join(path.dirname(SELF), '..', 'src');
const SRCURL = (f, base = SRC) => pathToFileURL(path.join(base, f)).href;
const MODE = process.argv[2] || 'main';
const PASS = 'correct horse battery staple';
const LIST = '0x' + 'aa'.repeat(20);
const OFF_LIST = '0x' + 'bb'.repeat(20);
const out = (o) => console.log('@@' + JSON.stringify(o));
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const UNMARKED_RE = /an older Leeway version decided on this state folder while LEEWAY_ALLOWLIST_PARTIES was on: decision entries without the ledger marker/;
const OLDER = { '1.5.2': process.env.LEEWAY_TEST_OLDER_152 || null, '1.5.3': process.env.LEEWAY_TEST_OLDER_153 || null };

/* ---------------- children ---------------- */
if (MODE === 'key') {
  const W = await import(SRCURL('owner.js'));
  out({ publicKey: W.initOwnerKey(PASS).publicKey });
  process.exit(0);
}
if (MODE === 'decide') {
  // decisions of a version (this one, or OLDER_SRC's): N spends recorded and a denial
  const P = await import(SRCURL('policy.js', process.env.OLDER_SRC || SRC));
  const seqs = [];
  for (let i = 0; i < Number(process.env.N || 1); i++) seqs.push(P.record({ valueUsd: Number(process.env.USD || 0.25), counterparty: LIST, memo: 'a decision' })?.seq ?? null);
  const d = P.recordEvent('policy_denied', { usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' });
  out({ spends: seqs, denial: d?.seq ?? null });
  process.exit(0);
}

if (MODE === 'clockstep') {
  // L10: this process is a running server with the server's default gap (2 s) and timer; the wall clock (Date) steps
  // back by STEP_MS after a check, then an older decision appears: it must still alert within the gap. Then the wall clock
  // steps 25 hours forward and a new older range appears: the incident (24 hours) and the re-send hour run on the
  // monotonic clock, so it is logged, not sent. Warnings are counted (TimeoutOverflowWarning goes to stderr as well)
  const RealDate = Date; let skew = 0;
  globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + skew); } static now() { return RealDate.now() + skew; } static [Symbol.hasInstance](x) { return x instanceof RealDate; } };
  let overflow = 0; process.on('warning', (w) => { if (w?.name === 'TimeoutOverflowWarning') overflow++; });
  const P = await import(SRCURL('policy.js')); const O = await import(SRCURL('ownerstate.js')); const T = await import(SRCURL('ownertrust.js')); const W = await import(SRCURL('olderwatch.js'));
  const nodeCrypto = await import('node:crypto'); const nfs = await import('node:fs'); const npath = await import('node:path');
  const L = npath.join(process.env.HOME, '.leeway-mcp', 'ledger.jsonl');
  const lines = () => nfs.readFileSync(L, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const older = (body) => { const last = lines().at(-1); const at = new Date().toISOString(); const e = { seq: last.seq + 1, at, day: at.slice(0, 10), ...body, prev: last.hash }; e.hash = nodeCrypto.createHash('sha256').update(canonical(e)).digest('hex'); nfs.appendFileSync(L, `${JSON.stringify(e)}\n`); return e.seq; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const ev = O.evaluateOwnerState({ write: true }); T.applyOwnerStateWithTrust(ev);
  P.record({ valueUsd: 0.5, counterparty: LIST, memo: 'this server' });
  const alerts = [], logs = [];
  const w = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t) => { alerts.push(t); return Promise.resolve(['test']); }, baseline: ev.olderRecord ?? null });
  w.check();
  skew = -Number(process.env.STEP_MS);
  const s1 = older({ valueUsd: 0.25, counterparty: LIST, memo: 'simulated older decision' });
  P.agentBudget();
  const t0 = RealDate.now(); while (!alerts.length && RealDate.now() - t0 < 6000) await wait(50);
  const first = { alerts: alerts.length, ms: RealDate.now() - t0, seq: s1, logged: logs.length };
  skew += 25 * 3_600_000;
  P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, ends the range' });
  const s2 = older({ valueUsd: 0.25, counterparty: LIST, memo: 'simulated older decision' });
  P.agentBudget();
  const t1 = RealDate.now(); while (logs.length < 2 && RealDate.now() - t1 < 6000) await wait(50);
  await wait(200);
  w.stop();
  out({ first, later: { alerts: alerts.length, logged: logs.length, seq: s2 }, overflow });
  process.exit(0);
}

/* ---------------- main: this process is the running server ---------------- */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-older-live-'));
const FAKE_TTY = pathToFileURL(path.join(path.dirname(SELF), 'fixtures', 'fake-tty.mjs')).href;
const ENTRY = path.join(SRC, 'index.js');
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 1200)}` : ''}`); if (cond) passed++; else failed++; };
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const env = {
    ...keep, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off', LEEWAY_EXECUTION: 'off',
    LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_MICRO_ALLOWANCE_USD: '0',
    LEEWAY_MAX_TX_PER_HOUR: '10000', LEEWAY_MAX_MICRO_PER_HOUR: '10000',
    LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on', ...extra,
  };
  return { h, d: path.join(h, '.leeway-mcp'), L: path.join(h, '.leeway-mcp', 'ledger.jsonl'), env };
}
function childSync(mode, env, extra = {}) {
  const r = spawnSync(process.execPath, [SELF, mode], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  return line ? JSON.parse(line.slice(2)) : { childError: `exit ${r.status}: ${(r.stdout || '').slice(-400)} ${(r.stderr || '').slice(-600)}` };
}
// a child that runs while this process keeps working (concurrently)
function childAsync(mode, env, extra = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SELF, mode], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = '', se = '';
    p.stdout.on('data', (b) => { so += b; }); p.stderr.on('data', (b) => { se += b; });
    p.on('close', (code) => { const line = so.split('\n').filter((l) => l.startsWith('@@')).pop(); resolve(line ? JSON.parse(line.slice(2)) : { childError: `exit ${code}: ${so.slice(-400)} ${se.slice(-600)}` }); });
  });
}
const cli = (env, ...args) => spawnSync(process.execPath, [ENTRY, ...args], { env, encoding: 'utf8', timeout: 120000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, ENTRY, ...args], { env, encoding: 'utf8', input, timeout: 120000 });
const readLines = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const rawLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
async function waitFor(fn, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(25); } return Boolean(fn()); }
// a decision an older version writes (no marker), simulated as anything running as the OS user can: chained, hashed, no lock
function appendRaw(file, body) {
  const last = readLines(file).at(-1);
  const e = { seq: (last?.seq ?? 0) + 1, ...body, prev: last?.hash ?? '0'.repeat(64) };
  e.hash = crypto.createHash('sha256').update(canonical(e)).digest('hex');
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
  return e;
}
const nowIso = () => new Date().toISOString();
// an older version deciding (the real one when its package is given, else simulated): its ledger entries' seqs
async function olderDecides(label, H, n = 1) {
  if (OLDER[label]) {
    const r = await childAsync('decide', H.env, { OLDER_SRC: path.join(OLDER[label], 'src'), N: String(n) });
    return r.childError ? r : { seqs: [...r.spends, r.denial], real: true };
  }
  const seqs = [];
  for (let i = 0; i < n; i++) { const at = nowIso(); seqs.push(appendRaw(H.L, { at, day: at.slice(0, 10), valueUsd: 0.25, counterparty: LIST, memo: 'simulated older decision' }).seq); }
  const at = nowIso();
  seqs.push(appendRaw(H.L, { at, day: at.slice(0, 10), kind: 'policy_denied', usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' }).seq);
  return { seqs, real: false };
}
const apRows = (o) => String(o).split('\n').filter((l) => /^\s*[✓!✗]\s+allowlist parties/.test(l));
const warnRow = (o) => apRows(o).find((l) => /^\s*!\s+allowlist parties\s+an older Leeway version decided on this state folder/.test(l)) ?? null;
const ACK_INPUT = `acknowledge older\n${PASS}\n`;

const H = scratch('live');
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, H.env);
console.log(`- older versions: 1.5.2 ${OLDER['1.5.2'] ? `real (${OLDER['1.5.2']})` : 'simulated'}, 1.5.3 ${OLDER['1.5.3'] ? `real (${OLDER['1.5.3']})` : 'simulated'}`);
const key = childSync('key', H.env);
check('setup: a throwaway owner key in the scratch folder', typeof key.publicKey === 'string', key);

const P = await import(SRCURL('policy.js'));
const O = await import(SRCURL('ownerstate.js'));
const T = await import(SRCURL('ownertrust.js'));
const W = await import(SRCURL('olderwatch.js'));
// the server start: the owner state committed (anchored with the switch on), the ledger marked
const ev = O.evaluateOwnerState({ write: true });
T.applyOwnerStateWithTrust(ev);
P.record({ valueUsd: 0.5, counterparty: LIST, memo: 'this server' });
check('setup: the owner state is anchored with LEEWAY_ALLOWLIST_PARTIES on and nothing older waits', O.flagOn(ev.accepted?.limits, 'allowlistParties') && !ev.olderRecord, { ap: ev.accepted?.limits?.allowlistParties, older: Boolean(ev.olderRecord) });

const logs = [], alerts = [];
let watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); return Promise.resolve(['test']); }, baseline: ev.olderRecord ?? null, gap: 0 });
const liveEntries = () => readLines(H.L).filter((e) => e.kind === 'older_seen_live');
const enforcing = () => {
  const off = P.evaluate({ valueUsd: 5, counterparty: OFF_LIST });
  const over = P.evaluate({ valueUsd: 30, counterparty: LIST });
  return { off: off.decision, over: over.decision, perTx: P.policy.perTxLimitUsd, daily: P.policy.dailyLimitUsd, parties: Boolean(P.policy.allowlistParties) };
};
const limits0 = enforcing();
check('setup: enforcing: an off-list payee and a payment over the per-transaction limit are not allowed', limits0.off !== 'allow' && limits0.over !== 'allow' && limits0.parties, limits0);

/* ---------- L1: its own writes ---------- */
{
  const views0 = watch.state.views;
  check('setup: the watch looks once when it starts (one owner-state view), nothing new: no alert', views0 === 1 && watch.state.checks === 1 && alerts.length === 0 && logs.length === 0, watch.state);
  for (let i = 0; i < 20; i++) {
    P.record({ valueUsd: 0.1, counterparty: LIST, memo: `own ${i}` });
    P.recordEvent('policy_denied', { usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' });
    P.agentBudget();
  }
  await sleep(150); await tick();
  watch.check();
  check('L1 40 of its own decisions and reads: no alert, nothing logged, no owner-state view computed after the first look (nothing changed)', alerts.length === 0 && logs.length === 0 && watch.state.views === views0, { alerts: alerts.length, logs, views: watch.state.views });
  check('L1 every entry it wrote carries the marker', rawLines(H.L).every((l) => /^\{"seq":\d+,"lw":1,/.test(l)), rawLines(H.L).filter((l) => !/"lw":1/.test(l)).slice(0, 2));
}

/* ---------- L2: processes of this version, concurrently ---------- */
{
  const kids = [childAsync('decide', H.env, { N: '5' }), childAsync('decide', H.env, { N: '5' }), childAsync('decide', H.env, { N: '5' })];
  let own = 0;
  const done = Promise.all(kids);
  let settled = false; done.then(() => { settled = true; });
  while (!settled) { P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, concurrent' }); P.agentBudget(); own++; await sleep(5); }
  const r = await done;
  P.agentBudget(); await tick(); await tick(); watch.check();
  check('L2 three processes of this version deciding while this one writes and reads: no alert', r.every((x) => !x.childError && x.spends.length === 5) && own > 0 && alerts.length === 0 && logs.length === 0, { r: r.map((x) => x.childError ?? x.spends.length), alerts: alerts.length, logs });
  check('L2 the ledger verifies and every entry carries the marker', P.verifyLedger().ok && rawLines(H.L).every((l) => /"lw":1/.test(l)));
}

/* ---------- L3: an older version decides while it runs ---------- */
let l3 = null;
{
  // the older version decides while this process keeps writing and reading
  const p = olderDecides('1.5.2', H, 2);
  let settled = false; p.then(() => { settled = true; });
  while (!settled) { P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, while the older one decides' }); await sleep(3); }
  l3 = await p;
  check(`L3 the older version (1.5.2, ${l3.real ? 'real' : 'simulated'}) decided: entries without the marker`, !l3.childError && l3.seqs.length === 3 && l3.seqs.every((s) => { const e = readLines(H.L).find((x) => x.seq === s); return e && e.lw === undefined; }), l3);
  // the next read of this process (a budget view) sees it; the alert follows that call, not the timer (60 s)
  P.agentBudget();
  const seen = await waitFor(() => alerts.length > 0, 2000);
  check('L3 the next read raises the alert at once (the timer is a minute)', seen && watch.state.checks <= 60, { alerts: alerts.length, checks: watch.state.checks });
  const a = alerts[0];
  check('L3 one alert: the start\'s older-version warning, naming the new range(s) seen while it ran', alerts.length === 1 && UNMARKED_RE.test(a?.t) && /Seen while this server was running: ledger entr/.test(a?.t) && /keeps enforcing every limit/.test(a?.t), a?.t?.slice(0, 400));
  // the alert can come between two of the older version's entries (this process reads while it decides): the rest are
  // logged in the same incident. Every older entry is in a waiting range, and every range the alert names is the older one's
  watch.check(); await tick();
  const waitingNow = O.evaluateOwnerState().olderRecord?.runs ?? [];
  check('L3 the ranges named are the older version\'s entries', (a?.fresh ?? []).length > 0 && (a?.fresh ?? []).every((r) => l3.seqs.includes(r.from) && l3.seqs.includes(r.to)) && l3.seqs.every((s) => waitingNow.some((r) => r.from <= s && s <= r.to)), { fresh: a?.fresh, seqs: l3.seqs, waitingNow });
  check('L3 logged as a WARNING with the same text', logs.length >= 1 && logs[0] === `WARNING: ${a?.t}`, logs.map((l) => l.slice(0, 80)));
  const le = liveEntries();
  const named = new Set(P.ledgerMarkState().live.map((x) => x.from));
  check('L3 an older_seen_live ledger entry (marked) records the ranges', le.length >= 1 && le.every((e) => e.lw === 1) && le[0].runs.every((r) => (a?.fresh ?? []).some((f) => f.from === r.from)) && (a?.fresh ?? []).every((r) => named.has(r.from)), le);
  const lim = enforcing();
  check('L3 still enforcing every limit (an off-list payee, a payment over the per-transaction limit: not allowed; the limits unchanged)', JSON.stringify(lim) === JSON.stringify(limits0), { lim, limits0 });
  const d = cli(H.env, 'doctor').stdout;
  const row = warnRow(d);
  check('L3 doctor: `!` older-version row, marked as seen live by a running server', Boolean(row) && /A running Leeway server saw entries of (this range|\d+ of these ranges) appear while it ran \(.*in ledger entry \d+\)/.test(row), apRows(d).join(' | ').slice(0, 900));
  check('L3 the ledger verifies', P.verifyLedger().ok, P.verifyLedger());
}

/* ---------- L4: the same incident ---------- */
{
  const before = logs.length;
  const r = await olderDecides('1.5.2', H, 1);
  P.agentBudget();
  await waitFor(() => logs.length > before, 2000);
  check('L4 more older decisions in the same incident: logged, not sent again', !r.childError && logs.length > before && alerts.length === 1, { logs: logs.length, before, alerts: alerts.length, r });
  const named = new Set(P.ledgerMarkState().live.map((x) => x.from));
  const waiting = O.evaluateOwnerState().olderRecord?.runs ?? [];
  check('L4 ... and recorded for doctor (every waiting range is named by an older_seen_live entry; a range that grew keeps its entry)', waiting.length > 0 && waiting.every((r) => named.has(r.from)) && r.seqs.every((q) => waiting.some((x) => x.from <= q && q <= x.to)), { waiting, live: [...named], entries: liveEntries().map((e) => e.runs) });
  const views = watch.state.views;
  for (let i = 0; i < 10; i++) { P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own after' }); P.agentBudget(); }
  await tick(); await tick(); watch.check();
  check('L4 its own writes after it: no new view, no new alert', watch.state.views === views && alerts.length === 1, { views, now: watch.state.views });
}

/* ---------- L5: acknowledged, then an older version while nothing calls the server ---------- */
{
  const ack = ttyCli(H.env, ACK_INPUT, 'owner-state', 'acknowledge-older');
  check('L5 the owner acknowledges the ranges (`owner-state acknowledge-older`)', ack.status === 0, `${ack.stdout?.slice(-300)} ${ack.stderr?.slice(-600)}`);
  // the same watch keeps running (a server is not restarted by an acknowledgement); nothing calls it from here on, and
  // its timer ticks are check() calls (servers tick once a minute; the timer itself is tested in L8)
  const ev2 = O.evaluateOwnerState();
  check('L5 nothing waits after the acknowledgement', !(ev2.olderRecord?.runs?.length), ev2.olderRecord?.runs);
  watch.check(); await tick();
  const n0 = alerts.length;
  check('L5 the acknowledgement itself sends nothing', n0 === 1, n0);
  const r = await olderDecides('1.5.3', H, 1);
  watch.check(); await tick();
  check(`L5 an older version (1.5.3, ${r.real ? 'real' : 'simulated'}) decides after the acknowledgement, within 24 hours of the first alert, while nothing calls the server: the same running watch alerts again (the acknowledgement ended the incident)`, !r.childError && alerts.length === n0 + 1 && UNMARKED_RE.test(alerts.at(-1).t) && (alerts.at(-1).fresh ?? []).some((x) => r.seqs.includes(x.to)), { r, alerts: alerts.length, n0, incident: watch.state.incident });
  const v0 = watch.state.views, c0 = watch.state.checks;
  for (let i = 0; i < 5; i++) { watch.check(); await tick(); }
  check('L5 ... once: the next ticks send nothing more and, with nothing changed, compute no owner-state view (a tail compare and the era files only)', alerts.length === n0 + 1 && watch.state.checks > c0 && watch.state.views === v0, { alerts: alerts.length, checks: [c0, watch.state.checks], views: [v0, watch.state.views] });
}

/* ---------- L6: rotation, join, a full re-read, an era file rewritten ---------- */
{
  const n0 = alerts.length, l0 = logs.length;
  const j = cli(H.env, 'ledger', 'join', '--out', path.join(H.h, 'joined.jsonl'));
  P.agentBudget(); await tick(); await sleep(400);
  check('L6 `ledger join --out` while it runs: no alert', alerts.length === n0 && logs.length === l0, { rc: j.status, err: j.stderr?.slice(-300), logs: logs.slice(l0) });
  P._rotateBytesForTest(1);
  let rot = null;
  try { rot = P.rotateLedger({ by: 'test' }); } catch (e) { rot = { error: e.message }; }
  P._rotateBytesForTest(0);
  for (let i = 0; i < 3; i++) { P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'after rotation' }); P.agentBudget(); }
  await tick(); await sleep(400);
  const segs = fs.existsSync(path.join(H.d, 'ledger.segments')) ? fs.readdirSync(path.join(H.d, 'ledger.segments')).length : 0;
  check('L6 a rotation (the active file sealed into a segment) and writes after it: no alert', !rot?.error && segs >= 1 && alerts.length === n0 && logs.length === l0, { rot, segs, logs: logs.slice(l0) });
  // a full re-read: the active file replaced by an identical copy (as a joined file put back would be): every range is
  // counted again (the listener fires), none is new
  let touched = 0;
  const offT = P.onLedgerMarkChange(() => { touched++; });
  const tmp = `${H.L}.copy`;
  fs.writeFileSync(tmp, fs.readFileSync(H.L));
  fs.renameSync(tmp, H.L);
  P.agentBudget(); await tick(); await sleep(400);
  offT();
  check('L6 the active file replaced by an identical copy: re-read, the same ranges counted again, no alert', touched >= 1 && alerts.length === n0 && logs.length === l0 && P.verifyLedger().ok, { touched, logs: logs.slice(l0), v: P.verifyLedger().ok });
  // the era recorded outside the ledger, rewritten with the same or a later value (older versions rewrite
  // ledger.head.json without it): nothing new
  const hf = path.join(H.d, 'ledger.head.json');
  try { const m = JSON.parse(fs.readFileSync(hf, 'utf8')); delete m.lwSince; fs.writeFileSync(hf, JSON.stringify(m)); } catch { /* none */ }
  await sleep(400); P.agentBudget(); await tick();
  check('L6 ledger.head.json rewritten without the era (as an older version does): no alert', alerts.length === n0 && logs.length === l0, logs.slice(l0));
  check('L6 the ledger verifies across the rotation', P.verifyLedger().ok, P.verifyLedger());
  const lim = enforcing();
  check('L6 still enforcing every limit', JSON.stringify(lim) === JSON.stringify(limits0), lim);
  watch.stop();
}

/* ---------- L8: a range the start warned about grows while the server runs ---------- */
{
  // an older version decides while no server runs; a server starts (its start warns about that range) and nothing it does
  // writes the ledger; the older version decides again: the same range grows
  const a = await olderDecides('1.5.2', H, 1);
  const ev3 = O.evaluateOwnerState();
  const open = ev3.olderRecord?.runs?.at(-1);
  check('L8 the start sees the waiting range, open at the ledger tip', !a.childError && open && open.to === a.seqs.at(-1), { a, open });
  const n0 = alerts.length;
  // a server whose timer is short (servers use one minute)
  watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); return Promise.resolve(['test']); }, baseline: ev3.olderRecord ?? null, every: 300, gap: 0 });
  P.agentBudget(); await tick(); await tick(); watch.check();
  check('L8 the range the start already said: no live alert for it', alerts.length === n0, alerts.length);
  const b = await olderDecides('1.5.2', H, 1);
  // nothing calls the server from here on: the timer sees it
  const seen = await waitFor(() => alerts.length > n0, 4000);
  const f = alerts.at(-1)?.fresh ?? [];
  check('L8 the older version decides again while nothing calls the server, the same range grows: the timer sees it and alerts (its new entries were not there at start)', !b.childError && seen && alerts.length === n0 + 1 && f.some((r) => r.from === open.from && r.to === b.seqs.at(-1)), { b, f, open });
  watch.stop();
}

/* ---------- L12: a decision lands between the start's view and the watch ---------- */
{
  P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, before L12' });
  const base = O.evaluateOwnerState().olderRecord ?? null;
  const n0 = alerts.length;
  const at = nowIso();
  const q = appendRaw(H.L, { at, day: at.slice(0, 10), valueUsd: 0.25, counterparty: LIST, memo: 'simulated older decision' }).seq;
  watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); return Promise.resolve(['test']); }, baseline: base, gap: 0 });
  check('L12 an older decision after the start\'s view, before the watch starts: the watch\'s first look alerts for it', alerts.length === n0 + 1 && (alerts.at(-1).fresh ?? []).some((r) => r.from <= q && q <= r.to), { alerts: alerts.length - n0, q, fresh: alerts.at(-1)?.fresh });
  watch.stop();
  // the server's own gap (2 s): the first look does not start it, so a decision right after the start is looked at at once
  P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, before L12b' });
  const base2 = O.evaluateOwnerState().olderRecord ?? null;
  watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); return Promise.resolve(['test']); }, baseline: base2 });
  const at2 = nowIso();
  const q2 = appendRaw(H.L, { at: at2, day: at2.slice(0, 10), valueUsd: 0.25, counterparty: LIST, memo: 'simulated older decision' }).seq;
  P.agentBudget(); await tick(); await tick();
  check('L12 with the server\'s 2 s gap: an older decision right after the watch starts is alerted at the next read, not after the gap', alerts.length === n0 + 2 && (alerts.at(-1).fresh ?? []).some((r) => r.from <= q2 && q2 <= r.to), { alerts: alerts.length - n0, q2 });
  watch.stop();
}

/* ---------- L9: an older version deciding at agent pace next to an idle server ---------- */
{
  // the server's own older_seen_live entries end no range: 15 decisions, each seen and recorded before the next, stay one range
  P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, before L9' });
  const base = O.evaluateOwnerState().olderRecord ?? null;
  const n0 = alerts.length, l0 = logs.length, e0 = liveEntries().length;
  watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); return Promise.resolve(['test']); }, baseline: base, gap: 0 });
  const seqs = [];
  for (let i = 0; i < 15; i++) {
    const at = nowIso();
    seqs.push(appendRaw(H.L, { at, day: at.slice(0, 10), kind: 'policy_denied', usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' }).seq);
    P.agentBudget(); await tick(); await tick();
  }
  watch.check(); await tick();
  const runs = (O.evaluateOwnerState().olderRecord?.runs ?? []).filter((r) => r.to >= seqs[0]);
  check('L9 15 older decisions, each seen by the running server before the next: one range, one older_seen_live entry, one alert', runs.length === 1 && runs[0].from === seqs[0] && runs[0].to === seqs.at(-1) && runs[0].n === 15 && liveEntries().length - e0 === 1 && alerts.length === n0 + 1 && logs.length - l0 === 15, { runs, entries: liveEntries().length - e0, alerts: alerts.length - n0, logs: logs.length - l0 });
  watch.stop();
}

/* ---------- L11: a $0 decision first, then spends in the same incident ---------- */
{
  // servers re-send at most once an hour; this watch uses a short interval (RESEND)
  const RESEND = 6000;
  P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, before L11' });
  const base = O.evaluateOwnerState().olderRecord ?? null;
  const n0 = alerts.length;
  const at = [];
  watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); at.push(performance.now()); return Promise.resolve(['test']); }, baseline: base, every: 200, gap: 0, resend: RESEND });
  const deny = () => { const t = nowIso(); return appendRaw(H.L, { at: t, day: t.slice(0, 10), kind: 'policy_denied', usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' }).seq; };
  const d0 = deny(); P.agentBudget(); await tick(); await tick();
  check('L11 an older version\'s $0 denial: the incident alert, naming no spend', alerts.length === n0 + 1 && !/spend/.test(alerts.at(-1).t.split('Seen while this server was running')[1] ?? 'spend'), { alerts: alerts.length - n0, t: alerts.at(-1)?.t?.slice(-400), d0 });
  const l0 = logs.length;
  const r = await olderDecides('1.5.3', H, 2);
  P.agentBudget(); await tick(); await tick();
  const early = performance.now() - at[0];
  check(`L11 then spends (1.5.3, ${r.real ? 'real' : 'simulated'}) in the same incident: logged at once, not sent before the interval`, !r.childError && logs.length > l0 && alerts.length === n0 + 1 && early < RESEND, { r, logs: logs.length - l0, alerts: alerts.length - n0, early });
  const sent = await waitFor(() => alerts.length > n0 + 1, RESEND + 4000);
  const a2 = alerts.at(-1);
  check('L11 once the interval passed, with nothing calling the server: sent again, once, naming the spends since the alert', sent && alerts.length === n0 + 2 && at[1] - at[0] >= RESEND - 20 && /Seen while this server was running, since its last alert: [^.]*spend/.test(a2?.t ?? '') && (a2?.fresh ?? []).some((x) => r.seqs.some((q) => x.from <= q && q <= x.to)), { sent, alerts: alerts.length - n0, gap: at[1] - at[0], t: a2?.t?.slice(-500) });
  const d1 = deny(); P.agentBudget(); await tick(); await tick();
  const l1 = logs.length;
  await sleep(RESEND + 800);
  check('L11 a later $0 denial in the incident: logged, and not sent again even after the interval (no new spend)', alerts.length === n0 + 2 && l1 > l0 && logs.length === l1, { alerts: alerts.length - n0, logs: [l0, l1, logs.length], d1 });
  watch.stop();
}

/* ---------- L13: spends held for the hour when the incident's 24 hours end ---------- */
{
  // the server's own intervals (24 hours, one hour) on an injected monotonic clock
  const HOUR = 3_600_000; let mono = 0;
  P.record({ valueUsd: 0.1, counterparty: LIST, memo: 'own, before L13' });
  const base = O.evaluateOwnerState().olderRecord ?? null;
  const n0 = alerts.length;
  watch = W.startOlderWatch({ log: (l) => logs.push(l), notify: (t, fresh) => { alerts.push({ t, fresh }); return Promise.resolve(['test']); }, baseline: base, gap: 0, mono: () => mono });
  const spend = () => { const t = nowIso(); return appendRaw(H.L, { at: t, day: t.slice(0, 10), valueUsd: 0.25, counterparty: LIST, memo: 'simulated older decision' }).seq; };
  const t0 = nowIso();
  appendRaw(H.L, { at: t0, day: t0.slice(0, 10), kind: 'policy_denied', usd: 30, counterparty: LIST, reason: 'over the per-transaction limit' });
  watch.check(); await tick();
  mono = 23.5 * HOUR; spend(); watch.check(); await tick();
  const resent = alerts.length - n0;
  mono = 23.7 * HOUR; const q = spend(); watch.check(); await tick();
  const held = alerts.length - n0;
  mono = 24.5 * HOUR; watch.check(); await tick();
  check('L13 a $0 alert, spends sent again after the hour, more spends held for the hour: when the 24 hours end first, the held spends open the next incident and are sent', resent === 2 && held === 2 && alerts.length - n0 === 3 && (alerts.at(-1).fresh ?? []).some((r) => r.from <= q && q <= r.to), { resent, held, alerts: alerts.length - n0, fresh: alerts.at(-1)?.fresh, q });
  mono = 25 * HOUR; watch.check(); await tick();
  check('L13 ... once', alerts.length - n0 === 3, alerts.length - n0);
  watch.stop();
}

/* ---------- L10: the wall clock steps back (1 hour, 30 days) ---------- */
for (const [label, ms] of [['1 hour', 3_600_000], ['30 days', 30 * 86_400_000]]) {
  const C = scratch(`clock-${ms}`);
  const k = childSync('key', C.env);
  const r = spawnSync(process.execPath, [SELF, 'clockstep'], { env: { ...C.env, STEP_MS: String(ms) }, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  const o = line ? JSON.parse(line.slice(2)) : null;
  const warns = ((r.stderr || '').match(/TimeoutOverflowWarning/g) ?? []).length;
  check(`L10 the wall clock steps back ${label} after a check: an older decision still alerts within the 2 s gap, and no TimeoutOverflowWarning on stderr`, typeof k.publicKey === 'string' && o?.first?.alerts === 1 && o.first.ms < 4000 && o.overflow === 0 && warns === 0, { o, warns, rc: r.status, err: (r.stderr || '').slice(-600) });
  check(`L10 ... then 25 hours forward: a new older range is logged, not sent (the incident and the re-send hour run on the monotonic clock)`, o?.later?.logged === 2 && o.later.alerts === 1, o);
}

/* ---------- L7: the real server, a webhook ---------- */
{
  const posts = [];
  const sink = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { posts.push(b); res.writeHead(200); res.end('ok'); }); });
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  const port = sink.address().port;
  const S = scratch('server', { LEEWAY_WEBHOOK_ALLOW_LOOPBACK: 'on', LEEWAY_APPROVAL_WEBHOOK: `http://127.0.0.1:${port}/hook` });
  childSync('key', S.env);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: S.env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'older-live-test', version: '1.0.0' });
  let ok = false;
  try {
    await client.connect(transport);
    await client.callTool({ name: 'my_budget', arguments: {} });
    await sleep(500);
    const p0 = posts.filter((b) => /older_version_live/.test(b)).length;
    const r = await olderDecides('1.5.2', S, 1);
    await client.callTool({ name: 'my_budget', arguments: {} });
    ok = await waitFor(() => posts.some((b) => /older_version_live/.test(b)), 8000);
    const hit = posts.find((b) => /older_version_live/.test(b));
    let body = null; try { body = JSON.parse(hit); } catch { body = null; }
    check(`L7 the stdio server: an older decision (1.5.2, ${r.real ? 'real' : 'simulated'}) while it runs reaches the webhook after the next tool call (owner_alert, older_version_live, the warning text)`, !r.childError && p0 === 0 && ok && body?.type === 'owner_alert' && body?.event === 'older_version_live' && UNMARKED_RE.test(body?.alerts?.[0] ?? ''), { r, p0, posts: posts.map((b) => b.slice(0, 200)) });
    check('L7 the server log says it (WARNING, seen while this server was running)', /WARNING: an older Leeway version decided on this state folder while LEEWAY_ALLOWLIST_PARTIES was on[^\n]*Seen while this server was running/.test(err), err.slice(-800));
    await client.callTool({ name: 'my_budget', arguments: {} });
    await sleep(600);
    check('L7 sent once', posts.filter((b) => /older_version_live/.test(b)).length === 1, posts.length);
  } catch (e) { check('L7 the stdio server runs', false, `${e.message} ${err.slice(-800)}`); }
  try { await client.close(); } catch { /* closed */ }
  sink.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a file still open on Windows */ }
if (failed) { console.log(`${failed} older-live check(s) failed`); process.exit(1); }
console.log('all older-live checks passed');
process.exit(0);
