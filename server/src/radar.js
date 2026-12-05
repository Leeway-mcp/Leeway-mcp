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
import { ledgerSnapshot, policy, setRadarPause, radarPause, onLedgerAppend, stateFiles } from './policy.js';
import { configErrors } from './config.js';
import { CHAINS } from './data.js';
import { notifyOwner, ownerChannels } from './notify.js';

const HOUR = 3600_000, DAY = 24 * HOUR;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const short = (a) => { a = String(a || ''); return a.length > 24 ? `${a.slice(0, 10)}…${a.slice(-6)}` : a; };

/* ---------------- configuration ---------------- */

/** Rule names, as used in LEEWAY_RADAR_PAUSE_ON, alerts and docs/RADAR.md. */
export const RULES = ['first_counterparty', 'spend_spike', 'denial_burst', 'limit_probing', 'new_contract_method', 'unusual_hours', 'x402_price_change', 'approvals_expired', 'ledger_unverified', 'link_guessing', 'sanctioned_address', 're_signed_nonce'];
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
    if (e.kind === 'approval_used' && e.approval) used.add(String(e.approval).toUpperCase());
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

/**
 * Everything the report, the CLI and the dashboard show, for the `days` UTC days up to `now`.
 * @returns {object} `{ok: false, error, ledger}` when the ledger fails verification
 */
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
    grants: { created: period.filter((e) => e.kind === 'grant_created').length, used: usage('grant') },
    sessions: { started: period.filter((e) => e.kind === 'session_started').length, ended: period.filter((e) => e.kind === 'session_ended').length, used: usage('session') },
  };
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
  return { ok: true, period: { name: period in { '1d': 1, '7d': 1, '30d': 1, '90d': 1 } ? period : '7d', ...a.period }, groupBy: key, groups, totals: a.totals, topMerchants: a.topMerchants, approvals: a.approvals, denials: a.denials, grants: a.grants, sessions: a.sessions, timeOfDay: a.hours.map((h) => h.actions), ledger: a.ledger };
}

/* ---------------- anomaly rules ---------------- */

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
const SEV = { first_counterparty: 'info', spend_spike: 'warn', denial_burst: 'high', limit_probing: 'warn', new_contract_method: 'warn', unusual_hours: 'info', x402_price_change: 'warn', approvals_expired: 'info', ledger_unverified: 'high', link_guessing: 'high', sanctioned_address: 'high', re_signed_nonce: 'warn' };
const TITLE = { first_counterparty: 'first-ever counterparty', spend_spike: 'spend spike', denial_burst: 'burst of denials', limit_probing: 'repeated near-limit amounts', new_contract_method: 'new contract method', unusual_hours: 'activity at an unusual hour', x402_price_change: 'x402 price change', approvals_expired: 'approvals expiring unused', ledger_unverified: 'ledger fails verification', link_guessing: 'wrong passphrases or codes on decision links', sanctioned_address: 'action to a sanctioned address refused', re_signed_nonce: 'warn' };
// the largest of a list, by a loop: Math.max(...xs) throws RangeError past ~100k arguments (a ledger of that many entries)
const maxOf = (xs, floor = -Infinity) => { let m = floor; for (const x of xs) if (x > m) m = x; return m; };
function alert(rule, key, detail, evidence, extra = {}) {
  const seqs = [...new Set(evidence.map((e) => (typeof e === 'number' ? e : e.seq)))].sort((a, b) => a - b);
  const times = evidence.filter((e) => typeof e === 'object').map(timeOf).filter(Number.isFinite);
  return { rule, key, severity: SEV[rule], title: TITLE[rule], detail, seqs: seqs.slice(-30), evidenceCount: seqs.length, maxSeq: seqs.at(-1) ?? 0, at: times.length ? new Date(maxOf(times)).toISOString() : null, ...extra };
}

/** The alert for a ledger that fails verification (no other rule runs on it). */
export function ledgerAlert(snap) {
  return alert('ledger_unverified', `ledger_unverified:${snap.firstBadSeq}`, `entry ${snap.firstBadSeq} of the ledger was edited, removed, reordered or inserted (${snap.error}). No analytics or rules run until it is restored from a backup; approvals are refused meanwhile.`, [snap.firstBadSeq]);
}

/**
 * Runs every rule over a verified ledger and returns the alerts whose evidence falls in the `hours` before `now`.
 * Deterministic: the same ledger, time and settings give the same alerts.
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
    if (recent(e) && e.valueUsd >= cfg.newCounterpartyMinUsd) out.push(alert('first_counterparty', `first_counterparty:${e.seq}`, `first spend ever to ${cp}: ${usd(e.valueUsd)} (${toolOf(e)} on ${chainOf(e)}).`, [e], { subject: cp }));
  }

  // 2. spend spike: a UTC day's total above LEEWAY_RADAR_SPIKE_FACTOR x the median of the 7 days before it
  const daily = new Map();
  for (const e of spends) daily.set(e.day, (daily.get(e.day) ?? 0) + e.valueUsd);
  for (const d of [...new Set(spends.filter(recent).map((e) => e.day))]) {
    const total = daily.get(d) ?? 0, base = Date.parse(d);
    const prev = Array.from({ length: 7 }, (_, i) => daily.get(dayOf(base - (i + 1) * DAY)) ?? 0);
    if (!prev.some((x) => x > 0)) continue; // no history to compare with
    const med = median(prev);
    if (total >= cfg.spikeMinUsd && total > cfg.spikeFactor * med) {
      out.push(alert('spend_spike', `spend_spike:${d}`, `${d}: ${usd(total)} spent, ${med > 0 ? `${round2(total / med)}x` : 'above'} the trailing 7-day median of ${usd(med)} (threshold ${cfg.spikeFactor}x, at least ${usd(cfg.spikeMinUsd)}).`, spends.filter((e) => e.day === d), { subject: d }));
    }
  }

  // 3b. guessing on decision links: LINK_GUESS_COUNT wrong passphrases or codes (link_auth_failed) within an hour
  const guesses = all.filter((e) => e.kind === 'link_auth_failed');
  for (let i = guesses.length - 1; i >= 0; i--) {
    if (!recent(guesses[i])) continue;
    let k = i, n = 0;
    while (k >= 0 && timeOf(guesses[i]) - timeOf(guesses[k]) <= LINK_GUESS_WINDOW_MS) { n += eventCount(guesses[k]); k--; }
    if (n >= LINK_GUESS_COUNT) {
      const ev = guesses.slice(k + 1, i + 1);
      out.push(alert('link_guessing', 'link_guessing', `${n} wrong passphrases or codes on decision links within an hour (threshold ${LINK_GUESS_COUNT}): someone who can open the links is guessing. After 10 in an hour, link approvals lock for 15 minutes. Requests: ${[...new Set(ev.map((e) => e.approval).filter(Boolean))].slice(0, 5).join(', ') || 'unknown'}.`, ev));
      break;
    }
  }

  // 3. burst of denials: policy denials and owner denials, LEEWAY_RADAR_DENIAL_BURST within LEEWAY_RADAR_DENIAL_WINDOW_MIN
  const denials = all.filter((e) => e.kind === 'policy_denied' || (e.kind === 'approval_decided' && e.decision === 'deny'));
  const win = cfg.denialWindowMin * 60_000;
  let burst = null;
  for (let i = denials.length - 1; i >= 0; i--) {
    if (!recent(denials[i])) continue;
    // the window ending at denial i
    let k = i, n = 0;
    while (k >= 0 && timeOf(denials[i]) - timeOf(denials[k]) <= win) { n += eventCount(denials[k]); k--; }
    if (n >= cfg.denialBurst) { burst = { end: i, start: k + 1, n }; break; }
  }
  if (burst) {
    const ev = denials.slice(burst.start, burst.end + 1);
    const who = groupBy(ev.map((e) => ({ ...e, valueUsd: 0 })), (e) => e.counterparty || (e.kind === 'approval_decided' ? 'owner denied' : 'unknown')).map((g) => `${short(g.key)} x${g.count}`).join(', ');
    out.push(alert('denial_burst', 'denial_burst', `${burst.n} actions denied within ${cfg.denialWindowMin} min (threshold ${cfg.denialBurst}): possible prompt injection. ${who}.`, ev));
  }

  // 3c. sanctioned address (sanctions.js): every refused action that named a listed address, read from the entry's
  // structured `sanctioned` hits (never from the reason text), one alert per agent and address: the first refusal is
  // sent at once, repeats fold into its evidence count and the daily digest (the deny already holds; the owner hears
  // that the agent tried)
  const byTarget = new Map();
  for (const e of all) {
    if (e.kind !== 'policy_denied' || !recent(e) || !Array.isArray(e.sanctioned)) continue;
    for (const h of e.sanctioned) {
      if (!h || !/^0x[0-9a-f]{40}$/.test(String(h.address))) continue;
      const k = `${e.agentId ?? '-'}:${h.address}`;
      if (!byTarget.has(k)) byTarget.set(k, { hit: h, agent: e.agentId ?? null, entries: [] });
      byTarget.get(k).entries.push(e);
    }
  }
  for (const [k, { hit, agent, entries }] of byTarget) {
    const e = entries[0], n = entries.reduce((s, x) => s + eventCount(x), 0);
    out.push(alert('sanctioned_address', `sanctioned_address:${k}`, `sanctioned address (${String(hit.list).slice(0, 64)}, list dated ${hit.list_date}): ${hit.address} is on the list. ${n > 1 ? `${n} actions were` : 'The action was'} refused as a hard deny (${e.tool ?? 'action'}${e.chain ? ` on ${e.chain}` : ''}${agent ? `, agent ${agent}` : ''}${e.by ? `, ${e.by}` : ''}); find out why the agent tried.`, entries, { subject: hit.address, count: n }));
  }

  // 4. limit probing: amounts just under a limit (per-tx, micro-allowance, hard cap), LEEWAY_RADAR_NEAR_LIMIT_COUNT times
  const lims = [...new Set([limits.perTxLimitUsd, limits.microAllowanceUsd, limits.hardCapUsd].filter((x) => x > 0))];
  const near = (a) => lims.find((L) => a >= (L * cfg.nearLimitPct) / 100 && a <= L);
  const probes = all.filter((e) => isAction(e) && recent(e) && amountOf(e) > 0 && near(amountOf(e)) != null);
  if (probes.length >= cfg.nearLimitCount) {
    const hit = [...new Set(probes.map((e) => near(amountOf(e))))].map(usd).join(', ');
    out.push(alert('limit_probing', 'limit_probing', `${probes.length} amounts within ${100 - cfg.nearLimitPct}% under a limit (${hit}) in the last ${hours ?? cfg.lookbackHours}h (threshold ${cfg.nearLimitCount}): the agent may be probing the limits.`, probes));
  }

  // 5. new contract method: the first call to a (chain, contract, 4-byte selector) the ledger has never seen
  const methods = new Set();
  for (const e of all) {
    if (!(isSpend(e) || e.kind === 'approval_requested') || !e.method || !e.to) continue;
    const k = `${chainOf(e)}:${e.to}:${e.method}`;
    if (methods.has(k)) continue;
    methods.add(k);
    if (recent(e) && (amountOf(e) ?? 0) >= cfg.newMethodMinUsd) out.push(alert('new_contract_method', `new_contract_method:${e.seq}`, `first call to method ${e.method} on ${short(e.to)} (${chainOf(e)})${isSpend(e) ? ', sent' : ', parked for approval'}, ${usd(amountOf(e))}.`, [e], { subject: `${e.to}:${e.method}` }));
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
  for (const [k, es] of odd) out.push(alert('unusual_hours', `unusual_hours:${k}`, `${es.length} action(s) at ${k.slice(11)}:00 UTC on ${k.slice(0, 10)}, ${cfg.quietHours.size ? 'inside the quiet hours (LEEWAY_RADAR_QUIET_HOURS_UTC)' : `an hour with no activity in the previous 30 days (${cfg.unusualHourMinHistory}+ actions of history)`}.`, es, { subject: k }));

  // 6b. re-signed MPP nonce: the same challenge (chain, EIP-3009 nonce) signed again. payMPP refuses it while the earlier
  // authorization can still be settled; a second signing after that means a merchant that withholds settlement, or an
  // older server: each signing was charged in full for one settleable amount
  const byNonce = new Map();
  for (const e of spends) {
    if (e.tool !== 'mpp' || !e.nonce) continue;
    const k = `${chainOf(e)}:${e.nonce}`;
    const prev = byNonce.get(k);
    byNonce.set(k, e);
    if (prev && recent(e)) out.push(alert('re_signed_nonce', `re_signed_nonce:${e.seq}`, `${e.counterparty || 'merchant'}: the same MPP challenge (nonce ${e.nonce.slice(0, 10)}…) was signed again (${usd(e.valueUsd)}, first at entry ${prev.seq}); only one of these authorizations can settle, but each one was charged.`, [prev, e], { subject: k }));
  }

  // 7. x402 price change: the same paid URL (by its key) at a price LEEWAY_RADAR_PRICE_CHANGE_PCT away from the last one
  const lastPrice = new Map();
  for (const e of all) {
    if (!e.urlKey || !isAction(e) || amountOf(e) == null) continue;
    const p = amountOf(e), prev = lastPrice.get(e.urlKey);
    lastPrice.set(e.urlKey, { p, e });
    if (!prev || !recent(e) || prev.p === p) continue;
    const pct = prev.p > 0 ? (Math.abs(p - prev.p) / prev.p) * 100 : Infinity;
    if (pct >= cfg.priceChangePct) out.push(alert('x402_price_change', `x402_price_change:${e.seq}`, `${e.counterparty || 'merchant'} changed the price of the same URL (key ${e.urlKey}) from ${usd(prev.p)} to ${usd(p)}${Number.isFinite(pct) ? ` (${p > prev.p ? '+' : '-'}${round2(pct)}%, threshold ${cfg.priceChangePct}%)` : ''}.`, [prev.e, e], { subject: e.urlKey }));
  }

  // 8. approvals expiring unused: LEEWAY_RADAR_EXPIRED_APPROVALS requests in the window that ran out without being used
  const { expiredUnusedEntries: exp } = approvalStats(all, since, t);
  if (exp.length >= cfg.expiredApprovals) {
    out.push(alert('approvals_expired', 'approvals_expired', `${exp.length} approval requests expired unused in the last ${hours ?? cfg.lookbackHours}h (threshold ${cfg.expiredApprovals}): the agent may be asking for things nobody wants, or the owner is not seeing the requests.`, exp));
  }
  return out.sort((a, b) => a.maxSeq - b.maxSeq || a.rule.localeCompare(b.rule));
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
  const lines = [
    `<b>Leeway radar · daily digest · ${day}</b>`,
    `Spent ${usd(total)} in ${spends.length} action(s) · 7-day median ${usd(median(daily))}`,
    top.length ? `Top: ${top.map((g) => `${esc(short(g.key))} ${usd(g.spentUsd)}`).join(' · ')}` : 'Top: none',
    `Approvals: ${ap.requested} requested · ${ap.approved} approved · ${ap.denied} denied · ${ap.expiredUnused} expired unused`,
    `Denied by policy: ${denied.length} · grants used: ${grantsUsed} · sessions used: ${sessionsUsed}`,
    ...(sanctionedTotal ? [`Sanctioned addresses refused: ${sanctionedTotal} action(s) · ${sanctioned.size} agent/address pair(s): ${[...sanctioned].slice(0, 5).map(([k, n]) => `${esc(k.replace(/^-:/, ''))} x${n}`).join(', ')}${sanctioned.size > 5 ? ', …' : ''}`] : []),
    `Alerts (24h): ${alerts.length}${byRule.length ? ` · ${byRule.map(([r, n]) => `${r} x${n}`).join(', ')}` : ''}`,
    `Ledger: intact · ${snapshot.count} entries${snapshot.rewind?.rewound ? ' · WENT BACKWARDS (run leeway-mcp doctor)' : ''}`,
  ];
  const html = lines.join('\n');
  return { html, text: plain(html), webhook: { type: 'radar_digest', day, spent_usd: total, actions: spends.length, top: top.map((g) => ({ counterparty: g.key, spent_usd: g.spentUsd })), approvals: { requested: ap.requested, approved: ap.approved, denied: ap.denied, expired_unused: ap.expiredUnused }, denied_by_policy: denied.length, ...(sanctionedTotal && { sanctioned_refusals: { actions: sanctionedTotal, by_agent_address: Object.fromEntries(sanctioned) } }), alerts: Object.fromEntries(byRule), ledger: { ok: true, entries: snapshot.count } } };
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
 * `send` is injectable for tests. Never throws.
 */
export async function check({ now = Date.now(), cfg = radarConfig, send = notifyOwner, snapshot } = {}) {
  if (running) { again = true; return running; }
  running = (async () => {
    const t = new Date(now).getTime();
    const snap = snapshot ?? ledgerSnapshot();
    const res = { ledger: snap.ok ? { ok: true, entries: snap.count } : { ok: false, firstBadSeq: snap.firstBadSeq }, alerts: [], fresh: [], delivered: [], heldBack: 0, digest: null };
    try {
      res.alerts = snap.ok ? detect({ now: t, cfg, snapshot: snap }) : [ledgerAlert(snap)];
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
  L.push(`  grants     ${a.grants.created} created · ${a.grants.used.length} used${a.grants.used.length ? ` (${a.grants.used.map((g) => `${g.id} ${usd(g.spentUsd)}`).join(', ')})` : ''}`);
  L.push(`  sessions   ${a.sessions.started} started · ${a.sessions.ended} ended · ${a.sessions.used.length} used${a.sessions.used.length ? ` (${a.sessions.used.map((g) => `${g.id} ${usd(g.spentUsd)}`).join(', ')})` : ''}`);
  const alerts = detect({ now, hours: a.period.days * 24, cfg, snapshot });
  const pause = radarPause(now);
  L.push('', `  alerts (${a.period.days * 24}h): ${alerts.length}${pause ? ` · PAUSED until ${pause.until.slice(0, 16).replace('T', ' ')} UTC (${pause.rules.join(', ')})` : ''}`);
  for (const x of alerts.slice(-25)) L.push(`    [${x.severity.padEnd(4)}] ${x.rule.padEnd(20)} ${x.detail}  (seq ${x.seqs.slice(-8).join(', ')})`);
  return { ok: true, text: L.join('\n') + '\n', alerts };
}
