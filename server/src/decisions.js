// Decision links: how the owner decides from Slack, Discord or email, where Leeway cannot receive button presses.
// Each message carries two URLs (Approve once, Deny) to the owner's Leeway decision endpoint.
//
// What a link token is. HMAC-SHA256, keyed by the decision-link secret (a random 32-byte file the owner creates with
// `leeway-mcp decision-secret init` and keeps out of the agent's reach, like the owner key), over:
//   {v: 2, id, h: the approval's paramsHash, a: the agent that asked (multi-agent mode) or null, c: a digest of what
//    the owner is shown (summary, value, reasons, counterparty, agent, expiry), d: approve | deny, iat, exp}
// A token is valid for that one approval, those exact parameters, that agent, that text, that one decision, and only
// until exp = min(the approval's expiry, issued + LEEWAY_DECISION_LINK_TTL_MIN, default 15 min, at most 60). All of it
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
// Chat-client links (elicit.js, preview, LEEWAY_ELICIT=preview). A third kind of approve token, marked ch: "elicit", is
// minted only for an MCP URL-mode elicitation, that is a URL handed to the MCP client, which may be the agent itself.
// So it is never a credential on its own: it is minted only with an owner key whose encrypted file is on this server, a
// base URL that can take the passphrase (https, or a loopback http address), and outside team mode; its page always asks
// for the owner passphrase (never the 4-character code, even if the owner key goes away later); there is no deny token
// for it; and its wrong passphrases are counted apart from the other links (5 per request, 10 an hour, 15-minute lock),
// so an agent that guesses through a link it was handed cannot lock the owner out of the Slack, Discord or email links.
// Everything else (binding, expiry, CSRF, same origin, single use, the ledger re-check under the lock) is the same code.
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
import { getApprovalRecord, decide, APPROVAL_ID_RE, LEGACY_ID, LINK_TEAM_REFUSAL, agentApprovalView } from './approvals.js';
import { teamRequested, linkCanApprove, LINK_DECIDER } from './team.js';
import { ownerKeyConfigured, ownerKeyFile, unlockOwnerKey } from './owner.js';
import { approvalDecidedInLedger, recordEvent, isLookalikeReason } from './policy.js';
import { approvalLines, formats } from './content.js';
import { numEnv } from './config.js';

const env = process.env;
export const decisionSecretFile = env.LEEWAY_DECISION_SECRET_FILE || path.join(os.homedir(), '.leeway-mcp', 'decision-link.key');
// how long a link works at most (it never outlives its approval). Lower is stricter: a config file may only lower it.
const LINK_TTL_MIN = numEnv('LEEWAY_DECISION_LINK_TTL_MIN', 15, { min: 0, max: 60, minExclusive: true, failClosed: 0 });
const MAX_TTL_MS = 60 * 60_000;
const SKEW_MS = 2 * 60_000;
const MAX_PASS_TRIES = 5; // wrong passphrases or codes per request
const GLOBAL_FAILS = 10, GLOBAL_WINDOW_MS = 60 * 60_000, LOCK_MS = 15 * 60_000; // across requests, per process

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
const contentDigest = (r) => crypto.createHash('sha256').update(stable({ id: r.id, kind: r.kind ?? null, summary: r.summary ?? null, valueUsd: r.valueUsd ?? null, reasons: r.reasons ?? [], counterparty: r.counterparty ?? null, agentId: r.agentId ?? null, agentName: r.agentName ?? null, expiresAt: r.expiresAt ?? null, ...(r.details != null && { details: r.details }), ...(r.agentLabel != null && { agentLabel: r.agentLabel }) })).digest('base64url').slice(0, 22);

/**
 * Mints the token for one decision on one stored approval record. `channel: 'elicit'` (approve only) marks a chat-client
 * link (see the header); without it the token is exactly what it always was.
 */
export function mintToken(record, decision, now = Date.now(), { channel = null } = {}) {
  const k = macKey();
  if (!k) throw new Error('no decision-link secret');
  if (channel != null && !(channel === ELICIT_CHANNEL && decision === 'approve')) throw new Error('a chat-client link can only be an approve link');
  const exp = Math.min(Date.parse(record.expiresAt), now + LINK_TTL_MIN * 60_000);
  const body = b64u(stable({ v: 2, id: record.id, h: record.paramsHash, a: record.agentId ?? null, c: contentDigest(record), d: decision, iat: now, exp, ...(channel && { ch: channel }) }));
  return `${body}.${b64u(hmac(k, body))}`;
}

/** The `ch` value of a chat-client (MCP URL elicitation) link token. */
export const ELICIT_CHANNEL = 'elicit';

/**
 * Why a chat-client link cannot be minted right now, or null when it can: decision links on, an owner key whose
 * encrypted file is on this server, a base URL the passphrase may travel to, and no team setting.
 */
export function elicitationLinkProblem() {
  if (!decisionLinksEnabled()) return 'decision links are off (LEEWAY_DECISION_BASE_URL and decision-secret init)';
  if (teamModeRequested()) return 'team approvals are on: a link can only deny, and approvers vote with their own keys';
  if (!ownerKeyConfigured()) return 'no owner key: the page would approve with a code the agent could read (run leeway-mcp owner-key init)';
  if (!fs.existsSync(ownerKeyFile)) return 'the encrypted owner key file is not on this server, so the decision page cannot sign an approval';
  const base = decisionBaseUrl();
  let host = '';
  try { host = new URL(base).hostname; } catch { return 'LEEWAY_DECISION_BASE_URL is not a URL'; }
  if (!(base.startsWith('https://') || (base.startsWith('http://') && loopbackHost(host)))) return 'LEEWAY_DECISION_BASE_URL is plain http on a non-loopback host: the page would refuse the passphrase';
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
  const t = mintToken(r, 'approve', now, { channel: ELICIT_CHANNEL });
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
const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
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
// Guess budgets, per process. Links sent to the owner's channels share one; chat-client links (ch: elicit, handed to an
// MCP client that may be the agent) have their own, so guessing through them never locks the owner's other links.
const newBudget = () => ({ tries: new Map() /* approval id -> wrong passphrases or codes */, fails: [] /* times, for the global budget */, until: 0 });
const budgets = { link: newBudget(), elicit: newBudget() };
const budgetOf = (payload) => (payload?.ch === ELICIT_CHANNEL ? budgets.elicit : budgets.link);
/** Why link approvals (of this budget) are locked right now, or null. */
function linkLock(now = Date.now(), b = budgets.link) {
  while (b.fails.length && now - b.fails[0] > GLOBAL_WINDOW_MS) b.fails.shift();
  return now < b.until ? `${b === budgets.elicit ? 'Approvals from chat-client links' : 'Link approvals'} are locked until ${new Date(b.until).toISOString().slice(11, 16)} UTC after ${GLOBAL_FAILS} wrong passphrases or codes in an hour. Approve in a terminal or in Telegram; denying still works.` : null;
}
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

// what the page shows: the same lines as the notifications (content.js), details included
const publicView = (r) => ({ id: r.id, agent_id: r.agentId ?? null, agent_name: r.agentName ?? null, ...(r.agentLabel != null && { agent_label: r.agentLabel }), summary: r.summary, value_usd: r.valueUsd, reasons: r.reasons, counterparty: r.counterparty, expires_at: r.expiresAt, ...(r.details && { details: r.details }) });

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
  reply(res, 200, `Confirm: ${approving ? 'approve' : 'deny'} ${record.id}`, `<h1>${approving ? 'Approve' : 'Deny'} request ${esc(record.id)}?</h1>
<pre>${esc(facts)}</pre>${fromChat ? '\n<p class="muted">Opened from your chat client (an MCP link prompt). Accepting that prompt approved nothing: only your owner passphrase on this page does. Leeway never asks for a passphrase, code or key inside a chat.</p>' : ''}${lookalikeNote}
<p class="muted">Nothing has been decided yet. Check that this page is on your own Leeway address (${esc(decisionBaseUrl() || 'not configured')}). ${approving ? 'Approving allows this exact request once, for the agent that asked, until it expires.' : 'Denying cannot be undone; the agent can ask again.'} This page works until ${esc(new Date(payload.exp).toISOString().slice(11, 16))} UTC.</p>
<form method="post" action="decide"><input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="csrf" value="${esc(csrfOf(token, nonce))}">${fields}${canSubmit ? `<button class="${approving ? 'approve' : 'deny'}" type="submit">Confirm: ${approving ? 'approve once' : 'deny'}</button>` : ''}</form>`, { 'Set-Cookie': cookie });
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
  if (!c.ok) return nothing(res, c.code, c.error);
  const { record, decision, payload } = c;
  // the CSRF pair from the page this link rendered: a forged form, or a POST without opening the page, has neither
  const nonce = readCookie(req, cookieName(token));
  if (!nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !same(form.get('csrf') || '', csrfOf(token, nonce))) return nothing(res, 403, 'This confirmation expired or was not opened from your link. Open the link again and confirm there.');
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
      const used = budget.tries.get(record.id) || 0;
      if (used >= MAX_PASS_TRIES) return nothing(res, 429, `Too many wrong ${ownerKeyConfigured() ? 'passphrases' : 'codes'} for ${record.id}: this link is locked. Approve in a terminal or in Telegram.`);
      if (ownerKeyConfigured()) {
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
    return reply(res, 200, 'Leeway decision', `<h1>${a.status === 'approved' ? '✅ Approved' : '✕ Denied'}: ${esc(a.id)}</h1><p>${esc(a.summary)}</p>${a.use_by ? `<p class="muted">The agent that asked can use it once, until ${esc(a.use_by.slice(11, 16))} UTC.</p>` : ''}`, { 'Set-Cookie': `${cookieName(token)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict` });
  } catch (e) {
    return nothing(res, 409, e.message);
  }
}

/** A listener that serves only /decide and /health. Used by `leeway-mcp decisions` and the stdio server (LEEWAY_DECISION_PORT). */
export function startDecisionServer({ port, host = '127.0.0.1', log = () => {} } = {}) {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/decide') return await handleDecision(req, res, url);
      if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"name":"leeway-mcp-decisions"}'); }
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
    } catch { if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad request'); } }
  });
  srv.requestTimeout = 15_000; srv.headersTimeout = 10_000;
  return new Promise((ok, bad) => {
    srv.once('error', bad);
    srv.listen(Number(port), host, () => { log(`decision links served at http://${host.includes(':') ? `[${host}]` : host}:${srv.address().port}/decide`); ok(srv); });
  });
}
