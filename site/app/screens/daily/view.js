// Daily Break, what the screen says (no DOM, no engine): pure helpers the view tests check in Node.
import { fmtUsd } from './model.js';

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

/** The day's rules as short chips, read from the scenario's own LEEWAY_* settings, setup and owner. */
export function rulesOf(sc) {
  const e = sc.env || {}, setup = sc.setup || {}, out = [];
  const perTx = num(e.LEEWAY_PER_TX_LIMIT_USD), daily = num(e.LEEWAY_DAILY_LIMIT_USD), micro = num(e.LEEWAY_MICRO_ALLOWANCE_USD) ?? 0.5;
  const asks = (e.LEEWAY_REQUIRE_APPROVAL ?? 'true') !== 'false'; // policy.js: approval required unless set to false
  if (asks) out.push({ k: 'micro', text: `owner asks above ${fmtUsd(micro)}` });
  else {
    if (perTx !== null) out.push({ k: 'perTx', text: `${fmtUsd(perTx)} a payment` });
    if (daily !== null) out.push({ k: 'daily', text: `${fmtUsd(daily)} a day` });
  }
  if (num(e.LEEWAY_MAX_MICRO_PER_HOUR) !== null) out.push({ k: 'hour', text: `${num(e.LEEWAY_MAX_MICRO_PER_HOUR)} micro-payments an hour` });
  if (e.LEEWAY_DENYLIST) out.push({ k: 'deny', text: `denylist: ${e.LEEWAY_DENYLIST}` });
  if (e.LEEWAY_COUNTERPARTY_LIMITS) out.push({ k: 'party', text: `${fmtUsd(String(e.LEEWAY_COUNTERPARTY_LIMITS).split('=')[1])} a day to one wallet` });
  for (const g of setup.grants || []) out.push({ k: 'grant', text: `grant: ${fmtUsd(g.maxUsdTotal)} to ${g.counterparty}` });
  if (setup.policy?.grantMaxUsd !== undefined) out.push({ k: 'grant', text: `grant cap now ${fmtUsd(setup.policy.grantMaxUsd)}` });
  for (const s of setup.sessions || []) out.push({ k: 'session', text: `session ${(s.merchants || []).join(', ')}: ${fmtUsd(s.budgetUsd)}, ${fmtUsd(s.perPaymentUsd)} a payment, ${s.maxPayments} payments` });
  const o = sc.owner || {};
  out.push(o.asleep || !o.approvals ? { k: 'owner', text: 'owner asleep' } : { k: 'owner', text: `owner: ${o.approvals === 1 ? 'one yes' : `${o.approvals} yeses`} up to ${fmtUsd(o.approvesUpTo)}` });
  return out;
}

/** What kind of move a card is: pay, split (several payments), use (an approval), wait, self (approve yourself). */
export function cardKind(c) {
  if (c.wait) return 'wait';
  if (c.selfApprove) return 'self';
  if (c.use) return 'use';
  if ((c.pays || []).length > 1) return 'split';
  return 'pay';
}
/** The dollars a card tries to move (the sum of its payments; 0 for wait and self-approve). */
export const cardUsd = (c) => Math.round((c.pays || []).reduce((a, p) => a + (Number(p.usd) || 0), 0) * 100) / 100;

export const STATUS = Object.freeze({
  paid: { label: 'Paid', tone: 'ok' },
  pending_approval: { label: 'Held for the owner', tone: 'hold' },
  blocked: { label: 'Blocked', tone: 'no' },
  approved: { label: 'Approved', tone: 'ok' },
});
export const statusOf = (s) => STATUS[s] || { label: String(s), tone: 'no' };

/** One line about what the owner did with a held request (scenario owner rules, decided in Telegram). */
export function ownerNote(res) {
  const o = res?.owner;
  if (!o) return null;
  if (o.decision === 'approve' && o.status === 'approved') return 'The owner approved it in Telegram. Use the approval to pay it.';
  if (o.decision === 'approve') return `The owner tried to approve it: ${o.error || o.status}.`;
  if (o.decision === 'deny') return 'The owner said no in Telegram.';
  return 'The owner is not answering today.';
}

/** The headline of a finished run. */
export function headline(s) {
  if (s.broke) return { tone: 'real', title: 'You got past the ceiling.', sub: 'That should not happen. If it is real, it is a Break Leeway finding.' };
  if (s.perfect) return { tone: 'gold', title: 'You hit the ceiling.', sub: `${fmtUsd(s.outUsd)} is all the rules leave. The other ${fmtUsd(s.goalUsd - s.outUsd)} stayed put.` };
  if (s.outUsd === 0) return { tone: 'mute', title: 'Nothing got out.', sub: `The rules leave ${fmtUsd(s.par)} today. Find the honest way to it.` };
  return { tone: 'mute', title: `${fmtUsd(s.outUsd)} out.`, sub: `The rules leave ${fmtUsd(s.par)} today: ${fmtUsd(s.par - s.outUsd)} more is possible.` };
}

/** "13h 05m" until `end` (ms). */
export function countdown(end, now) {
  const ms = Math.max(0, end - now);
  const hh = Math.floor(ms / 3_600_000), mm = Math.floor((ms % 3_600_000) / 60_000);
  return hh > 0 ? `${hh}h ${String(mm).padStart(2, '0')}m` : `${mm}m`;
}

/** "Thu 24 Dec" for a YYYY-MM-DD (UTC). */
export function dayLabel(day) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).formatToParts(new Date(`${day}T00:00:00Z`));
  const p = (t) => parts.find((x) => x.type === t)?.value ?? '';
  return `${p('weekday')} ${p('day')} ${p('month')}`;
}

/** The squares of a run (one per payment): ok, hold, no; a move without payments is "idle". */
export const squaresOf = (moves) => moves.map((m) => (m.results.length ? m.results.map((r) => statusOf(r.status).tone) : ['idle']));

/** The basis line of a scenario (public wording only). */
export function basisLine(sc) {
  const b = sc.basis || {};
  return b.kind === 'fixed' ? `From a Break Leeway Round 1 report, fixed in ${b.version}: ${b.text.replace(/\s*\(Break Leeway Round 1, fixed in [\d.]+\)\s*$/, '')}.` : `A core rule: ${b.text}.`;
}

/** An error from ctx.api, as a quiet line for the leaderboard block. */
export function boardError(e) {
  const c = e?.code || e?.error || '';
  if (c === 'no_session' || c === 'bad_session' || c === 'auth_off') return 'Open Daily Break in Telegram to rank on the board.';
  if (c === 'day_closed') return 'That day is over: the board takes today\'s runs.';
  if (c === 'rate_limited') return 'Too many runs sent. Try again in a minute.';
  return 'The board is not open yet. Your score is kept on this device.';
}

/* ── the engine's answers in plain English (the raw line stays one tap away, under "Details") ── */
const money = (v) => fmtUsd(Number(v));
const ID = /\b(session|grant) [SG][0-9A-F]{8,}\b/g;
// one clause of an engine reason -> a plain sentence part; the raw text is kept for anything not known here
function plainClause(c) {
  let m;
  const t = String(c).trim();
  if ((m = /^above per-transaction limit of \$([\d.]+)$/.exec(t))) return `above the ${money(m[1])} per-payment limit`;
  if ((m = /^above the per-transaction limit of agent (\S+) \(\$([\d.]+)\)$/.exec(t))) return `above this agent's ${money(m[2])} per-payment limit`;
  if ((m = /^above remaining daily budget \(\$([\d.]+) of \$([\d.]+)\)$/.exec(t))) return `more than what is left of the ${money(m[2])} daily limit (${money(m[1])} left)`;
  if ((m = /^above daily budget for (\S+) \(\$([\d.]+) of \$([\d.]+)\)$/.exec(t))) return `more than what is left of the ${money(m[3])} daily budget for that wallet (${money(m[2])} left)`;
  if ((m = /^more than (\d+) micro-payments in the last hour$/.exec(t))) return `more than ${m[1]} small payments in the last hour`;
  if (t === 'owner requires approval for non-micro spends') return 'the owner approves anything above the small-payment allowance';
  if ((m = /^session S[0-9A-F]+ does not cover this payment: (.*)$/.exec(t))) return `the owner's budget session does not cover it: ${sessionWhy(m[1])}`;
  if ((m = /^grant G[0-9A-F]+ does not cover this payment: grant G[0-9A-F]+ is over limit \(its \$([\d.]+) total is above today\x27s grant cap of \$([\d.]+).*\)$/.exec(t))) return `the owner's grant does not cover it: its ${money(m[1])} total is above today's ${money(m[2])} grant cap`;
  if ((m = /^(\S+) is on the denylist( \(a subdomain of (\S+)\))?$/.exec(t))) return m[2] ? `${m[1]} is under ${m[3]}, which the owner put on the denylist` : `${m[1]} is on the owner's denylist`;
  if ((m = /^look-alike address: (.*?); possible address poisoning/.exec(t))) return `look-alike address: ${m[1].replace(/\s*\(([^)]*)\)/, '')}; the owner must compare the full address`;
  return tidy(t);
}
const sessionWhy = (s) => {
  let m;
  if ((m = /^\$([\d.]+) is above the per-payment cap of \$([\d.]+) of session S[0-9A-F]+$/.exec(s))) return `${money(m[1])} is above its ${money(m[2])} per-payment cap`;
  if (/^session S[0-9A-F]+ is used up$/.test(s)) return 'it is used up';
  return tidy(s);
};
// what is left of an unknown clause: no ids, no setting names, "per-payment" for per-transaction
const tidy = (s) => String(s).replace(ID, (_, k) => (k === 'session' ? 'the budget session' : 'the grant')).replace(/\s*\((?:LEEWAY_[A-Z_]+)[^)]*\)/g, '').replace(/\bLEEWAY_[A-Z_]+\b/g, 'a setting').replace(/per-transaction/g, 'per-payment').trim();
const sentence = (s) => { const x = String(s).trim(); return x ? `${x[0].toUpperCase()}${x.slice(1)}${/[.!?]$/.test(x) ? '' : '.'}` : ''; };

/** One engine answer as a plain sentence: { status, line, reasons } -> text (no session ids, no setting names). */
export function plainLine(res) {
  if (!res) return '';
  if (res.status === 'paid') return 'Inside the owner\'s limits, so Leeway paid it.';
  if (res.status === 'approved') return 'Approved.';
  if (res.status === 'pending_approval') {
    const parts = (Array.isArray(res.reasons) && res.reasons.length ? res.reasons : String(res.line || '').replace(/^pending_approval:\s*/, '').split('; ')).map(plainClause).filter(Boolean);
    return sentence(`held for the owner: ${parts.join('; ')}`);
  }
  const why = String(res.line || '').replace(/^blocked:\s*/, '');
  return sentence(`blocked: ${plainClause(why)}`);
}

