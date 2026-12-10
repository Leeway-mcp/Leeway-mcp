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
