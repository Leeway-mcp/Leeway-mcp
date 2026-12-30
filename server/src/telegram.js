// Telegram approvals: the owner gets a message with the simulation summary and Approve once /
// Approve + $X grant (1h, transfers and swaps) / Approve + start a $X session (x402) / Deny buttons for every action
// that needs a human. Only callbacks from the configured chat are accepted. Approve and grant buttons carry a short
// tag bound to the request's exact parameters (and the grant amount shown), so a press only decides the request
// its message was built from. x402 approvals never offer a spend grant: the session button is the narrow version.
// Setup: create a bot with @BotFather, send it any message, then set
//   LEEWAY_TELEGRAM_BOT_TOKEN=<token>  LEEWAY_TELEGRAM_CHAT_ID=<your chat id>
// Team approvals (team.js): LEEWAY_TELEGRAM_CHAT_ID is the team's group chat. Each approver presses their own button: a
// press counts only when the Telegram user who pressed it is a registered approver (their user id in the registry), and
// it is one signed vote for that approver. Anyone else in the group is refused. The request is approved when its quorum
// is met; the buttons stay until then. Grant and session buttons are not offered in team mode (create those from the
// CLI with --as for each approver).
import { printableText } from './teamlog.js';
import { decide, getApproval, setMeta, callbackTag, LEGACY_ID } from './approvals.js';
import { createHash } from 'node:crypto';
import { createGrant, createSession, normSessionMerchant, policy, recordEvent, spendStop, stopSpending, resumeSpending, telegramCommandSeen } from './policy.js';
import { numEnv } from './config.js';
import { getIntent, decideIntent, intentCallbackTag } from './intents.js';
import { teamEnabled, approverByTelegram } from './team.js';
import { agentLine, argumentsLine, requestLine, chainLine, quorumLine, sessionsLine, recapFor, formats, defang, ownerTrustLine, valueText, shownText, reasonList } from './content.js';
import { RECAP_LINE_MAX } from './sessiontext.js';
import { telegramTrustedNow, ownerKeyConfigured, ownerKeyFileWaiting } from './owner.js';
import { evaluateOwnerState, decideChange, changeTag, describe as describeOwnerState, olderRunsLine, olderRunsConfirmNote, cancelLoosening, looseningTag, identityWaits } from './ownerstate.js';
import { formatDelay, whenText } from './ownersafety-core.js';
import { applyOwnerStateWithTrust, decideKeyByTelegram, keyConfirmMessage } from './ownertrust.js';
import { onProbation } from './probation.js';

const token = process.env.LEEWAY_TELEGRAM_BOT_TOKEN;
const chatId = process.env.LEEWAY_TELEGRAM_CHAT_ID?.trim(); // trimmed like the anchored identity (ownerstate.js telegramIdentity)
export const telegramEnabled = Boolean(token && chatId);
const api = (method, body) => fetch(`https://api.telegram.org/bot${token}/${method}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(35_000),
}).then((r) => r.json());
// The bot's public @username, read with getMe when polling starts, only with the MCP Apps card on (LEEWAY_MCP_APPS), and
// tried once more a minute later if that fails. Only the card (card.js) uses it: its "Open Telegram" button links to
// https://t.me/<username> (no token, nothing that decides). Null until known.
const BOT_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
let botUsername = null;
export const telegramBotUsername = () => botUsername;
/** True when the owner chat is a private chat with the bot (a positive chat id), not a group. */
export const telegramChatIsPrivate = () => /^\d+$/.test(String(chatId ?? '').trim());
// text from the ledger, the owner state or a request can carry control, bidirectional or invisible characters: shown as
// \uXXXX (teamlog.js printable). The one exception is the zero-width space content.js defang puts into links (`scheme:`
// ZWSP `//`, a letter, digit or `-`, ZWSP, `.` and a letter) so that they do not link: kept there, and only there; any
// other zero-width space (one that came with the text) is escaped like the rest
const ZWSP = String.fromCharCode(0x200b);
const defangZwsp = (t, i) => (t[i - 1] === ':' && t.startsWith('//', i + 1)) || (/[a-z0-9-]/i.test(t[i - 1] ?? '') && t[i + 1] === '.' && /[a-z]/i.test(t[i + 2] ?? ''));
function escText(s) {
  const t = String(s);
  const parts = [];
  let from = 0;
  for (let i = t.indexOf(ZWSP); i >= 0; i = t.indexOf(ZWSP, i + 1)) if (defangZwsp(t, i)) { parts.push(t.slice(from, i)); from = i + 1; }
  parts.push(t.slice(from));
  return parts.map(printableText).join(ZWSP);
}
const esc = (s) => escText(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
/** Text for a Telegram HTML message: invisible characters escaped (defang's own zero-width spaces kept), &, < and > escaped. */
export const escapeTelegramText = esc;
const usd = (v) => (v == null ? '?' : `$${Number(v).toFixed(2)}`);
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
  // multi-agent mode: the session is for the agent that asked, never for every agent
  return { merchant: a.session_host, budgetUsd: Number(budgetUsd.toFixed(6)), perPaymentUsd: price, hours, ...(a.agent_id && { agent: a.agent_id }) };
}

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

/** Message text: request, the agent that asked (multi-agent mode), value and counterparty, then the simulation summary, policy reasons and expiry. */
// Telegram refuses messages above 4096 characters: every part that can carry text from a request (summaries name
// typed-data types and app names, reasons, allowances, token symbols) is cut to a bounded length before it is escaped
// Request text is also defanged as Slack, Discord and email already do (content.js): bidi, zero-width and soft-hyphen
// characters removed, URLs broken with a zero-width space so Telegram does not auto-link merchant or agent text
// (an MPP realm, a URL query the agent wrote) and the only links in a card are the ones the server adds
const UNSAFE_CHARS = /[\p{Cf}\p{Zl}\p{Zp}]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu; // format (bidi, zero-width, soft hyphen, BOM), line separators, controls except tab and newline
const sanitize = (v) => defang(String(v ?? '').replace(UNSAFE_CHARS, ''));
/** Request-carried text made safe for a chat message (the cleaning every card applies; teamnotify.js uses it too). */
export const sanitizeRequestText = sanitize;
// (ids, the canonical counterparty host and values are server-made: cut and escaped only). Each field is one line: a
// line break or tab becomes a space (content.js cut does the same on every other channel)
const oneLine = (v) => sanitize(v).replace(/[\r\n\t]+/g, ' ');
const cut = (v, n) => { const t = oneLine(v); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// escaped text of at most n characters (an entity is never split); rcut: the same for request-carried text, sanitised first
const ecut = (v, n) => { const e = esc(v); if (e.length <= n) return e; return e.slice(0, n - 1).replace(/&[a-z#0-9]*$/i, '') + '…'; };
const rcut = (v, n) => ecut(oneLine(v), n);
const cutList = (xs, each, k = 10) => (xs ?? []).slice(0, k).map((x) => cut(x, each)).join('; ') + ((xs?.length ?? 0) > k ? `; +${xs.length - k} more` : '');
export function approvalText(a) {
  const d = a.details || {};
  const asset = (xs, n) => ecut(xs.slice(0, 8).map((x) => `${cut(x.amount, 40)} ${cut(x.symbol, 48)} (${usd(x.value_usd)})`).join(', ') + (xs.length > 8 ? `, +${xs.length - 8} more` : ''), n);
  return [
    `<b>Leeway · approval needed</b>  <code>${ecut(a.id, 32)}</code>`,
    // the agent that asked (multi-agent mode, or the single-agent LEEWAY_AGENT_ID label): the line every channel shows
    agentLine(a, formats.telegram),
    // the summary, counterparty, risk, warnings and reasons escaped as every channel shows them (content.js shownText:
    // \uXXXX for a bidi override or a zero-width character, never dropped; red team 1.8.0, P3-2)
    rcut(shownText(a.summary), 400),
    '',
    `Value: <b>${ecut(valueText(a), 64)}</b>${a.counterparty ? `  ·  to <code>${ecut(shownText(a.counterparty), 100)}</code>` : ''}`,
    // the chain or network and mainnet / testnet, the line every channel and the decision page show (content.js)
    chainLine(a, formats.telegram),
    d.out?.length ? `Out: ${asset(d.out, 300)}` : null,
    d.in?.length ? `In: ${asset(d.in, 300)}` : null,
    d.approvals?.length ? `Allowances: ${ecut(cutList(d.approvals, 160), 500)}` : null,
    d.onchain ? `On-chain: ${rcut(d.onchain, 300)}` : null,
    // an x402 POST: method, size, digest and what the preview hides (content.js requestLine, the line every channel shows)
    requestLine(a, formats.telegram),
    // an MCP spend firewall call: its arguments, whatever the risk (content.js argumentsLine, the line every channel shows)
    argumentsLine(a, formats.telegram),
    d.risk ? `Risk: ${rcut(shownText(d.risk), 250)}${d.warnings?.length ? ` · ${ecut(cutList(d.warnings.map(shownText), 160, 3), 250)}` : ''}`
      : d.warnings?.length ? `Warnings: ${ecut(cutList(d.warnings.map(shownText), 160, 3), 250)}` : null,
    // each reason keeps its "to allow …" hint when it is cut (content.js reasonList, as every channel shows it)
    a.reasons?.length ? `Why: ${ecut(reasonList(a.reasons.map((x) => oneLine(shownText(x)))), 800)}` : null,
    // x402: the budget sessions for this merchant and what each has left, the line every channel shows (content.js)
    sessionsLine(a, formats.telegram),
    // x402 after a budget session: what it already bought, the line every channel shows (content.js recapLine); merchant
    // labels sanitised and defanged like request text; sized so it fits after escaping (oldest items dropped into
    // "+N more"), so the cut after escaping is only a backstop
    ((t) => (t ? rcut(t, RECAP_LINE_MAX) : null))(recapFor(a)),
    // team mode: the same quorum line as Slack, Discord, email and the webhook (content.js)
    quorumLine(a, formats.telegram),
    // who the owner is when the key is not confirmed (1.9.0): the line every channel shows (content.js)
    ownerTrustLine(formats.telegram),
    `Expires: ${String(a.expires_at).slice(11, 16)} UTC`,
  ].filter((l) => l != null).join('\n');
}

// Binds the session button to the offer the owner saw: callback_data carries a hash of (approval, merchant,
// budget, cap, hours). The press is refused unless the offer recomputed from the stored approval hashes the same,
// so editing approvals.json after the message (another host, a higher price) starts no session.
const offerTag = (id, o) => createHash('sha256').update(JSON.stringify(['leeway-session-offer', String(id), o.merchant, o.budgetUsd, o.perPaymentUsd, o.hours, ...(o.agent ? [o.agent] : [])])).digest('hex').slice(0, 16);

/**
 * The grant the "Approve + grant" button would create for approval `a`, or null: transfers and swaps that name
 * their real recipient (grantable), never x402. Amount: max(request value, per-tx limit), capped by
 * LEEWAY_GRANT_MAX_USD and the hard cap, for GRANT_HOURS. The amount is shown on the button and bound in its tag.
 */
export function grantOffer(a) {
  if (!a?.grantable || a.kind === 'x402' || !(a.grant_scope || a.counterparty)) return null;
  const amountUsd = Number(Math.min(Math.max(Number(a.value_usd) || 0, policy.perTxLimitUsd), policy.grantMaxUsd, policy.hardCapUsd).toFixed(6));
  return amountUsd > 0 ? { counterparty: a.grant_scope || a.counterparty, amountUsd, hours: GRANT_HOURS, ...(a.agent_id && { agent: a.agent_id }) } : null;
}

/** Approve once (bound to the exact parameters, single use), Approve + $X grant (only when the request allows one), Approve + start a $X session (x402 only), Deny. */
export function approvalButtons(a) {
  // team mode: Approve and Deny only (one vote per approver); grants and sessions need their own quorum (CLI)
  const offer = teamEnabled() ? null : sessionOffer(a);
  const grant = teamEnabled() ? null : grantOffer(a);
  return [
    [{ text: '✅ Approve once', callback_data: `ap:${a.id}:${callbackTag(a.id, 'ap')}` }, ...(grant ? [{ text: `✅ Approve + $${grant.amountUsd} grant (${grant.hours}h)`, callback_data: `gr:${a.id}:${callbackTag(a.id, 'gr', grant.amountUsd)}` }] : [])],
    ...(offer ? [[{ text: `✅ Approve + start a $${offer.budgetUsd} session (${offer.hours}h, ≤$${offer.perPaymentUsd}/call)`, callback_data: `ss:${a.id}:${offerTag(a.id, offer)}` }]] : []),
    [{ text: '✕ Deny', callback_data: `dn:${a.id}` }],
  ];
}

/** A plain message to the owner chat (spend radar alerts and digests): no buttons, HTML-escaped by the caller. */
export async function sendOwnerMessage(html) {
  if (!telegramEnabled) return false;
  try { const r = await api('sendMessage', { chat_id: chatId, text: String(html).slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }); return Boolean(r?.ok); } catch { return false; }
}

/**
 * A message with buttons to the owner chat (allowance alerts, allowancealerts.js), HTML-escaped by the caller. Sent only to
 * the anchored owner chat, like approval cards. @returns {Promise<number|null>} the message id, or null when not sent
 */
export async function sendOwnerCard(html, keyboard) {
  if (!telegramEnabled || !telegramTrustedNow()) return null;
  try {
    const r = await api('sendMessage', { chat_id: chatId, text: String(html).slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true, ...(keyboard?.length && { reply_markup: { inline_keyboard: keyboard } }) });
    return r?.ok && Number.isInteger(r.result?.message_id) ? r.result.message_id : null;
  } catch { return null; }
}
/** Replaces the buttons of an owner chat message (an allowance alert after its Revoke press). */
export async function editOwnerCardButtons(messageId, keyboard) {
  if (!telegramEnabled || !Number.isInteger(messageId)) return false;
  try { return Boolean((await api('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: keyboard } }))?.ok); } catch { return false; }
}
// The Revoke button of an allowance alert (allowancealerts.js registers the handler while LEEWAY_ALLOWANCE_ALERTS is on in
// this process). The handler answers at once (the revoke itself runs the signing gate in the background) and never signs
// anything outside execute.js.
let revokePress = null;
/** Registers (fn) or clears (null) the handler of "rv" presses: fn({id, tag, by, messageId}) -> note. */
export function onRevokePress(fn) { revokePress = typeof fn === 'function' ? fn : null; }

/**
 * A held owner change (ownerstate.js): what changed, what stays in force, and Confirm / Keep buttons bound to it. Sent only
 * to the anchored owner chat (a held Telegram change sends nothing: the anchored bot is not this one).
 */
export async function notifyOwnerChange(h, older = null) {
  if (!telegramEnabled || !telegramTrustedNow() || !h?.change) return false;
  try {
    const r = await api('sendMessage', { chat_id: chatId, ...ownerChangeMessage(h, older) });
    return Boolean(r?.ok);
  } catch { return false; }
}
/**
 * The owner chat's message for a held owner change: {text, parse_mode, reply_markup}. A change that removes the owner key
 * (keyDowngrade: no key, or the opt-out, after an anchored owner key) gets no Confirm button (1.5.3, N3): it says how to
 * fix the client that started without the key settings (the exact LEEWAY_OWNER_PUBKEY), and that a removal on purpose is
 * confirmed with `leeway-mcp owner-key confirm <id>` and the anchored owner key. Keep stays. `older` (the start's
 * olderAckView): the ranges of decision entries without the ledger marker waiting are listed under the change (review V1
 * F1): without an owner key, confirming clears them.
 */
export function ownerChangeMessage(h, older = null) {
  const keep = [{ text: '✕ Keep the current settings', callback_data: `ox:${h.change}:${changeTag(h)}` }];
  const ol = olderRunsLine(older);
  const olderLines = ol ? ['', `<b>Older version:</b> ${esc(ol)}. ${esc(olderRunsConfirmNote(older))}`] : [];
  if (h.keyDowngrade) {
    const text = [`<b>Leeway · owner key missing in a client</b>  <code>${esc(h.change)}</code>`, 'A server started without your owner key settings. The change is <b>held</b>: your anchored owner key stays in force.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '',
      '<b>To fix it:</b> give that client or service (another MCP client, the Docker firewall service, a terminal) the same owner key settings as the others and restart it:', h.ownerKey ? `<code>LEEWAY_OWNER_PUBKEY=${esc(h.ownerKey)}</code>` : '<code>LEEWAY_OWNER_PUBKEY</code> (the anchored owner key)', 'Its next start with these settings withdraws this change.', '',
      `To remove the owner key on purpose, run <code>leeway-mcp owner-key confirm ${esc(h.change)}</code> in your own terminal with the anchored owner key. There is no Confirm button for this.`, ...olderLines, '', 'If you did not start such a client, something running as your OS user (the agent?) did: see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  // a change that loosens a setting a policy lock holds (1.15): nobody confirms it before the lock's date, no button
  if (h.locked?.length) {
    const text = [`<b>Leeway · locked setting loosened in a client</b>  <code>${esc(h.change)}</code>`, 'A server started with settings that loosen what a policy lock holds. The change is <b>held</b> and cannot be confirmed before the lock\'s date, not even with the owner key.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '', ...h.locked.map((x) => `🔒 <code>${esc(x.lock)}</code> until ${esc(String(x.until).slice(0, 16).replace('T', ' '))} UTC`), '',
      'To undo it, set the old value back and restart: that withdraws it.', ...olderLines, '', 'If you did not change it, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  // loosening the circuit breaker while an owner key is anchored (1.11): confirmed with the owner key only, no button
  if (h.breakerKey) {
    const text = [`<b>Leeway · circuit breaker loosened in a client</b>  <code>${esc(h.change)}</code>`, 'A server started with settings that turn the circuit breaker off or loosen it. The change is <b>held</b>: the anchored settings stay in force.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '',
      `With an owner key, only the owner key confirms this: run <code>leeway-mcp owner-key confirm ${esc(h.change)}</code> in your own terminal. There is no Confirm button for it.`, 'To undo it, set the old value back and restart: that withdraws it.', ...olderLines, '', 'If you did not change the breaker settings, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  // loosening the trading limits while an owner key is anchored (1.14): the owner key only, no button
  if (h.tradingKey) {
    const text = [`<b>Leeway · trading limits loosened in a client</b>  <code>${esc(h.change)}</code>`, 'A server started with settings that remove or loosen the trading limits. The change is <b>held</b>: the anchored settings stay in force.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '',
      `With an owner key, only the owner key confirms this: run <code>leeway-mcp owner-key confirm ${esc(h.change)}</code> in your own terminal. There is no Confirm button for it.`, 'To undo it, set the old value back and restart: that withdraws it.', ...olderLines, '', 'If you did not change the trading limits, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  // widening the reduce-only exit list while an owner key is anchored (1.15): the owner key only, no button
  if (h.reduceKey) {
    const text = [`<b>Leeway · reduce-only exit list widened in a client</b>  <code>${esc(h.change)}</code>`, 'A server started with settings that add or widen an exit the bot may use during a reduce-only stop. The change is <b>held</b>: the anchored settings stay in force.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '',
      `With an owner key, only the owner key confirms this: run <code>leeway-mcp owner-key confirm ${esc(h.change)}</code> in your own terminal. There is no Confirm button for it.`, 'To undo it, set the old value back and restart: that withdraws it.', ...olderLines, '', 'If you did not change the exit list, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  // shortening or turning off the loosen delay while an owner key is anchored (1.15): the owner key only, no button
  if (h.delayKey) {
    const text = [`<b>Leeway · loosen delay shortened in a client</b>  <code>${esc(h.change)}</code>`, 'A server started with settings that shorten or turn off the delay a confirmed loosening waits. The change is <b>held</b>: the anchored settings stay in force.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '',
      `With an owner key, only the owner key confirms this: run <code>leeway-mcp owner-key confirm ${esc(h.change)}</code> in your own terminal. There is no Confirm button for it. Once confirmed, it waits the old delay.`, 'To undo it, set the old value back and restart: that withdraws it.', ...olderLines, '', 'If you did not change it, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  // turning LEEWAY_ALLOWLIST_PARTIES off while an owner key is anchored (1.11, G-2): the owner key only, no button
  if (h.flagKey) {
    const text = [`<b>Leeway · allowlist parties turned off in a client</b>  <code>${esc(h.change)}</code>`, 'A server started with settings that turn LEEWAY_ALLOWLIST_PARTIES off. The change is <b>held</b>: the anchored settings stay in force.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '',
      `With an owner key, only the owner key confirms this: run <code>leeway-mcp owner-key confirm ${esc(h.change)}</code> in your own terminal. There is no Confirm button for it.`, 'To undo it, set the old value back and restart: that withdraws it.', ...olderLines, '', 'If you did not change it, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
    return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [keep] } };
  }
  const text = [`<b>Leeway · owner settings changed</b>  <code>${esc(h.change)}</code>`, 'The server started with settings that loosen what you set up. They are <b>held</b>: the anchored settings stay in force until you confirm.', '', ...(h.items ?? []).map((i) => `• ${esc(i)}`), '', `After confirming: ${esc(describeOwnerState(h.state))}`, ...olderLines, '', 'If you did not change this, something running as your OS user (the agent?) did: keep the current settings and see docs/AGENT_PROOF.md.'].join('\n');
  return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Confirm the change', callback_data: `oc:${h.change}:${changeTag(h)}` }], keep] } };
}
// A press on a held owner change's button: recorded with the Telegram attestation; a confirmation applies at once here
function handleOwnerChangeCallback(op, id, tag, by) {
  const ev = evaluateOwnerState();
  const h = ev.held.find((x) => x.change === id);
  if (!h) return 'This owner change is not held any more (confirmed, or the settings changed again): see `leeway-mcp owner-key changes`';
  if (tag !== changeTag(h)) return 'This button does not match the held change: use the latest message';
  // a removal of the owner key is confirmed only with the anchored owner key, in a terminal (1.5.3, N3): a Confirm press
  // from an older message or a crafted callback decides nothing (decideChange refuses it too)
  if (op === 'oc' && h.breakerKey) return `Loosening the circuit breaker is not confirmed in Telegram while an owner key is set: run leeway-mcp owner-key confirm ${h.change} in your own terminal`;
  if (op === 'oc' && h.tradingKey) return `Loosening the trading limits is not confirmed in Telegram while an owner key is set: run leeway-mcp owner-key confirm ${h.change} in your own terminal`;
  if (op === 'oc' && h.reduceKey) return `Widening the reduce-only exit list is not confirmed in Telegram while an owner key is set: run leeway-mcp owner-key confirm ${h.change} in your own terminal`;
  if (op === 'oc' && h.locked?.length) return `This change loosens a setting a policy lock holds until ${String(h.locked[0].until).slice(0, 10)}: it cannot be confirmed before then (leeway-mcp lock list)`;
  if (op === 'oc' && h.delayKey) return `Shortening or turning off the loosen delay is not confirmed in Telegram while an owner key is set: run leeway-mcp owner-key confirm ${h.change} in your own terminal`;
  if (op === 'oc' && h.flagKey) return `Turning LEEWAY_ALLOWLIST_PARTIES off is not confirmed in Telegram while an owner key is set: run leeway-mcp owner-key confirm ${h.change} in your own terminal`;
  if (op === 'oc' && h.keyDowngrade) return `Removing the owner key is not confirmed in Telegram. If a client or service started without your owner key settings, give it the same LEEWAY_OWNER_PUBKEY${h.ownerKey ? ` (${h.ownerKey})` : ''} and restart it: that withdraws ${h.change}. To remove the owner key on purpose: leeway-mcp owner-key confirm ${h.change}, in your own terminal`;
  const r = decideChange(id, { signer: 'telegram', by, decision: op === 'oc' ? 'confirm' : 'reject', ev });
  if (op === 'oc') {
    try { applyOwnerStateWithTrust(evaluateOwnerState({ write: true })); } catch { /* applied at the next start */ }
    // with a loosen delay (1.15): queued, and a card with the Cancel button follows
    // an owner identity change with the loosen delay (1.15): the first press starts the wait, nothing is applied
    if (r.waiting) { if (r.waiting.started) notifyLoosening(r.waiting).catch(() => {}); return `⏳ Owner change ${r.change} is NOT applied yet: the loosen delay (${formatDelay(r.waiting.delay)}) applies to owner identity changes. Press Confirm again from ${whenText(r.waiting.eta)} to apply it`; }
    if (r.queued) { notifyLoosening(r.queued).catch(() => {}); return `✅ Confirmed owner change ${r.change}: QUEUED, in force ${r.queued.eta ? `at ${whenText(r.queued.eta)}` : 'once dated'} (loosen delay ${formatDelay(r.queued.delay)})`; }
    return `✅ Confirmed owner change ${r.change}: in force now`;
  }
  return `✕ Kept the current settings (owner change ${r.change} stays held)`;
}

/**
 * A confirmed loosening queued by the loosen delay (1.15, docs/LOOSEN_DELAY.md): what it loosens, when it is in force and
 * a Cancel button bound to it. {text, parse_mode, reply_markup}
 */
export function looseningMessage(p) {
  const eta = p.eta ? whenText(p.eta) : null;
  const head = p.identity?.length && p.status == null
    ? [`<b>Leeway · owner change waiting</b>  <code>${esc(p.change)}</code>`, `A change of who decides (owner key or Telegram owner chat) was confirmed once${p.by ? ` (${esc(p.by)})` : ''}. With the loosen delay (${esc(formatDelay(p.delay))}) it is <b>not applied</b>: it can be confirmed again from <b>${esc(eta ?? '?')}</b>, and only then applies.`]
    : null;
  const text = head ? [...head, '', ...(p.items ?? []).map((i) => `• ${esc(i)}`), '', `If you did not confirm this, press Cancel now, or run <code>leeway-mcp owner-state cancel ${esc(p.change)}</code>: the owner key and chat in force stay. Then change your owner passphrase or check who is in this chat (docs/LOOSEN_DELAY.md).`].join('\n') : [`<b>Leeway · loosening queued</b>  <code>${esc(p.change)}</code>`, `A change that loosens your limits was confirmed${p.by ? ` (${esc(p.by)})` : ''}. With the loosen delay (${esc(formatDelay(p.delay))}) it is <b>not in force yet</b>: ${eta ? `it applies at <b>${esc(eta)}</b>` : 'no ledger entry dates it, so it waits until it is cancelled'}${p.after ? ` (and not while ${esc(p.after)} waits)` : ''}.`, '', ...(p.items ?? []).map((i) => `• ${esc(i)}`), '',
    `If you did not confirm this, press Cancel now, or run <code>leeway-mcp owner-state cancel ${esc(p.change)}</code>: the settings before it stay in force. Then change your owner passphrase or check who is in this chat (docs/LOOSEN_DELAY.md).`].join('\n');
  return { text: text.slice(0, 4000), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✕ Cancel this change', callback_data: `lx:${p.change}:${looseningTag(p)}` }]] } };
}
/** Sends the queued-loosening card to the anchored owner chat. @returns {Promise<boolean>} */
export async function notifyLoosening(p) {
  if (!telegramEnabled || !telegramTrustedNow() || !p?.change) return false;
  try { return Boolean((await api('sendMessage', { chat_id: chatId, ...looseningMessage(p) }))?.ok); } catch { return false; }
}
// A press on Cancel: the queued loosening the button names (its tag binds the confirmation record)
function handleLooseningCancel(id, tag, by) {
  const ev = evaluateOwnerState();
  const p = (ev.delayed ?? []).filter((x) => x.change === id).at(-1);
  // an owner identity change whose wait runs (1.15): Cancel ends the wait, the change stays held
  const w = p ? null : identityWaits(ev).find((x) => x.change === id);
  if (w) {
    if (tag !== looseningTag(w)) return 'This button does not match the waiting change: use the latest message';
    const r = cancelLoosening(w.id, { by });
    return `✕ Cancelled the wait of owner change ${r.change}: it stays held, not in force`;
  }
  if (!p) return 'This change is not queued (see `leeway-mcp owner-key changes`)';
  if (tag !== looseningTag(p)) return 'This button does not match the queued change: use the latest message';
  if (p.status === 'cancelled') return `Already cancelled: owner change ${p.change} is not in force`;
  if (p.status === 'in-force') return `Owner change ${p.change} is already in force: to undo it, set the old values back and restart`;
  const r = cancelLoosening(p.id, { by });
  try { applyOwnerStateWithTrust(evaluateOwnerState()); } catch { /* in force at the next start */ }
  return `✕ Cancelled owner change ${r.change}: the settings before it stay in force`;
}

/**
 * An unconfirmed owner key (1.9.0, ownertrust.js): what it is and Confirm / Not mine buttons bound to the key and where it
 * appeared. Sent only to the anchored owner chat.
 */
export async function notifyKeyConfirm(t) {
  if (!telegramEnabled || !telegramTrustedNow() || !t?.key) return false;
  try { const r = await api('sendMessage', { chat_id: chatId, ...keyConfirmMessage(t) }); return Boolean(r?.ok); } catch { return false; }
}

export async function notifyApproval(a) {
  if (!telegramEnabled || !telegramTrustedNow()) return false;
  try {
    const r = await api('sendMessage', { chat_id: chatId, text: approvalText(a), parse_mode: 'HTML', reply_markup: { inline_keyboard: approvalButtons(a) } });
    if (r.ok) setMeta(a.id, { tgMessageId: r.result.message_id });
    return r.ok;
  } catch { return false; }
}

/**
 * Handles one button press and returns the note shown to the owner. Only the owner chat is accepted.
 * "gr" approves the request once and adds the grant its button showed (grantOffer: for a swap its grant scope,
 * kyberswap:<chain>:<sellToken>, so the grant covers only selling that token). The grant covers later requests,
 * not this one. "ap" and "gr" must carry the tag of the stored request (callbackTag). A request created before the
 * upgrade (3-byte id, untagged buttons) reaches decide(), which refuses to approve it (the agent requests it again);
 * it can still be denied. x402 approvals never create a grant.
 */
const NO_TAG = 'This button carries no request tag: use the buttons of the latest approval message, or `leeway-mcp approve <id>`';
// The checks every button press passes first: it was pressed in the owner chat (the chat Telegram says the message is in,
// never a field the press carries), and this bot and chat are the ones the owner state anchored. Null when it may go on
function ownerChatRefusal(q) {
  if (String(q?.message?.chat?.id) !== String(chatId)) return 'Not authorised';
  // a Telegram bot or chat that differs from the anchored one (a held owner change, ownerstate.js) decides nothing
  if (!telegramTrustedNow()) return 'Not authorised: this bot or chat is not the Telegram owner chat Leeway anchored (see `leeway-mcp owner-key changes`)';
  return null;
}
export function handleCallback(q) {
  // the stop card's button (1.11): stops every spend; anyone in the owner chat may press it, as anyone there may send /stop,
  // and it is taken wherever /stop is (stopCardPress checks the chat only)
  if (isStopCard(q?.data)) return stopCardPress(q).note;
  const refused = ownerChatRefusal(q);
  if (refused) return refused;
  const [op, id, tag, ...rest] = String(q.data).split(':');
  // the key confirmation buttons carry the message's issue time as a fourth part (they expire, and "Not mine" voids the
  // message's Confirm); every other button has three parts
  const keyButton = op === 'kc' || op === 'kn';
  if (!['ap', 'gr', 'ss', 'dn', 'ia', 'id', 'oc', 'ox', 'kc', 'kn', 'rv', 'lx'].includes(op) || !id || rest.length > (keyButton ? 1 : 0)) return 'Nothing to do';
  // Cancel on a queued loosening (1.15, docs/LOOSEN_DELAY.md): anyone in the owner chat, also in team mode (it only
  // tightens: the state accepted before the change stays in force)
  if (op === 'lx') { try { return handleLooseningCancel(id, tag, `telegram:${q.from?.username || q.from?.id}`); } catch (e) { return `Not cancelled: ${String(e.message).split('\n')[0].slice(0, 200)}`; } }
  // an unconfirmed owner key (1.9.0): Confirm (kc) or Not mine (kn), owner chat only, also in team mode
  if (keyButton) { try { return decideKeyByTelegram(op, id, tag, { issued: rest[0] ?? '', by: `telegram:${q.from?.username || q.from?.id}`, evaluate: () => evaluateOwnerState() }); } catch (e) { return e.message; } }
  if (op === 'oc' || op === 'ox') { try { return handleOwnerChangeCallback(op, id, tag, `telegram:${q.from?.username || q.from?.id}`); } catch (e) { return e.message; } }
  // Revoke on an allowance alert: approve(spender, 0) through the normal gate (allowancealerts.js). In team mode only a
  // registered approver may press it (the gate still asks for the quorum when the policy wants a human)
  if (op === 'rv') {
    if (teamEnabled() && !approverByTelegram(q.from?.id)) return 'Not authorised: you are not a registered approver';
    if (!revokePress) return 'Allowance alerts are off in this Leeway process (LEEWAY_ALLOWANCE_ALERTS): run `leeway-mcp allowances` for the exact revoke';
    try { return revokePress({ id, tag, by: `telegram:${q.from?.username || q.from?.id}`, messageId: q.message?.message_id }); } catch (e) { return e.message; }
  }
  if (teamEnabled()) return handleTeamCallback(q, op, id, tag);
  const by = `telegram:${q.from?.username || q.from?.id}`;
  if (op === 'ia' || op === 'id') { try { return handleIntentCallback(op, id, tag, by); } catch (e) { return e.message; } }
  const legacy = LEGACY_ID.test(id);
  try {
    if (op === 'ss') {
      // x402 only: approve this payment once and start a budget session for its exact merchant host. The offer
      // is recomputed from the stored approval (kind, session host, price), never taken from the button data.
      const req = getApproval(id);
      const offer = sessionOffer(req);
      if (!offer || !tag || tag !== offerTag(req.id, offer)) return 'No session is offered for this request: use Approve once';
      decide(id, 'approve', by, { signer: 'telegram' });
      try {
        const s = createSession({ merchants: [offer.merchant], budgetUsd: offer.budgetUsd, perPaymentUsd: offer.perPaymentUsd, hours: offer.hours, agent: offer.agent ?? null, createdVia: `${by} (approval ${req.id})`, signer: 'telegram' });
        return `✅ Approved + session ${s.id}: $${s.maxUsdTotal} for ${s.merchants.join(', ')}, ≤$${s.maxUsdPerPayment}/call, ${offer.hours}h${s.agentId ? ` (agent ${s.agentId})` : ''}`;
      } catch (e) { return `✅ Approved once (no session: ${e.message})`; }
    }
    if (op === 'gr') {
      // the offer is recomputed from the stored approval; x402 never gets one (a pre-upgrade item may still say grantable)
      const req = getApproval(id);
      const offer = grantOffer(req);
      if (!offer) return req?.kind === 'x402' ? 'x402 payments get no spend grant: use Approve once or the session button' : 'No grant is offered for this request: use Approve once';
      if (!tag && !legacy) return NO_TAG;
      decide(id, 'approve', by, { signer: 'telegram', tag: tag ? { op: 'gr', value: tag, extra: offer.amountUsd } : null });
      try {
        // swaps: the grant covers only selling the same token on the same chain (req.grant_scope)
        const g = createGrant({ counterparty: offer.counterparty, maxUsdTotal: offer.amountUsd, hours: offer.hours, agent: offer.agent ?? null, createdVia: `${by} (approval ${req.id})`, signer: 'telegram' });
        return `✅ Approved + grant ${g.id}: $${g.maxUsdTotal} to ${g.counterparty} for ${offer.hours}h${g.agentId ? ` (agent ${g.agentId})` : ''}`;
      } catch (e) { return `✅ Approved once (no grant: ${e.message})`; }
    }
    if (op === 'ap' && !tag && !legacy) return NO_TAG;
    // the server attests decisions from the owner chat, so they count when an owner key is configured
    const a = decide(id, op === 'ap' ? 'approve' : 'deny', by, { signer: 'telegram', tag: tag && op === 'ap' ? { op: 'ap', value: tag } : null });
    return a.status === 'approved' ? '✅ Approved' : '✕ Denied';
  } catch (e) { return e.message; }
}

/**
 * Team mode: the press is one vote of the approver whose Telegram user id pressed it (never of the chat). A user id that
 * is not in the approver registry is refused. A partial vote leaves the buttons in place for the other approvers.
 */
function handleTeamCallback(q, op, id, tag) {
  const ap = approverByTelegram(q.from?.id);
  // a press by someone who is not an approver is refused and written to the ledger (the team log shows it)
  if (!ap) { recordEvent('vote_refused', { ...(/^[0-9A-F]{6,16}$/i.test(id) ? { approval: id } : { target: id }), by: `telegram:${q.from?.id ?? '?'}`, reason: 'not a registered approver' }); return 'Not authorised: you are not a registered approver'; }
  // roster changes (team.js) are decided with key-signed votes only
  if (op === 'ap' && getApproval(id)?.kind === 'roster') return `Roster changes need key-signed votes: run leeway-mcp approve ${id} --as ${ap.id} on your machine (or deny here)`;
  const by = `telegram:${ap.id}`;
  const signer = { telegram: String(q.from.id) };
  try {
    if (op === 'gr' || op === 'ss') return 'Team approvals: grants and sessions are created from the CLI with their quorum (--as for each approver). Use Approve or Deny here';
    if (op === 'ia' || op === 'id') {
      if (op === 'ia' && !tag) return 'This button carries no scope tag: use the latest intent message';
      if (!getIntent(id)) return `no intent with id ${id}`;
      const i = decideIntent(id, op === 'ia' ? 'approve' : 'deny', by, { signer, approver: ap.id, tag: op === 'ia' ? tag : null });
      if (i.status === 'pending') return `Vote recorded for ${ap.id}: ${i.quorum?.progress ?? ''}`;
      return i.status === 'denied' ? `✕ Denied intent ${i.id}` : `✅ Approved mandate ${i.id} (${i.quorum?.progress ?? 'quorum met'})`;
    }
    if (op === 'ap' && !tag) return NO_TAG;
    const a = decide(id, op === 'ap' ? 'approve' : 'deny', by, { signer, approver: ap.id, tag: tag && op === 'ap' ? { op: 'ap', value: tag } : null });
    if (a.status === 'pending') return `Vote recorded for ${ap.id}: ${a.quorum?.progress ?? ''}${a.quorum?.rules?.some((r) => r.via === 'key') ? '. Rules marked via:key count only key-signed votes: approve from the CLI with --as' : ''}`;
    return a.status === 'approved' ? `✅ Approved (${a.quorum?.progress ?? 'quorum met'})` : '✕ Denied';
  } catch (e) { return e.message; }
}

/* ---------------- intent mandates ---------------- */
const short = (a) => esc(a);
const assetLine = (xs) => xs.map((x) => `${x.symbol ? `${esc(x.symbol)} ` : ''}<code>${esc(x.asset)}</code>`).join(', ');
/**
 * The owner's view of a proposed intent mandate: every field of the scope, in full (addresses are never shortened),
 * what is never waived, and the scope hash the button is bound to. The purpose was written by the agent.
 */
export function intentText(i) {
  const s = i.scope || {};
  return [
    `<b>Leeway · intent mandate</b>  <code>${esc(i.id)}</code>`,
    `Purpose (written by the agent): <i>${esc(s.purpose ?? '')}</i>`,
    '',
    s.agent ? `Agent: <code>${esc(s.agent)}</code> (the mandate covers this agent only)` : null,
    `Action: <b>${esc(s.action)}</b> on <b>${esc(s.chain)}</b>`,
    s.action === 'swap' ? `Sell: ${assetLine(s.assets || [])}` : s.assets?.length ? `Assets that may leave the wallet: ${assetLine(s.assets)}` : 'Assets that may leave the wallet: none',
    s.buy_assets ? `Buy: ${assetLine(s.buy_assets)}` : null,
    s.max_slippage_bps != null ? `Max slippage: ${s.max_slippage_bps} bps` : null,
    s.schemes ? `x402 schemes: ${s.schemes.map((x) => `<code>${esc(x)}</code>`).join(', ')}${s.schemes.includes('upto') ? ' (upto is charged at its maximum)' : ''}` : null,
    s.protocols ? `Protocols: ${s.protocols.map((x) => `<code>${esc(x)}</code>`).join(', ')}` : s.action === 'x402' ? 'Protocols: x402 and MPP charges to these merchants' : null,
    s.counterparties ? `${s.action === 'x402' ? 'Merchants' : 'Recipients'}: ${s.counterparties.map((c) => `<code>${short(c)}</code>`).join(', ')}` : null,
    s.contract ? `Contract: <code>${esc(s.contract)}</code> · methods ${s.methods.map((m) => `<code>${esc(m)}</code>`).join(', ')}` : null,
    // a pin in tokens with decimals and its USD (charged to the budget), then the smallest-unit amount the scope hash binds
    s.allowances ? `Allowances it may grant (exact, charged to the budget): ${s.allowances.map((x) => `${x.amount != null ? `<b>${esc(x.amount)} ${esc(x.symbol ?? '')}</b> (${usd(x.value_usd)}, <code>${esc(x.amount_atomic)}</code> smallest units)` : `<code>${esc(x.amount_atomic)}</code> smallest units (no price: not coverable)`} of <code>${esc(x.token)}</code> to <code>${esc(x.spender)}</code>`).join('; ')}` : (s.action === 'contract-call' ? 'Allowances it may grant: none' : null),
    `Budget: <b>${usd(s.max_total_usd)}</b> in total · at most ${usd(s.max_per_tx_usd)} per transaction · at most ${esc(s.max_transactions)} transactions`,
    `Valid: ${esc(s.hours)}h from approval`,
    `Never waived: deny lists, hard cap ${usd(policy.hardCapUsd)}, velocity limits, counterparty budgets, unknown reputation, simulation warnings, authority changes`,
    `Scope hash: <code>${esc(String(i.scope_hash).slice(0, 16))}</code> · request expires ${esc(String(i.expires_at ?? '').slice(11, 16))} UTC`,
  ].filter((l) => l != null).join('\n');
}
/** Approve (bound to the hash of the scope shown) and Deny. */
export function intentButtons(i) {
  return [
    [{ text: `✅ Approve mandate (${usd(i.scope?.max_total_usd)}, ${i.scope?.hours}h)`, callback_data: `ia:${i.id}:${intentCallbackTag(i.id)}` }],
    [{ text: '✕ Deny', callback_data: `id:${i.id}` }],
  ];
}
export async function notifyIntent(i) {
  if (!telegramEnabled) return false;
  try {
    const r = await api('sendMessage', { chat_id: chatId, text: intentText(i), parse_mode: 'HTML', reply_markup: { inline_keyboard: intentButtons(i) } });
    return Boolean(r.ok);
  } catch { return false; }
}
// "ia" approves an intent mandate: the tag in the callback must match the hash of the stored scope (decideIntent
// checks it under the store lock), so a press only approves the scope its message showed. "id" denies.
function handleIntentCallback(op, id, tag, by) {
  if (op === 'id') { const i = decideIntent(id, 'deny', by); return `✕ Denied intent ${i.id}`; }
  if (!tag) return 'This button carries no scope tag: use the latest intent message, or `leeway-mcp intent approve <id>`';
  if (!getIntent(id)) return `no intent with id ${id}`;
  const i = decideIntent(id, 'approve', by, { signer: 'telegram', tag });
  return `✅ Approved mandate ${i.id}: ${usd(i.scope.max_total_usd)} for ${i.scope.action} on ${i.scope.chain} until ${String(i.valid_until).slice(0, 16).replace('T', ' ')} UTC`;
}

// A getUpdates answer that is not ok is not an empty result. 409 means another process polls this bot token: Telegram
// answers the older poll with "409 Conflict: terminated by other getUpdates request" (the leeway server and the
// firewall proxy share the owner's bot). Anything else (401, 429, 5xx) is an error. Re-polling 200 ms later would let
// two pollers displace each other several times a second, and risk a 429 that delays approval messages (the rate limit
// is per bot), so wait 30 s after a 409 and 5 s after any other error. Only one process then polls at a time (they may
// take turns), and a press applies whichever process receives it, because both decide from the same state.
export const POLL_CONFLICT_MS = 30_000;
export const POLL_ERROR_MS = 5_000;
export const pollRetryMs = (r) => (r?.ok === true ? 200 : r?.error_code === 409 ? POLL_CONFLICT_MS : POLL_ERROR_MS);

// The stop switch from the owner chat (docs/STOP.md): /stop [reason] stops every spend on this ledger (anyone in the owner
// chat may: it only tightens), /resume lifts it with the chat's attestation (the owner chat is an owner channel, as for
// approvals; not in team mode, where a group member is not the owner: resume from the CLI there), /status shows it.
// Messages from any other chat are ignored. Returns the reply (HTML), or null when the message is not one of these.
export const STOP_CMD_MAX_AGE_MS = 120_000;
// /reduce [reason] (1.15, docs/STOP.md "Reduce-only stop"): a reduce-only stop, as /stop (anyone in the owner chat may: with
// a full stop in force it changes nothing, the stricter holds). Its own command, never a word inside /stop's reason
const STOP_CMD_RE = /^\/(stop|reduce|resume|status)(?:@([A-Za-z0-9_]{5,32}))?(?:\s+([\s\S]*))?$/;
const REDUCE_LINE = 'Reduce-only: new positions are refused; revokes and the exits on the owner\'s list (LEEWAY_REDUCE_EXITS) are signed when the simulation shows value coming back to the wallet.';
const when = (t) => `${String(t).slice(0, 16).replace('T', ' ')} UTC`;
// the reason is text whoever stopped wrote (an agent can stop too): labelled as theirs, never as a word from Leeway (red team R1)
// an agent-written reason (stop_spending) in <code>: no client autolinks or turns anything in it into a command (self-stop red team R1 B-3);
// it already starts with its agent-written label (policy.js stopShown), so it is not labelled a second time
// an owner key (loaded, or a key file created after this process started): Telegram is stop-only (owner decision 8)
const keyed = () => ownerKeyConfigured() || ownerKeyFileWaiting();
// how a stop is lifted with an owner key: on probation (1.9.0) the key lifts no stop until it is confirmed (red team 1.9.0 pass 1, RT1-1)
const keyLift = () => (onProbation() ? 'The owner key is on probation, so it lifts no stop until it is confirmed (Confirm on Leeway\'s key message in a Telegram owner chat anchored before the key); a stop given with --for lifts itself. Then run <code>leeway-mcp resume</code> in your own terminal.' : 'Lift it with <code>leeway-mcp resume</code> in your own terminal (owner key).');
const stopLine = (s) => `since ${when(s.since)} by ${esc(s.by)}${s.until ? `; lifts itself at ${when(s.until)}` : '; until the owner resumes'}${!s.reason ? '' : s.agentWritten ? `\nReason: <code>${esc(printableText(s.reason))}</code>` : s.leewayWritten ? `\nReason (from Leeway): ${esc(printableText(s.reason))}` : `\nReason given by ${esc(s.by)} (their words, not Leeway's): <i>${esc(printableText(s.reason))}</i>`}`;
export function handleStopCommand(message, { now = Date.now() } = {}) {
  if (!message || String(message.chat?.id) !== String(chatId)) return null;
  const m = STOP_CMD_RE.exec(String(message.text ?? '').trim());
  if (!m) return null;
  const [, cmd, toBot = null, rest = ''] = m;
  // /cmd@OtherBot in a group is addressed to another bot (red team R1 P4-2). While this bot's name is not known yet, only
  // a /resume is ignored (a /stop or /status only tightens or reads)
  if (toBot && (botUsername ? toBot.toLowerCase() !== botUsername.toLowerCase() : cmd === 'resume')) return null;
  // Telegram keeps updates for 24 hours: a command sent while no Leeway process was polling is not acted on later (a queued
  // /resume must not lift a stop written after it). A message without a date counts as stale (red team R1 P2-2)
  const sent = Number(message.date) * 1000;
  const tNow = new Date(now).getTime();
  if (!(Number.isFinite(sent) && sent > 0)) return `Ignored /${cmd}: the message carries no date. Send it again.`;
  if (tNow - sent > STOP_CMD_MAX_AGE_MS) return `Ignored /${cmd}: it was sent ${Math.round((tNow - sent) / 60_000)} min ago, while Leeway was not reading this chat. Send it again if you still mean it.`;
  const tg = Number.isSafeInteger(Number(message.message_id)) && Number(message.message_id) > 0 ? { chat: String(message.chat.id), msg: Number(message.message_id) } : null;
  try {
    if (cmd === 'status') { const s = spendStop(now); return s ? `⛔ <b>Spending is STOPPED${s.mode === 'reduce' ? ' (reduce-only)' : ''}</b> ${stopLine(s)}.${s.mode === 'reduce' ? `\n${REDUCE_LINE}` : ''}\n${keyed() ? keyLift() : 'Send /resume to lift it.'}` : '✅ Spending is not stopped. Send /stop to stop every spend at once, or /reduce to let only the owner\'s exits through.'; }
    // one message acts once, in every process and after any restart (Telegram re-delivers an update until a later poll
    // confirms it): its id is in the ledger entry it made, attested under the bot token, matched exactly (red team R1 P2-2,
    // R2-2). Never silent: the owner is told it was already done
    const seen = tg ? telegramCommandSeen(tg.chat, tg.msg, cmd === 'stop' || cmd === 'reduce' ? 'stop' : 'resume') : 0;
    if (seen) return `Already done: this /${cmd} is ledger entry ${seen}. Nothing changed. Send /status to see the stop state.`;
    if (cmd === 'stop' || cmd === 'reduce') {
      stopSpending({ by: 'telegram', reason: rest, tg, ...(cmd === 'reduce' && { mode: 'reduce' }) }, now);
      return stoppedReply(spendStop(now), cmd === 'reduce');
    }
    if (teamEnabled()) return 'In team mode a stop is lifted from the CLI with the owner key (<code>leeway-mcp resume</code>): a member of the group chat is not the owner.';
    // with an owner key Telegram is stop-only (owner decision 8, red team R1 P2-1)
    if (keyed()) return `An owner key is set${ownerKeyConfigured() ? '' : ' (created after this server started)'}: this chat can stop spending, but only the owner key lifts a stop. Run <code>leeway-mcp resume</code> in your own terminal.`;
    const r = resumeSpending({ signer: 'telegram', by: 'telegram', notBefore: sent, tg }, now);
    if (!r.resumed) return r.why === 'spending is not stopped' ? '✅ Spending is not stopped: nothing to resume.' : `Not resumed: ${esc(r.why ?? 'a stop is still in force')}`;
    return '✅ <b>Resumed.</b> Spending follows the limits and approvals again.';
  } catch (e) { return `The ledger could not be written: ${esc(String(e?.message ?? e).split('\n')[0].slice(0, 200))}. Nothing changed.`; }
}

// the owner chat's answer once spending is stopped from it (/stop, the stop card)
const stoppedReply = (s, askedReduce = false) => `⛔ <b>Spending STOPPED${s?.mode === 'reduce' ? ' (reduce-only)' : ''}</b> ${s ? stopLine(s) : ''}.\n${s?.mode === 'reduce' ? `Every Leeway process on this ledger refuses every new position from its next decision on. ${REDUCE_LINE}` : `Every Leeway process on this ledger refuses every spend from its next decision on (revokes still pass).${askedReduce ? ' A full stop is in force too, so the stricter one holds: no exit passes until it is lifted.' : ''}`} ${keyed() ? (onProbation() ? `${keyLift()} This chat can stop, not resume.` : 'Lift it with <code>leeway-mcp resume</code> in your own terminal (owner key): this chat can stop, not resume.') : teamEnabled() ? 'In team mode a stop is lifted from the CLI with the owner key (<code>leeway-mcp resume</code>).' : 'Send /resume to lift it.'}`;

/* ---------------- the stop card (1.11, docs/STOP.md#the-stop-card-1110) ---------------- */
// One message with one button, "Stop all spending", in the owner chat (send /stopcard there; pin it to keep it at hand;
// Leeway also sends it once after each circuit breaker trip: breakeralert.js). A press engages the stop switch exactly as
// /stop does (a spend_stop entry, every process, revokes still pass), and is taken from the owner chat only: the same
// check as /stop (the chat id), not the extra Telegram owner chat check of the approval buttons, because a stop only
// tightens (red team 1.11 RT-5). There is no resume button: lifting the stop is what it always was (with an owner key:
// `leeway-mcp resume` and the passphrase, in a terminal; without one: /resume here or the CLI). A press while spending is
// stopped writes nothing. The button carries no secret and no state: anyone in the owner chat may press it, as anyone
// there may send /stop. The stop entry records the chat, the card's message id and who pressed it (Telegram user id).
export const STOP_CARD_DATA = 'sa:all';
// the card's second button (1.15): a reduce-only stop, as /reduce
export const STOP_CARD_REDUCE = 'sa:reduce';
const isStopCard = (d) => String(d) === STOP_CARD_DATA || String(d) === STOP_CARD_REDUCE;
export function stopCardMessage() {
  const lift = keyed() ? 'Lifting a stop needs the owner key: <code>leeway-mcp resume</code> in your own terminal (this chat can stop, not resume).' : teamEnabled() ? 'In team mode a stop is lifted from the CLI with the owner key (<code>leeway-mcp resume</code>).' : 'Lift a stop with /resume here or <code>leeway-mcp resume</code>.';
  const text = ['<b>Leeway · stop switch</b>', 'One tap stops every spend on this ledger at once, in every Leeway process (revokes still pass). Nothing resumes on its own.', '<b>Reduce-only</b> stops every new position but lets the bot close: the exits on your list (LEEWAY_REDUCE_EXITS) still pass when the simulation shows value coming back.', lift, '', 'Pin this message to keep the buttons at hand. Only a press in this chat counts.'].join('\n');
  return { text, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '⛔ Stop all spending', callback_data: STOP_CARD_DATA }], [{ text: '🔻 Reduce-only', callback_data: STOP_CARD_REDUCE }]] } };
}
/** Sends the stop card to the owner chat (LEEWAY_TELEGRAM_CHAT_ID, where /stop is taken). @returns {Promise<boolean>} */
export async function sendStopCard() {
  if (!telegramEnabled) return false;
  try { return Boolean((await api('sendMessage', { chat_id: chatId, ...stopCardMessage() }))?.ok); } catch { return false; }
}
/**
 * A press on the stop card's button: {note (the press answer), html (a message to the owner chat, or null)}. Refused
 * outside the owner chat (the chat id, as /stop); writes nothing while spending is stopped already.
 */
export function stopCardPress(q, { now = Date.now() } = {}) {
  if (!q || String(q.message?.chat?.id) !== String(chatId)) return { note: 'Not authorised', html: null };
  try {
    const cur = spendStop(now);
    // a full stop over a reduce-only one is a tightening (1.15): written; anything else while stopped changes nothing
    const full = String(q.data) !== STOP_CARD_REDUCE;
    if (cur && !(full && cur.mode === 'reduce')) return { note: `⛔ Already stopped${cur.mode === 'reduce' ? ' (reduce-only)' : ''} since ${when(cur.since)} by ${String(cur.by).slice(0, 40)}: nothing changed`, html: null };
    const msg = Number(q.message?.message_id), from = Number(q.from?.id);
    const tg = Number.isSafeInteger(msg) && msg > 0 ? { chat: String(q.message.chat.id), msg, ...(Number.isSafeInteger(from) && from > 0 && { from }) } : null;
    const reduce = String(q.data) === STOP_CARD_REDUCE;
    stopSpending({ by: 'telegram:stop-card', tg, tgKind: 'stop-card', ...(reduce && { mode: 'reduce' }) }, now);
    return { note: reduce ? '🔻 Spending STOPPED (reduce-only)' : '⛔ Spending STOPPED', html: stoppedReply(spendStop(now), reduce) };
  } catch (e) { return { note: 'The ledger could not be written: nothing changed', html: `The ledger could not be written: ${esc(String(e?.message ?? e).split('\n')[0].slice(0, 200))}. Nothing changed.` }; }
}
/** /stopcard in the owner chat: the stop card to send there, or null (another chat, another bot's command, not this command). */
export function handleStopCardCommand(message) {
  if (!message || String(message.chat?.id) !== String(chatId)) return null;
  const m = /^\/stopcard(?:@([A-Za-z0-9_]{5,32}))?\s*$/.exec(String(message.text ?? '').trim());
  if (!m || (m[1] && botUsername && m[1].toLowerCase() !== botUsername.toLowerCase())) return null;
  return stopCardMessage();
}

// The getUpdates offset lives in memory only (red team R2-1: a persisted offset file in the agent-writable state folder
// could be set so high that Telegram confirms and drops every update, /stop and approval buttons included). After a restart
// Telegram re-delivers what was not confirmed yet: a command older than STOP_CMD_MAX_AGE_MS is refused, a command already
// acted on is matched by its message id in the ledger, and an approval already decided says so.
let polling = false;
export function startTelegramPolling() {
  if (!telegramEnabled || polling || !telegramTrustedNow()) return;
  polling = true;
  {
    const getMe = (retry) => api('getMe', {}).then((r) => { const u = r?.ok ? r.result?.username : null; if (BOT_USERNAME_RE.test(String(u ?? ''))) botUsername = String(u); else throw new Error('no username'); })
      .catch(() => { if (retry) setTimeout(() => getMe(false), 60_000).unref?.(); });
    getMe(true);
  }
  let offset = 0;
  let conflictSeen = false;
  const tick = async () => {
    try {
      const r = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['callback_query', 'message'] });
      if (r?.ok !== true) {
        const conflict = r?.error_code === 409;
        if (conflict && !conflictSeen) console.error(`Telegram: another process polls this bot token (409 Conflict); polling again every ${POLL_CONFLICT_MS / 1000} s while it does`);
        conflictSeen = conflict;
        return setTimeout(tick, pollRetryMs(r));
      }
      conflictSeen = false;
      for (const u of r.result || []) {
        if (Number.isSafeInteger(u.update_id) && u.update_id >= offset) offset = u.update_id + 1;
        if (OL_ON && u.message && String(u.message.chat?.id) === String(chatId) && /^\/limits\b/.test(u.message.text || '')) {
          const text = await olSummary().then((s) => limitsText(s), (e) => `on-chain limit status unavailable: ${esc(e.message)}`);
          await api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
          continue;
        }
        const card = u.message ? handleStopCardCommand(u.message) : null;
        if (card) { await api('sendMessage', { chat_id: chatId, ...card }); continue; }
        const stopReply = u.message ? handleStopCommand(u.message) : null;
        if (stopReply) { await api('sendMessage', { chat_id: chatId, text: stopReply, parse_mode: 'HTML' }); continue; }
        const q = u.callback_query;
        if (!q) continue;
        // the stop card keeps its button (a pinned card is pressed again after a resume): answered, never edited
        if (isStopCard(q.data)) {
          const r = stopCardPress(q);
          await api('answerCallbackQuery', { callback_query_id: q.id, text: r.note.slice(0, 200) });
          if (r.html && String(q.message?.chat?.id) === String(chatId)) await api('sendMessage', { chat_id: chatId, text: r.html, parse_mode: 'HTML' });
          continue;
        }
        const note = handleCallback(q);
        await api('answerCallbackQuery', { callback_query_id: q.id, text: note.slice(0, 200) });
        if (/^[✅✕]|is already|^no approval|^no intent|not held any more/.test(note))await api('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: note.slice(0, 64), callback_data: 'noop' }]] } });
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
