// Where approval requests and spend radar messages go. Every channel is off until its environment is set, and every
// channel sends the same facts (content.js: the agent that asked, what leaves, what arrives, allowances, risk,
// reasons, expiry).
//
//   Telegram   buttons in the owner chat (telegram.js)
//   Slack      LEEWAY_SLACK_WEBHOOK_URL (incoming webhook), or LEEWAY_SLACK_BOT_TOKEN + LEEWAY_SLACK_CHANNEL
//   Discord    LEEWAY_DISCORD_WEBHOOK_URL
//   Email      LEEWAY_SMTP_HOST + LEEWAY_EMAIL_FROM + LEEWAY_EMAIL_TO (smtp.js, no dependency)
//   Webhook    LEEWAY_APPROVAL_WEBHOOK (+ LEEWAY_APPROVAL_WEBHOOK_SECRET): JSON for custom integrations
// Every URL, token, password, address and the secret above is environment-only: a config file cannot set or change
// one (configfile.js CHANNEL_ENV_ONLY). Webhook URLs go through the SSRF guard (outbound.js): https only, public
// addresses only, no redirects; loopback only with LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on.
//
// Slack, Discord and email decide through decision links (decisions.js) when LEEWAY_DECISION_BASE_URL and the
// decision-link secret are set; otherwise their message says how to decide on the server. The webhook carries no
// link and no secret: it only notifies. Spend radar alerts and digests go to every channel, without links.
// Team mode (any of LEEWAY_APPROVERS, LEEWAY_APPROVERS_FILE, LEEWAY_QUORUM): messages carry only the Deny link, show the
// quorum line, and say that each approver approves with their own key (`approve <id> --as <approver>`) or their own
// Telegram button. Every channel names the agent that asked.
// No sender throws, logs, or returns a URL or a secret: the tools see channel names only.
//
// Webhook signature (when LEEWAY_APPROVAL_WEBHOOK_SECRET is set):
//   X-Leeway-Signature:     sha256=<hex HMAC-SHA256(secret, body)>             (since 0.6, unchanged)
//   X-Leeway-Timestamp:     <unix seconds>
//   X-Leeway-Event-Id:      <random id, also in the body as event_id>
//   X-Leeway-Signature-256: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
// Receivers should check v1, reject a timestamp more than 5 minutes off, and drop a repeated event_id
// (verifyWebhook below does all three).
import crypto from 'node:crypto';
import { notifyApproval as notifyTelegram, telegramEnabled, sendOwnerMessage } from './telegram.js';
import { approvalLines, formats, fromHtml, valueText, shownText } from './content.js';
import { decisionLinks } from './decisions.js';
import { linkCanApprove } from './team.js';
import { sendMail, smtpSecurity } from './smtp.js';
import { configErrors } from './config.js';
import { transport, urlError, loopbackAllowed } from './outbound.js';

const env = process.env;
const TIMEOUT = 5000;
// A URL channel whose URL the sender refuses (plain http, a private or loopback address, credentials in the URL: see
// outbound.js) is not enabled: nothing is ever sent to it, so the banner, doctor, radar and the agent's notified_via never
// list it. refusedChannels() says which and why (startup warning, doctor).
const urlOk = (u) => Boolean(u) && !urlError(u, { allowLoopback: loopbackAllowed(env) });
export const webhookEnabled = () => urlOk(env.LEEWAY_APPROVAL_WEBHOOK);
export const slackEnabled = () => urlOk(env.LEEWAY_SLACK_WEBHOOK_URL) || Boolean(env.LEEWAY_SLACK_BOT_TOKEN && env.LEEWAY_SLACK_CHANNEL && (!env.LEEWAY_SLACK_API_URL || urlOk(env.LEEWAY_SLACK_API_URL)));
export const discordEnabled = () => urlOk(env.LEEWAY_DISCORD_WEBHOOK_URL);
/** Configured URL channels the sender refuses: ["webhook: <why>", ...] (never a path or query of the URL). */
export const refusedChannels = () => [['webhook', env.LEEWAY_APPROVAL_WEBHOOK], ['slack', env.LEEWAY_SLACK_WEBHOOK_URL], ['discord', env.LEEWAY_DISCORD_WEBHOOK_URL]]
  .filter(([, u]) => u && !urlOk(u)).map(([name, u]) => `${name}: ${urlError(u, { allowLoopback: loopbackAllowed(env) })}`);
export const emailEnabled = () => Boolean(env.LEEWAY_SMTP_HOST && env.LEEWAY_EMAIL_FROM && env.LEEWAY_EMAIL_TO);
// an invalid LEEWAY_SMTP_SECURITY stops the server at start like every other invalid setting (and no email is sent)
{ const e = smtpSecurity(env).error; if (e) configErrors.push(e); }
/** Names of the channels configured in this process. */
export const enabledChannels = () => [telegramEnabled && 'telegram', slackEnabled() && 'slack', discordEnabled() && 'discord', emailEnabled() && 'email', webhookEnabled() && 'webhook'].filter(Boolean);

// team mode (team.js linkCanApprove): each approver approves with their own key or their own Telegram button; a decision
// link can only deny, so the messages carry only the Deny link and say how approvers approve
const approveCmd = (id) => (linkCanApprove() ? `npx leeway-mcp approve ${id}` : `npx leeway-mcp approve ${id} --as <approver>`);
const cliHint = (id) => (linkCanApprove()
  ? `run \`${approveCmd(id)}\` (or deny ${id}) on the server${telegramEnabled ? ', or use the Telegram message' : ''}`
  : `team approvals: each approver runs \`${approveCmd(id)}\` (their own key) on the server${telegramEnabled ? ' or presses their own button in the Telegram group' : ''}; deny with \`npx leeway-mcp deny ${id}\``);
const NOTE = 'opens a confirmation page; nothing is decided until you confirm there';
const noApproveLink = (id) => (linkCanApprove()
  ? `approve on the server: ${approveCmd(id)}`
  : `team approvals: this link can only deny. Each approver approves with ${approveCmd(id)} (their own key)${telegramEnabled ? ' or their own Telegram button' : ''}`);

/* ---------------- message bodies (exported for the parity tests) ---------------- */

export function slackText(a, links = decisionLinks(a.id)) {
  const tail = links
    ? [`*Decide* (${NOTE}):`, links.approve ? `<${links.approve}|Approve once>   ·   <${links.deny}|Deny>` : `<${links.deny}|Deny>   ·   ${formats.slack.esc(noApproveLink(a.id))}`]
    : [`*Decide:* ${formats.slack.esc(cliHint(a.id))}`];
  return [...approvalLines(a, formats.slack), '', ...tail].join('\n');
}

export function discordText(a, links = decisionLinks(a.id)) {
  const tail = links
    ? [`**Decide** (${NOTE}):`, links.approve ? `Approve once: <${links.approve}>` : formats.discord.esc(noApproveLink(a.id)), `Deny: <${links.deny}>`]
    : [`**Decide:** ${formats.discord.esc(cliHint(a.id))}`];
  const t = tail.join('\n');
  let head = approvalLines(a, formats.discord).join('\n');
  const room = 2000 - t.length - 4; // Discord's message limit; the links are never cut
  if (head.length > room) head = head.slice(0, room - 1) + '…';
  return `${head}\n\n${t}`;
}

export function emailText(a, links = decisionLinks(a.id)) {
  const tail = links
    ? [`Decide (${NOTE}):`, links.approve ? `  Approve once: ${links.approve}` : `  Approve:      ${noApproveLink(a.id)}`, `  Deny:         ${links.deny}`, '', `Each link works once, until ${String(links.expiresAt).slice(11, 16)} UTC at the latest. If you did not expect this email, deny or ignore it.`]
    : [`Decide: ${cliHint(a.id)}`];
  return [...approvalLines(a, formats.plain), '', ...tail].join('\n');
}
export const emailSubject = (a) => `Leeway approval needed: ${a.id} · ${valueText(a)}`;

/* ---------------- transports: each resolves to true/false and never throws ---------------- */

async function mail(subject, text) {
  if (!emailEnabled()) return false;
  try {
    const { security, port, error } = smtpSecurity(env);
    if (error) return false; // never a plain connection for a value that is not tls, starttls or none
    await sendMail({ host: env.LEEWAY_SMTP_HOST, port, security, user: env.LEEWAY_SMTP_USER, pass: env.LEEWAY_SMTP_PASS, from: env.LEEWAY_EMAIL_FROM, to: env.LEEWAY_EMAIL_TO, subject, text });
    return true;
  } catch { return false; }
}
async function slack(text) {
  if (!slackEnabled()) return false;
  try {
    const msg = { text, unfurl_links: false, unfurl_media: false, mrkdwn: true };
    if (env.LEEWAY_SLACK_WEBHOOK_URL) return (await transport.post(env.LEEWAY_SLACK_WEBHOOK_URL, msg, { timeout: TIMEOUT })).ok;
    const api = (env.LEEWAY_SLACK_API_URL || 'https://slack.com/api').replace(/\/+$/, '');
    const r = await transport.post(`${api}/chat.postMessage`, { channel: env.LEEWAY_SLACK_CHANNEL, ...msg }, { headers: { Authorization: `Bearer ${env.LEEWAY_SLACK_BOT_TOKEN}` }, timeout: TIMEOUT });
    return r.ok && JSON.parse(r.text || '{}').ok === true;
  } catch { return false; }
}
async function discord(content) {
  if (!discordEnabled()) return false;
  try {
    // no mentions at all, no link embeds (flags 4 = SUPPRESS_EMBEDS)
    return (await transport.post(env.LEEWAY_DISCORD_WEBHOOK_URL, { content: String(content).slice(0, 2000), allowed_mentions: { parse: [] }, flags: 4, username: 'Leeway' }, { timeout: TIMEOUT })).ok;
  } catch { return false; }
}

export const notifySlack = (a) => (slackEnabled() ? slack(slackText(a)) : Promise.resolve(false));
export const notifyDiscord = (a) => (discordEnabled() ? discord(discordText(a)) : Promise.resolve(false));
export const notifyEmail = (a) => (emailEnabled() ? mail(emailSubject(a), emailText(a)) : Promise.resolve(false));

/** The webhook JSON: the approval and its rendered text, never a decision link or a secret. */
export function webhookBody(a, { eventId = crypto.randomBytes(12).toString('hex'), timestamp = Math.floor(Date.now() / 1000) } = {}) {
  return {
    type: 'approval_requested', event_id: eventId, timestamp,
    // summary, counterparty, reasons and warnings: agent text, escaped like every channel (control, bidi, invisible
    // characters as \uXXXX; red team 1.8.0 re-test N7, round 3 R3-7)
    approval: { id: a.id, kind: a.kind ?? null, summary: shownText(a.summary), value_usd: a.details?.value_unknown === true ? null : a.value_usd ?? null, ...(a.details?.value_unknown === true && { value_unknown: true }), counterparty: a.counterparty == null ? null : shownText(a.counterparty), reasons: (a.reasons ?? []).map(shownText), expires_at: a.expires_at, agent_id: a.agent_id ?? null, agent_name: a.agent_name ?? null, ...(a.agent_id == null && a.agent_label && { agent_label: a.agent_label }), ...(a.quorum && { quorum: { required: a.quorum.required, rules: a.quorum.rules, progress: a.quorum.progress ?? null } }), details: a.details ? { ...a.details, ...(Array.isArray(a.details.warnings) && { warnings: a.details.warnings.map(shownText) }), ...(typeof a.details.risk === 'string' && { risk: shownText(a.details.risk) }) } : null },
    text: approvalLines(a, formats.plain).join('\n'),
    approve_hint: `${approveCmd(a.id)}  (or deny ${a.id})`,
  };
}

/** Headers that sign `raw` (the exact body string) at `timestamp`. */
export function webhookSignatureHeaders(raw, secret, timestamp, eventId) {
  return {
    'X-Leeway-Signature': 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'),
    'X-Leeway-Timestamp': String(timestamp),
    'X-Leeway-Event-Id': eventId,
    'X-Leeway-Signature-256': `t=${timestamp},v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}`,
  };
}

/**
 * For receivers: checks X-Leeway-Signature-256 over the raw body, the timestamp window and, with a `seen`
 * Set, that the event id was not delivered before. Returns { ok: true, event } or { ok: false, error }.
 */
export function verifyWebhook({ raw, headers, secret, toleranceSec = 300, now = Date.now(), seen = null }) {
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(h['x-leeway-signature-256'] || '');
  if (!m) return { ok: false, error: 'missing or malformed X-Leeway-Signature-256' };
  const want = crypto.createHmac('sha256', secret).update(`${m[1]}.${raw}`).digest();
  if (!crypto.timingSafeEqual(want, Buffer.from(m[2], 'hex'))) return { ok: false, error: 'bad signature' };
  if (Math.abs(now / 1000 - Number(m[1])) > toleranceSec) return { ok: false, error: 'timestamp outside the allowed window' };
  let event;
  try { event = JSON.parse(raw); } catch { return { ok: false, error: 'body is not JSON' }; }
  if (String(event.timestamp) !== m[1]) return { ok: false, error: 'timestamp in body and header differ' };
  if (seen) { if (seen.has(event.event_id)) return { ok: false, error: 'replayed event' }; seen.add(event.event_id); }
  return { ok: true, event };
}

// POSTs one JSON body to the approval webhook (through the SSRF guard), signed when a secret is set. Every body gets
// an event id and a timestamp, so radar events verify the same way as approval requests.
async function postWebhook(obj) {
  const url = env.LEEWAY_APPROVAL_WEBHOOK;
  if (!url) return false;
  const body = { event_id: crypto.randomBytes(12).toString('hex'), timestamp: Math.floor(Date.now() / 1000), ...obj };
  const raw = JSON.stringify(body);
  const secret = env.LEEWAY_APPROVAL_WEBHOOK_SECRET;
  try {
    return (await transport.post(url, raw, { headers: secret ? webhookSignatureHeaders(raw, secret, body.timestamp, body.event_id) : {}, timeout: TIMEOUT })).ok;
  } catch { return false; } // a slow, broken or refused webhook never blocks the tool
}
export const notifyWebhook = (a) => postWebhook(webhookBody(a));

/**
 * Spend radar: an alert or the daily digest to the owner, on every configured channel (Telegram message without
 * buttons; Slack, Discord and email as escaped text; webhook body `{type: 'radar_alert' | 'radar_digest', ...}` on the
 * approval webhook, signed the same way). `html` is what radar.js built: every field in it is escaped.
 * `telegram` false (1.9.0, the owner security event): every channel but Telegram, which got a message of its own.
 * `telegram: false` leaves the Telegram chat out (an allowance alert is sent there as a card with a Revoke button).
 * @returns {Promise<string[]>} the channels that accepted it (empty when none is configured or all failed)
 */
export async function notifyOwner({ html, webhook, telegram = true }) {
  const subject = fromHtml(String(html).split('\n')[0])[0].slice(0, 120) || 'Leeway radar';
  const sent = await Promise.all([
    telegramEnabled && telegram ? sendOwnerMessage(html).then((ok) => ok && 'telegram') : false,
    slackEnabled() ? slack(fromHtml(html, formats.slack).join('\n')).then((ok) => ok && 'slack') : false,
    discordEnabled() ? discord(fromHtml(html, formats.discord).join('\n')).then((ok) => ok && 'discord') : false,
    emailEnabled() ? mail(subject, fromHtml(html).join('\n')).then((ok) => ok && 'email') : false,
    webhook ? postWebhook(webhook).then((ok) => ok && 'webhook') : false,
  ]);
  return sent.filter(Boolean);
}
export const ownerChannels = () => enabledChannels();

/** Sends to every configured channel in parallel; returns the channels that accepted it (never a link). */
export async function notifyApproval(a) {
  const sent = await Promise.all([
    telegramEnabled ? notifyTelegram(a).then((ok) => ok && 'telegram') : false,
    notifySlack(a).then((ok) => ok && 'slack'),
    notifyDiscord(a).then((ok) => ok && 'discord'),
    notifyEmail(a).then((ok) => ok && 'email'),
    notifyWebhook(a).then((ok) => ok && 'webhook'),
  ]);
  const via = sent.filter(Boolean);
  return via.length ? via : ['none'];
}
