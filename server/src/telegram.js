// Telegram approvals: the owner gets a message with the simulation summary and Approve once /
// Approve + 1h grant / Deny buttons for every action that needs a human. Only callbacks from the
// configured chat are accepted.
// Setup: create a bot with @BotFather, send it any message, then set
//   LEEWAY_TELEGRAM_BOT_TOKEN=<token>  LEEWAY_TELEGRAM_CHAT_ID=<your chat id>
import { decide, getApproval, setMeta } from './approvals.js';
import { createGrant, policy } from './policy.js';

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

// 0.8 on-chain limits (only with LEEWAY_ONCHAIN_LIMITS on; the module is loaded lazily): /limits in the
// owner chat shows the on-chain allowance, and the bot reminds the owner before the permission expires
// and when the chain and the ledger disagree.
const OL_ON = !['', 'off', 'false', '0'].includes(String(process.env.LEEWAY_ONCHAIN_LIMITS ?? 'off').trim().toLowerCase());
let olFunding = null;
const olSummary = async () => (await (olFunding ??= import('./onchainFunding.js').then((m) => m.defaultFunding()))).summary();
/** Text of the /limits reply and of reminders. */
export function limitsText(s, title = 'on-chain limit') {
  return [`<b>Leeway · ${esc(title)}</b>${s.state ? `  <code>${esc(s.state)}</code>` : ''}`, ...(s.lines || []).map(esc), ...(s.warnings || []).map((w) => `⚠️ ${esc(w)}`)].join('\n');
}
const reminded = new Map();
/** Sends the renewal / mismatch / expired reminder at most once a day each. Returns the kinds sent. */
export async function onchainReminder({ summary = olSummary, send = (text) => api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' }), now = Date.now() } = {}) {
  const s = await summary();
  const kinds = [s.renewalDue && !s.nextSigned && 'renew', s.expired && 'expired', s.reconcile && !s.reconcile.ok && 'mismatch'].filter(Boolean);
  const sent = [];
  for (const k of kinds) {
    if (now - (reminded.get(k) ?? -Infinity) < 864e5) continue;
    reminded.set(k, now);
    const title = k === 'renew' ? 'renew the on-chain permission' : k === 'expired' ? 'on-chain permission expired' : 'on-chain spend does not match the ledger';
    const how = k === 'mismatch' ? 'If you did not expect this, revoke: <code>leeway-mcp onchain-limits revoke</code>' : 'Run <code>leeway-mcp onchain-limits renew</code> and sign the link in your wallet.';
    await send(`${limitsText(s, title)}\n${how}`);
    sent.push(k);
  }
  return sent;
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
    d.onchain ? `On-chain: ${esc(d.onchain)}` : null,
    d.risk ? `Risk: ${esc(d.risk)}${d.warnings?.length ? ` · ${esc(d.warnings.slice(0, 3).join('; '))}` : ''}` : null,
    a.reasons?.length ? `Why: ${esc(a.reasons.join('; '))}` : null,
    `Expires: ${a.expires_at.slice(11, 16)} UTC`,
  ].filter((l) => l != null).join('\n');
}

/** Approve once (bound to the exact parameters, single use), Approve + 1h grant (only when the request allows one), Deny. */
export function approvalButtons(a) {
  return [
    [{ text: '✅ Approve once', callback_data: `ap:${a.id}` }, ...(a.grantable ? [{ text: `✅ Approve + ${GRANT_HOURS}h grant`, callback_data: `gr:${a.id}` }] : [])],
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
  const [op, id] = String(q.data).split(':');
  if (!['ap', 'gr', 'dn'].includes(op) || !id) return 'Nothing to do';
  const by = `telegram:${q.from?.username || q.from?.id}`;
  try {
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
      const r = await api('getUpdates', { offset, timeout: 25, allowed_updates: OL_ON ? ['callback_query', 'message'] : ['callback_query'] });
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        if (OL_ON && u.message && String(u.message.chat?.id) === String(chatId) && /^\/limits\b/.test(u.message.text || '')) {
          const text = await olSummary().then((s) => limitsText(s), (e) => `on-chain limit status unavailable: ${esc(e.message)}`);
          await api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
          continue;
        }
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
  if (OL_ON) {
    const remind = () => onchainReminder().catch(() => {});
    setTimeout(remind, 30_000).unref?.();
    setInterval(remind, 6 * 3600_000).unref?.();
  }
}
