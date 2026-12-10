// Distributed-team grants and budget sessions (preview, off by default): LEEWAY_TEAM_GRANTS=preview.
// Design and threat model: docs/design/team-grants.md.
//
// In team mode a grant or session needs the team's quorum. `grant --as alice,bob` collects every vote on one machine;
// this module lets the approvers vote from their own machines, like approvals and intent mandates:
//
//   propose   any active approver proposes a grant or session (CLI `grant propose` / `session propose`, or
//             POST /team/grants). The record is built and checked like `grant` / `session start` and fixed at once:
//             id, createdAt, expiresAt, every term. The proposal is written to the ledger (team_grant_proposed: the
//             payload hash, the expiry, the quorum it needs, the roster it was made under) before it is stored.
//   vote      each approver signs the existing vote format (team.js signVote) over {subject: grant|session, id, payload
//             hash, useBy: the grant's expiry, decision}: exactly the vote `grant --as` casts. Key-signed votes only.
//             Every vote goes to the ledger (approval_vote) before it is stored; refused votes are logged (vote_refused).
//             A proposal is pinned to the roster it was made under: after any roster change it is stale (denied).
//   create    when the quorum is met (the need recorded in the ledger, raised by today's rules), policy.js
//             storeTeamGrant stores the record with its votes; from then on it is an ordinary team grant, checked on
//             every match (it never overrides a deny, never covers tokenized-stock buys or token allowances).
//   withdraw  any ONE active approver withdraws a pending proposal (a signed deny that ends it, whatever
//             LEEWAY_QUORUM_DENY_VETO says): a flood of proposals is cleared without a quorum.
//   revoke    any ONE active approver revokes a grant or ends a session (it only takes permission away): a signed deny
//             in the same vote format, bound to the payload hash, its useBy the moment of revocation (any time in the
//             past, or up to two minutes ahead of this clock; a signature is accepted once), recorded in the ledger
//             (approval_vote, then grant_revoked / session_ended).
//
// Off (the default) nothing here is reachable: the CLI subcommands and /team/grants routes behave as before.
import fs from 'node:fs';
import path from 'node:path';
import { configErrors, normCounterparty } from './config.js';
import { normSessionMerchant, newTeamGrantRecord, teamGrantRef, teamGrantCtx, recordTeamGrantProposal, ledgerTeamGrantProposal, storeTeamGrant, teamGrantStored, teamGrantView, revokeTeamGrantStored, teamGrantProposalsFile, recordVote, ledgerVotes, recordEvent, onLedgerAppend, ledgerSnapshot } from './policy.js';
import { teamEnabled, getApprover, requirementFor, mergeNeeds, tally, castVote, verifyVote, progressText, needCount, rosterState, payloadHash, signVote, sigHash as sigHashOf, notApproverMessage, teamNeedsOwnerKey } from './team.js';
import { teamGrantPayload } from './grantpayload.js';

const env = process.env;
const LOCK_BUSY = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);
const HOUR_MS = 3600_000;
export const TEAM_GRANT_ID_RE = /^[GS][0-9A-F]{16}$/;
export const REVOKE_SKEW_MS = 2 * 60_000;
export const CLIENT_SKEW_MS = 5 * 60_000;
export const PROPOSALS_PER_HOUR = 5, MAX_PENDING = 10, MAX_PENDING_PER_PROPOSER = 3, DEFAULT_TTL_MIN = 24 * 60, MAX_TTL_MIN = 7 * 24 * 60;

/* ---------------- the flag (environment only) ---------------- */
const flag = (e = env) => String(e.LEEWAY_TEAM_GRANTS ?? '').trim().toLowerCase();
/** LEEWAY_TEAM_GRANTS=preview: proposals, remote votes and single-approver revocation are on. */
export const teamGrantsEnabled = (e = env) => flag(e) === 'preview';
if (!['', 'off', 'preview'].includes(flag())) configErrors.push(`LEEWAY_TEAM_GRANTS="${env.LEEWAY_TEAM_GRANTS}" is invalid: expected preview (distributed-team grants, a preview) or off`);
/** Throws unless the preview is on and a team roster is in force (anchored in the ledger, no errors). */
export function requireTeamGrants() {
  if (!teamGrantsEnabled()) throw new Error('distributed-team grants are off: set LEEWAY_TEAM_GRANTS=preview in the server environment (a preview)');
  if (!teamEnabled()) throw new Error('distributed-team grants need team approvals: configure the roster (LEEWAY_APPROVERS_FILE, docs/TEAM.md)');
  const r = rosterState();
  if (r.errors.length) throw new Error(`the roster has errors: ${r.errors[0]}`);
  if (!r.anchored || r.version == null) throw new Error('the roster is not anchored in the ledger yet: run `leeway-mcp team init` first');
  return r;
}
export const subjectOf = (id) => (String(id ?? '').toUpperCase().startsWith('S') ? 'session' : 'grant');

/* ---------------- notifications (teamnotify.js): proposed, created, withdrawn, denied, revoked ---------------- */
// Sent after the store lock is released, never awaited by the decision itself: a slow or failed channel changes nothing.
// teamnotify.js is loaded only when an event happens with the preview on (and sends only with a channel configured).
const notices = new Set();
function notice(n) {
  if (!n || !teamGrantsEnabled()) return;
  const p = import('./teamnotify.js').then((m) => m.notifyTeamGrantEvent(n), () => []).catch(() => []);
  notices.add(p);
  p.finally(() => notices.delete(p));
}
/** Resolves when every notification started so far has settled (tests; a CLI process waits for them anyway). */
export async function teamGrantNoticesSettled() { while (notices.size) await Promise.allSettled([...notices]); }
// the facts a notice carries, from a stored proposal and its view
const noticeOf = (event, p, v, extra = {}) => ({ event, subject: p.subject, id: p.id, record: p.record, proposedBy: p.proposedBy ?? null, rosterVersion: p.rosterVersion ?? null, quorum: v?.quorum ?? null, proposalExpiresAt: p.expiresAt ?? null, reason: p.reason ?? null, ...extra });

/* ---------------- store: proposals next to grants.json ---------------- */
const file = teamGrantProposalsFile;
const read = () => { try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(d.proposals) ? d.proposals.filter((x) => x && typeof x === 'object') : []; } catch { return []; } };
function write(all) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ proposals: all }, null, 2));
  fs.renameSync(tmp, file);
}
function locked(fn) {
  const lock = file + '.lock';
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (!LOCK_BUSY.has(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }); } catch { /* raced */ }
      if (i > 500) throw new Error(`team grant proposals are locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}
// the one stored proposal with this id; two sharing an id (a hand-edited file) are never acted on
function only(all, id) {
  const key = String(id ?? '').trim().toUpperCase();
  const hits = all.filter((x) => x.id === key);
  if (hits.length > 1) throw new Error(`proposal ${key} is ambiguous: ${hits.length} stored proposals share this id; check ${file}`);
  return hits[0] ?? null;
}

/* ---------------- views ---------------- */
// the quorum a proposal needs: what the ledger recorded when it was made, raised by today's rules (never lowered)
const needOf = (p, rec = ledgerTeamGrantProposal(p.id)) => mergeNeeds(rec?.need ?? [], requirementFor(teamGrantCtx(p.subject, p.record)));
const tallyOf = (p) => tally(teamGrantRef(p.subject, p.record), p.votes ?? [], needOf(p), { ledger: ledgerVotes(p.subject, p.id), keyOnly: true });
const statusOf = (p, now) => (p.status === 'pending' && !(now < Date.parse(p.expiresAt)) ? 'expired' : p.status);
function view(p, now = Date.now()) {
  const t = tallyOf(p);
  return { id: p.id, subject: p.subject, status: statusOf(p, now), record: p.record, ref: teamGrantRef(p.subject, p.record), proposed_by: p.proposedBy, proposed_at: p.proposedAt, expires_at: p.expiresAt, roster_version: p.rosterVersion ?? null, ...(p.reason && { reason: p.reason }),
    quorum: { required: needCount(t.need), rules: t.need, approved_by: t.approvers, denied_by: t.denials, progress: progressText(t) },
    ...(p.status === 'approved' && { [p.subject]: teamGrantView(p.subject, p.id, now) }) };
}
/** Proposals, newest first (pending ones and those decided in the last 24 hours). */
export function listTeamGrantProposals({ now = Date.now(), pendingOnly = false } = {}) {
  return read().filter((p) => (pendingOnly ? statusOf(p, now) === 'pending' : statusOf(p, now) === 'pending' || now - Date.parse(p.decidedAt ?? p.expiresAt) < 24 * HOUR_MS))
    .sort((a, b) => Date.parse(b.proposedAt) - Date.parse(a.proposedAt)).map((p) => view(p, now));
}
/**
 * One id as an approver sees it: the proposal (if any) and the stored grant or session (if any) with the reference a
 * revocation is bound to. null when neither exists.
 */
export function teamGrantInfo(id, now = Date.now()) {
  const key = String(id ?? '').trim().toUpperCase();
  if (!TEAM_GRANT_ID_RE.test(key)) return null;
  const subject = subjectOf(key);
  const p = only(read(), key);
  const stored = teamGrantStored(subject, key);
  if (!p && !stored) return null;
  const record = stored ? (({ quorum, proof, revokedAt, revokedBy, endedAt, endedBy, ...r }) => r)(stored) : null;
  return { id: key, subject, proposal: p ? view(p, now) : null, stored: stored ? { status: teamGrantView(subject, key, now)?.status ?? null, record, ref: teamGrantRef(subject, record) } : null };
}

/* ---------------- propose ---------------- */
/**
 * An active approver proposes a grant (`terms`: counterparty, maxUsdTotal, maxUsdPerTx?, hours, agent?) or a session
 * (merchants, budgetUsd, perPaymentUsd, hours, maxPayments?, template?, agent?). Rate-limited per proposer (5 an hour,
 * 3 pending at a time) and capped (10 pending in total). Returns the proposal view; the proposer then votes like
 * everyone else. `out` receives the team_grant_proposed ledger entry (for the receipt the team API signs). The team is
 * notified (teamnotify.js) once the proposal is stored.
 */
export function proposeTeamGrant(subject, terms, { proposer, by = null, ttlMin = null, now = Date.now(), out = null } = {}) {
  const roster = requireTeamGrants();
  if (subject !== 'grant' && subject !== 'session') throw new Error('a team grant is a grant or a session');
  const ap = getApprover(proposer);
  if (!ap) throw new Error(teamNeedsOwnerKey() ? notApproverMessage(proposer) : `${proposer} is not an active registered approver: only an approver proposes a team ${subject}`);
  const ttl = ttlMin == null || ttlMin === '' ? DEFAULT_TTL_MIN : Number(ttlMin);
  if (!(Number.isFinite(ttl) && ttl > 0 && ttl <= MAX_TTL_MIN)) throw new Error(`the proposal lifetime is 1 to ${MAX_TTL_MIN} minutes`);
  let stored = null;
  const v = locked(() => {
    const all = read();
    const recent = all.filter((p) => p.proposedBy === ap.id && now - Date.parse(p.proposedAt) < HOUR_MS).length;
    if (recent >= PROPOSALS_PER_HOUR) throw new Error(`${ap.id} proposed ${PROPOSALS_PER_HOUR} team grants in the last hour: wait before proposing another`);
    const mine = all.filter((p) => p.proposedBy === ap.id && statusOf(p, now) === 'pending').length;
    if (mine >= MAX_PENDING_PER_PROPOSER) throw new Error(`${ap.id} already has ${mine} team grant proposals pending: decide, withdraw or let them expire first`);
    const open = all.filter((p) => statusOf(p, now) === 'pending').length;
    if (open >= MAX_PENDING) throw new Error(`${open} team grant proposals are already pending: decide them or let them expire first`);
    const record = newTeamGrantRecord(subject, terms ?? {}, now);
    const ref = teamGrantRef(subject, record);
    const need = requirementFor(teamGrantCtx(subject, record));
    const p = { id: record.id, subject, record, hash: ref.hash, rosterVersion: roster.version, rosterHash: roster.hash, proposedBy: ap.id, proposedAt: new Date(now).toISOString(), expiresAt: new Date(Math.min(now + ttl * 60_000, Date.parse(record.expiresAt))).toISOString(), status: 'pending', votes: [] };
    const entry = recordTeamGrantProposal({ subject, id: p.id, hash: ref.hash, useBy: ref.useBy, need, rosterVersion: roster.version, rosterHash: roster.hash, by: by ?? `cli:${ap.id}`, agentId: record.agentId ?? null }, now);
    if (out) out.entry = entry;
    // proposals decided or expired more than 7 days ago are dropped from the file (their ledger entries stay)
    write([...all.filter((x) => now - Date.parse(x.decidedAt ?? x.expiresAt) < 7 * 24 * HOUR_MS), p]);
    stored = p;
    return view(p, now);
  });
  notice(noticeOf('proposed', stored, v));
  return v;
}

/* ---------------- vote ---------------- */
/**
 * One approver's decision on a pending proposal: `vote` (signed on the approver's machine: {approver, decision, via:
 * 'key', sig}) or `signer` (the approver's unlocked key, CLI on the server). Returns the proposal view; when the quorum
 * is met the grant or session is created, on a veto the proposal is denied. `withdraw`: a deny that ends the proposal
 * whatever LEEWAY_QUORUM_DENY_VETO says (any one active approver, also one who voted on it before). `out` receives the
 * ledger entries behind the answer, for the receipt the team API signs: `vote` (this approver's approval_vote entry; for
 * a withdrawal after an earlier identical deny, that entry) and `entry` (grant_created / session_started when this vote
 * met the quorum, else null). The team is notified (teamnotify.js) when the proposal is created, withdrawn or denied.
 */
export function voteTeamGrant(id, decision, { approver, vote = null, signer = null, by = null, now = Date.now(), withdraw = false, out = null } = {}) {
  requireTeamGrants();
  let ev = null;
  const viewOr = (p) => { try { return view(p, now); } catch { return null; } };
  try { return locked(() => {
    const all = read();
    const p = only(all, id);
    if (!p) throw new Error(`no team grant proposal ${id}`);
    const who = by ?? `cli:${approver}`;
    const refuse = (reason, message) => { recordEvent('vote_refused', { target: p.id, subject: p.subject, by: who, ...(approver && { approver: String(approver) }), reason, agentId: p.record?.agentId ?? null }, now); throw new Error(message); };
    const deny = (reason, message) => { Object.assign(p, { status: 'denied', reason, decidedAt: new Date(now).toISOString(), decidedBy: who }); write(all); ev = noticeOf('denied', p, viewOr(p), { actor: String(approver ?? who) }); refuse(reason, message); };
    if (p.status !== 'pending') refuse(`proposal already ${p.status}`, `proposal ${p.id} is already ${p.status}`);
    if (!(now < Date.parse(p.expiresAt))) { Object.assign(p, { status: 'expired', decidedAt: new Date(now).toISOString() }); write(all); refuse('proposal expired', `proposal ${p.id} expired at ${p.expiresAt}: propose it again`); }
    // the stored record must still be the one proposed: its payload hash is the one the ledger recorded
    const rec = ledgerTeamGrantProposal(p.id);
    let hash = null;
    try { hash = payloadHash(teamGrantPayload(p.subject, p.record)); } catch { /* below */ }
    if (!rec || rec.subject !== p.subject || !hash || hash !== p.hash || hash !== rec.bound || rec.useBy !== p.record.expiresAt || p.record.id !== p.id) deny('proposal changed', `proposal ${p.id} was changed after it was proposed (it no longer matches the ledger): it is denied, propose it again`);
    const ap = getApprover(approver);
    if (!ap) refuse('not an active approver', notApproverMessage(approver));
    // pinned to the roster it was made under: votes never carry over to another roster
    if (rosterState().hash !== rec.rosterHash) deny('roster changed', `the roster changed since proposal ${p.id} was made: it is denied as stale, propose it again`);
    if (decision !== 'approve' && decision !== 'deny') throw new Error('decision must be approve or deny');
    if (withdraw && decision !== 'deny') throw new Error('a withdrawal is a deny');
    const ref = teamGrantRef(p.subject, p.record);
    let cast;
    if (vote) {
      if (vote.via !== 'key' || vote.approver !== ap.id || vote.decision !== decision || !verifyVote(ref, vote)) refuse('bad signature', `the signed vote does not verify for approver ${ap.id} on proposal ${p.id}`);
      cast = { approver: ap.id, decision, via: 'key', sig: vote.sig, at: new Date(now).toISOString() };
    } else if (signer && typeof signer === 'object' && signer.asymmetricKeyType === 'ed25519') {
      cast = castVote({ ...ref, decision, approver: ap.id, signer, now });
    } else throw new Error(`team grants are voted with the approver's own key (\`--as ${ap.id}\`, or a vote signed on their machine): no Telegram button, link or owner key votes on one`);
    const prior = [...(p.votes ?? []).filter((v) => v?.approver === ap.id), ...ledgerVotes(p.subject, p.id).filter((v) => v.approver === ap.id)];
    const sameDeny = (v) => v?.decision === 'deny' && (v?.sig === cast.sig || v?.sigHash === sigHashOf(cast.sig));
    if (withdraw) {
      // the approver's own deny is recorded once (a withdrawal after an earlier deny reuses it), then the proposal ends
      let entry = null;
      if (!prior.some(sameDeny)) { entry = recordVote({ subject: p.subject, id: p.id, hash: ref.hash, useBy: ref.useBy, vote: cast, agentId: p.record.agentId ?? null }, now); p.votes = [...(p.votes ?? []), cast]; }
      else if (out) entry = ledgerSnapshot().entries.find((e) => e.kind === 'approval_vote' && e.subject === p.subject && e.target === p.id && e.sigHash === sigHashOf(cast.sig)) ?? null;
      if (out) Object.assign(out, { vote: entry, entry: null });
      Object.assign(p, { status: 'denied', reason: `withdrawn by ${ap.id}`, decidedAt: new Date(now).toISOString(), decidedBy: who });
      write(all);
      const v = view(p, now);
      ev = noticeOf('withdrawn', p, v, { actor: ap.id });
      return v;
    }
    if (prior.length) refuse(vote && prior.some((v) => v?.sig === vote.sig || v?.sigHash === sigHashOf(vote.sig)) ? 'replayed vote' : 'already voted', `approver ${ap.id} has already voted on proposal ${p.id}: each approver counts once`);
    const voteEntry = recordVote({ subject: p.subject, id: p.id, hash: ref.hash, useBy: ref.useBy, vote: cast, agentId: p.record.agentId ?? null }, now);
    if (out) Object.assign(out, { vote: voteEntry, entry: null });
    p.votes = [...(p.votes ?? []), cast];
    const t = tallyOf(p);
    if (t.denied) Object.assign(p, { status: 'denied', reason: `denied by ${t.denials.join(', ')}`, decidedAt: new Date(now).toISOString(), decidedBy: who });
    else if (t.met) {
      // the creation entry this vote causes (grant_created / session_started), for the receipt
      const created = [];
      const stop = onLedgerAppend((e) => { if ((e.kind === 'grant_created' && e.grant === p.id) || (e.kind === 'session_started' && e.session === p.id)) created.push(e); });
      try {
        storeTeamGrant(p.subject, p.record, p.votes, now);
        Object.assign(p, { status: 'approved', decidedAt: new Date(now).toISOString(), decidedBy: `quorum:${t.approvers.join(',')}` });
        if (out) out.entry = created[0] ?? null;
      } catch (e) {
        Object.assign(p, { status: 'denied', reason: e.message.slice(0, 200), decidedAt: new Date(now).toISOString(), decidedBy: who });
        write(all);
        ev = noticeOf('denied', p, viewOr(p), { actor: ap.id });
        throw new Error(`proposal ${p.id} met its quorum but was not created: ${e.message}`);
      } finally { stop(); }
    }
    write(all);
    const v = view(p, now);
    if (p.status === 'approved') ev = noticeOf('approved', p, v, { actor: ap.id });
    else if (p.status === 'denied') ev = noticeOf('denied', p, v, { actor: ap.id });
    return v;
  }); } finally { notice(ev); }
}

/* ---------------- revoke ---------------- */
/**
 * Any one active approver revokes a stored grant or ends a session. `vote`: {approver, sig, at} signed on the
 * approver's machine over the vote format with decision deny and useBy = `at` (within two minutes of this clock), or
 * `signer` (CLI on the server). Returns the grant or session view; `out` receives the ledger entries written (vote,
 * entry), for the receipt the team API signs. The team is notified (teamnotify.js).
 */
export function revokeTeamGrant(id, { approver, vote = null, signer = null, by = null, now = Date.now(), out = null } = {}) {
  requireTeamGrants();
  const key = String(id ?? '').trim().toUpperCase();
  if (!TEAM_GRANT_ID_RE.test(key)) throw new Error(`not a grant or session id: ${id}`);
  const subject = subjectOf(key);
  const stored = teamGrantStored(subject, key);
  if (!stored) throw new Error(`no ${subject} with id ${key}`);
  const who = by ?? `cli:${approver}`;
  const refuse = (reason, message) => { recordEvent('vote_refused', { target: key, subject, by: who, ...(approver && { approver: String(approver) }), reason, agentId: stored.agentId ?? null }, now); throw new Error(message); };
  const ap = getApprover(approver);
  if (!ap) refuse('not an active approver', notApproverMessage(approver));
  const st = teamGrantView(subject, key, now)?.status;
  if (st === 'revoked' || st === 'ended') refuse(`already ${st}`, `${subject} ${key} is already ${st}`);
  const { quorum, proof, revokedAt, revokedBy, endedAt, endedBy, ...record } = stored;
  const base = teamGrantRef(subject, record);
  let cast;
  if (vote) {
    const at = Date.parse(vote.at);
    // any time in the past (the signature is accepted once: sigHash below), at most two minutes ahead of this clock
    if (!Number.isFinite(at) || at - now > REVOKE_SKEW_MS) refuse('revocation from the future', 'the revocation is signed more than two minutes ahead of the server clock: check the clocks and sign it again');
    const ref = { ...base, useBy: new Date(at).toISOString() };
    const v = { approver: ap.id, decision: 'deny', via: 'key', sig: vote.sig };
    if (vote.approver !== ap.id || !verifyVote(ref, v)) refuse('bad signature', `the signed revocation does not verify for approver ${ap.id} on ${subject} ${key}`);
    if (ledgerVotes(subject, key).some((e) => e.sigHash === sigHashOf(vote.sig))) refuse('replayed vote', `this signed revocation was already used on ${subject} ${key}`);
    cast = { ...v, at: new Date(now).toISOString(), useBy: ref.useBy };
  } else if (signer && typeof signer === 'object' && signer.asymmetricKeyType === 'ed25519') {
    const useBy = new Date(now).toISOString();
    cast = { ...castVote({ ...base, useBy, decision: 'deny', approver: ap.id, signer, now }), useBy };
  } else throw new Error(`revoking a team ${subject} needs the approver's own key (\`--as ${ap.id}\`, or a revocation signed on their machine)`);
  const voteEntry = recordVote({ subject, id: key, hash: base.hash, useBy: cast.useBy, vote: cast, agentId: stored.agentId ?? null }, now);
  const sink = {};
  const v = revokeTeamGrantStored(subject, key, `team:${ap.id}`, now, sink);
  if (out) Object.assign(out, { vote: voteEntry, entry: sink.entry ?? null });
  let p = null;
  try { p = only(read(), key); } catch { /* ambiguous proposals file: the notice goes without the proposer */ }
  notice({ event: 'revoked', subject, id: key, record, proposedBy: p?.proposedBy ?? null, rosterVersion: p?.rosterVersion ?? null, actor: ap.id, spentUsd: v?.spentUsd ?? null, maxUsdTotal: v?.maxUsdTotal ?? record.maxUsdTotal ?? null, createdWith: (Array.isArray(quorum) ? quorum : []).map((x) => x?.approver).filter(Boolean) });
  return v;
}

/* ---------------- client side: what an approver's CLI checks before signing ---------------- */
// the record's duration: what the approvers read as "for N hours"
const durationMs = (r) => Date.parse(r.expiresAt) - Date.parse(r.createdAt);
/**
 * Before signing: the reference the server sent must be the hash of the record it shows (recomputed here), for this id
 * and subject, its use-by the record's expiry; and the window must make sense on this machine's clock (not over, not
 * ending later than its duration from now plus five minutes: a server clock set ahead cannot stretch a grant).
 * Returns null when the vote may be signed, or why not.
 */
export function refProblem(subject, id, record, ref, localNow = Date.now()) {
  if (!record || !ref || typeof record !== 'object') return 'the server sent no record or no vote reference';
  if (subject !== 'grant' && subject !== 'session') return `unknown subject ${subject}`;
  if (ref.subject !== subject || ref.id !== id || record.id !== id) return 'the vote reference is for another grant or session';
  let h = null;
  try { h = payloadHash(teamGrantPayload(subject, record)); } catch { /* below */ }
  if (!h || h !== ref.hash) return 'the hash the server asks you to sign is not the hash of the terms it shows: refusing to sign';
  if (ref.useBy !== record.expiresAt) return 'the use-by time is not the expiry of the terms shown';
  const d = durationMs(record), end = Date.parse(record.expiresAt);
  if (!(d > 0)) return 'the window shown is not valid';
  if (!(localNow < end)) return `this ${subject} is already over by this machine's clock (${record.expiresAt})`;
  if (end - localNow > d + CLIENT_SKEW_MS) return `the window ends ${Math.round((end - localNow - d) / 60_000)} min later than its duration from now (check the server's and this machine's clocks)`;
  return null;
}
/**
 * The terms as the server will store them: the counterparty (grant) and the merchants (session) in canonical form, the
 * same normalisation as the record (normCounterparty, normSessionMerchant: punycode, no default port). Throws on a
 * merchant that is not valid, before anything is posted.
 */
export function normalizedTerms(subject, terms = {}) {
  if (subject === 'grant') return { ...terms, counterparty: normCounterparty(terms.counterparty) };
  if (subject === 'session') return { ...terms, merchants: (terms.merchants ?? []).map((m) => normSessionMerchant(m)) };
  throw new Error('a team grant is a grant or a session');
}
const normOr = (fn, v) => { try { return fn(v); } catch { return String(v ?? '').trim().toLowerCase(); } };
/**
 * The proposer's check: the stored record is what was asked for (no wider amount, other counterparty, agent or window),
 * both sides compared after the record's own normalisation.
 */
export function termsProblem(subject, asked, record, localNow = Date.now()) {
  const num = (v) => (v == null || v === '' ? null : Number(Number(v).toFixed(6)));
  const bad = [];
  const hours = durationMs(record) / HOUR_MS;
  if (Math.abs(hours - Number(asked.hours)) > 1e-6) bad.push(`duration ${hours}h, asked ${asked.hours}h`);
  if (Math.abs(Date.parse(record.createdAt) - localNow) > CLIENT_SKEW_MS) bad.push('the window does not start now');
  if ((record.agentId ?? null) !== (asked.agent ? String(asked.agent) : null)) bad.push(`agent ${record.agentId ?? 'none'}, asked ${asked.agent ?? 'none'}`);
  if (subject === 'grant') {
    if (String(record.counterparty) !== normOr(normCounterparty, asked.counterparty)) bad.push(`counterparty ${record.counterparty}, asked ${asked.counterparty}`);
    if (num(record.maxUsdTotal) !== num(asked.maxUsdTotal)) bad.push(`amount $${record.maxUsdTotal}, asked $${asked.maxUsdTotal}`);
    if (num(record.maxUsdPerTx) !== num(asked.maxUsdPerTx)) bad.push(`per-transaction cap ${record.maxUsdPerTx ?? 'none'}, asked ${asked.maxUsdPerTx ?? 'none'}`);
  } else {
    const want = [...new Set((asked.merchants ?? []).map((m) => normOr(normSessionMerchant, m)))].sort().join(',');
    if ([...record.merchants].sort().join(',') !== want) bad.push(`merchants ${record.merchants.join(', ')}, asked ${want}`);
    if (num(record.maxUsdTotal) !== num(asked.budgetUsd)) bad.push(`budget $${record.maxUsdTotal}, asked $${asked.budgetUsd}`);
    if (num(record.maxUsdPerPayment) !== num(asked.perPaymentUsd)) bad.push(`per-payment cap $${record.maxUsdPerPayment}, asked $${asked.perPaymentUsd}`);
    if (num(record.maxPayments) !== num(asked.maxPayments)) bad.push(`max payments ${record.maxPayments ?? 'none'}, asked ${asked.maxPayments ?? 'none'}`);
  }
  return bad.length ? `the server stored other terms than you proposed: ${bad.join('; ')}` : null;
}
/** The approver's signed vote over a checked reference (throws with refProblem's reason). */
export function signTeamGrantVote(key, approver, subject, id, record, ref, decision, localNow = Date.now()) {
  const why = refProblem(subject, id, record, ref, localNow);
  if (why) throw new Error(why);
  return { approver, decision, via: 'key', sig: signVote(key, { subject, id, hash: ref.hash, useBy: ref.useBy, decision, approver }) };
}
/** The approver's signed revocation of a stored grant or session (deny, useBy = now): {approver, sig, at}. */
export function signTeamGrantRevocation(key, approver, subject, id, record, ref, localNow = Date.now()) {
  if (!record || !ref || ref.subject !== subject || ref.id !== id || record.id !== id) throw new Error('the server sent no reference for this grant or session');
  const h = payloadHash(teamGrantPayload(subject, record));
  if (h !== ref.hash) throw new Error('the hash the server asks you to sign is not the hash of the terms it shows: refusing to sign');
  const at = new Date(localNow).toISOString();
  return { approver, sig: signVote(key, { subject, id, hash: h, useBy: at, decision: 'deny', approver }), at };
}
