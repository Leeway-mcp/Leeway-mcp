// Team approvals (roadmap 1.0, "Team version, self-hosted first"): several approvers instead of one owner. A request
// that needs a human becomes usable only when M distinct approvers have approved it, and every decision is signed by
// the approver who made it.
//
//   LEEWAY_APPROVERS='{"approvers":[...]}'      the approver registry inline, in the MCP client / service env
//   LEEWAY_APPROVERS_FILE=/path/approvers.json  the registry in a JSON file (written by `leeway-mcp approvers add`)
//   LEEWAY_QUORUM="default=1;over:500=2;authority=2;agent:treasury=2"
//   LEEWAY_QUORUM_DENY_VETO=on                  one deny from any approver denies the request (default on)
//
// Both registry settings are env-only: the config file (configfile.js) can neither set them nor point at another
// registry. The file gets the config file's safety checks (no symlink, regular file, at most 64 KB; on POSIX owned by
// this user or root and not writable by group or others). Without either, Leeway runs in single-owner mode exactly as
// before: nothing in this module is consulted.
//
// An approver: { id, name, publicKey (Ed25519, base64 SPKI), telegram (Telegram user id, optional), roles: [] }.
// With an owner key (owner.js), each entry must carry the owner's signature over all its fields (`approvers add` signs
// it after the owner passphrase prompt): an entry added or edited without the key counts as no approver. Disabling an
// approver is written to the hash-chained ledger, so restoring an older copy of the file does not bring it back.
//
// Quorum rules: `key=N` or `key=N@role`, optionally followed by the flag `via:key`, separated by ";". A request must
// satisfy EVERY rule that matches it: N distinct approvers (holding `role`, when given) approved it; with `via:key`, only
// votes signed with the approver's own key (CLI `--as`) count for that rule, never a Telegram attestation. Keys:
//   default         every request (always present: at least 1)
//   over:<usd>      the request moves more than <usd> (an unpriced value counts as over every threshold)
//   authority       the action changes who controls a contract or account (ownership, admin, roles, upgrades, modules)
//   agent:<id>      the request comes from that agent (multi-agent mode), or a grant / session / mandate for it
//   kind:<kind>     tx, swap, x402, proxy_tx, proxy_sign, ... and grant, session, mandate for those creations
// Rules are combined with AND, so a rule can only raise what a request needs; the default rule is always there. A rule
// with `via:key` is a rule of its own next to the same rule without it (`authority=2;authority=2 via:key` needs two
// approvers, both by key). An untrusted config file can only add rules or raise N (configfile.js mergeQuorum), and can
// only turn the deny veto on. Grants and sessions count key-signed votes only, whatever the rules say: in team mode they
// are created from the CLI only.
//
// What is signed (votePayload): the subject (approval, grant, session, mandate), its id, the hash it is bound to (the
// approval's parameter hash, the grant / session payload hash, the mandate's scope hash), its use-by time, the decision
// and the approver. A CLI vote is the approver's Ed25519 signature (their key, unlocked with their own passphrase on a
// terminal). A Telegram vote is the server's attestation (keyed by the bot token, like owner.js attestTelegram) over the
// same payload plus the Telegram user id that pressed the button, which must be the approver's registered user id.
// Votes are counted only when their signature verifies against the registry as it is when the request is used, and
// only when the ledger holds the matching approval_vote entry (policy.js recordVote), so votes added to a JSON file
// count for nothing and a deny cannot be edited out of one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { configErrors } from './config.js';
import { readConfigFile, writeConfigFile, MAX_CONFIG_BYTES, QUORUM_RULE_RE } from './configfile.js';
import { ownerKeyConfigured, proofFor, verifyProof, attestTelegram } from './owner.js';

const env = process.env;
export const DEFAULT_APPROVERS_FILE = path.join(os.homedir(), '.leeway-mcp', 'approvers.json');
export const APPROVER_KEY_DIR = path.join(os.homedir(), '.leeway-mcp', 'approver-keys');
export const APPROVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const KNOWN = new Set(['id', 'name', 'publicKey', 'telegram', 'roles', 'disabled', 'createdAt', 'updatedAt', 'proof']);
export const MAX_QUORUM = 20;

const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
/** SHA-256 hex of the canonical JSON of `v`: what a grant / session vote is bound to. */
export const payloadHash = (v) => crypto.createHash('sha256').update(canonical(v)).digest('hex');

function parsePublic(b64) {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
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
const signedOk = (e) => !ownerKeyConfigured() || (e.proof?.via === 'owner' && verifyProof(approverPayload(e), e.proof));

/**
 * Parses and validates registry JSON ({"approvers":[...]} or a bare array). Strict: an unknown field, a bad id, a
 * duplicate id, public key or Telegram user id, a public key that is not Ed25519, a bad role is an error.
 * @returns {{approvers: object[], errors: string[]}}
 */
export function parseRegistry(text, where = 'LEEWAY_APPROVERS') {
  const errors = [];
  if (Buffer.byteLength(String(text ?? '')) > MAX_CONFIG_BYTES) return { approvers: [], errors: [`${where} is larger than 64 KB`] };
  let d;
  try { d = JSON.parse(String(text).replace(/^﻿/, '')); } catch (e) { return { approvers: [], errors: [`${where} is not valid JSON (${e.message})`] }; }
  const list = Array.isArray(d) ? d : d && typeof d === 'object' && Array.isArray(d.approvers) ? d.approvers : null;
  if (!list) return { approvers: [], errors: [`${where} must be {"approvers": [...]} or a JSON array`] };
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
    if (!parsePublic(a.publicKey)) bad('publicKey must be an Ed25519 public key (base64 SPKI, as `leeway-mcp approver-key init` prints it)');
    else if (keys.has(a.publicKey)) bad('two approvers share one public key'); else keys.add(a.publicKey);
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
  return { approvers, errors };
}

/* ---------------- loading (cached; a file is re-read when it changes) ---------------- */
let cache = null;
function load() {
  const src = registrySource();
  if (!src.kind) return { enabled: false, approvers: [], errors: src.error ? [src.error] : [], source: src, signed: new Map() };
  if (src.kind === 'inline') {
    const key = `inline:${src.text}:${ownerKeyConfigured()}`;
    if (cache?.key === key) return cache;
    const r = parseRegistry(src.text, 'LEEWAY_APPROVERS');
    return (cache = { key, enabled: true, approvers: r.errors.length ? [] : r.approvers, errors: r.errors, source: src, signed: new Map(r.approvers.map((a) => [a.id, signedOk(a)])) });
  }
  let st = null;
  try { st = fs.lstatSync(src.file); } catch { /* reported below */ }
  const key = st ? `file:${src.file}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}:${ownerKeyConfigured()}` : `file:${src.file}:missing`;
  if (cache?.key === key) return cache;
  const f = readConfigFile(src.file, { what: 'approver registry' });
  const errors = [...f.errors];
  if (!f.exists) errors.push(`${src.file} (LEEWAY_APPROVERS_FILE) does not exist: run \`leeway-mcp approvers add <id> --public-key <key>\``);
  const r = !errors.length && f.text != null ? parseRegistry(f.text, src.file) : { approvers: [], errors: [] };
  errors.push(...r.errors);
  // a registry with any error is not used at all: no vote counts (fail closed, never a partial team)
  const approvers = errors.length ? [] : r.approvers;
  return (cache = { key, enabled: true, approvers, errors, source: src, signed: new Map(approvers.map((a) => [a.id, signedOk(a)])) });
}
/** Registry errors right now (a file can change while the server runs). */
export const teamErrors = () => load().errors;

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
  return reg.approvers.map((a) => ({ ...view(a, statusOf(a, reg, rv)), signed: Boolean(a.proof), fingerprint: fingerprint(a.publicKey) }));
}
const activeApprovers = () => listApprovers().filter((a) => a.status === 'active');
export const fingerprint = (b64) => crypto.createHash('sha256').update(Buffer.from(String(b64).trim(), 'base64')).digest('hex').toUpperCase().slice(0, 16).match(/../g).join(':');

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
/** The configured rules, with the default rule always present (at least 1). */
export function quorumRules() {
  const text = String(env.LEEWAY_QUORUM ?? '');
  if (quorumCache?.text === text) return quorumCache.rules;
  const r = parseQuorum(text);
  // an invalid rule set fails closed: it is a configuration error at start-up, and at run time nothing reaches quorum
  const rules = r.errors.length ? [{ key: 'default', n: MAX_QUORUM + 1, role: null, via: null, invalid: true }] : r.rules;
  if (!rules.some((x) => x.key === 'default' && !x.role && !x.via)) rules.unshift({ key: 'default', n: 1, role: null, via: null });
  quorumCache = { text, rules };
  return rules;
}
/** Whether a deny from one approver denies the request (LEEWAY_QUORUM_DENY_VETO, on unless set to off). */
export const denyVeto = () => !['off', 'false', '0', 'no'].includes(String(env.LEEWAY_QUORUM_DENY_VETO ?? 'on').trim().toLowerCase());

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
/** What an approver signs for one decision. */
export function votePayload({ subject, id, hash, useBy, decision, approver, via, tg = null }) {
  return { t: 'leeway-team-vote', v: 1, subject: String(subject), id: String(id), hash: String(hash), useBy: useBy == null ? null : String(useBy), decision: decision === 'approve' ? 'approve' : 'deny', approver: String(approver), via: String(via), ...(tg != null && { tg: String(tg) }) };
}
export const sigHash = (sig) => crypto.createHash('sha256').update(String(sig)).digest('hex').slice(0, 16);

/**
 * One approver's signed decision. `signer`: the approver's unlocked private key (CLI), or { telegram: <user id> }
 * for a button press (the user id must be the approver's registered Telegram id).
 * @returns {{approver, decision, via, sig, at, tg?}}
 */
export function castVote({ subject, id, hash, useBy, decision, approver, signer, now = Date.now() }) {
  if (!SUBJECTS.includes(subject)) throw new Error(`unknown vote subject ${subject}`);
  const ap = getApprover(approver);
  if (!ap) throw new Error(`${approver} is not an active registered approver (unknown, disabled, or unsigned with an owner key configured)`);
  const at = new Date(now).toISOString();
  if (signer && typeof signer === 'object' && 'telegram' in signer) {
    if (ap.telegram == null || String(signer.telegram) !== ap.telegram) throw new Error(`Telegram user ${signer.telegram} is not approver ${ap.id}`);
    const sig = attestTelegram(votePayload({ subject, id, hash, useBy, decision, approver: ap.id, via: 'telegram', tg: ap.telegram }));
    if (!sig) throw new Error('Telegram votes need LEEWAY_TELEGRAM_BOT_TOKEN');
    return { approver: ap.id, decision, via: 'telegram', tg: ap.telegram, sig, at };
  }
  if (!signer || typeof signer !== 'object' || signer.asymmetricKeyType !== 'ed25519') throw new Error(`approver ${ap.id} must sign this decision with their key (run the command in a terminal with --as ${ap.id} and enter that approver's passphrase)`);
  if (crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64') !== ap.publicKey) throw new Error(`this key is not approver ${ap.id}'s registered key`);
  const sig = crypto.sign(null, Buffer.from(canonical(votePayload({ subject, id, hash, useBy, decision, approver: ap.id, via: 'key' }))), signer).toString('base64');
  return { approver: ap.id, decision, via: 'key', sig, at };
}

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
 * `keyOnly` (grants and sessions, created from the CLI only) ignores Telegram votes altogether.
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

/* ---------------- owner CLI: leeway-mcp approvers add | list | disable ---------------- */
function writableFile() {
  const src = registrySource();
  if (src.error) throw new Error(src.error);
  if (src.kind === 'inline') throw new Error('the approver registry is inline (LEEWAY_APPROVERS): edit it in the client / service env, or move it to a file with LEEWAY_APPROVERS_FILE');
  return src.kind === 'file' ? src.file : DEFAULT_APPROVERS_FILE;
}
function readForWrite(file) {
  const f = readConfigFile(file, { what: 'approver registry' });
  if (f.errors.length) throw new Error(f.errors.join('; '));
  if (!f.exists || f.text == null) return [];
  const r = parseRegistry(f.text, file);
  if (r.errors.length) throw new Error(`the approver registry has errors, fix them first:\n  ${r.errors.join('\n  ')}`);
  return r.approvers;
}
function save(file, approvers) {
  const text = JSON.stringify({ approvers }, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new Error('the approver registry would be larger than 64 KB');
  writeConfigFile(file, text);
  cache = null;
}
function sign(a, signer) {
  const { proof, ...rest } = a;
  const p = proofFor(signer && typeof signer === 'object' ? signer : null, approverPayload(rest));
  if (ownerKeyConfigured() && !p) throw new Error('an owner key is configured: approver changes must be signed with it (run `leeway-mcp approvers ...` in a terminal and enter the owner passphrase)');
  return p ? { ...rest, proof: p } : rest;
}
/** Owner-only: register an approver (their public key comes from `leeway-mcp approver-key init <id>`). */
export function addApprover(id, { name, publicKey, telegram, roles } = {}, { signer = null, now = Date.now(), disabledIds = new Set() } = {}) {
  const file = writableFile();
  const list = readForWrite(file);
  const key = String(id ?? '').trim();
  if (!APPROVER_ID_RE.test(key)) throw new Error('approver id must be 1-32 characters: a-z, 0-9, "-" or "_", starting with a letter or digit');
  if (list.some((a) => a.id === key)) throw new Error(`approver ${key} already exists`);
  if (disabledIds.has(key) || revoked().has(key)) throw new Error(`approver id ${key} was disabled before: pick another id`);
  const at = new Date(now).toISOString();
  const entry = Object.fromEntries(Object.entries({
    id: key, name: name ? String(name).trim() : key, publicKey: String(publicKey ?? '').trim(),
    telegram: telegram != null && telegram !== '' ? String(telegram).trim() : undefined,
    roles: roles ? String(roles).split(',').map((r) => r.trim().toLowerCase()).filter(Boolean) : undefined,
    createdAt: at, updatedAt: at,
  }).filter(([, v]) => v !== undefined));
  const check = parseRegistry(JSON.stringify({ approvers: [...list, entry] }), 'new approver');
  if (check.errors.length) throw new Error(check.errors.join('\n'));
  const signed = sign(entry, signer);
  save(file, [...list, signed]);
  return { approver: view(signed, 'active'), file };
}
/** Owner-only: disable an approver for good. `record` writes the ledger entry (policy.js recordApproverEvent). */
export function disableApprover(id, { signer = null, now = Date.now(), record = () => {} } = {}) {
  const file = writableFile();
  const list = readForWrite(file);
  const i = list.findIndex((a) => a.id === String(id));
  if (i < 0) throw new Error(`no approver ${id}`);
  const next = sign({ ...list[i], disabled: true, updatedAt: new Date(now).toISOString() }, signer);
  record(list[i].id);
  list[i] = next;
  save(file, list);
  return { approver: view(next, 'disabled'), file };
}

// Start-up validation: an invalid registry or quorum rule set refuses to start the server (index.js).
{
  const src = registrySource();
  if (src.error) configErrors.push(src.error);
  if (src.kind) for (const e of load().errors) configErrors.push(e);
  const q = parseQuorum(env.LEEWAY_QUORUM ?? '');
  for (const e of q.errors) configErrors.push(e);
  const veto = String(env.LEEWAY_QUORUM_DENY_VETO ?? '').trim().toLowerCase();
  if (veto && !['on', 'off', 'true', 'false', '1', '0', 'yes', 'no'].includes(veto)) configErrors.push(`LEEWAY_QUORUM_DENY_VETO="${env.LEEWAY_QUORUM_DENY_VETO}" is invalid: expected on or off`);
  // a rule no registered team can ever meet would park every matching request for good: say so at start-up
  if (src.kind && !load().errors.length && !q.errors.length) {
    const act = activeApprovers();
    for (const r of q.rules) {
      const have = act.filter((a) => !r.role || a.roles.includes(r.role)).length;
      if (have < r.n) configErrors.push(`LEEWAY_QUORUM rule ${formatRule(r)} needs ${r.n} approver(s)${r.role ? ` with role ${r.role}` : ''}, but the registry has ${have} active`);
    }
  }
}
