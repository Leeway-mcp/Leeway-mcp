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
//                    1.5.3 binds each roster entry to its place in its own ledger, by ledger entry hashes (which commit
//                    to the whole chain before them, so they are unique to one ledger and one position):
//                      owner-signed (team init, team sign): change.follows {seq, hash} (the last roster entry before
//                      it, null when none) and change.ledgerTip {seq, hash} (the ledger's last entry when the owner
//                      signed), both inside the signed payload (rosterPayloadV2);
//                      team-approved: change.base {seq, hash} (the roster entry it changes), inside the request's
//                      parameters the votes are bound to (rosterParamsHash)
//   approval_quorum  {approval, paramsHash, need, useBy, agentId?}            a team request and what it needs
//   approval_vote    {subject, target, bound (the hash the vote covers), useBy?, approver, decision, via, sigHash, sig?, agentId?}
//                    (0.9 entries have no `bound`, `useBy` or `sig`: the approval_quorum entry gives an approval's hash)
//   approval_decided {approval, decision, by, useBy?, agentId?}
//   approver_disabled {approver, by}
//   vote_refused     {approval | target, approver?, reason, by}                a vote that was refused and why
import crypto from 'node:crypto';

/** The exit code `team log` returns: 0 verified, 1 a check failed, 2 consistent but the genesis owner signature was not checked. */
export const exitCodeOf = (log) => (!log.ok ? 1 : log.anchor === 'unverified' || log.vetoUnchecked ? 2 : 0);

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

// Text that came from a ledger, a roster or a state file, as the CLI, doctor, the start WARNINGs and the owner alerts print
// it: every character a terminal or a chat would not show as a visible glyph of its own is shown as \uXXXX (\u{XXXXX}
// above U+FFFF), so an entry cannot redraw, hide or reorder what the owner reads: controls (C0, DEL, C1, ESC: Cc), format
// characters (Cf: bidirectional overrides and isolates, zero-width characters, the soft hyphen, BOM, tag characters,
// interlinear annotations), line and paragraph separators (Zl, Zp), private use (Co), unassigned code points (Cn), lone
// surrogates (Cs), every Default_Ignorable_Code_Point (variation selectors, combining grapheme joiner, Hangul fillers,
// Mongolian vowel separator and free variation selectors, Khmer inherent vowels), and the blanks that render as nothing
// (U+2800 Braille blank, U+3164 / U+FFA0 / U+115F / U+1160 Hangul fillers), named explicitly as well
const INVISIBLE = String.raw`\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e0fff}`;
const UNSAFE = new RegExp(`[\\p{Cc}${INVISIBLE}]`, 'gu');
// JSON.stringify already writes C0 controls and lone surrogates as \uXXXX (and the line breaks of its own layout must stay)
const UNSAFE_JSON = new RegExp(`[\\u007f-\\u009f${INVISIBLE}]`, 'gu');
const UNSAFE_ONE = new RegExp(`[\\p{Cc}${INVISIBLE}]`, 'u');
const esc4 = (c) => { const n = c.codePointAt(0); return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, '0')}`; };
/** True when `s` carries a character `printable` escapes (a control, format, invisible or unassigned character). */
export const hasUnprintable = (s) => UNSAFE_ONE.test(String(s ?? ''));
/** One line of untrusted text, safe to print to a terminal (every unsafe character as \uXXXX). */
export const printable = (s) => String(s ?? '').replace(UNSAFE, esc4);
/** Several lines of untrusted text: each line made printable, the line breaks kept. */
export const printableText = (s) => String(s ?? '').split('\n').map(printable).join('\n');
/** JSON for a terminal: what JSON.stringify leaves as it is (C1, bidirectional and zero-width characters) escaped too. */
// in JSON every character is written as UTF-16 \uXXXX escapes (a surrogate pair above U+FFFF), so the output stays JSON
const escJson = (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join('');
export const terminalJson = (v) => JSON.stringify(v, null, 2).replace(UNSAFE_JSON, escJson);

// a place in a ledger: {seq, hash} of one entry
const posOk = (p) => Boolean(p) && typeof p === 'object' && Number.isSafeInteger(p.seq) && p.seq >= 1 && typeof p.hash === 'string' && /^[0-9a-f]{64}$/.test(p.hash);
/**
 * The roster cut-over (1.5.3): the first entry leeway-mcp 1.5.3 writes to a ledger carries `rosterCutover: true` (a team
 * entry, or a start on a ledger that already has entries, gets a `roster_cutover` entry of its own instead). Roster entries in the format of 1.5.2 and earlier (an owner signature
 * over the roster only, a team change that names no ledger entry) count only before the FIRST such marker of a ledger. Only
 * its position matters: the first one wins and its content is never read, so one appended later (by anyone) changes
 * nothing, and one appended where there was none only makes the rule stricter. Moving it would rewrite the ledger before
 * it, which its hash chain and the copies of its head outside the state folder show (a rewind).
 */
export const CUTOVER_KIND = 'roster_cutover';
/** Whether a ledger entry is a roster cut-over marker (its own entry, or the field on the first entry 1.5.3 wrote). */
export const isCutoverMark = (e) => Boolean(e) && typeof e === 'object' && (e.kind === CUTOVER_KIND || e.rosterCutover === true);
/** What the owner signs for a deny veto setting (`team veto on|off`): the setting and the ledger entry it follows. */
export const vetoPayload = ({ veto, ledgerTip }) => ({ t: 'leeway-team-deny-veto', v: 1, veto: veto === 'off' ? 'off' : 'on', ledgerTip: ledgerTip && typeof ledgerTip === 'object' ? { seq: Number(ledgerTip.seq), hash: String(ledgerTip.hash) } : null });
/** A roster entry whose owner signature is in the 1.5.3 format: bound to its place in its ledger (change.ledgerTip). */
export const isBoundOwnerEntry = (e) => e?.kind === 'roster_changed' && e.proof?.via === 'owner' && typeof e.proof.sig === 'string' && Boolean(e.change) && typeof e.change === 'object' && !Array.isArray(e.change) && 'ledgerTip' in e.change;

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
/**
 * What the owner signed for the first roster up to 1.5.2 (genesis): roster content only, nothing that names the ledger.
 * Read for a ledger's first roster written before 1.5.3, and only before the ledger's first roster entry in the 1.5.3
 * format (walkTeamEntries); never written by 1.5.3 when an owner key signs.
 */
export const rosterPayload = (r) => ({ t: 'leeway-roster', v: 1, version: Number(r.version), hash: String(r.hash), prevRoster: r.prevRoster ?? null, quorum: String(r.quorum ?? ''), approvers: [...r.approvers].map(rosterEntryView).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) });
/** The domain tag of an owner signature over a roster bound to its ledger (1.5.3: `team init` and `team sign`). */
export const ROSTER_V2 = 'leeway-roster-v2';
/**
 * What the owner signs for a roster in 1.5.3 (`team init`, `team sign`): the roster, and `change` with its place in this
 * ledger: change.follows (the ledger entry {seq, hash} of the last roster entry before it, null when none) and
 * change.ledgerTip (the ledger's last entry {seq, hash} when the owner signed). A ledger entry hash commits to every entry
 * before it, so such a signature verifies at that one place of that one ledger: copied to another ledger, or appended
 * again later in the same ledger, it names entries that are not where it says.
 */
export const rosterPayloadV2 = (r) => ({ t: ROSTER_V2, version: Number(r.version), hash: String(r.hash), prevRoster: r.prevRoster ?? null, quorum: String(r.quorum ?? ''), approvers: [...r.approvers].map(rosterEntryView).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), change: r.change ?? null });

export const fingerprint = (b64) => { try { return sha256(Buffer.from(String(b64).trim(), 'base64')).toUpperCase().slice(0, 16).match(/../g).join(':'); } catch { return '?'; } };

// `canonical`: an approver key must be the canonical SPKI DER byte for byte, as team.js parsePublic requires (red team round 1, 39)
function publicKeyOf(b64, { canonical = true } = {}) {
  try {
    const der = Buffer.from(String(b64), 'base64');
    const k = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' && (!canonical || k.export({ format: 'der', type: 'spki' }).equals(der)) ? k : null;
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
  // where the roster in force comes from (checked with an owner key only): rests on 1.5.2-format entries or not
  const prov = ownerKey ? rosterProvenance(rosters, walk) : { legacy: false, entries: [] };
  return { chain, rosters, ignoredRosters: t.ignoredRosters, requests: reqs, votes, refused, disabled, summary, anchor: t.anchor, signedReset, cutover: t.cutover, vetoRecords: t.vetoRecords, vetoUnchecked: t.vetoUnchecked, legacyBound: prov.legacy, ok: chain.ok && summary.invalid === 0 && summary.rosterChecksFailed === 0, now };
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
/** A `team sign` entry (an owner-signed later version). Whether it counts is the chain check's business. */
export const isSignEntry = (e) => e?.kind === 'roster_changed' && e.change?.op === 'sign' && e.proof?.via === 'owner' && typeof e.proof.sig === 'string';

// What a roster entry must look like for Leeway to read it at all; anything else is shown as ✕ invalid (never counted)
const strs = (x) => Array.isArray(x) && x.every((s) => typeof s === 'string');
function entryShapeProblem(e) {
  if (!Array.isArray(e.approvers) || e.approvers.some((a) => !a || typeof a !== 'object' || Array.isArray(a) || typeof a.id !== 'string' || (a.roles != null && !strs(a.roles)))) return 'approvers is not a list of approvers';
  if (typeof e.quorum !== 'string') return 'quorum is not text';
  if (e.prevRoster != null && typeof e.prevRoster !== 'string') return 'prevRoster is not a hash';
  if (e.approval != null && typeof e.approval !== 'string') return 'approval is not a request id';
  const c = e.change;
  if (c == null) return null;
  if (typeof c !== 'object' || Array.isArray(c)) return 'change is not an object';
  for (const k of ['op', 'id', 'name', 'publicKey', 'quorum']) if (c[k] != null && typeof c[k] !== 'string') return `change.${k} is not text`;
  if (c.roles != null && !strs(c.roles)) return 'change.roles is not a list of roles';
  for (const k of ['follows', 'ledgerTip', 'base']) if (c[k] != null && (typeof c[k] !== 'object' || Array.isArray(c[k]))) return `change.${k} is not a ledger entry`;
  return null;
}
// a rule of a recorded requirement, as approvals.js records it ({key, n, role?, via?})
const ruleOk = (n) => Boolean(n) && typeof n === 'object' && !Array.isArray(n) && typeof n.key === 'string' && Number.isSafeInteger(Number(n.n)) && Number(n.n) >= 1 && (n.role == null || typeof n.role === 'string');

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
 * Every link is bound to LEDGER ENTRY hashes (1.5.3), never to roster contents or version numbers, which can repeat:
 *   - an owner-signed roster (`team init`, `team sign`) carries in its signed payload the roster entry it follows (the
 *     last one before it in this ledger, or none) and the ledger's last entry when the owner signed (an entry of this
 *     ledger, at or after the one it follows). Copied from another ledger, or appended again in the same one, it does not
 *     verify where it lands;
 *   - a team-approved change names the roster entry it changes (change.base, in the parameters the votes are bound to):
 *     it must be the roster entry just before it, and the request and the votes must come after that entry in the ledger;
 *     the request is used once and before its use-by time.
 * Entries in the format of 1.5.2 and earlier (a first roster signed over its content only, changes that name no ledger
 * entry) count only before the ledger's roster cut-over (its first `roster_cutover` entry, which 1.5.3 writes the first
 * time it writes to the ledger or starts on it) and before the ledger's first owner-signed roster entry in the 1.5.3
 * format, whichever comes first: after either, every roster link is bound to this ledger. A 1.5.2-format owner signature
 * counts only on the first roster (1.5.2 had no `team sign`). A first roster without any owner signature is not affected
 * (it never counts with an owner key in force; without one nothing is checked).
 * Versions are labels: a team-approved version is the one after the version it changes; an owner-signed one is above every
 * version that counted before it (`approvedVersion`). Nothing else depends on them.
 * The deny veto of a change is the one in force where the change sits in the ledger: the latest `team_deny_veto` record
 * before it that is signed with `ownerKey` and placed in this ledger (its ledgerTip an entry of this ledger before it, at
 * or after the previous record), never today's setting; `denyVeto` is the setting where no such record precedes the change
 * (the live server: on with an owner key, the environment without one; offline: `--deny-veto`, on by default). With the
 * veto, one verified deny by an active approver of the roster before a change keeps that change from counting; without
 * it, an approver's verified deny takes their approve away (as the live tally does). A deny decision line alone proves
 * nothing and is shown only. Offline without an owner key (`unchecked`) a record counts provisionally (`vetoUnchecked`).
 * `unchecked` (offline, no owner key given): a signature that was not checked counts provisionally (`team log` exits 2).
 * `hashAt(seq)`: the ledger entry hash at a seq (the live server passes its verified chain); by default the entries given.
 * `otherKeys` ([{key, how, at}], `team sign` only): owner keys of the owner-state history, to say which one signed a
 * roster that the key in force did not (`sigKey`); never counted.
 */
export function walkTeamEntries(entries, { ownerKey = null, denyVeto = true, unchecked = false, hashAt = null, otherKeys = [] } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const ownerPub = ownerKey ? publicKeyOf(ownerKey, { canonical: false }) : null;
  const others = (Array.isArray(otherKeys) ? otherKeys : []).filter((k) => k && typeof k.key === 'string').map((k) => ({ ...k, pub: publicKeyOf(k.key, { canonical: false }) })).filter((k) => k.pub);
  let bySeq = null;
  const hashOf = typeof hashAt === 'function' ? hashAt : (seq) => {
    if (!bySeq) { bySeq = new Map(); for (const e of list) if (e && Number.isSafeInteger(e.seq) && typeof e.hash === 'string') bySeq.set(e.seq, e.hash); }
    return bySeq.get(seq);
  };
  // rosters in order; the roster in force at a seq is the latest roster_changed before it
  const rosters = [], ignoredRosters = [];
  let anchor = 'none'; // verified | wrong-key | unverified | none: the genesis owner signature
  // `maxVersion`: the highest version recorded (as 1.5.2 reads the roster in force). `approvedVersion`: the highest version
  // of a roster that counted so far (the chain as rosterChainWalk walks it, with the owner key in force); `lastGood`:
  // whether the roster just before counted. `boundFrom`: the seq of the first owner-signed roster entry in the 1.5.3
  // format; 1.5.2-format roster entries after it never count. `usedRequests`: requests a roster entry carried already
  let maxVersion = 0, approvedVersion = 0, lastGood = false, boundFrom = null;
  // `cutover`: the ledger's first roster_cutover entry ({seq, at}); `veto`: the deny veto record in force so far
  // ({value, seq, unchecked}); `vetoLast`: the seq a later record's ledgerTip must be at or after
  let cutover = null, veto = null, vetoLast = 1, vetoUnchecked = false;
  const vetoRecords = [];
  const usedRequests = new Set();
  const rosterAt = (seq) => { let r = null; for (const x of rosters) { if (x.seq < seq) r = x; else break; } return r; };
  const requests = new Map(), votes = [], refused = [], disabled = [];
  const needOf = (id) => requests.get(id);
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    // the first cut-over marker of the ledger; its content is never read and later ones change nothing
    // (a marker field on a roster entry itself, which 1.5.3 never writes, applies to that entry too: stricter only)
    if (isCutoverMark(e) && !cutover && Number.isSafeInteger(e.seq)) cutover = { seq: e.seq, at: typeof e.at === 'string' ? e.at : null };
    if (e.kind === CUTOVER_KIND) continue;
    // the owner's deny veto setting, as team.js ownerVetoSetting reads it, in ledger order: it decides the veto of the
    // changes after it (until the next record that counts)
    if (e.kind === 'team_deny_veto') {
      const tip = e.ledgerTip;
      const placed = posOk(tip) && tip.seq >= vetoLast && Number.isSafeInteger(e.seq) && tip.seq < e.seq && hashOf(tip.seq) === tip.hash;
      const shaped = (e.veto === 'on' || e.veto === 'off') && e.proof?.via === 'owner' && typeof e.proof.sig === 'string';
      const good = !placed || !shaped ? false : ownerPub ? verifyEd25519(vetoPayload(e), ownerPub, e.proof.sig) : unchecked ? null : false;
      vetoRecords.push({ seq: e.seq, at: e.at ?? null, veto: e.veto === 'off' ? 'off' : e.veto === 'on' ? 'on' : '?', status: good === true ? 'verified' : good === null ? 'unchecked' : 'ignored', why: good !== false ? '' : !shaped ? 'not a signed setting' : !placed ? 'not placed in this ledger after the previous setting' : 'its signature does not verify against the owner key' });
      if (good !== false) { veto = { value: e.veto, seq: e.seq, unchecked: good === null }; vetoLast = e.seq; }
      continue;
    }
    if (e.kind === 'roster_changed') {
      // an entry without an integer version or a roster hash is not read as a roster by the server (policy.js ingest),
      // nor by older versions: listed, never part of the chain
      if (!Number.isInteger(e.version) || typeof e.rosterHash !== 'string') { ignoredRosters.push({ seq: e.seq, at: e.at, why: 'no integer version or roster hash: not a roster entry Leeway reads' }); continue; }
      const shape = entryShapeProblem(e);
      let views = [];
      try { views = (Array.isArray(e.approvers) ? e.approvers : []).map(rosterEntryView); } catch { views = []; }
      const change = e.change && typeof e.change === 'object' && !Array.isArray(e.change) ? e.change : null;
      const r = { seq: e.seq, at: e.at, version: e.version, hash: String(e.rosterHash ?? ''), entryHash: typeof e.hash === 'string' ? e.hash : null, prevRoster: e.prevRoster ?? null, quorum: typeof e.quorum === 'string' ? e.quorum : '', approvers: views, change, approval: typeof e.approval === 'string' ? e.approval : null, by: e.by ?? null, checks: [], ownerSigned: false, ownerSig: 'none', sigKey: null, format: 1 };
      let want = null;
      try { want = !shape ? rosterHash({ version: r.version, quorum: r.quorum, approvers: r.approvers }) : null; } catch { want = null; }
      r.checks.push({ name: 'roster hash', ok: want != null && want === r.hash, detail: want == null ? 'the entry carries no complete roster' : want === r.hash ? r.hash.slice(0, 16) : `recorded ${String(r.hash).slice(0, 16)}, computed ${want.slice(0, 16)}` });
      if (shape) r.checks.push({ name: 'entry shape', ok: false, detail: `invalid entry: ${shape}` });
      const before = rosters.at(-1);
      const signed = e.proof?.via === 'owner' && typeof e.proof.sig === 'string';
      // the 1.5.3 formats: an owner signature bound to this ledger (change.ledgerTip), a team change naming the roster
      // entry it changes (change.base)
      const bound = signed && Boolean(change) && 'ledgerTip' in change;
      const based = !signed && Boolean(change) && 'base' in change;
      r.format = bound || based ? 2 : 1;
      // a 1.5.2-format owner signature or team change (a first roster with no owner signature at all is not one: it never
      // counts with an owner key in force), after the cut-over or after the first 1.5.3 owner signature: never counts
      const legacyKind = r.format === 1 && (signed || Boolean(before));
      const byOwner = boundFrom != null && (cutover == null || boundFrom < cutover.seq);
      const legacyLate = legacyKind && (boundFrom != null || cutover != null);
      if (legacyLate) r.checks.push({ name: 'roster format', ok: false, detail: `written in the format of Leeway 1.5.2 or earlier, which names no place in this ledger, ${byOwner ? `after the owner signed a roster in the 1.5.3 format (ledger entry ${boundFrom})` : `after the roster cut-over (ledger entry ${cutover.seq}: from the first time leeway-mcp 1.5.3 ran on this ledger, only roster entries bound to this ledger count)`}: never counts` });
      // the owner signature, checked against the owner key in force only (offline without a key: not checked)
      const payload = bound ? rosterPayloadV2(r) : rosterPayload(r);
      const good = signed ? (ownerPub ? verifyEd25519(payload, ownerPub, e.proof.sig) : null) : undefined;
      if (signed && good === false) for (const k of others) if (verifyEd25519(payload, k.pub, e.proof.sig)) { r.sigKey = { fingerprint: fingerprint(k.key), how: k.how ?? null, at: k.at ?? null }; break; }
      // a 1.5.2-format owner signature counts only on the first roster (it names no place in the ledger)
      const legacySigned = signed && !bound && Boolean(before);
      r.ownerSigned = good === true && !legacySigned;
      r.ownerSig = !signed ? 'none' : good === null ? 'unchecked' : good ? 'current' : r.sigKey ? 'earlier' : 'bad';
      // the chain, bound to ledger entries (see above); a 1.5.2-format change names the previous roster's content and
      // takes the next version
      const capOk = rosterVersionOk(r.version);
      const last = before ? { seq: before.seq, hash: before.entryHash } : null;
      let prevOk, nextOk, expect, why = '';
      if (bound) {
        const f = change.follows, tip = change.ledgerTip;
        const followsOk = last ? posOk(f) && f.seq === last.seq && f.hash === last.hash : f === null;
        const tipOk = posOk(tip) && tip.seq >= (last?.seq ?? 1) && tip.seq < r.seq && hashOf(tip.seq) === tip.hash;
        const prevRosterOk = r.prevRoster === (before ? before.hash : null);
        prevOk = followsOk && tipOk && prevRosterOk;
        nextOk = r.version > approvedVersion;
        expect = `above v${approvedVersion}, the last version that counted`;
        why = !followsOk ? (last ? ` · does not follow the last roster entry of this ledger (entry ${last.seq})` : ' · names a roster entry this ledger does not have before it') : !tipOk ? ' · not bound to this ledger: the ledger entry its signature names is not in this ledger before it' : !prevRosterOk ? ' · does not name the previous roster' : '';
      } else if (!before) { prevOk = r.prevRoster === null; nextOk = r.version === 1; expect = 'v1'; why = prevOk ? '' : ' · a first roster names no previous roster'; }
      else if (based) {
        const b = change.base;
        const baseOk = posOk(b) && b.seq === last.seq && b.hash === last.hash;
        prevOk = baseOk && before.hash === r.prevRoster;
        nextOk = r.version === before.version + 1;
        expect = `v${before.version + 1}`;
        why = !baseOk ? ` · changes ${posOk(b) ? `ledger entry ${b.seq}` : 'no ledger entry'}, not the roster entry just before it in this ledger (entry ${last.seq})` : prevOk ? '' : ' · does not name the previous roster entry';
      } else {
        prevOk = before.hash === r.prevRoster;
        nextOk = r.version === before.version + 1 && r.version > maxVersion;
        expect = `v${before.version + 1}${before.version + 1 <= maxVersion ? `, above v${maxVersion}` : ''}`;
        why = prevOk ? '' : ' · does not name the previous roster entry';
      }
      const chained = prevOk && nextOk && capOk;
      r.checks.push({ name: 'chained to the previous roster', ok: chained, detail: `${before ? `v${before.version} -> v${capOk ? r.version : '?'}` : 'genesis'}${why}${!capOk ? ` · v${r.version} is not a roster version Leeway reads (1 to ${MAX_ROSTER_VERSION})` : !nextOk ? ` · not the next version (expected ${expect})` : ''}` });
      if (capOk) maxVersion = Math.max(maxVersion, r.version);
      const sigDetail = () => (good === null ? 'NOT CHECKED: pass --owner-key <public key> to check it'
        : good ? 'verified against the given owner key'
        : r.sigKey ? `does not verify against the given owner key: it verifies with an earlier owner key of your owner state (${r.sigKey.fingerprint}${r.sigKey.how ? `, which entered it as: ${r.sigKey.how}` : ''}${r.sigKey.at ? ` at ${String(r.sigKey.at).slice(0, 16).replace('T', ' ')} UTC` : ''})`
        : 'does not verify against the given owner key: signed with another key (an owner key from before a rotation or an owner-state reset, the first owner key arriving after the opt-out, or not your owner\'s)');
      // the genesis owner signature binds a ledger to a team when nothing has been signed after it: a self-consistent
      // ledger can be fabricated with any keys. Without a pinned owner key it is reported as unverified (never as checked)
      if (!before) {
        if (signed) { anchor = good === null ? 'unverified' : good ? 'verified' : 'wrong-key'; r.checks.push({ name: 'owner signature', ok: good, detail: sigDetail() }); }
        else { anchor = 'none'; r.checks.push({ name: 'owner signature', ok: null, detail: 'the first roster is not owner-signed (no owner key at team init): nothing binds this ledger to a team beyond its contents' }); }
      } else if (legacySigned) r.checks.push({ name: 'owner signature', ok: false, detail: 'an owner signature in the format of Leeway 1.5.2 or earlier counts only on the first roster: it names no place in this ledger' });
      else if (signed) {
        // a later version the owner signed (`leeway-mcp team sign`: a roster the owner checked, signed with an owner key)
        if (good === null && anchor === 'verified') anchor = 'unverified';
        r.checks.push({ name: 'owner signature', ok: good, detail: sigDetail() });
      }
      let approvedOk = false;
      if (before && !signed) {
        if (r.approval) {
          // the votes that carried this change: key-signed, bound to this very change (the request's parameter hash, which
          // covers the roster entry it changes in the 1.5.3 format), cast after the request, by active approvers of the
          // roster before it, counted per rule of what that roster needs (N distinct voters holding the role), as the live
          // tally does. The request comes after the roster entry it changes, is used once and before its use-by time
          const paramsBound = rosterParamsHash(e);
          const req = needOf(r.approval);
          const reqAfter = Boolean(req) && Number(req.seq) > before.seq;
          const reused = usedRequests.has(r.approval);
          const useByT = req?.useBy != null ? Date.parse(req.useBy) : NaN;
          const timely = req?.useBy == null ? r.format === 1 : Number.isFinite(useByT) && Date.parse(r.at) <= useByT;
          const off = new Set(disabled.filter((d) => d.seq < r.seq).map((d) => d.approver));
          const activeBefore = (id) => !off.has(id) && before.approvers.some((a) => a.id === id && !a.disabled);
          const vs = votes.filter((v) => v.subject === 'approval' && v.target === r.approval && v.decision === 'approve' && v.signature === 'verified' && v.bound === paramsBound && reqAfter && v.seq > req.seq);
          // a verified deny by an active approver of that roster: with the deny veto it denies the change; without it, that
          // approver's approve does not count (the live tally)
          const deniers = [...new Set(votes.filter((v) => v.subject === 'approval' && v.target === r.approval && v.decision === 'deny' && v.signature === 'verified').map((v) => v.approver))].filter(activeBefore);
          const voters = [...new Set(vs.map((v) => v.approver))].filter(activeBefore).filter((id) => !deniers.includes(id));
          const roleOf = (id) => before.approvers.find((a) => a.id === id)?.roles ?? [];
          const need = req?.need?.length && !req.malformed ? rosterNeedOf(before, req.need, off) : null;
          const short = (need ?? []).filter((n) => voters.filter((id) => !n.role || roleOf(id).includes(String(n.role))).length < (Number(n.n) || 1));
          const boundOk = req?.paramsHash === paramsBound;
          // the deny veto in force where this change sits in the ledger (the owner's record before it), never today's
          const vetoOn = veto ? veto.value !== 'off' : Boolean(denyVeto);
          const vetoWhy = veto ? `the deny veto was ${veto.value} (owner setting at ledger entry ${veto.seq}${veto.unchecked ? ', its signature NOT CHECKED: pass --owner-key' : ''})` : null;
          if (!vetoOn && veto?.unchecked && deniers.length) vetoUnchecked = true;
          const vetoBy = vetoOn ? deniers : [];
          const approvedVoters = new Set(vs.map((v) => v.approver).filter((id) => !deniers.includes(id)));
          approvedOk = voters.length > 0 && voters.length === approvedVoters.size && need != null && boundOk && reqAfter && !reused && timely && short.length === 0 && vetoBy.length === 0;
          r.voters = voters;
          r.checks.push({ name: 'approved by the previous roster', ok: approvedOk, detail: `${voters.length} verified key vote(s): ${voters.join(', ') || 'none'}${need ? ` · needs ${need.map((n) => `${n.key}=${n.n}${n.role ? `@${n.role}` : ''}`).join(';')}` : req?.malformed ? ` · the request is invalid (${req.malformed})` : ' · no recorded requirement'}${req && !boundOk ? ' · the request is for another change' : ''}${req && !reqAfter ? ` · the request (ledger entry ${req.seq}) does not come after the roster entry it changes (entry ${before.seq})` : ''}${reused ? ' · the request was already used by an earlier roster entry' : ''}${req && !timely ? ' · recorded after the request\'s use-by time' : ''}${short.length ? ` · short: ${short.map((n) => `${n.key}${n.role ? `@${n.role}` : ''}`).join(', ')}` : ''}${vetoBy.length ? ` · denied by ${vetoBy.join(', ')} (deny veto${vetoWhy ? `: ${vetoWhy}` : ''})` : !vetoOn && deniers.length ? ` · denied by ${deniers.join(', ')} (their approve does not count${vetoWhy ? `; ${vetoWhy}` : ''})` : ''}` });
        } else r.checks.push({ name: 'approved by the previous roster', ok: false, detail: 'no request recorded for this change' });
      } else if (before && signed && good === false) r.checks.push({ name: 'approved by the previous roster', ok: false, detail: 'no request recorded for this change' });
      if (r.approval) usedRequests.add(r.approval);
      // whether this roster counts, as rosterChainWalk decides it (the owner key in force; offline, `unchecked`): what the
      // next owner-signed version must be above
      const placed = r.checks[0].ok === true && chained && !shape && !legacyLate;
      const countsNow = placed && (r.ownerSigned || (unchecked && good === null && signed && !legacySigned) || (!before && !ownerPub && good !== false) || (before && lastGood && approvedOk));
      if (countsNow) approvedVersion = Math.max(approvedVersion, r.version);
      lastGood = Boolean(countsNow);
      if (bound && boundFrom == null) boundFrom = r.seq;
      rosters.push(r);
      continue;
    }
    if (e.kind === 'approval_quorum' && typeof e.approval === 'string') {
      // the first record of an id stands (as policy.js ledgerQuorumNeed reads it); a requirement that is not a list of
      // rules makes the request invalid (shown, never counted)
      const need = Array.isArray(e.need) ? e.need.filter(ruleOk) : [];
      const malformed = !Array.isArray(e.need) || need.length !== e.need.length ? 'its recorded requirement is not a list of quorum rules' : null;
      if (!requests.has(e.approval)) requests.set(e.approval, { seq: e.seq, at: e.at, id: e.approval, paramsHash: e.paramsHash, useBy: typeof e.useBy === 'string' ? e.useBy : null, need, malformed, agentId: e.agentId ?? null, decision: null, votes: [] });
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
  return { rosters, ignoredRosters, requests: [...requests.values()], votes, refused, disabled, anchor, approvedVersion, maxVersion, boundFrom, cutover, vetoRecords, vetoUnchecked };
}

/**
 * Where the roster in force comes from, when the chain verifies (rosterChainWalk without a problem): the roster entries it
 * descends from, from the last owner-signed one (`reset`) to the one in force, each with how it counted. `legacy`: one of
 * them is in the format of 1.5.2 or earlier (an owner signature over the roster only, or a team change whose votes name
 * no ledger entry): such an entry, written before the roster cut-over, cannot be told apart from one copied in from
 * another ledger of the same owner before that point, so `team sign --rebind` offers to sign the roster in force bound to
 * this ledger. Empty without an owner-signed root (no owner key) or with a problem.
 * @returns {{legacy: boolean, entries: {seq, at, version, format, by, how, approvers}[]}}
 */
export function rosterProvenance(rosters, walk) {
  if (!walk || walk.problem || walk.reset < 0 || walk.good < walk.reset) return { legacy: false, entries: [] };
  const entries = rosters.slice(walk.reset, walk.good + 1).map((r, i) => ({
    seq: r.seq, at: r.at ?? null, version: r.version, format: r.format, by: r.by ?? null, approvers: r.approvers,
    how: i === 0
      ? (r.format === 1 ? 'owner signature in the format of Leeway 1.5.2 or earlier: over the roster only, it names no ledger entry (the same signature verifies on any ledger of yours)' : `owner signature bound to this ledger (${r.change?.op === 'sign' ? 'team sign' : 'team init'})`)
      : `approved by the roster before it, request ${r.approval ?? '?'}, key-signed votes of ${(r.voters ?? []).join(', ') || '?'}${r.format === 1 ? ' (format of Leeway 1.5.2 or earlier: the request and votes name no ledger entry)' : ' (bound: names the roster entry it changes)'}`,
  }));
  return { legacy: entries.some((x) => x.format === 1), entries };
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
 * `team sign` offers when nothing verifies under an owner key): the first roster counts whatever its signature, and
 * `earlier`: a roster signed with an earlier owner key of the owner-state history (`sigKey`) counts like one signed
 * with the key in force (what the team's own chain leads to; shown as UNAPPROVED, never counted live).
 * A roster entry with an invalid shape, or in the 1.5.2 format after a 1.5.3 owner signature, is never placed.
 * @returns {{status: ('good'|'bad'|'superseded')[], problem: object|null, good: number, reset: number}}
 */
export function rosterChainWalk(rosters, { keyed, unchecked = false, anyFirst = false, earlier = false } = {}) {
  const check = (r, name) => r.checks.find((c) => c.name === name);
  const okOf = (r, name) => check(r, name)?.ok === true;
  const fail = (r, name) => r.checks.find((c) => c.name === name && c.ok !== true);
  const signedOk = (r, i) => r.ownerSigned || (unchecked && r.ownerSig === 'unchecked') || (earlier && r.ownerSig === 'earlier' && (r.format === 2 || i === 0));
  const status = rosters.map(() => 'bad');
  let good = -1, reset = -1, firstBad = -1;
  rosters.forEach((r, i) => {
    const placed = okOf(r, 'roster hash') && okOf(r, 'chained to the previous roster') && !r.checks.some((c) => (c.name === 'entry shape' || c.name === 'roster format') && c.ok === false);
    let ok = false;
    if (placed && signedOk(r, i)) { ok = true; reset = i; firstBad = -1; }
    else if (placed && i === 0 && !keyed && (anyFirst || check(r, 'owner signature')?.ok !== false)) ok = true;
    else if (placed && i > 0 && good === i - 1 && okOf(r, 'approved by the previous roster')) ok = true;
    if (ok) { status[i] = 'good'; good = i; } else if (firstBad < 0) firstBad = i;
  });
  for (let i = 0; i < reset; i++) if (status[i] === 'bad') status[i] = 'superseded';
  let problem = null;
  if (firstBad >= 0) {
    const r = rosters[firstBad];
    let bad = fail(r, 'entry shape') ?? fail(r, 'roster format') ?? fail(r, 'roster hash') ?? fail(r, 'chained to the previous roster') ?? (firstBad > 0 ? r.checks.find((c) => c.name === 'owner signature' && c.ok === false) : undefined);
    if (!bad && firstBad === 0) {
      // the first roster, not signed with an owner key in force: refused when there is one
      const sig = check(r, 'owner signature');
      bad = sig?.ok === false ? sig : { name: 'owner signature', detail: 'the first roster is not signed with the owner key in force' };
    }
    if (!bad) {
      const ap = check(r, 'approved by the previous roster');
      bad = ap && ap.ok !== true ? ap : status[firstBad - 1] !== 'good' ? { name: 'approved by the previous roster', detail: `the roster before it (v${rosters[firstBad - 1].version}, ledger entry ${rosters[firstBad - 1].seq}) does not count itself` } : { name: 'approved by the previous roster', detail: 'neither approved by the roster before it nor signed with the owner key in force' };
    }
    problem = { version: r.version, seq: r.seq, check: bad.name, why: printable(`${bad.name}: ${bad.detail}`), lastGood: good };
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
  out.push(log.cutover ? `${t(log.cutover.at)}  roster cut-over at ledger entry ${log.cutover.seq}: roster entries in the format of Leeway 1.5.2 or earlier count only before it` : 'roster cut-over: none in this ledger (leeway-mcp 1.5.3 has not written to it): roster entries in the format of Leeway 1.5.2 or earlier count until the first owner signature in the 1.5.3 format');
  for (const v of log.vetoRecords ?? []) out.push(`${t(v.at)}  deny veto ${v.veto} (owner setting, ledger entry ${v.seq}): ${v.status === 'verified' ? 'signed with the owner key' : v.status === 'unchecked' ? 'signature NOT CHECKED (pass --owner-key)' : `ignored: ${v.why}`}`);
  const rows = [];
  for (const q of log.requests) {
    rows.push({ seq: q.seq, line: `${t(q.at)}  request ${q.id}${q.agentId ? ` (agent ${q.agentId})` : ''}  needs ${q.need.map((n) => `${n.key}=${n.n}${n.role ? `@${n.role}` : ''}${n.via === 'key' ? ' via:key' : ''}`).join(';') || '?'}${q.useBy ? `  use by ${t(q.useBy)}` : ''}${q.malformed ? `  ✕ invalid: ${q.malformed}` : ''}` });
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
  if (log.ok && log.legacyBound) out.push('NOTE: the roster in force rests on roster entries in the format of Leeway 1.5.2 or earlier (they name no ledger entry). Check its approvers and run `leeway-mcp team sign --rebind` to sign it bound to this ledger (docs/TEAM_APPROVALS.md, "Upgrading a 1.5.2 team")');
  if (log.vetoUnchecked) out.push('UNVERIFIED DENY VETO SETTING: a change counted because an owner deny veto record turned the veto off, and that record\'s signature was NOT checked. Pass --owner-key <public key>');
  if (!log.ok) out.push('PROBLEMS FOUND: see the lines marked invalid or ✕');
  else if (log.anchor === 'unverified') out.push('UNVERIFIED GENESIS: the ledger is internally consistent, but its first roster carries an owner signature that was NOT checked. Pass --owner-key <public key> to check this ledger belongs to your team (a self-consistent ledger can be fabricated with any keys)');
  else if (log.signedReset && log.anchor !== 'verified') out.push('OK: the roster in force descends from a version signed with your owner key (team sign); the versions before it are superseded. Every key-signed vote verifies against the roster in force when it was cast');
  else if (log.anchor === 'none') out.push('OK (internal consistency only): every key-signed vote verifies against the roster in force when it was cast; the first roster is not owner-signed, so nothing binds this ledger to a team');
  else out.push('OK: the first roster is signed by your owner key and every key-signed vote verifies against the roster in force when it was cast');
  // every line carries text from the ledger (approver ids, roles, Telegram ids, hashes, reasons): printed safely
  return out.map(printable);
}
const txt = (x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '?');
// where a 1.5.3 roster entry is bound in its ledger (change.follows, change.ledgerTip, change.base)
const placeOf = (c) => `${posOk(c.base) ? `, changes the roster of ledger entry ${c.base.seq}` : ''}${posOk(c.ledgerTip) ? `, bound to this ledger at entry ${c.ledgerTip.seq}${posOk(c.follows) ? ` after roster entry ${c.follows.seq}` : ''}` : ''}`;
/** One line for a roster change, whatever shape the entry has (a hostile entry never makes the log fail). */
export function describeChange(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'change';
  const roles = Array.isArray(c.roles) ? c.roles.map(txt) : [];
  if (c.op === 'add') return `add approver ${txt(c.id)}${typeof c.name === 'string' && c.name !== c.id ? ` ("${c.name}")` : ''}${roles.length ? ` [${roles.join(',')}]` : ''}${c.telegram != null ? ` telegram ${txt(c.telegram)}` : ''}${typeof c.publicKey === 'string' ? ` key ${fingerprint(c.publicKey)}` : ''}${placeOf(c)}`;
  if (c.op === 'remove') return `remove approver ${txt(c.id)}${placeOf(c)}`;
  if (c.op === 'quorum') return `quorum -> ${txt(c.quorum)}${placeOf(c)}`;
  if (c.op === 'init') return `genesis${placeOf(c)}`;
  if (c.op === 'sign') return `${c.rebind === true ? 'rebound to this ledger: the roster in force signed again by the owner' : 'signed by the owner'}${Number.isInteger(c.from) ? ` (the approvers and quorum of roster v${c.from}${Number.isInteger(c.entry) ? `, ledger entry ${c.entry}` : ''})` : ' (same approvers and quorum)'}${placeOf(c)}`;
  return txt(c.op ?? 'change');
}
