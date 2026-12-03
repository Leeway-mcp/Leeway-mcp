// Where approval requests go. Every channel is off until its env is set, and every channel sends the
// same content (content.js: what leaves, what arrives, allowances, risk, reasons, expiry).
//
//   Telegram   buttons in the owner chat (telegram.js)
//   Slack      LEEWAY_SLACK_WEBHOOK_URL (incoming webhook), or LEEWAY_SLACK_BOT_TOKEN + LEEWAY_SLACK_CHANNEL
//   Discord    LEEWAY_DISCORD_WEBHOOK_URL
//   Email      LEEWAY_SMTP_HOST + LEEWAY_EMAIL_FROM + LEEWAY_EMAIL_TO (smtp.js, no dependency)
//   Webhook    LEEWAY_APPROVAL_WEBHOOK (+ LEEWAY_APPROVAL_WEBHOOK_SECRET): JSON for custom integrations
//
// Slack, Discord and email decide through decision links (decisions.js) when LEEWAY_DECISION_BASE_URL
// and the decision-link secret are set; otherwise their message says how to decide on the server. The
// webhook carries no link and no secret: it only notifies.
//
// Webhook signature (when LEEWAY_APPROVAL_WEBHOOK_SECRET is set):
//   X-Leeway-Signature:     sha256=<hex HMAC-SHA256(secret, body)>             (since 0.6, unchanged)
//   X-Leeway-Timestamp:     <unix seconds>
//   X-Leeway-Event-Id:      <random id, also in the body as event_id>
//   X-Leeway-Signature-256: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
// Receivers should check v1, reject a timestamp more than 5 minutes off, and drop a repeated event_id
// (verifyWebhook below does all three).
import crypto from 'node:crypto';
import { notifyApproval as notifyTelegram, telegramEnabled } from './telegram.js';
import { approvalLines, formats } from './content.js';
import { decisionLinks } from './decisions.js';
import { sendMail } from './smtp.js';

const env = process.env;
const TIMEOUT = 5000;
export const webhookEnabled = () => Boolean(env.LEEWAY_APPROVAL_WEBHOOK);
export const slackEnabled = () => Boolean(env.LEEWAY_SLACK_WEBHOOK_URL || (env.LEEWAY_SLACK_BOT_TOKEN && env.LEEWAY_SLACK_CHANNEL));
export const discordEnabled = () => Boolean(env.LEEWAY_DISCORD_WEBHOOK_URL);
export const emailEnabled = () => Boolean(env.LEEWAY_SMTP_HOST && env.LEEWAY_EMAIL_FROM && env.LEEWAY_EMAIL_TO);
/** Names of the channels configured in this process. */
export const enabledChannels = () => [telegramEnabled && 'telegram', slackEnabled() && 'slack', discordEnabled() && 'discord', emailEnabled() && 'email', webhookEnabled() && 'webhook'].filter(Boolean);

const cliHint = (id) => `run \`npx leeway-mcp approve ${id}\` (or deny ${id}) on the server${telegramEnabled ? ', or use the Telegram message' : ''}`;
const NOTE = 'opens a confirmation page; nothing is decided until you confirm there';

/* ---------------- message bodies (exported for the parity tests) ---------------- */

export function slackText(a, links = decisionLinks(a.id)) {
  const tail = links
    ? [`*Decide* (${NOTE}):`, `<${links.approve}|Approve once>   ·   <${links.deny}|Deny>`]
    : [`*Decide:* ${formats.slack.esc(cliHint(a.id))}`];
  return [...approvalLines(a, formats.slack), '', ...tail].join('\n');
}

export function discordText(a, links = decisionLinks(a.id)) {
  const tail = links ? [`**Decide** (${NOTE}):`, `Approve once: <${links.approve}>`, `Deny: <${links.deny}>`] : [`**Decide:** ${formats.discord.esc(cliHint(a.id))}`];
  const t = tail.join('\n');
  let head = approvalLines(a, formats.discord).join('\n');
  const room = 2000 - t.length - 4; // Discord's message limit; the links are never cut
  if (head.length > room) head = head.slice(0, room - 1) + '…';
  return `${head}\n\n${t}`;
}

export function emailText(a, links = decisionLinks(a.id)) {
  const tail = links ? [`Decide (${NOTE}):`, `  Approve once: ${links.approve}`, `  Deny:         ${links.deny}`, '', 'Each link works once and expires with the request. If you did not expect this email, deny or ignore it.']
    : [`Decide: ${cliHint(a.id)}`];
  return [...approvalLines(a, formats.plain), '', ...tail].join('\n');
}
export const emailSubject = (a) => `Leeway approval needed: ${a.id} · $${a.value_usd ?? '?'}`;

/* ---------------- senders: each returns true/false and never throws ---------------- */

const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'leeway-mcp', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT) });

export async function notifySlack(a) {
  if (!slackEnabled()) return false;
  try {
    const text = slackText(a);
    const msg = { text, unfurl_links: false, unfurl_media: false, mrkdwn: true };
    if (env.LEEWAY_SLACK_WEBHOOK_URL) return (await post(env.LEEWAY_SLACK_WEBHOOK_URL, msg)).ok;
    const api = (env.LEEWAY_SLACK_API_URL || 'https://slack.com/api').replace(/\/+$/, '');
    const r = await post(`${api}/chat.postMessage`, { channel: env.LEEWAY_SLACK_CHANNEL, ...msg }, { Authorization: `Bearer ${env.LEEWAY_SLACK_BOT_TOKEN}` });
    return r.ok && Boolean((await r.json()).ok);
  } catch { return false; }
}

export async function notifyDiscord(a) {
  if (!discordEnabled()) return false;
  try {
    // no mentions at all, no link embeds (flags 4 = SUPPRESS_EMBEDS)
    const r = await post(env.LEEWAY_DISCORD_WEBHOOK_URL, { content: discordText(a), allowed_mentions: { parse: [] }, flags: 4, username: 'Leeway' });
    return r.ok;
  } catch { return false; }
}

export async function notifyEmail(a) {
  if (!emailEnabled()) return false;
  try {
    const port = Number(env.LEEWAY_SMTP_PORT || (env.LEEWAY_SMTP_SECURITY === 'tls' ? 465 : env.LEEWAY_SMTP_SECURITY === 'none' ? 25 : 587));
    const security = env.LEEWAY_SMTP_SECURITY || (port === 465 ? 'tls' : 'starttls');
    await sendMail({ host: env.LEEWAY_SMTP_HOST, port, security, user: env.LEEWAY_SMTP_USER, pass: env.LEEWAY_SMTP_PASS, from: env.LEEWAY_EMAIL_FROM, to: env.LEEWAY_EMAIL_TO, subject: emailSubject(a), text: emailText(a) });
    return true;
  } catch { return false; }
}

/** The webhook JSON: the approval and its rendered text, never a decision link or a secret. */
export function webhookBody(a, { eventId = crypto.randomBytes(12).toString('hex'), timestamp = Math.floor(Date.now() / 1000) } = {}) {
  return {
    type: 'approval_requested', event_id: eventId, timestamp,
    approval: { id: a.id, kind: a.kind ?? null, summary: a.summary, value_usd: a.value_usd ?? null, counterparty: a.counterparty ?? null, reasons: a.reasons ?? [], expires_at: a.expires_at, details: a.details ?? null },
    text: approvalLines(a, formats.plain).join('\n'),
    approve_hint: `npx leeway-mcp approve ${a.id}  (or deny ${a.id})`,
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

export async function notifyWebhook(a) {
  const url = env.LEEWAY_APPROVAL_WEBHOOK;
  if (!url) return false;
  const body = webhookBody(a);
  const raw = JSON.stringify(body);
  const secret = env.LEEWAY_APPROVAL_WEBHOOK_SECRET;
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'leeway-mcp', ...(secret && webhookSignatureHeaders(raw, secret, body.timestamp, body.event_id)) };
  try {
    const r = await fetch(url, { method: 'POST', headers, body: raw, signal: AbortSignal.timeout(TIMEOUT) });
    return r.ok;
  } catch { return false; } // a slow or broken webhook never blocks the tool
}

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
