// Spend radar: analytics and anomaly alerts over the hash-chained ledger, so the owner sees what the agent did and
// hears about it when something looks off, even when every action was technically within limits.
//
//   - Analytics (spend_report, the CLI `leeway-mcp radar`, the /dashboard/radar page) are computed only from a ledger
//     whose hash chain verifies, read once as one snapshot (policy.js ledgerSnapshot). A ledger that fails
//     verification is reported loudly and nothing is computed from it.
//   - Anomaly rules are deterministic and explainable, no ML: each alert names its rule, the threshold it crossed and
//     the ledger seq numbers of its evidence. Thresholds come from LEEWAY_RADAR_* settings; an untrusted config file
//     can only make them stricter (configfile.js).
//   - Delivery: the owner's Telegram chat and the approval webhook (notify.js), deduplicated, highest severity first,
//     rate-limited except for ledger_unverified, denial_burst and spend_spike (held-back alerts are queued), plus an
//     optional daily digest (LEEWAY_RADAR_DIGEST_UTC_HOUR). Alerts never block anything by default. Rules listed in
//     LEEWAY_RADAR_PAUSE_ON switch every `allow` to `needs_approval` for LEEWAY_RADAR_PAUSE_MIN minutes (policy.js
//     setRadarPause): tighten-only.
// Messages carry only ledger fields that were checked when written (counterparty, amounts, chain, tool, asset symbol,
// 4-byte method selector, a 16-hex URL key, seq numbers): never a URL, a memo, a reason text, a key or a token.
import fs from 'node:fs';
import path from 'node:path';
import { ledgerSnapshot, ledgerLive, firstAbove, policy, setRadarPause, radarPause, onLedgerAppend, onLedgerReverifyFailed, stateFiles } from './policy.js';
import { configErrors } from './config.js';
import { CHAINS } from './data.js';
import { notifyOwner, ownerChannels } from './notify.js';
import { ownerTrustNow } from './probation.js';

const HOUR = 3600_000, DAY = 24 * HOUR;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const short = (a) => { a = String(a || ''); return a.length > 24 ? `${a.slice(0, 10)}…${a.slice(-6)}` : a; };

/* ---------------- configuration ---------------- */

/** Rule names, as used in LEEWAY_RADAR_PAUSE_ON, alerts and docs/RADAR.md. */
export const RULES = ['first_counterparty', 'spend_spike', 'denial_burst', 'limit_probing', 'new_contract_method', 'unusual_hours', 'x402_price_change', 'approvals_expired', 'ledger_unverified', 'link_guessing', 'sanctioned_address', 're_signed_nonce', 'reserved_at_risk'];
// link_guessing: wrong passphrases or codes on decision links (ledger link_auth_failed), LINK_GUESS_COUNT within an hour
const LINK_GUESS_COUNT = 5, LINK_GUESS_WINDOW_MS = 60 * 60_000;
// [env name, default, min, max, minExclusive]. Direction of "stricter" is in configfile.js (RADAR_LOWER / RADAR_HIGHER).
const NUMS = {
  newCounterpartyMinUsd: ['LEEWAY_RADAR_NEW_COUNTERPARTY_MIN_USD', 0, 0, 1e9],
  spikeFactor: ['LEEWAY_RADAR_SPIKE_FACTOR', 3, 1, 1000],
  spikeMinUsd: ['LEEWAY_RADAR_SPIKE_MIN_USD', 5, 0, 1e9],
  denialBurst: ['LEEWAY_RADAR_DENIAL_BURST', 5, 1, 10000],
  denialWindowMin: ['LEEWAY_RADAR_DENIAL_WINDOW_MIN', 10, 1, 1440],
  nearLimitPct: ['LEEWAY_RADAR_NEAR_LIMIT_PCT', 90, 1, 100],
  nearLimitCount: ['LEEWAY_RADAR_NEAR_LIMIT_COUNT', 3, 1, 10000],
  newMethodMinUsd: ['LEEWAY_RADAR_NEW_METHOD_MIN_USD', 0, 0, 1e9],
  unusualHourMinHistory: ['LEEWAY_RADAR_UNUSUAL_HOUR_MIN_HISTORY', 20, 1, 1e6],
  priceChangePct: ['LEEWAY_RADAR_PRICE_CHANGE_PCT', 10, 0, 1e6, true],
  expiredApprovals: ['LEEWAY_RADAR_EXPIRED_APPROVALS', 3, 1, 10000],
  lookbackHours: ['LEEWAY_RADAR_LOOKBACK_HOURS', 24, 1, 168],
  dedupMin: ['LEEWAY_RADAR_DEDUP_MIN', 60, 1, 10080],
  maxAlertsPerHour: ['LEEWAY_RADAR_MAX_ALERTS_PER_HOUR', 10, 1, 120],
  pauseMin: ['LEEWAY_RADAR_PAUSE_MIN', 60, 1, 1440],
  // reserved_at_risk: open authorized-maximum reservations (x402 upto, MPP), by share of the daily limit or by count
  reservedPct: ['LEEWAY_RADAR_RESERVED_PCT', 50, 1, 100],
  reservedCount: ['LEEWAY_RADAR_RESERVED_COUNT', 5, 1, 10000],
};
const NUM_RE = /^[+]?(\d+(\.\d*)?|\.\d+)$/;
const isSet = (env, k) => env[k] != null && String(env[k]).trim() !== '';

/** "22-6,13" -> Set {22,23,0,...,5,13} (UTC hours; a range wraps past midnight, its end is exclusive). */
export function parseHours(v) {
  const out = new Set();
  for (const part of String(v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part);
    if (!m || Number(m[1]) > 23 || (m[2] != null && Number(m[2]) > 24)) throw new Error(`"${part}" is not an hour (0-23) or a range like 22-6`);
    const a = Number(m[1]), b = m[2] == null ? (a + 1) % 24 : Number(m[2]) % 24;
    if (m[2] != null && a === b) { for (let h = 0; h < 24; h++) out.add(h); continue; }
    for (let h = a; h !== b; h = (h + 1) % 24) out.add(h);
  }
  return out;
}

/**
 * Radar settings from `env`. Never throws: an invalid value is an error (the server refuses to start) and the rule
 * keeps its default.
 * @returns {{cfg: object, errors: string[]}}
 */
export function loadRadarConfig(env = process.env) {
  const errors = [], cfg = {};
  for (const [k, [name, def, min, max, excl]] of Object.entries(NUMS)) {
    cfg[k] = def;
    if (!isSet(env, name)) continue;
    const s = String(env[name]).trim(), n = NUM_RE.test(s) ? Number(s) : NaN;
    if (!Number.isFinite(n) || (excl ? !(n > min) : n < min) || n > max) errors.push(`${name}="${env[name]}" is invalid: expected a number ${excl ? 'above' : 'from'} ${min} up to ${max}`);
    else cfg[k] = n;
  }
  const onoff = String(env.LEEWAY_RADAR ?? '').trim().toLowerCase();
  if (['', 'on', 'true', '1', 'yes'].includes(onoff)) cfg.enabled = true;
  else if (['off', 'false', '0', 'no'].includes(onoff)) cfg.enabled = false;
  else { errors.push(`LEEWAY_RADAR="${env.LEEWAY_RADAR}" is invalid: expected on or off`); cfg.enabled = true; }
  cfg.digestHour = null;
  if (isSet(env, 'LEEWAY_RADAR_DIGEST_UTC_HOUR')) {
    const s = String(env.LEEWAY_RADAR_DIGEST_UTC_HOUR).trim();
    if (/^\d{1,2}$/.test(s) && Number(s) <= 23) cfg.digestHour = Number(s);
    else errors.push(`LEEWAY_RADAR_DIGEST_UTC_HOUR="${env.LEEWAY_RADAR_DIGEST_UTC_HOUR}" is invalid: expected an hour from 0 to 23 (UTC)`);
  }
  cfg.quietHours = new Set();
  try { cfg.quietHours = parseHours(env.LEEWAY_RADAR_QUIET_HOURS_UTC); } catch (e) { errors.push(`LEEWAY_RADAR_QUIET_HOURS_UTC is invalid: ${e.message}`); }
  cfg.pauseOn = [];
  for (const r of String(env.LEEWAY_RADAR_PAUSE_ON ?? '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (r === 'all') { cfg.pauseOn = [...RULES]; continue; }
    if (!RULES.includes(r)) errors.push(`LEEWAY_RADAR_PAUSE_ON has an unknown rule "${r}" (valid: ${RULES.join(', ')}, or all)`);
    else if (!cfg.pauseOn.includes(r)) cfg.pauseOn.push(r);
  }
  return { cfg, errors };
}
const loaded = loadRadarConfig();
configErrors.push(...loaded.errors);
/** The settings of this process (read once at start, after the config file was applied). */
export const radarConfig = loaded.cfg;

/* ---------------- reading the ledger ---------------- */

// a spend: a plain entry with valueUsd, or a spend an intent mandate covered (kind mandate_used, counted like any other)
const isSpend = (e) => typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');
const amountOf = (e) => (isSpend(e) ? e.valueUsd : typeof e.usd === 'number' ? e.usd : null);
const toolOf = (e) => e.tool || (/^tx\b/.test(e.memo || '') ? 'tx' : /^swap\b/.test(e.memo || '') ? 'swap' : /^x402\b/.test(e.memo || '') ? 'x402' : 'unknown');
const chainOf = (e) => {
  if (e.chain) return e.chain;
  const m = / on ([a-z0-9-]+)/.exec(e.memo || '');
  return m && CHAINS[m[1]] ? m[1] : 'unknown';
};
const assetOf = (e) => e.asset || (toolOf(e) === 'x402' ? 'USDC' : 'unknown');
const timeOf = (e) => Date.parse(e.at);
// actions the agent started (not owner decisions or bookkeeping): a spend, a parked request, a refused one
const isAction = (e) => isSpend(e) || e.kind === 'approval_requested' || e.kind === 'policy_denied';
// how many events a radar entry stands for: itself plus the events the per-hour cap counted but did not write
// (policy.js recordEvent); an aggregate entry stands only for those
const eventCount = (e) => (e.aggregate ? 0 : 1) + (Number.isInteger(e.dropped) && e.dropped > 0 ? e.dropped : 0);
// authorized-maximum reservations (policy.js openReservation): opened, released, and the spends that settle them
const isReservationEntry = (e) => e.kind === 'reservation_opened' || e.kind === 'reservation_released' || (isSpend(e) && typeof e.reservation === 'string');
// a price the agent agreed to for a paid URL: an action's amount, or a reservation's maximum (its settlement, which may be
// less, says nothing about the price: an upto merchant settles what was used)
const pricePoint = (e) => (e.kind === 'reservation_opened' || (isAction(e) && !(isSpend(e) && typeof e.reservation === 'string')));
// No reservation lives longer than a day (policy.js appendReservation): one opened before this window is closed by `t`
const RESERVATION_WINDOW_MS = 25 * HOUR;
/** The reservations open at `t` from reservation entries in ledger order: [{e (the opened entry), atRiskUsd}]. */
function openReservationsAt(list, t) {
  const m = new Map();
  for (const e of list) {
    if (timeOf(e) > t) continue;
    if (e.kind === 'reservation_opened') { if (!m.has(e.reservation) && typeof e.usd === 'number') m.set(e.reservation, { e, usd: e.usd, settled: 0, until: Date.parse(e.until), closed: false }); continue; }
    const r = m.get(e.reservation);
    if (!r) continue;
    if (e.kind === 'reservation_released') r.closed = true;
    else { r.settled += e.valueUsd; if (e.reservationFinal === true) r.closed = true; }
  }
  return [...m.values()].filter((r) => !r.closed && r.until > t && r.usd - r.settled > 0).map((r) => ({ e: r.e, atRiskUsd: r.usd - r.settled }));
}
/** reserved_at_risk at `t`: at least LEEWAY_RADAR_RESERVED_COUNT open, or LEEWAY_RADAR_RESERVED_PCT of the daily limit held. */
function reservedAtRisk(list, t, recent, cfg, limits) {
  const open = openReservationsAt(list, t);
  if (!open.length || !open.some((r) => recent(r.e))) return null;
  const atRisk = round2(open.reduce((a, r) => a + r.atRiskUsd, 0));
  const share = limits.dailyLimitUsd > 0 ? (atRisk / limits.dailyLimitUsd) * 100 : 0;
  if (open.length < cfg.reservedCount && !(limits.dailyLimitUsd > 0 && share >= cfg.reservedPct)) return null;
  return A.reservedAtRisk(open, atRisk, share, cfg, limits);
}

function brokenLedger(snap) {
  return {
    ok: false,
    error: `LEDGER FAILS VERIFICATION at entry ${snap.firstBadSeq} (${snap.error}): no analytics are computed from it. Restore ${snap.file} from a backup; never edit it by hand.`,
    ledger: { ok: false, entries: snap.count, firstBadSeq: snap.firstBadSeq, reason: snap.error, file: snap.file },
  };
}
const ledgerInfo = (snap) => ({ ok: true, entries: snap.count, head: snap.head.slice(0, 12), file: snap.file, ...(snap.rewind?.rewound && { warning: `the ledger went backwards: ${snap.rewind.detail}` }) });

/* ---------------- analytics ---------------- */

const GROUPS = ['day', 'counterparty', 'chain', 'tool', 'asset', 'hour'];
function groupBy(spends, keyFn) {
  const m = new Map();
  for (const e of spends) {
    const k = keyFn(e) || 'unknown';
    const g = m.get(k) ?? { key: k, spentUsd: 0, count: 0 };
    g.spentUsd += e.valueUsd; g.count++;
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ ...g, spentUsd: round2(g.spentUsd) })).sort((a, b) => b.spentUsd - a.spentUsd || b.count - a.count || String(a.key).localeCompare(String(b.key)));
}

// approvals requested in [from, now] and what became of them, matched by id across the whole ledger
function approvalStats(all, from, now) {
  const decided = new Map(), used = new Set();
  for (const e of all) {
    if (e.kind === 'approval_decided' && e.approval) decided.set(e.approval, e);
    // an approval settled unused (approval_voided, 1.11) was not left to expire: never counted as expired unused
    if ((e.kind === 'approval_used' || e.kind === 'approval_voided') && e.approval) used.add(String(e.approval).toUpperCase());
  }
  const inP = (e) => { const t = timeOf(e); return t > from && t <= now; };
  const reqs = all.filter((e) => e.kind === 'approval_requested' && e.approval && inP(e));
  const expiredUnused = [];
  let pending = 0;
  for (const r of reqs) {
    const d = decided.get(r.approval);
    const isUsed = used.has(r.approval);
    if (isUsed || d?.decision === 'deny') continue;
    const deadline = d?.decision === 'approve' ? d.useBy : r.expiresAt;
    if (deadline && Date.parse(deadline) <= now) expiredUnused.push(r); else if (!d) pending++;
  }
  return {
    requested: reqs.length,
    approved: all.filter((e) => e.kind === 'approval_decided' && e.decision === 'approve' && inP(e)).length,
    denied: all.filter((e) => e.kind === 'approval_decided' && e.decision === 'deny' && inP(e)).length,
    used: all.filter((e) => e.kind === 'approval_used' && inP(e)).length,
    expiredUnused: expiredUnused.length,
    pending,
    expiredUnusedEntries: expiredUnused,
  };
}

function reservationStats(all, period, t) {
  const opened = period.filter((e) => e.kind === 'reservation_opened');
  const released = period.filter((e) => e.kind === 'reservation_released');
  const settles = period.filter((e) => isSpend(e) && typeof e.reservation === 'string');
  const open = openReservationsAt(all.filter((e) => isReservationEntry(e) && timeOf(e) > t - RESERVATION_WINDOW_MS), t);
  return {
    opened: opened.length, reservedUsd: round2(opened.reduce((a, e) => a + (Number(e.usd) || 0), 0)),
    settledUsd: round2(settles.reduce((a, e) => a + e.valueUsd, 0)), settlements: settles.length,
    releasedUsd: round2(released.reduce((a, e) => a + (Number(e.usd) || 0), 0)), expired: released.filter((e) => e.reason === 'expired').length,
    openNow: open.length, atRiskUsd: round2(open.reduce((a, r) => a + r.atRiskUsd, 0)),
  };
}

/**
 * Everything the report, the CLI and the dashboard show, for the `days` UTC days up to `now`.
 * @returns {object} `{ok: false, error, ledger}` when the ledger fails verification
 */
// outbound_refused entries per guard class and per host (each counted as 1 + dropped; an aggregate only names its class)
function guardSummary(es) {
  const byClass = {}, hosts = new Map();
  let refused = 0;
  for (const e of es) {
    const n = eventCount(e), k = e.guard || (e.stage === 'name' ? 'name' : 'unknown');
    refused += n;
    byClass[k] = (byClass[k] ?? 0) + n;
    if (!e.aggregate) hosts.set(e.counterparty || 'unknown', (hosts.get(e.counterparty || 'unknown') ?? 0) + n);
  }
  const byHost = [...hosts].map(([counterparty, count]) => ({ counterparty, count })).sort((a, b) => b.count - a.count || a.counterparty.localeCompare(b.counterparty));
  return { refused, byClass, byHost };
}
export function analyze({ days = 7, now = Date.now(), snapshot = ledgerSnapshot() } = {}) {
  if (!snapshot.ok) return brokenLedger(snapshot);
  const t = new Date(now).getTime();
  const n = Math.min(365, Math.max(1, Math.floor(days) || 1));
  // whole UTC days: today plus the n-1 before it
  const from = Date.parse(dayOf(t - (n - 1) * DAY)) - 1;
  const all = snapshot.entries;
  const inP = (e) => { const x = timeOf(e); return x > from && x <= t; };
  const period = all.filter(inP);
  const spends = period.filter(isSpend);
  const byDay = Array.from({ length: n }, (_, i) => dayOf(t - (n - 1 - i) * DAY)).map((d) => {
    const es = spends.filter((e) => e.day === d);
    return { day: d, spentUsd: round2(es.reduce((a, e) => a + e.valueUsd, 0)), count: es.length };
  });
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, actions: 0, spentUsd: 0 }));
  for (const e of period.filter(isAction)) { const h = new Date(timeOf(e)).getUTCHours(); hours[h].actions++; if (isSpend(e)) hours[h].spentUsd += e.valueUsd; }
  for (const h of hours) h.spentUsd = round2(h.spentUsd);
  const denials = period.filter((e) => e.kind === 'policy_denied');
  // merchant and paid MCP targets the outbound guard refused (outbound_refused, since 1.5.0): shown to the owner, never
  // part of any alert rule (a redirect, or a name that moves to a private address, is the merchant's doing)
  const guardRefusals = period.filter((e) => e.kind === 'outbound_refused');
  const { expiredUnusedEntries, ...approvals } = approvalStats(all, from, t);
  const usage = (key) => groupBy(spends.filter((e) => e[key]), (e) => e[key]).map(({ key: id, spentUsd, count }) => ({ id, spentUsd, count }));
  const total = round2(spends.reduce((a, e) => a + e.valueUsd, 0));
  return {
    ok: true,
    period: { days: n, from: new Date(from + 1).toISOString(), to: new Date(t).toISOString() },
    ledger: ledgerInfo(snapshot),
    totals: { spentUsd: total, spends: spends.length, zeroValue: spends.filter((e) => e.valueUsd === 0).length, avgUsd: spends.length ? round2(total / spends.length) : 0, maxUsd: round2(maxOf(spends.map((e) => e.valueUsd), 0)) },
    byDay,
    byCounterparty: groupBy(spends, (e) => e.counterparty),
    byChain: groupBy(spends, chainOf),
    byTool: groupBy(spends, toolOf),
    byAsset: groupBy(spends, assetOf),
    hours,
    topMerchants: groupBy(spends, (e) => e.counterparty).slice(0, 5).map(({ key, spentUsd, count }) => ({ counterparty: key, spentUsd, count })),
    approvals,
    denials: { byPolicy: denials.reduce((a, e) => a + eventCount(e), 0), byCounterparty: groupBy(denials.map((e) => ({ ...e, valueUsd: e.usd || 0 })), (e) => e.counterparty || 'unknown').map(({ key, count }) => ({ counterparty: key, count })) },
    guard: guardSummary(guardRefusals),
    grants: { created: period.filter((e) => e.kind === 'grant_created').length, used: usage('grant') },
    sessions: { started: period.filter((e) => e.kind === 'session_started').length, ended: period.filter((e) => e.kind === 'session_ended').length, used: usage('session') },
    // authorized maximums (x402 upto, MPP): what was reserved, settled and released in the period, and what is at risk now
    reservations: reservationStats(all, period, t),
    // paid requests whose merchant failed after the authorization was sent: x402 / MPP spends with outcome "failed", and
    // payments for the agent's own HTTP client its client reported as not 2xx (x402_client_failed, red team 1.11 RT-6)
    failedPayments: failedStats(period),
  };
}

function failedStats(period) {
  const failed = period.filter((e) => (isSpend(e) && e.outcome === 'failed' && (e.tool === 'x402' || e.tool === 'mpp')) || e.kind === 'x402_client_failed');
  return { count: failed.length, fromClient: failed.filter((e) => e.kind === 'x402_client_failed').length, byCounterparty: groupBy(failed.map((e) => ({ ...e, valueUsd: isSpend(e) ? e.valueUsd : Number(e.usd) || 0 })), (e) => e.counterparty || 'unknown').map(({ key, count }) => ({ counterparty: key, count })) };
}

/** spend_report: `period` 1d | 7d | 30d | 90d, grouped by day, counterparty, chain, tool, asset or hour (UTC). */
export function spendReport({ period = '7d', groupBy: by = 'day', now = Date.now(), snapshot } = {}) {
  const days = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 }[period] ?? 7;
  const a = analyze({ days, now, ...(snapshot && { snapshot }) });
  if (!a.ok) return a;
  const key = GROUPS.includes(by) ? by : 'day';
  const groups = key === 'day' ? a.byDay.map((d) => ({ key: d.day, spentUsd: d.spentUsd, count: d.count }))
    : key === 'hour' ? a.hours.map((h) => ({ key: `${String(h.hour).padStart(2, '0')}:00 UTC`, spentUsd: h.spentUsd, count: h.actions }))
    : a[{ counterparty: 'byCounterparty', chain: 'byChain', tool: 'byTool', asset: 'byAsset' }[key]];
  return { ok: true, period: { name: period in { '1d': 1, '7d': 1, '30d': 1, '90d': 1 } ? period : '7d', ...a.period }, groupBy: key, groups, totals: a.totals, topMerchants: a.topMerchants, approvals: a.approvals, denials: a.denials, grants: a.grants, sessions: a.sessions, reservations: a.reservations, failedPayments: a.failedPayments, timeOfDay: a.hours.map((h) => h.actions), ledger: a.ledger };
}

/* ---------------- anomaly rules ---------------- */

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
// the price series an x402 entry belongs to: its URL key, and for an x402 POST (1.10 preview) the method too, so a GET and
// a POST on one URL are two series (the body stays out: it is free agent text). A GET's key is its URL key, as before
const priceKey = (e) => (e.httpMethod === 'POST' ? `POST ${e.urlKey}` : e.urlKey);
const SEV = { first_counterparty: 'info', spend_spike: 'warn', denial_burst: 'high', limit_probing: 'warn', new_contract_method: 'warn', unusual_hours: 'info', x402_price_change: 'warn', approvals_expired: 'info', ledger_unverified: 'high', link_guessing: 'high', sanctioned_address: 'high', re_signed_nonce: 'warn', reserved_at_risk: 'warn' };
const TITLE = { first_counterparty: 'first-ever counterparty', spend_spike: 'spend spike', denial_burst: 'burst of denials', limit_probing: 'repeated near-limit amounts', new_contract_method: 'new contract method', unusual_hours: 'activity at an unusual hour', x402_price_change: 'x402 price change', approvals_expired: 'approvals expiring unused', ledger_unverified: 'ledger fails verification', link_guessing: 'wrong passphrases or codes on decision links', sanctioned_address: 'action to a sanctioned address refused', re_signed_nonce: 'warn', reserved_at_risk: 'authorized maximums piling up' };
// the largest of a list, by a loop: Math.max(...xs) throws RangeError past ~100k arguments (a ledger of that many entries)
const maxOf = (xs, floor = -Infinity) => { let m = floor; for (const x of xs) if (x > m) m = x; return m; };
function alert(rule, key, detail, evidence, extra = {}) {
  const seqs = [...new Set(evidence.map((e) => (typeof e === 'number' ? e : e.seq)))].sort((a, b) => a - b);
  const times = evidence.filter((e) => typeof e === 'object').map(timeOf).filter(Number.isFinite);
  return { rule, key, severity: SEV[rule], title: TITLE[rule], detail, seqs: seqs.slice(-30), evidenceCount: seqs.length, maxSeq: seqs.at(-1) ?? 0, at: times.length ? new Date(maxOf(times)).toISOString() : null, ...extra };
}

/** The alert for a ledger that fails verification (no other rule runs on it). */
export function ledgerAlert(snap) {
  // the ledger could not be read in full (policy.js: a failed re-hash or verify read, red team AB-5)
  if (snap.unreadable) return alert('ledger_unverified', 'ledger_unverified:unreadable', `${snap.error}. It cannot be re-verified until it can be read again: every spend needs your approval meanwhile.`, []);
  return alert('ledger_unverified', `ledger_unverified:${snap.firstBadSeq}`, `entry ${snap.firstBadSeq} of the ledger was edited, removed, reordered or inserted (${snap.error}). No analytics or rules run until it is restored from a backup; approvals are refused meanwhile.`, [snap.firstBadSeq]);
}

// One builder per rule, shared by the full pass (detect) and the incremental one (detectLive), so both say the same.
const A = {
  firstCounterparty: (e, cfg) => alert('first_counterparty', `first_counterparty:${e.seq}`, `first spend ever to ${e.counterparty || ''}: ${usd(e.valueUsd)} (${toolOf(e)} on ${chainOf(e)}).`, [e], { subject: e.counterparty || '' }),
  spike: (d, total, med, cfg, evidence) => alert('spend_spike', `spend_spike:${d}`, `${d}: ${usd(total)} spent, ${med > 0 ? `${round2(total / med)}x` : 'above'} the trailing 7-day median of ${usd(med)} (threshold ${cfg.spikeFactor}x, at least ${usd(cfg.spikeMinUsd)}).`, evidence, { subject: d }),
  linkGuessing: (n, ev) => alert('link_guessing', 'link_guessing', `${n} wrong passphrases or codes on decision links within an hour (threshold ${LINK_GUESS_COUNT}): someone who can open the links is guessing. After 10 in an hour, link approvals lock for 15 minutes. Requests: ${[...new Set(ev.map((e) => e.approval).filter(Boolean))].slice(0, 5).join(', ') || 'unknown'}.`, ev),
  denialBurst: (n, ev, cfg) => {
    const who = groupBy(ev.map((e) => ({ ...e, valueUsd: 0 })), (e) => e.counterparty || (e.kind === 'approval_decided' ? 'owner denied' : 'unknown')).map((g) => `${short(g.key)} x${g.count}`).join(', ');
    return alert('denial_burst', 'denial_burst', `${n} actions denied within ${cfg.denialWindowMin} min (threshold ${cfg.denialBurst}): possible prompt injection. ${who}.`, ev);
  },
  sanctioned: (k, { hit, agent, entries }) => {
    const e = entries[0], n = entries.reduce((s, x) => s + eventCount(x), 0);
    return alert('sanctioned_address', `sanctioned_address:${k}`, `${hit.kind === 'malicious' ? `address flagged as malicious (${String(hit.list).slice(0, 64)}, ${hit.list_date}): ${hit.address} is on the bundled malicious-address list.` : `sanctioned address (${String(hit.list).slice(0, 64)}, list dated ${hit.list_date}): ${hit.address} is on the list.`} ${n > 1 ? `${n} actions were` : 'The action was'} refused as a hard deny (${e.tool ?? 'action'}${e.chain ? ` on ${e.chain}` : ''}${agent ? `, agent ${agent}` : ''}${e.by ? `, ${e.by}` : ''}); find out why the agent tried.`, entries, { subject: hit.address, count: n });
  },
  limitProbing: (probes, hit, cfg, hours) => alert('limit_probing', 'limit_probing', `${probes.length} amounts within ${100 - cfg.nearLimitPct}% under a limit (${hit}) in the last ${hours ?? cfg.lookbackHours}h (threshold ${cfg.nearLimitCount}): the agent may be probing the limits.`, probes),
  newMethod: (e) => alert('new_contract_method', `new_contract_method:${e.seq}`, `first call to method ${e.method} on ${short(e.to)} (${chainOf(e)})${isSpend(e) ? ', sent' : ', parked for approval'}, ${usd(amountOf(e))}.`, [e], { subject: `${e.to}:${e.method}` }),
  unusualHours: (k, es, cfg) => alert('unusual_hours', `unusual_hours:${k}`, `${es.length} action(s) at ${k.slice(11)}:00 UTC on ${k.slice(0, 10)}, ${cfg.quietHours.size ? 'inside the quiet hours (LEEWAY_RADAR_QUIET_HOURS_UTC)' : `an hour with no activity in the previous 30 days (${cfg.unusualHourMinHistory}+ actions of history)`}.`, es, { subject: k }),
  reSignedNonce: (prev, e, k) => alert('re_signed_nonce', `re_signed_nonce:${e.seq}`, `${e.counterparty || 'merchant'}: the same MPP challenge (nonce ${e.nonce.slice(0, 10)}…) was signed again (${usd(e.valueUsd)}, first at entry ${prev.seq}); only one of these authorizations can settle, but each one was charged.`, [prev, e], { subject: k }),
  priceChange: (prev, e, p, pct, cfg) => alert('x402_price_change', `x402_price_change:${e.seq}`, `${e.counterparty || 'merchant'} changed the price of the same URL (${e.httpMethod === 'POST' ? 'POST, ' : ''}key ${e.urlKey}) from ${usd(prev.p)} to ${usd(p)}${Number.isFinite(pct) ? ` (${p > prev.p ? '+' : '-'}${round2(pct)}%, threshold ${cfg.priceChangePct}%)` : ''}.`, [prev.e, e], { subject: priceKey(e) }),
  reservedAtRisk: (open, atRisk, share, cfg, limits) => alert('reserved_at_risk', 'reserved_at_risk', `${open.length} payment authorization(s) open with ${usd(atRisk)} at risk (authorized maximums not settled yet${limits.dailyLimitUsd > 0 ? `, ${round2(share)}% of the ${usd(limits.dailyLimitUsd)} daily limit` : ''}; threshold ${cfg.reservedCount} open or ${cfg.reservedPct}%). The limits already count them; they are released when the merchants settle or the reservations expire.`, open.map((r) => r.e), { count: open.length, atRiskUsd: atRisk }),
  approvalsExpired: (exp, cfg, hours) => alert('approvals_expired', 'approvals_expired', `${exp.length} approval requests expired unused in the last ${hours ?? cfg.lookbackHours}h (threshold ${cfg.expiredApprovals}): the agent may be asking for things nobody wants, or the owner is not seeing the requests.`, exp),
};
const sortAlerts = (out) => out.sort((a, b) => a.maxSeq - b.maxSeq || a.rule.localeCompare(b.rule));
// spend spike for UTC day `d`: its total against the median of the 7 days before it (null: no alert)
function spikeOf(d, daily, cfg, evidenceOf) {
  const total = daily.get(d) ?? 0, base = Date.parse(d);
  const prev = Array.from({ length: 7 }, (_, i) => daily.get(dayOf(base - (i + 1) * DAY)) ?? 0);
  if (!prev.some((x) => x > 0)) return null; // no history to compare with
  const med = median(prev);
  return total >= cfg.spikeMinUsd && total > cfg.spikeFactor * med ? A.spike(d, total, med, cfg, evidenceOf(d)) : null;
}
// the latest window of `win` ms ending at a recent event with at least `count` events in it (walking back in ledger
// order from the end), or null. `from`: no event before this index is recent.
function burstIn(list, recent, win, count, from = 0) {
  for (let i = list.length - 1; i >= from; i--) {
    if (!recent(list[i])) continue;
    let k = i, n = 0;
    while (k >= 0 && timeOf(list[i]) - timeOf(list[k]) <= win) { n += eventCount(list[k]); k--; }
    if (n >= count) return { start: k + 1, end: i, n };
  }
  return null;
}
const sanctionedTargets = (entries) => {
  const byTarget = new Map();
  for (const e of entries) {
    for (const h of e.sanctioned) {
      if (!h || !/^0x[0-9a-f]{40}$/.test(String(h.address))) continue;
      const k = `${e.agentId ?? '-'}:${h.address}`;
      if (!byTarget.has(k)) byTarget.set(k, { hit: h, agent: e.agentId ?? null, entries: [] });
      byTarget.get(k).entries.push(e);
    }
  }
  return byTarget;
};
const nearLimit = (limits, cfg) => {
  const lims = [...new Set([limits.perTxLimitUsd, limits.microAllowanceUsd, limits.hardCapUsd].filter((x) => x > 0))];
  return (a) => lims.find((L) => a >= (L * cfg.nearLimitPct) / 100 && a <= L);
};
const priceDelta = (prev, p) => (prev.p > 0 ? (Math.abs(p - prev.p) / prev.p) * 100 : Infinity);

/**
 * Runs every rule over a verified ledger and returns the alerts whose evidence falls in the `hours` before `now`.
 * Deterministic: the same ledger, time and settings give the same alerts. The reference for detectLive().
 */
export function detect({ now = Date.now(), hours, cfg = radarConfig, snapshot = ledgerSnapshot(), limits = policy } = {}) {
  if (!snapshot.ok) return [ledgerAlert(snapshot)];
  const t = new Date(now).getTime();
  const since = t - (hours ?? cfg.lookbackHours) * HOUR;
  const recent = (e) => { const x = timeOf(e); return x > since && x <= t; };
  const all = snapshot.entries.filter((e) => timeOf(e) <= t);
  const spends = all.filter(isSpend);
  const out = [];

  // 1. first-ever counterparty: the first spend to a counterparty the ledger has never paid before
  const seen = new Set();
  for (const e of spends) {
    const cp = e.counterparty || '';
    if (!cp || seen.has(cp)) continue;
    seen.add(cp);
    if (recent(e) && e.valueUsd >= cfg.newCounterpartyMinUsd) out.push(A.firstCounterparty(e, cfg));
  }

  // 2. spend spike: a UTC day's total above LEEWAY_RADAR_SPIKE_FACTOR x the median of the 7 days before it
  const daily = new Map();
  for (const e of spends) daily.set(e.day, (daily.get(e.day) ?? 0) + e.valueUsd);
  for (const d of [...new Set(spends.filter(recent).map((e) => e.day))]) {
    const a = spikeOf(d, daily, cfg, (day) => spends.filter((e) => e.day === day));
    if (a) out.push(a);
  }

  // 3b. guessing on decision links: LINK_GUESS_COUNT wrong passphrases or codes (link_auth_failed) within an hour
  const guesses = all.filter((e) => e.kind === 'link_auth_failed');
  const g = burstIn(guesses, recent, LINK_GUESS_WINDOW_MS, LINK_GUESS_COUNT);
  if (g) out.push(A.linkGuessing(g.n, guesses.slice(g.start, g.end + 1)));

  // 3. burst of denials: policy denials and owner denials, LEEWAY_RADAR_DENIAL_BURST within LEEWAY_RADAR_DENIAL_WINDOW_MIN
  // a call the simulation says would revert (verdict WILL_REVERT) is recorded as policy_denied but is not a denial here
  const denials = all.filter((e) => (e.kind === 'policy_denied' && e.verdict !== 'WILL_REVERT') || (e.kind === 'approval_decided' && e.decision === 'deny'));
  const burst = burstIn(denials, recent, cfg.denialWindowMin * 60_000, cfg.denialBurst);
  if (burst) out.push(A.denialBurst(burst.n, denials.slice(burst.start, burst.end + 1), cfg));

  // 3c. sanctioned address (sanctions.js): every refused action that named a listed address, read from the entry's
  // structured `sanctioned` hits (never from the reason text), one alert per agent and address: the first refusal is
  // sent at once, repeats fold into its evidence count and the daily digest (the deny already holds; the owner hears
  // that the agent tried)
  for (const [k, v] of sanctionedTargets(all.filter((e) => e.kind === 'policy_denied' && recent(e) && Array.isArray(e.sanctioned)))) out.push(A.sanctioned(k, v));

  // 4. limit probing: amounts just under a limit (per-tx, micro-allowance, hard cap), LEEWAY_RADAR_NEAR_LIMIT_COUNT times
  const near = nearLimit(limits, cfg);
  const probes = all.filter((e) => isAction(e) && recent(e) && amountOf(e) > 0 && near(amountOf(e)) != null);
  if (probes.length >= cfg.nearLimitCount) out.push(A.limitProbing(probes, [...new Set(probes.map((e) => near(amountOf(e))))].map(usd).join(', '), cfg, hours));

  // 5. new contract method: the first call to a (chain, contract, 4-byte selector) the ledger has never seen
  const methods = new Set();
  for (const e of all) {
    if (!(isSpend(e) || e.kind === 'approval_requested') || !e.method || !e.to) continue;
    const k = `${chainOf(e)}:${e.to}:${e.method}`;
    if (methods.has(k)) continue;
    methods.add(k);
    if (recent(e) && (amountOf(e) ?? 0) >= cfg.newMethodMinUsd) out.push(A.newMethod(e));
  }

  // 6. unusual hours: in LEEWAY_RADAR_QUIET_HOURS_UTC, or (unset) at a UTC hour with no activity in the 30 days before
  const actions = all.filter(isAction);
  const odd = new Map(); // "day Thh" -> entries
  const flag = (e) => { const k = new Date(timeOf(e)).toISOString().slice(0, 13); if (!odd.has(k)) odd.set(k, []); odd.get(k).push(e); };
  if (cfg.quietHours.size) { for (const e of actions) if (recent(e) && cfg.quietHours.has(new Date(timeOf(e)).getUTCHours())) flag(e); }
  else {
    const counts = new Array(24).fill(0);
    let lo = 0, hi = 0, total = 0;
    for (const e of actions) {
      const x = timeOf(e), hourStart = x - (x % HOUR);
      while (hi < actions.length && timeOf(actions[hi]) < hourStart) { counts[new Date(timeOf(actions[hi])).getUTCHours()]++; total++; hi++; }
      while (lo < hi && timeOf(actions[lo]) < x - 30 * DAY) { counts[new Date(timeOf(actions[lo])).getUTCHours()]--; total--; lo++; }
      if (recent(e) && total >= cfg.unusualHourMinHistory && counts[new Date(x).getUTCHours()] === 0) flag(e);
    }
  }
  for (const [k, es] of odd) out.push(A.unusualHours(k, es, cfg));

  // 6b. re-signed MPP nonce: the same challenge (chain and EIP-3009 nonce, or chain, merchant and challenge id) signed
  // again. payMPP refuses it while the earlier authorization can still be settled; a second signing after that means a
  // merchant that withholds settlement, or an older server: each signing was charged in full for one settleable amount
  const byNonce = new Map();
  for (const e of spends) {
    const hit = sameChallenge(byNonce, e);
    if (hit && recent(e)) out.push(A.reSignedNonce(hit.prev, e, hit.k));
  }

  // 7. x402 price change: the same paid URL (by its key) at a price LEEWAY_RADAR_PRICE_CHANGE_PCT away from the last one
  const lastPrice = new Map();
  for (const e of all) {
    if (!e.urlKey || !pricePoint(e) || amountOf(e) == null) continue;
    const p = amountOf(e), prev = lastPrice.get(priceKey(e));
    lastPrice.set(priceKey(e), { p, e });
    if (!prev || !recent(e) || prev.p === p) continue;
    const pct = priceDelta(prev, p);
    if (pct >= cfg.priceChangePct) out.push(A.priceChange(prev, e, p, pct, cfg));
  }

  // 8. approvals expiring unused: LEEWAY_RADAR_EXPIRED_APPROVALS requests in the window that ran out without being used
  const { expiredUnusedEntries: exp } = approvalStats(all, since, t);
  if (exp.length >= cfg.expiredApprovals) out.push(A.approvalsExpired(exp, cfg, hours));

  // 9. authorized maximums piling up: open reservations at `now` (x402 upto, MPP), by count or share of the daily limit
  const rs = reservedAtRisk(all.filter((e) => isReservationEntry(e) && timeOf(e) > t - RESERVATION_WINDOW_MS), t, recent, cfg, limits);
  if (rs) out.push(rs);
  return sortAlerts(out);
}

/* ---------------- the incremental pass (server): windows from appended entries only ---------------- */
// What the rules need from the whole ledger, kept as verified entries arrive from the policy cache (policy.js
// ledgerLive: the cache keeps no entries, so the new ones are read again from the file and each is checked against the
// chain hash the cache verified), only the new ones per pass; rebuilt when the cache starts over (a new generation). A
// list keeps ledger order and a running maximum of entry time, so the entries that can be in the window (since, now]
// start at firstAbove(pmax, since) even when entry times are slightly out of order (two processes, injected clocks).
const newList = () => ({ arr: [], pmax: [], extra: [] });
function listPush(l, e, x, extra) {
  l.arr.push(e);
  l.pmax.push(l.pmax.length && l.pmax[l.pmax.length - 1] > x ? l.pmax[l.pmax.length - 1] : x);
  if (extra !== undefined) l.extra.push(extra);
}
// rule 6b's keys of an MPP signing: its chain and nonce, and its chain, merchant and challenge id (a usdc nonce also binds
// the request, so the same id re-issued with another request has another nonce). Records `e` under both; returns the
// earlier signing of the same challenge, if any
function sameChallenge(seen, e) {
  if (e.tool !== 'mpp' || !e.nonce) return null;
  const keys = [`${chainOf(e)}:${e.nonce}`];
  if (e.challengeId && e.counterparty) keys.push(`${chainOf(e)}:${e.counterparty}:id:${e.challengeId}`);
  let hit = null;
  for (const k of keys) { const prev = seen.get(k); if (prev && !hit) hit = { prev, k }; seen.set(k, e); }
  return hit;
}
const newIndex = (gen) => ({
  gen, n: 0, maxT: -Infinity, exact: true,
  spends: newList(), firstCp: newList(), seenCp: new Set(), daily: new Map(), spendsByDay: new Map(),
  guesses: newList(), denials: newList(), sanctioned: newList(),
  actions: newList(), uh: { counts: new Array(24).fill(0), lo: 0, hi: 0, total: 0 },
  methods: newList(), methodKeys: new Set(), nonces: newList(), byNonce: new Map(), prices: newList(), lastPrice: new Map(),
  requests: newList(), decided: new Map(), used: new Set(), reservations: newList(),
});
function indexAdd(ix, e) {
  const x = timeOf(e);
  if (Number.isNaN(x)) return; // never in any pass: detect keeps entries with timeOf(e) <= now only
  if (x > ix.maxT) ix.maxT = x;
  if (isSpend(e)) {
    listPush(ix.spends, e, x);
    const cp = e.counterparty || '';
    if (cp && !ix.seenCp.has(cp)) { ix.seenCp.add(cp); listPush(ix.firstCp, e, x); }
    ix.daily.set(e.day, (ix.daily.get(e.day) ?? 0) + e.valueUsd);
    if (!ix.spendsByDay.has(e.day)) ix.spendsByDay.set(e.day, []);
    ix.spendsByDay.get(e.day).push(e);
    const hit = sameChallenge(ix.byNonce, e);
    if (hit) listPush(ix.nonces, e, x, hit);
  }
  if (e.kind === 'link_auth_failed') listPush(ix.guesses, e, x);
  if ((e.kind === 'policy_denied' && e.verdict !== 'WILL_REVERT') || (e.kind === 'approval_decided' && e.decision === 'deny')) listPush(ix.denials, e, x);
  if (e.kind === 'policy_denied' && Array.isArray(e.sanctioned)) listPush(ix.sanctioned, e, x);
  if (isAction(e)) {
    // the learned unusual-hours state (detect, rule 6) advanced by this action: the full pass never looks past the
    // current action (for times from 1970 on), so (history, actions at this UTC hour) here is what it computes
    if (x < 0) ix.exact = false;
    const a = ix.actions.arr, u = ix.uh;
    a.push(e);
    const hourStart = x - (x % HOUR);
    while (u.hi < a.length && timeOf(a[u.hi]) < hourStart) { u.counts[new Date(timeOf(a[u.hi])).getUTCHours()]++; u.total++; u.hi++; }
    while (u.lo < u.hi && timeOf(a[u.lo]) < x - 30 * DAY) { u.counts[new Date(timeOf(a[u.lo])).getUTCHours()]--; u.total--; u.lo++; }
    a.pop();
    listPush(ix.actions, e, x, { total: u.total, atHour: u.counts[new Date(x).getUTCHours()] });
  }
  if ((isSpend(e) || e.kind === 'approval_requested') && e.method && e.to) {
    const k = `${chainOf(e)}:${e.to}:${e.method}`;
    if (!ix.methodKeys.has(k)) { ix.methodKeys.add(k); listPush(ix.methods, e, x); }
  }
  if (isReservationEntry(e)) listPush(ix.reservations, e, x);
  if (e.urlKey && pricePoint(e) && amountOf(e) != null) {
    const p = amountOf(e), prev = ix.lastPrice.get(priceKey(e));
    ix.lastPrice.set(priceKey(e), { p, e });
    if (prev && prev.p !== p) listPush(ix.prices, e, x, { prev, p });
  }
  if (e.kind === 'approval_decided' && e.approval) ix.decided.set(e.approval, e);
  if ((e.kind === 'approval_used' || e.kind === 'approval_voided') && e.approval) ix.used.add(String(e.approval).toUpperCase());
  if (e.kind === 'approval_requested' && e.approval) listPush(ix.requests, e, x);
}
let index = null;
function radarIndex(live) {
  if (!index || index.gen !== live.gen || index.n > live.n) index = newIndex(live.gen);
  // the new entries only, read again from the file and checked against what the cache verified (policy.js liveEntries)
  const ix = index;
  if (ix.n < live.n) { for (const e of live.entriesFrom(ix.n)) indexAdd(ix, e); }
  ix.n = live.n;
  return ix;
}

/**
 * detect() from the incremental index: the same alerts (tests compare the two over random ledgers) for O(new entries
 * + entries in the window), reading only the new entries again. `live` is policy.js ledgerLive(). When `now` is before
 * the newest entry (future-dated entries), the full rules run over every verified entry instead.
 */
export function detectLive({ now = Date.now(), hours, cfg = radarConfig, limits = policy, live = ledgerLive() } = {}, retried = false) {
  if (!live.ok) return [ledgerAlert(live)];
  // the file no longer holds what the cache verified (policy.js liveEntries throws; the cache started over): read it again
  // once, and fail closed (the ledger alert) when it still cannot be read as verified
  const changed = (err) => {
    index = null;
    const again = retried ? null : ledgerLive();
    if (again && !again.ok) return [ledgerAlert(again)];
    if (again) return detectLive({ now, hours, cfg, limits, live: again }, true);
    return [ledgerAlert({ ok: false, unreadable: true, error: `the ledger could not be read as it was verified (${err?.message ?? err})` })];
  };
  let ix;
  try { ix = radarIndex(live); } catch (err) { return changed(err); }
  const t = new Date(now).getTime();
  if (!ix.exact || !Number.isFinite(t) || t < ix.maxT) { try { return detect({ now: t, hours, cfg, snapshot: live, limits }); } catch (err) { return changed(err); } }
  const since = t - (hours ?? cfg.lookbackHours) * HOUR;
  const recent = (e) => { const x = timeOf(e); return x > since && x <= t; };
  // indices of a list's entries in the window, in ledger order
  const inWindow = (l) => { const out = []; for (let i = firstAbove(l.pmax, since); i < l.arr.length; i++) if (recent(l.arr[i])) out.push(i); return out; };
  const out = [];

  for (const i of inWindow(ix.firstCp)) { const e = ix.firstCp.arr[i]; if (e.valueUsd >= cfg.newCounterpartyMinUsd) out.push(A.firstCounterparty(e, cfg)); }

  for (const d of [...new Set(inWindow(ix.spends).map((i) => ix.spends.arr[i].day))]) {
    const a = spikeOf(d, ix.daily, cfg, (day) => ix.spendsByDay.get(day) ?? []);
    if (a) out.push(a);
  }

  const g = burstIn(ix.guesses.arr, recent, LINK_GUESS_WINDOW_MS, LINK_GUESS_COUNT, firstAbove(ix.guesses.pmax, since));
  if (g) out.push(A.linkGuessing(g.n, ix.guesses.arr.slice(g.start, g.end + 1)));

  const burst = burstIn(ix.denials.arr, recent, cfg.denialWindowMin * 60_000, cfg.denialBurst, firstAbove(ix.denials.pmax, since));
  if (burst) out.push(A.denialBurst(burst.n, ix.denials.arr.slice(burst.start, burst.end + 1), cfg));

  for (const [k, v] of sanctionedTargets(inWindow(ix.sanctioned).map((i) => ix.sanctioned.arr[i]))) out.push(A.sanctioned(k, v));

  const actions = inWindow(ix.actions);
  const near = nearLimit(limits, cfg);
  const probes = actions.map((i) => ix.actions.arr[i]).filter((e) => amountOf(e) > 0 && near(amountOf(e)) != null);
  if (probes.length >= cfg.nearLimitCount) out.push(A.limitProbing(probes, [...new Set(probes.map((e) => near(amountOf(e))))].map(usd).join(', '), cfg, hours));

  for (const i of inWindow(ix.methods)) { const e = ix.methods.arr[i]; if ((amountOf(e) ?? 0) >= cfg.newMethodMinUsd) out.push(A.newMethod(e)); }

  const odd = new Map();
  for (const i of actions) {
    const e = ix.actions.arr[i], { total, atHour } = ix.actions.extra[i];
    if (cfg.quietHours.size ? !cfg.quietHours.has(new Date(timeOf(e)).getUTCHours()) : !(total >= cfg.unusualHourMinHistory && atHour === 0)) continue;
    const k = new Date(timeOf(e)).toISOString().slice(0, 13);
    if (!odd.has(k)) odd.set(k, []);
    odd.get(k).push(e);
  }
  for (const [k, es] of odd) out.push(A.unusualHours(k, es, cfg));

  for (const i of inWindow(ix.nonces)) { const { prev, k } = ix.nonces.extra[i]; out.push(A.reSignedNonce(prev, ix.nonces.arr[i], k)); }

  for (const i of inWindow(ix.prices)) {
    const e = ix.prices.arr[i], { prev, p } = ix.prices.extra[i], pct = priceDelta(prev, p);
    if (pct >= cfg.priceChangePct) out.push(A.priceChange(prev, e, p, pct, cfg));
  }

  const exp = [];
  for (const i of inWindow(ix.requests)) {
    const r = ix.requests.arr[i], d = ix.decided.get(r.approval);
    if (ix.used.has(r.approval) || d?.decision === 'deny') continue;
    const deadline = d?.decision === 'approve' ? d.useBy : r.expiresAt;
    if (deadline && Date.parse(deadline) <= t) exp.push(r);
  }
  if (exp.length >= cfg.expiredApprovals) out.push(A.approvalsExpired(exp, cfg, hours));

  const lo = t - RESERVATION_WINDOW_MS, rl = ix.reservations;
  const rs = reservedAtRisk(rl.arr.slice(firstAbove(rl.pmax, lo)).filter((e) => timeOf(e) > lo), t, recent, cfg, limits);
  if (rs) out.push(rs);
  return sortAlerts(out);
}

/* ---------------- delivery: dedup, rate limit, pause, digest ---------------- */

const stateFile = path.join(path.dirname(stateFiles.ledgerLog), 'radar.json');
export const radarStateFile = stateFile;
const emptyState = () => ({ v: 1, sent: {}, deliveries: [], alerts: [], queue: [], lastDigestDay: null, heldBack: 0 });
// In memory, authoritative for this process: radar.json is read once at start (so a restart does not repeat alerts)
// and written after every change, but never read back while running, so editing it cannot silence a running server.
let state = emptyState();
/** Loads radar.json (called once by startRadar; tests call it to reset). */
export function loadState(file = stateFile) {
  state = emptyState();
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d && typeof d.sent === 'object') for (const [k, v] of Object.entries(d.sent)) if (v && Number.isFinite(v.at)) state.sent[k] = { at: v.at, maxSeq: Number(v.maxSeq) || 0 };
    if (Array.isArray(d?.deliveries)) state.deliveries = d.deliveries.filter(Number.isFinite).slice(-200);
    if (Array.isArray(d?.alerts)) state.alerts = d.alerts.filter((a) => a && typeof a.rule === 'string').slice(-100);
    if (typeof d?.lastDigestDay === 'string') state.lastDigestDay = d.lastDigestDay;
    if (Array.isArray(d?.queue)) state.queue = d.queue.filter((a) => a && RULES.includes(a.rule) && typeof a.key === 'string' && Array.isArray(a.seqs)).map((a) => ({ ...a, severity: SEV[a.rule], title: TITLE[a.rule] })).slice(-100);
    state.heldBack = state.queue.length;
  } catch { /* none yet */ }
  return state;
}
export const resetState = () => { state = emptyState(); return state; };
export const radarState = () => state;
function saveState() {
  try { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state)); } catch { /* memory still holds it */ }
}

/**
 * Whether an alert is new for delivery: never sent, or it has newer evidence than the last time it was sent and
 * LEEWAY_RADAR_DEDUP_MIN has passed since. Keys of one-off alerts carry their seq (first_counterparty:<seq>), so they
 * are sent once; recurring ones (denial_burst, limit_probing, approvals_expired, spend_spike:<day>) again only with
 * new evidence.
 */
export function isNewAlert(a, now = Date.now(), cfg = radarConfig) {
  const s = state.sent[a.key];
  // a sanctioned address is announced once per agent and address; repeats are a count in the daily digest
  if (s && a.rule === 'sanctioned_address') return false;
  return !s || (a.maxSeq > s.maxSeq && now - s.at >= cfg.dedupMin * 60_000);
}

/** The owner message for one alert. Only checked ledger fields reach it (see the top of this file). */
export function alertMessage(a, { pause = null, heldBack = 0 } = {}) {
  const lines = [
    `<b>Leeway radar · ${esc(a.title)}</b>  [${esc(a.severity)}]`,
    esc(a.detail),
    `Evidence: ledger seq ${esc(a.seqs.join(', '))}${a.evidenceCount > a.seqs.length ? ` (+${a.evidenceCount - a.seqs.length} earlier)` : ''}`,
    pause ? `Paused: every action needs your approval until ${esc(pause.until.slice(11, 16))} UTC (LEEWAY_RADAR_PAUSE_ON).` : 'Nothing was blocked: radar only reports.',
    heldBack ? `(${heldBack} more alert(s) are queued behind the rate limit and follow as it allows: run \`leeway-mcp radar\` to see them now.)` : null,
  ];
  return lines.filter(Boolean).join('\n');
}
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const webhookAlert = (a, pause) => ({ type: 'radar_alert', alert: { rule: a.rule, severity: a.severity, title: a.title, detail: a.detail, seqs: a.seqs, at: a.at, paused_until: pause?.until ?? null } });

/** The daily digest: a compact summary of the 24 hours before `now`. */
export function digestMessage({ now = Date.now(), cfg = radarConfig, snapshot = ledgerSnapshot() } = {}) {
  const day = dayOf(new Date(now).getTime() - 1);
  if (!snapshot.ok) {
    const html = `<b>Leeway radar · daily digest · ${day}</b>\nLEDGER FAILS VERIFICATION at entry ${snapshot.firstBadSeq}: no summary is computed. Restore the ledger from a backup.`;
    return { html, text: plain(html), webhook: { type: 'radar_digest', day, ledger: { ok: false, firstBadSeq: snapshot.firstBadSeq } } };
  }
  const t = new Date(now).getTime();
  const spends = snapshot.entries.filter((e) => isSpend(e) && timeOf(e) > t - DAY && timeOf(e) <= t);
  const total = round2(spends.reduce((a, e) => a + e.valueUsd, 0));
  const daily = Array.from({ length: 7 }, (_, i) => round2(snapshot.entries.filter((e) => isSpend(e) && timeOf(e) > t - (i + 2) * DAY && timeOf(e) <= t - (i + 1) * DAY).reduce((a, e) => a + e.valueUsd, 0)));
  const top = groupBy(spends, (e) => e.counterparty).slice(0, 3);
  const ap = approvalStats(snapshot.entries, t - DAY, t);
  const denied = snapshot.entries.filter((e) => e.kind === 'policy_denied' && timeOf(e) > t - DAY && timeOf(e) <= t);
  const grantsUsed = new Set(spends.filter((e) => e.grant).map((e) => e.grant)).size, sessionsUsed = new Set(spends.filter((e) => e.session).map((e) => e.session)).size;
  const alerts = detect({ now: t, hours: 24, cfg, snapshot });
  const byRule = Object.entries(alerts.reduce((m, a) => ({ ...m, [a.rule]: (m[a.rule] ?? 0) + 1 }), {}));
  // sanctioned addresses refused in the 24 hours: every repeat is counted here (only the first per agent and address
  // was an alert of its own), per agent and address
  const sanctioned = new Map();
  for (const e of denied) for (const h of Array.isArray(e.sanctioned) ? e.sanctioned : []) { const k = `${e.agentId ?? '-'}:${h.address}`; sanctioned.set(k, (sanctioned.get(k) ?? 0) + eventCount(e)); }
  const sanctionedTotal = [...sanctioned.values()].reduce((a, b) => a + b, 0);
  const owner = ownerTrustNow();
  const lines = [
    `<b>Leeway radar · daily digest · ${day}</b>`,
    `Spent ${usd(total)} in ${spends.length} action(s) · 7-day median ${usd(median(daily))}`,
    top.length ? `Top: ${top.map((g) => `${esc(short(g.key))} ${usd(g.spentUsd)}`).join(' · ')}` : 'Top: none',
    `Approvals: ${ap.requested} requested · ${ap.approved} approved · ${ap.denied} denied · ${ap.expiredUnused} expired unused`,
    `Denied by policy: ${denied.length} · grants used: ${grantsUsed} · sessions used: ${sessionsUsed}`,
    ...(sanctionedTotal ? [`Sanctioned addresses refused: ${sanctionedTotal} action(s) · ${sanctioned.size} agent/address pair(s): ${[...sanctioned].slice(0, 5).map(([k, n]) => `${esc(k.replace(/^-:/, ''))} x${n}`).join(', ')}${sanctioned.size > 5 ? ', …' : ''}`] : []),
    `Alerts (24h): ${alerts.length}${byRule.length ? ` · ${byRule.map(([r, n]) => `${r} x${n}`).join(', ')}` : ''}`,
    `Ledger: intact · ${snapshot.count} entries${snapshot.rewind?.rewound ? ' · WENT BACKWARDS (run leeway-mcp doctor)' : ''}`,
    // who the owner is when the key is not confirmed (1.9.0, ownertrust.js): a line of the digest, every day it is so
    ...(owner && owner.label !== 'confirmed' && owner.label !== 'none' ? [`Owner: ${owner.label === 'self-declared' ? 'self-declared (LEEWAY_OWNER=self): the agent may be its own owner' : `owner key unconfirmed${owner.probation ? ' (probation)' : ''}: confirm it in the Telegram owner chat, or see docs/AGENT_PROOF.md`}`] : []),
  ];
  const html = lines.join('\n');
  return { html, text: plain(html), webhook: { type: 'radar_digest', day, spent_usd: total, actions: spends.length, top: top.map((g) => ({ counterparty: g.key, spent_usd: g.spentUsd })), approvals: { requested: ap.requested, approved: ap.approved, denied: ap.denied, expired_unused: ap.expiredUnused }, denied_by_policy: denied.length, ...(sanctionedTotal && { sanctioned_refusals: { actions: sanctionedTotal, by_agent_address: Object.fromEntries(sanctioned) } }), alerts: Object.fromEntries(byRule), ledger: { ok: true, entries: snapshot.count }, ...(owner && owner.label !== 'none' && { owner: { label: owner.label, probation: Boolean(owner.probation) } }) } };
}

let running = null, again = false;
const SEV_RANK = { high: 0, warn: 1, info: 2 };
// never held back by LEEWAY_RADAR_MAX_ALERTS_PER_HOUR: a tampered ledger, a burst of denials, a spend spike
const NEVER_LIMITED = new Set(['ledger_unverified', 'denial_burst', 'spend_spike', 'link_guessing', 'sanctioned_address']);
const unlimited = (a) => a.severity === 'high' || NEVER_LIMITED.has(a.rule);
const bySeverity = (a, b) => (SEV_RANK[a.severity] ?? 3) - (SEV_RANK[b.severity] ?? 3) || a.maxSeq - b.maxSeq || a.rule.localeCompare(b.rule);
const queueEntry = ({ rule, key, severity, title, detail, seqs, evidenceCount, maxSeq, at, subject, pausedUntil }) => ({ rule, key, severity, title, detail, seqs, evidenceCount, maxSeq, at, ...(subject && { subject }), ...(pausedUntil && { pausedUntil }) });
/**
 * One radar pass (the server runs it after every ledger append and every minute): detect, deduplicate, pause when a
 * rule in LEEWAY_RADAR_PAUSE_ON fired, deliver, send the digest when it is due. Delivery goes highest severity first;
 * ledger_unverified, denial_burst, spend_spike (and any high alert) are never rate-limited; any other alert above
 * LEEWAY_RADAR_MAX_ALERTS_PER_HOUR is queued (not marked sent) and delivered on a later pass, in the same order.
 * Without `snapshot` the pass reads the ledger as the policy cache verified it (ledgerLive: new entries only) and runs the
 * rules incrementally (detectLive); with one, the full rules run over it. `send` is injectable for tests. Never throws.
 */
export async function check({ now = Date.now(), cfg = radarConfig, send = notifyOwner, snapshot } = {}) {
  if (running) { again = true; return running; }
  running = (async () => {
    const t = new Date(now).getTime();
    const snap = snapshot ?? ledgerLive();
    const res = { ledger: snap.ok ? { ok: true, entries: snap.count } : { ok: false, firstBadSeq: snap.firstBadSeq }, alerts: [], fresh: [], delivered: [], heldBack: 0, digest: null };
    try {
      res.alerts = !snap.ok ? [ledgerAlert(snap)] : snapshot ? detect({ now: t, cfg, snapshot: snap }) : detectLive({ now: t, cfg, live: snap });
      const queued = new Map(state.queue.map((a) => [a.key, a]));
      for (const a of res.alerts) {
        if (queued.has(a.key)) { queued.set(a.key, { ...a, pausedUntil: queued.get(a.key).pausedUntil }); continue; } // still waiting: send its newest version
        if (!isNewAlert(a, t, cfg)) continue;
        res.fresh.push(a);
        const pause = cfg.pauseOn.includes(a.rule) ? setRadarPause({ rules: [a.rule], minutes: cfg.pauseMin, seqs: a.seqs }, t) : null;
        if (pause) a.pausedUntil = pause.until;
      }
      const todo = [...queued.values(), ...res.fresh.filter((a) => !queued.has(a.key))].sort(bySeverity);
      const waiting = new Set(todo.map((a) => a.key));
      for (const a of todo) {
        state.deliveries = state.deliveries.filter((x) => t - x < HOUR);
        const pause = a.pausedUntil ? { until: a.pausedUntil } : null;
        const rec = { rule: a.rule, key: a.key, severity: a.severity, detail: a.detail, seqs: a.seqs, at: new Date(t).toISOString(), ...(pause && { pausedUntil: pause.until }) };
        if (!unlimited(a) && state.deliveries.length >= cfg.maxAlertsPerHour) {
          // held back: queued, not marked sent, delivered on a later pass
          if (!queued.has(a.key)) { rec.delivery = 'held back (rate limit), queued'; state.alerts = [...state.alerts, rec].slice(-100); res.heldBack++; queued.set(a.key, a); }
          continue;
        }
        state.deliveries.push(t);
        waiting.delete(a.key);
        const html = alertMessage(a, { pause, heldBack: waiting.size });
        let via = [];
        try { via = await send({ html, webhook: webhookAlert(a, pause) }); } catch { via = []; }
        rec.delivery = via?.length ? via.join(' + ') : (ownerChannels().length ? 'failed' : 'no channel configured');
        state.sent[a.key] = { at: t, maxSeq: a.maxSeq };
        queued.delete(a.key);
        res.delivered.push({ key: a.key, via, html });
        state.alerts = [...state.alerts, rec].slice(-100);
      }
      // the queue survives restarts (radar.json); a queued alert older than a week is dropped
      state.queue = [...queued.values()].filter((a) => !a.at || t - Date.parse(a.at) < 7 * DAY).sort(bySeverity).slice(-100).map(queueEntry);
      state.heldBack = state.queue.length;
      // the digest, once per UTC day at LEEWAY_RADAR_DIGEST_UTC_HOUR (not counted against the alert rate limit)
      if (cfg.digestHour != null && new Date(t).getUTCHours() === cfg.digestHour && state.lastDigestDay !== dayOf(t)) {
        state.lastDigestDay = dayOf(t);
        const d = digestMessage({ now: t, cfg, snapshot: snap });
        let via = [];
        try { via = await send({ html: d.html, webhook: d.webhook }); } catch { via = []; }
        res.digest = { ...d, via };
      }
      // forget dedup keys older than a week (beyond any lookback)
      for (const [k, v] of Object.entries(state.sent)) if (t - v.at > 7 * DAY) delete state.sent[k];
      saveState();
    } catch { /* the radar never breaks the server */ }
    return res;
  })();
  try { return await running; } finally {
    running = null;
    if (again) { again = false; setImmediate(() => { check({ cfg, send }).catch(() => {}); }); }
  }
}

let started = false;
/** Starts the radar in a server process: a pass after every ledger append (coalesced) and every minute. */
export function startRadar({ cfg = radarConfig } = {}) {
  if (started || !cfg.enabled) return false;
  started = true;
  loadState();
  let queued = false;
  const soon = () => { if (queued) return; queued = true; setImmediate(() => { queued = false; check({ cfg }).catch(() => {}); }); };
  onLedgerAppend(soon);
  onLedgerReverifyFailed(soon); // the background re-hash found the ledger changed under the cache
  setInterval(soon, 60_000).unref();
  soon();
  return true;
}

/* ---------------- read tools, CLI, dashboard ---------------- */

const thresholds = (cfg) => ({
  first_counterparty: { minUsd: cfg.newCounterpartyMinUsd },
  spend_spike: { factor: cfg.spikeFactor, minUsd: cfg.spikeMinUsd },
  denial_burst: { count: cfg.denialBurst, windowMin: cfg.denialWindowMin },
  limit_probing: { pct: cfg.nearLimitPct, count: cfg.nearLimitCount },
  new_contract_method: { minUsd: cfg.newMethodMinUsd },
  unusual_hours: cfg.quietHours.size ? { quietHoursUtc: [...cfg.quietHours].sort((a, b) => a - b) } : { learned: true, minHistory: cfg.unusualHourMinHistory },
  x402_price_change: { pct: cfg.priceChangePct },
  approvals_expired: { count: cfg.expiredApprovals },
  link_guessing: { count: LINK_GUESS_COUNT, windowMin: LINK_GUESS_WINDOW_MS / 60_000 },
});

/** radar_alerts: the alerts of the last `hours` (recomputed from the verified ledger), the pause and delivery status. */
export function radarAlerts({ hours, now = Date.now(), cfg = radarConfig, snapshot = ledgerSnapshot() } = {}) {
  const h = Math.min(168 * 4, Math.max(1, Number(hours) || cfg.lookbackHours));
  const pause = radarPause(now);
  if (!snapshot.ok) return { ...brokenLedger(snapshot), alerts: [ledgerAlert(snapshot)], pause };
  const alerts = detect({ now, hours: h, cfg, snapshot }).map(({ maxSeq, ...a }) => {
    const sent = state.sent[a.key];
    return { ...a, delivered: sent ? new Date(sent.at).toISOString() : null };
  });
  return {
    ok: true, hours: h, ledger: ledgerInfo(snapshot), alerts, pause,
    radar: { enabled: cfg.enabled, channels: ownerChannels(), pauseOn: cfg.pauseOn, pauseMin: cfg.pauseMin, digestUtcHour: cfg.digestHour, maxAlertsPerHour: cfg.maxAlertsPerHour, heldBack: state.heldBack, thresholds: thresholds(cfg) },
    note: 'Radar alerts never block anything unless the owner listed the rule in LEEWAY_RADAR_PAUSE_ON (then every action needs the owner for a while). Only the owner can change radar settings.',
  };
}

/**
 * The verified ledger as one agent sees it (multi-agent mode: the agent's tools report only its own entries, like
 * spending_report); the owner's radar and its alerts still run over the whole ledger. `agent` null: everything.
 */
export function snapshotFor(agent = null) {
  const s = ledgerSnapshot();
  return agent == null || !s.ok ? s : { ...s, entries: s.entries.filter((e) => (e.agentId ?? null) === agent) };
}

/** Data for /dashboard/radar. */
export function radarDashboardData({ days = 30, now = Date.now(), cfg = radarConfig } = {}) {
  const snapshot = ledgerSnapshot();
  const a = analyze({ days, now, snapshot });
  if (!a.ok) return { ...a, alerts: [ledgerAlert(snapshot)], pause: radarPause(now) };
  const r = radarAlerts({ hours: 7 * 24, now, cfg, snapshot });
  return { ...a, alerts: r.alerts, pause: r.pause, radar: r.radar, recentDeliveries: state.alerts.slice(-20).reverse() };
}

const bar = (v, max, w = 24) => '█'.repeat(max > 0 ? Math.round((v / max) * w) : 0) || (v > 0 ? '▏' : '');
/** Text for `leeway-mcp radar [--days N]`. */
export function formatRadar({ days = 7, now = Date.now(), cfg = radarConfig } = {}) {
  const snapshot = ledgerSnapshot();
  const a = analyze({ days, now, snapshot });
  if (!a.ok) return { ok: false, text: `Leeway radar\n\n  ✗ ${a.error}\n` };
  const L = [];
  L.push(`Leeway radar · last ${a.period.days} day(s) · ledger intact (${a.ledger.entries} entries, head ${a.ledger.head}…)`);
  if (a.ledger.warning) L.push(`  ! ${a.ledger.warning}`);
  L.push('', `  spent ${usd(a.totals.spentUsd)} in ${a.totals.spends} spend(s) · avg ${usd(a.totals.avgUsd)} · max ${usd(a.totals.maxUsd)} · ${a.totals.zeroValue} at $0`);
  const maxDay = maxOf(a.byDay.map((d) => d.spentUsd), 0);
  L.push('', '  by day');
  for (const d of a.byDay) L.push(`    ${d.day}  ${usd(d.spentUsd).padStart(10)}  ${String(d.count).padStart(4)}  ${bar(d.spentUsd, maxDay)}`);
  const table = (title, rows) => { if (!rows.length) return; L.push('', `  ${title}`); for (const g of rows.slice(0, 8)) L.push(`    ${short(g.key ?? g.counterparty).padEnd(26)} ${usd(g.spentUsd).padStart(10)}  ${String(g.count).padStart(4)}`); };
  table('top merchants', a.topMerchants);
  table('by chain', a.byChain);
  table('by tool', a.byTool);
  table('by asset', a.byAsset);
  const maxH = maxOf(a.hours.map((h) => h.actions), 0);
  L.push('', `  time of day (UTC, actions)  ${a.hours.map((h) => ' ▁▂▃▄▅▆▇█'[maxH ? Math.round((h.actions / maxH) * 8) : 0]).join('')}  00→23`);
  const ap = a.approvals;
  L.push('', `  approvals  ${ap.requested} requested · ${ap.approved} approved · ${ap.denied} denied · ${ap.used} used · ${ap.expiredUnused} expired unused · ${ap.pending} pending`);
  L.push(`  denials    ${a.denials.byPolicy} by policy${a.denials.byCounterparty.length ? ` (${a.denials.byCounterparty.slice(0, 4).map((d) => `${short(d.counterparty)} x${d.count}`).join(', ')})` : ''}`);
  if (a.guard.refused) L.push(`  guard      ${a.guard.refused} merchant target(s) refused (${Object.entries(a.guard.byClass).map(([k, n]) => `${k.replace('_', ' ')} x${n}`).join(', ')})${a.guard.byHost.length ? `: ${a.guard.byHost.slice(0, 4).map((d) => `${short(d.counterparty)} x${d.count}`).join(', ')}` : ''}`);
  L.push(`  grants     ${a.grants.created} created · ${a.grants.used.length} used${a.grants.used.length ? ` (${a.grants.used.map((g) => `${g.id} ${usd(g.spentUsd)}`).join(', ')})` : ''}`);
  L.push(`  sessions   ${a.sessions.started} started · ${a.sessions.ended} ended · ${a.sessions.used.length} used${a.sessions.used.length ? ` (${a.sessions.used.map((g) => `${g.id} ${usd(g.spentUsd)}`).join(', ')})` : ''}`);
  const alerts = detect({ now, hours: a.period.days * 24, cfg, snapshot });
  const pause = radarPause(now);
  L.push('', `  alerts (${a.period.days * 24}h): ${alerts.length}${pause ? ` · PAUSED until ${pause.until.slice(0, 16).replace('T', ' ')} UTC (${pause.rules.join(', ')})` : ''}`);
  for (const x of alerts.slice(-25)) L.push(`    [${x.severity.padEnd(4)}] ${x.rule.padEnd(20)} ${x.detail}  (seq ${x.seqs.slice(-8).join(', ')})`);
  return { ok: true, text: L.join('\n') + '\n', alerts };
}
