// Team HTTP API: how an approver on their own machine votes on a self-hosted Leeway without moving a private key.
//
// Server side (`leeway-mcp http`, routes under /team/): every request is authenticated by the approver's Ed25519
// signature over {t: 'leeway-team-auth', v: 1, approver, method, path, ts} (Authorization: Leeway-Approver <id>:<ts>:<sig>,
// ts within two minutes), checked against the roster as it is now. There is no shared token: an approver who is removed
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
//
// Client side (`leeway-mcp approve <id> --as alice --server https://leeway.example.com`, `team join --server`): the
// server URL must be https, or http on a loopback address (the request text travels in the clear otherwise, and the vote
// binds a hash the client cannot check against what it was shown). Responses are capped at 1 MB.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { getApprover, signVote, listApprovers, rosterState, proposeRosterChange, teamEnabled, teamClientFile, APPROVER_ID_RE } from './team.js';
import { canonical } from './teamlog.js';
import { listApprovals, getApproval, voteRef, decide, createApproval, pendingRosterChanges, APPROVAL_ID_RE } from './approvals.js';
import { listIntents, getIntent, intentVoteRef, decideIntent } from './intents.js';
import { notifyApproval } from './notify.js';

const AUTH_SKEW_MS = 2 * 60_000;
const authPayload = ({ approver, method, path, ts }) => ({ t: 'leeway-team-auth', v: 1, approver: String(approver), method: String(method).toUpperCase(), path: String(path), ts: Number(ts) });

/** The Authorization header value for one request, signed with the approver's unlocked key. */
export function signAuth({ id, key }, method, path, now = Date.now()) {
  const sig = crypto.sign(null, Buffer.from(canonical(authPayload({ approver: id, method, path, ts: now }))), key).toString('base64');
  return `Leeway-Approver ${id}:${now}:${sig}`;
}
/** The active approver a request authenticates as ({ok, approver} or {ok: false, error}). */
export function checkAuth(req, path, now = Date.now()) {
  const m = /^Leeway-Approver\s+([a-z0-9][a-z0-9_-]{0,31}):(\d{1,16}):([A-Za-z0-9+/]{86}==)$/.exec(String(req.headers?.authorization || ''));
  if (!m) return { ok: false, error: 'approver signature required (Authorization: Leeway-Approver <id>:<ts>:<sig>)' };
  const [, id, ts, sig] = m;
  if (Math.abs(now - Number(ts)) > AUTH_SKEW_MS) return { ok: false, error: 'the request signature is too old or too far ahead: check the clocks' };
  const ap = getApprover(id);
  if (!ap) return { ok: false, error: `${id} is not an active registered approver` };
  let good = false;
  try { good = crypto.verify(null, Buffer.from(canonical(authPayload({ approver: id, method: req.method, path, ts }))), ap.key, Buffer.from(sig, 'base64')); } catch { good = false; }
  return good ? { ok: true, approver: ap } : { ok: false, error: 'the request signature does not verify for this approver' };
}

const pendingApprovals = () => listApprovals().filter((a) => a.status === 'pending').map((a) => ({ ...a, ref: refOf(voteRef(a.id)) }));
const refOf = (r) => (r ? { subject: r.subject, id: r.id, hash: r.hash, useBy: r.useBy } : null);
const VOTE_SIG = /^[A-Za-z0-9+/]{86}==$/;

/**
 * Serves /team/*. Returns false when the path is not a team route. `send(res, code, obj)` and `body(req)` are the HTTP
 * transport's helpers (index.js). Outside team mode every team route is 404.
 */
export async function handleTeamHttp(req, res, url, { send, body }) {
  if (!url.pathname.startsWith('/team/') && url.pathname !== '/team') return false;
  if (!teamEnabled()) { send(res, 404, { error: 'team approvals are off on this server' }); return true; }
  const auth = checkAuth(req, url.pathname);
  if (!auth.ok) { send(res, 401, { error: auth.error }); return true; }
  const me = auth.approver;
  const path = url.pathname.replace(/\/+$/, '');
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
/** The default team server saved by `leeway-mcp team join --server`, or LEEWAY_TEAM_SERVER, or null. */
export function defaultTeamServer(e = process.env) {
  const env = String(e.LEEWAY_TEAM_SERVER ?? '').trim();
  if (env) return env;
  try { const d = JSON.parse(fs.readFileSync(teamClientFile, 'utf8')); return typeof d?.server === 'string' ? d.server : null; } catch { return null; }
}
/** Saves the default team server for this machine (never a key). */
export function saveTeamServer(server) {
  const why = serverUrlError(server);
  if (why) throw new Error(why);
  fs.mkdirSync(teamClientFile.replace(/[\\/][^\\/]+$/, ''), { recursive: true, mode: 0o700 });
  fs.writeFileSync(teamClientFile, JSON.stringify({ server: String(server).replace(/\/+$/, '') }, null, 2) + '\n', { mode: 0o600 });
  return teamClientFile;
}
async function call(server, signer, method, path, payload) {
  const why = serverUrlError(server);
  if (why) throw new Error(why);
  const base = String(server).replace(/\/+$/, '');
  const headers = { Authorization: signAuth(signer, method, path), Accept: 'application/json', ...(payload && { 'Content-Type': 'application/json' }) };
  const r = await fetch(`${base}${path}`, { method, headers, ...(payload && { body: JSON.stringify(payload) }), redirect: 'error', signal: AbortSignal.timeout(15_000) });
  const text = (await r.text()).slice(0, 1_000_000);
  let d = null;
  try { d = JSON.parse(text); } catch { /* below */ }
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
