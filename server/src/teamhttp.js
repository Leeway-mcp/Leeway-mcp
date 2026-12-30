// Team HTTP API: how an approver on their own machine votes on a self-hosted Leeway without moving a private key.
//
// Server side (`leeway-mcp http`, routes under /team/): every request is authenticated by the approver's Ed25519
// signature, checked against the roster as it is now. Version 2 (what this CLI sends): Authorization: Leeway-Approver-2
// <id>:<ts>:<nonce>:<sig> over {t: 'leeway-team-auth', v: 2, approver, method, path, host, body: sha256 of the request
// body, nonce, ts}: ts within two minutes, the host the client connected to must be this server's Host header, and a
// nonce is accepted once (remembered for the replay window). Version 1 (Leeway-Approver <id>:<ts>:<sig> over {t, v: 1,
// approver, method, path, ts}) is still accepted on the team approval routes that accepted it before 1.0.2 (roster,
// approvals, intents); the distributed-team grant routes (/team/grants) require version 2. There is no shared token: an approver who is removed
// from the roster is refused at once. A vote is the same object the CLI stores (team.js castVote, via 'key'), signed on
// the approver's machine over (subject, id, hash, useBy, decision, approver), and approvals.js / intents.js verify it
// against the roster before it is counted and written to the ledger. A replayed vote (same signature again) is refused
// and logged (vote_refused); a vote for another request fails its hash; a vote after the request expired or was decided
// is refused and logged. The API never returns a decision link, a token or a key.
//
//   GET  /team/roster                    the roster (version, hash, quorum, approvers with key fingerprints)
//   GET  /team/approvals                 pending requests (every agent's), each with what to sign (ref)
//   GET  /team/approvals/<id>            one request with its ref
//   POST /team/approvals/<id>/vote       {approver, decision, sig}
//   GET  /team/intents | /team/intents/<id>, POST /team/intents/<id>/vote   intent mandates
//   POST /team/roster                    {change: {op: add|remove|quorum, ...}, ttlMin?}: proposes a roster change (a
//                                        request of kind roster the approvers then vote on)
// With LEEWAY_TEAM_GRANTS=preview only (distributed-team grants, teamgrants.js; otherwise these answer like any unknown route):
//   GET  /team/grants                    pending grant / session proposals, each with its record and ref
//   GET  /team/grants/<id>               a proposal and / or the stored grant or session (with the ref a revocation binds)
//   POST /team/grants                    {subject: grant|session, terms, ttlMin?}: proposes one (the proposer votes next)
//   POST /team/grants/<id>/vote          {approver, decision, sig}
//   POST /team/grants/<id>/revoke        {approver, sig, at}: one approver revokes a grant or ends a session
//   POST /team/grants/<id>/withdraw      {approver, sig}: one approver withdraws a pending proposal (a signed deny that
//                                        ends it, whatever LEEWAY_QUORUM_DENY_VETO says)
//                                        Every POST answer carries a receipt: the ledger entries it wrote, signed with
//                                        this server's team key (teamReceipt below)
//   GET  /team/server-key                the server's team key (public half, no signature needed): `team join` pins it
//
// Client side (`leeway-mcp approve <id> --as alice --server https://leeway.example.com`, `team join --server`): the
// server URL must be https, or http on a loopback address (the request text travels in the clear otherwise, and the vote
// binds a hash the client cannot check against what it was shown). A saved server (team join, LEEWAY_TEAM_SERVER) that is
// plain http is refused: only --server on the command line may name one. Responses are capped at 1 MB.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getApprover, signVote, listApprovers, rosterState, proposeRosterChange, teamEnabled, teamClientFile, payloadHash, APPROVER_ID_RE, notApproverMessage } from './team.js';
import { teamGrantPayload } from './grantpayload.js';
import { canonical, sigHash, fingerprint } from './teamlog.js';
import { listApprovals, getApproval, voteRef, decide, createApproval, pendingRosterChanges, APPROVAL_ID_RE } from './approvals.js';
import { listIntents, getIntent, intentVoteRef, decideIntent } from './intents.js';
import { notifyApproval } from './notify.js';
import { teamGrantsEnabled, listTeamGrantProposals, teamGrantInfo, proposeTeamGrant, voteTeamGrant, revokeTeamGrant, signTeamGrantVote, signTeamGrantRevocation, termsProblem, normalizedTerms, TEAM_GRANT_ID_RE } from './teamgrants.js';
import { teamGrantProposalsFile } from './policy.js';

const AUTH_SKEW_MS = 2 * 60_000;
const MAX_BODY = 1_000_000;
const authPayload = ({ approver, method, path, ts }) => ({ t: 'leeway-team-auth', v: 1, approver: String(approver), method: String(method).toUpperCase(), path: String(path), ts: Number(ts) });
const authPayloadV2 = ({ approver, method, path, host, body, nonce, ts }) => ({ t: 'leeway-team-auth', v: 2, approver: String(approver), method: String(method).toUpperCase(), path: String(path), host: String(host).toLowerCase(), body: String(body), nonce: String(nonce), ts: Number(ts) });
const sha256hex = (b) => crypto.createHash('sha256').update(b ?? '').digest('hex');
const spkiOf = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
const hostOf = (req) => String(req.headers?.host ?? '').trim().toLowerCase();

/**
 * The version 1 Authorization header (method, path and time only), which binds no host, body or nonce. Refused on every
 * team route from 1.10 (deprecated in 1.9.1; Round 1 report 69); this CLI sends version 2 only (signAuthV2). Kept for the
 * tests that show the refusal.
 */
export function signAuth({ id, key }, method, path, now = Date.now()) {
  const sig = crypto.sign(null, Buffer.from(canonical(authPayload({ approver: id, method, path, ts: now }))), key).toString('base64');
  return `Leeway-Approver ${id}:${now}:${sig}`;
}
/**
 * The version 2 Authorization header for one request, signed with the approver's unlocked key: binds the method, the
 * path, the host the client connects to, the sha256 of the body (the exact bytes sent; '' for none), a one-time nonce
 * and the time.
 */
export function signAuthV2({ id, key }, { method, path, host, body = '', now = Date.now(), nonce = crypto.randomBytes(16).toString('hex') }) {
  const sig = crypto.sign(null, Buffer.from(canonical(authPayloadV2({ approver: id, method, path, host, body: sha256hex(body), nonce, ts: now }))), key).toString('base64');
  return `Leeway-Approver-2 ${id}:${now}:${nonce}:${sig}`;
}

// nonces of accepted version 2 requests, kept until their timestamp has left the replay window (the time check refuses
// them after that anyway). Bounded: past the bound new requests are refused until old nonces expire (fail closed).
const seenNonces = new Map(); // nonce -> forget after (ms)
const MAX_NONCES = 100_000;
function nonceProblem(nonce, ts, now) {
  if (seenNonces.size > 1000) for (const [n, until] of seenNonces) if (until < now) seenNonces.delete(n);
  if (seenNonces.has(nonce)) return 'this signed request was already used (replayed nonce): sign a new one';
  if (seenNonces.size >= MAX_NONCES) return 'too many signed requests in the last few minutes: retry shortly';
  seenNonces.set(nonce, Math.max(ts, now) + AUTH_SKEW_MS + 1000);
  return null;
}

/**
 * LEEWAY_TEAM_HOST (1.9.1, env only): the host approvers reach this team server at, as a URL parser writes it (lower
 * case, host or host:port, no default port). When set, a version 2 request is checked against it, not only against the
 * Host header it arrives with. { host } (null when unset) or { host: null, error } for a value that is not such a host.
 */
export function teamHostSetting(e = process.env) {
  const raw = String(e.LEEWAY_TEAM_HOST ?? '').trim();
  if (!raw) return { host: null };
  let host = null;
  try { const u = new URL(`https://${raw}`); if (u.host === raw.toLowerCase() && u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password) host = u.host; } catch { host = null; }
  return host ? { host } : { host: null, error: `LEEWAY_TEAM_HOST must be the host approvers use, written as host or host:port (for example team.example.com or team.example.com:8443), not "${raw.replace(/[^\x21-\x7e]/g, '?').slice(0, 80)}"` };
}
// version 1 headers (deprecated in 1.9.1, refused from 1.10 on every route, whatever LEEWAY_TEAM_HOST says): one line per
// approver id and hour on stderr, so the operator sees who still runs an old CLI. The id is the one the header names, not
// verified (a version 1 signature is not checked at all): the line says so. Because the id is the client's choice, the
// lines are also capped for the whole server (hands-on review 1.10, F5: 5,010 requests with rotating ids gave 5,010
// lines): at most V1_WARN_MAX in an hour, then one line that says the rest are not logged, and at the first refusal of
// the next hour one line with how many were left out
const V1_WARN_MS = 3600_000;
export const V1_WARN_MAX = 20;
const v1Warned = new Map();
const v1Window = { start: -Infinity, lines: 0, suppressed: 0 };
const v1Write = (line) => { try { process.stderr.write(`${line}\n`); } catch { /* no stderr */ } };
/** Test hook: forget the per-id and global log state (a fresh server). */
export function resetV1Log() { v1Warned.clear(); Object.assign(v1Window, { start: -Infinity, lines: 0, suppressed: 0 }); }
export const V1_REFUSED = 'version 1 approver signatures are refused from leeway-mcp 1.14.0 (they bind no host, body or nonce): this server needs a version 2 approver signature (Authorization: Leeway-Approver-2 <id>:<ts>:<nonce>:<sig>). Update leeway-mcp on your machine (1.0.2 or later signs version 2)';
function noteV1(id, now) {
  if (v1Warned.size > 1000) v1Warned.clear();
  if (now - (v1Warned.get(id) ?? -Infinity) < V1_WARN_MS) return;
  v1Warned.set(id, now);
  if (now - v1Window.start >= V1_WARN_MS) {
    if (v1Window.suppressed) v1Write(`leeway-mcp: ${v1Window.suppressed} more team request(s) with a version 1 header were refused and not logged in the hour before (at most ${V1_WARN_MAX} lines an hour)`);
    Object.assign(v1Window, { start: now, lines: 0, suppressed: 0 });
  }
  if (v1Window.lines >= V1_WARN_MAX) { v1Window.suppressed++; return; }
  v1Window.lines++;
  v1Write(`leeway-mcp: refused a team request with a version 1 header that names approver ${id} (not verified). Version 1 is refused from 1.14.0: update leeway-mcp on that approver's machine (1.0.2 or later signs version 2)`);
  if (v1Window.lines === V1_WARN_MAX) v1Write(`leeway-mcp: ${V1_WARN_MAX} version 1 refusals logged this hour: the rest are refused as well but not logged until ${new Date(v1Window.start + V1_WARN_MS).toISOString().slice(11, 16)} UTC (the approver ids are the client's choice, not verified)`);
}
/**
 * The active approver a request authenticates as ({ok, approver, version, nonce} or {ok: false, error}). `body`: the raw
 * request body (version 2 binds its sha256). Version 2 only: a version 1 header is refused on every route (1.10).
 */
export function checkAuth(req, path, now = Date.now(), { body = Buffer.alloc(0) } = {}) {
  const h = String(req.headers?.authorization || '');
  const m2 = /^Leeway-Approver-2\s+([a-z0-9][a-z0-9_-]{0,31}):(\d{1,16}):([0-9a-f]{32}):([A-Za-z0-9+/]{86}==)$/.exec(h);
  const m1 = m2 ? null : /^Leeway-Approver\s+([a-z0-9][a-z0-9_-]{0,31}):(\d{1,16}):([A-Za-z0-9+/]{86}==)$/.exec(h);
  if (m1) { noteV1(m1[1], now); return { ok: false, error: V1_REFUSED, v1: true }; }
  if (!m2) return { ok: false, error: 'approver signature required (Authorization: Leeway-Approver-2 <id>:<ts>:<nonce>:<sig>)' };
  const id = m2[1], ts = m2[2];
  if (Math.abs(now - Number(ts)) > AUTH_SKEW_MS) return { ok: false, error: 'the request signature is too old or too far ahead: check the clocks' };
  {
    const th = teamHostSetting();
    if (th.error) return { ok: false, error: `${th.error}: this team server refuses version 2 approver requests until it is fixed` };
    if (th.host && hostOf(req) !== th.host) return { ok: false, error: `the request names host ${hostOf(req).replace(/[^\x21-\x7e]/g, '?').slice(0, 100) || '(none)'}, but this team server is ${th.host} (LEEWAY_TEAM_HOST): refused. Use ${th.host} as the server, and let a reverse proxy pass the Host header through` };
  }
  const ap = getApprover(id);
  if (!ap) return { ok: false, error: notApproverMessage(id) };
  const payload = authPayloadV2({ approver: id, method: req.method, path, host: hostOf(req), body: sha256hex(body), nonce: m2[3], ts });
  let good = false;
  try { good = crypto.verify(null, Buffer.from(canonical(payload)), ap.key, Buffer.from(m2[4], 'base64')); } catch { good = false; }
  if (!good) return { ok: false, error: 'the request signature does not verify for this approver (signed for another server, path or body?)' };
  const why = nonceProblem(m2[3], Number(ts), now);
  if (why) return { ok: false, error: why };
  return { ok: true, approver: ap, version: 2, nonce: m2[3] };
}
/** The request body as bytes (at most 1 MB). */
function rawBody(req) {
  return new Promise((ok, bad) => {
    const parts = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { bad(new Error('body too large')); req.destroy(); } else parts.push(Buffer.from(c)); });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', bad);
  });
}

/* ---------------- the server's team key: signs receipts (proposals, votes, withdrawals, revocations) ---------------- */
// An Ed25519 key the server process holds (created on first use, 0600, next to grants.json). An approver's CLI pins its
// public half at `team join --server` and accepts "revoked" or "recorded" only with a receipt signed by it: a stand-in
// server (a proxy another program on the approver's machine points the CLI at) cannot forge one without this key.
export const teamServerKeyFile = () => path.join(path.dirname(teamGrantProposalsFile), 'team-server-key.json');
let serverKeyCache = null;
/** This server's team key: {file, publicKey (base64 SPKI), fingerprint, privateKey}. Created on first use. */
export function teamServerKey() {
  const file = teamServerKeyFile();
  if (serverKeyCache?.file === file) return serverKeyCache;
  let d = null;
  try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`the team server key ${file} cannot be read: ${e.message}`); }
  if (!d) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    d = { v: 1, alg: 'ed25519', role: 'team-server', publicKey: spkiOf(privateKey), privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), createdAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(file, JSON.stringify(d, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; d = JSON.parse(fs.readFileSync(file, 'utf8')); }
  }
  let privateKey = null;
  try { privateKey = crypto.createPrivateKey({ key: Buffer.from(String(d.privateKey), 'base64'), format: 'der', type: 'pkcs8' }); } catch { /* below */ }
  if (d.alg !== 'ed25519' || privateKey?.asymmetricKeyType !== 'ed25519' || spkiOf(privateKey) !== d.publicKey) throw new Error(`the team server key ${file} is corrupt`);
  serverKeyCache = { file, publicKey: d.publicKey, fingerprint: fingerprint(d.publicKey), privateKey };
  return serverKeyCache;
}
// Receipt format (v 1): {t: 'leeway-team-receipt', v: 1, action: propose|vote|withdraw|revoke, server_key, host, subject,
// id, request: {approver, sigHash (of the signed vote or revocation; not for a proposal), body (sha256 of the proposal
// request body; proposals only), nonce}, status (the proposal's status after the request; not for a revocation), vote,
// entry}, signed with the team key over its canonical JSON. `vote` and `entry` are the ledger entries behind the answer
// (sequence number, chain hash, kind and the fields that bind them): for a proposal, entry = team_grant_proposed (bound:
// the payload hash); for a vote or a withdrawal, vote = the approver's approval_vote and entry = grant_created /
// session_started when that vote met the quorum; for a revocation, vote = the signed deny and entry = grant_revoked /
// session_ended. A 1.0.2 server signs revocations only, without `action`.
const RECEIPT_T = 'leeway-team-receipt';
export const RECEIPT_ACTIONS = ['propose', 'vote', 'withdraw', 'revoke'];
const entryView = (e) => (e && typeof e === 'object' ? Object.fromEntries(['seq', 'hash', 'kind', 'at', 'grant', 'session', 'target', 'subject', 'approver', 'decision', 'sigHash', 'bound', 'by'].filter((k) => e[k] != null).map((k) => [k, e[k]])) : null);
/** The signed receipt of one /team/grants request: the ledger entries it wrote (see the format above). */
function teamReceipt({ action, subject, id, approver, sig = null, body = null, nonce, host, status = null, out = {} }) {
  const k = teamServerKey();
  const payload = { t: RECEIPT_T, v: 1, action, server_key: k.publicKey, host, subject, id: String(id).toUpperCase(), request: { approver, ...(sig != null && { sigHash: sigHash(sig) }), ...(body != null && { body: sha256hex(body) }), nonce }, ...(status != null && { status }), vote: entryView(out.vote), entry: entryView(out.entry) };
  return { payload, sig: crypto.sign(null, Buffer.from(canonical(payload)), k.privateKey).toString('base64') };
}
const isEntry = (e) => e && typeof e === 'object' && Number.isInteger(e.seq) && typeof e.hash === 'string';
/**
 * The approver's check of a receipt (`action`: propose | vote | withdraw | revoke): signed by the pinned team key (`pin`,
 * base64 SPKI), for this server host, this action, this grant or session, this approver and this request's nonce, and
 *   propose:  the sha256 of the request `body` sent; a team_grant_proposed entry bound to `hash` (the payload hash of the
 *             record the proposer checked); status pending
 *   vote:     the signature hash of the approver's vote `sig`; an approval_vote entry of that signature, with this
 *             `decision`, bound to `hash`; when the status is approved, the grant_created / session_started entry
 *   withdraw: the same for the deny that withdrew it; status denied
 *   revoke:   the signed revocation `sig`; its approval_vote (deny) and grant_revoked / session_ended entries
 * `status`: the status the answer shows, which must be the one the receipt signs. Returns {confirmed: true, entry (the
 * entry the CLI names: the proposal, the vote or the revocation), created (a vote that met the quorum), fingerprint} or
 * {confirmed: false, why}.
 */
export function verifyTeamReceipt(receipt, { action = 'revoke', pin, host, subject, id, approver, sig = null, body = null, nonce, decision = null, hash = null, status = null }) {
  const no = (why) => ({ confirmed: false, why });
  if (!RECEIPT_ACTIONS.includes(action)) return no(`unknown receipt action ${action}`);
  if (!pin) return no('no team key is pinned for this server (run `leeway-mcp team join <your id> --server <url>` to pin it, or pass --server-key)');
  const p = receipt?.payload;
  if (!p || typeof p !== 'object' || typeof receipt.sig !== 'string') return no('the server sent no signed receipt');
  if (p.t !== RECEIPT_T || p.v !== 1) return no('the receipt is not a Leeway team receipt');
  if (p.server_key !== pin) return no('the receipt is signed by another key than the one pinned for this server');
  let good = false;
  try { good = crypto.verify(null, Buffer.from(canonical(p)), crypto.createPublicKey({ key: Buffer.from(pin, 'base64'), format: 'der', type: 'spki' }), Buffer.from(receipt.sig, 'base64')); } catch { good = false; }
  if (!good) return no('the receipt signature does not verify with the pinned team key');
  // a 1.0.2 server's revocation receipt carries no action; every other receipt names its own
  if (action === 'revoke' ? p.action != null && p.action !== 'revoke' : p.action !== action) return no(`the receipt is for another kind of request (${p.action ?? 'revoke'}, not ${action})`);
  if ((host && p.host !== String(host).toLowerCase()) || p.subject !== subject || p.id !== id) return no('the receipt is for another server, grant or session');
  const rq = p.request ?? {};
  if (rq.approver !== approver || rq.nonce !== nonce || (sig != null && rq.sigHash !== sigHash(sig)) || (body != null && rq.body !== sha256hex(body))) return no('the receipt is for another request');
  if (action !== 'revoke' && (status == null || p.status !== status)) return no(status == null ? 'the answer carries no status' : `the answer says ${status}, the receipt says ${p.status ?? 'nothing'}`);
  const fp = fingerprint(pin);
  if (action === 'propose') {
    if (p.entry?.kind !== 'team_grant_proposed' || p.entry.target !== id || p.entry.subject !== subject || !isEntry(p.entry)) return no(`the receipt holds no team_grant_proposed ledger entry for ${id}`);
    if (!hash || p.entry.bound !== hash) return no('the ledger entry in the receipt is bound to other terms than the ones you checked');
    if (p.status !== 'pending') return no(`the receipt says the proposal is ${p.status ?? 'in no state'}, not pending`);
    return { confirmed: true, entry: p.entry, receiptId: p.id, fingerprint: fp };
  }
  if (action === 'vote' || action === 'withdraw') {
    const want = action === 'withdraw' ? 'deny' : decision;
    if (p.vote?.kind !== 'approval_vote' || !isEntry(p.vote) || p.vote.target !== id || p.vote.subject !== subject || p.vote.approver !== approver || p.vote.decision !== want || p.vote.sigHash !== sigHash(sig)) return no(`the receipt holds no ledger entry of your signed ${action === 'withdraw' ? 'withdrawal' : 'vote'}`);
    if (!hash || p.vote.bound !== hash) return no('the vote entry in the receipt is bound to other terms than the ones you signed');
    if (action === 'withdraw' && p.status !== 'denied') return no(`the receipt says the proposal is ${p.status ?? 'in no state'}, not withdrawn`);
    const kind = subject === 'session' ? 'session_started' : 'grant_created';
    if (p.status === 'approved' && (p.entry?.kind !== kind || p.entry[subject] !== id || !isEntry(p.entry))) return no(`the receipt says approved but holds no ${kind} ledger entry for ${id}`);
    return { confirmed: true, entry: p.vote, created: p.status === 'approved' ? p.entry : null, receiptId: p.id, fingerprint: fp };
  }
  const kind = subject === 'session' ? 'session_ended' : 'grant_revoked';
  if (p.entry?.kind !== kind || p.entry[subject] !== id || !isEntry(p.entry)) return no(`the receipt holds no ${kind} ledger entry for ${id}`);
  if (p.vote?.kind !== 'approval_vote' || p.vote.sigHash !== sigHash(sig) || p.vote.decision !== 'deny' || p.vote.target !== id) return no('the receipt holds no ledger entry of your signed revocation');
  return { confirmed: true, entry: p.entry, receiptId: p.id, fingerprint: fp };
}
/** The check of a revocation receipt (verifyTeamReceipt with action revoke). */
export const verifyRevokeReceipt = (receipt, o) => verifyTeamReceipt(receipt, { ...o, action: 'revoke' });

const pendingApprovals = () => listApprovals().filter((a) => a.status === 'pending').map((a) => ({ ...a, ref: refOf(voteRef(a.id)) }));
const refOf = (r) => (r ? { subject: r.subject, id: r.id, hash: r.hash, useBy: r.useBy } : null);
const VOTE_SIG = /^[A-Za-z0-9+/]{86}==$/;

/**
 * Serves /team/*. Returns false when the path is not a team route. `send(res, code, obj)` and `body(req)` are the HTTP
 * transport's helpers (index.js). Outside team mode every team route is 404.
 */
export async function handleTeamHttp(req, res, url, { send }) {
  if (!url.pathname.startsWith('/team/') && url.pathname !== '/team') return false;
  if (!teamEnabled()) { send(res, 404, { error: TEAM_OFF_ERROR }); return true; }
  const path = url.pathname.replace(/\/+$/, '');
  // the server's public team key: no signature needed (`team join` fetches it before the approver is on the roster)
  // only with the grants preview on (it signs the team grant receipts): off, the route is 404 and no key file is created
  if (req.method === 'GET' && path === '/team/server-key') {
    if (!teamGrantsEnabled()) { send(res, 404, { error: 'distributed-team grants are off on this server' }); return true; }
    const k = teamServerKey(); send(res, 200, { public_key: k.publicKey, fingerprint: k.fingerprint }); return true;
  }
  // the raw body is read here, once: version 2 signatures cover its sha256
  let raw;
  try { raw = await rawBody(req); } catch (e) { send(res, 413, { error: e.message }); return true; }
  const grantsRoute = path === '/team/grants' || path.startsWith('/team/grants/');
  // version 2 headers only, on every route (version 1 is refused from 1.10)
  const auth = checkAuth(req, url.pathname, Date.now(), { body: raw });
  if (!auth.ok) { send(res, 401, { error: auth.error }); return true; }
  const me = auth.approver;
  const body = async () => { if (!raw.length) return undefined; return JSON.parse(raw.toString('utf8')); };
  try {
    if (req.method === 'GET' && path === '/team/roster') return send(res, 200, publicRoster()), true;
    if (req.method === 'GET' && path === '/team/approvals') return send(res, 200, { approver: me.id, pending: pendingApprovals() }), true;
    if (req.method === 'GET' && path === '/team/intents') return send(res, 200, { approver: me.id, pending: listIntents().filter((i) => i.status === 'pending').map((i) => ({ ...i, ref: refOf(intentVoteRef(i.id)) })) }), true;
    let m = /^\/team\/approvals\/([0-9A-Fa-f]{16})(\/vote)?$/.exec(path);
    if (m) {
      const id = m[1].toUpperCase();
      const a = getApproval(id);
      if (!a) return send(res, 404, { error: `no approval ${id}` }), true;
      if (!m[2]) return send(res, 200, { ...a, ref: refOf(voteRef(id)) }), true;
      if (req.method !== 'POST') return send(res, 405, { error: 'POST a vote' }), true;
      const v = await readVote(req, body, me);
      return send(res, 200, decide(id, v.decision, `http:${me.id}`, { approver: me.id, vote: { approver: me.id, decision: v.decision, via: 'key', sig: v.sig } })), true;
    }
    m = /^\/team\/intents\/([A-Za-z0-9_-]{1,64})(\/vote)?$/.exec(path);
    if (m) {
      const i = getIntent(m[1]);
      if (!i) return send(res, 404, { error: `no intent ${m[1]}` }), true;
      if (!m[2]) return send(res, 200, { ...i, ref: refOf(intentVoteRef(i.id)) }), true;
      if (req.method !== 'POST') return send(res, 405, { error: 'POST a vote' }), true;
      const v = await readVote(req, body, me);
      return send(res, 200, decideIntent(i.id, v.decision, `http:${me.id}`, { approver: me.id, vote: { approver: me.id, decision: v.decision, via: 'key', sig: v.sig } })), true;
    }
    // distributed-team grants (preview): only with LEEWAY_TEAM_GRANTS=preview; off, these paths fall through to 404 as before
    if (teamGrantsEnabled() && grantsRoute) {
      if (req.method === 'GET' && path === '/team/grants') return send(res, 200, { approver: me.id, pending: listTeamGrantProposals({ pendingOnly: true }) }), true;
      if (req.method === 'POST' && path === '/team/grants') {
        const b = await body(req);
        if (!b || typeof b !== 'object' || !b.terms || typeof b.terms !== 'object') throw new Error('a proposal is {subject: grant|session, terms: {...}, ttlMin?}');
        const out = {};
        const v = proposeTeamGrant(String(b.subject), b.terms, { proposer: me.id, by: `http:${me.id}`, ttlMin: b.ttlMin ?? null, out });
        return send(res, 200, { ...v, receipt: teamReceipt({ action: 'propose', subject: v.subject, id: v.id, approver: me.id, body: raw, nonce: auth.nonce, host: hostOf(req), status: v.status, out: { entry: out.entry } }) }), true;
      }
      const g = /^\/team\/grants\/([GS][0-9A-Fa-f]{16})(\/vote|\/revoke|\/withdraw)?$/.exec(path);
      if (g) {
        const id = g[1].toUpperCase();
        if (!g[2]) { const info = req.method === 'GET' ? teamGrantInfo(id) : null; return send(res, info ? 200 : req.method === 'GET' ? 404 : 405, info ?? { error: req.method === 'GET' ? `no grant, session or proposal ${id}` : 'GET it, or POST /vote, /withdraw or /revoke' }), true; }
        if (req.method !== 'POST') return send(res, 405, { error: 'POST it' }), true;
        if (g[2] === '/vote') {
          const v = await readVote(req, body, me);
          const out = {};
          const view = voteTeamGrant(id, v.decision, { approver: me.id, vote: { approver: me.id, decision: v.decision, via: 'key', sig: v.sig }, by: `http:${me.id}`, out });
          return send(res, 200, { ...view, receipt: teamReceipt({ action: 'vote', subject: subjectOfId(id), id, approver: me.id, sig: v.sig, nonce: auth.nonce, host: hostOf(req), status: view.status, out }) }), true;
        }
        if (g[2] === '/withdraw') {
          const b = await body(req);
          if (!b || typeof b !== 'object' || b.approver !== me.id || typeof b.sig !== 'string' || !VOTE_SIG.test(b.sig)) throw new Error(`a withdrawal is {approver, sig}: a deny signed by the approver who signs the request (${me.id})`);
          const out = {};
          const view = voteTeamGrant(id, 'deny', { approver: me.id, vote: { approver: me.id, decision: 'deny', via: 'key', sig: b.sig }, by: `http:${me.id}`, withdraw: true, out });
          return send(res, 200, { ...view, receipt: teamReceipt({ action: 'withdraw', subject: subjectOfId(id), id, approver: me.id, sig: b.sig, nonce: auth.nonce, host: hostOf(req), status: view.status, out }) }), true;
        }
        const b = await body(req);
        if (!b || typeof b !== 'object' || b.approver !== me.id) throw new Error(`a revocation is {approver, sig, at}, signed by the approver who signs the request (${me.id})`);
        if (typeof b.sig !== 'string' || !VOTE_SIG.test(b.sig) || typeof b.at !== 'string') throw new Error('sig must be the approver\'s Ed25519 signature (base64) and at the time it was signed');
        const out = {};
        const view = revokeTeamGrant(id, { approver: me.id, vote: { approver: me.id, sig: b.sig, at: b.at }, by: `http:${me.id}`, out });
        return send(res, 200, { ...view, receipt: teamReceipt({ action: 'revoke', subject: subjectOfId(id), id, approver: me.id, sig: b.sig, nonce: auth.nonce, host: hostOf(req), out }) }), true;
      }
    }
    if (req.method === 'POST' && path === '/team/roster') {
      const b = await body(req);
      const r = await proposeRoster(b?.change, { by: `http:${me.id}`, ttlMin: b?.ttlMin });
      return send(res, 200, r), true;
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 409, { error: e.message });
  }
  return true;
}
const subjectOfId = (id) => (String(id).toUpperCase().startsWith('S') ? 'session' : 'grant');
async function readVote(req, body, me) {
  const b = await body(req);
  if (!b || typeof b !== 'object') throw new Error('a vote is {approver, decision, sig}');
  if (b.approver !== me.id) throw new Error(`the vote names approver ${b.approver}, but the request is signed by ${me.id}`);
  if (!['approve', 'deny'].includes(b.decision)) throw new Error('decision must be approve or deny');
  if (typeof b.sig !== 'string' || !VOTE_SIG.test(b.sig)) throw new Error('sig must be the approver\'s Ed25519 signature (base64)');
  return b;
}
const publicRoster = () => { const r = rosterState(); return { anchored: r.anchored, version: r.version, hash: r.hash, quorum: r.quorum, rules: r.rules, approvers: listApprovers().map(({ publicKey, ...a }) => a), errors: r.errors }; };

/**
 * Proposes a roster change: a request of kind `roster` the approvers vote on (CLI `team add | remove | quorum`, and
 * POST /team/roster). Notifies every channel like any approval request. Returns the public request.
 */
const PROPOSALS_PER_HOUR = 5, MAX_PENDING_ROSTER = 10;
const proposalTimes = new Map(); // by (approver / channel) -> times of their proposals in this process
export async function proposeRoster(change, { by = 'cli', ttlMin = null, now = Date.now() } = {}) {
  // a flood of roster requests (each a ledger entry and a pending item) is refused: per proposer and in total
  const times = (proposalTimes.get(by) ?? []).filter((t) => now - t < 3600_000);
  if (times.length >= PROPOSALS_PER_HOUR) throw new Error(`${by} proposed ${PROPOSALS_PER_HOUR} roster changes in the last hour: wait before proposing another`);
  const open = pendingRosterChanges();
  if (open >= MAX_PENDING_ROSTER) throw new Error(`${open} roster changes are already pending: decide or let them expire before proposing another`);
  const { params, summary } = proposeRosterChange(change ?? {});
  proposalTimes.set(by, [...times, now]);
  const a = createApproval({ kind: 'roster', params, summary, valueUsd: null, reasons: [`roster change proposed by ${by}`], authority: true, ttlMin, counterparty: null });
  let notified = ['none'];
  try { notified = await notifyApproval(a); } catch { /* the request stands; approvers can still vote from the CLI */ }
  return { ...a, notified_via: notified };
}

/* ---------------- client: the approver's own machine ---------------- */
/** Why this server URL may not carry votes (plain http off this machine), or null. */
export function serverUrlError(u) {
  let x;
  try { x = new URL(String(u)); } catch { return `not a URL: ${u}`; }
  if (x.username || x.password) return 'the server URL must not carry credentials';
  if (x.protocol === 'https:') return null;
  // plain http only to a loopback LITERAL (127.x.x.x or [::1]): a name such as localhost goes through the resolver
  const h = x.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (x.protocol === 'http:' && (h === '::1' || /^127(\.\d{1,3}){3}$/.test(h))) return null;
  return `the team server must be https (or http on a loopback address literal, 127.0.0.1 or [::1], not a name): ${u}`;
}
const trimSlash = (u) => String(u ?? '').trim().replace(/\/+$/, '');
/** What `team join --server` saved on this machine: {server, serverKey} (serverKey: the pinned team key, or null), or null. */
export function savedTeamClient() {
  try {
    const d = JSON.parse(fs.readFileSync(teamClientFile, 'utf8'));
    return typeof d?.server === 'string' ? { server: d.server, serverKey: typeof d.serverKey === 'string' ? d.serverKey : null } : null;
  } catch { return null; }
}
/**
 * The default team server: LEEWAY_TEAM_SERVER, or the one saved by `leeway-mcp team join --server`, or null. A saved
 * server that is plain http (loopback included) is refused (throws): another program running as you could have written
 * it, to read and answer your requests. Only --server on the command line may name a plain-http server.
 */
export function defaultTeamServer(e = process.env) {
  const env = String(e.LEEWAY_TEAM_SERVER ?? '').trim();
  const u = env || savedTeamClient()?.server || null;
  if (u && /^\s*http:/i.test(u)) throw new Error(`the saved team server ${u} (${env ? 'LEEWAY_TEAM_SERVER' : teamClientFile}) is plain http: a saved http server is refused, since another program running as you could have written it. Give --server ${u} on the command line to use it`);
  return u;
}
/** The team key pinned for `server` (saved by `team join` for that same server URL), or null. */
export function pinnedServerKey(server) {
  const c = savedTeamClient();
  return c?.serverKey && trimSlash(c.server) === trimSlash(server) ? c.serverKey : null;
}
/** Saves the default team server for this machine and, when given, its team key (the public half, pinned). Never a private key. */
export function saveTeamServer(server, serverKey = null) {
  const why = serverUrlError(server);
  if (why) throw new Error(why);
  fs.mkdirSync(teamClientFile.replace(/[\\/][^\\/]+$/, ''), { recursive: true, mode: 0o700 });
  fs.writeFileSync(teamClientFile, JSON.stringify({ server: trimSlash(server), ...(serverKey && { serverKey, serverKeyFingerprint: fingerprint(serverKey) }) }, null, 2) + '\n', { mode: 0o600 });
  return teamClientFile;
}
/** The team key a server announces (GET /team/server-key): {public_key, fingerprint}. Compare the fingerprint out of band. */
export async function fetchServerKey(server) {
  const why = serverUrlError(server);
  if (why) throw new Error(why);
  const base = trimSlash(server);
  const r = await fetch(`${base}/team/server-key`, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  let d = null;
  try { d = JSON.parse((await r.text()).slice(0, 100_000)); } catch { /* below */ }
  if (!r.ok || typeof d?.public_key !== 'string') throw new Error(`${base}/team/server-key: ${d?.error ?? `HTTP ${r.status}`}`);
  let ok = false;
  try { ok = crypto.createPublicKey({ key: Buffer.from(d.public_key, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519'; } catch { ok = false; }
  if (!ok) throw new Error(`${base}/team/server-key: not an Ed25519 public key`);
  return { public_key: d.public_key, fingerprint: fingerprint(d.public_key) };
}
// what a team server before 1.0.2 answers to a header it does not know (it accepts version 1 only)
const TEAM_OFF_ERROR = 'team approvals are off on this server';
export const V1_ONLY_ERROR = 'approver signature required (Authorization: Leeway-Approver <id>:<ts>:<sig>)';
async function call(server, signer, method, path, payload, { nonce } = {}) {
  const why = serverUrlError(server);
  if (why) throw new Error(why);
  const base = trimSlash(server);
  const text = payload ? JSON.stringify(payload) : '';
  // version 2: the signature binds this server's host, the exact body sent and a one-time nonce
  const send = (auth) => fetch(`${base}${path}`, { method, headers: { Authorization: auth, Accept: 'application/json', ...(payload && { 'Content-Type': 'application/json' }) }, ...(payload && { body: text }), redirect: 'error', signal: AbortSignal.timeout(15_000) });
  const read = async (r) => { const res = (await r.text()).slice(0, 1_000_000); try { return JSON.parse(res); } catch { return null; } };
  let r = await send(signAuthV2(signer, { method, path, host: new URL(base).host, body: text, ...(nonce && { nonce }) }));
  let d = await read(r);
  // a team server before 1.0.2 knows version 1 only. The CLI does not fall back to it: a version 1 header binds no host,
  // body or nonce, and any server can give this answer, so it would hand out a header that works for another body on
  // every server that knows this approver (for two minutes)
  if (r.status === 401 && d?.error === V1_ONLY_ERROR && !path.startsWith('/team/grants')) throw new Error(`${base}: the team server answers like a version before 1.0.2, which takes only version 1 request signatures (they bind no server, body or nonce). This CLI does not send them: update leeway-mcp on the team server`);
  // the grant routes on a server with the preview off answer like any unknown route (404): the CLI runs them without
  // its own flag, so it says what that means (a server before 1.0.2 has no grant routes and refuses the version 2 header)
  if (path.startsWith('/team/grants') && ((r.status === 404 && (d?.error === 'not found' || d?.error === TEAM_OFF_ERROR)) || (r.status === 401 && d?.error === V1_ONLY_ERROR))) {
    throw new Error(`${base}: distributed-team grants are off on that server${r.status === 401 ? ' (it runs a version before 1.0.2)' : ' (its owner turns them on with LEEWAY_TEAM_GRANTS=preview in the server environment)'}`);
  }
  if (!r.ok) throw new Error(`${base}${path}: ${d?.error ?? `HTTP ${r.status}`}`);
  if (!d || typeof d !== 'object') throw new Error(`${base}${path}: not a JSON answer`);
  return d;
}

/** Pending requests on the team server, as the signed-in approver sees them. */
export const remotePending = (server, signer, kind = 'approvals') => call(server, signer, 'GET', `/team/${kind === 'intents' ? 'intents' : 'approvals'}`);
export const remoteRoster = (server, signer) => call(server, signer, 'GET', '/team/roster');
export const remoteGet = (server, signer, kind, id) => call(server, signer, 'GET', `/team/${kind === 'intents' ? 'intents' : 'approvals'}/${encodeURIComponent(id)}`);
/**
 * Votes on the team server: fetches the request, signs the vote over its ref (subject, id, hash, use-by) with the
 * approver's key on this machine, and posts the signature. `show(request)` runs before signing (the CLI prints it).
 */
export async function remoteVote(server, signer, kind, id, decision, { show = () => {} } = {}) {
  const r = await remoteGet(server, signer, kind, id);
  if (!r.ref || typeof r.ref.hash !== 'string') throw new Error(`the server returned no vote reference for ${id} (is it a pending team request?)`);
  if (kind === 'approvals' && !APPROVAL_ID_RE.test(id)) throw new Error(`not an approval id: ${id}`);
  await show(r);
  const sig = signVote(signer.key, { subject: r.ref.subject, id: r.ref.id, hash: r.ref.hash, useBy: r.ref.useBy, decision, approver: signer.id });
  return call(server, signer, 'POST', `/team/${kind === 'intents' ? 'intents' : 'approvals'}/${encodeURIComponent(id)}/vote`, { approver: signer.id, decision, sig });
}
/** Proposes a roster change on the team server. */
export const remotePropose = (server, signer, change, ttlMin = null) => call(server, signer, 'POST', '/team/roster', { change, ...(ttlMin && { ttlMin }) });
export { APPROVER_ID_RE };

/* ---------------- client: distributed-team grants (preview) ---------------- */
// Every vote and revocation is signed here, over a hash recomputed from the terms the server shows (teamgrants.js
// refProblem): the server cannot show one grant and collect a signature for another. Every answer to a POST counts only
// with a receipt signed by the team key pinned for this server (`team join --server`, or `serverKey`): each function
// returns the server's view plus {confirmed: true, entry, fingerprint} or {confirmed: false, why}. Never trust `status`
// alone: an unconfirmed answer may come from something that is not your team server.
const grantPath = (id) => `/team/grants/${encodeURIComponent(id)}`;
export const remoteGrantInfo = (server, signer, id) => call(server, signer, 'GET', grantPath(id));
export const remoteGrantProposals = (server, signer) => call(server, signer, 'GET', '/team/grants');
const hostOfServer = (server) => new URL(trimSlash(server)).host;
const newNonce = () => crypto.randomBytes(16).toString('hex');
// posts one signed vote (or withdrawal) and checks the receipt of its answer
async function postVote(server, signer, action, id, p, decision, sig, pin) {
  const nonce = newNonce();
  const key = String(id).toUpperCase();
  const body = action === 'withdraw' ? { approver: signer.id, sig } : { approver: signer.id, decision, sig };
  const { receipt, ...view } = await call(server, signer, 'POST', `${grantPath(key)}/${action}`, body, { nonce });
  const check = verifyTeamReceipt(receipt, { action, pin, host: hostOfServer(server), subject: p.subject, id: key, approver: signer.id, sig, nonce, decision, hash: p.ref.hash, status: view.status });
  return bindAnswer(view, check, { id: key, subject: p.subject, hash: p.ref.hash });
}
/**
 * The server's answer as the CLI may print it. The receipt signs the id, the status and the payload hash, not the rest
 * of the answer: the answer must name the same id and subject and show terms that hash to what the receipt binds, or it
 * is unconfirmed. The id is always the one the request was for (never the answer's), and `receiptId` is set only when
 * the receipt verified.
 */
function bindAnswer(view, check, { id, subject, hash = null }) {
  let c = check;
  if (c.confirmed) {
    let h = null;
    try { h = view.record ? payloadHash(teamGrantPayload(subject, view.record)) : null; } catch { /* below */ }
    if (String(view.id ?? '').toUpperCase() !== id || c.receiptId !== id) c = { confirmed: false, why: `the answer names another proposal than the one the receipt signs (${id})` };
    else if (view.subject != null && view.subject !== subject) c = { confirmed: false, why: 'the answer is for another kind of grant than the receipt' };
    else if (hash && h !== hash) c = { confirmed: false, why: 'the answer shows other terms than the ones the receipt binds' };
  }
  const { receiptId, ...rest } = c;
  return { ...view, ...rest, id, ...(c.confirmed && { receiptId }) };
}
/**
 * Votes on a proposal: fetches it, `show(proposal)` runs before signing (the CLI prints the terms), checks, signs, posts,
 * and checks the receipt (the approval_vote ledger entry of this signature).
 */
export async function remoteGrantVote(server, signer, id, decision, { show = () => {}, now = Date.now, serverKey = null } = {}) {
  if (!TEAM_GRANT_ID_RE.test(String(id))) throw new Error(`not a grant or session id: ${id}`);
  const info = await remoteGrantInfo(server, signer, id);
  const p = info?.proposal;
  if (!p) throw new Error(`${id} has no proposal on ${server}`);
  if (p.status !== 'pending') throw new Error(`proposal ${id} is already ${p.status}`);
  await show(p);
  const v = signTeamGrantVote(signer.key, signer.id, p.subject, String(id), p.record, p.ref, decision, now());
  return postVote(server, signer, 'vote', id, p, decision, v.sig, serverKey ?? pinnedServerKey(server));
}
/**
 * Proposes on the server, checks the stored record is what was asked, then casts the proposer's approval. The terms are
 * normalised here first, as the server stores them (counterparty and merchants in canonical form: punycode, no default
 * port), so a host that is not valid is refused before anything is posted and the check compares like with like.
 */
export async function remoteGrantPropose(server, signer, subject, terms, { ttlMin = null, now = Date.now, serverKey = null } = {}) {
  const asked = normalizedTerms(subject, terms);
  const payload = { subject, terms: asked, ...(ttlMin && { ttlMin }) };
  const nonce = newNonce();
  const { receipt, ...p } = await call(server, signer, 'POST', '/team/grants', payload, { nonce });
  const why = termsProblem(subject, asked, p?.record ?? {}, now());
  if (why) throw new Error(`${why}: not voting on proposal ${p?.id}`);
  // signing checks that the reference is the hash of the record just checked: the receipt must be bound to that hash
  const v = signTeamGrantVote(signer.key, signer.id, subject, p.id, p.record, p.ref, 'approve', now());
  const pin = serverKey ?? pinnedServerKey(server);
  const id = String(p.id).toUpperCase();
  const pc = verifyTeamReceipt(receipt, { action: 'propose', pin, host: hostOfServer(server), subject, id, approver: signer.id, body: JSON.stringify(payload), nonce, hash: p.ref.hash, status: p.status });
  // the proposal's id is the one its receipt signs (the vote is posted for it, and its receipt must name it too)
  const proposal = (({ confirmed, why, entry, receiptId, fingerprint }) => ({ confirmed, why, entry, receiptId, fingerprint }))(bindAnswer(p, pc, { id, subject, hash: p.ref.hash }));
  return { ...(await postVote(server, signer, 'vote', id, { subject, ref: p.ref }, 'approve', v.sig, pin)), proposal };
}
/** Withdraws a pending proposal alone: a signed deny that ends it (any one approver, whatever LEEWAY_QUORUM_DENY_VETO says). */
export async function remoteGrantWithdraw(server, signer, id, { show = () => {}, now = Date.now, serverKey = null } = {}) {
  if (!TEAM_GRANT_ID_RE.test(String(id))) throw new Error(`not a grant or session id: ${id}`);
  const info = await remoteGrantInfo(server, signer, id);
  const p = info?.proposal;
  if (!p) throw new Error(`${id} has no proposal on ${server}`);
  if (p.status !== 'pending') throw new Error(`proposal ${id} is already ${p.status}`);
  await show(p);
  const v = signTeamGrantVote(signer.key, signer.id, p.subject, String(id), p.record, p.ref, 'deny', now());
  return postVote(server, signer, 'withdraw', id, p, 'deny', v.sig, serverKey ?? pinnedServerKey(server));
}
/**
 * Revokes a stored grant or ends a session alone: a signed deny bound to its payload hash and this moment. The server's
 * answer counts only with a receipt signed by the team key pinned for this server (`team join --server`, or `serverKey`):
 * the result is the server's view plus {confirmed: true, entry, fingerprint}, or {confirmed: false, why}. Never trust
 * `status` alone: an unconfirmed answer may come from something that is not your team server.
 */
export async function remoteGrantRevoke(server, signer, id, { show = () => {}, now = Date.now, serverKey = null } = {}) {
  const key = String(id).toUpperCase();
  if (!TEAM_GRANT_ID_RE.test(key)) throw new Error(`not a grant or session id: ${id}`);
  const info = await remoteGrantInfo(server, signer, key);
  if (!info?.stored) throw new Error(`${key} is not a stored grant or session on ${server}`);
  await show(info);
  const subject = key.startsWith('S') ? 'session' : 'grant';
  const r = signTeamGrantRevocation(signer.key, signer.id, subject, key, info.stored.record, info.stored.ref, now());
  const nonce = newNonce();
  const { receipt, ...view } = await call(server, signer, 'POST', `${grantPath(key)}/revoke`, r, { nonce });
  const check = verifyRevokeReceipt(receipt, { pin: serverKey ?? pinnedServerKey(server), host: hostOfServer(server), subject, id: key, approver: signer.id, sig: r.sig, nonce });
  return bindAnswer(view, check, { id: key, subject });
}
/**
 * What the CLI prints after `grant revoke <id> --server`: {ok: true, text} only for a confirmed revocation (a receipt
 * signed by the pinned team key), else {ok: false, text}: a warning that never says the grant was revoked.
 */
export function revokeReport(g, id, server) {
  const key = String(id).toUpperCase();
  if (g?.confirmed) return { ok: true, text: `${key} ${key.startsWith('S') ? 'ended' : 'revoked'}: $${g.spentUsd} of $${g.maxUsdTotal} was used (receipt verified: ledger entry #${g.entry.seq}, team key ${g.fingerprint})` };
  return { ok: false, text: `WARNING: ${key}: revocation UNCONFIRMED. ${server} answered, but its answer could not be verified: ${g?.why ?? 'no receipt'}.\nTreat ${key} as still active until the server's owner or the team log confirms it (\`leeway-mcp grants\` on the server, \`leeway-mcp team log\`).` };
}
/** The exit code of a team grant command whose answer could not be verified (no receipt, or one that does not check). */
export const UNCONFIRMED_EXIT = 2;
/**
 * What the CLI prints for a proposal, vote or withdrawal sent with --server (`what`: 'proposal', 'vote' or
 * 'withdrawal'): {ok: true, text: "<what> recorded (receipt verified: ledger entry #N)"} only with a receipt signed by
 * the pinned team key, else {ok: false, text}: a warning that never says it was recorded (the CLI exits 2).
 */
export function recordedReport(what, g, id, server) {
  // a confirmed line names the id the receipt signed; a warning names the id the request was for
  const key = String((g?.confirmed ? g.receiptId : null) ?? id ?? '').toUpperCase();
  if (g?.confirmed && g.receiptId) return { ok: true, text: `${key}: ${what} recorded (receipt verified: ledger entry #${g.entry.seq})${g.created ? `; ${g.created.kind} ledger entry #${g.created.seq}` : ''}` };
  const why = g?.why ?? 'no receipt';
  return { ok: false, text: `WARNING: ${key}: ${what} UNCONFIRMED. ${server} answered${g?.status ? ` (status ${g.status})` : ''}, but its answer could not be verified: ${why}${/no signed receipt/.test(why) ? ' (a team server running 1.0.2 signs receipts for revocations only)' : ''}.\nDo not count on it until the team server confirms it (\`leeway-mcp grant proposals --server <url>\` from another machine, \`leeway-mcp team log\` on the server).` };
}
