// Decision links: how the owner decides from Slack, Discord or email, where Leeway cannot receive button presses.
// Each message carries two URLs (Approve once, Deny) to the owner's Leeway decision endpoint.
//
// What a link token is. HMAC-SHA256, keyed by the decision-link secret (a random 32-byte file the owner creates with
// `leeway-mcp decision-secret init` and keeps out of the agent's reach, like the owner key), over:
//   {v: 2, id, h: the approval's paramsHash, a: the agent that asked (multi-agent mode) or null, c: a digest of what
//    the owner is shown (summary, value, reasons, counterparty, agent, expiry), d: approve | deny, iat, exp}
// A token is valid for that one approval, those exact parameters, that agent, that text, that one decision, and only
// until exp = min(the approval's expiry, issued + LEEWAY_DECISION_LINK_TTL_MIN, default 15 min, at most 60;
// a chat-client link on a plain-http loopback base URL: at most LOOPBACK_CHAT_TTL_MIN). All of it
// is checked again against the stored request, and once more under the approvals lock when the decision is written.
// Tokens are derived, never stored: approvals.json holds nothing that mints a link, and no tool returns one.
//
// Single use. A decision moves the approval out of "pending", and the ledger's approval_decided entry for it makes a
// second decision through any link fail even if approvals.json is put back to "pending".
//
// GET never decides. Opening a link (Slack and Discord unfurlers, mail scanners and link prefetchers all GET it) only
// renders a confirmation page. The decision is a POST from that page, which needs:
//   - the CSRF pair the page set: an HttpOnly SameSite=Strict cookie with a random nonce, and a hidden field holding
//     HMAC(secret, token, nonce); a POST from any other page, or without the cookie, decides nothing;
//   - a same-origin request: a POST whose Origin is not the decision base URL's origin, or whose Sec-Fetch-Site is
//     cross-site / same-site, is refused;
//   - to approve without an owner key: typing the 4-character code shown on the page (a scanner that "clicks" every
//     button still does not approve); with an owner key: the owner passphrase.
// With an owner key (owner.js), the server signs the decision with the owner key after the passphrase unlocks it,
// exactly like `leeway-mcp approve <id>` in a terminal: a leaked link, or a leaked link secret, can deny, never approve.
// The passphrase is only accepted when the base URL is https, or when the base URL's host is a loopback address and the
// request comes from loopback (a local browser). Five wrong passphrases or codes lock the link for that request; ten
// wrong ones in an hour, across all requests, lock link approvals for 15 minutes (this process). Every wrong one is
// written to the ledger (link_auth_failed), and spend radar alerts on them (link_guessing). Denying never needs the
// passphrase or code.
//
// Team approvals (team.js). In team mode, that is with any of LEEWAY_APPROVERS, LEEWAY_APPROVERS_FILE or LEEWAY_QUORUM
// set, a decision link can only DENY, never approve: a link carries no approver identity and no approver signature, so it
// would bypass the quorum. Approvals in team mode go through votes signed with an approver's own key (`leeway-mcp approve
// <id> --as <approver>`) or presses of an identified approver in the Telegram group. Messages then carry only the Deny
// link, the confirmation page refuses to approve, and decide() (approvals.js) refuses a link approval as well. A link
// deny denies the whole request, like a deny without --as; it is never recorded as a vote, so a `via:key` rule treats
// every link action as non-key.
//
// Passkey approvals (PREVIEW, passkeys.js, off unless LEEWAY_PASSKEY=preview): with the preview on and a passkey enrolled,
// the confirmation page of an approve link also offers "Approve once with a passkey". The passkey signs a challenge the
// server derives from this approval (id, paramsHash, use-by time, the digest of what the page shows, an expiry and a
// one-time nonce); it replaces the passphrase or the typed code, never the CSRF pair, the same-origin check, the team rule
// (links only deny in team mode) or the attempt limits. With the preview off, the page and the POST are exactly as above.
// Chat-client links (elicit.js, preview, LEEWAY_ELICIT=preview). A third kind of approve token, marked ch: "elicit", is
// minted only for an MCP URL-mode elicitation or for the MCP Apps card's decision-page button (card.js, preview since 1.5.0,
// LEEWAY_MCP_APPS=preview), that is a URL handed to the MCP client, which may be the agent itself.
// So it is never a credential on its own: it is minted only with an owner key whose encrypted file is on this server, a
// base URL that can take the passphrase (https, or a loopback http address), and outside team mode; its page always asks
// for the owner passphrase (never the 4-character code, even if the owner key goes away later); there is no deny token
// for it; and its wrong passphrases are counted apart from the other links (5 per request, 10 an hour, 15-minute lock),
// so an agent that guesses through a link it was handed cannot lock the owner out of the Slack, Discord or email links.
// Everything else (binding, expiry, CSRF, same origin, single use, the ledger re-check under the lock) is the same code.
// A chat-client link never offers or takes a passkey: it approves only with the owner passphrase (merge of both previews).
//
//   LEEWAY_DECISION_BASE_URL=https://leeway.example.com   (or http://127.0.0.1:3334 on this machine)   env only
//   LEEWAY_DECISION_SECRET_FILE=~/.leeway-mcp/decision-link.key   (default; created by decision-secret init)   env only
//   served by `leeway-mcp decisions`, by `leeway-mcp http` at /decide, or by the stdio server when
//   LEEWAY_DECISION_PORT is set (LEEWAY_DECISION_HOST, default 127.0.0.1)   env only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { getApprovalRecord, decide, APPROVAL_ID_RE, LEGACY_ID, LINK_TEAM_REFUSAL, decisionPayload, approvalUseMin, agentApprovalView } from './approvals.js';
import { passkeyPreview, mintApprovalChallenge, verifyApprovalAssertion, discardChallenge, enrollmentFor, completeRegistration } from './passkeys.js';
import { teamRequested, linkCanApprove, LINK_DECIDER } from './team.js';
import { ownerKeyConfigured, ownerKeyFile, unlockOwnerKey, ownerProofRequired } from './owner.js';
import { approvalDecidedInLedger, recordEvent, isLookalikeReason, ledgerLinkFails } from './policy.js';
import { approvalLines, formats, shownText } from './content.js';
import { numEnv } from './config.js';

const env = process.env;
export const decisionSecretFile = env.LEEWAY_DECISION_SECRET_FILE || path.join(os.homedir(), '.leeway-mcp', 'decision-link.key');
// how long a link works at most (it never outlives its approval). Lower is stricter: a config file may only lower it.
const LINK_TTL_MIN = numEnv('LEEWAY_DECISION_LINK_TTL_MIN', 15, { min: 0, max: 60, minExclusive: true, failClosed: 0 });
const MAX_TTL_MS = 60 * 60_000;
// a chat-client link on a plain-http loopback base URL (MCP Apps card, elicitation) lives at most this long
export const LOOPBACK_CHAT_TTL_MIN = 5;
const SKEW_MS = 2 * 60_000;
const MAX_PASS_TRIES = 5; // wrong passphrases or codes per request
const GLOBAL_FAILS = 10, GLOBAL_WINDOW_MS = 60 * 60_000, LOCK_MS = 15 * 60_000; // across requests (counted from the ledger too)

function loadSecret(file = decisionSecretFile) {
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64,}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
  } catch { return null; }
}
let secret = loadSecret(); // pinned at start, like the owner public key
const macKey = () => (secret ? crypto.createHmac('sha256', secret).update('leeway-decision-link-v2').digest() : null);
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();

/** True when a team setting is present (team.js teamRequested): links can then only deny. */
export const teamModeRequested = (e = env) => teamRequested(e);

export const decisionBaseUrl = () => (env.LEEWAY_DECISION_BASE_URL || '').trim().replace(/\/+$/, '');
/** True when messages can carry decision links: a base URL and a valid secret file. */
export const decisionLinksEnabled = () => Boolean(decisionBaseUrl() && secret);
export const decisionSecretLoaded = () => Boolean(secret);
export const decisionLinkTtlMin = () => LINK_TTL_MIN;

/** Creates the decision-link secret file (mode 600). Refuses to overwrite one. */
export function initDecisionSecret(file = decisionSecretFile) {
  if (fs.existsSync(file)) throw new Error(`a decision-link secret already exists: ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  if (file === decisionSecretFile) secret = loadSecret(file);
  return file;
}

const b64u = (b) => Buffer.from(b).toString('base64url');
const stable = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
// binds the link to what the owner was shown: editing the stored summary, value, reasons, counterparty, agent or expiry voids it
export const contentDigest = (r) => crypto.createHash('sha256').update(stable({ id: r.id, kind: r.kind ?? null, summary: r.summary ?? null, valueUsd: r.valueUsd ?? null, reasons: r.reasons ?? [], counterparty: r.counterparty ?? null, agentId: r.agentId ?? null, agentName: r.agentName ?? null, expiresAt: r.expiresAt ?? null, ...(r.details != null && { details: r.details }), ...(r.agentLabel != null && { agentLabel: r.agentLabel }), ...(r.chain != null && { chain: r.chain }) })).digest('base64url').slice(0, 22);

/**
 * Mints the token for one decision on one stored approval record. `channel: 'elicit'` (approve only) marks a chat-client
 * link (see the header); without it the token is exactly what it always was.
 */
export function mintToken(record, decision, now = Date.now(), { channel = null, maxMin = LINK_TTL_MIN } = {}) {
  const k = macKey();
  if (!k) throw new Error('no decision-link secret');
  if (channel != null && !(channel === ELICIT_CHANNEL && decision === 'approve')) throw new Error('a chat-client link can only be an approve link');
  const exp = Math.min(Date.parse(record.expiresAt), now + Math.min(LINK_TTL_MIN, maxMin) * 60_000);
  const body = b64u(stable({ v: 2, id: record.id, h: record.paramsHash, a: record.agentId ?? null, c: contentDigest(record), d: decision, iat: now, exp, ...(channel && { ch: channel }) }));
  return `${body}.${b64u(hmac(k, body))}`;
}

/** The `ch` value of a chat-client (MCP URL elicitation) link token. */
export const ELICIT_CHANNEL = 'elicit';

/**
 * The one shape a chat-client link may have (the MCP Apps card checks it again in the view, card.js): https on a plain
 * DNS name or IPv4 address, or http on a loopback address; an optional port and base path of plain segments; then
 * /decide?t=<one token>. No credentials, no fragment, no other parameter, no other scheme.
 */
export const DECIDE_PAGE_SOURCE = String.raw`^(https:\/\/[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?|http:\/\/(?:127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|localhost|\[::1\])(?::[0-9]{1,5})?)(?:\/[A-Za-z0-9._~-]{1,64}){0,8}\/decide\?t=[A-Za-z0-9_-]{10,1200}\.[A-Za-z0-9_-]{43}$`;
export const DECIDE_PAGE_RE = new RegExp(DECIDE_PAGE_SOURCE);
// a token of the right shape (never valid): a base URL is usable for chat-client links only if a link on it fits the pattern
const SHAPE_TOKEN = `${'A'.repeat(300)}.${'A'.repeat(43)}`;

/**
 * Why a chat-client link cannot be minted right now, or null when it can: decision links on, an owner key whose
 * encrypted file is on this server, a base URL the passphrase may travel to, with no user name or password, on which
 * a link fits DECIDE_PAGE_RE (so doctor, the start-up log and the card agree), written in canonical form (it equals its
 * parsed origin plus path), and no team setting. The messages never
 * repeat the base URL (it may carry credentials).
 */
export function elicitationLinkProblem() {
  if (!decisionLinksEnabled()) return 'decision links are off (LEEWAY_DECISION_BASE_URL and decision-secret init)';
  if (teamModeRequested()) return 'team approvals are on: a link can only deny, and approvers vote with their own keys';
  if (!ownerKeyConfigured()) return 'no owner key: the page would approve with a code the agent could read (run leeway-mcp owner-key init)';
  if (!fs.existsSync(ownerKeyFile)) return 'the encrypted owner key file is not on this server, so the decision page cannot sign an approval';
  const base = decisionBaseUrl();
  let u;
  try { u = new URL(base); } catch { return 'LEEWAY_DECISION_BASE_URL is not a URL'; }
  if (u.username || u.password) return 'LEEWAY_DECISION_BASE_URL carries a user name or password: a link handed to the MCP client would carry them too (remove them from the base URL)';
  if (!(base.startsWith('https://') || (base.startsWith('http://') && loopbackHost(u.hostname)))) return 'LEEWAY_DECISION_BASE_URL is plain http on a non-loopback host: the page would refuse the passphrase';
  if (!DECIDE_PAGE_RE.test(`${base}/decide?t=${SHAPE_TOKEN}`)) return 'LEEWAY_DECISION_BASE_URL does not have the shape a chat-client link needs: https on a plain DNS name or IPv4 address, or http on 127.x.x.x, localhost or [::1]; an optional port; a path of plain segments (letters, digits, . _ ~ -); no query or fragment';
  // one spelling only: what the URL parser prints (lowercase scheme and host, no default port, no leading zeros or other
  // alternative address forms), so the host the card and the page name is the one the browser reaches
  if (base !== u.origin + (u.pathname === '/' ? '' : u.pathname)) return 'LEEWAY_DECISION_BASE_URL is not in canonical form: write it as a URL parser prints it (lowercase scheme and host, no default port, no leading zeros or other alternative spellings of the address)';
  return null;
}

/**
 * { url, expiresAt } of the chat-client approve link for a pending approval, or null (see elicitationLinkProblem; also
 * null for a request that is not pending or a pre-0.7.5 id). Never a deny link, never a code.
 */
export function elicitationLink(id, now = Date.now()) {
  if (elicitationLinkProblem()) return null;
  const r = getApprovalRecord(id);
  if (!r || r.status !== 'pending' || LEGACY_ID.test(r.id)) return null;
  // on a plain-http loopback base URL the check that the page is Leeway's ran when the link was minted: keep the gap
  // between that check and the link's use short (LOOPBACK_CHAT_TTL_MIN)
  const t = mintToken(r, 'approve', now, { channel: ELICIT_CHANNEL, ...(decisionBaseUrl().startsWith('http://') && { maxMin: LOOPBACK_CHAT_TTL_MIN }) });
  return { url: `${decisionBaseUrl()}/decide?t=${t}`, expiresAt: new Date(JSON.parse(Buffer.from(t.split('.')[0], 'base64url')).exp).toISOString() };
}

/**
 * { approve, deny, expiresAt } URLs for a pending approval, or null when decision links are off. `approve` is null
 * for a request that can no longer be approved (a pre-0.7.5 id) and while a team setting is present (see the header).
 */
export function decisionLinks(id, now = Date.now()) {
  if (!decisionLinksEnabled()) return null;
  const r = getApprovalRecord(id);
  if (!r || r.status !== 'pending') return null;
  const base = decisionBaseUrl();
  const canApprove = !LEGACY_ID.test(r.id) && linkCanApprove();
  const deny = mintToken(r, 'deny', now);
  return { approve: canApprove ? `${base}/decide?t=${mintToken(r, 'approve', now)}` : null, deny: `${base}/decide?t=${deny}`, expiresAt: new Date(JSON.parse(Buffer.from(deny.split('.')[0], 'base64url')).exp).toISOString() };
}

// why the stored request is no longer the one token payload `p` was issued for, or null
function bindingError(r, p) {
  if (r.paramsHash !== p.h) return `Approval ${p.id} now refers to different parameters than the ones this link was issued for. Nothing was decided.`;
  if ((r.agentId ?? null) !== (p.a ?? null)) return `Approval ${p.id} now belongs to another agent than the one this link was issued for. Nothing was decided.`;
  if (contentDigest(r) !== p.c || !(p.exp <= Date.parse(r.expiresAt))) return `Approval ${p.id} was changed after this link was issued. Nothing was decided.`;
  return null;
}

/**
 * Checks a token against the current store. Returns { ok: true, record, decision, payload } or { ok: false, code, error }.
 * Order: signature, shape, time window, then the binding to the stored record (params hash, agent, content, expiry),
 * then status and the ledger.
 */
export function checkToken(token, now = Date.now()) {
  const k = macKey();
  if (!k) return { ok: false, code: 503, error: 'Decision links are not configured on this server.' };
  const m = /^([A-Za-z0-9_-]{10,1200})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!m) return { ok: false, code: 400, error: 'This link is malformed.' };
  const want = hmac(k, m[1]);
  const got = Buffer.from(m[2], 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { ok: false, code: 403, error: 'This link is not valid.' };
  let p;
  try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return { ok: false, code: 400, error: 'This link is malformed.' }; }
  const shapeOk = p && p.v === 2 && ['approve', 'deny'].includes(p.d) && typeof p.id === 'string' && APPROVAL_ID_RE.test(p.id) && p.id === p.id.toUpperCase()
    && typeof p.h === 'string' && typeof p.c === 'string' && (p.a === null || typeof p.a === 'string')
    && Number.isSafeInteger(p.iat) && Number.isSafeInteger(p.exp) && p.exp - p.iat <= MAX_TTL_MS
    && (p.ch === undefined || (p.ch === ELICIT_CHANNEL && p.d === 'approve'));
  if (!shapeOk) return { ok: false, code: 400, error: 'This link is malformed.' };
  if (p.iat > now + SKEW_MS) return { ok: false, code: 403, error: 'This link is not valid yet: check the server clock.' };
  if (!(now <= p.exp)) return { ok: false, code: 410, error: `This link expired at ${new Date(p.exp).toISOString().slice(11, 16)} UTC. Decide in a terminal (leeway-mcp approve / deny ${p.id}) or ask the agent to request it again.` };
  const r = getApprovalRecord(p.id);
  if (!r) return { ok: false, code: 404, error: `No approval ${p.id} on this server.` };
  const why = bindingError(r, p);
  if (why) return { ok: false, code: 409, error: why };
  if (r.status !== 'pending') return { ok: false, code: 409, error: `Approval ${p.id} is already ${r.status}.` };
  if (approvalDecidedInLedger(r.id)) return { ok: false, code: 409, error: `Approval ${p.id} was already decided (recorded in the ledger).` };
  return { ok: true, record: r, decision: p.d, payload: p };
}

/* ---------------- HTTP: GET shows, POST decides ---------------- */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Referrer-Policy: same-origin, not no-referrer. With no-referrer, browsers serialise the Origin of the page's own form
// POST as "null", which the same-origin check below refuses, so no decision could be taken in a real browser. With
// same-origin, the only request that carries a Referer (the link URL with its token) is the page's own POST to this
// same server, which already has the token; the pages load nothing and link nowhere else (CSP default-src 'none'),
// and any other origin gets no Referer at all.
const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex, nofollow', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#111;background:#fafafa}pre{white-space:pre-wrap;background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px}
button{font:inherit;padding:10px 18px;border-radius:8px;border:0;color:#fff;cursor:pointer}.approve{background:#16794a}.deny{background:#b42318}input{font:inherit;padding:8px;width:100%;box-sizing:border-box;margin:6px 0 12px}.muted{color:#555;font-size:13px}.code{font:600 20px/1 ui-monospace,monospace;letter-spacing:4px}</style></head><body>${inner}</body></html>`;
const reply = (res, code, title, inner, extra = {}) => { res.writeHead(code, { ...HEADERS, ...extra }); res.end(page(title, inner)); };
const nothing = (res, code, msg, extra = '') => reply(res, code, 'Leeway decision', `<h1>Nothing decided</h1><p>${esc(msg)}</p>${extra}`);

const loopback = (req) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket?.remoteAddress || '');
const loopbackHost = (h) => { const x = String(h).toLowerCase().replace(/^\[|\]$/g, ''); return x === 'localhost' || x === '::1' || /^127(\.\d{1,3}){3}$/.test(x); };
// The passphrase travels in the POST body: only when the base URL is https (TLS up to the owner's address), or when the
// base URL itself is a loopback address and the request comes from loopback (a browser on this machine). A plain-http
// base URL on any other host is refused even when the request arrives from 127.0.0.1: a reverse proxy on this host may
// have received it in the clear.
export function passphraseTransportOk(req, base = decisionBaseUrl()) {
  if (String(base).startsWith('https://')) return true;
  let host = '';
  try { host = new URL(base).hostname; } catch { return false; }
  return String(base).startsWith('http://') && loopbackHost(host) && loopback(req);
}
// Guess budgets. Links sent to the owner's channels share one; chat-client links (ch: elicit, handed to an MCP client that
// may be the agent) have their own, so guessing through them never locks the owner's other links. Each budget counts the
// wrong ones this process saw AND those the ledger holds (link_auth_failed, every process writes one per wrong guess), the
// larger of the two: restarting the process that serves /decide (an agent that controls a stdio server's lifecycle) no
// longer resets the per-request or the hourly budget (red team AI-2).
const newBudget = () => ({ tries: new Map() /* approval id -> wrong passphrases or codes */, fails: [] /* times, for the global budget */, until: 0 });
const budgets = { link: newBudget(), elicit: newBudget() };
const budgetOf = (payload) => (payload?.ch === ELICIT_CHANNEL ? budgets.elicit : budgets.link);
/** Why link approvals (of this budget) are locked right now, or null. */
function linkLock(now = Date.now(), b = budgets.link) {
  while (b.fails.length && now - b.fails[0] > GLOBAL_WINDOW_MS) b.fails.shift();
  // the ledger's count for this budget in the last hour: at GLOBAL_FAILS or more, locked until LOCK_MS after the latest
  const lf = ledgerFails(b, now - GLOBAL_WINDOW_MS);
  if (lf.n >= GLOBAL_FAILS && lf.last + LOCK_MS > b.until) b.until = lf.last + LOCK_MS;
  return now < b.until ? `${b === budgets.elicit ? 'Approvals from chat-client links' : 'Link approvals'} are locked until ${new Date(b.until).toISOString().slice(0, 16).replace('T', ' ')} UTC after ${GLOBAL_FAILS} wrong passphrases or codes in an hour. Approve in a terminal or in Telegram; denying still works.` : null;
}
// link_auth_failed entries of budget `b` since `since` (all of them, or one request's): their count and the latest time.
// A ledger that cannot be read counts nothing here; this process's own counts still apply.
function ledgerFails(b, since, id = null) {
  try {
    const xs = ledgerLinkFails({ since, chat: b === budgets.elicit }).filter((f) => id == null || f.approval === id);
    return { n: xs.reduce((a, f) => a + f.n, 0), last: xs.reduce((a, f) => Math.max(a, f.t), 0) };
  } catch { return { n: 0, last: 0 }; }
}
/** Wrong passphrases or codes for request `id` in budget `b`: this process's count or the ledger's, whichever is larger. */
const triesFor = (b, id) => Math.max(b.tries.get(id) || 0, ledgerFails(b, 0, id).n);
/** Test hook: forget this process's guess counts, as a restart does (the ledger's counts stay). */
export function _forgetGuessBudgets() { for (const k of Object.keys(budgets)) budgets[k] = newBudget(); }
/** One wrong passphrase or code: counted for the request and globally (in its budget), written to the ledger for spend radar. */
function failedAttempt(id, by, now = Date.now(), b = budgets.link) {
  b.tries.set(id, (b.tries.get(id) || 0) + 1);
  b.fails.push(now);
  linkLock(now, b);
  if (b.fails.length >= GLOBAL_FAILS) b.until = now + LOCK_MS;
  recordEvent('link_auth_failed', { approval: id, by }, now);
}

// CSRF: a per-page nonce in an HttpOnly SameSite=Strict cookie (one cookie per link, so two open requests do not
// clash) and HMAC(secret, token, nonce) in the form. The approve code is derived the same way.
const cookieName = (token) => `leeway_decide_${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12)}`;
const csrfOf = (token, nonce) => b64u(hmac(macKey(), `leeway-decision-csrf-v1\0${token}\0${nonce}`));
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const codeOf = (token, nonce) => [...hmac(macKey(), `leeway-decision-code-v1\0${token}\0${nonce}`).subarray(0, 4)].map((b) => CODE_ALPHABET[b % 32]).join('');
const readCookie = (req, name) => {
  for (const part of String(req.headers?.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
};
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** The origin decision POSTs must come from: the base URL's. Null when none is configured (every Origin is refused). */
function allowedOrigin() {
  try { return decisionBaseUrl() ? new URL(decisionBaseUrl()).origin : null; } catch { return null; }
}
/** Why this POST is not a same-origin form submission from the decision page, or null. */
function crossSiteError(req) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (site && !['same-origin', 'none'].includes(site)) return `a ${site} request`;
  const origin = req.headers?.origin;
  if (origin != null && origin !== allowedOrigin()) return `Origin ${String(origin).slice(0, 80)}`;
  return null;
}

function readForm(req, limit = 8192) {
  return new Promise((ok, bad) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > limit) { bad(new Error('body too large')); req.destroy(); } });
    req.on('end', () => ok(new URLSearchParams(s)));
    req.on('error', bad);
  });
}

// what the page shows: the same lines as the notifications (content.js), details and the chain (mainnet or testnet) included
const publicView = (r) => ({ id: r.id, agent_id: r.agentId ?? null, agent_name: r.agentName ?? null, ...(r.agentLabel != null && { agent_label: r.agentLabel }), ...(r.chain != null && { chain: r.chain }), summary: r.summary, value_usd: r.valueUsd, reasons: r.reasons, counterparty: r.counterparty, expires_at: r.expiresAt, ...(r.details && { details: r.details }) });

function confirmPage(req, res, token, record, decision, payload) {
  const approving = decision === 'approve';
  const fromChat = payload.ch === ELICIT_CHANNEL;
  // A chat-client link was handed to the MCP client, which may be the agent: its page shows no more than the agent
  // already reads (agentApprovalView: a look-alike reason names a shortened diff, never the known address in full or its
  // source, threat model S42). Links sent to the owner's own channels keep the full owner text.
  const view = fromChat ? agentApprovalView(publicView(record)) : publicView(record);
  const facts = approvalLines(view, formats.plain).join('\n');
  const lookalikeNote = fromChat && (record.reasons || []).some(isLookalikeReason)
    ? '\n<p class="muted"><b>Look-alike address.</b> This page, opened from your chat client, shows only a shortened comparison. Compare the full addresses in Telegram, the Slack, Discord or email message, or <code>leeway-mcp approvals</code> in a terminal before you approve.</p>'
    : '';
  const budget = budgetOf(payload);
  const needPass = approving && (ownerKeyConfigured() || fromChat);
  const nonce = b64u(crypto.randomBytes(18));
  const maxAge = Math.max(1, Math.ceil((payload.exp - Date.now()) / 1000));
  const cookie = `${cookieName(token)}=${nonce}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${decisionBaseUrl().startsWith('https://') ? '; Secure' : ''}`;
  let fields = '', canSubmit = true;
  if (approving && !linkCanApprove()) {
    canSubmit = false;
    fields = `<p><b>Team approvals are on, so a link can only deny</b> (a link carries no approver identity: it would bypass the quorum). Each approver approves with their own key (<code>leeway-mcp approve ${esc(record.id)} --as &lt;approver&gt;</code> in a terminal) or their own button in the Telegram group. You can still deny with the Deny link.</p>`;
  } else if (fromChat && !ownerKeyConfigured()) {
    // a chat-client link only ever approves with the owner passphrase: without an owner key there is nothing to type
    canSubmit = false;
    fields = `<p><b>This link was opened from your chat client and approves only with your owner passphrase, but no owner key is configured now.</b> Approve with <code>leeway-mcp approve ${esc(record.id)}</code> in a terminal or in Telegram.</p>`;
  } else if (approving && !ownerKeyConfigured() && ownerProofRequired()) {
    // 1.3.0: without an owner key (and without the LEEWAY_UNKEYED_OWNER opt-out) a link can only deny: the typed code is
    // on a page any process that reads the decision-link secret could mint
    canSubmit = false;
    fields = `<p><b>No owner key is configured, so a link can only deny.</b> Approve in Telegram, or run <code>leeway-mcp owner-key init</code> in a terminal and then <code>leeway-mcp approve ${esc(record.id)}</code>. You can still deny with the Deny link.</p>`;
  } else if (needPass && !fs.existsSync(ownerKeyFile)) {
    // only the public key is on this server (the recommended Docker layout): nothing here can sign an approval
    canSubmit = false;
    fields = `<p><b>The owner key file is not on this server</b>, so this page cannot sign an approval. Approve in Telegram or with <code>leeway-mcp approve ${esc(record.id)}</code> where your owner key is. You can still deny with the Deny link.</p>`;
  } else if (approving && linkLock(Date.now(), budget)) {
    canSubmit = false;
    fields = `<p><b>${esc(linkLock(Date.now(), budget))}</b></p>`;
  } else if (needPass) {
    if (passphraseTransportOk(req)) fields = '<label>Owner passphrase (signs this approval with your owner key)<input type="password" name="passphrase" autocomplete="current-password" required minlength="10"></label>';
    else {
      canSubmit = false;
      fields = `<p><b>An owner key is configured, and this page is not served over https (or from a loopback address opened on this machine), so it will not accept your passphrase.</b> Approve with <code>leeway-mcp approve ${esc(record.id)}</code> in a terminal or in Telegram, or put Leeway behind TLS. You can still deny with the Deny link.</p>`;
    }
  } else if (approving) {
    fields = `<p>Type this code to confirm: <span class="code">${esc(codeOf(token, nonce))}</span></p><label>Code<input name="code" autocomplete="off" required minlength="4" maxlength="8" autocapitalize="characters"></label>`;
  }
  // passkey approvals (preview): a second form, posted by the page script after the passkey signed the challenge
  // no challenge for HEAD (nobody can use it; red team AH-6); bound to this page's cookie nonce (AH-3)
  // none without an owner key when owner proof is required: decide() refuses that passkey approval, so it is not offered
  // passkey state that cannot be read leaves the passphrase or code path as it is: the page just offers no passkey
  // (red team AH-1.5 F1; `doctor` reports it)
  let pk = null;
  if (approving && !fromChat && req.method !== 'HEAD' && linkCanApprove() && !linkLock() && passkeyPreview() && !(ownerProofRequired() && !ownerKeyConfigured())) {
    try { pk = mintApprovalChallenge({ record, contentDigest: contentDigest(record), payloadFor: (useBy) => decisionPayload(record.id, record.paramsHash, useBy), useMin: approvalUseMin(), linkExp: payload.exp, session: nonce }); } catch { pk = null; }
  }
  const scriptNonce = pk ? b64u(crypto.randomBytes(16)) : null;
  const pkBlock = pk ? `<form method="post" action="decide" id="pkform"><input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="csrf" value="${esc(csrfOf(token, nonce))}"><input type="hidden" name="pk_nonce" value="${esc(pk.nonce)}"><input type="hidden" name="pk_id"><input type="hidden" name="pk_ad"><input type="hidden" name="pk_cdj"><input type="hidden" name="pk_sig">
<button class="approve" type="button" id="pkbtn" data-challenge="${esc(pk.challenge)}" data-rpid="${esc(pk.rpId)}" data-allow="${esc(JSON.stringify(pk.allow))}">Approve once with a passkey</button> <span class="muted">(preview)</span><p class="muted" id="pkerr"></p></form>
<script nonce="${scriptNonce}">${PASSKEY_GET_JS}</script><p class="muted">Or confirm below.</p>` : '';
  reply(res, 200, `Confirm: ${approving ? 'approve' : 'deny'} ${record.id}`, `<h1>${approving ? 'Approve' : 'Deny'} request ${esc(record.id)}?</h1>
<pre>${esc(facts)}</pre>${fromChat ? '\n<p class="muted">Opened from your chat client (an MCP link prompt or a Leeway approval card). Accepting that prompt or opening the card\'s link approved nothing: only your owner passphrase on this page does. Leeway never asks for a passphrase, code or key inside a chat.</p>' : ''}${lookalikeNote}${pkBlock}
<p class="muted">Nothing has been decided yet. Check that this page is on your own Leeway address (${esc(decisionBaseUrl() || 'not configured')}). ${approving ? 'Approving allows this exact request once, for the agent that asked, until it expires.' : 'Denying cannot be undone; the agent can ask again.'} This page works until ${esc(new Date(payload.exp).toISOString().slice(11, 16))} UTC.</p>
<form method="post" action="decide"><input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="csrf" value="${esc(csrfOf(token, nonce))}">${fields}${canSubmit ? `<button class="${approving ? 'approve' : 'deny'}" type="submit">Confirm: ${approving ? 'approve once' : 'deny'}</button>` : ''}</form>`, { 'Set-Cookie': cookie, ...(pk && { 'Content-Security-Policy': withScript(scriptNonce) }) });
}

/** Handles /decide. GET (and HEAD) only renders; POST decides. Agent or admin bearer tokens are ignored. */
export async function handleDecision(req, res, url) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const token = url.searchParams.get('t');
    const c = checkToken(token);
    if (!c.ok) return reply(res, c.code, 'Leeway decision', `<h1>Nothing to decide</h1><p>${esc(c.error)}</p>`);
    return confirmPage(req, res, token, c.record, c.decision, c.payload);
  }
  if (req.method !== 'POST') { res.writeHead(405, { ...HEADERS, Allow: 'GET, HEAD, POST' }); return res.end(page('Method not allowed', '<p>Method not allowed.</p>')); }
  if (!/^application\/x-www-form-urlencoded\b/i.test(String(req.headers?.['content-type'] || ''))) return nothing(res, 415, 'A decision is only taken from the confirmation page form.');
  const cross = crossSiteError(req);
  if (cross) return nothing(res, 403, `This decision did not come from the confirmation page (${cross}). Open the link again and confirm there.`);
  let form;
  try { form = await readForm(req); } catch { return nothing(res, 413, 'The request is too large.'); }
  const token = form.get('t');
  const c = checkToken(token);
  // a passkey challenge posted with a POST refused before the passkey check is used up all the same (red team AH-3)
  if (!c.ok) { discardChallenge(form.get('pk_nonce')); return nothing(res, c.code, c.error); }
  const { record, decision, payload } = c;
  // the CSRF pair from the page this link rendered: a forged form, or a POST without opening the page, has neither
  const nonce = readCookie(req, cookieName(token));
  if (!nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !same(form.get('csrf') || '', csrfOf(token, nonce))) { discardChallenge(form.get('pk_nonce')); return nothing(res, 403, 'This confirmation expired or was not opened from your link. Open the link again and confirm there.'); }
  try {
    let signer = null;
    if (decision === 'approve') {
      if (!linkCanApprove()) return nothing(res, 403, LINK_TEAM_REFUSAL.replace('<id>', record.id));
      const fromChat = payload.ch === ELICIT_CHANNEL;
      const budget = budgetOf(payload);
      // a chat-client link never falls back to the typed code: the code is on the page, and the agent may hold the link
      if (fromChat && !ownerKeyConfigured()) return nothing(res, 403, `This link was opened from your chat client and approves only with your owner passphrase, but no owner key is configured. Approve ${record.id} in a terminal or in Telegram.`);
      const lock = linkLock(Date.now(), budget);
      if (lock) return nothing(res, 429, lock);
      const used = triesFor(budget, record.id);
      if (used >= MAX_PASS_TRIES) return nothing(res, 429, `Too many wrong ${ownerKeyConfigured() ? 'passphrases' : 'codes'} for ${record.id}: this link is locked. Approve in a terminal or in Telegram.`);
      if (form.get('pk_nonce') != null && fromChat) {
        // a chat-client link approves only with the owner passphrase: no passkey, even with the preview on
        discardChallenge(form.get('pk_nonce'));
        return nothing(res, 403, `This link was opened from your chat client and approves only with your owner passphrase. Approve ${record.id} in a terminal, in Telegram, or with a passkey from the Slack, Discord or email link.`);
      }
      if (passkeyPreview() && form.get('pk_nonce') != null) {
        // passkey (preview): the assertion replaces the passphrase or the code; a refused one counts as a wrong attempt
        const v = verifyApprovalAssertion({ record, contentDigest: contentDigest(record), payloadFor: (useBy) => decisionPayload(record.id, record.paramsHash, useBy), form: { nonce: form.get('pk_nonce'), id: form.get('pk_id'), ad: form.get('pk_ad'), cdj: form.get('pk_cdj'), sig: form.get('pk_sig') }, session: nonce });
        if (!v.ok) {
          // an unknown, expired or other page's challenge is not a wrong attempt (AH-6); a refused passkey is
          if (v.counted === false) return nothing(res, 409, v.error);
          failedAttempt(record.id, 'passkey');
          return nothing(res, 403, v.error, `<p class="muted">${Math.max(0, MAX_PASS_TRIES - used - 1)} attempts left. Open the link again to try again.</p>`);
        }
        signer = v.signer;
      } else if (ownerKeyConfigured()) {
        if (!passphraseTransportOk(req)) return nothing(res, 403, 'The owner passphrase is only accepted over https (an https LEEWAY_DECISION_BASE_URL), or on a loopback base URL opened on this machine.');
        try { signer = unlockOwnerKey(String(form.get('passphrase') || ''), ownerKeyFile); } catch (e) {
          if (e.code === 'ENOENT') return nothing(res, 403, `the owner key file is not on this server (${ownerKeyFile}): approve in a terminal or in Telegram`);
          failedAttempt(record.id, fromChat ? 'passphrase:chat-link' : 'passphrase', Date.now(), budget);
          const msg = /does not match/.test(e.message) ? e.message : 'Wrong passphrase.';
          return nothing(res, 403, msg, `<p class="muted">${Math.max(0, MAX_PASS_TRIES - used - 1)} attempts left. Go back to try again.</p>`);
        }
      } else if (!same(String(form.get('code') || '').trim().toUpperCase(), codeOf(token, nonce))) {
        failedAttempt(record.id, 'code', Date.now(), budget);
        return nothing(res, 403, 'The confirmation code does not match. Go back and type the code shown on the page.', `<p class="muted">${Math.max(0, MAX_PASS_TRIES - used - 1)} attempts left.</p>`);
      }
    }
    // checked again under the approvals lock: the request is still the one this link was issued for, never decided before
    const guard = (a) => bindingError(a, payload) || (approvalDecidedInLedger(a.id) ? `Approval ${a.id} was already decided (recorded in the ledger).` : null);
    const a = decide(record.id, decision, LINK_DECIDER, { signer, guard });
    return reply(res, 200, 'Leeway decision', `<h1>${a.status === 'approved' ? '✅ Approved' : '✕ Denied'}: ${esc(a.id)}</h1><p>${esc(shownText(a.summary))}</p>${a.use_by ? `<p class="muted">The agent that asked can use it once, until ${esc(a.use_by.slice(11, 16))} UTC.</p>` : ''}`, { 'Set-Cookie': `${cookieName(token)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict` });
  } catch (e) {
    return nothing(res, 409, e.message);
  }
}

/* ---------------- passkeys (preview, passkeys.js) ---------------- */

const withScript = (n) => HEADERS['Content-Security-Policy'].replace("default-src 'none';", `default-src 'none'; script-src 'nonce-${n}';`);
// shared by both pages: base64url <-> bytes
const B64U_JS = "const u=(s)=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4)),(c)=>c.charCodeAt(0));const e=(a)=>btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');";
// the approval page: asks the browser for an assertion over the server's challenge, then posts it with the form
const PASSKEY_GET_JS = `(()=>{${B64U_JS}const b=document.getElementById('pkbtn'),f=document.getElementById('pkform'),out=document.getElementById('pkerr');if(!b||!f)return;if(!window.PublicKeyCredential){out.textContent='This browser cannot use passkeys here.';b.disabled=true;return;}b.addEventListener('click',async()=>{b.disabled=true;out.textContent='';try{const d=b.dataset;const c=await navigator.credentials.get({publicKey:{challenge:u(d.challenge),rpId:d.rpid,allowCredentials:JSON.parse(d.allow).map((id)=>({type:'public-key',id:u(id)})),userVerification:'required',timeout:120000}});f.pk_id.value=e(c.rawId);f.pk_ad.value=e(c.response.authenticatorData);f.pk_cdj.value=e(c.response.clientDataJSON);f.pk_sig.value=e(c.response.signature);f.submit();}catch(x){b.disabled=false;out.textContent='The passkey was not used ('+(x&&x.name||'error')+'). Nothing was decided.';}});})();`;
// the enrollment page: creates the passkey (EdDSA or ES256, user verification required, no attestation)
const PASSKEY_CREATE_JS = `(()=>{${B64U_JS}const b=document.getElementById('pkbtn'),f=document.getElementById('pkform'),out=document.getElementById('pkerr');if(!b||!f)return;if(!window.PublicKeyCredential){out.textContent='This browser cannot create passkeys here.';b.disabled=true;return;}b.addEventListener('click',async()=>{b.disabled=true;out.textContent='';try{const d=b.dataset;const c=await navigator.credentials.create({publicKey:{challenge:u(d.challenge),rp:{id:d.rpid,name:'Leeway'},user:{id:u(d.user),name:d.label,displayName:'Leeway owner ('+d.label+')'},pubKeyCredParams:[{type:'public-key',alg:-8},{type:'public-key',alg:-7}],authenticatorSelection:{userVerification:'required',residentKey:'preferred'},attestation:'none',excludeCredentials:JSON.parse(d.exclude).map((id)=>({type:'public-key',id:u(id)})),timeout:120000}});f.att.value=e(c.response.attestationObject);f.cdj.value=e(c.response.clientDataJSON);f.submit();}catch(x){b.disabled=false;out.textContent='No passkey was created ('+(x&&x.name||'error')+').';}});})();`;

/**
 * Handles /passkey/enroll (preview; 404 with it off). GET renders the page that creates the passkey for a pending
 * `leeway-mcp passkey add`; POST takes the browser's registration response and shows the code the owner types back into
 * the terminal. The one-time link token is the only credential; the POST must also be same-origin.
 */
export async function handlePasskeyEnroll(req, res, url) {
  const notFound = () => { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); };
  if (!passkeyPreview()) return notFound();
  if (req.method === 'GET' || req.method === 'HEAD') {
    const token = url.searchParams.get('t');
    const c = enrollmentFor(token);
    if (!c.ok) return c.code === 404 ? notFound() : reply(res, c.code, 'Leeway passkey', `<h1>Nothing to enroll</h1><p>${esc(c.error)}</p>`);
    const p = c.pending;
    const n = b64u(crypto.randomBytes(16));
    return reply(res, 200, 'Add a Leeway passkey', `<h1>Add a passkey for Leeway approvals</h1>
<p>This creates a passkey named <b>${esc(p.label)}</b> for <b>${esc(p.origin)}</b>. You started this with <code>leeway-mcp passkey add</code>; if you did not, close this page.</p>
<p class="muted">Preview. Your device asks for your PIN, fingerprint or face. Leeway stores only the public key. This link works once, until ${esc(new Date(p.exp).toISOString().slice(11, 16))} UTC.</p>
<form method="post" action="enroll" id="pkform"><input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="att"><input type="hidden" name="cdj">
<button class="approve" type="button" id="pkbtn" data-challenge="${esc(p.challenge)}" data-rpid="${esc(p.rpId)}" data-user="${esc(p.userId)}" data-label="${esc(p.label)}" data-exclude="${esc(JSON.stringify(p.exclude))}">Create passkey</button><p class="muted" id="pkerr"></p></form>
<script nonce="${n}">${PASSKEY_CREATE_JS}</script>`, { 'Content-Security-Policy': withScript(n) });
  }
  if (req.method !== 'POST') { res.writeHead(405, { ...HEADERS, Allow: 'GET, HEAD, POST' }); return res.end(page('Method not allowed', '<p>Method not allowed.</p>')); }
  if (!/^application\/x-www-form-urlencoded\b/i.test(String(req.headers?.['content-type'] || ''))) return reply(res, 415, 'Leeway passkey', '<h1>Nothing enrolled</h1><p>A passkey is only enrolled from the enrollment page.</p>');
  const cross = crossSiteError(req);
  if (cross) return reply(res, 403, 'Leeway passkey', `<h1>Nothing enrolled</h1><p>This did not come from the enrollment page (${esc(cross)}).</p>`);
  let form;
  try { form = await readForm(req, 32768); } catch { return reply(res, 413, 'Leeway passkey', '<h1>Nothing enrolled</h1><p>The request is too large.</p>'); }
  const r = completeRegistration(form.get('t'), { attestationObject: form.get('att'), clientDataJSON: form.get('cdj') });
  if (!r.ok) return r.code === 404 ? notFound() : reply(res, r.code, 'Leeway passkey', `<h1>Nothing enrolled</h1><p>${esc(r.error)}</p>`);
  return reply(res, 200, 'Leeway passkey', `<h1>Passkey created: one more step</h1><p>Type this code in the terminal where <code>leeway-mcp passkey add</code> is waiting:</p><p class="code">${esc(r.code)}</p><p class="muted">The passkey approves nothing until you do. If no terminal is waiting for it, close this page: nothing is enrolled.</p>`);
}

/* ---------------- who answers at a loopback base URL (chat-client links: card.js and elicit.js) ---------------- */
// A loopback base URL is an address, not an identity: the process listening on that port may not be this Leeway. So
// a chat-client link (the MCP Apps card's decision page, the elicitation prompt) goes out on a plain-http loopback base
// URL only when the process listening there proves it holds the decision-link secret: GET /attest?n=<fresh nonce>
// must answer HMAC(attest key, nonce, the local address and port the request arrived on). The attest key is derived from
// the secret under its own label, so the answer mints and checks nothing else. Binding it to the arrival address and port
// means a listener that relays the challenge to the real one elsewhere gets an answer that does not fit. The challenge
// runs even when this process's own decision listener is bound to that address and port: a bind is not proof that the
// connection reaches it (another socket may share or take over the port on some platforms), the answer is. The result
// is cached briefly (ATTEST_OK_MS, ATTEST_BAD_MS).
// Never when this process tried to start its decision listener and could not (EADDRINUSE: something else holds the
// port), never on `localhost` (it may resolve to 127.0.0.1 or ::1, so the browser could reach another listener than the
// one checked), never on a loopback base URL with a path (Leeway's listener serves /decide at the root), never on https
// to a name of this machine (loopback address, localhost, *.localhost: a certificate there proves nothing). In HTTP
// transport mode the owner's browser may be on another machine than this server: only an https base URL is offered.
// The listener answers only when its socket is bound to exactly the loopback address the request arrived on: a wildcard
// bind (0.0.0.0, ::) or another address answers nothing, because a more specific bind on the same port could take the
// browser's connections. The answer names that bound address and covers it, and the checker requires it to be the base
// URL's host. And never from inside a container or a remote session (remoteSession: /.dockerenv, /run/.containerenv,
// a container cgroup, WSL, SSH, devcontainers, Codespaces, Gitpod, Kubernetes): the challenge then runs in another network namespace or on another
// machine than the browser's 127.0.0.1, so it proves nothing about the port the browser opens; use an https base URL.
const ATTEST_LABEL = 'leeway-decision-attest-v2';
const ATTEST_OK_MS = 15_000, ATTEST_BAD_MS = 5_000, ATTEST_TIMEOUT_MS = 2_000;
const attestKey = () => (secret ? hmac(secret, ATTEST_LABEL) : null);
// bound: the address the listening socket is bound to; addr, port: where the request arrived (equal to bound, or no answer)
const attestMac = (k, nonce, bound, addr, port) => b64u(hmac(k, `${ATTEST_LABEL}\0${nonce}\0${bound}\0${addr}\0${port}`));
const loopbackIp = (a) => a === '::1' || /^127(\.\d{1,3}){3}$/.test(a);
// a container or a remote session: its 127.0.0.1 is not necessarily the browser's (env and files read at call time).
// Each sign can only turn loopback chat links off; an unreadable file is simply not a sign.
const REMOTE_ENV = ['WSL_DISTRO_NAME', 'SSH_CONNECTION', 'REMOTE_CONTAINERS', 'CODESPACES', 'KUBERNETES_SERVICE_HOST', 'container', 'GITPOD_WORKSPACE_ID'];
const REMOTE_FILES = ['/.dockerenv', '/run/.containerenv', '/proc/sys/fs/binfmt_misc/WSLInterop'];
const readText = (f) => fs.readFileSync(f, 'utf8').slice(0, 65536);
export function remoteSession(env = process.env, io = { platform: process.platform, exists: fs.existsSync, read: readText }) {
  const v = REMOTE_ENV.find((k) => env[k] != null && String(env[k]) !== '');
  if (v) return v;
  if (io.platform === 'win32') return null;
  for (const f of REMOTE_FILES) { try { if (io.exists(f)) return f; } catch { /* unreadable: not a sign */ } }
  try { if (/docker|kubepods|containerd/i.test(String(io.read('/proc/1/cgroup')))) return '/proc/1/cgroup'; } catch { /* not a sign */ }
  try { if (/microsoft/i.test(String(io.read('/proc/version')))) return '/proc/version (WSL)'; } catch { /* not a sign */ }
  return null;
}

/**
 * The start-up warning for a decision listener bound to a host that is not a loopback address (LEEWAY_DECISION_HOST or
 * --host): it answers no challenge, so chat-client links on a loopback base URL are off. Null for a loopback host,
 * localhost included (it binds to a loopback address).
 */
export function decisionHostWarning(host) {
  const h = normAddr(host).replace(/\.$/, '');
  if (loopbackIp(h) || h === 'localhost') return null;
  return `warning: the decision listener is bound to ${String(host).slice(0, 64)}, not a loopback address: it answers no decision-page challenge, so chat-client links on a loopback LEEWAY_DECISION_BASE_URL (the MCP Apps card button, elicitation prompts) are off; bind to 127.0.0.1, or use an https base URL`;
}
/**
 * The start-up warning for a loopback listener whose bound address is not the one a plain-http loopback
 * LEEWAY_DECISION_BASE_URL names (typically `localhost` resolving to ::1 while the base URL says 127.0.0.1): the challenge
 * there gets no answer from it, so no chat-client link. Null when they match or the base URL is not plain-http loopback.
 */
export function decisionBindHint(host, boundAt, base = decisionBaseUrl()) {
  const bound = normAddr(boundAt?.address), port = boundAt?.port;
  if (!loopbackIp(bound) || !base) return null;
  let u;
  try { u = new URL(base); } catch { return null; }
  const want = normAddr(u.hostname);
  if (u.protocol !== 'http:' || !loopbackIp(want) || want === bound) return null;
  const at = `http://${bound.includes(':') ? `[${bound}]` : bound}:${port}`;
  const why = normAddr(host).replace(/\.$/, '') === 'localhost' ? `localhost resolved to ${bound}` : `the decision listener is bound to ${bound}`;
  return `warning: ${why}, but LEEWAY_DECISION_BASE_URL names ${want}: nothing there answers the decision-page challenge, so no chat-client link; use ${at} as the base URL or bind 127.0.0.1`;
}
const normAddr = (a) => String(a ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d{1,3}(\.\d{1,3}){3}$)/, '');
const listenerState = { failed: null /* code of the last failed start of this process's decision listener */, transport: null /* 'http' in HTTP transport mode */ };
const attested = new Map(); // "addr port" -> { ok, at }
const attesting = new Map(); // "addr port" -> Promise<boolean>

/** HTTP transport mode (`leeway-mcp http`): the card's decision page then needs an https base URL. */
export function setDecisionTransport(mode) { listenerState.transport = mode === 'http' ? 'http' : null; }

/**
 * Answers the decision-page challenge (GET /attest?n=<nonce>) of a listener whose socket is bound to `boundAt`
 * (server.address()): only when that is a loopback address equal to the address and port the request arrived on, with
 * an HMAC over the nonce, the bound address and the arrival address and port. A wildcard or other bind answers 403.
 * The request must also name exactly that address and port in its Host header (the port may be left out only when it
 * is 80, as HTTP clients do) and carry no Origin header: the server's own challenge (attest) sends exactly that, and a
 * browser page reaching the port under another name (DNS rebinding) or from another origin gets 403.
 */
export function handleAttest(req, res, url, boundAt) {
  const k = attestKey();
  const n = url.searchParams.get('n') || '';
  const head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (req.method !== 'GET' || !k || !/^[A-Za-z0-9_-]{22,64}$/.test(n)) { res.writeHead(k ? 400 : 503, head); return res.end('{"ok":false}'); }
  const bound = normAddr(boundAt?.address), addr = normAddr(req.socket?.localAddress), port = req.socket?.localPort;
  if (!loopbackIp(bound) || bound !== addr || boundAt?.port !== port) { res.writeHead(403, head); return res.end('{"ok":false,"error":"not bound to exactly this loopback address"}'); }
  const hostForm = bound.includes(':') ? `[${bound}]` : bound, host = String(req.headers?.host ?? '').toLowerCase();
  if (req.headers?.origin !== undefined || !(host === `${hostForm}:${port}` || (port === 80 && host === hostForm))) { res.writeHead(403, head); return res.end('{"ok":false,"error":"the challenge is answered only for this listener\'s own loopback address and port in Host, with no Origin"}'); }
  res.writeHead(200, head);
  return res.end(JSON.stringify({ v: 2, bound, mac: attestMac(k, n, bound, addr, port) }));
}

// the address and port of a plain-http loopback base URL, or { problem }
function loopbackTarget(u) {
  const addr = normAddr(u.hostname);
  if (addr === 'localhost') return { problem: 'LEEWAY_DECISION_BASE_URL uses localhost, which may resolve to 127.0.0.1 or ::1: use the address itself (http://127.0.0.1:<port>) so the browser reaches the listener that was checked' };
  if (u.pathname !== '/' && u.pathname !== '') return { problem: 'LEEWAY_DECISION_BASE_URL is a loopback address with a path, and Leeway\'s decision listener serves /decide at the root' };
  return { addr, port: Number(u.port || 80) };
}
// a name of this machine: a loopback address, localhost, *.localhost, 0.0.0.0, or this machine's own host name where it
// is a local name: a single label or a .local name (and the .local forms of it); one trailing dot is ignored (localhost.
// is localhost). A fully qualified host name stays usable: a public name with a publicly trusted certificate (a VPS
// named after its domain) is a real https host.
function machineNames(name) {
  let h = '';
  try { h = String((name === undefined ? os.hostname() : name) || '').toLowerCase().replace(/\.$/, ''); } catch { h = ''; }
  if (!h) return [];
  const first = h.split('.')[0];
  return [...new Set([...(!h.includes('.') || h.endsWith('.local') ? [h] : []), first, `${first}.local`, ...(h.endsWith('.local') ? [] : [`${h}.local`])])].filter(Boolean);
}
/** Test hook: the names of this machine (machineNames) for a given host name. */
export const _machineNamesFor = (name) => machineNames(name);
const localName = (h) => { const x = normAddr(h).replace(/\.$/, ''); return x === 'localhost' || x.endsWith('.localhost') || x === '::1' || x === '0.0.0.0' || /^127(\.\d{1,3}){3}$/.test(x) || machineNames().includes(x); };
const fresh = (c, now) => Boolean(c && now - c.at < (c.ok ? ATTEST_OK_MS : ATTEST_BAD_MS));

// one challenge to addr:port: true only for the right answer, false for anything else (no answer, timeout, wrong MAC)
function attest(addr, port) {
  const k = attestKey();
  if (!k) return Promise.resolve(false);
  const nonce = b64u(crypto.randomBytes(18));
  return new Promise((done) => {
    let over = false, req = null;
    const end = (v) => { if (!over) { over = true; clearTimeout(cap); try { req?.destroy(); } catch { /* closed */ } done(v); } };
    const cap = setTimeout(() => end(false), ATTEST_TIMEOUT_MS);
    cap.unref?.();
    req = http.get({ host: addr, port, path: `/attest?n=${nonce}`, agent: false, timeout: ATTEST_TIMEOUT_MS, headers: { Accept: 'application/json' } }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; if (s.length > 1024) end(false); });
      // the listener must name the base URL's host as its bound address, and the MAC must cover exactly that
      res.on('end', () => { try { const j = JSON.parse(s); end(res.statusCode === 200 && j?.v === 2 && j.bound === addr && typeof j.mac === 'string' && same(j.mac, attestMac(k, nonce, addr, addr, port))); } catch { end(false); } });
      res.on('error', () => end(false));
    });
    req.on('timeout', () => end(false));
    req.on('error', () => end(false));
  });
}

/**
 * Why no chat-client link may be handed out right now (the MCP Apps card's decision page, the elicitation prompt), or
 * null when one may (see above): elicitationLinkProblem
 * first, then the transport and, on a plain-http loopback base URL, who answers there. Synchronous: it reads the last
 * challenge result, which checkDecisionPage refreshes. The messages name the loopback address and port only (never the
 * base URL).
 */
export function decisionPageProblem(now = Date.now()) {
  const p = elicitationLinkProblem();
  if (p) return p;
  const u = new URL(decisionBaseUrl());
  // https on a name that is this machine (a loopback address, localhost, *.localhost, 0.0.0.0, this machine's host name
  // or <host name>.local, also with a trailing dot): a certificate for it
  // proves nothing about which local process answers, so no chat-client link at all there (use plain http on 127.0.0.1,
  // which is challenged, or a real https host)
  if (u.protocol === 'https:') return localName(u.hostname) ? 'LEEWAY_DECISION_BASE_URL is https on a name of this machine (a loopback address, localhost, *.localhost or this machine\'s host name): no chat-client link there; use http://127.0.0.1:<port> (checked by the challenge) or https on a real host' : null;
  if (listenerState.transport === 'http') return 'HTTP transport mode needs an https LEEWAY_DECISION_BASE_URL for the decision page (the owner\'s browser may be on another machine than this server)';
  const t = loopbackTarget(u);
  if (t.problem) return t.problem;
  const where = `${t.addr.includes(':') ? `[${t.addr}]` : t.addr}:${t.port}`;
  const remote = remoteSession();
  if (remote) return `this process runs in a container or a remote session (${remote}): its 127.0.0.1 may not be the browser's, so no chat-client link on a loopback base URL; use an https base URL`;
  if (listenerState.failed) return `this process could not start its decision listener (${listenerState.failed}), so nothing vouches for what answers at ${where}`;
  const c = attested.get(`${t.addr} ${t.port}`);
  if (fresh(c, now)) return c.ok ? null : `nothing at ${where} proved it is this Leeway's decision server (run \`leeway-mcp decisions\`, or set LEEWAY_DECISION_PORT on the stdio server)`;
  return `not checked yet whether ${where} is this Leeway's decision server`;
}

/** decisionPageProblem after running the challenge when it needs one (one at a time per address, cached briefly). */
export async function checkDecisionPage() {
  if (decisionPageProblem() === null || elicitationLinkProblem()) return decisionPageProblem();
  const u = new URL(decisionBaseUrl());
  if (u.protocol !== 'http:' || listenerState.transport === 'http' || listenerState.failed || remoteSession()) return decisionPageProblem();
  const t = loopbackTarget(u);
  if (t.problem) return decisionPageProblem();
  const key = `${t.addr} ${t.port}`;
  if (!fresh(attested.get(key), Date.now())) {
    if (!attesting.has(key)) attesting.set(key, attest(t.addr, t.port).then((ok) => { attested.set(key, { ok, at: Date.now() }); return ok; }).finally(() => attesting.delete(key)));
    await attesting.get(key);
  }
  return decisionPageProblem();
}

/** Test hook: forget the challenge results and this process's listener state, as a new process would start. */
export function _forgetDecisionPageState() { attested.clear(); listenerState.failed = null; listenerState.transport = null; }

/**
 * A listener that serves only /decide, /attest (the decision-page challenge) and /health. Used by `leeway-mcp decisions`
 * and the stdio server (LEEWAY_DECISION_PORT). That it could not start is remembered: this process then hands out no
 * chat-client link on a loopback base URL (decisionPageProblem).
 */
export function startDecisionServer({ port, host = '127.0.0.1', log = () => {} } = {}) {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/decide') return await handleDecision(req, res, url);
      if (url.pathname === '/passkey/enroll') return await handlePasskeyEnroll(req, res, url);
      if (url.pathname === '/attest') return handleAttest(req, res, url, srv.address());
      if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"name":"leeway-mcp-decisions"}'); }
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
    } catch { if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad request'); } }
  });
  srv.requestTimeout = 15_000; srv.headersTimeout = 10_000;
  return new Promise((ok, bad) => {
    srv.once('error', (e) => { listenerState.failed = e?.code || 'error'; bad(e); });
    srv.listen(Number(port), host, () => {
      const at = srv.address();
      listenerState.failed = null;
      log(`decision links served at http://${host.includes(':') ? `[${host}]` : host}:${at.port}/decide`);
      ok(srv);
    });
  });
}
