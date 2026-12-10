// What a budget session has left, as one line every surface shows the same way (my_budget, list_sessions, `session
// list`, the approval card and messages, the console): "$0.40 of $0.50 left (2 of 5 payments left)". Pure functions,
// no state: the numbers come from the session view (policy.js sessionView), which already subtracts payments in flight.

/** A USD amount with at least two decimals and at most six (sub-cent session caps stay exact): 0.4 -> "$0.40". */
export function usdText(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$?';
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

/** "S0123…: $0.40 of $0.50 left (2 of 5 payments left), max $0.10 per payment, ends 14:00 UTC" (status when not active). */
export function sessionLine(s) {
  if (!s || typeof s !== 'object') return '';
  const end = typeof s.expiresAt === 'string' ? `ends ${s.expiresAt.slice(0, 16).replace('T', ' ')} UTC` : '';
  const state = s.status && s.status !== 'active' ? ` [${String(s.status).replace(/_/g, ' ')}]` : '';
  return `${s.id}${state}: ${sessionLeftText(s)}, max ${usdText(s.maxUsdPerPayment)} per payment${end ? `, ${end}` : ''}`;
}
