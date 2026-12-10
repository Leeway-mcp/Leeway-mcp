// `leeway-mcp session suggest`: proposes budget sessions from the verified ledger. Read-only: it reads the ledger
// (policy.js ledgerSnapshot: every line's hash chain checked, plus the head marker) and prints, for each x402 merchant
// host the owner approved repeatedly, the narrowest session that would have covered those payments, as the exact
// `leeway-mcp session start` command. It starts nothing, writes nothing and never runs the command.
//
// What counts (and what an agent cannot steer):
// - only spends the OWNER approved one by one: a spend entry charged to an owner approval (`approval` set, approvedBy
//   approval:<id>) whose approval_decided entry says approve. Micro-allowance spends (approvedBy policy), spends under a
//   grant, a session or an intent mandate, and anything the agent merely proposed never count;
// - only x402 / MPP payments (the only payments a session can cover), not paid MCP tool calls (their own pins);
// - a host is left out (with the reason printed) when it is internationalised (punycode), looks like another host the
//   ledger knows, was flagged by x402 Endpoint Facts, changed the price of the same URL, had a payment refused by the
//   policy or a request denied by the owner, is on the denylist, already has an active session, or was approved fewer
//   than MIN_APPROVALS times;
// - the terms come from the payments themselves: per-payment cap = the largest approved payment, and budget and count =
//   the most approved in any window of the session's length. Capped by the server's session and grant limits. Never a
//   wildcard: one exact host per session.
// The ledger refuses when it is empty, fails verification or went backwards: no suggestion is built on it.
import { normSessionMerchant } from './hosts.js';
import { usdText } from './sessiontext.js';

export const MIN_APPROVALS = 3;
export const DEFAULT_DAYS = 14;
export const DEFAULT_HOURS = 8;
const HOUR_MS = 3600_000;
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const ceilCents = (n) => Math.ceil(round6(n) * 100 - 1e-9) / 100; // a budget rounded up to a cent: never below what was approved

/** Why the ledger cannot be used for a suggestion (snapshot from policy.js ledgerSnapshot), or null. */
export function ledgerRefusal(snap) {
  if (!snap || typeof snap !== 'object') return 'the ledger could not be read';
  if (snap.unreadable) return `the ledger could not be read (${snap.error ?? 'unreadable'})`;
  if (!snap.ok) return `the ledger fails verification (entry ${snap.firstBadSeq}: ${snap.error}): no suggestion is built on it. Check ${snap.file} (\`leeway-mcp ledger verify\`)`;
  if (snap.rewind?.rewound) return `the ledger went backwards (${snap.rewind.detail}): no suggestion is built on it. Restore it from a backup or run \`leeway-mcp ledger acknowledge-rewind\``;
  if (!snap.count || !Array.isArray(snap.entries) || !snap.entries.length) return 'the ledger is empty: there are no owner-approved payments to learn from yet';
  return null;
}

// Confusable-folded spelling of a host, to catch look-alikes that a person reads as the same name.
const skeleton = (h) => h.toLowerCase().replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/[0]/g, 'o').replace(/[1il|]/g, 'l').replace(/[5]/g, 's').replace(/-/g, '');
function editDistanceAtMost1(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
const bare = (h) => String(h).replace(/:\d+$/, '');
/** The other known host `h` looks like (same skeleton, or one character apart), or null. */
export function lookalikeHost(h, known) {
  const a = bare(h);
  for (const k of known) {
    const b = bare(k);
    if (b === a) continue;
    if (skeleton(a) === skeleton(b) || (a.length >= 6 && editDistanceAtMost1(a, b))) return k;
  }
  return null;
}

const ownerApprovedSpend = (e, decided) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && !e.kind && !e.grant && !e.session && !e.mandate
  && typeof e.approval === 'string' && /^approval:/.test(String(e.approvedBy ?? '')) && decided.get(e.approval) === 'approve'
  && (e.tool === 'x402' || e.tool === 'mpp') && e.via !== 'mcp';

/**
 * The suggestions for `entries` (verified ledger entries, oldest first).
 * @param {object} o
 * @param {object[]} o.entries
 * @param {number} [o.now]
 * @param {number} [o.days]     look back this many days
 * @param {number} [o.hours]    session length to propose (capped by limits.sessionMaxHours)
 * @param {{sessionMaxHours: number, maxUsd: number, denylist?: string[]}} o.limits
 * @param {{merchants: string[], agentId?: string|null, id: string}[]} [o.activeSessions]
 * @returns {{suggestions: object[], skipped: {host: string, agent: string|null, reason: string}[], window: {from: string, to: string, days: number}, counted: number}}
 */
export function suggestSessions({ entries, now = Date.now(), days = DEFAULT_DAYS, hours = DEFAULT_HOURS, limits, activeSessions = [] }) {
  const since = now - days * 24 * HOUR_MS;
  const h = Math.min(Math.max(1, Number(hours) || DEFAULT_HOURS), limits.sessionMaxHours);
  const decided = new Map(), requested = new Map(), deniedHosts = new Set(), refusedHosts = new Set(), knownHosts = new Set();
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.kind === 'approval_decided' && typeof e.approval === 'string') decided.set(e.approval, e.decision === 'approve' ? 'approve' : 'deny');
    if (e.kind === 'approval_requested' && typeof e.approval === 'string' && e.counterparty) requested.set(e.approval, String(e.counterparty));
    if (typeof e.counterparty === 'string' && e.counterparty && !/^0x/.test(e.counterparty)) knownHosts.add(e.counterparty);
  }
  for (const [id, d] of decided) if (d === 'deny' && requested.has(id)) deniedHosts.add(requested.get(id));
  for (const e of entries) if (e?.kind === 'policy_denied' && typeof e.counterparty === 'string' && Date.parse(e.at) >= since) refusedHosts.add(e.counterparty);

  // owner-approved x402 payments in the window, grouped by agent and host
  const groups = new Map();
  let counted = 0;
  for (const e of entries) {
    if (!e || Date.parse(e.at) < since || Date.parse(e.at) > now || !ownerApprovedSpend(e, decided)) continue;
    const agent = typeof e.agentId === 'string' && AGENT_RE.test(e.agentId) ? e.agentId : null;
    const host = String(e.counterparty ?? '');
    const k = `${agent ?? ''}\u0000${host}`;
    if (!groups.has(k)) groups.set(k, { agent, host, items: [] });
    groups.get(k).items.push(e);
    counted++;
  }

  const suggestions = [], skipped = [];
  const skip = (g, reason) => skipped.push({ host: g.host, agent: g.agent, reason });
  const deny = new Set((limits.denylist ?? []).map((x) => String(x).toLowerCase()));
  for (const g of groups.values()) {
    let key = null;
    try { key = normSessionMerchant(g.host); } catch { /* not a host a session can name */ }
    if (!key || key !== g.host || key.startsWith('*.')) { skip(g, 'not a plain host a session can name exactly'); continue; }
    if (bare(key).split('.').some((l) => l.startsWith('xn--'))) { skip(g, 'internationalised (punycode) host name: compare it with the merchant yourself and start a session by hand if it is right'); continue; }
    const like = lookalikeHost(key, knownHosts);
    if (like) { skip(g, `looks like ${like}, another host in the ledger: check both spellings yourself`); continue; }
    if (deny.has(key) || deny.has(bare(key))) { skip(g, 'on the denylist'); continue; }
    if (g.items.some((e) => Array.isArray(e.action?.x402Index?.flags) && e.action.x402Index.flags.length)) { skip(g, 'x402 Endpoint Facts flagged it when it was paid'); continue; }
    const prices = new Map();
    let changed = false;
    for (const e of g.items) { if (typeof e.urlKey !== 'string') continue; const p = prices.get(e.urlKey); if (p != null && p !== e.valueUsd) changed = true; prices.set(e.urlKey, e.valueUsd); }
    if (changed) { skip(g, 'it changed the price of the same URL between payments'); continue; }
    if (refusedHosts.has(key)) { skip(g, 'the policy refused a payment to it in this period'); continue; }
    if (deniedHosts.has(key)) { skip(g, 'you denied a request to it'); continue; }
    const covering = activeSessions.find((s) => (s.agentId ?? null) === g.agent && Array.isArray(s.merchants) && s.merchants.includes(key));
    if (covering) { skip(g, `already covered by active session ${covering.id}`); continue; }
    if (g.items.length < MIN_APPROVALS) { skip(g, `approved ${g.items.length} time${g.items.length === 1 ? '' : 's'} in this period; a suggestion needs at least ${MIN_APPROVALS}`); continue; }

    // the busiest window of the session's length: what one session of these terms would have had to cover
    const ts = g.items.map((e) => ({ t: Date.parse(e.at), usd: e.valueUsd })).sort((a, b) => a.t - b.t);
    let maxN = 0, maxUsd = 0;
    for (let i = 0; i < ts.length; i++) {
      let n = 0, sum = 0;
      for (let j = i; j < ts.length && ts[j].t - ts[i].t < h * HOUR_MS; j++) { n++; sum += ts[j].usd; }
      if (n > maxN) maxN = n;
      if (sum > maxUsd) maxUsd = sum;
    }
    const perPayment = round6(Math.max(...ts.map((x) => x.usd)));
    let budget = Math.max(ceilCents(maxUsd), perPayment);
    const notes = [];
    if (budget > limits.maxUsd) { budget = limits.maxUsd; notes.push(`budget capped at the server's session limit ($${limits.maxUsd})`); }
    if (perPayment > budget) { skip(g, `its largest approved payment (${usdText(perPayment)}) is above the server's session limit ($${limits.maxUsd})`); continue; }
    const terms = { merchant: key, budgetUsd: round6(budget), perPaymentUsd: perPayment, maxPayments: maxN, hours: h, agent: g.agent };
    suggestions.push({
      ...terms,
      evidence: { approvals: ts.length, from: new Date(ts[0].t).toISOString(), to: new Date(ts.at(-1).t).toISOString(), minUsd: round6(Math.min(...ts.map((x) => x.usd))), maxUsd: perPayment, totalUsd: round6(ts.reduce((a, x) => a + x.usd, 0)), busiest: { payments: maxN, usd: round6(maxUsd), hours: h } },
      notes,
      command: sessionStartCommand(terms),
    });
  }
  suggestions.sort((a, b) => b.evidence.approvals - a.evidence.approvals || a.merchant.localeCompare(b.merchant));
  return { suggestions, skipped, window: { from: new Date(since).toISOString(), to: new Date(now).toISOString(), days }, counted };
}

/**
 * The exact `leeway-mcp session start` command for these terms. Every value is checked before it is printed (a host a
 * session can name, positive numbers, an agent id), so what is pasted is what was shown: no wildcard, no extra flag.
 */
export function sessionStartCommand({ merchant, budgetUsd, perPaymentUsd, maxPayments, hours, agent = null }) {
  if (normSessionMerchant(merchant) !== merchant || merchant.startsWith('*.')) throw new Error(`not a host a session can name exactly: ${merchant}`);
  const num = (n) => { if (!(Number.isFinite(n) && n > 0)) throw new Error('session terms must be positive numbers'); return String(round6(n)); };
  if (!(Number.isInteger(maxPayments) && maxPayments >= 1)) throw new Error('max payments must be a whole number');
  if (agent != null && !AGENT_RE.test(agent)) throw new Error('not a valid agent id');
  return `npx -y leeway-mcp session start --merchant ${merchant} --budget ${num(budgetUsd)} --per-payment ${num(perPaymentUsd)} --max-payments ${maxPayments} --hours ${num(hours)}${agent ? ` --agent ${agent}` : ''}`;
}

/** The report as text lines (the CLI prints them). */
export function formatSuggestions(r) {
  const L = [];
  L.push(`Budget session suggestions from the verified ledger (owner-approved x402 payments, ${r.window.from.slice(0, 10)} to ${r.window.to.slice(0, 10)}, ${r.counted} counted).`);
  if (!r.suggestions.length) L.push('', 'No session to suggest.');
  for (const s of r.suggestions) {
    const ev = s.evidence;
    L.push('', `${s.merchant}${s.agent ? `  (agent ${s.agent})` : ''}`);
    L.push(`  you approved ${ev.approvals} payments between ${ev.from.slice(0, 16).replace('T', ' ')} and ${ev.to.slice(0, 16).replace('T', ' ')} UTC, ${usdText(ev.minUsd)} to ${usdText(ev.maxUsd)} each, ${usdText(ev.totalUsd)} in total`);
    L.push(`  busiest ${ev.busiest.hours}h: ${ev.busiest.payments} payments, ${usdText(ev.busiest.usd)}`);
    L.push(`  proposed: ${usdText(s.budgetUsd)} in total, at most ${usdText(s.perPaymentUsd)} per payment, at most ${s.maxPayments} payments, for ${s.hours}h, exact host ${s.merchant} only`);
    for (const n of s.notes) L.push(`  note: ${n}`);
    L.push(`  ${s.command}`);
  }
  if (r.skipped.length) {
    L.push('', 'Not suggested:');
    for (const x of r.skipped) L.push(`  ${x.host}${x.agent ? ` (agent ${x.agent})` : ''}: ${x.reason}`);
  }
  L.push('', 'Nothing was started or written. Check each host spelling, then run the command yourself in a terminal (with an owner key it asks for your passphrase).');
  L.push('A session never covers what the policy denies, a look-alike or new recipient, a payment without a price, a velocity limit or a paid-tool hold.');
  return L;
}
