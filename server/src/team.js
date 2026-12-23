// Team approvals (roadmap 1.0, "Team version, self-hosted first"): several approvers instead of one owner. A request
// that needs a human becomes usable only when M distinct approvers have approved it, and every decision is signed by
// the approver who made it.
//
//   LEEWAY_APPROVERS='{"approvers":[...]}'      the approver registry inline, in the MCP client / service env
//   LEEWAY_APPROVERS_FILE=/path/approvers.json  the roster file (written by `leeway-mcp team init` and applied changes)
//   LEEWAY_QUORUM="default=1;over:500=2;authority=2;agent:treasury=2"   rules added on top of the roster's quorum
//   LEEWAY_QUORUM_DENY_VETO=on                  one deny from any approver denies the request (default on)
//
// Both registry settings are env-only: the config file (configfile.js) can neither set them nor point at another
// registry. The file gets the config file's safety checks (no symlink, regular file, at most 64 KB; on POSIX owned by
// this user or root and not writable by group or others). Without either, Leeway runs in single-owner mode exactly as
// before: nothing in this module is consulted.
//
// An approver: { id, name, publicKey (Ed25519, base64 SPKI), telegram (Telegram user id, optional), roles: [] }.
//
// The roster (1.0). The registry file is the team's roster: its approvers AND its quorum rules, with a version and a
// hash: {version, quorum, hash, approvers}. `leeway-mcp team init` writes the first roster (owner-signed with an owner
// key) and records it in the ledger (roster_changed: version, hash, approvers with their public keys, quorum). Every
// later change (add or remove an approver, change the quorum) is a request of kind `roster` that the CURRENT roster
// approves like any other request, with key-signed votes only, against every rule in force (and at least two approvers
// when the team has two): no single owner or approver can widen the roster. When its quorum is met the change is applied
// under the approvals lock: the new roster is recorded in the ledger first, then written to the file. A file that does not
// hash to the roster the ledger records counts as no roster (fail closed), so an edited or restored file cannot add an
// approver, bring one back or lower the quorum. The environment (LEEWAY_QUORUM) and a config file can only add rules or
// raise N over the roster's quorum, never lower it. A 0.9 registry ({approvers} only, owner-signed entries) keeps working
// until `team init` adopts it; `approvers add / disable` then refuse (changes go through `team add / remove --as`).
//
// Quorum rules: `key=N` or `key=N@role`, optionally followed by the flag `via:key`, separated by ";". A request must
// satisfy EVERY rule that matches it: N distinct approvers (holding `role`, when given) approved it; with `via:key`, only
// votes signed with the approver's own key (CLI `--as`) count for that rule, never a Telegram attestation. Keys:
//   default         every request (always present: at least 1)
//   over:<usd>      the request moves more than <usd> (an unpriced value counts as over every threshold)
//   authority       the action changes who controls a contract or account (ownership, admin, roles, upgrades, modules)
//   agent:<id>      the request comes from that agent (multi-agent mode), or a grant / session / mandate for it
//   kind:<kind>     tx, swap, x402, proxy_tx, proxy_sign, ... and grant, session, mandate, roster for those requests
// Rules are combined with AND, so a rule can only raise what a request needs; the default rule is always there. A rule
// with `via:key` is a rule of its own next to the same rule without it (`authority=2;authority=2 via:key` needs two
// approvers, both by key). An untrusted config file can only add rules or raise N (configfile.js mergeQuorum), and can
// only turn the deny veto on. Grants, sessions and roster changes count key-signed votes only, whatever the rules say.
//
// What is signed (votePayload, teamlog.js): the subject (approval, grant, session, mandate, roster), its id, the hash it
// is bound to (the approval's parameter hash, the grant / session payload hash, the mandate's scope hash), its use-by
// time, the decision and the approver. A CLI vote is the approver's Ed25519 signature (their key, unlocked with their own
// passphrase on a terminal, on their own machine: a signed vote may travel to the server over HTTPS, teamhttp.js, the key
// never does). A Telegram vote is the server's attestation (keyed by the bot token, like owner.js attestTelegram) over the
// same payload plus the Telegram user id that pressed the button, which must be the approver's registered user id.
// Votes are counted only when their signature verifies against the registry as it is when the request is used, and
// only when the ledger holds the matching approval_vote entry (policy.js recordVote), so votes added to a JSON file
// count for nothing and a deny cannot be edited out of one. Key-signed votes are written to the ledger with their
// signature, so `leeway-mcp team log` (and anyone with a ledger export) can verify who voted on what offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { configErrors } from './config.js';
import { readConfigFile, writeConfigFile, MAX_CONFIG_BYTES, QUORUM_RULE_RE } from './configfile.js';
import { ownerKeyConfigured, ownerProofRequired, requireOwnerKey, proofFor, verifyProof, attestTelegram, ownerPublicKeyB64, UNKEYED_ENV, UNKEYED_VALUE } from './owner.js';
import { canonical, votePayload, sigHash, rosterHash, rosterPayload, rosterPayloadV2, rosterEntryView, fingerprint, walkTeamEntries, rosterChainWalk, rosterDiff, rosterVersionOk, MAX_ROSTER_VERSION, printable, printableText, vetoPayload, rosterProvenance, hasUnprintable, CUTOVER_KIND, isCutoverMark } from './teamlog.js';
import { probationAuthorityProblem, probationRosterSignProblem, probationVetoOffProblem, onProbation } from './probation.js';
export { votePayload, sigHash, fingerprint, rosterHash, vetoPayload };

const env = process.env;
export const DEFAULT_APPROVERS_FILE = path.join(os.homedir(), '.leeway-mcp', 'approvers.json');
export const APPROVER_KEY_DIR = path.join(os.homedir(), '.leeway-mcp', 'approver-keys');
export const APPROVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const KNOWN = new Set(['id', 'name', 'publicKey', 'telegram', 'roles', 'disabled', 'createdAt', 'updatedAt', 'proof']);
// the roster file (format 2): {version, quorum, hash, approvers}; {approvers} alone is the 0.9 form
const KNOWN_TOP = new Set(['approvers', 'version', 'quorum', 'hash']);
export const MAX_QUORUM = 20;

/** SHA-256 hex of the canonical JSON of `v`: what a grant / session vote is bound to. */
export const payloadHash = (v) => crypto.createHash('sha256').update(canonical(v)).digest('hex');

// An approver key must be the canonical SPKI DER of an Ed25519 key, byte for byte: the duplicate-key check and the
// fingerprint work on the stored text, so one key in two encodings (a BER long-form length, for example) would count as two
// approvers with two fingerprints (red team round 1, 39). A key that does not re-export to the same bytes is refused.
function parsePublic(b64) {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try {
    const der = Buffer.from(s, 'base64');
    const k = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' && k.export({ format: 'der', type: 'spki' }).equals(der) ? k : null;
  } catch { return null; }
}

/* ---------------- registry source (environment only) ---------------- */
/** Where the registry comes from: { kind: 'inline'|'file'|null, file?, text?, error? }. */
export function registrySource(e = env) {
  const inline = String(e.LEEWAY_APPROVERS ?? '').trim(), file = String(e.LEEWAY_APPROVERS_FILE ?? '').trim();
  if (inline && file) return { kind: null, error: 'set either LEEWAY_APPROVERS (inline JSON) or LEEWAY_APPROVERS_FILE (a path), not both' };
  if (inline) return { kind: 'inline', text: inline };
  if (file) return { kind: 'file', file: path.resolve(file) };
  return { kind: null };
}
/** Team mode: an approver registry is configured. Without it, single-owner mode is unchanged. */
export const teamEnabled = () => registrySource().kind != null;

// Decision links (decisions.js: the Approve / Deny links in Slack, Discord and email) carry no approver identity and no
// approver signature. In team mode a link can only DENY the request, never approve it and never count as a vote: approvals
// go through votes signed with an approver's own key (CLI --as) or presses of an identified approver in the Telegram
// group. "Team mode" for links is any team setting in the environment (registry or quorum rules), so a quorum set without
// a registry, or a registry that fails to load, also leaves links deny-only (fail closed). A `via:key` rule treats any
// link action as non-key: a link never reaches castVote, and a vote whose `via` is not 'key' or 'telegram' never verifies.
export const TEAM_SETTINGS = ['LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM'];
/** True when any team setting is present in the environment (LEEWAY_APPROVERS, LEEWAY_APPROVERS_FILE, LEEWAY_QUORUM). */
export const teamRequested = (e = env) => TEAM_SETTINGS.some((k) => String(e[k] ?? '').trim() !== '');
/** Whether a decision link may approve: only in single-owner mode. In team mode a link can only deny. */
export const linkCanApprove = (e = env) => !teamRequested(e);
/** The `by` label of a decision taken through a decision link (decisions.js); never an approver's vote. */
export const LINK_DECIDER = 'decision-link';

const approverPayload = (e) => { const { proof, ...rest } = e; return { t: 'leeway-approver', v: 1, ...rest }; };
// a 0.9 registry (no roster anchored in the ledger): with an owner key, every entry needs the owner's signature. An
// anchored roster is signed as a whole (its hash is in the ledger, its first version owner-signed when it was created
// with an owner key, every later change approved by the team), so entries need no proof.
// Without an owner key (1.3.0, owner.js ownerProofRequired) nothing ties the registry to the owner: whoever runs as the
// server's OS user (an agent with a shell) can make an approver key, add it to an unanchored registry, or run `team init`
// with the opt-out set on that one command and anchor a roster of its own, then approve its own requests. So without an
// owner key no approver counts, anchored or not, unless the server itself runs with LEEWAY_UNKEYED_OWNER=agent-can-approve
// (read once at start, environment only). With an owner key an anchored roster counts once its chain verifies (rosterChain:
// the first version signed with the owner key, each later one approved by the roster before it, or signed with the owner
// key), a 0.9 entry needs the owner's signature.
const signedOk = (e, anchored) => (!ownerKeyConfigured() ? !ownerProofRequired() : anchored || (e.proof?.via === 'owner' && verifyProof(approverPayload(e), e.proof)));
/** True when no approver can count because there is no owner key and no opt-out (1.3.0). */
export const teamNeedsOwnerKey = () => !ownerKeyConfigured() && ownerProofRequired();
/**
 * Why `id` cannot vote: the no-owner-key instruction when no approver can count, the roster chain's problem when the
 * team roster does not verify (no approver counts then), else "not an active approver".
 */
export function notApproverMessage(id) {
  if (teamNeedsOwnerKey()) return `vote refused: ${TEAM_NO_KEY_HINT}`;
  const p = registrySource().kind && rosterLedger.latest() ? rosterChain().problem : null;
  if (p) return `vote refused: the team roster in the ledger does not verify (roster v${p.version}, ledger entry ${p.seq}: ${p.why}), so no approver's vote counts, ${id}'s included. The owner checks it with \`leeway-mcp team log\` and restores a roster with \`leeway-mcp team sign\` (docs/TEAM_APPROVALS.md)`;
  return `${id} is not an active registered approver`;
}
/** The one-line instruction for a team install whose registry cannot count (no owner key, no opt-out). */
export const TEAM_NO_KEY_HINT = `team approvals need an owner key: without one, anything running as this OS user (including an agent) could have added an approver or created the roster, so no approver's vote counts. Run \`leeway-mcp owner-key init\` in your own terminal and restart the server (a roster the owner key signed then counts as it is; a roster anchored without it needs \`leeway-mcp team sign\`, a 0.9 registry \`leeway-mcp team init\`); or set ${UNKEYED_ENV}=${UNKEYED_VALUE} in the server environment to accept the risk`;

/**
 * Parses and validates registry JSON ({"approvers":[...]}, a roster {version, quorum, hash, approvers}, or a bare
 * array). Strict: an unknown field, a bad id, a duplicate id, public key or Telegram user id, a public key that is not
 * Ed25519, a bad role, a bad version or an invalid quorum is an error.
 * @returns {{approvers: object[], errors: string[], version: number|null, quorum: string|null, hash: string|null}}
 */
export function parseRegistry(text, where = 'LEEWAY_APPROVERS') {
  const errors = [];
  const none = { approvers: [], version: null, quorum: null, hash: null };
  if (Buffer.byteLength(String(text ?? '')) > MAX_CONFIG_BYTES) return { ...none, errors: [`${where} is larger than 64 KB`] };
  let d;
  try { d = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { return { ...none, errors: [`${where} is not valid JSON (${e.message})`] }; }
  const list = Array.isArray(d) ? d : d && typeof d === 'object' && Array.isArray(d.approvers) ? d.approvers : null;
  if (!list) return { ...none, errors: [`${where} must be {"approvers": [...]} or a JSON array`] };
  let version = null, quorum = null, hash = null;
  if (!Array.isArray(d)) {
    for (const k of Object.keys(d)) if (!KNOWN_TOP.has(k)) errors.push(`${where}: unknown field "${k}"`);
    if (d.version != null) { if (Number.isInteger(d.version) && d.version >= 1) version = d.version; else errors.push(`${where}: version must be a positive integer`); }
    if (d.quorum != null) {
      const q = typeof d.quorum === 'string' ? parseQuorum(d.quorum, `${where} quorum`) : { errors: [`${where}: quorum must be a string of rules`] };
      if (q.errors.length) errors.push(...q.errors); else quorum = formatQuorum(q.rules);
    }
    if (d.hash != null) { if (typeof d.hash === 'string' && /^[0-9a-f]{64}$/.test(d.hash)) hash = d.hash; else errors.push(`${where}: hash must be 64 hex characters`); }
    if ((version != null) !== (quorum != null)) errors.push(`${where}: a roster carries both version and quorum`);
  }
  const ids = new Set(), keys = new Set(), tgs = new Set(), approvers = [];
  list.forEach((a, i) => {
    const at = `${where} approver #${i + 1}${a && typeof a.id === 'string' ? ` (${a.id})` : ''}`;
    const bad = (m) => errors.push(`${at}: ${m}`);
    if (!a || typeof a !== 'object' || Array.isArray(a)) return bad('must be an object');
    const n0 = errors.length;
    for (const k of Object.keys(a)) if (!KNOWN.has(k)) bad(`unknown field "${k}"`);
    if (typeof a.id !== 'string' || !APPROVER_ID_RE.test(a.id)) bad('id must be 1-32 characters: a-z, 0-9, "-" or "_", starting with a letter or digit');
    else if (ids.has(a.id)) bad('duplicate id'); else ids.add(a.id);
    if (a.name != null && (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 64 || CTRL.test(a.name))) bad('name must be 1-64 printable characters');
    const pub = parsePublic(a.publicKey);
    if (!pub) bad('publicKey must be an Ed25519 public key in canonical form (base64 SPKI DER, as `leeway-mcp approver-key init` prints it)');
    else {
      // one key, one approver: compared on the key itself, not the text (parsePublic trims it: " KEY" and "KEY" are one key)
      const k = pub.export({ format: 'der', type: 'spki' }).toString('base64');
      if (keys.has(k)) bad('two approvers share one public key'); else keys.add(k);
    }
    if (a.telegram != null) {
      const t = String(a.telegram);
      if (!/^[1-9]\d{0,15}$/.test(t) || (typeof a.telegram !== 'number' && typeof a.telegram !== 'string')) bad('telegram must be the approver\'s numeric Telegram user id (a positive integer)');
      else if (tgs.has(t)) bad('two approvers share one Telegram user id'); else tgs.add(t);
    }
    if (a.roles != null && (!Array.isArray(a.roles) || a.roles.length > 16 || a.roles.some((r) => typeof r !== 'string' || !ROLE_RE.test(r)))) bad('roles must be an array of up to 16 names (a-z, 0-9, "-" or "_")');
    if (a.disabled != null && typeof a.disabled !== 'boolean') bad('disabled must be true or false');
    if (a.proof != null && (typeof a.proof !== 'object' || typeof a.proof.sig !== 'string')) bad('proof must be {via, sig}');
    if (errors.length === n0) approvers.push(a);
  });
  // a roster's hash covers its approvers and quorum: a file whose hash does not match was edited
  if (!errors.length && version != null && hash != null && rosterHash({ version, quorum, approvers }) !== hash) errors.push(`${where}: the roster hash does not match its contents (the file was edited): restore it, or apply a roster change with \`leeway-mcp team ...\``);
  return { approvers, errors, version, quorum, hash };
}

/* ---------------- the roster anchor in the ledger (policy.js wires it: this module never imports policy.js) ---------------- */
const noLedger = () => { throw new Error('the ledger is not available'); };
let rosterLedger = { latest: () => null, entries: () => [], stamp: () => null, record: noLedger, hashAt: () => undefined, tip: () => null, open: noLedger, vetoRecords: () => [], recordVeto: noLedger };
/**
 * policy.js: `latest()` is the roster in force ({version, hash, seq, entry}: the last roster entry of the ledger, `entry`
 * its ledger entry hash) or null; `entries()` the ledger's team entries the roster check reads (every roster_changed with
 * its ledger entry hash, the key-only requests with their key-signed votes, disabled approvers), in order; `stamp()` what
 * changes when they do (the ledger cache generation and the last team entry's hash); `record(entry, now)` appends one
 * roster entry; `hashAt(seq)` the hash of a verified ledger entry; `tip()` the last entry ({seq, hash}) of a ledger that
 * verifies, or null; `open(now)` gives an empty ledger a first entry (a random nonce: a first roster is bound to the
 * entry before it); `vetoRecords()` and `recordVeto(entry, now)` the owner's deny veto settings (team_deny_veto).
 */
export function setRosterLedger(fns) { rosterLedger = { ...rosterLedger, ...fns }; }

/* ---------------- the roster chain, checked live (teamlog.js: the same checks `team log` shows) ---------------- */
// The first roster must be signed with the owner key in force (when there is one), and every later version approved by
// the roster before it with key-signed votes bound to that very change (no verified deny under the deny veto), or signed
// with the owner key in force (`team sign`). Only the owner key in force counts: a roster signed with a key it replaced
// (a rotation), with a key from before an owner-state reset, or before a first owner key that arrived without the owner's
// confirmation (the opt-out, a strict install) does not, because nothing proves such a key was the owner's. After a
// rotation the owner therefore signs once (`team sign`, which shows what is signed). A roster entry that fails makes the
// whole team refuse (no vote counts), with the reason, until the owner checks it: the ledger is append-only, so whatever
// wrote such an entry (an in-process call, a copied ledger) cannot make it count. An owner-signed version restores the
// chain after it.
const rosterEntriesFor = (list) => {
  const ids = new Set(list.filter((e) => e.kind === 'roster_changed' && typeof e.approval === 'string').map((e) => e.approval));
  return list.filter((e) => e.kind === 'roster_changed' || e.kind === 'approver_disabled' || isCutoverMark(e) || e.kind === 'team_deny_veto' || (e.kind === 'approval_quorum' && ids.has(e.approval)) || (e.kind === 'approval_vote' && ids.has(e.target)));
};
// what the live check verifies against: the owner key in force, the ledger's verified entry hashes, and the deny veto of
// a change without an owner veto record before it (with an owner key: on, the owner's records decide; without one: the
// environment, as the live tally)
const walkOptions = () => { const ownerKey = ownerPublicKeyB64(); return { ownerKey, denyVeto: ownerKey ? true : denyVeto(), hashAt: (seq) => rosterLedger.hashAt(seq) }; };
/** The deny veto the team log reads for a change with no owner veto record before it (what the live check uses). */
export const walkDenyVeto = () => walkOptions().denyVeto;
/**
 * {rosters, problem: {version, seq, check, why, lastGood} | null, walk, approvedVersion, provenance, cutover} for these
 * team entries, checked against the owner key in force. `provenance`: where the roster in force comes from (teamlog.js
 * rosterProvenance), with an owner key and a chain that verifies.
 */
export function checkRosterEntries(list, { anchor = rosterLedger.latest(), otherKeys = [] } = {}) {
  const opts = walkOptions();
  const { rosters, approvedVersion, cutover } = walkTeamEntries(rosterEntriesFor(list), { ...opts, otherKeys });
  const walk = rosterChainWalk(rosters, { keyed: Boolean(opts.ownerKey) });
  let problem = walk.problem;
  const last = rosters.at(-1);
  if (!problem && last && anchor && (last.seq !== anchor.seq || last.version !== anchor.version || last.hash !== anchor.hash)) problem = { version: anchor.version, seq: anchor.seq, check: 'roster in force', why: `roster in force: v${anchor.version} (entry ${anchor.seq}) is not the latest roster entry (v${last.version}, entry ${last.seq})`, lastGood: walk.good };
  const provenance = opts.ownerKey && !problem ? rosterProvenance(rosters, walk) : { legacy: false, entries: [] };
  return { rosters, problem, walk, approvedVersion, provenance, cutover };
}
/**
 * policy.js recordRosterChange, under the ledger lock: why this roster entry (with the seq it would get) must not be
 * appended, or null. It must leave a roster chain that verifies: the first roster signed with the owner key in force (when
 * there is one), a later version approved by the roster before it with key-signed votes bound to this change (the request
 * and its votes are in the ledger before the change is applied), or signed with the owner key. Whoever calls it.
 */
export function rosterEntryProblem(entry) {
  if (teamNeedsOwnerKey()) return `roster change refused: ${TEAM_NO_KEY_HINT}`;
  const cur = rosterLedger.latest();
  // the roster in force is the last roster entry of the ledger (policy.js ingest): this one, once appended
  const anchor = rosterVersionOk(entry?.version) ? { version: entry.version, hash: entry.rosterHash, seq: entry.seq } : cur;
  const { problem } = checkRosterEntries([...(rosterLedger.entries() ?? []), entry], { anchor });
  return problem ? `roster change refused: roster v${problem.version}${problem.seq === entry?.seq ? ' (this change)' : ` (ledger entry ${problem.seq})`} fails "${problem.why}"` : null;
}
let chainMemo = null;
/**
 * The live verdict on the ledger's roster chain: {key, problem, text} (problem null when it verifies). Memoized on what it
 * depends on: the ledger cache generation and the last team entry's hash (policy.js ledgerTeamStamp: a rewrite of the
 * ledger in this process, even with the same number of entries, gives another key), the owner key and the deny veto.
 */
export function rosterChain() {
  const opts = walkOptions();
  const stamp = rosterLedger.stamp?.() ?? null;
  const key = stamp == null ? null : `${stamp}:${opts.ownerKey ?? '-'}:${opts.denyVeto ? 'veto' : '-'}`;
  if (key != null && chainMemo?.key === key) return chainMemo;
  const { problem, rosters, provenance } = checkRosterEntries(rosterLedger.entries() ?? []);
  return (chainMemo = { key: key ?? `nomemo:${Date.now()}`, problem, text: problem ? rosterProblemText(problem, rosters) : null, legacy: provenance.legacy, provenance });
}
/**
 * Team mode with a roster chain that verifies but rests on roster entries in the format of 1.5.2 or earlier (written
 * before the cut-over: they name no ledger entry, so this ledger cannot tell them apart from entries copied in from
 * another ledger of the same owner before that point): the note the start and doctor show (yellow, not a failure), or null.
 */
export function rosterLegacyNote() {
  if (!registrySource().kind || !rosterLedger.latest() || !ownerKeyConfigured()) return null;
  const c = rosterChain();
  if (c.problem || !c.legacy) return null;
  const legacy = c.provenance.entries.filter((x) => x.format === 1).map((x) => `v${x.version} (ledger entry ${x.seq})`);
  return `the team roster in force rests on roster entries written in the format of Leeway 1.5.2 or earlier (${legacy.join(', ')}), which name no ledger entry: they count because they come before this ledger's roster cut-over, and this ledger cannot tell them apart from entries copied in from another state folder of yours before that point. Check the roster and bind it to this ledger once: run \`leeway-mcp team sign --rebind\` in your own terminal (it shows every approver, key, role, the quorum and where each entry came from, then asks for the owner passphrase). See docs/TEAM_APPROVALS.md, "Upgrading a 1.5.2 team"`;
}
const rosterProblemText = (p, rosters = []) => {
  const head = `the team roster in the ledger does not verify: roster v${p.version} (ledger entry ${p.seq}) fails "${p.why}". No approver's vote counts until the owner checks it.`;
  // the first roster, signed with another key or not signed: after an owner key rotation, a first owner key after the
  // opt-out or an owner-state reset this is expected once (only the owner key in force counts); `team sign` shows the
  // approvers before it asks for the passphrase
  if (p.check === 'owner signature' && rosters[0]?.seq === p.seq) return `${head} This is expected once after an owner key rotation, when your first owner key arrives after the team was set up without one, or after an owner-state reset: a roster counts only when the owner key in force signed it (or the team approved it after such a roster), because nothing proves that an earlier key was yours. It is not an accusation by itself. If you set this team up, run \`leeway-mcp team sign\` in your own terminal: it shows the roster it would sign (every approver, with their key fingerprint, and the quorum) and every later version with what it changes, and asks for the ledger entry to sign before the owner passphrase. If an approver it lists is not someone you added, with the key they gave you, do not sign: something running as your OS user (the agent?) may have written it; stop the agent and see docs/AGENT_PROOF.md`;
  return `${head} If you made this change, run \`leeway-mcp team log\` to see why it fails, then \`leeway-mcp team sign\`: it restores the last roster that verifies by default and lists every later version as UNAPPROVED, with what it changes, before it asks for the owner passphrase. If you did not make it, something running as your OS user (the agent?) wrote it: stop the agent, sign only the last approved roster, and see docs/AGENT_PROOF.md`;
};
/** Team mode with a roster chain that does not verify: the WARNING the server prints at start (and sends to the owner), or null. */
export function rosterStartWarning() {
  if (!registrySource().kind || !rosterLedger.latest()) return null;
  const t = rosterChain().text;
  return t == null ? null : printableText(t);
}

/* ---------------- loading (cached; a file is re-read when it changes) ---------------- */
let cache = null;
function load() {
  const src = registrySource();
  if (!src.kind) return { enabled: false, approvers: [], errors: src.error ? [src.error] : [], source: src, signed: new Map(), version: null, quorum: null, anchor: null, chainProblem: null };
  const anchor = rosterLedger.latest();
  const chain = anchor ? rosterChain() : null;
  const anchorKey = anchor ? `${anchor.version}:${anchor.hash}:${anchor.seq}:${chain.key}` : 'none';
  const finish = (key, r, errors) => {
    // the roster chain fails (teamlog.js checks): no roster counts, whatever the file says (fail closed)
    if (chain?.problem) errors.unshift(chain.text);
    // the roster the ledger records is the one the team approved: a file that hashes differently is not it (fail closed)
    if (errors.length === (chain?.problem ? 1 : 0) && anchor) {
      const h = r.version != null ? rosterHash({ version: r.version, quorum: r.quorum, approvers: r.approvers }) : null;
      if (r.version == null) errors.push(`the ledger records roster v${anchor.version} (${anchor.hash.slice(0, 16)}…) but the registry carries no roster version: it is a 0.9 registry or was replaced; restore the roster file written by \`leeway-mcp team\``);
      else if (h !== anchor.hash) errors.push(`the registry (roster v${r.version}, ${h.slice(0, 16)}…) is not the roster the ledger records (v${anchor.version}, ${anchor.hash.slice(0, 16)}…): it was edited or restored from another copy; no vote counts until the roster file matches the ledger`);
    } else if (!errors.length && !anchor && r.version != null) errors.push(`the registry carries roster v${r.version} but the ledger records no roster: the ledger was emptied or replaced; restore it from a backup`);
    const approvers = errors.length ? [] : r.approvers;
    return (cache = { key, enabled: true, approvers, errors, source: src, signed: new Map(approvers.map((a) => [a.id, signedOk(a, Boolean(anchor))])), version: errors.length ? null : r.version, quorum: errors.length ? null : r.quorum, anchor, chainProblem: chain?.problem ? chain.text : null });
  };
  if (src.kind === 'inline') {
    const key = `inline:${src.text}:${ownerKeyConfigured()}:${anchorKey}`;
    if (cache?.key === key) return cache;
    const r = parseRegistry(src.text, 'LEEWAY_APPROVERS');
    return finish(key, r, [...r.errors]);
  }
  let st = null;
  try { st = fs.lstatSync(src.file); } catch { /* reported below */ }
  const key = st ? `file:${src.file}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}:${ownerKeyConfigured()}:${anchorKey}` : `file:${src.file}:missing:${anchorKey}`;
  if (cache?.key === key) return cache;
  const f = readConfigFile(src.file, { what: 'approver registry' });
  const errors = [...f.errors];
  if (!f.exists) errors.push(`${src.file} (LEEWAY_APPROVERS_FILE) does not exist: run \`leeway-mcp team init\` (or \`leeway-mcp approvers add <id> --public-key <key>\`)`);
  const r = !errors.length && f.text != null ? parseRegistry(f.text, src.file) : { approvers: [], errors: [], version: null, quorum: null };
  errors.push(...r.errors);
  // a registry with any error is not used at all: no vote counts (fail closed, never a partial team)
  return finish(key, r, errors);
}
/** Registry errors right now (a file can change while the server runs). */
export const teamErrors = () => load().errors;
/** The roster version the registry file carries (no anchor check): a rewind signal for policy.js when the ledger is empty. */
export function rosterFileVersion() {
  const src = registrySource();
  try {
    const text = src.kind === 'inline' ? src.text : src.kind === 'file' ? fs.readFileSync(src.file, 'utf8') : null;
    const v = text == null ? null : JSON.parse(text.replace(/^\uFEFF/, ''))?.version;
    return Number.isInteger(v) && v >= 1 ? v : 0;
  } catch { return 0; }
}

// approver ids disabled in the ledger (policy.js approverRevocations); injected so this module does not import policy.js
let revoked = () => new Set();
/** policy.js wires the ledger's approver_disabled entries in here. */
export function setApproverRevocations(fn) { revoked = fn; }

function statusOf(a, reg, rv) {
  if (a.disabled || rv.has(a.id)) return 'disabled';
  if (!reg.signed.get(a.id)) return 'unsigned';
  return 'active';
}
const view = (a, status) => ({ id: a.id, name: a.name ?? a.id, roles: [...(a.roles ?? [])], telegram: a.telegram != null ? String(a.telegram) : null, status });

/** The active approver with this id ({id, name, roles, telegram, key}), or null. */
export function getApprover(id) {
  const reg = load();
  if (!reg.enabled || reg.errors.length) return null;
  const a = reg.approvers.find((x) => x.id === String(id ?? ''));
  if (!a || statusOf(a, reg, revoked()) !== 'active') return null;
  return { ...view(a, 'active'), key: parsePublic(a.publicKey), publicKey: a.publicKey };
}
/** The active approver registered with this Telegram user id, or null. */
export function approverByTelegram(userId) {
  const reg = load();
  if (!reg.enabled || reg.errors.length || userId == null || !/^[1-9]\d{0,15}$/.test(String(userId))) return null;
  const a = reg.approvers.find((x) => x.telegram != null && String(x.telegram) === String(userId));
  return a ? getApprover(a.id) : null;
}
/** Every registered approver with its status (owner views: CLI list, doctor). */
export function listApprovers() {
  const reg = load(), rv = revoked();
  return reg.approvers.map((a) => ({ ...view(a, statusOf(a, reg, rv)), signed: Boolean(a.proof) || Boolean(reg.anchor), fingerprint: fingerprint(a.publicKey), publicKey: a.publicKey }));
}
const activeApprovers = () => listApprovers().filter((a) => a.status === 'active');

/* ---------------- quorum rules ---------------- */
/** One rule as LEEWAY_QUORUM text: key=N[@role][ via:key]. */
export const formatRule = (r) => `${r.key}=${r.n}${r.role ? `@${r.role}` : ''}${r.via === 'key' ? ' via:key' : ''}`;
// what makes two rules "the same rule" (the higher N wins): key, role and the via:key flag
const ruleId = (r) => `${r.key}@${r.role ?? ''}#${r.via === 'key' ? 'key' : ''}`;
// the rule syntax is defined once, in configfile.js (it merges a config file's rules before this module loads)
export { QUORUM_RULE_RE };
/**
 * Parses LEEWAY_QUORUM. @returns {{rules: {key: string, n: number, role: string|null, via: 'key'|null}[], errors: string[]}}
 * Duplicate rules (same key, role and via flag) keep the higher N.
 */
export function parseQuorum(text, where = 'LEEWAY_QUORUM') {
  const errors = [], byKey = new Map();
  for (const part of String(text ?? '').split(/[;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const m = QUORUM_RULE_RE.exec(part.toLowerCase());
    const n = m ? Number(m[5]) : NaN;
    if (!m || !(n >= 1 && n <= MAX_QUORUM)) { errors.push(`${where} rule "${part}" is invalid: expected default=N, over:<usd>=N, authority=N, agent:<id>=N or kind:<kind>=N (N from 1 to ${MAX_QUORUM}), optionally =N@<role>, optionally followed by " via:key" (only key-signed votes count)`); continue; }
    const key = m[1].startsWith('over:') ? `over:${Number(m[2])}` : m[1];
    const r = { key, n, role: m[6] ?? null, via: m[7] === 'key' ? 'key' : null };
    const id = ruleId(r);
    byKey.set(id, { ...r, n: Math.max(n, byKey.get(id)?.n ?? 0) });
  }
  return { rules: [...byKey.values()], errors };
}
/** Rules as LEEWAY_QUORUM text (canonical order). */
export const formatQuorum = (rules) => rules.map(formatRule).join(';');

let quorumCache = null;
/**
 * The configured rules: the roster's quorum (the registry file) with the environment's LEEWAY_QUORUM added on top (the
 * higher N per rule: the environment and a config file can only raise what the roster set), the default rule always
 * present (at least 1).
 */
export function quorumRules() {
  const reg = registrySource().kind ? load() : null;
  const text = String(env.LEEWAY_QUORUM ?? '');
  const key = `${reg?.quorum ?? ''}|${reg?.errors.length ? 'err' : ''}|${text}`;
  if (quorumCache?.key === key) return quorumCache.rules;
  const r = parseQuorum(text);
  // an invalid rule set fails closed: it is a configuration error at start-up, and at run time nothing reaches quorum
  const rules = r.errors.length ? [{ key: 'default', n: MAX_QUORUM + 1, role: null, via: null, invalid: true }] : mergeNeeds(reg?.quorum ? parseQuorum(reg.quorum).rules : [], r.rules);
  if (!rules.some((x) => x.key === 'default' && !x.role && !x.via)) rules.unshift({ key: 'default', n: 1, role: null, via: null });
  quorumCache = { key, rules };
  return rules;
}
// The deny veto (one deny denies the request) is on by default. LEEWAY_QUORUM_DENY_VETO=off loosens it, and it sits in
// the MCP client env, which an agent running as the same OS user can edit; a config file can only turn it on. So with an
// owner key it takes effect only while the owner has confirmed it in the ledger: a `team_deny_veto` entry ({veto, ledgerTip,
// proof}) signed with the owner key in force (`leeway-mcp team veto off`), bound to this ledger like a roster (its
// ledgerTip is an entry of this ledger before it, at or after the previous setting, so it cannot be copied in from
// another ledger nor appended again after a later setting). The latest such entry decides. Without an owner key nothing is
// protected anyway (the opt-out) or no approver counts at all (strict), and the environment decides as before.
const VETO_OFF = ['off', 'false', '0', 'no'];
const envVetoOff = (e = env) => VETO_OFF.includes(String(e.LEEWAY_QUORUM_DENY_VETO ?? 'on').trim().toLowerCase());
// what the owner signs for a deny veto setting: teamlog.js vetoPayload (the offline team log checks the records too)
let vetoMemo = null;
/** The owner's deny veto setting in this ledger that verifies under the owner key in force: 'off', 'on' or null (none). */
export function ownerVetoSetting() {
  const key = ownerPublicKeyB64();
  if (!key) return null;
  const recs = rosterLedger.vetoRecords() ?? [];
  // probation (1.9.0) decides whether an `off` record signed with the key counts (owner.js verifyProof): part of the key
  const memoKey = `${key}:${recs.length}:${recs.at(-1)?.hash ?? '-'}:${onProbation() ? 'probation' : '-'}`;
  if (vetoMemo?.key === memoKey) return vetoMemo.value;
  let value = null, lastSeq = 1;
  for (const r of recs) {
    const tip = r?.ledgerTip;
    const placed = Boolean(tip) && Number.isSafeInteger(tip.seq) && tip.seq >= lastSeq && tip.seq < r.seq && typeof tip.hash === 'string' && rosterLedger.hashAt(tip.seq) === tip.hash;
    if (placed && (r.veto === 'on' || r.veto === 'off') && r.proof?.via === 'owner' && verifyProof(vetoPayload(r), r.proof)) { value = r.veto; lastSeq = r.seq; }
  }
  vetoMemo = { key: memoKey, value };
  return value;
}
/** Whether a deny from one approver denies the request: on, unless LEEWAY_QUORUM_DENY_VETO=off and the owner confirmed it. */
export const denyVeto = () => !envVetoOff() || (ownerKeyConfigured() && ownerVetoSetting() !== 'off');
/** LEEWAY_QUORUM_DENY_VETO=off set but not confirmed by the owner (so ignored): the start WARNING and doctor say so. */
export const vetoOffIgnored = () => envVetoOff() && ownerKeyConfigured() && ownerVetoSetting() !== 'off';
/** The deny veto as the owner reads it (team show, doctor): "on", "off (confirmed by the owner)", ... */
export const vetoText = () => (denyVeto() ? `on${vetoOffIgnored() ? ' (LEEWAY_QUORUM_DENY_VETO=off is ignored: the owner has not confirmed it with \`leeway-mcp team veto off\`)' : ''}` : `off${ownerKeyConfigured() ? ' (LEEWAY_QUORUM_DENY_VETO=off, confirmed by the owner)' : ''}`);
/** Team mode with LEEWAY_QUORUM_DENY_VETO=off that the owner has not confirmed: the start WARNING, or null. */
export function vetoStartWarning() {
  if (!registrySource().kind || !vetoOffIgnored()) return null;
  return 'LEEWAY_QUORUM_DENY_VETO=off is set in the server environment, which an agent running as your OS user can edit, and you have not confirmed it: the deny veto stays ON (one deny denies a request). If you want it off, run `leeway-mcp team veto off` in your own terminal (owner passphrase); if you did not set it, something running as your OS user (the agent?) did. See docs/TEAM_APPROVALS.md, "The deny veto"';
}
/**
 * `leeway-mcp team veto on|off` (owner, owner key in force): records the owner's deny veto setting in the ledger, signed
 * with the owner key and bound to this ledger. `off` lets LEEWAY_QUORUM_DENY_VETO=off take effect; `on` takes that back.
 */
export function recordDenyVeto({ veto, signer = null, by = 'cli', now = Date.now() } = {}) {
  requireOwnerKey('team veto');
  if (!ownerKeyConfigured()) throw new Error('team veto needs an owner key: without one LEEWAY_QUORUM_DENY_VETO decides alone (run `leeway-mcp owner-key init` in your own terminal first)');
  if (veto !== 'on' && veto !== 'off') throw new Error('usage: leeway-mcp team veto on|off');
  // 1.9.0 probation: turning the veto off is a loosening, which a key on probation cannot make (`on` still works)
  if (veto === 'off') { const why = probationVetoOffProblem(); if (why) throw new Error(why); }
  let tip = rosterLedger.tip();
  if (!tip) { rosterLedger.open(now); tip = rosterLedger.tip(); }
  if (!tip) throw new Error('the ledger fails verification: nothing was recorded');
  const payload = vetoPayload({ veto, ledgerTip: tip });
  const proof = proofFor(signer && typeof signer === 'object' ? signer : null, payload);
  if (!proof || proof.via !== 'owner' || !verifyProof(payload, proof)) throw new Error('the deny veto setting must be signed with the owner key in force: run `leeway-mcp team veto` in a terminal and enter the owner passphrase');
  const rec = rosterLedger.recordVeto({ kind: 'team_deny_veto', veto, ledgerTip: payload.ledgerTip, proof, by: String(by) }, now);
  vetoMemo = null;
  return { veto, seq: rec?.seq ?? null, effective: denyVeto() ? 'on' : 'off' };
}

/**
 * The rules a request must satisfy. ctx: { kind, valueUsd, agentId, authority }.
 * @returns {{key: string, n: number, role: string|null, via: 'key'|null}[]}
 */
export function requirementFor(ctx = {}) {
  const v = ctx.valueUsd == null || ctx.valueUsd === '' ? null : Number(ctx.valueUsd);
  const matches = (r) => r.key === 'default'
    || (r.key === 'authority' && Boolean(ctx.authority))
    || (r.key.startsWith('over:') && (!Number.isFinite(v) || v > Number(r.key.slice(5))))
    || (r.key.startsWith('agent:') && ctx.agentId != null && r.key.slice(6) === String(ctx.agentId))
    || (r.key.startsWith('kind:') && ctx.kind != null && r.key.slice(5) === String(ctx.kind).toLowerCase());
  return quorumRules().filter(matches).map(({ key, n, role, via }) => ({ key, n, role, via: via === 'key' ? 'key' : null }));
}
/** Union of two requirements (the higher N per key, role and via flag): a stored requirement and the current one. */
export function mergeNeeds(a = [], b = []) {
  const m = new Map();
  for (const r of [...a, ...b]) {
    if (!r || typeof r.key !== 'string' || !Number.isInteger(r.n)) continue;
    const x = { key: r.key, n: r.n, role: r.role ?? null, via: r.via === 'key' ? 'key' : null };
    const id = ruleId(x);
    m.set(id, { ...x, n: Math.max(x.n, m.get(id)?.n ?? 0) });
  }
  return [...m.values()];
}
/** True when some rule of the requirement counts key-signed votes only. */
export const needsKeyVotes = (need) => need.some((r) => r.via === 'key');
// a key-signed vote comes only from an approver's unlocked Ed25519 private key (CLI --as): a Telegram press, a decision
// link or any other object is not one, so it can never stand in for a key vote under a `via:key` rule
export const byKey = (signer) => Boolean(signer && typeof signer === 'object' && signer.type === 'private' && signer.asymmetricKeyType === 'ed25519');
/**
 * Each approver decides once. One exception: an approver whose Telegram approval does not count for a `via:key` rule
 * may add the same approval signed with their own key (CLI `--as`). `prior`: this approver's votes so far (the stored
 * ones and the ledger's approval_vote entries). Returns null when the vote may be cast, or why not.
 */
export function repeatVoteRefusal(prior, { decision, signer, need }) {
  if (!prior.length) return null;
  const upgrade = decision === 'approve' && byKey(signer) && needsKeyVotes(need) && prior.every((v) => v?.decision === 'approve' && v?.via === 'telegram');
  return upgrade ? null : 'each approver counts once';
}
/** The largest N of a requirement: what "M of N" shows. */
export const needCount = (need) => need.reduce((a, r) => Math.max(a, r.n), 0);

/* ---------------- votes ---------------- */
export const SUBJECTS = ['approval', 'grant', 'session', 'mandate'];

/**
 * One approver's signed decision. `signer`: the approver's unlocked private key (CLI), or { telegram: <user id> }
 * for a button press (the user id must be the approver's registered Telegram id).
 * @returns {{approver, decision, via, sig, at, tg?}}
 */
export function castVote({ subject, id, hash, useBy, decision, approver, signer, now = Date.now() }) {
  if (!SUBJECTS.includes(subject)) throw new Error(`unknown vote subject ${subject}`);
  const ap = getApprover(approver);
  if (!ap && teamNeedsOwnerKey()) throw new Error(`vote refused: ${TEAM_NO_KEY_HINT}`);
  if (!ap) throw new Error(`${approver} is not an active registered approver (unknown, disabled, or unsigned: no valid owner signature)`);
  const at = new Date(now).toISOString();
  if (signer && typeof signer === 'object' && 'telegram' in signer) {
    if (ap.telegram == null || String(signer.telegram) !== ap.telegram) throw new Error(`Telegram user ${signer.telegram} is not approver ${ap.id}`);
    const sig = attestTelegram(votePayload({ subject, id, hash, useBy, decision, approver: ap.id, via: 'telegram', tg: ap.telegram }));
    if (!sig) throw new Error('Telegram votes need LEEWAY_TELEGRAM_BOT_TOKEN');
    return { approver: ap.id, decision, via: 'telegram', tg: ap.telegram, sig, at };
  }
  if (!byKey(signer)) throw new Error(`approver ${ap.id} must sign this decision with their key (run the command in a terminal with --as ${ap.id} and enter that approver's passphrase)`);
  if (crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64') !== ap.publicKey) throw new Error(`this key is not approver ${ap.id}'s registered key`);
  return { approver: ap.id, decision, via: 'key', sig: signVote(signer, { subject, id, hash, useBy, decision, approver: ap.id }), at };
}
/**
 * The approver's Ed25519 signature over a vote, made wherever the key is (an approver's own machine: teamhttp.js carries
 * the signed vote to the server). The server checks it with verifyVote against the roster.
 */
export const signVote = (privateKey, { subject, id, hash, useBy, decision, approver }) => crypto.sign(null, Buffer.from(canonical(votePayload({ subject, id, hash, useBy, decision, approver, via: 'key' }))), privateKey).toString('base64');

/** True when `vote` is a valid signature of its approver (as registered now) over this subject. */
export function verifyVote(subjectRef, vote) {
  if (!vote || typeof vote !== 'object' || typeof vote.sig !== 'string' || !['approve', 'deny'].includes(vote.decision)) return false;
  const ap = getApprover(vote.approver);
  if (!ap) return false;
  try {
    if (vote.via === 'key') return crypto.verify(null, Buffer.from(canonical(votePayload({ ...subjectRef, decision: vote.decision, approver: ap.id, via: 'key' }))), ap.key, Buffer.from(vote.sig, 'base64'));
    if (vote.via === 'telegram') {
      if (ap.telegram == null || String(vote.tg) !== ap.telegram) return false;
      const want = attestTelegram(votePayload({ ...subjectRef, decision: vote.decision, approver: ap.id, via: 'telegram', tg: ap.telegram }));
      return Boolean(want) && want.length === vote.sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(vote.sig));
    }
  } catch { /* malformed signature */ }
  return false;
}

/**
 * Counts votes. Only votes whose signature verifies count, at most one per approver (a key-signed approval is preferred
 * over the same approver's Telegram one), and, when `ledger` is given (the approval_vote entries for this subject), only
 * votes the ledger records with the same approver, decision and signature hash. A deny the ledger records counts even if
 * it was removed from the file. A `via:key` rule counts only approvers whose approval is signed with their key;
 * `keyOnly` (grants, sessions and roster changes) ignores Telegram votes altogether.
 * @returns {{approvers: string[], byKey: string[], denials: string[], invalid: number, need, met: boolean, denied: boolean, short: {key, n, role, via, have}[]}}
 */
export function tally(subjectRef, votes = [], need = requirementFor({}), { ledger = null, keyOnly = false } = {}) {
  const how = new Map(), denials = [];
  let invalid = 0;
  const recorded = (v) => !ledger || ledger.some((e) => e.approver === v.approver && e.decision === v.decision && e.sigHash === sigHash(v.sig));
  for (const v of Array.isArray(votes) ? votes : []) {
    if ((keyOnly && v?.via !== 'key') || !verifyVote(subjectRef, v) || !recorded(v)) { invalid++; continue; }
    if (v.decision !== 'approve') { if (!denials.includes(v.approver)) denials.push(v.approver); continue; }
    if (how.get(v.approver) !== 'key') how.set(v.approver, v.via);
  }
  for (const id of denials) how.delete(id);
  const approvers = [...how.keys()];
  // a deny recorded in the ledger by an approver still registered stands, whatever the file says
  if (ledger) for (const e of ledger) if (e.decision === 'deny' && !denials.includes(e.approver) && getApprover(e.approver)) { denials.push(e.approver); const i = approvers.indexOf(e.approver); if (i >= 0) approvers.splice(i, 1); }
  const active = activeApprovers();
  const roleOf = (id) => active.find((a) => a.id === id)?.roles ?? [];
  const holds = (id, role) => !role || roleOf(id).includes(role);
  const counts = (id, r) => holds(id, r.role) && (r.via !== 'key' || how.get(id) === 'key');
  const short = need.map((r) => ({ ...r, via: r.via === 'key' ? 'key' : null, have: approvers.filter((id) => counts(id, r)).length })).filter((r) => r.have < r.n);
  // veto: any deny denies. Without it: denied once some rule can no longer be met by the approvers who have not denied
  const unreachable = need.some((r) => active.filter((a) => holds(a.id, r.role) && !denials.includes(a.id)).length < r.n);
  const denied = denials.length > 0 && (denyVeto() || unreachable);
  return { approvers, byKey: approvers.filter((id) => how.get(id) === 'key'), denials, invalid, need, met: !denied && short.length === 0, denied, short };
}
/** "2 of 3 (alice, bob)" style progress text. */
export function progressText(t) {
  const n = needCount(t.need);
  return `${t.approvers.length}/${n} approved${t.approvers.length ? ` (${t.approvers.join(', ')})` : ''}${needsKeyVotes(t.need) ? `, ${(t.byKey ?? []).length} signed by key` : ''}${t.denials.length ? `, denied by ${t.denials.join(', ')}` : ''}${t.short.length && !t.denied ? ` · still needed: ${t.short.map((r) => `${r.n - r.have} for ${r.key}${r.role ? ` (role ${r.role})` : ''}${r.via === 'key' ? ' signed by key (CLI --as)' : ''}`).join(', ')}` : ''}`;
}

/* ---------------- approver keys (each approver's own Ed25519 key, encrypted with their passphrase) ---------------- */
export const approverKeyFile = (id) => path.join(APPROVER_KEY_DIR, `${id}.json`);

/* ---------------- the roster: team init, roster changes (requests of kind `roster`), apply ---------------- */
function writableFile() {
  const src = registrySource();
  if (src.error) throw new Error(src.error);
  if (src.kind === 'inline') throw new Error('the approver registry is inline (LEEWAY_APPROVERS): edit it in the client / service env, or move it to a file with LEEWAY_APPROVERS_FILE');
  return src.kind === 'file' ? src.file : DEFAULT_APPROVERS_FILE;
}
function readForWrite(file) {
  const f = readConfigFile(file, { what: 'approver registry' });
  if (f.errors.length) throw new Error(f.errors.join('; '));
  if (!f.exists || f.text == null) return { approvers: [], version: null, quorum: null };
  const r = parseRegistry(f.text, file);
  if (r.errors.length) throw new Error(`the approver registry has errors, fix them first:\n  ${r.errors.join('\n  ')}`);
  return r;
}
function save(file, doc) {
  const text = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new Error('the approver registry would be larger than 64 KB');
  writeConfigFile(file, text);
  cache = null; quorumCache = null;
}
const nowIso = (now) => new Date(now).toISOString();
/** A new approver entry from CLI options, validated against the list it joins. */
function newEntry(list, id, { name, publicKey, telegram, roles } = {}, now) {
  const key = String(id ?? '').trim();
  if (!APPROVER_ID_RE.test(key)) throw new Error('approver id must be 1-32 characters: a-z, 0-9, "-" or "_", starting with a letter or digit');
  if (list.some((a) => a.id === key)) throw new Error(`approver ${key} already exists`);
  if (revoked().has(key)) throw new Error(`approver id ${key} was disabled before: pick another id`);
  // a new name: no control, format, invisible or unassigned character (teamlog.js printable would show it as \uXXXX; a
  // name approvers read must look like what it is). Names already in a roster load as they are and are printed escaped
  if (name != null && hasUnprintable(String(name))) throw new Error(`approver name ${printable(String(name).slice(0, 80))}: a name must be visible characters only (no control, bidirectional, zero-width, tag, variation selector or other invisible character)`);
  const at = nowIso(now);
  const entry = Object.fromEntries(Object.entries({
    id: key, name: name ? String(name).trim() : key, publicKey: String(publicKey ?? '').trim(),
    telegram: telegram != null && telegram !== '' ? String(telegram).trim() : undefined,
    roles: roles ? (Array.isArray(roles) ? roles : String(roles).split(',')).map((r) => String(r).trim().toLowerCase()).filter(Boolean) : undefined,
    createdAt: at, updatedAt: at,
  }).filter(([, v]) => v !== undefined));
  const check = parseRegistry(JSON.stringify({ approvers: [...list, entry] }), 'new approver');
  if (check.errors.length) throw new Error(check.errors.join('\n'));
  return entry;
}
/** The roster as it stands: version, hash, quorum, approvers, whether the ledger anchors it. */
export function rosterState() {
  const reg = load();
  const anchor = rosterLedger.latest();
  const hash = reg.version != null ? rosterHash({ version: reg.version, quorum: reg.quorum, approvers: reg.approvers }) : null;
  return { enabled: reg.enabled, errors: reg.errors, chainProblem: reg.chainProblem ?? null, anchored: Boolean(anchor), version: reg.version, hash, quorum: reg.quorum, rules: reg.enabled && !reg.errors.length ? formatQuorum(quorumRules()) : null, approvers: listApprovers(), ledger: anchor, file: reg.source.kind === 'file' ? reg.source.file : null };
}
// a rule the team cannot meet would park every matching request for good
function unmeetable(rules, approvers) {
  const act = approvers.filter((a) => !a.disabled);
  return rules.filter((r) => act.filter((a) => !r.role || (a.roles ?? []).includes(r.role)).length < r.n).map((r) => `rule ${formatRule(r)} needs ${r.n} approver(s)${r.role ? ` with role ${r.role}` : ''}, but the roster has ${act.filter((a) => !r.role || (a.roles ?? []).includes(r.role)).length} active`);
}
/**
 * `leeway-mcp team init`: the first roster, from the approvers given and / or the 0.9 registry file, with its quorum.
 * Recorded in the ledger (roster_changed) before the file is written. With an owner key it is signed in the 1.5.3 format,
 * bound to this ledger: the signed payload names the ledger's last entry (an empty ledger gets a first entry, a random
 * nonce, so that there is one) and the roster entry it follows (none, or the last one with `replace`).
 * Refused once a roster counts (later changes go through proposeRosterChange; a chain that fails goes through `team
 * sign`). Roster entries that no owner key in force approved (written before `team init`, by anything running as this OS
 * user) never block it: with `replace` (`team init --replace`, owner key only) the new first roster supersedes them,
 * built from the approvers given only (never from a file that could have been written with them).
 * `preview`: returns what would be signed ({roster, hash, version, supersedes}) and records nothing.
 */
export function initRoster({ approvers = [], quorum, signer = null, by = 'cli', now = Date.now(), replace = false, preview = false } = {}) {
  requireOwnerKey('team init'); // no owner key and no opt-out: refused before anything is written (1.3.0)
  // 1.9.0 probation (probation.js): an owner key nobody confirmed creates no new approval authority, so it signs no roster
  // (hands-on review 1.9.0 round 2, P1-1). Votes of any roster stay bounded by probation too (approvals.js, policy.js)
  { const why = probationAuthorityProblem('team init'); if (why) throw new Error(why); }
  const existing = rosterLedger.latest();
  let rosters = [], approvedVersion = 0;
  if (existing) {
    const c = checkRosterEntries(rosterLedger.entries() ?? []);
    rosters = c.rosters; approvedVersion = c.approvedVersion ?? 0;
    if (!c.problem || c.problem.lastGood >= 0) throw new Error(`a roster is already recorded in the ledger (v${existing.version}): change it with \`leeway-mcp team add | remove | quorum ... --as <approver>\`${c.problem ? ', or restore the last approved roster with \`leeway-mcp team sign\`' : ''}`);
    if (!ownerKeyConfigured()) throw new Error(`the ledger already holds ${rosters.length} roster entr${rosters.length === 1 ? 'y' : 'ies'} and there is no owner key to sign a first roster that supersedes them: set the team up on a new ledger (a new state folder), or run \`leeway-mcp owner-key init\` first`);
    if (!replace) throw new Error(`the ledger already holds ${rosters.length} roster entr${rosters.length === 1 ? 'y' : 'ies'} that no roster approved by the owner key in force leads to (the first at ledger entry ${rosters[0].seq}; \`leeway-mcp team log\` shows them). Nothing was recorded. If one of them is your team (after an owner key rotation, for example), restore it with \`leeway-mcp team sign\`. To start a new team that supersedes them, run \`leeway-mcp team init --replace --approver <id>=<key> ...\``);
  }
  const file = writableFile();
  const cur = existing ? { approvers: [], version: null } : readForWrite(file);
  if (cur.version != null) throw new Error(`${file} already carries roster v${cur.version} but the ledger records none: restore the ledger, or remove the file to start over`);
  let list = cur.approvers.map(({ proof, ...a }) => a);
  for (const a of approvers) list = [...list, newEntry(list, a.id, a, now)];
  if (!list.filter((a) => !a.disabled).length) throw new Error('a roster needs at least one approver: add --approver <id>=<public key> (each approver prints theirs with `leeway-mcp team join <id>`)');
  const q = parseQuorum(quorum ?? env.LEEWAY_QUORUM ?? 'default=1', 'quorum');
  if (q.errors.length) throw new Error(q.errors.join('\n'));
  if (!q.rules.some((x) => x.key === 'default' && !x.role && !x.via)) q.rules.unshift({ key: 'default', n: 1, role: null, via: null });
  const bad = unmeetable(q.rules, list);
  if (bad.length) throw new Error(bad.join('\n'));
  const version = existing ? nextVersionOf(rosters, approvedVersion) : 1;
  const roster = { version, quorum: formatQuorum(q.rules), approvers: list };
  const hash = rosterHash(roster);
  const last = rosters.at(-1) ?? null;
  const supersedes = rosters.map((r) => ({ version: r.version, seq: r.seq }));
  // which approvers come from an approver file already at the roster path (a 0.9 registry) rather than from --approver:
  // anything running as this OS user can have written that file, so the preview names them
  const fromFile = new Set(cur.approvers.map((a) => a.id));
  if (preview) return { version, hash, quorum: roster.quorum, approvers: list.map((a) => ({ ...rosterEntryView(a), fromFile: fromFile.has(a.id) })), supersedes, file };
  let change = { op: 'init' }, proof = null, prevRoster = null;
  if (ownerKeyConfigured()) {
    // bound to this ledger: the roster entry it follows (none, or the last one it supersedes) and the ledger's last entry
    if (!rosterLedger.tip()) rosterLedger.open(now);
    const tip = rosterLedger.tip();
    if (!tip) throw new Error('the ledger fails verification: no roster can be recorded until the owner checks it');
    change = { op: 'init', follows: last ? { seq: last.seq, hash: last.entryHash } : null, ledgerTip: { seq: tip.seq, hash: tip.hash } };
    prevRoster = last ? last.hash : null;
    proof = proofFor(signer && typeof signer === 'object' ? signer : null, rosterPayloadV2({ ...roster, hash, prevRoster, change }));
    if (!proof) throw new Error('an owner key is configured: the first roster must be signed with it (run `leeway-mcp team init` in a terminal and enter the owner passphrase)');
  } else if (last) throw new Error('without an owner key a first roster cannot supersede roster entries already in the ledger');
  const entry = rosterLedger.record({ kind: 'roster_changed', version, rosterHash: hash, prevRoster, quorum: roster.quorum, approvers: list.map(rosterEntryView), change, ...(proof && { proof }), by: String(by) }, now);
  save(file, { version, quorum: roster.quorum, hash, approvers: list });
  return { version, hash, quorum: roster.quorum, approvers: list.map((a) => view(a, a.disabled ? 'disabled' : 'active')), file, seq: entry?.seq ?? null, signed: Boolean(proof), supersedes };
}
const p = (x) => Boolean(x);
/**
 * The quorum a roster change needs: every rule in force, counted with key-signed votes only, and at least two approvers
 * when the team has two or more (a `kind:roster` rule can raise it further through requirementFor). A roster change could
 * change what any rule protects, so it needs what the strictest of them needs.
 */
export function rosterRequirement() {
  const active = activeApprovers().length;
  const all = quorumRules().map((r) => ({ key: r.key, n: r.n, role: r.role, via: 'key' }));
  return mergeNeeds(all, [{ key: 'default', n: Math.min(2, Math.max(1, active)), role: null, via: 'key' }]);
}
/** The next roster after `change` is applied to roster `cur` ({version, quorum, approvers}); throws when it cannot be. */
function nextRoster(cur, change, now) {
  const list = cur.approvers.map(({ proof, ...a }) => ({ ...a }));
  const op = change?.op;
  if (op === 'add') {
    const e = newEntry(list, change.id, change, now);
    return { version: cur.version + 1, quorum: cur.quorum, approvers: [...list, e] };
  }
  if (op === 'remove') {
    const i = list.findIndex((a) => a.id === String(change.id));
    if (i < 0) throw new Error(`no approver ${change.id}`);
    if (list[i].disabled) throw new Error(`approver ${change.id} is already disabled`);
    list[i] = { ...list[i], disabled: true, updatedAt: nowIso(now) };
    const next = { version: cur.version + 1, quorum: cur.quorum, approvers: list };
    const bad = unmeetable(parseQuorum(cur.quorum).rules, list);
    if (bad.length) throw new Error(`removing ${change.id} would leave a quorum the team cannot meet: ${bad.join('; ')}`);
    return next;
  }
  if (op === 'quorum') {
    const q = parseQuorum(String(change.quorum ?? ''), 'quorum');
    if (q.errors.length) throw new Error(q.errors.join('\n'));
    if (!q.rules.some((x) => x.key === 'default' && !x.role && !x.via)) q.rules.unshift({ key: 'default', n: 1, role: null, via: null });
    const bad = unmeetable(q.rules, list);
    if (bad.length) throw new Error(bad.join('\n'));
    return { version: cur.version + 1, quorum: formatQuorum(q.rules), approvers: list };
  }
  throw new Error('a roster change is add, remove or quorum');
}
/**
 * A roster change as the parameters of a request of kind `roster` (approvals.js createApproval): the change, the roster
 * it applies to (version and hash) and the roster it produces. Approvers vote on the request; when its quorum is met,
 * applyRosterChange checks the roster is still the one the votes were cast for and applies it.
 */
export function proposeRosterChange(change, { now = Date.now() } = {}) {
  const reg = load();
  if (!reg.enabled) throw new Error('team approvals are off: no registry is configured');
  if (reg.errors.length) throw new Error(`the roster has errors: ${reg.errors[0]}`);
  if (reg.version == null || !reg.anchor) throw new Error('the roster is not anchored in the ledger yet: run `leeway-mcp team init` first');
  const cur = { version: reg.version, quorum: reg.quorum, approvers: reg.approvers };
  const prev = rosterHash(cur);
  const next = nextRoster(cur, change, now);
  const nextHash = rosterHash(next);
  // the roster entry this change modifies, by its ledger entry hash (1.5.3): the votes are bound to it (the parameter hash
  // covers the change), so they count only for a change of that very entry of this ledger
  if (!Number.isSafeInteger(reg.anchor?.seq) || typeof reg.anchor?.entry !== 'string') throw new Error('the roster entry in force has no ledger entry hash: the ledger does not verify');
  const base = { seq: reg.anchor.seq, hash: reg.anchor.entry };
  const c = change.op === 'add' ? { op: 'add', ...rosterEntryView(next.approvers.at(-1)) } : change.op === 'remove' ? { op: 'remove', id: String(change.id) } : { op: 'quorum', quorum: next.quorum };
  delete c.disabled;
  c.base = base;
  const summary = change.op === 'add' ? `Roster change: add approver ${c.id}${c.name !== c.id ? ` ("${c.name}")` : ''}${c.roles.length ? ` with roles ${c.roles.join(', ')}` : ''}${c.telegram ? `, Telegram ${c.telegram}` : ''}, key ${fingerprint(c.publicKey)} (roster v${cur.version} -> v${next.version})`
    : change.op === 'remove' ? `Roster change: remove approver ${c.id} (roster v${cur.version} -> v${next.version})`
    : `Roster change: quorum ${cur.quorum} -> ${next.quorum} (roster v${cur.version} -> v${next.version})`;
  return { params: { kind: 'roster', version: next.version, prevRoster: prev, nextRoster: nextHash, change: c }, summary, next };
}
/**
 * Applies an approved roster change (approvals.js, under the approvals lock, once the quorum is met): the roster must
 * still be the one the change was proposed for, the change must produce the roster hash the approvers signed, the ledger
 * gets the roster_changed entry first, then the file is written. Throws when the change is stale (the roster moved on).
 */
export function applyRosterChange(params, { approval = null, by = 'quorum', now = Date.now() } = {}) {
  const reg = load();
  if (reg.errors.length) throw new Error(`the roster has errors: ${reg.errors[0]}`);
  const cur = { version: reg.version, quorum: reg.quorum, approvers: reg.approvers };
  if (reg.version == null || rosterHash(cur) !== params?.prevRoster) throw new Error(`roster change is stale: it was proposed for roster ${String(params?.prevRoster ?? '').slice(0, 16)}… but the roster is now v${reg.version ?? '?'}; propose it again`);
  // the roster entry it was proposed for must be the one in force (1.5.3: by ledger entry; a change proposed by 1.5.2 names
  // none, and the live check counts it only before the ledger's first 1.5.3 owner signature)
  const b = params?.change?.base;
  if (b != null && (b.seq !== reg.anchor?.seq || b.hash !== reg.anchor?.entry)) throw new Error(`roster change is stale: it was proposed for the roster of ledger entry ${Number(b?.seq) || '?'}, but the roster in force is ledger entry ${reg.anchor?.seq ?? '?'}; propose it again`);
  const next = nextRoster(cur, params.change, now);
  const hash = rosterHash(next);
  if (hash !== params.nextRoster || next.version !== params.version) throw new Error('roster change does not produce the roster the approvers signed: nothing was applied');
  const file = writableFile();
  const entry = rosterLedger.record({ kind: 'roster_changed', version: next.version, rosterHash: hash, prevRoster: params.prevRoster, quorum: next.quorum, approvers: next.approvers.map(rosterEntryView), change: params.change, ...(approval && { approval: String(approval) }), by: String(by) }, now);
  save(file, { version: next.version, quorum: next.quorum, hash, approvers: next.approvers });
  return { version: next.version, hash, quorum: next.quorum, seq: entry?.seq ?? null };
}
const SIGN_VERSION_WINDOW = 1000;
// The version an owner-signed roster takes (versions are labels; nothing depends on them but readability): the one after
// the highest recorded when that is at most SIGN_VERSION_WINDOW above the last approved version (1.5.2 reads the highest
// version as the roster in force), else the one after the last approved version, so that entries nobody approved, however
// many and however high, never use up the versions left for a recovery
const nextVersionOf = (rosters, approvedVersion = 0) => {
  const highest = rosters.reduce((m, r) => (rosterVersionOk(r.version) ? Math.max(m, r.version) : m), 0);
  return highest + 1 <= Math.min(MAX_ROSTER_VERSION, approvedVersion + SIGN_VERSION_WINDOW) ? highest + 1 : approvedVersion + 1;
};
/**
 * What `leeway-mcp team sign` would sign, shown to the owner before the passphrase. It never takes an unapproved version
 * on its own: the default (`from`) is the last approved roster, the last one that verifies under the owner key in force
 * (signed with it, or approved by the team after such a roster). When none does, there is no default: the first roster is
 * not signed with the owner key in force (`firstSig` 'none': not signed; 'earlier': signed with an earlier owner key of the
 * owner-state history, named in `firstKey`; 'bad': signed with a key the owner state never held), and `chain` is the
 * roster the team's own chain leads to (that first roster, the versions the team approved after it and the versions
 * signed with an earlier owner key of the owner state), shown as UNAPPROVED with its approvers. The owner then picks it,
 * or another version, only by its ledger entry. Every roster entry after the default (or after `chain`) is listed in
 * `later` as UNAPPROVED, with what it changes against it (keys by fingerprint, approvers added and removed, the quorum).
 * The signed roster is bound to this ledger: it follows the last roster entry (`base`, by ledger entry hash) and names the
 * ledger's last entry (`tip`), so it restores the chain whatever was appended before it, here only.
 * `otherKeys`: the owner-state history's owner keys ([{key, how, at}]) to say which one signed what (never counted).
 * @returns {{problem, approvedBy: 'owner'|null, base: {version, seq, hash, entry}, tip: {seq, hash}|null,
 *   from: {version, seq}|null, fromRoster, firstSig: string|null, firstKey: object|null, chain: {version, seq, roster}|null,
 *   next: {version, quorum, approvers}|null, restores: boolean, later: object[], nextVersion: number}}
 */
export function rosterToSign({ otherKeys = [] } = {}) {
  const list = rosterLedger.entries() ?? [];
  const { rosters, problem, approvedVersion = 0 } = checkRosterEntries(list, { otherKeys });
  if (!rosters.length || !rosterLedger.latest()) throw new Error('no roster is recorded in the ledger: create one with `leeway-mcp team init`');
  const last = rosters.at(-1);
  const nextVersion = nextVersionOf(rosters, approvedVersion);
  const base = { version: last.version, seq: last.seq, hash: last.hash, entry: last.entryHash };
  const tip = rosterLedger.tip();
  if (!problem) return { problem: null, approvedBy: null, base, tip, from: { version: last.version, seq: last.seq }, fromRoster: last, firstSig: null, firstKey: null, chain: null, next: null, restores: false, later: [], nextVersion };
  const def = problem.lastGood >= 0 ? rosters[problem.lastGood] : null;
  let chain = null;
  if (!def) {
    // nothing verifies under the owner key in force: the roster the team's own chain leads to, offered by its ledger entry only
    const w = rosterChainWalk(rosters, { keyed: false, anyFirst: true, earlier: true });
    const j = w.problem ? w.problem.lastGood : w.good;
    if (j >= 0) chain = { version: rosters[j].version, seq: rosters[j].seq, roster: rosters[j] };
  }
  const ref = def ?? chain?.roster ?? null;
  const hashOk = (r) => r.checks.find((c) => c.name === 'roster hash')?.ok === true && !r.checks.some((c) => c.name === 'entry shape');
  const firstFail = (r) => r.checks.find((c) => c.ok === false) ?? (r === rosters[0] ? r.checks.find((c) => c.name === 'owner signature') : null);
  const later = rosters.filter((r) => !ref || r.seq > ref.seq).map((r) => ({
    version: r.version, seq: r.seq, change: r.change, by: r.by, roster: r, selectable: hashOk(r),
    why: (() => { const c = firstFail(r); return c ? `${c.name}: ${c.detail}` : 'it follows a version that does not verify'; })(),
    diff: ref ? rosterDiff(ref, r) : rosterDiff({ quorum: '', approvers: [] }, r),
  }));
  return { problem, approvedBy: def ? 'owner' : null, base, tip, from: def ? { version: def.version, seq: def.seq } : null, fromRoster: def, firstSig: rosters[0].ownerSig, firstKey: rosters[0].sigKey ?? null, chain, next: def ? { version: nextVersion, quorum: def.quorum, approvers: fileApprovers(def) } : null, restores: Boolean(def) && def !== last, later, nextVersion };
}
const fileApprovers = (r) => r.approvers.map(({ telegram, ...a }) => ({ ...a, ...(telegram != null && { telegram }) }));
/** Why `team sign` has nothing to sign by default (no roster approved by the owner key in force), and what to do. */
export function nothingApprovedText(s) {
  const pickable = (s.chain ? 1 : 0) + s.later.filter((l) => l.selectable).length;
  if (!pickable) return 'nothing was signed: no roster in the ledger can be restored (every roster entry fails its own checks: its roster hash does not match). If this team is yours, set it up again: `leeway-mcp team init --replace --approver <id>=<key> ...` (a new first roster, signed with your owner key, that supersedes these entries), or a new ledger, or restore the ledger from a backup made before the first of these entries';
  return `nothing was signed: no roster is approved by the owner key in force, so there is no default. Type the ledger entry of the roster you checked${s.chain ? ` (the team's own chain leads to ledger entry ${s.chain.seq}, roster v${s.chain.version})` : ''}, or run \`leeway-mcp team sign --entry <ledger entry>\`. If no roster listed is yours, do not sign: stop the agent (docs/AGENT_PROOF.md), then set the team up again (\`leeway-mcp team init --replace ...\`) or restore the ledger from a backup`;
}
/**
 * `leeway-mcp team sign` (owner, owner key in force): records a roster checked by the owner as the next version, signed
 * with the owner key and bound to this ledger (rosterPayloadV2: the roster entry it follows, the ledger's last entry), then
 * writes the roster file. `entry`: the ledger entry of the roster to sign; by default the last approved roster
 * (rosterToSign `from`); another one only when it is the team's chain (`chain`) or a later roster entry rosterToSign
 * lists. `expectBase`: the ledger entry of the last roster entry the owner saw in the preview; refused when another roster
 * entry was appended since. Refused when the roster chain verifies (nothing to sign), without an owner key, and when
 * nothing is approved and no entry was given.
 */
/**
 * What `leeway-mcp team sign --rebind` would sign, shown to the owner before the passphrase: the roster in force (the last
 * roster entry, when the chain verifies), signed again as the next version bound to this ledger. `provenance`: the roster
 * entries it descends from with how each counted (teamlog.js rosterProvenance: `legacy` when one is in the 1.5.2 format);
 * `origins`: for each approver, the entry of that chain where they appear first with their key; `cutover`: the ledger's
 * roster cut-over. Refused when the chain does not verify (`team sign` restores it, bound to this ledger as well).
 */
export function rosterToRebind({ otherKeys = [] } = {}) {
  const c = checkRosterEntries(rosterLedger.entries() ?? [], { otherKeys });
  if (!c.rosters.length || !rosterLedger.latest()) throw new Error('no roster is recorded in the ledger: create one with `leeway-mcp team init`');
  if (!ownerKeyConfigured()) throw new Error('team sign --rebind needs an owner key: run `leeway-mcp owner-key init` in your own terminal first');
  if (c.problem) throw new Error(`the roster chain does not verify (roster v${c.problem.version}, ledger entry ${c.problem.seq}: ${c.problem.why}): run \`leeway-mcp team sign\` without --rebind, which restores the last approved roster bound to this ledger`);
  const last = c.rosters.at(-1);
  const origins = new Map(last.approvers.map((a) => [a.id, c.provenance.entries.find((x) => x.approvers.some((b) => b.id === a.id && b.publicKey === a.publicKey)) ?? null]));
  return { base: { version: last.version, seq: last.seq, hash: last.hash, entry: last.entryHash }, tip: rosterLedger.tip(), roster: last, nextVersion: nextVersionOf(c.rosters, c.approvedVersion ?? 0), provenance: c.provenance, origins, cutover: c.cutover ?? null };
}
export function signRoster({ signer = null, entry = null, expectBase = null, rebind = false, by = 'cli', now = Date.now() } = {}) {
  requireOwnerKey('team sign');
  // 1.9.0 probation (probation.js): an owner key nobody confirmed signs no roster, as it inits none (initRoster)
  { const why = probationRosterSignProblem(rebind ? 'team sign --rebind' : 'team sign'); if (why) throw new Error(why); }
  if (!ownerKeyConfigured()) throw new Error('team sign needs an owner key: run `leeway-mcp owner-key init` in your own terminal first');
  // --rebind: the roster in force, signed again bound to this ledger (the chain verifies)
  const s = rebind ? (() => { const b = rosterToRebind(); return { ...b, problem: null, from: { version: b.roster.version, seq: b.roster.seq }, fromRoster: b.roster, later: [], chain: null }; })() : rosterToSign();
  if (!s.problem && !rebind) throw new Error(`the roster chain verifies (roster v${s.base.version}): nothing to sign${rosterLegacyNote() ? '; it rests on roster entries in the format of Leeway 1.5.2 or earlier: `leeway-mcp team sign --rebind` signs it bound to this ledger' : ''}`);
  if (rebind && entry != null) throw new Error('team sign --rebind signs the roster in force: --entry does not apply');
  if (expectBase != null && Number(expectBase) !== s.base.seq) throw new Error(`a roster entry was added to the ledger since team sign showed it (the last one is now ledger entry ${s.base.seq}, not ${expectBase}): nothing was signed. Run \`leeway-mcp team sign\` again and check what it shows`);
  let pick = s.fromRoster;
  if (entry != null && Number(entry) !== s.from?.seq) {
    const l = s.chain && s.chain.seq === Number(entry) ? { version: s.chain.version, seq: s.chain.seq, selectable: true, roster: s.chain.roster } : s.later.find((x) => x.seq === Number(entry));
    if (!l) throw new Error(`ledger entry ${entry} is not a roster version team sign lists: nothing was signed`);
    if (!l.selectable) throw new Error(`roster v${l.version} (ledger entry ${l.seq}) cannot be restored: its roster hash does not match its contents. Nothing was signed`);
    pick = l.roster;
  }
  if (!pick) throw new Error(nothingApprovedText(s));
  if (!rosterVersionOk(s.nextVersion)) throw new Error(`no roster version is left to record: the last approved roster is v${s.nextVersion - 1}, the highest Leeway reads is v${MAX_ROSTER_VERSION}. Nothing was signed; set the team up again (\`leeway-mcp team init --replace ...\`)`);
  if (typeof s.base.entry !== 'string' || !s.tip) throw new Error('the ledger fails verification: nothing was signed');
  const next = { version: s.nextVersion, quorum: pick.quorum, approvers: fileApprovers(pick) };
  const hash = rosterHash(next);
  // the roster as a roster file must load (approver keys, quorum rules): a ledger entry that carries one that does not is
  // not signed
  const check = parseRegistry(JSON.stringify({ version: next.version, quorum: next.quorum, hash, approvers: next.approvers }), `roster v${pick.version}`);
  if (check.errors.length) throw new Error(`roster v${pick.version} (ledger entry ${pick.seq}) cannot be restored: ${printable(check.errors[0])}. Nothing was signed`);
  const file = writableFile();
  const change = { op: 'sign', from: pick.version, entry: pick.seq, ...(rebind && { rebind: true }), follows: { seq: s.base.seq, hash: s.base.entry }, ledgerTip: { seq: s.tip.seq, hash: s.tip.hash } };
  const payload = rosterPayloadV2({ ...next, hash, prevRoster: s.base.hash, change });
  const proof = proofFor(signer && typeof signer === 'object' ? signer : null, payload);
  if (!proof || proof.via !== 'owner' || !verifyProof(payload, proof)) throw new Error('the roster must be signed with the owner key in force: run `leeway-mcp team sign` in a terminal and enter the owner passphrase');
  const rec = rosterLedger.record({ kind: 'roster_changed', version: next.version, rosterHash: hash, prevRoster: s.base.hash, quorum: next.quorum, approvers: next.approvers.map(rosterEntryView), change, proof, by: String(by) }, now);
  save(file, { version: next.version, quorum: next.quorum, hash, approvers: next.approvers });
  return { version: next.version, hash, quorum: next.quorum, approvers: next.approvers.map((a) => a.id), restores: pick.seq !== s.base.seq, from: { version: pick.version, seq: pick.seq }, unapproved: pick !== s.fromRoster, rebind: Boolean(rebind), file, seq: rec?.seq ?? null };
}
/** `leeway-mcp team join <id>`: where the owner's machine keeps its default team server (never a key). */
export const teamClientFile = path.join(os.homedir(), '.leeway-mcp', 'team.json');

/* ---------------- 0.9 owner CLI: leeway-mcp approvers add | disable (until the roster is anchored) ---------------- */
const anchoredRefusal = (what) => `the roster is anchored in the ledger (v${rosterLedger.latest()?.version}): ${what} is a roster change that needs the team's quorum. Run \`leeway-mcp team ${what === 'adding an approver' ? 'add <id> --public-key <key>' : 'remove <id>'} --as <approver>\` and have the other approvers vote on it`;
function sign(a, signer) {
  const { proof, ...rest } = a;
  const pr = proofFor(signer && typeof signer === 'object' ? signer : null, approverPayload(rest));
  if (ownerKeyConfigured() && !pr) throw new Error('an owner key is configured: approver changes must be signed with it (run `leeway-mcp approvers ...` in a terminal and enter the owner passphrase)');
  return pr ? { ...rest, proof: pr } : rest;
}
/** Owner-only, 0.9 registries (no anchored roster): register an approver. */
export function addApprover(id, opts = {}, { signer = null, now = Date.now(), disabledIds = new Set() } = {}) {
  requireOwnerKey('approvers add');
  { const why = probationAuthorityProblem('approvers add'); if (why) throw new Error(why); }
  if (rosterLedger.latest()) throw new Error(anchoredRefusal('adding an approver'));
  const file = writableFile();
  const cur = readForWrite(file);
  if (cur.version != null) throw new Error(`${file} is a roster (v${cur.version}): change it with \`leeway-mcp team add ... --as <approver>\``);
  const key = String(id ?? '').trim();
  if (disabledIds.has(key)) throw new Error(`approver id ${key} was disabled before: pick another id`);
  const entry = newEntry(cur.approvers, key, opts, now);
  const signed = sign(entry, signer);
  save(file, { approvers: [...cur.approvers, signed] });
  return { approver: view(signed, 'active'), file };
}
/** Owner-only, 0.9 registries: disable an approver for good. `record` writes the ledger entry (policy.js recordApproverEvent). */
export function disableApprover(id, { signer = null, now = Date.now(), record = () => {} } = {}) {
  if (rosterLedger.latest()) throw new Error(anchoredRefusal('removing an approver'));
  const file = writableFile();
  const cur = readForWrite(file);
  if (cur.version != null) throw new Error(`${file} is a roster (v${cur.version}): change it with \`leeway-mcp team remove <id> --as <approver>\``);
  const list = cur.approvers;
  const i = list.findIndex((a) => a.id === String(id));
  if (i < 0) throw new Error(`no approver ${id}`);
  const next = sign({ ...list[i], disabled: true, updatedAt: nowIso(now) }, signer);
  record(list[i].id);
  list[i] = next;
  save(file, { approvers: list });
  return { approver: view(next, 'disabled'), file };
}

// Start-up validation: an invalid registry or quorum rule set refuses to start the server (index.js). The roster anchor
// is checked once policy.js has wired the ledger in (checkTeamStartup, called from policy.js).
export function checkTeamStartup() {
  const src = registrySource();
  if (src.error) configErrors.push(src.error);
  // a roster chain that does not verify is not a configuration error: the server starts, says so (WARNING, the owner's
  // channels, doctor) and no approver's vote counts (load)
  if (src.kind) { const reg = load(); for (const e of reg.errors) if (e !== reg.chainProblem) configErrors.push(e); }
  const q = parseQuorum(env.LEEWAY_QUORUM ?? '');
  for (const e of q.errors) configErrors.push(e);
  const veto = String(env.LEEWAY_QUORUM_DENY_VETO ?? '').trim().toLowerCase();
  if (veto && !['on', 'off', 'true', 'false', '1', '0', 'yes', 'no'].includes(veto)) configErrors.push(`LEEWAY_QUORUM_DENY_VETO="${env.LEEWAY_QUORUM_DENY_VETO}" is invalid: expected on or off`);
  // a rule no registered team can ever meet would park every matching request for good: say so at start-up
  // (without an owner key and without the opt-out no approver counts: the start-up warning says so, index.js)
  if (src.kind && !load().errors.length && !q.errors.length && !teamNeedsOwnerKey()) {
    const act = activeApprovers();
    for (const r of quorumRules()) {
      const have = act.filter((a) => !r.role || a.roles.includes(r.role)).length;
      if (have < r.n) configErrors.push(`LEEWAY_QUORUM rule ${formatRule(r)} needs ${r.n} approver(s)${r.role ? ` with role ${r.role}` : ''}, but the registry has ${have} active`);
    }
  }
}
