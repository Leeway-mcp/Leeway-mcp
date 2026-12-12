// `leeway-mcp session suggest`: proposes budget sessions from the verified ledger. Read-only: it reads the ledger
// (policy.js ledgerSnapshot({ readOnly: true }): every line's hash chain checked, plus the head marker, and nothing
// imported or written) and prints, for each x402 merchant host the owner approved repeatedly, the narrowest session
// that would have covered those payments, as the exact `leeway-mcp session start` command. It starts nothing, writes
// nothing and never runs the command.
//
// The hash chain is not a signature: any program running as the owner's OS user (an agent with a shell too) can append
// correctly chained lines that read as approvals (red team AR-1). So what counts is checked, not read:
// - with an owner key, only approvals whose ledger entry carries the owner's decision proof (approval_decided `proof`:
//   the owner key signature, or the Telegram owner-chat attestation, over approvals.js decisionPayload) that verifies;
//   lines that only say "approved" are reported as "the ledger says ... not counted". Each approval counts once, and the
//   paid host must be the one the server stored on the approval when the owner decided (its `sessionHost`, port kept);
// - without an owner key, under the 1.3.0 owner-key rule only Telegram owner-chat attestations can be verified (and
//   `session start` is refused, so no command is offered as ready to run); with the LEEWAY_UNKEYED_OWNER opt-out nothing
//   can be verified: suggestions say "the ledger says". Both under a banner;
// - only spends the owner approved one by one: a spend charged to an owner approval (`approval` set, approvedBy
//   approval:<id>). Micro-allowance spends, spends under a grant, a session or an intent mandate, and anything the agent
//   merely proposed never count; only x402 / MPP payments (the only payments a session can cover), not paid MCP calls;
// - the host is the exact merchant key a session must name (spend `sessionHost`, host[:port] as sessionHostOf gives it,
//   since 1.4). Older spends carry only the counterparty, which drops the port: they are left out, with the reason;
// - a host is left out (with the reason printed) when it is internationalised (punycode), looks like another host the
//   owner approved or a session names, was flagged by x402 Endpoint Facts, changed the price of the same endpoint (path
//   without query), had a request denied by the owner, is on the denylist, already has an active session, or was
//   approved fewer than MIN_APPROVALS times. A payment the policy refused is shown as a note, not a reason to leave the
//   host out (an agent can provoke a refusal at will);
// - the terms come from the payments themselves: per-payment cap = the largest approved payment that is not an outlier
//   (at most OUTLIER_X times the median; larger ones are named in a note and will still ask), budget and count = the most
//   approved in any window of the session's length. Capped by the server's session and grant limits. Never a wildcard:
//   one exact host per session.
// These are hints, not protections: the session itself is what the owner signs, after checking every host spelling.
// The ledger refuses when it is empty, fails verification or went backwards: no suggestion is built on it.
import { normSessionMerchant, sessionMerchantMatches, registrableDomain } from './hosts.js';
import { usdText } from './sessiontext.js';

export const MIN_APPROVALS = 3;
export const DEFAULT_DAYS = 14;
export const DEFAULT_HOURS = 8;
export const OUTLIER_X = 3;
const HOUR_MS = 3600_000;
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const ceilCents = (n) => Math.ceil(round6(n) * 100 - 1e-9) / 100; // a budget rounded up to a cent: never below what was approved

/** Why the ledger cannot be used for a suggestion (snapshot from policy.js ledgerSnapshot), or null. */
export function ledgerRefusal(snap) {
  if (!snap || typeof snap !== 'object') return 'the ledger could not be read';
  if (snap.unreadable) return `the ledger could not be read (${snap.error ?? 'unreadable'})`;
  if (snap.legacyOnly) return 'the ledger has not been started yet (only a pre-0.6 ledger.json is there): run any other leeway-mcp command once, then suggest again';
  if (!snap.ok) return `the ledger fails verification (entry ${snap.firstBadSeq}: ${snap.error}): no suggestion is built on it. Check ${snap.file} (\`leeway-mcp ledger verify\`)`;
  if (snap.rewind?.rewound) return `the ledger went backwards (${snap.rewind.detail}): no suggestion is built on it. Restore it from a backup or run \`leeway-mcp ledger acknowledge-rewind\``;
  if (!snap.count || !Array.isArray(snap.entries) || !snap.entries.length) return 'the ledger is empty: there are no owner-approved payments to learn from yet';
  return null;
}

// Confusable-folded spelling of a host, to catch look-alikes that a person reads as the same name.
const skeleton = (h) => h.toLowerCase().replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/[0]/g, 'o').replace(/[1il|]/g, 'l').replace(/[5]/g, 's').replace(/-/g, '');
/** Optimal string alignment distance (Levenshtein plus adjacent transpositions), stopping early above `max`. */
export function damerau(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}
const bare = (h) => String(h).replace(/:\d+$/, '').toLowerCase();
// "api.stripe.com" -> { reg: "stripe.com", label: "stripe", suffix: "com" }
function parts(h) {
  const reg = registrableDomain(h) ?? h;
  const i = reg.indexOf('.');
  return { reg, label: i < 0 ? reg : reg.slice(0, i), suffix: i < 0 ? '' : reg.slice(i + 1) };
}
/**
 * The other known host `h` looks like, or null: the same confusable skeleton or one edit (a transposition counts as one)
 * on the whole name; or, on the registrable domain (Public Suffix List), the same name under another suffix
 * (api.openai.co), a name one or two edits away (two only for names of 8+ characters), a name that contains the other
 * (stripe-pay, openai-api: 5+ characters), or the known registrable domain inside the host (api.openai.com.evil.io).
 * Two hosts under the same registrable domain are compared on the whole name only. A heuristic: it misses things.
 */
export function lookalikeHost(h, known) {
  const a = bare(h);
  const pa = parts(a);
  for (const k of known) {
    const b = bare(k);
    if (!b || b === a) continue;
    if (skeleton(a) === skeleton(b) || (a.length >= 6 && damerau(a, b, 1) <= 1)) return k;
    const pb = parts(b);
    if (pa.reg === pb.reg) continue; // one owner (subdomains of one registrable domain): whole-name checks only
    const la = skeleton(pa.label), lb = skeleton(pb.label);
    if (la.length >= 3 && la === lb) return k; // same name, another suffix (or a confusable spelling of it)
    const short = Math.min(la.length, lb.length);
    if (short >= 4 && damerau(la, lb, 2) <= (short >= 8 ? 2 : 1)) return k;
    if (short >= 5 && (la.includes(lb) || lb.includes(la))) return k;
    if (pb.reg.includes('.') && (`.${a}.`).includes(`.${pb.reg}.`)) return k;
  }
  return null;
}

// A spend that says it was charged to an owner approval (the line alone: unverified)
const approvalSpend = (e) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && !e.kind && !e.grant && !e.session && !e.mandate
  && typeof e.approval === 'string' && /^approval:/.test(String(e.approvedBy ?? '')) && (e.tool === 'x402' || e.tool === 'mpp') && e.via !== 'mcp';
const median = (xs) => { const s = [...xs].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/**
 * The suggestions for `entries` (verified ledger entries, oldest first).
 * @param {object} o
 * @param {object[]} o.entries
 * @param {number} [o.now]
 * @param {number} [o.days]     look back this many days
 * @param {number} [o.hours]    session length to propose (capped by limits.sessionMaxHours)
 * @param {{sessionMaxHours: number, maxUsd: number, denylist?: string[], knownHosts?: string[]}} o.limits
 * @param {{merchants: string[], agentId?: string|null, id: string}[]} [o.activeSessions]
 * @param {(decided: object) => boolean} [o.verifyDecision]  true when an approval_decided entry's proof verifies
 * @param {boolean} [o.requireVerified]  count only approvals whose proof verifies (owner.js ownerProofRequired: an owner
 *   key, or no key and no LEEWAY_UNKEYED_OWNER opt-out)
 * @returns {{suggestions: object[], skipped: {host: string, agent: string|null, reason: string}[], window: {from: string, to: string, days: number}, counted: number, verifiedOnly: boolean}}
 */
export function suggestSessions({ entries, now = Date.now(), days = DEFAULT_DAYS, hours = DEFAULT_HOURS, limits, activeSessions = [], verifyDecision = null, requireVerified = false }) {
  const since = now - days * 24 * HOUR_MS;
  const h = Math.min(Math.max(1, Number(hours) || DEFAULT_HOURS), limits.sessionMaxHours);
  const check = typeof verifyDecision === 'function' ? (d) => { try { return verifyDecision(d) === true; } catch { return false; } } : () => false;
  const decidedFirst = new Map(), decidedOk = new Map(), requested = new Map(), deniedHosts = new Set(), refused = new Map();
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.kind === 'approval_decided' && typeof e.approval === 'string') {
      if (!decidedFirst.has(e.approval)) decidedFirst.set(e.approval, e);
      if (e.decision === 'approve' && e.proof && !decidedOk.has(e.approval) && check(e)) decidedOk.set(e.approval, e);
    }
    if (e.kind === 'approval_requested' && typeof e.approval === 'string' && e.counterparty && !requested.has(e.approval)) requested.set(e.approval, String(e.counterparty));
    if (e.kind === 'policy_denied' && typeof e.counterparty === 'string' && Date.parse(e.at) >= since) refused.set(e.counterparty, (refused.get(e.counterparty) || 0) + 1);
  }
  for (const [id, d] of decidedFirst) if (d.decision !== 'approve' && !decidedOk.has(id)) for (const x of [d.sessionHost, d.counterparty, requested.get(id)]) if (x) deniedHosts.add(bare(x));

  // owner-approved x402 payments in the window, grouped by agent and exact merchant key
  const groups = new Map(), legacy = new Map(), mismatched = new Map(), used = new Set();
  const groupOf = (agent, host) => { const k = `${agent ?? ''}\u0000${host}`; if (!groups.has(k)) groups.set(k, { agent, host, verified: [], unverified: [] }); return groups.get(k); };
  const bump = (m, agent, host, why = null) => { const k = `${agent ?? ''}\u0000${host}`; const x = m.get(k) ?? { agent, host, n: 0, why }; x.n++; m.set(k, x); };
  for (const e of entries) {
    if (!e || Date.parse(e.at) < since || Date.parse(e.at) > now || !approvalSpend(e)) continue;
    const ok = decidedOk.get(e.approval), first = decidedFirst.get(e.approval);
    const d = ok ?? (first?.decision === 'approve' ? first : null);
    if (!d) continue; // no approval decided for it in the ledger: not an owner approval at all
    const agent = typeof e.agentId === 'string' && AGENT_RE.test(e.agentId) ? e.agentId : null;
    const host = typeof e.sessionHost === 'string' && e.sessionHost ? e.sessionHost : null;
    if (!host) { bump(legacy, agent, String(e.counterparty ?? '?')); continue; }
    if (d.sessionHost !== host || (d.counterparty != null && e.counterparty != null && d.counterparty !== e.counterparty)) {
      bump(mismatched, agent, host, d.sessionHost ? 'the paid host is not the one on the approval' : 'its approval named no session host (a look-alike or held payment, or decided before 1.4)');
      continue;
    }
    if (used.has(e.approval)) { bump(mismatched, agent, host, 'one approval charged more than once'); continue; }
    used.add(e.approval);
    groupOf(agent, host)[ok ? 'verified' : 'unverified'].push(e);
  }

  const suggestions = [], skipped = [];
  const skip = (g, reason) => skipped.push({ host: g.host, agent: g.agent, reason });
  for (const x of legacy.values()) skip(x, `${plural(x.n, 'approved payment')} recorded before 1.4 without the exact host:port: not counted (new approvals are)`);
  for (const x of mismatched.values()) skip(x, `${plural(x.n, 'payment')} not counted: ${x.why}`);
  // the hosts the comparisons know: those the owner approved (counted below) and those a session already names
  const counted = [...groups.values()].map((g) => ({ g, items: requireVerified ? g.verified : [...g.verified, ...g.unverified] })).filter((x) => x.items.length);
  const knownHosts = new Set([...counted.map((x) => x.g.host), ...(limits.knownHosts ?? []), ...activeSessions.flatMap((s) => (Array.isArray(s.merchants) ? s.merchants : []))].filter((m) => typeof m === 'string' && !m.startsWith('*.')));
  for (const g of groups.values()) if (requireVerified && g.unverified.length) skip(g, `the ledger says you approved ${plural(g.unverified.length, 'more payment')}, but no owner signature verifies ${g.unverified.length === 1 ? 'it' : 'them'}: not counted`);
  const deny = new Set((limits.denylist ?? []).map((x) => String(x).toLowerCase()));
  let total = 0;
  for (const { g, items } of counted) {
    total += items.length;
    const trust = items.every((e) => g.verified.includes(e)) && g.verified.length ? 'verified' : 'ledger';
    let key = null;
    try { key = normSessionMerchant(g.host); } catch { /* not a host a session can name */ }
    if (!key || key !== g.host || key.startsWith('*.')) { skip(g, 'not a plain host a session can name exactly'); continue; }
    if (bare(key).split('.').some((l) => l.startsWith('xn--'))) { skip(g, 'internationalised (punycode) host name: compare it with the merchant yourself and start a session by hand if it is right'); continue; }
    const like = lookalikeHost(key, knownHosts);
    if (like) { skip(g, `looks like ${like}, another host you approved or a session names: check both spellings yourself`); continue; }
    if (deny.has(key) || deny.has(bare(key))) { skip(g, 'on the denylist'); continue; }
    if (items.some((e) => Array.isArray(e.action?.x402Index?.flags) && e.action.x402Index.flags.length)) { skip(g, 'x402 Endpoint Facts flagged it when it was paid'); continue; }
    const prices = new Map();
    let changed = false;
    for (const e of items) { const k = typeof e.pathKey === 'string' ? `p:${e.pathKey}` : typeof e.urlKey === 'string' ? `u:${e.urlKey}` : null; if (!k) continue; const p = prices.get(k); if (p != null && p !== e.valueUsd) changed = true; prices.set(k, e.valueUsd); }
    if (changed) { skip(g, 'it changed the price of the same endpoint between payments'); continue; }
    if (deniedHosts.has(bare(key))) { skip(g, 'the ledger records a request to it that was denied'); continue; }
    const covering = activeSessions.find((s) => (s.agentId ?? null) === g.agent && Array.isArray(s.merchants) && s.merchants.some((m) => { try { return sessionMerchantMatches(m, key); } catch { return false; } }));
    if (covering) { skip(g, `already covered by active session ${covering.id}`); continue; }
    if (items.length < MIN_APPROVALS) { skip(g, `${trust === 'verified' ? 'approved' : 'the ledger says approved'} ${plural(items.length, 'time')} in this period; a suggestion needs at least ${MIN_APPROVALS}`); continue; }

    // the per-payment cap: the largest payment that is not an outlier (above OUTLIER_X times the median)
    const all = items.map((e) => ({ t: Date.parse(e.at), usd: e.valueUsd })).sort((a, b) => a.t - b.t);
    const limitUsd = round6(OUTLIER_X * median(all.map((x) => x.usd)));
    const ts = all.filter((x) => x.usd <= limitUsd);
    const outliers = all.filter((x) => x.usd > limitUsd);
    const notes = [];
    if (outliers.length) notes.push(`${plural(outliers.length, 'approved payment')} above ${usdText(limitUsd)} (${OUTLIER_X}x the median; largest ${usdText(Math.max(...outliers.map((x) => x.usd)))}) left out of the terms: payments like ${outliers.length === 1 ? 'it' : 'them'} will still ask you`);
    const nRefused = refused.get(key) ?? refused.get(bare(key)) ?? 0;
    if (nRefused) notes.push(`the policy refused ${plural(nRefused, 'payment')} to it in this period: check why before you start a session`);
    // the busiest window of the session's length: what one session of these terms would have had to cover
    let maxN = 0, maxUsd = 0;
    for (let i = 0; i < ts.length; i++) {
      let n = 0, sum = 0;
      for (let j = i; j < ts.length && ts[j].t - ts[i].t < h * HOUR_MS; j++) { n++; sum += ts[j].usd; }
      if (n > maxN) maxN = n;
      if (sum > maxUsd) maxUsd = sum;
    }
    const perPayment = round6(Math.max(...ts.map((x) => x.usd)));
    let budget = Math.max(ceilCents(maxUsd), perPayment);
    if (budget > limits.maxUsd) { budget = limits.maxUsd; notes.push(`budget capped at the server's session limit (${usdText(limits.maxUsd)})`); }
    if (perPayment > budget) { skip(g, `its largest approved payment (${usdText(perPayment)}) is above the server's session limit (${usdText(limits.maxUsd)})`); continue; }
    const terms = { merchant: key, budgetUsd: round6(budget), perPaymentUsd: perPayment, maxPayments: maxN, hours: h, agent: g.agent };
    suggestions.push({
      ...terms,
      trust,
      evidence: { approvals: all.length, verified: items.filter((e) => g.verified.includes(e)).length, from: new Date(all[0].t).toISOString(), to: new Date(all.at(-1).t).toISOString(), minUsd: round6(Math.min(...all.map((x) => x.usd))), maxUsd: round6(Math.max(...all.map((x) => x.usd))), totalUsd: round6(all.reduce((a, x) => a + x.usd, 0)), busiest: { payments: maxN, usd: round6(maxUsd), hours: h } },
      notes,
      command: sessionStartCommand(terms),
    });
  }
  // verified first, then by the number of approvals
  suggestions.sort((a, b) => (a.trust === b.trust ? 0 : a.trust === 'verified' ? -1 : 1) || b.evidence.approvals - a.evidence.approvals || a.merchant.localeCompare(b.merchant));
  return { suggestions, skipped, window: { from: new Date(since).toISOString(), to: new Date(now).toISOString(), days }, counted: total, verifiedOnly: Boolean(requireVerified) };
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

/**
 * The banner printed above the suggestions when no owner key is configured and the owner opted out of the owner-key rule
 * (LEEWAY_UNKEYED_OWNER=agent-can-approve): nothing in the ledger can be verified, so nothing is checked.
 */
export const UNVERIFIED_BANNER = [
  'No owner key: nothing below is verified. The ledger is hash-chained, not signed: any program running as your OS user',
  '(your agent too, if it has a shell) can append lines that read as your approvals. Read every line as "the ledger says".',
  'Create an owner key with `leeway-mcp owner-key init`: approvals are then signed and only signed ones are counted.',
];
/**
 * The banner when no owner key is configured and the 1.3.0 owner-key rule applies (no opt-out): only approvals made in
 * the Telegram owner chat carry a proof that can be checked, and `session start` is refused until there is a key.
 */
export const NO_KEY_BANNER = [
  'No owner key: only approvals made in the Telegram owner chat carry a proof that can be checked; nothing else in the',
  'ledger is counted (any program running as your OS user can append lines that read as your approvals).',
  'Leeway refuses `session start` without an owner key: run `leeway-mcp owner-key init` in your own terminal first.',
];

/**
 * The report as text lines (the CLI prints them).
 * @param {object} r  suggestSessions() result (r.verifiedOnly: only approvals whose proof verifies were counted)
 * @param {{ownerKey?: boolean, startRefusal?: string|null}} [o]  ownerKey: an owner key is configured (no banner);
 *   startRefusal: why `session start` would be refused here right now (then no command is offered as ready to run)
 */
export function formatSuggestions(r, { ownerKey = r.verifiedOnly, startRefusal = null } = {}) {
  const L = [];
  if (!ownerKey) L.push(...(r.verifiedOnly ? NO_KEY_BANNER : UNVERIFIED_BANNER), '');
  const checked = ownerKey ? ', each with an owner signature that verifies' : r.verifiedOnly ? ', each with a Telegram owner-chat proof that verifies' : '';
  L.push(`Budget session suggestions from the ledger (owner-approved x402 payments, ${r.window.from.slice(0, 10)} to ${r.window.to.slice(0, 10)}, ${r.counted} counted${checked}).`);
  if (!r.suggestions.length) L.push('', 'No session to suggest.');
  for (const s of r.suggestions) {
    const ev = s.evidence;
    const said = s.trust === 'verified' ? `you approved ${ev.approvals} payments (owner proof verified on each)` : `the ledger says you approved ${ev.approvals} payments (${ev.verified ? `${ev.verified} with a verified owner signature, ` : ''}not verified)`;
    L.push('', `${s.merchant}${s.agent ? `  (agent ${s.agent})` : ''}`);
    L.push(`  ${said} between ${ev.from.slice(0, 16).replace('T', ' ')} and ${ev.to.slice(0, 16).replace('T', ' ')} UTC, ${usdText(ev.minUsd)} to ${usdText(ev.maxUsd)} each, ${usdText(ev.totalUsd)} in total`);
    L.push(`  busiest ${ev.busiest.hours}h: ${ev.busiest.payments} payments, ${usdText(ev.busiest.usd)}`);
    L.push(`  proposed: ${usdText(s.budgetUsd)} in total, at most ${usdText(s.perPaymentUsd)} per payment, at most ${s.maxPayments} payments, for ${s.hours}h, exact host ${s.merchant} only`);
    for (const n of s.notes) L.push(`  note: ${n}`);
    if (startRefusal) L.push(`  not ready to run here: ${startRefusal}`, `  (the terms, for later: ${s.command})`);
    else L.push(`  ${s.command}`);
  }
  if (r.skipped.length) {
    L.push('', 'Not suggested:');
    for (const x of r.skipped) L.push(`  ${x.host}${x.agent ? ` (agent ${x.agent})` : ''}: ${x.reason}`);
  }
  L.push('', 'Nothing was started or written. These are hints, not protections: check each host spelling and amount, then run the command yourself in a terminal (with an owner key it asks for your passphrase).');
  L.push('A session never covers what the policy denies, a look-alike or new recipient, a payment without a price, a velocity limit or a paid-tool hold.');
  return L;
}
