// What a budget session has left, as one line every surface shows the same way (my_budget, list_sessions, `session
// list`, the approval card and messages, the console): "$0.40 of $0.50 left (2 of 5 payments left)". Pure functions,
// no state: the numbers come from the session view (policy.js sessionView), which already subtracts payments in flight.

/**
 * A USD amount with at least two decimals and at most six (sub-cent session caps stay exact): 0.4 -> "$0.40". Never
 * misleading at the edges: a positive amount below $0.000001 reads "under $0.000001" (not "$0.00"), and an amount of a
 * trillion or more is written in scientific notation (toFixed would switch to it unannounced above 1e21).
 */
export function usdText(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$?';
  if (n > 0 && n < 0.0000005) return 'under $0.000001';
  if (n >= 1e12) return `$${n.toExponential(3)}`;
  const [i, f = ''] = Math.max(0, n).toFixed(6).replace(/0+$/, '').split('.');
  return `$${i}.${f.padEnd(2, '0')}`;
}

/** "$0.40 of $0.50 left (2 of 5 payments left)", or "(3 payments made, no payment count limit)" without a count. */
export function sessionLeftText(s) {
  if (!s || typeof s !== 'object') return '';
  const money = `${usdText(s.remainingUsd)} of ${usdText(s.maxUsdTotal)} left`;
  if (s.maxPayments == null) {
    const n = Number(s.payments) || 0;
    return `${money} (${n} payment${n === 1 ? '' : 's'} made, no payment count limit)`;
  }
  return `${money} (${Number(s.paymentsLeft) || 0} of ${s.maxPayments} payments left)`;
}

/**
 * "S0123…: $0.40 of $0.50 left (2 of 5 payments left), max $0.10 per payment, ends 14:00 UTC". A session that is not
 * active shows its state and what was used, never "left" (an ended or expired session covers nothing more): "S0123…
 * [ended]: covers nothing more ($0.10 of $0.50 used in 1 payment)".
 */
export function sessionLine(s) {
  if (!s || typeof s !== 'object') return '';
  if (s.status && s.status !== 'active') {
    const n = Number(s.payments) || 0;
    const usedUsd = Number.isFinite(Number(s.spentUsd)) ? Number(s.spentUsd) : Math.max(0, Number(s.maxUsdTotal) - Number(s.remainingUsd));
    return `${s.id} [${String(s.status).replace(/_/g, ' ')}]: covers nothing more (${usdText(usedUsd)} of ${usdText(s.maxUsdTotal)} used in ${n} payment${n === 1 ? '' : 's'})`;
  }
  const end = typeof s.expiresAt === 'string' ? `ends ${s.expiresAt.slice(0, 16).replace('T', ' ')} UTC` : '';
  return `${s.id}: ${sessionLeftText(s)}, max ${usdText(s.maxUsdPerPayment)} per payment${end ? `, ${end}` : ''}`;
}

// A merchant label in a recap, cleaned again wherever it is shown (a recap can also come from another server's answer,
// `approve --remote`): control, format (bidi, zero-width) and line-separator characters removed, one bounded line.
const recapLabel = (v) => { const s = String(v ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim(); return (s.length > 40 ? `${s.slice(0, 39)}…` : s) || '?'; };
/** Items a recap line lists at most (policy.js SESSION_RECAP_ITEMS); the rest read "+N more". */
export const RECAP_LINE_ITEMS = 9;
/** Characters a recap line takes at most (after a channel's escaping, when the caller's `fits` measures that). */
export const RECAP_LINE_MAX = 600;

/**
 * What a budget session already bought, as one line every approval surface shows the same way (the recap policy.js
 * sessionsForHost attaches to a session): "Bought under S0123…: 10 payments, $2.50 in all ·
 * last 9, newest first (UTC): news.example $0.25 14:05 ×9; +1 more". Times are UTC (HH:MM, with MM-DD when an item is on
 * an earlier day than the newest one); consecutive items that read the same are written once with a count. While
 * payments under the session are held and not settled yet (`in_flight`), the head says so ("; $0.10 held for 1 payment
 * not settled yet"), as the session's "left" already subtracts them. Null when there is nothing to show.
 *
 * Bounded without losing its meaning: while the line does not `fit` (default: at most RECAP_LINE_MAX characters), the
 * oldest listed item is dropped and counted in "+N more", so the count, the total and the "+N more" tail are always
 * shown and no channel has to cut the line. A surface that escapes the line passes a `fits` that measures the escaped
 * form (content.js recapFits).
 */
export function recapText(r, { fits = (t) => t.length <= RECAP_LINE_MAX } = {}) {
  if (!r || typeof r !== 'object') return null;
  const n0 = Number(r.payments), f0 = Number(r.in_flight);
  const n = Number.isSafeInteger(n0) && n0 > 0 ? n0 : 0;
  // payments held under the session and not recorded yet (policy.js sessionRecap: open reservations, claims)
  const held = Number.isSafeInteger(f0) && f0 > 0 ? f0 : 0;
  if (!n && !held) return null;
  const items = (Array.isArray(r.items) ? r.items : []).filter((x) => x && typeof x === 'object').slice(0, RECAP_LINE_ITEMS);
  const iso = (x) => (typeof x?.at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(x.at) ? x.at : null);
  const day0 = iso(items[0])?.slice(0, 10) ?? null;
  const when = (x) => { const t = iso(x); return t ? ` ${t.slice(0, 10) === day0 ? '' : `${t.slice(5, 10)} `}${t.slice(11, 16)}` : ''; };
  const id = typeof r.session === 'string' && /^S[0-9A-F]{16}$/.test(r.session) ? r.session : 'this session';
  const head = `Bought under ${id}: ${n} payment${n === 1 ? '' : 's'}, ${usdText(r.spent_usd)} in all${held ? `; ${usdText(r.in_flight_usd)} held for ${held} payment${held === 1 ? '' : 's'} not settled yet` : ''}`;
  const texts = items.map((x) => `${recapLabel(x.merchant)} ${usdText(x.usd)}${when(x)}`);
  // the line with the newest k items: consecutive items that read the same (merchant, amount and minute) are written
  // once with a count ("news.example $0.25 14:05 ×9"); the rest are counted in "+N more"
  const line = (k) => {
    const more = Math.max(0, n - k);
    if (!k) return items.length && more ? `${head} · +${more} more` : head;
    const runs = [];
    for (const t of texts.slice(0, k)) { if (runs.at(-1)?.t === t) runs.at(-1).k++; else runs.push({ t, k: 1 }); }
    return `${head} · last ${k}, newest first (UTC): ${runs.map((x) => (x.k > 1 ? `${x.t} ×${x.k}` : x.t)).join('; ')}${more ? `; +${more} more` : ''}`;
  };
  for (let k = items.length; k > 0; k--) { const t = line(k); if (fits(t)) return t; }
  return line(0);
}

/**
 * The recap line of an approval request (approvals.js `sessions`: the one session that carries a recap), or null.
 * `opts.fits` as in recapText.
 */
export function approvalRecapText(a, opts) {
  const s = Array.isArray(a?.sessions) ? a.sessions.slice(0, 3).find((x) => x && typeof x === 'object' && x.recap) : null;
  return s ? recapText(s.recap, opts) : null;
}
