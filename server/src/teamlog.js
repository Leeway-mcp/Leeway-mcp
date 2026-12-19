// Team log: the shapes every team signature is made over, the roster hash, and an offline reader of the ledger's team
// entries (`leeway-mcp team log`, `leeway-mcp team log verify <ledger.jsonl>`).
//
// This module imports nothing of Leeway's configuration, so a ledger export can be checked on any machine with the file
// alone: the hash chain, who voted on what, and every key-signed vote's Ed25519 signature against the public key the
// roster recorded in the ledger at the time (roster_changed entries carry the approvers' public keys). Telegram votes
// are the server's HMAC attestations (keyed by the bot token) and cannot be checked offline: they are listed as such.
//
// Ledger entries read here (written by policy.js, approvals.js and team.js):
//   roster_changed   {version, hash, prevRoster, quorum, approvers: [{id, name, publicKey, telegram?, roles, disabled}],
//                     change: {op, ...}, approval?: <request id>, proof?: {via: 'owner', sig}, by}
//   approval_quorum  {approval, paramsHash, need, useBy, agentId?}            a team request and what it needs
//   approval_vote    {subject, target, bound (the hash the vote covers), useBy?, approver, decision, via, sigHash, sig?, agentId?}
//                    (0.9 entries have no `bound`, `useBy` or `sig`: the approval_quorum entry gives an approval's hash)
//   approval_decided {approval, decision, by, useBy?, agentId?}
//   approver_disabled {approver, by}
//   vote_refused     {approval | target, approver?, reason, by}                a vote that was refused and why
import crypto from 'node:crypto';

/** The exit code `team log` returns: 0 verified, 1 a check failed, 2 consistent but the genesis owner signature was not checked. */
export const exitCodeOf = (log) => (!log.ok ? 1 : log.anchor === 'unverified' ? 2 : 0);

/** Canonical JSON (sorted keys, no whitespace): what is signed and hashed. */
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
/** The ledger's entry hash: SHA-256 of the canonical entry without its `hash` field (policy.js hashOf). */
export const entryHash = ({ hash, ...rest }) => crypto.createHash('sha256').update(canonicalEntry(rest)).digest('hex');
// policy.js canonicalises `undefined` as JSON.stringify does (the key is dropped); entries never carry undefined
const canonicalEntry = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalEntry(v[k])}`).join(',')}}`
  : JSON.stringify(v));
export const GENESIS = '0'.repeat(64);

/** What an approver signs for one decision (team.js castVote): the same object for every subject. */
export function votePayload({ subject, id, hash, useBy, decision, approver, via, tg = null }) {
  return { t: 'leeway-team-vote', v: 1, subject: String(subject), id: String(id), hash: String(hash), useBy: useBy == null ? null : String(useBy), decision: decision === 'approve' ? 'approve' : 'deny', approver: String(approver), via: String(via), ...(tg != null && { tg: String(tg) }) };
}
/** The ledger's short hash of a signature (never the Telegram attestation itself). */
export const sigHash = (sig) => sha256(String(sig)).slice(0, 16);

/** The roster fields the hash covers: identity, key, Telegram id, roles and status; never timestamps or 0.9 proofs. */
export const rosterEntryView = (a) => ({ id: String(a.id), name: a.name == null ? String(a.id) : String(a.name), publicKey: String(a.publicKey), telegram: a.telegram == null ? null : String(a.telegram), roles: [...(a.roles ?? [])].map(String).sort(), disabled: Boolean(a.disabled) });
/**
 * The roster hash: SHA-256 over the canonical roster (version, quorum text, every approver's identity, key, Telegram id,
 * roles and status, sorted by id). Recorded in the ledger (roster_changed); a registry file that hashes differently is
 * not the roster the team agreed on.
 */
export function rosterHash({ version, quorum, approvers }) {
  return sha256(canonical({ t: 'leeway-roster', v: 1, version: Number(version), quorum: String(quorum ?? ''), approvers: [...approvers].map(rosterEntryView).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) }));
}
/** What the owner signs for the first roster (genesis), and what `team log` checks it against. */
export const rosterPayload = (r) => ({ t: 'leeway-roster', v: 1, version: Number(r.version), hash: String(r.hash), prevRoster: r.prevRoster ?? null, quorum: String(r.quorum ?? ''), approvers: [...r.approvers].map(rosterEntryView).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) });

export const fingerprint = (b64) => { try { return sha256(Buffer.from(String(b64).trim(), 'base64')).toUpperCase().slice(0, 16).match(/../g).join(':'); } catch { return '?'; } };

function publicKeyOf(b64) {
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(String(b64), 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch { return null; }
}
function verifyEd25519(payload, key, sig) {
  try { return Boolean(key) && crypto.verify(null, Buffer.from(canonical(payload)), key, Buffer.from(String(sig), 'base64')); } catch { return false; }
}

/** Parses a ledger export: JSONL text, a JSON array, or an array of entries. */
export function parseLedger(input) {
  if (Array.isArray(input)) return input;
  const text = String(input ?? '').replace(/^\uFEFF/, '').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split('\n').filter((s) => s.trim()).map((s) => JSON.parse(s));
}

/**
 * Reads the team entries of a ledger (entries as parseLedger gives them) and checks what can be checked offline.
 * @returns {{chain: {ok: boolean, entries: number, firstBadSeq?: number, error?: string, head: string},
 *            rosters: object[], requests: object[], votes: object[], refused: object[], summary: object}}
 */
export function readTeamLog(entries, { ownerKey = null, denyVeto = true, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  // the hash chain, like policy.js verifyLedger; a bad seq is named only when it is an integer (never the entry's own text)
  const chain = { ok: true, entries: list.length, head: GENESIS };
  let prev = GENESIS;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const why = !e || typeof e !== 'object' ? 'entry is not an object' : e.seq !== i + 1 ? `expected seq ${i + 1}, found ${Number.isSafeInteger(e.seq) ? e.seq : 'a seq that is not an integer'}` : e.prev !== prev ? 'prev does not match the hash of the previous entry' : e.hash !== entryHash(e) ? 'hash does not match the entry' : null;
    if (why) { Object.assign(chain, { ok: false, firstBadSeq: i + 1, error: why, head: prev }); break; }
    prev = e.hash; chain.head = prev;
  }
  const ok = chain.ok ? list : list.slice(0, (chain.firstBadSeq ?? 1) - 1);
  const t = walkTeamEntries(ok, { ownerKey, denyVeto, unchecked: !ownerKey });
  const reqs = t.requests;
  const { rosters, votes, refused, disabled } = t;
  // which rosters are in the chain, and which an owner-signed later version superseded (shown, but not a failure: the
  // owner checked the roster and signed what counts). Without an owner key the signatures are not checked: a signed
  // version supersedes provisionally and the log exits 2 (unverified)
  const walk = rosterChainWalk(rosters, { keyed: Boolean(ownerKey), unchecked: !ownerKey });
  rosters.forEach((r, i) => { r.status = walk.status[i]; if (walk.status[i] === 'superseded') r.supersededBy = rosters[walk.reset]?.version ?? null; });
  const summary = {
    rosters: rosters.length, rosterChecksFailed: rosters.filter((r) => r.status !== 'superseded').flatMap((r) => r.checks).filter((c) => c.ok === false).length,
    superseded: rosters.filter((r) => r.status === 'superseded').length, ignoredRosters: t.ignoredRosters.length,
    requests: reqs.length, decided: reqs.filter((r) => r.decision).length,
    votes: votes.length, verified: votes.filter((v) => v.signature === 'verified').length, attested: votes.filter((v) => v.signature === 'attested').length, invalid: votes.filter((v) => v.signature === 'invalid').length, unverifiable: votes.filter((v) => v.signature === 'unverifiable').length,
    refused: refused.length, disabled: disabled.length,
  };
  // `ok` is internal consistency; `anchor` says whether the ledger is bound to your owner (verified only with --owner-key)
  // the roster in force descends from a later version signed with the given owner key (`team sign`): what binds the
  // ledger to the owner then, whatever key signed the first roster
  const signedReset = walk.reset > 0 && rosters[walk.reset]?.ownerSigned === true;
  return { chain, rosters, ignoredRosters: t.ignoredRosters, requests: reqs, votes, refused, disabled, summary, anchor: t.anchor, signedReset, ok: chain.ok && summary.invalid === 0 && summary.rosterChecksFailed === 0, now };
}

/**
 * The parameters of a roster change request (team.js proposeRosterChange) that a roster_changed entry carries out, and
 * their hash (approvals.js hashParams over the same canonical JSON): what the approvers' votes are bound to. A vote on
 * one roster change therefore never counts for another one.
 */
export const rosterParamsHash = (e) => sha256(canonical({ kind: 'roster', version: e.version, prevRoster: e.prevRoster ?? null, nextRoster: e.rosterHash, change: e.change ?? null }));
// the roster's own quorum rules as written by team.js formatQuorum (key=N[@role][ via:key];...), parsed without Leeway's configuration
const RULE_RE = /^([a-z0-9:._-]+)=(\d{1,2})(?:@([a-z0-9][a-z0-9_-]{0,31}))?(?: via:key)?$/;
const quorumOf = (text) => String(text ?? '').split(';').map((s) => s.trim()).filter(Boolean).map((s) => RULE_RE.exec(s)).filter(Boolean).map((m) => ({ key: m[1], n: Number(m[2]), role: m[3] ?? null }));
/**
 * What a change of roster `before` needs at the least (team.js rosterRequirement): every rule of that roster's quorum,
 * counted with key-signed votes, and at least two approvers when it has two active. The requirement recorded with the
 * request (approval_quorum) can raise it (rules the environment added), never lower it.
 */
export function rosterNeedOf(before, recorded = [], disabledIds = new Set()) {
  const active = (before?.approvers ?? []).filter((a) => !a.disabled && !disabledIds.has(a.id)).length;
  const m = new Map();
  for (const r of [...quorumOf(before?.quorum), { key: 'default', n: Math.min(2, Math.max(1, active)), role: null }, ...(Array.isArray(recorded) ? recorded : [])]) {
    if (!r || typeof r.key !== 'string' || !(Number(r.n) >= 1)) continue;
    const id = `${r.key}@${r.role ?? ''}`;
    m.set(id, { key: r.key, n: Math.max(Number(r.n), m.get(id)?.n ?? 0), role: r.role ?? null });
  }
  return [...m.values()];
}

/** The highest roster version Leeway reads as one (a larger number in a roster entry is not a version: it is ignored). */
export const MAX_ROSTER_VERSION = 1e9;
export const rosterVersionOk = (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_ROSTER_VERSION;
/**
 * A `team sign` entry (an owner-signed later version): the roster in force from there on whatever its version, for the
 * server (policy.js ingest) and the chain check alike. Whether its signature verifies is the chain check's business.
 */
export const isSignEntry = (e) => e?.kind === 'roster_changed' && e.change?.op === 'sign' && e.proof?.via === 'owner' && typeof e.proof.sig === 'string';

/**
 * Reads the team entries of a ledger, in order (their hash chain checked by the caller): every roster with its checks,
 * the requests, the votes with their signatures checked, the refused votes and the disabled approvers. The offline team
 * log and the live server (team.js, policy.js) use this same reader, so what `team log` shows is what the server enforces.
 *
 * Each roster gets `checks` and `ownerSigned` (its owner signature verifies against `ownerKey`, the owner key in force:
 * never against an owner key it replaced, which nothing in the ledger or the owner state proves was the owner's). A
 * roster is trusted when its hash and its place in the chain are right and it is signed with the owner key, or it is a
 * later version that the roster before it approved with key-signed votes bound to this exact change (rosterChainWalk).
 *
 * A roster the owner signed after the first one (`team sign`) names an earlier roster entry as its previous roster and
 * takes a version above every roster that counted before it (`approvedVersion`): entries nobody approved never use up
 * version numbers, and an owner signature from the past cannot be appended again to bring back an older roster.
 * `denyVeto`: one verified deny by an active approver of the roster before a change keeps that change from counting (the
 * server's LEEWAY_QUORUM_DENY_VETO, on by default). Without it, an approver's verified deny takes their approve away (as
 * the live tally does). A deny decision line alone proves nothing and is shown only.
 * `unchecked` (offline, no owner key given): a signature that was not checked counts provisionally (`team log` exits 2).
 */
export function walkTeamEntries(entries, { ownerKey = null, denyVeto = true, unchecked = false } = {}) {
  const ownerPub = ownerKey ? publicKeyOf(ownerKey) : null;
  // rosters in order; the roster in force at a seq is the latest roster_changed before it
  const rosters = [], ignoredRosters = [];
  let anchor = 'none'; // verified | wrong-key | unverified | none: the genesis owner signature
  // `maxVersion`: the version of the roster in force as policy.js ingest reads it (the highest version, or an owner-signed
  // `team sign` entry whatever its version). `approvedVersion`: the highest version of a roster that counted so far (the
  // chain as rosterChainWalk walks it, with the owner key in force); `lastGood`: whether the roster just before counted
  let maxVersion = 0, approvedVersion = 0, lastGood = false;
  const seenHashes = new Set();
  const rosterAt = (seq) => { let r = null; for (const x of rosters) { if (x.seq < seq) r = x; else break; } return r; };
  const requests = new Map(), votes = [], refused = [], disabled = [];
  const needOf = (id) => requests.get(id);
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== 'object') continue;
    if (e.kind === 'roster_changed') {
      // an entry without an integer version or a roster hash is not read as a roster by the server (policy.js ingest),
      // nor by older versions: listed, never part of the chain
      if (!Number.isInteger(e.version) || typeof e.rosterHash !== 'string') { ignoredRosters.push({ seq: e.seq, at: e.at, why: 'no integer version or roster hash: not a roster entry Leeway reads' }); continue; }
      const list = Array.isArray(e.approvers) ? e.approvers : [];
      let views = [];
      try { views = list.map(rosterEntryView); } catch { views = []; }
      const r = { seq: e.seq, at: e.at, version: e.version, hash: String(e.rosterHash ?? ''), prevRoster: e.prevRoster ?? null, quorum: e.quorum ?? '', approvers: views, change: e.change ?? null, approval: e.approval ?? null, by: e.by ?? null, checks: [], ownerSigned: false, ownerSig: 'none' };
      let want = null;
      try { want = Array.isArray(e.approvers) && Number.isInteger(e.version) ? rosterHash({ version: r.version, quorum: r.quorum, approvers: r.approvers }) : null; } catch { want = null; }
      r.checks.push({ name: 'roster hash', ok: want != null && want === r.hash, detail: want == null ? 'the entry carries no complete roster' : want === r.hash ? r.hash.slice(0, 16) : `recorded ${String(r.hash).slice(0, 16)}, computed ${want.slice(0, 16)}` });
      const before = rosters.at(-1);
      // an owner signature over this roster and its place in the chain (rosterPayload carries version and prevRoster),
      // checked against the owner key in force only
      const signed = e.proof?.via === 'owner' && typeof e.proof.sig === 'string';
      const good = signed ? (ownerPub ? verifyEd25519(rosterPayload({ ...r, hash: r.hash }), ownerPub, e.proof.sig) : null) : undefined;
      r.ownerSigned = good === true;
      r.ownerSig = !signed ? 'none' : good === null ? 'unchecked' : good ? 'current' : 'bad';
      // the chain: the genesis is v1 with no previous roster; a version the team approved names the previous entry's roster
      // hash and is the next version; a version the owner signed (`team sign`) names an earlier roster entry and is above
      // every version that counted before it (versions nobody approved do not count: they can never block a recovery)
      const asSigned = signed && good !== false;
      const capOk = rosterVersionOk(r.version);
      let prevOk, nextOk, expect;
      if (!before) { prevOk = r.prevRoster === null; nextOk = r.version === 1; expect = 'v1'; }
      else if (asSigned) { prevOk = typeof r.prevRoster === 'string' && seenHashes.has(r.prevRoster); nextOk = r.version > approvedVersion; expect = `above v${approvedVersion}, the last version that counted`; }
      else { prevOk = before.hash === r.prevRoster; nextOk = r.version === before.version + 1 && r.version > maxVersion; expect = `v${before.version + 1}${before.version + 1 <= maxVersion ? `, above v${maxVersion}` : ''}`; }
      const chained = prevOk && nextOk && capOk;
      r.checks.push({ name: 'chained to the previous roster', ok: chained, detail: `${before ? `v${before.version} -> v${capOk ? r.version : '?'}` : 'genesis'}${!prevOk ? (before && asSigned ? ' · does not name an earlier roster entry' : ' · does not name the previous roster entry') : ''}${!capOk ? ` · v${r.version} is not a roster version Leeway reads (1 to ${MAX_ROSTER_VERSION})` : !nextOk ? ` · not the next version (expected ${expect})` : ''}` });
      // as policy.js ingest reads the roster in force: a `team sign` entry is in force whatever its version (when it does
      // not verify, the chain fails at it anyway)
      if (capOk) maxVersion = isSignEntry(e) ? r.version : Math.max(maxVersion, r.version);
      const sigDetail = () => (good === null ? 'NOT CHECKED: pass --owner-key <public key> to check it'
        : good ? 'verified against the given owner key'
        : 'does not verify against the given owner key: signed with another key (an owner key from before a rotation or an owner-state reset, the first owner key arriving after the opt-out, or not your owner\'s)');
      // the genesis owner signature is the only thing that binds a ledger to a team: a self-consistent ledger can be
      // fabricated with any keys. Without a pinned owner key it is reported as unverified (never as checked)
      if (!before) {
        if (signed) { anchor = good === null ? 'unverified' : good ? 'verified' : 'wrong-key'; r.checks.push({ name: 'owner signature', ok: good, detail: sigDetail() }); }
        else { anchor = 'none'; r.checks.push({ name: 'owner signature', ok: null, detail: 'the first roster is not owner-signed (no owner key at team init): nothing binds this ledger to a team beyond its contents' }); }
      } else if (signed && good !== false) {
        // a later version the owner signed (`leeway-mcp team sign`: a roster the owner checked, signed with an owner key)
        if (good === null && anchor === 'verified') anchor = 'unverified';
        r.checks.push({ name: 'owner signature', ok: good, detail: sigDetail() });
      } else if (signed) r.checks.push({ name: 'owner signature', ok: false, detail: sigDetail() });
      if (before && !r.ownerSigned && !(signed && good === null)) {
        if (r.approval) {
          // the votes that carried this change: key-signed, bound to this very change (the request's parameter hash), by
          // active approvers of the roster before it, counted per rule of what that roster needs (N distinct voters holding
          // the role), as the live tally does
          const bound = rosterParamsHash(e);
          const req = needOf(r.approval);
          const off = new Set(disabled.filter((d) => d.seq < r.seq).map((d) => d.approver));
          const activeBefore = (id) => !off.has(id) && before.approvers.some((a) => a.id === id && !a.disabled);
          const vs = votes.filter((v) => v.subject === 'approval' && v.target === r.approval && v.decision === 'approve' && v.signature === 'verified' && v.bound === bound);
          // a verified deny by an active approver of that roster: with the deny veto it denies the change; without it, that
          // approver's approve does not count (the live tally)
          const deniers = [...new Set(votes.filter((v) => v.subject === 'approval' && v.target === r.approval && v.decision === 'deny' && v.signature === 'verified').map((v) => v.approver))].filter(activeBefore);
          const voters = [...new Set(vs.map((v) => v.approver))].filter(activeBefore).filter((id) => !deniers.includes(id));
          const roleOf = (id) => before.approvers.find((a) => a.id === id)?.roles ?? [];
          const need = req?.need?.length ? rosterNeedOf(before, req.need, off) : null;
          const short = (need ?? []).filter((n) => voters.filter((id) => !n.role || roleOf(id).includes(String(n.role))).length < (Number(n.n) || 1));
          const boundOk = req?.paramsHash === bound;
          const vetoBy = denyVeto ? deniers : [];
          const approvedVoters = new Set(vs.map((v) => v.approver).filter((id) => !deniers.includes(id)));
          const ok = voters.length > 0 && voters.length === approvedVoters.size && need != null && boundOk && short.length === 0 && vetoBy.length === 0;
          r.checks.push({ name: 'approved by the previous roster', ok, detail: `${voters.length} verified key vote(s): ${voters.join(', ') || 'none'}${need ? ` · needs ${need.map((n) => `${n.key}=${n.n}${n.role ? `@${n.role}` : ''}`).join(';')}` : ' · no recorded requirement'}${req && !boundOk ? ' · the request is for another change' : ''}${short.length ? ` · short: ${short.map((n) => `${n.key}${n.role ? `@${n.role}` : ''}`).join(', ')}` : ''}${vetoBy.length ? ` · denied by ${vetoBy.join(', ')} (deny veto)` : !denyVeto && deniers.length ? ` · denied by ${deniers.join(', ')} (their approve does not count)` : ''}` });
        } else r.checks.push({ name: 'approved by the previous roster', ok: false, detail: 'no request recorded for this change' });
      }
      // whether this roster counts, as rosterChainWalk decides it (the owner key in force; offline, `unchecked`): what the
      // next owner-signed version must be above
      const placed = r.checks[0].ok === true && chained;
      const countsNow = placed && (r.ownerSigned || (unchecked && good === null && signed) || (!before && !ownerPub && good !== false) || (before && lastGood && r.checks.find((c) => c.name === 'approved by the previous roster')?.ok === true));
      if (countsNow) approvedVersion = Math.max(approvedVersion, r.version);
      lastGood = Boolean(countsNow);
      if (typeof r.hash === 'string') seenHashes.add(r.hash);
      rosters.push(r);
      continue;
    }
    if (e.kind === 'approval_quorum' && typeof e.approval === 'string') {
      // the first record of an id stands (as policy.js ledgerQuorumNeed reads it)
      if (!requests.has(e.approval)) requests.set(e.approval, { seq: e.seq, at: e.at, id: e.approval, paramsHash: e.paramsHash, useBy: e.useBy ?? null, need: Array.isArray(e.need) ? e.need : [], agentId: e.agentId ?? null, decision: null, votes: [] });
      continue;
    }
    if (e.kind === 'approval_vote' && typeof e.target === 'string') {
      const r = rosterAt(e.seq);
      const ap = r?.approvers.find((a) => a.id === e.approver) ?? null;
      const v = { seq: e.seq, at: e.at, subject: e.subject, target: e.target, approver: String(e.approver), decision: e.decision, via: e.via, agentId: e.agentId ?? null, roster: r?.version ?? null, signature: 'unverifiable', detail: '', bound: typeof e.bound === 'string' ? e.bound : needOf(e.target)?.paramsHash ?? null };
      if (e.via === 'telegram') { v.signature = 'attested'; v.detail = 'Telegram attestation (server HMAC): not checkable offline'; }
      else if (typeof e.sig !== 'string') v.detail = 'no signature in the ledger (0.9 entry)';
      else if (sigHash(e.sig) !== e.sigHash) { v.signature = 'invalid'; v.detail = 'sig does not match sigHash'; }
      else if (!r) v.detail = 'no roster recorded before this vote';
      else if (!ap) { v.signature = 'invalid'; v.detail = `${e.approver} is not in roster v${r.version}`; }
      else if (ap.disabled) { v.signature = 'invalid'; v.detail = `${e.approver} was disabled in roster v${r.version}`; }
      else if ((e.useBy === undefined || typeof e.bound !== 'string') && !(e.subject === 'approval' && needOf(e.target))) v.detail = 'the hash or use-by time the vote covers is not in the ledger (0.9 entry)';
      else {
        const useBy = e.useBy !== undefined ? e.useBy : needOf(e.target)?.useBy ?? null;
        const bound = typeof e.bound === 'string' ? e.bound : needOf(e.target)?.paramsHash;
        const good = verifyEd25519(votePayload({ subject: e.subject, id: e.target, hash: bound, useBy, decision: e.decision, approver: e.approver, via: 'key' }), publicKeyOf(ap.publicKey), e.sig);
        v.signature = good ? 'verified' : 'invalid';
        v.detail = good ? `Ed25519 by ${e.approver} (${fingerprint(ap.publicKey)})` : 'signature does not verify against the roster key';
      }
      votes.push(v);
      needOf(e.target)?.votes.push(v);
      continue;
    }
    // a decision line is shown, never counted: a deny counts only as verified key votes (above)
    if (e.kind === 'approval_decided' && typeof e.approval === 'string') { const q = needOf(e.approval); if (q && !q.decision) q.decision = { seq: e.seq, at: e.at, decision: e.decision, by: e.by ?? null }; continue; }
    if (e.kind === 'approver_disabled' && typeof e.approver === 'string') { disabled.push({ seq: e.seq, at: e.at, approver: e.approver, by: e.by ?? null }); continue; }
    if (e.kind === 'vote_refused') refused.push({ seq: e.seq, at: e.at, target: e.approval ?? e.target ?? null, approver: e.approver ?? null, reason: e.reason ?? null, by: e.by ?? null, dropped: e.dropped ?? null });
  }
  return { rosters, ignoredRosters, requests: [...requests.values()], votes, refused, disabled, anchor, approvedVersion, maxVersion };
}

/**
 * The roster chain, as the server enforces it (team.js) and `team log` shows it. In ledger order, a roster is `good` when
 * its hash and its place in the chain are right and
 *   - it is signed with an owner key (walkTeamEntries `ownerSigned`): the owner checked it, so it counts whatever came
 *     before it (`team sign`); every roster before it that failed is `superseded` (shown, not a failure any more);
 *   - or it is the first roster and no owner key is in force (`keyed` false: the documented opt-out, nothing to check it
 *     against);
 *   - or the roster just before it is good and approved it (votes bound to this change, what that roster needs).
 * Anything else is `bad`. A bad roster after the last owner-signed one makes the team refuse: `problem` is the first such
 * roster ({version, seq, check, why, lastGood}), `lastGood` the index of the roster in force before it (-1: none).
 * `unchecked` (offline, no owner key given): a signature that was not checked supersedes provisionally. `anyFirst` (what
 * `team sign` offers when nothing verifies under an owner key): the first roster counts whatever its signature.
 * @returns {{status: ('good'|'bad'|'superseded')[], problem: object|null, good: number, reset: number}}
 */
export function rosterChainWalk(rosters, { keyed, unchecked = false, anyFirst = false } = {}) {
  const check = (r, name) => r.checks.find((c) => c.name === name);
  const okOf = (r, name) => check(r, name)?.ok === true;
  const fail = (r, name) => r.checks.find((c) => c.name === name && c.ok !== true);
  const signedOk = (r) => r.ownerSigned || (unchecked && r.ownerSig === 'unchecked');
  const status = rosters.map(() => 'bad');
  let good = -1, reset = -1, firstBad = -1;
  rosters.forEach((r, i) => {
    const placed = okOf(r, 'roster hash') && okOf(r, 'chained to the previous roster');
    let ok = false;
    if (placed && signedOk(r)) { ok = true; reset = i; firstBad = -1; }
    else if (placed && i === 0 && !keyed && (anyFirst || check(r, 'owner signature')?.ok !== false)) ok = true;
    else if (placed && i > 0 && good === i - 1 && okOf(r, 'approved by the previous roster')) ok = true;
    if (ok) { status[i] = 'good'; good = i; } else if (firstBad < 0) firstBad = i;
  });
  for (let i = 0; i < reset; i++) if (status[i] === 'bad') status[i] = 'superseded';
  let problem = null;
  if (firstBad >= 0) {
    const r = rosters[firstBad];
    let bad = fail(r, 'roster hash') ?? fail(r, 'chained to the previous roster') ?? (firstBad > 0 ? r.checks.find((c) => c.name === 'owner signature' && c.ok === false) : undefined);
    if (!bad && firstBad === 0) {
      // the first roster, not signed with an owner key in force: refused when there is one
      const sig = check(r, 'owner signature');
      bad = sig?.ok === false ? sig : { name: 'owner signature', detail: 'the first roster is not signed with the owner key in force' };
    }
    if (!bad) {
      const ap = check(r, 'approved by the previous roster');
      bad = ap && ap.ok !== true ? ap : status[firstBad - 1] !== 'good' ? { name: 'approved by the previous roster', detail: `the roster before it (v${rosters[firstBad - 1].version}, ledger entry ${rosters[firstBad - 1].seq}) does not count itself` } : { name: 'approved by the previous roster', detail: 'neither approved by the roster before it nor signed with the owner key in force' };
    }
    problem = { version: r.version, seq: r.seq, check: bad.name, why: `${bad.name}: ${bad.detail}`, lastGood: good };
  }
  return { status, problem, good, reset };
}
/**
 * The live roster check (team.js, policy.js recordRosterChange): null when the chain verifies (rosterChainWalk), else
 * {version, seq, check, why, lastGood} for the first roster that fails after the last owner-signed one.
 */
export const rosterChainProblem = (rosters, { keyed }) => rosterChainWalk(rosters, { keyed }).problem;

/** What differs from roster `a` to roster `b` ({quorum, approvers}): one line per change, keys by fingerprint. */
export function rosterDiff(a, b) {
  const out = [];
  if (String(a?.quorum ?? '') !== String(b?.quorum ?? '')) out.push(`quorum ${a?.quorum || '(none)'} -> ${b?.quorum || '(none)'}`);
  const A = new Map((a?.approvers ?? []).map((x) => [x.id, x])), B = new Map((b?.approvers ?? []).map((x) => [x.id, x]));
  for (const [id, y] of B) {
    const x = A.get(id);
    if (!x) { out.push(`${id}: ADDED${y.disabled ? ' (disabled)' : ''}, key ${fingerprint(y.publicKey)}${y.roles?.length ? `, roles ${y.roles.join(',')}` : ''}${y.telegram ? `, telegram ${y.telegram}` : ''}`); continue; }
    if (x.publicKey !== y.publicKey) out.push(`${id}: KEY CHANGED ${fingerprint(x.publicKey)} -> ${fingerprint(y.publicKey)}`);
    if (Boolean(x.disabled) !== Boolean(y.disabled)) out.push(`${id}: ${y.disabled ? 'disabled' : 'ENABLED AGAIN'}`);
    if ([...(x.roles ?? [])].sort().join(',') !== [...(y.roles ?? [])].sort().join(',')) out.push(`${id}: roles ${(x.roles ?? []).join(',') || '(none)'} -> ${(y.roles ?? []).join(',') || '(none)'}`);
    if (String(x.telegram ?? '') !== String(y.telegram ?? '')) out.push(`${id}: TELEGRAM CHANGED ${x.telegram ?? '(none)'} -> ${y.telegram ?? '(none)'}`);
    if (String(x.name ?? x.id) !== String(y.name ?? y.id)) out.push(`${id}: name "${x.name ?? x.id}" -> "${y.name ?? y.id}"`);
  }
  for (const [id, x] of A) if (!B.has(id)) out.push(`${id}: REMOVED (key ${fingerprint(x.publicKey)})`);
  return out;
}

const t = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 19);
/** The team log as text lines, newest last. */
export function formatTeamLog(log, { limit = 200 } = {}) {
  const out = [];
  out.push(`ledger: ${log.chain.entries} entries, chain ${log.chain.ok ? 'ok' : `BROKEN at entry ${log.chain.firstBadSeq} (${log.chain.error})`}, head ${log.chain.head.slice(0, 16)}…`);
  for (const r of log.rosters) {
    out.push(`${t(r.at)}  roster v${r.version}  ${r.hash.slice(0, 16)}…  ${r.change ? describeChange(r.change) : 'genesis'}${r.approval ? ` (request ${r.approval})` : ''}${r.by ? ` by ${r.by}` : ''}`);
    out.push(`    quorum ${r.quorum || '(none)'} · approvers ${r.approvers.map((a) => `${a.id}${a.disabled ? ' (disabled)' : ''}${a.roles.length ? ` [${a.roles.join(',')}]` : ''}`).join(', ')}`);
    for (const c of r.checks) out.push(`    ${c.ok === true ? '✓' : c.ok === false ? '✕' : '-'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
    // a roster that failed, but an owner-signed later version replaced the chain after it: shown, not a failure
    if (r.status === 'superseded') out.push(`    - superseded: the owner signed roster v${r.supersededBy ?? '?'} after it; this version never counted and does not fail the log`);
  }
  for (const g of log.ignoredRosters ?? []) out.push(`${t(g.at)}  roster entry (ledger entry ${g.seq}) ignored: ${g.why}`);
  const rows = [];
  for (const q of log.requests) {
    rows.push({ seq: q.seq, line: `${t(q.at)}  request ${q.id}${q.agentId ? ` (agent ${q.agentId})` : ''}  needs ${q.need.map((n) => `${n.key}=${n.n}${n.role ? `@${n.role}` : ''}${n.via === 'key' ? ' via:key' : ''}`).join(';') || '?'}${q.useBy ? `  use by ${t(q.useBy)}` : ''}` });
    for (const v of q.votes) rows.push({ seq: v.seq, line: `${t(v.at)}    ${v.decision === 'approve' ? 'approve' : 'deny   '} by ${v.approver} via ${v.via}  ${v.signature}${v.detail ? ` (${v.detail})` : ''}` });
    if (q.decision) rows.push({ seq: q.decision.seq, line: `${t(q.decision.at)}    decided: ${q.decision.decision}${q.decision.by ? ` by ${q.decision.by}` : ''}` });
  }
  for (const v of log.votes.filter((v) => v.subject !== 'approval')) rows.push({ seq: v.seq, line: `${t(v.at)}  ${v.subject} ${v.target}: ${v.decision} by ${v.approver} via ${v.via}  ${v.signature}${v.detail ? ` (${v.detail})` : ''}` });
  for (const d of log.disabled) rows.push({ seq: d.seq, line: `${t(d.at)}  approver ${d.approver} disabled${d.by ? ` by ${d.by}` : ''}` });
  for (const r of log.refused) rows.push({ seq: r.seq, line: `${t(r.at)}  vote refused${r.target ? ` on ${r.target}` : ''}${r.approver ? ` from ${r.approver}` : ''}: ${r.reason ?? '?'}${r.by ? ` (${r.by})` : ''}${r.dropped ? ` · +${r.dropped} more` : ''}` });
  rows.sort((a, b) => a.seq - b.seq);
  if (rows.length > limit) out.push(`… ${rows.length - limit} older line(s) not shown`);
  for (const r of rows.slice(-limit)) out.push(r.line);
  const s = log.summary;
  out.push(`votes: ${s.votes} (${s.verified} verified by key, ${s.attested} Telegram attestations, ${s.invalid} invalid, ${s.unverifiable} unverifiable) · requests ${s.requests} (${s.decided} decided) · rosters ${s.rosters}${s.rosterChecksFailed ? ` (${s.rosterChecksFailed} check(s) failed)` : ''}${s.superseded ? ` (${s.superseded} superseded by an owner-signed version)` : ''} · refused votes ${s.refused}`);
  if (!log.ok) out.push('PROBLEMS FOUND: see the lines marked invalid or ✕');
  else if (log.anchor === 'unverified') out.push('UNVERIFIED GENESIS: the ledger is internally consistent, but its first roster carries an owner signature that was NOT checked. Pass --owner-key <public key> to check this ledger belongs to your team (a self-consistent ledger can be fabricated with any keys)');
  else if (log.signedReset && log.anchor !== 'verified') out.push('OK: the roster in force descends from a version signed with your owner key (team sign); the versions before it are superseded. Every key-signed vote verifies against the roster in force when it was cast');
  else if (log.anchor === 'none') out.push('OK (internal consistency only): every key-signed vote verifies against the roster in force when it was cast; the first roster is not owner-signed, so nothing binds this ledger to a team');
  else out.push('OK: the first roster is signed by your owner key and every key-signed vote verifies against the roster in force when it was cast');
  return out;
}
export function describeChange(c) {
  if (!c || typeof c !== 'object') return 'change';
  if (c.op === 'add') return `add approver ${c.id}${c.name && c.name !== c.id ? ` ("${c.name}")` : ''}${c.roles?.length ? ` [${c.roles.join(',')}]` : ''}${c.telegram ? ` telegram ${c.telegram}` : ''}${c.publicKey ? ` key ${fingerprint(c.publicKey)}` : ''}`;
  if (c.op === 'remove') return `remove approver ${c.id}`;
  if (c.op === 'quorum') return `quorum -> ${c.quorum}`;
  if (c.op === 'init') return 'genesis';
  if (c.op === 'sign') return `signed by the owner${Number.isInteger(c.from) ? ` (the approvers and quorum of roster v${c.from}${Number.isInteger(c.entry) ? `, ledger entry ${c.entry}` : ''})` : ' (same approvers and quorum)'}`;
  return String(c.op ?? 'change');
}
