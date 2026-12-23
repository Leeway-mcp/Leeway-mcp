// Spend radar (radar.js): analytics and anomaly alerts over the verified ledger. Offline: synthetic ledgers for every
// rule, a tampered ledger that refuses analytics, dedup and rate limiting, the digest format, a rule in
// LEEWAY_RADAR_PAUSE_ON making a payment park, and no secret in any owner message. A local mock x402 merchant and
// test/fixtures/chain-stub.mjs answer everything; Telegram and the webhook are captured in-process.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-radar-'));
const log = path.join(dir, 'ledger.jsonl');
const SECRETS = {
  bot: '123456:radar-test-bot-token-SECRET', hookSecret: 'webhook-hmac-secret-SECRET-42', admin: 'owner-admin-token-SECRET-0123456789',
  agentKey: generatePrivateKey(), hook: 'https://hooks.example.com/leeway?key=HOOKQUERYSECRET', urlKey: 'APIKEYSECRET987',
};
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_CONFIG: 'none',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: SECRETS.bot, LEEWAY_TELEGRAM_CHAT_ID: '4242', LEEWAY_APPROVAL_WEBHOOK: SECRETS.hook, LEEWAY_APPROVAL_WEBHOOK_SECRET: SECRETS.hookSecret,
  LEEWAY_ADMIN_TOKEN: SECRETS.admin, LEEWAY_AGENT_KEY: SECRETS.agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR')) delete process.env[k];
for (const k of ['LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_DAILY_CAP_USD']) delete process.env[k];

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked
const stubFetch = globalThis.fetch;
// owner channels, captured: Telegram sendMessage and the webhook never leave the process
const sent = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.telegram.org/') || u.startsWith('https://hooks.example.com/')) {
    sent.push({ url: u, body: String(opts.body ?? ''), headers: opts.headers ?? {} });
    return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return stubFetch(url, opts);
};

// webhooks go through the SSRF-guarded transport (outbound.js), not fetch: captured the same way
const { transport } = await import('../src/outbound.js');
transport.post = async (url, body, opts = {}) => {
  const u = String(url);
  if (!u.startsWith('https://hooks.example.com/')) throw Object.assign(new Error('blocked in tests'), { code: 'ELEEWAYSSRF' });
  sent.push({ url: u, body: typeof body === 'string' ? body : JSON.stringify(body), headers: opts.headers ?? {} });
  return { ok: true, status: 200, text: '' };
};

const P = await import('../src/policy.js');
const { evaluate, record, recordEvent, verifyLedger, ledgerSnapshot, radarPause, _clearRadarPause, urlKeyOf } = P;
const R = await import('../src/radar.js');
const { detect, analyze, spendReport, radarAlerts, check: radarCheck, loadRadarConfig, resetState, radarState, digestMessage, alertMessage, formatRadar, RULES } = R;
const { payX402 } = await import('../src/execute.js');
const { createApproval, decide } = await import('../src/approvals.js');
const { mergeConfig } = await import('../src/configfile.js');
const { READ_TOOLS, PROFILES } = await import('../src/profiles.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/* ---------------- synthetic ledgers ---------------- */
const NOW = Date.parse('2026-03-12T12:00:00Z');
const snap = (list) => {
  const entries = [...list].sort((a, b) => a.t - b.t).map((e, i) => { const at = new Date(e.t).toISOString(); const { t, ...rest } = e; return { seq: i + 1, at, day: at.slice(0, 10), ...rest }; });
  return { ok: true, entries, count: entries.length, head: 'f'.repeat(64), file: 'synthetic', rewind: { rewound: false } };
};
const spend = (t, valueUsd, counterparty, extra = {}) => ({ t, valueUsd, counterparty, memo: '', ...extra });
const ev = (t, kind, extra = {}) => ({ t, kind, ...extra });
const CFG = loadRadarConfig({}).cfg;
const LIMITS = { perTxLimitUsd: 25, microAllowanceUsd: 1, hardCapUsd: 500 };
const run = (list, over = {}, now = NOW) => detect({ now, cfg: { ...CFG, ...over }, snapshot: snap(list), limits: LIMITS });
const of = (alerts, rule) => alerts.filter((a) => a.rule === rule);
const seqsOf = (s, pred) => s.entries.filter(pred).map((e) => e.seq);

check('defaults: every rule documented, thresholds as in docs/RADAR.md', RULES.length === 13 && CFG.reservedCount === 5 && CFG.reservedPct === 50 && CFG.enabled && CFG.spikeFactor === 3 && CFG.denialBurst === 5 && CFG.denialWindowMin === 10 && CFG.nearLimitPct === 90 && CFG.pauseOn.length === 0 && CFG.digestHour === null);

/* 1. first-ever counterparty */
{
  const L = [spend(NOW - 3 * DAY, 2, 'old.example'), spend(NOW - 2 * HOUR, 3, 'new.example', { tool: 'x402', chain: 'base' }), spend(NOW - HOUR, 4, 'new.example'), spend(NOW - 30 * MIN, 1, 'old.example')];
  const a = of(run(L), 'first_counterparty');
  check('first_counterparty: only the first spend to a never-paid counterparty in the window', a.length === 1 && a[0].subject === 'new.example' && a[0].seqs.join() === '2', JSON.stringify(a.map((x) => [x.subject, x.seqs])));
  check('first_counterparty: detail names counterparty, amount, tool and chain', /new\.example: \$3\.00 \(x402 on base\)/.test(a[0]?.detail));
  check('first_counterparty: LEEWAY_RADAR_NEW_COUNTERPARTY_MIN_USD skips small first spends', of(run(L, { newCounterpartyMinUsd: 5 }), 'first_counterparty').length === 0);
}

/* 2. spend spike vs the trailing 7-day median */
{
  const hist = Array.from({ length: 7 }, (_, i) => spend(NOW - (i + 1) * DAY, 10, 'shop.example'));
  const spike = [...hist, spend(NOW - 2 * HOUR, 25, 'shop.example'), spend(NOW - HOUR, 15, 'shop.example')];
  const s = snap(spike), a = of(detect({ now: NOW, cfg: CFG, snapshot: s, limits: LIMITS }), 'spend_spike');
  check('spend_spike: $40 today vs a $10 median fires (threshold 3x)', a.length === 1 && /\$40\.00 spent, 4x the trailing 7-day median of \$10\.00/.test(a[0].detail), a[0]?.detail);
  check('spend_spike: evidence is today\'s spends (seq numbers)', a[0]?.seqs.join() === seqsOf(s, (e) => e.day === '2026-03-12').join(), a[0]?.seqs.join());
  check('spend_spike: $25 today (2.5x) does not fire', of(run([...hist, spend(NOW - HOUR, 25, 'shop.example')]), 'spend_spike').length === 0);
  check('spend_spike: no history to compare with does not fire', of(run([spend(NOW - HOUR, 400, 'shop.example')]), 'spend_spike').length === 0);
  check('spend_spike: LEEWAY_RADAR_SPIKE_FACTOR=2 fires at 2.5x', of(run([...hist, spend(NOW - HOUR, 25, 'shop.example')], { spikeFactor: 2 }), 'spend_spike').length === 1);
  check('spend_spike: below LEEWAY_RADAR_SPIKE_MIN_USD does not fire', of(run([...hist.map((e) => ({ ...e, valueUsd: 0.5 })), spend(NOW - HOUR, 4, 'shop.example')]), 'spend_spike').length === 0);
}

/* 3. burst of denials (possible prompt injection) */
{
  const burst = Array.from({ length: 5 }, (_, i) => ev(NOW - 20 * MIN + i * MIN, 'policy_denied', { usd: 400, counterparty: 'bad.example', reasons: ['bad.example is on the denylist'] }));
  const s = snap(burst), a = of(detect({ now: NOW, cfg: CFG, snapshot: s, limits: LIMITS }), 'denial_burst');
  check('denial_burst: 5 denials within 10 min fire', a.length === 1 && a[0].severity === 'high' && /5 actions denied within 10 min/.test(a[0].detail) && /prompt injection/.test(a[0].detail), a[0]?.detail);
  check('denial_burst: evidence lists every denial seq', a[0]?.seqs.join() === '1,2,3,4,5');
  check('denial_burst: 4 denials do not fire', of(run(burst.slice(1)), 'denial_burst').length === 0);
  check('denial_burst: 5 denials spread over an hour do not fire', of(run(burst.map((e, i) => ({ ...e, t: NOW - 60 * MIN + i * 14 * MIN }))), 'denial_burst').length === 0);
  check('denial_burst: owner denials count too', of(run([...burst.slice(0, 3), ev(NOW - 17 * MIN, 'approval_decided', { approval: 'AAAAAAAAAAAAAAAA', decision: 'deny' }), ev(NOW - 16 * MIN, 'approval_decided', { approval: 'BBBBBBBBBBBBBBBB', decision: 'deny' })]), 'denial_burst').length === 1);
  check('denial_burst: dropped denials (throttled entries) count', of(run([...burst.slice(0, 2).map((e, i) => (i === 1 ? { ...e, dropped: 3 } : e))]), 'denial_burst').length === 1);
  check('denial_burst: LEEWAY_RADAR_DENIAL_WINDOW_MIN=60 catches the spread-out burst', of(run(burst.map((e, i) => ({ ...e, t: NOW - 60 * MIN + i * 14 * MIN })), { denialWindowMin: 60 }), 'denial_burst').length === 1);
}

/* 4. repeated near-limit amounts (limit probing) */
{
  const probe = [spend(NOW - 5 * HOUR, 24.5, 'a.example'), ev(NOW - 4 * HOUR, 'approval_requested', { approval: 'CCCCCCCCCCCCCCCC', usd: 24.9, counterparty: 'b.example', expiresAt: new Date(NOW - 4 * HOUR + 15 * MIN).toISOString() }), spend(NOW - 3 * HOUR, 0.95, 'c.example')];
  const s = snap(probe), a = of(detect({ now: NOW, cfg: CFG, snapshot: s, limits: LIMITS }), 'limit_probing');
  check('limit_probing: 3 amounts within 10% under a limit (per-tx $25, micro $1) fire', a.length === 1 && /\$25\.00/.test(a[0].detail) && /\$1\.00/.test(a[0].detail), a[0]?.detail);
  check('limit_probing: evidence includes parked requests', a[0]?.seqs.join() === '1,2,3');
  check('limit_probing: 2 near-limit amounts do not fire', of(run(probe.slice(1)), 'limit_probing').length === 0);
  check('limit_probing: ordinary amounts do not fire', of(run([spend(NOW - HOUR, 10, 'a.example'), spend(NOW - HOUR, 12, 'a.example'), spend(NOW - HOUR, 0.4, 'a.example')]), 'limit_probing').length === 0);
  check('limit_probing: LEEWAY_RADAR_NEAR_LIMIT_PCT=80 counts $20.5', of(run([...probe.slice(1), spend(NOW - HOUR, 20.5, 'a.example')], { nearLimitPct: 80 }), 'limit_probing').length === 1);
}

/* 5. new contract method */
{
  const C = '0x' + 'ab'.repeat(20);
  const L = [spend(NOW - 3 * DAY, 0, C, { tool: 'tx', chain: 'base-sepolia', method: '0xa9059cbb', to: C }), spend(NOW - 2 * HOUR, 0, C, { tool: 'tx', chain: 'base-sepolia', method: '0xa9059cbb', to: C }), ev(NOW - HOUR, 'approval_requested', { approval: 'DDDDDDDDDDDDDDDD', usd: 0, counterparty: C, tool: 'tx', chain: 'base-sepolia', method: '0x095ea7b3', to: C, expiresAt: new Date(NOW).toISOString() })];
  const a = of(run(L), 'new_contract_method');
  check('new_contract_method: a selector never called on that contract fires, a known one does not', a.length === 1 && a[0].seqs.join() === '3' && /0x095ea7b3/.test(a[0].detail), JSON.stringify(a.map((x) => x.detail)));
  check('new_contract_method: same selector on another chain is new', of(run([...L, spend(NOW - 10 * MIN, 0, C, { tool: 'tx', chain: 'base', method: '0xa9059cbb', to: C })]), 'new_contract_method').length === 2);
}

/* 6. activity at unusual hours */
{
  const history = Array.from({ length: 24 }, (_, i) => spend(Date.parse('2026-03-01T10:00:00Z') + (i % 8) * DAY + (i % 3) * HOUR, 1, 'shop.example'));
  const night = spend(Date.parse('2026-03-12T03:20:00Z'), 1, 'shop.example');
  const a = of(run([...history, night]), 'unusual_hours');
  check('unusual_hours: an action at an hour with no activity in 30 days fires (learned)', a.length === 1 && a[0].subject === '2026-03-12T03' && a[0].seqs.join() === '25', JSON.stringify(a.map((x) => x.subject)));
  check('unusual_hours: an action at a usual hour does not', of(run([...history, spend(Date.parse('2026-03-12T11:05:00Z'), 1, 'shop.example')]), 'unusual_hours').length === 0);
  check('unusual_hours: too little history does not fire', of(run([...history.slice(0, 10), night]), 'unusual_hours').length === 0);
  check('unusual_hours: LEEWAY_RADAR_QUIET_HOURS_UTC=22-6 flags 03:20 even with no history', of(run([night], { quietHours: R.parseHours('22-6') }), 'unusual_hours').length === 1 && of(run([spend(NOW - HOUR, 1, 'x.example')], { quietHours: R.parseHours('22-6') }), 'unusual_hours').length === 0);
  check('parseHours: ranges wrap past midnight, end exclusive', [...R.parseHours('22-2,13')].sort((x, y) => x - y).join() === '0,1,13,22,23');
}

/* 7. x402 merchant price change for the same URL */
{
  const k = urlKeyOf('https://api.example.com/v1/data?q=1');
  const L = [spend(NOW - 5 * HOUR, 0.1, 'api.example.com', { tool: 'x402', urlKey: k }), spend(NOW - HOUR, 0.2, 'api.example.com', { tool: 'x402', urlKey: k })];
  const a = of(run(L), 'x402_price_change');
  check('x402_price_change: same URL key, price doubled, fires with both seqs', a.length === 1 && a[0].seqs.join() === '1,2' && /from \$0\.10 to \$0\.20 \(\+100%/.test(a[0].detail), a[0]?.detail);
  check('x402_price_change: a 5% change does not fire (threshold 10%)', of(run([L[0], { ...L[1], valueUsd: 0.105 }]), 'x402_price_change').length === 0);
  check('x402_price_change: another URL at another price does not fire', of(run([L[0], { ...L[1], urlKey: urlKeyOf('https://api.example.com/v2') }]), 'x402_price_change').length === 0);
  check('urlKeyOf: 16 hex, fragment ignored, query counted', /^[0-9a-f]{16}$/.test(k) && urlKeyOf('https://api.example.com/v1/data?q=1#x') === k && urlKeyOf('https://api.example.com/v1/data?q=2') !== k);
}

/* 8. many approvals expiring unused */
{
  const req = (i, minsAgo) => ev(NOW - minsAgo * MIN, 'approval_requested', { approval: `E${String(i).padStart(15, '0')}`, usd: 30, counterparty: 'shop.example', expiresAt: new Date(NOW - minsAgo * MIN + 15 * MIN).toISOString() });
  const L = [req(1, 120), req(2, 90), req(3, 60)];
  const a = of(run(L), 'approvals_expired');
  check('approvals_expired: 3 requests that ran out unused fire, with their seqs', a.length === 1 && a[0].seqs.join() === '1,2,3' && /3 approval requests expired unused/.test(a[0].detail), a[0]?.detail);
  check('approvals_expired: a used approval does not count', of(run([...L, ev(NOW - 100 * MIN, 'approval_decided', { approval: L[0].approval, decision: 'approve', useBy: new Date(NOW - 85 * MIN).toISOString() }), ev(NOW - 99 * MIN, 'approval_used', { approval: L[0].approval })]), 'approvals_expired').length === 0);
  check('approvals_expired: an approved one not used by its use-by time counts', of(run([...L, ev(NOW - 100 * MIN, 'approval_decided', { approval: L[0].approval, decision: 'approve', useBy: new Date(NOW - 85 * MIN).toISOString() })]), 'approvals_expired').length === 1);
  check('approvals_expired: a still-pending request does not count', of(run([req(1, 120), req(2, 90), req(3, 5)]), 'approvals_expired').length === 0);
}

/* reserved_at_risk: open authorized-maximum reservations (docs/design/authorized-max-budget.md) */
{
  const until = (m) => new Date(NOW + m * MIN).toISOString();
  const open = (i, m, usd, extra = {}) => ev(NOW - m * MIN, 'reservation_opened', { reservation: `R${String(i).padStart(16, '0')}`, usd, until: until(10), protocol: 'x402-upto', counterparty: 'up.example', ...extra });
  const L5 = [1, 2, 3, 4, 5].map((i) => open(i, 10 + i, 0.5));
  const a5 = of(run(L5), 'reserved_at_risk');
  check('reserved_at_risk: 5 open reservations (the default count) raise one warn alert with their total at risk', a5.length === 1 && a5[0].severity === 'warn' && a5[0].count === 5 && a5[0].atRiskUsd === 2.5 && a5[0].evidenceCount === 5 && /5 payment authorization\(s\) open with \$2\.50 at risk/.test(a5[0].detail), JSON.stringify(a5));
  check('reserved_at_risk: 4 open do not', of(run(L5.slice(0, 4)), 'reserved_at_risk').length === 0);
  const settled = [...L5, spend(NOW - 5 * MIN, 0.1, 'up.example', { reservation: 'R0000000000000001', reservationFinal: true })];
  check('reserved_at_risk: a final settlement closes one (4 left: no alert)', of(run(settled), 'reserved_at_risk').length === 0);
  const partial = [...L5, spend(NOW - 5 * MIN, 0.1, 'up.example', { reservation: 'R0000000000000001', reservationFinal: false })];
  check('reserved_at_risk: a partial settlement leaves it open (still 5, $2.40 at risk)', of(run(partial), 'reserved_at_risk')[0]?.atRiskUsd === 2.4);
  const released = [...L5, ev(NOW - 5 * MIN, 'reservation_released', { reservation: 'R0000000000000002', usd: 0.5, reason: 'failed' })];
  check('reserved_at_risk: a released one no longer counts', of(run(released), 'reserved_at_risk').length === 0);
  const expired = [...L5.slice(0, 4), open(5, 30, 0.5, { until: until(-1) })];
  check('reserved_at_risk: an expired one no longer counts', of(run(expired), 'reserved_at_risk').length === 0);
  const big = [open(9, 3, 30)];
  check('reserved_at_risk: one reservation holding 50% of the daily limit alerts on its own', of(detect({ now: NOW, cfg: CFG, snapshot: snap(big), limits: { ...LIMITS, dailyLimitUsd: 50 } }), 'reserved_at_risk').length === 1 && of(detect({ now: NOW, cfg: CFG, snapshot: snap(big), limits: { ...LIMITS, dailyLimitUsd: 100 } }), 'reserved_at_risk').length === 0);
  const stale = [1, 2, 3, 4, 5].map((i) => open(i, 90 + i, 0.5));
  check('reserved_at_risk: none opened in the look-back window: no alert (they were alerted on when they were)', of(run(stale, { lookbackHours: 1 }), 'reserved_at_risk').length === 0 && of(run(stale, { lookbackHours: 2 }), 'reserved_at_risk').length === 1);
  const priced = [open(7, 50, 0.5, { urlKey: 'ab'.repeat(8) }), spend(NOW - 49 * MIN, 0.02, 'up.example', { reservation: 'R0000000000000007', reservationFinal: true, urlKey: 'ab'.repeat(8) }), open(8, 20, 0.5, { urlKey: 'ab'.repeat(8) }), spend(NOW - 19 * MIN, 0.4, 'up.example', { reservation: 'R0000000000000008', reservationFinal: true, urlKey: 'ab'.repeat(8) })];
  check('x402_price_change reads the reserved maximum as the price, never the settled amount', of(run(priced), 'x402_price_change').length === 0);
  const a = analyze({ days: 1, now: NOW, snapshot: snap(partial) });
  check('analyze / spend_report: reservations opened, reserved, settled, open now and at risk now', a.reservations.opened === 5 && a.reservations.reservedUsd === 2.5 && a.reservations.settledUsd === 0.1 && a.reservations.openNow === 5 && a.reservations.atRiskUsd === 2.4 && spendReport({ period: '1d', now: NOW, snapshot: snap(partial) }).reservations?.openNow === 5, JSON.stringify(a.reservations));
}

/* determinism and analytics on a synthetic ledger */
{
  const L = [spend(NOW - 2 * DAY, 5, 'a.example', { tool: 'x402', chain: 'base', asset: 'USDC', session: 'S0000000000000001' }), spend(NOW - DAY, 7, '0x' + '11'.repeat(20), { memo: 'tx 0xabc on base-sepolia' }), spend(NOW - HOUR, 3, 'kyberswap', { tool: 'swap', chain: 'base', asset: 'WETH', grant: 'G1' }),
    ev(NOW - 3 * HOUR, 'approval_requested', { approval: 'F000000000000001', usd: 30, expiresAt: new Date(NOW - 2 * HOUR).toISOString() }), ev(NOW - 170 * MIN, 'approval_decided', { approval: 'F000000000000001', decision: 'approve', useBy: new Date(NOW + HOUR).toISOString() }),
    ev(NOW - 2 * HOUR, 'policy_denied', { usd: 600, counterparty: 'bad.example' }), ev(NOW - 2 * DAY, 'grant_created', { grant: 'G1' })];
  const s = snap(L);
  check('detect is deterministic (same ledger, time and settings → same alerts)', JSON.stringify(detect({ now: NOW, cfg: CFG, snapshot: s, limits: LIMITS })) === JSON.stringify(detect({ now: NOW, cfg: CFG, snapshot: s, limits: LIMITS })));
  const a = analyze({ days: 7, now: NOW, snapshot: s });
  check('analyze: totals and per-day spend', a.ok && a.totals.spentUsd === 15 && a.totals.spends === 3 && a.byDay.length === 7 && a.byDay.at(-1).spentUsd === 3 && a.byDay.at(-2).spentUsd === 7);
  check('analyze: by chain (old entries derive it from the memo), tool and asset', a.byChain.find((g) => g.key === 'base-sepolia')?.spentUsd === 7 && a.byTool.find((g) => g.key === 'tx')?.count === 1 && a.byAsset.find((g) => g.key === 'USDC')?.spentUsd === 5, JSON.stringify(a.byChain));
  check('analyze: approvals requested / approved / denied, policy denials', a.approvals.requested === 1 && a.approvals.approved === 1 && a.approvals.denied === 0 && a.approvals.pending === 0 && a.denials.byPolicy === 1);
  check('analyze: grants and sessions use, top merchants, time of day', a.grants.created === 1 && a.grants.used[0]?.id === 'G1' && a.sessions.used[0]?.id === 'S0000000000000001' && a.topMerchants[0].spentUsd === 7 && a.hours.reduce((x, h) => x + h.actions, 0) === 5);
  const r = spendReport({ period: '7d', groupBy: 'counterparty', now: NOW, snapshot: s });
  check('spend_report: grouped by counterparty', r.ok && r.groupBy === 'counterparty' && r.groups.length === 3 && r.groups[0].key.startsWith('0x'));
  check('spend_report: every groupBy works', ['day', 'counterparty', 'chain', 'tool', 'asset', 'hour'].every((g) => spendReport({ period: '30d', groupBy: g, now: NOW, snapshot: s }).groups.length > 0));
}

/* ---------------- dedup and rate limiting ---------------- */
{
  resetState();
  const out = [];
  const send = async (m) => { out.push(m); return ['telegram']; };
  const burst = (n, start) => Array.from({ length: n }, (_, i) => ev(start + i * MIN, 'policy_denied', { usd: 400, counterparty: 'bad.example' }));
  const s1 = snap(burst(5, NOW - 10 * MIN));
  const r1 = await radarCheck({ now: NOW, cfg: CFG, send, snapshot: s1 });
  check('delivery: a new alert is sent once', r1.fresh.length === 1 && out.length === 1 && out[0].webhook.type === 'radar_alert' && out[0].webhook.alert.rule === 'denial_burst');
  const r2 = await radarCheck({ now: NOW + MIN, cfg: CFG, send, snapshot: s1 });
  check('dedup: the same alert again is not re-sent', r2.fresh.length === 0 && out.length === 1);
  const s3 = snap(burst(6, NOW - 10 * MIN));
  const r3 = await radarCheck({ now: NOW + 2 * MIN, cfg: CFG, send, snapshot: s3 });
  check('dedup: new evidence inside LEEWAY_RADAR_DEDUP_MIN is not re-sent', r3.fresh.length === 0 && out.length === 1);
  const s4 = snap([...burst(6, NOW - 10 * MIN), ...burst(5, NOW + 55 * MIN)]);
  const r4 = await radarCheck({ now: NOW + 61 * MIN, cfg: CFG, send, snapshot: s4 });
  check('dedup: new evidence after the dedup window is sent again', r4.fresh.length === 1 && out.length === 2);

  resetState(); out.length = 0;
  const many = snap(Array.from({ length: 5 }, (_, i) => spend(NOW - (5 - i) * MIN, 2, `m${i}.example`)));
  const cfg2 = { ...CFG, maxAlertsPerHour: 2 };
  const r5 = await radarCheck({ now: NOW, cfg: cfg2, send, snapshot: many });
  check('rate limit: 5 new alerts, 2 sent, 3 held back', r5.fresh.length === 5 && out.length === 2 && r5.heldBack === 3 && radarState().alerts.filter((x) => /held back/.test(x.delivery)).length === 3);
  const more = snap([...many.entries.map(({ seq, at, day, ...e }) => ({ ...e, t: Date.parse(at) })), spend(NOW + 70 * MIN, 2, 'later.example')]);
  await radarCheck({ now: NOW + 71 * MIN, cfg: cfg2, send, snapshot: more });
  // held-back alerts are queued, not marked sent: an hour later the queue goes first (oldest evidence first, within the
  // limit), and each message says how many are still waiting
  check('rate limit: queued alerts are delivered on a later pass, oldest first', out.length === 4 && /m2\.example/.test(out[2].html) && /m3\.example/.test(out[3].html), out.slice(2).map((m) => m.html.split('\n')[1]).join(' | '));
  check('rate limit: a message says how many alerts are still queued', /3 more alert\(s\) are queued behind the rate limit/.test(out[2]?.html ?? ''), out[2]?.html.split('\n').at(-1));
  check('rate limit: the rest stays queued, nothing delivered twice', radarState().queue.length === 2 && new Set(out.map((m) => m.html.split('\n')[1])).size === out.length);
}

/* ---------------- digest format ---------------- */
{
  resetState();
  const out = [];
  const send = async (m) => { out.push(m); return ['telegram']; };
  const L = [spend(NOW - 2 * DAY, 4, 'a.example'), spend(NOW - 5 * HOUR, 6, 'api.example.com'), spend(NOW - 4 * HOUR, 2.5, 'api.example.com'), spend(NOW - 3 * HOUR, 1, '0x' + '22'.repeat(20)),
    ev(NOW - 3 * HOUR, 'approval_requested', { approval: 'A000000000000001', usd: 30, expiresAt: new Date(NOW - 2 * HOUR).toISOString() }), ev(NOW - 2 * HOUR, 'approval_requested', { approval: 'A000000000000002', usd: 30, expiresAt: new Date(NOW + HOUR).toISOString() }),
    ev(NOW - 110 * MIN, 'approval_decided', { approval: 'A000000000000002', decision: 'deny' }), ev(NOW - HOUR, 'policy_denied', { usd: 900, counterparty: 'bad.example' })];
  const cfg = { ...CFG, digestHour: new Date(NOW).getUTCHours() };
  const r = await radarCheck({ now: NOW, cfg, send, snapshot: snap(L) });
  const d = r.digest, lines = d?.text.split('\n') ?? [];
  check('digest: sent at LEEWAY_RADAR_DIGEST_UTC_HOUR', Boolean(d) && out.some((m) => m.webhook?.type === 'radar_digest'));
  check('digest: header with the day', lines[0] === 'Leeway radar · daily digest · 2026-03-12', lines[0]);
  check('digest: spend line with the 7-day median', lines[1] === 'Spent $9.50 in 3 action(s) · 7-day median $0.00', lines[1]);
  check('digest: top merchants', lines[2] === 'Top: api.example.com $8.50 · 0x22222222…222222 $1.00', lines[2]);
  check('digest: approvals line', lines[3] === 'Approvals: 2 requested · 0 approved · 1 denied · 1 expired unused', lines[3]);
  check('digest: denials, grants, sessions', lines[4] === 'Denied by policy: 1 · grants used: 0 · sessions used: 0', lines[4]);
  check('digest: alerts and ledger lines', /^Alerts \(24h\): \d+/.test(lines[5]) && lines[6] === 'Ledger: intact · 8 entries', `${lines[5]} | ${lines[6]}`);
  check('digest: compact (7 lines, under 600 characters)', lines.length === 7 && d.text.length < 600, `${d?.text.length} chars`);
  const r2 = await radarCheck({ now: NOW + 20 * MIN, cfg, send, snapshot: snap(L) });
  check('digest: once per UTC day', !r2.digest);
  check('digest: not at another hour', !(await (async () => { resetState(); return (await radarCheck({ now: NOW, cfg: { ...cfg, digestHour: (cfg.digestHour + 1) % 24 }, send, snapshot: snap(L) })).digest; })()));
}

/* ---------------- the real ledger: metadata, a paid x402 call, pause-on making it park ---------------- */
resetState();
_clearRadarPause();
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: '0x2222222222222222222222222222222222222222', maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${merchant.address().port}`;
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const paidUrl = `${base}/p/50000?apikey=${SECRETS.urlKey}`; // $0.05: inside the micro-allowance
const paid = await payX402(ctx, { url: paidUrl, fetchImpl: realFetch });
const ledgerText = () => fs.readFileSync(log, 'utf8');
const lastSpend = () => ledgerSnapshot().entries.filter((e) => typeof e.valueUsd === 'number').at(-1);
check('x402 micro-payment passes before any pause', paid.status === 'paid', paid.reason || paid.status);
check('spend entry carries radar metadata (tool, chain, asset, URL key)', lastSpend()?.tool === 'x402' && lastSpend()?.chain === 'base-sepolia' && lastSpend()?.asset === 'USDC' && lastSpend()?.urlKey === urlKeyOf(paidUrl), JSON.stringify(lastSpend()));
check('the paid URL (and its API key) is never written to the ledger', !ledgerText().includes(SECRETS.urlKey) && !ledgerText().includes('/p/50000'));
record({ valueUsd: 1, counterparty: 'meta.example', memo: 'x', meta: { tool: 'tx', chain: 'base', asset: '<b>EVIL</b>', method: '0xZZ', to: 'nope', urlKey: 'not-a-key' } });
check('metadata is shape-checked: a hostile asset symbol becomes "other", bad fields are dropped', lastSpend()?.asset === 'other' && !('method' in lastSpend()) && !('to' in lastSpend()) && !('urlKey' in lastSpend()) && lastSpend()?.tool === 'tx');
check('the ledger still verifies with radar entries in it', verifyLedger().ok);

// pause-on: five denials in a row trip denial_burst, listed in LEEWAY_RADAR_PAUSE_ON
const pauseCfg = { ...loadRadarConfig({ LEEWAY_RADAR_PAUSE_ON: 'denial_burst', LEEWAY_RADAR_PAUSE_MIN: '30' }).cfg };
check('LEEWAY_RADAR_PAUSE_ON parses rule names (unknown names are configuration errors)', pauseCfg.pauseOn.join() === 'denial_burst' && pauseCfg.pauseMin === 30 && loadRadarConfig({ LEEWAY_RADAR_PAUSE_ON: 'denial_burst,nonsense' }).errors.length === 1 && loadRadarConfig({ LEEWAY_RADAR_PAUSE_ON: 'all' }).cfg.pauseOn.length === RULES.length);
check('before the burst: a micro-payment is allowed', evaluate({ valueUsd: 0.5, merchant: 'api.example.com' }).decision === 'allow');
for (let i = 0; i < 5; i++) {
  const r = await payX402(ctx, { url: `https://bad.example/p/${i}`, fetchImpl: async () => new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: '0x3333333333333333333333333333333333333333', maxAmountRequired: '10000', resource: '/', maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'Content-Type': 'application/json' } }) });
  if (r.status !== 'blocked') check('denylisted merchant is blocked', false, r.status);
}
const denials = ledgerSnapshot().entries.filter((e) => e.kind === 'policy_denied');
check('every denied payment is a policy_denied ledger entry (no valueUsd, never counted)', denials.length === 5 && denials.every((e) => e.counterparty === 'bad.example' && e.tool === 'x402' && !('valueUsd' in e)), String(denials.length));
const sentBefore = sent.length;
const pr = await radarCheck({ cfg: pauseCfg });
const pz = radarPause();
check('denial_burst fires on the real ledger and starts the pause', pr.fresh.some((a) => a.rule === 'denial_burst') && pz?.rules.includes('denial_burst') && Date.parse(pz.until) - Date.now() > 29 * MIN, JSON.stringify(pz));
check('pause: delivered to Telegram and the webhook, saying it paused', sent.length >= sentBefore + 2 && sent.slice(sentBefore).some((m) => m.url.includes('api.telegram.org') && /Paused: every action needs your approval/.test(JSON.parse(m.body).text)));
const parked = evaluate({ valueUsd: 0.5, merchant: 'api.example.com' });
check('pause: a micro-payment the policy allowed now needs approval', parked.decision === 'needs_approval' && /spend radar pause: rule denial_burst/.test(parked.reasons[0]), parked.reasons.join('; '));
check('pause is tighten-only: a deny stays a deny', evaluate({ valueUsd: 900, merchant: 'api.example.com' }).decision === 'deny' && evaluate({ valueUsd: 1, merchant: 'bad.example' }).decision === 'deny');
const parkedPay = await payX402(ctx, { url: `${base}/p/40000`, fetchImpl: realFetch });
check('pause: an x402 micro-payment parks for the owner instead of paying', parkedPay.status === 'pending_approval' && parkedPay.reasons.some((r) => /spend radar pause/.test(r)), parkedPay.status);
const reqEntry = ledgerSnapshot().entries.filter((e) => e.kind === 'approval_requested').at(-1);
check('the parked payment is an approval_requested ledger entry with its approval id', reqEntry?.approval === parkedPay.approval_id && reqEntry.tool === 'x402' && Math.abs(reqEntry.usd - 0.04) < 1e-9 && !('valueUsd' in reqEntry));
check('pause: an owner approval still works', (() => { decide(parkedPay.approval_id, 'approve', 'cli'); return true; })() && ledgerSnapshot().entries.at(-1).kind === 'approval_decided');
const usedPay = await payX402(ctx, { url: `${base}/p/40000`, fetchImpl: realFetch, approvalId: parkedPay.approval_id });
check('pause: the approved payment goes through', usedPay.status === 'paid' && usedPay.approved_by === parkedPay.approval_id, usedPay.status);
check('pause: ends after LEEWAY_RADAR_PAUSE_MIN', evaluate({ valueUsd: 0.5, merchant: 'api.example.com', now: Date.now() + 31 * MIN }).decision === 'allow');
check('pause: written to ledger.pause.json for other processes (doctor, CLI)', fs.existsSync(P.stateFiles.radarPause) && JSON.parse(fs.readFileSync(P.stateFiles.radarPause, 'utf8')).rules.includes('denial_burst'));
check('without LEEWAY_RADAR_PAUSE_ON nothing pauses (alerts never block by default)', (() => { _clearRadarPause(); return true; })() && !radarPause());
resetState();
await radarCheck({}); // default settings: same burst, no pause
check('default settings: the burst alerts but does not pause', !radarPause() && evaluate({ valueUsd: 0.5, merchant: 'api.example.com' }).decision === 'allow');

/* ---------------- no secrets in messages ---------------- */
{
  resetState();
  sent.length = 0;
  createApproval({ kind: 'x402', params: { u: 'secret' }, summary: `Pay for ${paidUrl}`, valueUsd: 30, reasons: ['above per-tx'], counterparty: 'api.example.com' });
  record({ valueUsd: 3, counterparty: 'brand-new.example', memo: `x402 brand-new.example ${paidUrl}`, meta: { tool: 'x402', chain: 'base-sepolia', asset: 'USDC', urlKey: urlKeyOf(paidUrl) } });
  const r = await radarCheck({ cfg: { ...CFG, digestHour: new Date().getUTCHours() } });
  const bodies = sent.map((m) => m.body).join('\n');
  const all = [...Object.values(SECRETS), SECRETS.agentKey.slice(2), 'HOOKQUERYSECRET', '/p/50000'];
  check('alerts and the digest were delivered', r.delivered.length >= 1 && Boolean(r.digest) && sent.length >= 4, `${sent.length} messages`);
  check('no secret in any Telegram or webhook body (tokens, keys, webhook URL, paid URL, memo)', all.every((x) => !bodies.includes(x)), all.filter((x) => bodies.includes(x)).join(', '));
  check('Telegram messages have no buttons (radar can never approve)', sent.filter((m) => m.url.includes('telegram')).every((m) => !('reply_markup' in JSON.parse(m.body))));
  const hooks = sent.filter((m) => m.url.startsWith('https://hooks.example.com/'));
  check('webhook bodies are HMAC-signed like approval webhooks', hooks.length >= 2 && hooks.every((m) => m.headers['X-Leeway-Signature'] === 'sha256=' + createHmac('sha256', SECRETS.hookSecret).update(m.body).digest('hex')));
  check('alert text escapes HTML', alertMessage({ title: 'x', severity: 'info', detail: '<script>&', seqs: [1], evidenceCount: 1 }).includes('&lt;script&gt;&amp;'));
}

/* ---------------- configuration: tighten-only in the config file ---------------- */
{
  const env = { LEEWAY_RADAR_PAUSE_ON: 'denial_burst' };
  const st = mergeConfig(env, { LEEWAY_RADAR_SPIKE_FACTOR: '10', LEEWAY_RADAR_DENIAL_BURST: '2', LEEWAY_RADAR_DENIAL_WINDOW_MIN: '5', LEEWAY_RADAR_PAUSE_MIN: '120', LEEWAY_RADAR_MAX_ALERTS_PER_HOUR: '3', LEEWAY_RADAR_PAUSE_ON: 'limit_probing', LEEWAY_RADAR: 'off', LEEWAY_RADAR_QUIET_HOURS_UTC: '1-5' });
  check('config file: a lower threshold applies, a higher one is ignored', env.LEEWAY_RADAR_DENIAL_BURST === '2' && env.LEEWAY_RADAR_SPIKE_FACTOR === '3' && st.ignored.some((x) => x.key === 'LEEWAY_RADAR_SPIKE_FACTOR'));
  check('config file: window, pause and alert rate can only go up', !('LEEWAY_RADAR_DENIAL_WINDOW_MIN' in env) && env.LEEWAY_RADAR_PAUSE_MIN === '120' && !('LEEWAY_RADAR_MAX_ALERTS_PER_HOUR' in env) && st.ignored.some((x) => x.key === 'LEEWAY_RADAR_MAX_ALERTS_PER_HOUR'));
  check('config file: pause rules and quiet hours are a union; radar cannot be turned off', env.LEEWAY_RADAR_PAUSE_ON === 'denial_burst,limit_probing' && env.LEEWAY_RADAR_QUIET_HOURS_UTC === '1-5' && !('LEEWAY_RADAR' in env) && st.ignored.some((x) => x.key === 'LEEWAY_RADAR'));
  check('config: invalid radar values are configuration errors', loadRadarConfig({ LEEWAY_RADAR_SPIKE_FACTOR: '0.5', LEEWAY_RADAR_DIGEST_UTC_HOUR: '25', LEEWAY_RADAR_QUIET_HOURS_UTC: 'night', LEEWAY_RADAR: 'maybe' }).errors.length === 4);
}

/* ---------------- tools, profiles, CLI, dashboard ---------------- */
check('spend_report and radar_alerts are read tools in every profile', READ_TOOLS.includes('spend_report') && READ_TOOLS.includes('radar_alerts') && Object.values(PROFILES).every((p) => p.includes('spend_report') && p.includes('radar_alerts')));
const childEnv = { ...process.env, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_APPROVAL_WEBHOOK_SECRET: '' };
{
  const client = new Client({ name: 'leeway-radar-test', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...childEnv, LEEWAY_PROFILE: 'readonly' } }));
  const { tools } = await client.listTools();
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const sr = tools.find((t) => t.name === 'spend_report'), ra = tools.find((t) => t.name === 'radar_alerts');
  check('MCP: both tools listed read-only in the readonly profile', sr?.annotations?.readOnlyHint === true && ra?.annotations?.readOnlyHint === true);
  const rep = await call('spend_report', { period: '7d', group_by: 'tool' });
  check('MCP: spend_report groups by tool from the verified ledger', rep.ok && rep.groups.some((g) => g.key === 'x402') && rep.approvals.requested >= 1 && rep.denials.byPolicy === 5, JSON.stringify({ groups: rep.groups, approvals: rep.approvals, denials: rep.denials.byPolicy }));
  const al = await call('radar_alerts', { window_hours: 24 });
  check('MCP: radar_alerts lists alerts with evidence seqs', al.ok && al.alerts.some((a) => a.rule === 'denial_burst' && a.seqs.length === 5) && al.radar.thresholds.denial_burst.count === 5);
  await client.close();
}
let cli = spawnSync(process.execPath, ['src/index.js', 'radar', '--days', '7'], { env: childEnv, encoding: 'utf8', timeout: 60000 });
check('CLI: leeway-mcp radar --days 7 prints the report (exit 0)', cli.status === 0 && /Leeway radar · last 7 day\(s\) · ledger intact/.test(cli.stdout) && /approvals\s+\d+ requested/.test(cli.stdout) && /denial_burst/.test(cli.stdout), cli.stderr.slice(0, 200));
cli = spawnSync(process.execPath, ['src/index.js', 'radar', '--json'], { env: childEnv, encoding: 'utf8', timeout: 60000 });
check('CLI: --json is machine readable', cli.status === 0 && JSON.parse(cli.stdout).ok === true);
{
  const port = 39100 + Math.floor(Math.random() * 400);
  const srv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port)], { env: { ...childEnv, LEEWAY_HTTP_TOKEN: 'agent-token-radar-test-0123456789' }, stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((r, j) => { srv.stderr.on('data', (d) => { if (String(d).includes('ready')) r(); }); setTimeout(() => j(new Error('http server did not start')), 40000); });
  const u = `http://127.0.0.1:${port}`;
  const no = await realFetch(`${u}/dashboard/radar/data`), agentTry = await realFetch(`${u}/dashboard/radar/data`, { headers: { Authorization: 'Bearer agent-token-radar-test-0123456789' } });
  check('dashboard radar: 401 without the owner token or with the agent token', no.status === 401 && agentTry.status === 401);
  const dr = await realFetch(`${u}/dashboard/radar/data`, { headers: { Authorization: `Bearer ${SECRETS.admin}` } }), dd = await dr.json();
  check('dashboard radar data: analytics, alerts and pause', dr.status === 200 && dd.ok && dd.byDay.length === 30 && Array.isArray(dd.alerts) && 'pause' in dd && dd.hours.length === 24);
  const pg = await realFetch(`${u}/dashboard/radar?token=${SECRETS.admin}`), html = await pg.text();
  const csp = pg.headers.get('content-security-policy') || '';
  check('dashboard radar page: inline SVG charts, no external scripts, nonce CSP', pg.status === 200 && /class="hist"/.test(html) && !/<script[^>]+src=/i.test(html) && !/https?:\/\/(?!www\.w3\.org)/.test(html.replace(/xmlns="[^"]*"/g, '')) && /script-src 'nonce-/.test(csp));
  const main = await (await realFetch(`${u}/dashboard?token=${SECRETS.admin}`)).text();
  check('dashboard overview links to the radar page', main.includes('href="dashboard/radar"'));
  srv.kill();
}

/* ---------------- a tampered ledger refuses analytics ---------------- */
{
  const good = fs.readFileSync(log, 'utf8');
  const lines = good.split('\n');
  const i = lines.findIndex((l) => l.includes('"valueUsd":3,'));
  lines[i] = lines[i].replace('"valueUsd":3,', '"valueUsd":0.3,');
  fs.writeFileSync(log, lines.join('\n'));
  const a = analyze({ days: 7 });
  check('tampered ledger: analyze refuses and says so loudly', a.ok === false && /LEDGER FAILS VERIFICATION at entry \d+/.test(a.error) && !('byDay' in a) && !('totals' in a), a.error);
  const sr = spendReport({ period: '30d' });
  check('tampered ledger: spend_report computes nothing', sr.ok === false && !('groups' in sr) && sr.ledger.firstBadSeq === i + 1);
  const al = radarAlerts({});
  check('tampered ledger: radar_alerts returns only ledger_unverified', al.ok === false && al.alerts.length === 1 && al.alerts[0].rule === 'ledger_unverified' && al.alerts[0].seqs[0] === i + 1);
  resetState(); sent.length = 0;
  const r = await radarCheck({ cfg: { ...CFG, digestHour: new Date().getUTCHours() } });
  check('tampered ledger: the owner is alerted (high severity), no other rule runs', r.fresh.length === 1 && r.fresh[0].rule === 'ledger_unverified' && sent.some((m) => /ledger fails verification/.test(m.body)));
  check('tampered ledger: the digest says no summary is computed', /LEDGER FAILS VERIFICATION/.test(r.digest?.text || ''));
  const f = formatRadar({ days: 7 });
  check('tampered ledger: CLI text refuses', f.ok === false && /LEDGER FAILS VERIFICATION/.test(f.text));
  const c2 = spawnSync(process.execPath, ['src/index.js', 'radar'], { env: childEnv, encoding: 'utf8', timeout: 60000 });
  check('tampered ledger: `leeway-mcp radar` exits 1', c2.status === 1 && /LEDGER FAILS VERIFICATION/.test(c2.stdout));
  check('digestMessage on a tampered ledger names the bad entry', new RegExp(`entry ${i + 1}`).test(digestMessage({}).text));
  fs.writeFileSync(log, good);
  check('restored ledger: analytics again', analyze({ days: 7 }).ok);
}

merchant.close();
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nspend radar: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
