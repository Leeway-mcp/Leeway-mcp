// Telegram approvals: the owner gets a message with the simulation summary and Approve once /
// Approve + 1h grant / (x402) Approve + start a $X session / Deny buttons for every action that needs a human. Only callbacks from the
// configured chat are accepted.
// Setup: create a bot with @BotFather, send it any message, then set
//   LEEWAY_TELEGRAM_BOT_TOKEN=<token>  LEEWAY_TELEGRAM_CHAT_ID=<your chat id>
import { decide, getApproval, setMeta } from './approvals.js';
import { createHash } from 'node:crypto';
import { createGrant, createSession, normSessionMerchant, policy } from './policy.js';
import { numEnv } from './config.js';

const token = process.env.LEEWAY_TELEGRAM_BOT_TOKEN;
const chatId = process.env.LEEWAY_TELEGRAM_CHAT_ID;
export const telegramEnabled = Boolean(token && chatId);
const api = (method, body) => fetch(`https://api.telegram.org/bot${token}/${method}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(35_000),
}).then((r) => r.json());
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const usd = (v) => (v == null ? '?' : `$${Number(v).toFixed(2)}`);
const assets = (xs) => xs.map((x) => `${esc(x.amount)} ${esc(x.symbol)} (${usd(x.value_usd)})`).join(', ');
export const GRANT_HOURS = 1;
// "Approve + start a $X session" on an x402 approval: budget $X (at least the request's price), per-payment cap =
// this request's price, for SESSION_HOURS (both capped by the grant limits). An invalid value offers no session.
const SESSION_USD = numEnv('LEEWAY_TELEGRAM_SESSION_USD', 2, { min: 0, minExclusive: true, failClosed: 0 });
const SESSION_HOURS = numEnv('LEEWAY_TELEGRAM_SESSION_HOURS', 4, { min: 0, max: 720, minExclusive: true, failClosed: 0 });

/** The session the Telegram button would start for approval `a`, or null when none is offered. */
export function sessionOffer(a) {
  const price = Number(a?.value_usd);
  if (a?.kind !== 'x402' || typeof a.session_host !== 'string' || !(price > 0) || !(SESSION_USD > 0) || !(SESSION_HOURS > 0)) return null;
  // an exact, canonical host only: never a wildcard, whatever the approvals file says
  try { if (a.session_host.startsWith('*') || normSessionMerchant(a.session_host) !== a.session_host) return null; } catch { return null; }
  const budgetUsd = Math.min(Math.max(SESSION_USD, price), policy.grantMaxUsd, policy.hardCapUsd);
  const hours = Math.min(SESSION_HOURS, policy.sessionMaxHours);
  if (!(budgetUsd >= price) || !(hours > 0)) return null;
  return { merchant: a.session_host, budgetUsd: Number(budgetUsd.toFixed(6)), perPaymentUsd: price, hours };
}

/** Message text: request, value and counterparty, then the simulation summary, policy reasons and expiry. */
export function approvalText(a) {
  const d = a.details || {};
  return [
    `<b>Leeway · approval needed</b>  <code>${a.id}</code>`,
    esc(a.summary),
    '',
    `Value: <b>$${a.value_usd ?? '?'}</b>${a.counterparty ? `  ·  to <code>${esc(a.counterparty)}</code>` : ''}`,
    d.out?.length ? `Out: ${assets(d.out)}` : null,
    d.in?.length ? `In: ${assets(d.in)}` : null,
    d.approvals?.length ? `Allowances: ${esc(d.approvals.join('; '))}` : null,
    d.risk ? `Risk: ${esc(d.risk)}${d.warnings?.length ? ` · ${esc(d.warnings.slice(0, 3).join('; '))}` : ''}` : null,
    a.reasons?.length ? `Why: ${esc(a.reasons.join('; '))}` : null,
    `Expires: ${a.expires_at.slice(11, 16)} UTC`,
  ].filter((l) => l != null).join('\n');
}

// Binds the session button to the offer the owner saw: callback_data carries a hash of (approval, merchant,
// budget, cap, hours). The press is refused unless the offer recomputed from the stored approval hashes the same,
// so editing approvals.json after the message (another host, a higher price) starts no session.
const offerTag = (id, o) => createHash('sha256').update(JSON.stringify(['leeway-session-offer', String(id), o.merchant, o.budgetUsd, o.perPaymentUsd, o.hours])).digest('hex').slice(0, 16);

/** Approve once (bound to the exact parameters, single use), Approve + 1h grant (only when the request allows one), Approve + start a $X session (x402 only), Deny. */
export function approvalButtons(a) {
  const offer = sessionOffer(a);
  return [
    [{ text: '✅ Approve once', callback_data: `ap:${a.id}` }, ...(a.grantable ? [{ text: `✅ Approve + ${GRANT_HOURS}h grant`, callback_data: `gr:${a.id}` }] : [])],
    ...(offer ? [[{ text: `✅ Approve + start a $${offer.budgetUsd} session (${offer.hours}h, ≤$${offer.perPaymentUsd}/call)`, callback_data: `ss:${a.id}:${offerTag(a.id, offer)}` }]] : []),
    [{ text: '✕ Deny', callback_data: `dn:${a.id}` }],
  ];
}

export async function notifyApproval(a) {
  if (!telegramEnabled) return false;
  try {
    const r = await api('sendMessage', { chat_id: chatId, text: approvalText(a), parse_mode: 'HTML', reply_markup: { inline_keyboard: approvalButtons(a) } });
    if (r.ok) setMeta(a.id, { tgMessageId: r.result.message_id });
    return r.ok;
  } catch { return false; }
}

/**
 * Handles one button press and returns the note shown to the owner. Only the owner chat is accepted.
 * "gr" approves the request once and adds a grant for its counterparty (for a swap: its grant scope,
 * kyberswap:<chain>:<sellToken>, so the grant covers only selling that token): max(request value, per-tx limit)
 * in total for 1 hour, capped by LEEWAY_GRANT_MAX_USD. The grant covers later requests, not this one.
 */
export function handleCallback(q) {
  if (String(q.message?.chat?.id) !== String(chatId)) return 'Not authorised';
  const [op, id, tag] = String(q.data).split(':');
  if (!['ap', 'gr', 'ss', 'dn'].includes(op) || !id) return 'Nothing to do';
  const by = `telegram:${q.from?.username || q.from?.id}`;
  try {
    if (op === 'ss') {
      // x402 only: approve this payment once and start a budget session for its exact merchant host. The offer
      // is recomputed from the stored approval (kind, session host, price), never taken from the button data.
      const req = getApproval(id);
      const offer = sessionOffer(req);
      if (!offer || !tag || tag !== offerTag(req.id, offer)) return 'No session is offered for this request: use Approve once';
      decide(id, 'approve', by, { signer: 'telegram' });
      try {
        const s = createSession({ merchants: [offer.merchant], budgetUsd: offer.budgetUsd, perPaymentUsd: offer.perPaymentUsd, hours: offer.hours, createdVia: `${by} (approval ${req.id})`, signer: 'telegram' });
        return `✅ Approved + session ${s.id}: $${s.maxUsdTotal} for ${s.merchants.join(', ')}, ≤$${s.maxUsdPerPayment}/call, ${offer.hours}h`;
      } catch (e) { return `✅ Approved once (no session: ${e.message})`; }
    }
    if (op === 'gr') {
      const req = getApproval(id);
      if (!req?.grantable) return 'No grant is offered for this request: use Approve once';
      decide(id, 'approve', by, { signer: 'telegram' });
      try {
        // swaps: the grant covers only selling the same token on the same chain (req.grant_scope)
        const g = createGrant({ counterparty: req.grant_scope || req.counterparty, maxUsdTotal: Math.min(Math.max(Number(req.value_usd) || 0, policy.perTxLimitUsd), policy.grantMaxUsd, policy.hardCapUsd), hours: GRANT_HOURS, createdVia: `${by} (approval ${req.id})`, signer: 'telegram' });
        return `✅ Approved + grant ${g.id}: $${g.maxUsdTotal} to ${g.counterparty} for ${GRANT_HOURS}h`;
      } catch (e) { return `✅ Approved once (no grant: ${e.message})`; }
    }
    // the server attests decisions from the owner chat, so they count when an owner key is configured
    const a = decide(id, op === 'ap' ? 'approve' : 'deny', by, { signer: 'telegram' });
    return a.status === 'approved' ? '✅ Approved' : '✕ Denied';
  } catch (e) { return e.message; }
}

let polling = false;
export function startTelegramPolling() {
  if (!telegramEnabled || polling) return;
  polling = true;
  let offset = 0;
  const tick = async () => {
    try {
      const r = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['callback_query'] });
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        const q = u.callback_query;
        if (!q) continue;
        const note = handleCallback(q);
        await api('answerCallbackQuery', { callback_query_id: q.id, text: note.slice(0, 200) });
        if (/^[✅✕]|is already|^no approval/.test(note))await api('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: note.slice(0, 64), callback_data: 'noop' }]] } });
      }
      setTimeout(tick, 200);
    } catch { setTimeout(tick, 5000); }
  };
  tick();
}
