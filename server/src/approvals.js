// Human-in-the-loop approvals. When the policy says "needs_approval", the action is parked here
// and the owner decides from Telegram, a decision link (Slack, Discord, email: decisions.js), the CLI or the admin
// HTTP endpoint. The agent itself has no tool that can approve anything.
//
// An approval is bound to a hash of the exact action parameters and can be used once, so an
// approved $5 payment cannot be swapped for a $500 one, or replayed. A pending request expires after
// LEEWAY_APPROVAL_TTL_MIN; an approved one must be used within LEEWAY_APPROVAL_USE_MIN (15, at most 60) of
// the decision. Single use is recorded in the hash-chained ledger before anything is signed (policy.js
// markApprovalUsed), so restoring the "used" flag in approvals.json, or starting a new process, does not
// make an approval usable again.
//
// With an owner key (see owner.js), an approval counts only if its decision carries the owner's
// signature or the server's Telegram attestation, checked again when it is used: approving by editing
// approvals.json, or by running the CLI without the passphrase, has no effect.
//
// Team mode (team.js, LEEWAY_APPROVERS / LEEWAY_APPROVERS_FILE): the request records the quorum it needs (LEEWAY_QUORUM,
// written to the ledger as approval_quorum when it is created) and collects one signed vote per approver. It becomes
// approved, and usable, only when M distinct approvers have approved it; one deny denies it (deny veto, on by default).
// Every vote is signed over (id, paramsHash, useBy), written to the ledger (approval_vote) before it is stored, and
// verified again when the approval is used. useBy is fixed when the request is created (its expiry plus
// LEEWAY_APPROVAL_USE_MIN), so every approver signs the same window. A decision link (Slack, Discord, email) is never a
// vote: with any team setting present (LEEWAY_APPROVERS, LEEWAY_APPROVERS_FILE, LEEWAY_QUORUM) it can only deny.
// A vote may arrive pre-signed (`vote`: an approver signed it on their own machine and sent it over HTTPS, teamhttp.js);
// it is checked against the roster like a stored one. A vote on an expired or decided request, a repeated vote, a vote
// from an unknown approver or with a bad signature is refused and written to the ledger (vote_refused). Roster changes
// (team.js) are requests of kind `roster`: key-signed votes only, applied under this lock when their quorum is met.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ownerKeyConfigured, ownerProofRequired, proofFor, verifyProof, ownerPublicKeyB64, attestTelegram, OWNER_KEY_HINT, ownerKeyFileWaiting, RESTART_FOR_OWNER_KEY } from './owner.js';
import { probationApprovalProblem, probationApprovalValue, probationBinds, onProbation, PROBATION_WHY, PROBATION_HOW } from './probation.js';
import { numEnv } from './config.js';
import { markApprovalUsed, approvalUsedInLedger, recordApprovalDecision, ledgerDecisionsOf, recordVote, ledgerVotes, recordQuorumNeed, ledgerQuorumNeed, recordEvent, agentReason, sessionsForHost, withLock, probationClaim, releaseClaim, ledgerApprovalRequest, markApprovalVoided, ledgerApprovalVoid, APPROVAL_VOIDED_TEXT, ledgerApprovalState, ledgerPaidMcpRequests, paidMcpRecord, PINS_MOVED } from './policy.js';
import { verifyPasskeyProof, notePasskeyUse, assertionFields } from './passkeys.js';
import { verifyConsoleProof } from './ownerconsole/proof.js';
import { teamEnabled, requirementFor, mergeNeeds, tally, castVote, verifyVote, getApprover, progressText, needCount, repeatVoteRefusal, linkCanApprove, LINK_DECIDER, applyRosterChange, rosterRequirement, teamNeedsOwnerKey, TEAM_NO_KEY_HINT, notApproverMessage } from './team.js';
import { withFileLock } from './lockfile.js';
/** Why a decision link cannot approve in team mode (decisions.js shows the same text). */
export const LINK_TEAM_REFUSAL = 'team approvals are on: a decision link from Slack, Discord or email can only deny. Approve with your own key (`leeway-mcp approve <id> --as <approver>` in a terminal) or your own button in the Telegram group';

const env = process.env;
const file = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
const noKeyHint = `${OWNER_KEY_HINT[0].toUpperCase()}${OWNER_KEY_HINT.slice(1)}.`;
export const approvalsFile = file;
// Validated (config.js). An invalid value refuses to start the server; any code that still imports this
// module gets 0, so no approval could be created or used. The use window no longer inherits the TTL.
const TTL_MIN = numEnv('LEEWAY_APPROVAL_TTL_MIN', 15, { min: 0, max: 1440, minExclusive: true, failClosed: 0 });
const USE_MIN = numEnv('LEEWAY_APPROVAL_USE_MIN', 15, { min: 0, max: 60, minExclusive: true, failClosed: 0 });
// a roster change waits for approvers on several machines: a day by default (`team ... --ttl <min>`, at most 7 days)
const ROSTER_TTL_MIN = 1440;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// approvals.json as it is on disk. A missing file is an empty store; a file that is empty or not a store (a write of an
// older version caught half way, or an edit) is read again a few times and then refused: the read-modify-writes below
// never write back a store they could not read, which would drop every approval in it (red team AH-1.5 round 2)
const READ_TRIES = 20;
const read = () => {
  for (let i = 0; ; i++) {
    let text = null;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { items: [] }; if (i >= READ_TRIES) throw e; }
    if (text != null) {
      try { const db = JSON.parse(text); if (db && typeof db === 'object' && Array.isArray(db.items)) return reconcile(db, ledgerNow()); } catch { /* below */ }
      if (i >= READ_TRIES) throw new Error(`the approvals store ${file} is empty or cannot be read: nothing was changed (restore it from a backup, or move it aside to start empty)`);
    }
    sleep(10);
  }
};
// A pending request whose decision the ledger already holds: its approvals.json write failed after the ledger entry
// (Windows: another program had the file open; round 3, R3-1). It is completed from the ledger's first approval_decided
// of that id, in memory here and on disk by the next write under the lock: a deny always (it only takes permission away);
// an approve only with the same parameters hash and an owner signature or Telegram attestation, over this request and the
// use-by time the entry records, that verifies now. Anything else stays pending (and an approve stays refused there: F4).
// A passkey approval is not completed: the ledger does not hold the assertion that is checked at use.
// the verdict of each ledger entry's proof, kept by its seq with the entry hash and the key it was checked with (the owner
// public key, or a fingerprint of the Telegram attestation key): each is verified once, not on every read (round 4, R4-1).
// Bounded by the ledger; a changed entry or key is verified again
const proofVerdicts = new Map();
const keyIdOf = (via) => (via === 'owner' ? ownerPublicKeyB64() : via === 'telegram' ? attestTelegram({ t: 'leeway-attestation-key-id' }) : null);
function proofVerdict(a, d, keys) {
  if (!(d.proof.via in keys)) keys[d.proof.via] = keyIdOf(d.proof.via); // once per read, not per request
  const key = keys[d.proof.via];
  if (!key) return false;
  const k = `${d.hash}\0${d.proof.via}\0${key}`, hit = proofVerdicts.get(d.seq);
  if (hit && hit.k === k) return hit.v;
  const v = verifyProof(decisionPayload(a.id, a.paramsHash, d.useBy), d.proof);
  proofVerdicts.set(d.seq, { k, v });
  return v;
}
// the `by` and time of a decision taken from the ledger, cleaned as recordApprovalDecision writes them (round 4, R4-2)
const byText = (v) => (typeof v === 'string' && v ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 64) : 'owner');
// An approval the ledger records as used (its approval_used entry, the single-use record) while approvals.json still says
// `used: false`: the store write of that use failed, and the use went ahead (consume, hands-on review 1.5.0 P2-1). It is
// completed from the ledger here, in memory and on disk by the next write under the lock, like a decision below: marked
// used, with the time the ledger records, so it reads as used and never as expired once its use-by passes (N3). An
// approved request already turned to expired by such a write is the same request: the ledger shows it was used in time.
function healUsed(db, led) {
  for (const a of db.items) {
    if (!a || typeof a.id !== 'string' || a.used === true) continue;
    if (a.status !== 'approved' && !(a.status === 'expired' && a.decidedBy != null)) continue;
    if (!led.ok) return; // a ledger that cannot be read: left as it is
    const use = led.use(a.id);
    if (!use) continue;
    a.status = 'approved';
    a.used = true;
    if (!a.usedAt && Number.isFinite(use.at)) a.usedAt = new Date(use.at).toISOString();
  }
}
// A void as the views show it: from the ledger's approval_voided entry (its reason cleaned and cut to 40 characters
// there), never from text in approvals.json (red team RT-F3-6)
const voidView = (v) => ({ at: Number.isFinite(v?.at) ? new Date(v.at).toISOString() : null, reason: String(v?.reason || 'stale pins').slice(0, 40) });
// the ledger's void of approval `id`, or null (a ledger that cannot be read: null, and markApprovalUsed refuses the use)
const ledgerVoidOf = (id) => { try { return ledgerApprovalVoid(String(id)); } catch { return null; } };
// One read of the ledger's approval records per read() of the store (red team RT-F3 round 2, N2): healUsed, healVoided,
// pub() and unusable() look up uses and voids in it instead of a sync() each. It is read on first use only (a store with
// nothing to complete and nothing shown reads no ledger, as before), and `ok` is false when the ledger cannot be read (the
// records are then left as they are, and a use stays refused: markApprovalUsed). It is attached to the store read (`led`,
// not enumerable, never written) and is current for that read only.
const ledgerNow = () => {
  let st, done = false;
  const get = () => { if (!done) { done = true; try { st = ledgerApprovalState(); } catch { st = null; } } return st; };
  return Object.freeze({ get ok() { return get() !== null; }, use: (id) => get()?.use(id) ?? null, used: (id) => Boolean(get()?.used(id)), void: (id) => get()?.void(id) ?? null, voided: () => get()?.voided ?? null });
};
const ledOf = (db) => (db && Object.prototype.hasOwnProperty.call(db, 'led') ? db.led : undefined);
// the ledger's use / void of `id`: from the read's snapshot when there is one, else a lookup of its own
const usedIn = (led, id) => (led === undefined ? approvalUsedInLedger(id) : led.used(String(id)));
const voidIn = (led, id) => (led === undefined ? ledgerVoidOf(id) : led.void(String(id)));
// An approval the ledger records as settled unused (approval_voided, 1.11: refused for other pins than it was asked
// against) while approvals.json still says approved and unused: the store write after the ledger entry failed, or the
// store was rolled back. Completed from the ledger like a use (healUsed): expired, with the void, so it reads as settled
// and is never used (markApprovalUsed refuses it too, in any process).
// It runs last in reconcile(), after a pending decision is completed from the ledger (a store rolled back to its copy from
// before the decision), and for any kind (the kind is not signed): red team RT-F3-2. The void shown is the ledger's (its
// time and reason, cut), never what approvals.json says: a `voided` there that the ledger does not hold is dropped (the
// ledger entry always comes first: voidApproval), RT-F3-6. The ledger is not read at all when no approved, unused or
// voided record is stored, and a ledger that cannot be read leaves the records as they are (fail closed: unusable()).
// 1.12: a pending request too (voidMovedPins settles open requests whose pins a payment moved, decided or not)
function healVoided(db, led) {
  const open = db.items.filter((a) => a && typeof a.id === 'string' && (((a.status === 'approved' || a.status === 'pending') && a.used !== true) || a.voided));
  if (!open.length || !led.ok) return;
  const voided = led.voided();
  for (const a of open) {
    const v = voided.get(a.id);
    if (!v) { delete a.voided; continue; }
    if ((a.status === 'approved' || a.status === 'pending') && a.used !== true) a.status = 'expired';
    a.voided = voidView(v);
  }
}
function reconcile(db, led) {
  Object.defineProperty(db, 'led', { value: led, enumerable: false, configurable: true });
  healUsed(db, led);
  reconcileDecisions(db);
  healVoided(db, led);
  return db;
}
function reconcileDecisions(db) {
  // team requests are left out: their status is derived from the votes in the ledger already (teamDecide, teamTally)
  const pending = db.items.filter((a) => a && a.status === 'pending' && typeof a.id === 'string' && !a.team && a.kind !== 'roster');
  if (!pending.length) return db;
  let led;
  try { led = ledgerDecisionsOf(pending.map((a) => a.id)); } catch { return db; }
  if (!led.size) return db;
  const done = new Set(), keys = {};
  for (const a of pending) {
    const d = led.get(a.id);
    if (!d) continue;
    const when = { decidedBy: byText(d.by), ...(typeof d.at === 'string' && Number.isFinite(Date.parse(d.at)) && { decidedAt: new Date(Date.parse(d.at)).toISOString() }) };
    if (d.decision === 'deny') { Object.assign(a, { status: 'denied' }, when); done.add(a.id); continue; }
    if (d.decision !== 'approve' || d.paramsHash !== a.paramsHash || typeof d.useBy !== 'string' || !d.proof || (d.proof.via !== 'owner' && d.proof.via !== 'telegram')) continue;
    if (!Number.isSafeInteger(d.seq) || typeof d.hash !== 'string' || !proofVerdict(a, d, keys)) continue;
    Object.assign(a, { status: 'approved', useBy: d.useBy, proof: { via: d.proof.via, sig: d.proof.sig } }, when);
    done.add(a.id);
  }
  if (done.size) Object.defineProperty(db, 'reconciled', { value: done, enumerable: false });
  return db;
}
// written whole to a private temporary file and renamed over approvals.json, so a reader sees the old store or the new one,
// never a partial or empty file, and a crash mid-write leaves the old store
// Windows refuses the rename while another program holds approvals.json open without delete sharing (a backup tool, a
// scanner, an editor): retried for up to RENAME_WAIT_MS, then a plain error that names the file and the likely cause
// (round 3, R3-1). Temporary files a crash left behind are removed by a later write once they are TMP_MAX_AGE_MS old.
const RENAME_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);
export const RENAME_WAIT_MS = 2000;
const TMP_MAX_AGE_MS = 5 * 60_000;
const TMP_RE = /^\.\d+\.[0-9a-f]{8}\.tmp$/;
function sweepTmp(now = Date.now()) {
  const dir = path.dirname(file), base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.startsWith(`${base}.`) || !TMP_RE.test(n.slice(base.length))) continue;
    try { const p = path.join(dir, n); if (now - fs.statSync(p).mtimeMs > TMP_MAX_AGE_MS) fs.rmSync(p, { force: true }); } catch { /* gone, or in use */ }
  }
}
// a rename onto a read-only file fails with EPERM like one onto a file another program holds open: tell them apart
const readOnly = (f) => { try { fs.accessSync(f, fs.constants.W_OK); return false; } catch (e) { return e.code === 'EPERM' || e.code === 'EACCES'; } };
// approvals.json keeps what is live and the recent history: on every write, a request that is finished (denied, expired,
// or approved and used) is dropped once it has been finished for PRUNE_AFTER_MS, and beyond KEEP_FINISHED finished
// requests the oldest go first (hands-on review F3: the store was trimmed only when a request was created, and only of
// requests older than 7 days, so a busy week grew it to thousands of entries that every reader parses). The ledger stays
// the record of every request and decision (approval_requested, approval_decided, approval_used); a pruned id reads as
// unknown, which refuses it like an expired one. Pending and usable requests are never dropped.
export const PRUNE_AFTER_MS = 7 * 86_400_000;
export const KEEP_FINISHED = 2000;
const finishedAt = (a) => {
  const r = refresh({ ...a });
  if (!(r.status === 'denied' || r.status === 'expired' || (r.status === 'approved' && r.used))) return null;
  const ts = [a.decidedAt, a.usedAt, a.expiresAt, a.useBy, a.createdAt].map((x) => Date.parse(x)).filter(Number.isFinite);
  return ts.length ? Math.max(...ts) : 0;
};
function prune(db, now = Date.now()) {
  if (!Array.isArray(db?.items)) return;
  const done = [];
  db.items.forEach((a, i) => { if (!a || typeof a !== 'object') return; const t = finishedAt(a); if (t != null) done.push({ i, t }); });
  const drop = new Set(done.filter((x) => now - x.t > PRUNE_AFTER_MS).map((x) => x.i));
  const left = done.filter((x) => !drop.has(x.i)).sort((x, y) => x.t - y.t || x.i - y.i);
  for (const x of left.slice(0, Math.max(0, left.length - KEEP_FINISHED))) drop.add(x.i);
  if (drop.size) db.items = db.items.filter((_, i) => !drop.has(i));
}
const write = (db) => {
  prune(db);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  sweepTmp();
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
    const until = Date.now() + RENAME_WAIT_MS;
    for (;;) {
      try { fs.renameSync(tmp, file); break; } catch (e) {
        if (!RENAME_RETRY.has(e.code)) throw e;
        if (Date.now() >= until) throw Object.assign(new Error(`${file} could not be written (${e.code}): ${readOnly(file) ? 'the file is read-only (clear its read-only attribute or fix its permissions)' : 'another program keeps it open (a backup tool, a virus scanner or an editor?)'}`), { code: 'EAPPROVALSWRITE', cause: e });
        sleep(25);
      }
    }
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* not created */ } throw e; }
};

// Cross-process lock around every read-modify-write, so two processes (stdio + HTTP) cannot both use one approval: the
// shared lock file of lockfile.js (owner, token and heartbeat; red team AH-1.5 round 2). A waiter breaks it only when its
// holder is gone or its heartbeat is older than LOCK.staleMs, never because it is held long: a holder waiting for the
// ledger lock (at most LOCK.waitMs, below LOCK.staleMs, refreshing its heartbeat meanwhile) keeps it. Lock order: the
// approvals lock is taken first, then the ledger, grant or session lock inside it, never the other way round; the
// passkeys.json lock is not taken under it (passkeys.js notePasskeyUse runs after it: re-check NF-2).
const locked = (fn) => withFileLock(fn, `${file}.lock`);

const stable = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  : JSON.stringify(typeof v === 'bigint' ? v.toString() : v));
export const hashParams = (params) => crypto.createHash('sha256').update(stable(params)).digest('hex');

// !(now <= deadline): a missing or unparseable time counts as past, never as "no deadline"
const past = (iso, now = Date.now()) => !(now <= Date.parse(iso));
const refresh = (a) => {
  if (a.status === 'pending' && past(a.expiresAt)) a.status = 'expired';
  if (a.status === 'approved' && !a.used && past(a.useBy ?? a.expiresAt)) a.status = 'expired';
  return a;
};
// team mode: the votes and what is still missing, as the owner views and the Telegram note show them
const quorumOf = (a) => {
  if (!a.team) return null;
  const t = teamTally(a);
  return { required: needCount(t.need), rules: t.need, approved_by: t.approvers, denied_by: t.denials, met: t.met, progress: progressText(t) };
};
// an approved, unused request the server would refuse to use (RT-AQ-6): the label and the reason approval_status shows
const notUsable = (a, usedInLedger) => {
  if (a.status !== 'approved' || a.used || usedInLedger || a.kind === 'roster') return null;
  const why = proofProblem(a, a.paramsHash);
  if (!why) return null;
  // 1.9.0 probation: approved, signed, but beyond what an approval counts for while the owner key is on probation
  const label = why.includes(PROBATION_WHY) ? 'approved (owner key on probation: not usable)'
    : teamEnabled() ? (teamNeedsOwnerKey() ? 'approved (unsigned: not usable without an owner key)' : 'approved (quorum not met: not usable)')
    : ownerKeyConfigured() ? 'approved (unsigned: no valid owner signature, not usable)'
    : 'approved (unsigned: not usable without an owner key)';
  return { label, why };
};
// an approved, unused request the ledger records as settled unused reads expired with the ledger's void, also when it
// reaches here without read() (healVoided) having completed it (red team RT-F3-2); any other record shows the void
// healVoided took from the ledger
// an approved request already used (in approvals.json or, after a rollback of it, in the ledger) reads as used (round 4)
// `led`: the snapshot of the store read the record comes from (ledgerNow), when the caller has it
const pub = (a, usedInLedger = false, led = undefined) => { const v = (a.status === 'approved' || a.status === 'pending') && !a.used && !usedInLedger ? voidIn(led, a.id) : null; return pubOf(v ? { ...a, status: 'expired', voided: voidView(v) } : a, usedInLedger); };
const pubOf = (a, usedInLedger = false) => ({ ...(a.team && { quorum: quorumOf(a) }), ...(a.status === 'approved' && (a.used || usedInLedger) && { effective_status: 'used' }), ...((n) => n && { usable: false, not_usable: n.why, effective_status: n.label })(notUsable(a, usedInLedger)), ...(a.kind === 'roster' && a.roster && { roster: a.roster }), id: a.id, status: a.status, used: Boolean(a.used || usedInLedger), ...(a.usedAt && { used_at: a.usedAt }), ...(a.voided && typeof a.voided === 'object' && { voided: { at: typeof a.voided.at === 'string' ? a.voided.at.slice(0, 40) : null, reason: String(a.voided.reason ?? 'stale pins').slice(0, 40) } }), kind: a.kind, ...(a.chain && { chain: a.chain }), summary: a.summary, value_usd: a.valueUsd, reasons: a.reasons, counterparty: a.counterparty ?? null, grant_scope: a.grantScope ?? null, grantable: Boolean(a.grantable), session_host: a.sessionHost ?? null, ...(a.agentId != null && { agent_id: a.agentId, agent_name: a.agentName ?? a.agentId }), ...(a.agentId == null && a.agentLabel != null && { agent_label: a.agentLabel }), ...(a.details && { details: a.details }), created_at: a.createdAt, expires_at: a.expiresAt, ...(a.useBy && { use_by: a.useBy }), decided_by: a.decidedBy ?? null, ...sessionsOf(a) });
// A pending x402 request: the owner's budget sessions for its merchant host (and its agent), with what each has left, so
// the owner sees why this payment was not covered and what a session already allows. Read live, display only: it is not
// part of what a decision link or passkey binds (decisions.js contentDigest) and it never decides anything.
function sessionsOf(a) {
  if (a.kind !== 'x402' || a.status !== 'pending' || typeof a.sessionHost !== 'string' || !a.sessionHost) return {};
  try { const s = sessionsForHost(a.sessionHost, a.agentId ?? null); return s.length ? { sessions: s } : {}; } catch { return {}; }
}
// what the owner signs when approving: this request, these exact parameters, until this time
export const decisionPayload = (id, paramsHash, useBy) => ({ t: 'leeway-approval', v: 1, id, paramsHash, decision: 'approve', useBy });
/** Minutes an approved request stays usable (LEEWAY_APPROVAL_USE_MIN): passkey challenges fix the use-by time up front. */
export const approvalUseMin = () => USE_MIN;

// `counterparty` + `grantable` let the owner turn this approval into a spend grant (Telegram button);
// `grantScope` (swaps: kyberswap:<chain>:<sellToken>) narrows that grant to what this request did;
// `sessionHost` (x402 only: the exact merchant host of the paid URL, see policy.js sessionHostOf) lets the owner
// start a budget session for that merchant from the approval;
// they come from the executor, never from agent input.
// x402 approvals never offer a spend grant: the owner gets the budget-session button instead (telegram.js).
// Ids: 8 random bytes (16 hex characters), drawn under the store lock and drawn again if the id is already stored
// or recorded as used in the ledger, so a decision can never land on another request. Requests created before 0.7.5
// keep their 3-byte ids (LEGACY_ID) until they expire, but 0.7.5 never approves one (decide): the agent requests it
// again and gets a new id. Only a legacy request 0.7.4 already approved stays usable, inside its use window.
const ID_BYTES = 8;
export const APPROVAL_ID_RE = /^([0-9A-F]{16}|[0-9A-F]{6})$/i;
export const LEGACY_ID = /^[0-9A-F]{6}$/i;
// `agentId` (multi-agent mode): the agent that asked. Only that agent can use the approval (consume), and a grant
// or session the owner makes from it (Telegram) is bound to that agent too. The executor also puts the agent into
// the hashed parameters, so the owner's signature covers it.
// What the owner is shown besides the summary (assets out / in, allowances, warnings, risk, on-chain funding), kept with the
// request so the CLI and the decision page show the notifications' lines; bounded like the messages (content.js).
const cutText = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);
// an MCP spend firewall call longer than the channels show: the approval record keeps up to this many characters of its
// display arguments (mcpgateway.js fullArgs) for `leeway-mcp approvals <id>`; never in pub, so no agent-facing answer carries it
const ARGS_KEPT_MAX = 65536;
/**
 * The kept display arguments of a stored MCP spend firewall request (`leeway-mcp approvals <id>`): { text, ok, why }.
 * The copy counts as this request's only when it starts with the stored `details.arguments` and has the size and
 * SHA-256 the details name (details are covered by a decision link's content digest; the copy itself is not). Null
 * when the request has no kept copy and its details name none.
 */
export function approvalArguments(id) {
  const { a } = only(read().items, id);
  if (!a) return null;
  const d = a.details || {};
  const full = typeof a.argumentsFull === 'string' ? a.argumentsFull : null;
  if (full == null && d.arguments_kept == null) return null;
  const fail = (why) => ({ text: null, ok: false, why });
  if (full == null) return fail('the kept copy is missing from the approval record');
  if (typeof d.arguments !== 'string' || !full.startsWith(d.arguments)) return fail('the kept copy does not start with the arguments the request shows');
  if (Buffer.byteLength(full) !== d.arguments_kept) return fail('the kept copy does not have the size the request names');
  if (typeof d.arguments_kept_sha256 !== 'string' || crypto.createHash('sha256').update(full, 'utf8').digest('hex') !== d.arguments_kept_sha256) return fail('the kept copy does not have the SHA-256 the request names');
  return { text: full, ok: true, why: null };
}
function boundedDetails(d) {
  if (!d || typeof d !== 'object') return null;
  const assets = (xs) => (Array.isArray(xs) ? xs.slice(0, 8).map((x) => ({ amount: cutText(x?.amount, 40), symbol: cutText(x?.symbol, 48), value_usd: Number.isFinite(Number(x?.value_usd)) && x?.value_usd != null ? Number(x.value_usd) : null })) : []);
  const texts = (xs, k, n) => (Array.isArray(xs) ? xs.slice(0, k).map((x) => cutText(x, n)) : []);
  // the riskiest allowances first (unlimited, every NFT, to a wallet), so a cut never hides them; warnings arrive
  // sorted by severity (execute.js simDetails). What is cut is counted: *_total is the full number (the lines say "+N more")
  const risky = (s) => (/unlimited|all NFTs|operator|wallet/i.test(String(s)) ? 0 : 1);
  const approvals = Array.isArray(d.approvals) ? [...d.approvals].sort((x, y) => risky(x) - risky(y)) : [];
  const total = (xs, k) => (Array.isArray(xs) && xs.length > k ? xs.length : null);
  const totals = Object.fromEntries([['out_total', total(d.out, 8)], ['in_total', total(d.in, 8)], ['approvals_total', total(d.approvals, 10)], ['warnings_total', total(d.warnings, 3)]].filter(([, v]) => v != null));
  // an MCP spend firewall call: its canonical arguments as the gateway stored them for display (mcpgateway.js), at most
  // 4096 characters, and their full size in bytes, so every channel can say how much it does not show
  // (arguments_kept: the bytes of a longer call the approval record keeps for `leeway-mcp approvals <id>`)
  const args = typeof d.arguments === 'string' ? cutText(d.arguments, 4096) : null;
  const argsBytes = args == null ? null : Math.max(Number.isSafeInteger(d.arguments_bytes) && d.arguments_bytes > 0 ? d.arguments_bytes : 0, Buffer.byteLength(args));
  const argsKept = args != null && Number.isSafeInteger(d.arguments_kept) && d.arguments_kept > 0 ? Math.min(d.arguments_kept, argsBytes) : null;
  const keptSha = argsKept != null && typeof d.arguments_kept_sha256 === 'string' && /^[0-9a-f]{64}$/.test(d.arguments_kept_sha256) ? d.arguments_kept_sha256 : null;
  const request = requestOf(d.request);
  const out = { out: assets(d.out), in: assets(d.in), approvals: texts(approvals, 10, 160), warnings: texts(d.warnings, 3, 160), ...totals, ...(d.value_unknown === true && { value_unknown: true }), ...(d.value_unknown === true && Number.isFinite(d.value_counted_usd) && d.value_counted_usd >= 0 && { value_counted_usd: d.value_counted_usd }), ...(d.risk != null && { risk: cutText(d.risk, 250) }), ...(d.onchain != null && { onchain: cutText(d.onchain, 300) }), ...(args != null && { arguments: args, arguments_bytes: argsBytes, ...(argsKept != null && { arguments_kept: argsKept, ...(keptSha && { arguments_kept_sha256: keptSha }) }) }), ...(request && { request }) };
  return out.out.length || out.in.length || out.approvals.length || out.warnings.length || out.risk || out.onchain || out.arguments != null || out.value_unknown || out.request ? out : null;
}
// an x402 POST's request facts (1.13, x402-post.js requestFacts), for every card's Request line (content.js requestLine):
// only the known fields, each of its shape; anything else drops the whole object (no line rather than a wrong one)
const PREVIEWS = ['full', 'redacted', 'none'];
const POST_TYPES = ['application/json', 'text/plain', 'application/x-www-form-urlencoded'];
function requestOf(r) {
  if (!r || typeof r !== 'object' || r.method !== 'POST') return null;
  if (!Number.isSafeInteger(r.body_bytes) || r.body_bytes < 0 || typeof r.body_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.body_sha256)) return null;
  if (r.content_type != null && !POST_TYPES.includes(r.content_type)) return null;
  if (!PREVIEWS.includes(r.preview) || !Number.isSafeInteger(r.hidden) || r.hidden < 0) return null;
  const keys = Array.isArray(r.hidden_keys) ? r.hidden_keys.filter((k) => typeof k === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(k)).slice(0, 5) : [];
  const kinds = Array.isArray(r.hidden_kinds) ? r.hidden_kinds.filter((k) => typeof k === 'string' && /^[A-Za-z0-9 ()-]{1,48}$/.test(k)).slice(0, 8) : [];
  return { method: 'POST', body_bytes: r.body_bytes, body_sha256: r.body_sha256, content_type: r.content_type ?? null, preview: r.preview, hidden: r.hidden, hidden_keys: keys, hidden_kinds: kinds };
}

/**
 * An approval as the agent may read it (approval_status, list_approvals, the MCP Apps card): a look-alike reason names
 * only a shortened diff of both addresses, never the known address in full or its source (those are for the owner's
 * channels and the CLI). Everything else as stored.
 */
// An approval the server would refuse to use reads as its effective state ("approved (unsigned: not usable without an
// owner key)"), never a bare "approved" the agent might relay (RT-AQ-6); `usable: false` and `not_usable` say why.
export const agentApprovalView = (a) => {
  if (!a || typeof a !== 'object') return a;
  const v = a.effective_status ? { ...a, status: a.effective_status } : a;
  return Array.isArray(v.reasons) ? { ...v, reasons: v.reasons.map(agentReason) } : v;
};

// The chain or network a request runs on, for display (every approval channel, the decision page, the MCP Apps card).
// A short lowercase name or nothing. From the request's own parameters (tx and swap: chain; x402: network), or the
// `chain` the caller passes: a firewall signature (proxy_sign) is labelled only with the chain its typed-data domain
// names (firewall.js), never with the proxied chain in its parameters, which is not what the signature is for. It is part
// of what a decision link binds (decisions.js contentDigest) when present, so editing it voids the link like the summary.
const chainLabel = (c) => (typeof c === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(c) ? c : null);
const chainOf = (p) => chainLabel(p && typeof p === 'object' ? (p.chain ?? p.network) : null);

/*
 * An approval binds the exact parameters (paramsHash) and, since 1.5.4, the evaluated effect the owner was shown (red team
 * round 1, 38/85): the USD value, the simulation verdict, the reasons it was parked for and the simulation warnings. When
 * the same parameters are used later, they are evaluated again (execute.js gate); if the effect got worse, the approval
 * is not used and a new request is parked with what changed (approvalDrift). Worse means:
 *   - the value is higher than the approved value by more than APPROVAL_VALUE_TOLERANCE: 5% of it, at least $1 (a price
 *     that moves a little between the approval and its use, inside the use window, does not ask again);
 *   - the simulation now asks for review and did not then, or it raises a warning it did not raise then;
 *   - a reason to ask a human that was not there then (a look-alike, a new recipient, unpriced value, unknown
 *     reputation, a policy-file rule, ...). Budget reasons are left out: an approval is for one action and may exceed
 *     the per-transaction limit, the daily budget, a counterparty budget or the hourly rate that one time, as before.
 * Numbers in reasons and warnings are compared as placeholders (a budget left that changed is the same reason); 0x
 * addresses are compared exactly. A deny still blocks whatever the approval says.
 */
export const APPROVAL_VALUE_TOLERANCE = Object.freeze({ pct: 5, minUsd: 1 });
// budget and rate reasons an approval may exceed (policy.js evaluateEnv), and allow / coverage texts: never "new"
const BUDGET_REASONS = [
  /^above (the )?per-transaction limit/i, /^above (the )?remaining daily budget/i, /^above daily budget for /i,
  /^owner requires approval for non-micro spends/i, /^micro-payments today:/i,
  /^(agent \S+: )?more than \d+ (micro-payments|transactions) in the last hour$/i,
  /\bdoe?s? not cover this payment:/i, /^spend radar pause:/i, /^(session|grant) \S+ no longer covers/i, /^other spends in flight changed the decision$/i,
  /^within micro-payment allowance|^moves no priced value|^within all limits|^covered by /i,
];
// the comparable form of a reason or warning: one line, numbers as #, 0x words kept exactly, and per-request ids (a
// 16+ character word of letters and digits, such as an MPP challenge id, which is new on every request) as ~. The
// approval binds the parameters themselves, so an id never stands for a changed recipient or amount here
const ONE_TIME_ID = /[A-Za-z0-9_-]{16,}/g;
// the gateway's reason for an `execute` it did not decide names why the call is the owner's (the brake in force, the
// held action ID and its request's status, "pending" then "approved"): it changes by being decided, and it carries no
// effect Leeway reads (what an execute signs is unknown to it, and the approval binds the action ID in its parameters).
// It is compared as one fixed key, so the owner's approval of a held action is used (1.9.0 merge of 1.5.4 with the presets)
const GATEWAY_EXECUTE_REASON = /^([^\s:]{1,140}): signs an action, and [^]*: what it signs is unknown to Leeway, a human decides\b[^]*$/;
// the MPP card's warning names the challenge by a short reference (execute.js payMpp: the id, or its SHA-256, cut to 24
// characters). A merchant issues a fresh challenge for the retry that carries the approval, so the reference is new on
// every request whatever its shape (one with no digit, dots or a 0x run escapes the ONE_TIME_ID rule below); it carries
// no effect (the approval binds method, recipient, asset, amount and network). It is compared as one fixed key per method
const MPP_CHALLENGE_WARNING = /^(MPP preview: [a-z0-9]{1,16} charge, challenge )[A-Za-z0-9_.:-]{1,64}$/;
const stableReason = (s) => String(s ?? '').replace(GATEWAY_EXECUTE_REASON, '$1: signs an action Leeway did not decide').replace(MPP_CHALLENGE_WARNING, '$1~');
const effectKey = (s0) => String(stableReason(s0)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').split(/(0x[0-9a-fA-F]+)/).map((p, i) => (i % 2 ? p.toLowerCase() : p.replace(ONE_TIME_ID, (w) => (/\d/.test(w) && /[A-Za-z]/.test(w) ? '~' : w)).replace(/\d[\d,]*(\.\d+)?/g, '#'))).join('').replace(/\s+/g, ' ').trim().slice(0, 240);
const effectKeys = (xs) => [...new Set((Array.isArray(xs) ? xs : []).map(effectKey).filter(Boolean))].slice(0, 24);
// what a request was parked for (execute.js gate passes the same list it parks with)
const parkReasons = (reasons) => (Array.isArray(reasons) ? reasons : []).filter((r) => !BUDGET_REASONS.some((re) => re.test(String(r))));
const evaluatedOf = ({ verdict, reasons, warnings }) => ({ verdict: String(verdict ?? 'OK'), reasons: effectKeys(parkReasons(reasons)), warnings: effectKeys(warnings) });
const usdText = (v) => `$${(Number(v) || 0).toFixed(2)}`;
// only REVIEW is a finding of the simulation (warnings); NEEDS_APPROVAL (simulateTx, swapQuote) repeats the policy decision,
// whose reasons are compared on their own
const VERDICT_RANK = { REVIEW: 1 };

/**
 * Whether the effect of using approval `id` now is worse than what it was approved with (see above). `valueUsd`, `verdict`,
 * `reasons` (the reasons the fresh evaluation would park the action for) and `warnings` (the simulation warnings, as in
 * details.warnings) describe the action as evaluated now. Returns what changed (empty when nothing did, or when there is no
 * such approval: consume() reports that). Reads only; never uses the approval.
 */
export function approvalDrift(id, { valueUsd, verdict, reasons = [], warnings = [] } = {}) {
  let a = null;
  try { a = only(read().items, id).a; } catch { return []; }
  if (!a || a.kind === 'roster') return [];
  const drift = [];
  const fresh = Number(valueUsd), approved = Number(a.valueUsd);
  const base = Number.isFinite(approved) && approved > 0 ? approved : 0;
  const slack = Math.max(APPROVAL_VALUE_TOLERANCE.minUsd, (base * APPROVAL_VALUE_TOLERANCE.pct) / 100);
  if (Number.isFinite(fresh) && fresh > base + slack) drift.push(`approval ${a.id} was given for ${a.valueUsd == null ? 'an unpriced action' : usdText(a.valueUsd)}; the same action is now valued at ${usdText(fresh)} (more than ${APPROVAL_VALUE_TOLERANCE.pct}% or $${APPROVAL_VALUE_TOLERANCE.minUsd} above): it was not used, the owner decides again`);
  // approvals made before 1.5.4 carry no evaluated effect: the value is compared, and the verdict as their reasons show it
  // (their stored reasons and warnings are display text, cut and rewritten for the owner: not compared, so a request made
  // just before an upgrade is not asked again for nothing)
  const legacy = !(a.evaluated && typeof a.evaluated === 'object');
  const then = legacy ? { verdict: (a.reasons || []).includes('simulation raised warnings') ? 'REVIEW' : 'OK', reasons: [], warnings: [] } : a.evaluated;
  const now = evaluatedOf({ verdict, reasons, warnings });
  const had = (xs, k) => Array.isArray(xs) && xs.includes(k);
  if ((VERDICT_RANK[now.verdict] ?? 0) > (VERDICT_RANK[then.verdict] ?? 0)) drift.push(`approval ${a.id} was given when the simulation verdict was ${then.verdict}; it is now ${now.verdict}: it was not used, the owner decides again`);
  const newReasons = legacy ? [] : now.reasons.filter((k) => !had(then.reasons, k) && k !== effectKey('simulation raised warnings'));
  const newWarnings = legacy ? [] : now.warnings.filter((k) => !had(then.warnings, k));
  // shown as the fresh text (one line, cut), not the comparable form
  const raw = new Map([...parkReasons(reasons), ...(Array.isArray(warnings) ? warnings : [])].map((x) => [effectKey(x), cutText(x, 160)]));
  const added = [...newReasons, ...newWarnings].map((k) => raw.get(k) ?? k);
  if (added.length) drift.push(`approval ${a.id} was not used: new since it was approved: ${added.slice(0, 4).join('; ')}${added.length > 4 ? `; and ${added.length - 4} more` : ''}`);
  return drift;
}

export function createApproval({ kind, params, summary, valueUsd, reasons, counterparty = null, grantScope = null, grantable = false, sessionHost = null, agentId = null, agentName = null, authority = false, details = null, agentLabel = null, ttlMin = null, chain: shownChain = undefined, fullArguments = null, evaluated = null }) {
  const now = Date.now();
  const chain = shownChain !== undefined ? chainLabel(shownChain) : kind === 'proxy_sign' ? null : chainOf(params);
  // roster changes (team.js proposeRosterChange): a team request of kind `roster` that needs every rule in force, by key;
  // it keeps the change with it (checked against paramsHash when applied) and lives longer, so a distributed team can vote
  const roster = kind === 'roster' ? { roster: params, authority: true } : null;
  const ttl = roster ? Math.min(Math.max(Number(ttlMin) || ROSTER_TTL_MIN, 1), 7 * 1440) : TTL_MIN;
  // team mode: the quorum this request needs, from its kind, value, agent and whether it changes authority
  const need = teamEnabled() ? (roster ? mergeNeeds(rosterRequirement(), requirementFor({ kind, valueUsd: null, agentId: null, authority: true }).map((r) => ({ ...r, via: 'key' }))) : requirementFor({ kind, valueUsd, agentId: agentId || null, authority })) : null;
  const team = teamEnabled() ? { team: true, need, authority: Boolean(authority || roster), votes: [], useBy: new Date(now + (ttl + USE_MIN) * 60_000).toISOString() } : null;
  if (roster && !team) throw new Error('a roster change needs team approvals (a registry)');
  const a = { ...team, ...roster, id: null, kind, summary, valueUsd, reasons, counterparty, ...(agentId != null && agentId !== '' && { agentId: String(agentId), agentName: String(agentName ?? agentId) }), ...(grantScope && { grantScope: String(grantScope) }), grantable: Boolean(grantable && counterparty && kind !== 'x402'), ...(kind === 'x402' && sessionHost && { sessionHost: String(sessionHost) }), paramsHash: hashParams(params), ...(kind === 'x402' && params?.via === 'sdk' && { via: 'sdk' }), ...(chain && { chain }), status: 'pending', used: false, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl * 60_000).toISOString(), ...((d) => d && { details: d })(boundedDetails(details)), ...(agentId == null && agentLabel != null && String(agentLabel) !== '' && { agentLabel: cutText(agentLabel, 64) }), ...((kind === 'proxy_mcp' || kind === 'x402') && typeof fullArguments === 'string' && fullArguments !== '' && { argumentsFull: fullArguments.slice(0, ARGS_KEPT_MAX) }), ...(evaluated && typeof evaluated === 'object' && { evaluated: evaluatedOf(evaluated) }) };
  locked(() => {
    const db = read();
    const taken = new Set(db.items.map((x) => String(x?.id).toUpperCase()));
    for (let i = 0; ; i++) {
      const id = crypto.randomBytes(ID_BYTES).toString('hex').toUpperCase();
      if (!taken.has(id) && !approvalUsedInLedger(id) && !(team && ledgerQuorumNeed(id))) { a.id = id; break; }
      if (i >= 16) throw new Error('could not draw an unused approval id');
    }
    // the quorum is recorded in the ledger before the request exists, so a file edit cannot lower it
    if (team) recordQuorumNeed({ approval: a.id, paramsHash: a.paramsHash, need: a.need, useBy: a.useBy, agentId: a.agentId ?? null }, now);
    db.items = [...db.items.map(refresh).filter((x) => now - Date.parse(x.createdAt) < 7 * 864e5), a];
    write(db);
  });
  return pubOf(a); // a new request: nothing in the ledger can have settled or used it
}

// The one stored approval with this id. Two items sharing an id (a hand-edited file) are never acted on.
function only(items, id) {
  const key = String(id).toUpperCase();
  const all = items.filter((x) => x?.id === key);
  if (all.length > 1) return { a: null, error: `approval ${key} is ambiguous: ${all.length} stored requests share this id; check ${file}` };
  return { a: all[0] ?? null, error: null };
}

/**
 * Short tag bound to an approval's exact parameters (its paramsHash), for Telegram callback data: a press is only
 * accepted for the request the message was built from. `extra` binds what the button offered (a grant amount).
 */
const tagOf = (a, op, extra = '') => crypto.createHash('sha256').update(JSON.stringify(['leeway-callback', String(op), a.id, a.paramsHash, String(extra)])).digest('hex').slice(0, 12);
export function callbackTag(id, op, extra = '') {
  const { a } = only(read().items, id);
  return a ? tagOf(a, op, extra) : null;
}

const mineOnly = (a, agent) => agent === undefined || (a.agentId ?? null) === (agent ?? null);
/** `agent` (multi-agent mode): another agent's approval reads as not found. */
export function getApproval(id, { agent } = {}) {
  const db = read(), led = ledOf(db);
  const { a } = only(db.items, id);
  return a && mineOnly(a, agent) ? pub(refresh(a), usedIn(led, a.id), led) : null;
}

/**
 * The full stored record (with paramsHash and agentId) for server-side checks such as decision links (decisions.js).
 * No tool returns it. Null when there is no such request, or when two stored requests share the id.
 */
export function getApprovalRecord(id) {
  const { a } = only(read().items, id);
  return a ? { ...refresh(a) } : null;
}

/** Pending roster changes (team.js), over the whole store: the cap on proposals (teamhttp.js). */
export const pendingRosterChanges = () => read().items.filter((a) => a?.kind === 'roster' && refresh(a).status === 'pending').length;
/**
 * The order the Owner Console shows pending requests in (hands-on review v3 N2): the largest value first, a request with
 * no known value before every priced one (it can be anything), then the oldest first (it expires first). Works on stored
 * records (valueUsd, createdAt) and on views (value_usd, created_at).
 */
/** How `leeway-mcp approvals` describes consolePendingOrder above its older pending requests (hands-on review 1.10, F10). */
export const OLDER_PENDING_ORDER = 'unknown value first, then the largest value, then the oldest';
export function consolePendingOrder(a, b) {
  const v = (x) => { const n = x?.valueUsd ?? x?.value_usd; return n == null || !Number.isFinite(Number(n)) ? Infinity : Number(n); };
  const t = (x) => { const n = Date.parse(x?.createdAt ?? x?.created_at); return Number.isFinite(n) ? n : 0; };
  const va = v(a), vb = v(b);
  if (va !== vb) return va === Infinity ? -1 : vb === Infinity ? 1 : vb - va;
  return t(a) - t(b);
}
/**
 * The Owner Console's view of the store, in one read (hands-on review F3: a read per pending request made each state
 * cost O(n^2) in the size of approvals.json): the 20 most recent requests as listApprovals shows them, plus every older
 * request that is still pending (hands-on review v3 N2: 20 later requests must not push an older pending one off the
 * phone), the `pendingMax` most important of them in consolePendingOrder; `pendingOmitted` counts the older pending
 * requests left out beyond that. Each item carries its full stored record (null when two stored requests share the id,
 * as getApprovalRecord; such a request is neither listed among the older ones nor counted).
 */
export function consoleApprovalRecords({ pendingMax = 50 } = {}) {
  const db = read(), items = db.items, led = ledOf(db);
  const count = new Map();
  for (const a of items) if (typeof a?.id === 'string') count.set(a.id, (count.get(a.id) ?? 0) + 1);
  const view = (a) => { refresh(a); return { view: pub(a, usedIn(led, a.id), led), record: count.get(a.id) === 1 ? { ...a } : null }; };
  const cut = Math.max(0, items.length - 20);
  const older = [];
  for (let i = 0; i < cut; i++) {
    const a = items[i];
    if (a && typeof a === 'object' && a.kind !== 'roster' && count.get(a.id) === 1 && refresh({ ...a }).status === 'pending') older.push(a);
  }
  older.sort(consolePendingOrder);
  const keep = Math.max(0, Math.min(older.length, Number(pendingMax) || 0));
  return { items: [...items.slice(cut).reverse().map(view), ...older.slice(0, keep).map(view)], pendingOmitted: older.length - keep };
}
/** The 20 most recent requests, plus the older pending ones (consoleApprovalRecords), each with its stored record. */
export const recentApprovalRecords = () => consoleApprovalRecords().items;
/** The 20 most recent approval requests (`agent`: only that agent's). */
export function listApprovals({ agent } = {}) {
  const db = read(), led = ledOf(db);
  return db.items.filter((a) => mineOnly(a, agent)).map(refresh).slice(-20).reverse().map((a) => pub(a, usedIn(led, a.id), led));
}
/**
 * The requests still pending that are older than the 20 listApprovals shows, in consolePendingOrder: `leeway-mcp
 * approvals` lists them after those 20, so 20 later requests never push a pending one out of the terminal either
 * (hands-on review v3 N2; the Owner Console points there for the requests beyond the 50 it shows).
 */
export function olderPendingApprovals({ agent } = {}) {
  const db = read(), led = ledOf(db);
  const items = db.items.filter((a) => mineOnly(a, agent));
  return items.slice(0, Math.max(0, items.length - 20)).map(refresh).filter((a) => a.status === 'pending').sort(consolePendingOrder).map((a) => pub(a, usedIn(led, a.id), led));
}

/**
 * Records the owner's decision. `signer` proves an approval when an owner key is configured: the
 * unlocked owner private key (CLI on a terminal, or a decision link confirmed with the owner passphrase) or
 * 'telegram' (callback from the owner chat). Without an owner key it is optional. Denying never needs a signature.
 * `guard(record)` (decision links): re-checks, under the store lock, that the stored request is still the one the
 * link was issued for; a returned string refuses the decision with that message.
 */
export function decide(id, decision, by = 'owner', { signer = null, tag = null, approver = null, guard = null, vote = null, consoleRef = null } = {}) {
  // the passkey counter is noted after the approvals lock is released (it may wait for the passkeys.json lock: NF-2)
  let noteUse = null;
  const out = locked(() => {
    const db = read();
    const { a, error } = only(db.items, id);
    if (error) throw new Error(error);
    if (!a) throw new Error(`no approval with id ${id}`);
    // a Telegram press: the tag in its callback data must match this stored request (checked under the lock)
    if (tag && tagOf(a, tag.op, tag.extra) !== tag.value) throw new Error(`this button does not match approval ${a.id} any more: nothing was decided`);
    if (guard) { const why = guard({ ...a }); if (why) throw new Error(why); }
    // completed from the ledger just now (reconcile, R3-1): an approve of it is that same decision, stored now
    if (decision === 'approve' && db.reconciled?.has(a.id) && a.status === 'approved' && !teamEnabled()) { refresh(a); if (a.status === 'approved') { write(db); return pub(a); } }
    refresh(a);
    if (a.status !== 'pending') {
      // team mode: a vote on an expired or already decided request is refused and written to the ledger (vote_refused)
      if (teamEnabled()) refused(a, by, approver, a.status === 'expired' ? 'request expired' : `request already ${a.status}`);
      // settled unused (voidMovedPins: a payment moved the pins a paid MCP request was asked against): the owner is told why
      throw new Error(`approval ${a.id} is already ${a.status}${a.voided ? ` (settled unused: ${a.voided.reason === PINS_MOVED ? 'a payment moved the pay-to or price pins it was asked against' : 'refused for other pins than it was asked against'}; the agent asks again for the current terms)` : ''}`);
    }
    // a decision link (Slack, Discord, email) carries no approver identity: with any team setting present it can only
    // deny, whatever signer or approver comes with it (team.js linkCanApprove). Checked here as well as on the page.
    if (by === LINK_DECIDER && decision === 'approve' && !linkCanApprove()) throw new Error(LINK_TEAM_REFUSAL);
    if (teamEnabled()) return teamDecide(db, a, decision, by, { signer, approver, vote });
    // a pre-0.7.5 id carries no approval_decided history and is left out of the rewind check (policy.js
    // readDecidedApprovals): approving one now would make that exception cover a 0.7.5 decision
    if (decision === 'approve' && LEGACY_ID.test(a.id)) throw new Error(`approval ${a.id} was requested before 0.7.5 and can no longer be approved: deny it, and ask the agent to request it again (the new request gets a new id)`);
    const now = Date.now();
    // a passkey approval (passkeys.js, preview: LEEWAY_PASSKEY=preview): the assertion signed a challenge over this request's
    // id, parameters hash and the use-by time fixed when the page was opened; it is checked again here, under the lock
    const pk = decision === 'approve' && signer && typeof signer === 'object' && signer.via === 'passkey' ? signer : null;
    // an Owner Console approval (ownerconsole/, preview: LEEWAY_CONSOLE=preview): the enrolled device signed this request's id,
    // parameters hash and the use-by time it chose (at most the use window plus two minutes of clock skew from now); it is
    // checked here under the lock and again when the approval is used. Never without an owner key (its enrollment is signed)
    const cs = decision === 'approve' && signer && typeof signer === 'object' && signer.via === 'console' ? signer : null;
    if (cs && !ownerKeyConfigured()) throw new Error(`approve refused: console approvals need an owner key. ${noKeyHint}`);
    // without an owner key (1.3.0, owner.js ownerProofRequired) a passkey proves nothing: its enrollment was not signed
    if (pk && !ownerKeyConfigured() && ownerProofRequired()) throw new Error(`approve refused: passkey approvals need an owner key. ${noKeyHint}`);
    if (decision === 'approve') {
      let useBy, proof;
      if (cs) {
        const t = Date.parse(cs.proof?.useBy);
        if (!(t > now && t <= now + USE_MIN * 60_000 + 120_000)) throw new Error(`the console approval of ${a.id} is outside its use window: nothing was decided`);
        useBy = new Date(t).toISOString();
        const { useBy: _u, ...stored } = cs.proof;
        proof = verifyConsoleProof(decisionPayload(a.id, a.paramsHash, useBy), stored) ? stored : null;
        if (!proof) throw new Error(`the console approval does not cover approval ${a.id} with these parameters: nothing was decided`);
      } else if (pk) {
        const t = Date.parse(pk.useBy);
        if (!(t > now && t <= now + USE_MIN * 60_000)) throw new Error(`the passkey approval of ${a.id} is outside its use window: nothing was decided`);
        useBy = new Date(t).toISOString();
        proof = verifyPasskeyProof(decisionPayload(a.id, a.paramsHash, useBy), pk.proof) ? pk.proof : null;
        if (!proof) throw new Error(`the passkey assertion does not cover approval ${a.id} with these parameters: nothing was decided`);
      } else {
        useBy = new Date(now + USE_MIN * 60_000).toISOString();
        proof = proofFor(signer, decisionPayload(a.id, a.paramsHash, useBy));
      }
      if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: approvals must be signed with it (run `leeway-mcp approve <id>` in a terminal and enter the owner passphrase) or come from the Telegram owner chat, or from a decision link confirmed with the owner passphrase');
      // without an owner key and without the opt-out only the Telegram owner chat can approve (its attestation is checked
      // again when the approval is used); the CLI, the admin endpoint and a decision link cannot
      if (ownerProofRequired() && !proof) throw new Error(`approve refused: no owner key. ${noKeyHint} Telegram approvals still work.`);
      Object.assign(a, { status: 'approved', useBy, ...(proof && { proof }) });
    } else a.status = 'denied';
    a.decidedBy = by;
    a.decidedAt = new Date(now).toISOString();
    // One approval_decided ledger entry per decision (approve or deny), written before the decision is stored and
    // never rate-limited: a ledger later emptied while an approved request can still be used reads as a rewind (D-6),
    // and spend radar counts approvals, denials and approvals expiring unused from the same entry.
    // an approval also carries its proof (owner signature or Telegram attestation) and what it was for, so `session suggest`
    // counts only approvals it can check were the owner's (red team AR-1)
    // an approval is refused when the ledger already holds a decision for this id (red team AH-1.5 F4: the first
    // approval_decided is the record later checks read); a deny is always recorded (it only takes permission away)
    recordApprovalDecision({ approval: a.id, paramsHash: a.paramsHash, decision: a.status === 'approved' ? 'approve' : 'deny', by, useBy: a.useBy ?? null, agentId: a.agentId ?? null, passkey: pk && a.status === 'approved' ? { cred: pk.proof.cred, signCount: pk.signCount, be: pk.be, bs: pk.bs, n: pk.proof.n, ...assertionFields(pk.proof) } : null, console: cs && a.status === 'approved' ? { dev: cs.proof.dev, n: cs.proof.n } : a.status === 'denied' && consoleRef ? { dev: consoleRef.dev, n: consoleRef.n } : null, proof: a.status === 'approved' ? a.proof ?? null : null, counterparty: a.counterparty ?? null, sessionHost: a.sessionHost ?? null, first: a.status === 'approved' }, now);
    try { write(db); } catch (e) {
      // the ledger holds the decision; approvals.json does not yet (R3-1). Say what is true and what happens next
      const next = a.status === 'denied' || (a.proof && (a.proof.via === 'owner' || a.proof.via === 'telegram'))
        ? 'it is completed from the ledger when approvals.json can be written again (any later read or decision; nothing else to do)'
        : `this approval cannot be completed from the ledger (${pk ? 'a passkey approval: the ledger does not hold its assertion' : cs ? 'a console approval: the ledger does not hold its signature' : 'it carries no owner signature'}): deny it, and ask the agent to request it again`;
      throw Object.assign(new Error(`approval ${a.id}: the ${a.status === 'approved' ? 'approval' : 'denial'} is recorded in the ledger, but ${e.message}. ${next[0].toUpperCase()}${next.slice(1)}.`), { code: e.code, cause: e });
    }
    if (pk && a.status === 'approved') noteUse = [pk.proof.cred, pk.signCount];
    return pub(a);
  });
  if (noteUse) notePasskeyUse(...noteUse);
  return out;
}

// Team mode: the request as stored must be a team request (its quorum recorded in the ledger); otherwise it was
// created before the registry was set (or forged) and can only be denied.
function teamRef(a) { return { subject: 'approval', id: a.id, hash: a.paramsHash, useBy: a.useBy ?? null }; }
// what the request needs: the quorum recorded in the ledger at creation, raised by today's rules (never lowered)
function teamNeed(a) {
  const rec = ledgerQuorumNeed(a.id);
  // the use-by time every approver signs is the one recorded at creation: editing it in the file voids the request
  if (!rec || rec.paramsHash !== a.paramsHash || rec.useBy !== (a.useBy ?? null)) return null;
  const today = requirementFor({ kind: a.kind, valueUsd: a.valueUsd, agentId: a.agentId ?? null, authority: a.authority });
  // a roster change counts key-signed votes only, so today's rules are read as via:key for it
  return mergeNeeds(rec.need, a.kind === 'roster' ? today.map((r) => ({ ...r, via: 'key' })) : today);
}
function teamTally(a) {
  const need = teamNeed(a) ?? [{ key: 'unrecorded', n: Infinity, role: null }];
  // roster changes count key-signed votes only (a Telegram press never changes who may approve)
  return tally(teamRef(a), a.votes, need, { ledger: ledgerVotes('approval', a.id), keyOnly: a.kind === 'roster' });
}
// a refused vote goes to the ledger (best effort, rate-limited like every radar event): the team log shows who tried what
const refused = (a, by, approver, reason) => recordEvent('vote_refused', { approval: a.id, by, ...(approver && { approver: String(approver) }), reason, agentId: a.agentId ?? null });
/** What an approver signs for this request ({subject, id, hash, useBy}), for a vote made on another machine (teamhttp.js). */
export function voteRef(id) {
  const { a } = only(read().items, id);
  return a ? { ...teamRef(a), kind: a.kind, status: refresh(a).status } : null;
}
function teamDecide(db, a, decision, by, { signer, approver, vote = null }) {
  const now = Date.now();
  const refuse = (reason, message) => { refused(a, by, approver, reason); throw new Error(message); };
  const settle = (status) => {
    a.status = status;
    a.decidedBy = by;
    a.decidedAt = new Date(now).toISOString();
    // what it was for, as an owner decision records it: the pending-spend journal drain checks a journalled spend's
    // counterparty against it (hands-on review 1.5.1, P3-A)
    recordApprovalDecision({ approval: a.id, paramsHash: a.paramsHash, decision: status === 'approved' ? 'approve' : 'deny', by, useBy: status === 'approved' ? a.useBy : null, agentId: a.agentId ?? null, counterparty: a.counterparty ?? null }, now);
  };
  // a deny without an approver identity (the admin endpoint, `deny` without --as, a decision link) only takes permission
  // away: it denies. A decision link is never an approver's vote, even if an approver id were passed with it, so it never
  // counts toward a quorum and never as a key-signed vote for a `via:key` rule.
  if (by === LINK_DECIDER) {
    if (decision === 'approve') throw new Error(LINK_TEAM_REFUSAL);
    approver = null;
  }
  if (!approver) {
    if (decision === 'approve') refuse('no approver identity', 'team approvals are on: approve as a registered approver (`leeway-mcp approve <id> --as <approver>` with that approver\'s passphrase, or your own button in the Telegram group)');
    if (a.kind === 'roster') refuse('no approver identity', `roster change ${a.id} is decided by the approvers only: deny it with \`leeway-mcp deny ${a.id} --as <approver>\``);
    settle('denied');
    write(db);
    return pub(a);
  }
  if (!a.team || !teamNeed(a)) {
    if (decision !== 'approve') { settle('denied'); write(db); return pub(a); }
    refuse('no quorum recorded', `approval ${a.id} has no quorum recorded in the ledger (it was requested before team approvals were set up, or edited): deny it and ask the agent to request it again`);
  }
  const ap = getApprover(approver);
  if (!ap) refuse('not an active approver', notApproverMessage(approver));
  const want = decision === 'approve' ? 'approve' : 'deny';
  // a vote signed elsewhere (teamhttp.js): a key signature by this approver over exactly this request, decision and window
  if (vote) {
    if (vote.via !== 'key' || vote.approver !== ap.id || vote.decision !== want || !verifyVote(teamRef(a), vote)) refuse('bad signature', `the signed vote does not verify for approver ${ap.id} on approval ${a.id} (wrong key, decision, request or use-by window)`);
    signer = ap.key; // for repeatVoteRefusal: a key-signed vote
  }
  // each approver decides once; an approver whose Telegram approval does not count for a via:key rule may add the same
  // approval signed with their key (team.js repeatVoteRefusal). A vote sent twice is a replay: refused and logged.
  const prior = [...(a.votes ?? []).filter((v) => v?.approver === ap.id), ...ledgerVotes('approval', a.id).filter((v) => v.approver === ap.id)];
  const again = repeatVoteRefusal(prior, { decision: want, signer, need: teamNeed(a) ?? [] });
  if (again) refuse(vote && prior.some((v) => v?.sig === vote.sig) ? 'replayed vote' : 'already voted', `approver ${ap.id} has already decided on approval ${a.id}: ${again}`);
  if (past(a.useBy)) refuse('request expired', `approval ${a.id} expired`);
  const cast = vote ? { approver: ap.id, decision: want, via: 'key', sig: vote.sig, at: new Date(now).toISOString() } : castVote({ ...teamRef(a), decision: want, approver: ap.id, signer, now });
  // the vote goes to the ledger first: one approval_vote entry per approver and decision
  recordVote({ subject: 'approval', id: a.id, hash: a.paramsHash, useBy: a.useBy ?? null, vote: cast, agentId: a.agentId ?? null }, now);
  a.votes = [...(a.votes ?? []), cast];
  const t = teamTally(a);
  if (t.denied) settle('denied');
  else if (t.met) {
    if (a.kind === 'roster') {
      // the change travels with the request; it must still hash to what the approvers signed, and the roster must still be
      // the one it was proposed for. A stale change (the roster moved on) is settled as denied: propose it again
      if (hashParams(a.roster) !== a.paramsHash) { settle('denied'); write(db); throw new Error(`roster change ${a.id} was edited after it was proposed (its change no longer matches its hash): denied`); }
      try { a.applied = applyRosterChange(a.roster, { approval: a.id, by: `quorum:${t.approvers.join(',')}`, now }); } catch (e) { settle('denied'); write(db); throw new Error(`roster change ${a.id} could not be applied: ${e.message}`); }
    }
    settle('approved');
  }
  write(db);
  return pub(a);
}

// In-process record of used approvals: an approval restored to "unused" in the file is still refused here.
const usedHere = new Set();
// ... and of approvals settled unused (voidApproval): the same for a void whose store write failed
const voidedHere = new Set();

// Why approval `a` (refreshed) may not be used for these params by this agent, or null.
// `agentId`: the agent using it (multi-agent mode); an approval another agent requested is refused.
// `usd`: the value the executor priced for this use (consume), null when it could not be priced, undefined for a check
// that uses nothing (checkApproval, approval_status): probation (probation.js) reads it, never approvals.json's valueUsd
function unusable(a, hash, agentId = null, usd = undefined, led = undefined) {
  if (a.kind === 'roster') return `approval ${a.id} is a roster change: it is applied when its quorum is met, never used by an agent`;
  if (a.used || usedHere.has(a.id)) return `approval ${a.id} was already used`;
  const lv = voidIn(led, a.id);
  if (a.voided || voidedHere.has(a.id) || lv) return APPROVAL_VOIDED_TEXT(a.id, lv?.reason ?? a.voided?.reason ?? null);
  if (a.status === 'expired' && a.decidedAt) return `approval ${a.id} expired: it had to be used by ${a.useBy ?? a.expiresAt}. Ask the owner for a new approval`;
  if (a.status !== 'approved') return `approval ${a.id} is ${a.status}`;
  if ((a.agentId ?? null) !== (agentId == null || agentId === '' ? null : String(agentId))) return `approval ${a.id} was requested by another agent: it can only be used by the agent that asked for it`;
  if (a.paramsHash !== hash) return `approval ${a.id} was granted for different parameters`;
  return proofProblem(a, hash, usd);
}
// 1.9.0 probation (probation.js): why this approval does not count while the owner key is on probation, or null. Its value
// is bound to the ledger's record of the request (approval_requested) and to what the executor priced for the use, never
// to the valueUsd approvals.json stores (hands-on review 1.9.0 round 2, P1-2)
function probationProblem(a, usd, team) {
  if (!onProbation()) return null;
  let requested = null;
  try { requested = ledgerApprovalRequest(a.id); } catch { requested = null; }
  return probationApprovalProblem(a, { usd, requested, team });
}
// Whether an approved request carries what this server needs to use it: the team's quorum, a valid owner signature, or
// (no owner key, no opt-out) a valid Telegram attestation. Null when it does, else why not. unusable() and pub() share it,
// so approval_status reports the state the server acts on, not just the stored "approved".
function proofProblem(a, hash, usd = undefined) {
  if (teamEnabled()) {
    // team mode: M distinct approvers' signatures over (id, these parameters, useBy), each recorded in the ledger,
    // against the quorum recorded at creation (raised by today's rules); a deny in the ledger vetoes it. No owner override:
    // an approval decided outside team mode (or marked approved in the file) has no recorded quorum and is refused
    if (!a.team || !teamNeed(a)) return `approval ${a.id} has no quorum recorded in the ledger: it cannot be used in team mode`;
    if (teamNeedsOwnerKey()) return `approval ${a.id} cannot be used: ${TEAM_NO_KEY_HINT}`;
    const t = teamTally(a);
    if (t.denied) return `approval ${a.id} was denied by ${t.denials.join(', ')}`;
    if (!t.met) return `approval ${a.id} does not have its quorum: ${progressText(t)}`;
    // 1.9.0 probation: the team's votes count only within the limits in force, like the key on probation (whoever holds
    // it could have set up the roster); consume() reserves it under the ledger lock (hands-on review 1.9.0 round 2, P1-1)
    return probationProblem(a, usd, true);
  }
  // the signature covers the id, the parameters actually being executed and the use-by time
  // a passkey proof (preview) is verified like an owner signature: the assertion, against a passkey still enrolled and not revoked,
  // and against the ledger's record of the decision (its counter and, since 1.5.0, the challenge nonce: red team NEW-3)
  if (ownerKeyConfigured() && !(a.proof?.via === 'passkey' ? verifyPasskeyProof(decisionPayload(a.id, hash, a.useBy), a.proof, { atUse: true }) : a.proof?.via === 'console' ? verifyConsoleProof(decisionPayload(a.id, hash, a.useBy), a.proof, { atUse: true }) : verifyProof(decisionPayload(a.id, hash, a.useBy), a.proof))) return `approval ${a.id} carries no valid owner signature`;
  // 1.9.0 probation (probation.js): an approval proven by an unconfirmed owner key (a passkey it enrolled, or a Telegram
  // chat paired after it) counts only within the limits in force; consume() reserves it under the ledger lock
  if (ownerKeyConfigured()) { const p = probationProblem(a, usd, false); if (p) return p; }
  // no owner key and no opt-out (1.3.0): only a valid Telegram attestation counts, so an approval written by the CLI, the
  // admin endpoint or into approvals.json by another process (the agent) cannot be used
  // an owner key created after this server started (owner-key init, then approve): the server still has none loaded, and
  // saying "run owner-key init" again would send the owner in a circle (red team P2-4)
  if (!ownerKeyConfigured() && ownerProofRequired() && !(a.proof?.via === 'telegram' && verifyProof(decisionPayload(a.id, hash, a.useBy), a.proof))) {
    return ownerKeyFileWaiting()
      ? `approval ${a.id} cannot be used yet: an owner key was created after this server started, and the server has not loaded it: ${RESTART_FOR_OWNER_KEY}, then approve again`
      : `approval ${a.id} was not approved in the Telegram owner chat and there is no owner key: it cannot be used (${OWNER_KEY_HINT})`;
  }
  return null;
}

/**
 * Whether approval `id` is still waiting for the owner's decision (status pending: not decided, or in team mode its quorum
 * not met yet), requested for exactly `params` by `agentId`. For x402_authorize's structured `approval_pending` field (red
 * team 1.11 RT-10, N3): a client reads that field, never a reason text, which can carry merchant-written words.
 */
export function approvalWaiting(id, params, agentId = null) {
  try {
    const { a, error } = only(read().items, id);
    if (error || !a || a.kind === 'roster' || refresh({ ...a }).status !== 'pending') return false;
    // red team 2 N3: only an approval requested for exactly this request by this agent is "waiting" for it; another
    // request's pending approval is a refusal, never a reason to wait
    return a.paramsHash === hashParams(params) && (a.agentId ?? null) === (agentId == null || agentId === '' ? null : String(agentId));
  } catch { return false; }
}

/** Whether an approval could be used for exactly these params by this agent, without using it. Null if it could, else why not. */
export function checkApproval(id, params, agentId = null) {
  const db = read();
  const { a, error } = only(db.items, id);
  if (error) return error;
  if (!a) return `no approval with id ${id}`;
  return unusable(refresh(a), hashParams(params), agentId, undefined, ledOf(db));
}

/**
 * Uses an approval for exactly these params. Returns null if it may proceed, or the reason it may not.
 * `agentId`: the agent using it (multi-agent mode); an approval another agent requested is refused.
 * `stopExempt`: the action is a revoke (execute.js revokeShaped), which may pass the stop switch; anything else is refused
 * while spending is stopped (markApprovalUsed checks the stop under the ledger lock) and the approval is not used.
 */
// `out` (optional): {usd} the value about to be spent; on probation (probation.js) `out.claim` is set to the in-flight
// claim reserved for it, which the caller settles with record() or drops with releaseClaim(); `out.stopExempt`: see above
export function consume(id, params, agentId = null, out = null) {
  const stopExempt = Boolean(out?.stopExempt);
  // `out.reduceExit` (1.15): an exit a reduce-only stop lets through (execute.js gate); refused if the stop became a full one
  const reduceExit = Boolean(out?.reduceExit);
  // the ledger lock around the whole use: the probation check, its claim and the single-use record are one step, so
  // parallel uses cannot each pass against the same remaining daily budget (hands-on review 1.9.0, P1-4)
  return locked(() => withLock(() => {
    const db = read();
    const { a, error } = only(db.items, id);
    if (error) return error;
    if (!a) return `no approval with id ${id}`;
    refresh(a);
    const hash = hashParams(params);
    // `out.usd`: what the executor priced for this use (null: it could not be priced); no `out`: nothing priced it
    const usdNow = out && 'usd' in out ? out.usd : undefined;
    const why = unusable(a, hash, agentId, usdNow, ledOf(db));
    if (why) return why;
    // probation: what this approval lets through is reserved now, against the daily limits in force (global and the
    // agent's), in team mode too (hands-on review 1.9.0 round 2, P1-1). The value and the counterparty are the ledger's
    // record of the request and the executor's pricing, never what approvals.json says
    let claim = null;
    if (onProbation() && (teamEnabled() || (ownerKeyConfigured() && probationBinds(a.proof)))) {
      const req = ledgerApprovalRequest(a.id);
      const r = probationClaim(probationApprovalValue(req, usdNow), { agentId: a.agentId ?? null, counterparty: req?.counterparty ?? '' });
      if (r.why) return `approval ${a.id} cannot be used: ${r.why}, and ${PROBATION_WHY}. ${PROBATION_HOW}`;
      claim = r.claim;
    }
    // the durable single-use record: written to the hash-chained ledger first, refused if it is already there
    const spent = markApprovalUsed(a.id, hash, Date.now(), a.agentId ?? null, { stopExempt, reduceExit });
    if (spent) { if (claim) releaseClaim(claim); return spent; }
    if (out && claim) out.claim = claim;
    a.used = true;
    a.usedAt = new Date().toISOString();
    usedHere.add(a.id);
    // The ledger entry above is the single-use record and it is written: the use stands even if approvals.json cannot
    // be written now (read-only, held open, a full disk). Failing here would burn the approval with no spend, and the
    // retry would be refused as used. The store's own `used` flag may stay behind: every read and every use takes the use
    // from the ledger (approvalUsedInLedger, markApprovalUsed), so the approval still reads as used and is never used twice
    // (hands-on review 1.5.0, P2-1).
    try { write(db); } catch (e) { console.error(`[leeway-mcp] approval ${a.id}: used (recorded in the ledger); ${file} was not updated: ${e.message}`); }
    return null;
  }));
}

/**
 * Firewall proxy only: the id of an approved, unused, unexpired approval of a `proxy*` kind whose stored parameter
 * hash equals these exact params (the oldest first), or null. Lets a client that cannot attach an approval id
 * resend the identical request after the owner approved it. It grants nothing by itself: the id still goes through
 * consume() (hash, single use in the ledger, owner signature, use-by window).
 */
export function approvedFor(params) {
  const h = hashParams(params);
  const hit = read().items.map(refresh)
    .filter((a) => a && a.status === 'approved' && !a.used && !usedHere.has(a.id) && a.paramsHash === h && String(a.kind ?? '').startsWith('proxy') && !approvalUsedInLedger(a.id))
    .sort((x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt))[0];
  return hit?.id ?? null;
}

/**
 * Paid MCP (1.12): the parameters an x402_mcp_pay request is approved for, as the gate builds them (execute.js): the
 * ledger's record of the request (policy.js paidMcpRecord: the terms hash, the pin keys and the pins it was asked against)
 * and the agent. The owner signs their hash (decisionPayload's paramsHash), so the terms hash and the pins recorded in the
 * ledger are bound to the owner's decision: a void can check that the ledger entry it acts on is the one the owner
 * approved, with no other input (red team RT-F3 round 2, N1). `agent`: the bound agent (multi-agent mode), else none.
 */
export const paidMcpApprovalParams = (pm, agent = null) => ({ paidMcp: { terms: pm.terms, server: pm.server, price: pm.price, pins: { payTo: pm.pins.payTo, price: pm.pins.price } }, ...(agent != null && agent !== '' && { agent: String(agent) }) });
const samePins = (x, y) => (x?.payTo ?? null) === (y?.payTo ?? null) && (x?.price ?? null) === (y?.price ?? null);
const agentOfKey = (server) => { const i = String(server).lastIndexOf('|'); return i > 0 ? String(server).slice(0, i) : ''; };
// settle approval `id`: the ledger entry first (it is the record), then `a`, its store record (refreshed, open, unused)
// when there is one to update (otherwise the next read completes it from the ledger: healVoided)
function settle(db, a, id, paramsHash, reason, agentId) {
  if (markApprovalVoided(id, paramsHash, { reason, agentId })) return false;
  voidedHere.add(id);
  if (a) { a.status = 'expired'; a.voided = voidView(ledgerVoidOf(id) ?? { at: Date.now(), reason }); }
  return true;
}

/**
 * Paid MCP: settles approval `id` unused after it was refused because the pins it was asked against changed, so it never
 * pays later, also when the pins return to those values within its use-by time (rc2 review F3). Every fact it acts on
 * comes from the ledger or the owner's proof, never from approvals.json alone (red team RT-F3-1):
 *  - the request's approval_requested entry records a paid MCP request (paidMcp, 1.12) for `termsHash`, the terms
 *    presented now by this agent;
 *  - the parameters the owner approved are the hash of that record (paidMcpApprovalParams, with the agent): the owner's
 *    signature covers the recorded terms and pins, so a forged first approval_requested of another agent's request id
 *    settles nothing (red team RT-F3 round 2, N1);
 *  - the ledger's first decision on it is an approve of those parameters, and the stored approval carries what this
 *    server needs to use it (an owner signature over them where an owner key is set: proofProblem). In team mode the
 *    decision is the team's: its quorum of signed votes over those parameters, each recorded in the ledger, against the
 *    quorum recorded when the request was created (proofProblem: teamTally), never the approval_decided entry the server
 *    writes when the quorum is met. That entry carries no signature, so a first one written by someone else (a deny
 *    before the team's) neither blocks a settle nor allows one; no quorum, no settle;
 *  - the pins recorded are not `pins` (today's), and it is neither used nor voided (store and ledger).
 * A request asked before 1.12 (no paidMcp record: its parameters do not bind the terms hash; it still pays as before when
 * the pins are back), a pending one, one whose pins could not be read, or anything else is refused and left as it is.
 * The ledger entry (approval_voided) comes first and is the record; approvals.json then reads expired, with the void. A
 * parked idempotency record of the request is released by it (idempotency.js). True when voided now, else false.
 */
export function voidApproval(id, { termsHash, pins, agentId = null, reason = 'stale pins' } = {}) {
  if (!/^[0-9a-f]{64}$/.test(String(termsHash)) || !pins || typeof pins !== 'object') return false;
  return locked(() => withLock(() => {
    const db = read();
    const { a, error } = only(db.items, id);
    if (error || !a || a.kind === 'roster') return false;
    refresh(a);
    if (a.status !== 'approved' || a.used || usedHere.has(a.id) || a.voided || voidedHere.has(a.id) || approvalUsedInLedger(a.id) || ledgerVoidOf(a.id)) return false;
    const agent = agentId == null || agentId === '' ? null : String(agentId);
    if ((a.agentId ?? null) !== agent) return false;
    let req = null, dec = null;
    try { req = ledgerApprovalRequest(a.id); dec = ledgerDecisionsOf([a.id]).get(a.id) ?? null; } catch { return false; }
    const pm = req?.paidMcp ?? null;
    // the ledger's record of the request: asked for exactly these terms by this agent (the agent is in the hash) ...
    if (!pm || pm.terms !== termsHash || agentOfKey(pm.server) !== (agent ?? '')) return false;
    // ... and it is what the owner approved: its hash is the stored parameters hash, the ledger's first decision. In team
    // mode the team's quorum of signed votes over it (proofProblem below) against the quorum recorded at creation
    const bound = hashParams(paidMcpApprovalParams(pm, agent));
    const team = teamEnabled();
    if (a.paramsHash !== bound || (team ? !a.team || !teamNeed(a) : !dec || dec.decision !== 'approve' || dec.paramsHash !== bound)) return false;
    if (samePins(pm.pins, pins)) return false;
    if (proofProblem(a, a.paramsHash)) return false;
    if (!settle(db, a, a.id, a.paramsHash, reason, a.agentId ?? null)) return false;
    // the ledger entry is the record: a store that cannot be written now is completed from it on the next read (healVoided)
    try { write(db); } catch (e) { console.error(`[leeway-mcp] approval ${a.id}: settled unused (recorded in the ledger); ${file} was not updated: ${e.message}`); }
    return true;
  }));
}

/**
 * Paid MCP (1.12, F3b): after a payment moved the pins of pin key `server` (paidmcp.js pinAfterPayment wrote a pay-to or
 * price pin), settles unused every open x402_mcp_pay request of that server and agent scope whose recorded pins differ
 * from today's (`pinsOf(priceKey)`: the pins it would bind now), with an approval_voided entry (reason "pins moved").
 * Without it, an approval asked against pins a payment moved away pays if they are moved back within its use-by time
 * and it was not presented in between (the ABA order, rc2 P6). A payment that rewrote a pin with the same value settles
 * nothing (scenario D). Pending requests are settled too: approved later, they would be bound to pins that no longer
 * hold. Every request comes from the ledger (approval_requested with its paidMcp record, never approvals.json), and is
 * settled only when nothing contradicts that record: the parameters hash the owner approved (the ledger's first approve)
 * or, while undecided, the quorum record or the stored request must be the hash of the recorded terms and pins (the
 * store is not asked when the ledger holds the decision). A denied, used, voided or lapsed request is left alone.
 * In team mode the reference is the quorum record written when the request was created (approval_quorum, before the
 * request exists), never the approval_decided entry: that one carries no signature, so a first one written by someone
 * else (a deny before the team's) does not keep a request open; a request an approver denied with a signed vote the
 * ledger records is left alone. Returns the ids settled. Best effort for the caller: it never throws.
 */
// When a request swept by voidMovedPins lapses: a request can be decided until it expires and used for at most USE_MIN
// after that, until the use-by the owner signed with the approval. The expiry in the first `approval_requested` entry is
// not part of what the owner signs, so a forged first entry (the true record with a past expiry) must not make the sweep
// skip a request (1.12 review F2): the lapse is the latest of the use-by of the first decision and of the store (the one
// the signature covers when the request is used), the quorum record's use-by, and the ledger's and the store's expiry
// plus USE_MIN. A later time only settles a request that is no longer usable anyway; never an earlier one
function lapseOf(r, dec, need, a) {
  const end = (x, plus = 0) => { const t = typeof x === 'string' ? Date.parse(x) : NaN; return Number.isFinite(t) ? t + plus : -Infinity; };
  const use = USE_MIN * 60_000;
  return Math.max(end(dec?.useBy), end(a?.useBy), end(need?.useBy), end(r.expiresAt, use), end(a?.expiresAt, use));
}
export function voidMovedPins({ server, pinsOf, reason = PINS_MOVED, now = Date.now() } = {}) {
  if (typeof server !== 'string' || typeof pinsOf !== 'function') return [];
  try {
    return locked(() => withLock(() => {
      const reqs = ledgerPaidMcpRequests(server);
      if (!reqs.length) return [];
      const db = read();
      const agent = agentOfKey(server) || null;
      const out = [];
      for (const r of reqs) {
        const pm = paidMcpRecord(r.paidMcp);
        if (!pm || pm.server !== server) continue;
        if (approvalUsedInLedger(r.id) || ledgerVoidOf(r.id) || voidedHere.has(r.id) || usedHere.has(r.id)) continue;
        let today;
        try { today = pinsOf(pm.price); } catch { continue; }
        if (!today || samePins(pm.pins, today)) continue;
        // what names the approved parameters, the ledger first: the first decision (an approve of exactly this record;
        // a deny leaves it alone), else the quorum record of a team request, else the stored request. approvals.json
        // never keeps a request open that the ledger shows the owner approved for this record
        // Team mode: the quorum record only (the server's approval_decided is unsigned in team mode); a deny vote the
        // ledger records (teamTally: signed, by a registered approver) leaves the request alone
        const bound = hashParams(paidMcpApprovalParams(pm, agent));
        const team = teamEnabled();
        const dec = ledgerDecisionsOf([r.id]).get(r.id) ?? null;
        const need = team || !dec ? ledgerQuorumNeed(r.id) : null;
        const { a, error } = only(db.items, r.id);
        if (error || a?.kind === 'roster') continue;
        if (!(lapseOf(r, dec, need, a) > now)) continue;
        if (team) { if (!need || need.paramsHash !== bound || (a && teamTally(a).denied)) continue; }
        else if (dec ? dec.decision !== 'approve' || dec.paramsHash !== bound : need ? need.paramsHash !== bound : a && a.paramsHash !== bound) continue;
        if (a) refresh(a);
        const open = a && (a.status === 'pending' || a.status === 'approved') && !a.used && !a.voided;
        if (settle(db, open ? a : null, r.id, bound, reason, a?.agentId ?? agent)) out.push(r.id);
      }
      if (out.length) { try { write(db); } catch (e) { console.error(`[leeway-mcp] approvals ${out.join(', ')}: settled unused (recorded in the ledger); ${file} was not updated: ${e.message}`); } }
      return out;
    }));
  } catch (e) {
    console.error(`[leeway-mcp] paid MCP: the approvals asked against the pins a payment moved could not be settled now (${String(e?.message ?? e).split('\n')[0].slice(0, 160)}): each is still refused while the pins differ`);
    return [];
  }
}

export function setMeta(id, meta) {
  locked(() => {
    const db = read();
    const { a } = only(db.items, id);
    if (a) { Object.assign(a, meta); write(db); }
  });
}
