// Decision links: how the owner decides from Slack, Discord or email, where Leeway cannot receive
// button presses. Each message carries two one-time URLs (Approve once, Deny) to the owner's Leeway
// decision endpoint. Opening a link only shows a confirmation page (GET never decides, so a link
// preview bot or a mail scanner cannot approve); the decision is made by the POST from that page.
//
// A link token is HMAC-SHA256 over {approval id, params hash, content digest, decision, expiry}, keyed
// by the decision-link secret: a random 32-byte file the owner creates (`leeway-mcp decision-secret
// init`) and keeps out of the agent's reach, like the owner key. A token is valid only for that one
// approval, those exact parameters and that summary, that one decision, and only while the request is
// pending (its expiry is the approval's own expiry). Deciding moves the approval out of "pending", so a
// second use of either link is refused. Tokens are derived, never stored: approvals.json holds nothing
// that mints a link, and no tool returns one.
//
// With an owner key (owner.js), a decision link alone cannot approve: the confirmation page asks for the
// owner passphrase and the server signs the decision with the owner key, exactly like
// `leeway-mcp approve <id>` in a terminal. A leaked link or link secret then lets someone deny, never
// approve. The passphrase is only accepted over https or from a loopback address (a local browser, or a
// TLS reverse proxy on the same host). Denying never needs the passphrase.
//
//   LEEWAY_DECISION_BASE_URL=https://leeway.example.com   (or http://127.0.0.1:3334 on this machine)
//   LEEWAY_DECISION_SECRET_FILE=~/.leeway-mcp/decision-link.key   (default; created by decision-secret init)
//   served by `leeway-mcp decisions`, by `leeway-mcp http` at /decide, or by the stdio server when
//   LEEWAY_DECISION_PORT is set
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { getApprovalRecord, decide } from './approvals.js';
import { ownerKeyConfigured, ownerKeyFile, unlockOwnerKey } from './owner.js';
import { approvalLines, formats } from './content.js';

const env = process.env;
export const decisionSecretFile = env.LEEWAY_DECISION_SECRET_FILE || path.join(os.homedir(), '.leeway-mcp', 'decision-link.key');
const MAX_PASS_TRIES = 5;

function loadSecret(file = decisionSecretFile) {
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64,}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
  } catch { return null; }
}
let secret = loadSecret(); // pinned at start, like the owner public key
const macKey = () => (secret ? crypto.createHmac('sha256', secret).update('leeway-decision-link-v1').digest() : null);

export const decisionBaseUrl = () => (env.LEEWAY_DECISION_BASE_URL || '').replace(/\/+$/, '');
/** True when messages can carry decision links: a base URL and a valid secret file. */
export const decisionLinksEnabled = () => Boolean(decisionBaseUrl() && secret);
export const decisionSecretLoaded = () => Boolean(secret);

/** Creates the decision-link secret file (mode 600). Refuses to overwrite one. */
export function initDecisionSecret(file = decisionSecretFile) {
  if (fs.existsSync(file)) throw new Error(`a decision-link secret already exists: ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  if (file === decisionSecretFile) secret = loadSecret(file);
  return file;
}

const b64u = (b) => Buffer.from(b).toString('base64url');
const stable = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
// binds the link to what the owner was shown: editing the stored summary, value, reasons or counterparty voids it
const contentDigest = (r) => crypto.createHash('sha256').update(stable({ id: r.id, kind: r.kind, summary: r.summary, valueUsd: r.valueUsd ?? null, reasons: r.reasons ?? [], counterparty: r.counterparty ?? null })).digest('base64url').slice(0, 22);

/** Mints the token for one decision on one stored approval record. */
export function mintToken(record, decision) {
  const k = macKey();
  if (!k) throw new Error('no decision-link secret');
  const body = b64u(stable({ v: 1, id: record.id, h: record.paramsHash, c: contentDigest(record), d: decision, exp: Date.parse(record.expiresAt) }));
  return `${body}.${b64u(crypto.createHmac('sha256', k).update(body).digest())}`;
}

/** { approve, deny } URLs for a pending approval, or null when decision links are off. */
export function decisionLinks(id) {
  if (!decisionLinksEnabled()) return null;
  const r = getApprovalRecord(id);
  if (!r || r.status !== 'pending') return null;
  const base = decisionBaseUrl();
  return { approve: `${base}/decide?t=${mintToken(r, 'approve')}`, deny: `${base}/decide?t=${mintToken(r, 'deny')}` };
}

/**
 * Checks a token against the current store. Returns { ok: true, record, decision } or { ok: false, code, error }.
 * Order: signature, expiry, then the binding to the stored record (params hash, content, expiry), then status.
 */
export function checkToken(token, now = Date.now()) {
  const k = macKey();
  if (!k) return { ok: false, code: 503, error: 'Decision links are not configured on this server.' };
  const m = /^([A-Za-z0-9_-]{10,1000})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!m) return { ok: false, code: 400, error: 'This link is malformed.' };
  const want = crypto.createHmac('sha256', k).update(m[1]).digest();
  const got = Buffer.from(m[2], 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { ok: false, code: 403, error: 'This link is not valid.' };
  let p;
  try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { return { ok: false, code: 400, error: 'This link is malformed.' }; }
  if (p.v !== 1 || !['approve', 'deny'].includes(p.d) || !/^[0-9A-F]{6}$/.test(p.id) || typeof p.exp !== 'number') return { ok: false, code: 400, error: 'This link is malformed.' };
  if (!(now <= p.exp)) return { ok: false, code: 410, error: `This link expired at ${new Date(p.exp).toISOString().slice(11, 16)} UTC. Ask for a new approval.` };
  const r = getApprovalRecord(p.id);
  if (!r) return { ok: false, code: 404, error: `No approval ${p.id} on this server.` };
  if (r.paramsHash !== p.h) return { ok: false, code: 409, error: `Approval ${p.id} now refers to different parameters than the ones this link was issued for. Nothing was decided.` };
  if (contentDigest(r) !== p.c || Date.parse(r.expiresAt) !== p.exp) return { ok: false, code: 409, error: `Approval ${p.id} was changed after this link was issued. Nothing was decided.` };
  if (r.status !== 'pending') return { ok: false, code: 409, error: `Approval ${p.id} is already ${r.status}.` };
  return { ok: true, record: r, decision: p.d };
}

/* ---------------- HTTP: GET shows, POST decides ---------------- */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#111;background:#fafafa}pre{white-space:pre-wrap;background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px}
button{font:inherit;padding:10px 18px;border-radius:8px;border:0;color:#fff;cursor:pointer}.approve{background:#16794a}.deny{background:#b42318}input{font:inherit;padding:8px;width:100%;box-sizing:border-box;margin:6px 0 12px}.muted{color:#555;font-size:13px}</style></head><body>${inner}</body></html>`;
const reply = (res, code, title, inner) => { res.writeHead(code, HEADERS); res.end(page(title, inner)); };

const loopback = (req) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket?.remoteAddress || '');
// the passphrase travels in the POST body: only over TLS, or from this machine (local browser or a local TLS proxy)
const passphraseTransportOk = (req) => decisionBaseUrl().startsWith('https://') ? true : loopback(req);
const triesLeft = new Map(); // approval id → failed passphrase attempts in this process

function readForm(req, limit = 8192) {
  return new Promise((ok, bad) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > limit) { bad(new Error('body too large')); req.destroy(); } });
    req.on('end', () => ok(new URLSearchParams(s)));
    req.on('error', bad);
  });
}

function confirmPage(req, res, token, record, decision) {
  const facts = approvalLines({ id: record.id, summary: record.summary, value_usd: record.valueUsd, reasons: record.reasons, counterparty: record.counterparty, expires_at: record.expiresAt }, formats.plain).join('\n');
  const approving = decision === 'approve';
  const needPass = approving && ownerKeyConfigured();
  const passField = !needPass ? ''
    : passphraseTransportOk(req) ? '<label>Owner passphrase (signs this approval with your owner key)<input type="password" name="passphrase" autocomplete="current-password" required minlength="10"></label>'
      : '<p><b>An owner key is configured, and this page was not opened over https or from this machine, so it will not accept your passphrase.</b> Approve with <code>leeway-mcp approve ' + esc(record.id) + '</code> in a terminal or in Telegram, or put Leeway behind TLS. You can still deny here.</p>';
  const canSubmit = !needPass || passphraseTransportOk(req);
  reply(res, 200, `Confirm: ${approving ? 'approve' : 'deny'} ${record.id}`, `<h1>${approving ? 'Approve' : 'Deny'} request ${esc(record.id)}?</h1>
<pre>${esc(facts)}</pre>
<p class="muted">Nothing has been decided yet. Check that this page is on your own Leeway address (${esc(decisionBaseUrl() || 'not configured')}). ${approving ? 'Approving allows this exact request once, until it expires.' : ''}</p>
<form method="post" action="decide"><input type="hidden" name="t" value="${esc(token)}">${passField}${canSubmit ? `<button class="${approving ? 'approve' : 'deny'}" type="submit">Confirm: ${approving ? 'approve once' : 'deny'}</button>` : ''}</form>`);
}

/** Handles /decide. GET (and HEAD) only renders; POST decides. Agent or admin bearer tokens are ignored. */
export async function handleDecision(req, res, url) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const token = url.searchParams.get('t');
    const c = checkToken(token);
    if (!c.ok) return reply(res, c.code, 'Leeway decision', `<h1>Nothing to decide</h1><p>${esc(c.error)}</p>`);
    return confirmPage(req, res, token, c.record, c.decision);
  }
  if (req.method !== 'POST') { res.writeHead(405, { ...HEADERS, Allow: 'GET, HEAD, POST' }); return res.end(page('Method not allowed', '<p>Method not allowed.</p>')); }
  const form = await readForm(req);
  const c = checkToken(form.get('t'));
  if (!c.ok) return reply(res, c.code, 'Leeway decision', `<h1>Nothing decided</h1><p>${esc(c.error)}</p>`);
  const { record, decision } = c;
  try {
    let signer = null;
    if (decision === 'approve' && ownerKeyConfigured()) {
      if (!passphraseTransportOk(req)) return reply(res, 403, 'Leeway decision', '<h1>Nothing decided</h1><p>The owner passphrase is only accepted over https or from this machine.</p>');
      const used = triesLeft.get(record.id) || 0;
      if (used >= MAX_PASS_TRIES) return reply(res, 429, 'Leeway decision', `<h1>Nothing decided</h1><p>Too many wrong passphrases for ${esc(record.id)}. Approve in a terminal or in Telegram.</p>`);
      try { signer = unlockOwnerKey(String(form.get('passphrase') || ''), ownerKeyFile); } catch (e) {
        triesLeft.set(record.id, used + 1);
        return reply(res, 403, 'Leeway decision', `<h1>Nothing decided</h1><p>${esc(/does not match/.test(e.message) ? e.message : e.code === 'ENOENT' ? `the owner key file is not on this server (${ownerKeyFile}): approve in a terminal or in Telegram` : 'Wrong passphrase.')}</p><p class="muted">${MAX_PASS_TRIES - used - 1} attempts left. Go back to try again.</p>`);
      }
    }
    const a = decide(record.id, decision, 'decision-link', { signer });
    return reply(res, 200, 'Leeway decision', `<h1>${a.status === 'approved' ? '✅ Approved' : '✕ Denied'}: ${esc(a.id)}</h1><p>${esc(a.summary)}</p>${a.use_by ? `<p class="muted">The agent can use it once, until ${esc(a.use_by.slice(11, 16))} UTC.</p>` : ''}`);
  } catch (e) {
    return reply(res, 409, 'Leeway decision', `<h1>Nothing decided</h1><p>${esc(e.message)}</p>`);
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
    } catch (e) { if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad request'); } }
  });
  return new Promise((ok, bad) => {
    srv.once('error', bad);
    srv.listen(Number(port), host, () => { log(`decision links served at http://${host}:${srv.address().port}/decide`); ok(srv); });
  });
}
