// Tickets: validation, ids, the "copy as GitHub issue" markdown (no contact data) and the owner's Telegram notice.
import { randomInt } from 'node:crypto';
import { KINDS } from './db.mjs';

export const MAX_TICKET_BYTES = 16 * 1024;
/**
 * The one security-ticket wording, shared with the site (site/js/ops-rules.js SECURITY_RESTRICTED, the form, feedback
 * and privacy pages; ops/test/site-contract.test.mjs keeps them equal).
 */
export const SECURITY_RESTRICTED = 'stored as restricted: only the maintainer can open it';
export const SECURITY_NOTICE = `Thanks. Your ticket was ${SECURITY_RESTRICTED}. Please do not describe vulnerabilities in this form: report them privately through a GitHub private advisory (https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new) or by email to security@leeway.icu.`;
const ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I
export const ID_RE = /^T-[23456789A-HJ-NP-Z]{6}$/;
export const newTicketId = () => 'T-' + Array.from({ length: 6 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join('');

const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const TG_RE = /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/;
/** Contact: an email or a Telegram handle (normalised to @handle). null when empty; undefined when invalid. */
export function normalizeContact(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s) return null;
  if (EMAIL_RE.test(s)) return s.toLowerCase();
  const t = s.replace(/^(https?:\/\/)?t\.me\//i, '');
  if (TG_RE.test(t)) return '@' + t.replace(/^@/, '');
  return undefined;
}

/**
 * Validate the parsed POST /api/tickets body against the contract.
 * -> { ok: true, ticket, honeypot: false } | { ok: true, honeypot: true } | { ok: false, error }
 */
export function parseTicket(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  if (body.website !== undefined && body.website !== null && body.website !== '') return { ok: true, honeypot: true };
  if (!KINDS.includes(body.kind)) return { ok: false, error: `kind must be one of ${KINDS.join(', ')}` };
  if (typeof body.message !== 'string') return { ok: false, error: 'message is required' };
  const message = body.message.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  const len = [...message].length;
  if (len < 10 || len > 4000) return { ok: false, error: 'message must be 10 to 4000 characters' };
  let rating = null;
  if (body.rating !== undefined && body.rating !== null && body.rating !== '') {
    if (body.kind !== 'review') return { ok: false, error: 'rating is only for reviews' };
    if (!Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5) return { ok: false, error: 'rating must be an integer from 1 to 5' };
    rating = body.rating;
  }
  const contact = normalizeContact(body.contact);
  if (contact === undefined) return { ok: false, error: 'contact must be an email address or a Telegram handle' };
  // Page: a leeway.icu path (and #anchor), never a query string. Another site's address keeps only its origin and path;
  // anything that is not http(s) (javascript:, data:, ...) is dropped.
  let page = null;
  if (typeof body.page === 'string' && body.page.trim()) {
    page = body.page.trim().slice(0, 300).replace(/[\u0000-\u001f\u007f]/g, '');
    try {
      const u = new URL(page, 'https://leeway.icu');
      page = u.origin === 'https://leeway.icu' ? (u.pathname + u.hash).slice(0, 300) : /^https?:$/.test(u.protocol) ? (u.origin + u.pathname).slice(0, 300) : null;
    } catch { page = null; }
  }
  const ts = Number(body.ts);
  if (!Number.isFinite(ts) || ts <= 0) return { ok: false, error: 'ts (client timestamp, ms) is required' };
  // Client clocks are not trusted for anything; a wildly wrong one only marks the ticket for a second look.
  const suspect = Math.abs(now - ts) > 24 * 3600_000 ? 'client clock off by more than a day' : null;
  return { ok: true, honeypot: false, ticket: { kind: body.kind, message, page, rating, contact, client_ts: Math.round(ts), restricted: body.kind === 'security', suspect } };
}

/**
 * Remove emails, Telegram links, every @mention (GitHub would notify that user or team, whatever its length) and
 * phone-like numbers from free text (for public export).
 */
export const redactContacts = (s) => String(s)
  .replace(/[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}/g, '[email removed]')
  .replace(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/[A-Za-z0-9_+/]+/gi, '[link removed]')
  .replace(/@[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?(?:\/[A-Za-z0-9_.-]+)?/g, '[mention removed]')
  .replace(/\+?\d[\d\s().-]{8,}\d/g, '[number removed]');

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
/** Shorten to at most max user-perceived characters (grapheme clusters), never inside an emoji or a combined letter. */
export function clipText(s, max) {
  const g = segmenter ? [...segmenter.segment(String(s))].map((x) => x.segment) : [...String(s)];
  return g.length > max ? g.slice(0, max - 1).join('').trimEnd() + '…' : g.join('');
}

const KIND_LABEL = { bug: 'bug', review: 'feedback', error: 'bug', question: 'question', security: 'security' };
/**
 * GitHub issue for a ticket: { title, body } (the title goes in GitHub's title field, not in the body). Never includes
 * contact, IP or notes; emails, links to Telegram, @mentions and phone numbers in the text are removed. Refuses
 * restricted tickets.
 */
export function githubIssue(t) {
  if (t.restricted) throw new Error('restricted (security) tickets are never exported: use a private advisory');
  const msg = redactContacts(t.message);
  const first = msg.split('\n').find((l) => l.trim()) || '';
  const title = `[${t.kind}] ${clipText(first.replace(/[#*_`>[\]]/g, '').replace(/\s+/g, ' ').trim(), 70)}`;
  const quote = msg.split('\n').map((l) => `> ${l}`).join('\n');
  const lines = [
    `Reported on leeway.icu (ticket ${t.id}, ${new Date(t.created).toISOString().slice(0, 10)}).`, '',
    `- Kind: ${t.kind}`,
    t.page ? `- Page: \`${redactContacts(String(t.page)).replace(/`/g, '')}\`` : null,
    t.rating ? `- Rating: ${t.rating}/5` : null,
    `- Suggested label: \`${KIND_LABEL[t.kind]}\``, '',
    '### Report', '', quote, '',
    '_Contact details of the reporter are kept private and are not part of this issue._',
  ];
  return { title, body: lines.filter((l) => l !== null).join('\n') };
}
/** The issue body only (kept for callers that want one string). */
export const githubIssueMarkdown = (t) => githubIssue(t).body;

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/**
 * The owner's Telegram notice. By default: id, kind, page, rating, length, whether a contact was left. Message text
 * only with includeText (never for restricted tickets), contact only with includeContact.
 */
export function telegramText(t, { includeText = false, includeContact = false, dashboardUrl = '' } = {}) {
  const L = [`<b>New ticket ${escHtml(t.id)}</b> · ${escHtml(t.kind)}${t.restricted ? ' · <b>restricted</b>' : ''}`];
  if (t.page) L.push(`Page: <code>${escHtml(t.page)}</code>`);
  if (t.rating) L.push(`Rating: ${t.rating}/5`);
  L.push(`${[...t.message].length} characters · contact: ${t.contact ? 'yes' : 'no'}${t.suspect ? ` · suspect: ${escHtml(t.suspect)}` : ''}`);
  if (includeText && !t.restricted) L.push('', escHtml([...t.message].slice(0, 600).join('')));
  if (includeContact && t.contact) L.push(`Contact: ${escHtml(t.contact)}`);
  if (dashboardUrl) L.push('', `${escHtml(dashboardUrl.replace(/\/+$/, ''))}/ops/tickets/${escHtml(t.id)}`);
  return L.join('\n');
}

/** Minimal Telegram sender: (html) => Promise<boolean>. The token is only used in the URL and never appears in errors. */
export function makeTelegram({ token, chatId, fetchImpl = globalThis.fetch, log = console.error }) {
  if (!token || !chatId) return null;
  return async (html) => {
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
      });
      if (!r.ok) log(`telegram notify: HTTP ${r.status}`);
      return r.ok;
    } catch (e) { log(`telegram notify failed (${e.name})`); return false; }
  };
}

/** The ticket notice: (ticket) => Promise<boolean>, or null without a token and chat id. */
export function makeNotifier({ token, chatId, fetchImpl = globalThis.fetch, log = console.error, ...opts }) {
  const send = makeTelegram({ token, chatId, fetchImpl, log });
  return send ? (ticket) => send(telegramText(ticket, opts)) : null;
}
export { escHtml };
