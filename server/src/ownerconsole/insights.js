// Owner Console (PREVIEW) insights: an aggregated, size-capped summary of the last days of the ledger for the paired
// phone's Insights screen (docs/OWNER_CONSOLE.md "Insights"). OFF unless LEEWAY_CONSOLE_INSIGHTS=on (environment only).
// Display data only: it travels inside the state envelope (signed by the machine key, encrypted to the device key),
// nothing in it decides anything, and nothing new is stored anywhere. It is computed from the VERIFIED ledger only
// (ledgerexport.js verifiedSnapshot, cached while the file is unchanged); a ledger that does not verify sends no section.
//
// The figures follow ledgerexport.js: a spend is an entry with valueUsd and no kind (or kind mandate_used), money is
// summed as exact decimals (sumDecimal, centsHalfUp), days are UTC days (policy.js dayOf). Held = approval_requested
// (what waited for the owner), refused = policy_denied, x402_mcp_refused, x402_unsupported, outbound_refused.
// The Mini App's site/app/screens/insights/model.js aggregates a ledger file the same way; its tests check both agree.
import { verifiedSnapshot, sumDecimal, centsHalfUp, decimalString } from '../ledgerexport.js';

export const INSIGHTS_V = 1;
export const DAYS = 14;
export const TOP = 6, REASONS = 6, SESSIONS = 8, BIGGEST = 5;
/** The section's largest JSON size; above it the optional parts are dropped (sessions, then biggest, then reasons). */
export const INSIGHTS_MAX = 16 * 1024;
const DAY = 86_400_000;
const REFUSED = ['policy_denied', 'x402_mcp_refused', 'x402_unsupported', 'outbound_refused'];
const str = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, max);
const dec = (v) => (typeof v === 'number' ? decimalString(v) : '');
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const money = (exact) => ({ usd_exact: exact, usd: Number(centsHalfUp(exact)) });

/** 'on' | 'off' | 'bad' from LEEWAY_CONSOLE_INSIGHTS. Unset and 'off' are off; anything else but 'on' is a warning, and off. */
export function insightsSetting(env = process.env) {
  const v = String(env.LEEWAY_CONSOLE_INSIGHTS ?? '').trim().toLowerCase();
  if (v === 'on') return 'on';
  return v === '' || v === 'off' ? 'off' : 'bad';
}

const isSpend = (e) => typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');
const chainOf = (e) => (typeof e.chain === 'string' ? e.chain : typeof e.action?.chain === 'string' ? e.action.chain : / on ([a-z0-9-]+)/.exec(String(e.memo ?? ''))?.[1] ?? '');
const assetOf = (e) => (typeof e.asset === 'string' ? e.asset : (Array.isArray(e.action?.assets) ? e.action.assets : []).find((a) => typeof a === 'string' && !a.startsWith('0x') && a !== 'native') ?? '');
const cpOf = (e) => (typeof e.counterpartyExact === 'string' && e.counterpartyExact.toLowerCase() === e.counterparty ? e.counterpartyExact : e.counterparty ?? '');
const reasonsOf = (v) => (Array.isArray(v) ? v : []).filter((r) => typeof r === 'string' && r.trim()).map((r) => str(r, 160));
const refusalLabel = (kind) => ({ x402_mcp_refused: 'paid MCP server answer refused', x402_unsupported: 'x402 option not supported', outbound_refused: 'outbound guard refused the host' }[kind] ?? 'refused by policy');
const tms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
/** How an owner decision was given (the words the phone shows). */
export function channelOf(by) {
  const s = String(by ?? '');
  if (!s) return 'unrecorded';
  if (s === 'cli') return 'terminal';
  if (s.startsWith('cli:')) return 'approver key';
  if (s.startsWith('telegram')) return 'Telegram';
  if (s.startsWith('console')) return 'Owner Console';
  if (s === 'decision-link') return 'decision link';
  if (s === 'admin-http') return 'admin HTTP';
  return 'other';
}
const reasonKey = (s) => String(s).toLowerCase().replace(/0x[0-9a-f]{6,}/g, '0x…').replace(/[$€]?\d[\d,]*(?:\.\d+)?%?/g, '#').replace(/\s+/g, ' ').trim();
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
function topBy(items, key) {
  const m = new Map();
  for (const it of items) { const k = key(it) || '(none)'; const g = m.get(k) ?? { key: k, count: 0, values: [] }; g.count++; g.values.push(it.usd); m.set(k, g); }
  const all = [...m.values()].map(({ values, ...g }) => ({ ...g, ...money(sumDecimal(values)) })).sort((a, b) => b.usd - a.usd || b.count - a.count || a.key.localeCompare(b.key));
  if (all.length <= TOP) return all;
  const rest = all.slice(TOP - 1);
  return [...all.slice(0, TOP - 1), { key: 'Other', other: rest.length, count: rest.reduce((s, x) => s + x.count, 0), ...money(sumDecimal(rest.map((x) => x.usd_exact))) }];
}

/**
 * The insights section of `entries` (verified ledger entries) for the `days` UTC days up to `now`. Pure: tests call it
 * with generated ledgers. Every list is capped; text fields are cleaned and cut.
 */
export function insightsOf(entries, { now = Date.now(), days = DAYS } = {}) {
  const from = Date.parse(`${dayOf(now)}T00:00:00Z`) - (days - 1) * DAY;
  const paid = [], held = [], refused = [], sessions = [], decisions = new Map(), ended = new Set(), used = new Map();
  let stops = 0;
  // one pass; entries before the window still matter for decisions and session use only if they fall inside it, so
  // everything older than a day before the window is skipped (a request is decided within its expiry, minutes)
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const t = tms(e.at);
    if (t == null || t < from - DAY || t > now) continue;
    const agent = str(e.agentId ?? '', 32);
    if (isSpend(e)) {
      const p = { t, usd: dec(e.valueUsd), counterparty: str(cpOf(e), 120), chain: str(chainOf(e), 32), asset: str(assetOf(e), 32), amount: typeof e.amount === 'string' ? str(e.amount, 40) : '', agent, session: typeof e.session === 'string' ? e.session : '' };
      if (p.session) { const u = used.get(p.session) ?? { values: [], count: 0 }; u.values.push(p.usd); u.count++; used.set(p.session, u); }
      if (t >= from) paid.push(p);
    } else if (e.kind === 'approval_decided') { const id = String(e.approval ?? ''); if (id && !decisions.has(id)) decisions.set(id, { t, decision: e.decision === 'approve' ? 'approve' : 'deny', by: channelOf(e.by) }); }
    else if (e.kind === 'session_ended') ended.add(String(e.session ?? ''));
    else if (t < from) continue;
    else if (e.kind === 'approval_requested') held.push({ t, approval: String(e.approval ?? ''), usd: e.unpriced ? '' : dec(e.usd), reasons: reasonsOf(e.reasons), expires: tms(e.expiresAt) });
    else if (REFUSED.includes(e.kind)) refused.push({ t, usd: dec(e.usd), reasons: reasonsOf(e.reasons).length ? reasonsOf(e.reasons) : [refusalLabel(e.kind)] });
    else if (e.kind === 'session_started') sessions.push({ t, id: str(e.session ?? '', 40), budget: dec(e.maxUsdTotal), merchants: (Array.isArray(e.merchants) ? e.merchants : []).slice(0, 8).map((x) => str(x, 80)), expires: tms(e.expiresAt), maxPayments: Number.isSafeInteger(e.maxPayments) ? e.maxPayments : null });
    else if (e.kind === 'spend_stop') stops++;
  }
  let approved = 0, denied = 0, expired = 0, open = 0;
  const times = [], channels = new Map();
  for (const h of held) {
    const d = decisions.get(h.approval);
    if (!d) { if (h.expires != null && h.expires < now) expired++; else open++; continue; }
    if (d.decision === 'approve') approved++; else denied++;
    if (d.t >= h.t) times.push(d.t - h.t);
    channels.set(d.by, (channels.get(d.by) ?? 0) + 1);
  }
  const dayMap = new Map();
  const touch = (t) => { const k = dayOf(t); if (!dayMap.has(k)) dayMap.set(k, { paid: 0, held: 0, refused: 0, values: [] }); return dayMap.get(k); };
  for (const p of paid) { const d = touch(p.t); d.paid++; d.values.push(p.usd); }
  for (const x of held) touch(x.t).held++;
  for (const x of refused) touch(x.t).refused++;
  const dayRows = [];
  if (dayMap.size) for (let t = from; t <= now; t += DAY) { const k = dayOf(t), d = dayMap.get(k); dayRows.push(d ? { day: k, paid: d.paid, held: d.held, refused: d.refused, ...money(sumDecimal(d.values)) } : { day: k, paid: 0, held: 0, refused: 0, usd_exact: '0', usd: 0 }); }
  const rmap = new Map();
  for (const [list, as] of [[held, 'held'], [refused, 'refused']]) for (const e of list) for (const r of new Set(e.reasons)) { const k = `${as}:${reasonKey(r)}`; const g = rmap.get(k) ?? { text: r, as, count: 0 }; g.count++; g.text = r; rmap.set(k, g); }
  const heldPriced = held.filter((x) => x.usd !== '');
  const section = {
    v: INSIGHTS_V, days_window: days, from: new Date(from).toISOString(),
    totals: {
      paid: { count: paid.length, ...money(sumDecimal(paid.map((p) => p.usd))) },
      held: { count: held.length, ...money(sumDecimal(heldPriced.map((x) => x.usd))), unpriced: held.length - heldPriced.length, approved, denied, expired, open },
      refused: { count: refused.length, ...money(sumDecimal(refused.map((x) => x.usd))) },
      stops,
    },
    days: dayRows,
    by: { merchant: topBy(paid, (p) => p.counterparty), chain: topBy(paid, (p) => p.chain), asset: topBy(paid, (p) => p.asset), agent: topBy(paid, (p) => p.agent || 'default') },
    reasons: [...rmap.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, REASONS),
    approvals: { decided: approved + denied, approved, denied, expired, open, median_ms: median(times), by: [...channels].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count) },
    sessions: sessions.slice(-SESSIONS).reverse().map((s) => { const u = used.get(s.id); return { id: s.id, merchants: s.merchants, started: s.t, budget_exact: s.budget || null, budget: s.budget ? Number(centsHalfUp(s.budget)) : null, ...money(sumDecimal(u?.values ?? [])), payments: u?.count ?? 0, max_payments: s.maxPayments, status: ended.has(s.id) ? 'ended' : s.expires != null && s.expires < now ? 'expired' : s.expires != null ? 'open' : 'unknown' }; }),
    biggest: [...paid].sort((a, b) => Number(centsHalfUp(b.usd)) - Number(centsHalfUp(a.usd)) || b.t - a.t).slice(0, BIGGEST).map((p) => ({ t: p.t, counterparty: p.counterparty, chain: p.chain, asset: p.asset, amount: p.amount, agent: p.agent, ...money(p.usd || '0') })),
  };
  return capSize(section);
}

/** Keeps the section under INSIGHTS_MAX: drops the optional parts in order and says which (`dropped`). */
export function capSize(section) {
  const size = (x) => Buffer.byteLength(JSON.stringify(x));
  const dropped = [];
  for (const k of ['sessions', 'biggest', 'reasons']) {
    if (size(section) <= INSIGHTS_MAX) break;
    section[k] = []; dropped.push(k);
  }
  if (size(section) > INSIGHTS_MAX) { section.by = { merchant: section.by.merchant.slice(0, 3), chain: [], asset: [], agent: [] }; dropped.push('by'); }
  return dropped.length ? { ...section, dropped } : section;
}

/**
 * The section for the state body, or undefined (no key at all) when insights are off or the ledger does not verify.
 * Never throws: a failure here must not cost the phone its state.
 */
export function stateInsights({ now = Date.now(), env = process.env, snapshot = null } = {}) {
  if (insightsSetting(env) !== 'on') return undefined;
  try {
    const s = snapshot ?? verifiedSnapshot();
    if (!s?.ok || !Array.isArray(s.entries)) return undefined;
    return insightsOf(s.entries, { now });
  } catch { return undefined; }
}
