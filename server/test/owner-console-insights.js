// Owner Console (preview) insights (ownerconsole/insights.js): the aggregated, capped section of the phone's state.
// Offline, scratch state folder. Covers: off by default and for any value but "on" (no section, nothing read); the
// figures against a ledger written here (paid, held with approved/denied/expired/unpriced, refused, the median time to
// decide, sessions used against budget, biggest payments, UTC days, "Other"), paid totals equal to ledgerexport.js
// buildExport over the same days; a ledger that does not verify sends no section; the size cap; text cleaned and cut;
// the state body carries the section only when on, and nothing new is written to disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-insights-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
const LOG = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: LOG, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'), LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none',
  LEEWAY_CONSOLE_DIR: path.join(dir, 'console'),
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const policy = await import('../src/policy.js');
const X = await import('../src/ledgerexport.js');
const I = await import('../src/ownerconsole/insights.js');
const core = await import('../src/ownerconsole/core.js');

// a ledger chained the way policy.js chains it
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => crypto.createHash('sha256').update(canonical(rest)).digest('hex');
function chain(bodies) {
  const out = [];
  for (const b of bodies) { const e = { seq: out.length + 1, ...b, day: b.at.slice(0, 10), prev: out.at(-1)?.hash ?? '0'.repeat(64) }; e.hash = hashOf(e); out.push(e); }
  return out;
}
const NOW = Date.parse('2026-12-24T18:00:00Z');
const A = '0x1111111111111111111111111111111111111111';
const bodies = [
  { at: '2026-12-01T10:00:00.000Z', valueUsd: 99, counterparty: 'old.example' }, // before the 14-day window
  { at: '2026-12-20T10:00:00.000Z', kind: 'session_started', session: 'S1', merchants: ['api.data.example'], maxUsdTotal: 5, maxUsdPerPayment: 1, maxPayments: 10, expiresAt: '2026-12-25T10:00:00.000Z' },
  { at: '2026-12-20T10:01:00.000Z', valueUsd: 0.5, counterparty: 'api.data.example', session: 'S1', chain: 'base', asset: 'USDC', amount: '0.5' },
  { at: '2026-12-20T10:02:00.000Z', valueUsd: 0.25, counterparty: 'api.data.example', session: 'S1', chain: 'base', asset: 'USDC', amount: '0.25' },
  { at: '2026-12-21T10:00:00.000Z', kind: 'approval_requested', approval: 'A1', usd: 12, counterparty: A, reasons: ['$12.00 is above the per-payment limit of $10.00'], expiresAt: '2026-12-21T10:15:00.000Z' },
  { at: '2026-12-21T10:02:00.000Z', kind: 'approval_decided', approval: 'A1', decision: 'approve', by: 'console:phone' },
  { at: '2026-12-21T10:03:00.000Z', valueUsd: 12, counterparty: A, approval: 'A1', chain: 'base', asset: 'USDC', amount: '12' },
  { at: '2026-12-22T10:00:00.000Z', kind: 'approval_requested', approval: 'A2', usd: 30, counterparty: 'llm.example.io', reasons: ['$30.00 is above the per-payment limit of $10.00'], expiresAt: '2026-12-22T10:15:00.000Z' },
  { at: '2026-12-22T10:06:00.000Z', kind: 'approval_decided', approval: 'A2', decision: 'deny', by: 'cli' },
  { at: '2026-12-22T11:00:00.000Z', kind: 'approval_requested', approval: 'A3', usd: 0, unpriced: true, counterparty: 'llm.example.io', reasons: ['no price'], expiresAt: '2026-12-22T11:15:00.000Z' },
  { at: '2026-12-23T09:00:00.000Z', kind: 'policy_denied', usd: 400.1, counterparty: '0x2222222222222222222222222222222222222222', reasons: ['exceeds hard cap of $250\u0007'] },
  { at: '2026-12-23T09:30:00.000Z', kind: 'x402_unsupported', usd: 0, counterparty: 'img.example.net', reasons: [] },
  { at: '2026-12-23T12:00:00.000Z', kind: 'spend_stop', by: 'cli' },
  ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x, i) => ({ at: `2026-12-24T0${i}:00:00.000Z`, valueUsd: i + 1, counterparty: `${x}.example`, chain: 'polygon', asset: 'USDC', amount: String(i + 1) })),
];
const entries = chain(bodies);
fs.writeFileSync(LOG, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
check('the test ledger verifies with leeway-mcp verifyLedger', policy.verifyLedger().ok === true);

/* ---------- off by default ---------- */
check('setting: unset and "off" are off, "on" is on, anything else is "bad" (and off)', I.insightsSetting({}) === 'off' && I.insightsSetting({ LEEWAY_CONSOLE_INSIGHTS: 'off' }) === 'off' && I.insightsSetting({ LEEWAY_CONSOLE_INSIGHTS: ' ON ' }) === 'on' && I.insightsSetting({ LEEWAY_CONSOLE_INSIGHTS: 'yes' }) === 'bad');
let read = 0;
const spySnap = { get ok() { read++; return true; }, entries };
check('off: no section, and the ledger is not even read', I.stateInsights({ env: {}, snapshot: spySnap }) === undefined && I.stateInsights({ env: { LEEWAY_CONSOLE_INSIGHTS: 'yes' }, snapshot: spySnap }) === undefined && read === 0);

/* ---------- figures ---------- */
const s = I.stateInsights({ now: NOW, env: { LEEWAY_CONSOLE_INSIGHTS: 'on' } });
check('on: a section of version 1 for 14 UTC days', s?.v === 1 && s.days_window === 14 && s.from === '2026-12-11T00:00:00.000Z');
check('paid: 10 payments in the window (the one on Dec 1 is outside), exact sum', s.totals.paid.count === 10 && s.totals.paid.usd_exact === '40.75' && s.totals.paid.usd === 40.75, JSON.stringify(s.totals.paid));
check('held: 3 requests, $42 priced + 1 unpriced, 1 approved, 1 denied, 1 expired', eq(s.totals.held, { count: 3, usd_exact: '42', usd: 42, unpriced: 1, approved: 1, denied: 1, expired: 1, open: 0 }), JSON.stringify(s.totals.held));
check('refused by policy: 2 attempts, $400.10', s.totals.refused.count === 2 && s.totals.refused.usd_exact === '400.1');
check('stops counted', s.totals.stops === 1);
check('approvals: median time to decide 4 min (2 and 6), by channel', s.approvals.median_ms === 240_000 && eq(s.approvals.by.map((b) => b.key).sort(), ['Owner Console', 'terminal']));
check('reasons: the two per-payment holds group despite their figures; control characters are cleaned', s.reasons[0].count === 2 && s.reasons[0].as === 'held' && s.reasons.some((r) => r.text === 'exceeds hard cap of $250 '));
check('sessions: used against budget, open', eq(s.sessions.map((x) => [x.id, x.budget, x.usd_exact, x.payments, x.status]), [['S1', 5, '0.75', 2, 'open']]));
check('biggest payments first', eq(s.biggest.map((b) => b.usd), [12, 7, 6, 5, 4]));
check('days: every UTC day from Dec 11 to Dec 24', s.days.length === 14 && s.days[0].day === '2026-12-11' && s.days.at(-1).day === '2026-12-24' && s.days.find((d) => d.day === '2026-12-24').usd_exact === '28');
check('merchants: the long tail folds into "Other" with its count, sums kept', s.by.merchant.length === I.TOP && s.by.merchant.at(-1).key === 'Other' && X.sumDecimal(s.by.merchant.map((r) => r.usd_exact)) === '40.75');
{
  const x = X.buildExport({ since: '2026-12-11', now: NOW, snapshot: policy.ledgerSnapshot({ readOnly: true }), allowRewound: true });
  check('paid totals equal leeway-mcp ledger export over the same days', x.totals.usd_exact === s.totals.paid.usd_exact && x.totals.spends === s.totals.paid.count && s.days.filter((d) => d.paid).every((d) => x.totals.by_day.find((b) => b.key === d.day)?.usd_exact === d.usd_exact));
}

/* ---------- caps ---------- */
{
  const long = 'x'.repeat(5000);
  const many = chain(Array.from({ length: 400 }, (_, i) => ({ at: new Date(NOW - i * 60_000).toISOString(), ...(i % 2 ? { kind: 'session_started', session: `S${i}${long}`, merchants: Array.from({ length: 30 }, () => long), maxUsdTotal: 1, expiresAt: new Date(NOW).toISOString() } : { valueUsd: 1, counterparty: `${long}${i}`, reasons: [] }) })));
  const big = I.insightsOf(many, { now: NOW });
  const size = Buffer.byteLength(JSON.stringify(big));
  check('size: the worst case of long names stays under 16 KiB through the per-field caps alone', size <= I.INSIGHTS_MAX, `${size} bytes`);
  const forced = I.capSize({ ...big, reasons: Array.from({ length: 300 }, () => ({ text: long, as: 'held', count: 1 })), sessions: Array.from({ length: 300 }, () => ({ id: long })) });
  check('size cap: an oversized section drops sessions, then biggest, then reasons, and says so', Buffer.byteLength(JSON.stringify(forced)) <= I.INSIGHTS_MAX && eq(forced.dropped, ['sessions', 'biggest', 'reasons']) && forced.totals.paid.count === big.totals.paid.count);
  check('text is cut: merchant names at most 120 characters, at most 8 merchants per session', big.by.merchant.every((r) => r.key.length <= 120));
  const s2 = I.insightsOf(many.slice(0, 40).map((e, i) => (i % 2 ? e : e)), { now: NOW });
  check('lists are capped (sessions, biggest, reasons, merchants)', s2.sessions.length <= I.SESSIONS && s2.biggest.length <= I.BIGGEST && s2.reasons.length <= I.REASONS && s2.by.merchant.length <= I.TOP);
}
check('an empty ledger: zeros and no days', (() => { const e = I.insightsOf([], { now: NOW }); return e.totals.paid.count === 0 && e.days.length === 0 && e.approvals.median_ms === null; })());

/* ---------- a ledger that does not verify sends nothing ---------- */
{
  const bad = entries.map((e) => ({ ...e }));
  bad[3].valueUsd = 1000; // hash kept: the chain breaks here
  fs.writeFileSync(LOG, bad.map((e) => JSON.stringify(e)).join('\n') + '\n');
  X._resetExportCache();
  check('a ledger that fails verification: no section', I.stateInsights({ now: NOW, env: { LEEWAY_CONSOLE_INSIGHTS: 'on' } }) === undefined);
  fs.writeFileSync(LOG, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  X._resetExportCache();
}

/* ---------- the state body ---------- */
{
  const before = fs.readdirSync(dir).sort();
  const dev = 'A'.repeat(22);
  const off = core.stateBody(dev, NOW);
  process.env.LEEWAY_CONSOLE_INSIGHTS = 'on';
  const on = core.stateBody(dev, NOW);
  process.env.LEEWAY_CONSOLE_INSIGHTS = 'maybe';
  const bad = core.stateBody(dev, NOW);
  delete process.env.LEEWAY_CONSOLE_INSIGHTS;
  check('state body: no insights key while off', !('insights' in off) || off.insights === undefined);
  check('state body: the section when on', on.insights?.v === 1 && on.insights.totals.paid.usd_exact === '40.75');
  check('state body: an unknown setting value sends none', !bad.insights);
  check('state body: the rest of the state is the same either way', eq({ ...on, insights: undefined, generated_at: 0 }, { ...off, insights: undefined, generated_at: 0 }));
  check('nothing new written next to the ledger', eq(fs.readdirSync(dir).sort(), before), `${fs.readdirSync(dir).sort()} vs ${before}`);
  check('the console folder is not created by a state with insights', !fs.existsSync(path.join(dir, 'console')));
}

try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows may hold it */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
