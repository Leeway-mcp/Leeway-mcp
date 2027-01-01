// Policy engine: the guardrail between an AI agent and money.
// Enforced server-side, so nothing in a prompt can change these limits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { CHAINS } from './data.js';
import { ownerKeyConfigured, ownerProofRequired, proofFor, verifyProof, probationNotCounted, OWNER_KEY_HINT, unsignedNoKeyWhy, ownerKeyRefusedWhy, ownerTrustTag, telegramCanAttest, attestTelegram, ownerKeyFileWaiting, unkeyedOwnerActions } from './owner.js';
import { resumeWays, NO_RESUME_WAY } from './stopadvice.js';
import { numEnv, configErrors, ledgerRotateSetting, normCounterparty, counterpartyEntryError, newRecipientSetting, unattendedSetting, parseContractAllowlist, x402PayToSetting, allowlistPartiesSetting } from './config.js';
import { pinSpenders } from './approvalpins.js';
import { HOST_RE, normSessionMerchant, sessionMerchantMatches, publicSuffixList } from './hosts.js';
export { normSessionMerchant, sessionMerchantMatches, publicSuffixList };
import { liftsClientHold } from './policy-core.js';
import { policyFileFromEnv, applyRules, matchRule, normAction, normIndexFacts, entryContext, stricter, rank, historyDays, SINGLE_AGENT } from './policyfile.js';
import { withFileLock, lockHeartbeat } from './lockfile.js';
import { screenReasons, screenReasonsDetail, screeningTag } from './sanctions.js';
import { teamEnabled, tally, requirementFor, payloadHash, castVote, setApproverRevocations, setRosterLedger, rosterEntryProblem, checkTeamStartup, rosterFileVersion, sigHash, progressText, SUBJECTS } from './team.js';
import { rosterVersionOk, CUTOVER_KIND } from './teamlog.js';
// team entries (and the ones whose shape or signed content team.js / teamlog.js check) never carry the cut-over field
const NO_CUTOVER_FIELD = new Set([CUTOVER_KIND, 'roster_changed', 'approval_quorum', 'approval_vote', 'vote_refused', 'approver_disabled', 'approval_decided', 'team_deny_veto', 'rewind_acknowledged']);
import { canonicalize as verifiedCanonical, policyDigestInput } from './verified-core.js';
import { grantPayload, sessionPayload, teamGrantPayload } from './grantpayload.js';
import { sessionLeftText } from './sessiontext.js';
import { lookalikeIndex, findLookalike, normAddress, showDiff, lookalikeCharsError, familyOf, normId, ADDRESS_FAMILIES, LOOKALIKE_PREFIX, LOOKALIKE_SUFFIX, LOOKALIKE_MIN_CHARS } from './lookalike-core.js';
import { loaded as configLoaded } from './configfile.js';
import { otelEvalStart, otelNoteEvaluation, otelNoteLedger } from './otel.js';
import { readAnchors, writeHwm, writeEraCopies, readEraCopies, writeEraFiles, anchorFiles, writeStopCopies, readStopCopies, stopCopyFiles } from './anchorstore.js';
import { forEachLedgerLine } from './ledgerscan.js';
import { entryHash, badAmount, canonicalLine, MAX_LINE, overlong } from './ledgerhash.js';
import { createVerifier, PARALLEL_MIN_BYTES } from './ledgerverify.js';
import { ledgerSegments, ROTATED_KIND, segmentName, segmentPath, segmentsDirOf, MAX_SEGMENTS } from './ledgersegments.js';
import { onProbation, probationBinds, probationTeamProblem, PROBATION_RESUME, PROBATION_HOW } from './probation.js';
import { breakerConfig, newBreakerState, breakerFold, breakerTrip } from './breaker.js';
import { isSolanaAddress } from './hosts-core.js';
import { CLOCK_SKEW_MS } from './ownersafety-core.js';

const env = process.env;
// Canonical counterparty (lower case, IDN in ASCII, no trailing dots, no port, IPv6 in brackets): see config.js.
export { normCounterparty };
// A list entry that does not canonicalise to itself could never match: a configuration error (the server refuses to start).
const list = (name) => {
  const out = [];
  for (const s of String(env[name] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const why = counterpartyEntryError(s);
    if (why) configErrors.push(`${name} entry "${s}" is invalid: ${why}`);
    else out.push(normCounterparty(s));
  }
  return out;
};
/**
 * The LEEWAY_DENYLIST entry that denies counterparty `who` (canonical), or null. A host entry denies the host and every
 * subdomain of it, on a label boundary: "evil.example" denies "pay.evil.example" but not "notevil.example" (before
 * 1.5.4 only the exact host was denied, so a subdomain of a denied merchant was paid: round 1, report 74). 0x addresses,
 * IP addresses and grant scopes match exactly. Over-denying is the safe side, so there is no public-suffix guard.
 */
export function deniedBy(who, list = policy.denylist) {
  const w = String(who ?? '');
  if (!w) return null;
  if (list.includes(w)) return w;
  if (/^0x/.test(w) || w.startsWith('[') || w.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(w)) return null;
  return list.find((e) => e && !/^0x/.test(e) && !e.startsWith('[') && !e.includes(':') && w.endsWith(`.${e}`)) ?? null;
}
// Addresses that are no one's account (onchain.js NOT_A_PAYEE): the zero address, the precompiles (0x01-0x11, 0x100), 0x…dEaD
const burnAddress = (a) => {
  const h = String(a).slice(2);
  if (h === '000000000000000000000000000000000000dead') return true;
  if (!h.startsWith('0'.repeat(36))) return false;
  const n = parseInt(h.slice(36), 16);
  return n <= 0x11 || n === 0x100;
};
/**
 * The LEEWAY_DENYLIST addresses that calldata names (N3, 1.12): `parts` are hex strings without 0x (onchain.js simulateTx
 * `named`: the agent's calldata, revokes left out, and the targets of its calls), read at every byte boundary, 20 bytes at
 * a time, whatever precedes them (an ABI word, a packed path, nested calldata, dirty upper bytes), as recipient screening
 * reads calldata. `skip` (the sender and its measured accounts) and burn addresses never count. One pass over the data,
 * one Set lookup per window.
 */
export function deniedNamedIn(parts, skip = [], list = policy.denylist) {
  if (!Array.isArray(parts) || !parts.length) return [];
  const no = new Set((Array.isArray(skip) ? skip : []).map((x) => String(x).toLowerCase()));
  const listed = new Set(list.filter((e) => /^0x[0-9a-f]{40}$/.test(e) && !no.has(e) && !burnAddress(e)).map((e) => e.slice(2)));
  if (!listed.size) return [];
  const hits = new Set();
  for (const p of parts) {
    if (typeof p !== 'string' || p.length < 40) continue;
    const h = p.toLowerCase();
    for (let i = 0; i + 40 <= h.length; i += 2) { const w = h.slice(i, i + 40); if (listed.has(w)) hits.add('0x' + w); }
  }
  return [...hits];
}
// `shown`: the name as the reason shows it (a Solana address in its own case, policy.js evaluate shownParty)
const deniedWhy = (who, e, shown = who) => (e === who ? `${shown} is on the denylist` : `${shown} is on the denylist (a subdomain of ${e})`);
// "api.example.com=5,0xabc...=20" -> { 'api.example.com': 5, '0xabc...': 20 }. Names are normalised, and a name
// given twice (or in two spellings: case, trailing dot, port) keeps the LOWEST budget. A malformed entry is a
// configuration error (the server refuses to start), never silently dropped.
function budgets(v) {
  const out = Object.create(null);
  for (const p of String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = p.lastIndexOf('='), name = i > 0 && !counterpartyEntryError(p.slice(0, i)) ? normCounterparty(p.slice(0, i)) : '', raw = i > 0 ? p.slice(i + 1).trim() : '';
    if (!name || /[\s=]/.test(name) || !/^[+]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) {
      configErrors.push(`LEEWAY_COUNTERPARTY_LIMITS entry "${p}" is invalid: expected <merchant host or 0x address>=<USD>`);
      continue;
    }
    const n = Number(raw);
    // a budget too large to be a number (hundreds of digits) is an error too: it would be written to the owner state as
    // null, which is not a budget (ownerstate.js accepts only finite numbers there)
    if (!Number.isFinite(n)) { configErrors.push(`LEEWAY_COUNTERPARTY_LIMITS entry "${p}" is invalid: expected <merchant host or 0x address>=<USD>`); continue; }
    out[name] = name in out ? Math.min(out[name], n) : n;
  }
  return out; // no prototype: a counterparty named "constructor" has no budget unless one is set
}

// Numeric limits are validated (config.js): an invalid value refuses to start the server, and falls back to
// the most restrictive value (0) for any code that imports this module directly.
const USD_RANGE = { min: 0, failClosed: 0 };
const COUNT_RANGE = { min: 0, failClosed: 0 };
const HOURS_RANGE = { min: 0, max: 720, minExclusive: true, failClosed: 0 };
const TTL_RANGE = { min: 60, max: 86400, failClosed: 86400 };
const usd = (name, def) => numEnv(name, def, USD_RANGE);
// on/off switch, off when unset; any other value is a configuration error and stays off
function onOff(name) {
  const v = String(env[name] ?? '').trim().toLowerCase();
  if (['', 'off', 'false', '0', 'no'].includes(v)) return false;
  if (['on', 'true', '1', 'yes'].includes(v)) return true;
  configErrors.push(`${name}="${env[name]}" is invalid: expected on or off`);
  return false;
}
// Look-alike recipients (lookalike-core.js): how many hex characters after 0x and at the end a new address must share
// with a known counterparty to be held for a human. A whole number from 3 to 6 (Leeway Guard's 4 and 4 by default); an
// invalid value is a configuration error and falls back to 3, the most sensitive setting.
function lookalikeChars(name, def) {
  const raw = env[name];
  if (raw == null || String(raw).trim() === '') return def;
  const n = /^\+?\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN;
  const why = lookalikeCharsError(n);
  if (why) { configErrors.push(`${name}="${raw}" is invalid: ${why}`); return LOOKALIKE_MIN_CHARS; }
  return n;
}
// Multi-agent mode (agents.js): each agent has its own limits, clamped by the global ones below. agents.js registers
// a resolver here (policy.js does not import it: agents.js reads the ledger through this module). The resolver
// maps an agent id to { id, name, limits } or null for an id that is not an active registered agent. Without a
// resolver (single-agent mode), an agent id matches nothing: callers pass agent null there.
let agentResolver = null, agentRegistryOn = () => false;
/** Called by agents.js once at load. `enabled()` says whether a registry is configured (multi-agent mode). */
export function setAgentResolver(fn, { enabled } = {}) {
  agentResolver = typeof fn === 'function' ? fn : null;
  agentRegistryOn = typeof enabled === 'function' ? enabled : () => false;
}
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// The agent a grant or session is bound to. Multi-agent mode: required, and must be an active registered agent
// (a grant for "any agent" would let one agent use what the owner meant for another). Single-agent mode: none.
/** The agent a grant, session or intent mandate is bound to (see above); throws when the binding is not allowed. */
export function checkGrantAgent(agent) {
  const id = agent == null || String(agent).trim() === '' ? null : String(agent).trim().toLowerCase();
  if (id && !AGENT_ID_RE.test(id)) throw new Error(`invalid agent id "${agent}"`);
  if (!agentRegistryOn()) {
    if (id) throw new Error(`no agent registry is configured (LEEWAY_AGENTS / LEEWAY_AGENTS_FILE): a grant or session cannot name agent ${id}`);
    return null;
  }
  if (!id) throw new Error('multi-agent mode: a grant or session is bound to one agent: pass --agent <id>');
  if (!resolveAgent(id)) throw new Error(`agent ${id} is not an active registered agent`);
  return id;
}
/** The resolved agent for `id` (see setAgentResolver), or null. */
export function resolveAgent(id) {
  if (id == null || id === '') return null;
  try { return agentResolver ? agentResolver(String(id)) ?? null : null; } catch { return null; }
}
const agentOf = (x) => (x?.agentId == null ? null : String(x.agentId));
const sameAgent = (x, id) => agentOf(x) === (id == null || id === '' ? null : String(id));

// the one-line instruction an owner action refused for lack of an owner key ends with (owner.js OWNER_KEY_HINT)
const noKeyHint = `${OWNER_KEY_HINT[0].toUpperCase()}${OWNER_KEY_HINT.slice(1)}.`;
const dailyLimitUsd = usd('LEEWAY_DAILY_LIMIT_USD', 50);
export const policy = {
  dailyLimitUsd,
  perTxLimitUsd: usd('LEEWAY_PER_TX_LIMIT_USD', 25),
  hardCapUsd: usd('LEEWAY_HARD_CAP_USD', 500),
  microAllowanceUsd: usd('LEEWAY_MICRO_ALLOWANCE_USD', 1),
  // what the micro-allowance may pay without a human per UTC day (1.5.3): null = the default (microDailyCapUsd); an
  // invalid value fails closed at 0. Anchored like the other limits (ownerstate.js LOWER): applyOwnerState sets the one in force
  microDailyUsd: usd('LEEWAY_MICRO_DAILY_USD', null),
  maxTxPerHour: numEnv('LEEWAY_MAX_TX_PER_HOUR', 20, COUNT_RANGE),
  maxMicroPerHour: numEnv('LEEWAY_MAX_MICRO_PER_HOUR', 10, COUNT_RANGE),
  counterpartyLimits: budgets(env.LEEWAY_COUNTERPARTY_LIMITS),
  allowlist: list('LEEWAY_ALLOWLIST'),
  denylist: list('LEEWAY_DENYLIST'),
  requireApproval: (env.LEEWAY_REQUIRE_APPROVAL ?? 'true') !== 'false',
  // grants: at most 30 days; an invalid value allows no grant at all
  grantMaxHours: numEnv('LEEWAY_GRANT_MAX_HOURS', 24, HOURS_RANGE),
  grantMaxUsd: usd('LEEWAY_GRANT_MAX_USD', dailyLimitUsd),
  // budget sessions (x402): longest session, and a cap on everything spent under sessions per UTC day
  sessionMaxHours: numEnv('LEEWAY_SESSION_MAX_HOURS', 24, HOURS_RANGE),
  sessionDailyCapUsd: usd('LEEWAY_SESSION_DAILY_CAP_USD', dailyLimitUsd),
  // plain-http sessions on loopback (local development only); off by default
  sessionHttpLoopback: onOff('LEEWAY_SESSION_HTTP_LOOPBACK'),
  // intent mandates (intents.js): longest validity window and the largest total one mandate may cover
  intentMaxHours: numEnv('LEEWAY_INTENT_MAX_HOURS', 24, HOURS_RANGE),
  intentMaxUsd: usd('LEEWAY_INTENT_MAX_USD', dailyLimitUsd),
  // everything intent mandates cover in one UTC day, all mandates together (spent and in flight); default the daily
  // limit. Tighten-only in the config file, like LEEWAY_SESSION_DAILY_CAP_USD.
  intentDailyCapUsd: usd('LEEWAY_INTENT_DAILY_CAP_USD', dailyLimitUsd),
  // look-alike recipients (address poisoning): first and last hex characters compared; lower is stricter
  lookalikePrefix: lookalikeChars('LEEWAY_LOOKALIKE_PREFIX', LOOKALIKE_PREFIX),
  lookalikeSuffix: lookalikeChars('LEEWAY_LOOKALIKE_SUFFIX', LOOKALIKE_SUFFIX),
  // first payments to new recipients (LEEWAY_NEW_RECIPIENT): off (default), approve or deny; see recipientChecker
  newRecipient: (() => { const r = newRecipientSetting(env); if (r.error) configErrors.push(r.error); return r.mode; })(),
  // x402 / MPP pay-to look-alikes and seller pay-to changes (LEEWAY_X402_PAYTO_CHECK, env-only): approve (default), deny or off; see payToCheckOf
  x402PayTo: (() => { const r = x402PayToSetting(env); if (r.error) configErrors.push(r.error); return r.mode; })(),
  // the allowlist binds every party of a spend, not only its counterparty (LEEWAY_ALLOWLIST_PARTIES=on, 1.11, opt-in; see
  // allowlistPartiesOf). `undefined` when off, so the policy a report returns reads exactly as before 1.11 by default;
  // anchored in the owner state (ownerstate.js FLAGS): turning it off is a held loosening
  allowlistParties: (() => { const r = allowlistPartiesSetting(env); if (r.error) configErrors.push(r.error); return r.on || undefined; })(),
};

// The anchored numbers (ownerstate.js LOWER and HIGHER) and the range each is read with above, from min to max both
// included: the value an invalid setting fails closed to is in it too (0 for an hours setting, 86400 for the TTL). An owner
// state record with a number outside its range or of another type is not accepted, and applyOwnerState never puts such a
// value in force: it fails closed (failClosed). The reservation TTL is written as whole seconds (ownerstate.js
// configuredState), so a record's TTL must be an integer. 1.5.3 checks the same ranges, the TTL included (it does not use
// the TTL), so both versions accept the same owner state records and agree on the head (1.5.3 review r3, R3-1).
export const ANCHORED_RANGES = Object.freeze({
  dailyLimitUsd: USD_RANGE, perTxLimitUsd: USD_RANGE, hardCapUsd: USD_RANGE, microAllowanceUsd: USD_RANGE, microDailyUsd: USD_RANGE,
  maxTxPerHour: COUNT_RANGE, maxMicroPerHour: COUNT_RANGE, grantMaxHours: HOURS_RANGE, grantMaxUsd: USD_RANGE,
  sessionMaxHours: HOURS_RANGE, sessionDailyCapUsd: USD_RANGE, intentMaxHours: HOURS_RANGE, intentMaxUsd: USD_RANGE,
  intentDailyCapUsd: USD_RANGE, reservationTtlSeconds: { ...TTL_RANGE, integer: true },
});
/** Whether `v` is a valid value of the anchored number `k` (ANCHORED_RANGES). */
export function inAnchoredRange(k, v) {
  const r = ANCHORED_RANGES[k];
  return Boolean(r) && typeof v === 'number' && Number.isFinite(v) && v >= r.min && v <= (r.max ?? Number.MAX_SAFE_INTEGER) && (!r.integer || Number.isInteger(v));
}

/** The micro daily cap without an owner key when LEEWAY_MICRO_DAILY_USD is unset (1.5.3): five $1 micro-payments a day. */
export const MICRO_DAILY_UNKEYED_USD = 5;
/**
 * The default micro daily cap: without an owner key and without the LEEWAY_UNKEYED_OWNER opt-out (`strictUnkeyed`),
 * MICRO_DAILY_UNKEYED_USD (at most the daily limit); otherwise the daily limit (as before 1.5.3). Without an owner key
 * nobody can approve or grant from a terminal, so the micro-allowance is what the agent pays alone: it is not split into
 * $50 of $1 payments a day. With the opt-out the agent can grant itself anything anyway (nothing is protected).
 */
export const microDailyDefault = (strictUnkeyed, dailyUsd = policy.dailyLimitUsd) => (strictUnkeyed ? Math.min(MICRO_DAILY_UNKEYED_USD, dailyUsd) : dailyUsd);
const strictUnkeyed = () => !ownerKeyConfigured() && ownerProofRequired();
/** The micro daily cap in force: LEEWAY_MICRO_DAILY_USD (or the anchored value, ownerstate.js), else the default. */
export const microDailyCapUsd = () => policy.microDailyUsd ?? microDailyDefault(strictUnkeyed());

// Policy as code (policyfile.js): LEEWAY_POLICY_FILE, read once at start. An invalid or missing file is a
// configuration error (the server refuses to start). It runs last in evaluate() and can only restrict.
const policyFile = policyFileFromEnv(env);
configErrors.push(...policyFile.errors);
/** The policy file in force: {file, doc, errors, warnings, mode} (file null when LEEWAY_POLICY_FILE is unset). */
export const activePolicyFile = () => policyFile;
/**
 * x402_authorize (red team 1.11 RT-5, N1): whether the policy file explicitly lets a payment from the agent's own HTTP
 * client go without the owner: an `allow` rule that names `via: sdk` and a merchant list (policy-core liftsClientHold:
 * never only by "not_in"; an `http_method` that leaves POST out lifts nothing, the method being only declared), and that
 * matches this payment. Without one every payment from code asks the owner, whatever method it declares: Leeway never
 * sees the request the header is sent with. `action`: the policy action (execute.js x402Action), `merchant` the host.
 */
export function sdkAllowedByPolicy({ action, merchant, valueUsd = 0, agent = null, now = Date.now() } = {}) {
  const doc = policyFile.doc;
  if (!doc || !Array.isArray(doc.rules)) return null;
  const multiAgent = policyMultiAgent();
  const who = multiAgent ? (agent == null || agent === '' ? null : String(agent)) : SINGLE_AGENT;
  const act = normAction(action ?? {});
  const input = { ...act, counterparty: merchant, parties: act.parties ?? [], ...(who && { agent: who }), valueUsd: Number(valueUsd) || 0, at: new Date(now).getTime() };
  for (const r of doc.rules) {
    if (!liftsClientHold(r)) continue;
    if (matchRule(r, input).matched) return r.name;
  }
  return null;
}

// Authorized-maximum reservations (docs/design/authorized-max-budget.md): how long an open reservation counts against the
// limits before it lapses when nothing settled or released it. A config file may only raise it (configfile.js NUM_HIGHER);
// an invalid value holds reservations for the longest time (24 h). Protocol callers never hold one for less than the
// authorization they sign can be settled (RESERVATION_MIN_MS over the 300 s window Leeway signs x402 / MPP for).
// Part of the anchored owner settings (ownerstate.js HIGHER): a lower value is a loosening and is held, so the value in force
// may be the anchored one (setReservationTtlSeconds, from applyOwnerState), never lower than this process's own.
export const RESERVATION_TTL_DEFAULT_SECONDS = 900;
let RESERVATION_TTL_MS = 1000 * numEnv('LEEWAY_RESERVATION_TTL_SECONDS', RESERVATION_TTL_DEFAULT_SECONDS, TTL_RANGE);
export const reservationTtlMs = () => RESERVATION_TTL_MS;
/**
 * Sets the reservation TTL in force (seconds, 60 to 86400), as the owner state decides it (ownerstate.js applyOwnerState).
 * Fails closed like the setting: a value that is not a number from 60 to 86400 sets the longest TTL (86400 s), never
 * leaving this process's own TTL in force in its place. Returns the TTL set, in seconds.
 */
export function setReservationTtlSeconds(s) {
  const ok = typeof s === 'number' && Number.isFinite(s) && s >= TTL_RANGE.min && s <= TTL_RANGE.max;
  RESERVATION_TTL_MS = 1000 * (ok ? s : TTL_RANGE.failClosed);
  return RESERVATION_TTL_MS / 1000;
}
export const RESERVATION_MIN_MS = 360_000;
const RESERVATION_RE = /^R[0-9a-f]{16}$/;
export const isReservationId = (id) => RESERVATION_RE.test(String(id ?? ''));

// Proof ledger: an append-only JSONL file, one spend per line, each line hash-chained to the one
// before it, so history survives day changes and any edit is caught by verifyLedger().
// LEEWAY_LEDGER is the pre-0.6 daily JSON ledger: only read, once, to import today's entries.
const ledgerFile = env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json');
const logFile = env.LEEWAY_LEDGER_LOG || path.join(path.dirname(ledgerFile), path.basename(ledgerFile, path.extname(ledgerFile)) + '.jsonl');
/** The ledger files of this process (leeway-mcp watch): the hash-chained log and the pre-0.6 daily ledger it imports once. */
export const ledgerPaths = () => ({ log: logFile, legacy: ledgerFile });
// LEEWAY_LEDGER_ROTATE_MB (ledgersegments.js, docs/LEDGER-SCALE.md): when the active ledger file reaches this size after an
// append, it is sealed into the next segment (off the request path: the append that crosses it schedules the rotation).
// 0 or unset: never (the default); below 1 MB: ignored with a warning (config.js ledgerRotateSetting, hands-on review 1.10,
// F7). `leeway-mcp ledger rotate` rotates at once.
const ROTATE = ledgerRotateSetting();
if (ROTATE.error) configErrors.push(ROTATE.error);
let ROTATE_BYTES = Math.round(ROTATE.mb * 2 ** 20);
// test hook (in process only, never a setting): a rotation threshold below the 1 MB floor, so test/ledger-scale.js can
// rotate small ledgers. Call it right after import, before the ledger is read
export function _rotateBytesForTest(n) { ROTATE_BYTES = Math.max(0, Math.round(Number(n) || 0)); }
const GENESIS = '0'.repeat(64);
const HOUR_MS = 60 * 60 * 1000;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
// the longest stop reason kept (stop switch, stopSpending): defined here, before the ledger is first read
export const STOP_REASON_MAX = 160;
/** The mode of a reduce-only stop (1.15, docs/STOP.md): new exposure refused, exits on the owner's exit list signed. */
export const REDUCE_MODE = 'reduce';
/** The key under which a reduce-only stop keeps the decision an action had before it (reduceonly.js). */
export const PRE_STOP = Symbol.for('leeway.reduceOnly.preStop');
// the simulation verdict the decision before a reduce-only stop would have (onchain.js simulateTx): restored with it
export const PRE_VERDICT = Symbol.for('leeway.reduceOnly.preVerdict');
// the agent's own stop (stop_spending, LEEWAY_AGENT_SELF_STOP=1; selfstop.js): the `by` of a stop the agent wrote through the
// MCP tool. Its reason is the agent's text: wherever a stop is shown (deny reasons, my_budget, stop --status, doctor, Telegram
// /status) it carries AGENT_REASON_LABEL, so it never reads as Leeway's
export const AGENT_STOP_BY = 'agent';
export const AGENT_REASON_LABEL = '[agent-written, not from Leeway]';
const agentReasonShown = (r) => (r ? `${AGENT_REASON_LABEL} "${r}"` : `${AGENT_REASON_LABEL} no reason given`);
// the circuit breaker's stop (breaker.js; an entry with its signal and evidence): its reason is Leeway's own text, shown as
// such, not as "their words" (hands-on review 1.9.0 pre-final, P3-3)
const stopShown = (s) => (s.by === AGENT_STOP_BY ? { by: s.by, reason: agentReasonShown(s.reason), agentWritten: true } : s.by === BREAKER_STOP_BY && s.breaker === true ? { by: s.by, reason: s.reason, leewayWritten: true } : { by: s.by, reason: s.reason });
/** The `by` of a stop the circuit breaker wrote. */
export const BREAKER_STOP_BY = 'breaker';
/** The label of a reason Leeway wrote itself (the circuit breaker's). */
export const OWN_REASON_LABEL = 'reason (from Leeway)';
/**
 * The label a stop's reason is shown with, for a ledger entry or a stop in force ({by, reason, breaker?, agentWritten?,
 * leewayWritten?}): Leeway's own words for the breaker, the agent-written label for the agent, "their words" otherwise.
 * Every surface uses it (stop --status, doctor, watch; Telegram has its own HTML form of the same three).
 */
export const stopReasonKind = (s) => (s?.agentWritten || s?.by === AGENT_STOP_BY ? 'agent' : s?.leewayWritten || (s?.by === BREAKER_STOP_BY && (s.breaker === true || (s.breaker && typeof s.breaker === 'object'))) ? 'leeway' : 'theirs');
const round = (n) => Number(n.toFixed(6));
// Budget sums compared exactly (1.6.x, Circle nanopayments): spends of a fraction of a cent add up with float error
// (0.1 + 0.2 > 0.3), which refused spends that fit a budget exactly. When every term is a whole number of micro-dollars
// (USDC has 6 decimals), the comparison is made in integer micro-dollars; otherwise it stays the plain float comparison
// (never looser than before). Exported for the tests.
const MICRO_PER_USD = 1e6;
const microOf = (x) => { if (!Number.isFinite(x)) return null; const m = Math.round(x * MICRO_PER_USD); return Number.isSafeInteger(m) && Math.abs(m - x * MICRO_PER_USD) < 1e-6 ? m : null; };
// a USD amount in a reason: two decimals as before, more (up to six) only when it has a fraction of a cent, so a budget
// spent by nanopayments reads "$0.003 of $0.003", not "$0.00 of $0.003"
const usdShown = (n) => { const r = Number(Number(n).toFixed(6)); return Math.abs(r * 100 - Math.round(r * 100)) < 1e-6 ? r.toFixed(2) : String(r); };
// A positive amount spent or asked for never counts as 0 micro-dollars: one under the tolerance (below $1e-12) rounded to
// 0, so it passed an exhausted daily limit, counterparty budget or micro daily cap with no human. It counts as one
// micro-dollar (more than it is, never less). Falling back to the float comparison instead would not do: there a dust
// amount vanishes into a large total (1000 + 1e-14 === 1000). The limit keeps its own rounding (never rounded up).
const microUp = (x) => { const m = microOf(x); return m === 0 && x > 0 ? 1 : m; };
/** spent + add <= limit, exact in micro-dollars when every term is micro-exact (a positive spent or add is at least one). */
export const fitsBudget = (spent, add, limit) => {
  const a = microUp(spent), b = microUp(add), c = microOf(limit);
  return a != null && b != null && c != null ? a + b <= c : spent + add <= limit;
};

// Canonical JSON: keys sorted, no whitespace. The hash covers every field except `hash`.
// (ledgerhash.js: the same bytes as `({ hash, ...rest }) => sha256(canonical(rest))`, faster; docs/LEDGER-SCALE.md)
const hashOf = entryHash;
// A ledger line must be exactly what JSON.stringify wrote (the entry's own key order, no whitespace): a line with
// duplicate keys, or reformatted, is not the entry that was hashed, whatever a lenient parser makes of it. A trailing
// CR (a file converted to CRLF) and blank lines are tolerated: readLines drops blank lines, and the CR is trimmed here.
// An amount Leeway never writes: a spend's valueUsd below 0 or not finite (a negative "spend" in a well-chained line
// would raise the remaining budget; the chain is unkeyed, so anyone who can write the file can append one), or any other
// non-finite amount. Such a line fails verification like an edited one, and is never counted (ingest).
// (badAmount and canonicalLine live in ledgerhash.js: the parallel verifier, ledgerverify.js, applies the same checks)
// The longest ledger line read: a longer one is never parsed and breaks the chain at that line. The same rule holds in
// the incremental verifier (ingest), verifyLedger and ledgerSnapshot, so verify_ledger and decisions always agree; and
// appendEntry never writes a longer line (fitEntry). A complete line is measured in characters (UTF-16 code units of the
// decoded text); a line still being written (no newline yet) is measured in bytes, as read. A character is at least one
// byte and fitEntry keeps every line it writes to MAX_LINE bytes, so no line Leeway writes is ever refused.
// (MAX_LINE and overlong: ledgerhash.js)
// wrong passphrases and codes on decision links the ledger cache keeps (the newest; far more than any guess budget counts)
const LINK_FAILS_KEPT = 5000;
const LINK_FAIL_SKEW_MS = 5 * 60_000; // a link_auth_failed entry dated further ahead than this is not counted
// recordEvent's cap per kind (per guess budget for link_auth_failed) and process per hour; see recordEvent
export const EVENT_MAX_PER_HOUR = 600;
// outbound_refused (merchant and paid MCP targets the outbound guard refused, S49): the guard's classes the ledger records.
// A refusal of a host NAME (stage "name": what it resolved to, or that it did not resolve, class `dns`) has one lane of its
// own whatever the class; any other refusal (the URL itself, a redirect) has its class's lane. Each lane has this cap per
// process per hour and at most one entry carrying `dropped` per hour above it, so an agent that names refused URLs in a
// loop adds at most about (cap + 2) x 7 lines an hour
// post_host (1.10 preview): an x402 POST to a host the owner did not list in LEEWAY_X402_POST_HOSTS (x402-post.js), refused
// before anything was requested; recorded so an agent that tries to use Leeway as a POST relay is visible to the owner
export const GUARD_CLASSES = ['private', 'loopback', 'metadata', 'reserved', 'not_https', 'redirect', 'post_host'];
export const OUTBOUND_REFUSED_MAX_PER_HOUR = 20;
const CHAT_LINK = 'passphrase:chat-link'; // decisions.js: the `by` of a wrong passphrase on a chat-client link
const OVERLONG = `a line longer than ${MAX_LINE} characters`;
const UNENDED = `an unterminated line longer than ${MAX_LINE} bytes (or one that never ends)`;
// The hash and canonical checks of a line read back. A line nested deeper than the stack allows (well-formed JSON under
// MAX_LINE that the recursive hash or JSON.stringify cannot walk; no entry Leeway writes is nested more than a few
// levels) is a line whose hash does not match, never an exception: verify_ledger names its entry, and the cache is never
// left half-updated by a throw in ingest (red team pkg07 B-1, rt-ledger F2)
const hashMatches = (e) => { try { return e.hash === hashOf(e); } catch { return false; } };
const canonicalOk = (e, line) => { try { return canonicalLine(e, line); } catch { return false; } };
const lineProblem = (e, line, seq, prev) => (overlong(line) ? OVERLONG
  : !e || typeof e !== 'object' ? 'line is not valid JSON'
  : e.seq !== seq ? `expected seq ${seq}, found ${Number.isSafeInteger(e.seq) ? e.seq : 'a seq that is not an integer'}` // never the line's own text
  : e.prev !== prev ? 'prev does not match the hash of the previous entry'
  : !hashMatches(e) ? 'hash does not match the entry'
  : badAmount(e) ? 'an amount is negative or not a finite number (Leeway never writes one)'
  : !canonicalOk(e, line) ? 'line is not the canonical JSON of the entry (duplicate keys or reformatted)'
  : e.kind === ROTATED_KIND && !rotationFits(e) ? ROTATION_MISFIT
  : null);
// A rotation entry (ledgersegments.js) describes the entries before it: the segment it sealed ends with the previous
// entry (its seq and hash) and starts at or before it. Its size is checked against the segment file when the segments are
// found (ledgerSegments). An entry that says otherwise breaks the chain here, as any malformed line does.
const ROTATION_MISFIT = 'a ledger_rotated entry that does not describe the entries before it (its segment range or last hash)';
const rotationFits = (e) => { const s = e.segment; return !!s && typeof s === 'object' && s.lastSeq === e.seq - 1 && s.lastHash === e.prev && Number.isSafeInteger(s.firstSeq) && s.firstSeq >= 1 && s.firstSeq <= s.lastSeq && Number.isSafeInteger(s.bytes) && s.bytes > 0; };

// The whole ledger, as lines. A missing file is an empty ledger; any other read error throws (red team AB-5: an unreadable
// ledger is never reported as an empty one). The bytes the cache already ingested are checked against its running digest
// on the way (red team AB-1): verify_ledger, the snapshot and the export never vouch for a file the cache has not seen,
// and a mismatch makes the cache start over (chain and rewind checks) at once.
// A rotated ledger (ledgersegments.js) is read as the bytes of its sealed segments followed by the active file: the same
// bytes, in the same order, as one ledger.jsonl. A missing or resized segment is reported by readLedgerBytes as
// `problem` and fails verification at entry 1 (segmentProblem). Lines are decoded one by one (a line feed byte never
// occurs inside a UTF-8 sequence, so they are the lines a decode of the whole buffer split at '\n' gives): a ledger larger
// than the longest string V8 can hold (about 512 MiB) is still read (docs/LEDGER-SCALE.md).
function readLines() { return readLinesP().lines; }
function readLinesP() {
  const { buf, problem } = readLedgerBytes();
  crossCheck(buf);
  return { lines: splitLines(buf), problem };
}
// Whether every byte cache `c` ingested is still on disk unchanged: all of them re-read (in chunks) and hashed against its
// running digest, as crossCheck does for a full read, so the chain checks made when each line was ingested hold for the
// file as it is now. A mismatch makes the cache start over at once (red team AB-1). False on a read error.
function bytesStillVerified(c) {
  if (!c || !c.size || c.invalid) return false;
  let L;
  try { L = openLedger(c, { strict: true }); } catch { return false; }
  if (!L) return false;
  const h = createHash('sha256');
  let pos = 0;
  try {
    if (!L.segs.length) { L.close(); const b = fs.readFileSync(logFile); pos = Math.min(b.length, c.size); h.update(b.subarray(0, pos)); } // as a full read always was
    else { const b = Buffer.allocUnsafe(Math.min(INGEST_CHUNK, c.size)); while (pos < c.size) { const n = L.readInto(b, pos, Math.min(b.length, c.size - pos)); if (!n) break; h.update(b.subarray(0, n)); pos += n; } }
  } catch { return false; } finally { L.close(); }
  if (pos === c.size && h.digest('hex') === c.digest.copy().digest('hex')) return true;
  if (cache === c) { c.invalid = true; try { sync(); } catch { /* the next call re-reads */ } }
  return false;
}
function splitLines(buf, end = buf.length) {
  const out = [];
  for (let p = 0; p < end;) {
    let q = buf.indexOf(0x0a, p);
    if (q < 0 || q > end) q = end;
    const s = buf.toString('utf8', p, q);
    if (s.trim()) out.push(s);
    p = q + 1;
  }
  return out;
}
// The logical ledger's bytes (every segment, then the active file) and the segment problem, if any. A missing active
// file is an empty ledger; any other read error throws. A ledger that was never rotated is read in one fs.readFileSync,
// as before segments existed.
function readLedgerBytes(c = cache) {
  const L = openLedger(c, { strict: true });
  if (!L) return { buf: Buffer.alloc(0), problem: null };
  try {
    if (!L.segs.length && !L.problem) { L.close(); return { buf: fs.readFileSync(logFile), problem: null }; }
    return { buf: L.readAt(0, L.size), problem: L.problem };
  } finally { L.close(); }
}
// Returns the digest it computed ({ bytes, hex }: SHA-256 of buf's first `bytes` bytes, whether they matched or not) or
// null, so a caller that needs the same digest of the same buffer (ledgerPasskeys) does not hash those bytes twice.
function crossCheck(buf) {
  const c = cache;
  if (!c || !c.size || c.invalid) return null;
  const bytes = c.size, hex = buf.length >= bytes ? createHash('sha256').update(buf.subarray(0, bytes)).digest('hex') : null;
  if (hex !== null && hex === c.digest.copy().digest('hex')) return { bytes, hex };
  c.invalid = true;
  try { sync(); } catch { /* the next call re-reads */ }
  return hex === null ? null : { bytes, hex };
}
// verify_ledger / the snapshot on a ledger that cannot be read: a failure, never an empty ledger
const unreadable = (e) => ({ ok: false, entries: 0, firstBadSeq: 1, error: `the ledger cannot be read (${e.code ?? e.message})`, head: GENESIS, file: logFile });

// Cross-process lock so two writers never chain onto the same head (lockfile.js: owner pid and heartbeat; a lock whose
// owner is alive with a fresh heartbeat is never broken; LockBusyError when it cannot be taken).
export function withLock(fn, lock = logFile + '.lock') {
  // the ledger lock: journalled spends (record after a busy lock) reach the ledger first, before anything else is written,
  // then sent reservations whose spend was never recorded become that spend (convertSent, 1.5.4), then the lapsed holds
  // whose lapse is a spend (bookLapsedHoldsQuiet), so no write leaves a spend out of the ledger that the limits already
  // count (hands-on re-review 1.7.0, R170-1)
  return withFileLock(lock === logFile + '.lock' ? () => { drainJournal(); convertSent(); bookLapsedHoldsQuiet(); return fn(); } : fn, lock);
}

// Ledger cache: every line is parsed and chain-checked once, when it is ingested. Later calls read only the bytes
// appended since (by this or another process), so evaluate() costs O(new lines). Whether the bytes already ingested
// are still the bytes on disk is decided from the file's identity and its last TAIL_BYTES (docs/design/
// incremental-ledger.md): a replaced file (inode / file id, device or birth time), a shrunk one, a same-size one whose
// mtime or ctime changed, or a changed tail means the file was rewritten: start over (re-read and re-verify all of it).
// ctime is set by the kernel on every write and every utimes(), so restoring mtime does not hide an edit. File clocks
// are coarse (NTFS and ext4 update on a timer tick, FAT keeps 2 s): an in-place edit within one tick of a write keeps
// every time. While the last change is that recent ("unsettled") each call compares the tail, and a background re-hash
// of everything ingested (async, off the request path) runs once the file settles, at most every REVERIFY_GAP_MS while
// writes continue, and every REVERIFY_EVERY_MS. verifyLedger() always reads it all.
const SETTLE_MS = 2000;
const TAIL_BYTES = 64 * 1024, TAIL_SETTLED = 4096;
const REVERIFY_GAP_MS = 10_000, REVERIFY_EVERY_MS = 10 * 60_000, REVERIFY_CHUNK = 1 << 20, REVERIFY_RETRY_MS = 5_000;
let cache = null, cacheGen = 0;
// the ids an approval can have (approvals.js APPROVAL_ID_RE, not imported: approvals.js imports this module) and the longest
// agent id the ledger cache keeps for an approval_used entry (agent ids are 1-32 characters; LEEWAY_AGENT_ID labels are short)
const LEDGER_APPROVAL_ID_RE = /^(?:[0-9A-F]{16}|[0-9A-F]{6})$/i;
// A paid MCP request as the ledger records it with its approval_requested entry (1.12, F3b and red team RT-F3 round 2 N1):
// `terms` the hash of the payment terms without the pins (the agent included, execute.js gate), `server` and `price` the
// pin keys (paidmcp.js: scope|host and scope|host|tool|chain|asset; price null when no price was read) and `pins` the pay-to
// and price values it was asked against (null where nothing was pinned). Normalised one way for the entry, its reader and
// the approved parameters, so the hash the owner signs can be recomputed from the ledger alone; anything else is null.
const PM_KEY_MAX = 600;
const pmKey = (v) => typeof v === 'string' && v.length > 0 && v.length <= PM_KEY_MAX && !/[\u0000-\u001f\u007f]/.test(v);
const pmPin = (v, re) => v === null || (typeof v === 'string' && re.test(v));
export function paidMcpRecord(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const pins = x.pins;
  if (typeof x.terms !== 'string' || !/^[0-9a-f]{64}$/.test(x.terms) || !pmKey(x.server) || !(x.price === null || pmKey(x.price))) return null;
  if (!pins || typeof pins !== 'object' || Array.isArray(pins) || !pmPin(pins.payTo ?? null, /^[\x21-\x7e]{1,128}$/) || !pmPin(pins.price ?? null, /^\d{1,78}$/)) return null;
  if (x.price !== null && !x.price.startsWith(`${x.server}|`)) return null;
  return Object.freeze({ terms: x.terms, server: x.server, price: x.price, pins: Object.freeze({ payTo: pins.payTo ?? null, price: pins.price ?? null }) });
}
const AGENT_ID_MAX = 64;
const emptyCache = () => ({ ownerSafety: { clock: 0, queued: new Map(), confirmed: new Map(), cancelled: new Map(), applied: new Set(), locks: [], lockMin: [], waits: new Map(), cancels: new Map(), tag: '' }, gen: ++cacheGen, size: 0, mtimeMs: 0, seen: null, unsettled: true, invalid: false, pend: 0, overlong: false, digest: createHash('sha256'), segs: [], segProblem: null, base: 0, adigest: null, tail: Buffer.alloc(0), lines: 0, lastHash: undefined, valid: 0, last: null, vN: 0, vHash: Buffer.alloc(0), vOff: new Float64Array(0), vEnd: 0, bad: null, byDay: new Map(), dayAgg: new Map(), byGrant: new Map(), bySession: new Map(), byMandate: new Map(), mandateCreated: new Map(), mandateEnded: new Set(), verifiedIssued: new Map(), passportIssued: new Map(), ended: new Set(), consumed: new Map(), voided: new Map(), requested: new Map(), requestedOf: new Map(), paidMcpBy: new Map(), decided: new Set(), decidedFirst: new Map(), consoleEnrolled: new Map(), consoleRevoked: new Set(), votes: new Map(), quorumNeed: new Map(), approversDisabled: new Set(), roster: null, teamLog: [], teamTip: null, vetoLog: [], cutover: null, keyRequests: new Set(), upstreamLog: [], agentsDisabled: new Set(), tokensRevoked: new Set(), agentsAdded: 0, agentSetup: 0, pause: null, stops: [], resumes: [], stopRevokes: [], announced: 0, safeProposed: new Map(), safeSettled: new Set(), teamGrantProposals: new Map(), grantsRevoked: new Set(), grantsCreated: new Set(), sessionsStarted: new Map(), linkFails: [], known: knownIndex(), ownerSeen: new Set(), paid: paidIndexes(), hostPay: new Map(), chainOk: true, prevHash: GENESIS, hashAtMark: undefined, tip: { seq: 0, hash: GENESIS }, journaled: new Set(), approvalSpent: new Set(), paidOnce: new Map(), reservations: new Map(), openRes: new Set(), ownerTrust: { seen: [], confirmed: [], disowned: [], alerted: [], reset: null, bounds: [], lastBound: null }, brk: newBreakerState(), brkOn: breakerConfig.enabled, brkEv: 0, tradeLoss: [], mk: { first: null, since: null, open: false, runs: [], resets: [], live: new Map() } });
// agent ids disabled and token hashes revoked that this process has seen: never accepted again while it runs
const agentsDisabledSeen = new Set(), tokensRevokedSeen = new Set(), approversDisabledSeen = new Set();
// The chain is verified as lines are ingested (each line once), so sessions can rely on it without a full
// verifyLedger() per payment. `mark` is the highest entry this process has seen; when the file is rewritten,
// the re-read must still contain that entry with the same hash, or the ledger went backwards (truncated or
// rebuilt). That is remembered for the life of the process (see ledgerRewind).
let mark = null, rewoundHere = null;
// session ids this process has seen ended: a running server never revives one, whatever the files say later
const endedSeen = new Set();
// grant ids this process has seen revoked in the ledger (grant_revoked, distributed-team grants): never active again here
const grantsRevokedSeen = new Set();
// intent mandate ids this process has seen ended (mandate_ended in the ledger): never active again in this process
const mandateEndedSeen = new Set();
// Running totals per UTC day, for all entries and per agent (stateAt): the sum of valueUsd added in ledger order (the
// same floating-point steps as a reduce over the day's entries), the per-counterparty totals (summed raw, rounded
// once where read), the entries, and a running maximum of entry time so the 60-minute window is found by binary
// search. While a slot's times are in order (`mono`, the normal case) the window is two binary searches and a prefix
// count of micro-payments (for the allowance in force); otherwise the window's entries are scanned from the first
// candidate.
const ALL_AGENTS = Symbol('all agents');
const newDaySlot = () => ({ list: [], pmax: [], sum: 0, byCp: new Map(), byParty: new Map(), mono: true, micro: null, mp: null });
// the parties of a spend other than its counterparty (x402 pay-to, traced recipients, spenders: the action's parties)
const partiesOf = (e) => (Array.isArray(e?.action?.parties) ? [...new Set(e.action.parties.filter((x) => typeof x === 'string' && x && x !== e.counterparty))] : []);
const isMicro = (e, micro) => e.valueUsd > 0 && e.valueUsd <= micro;
// a spend the policy let through on its own: no owner approval, grant, session or intent mandate covered it (what
// LEEWAY_MICRO_DAILY_USD caps; 1.5.3). Counted whatever the micro-allowance is now: lowering the allowance must not empty
// the day's count (review P2-1). With approval required, each was a micro-payment when it was made; one made while
// approval was off counts too (stricter)
const isOwnSpend = (e) => e.valueUsd > 0 && !e.grant && !e.session && !e.mandate && !e.approval && (e.approvedBy == null || e.approvedBy === 'policy');
// the sum of a slot's own spends, kept up to date as entries are added
function ownMicroSum(s) {
  if (s.ms == null) { s.ms = 0; s.msLen = 0; }
  for (let i = s.msLen; i < s.list.length; i++) if (isOwnSpend(s.list[i])) s.ms += s.list[i].valueUsd;
  s.msLen = s.list.length;
  return s.ms;
}
function addToSlot(s, e) {
  const t = Date.parse(e.at), top = s.pmax.length ? s.pmax[s.pmax.length - 1] : -Infinity;
  if (Number.isNaN(t) || t < top) s.mono = false;
  s.list.push(e);
  s.pmax.push(Math.max(top, Number.isNaN(t) ? -Infinity : t));
  if (s.mp) s.mp.push(s.mp[s.mp.length - 1] + (isMicro(e, s.micro) ? 1 : 0));
  s.sum += e.valueUsd;
  if (e.counterparty) s.byCp.set(e.counterparty, (s.byCp.get(e.counterparty) ?? 0) + e.valueUsd); // raw; stateAt rounds once
  for (const p of partiesOf(e)) s.byParty.set(p, (s.byParty.get(p) ?? 0) + e.valueUsd); // LEEWAY_COUNTERPARTY_LIMITS on parties
}
function addDayAgg(c, e) {
  let d = c.dayAgg.get(e.day);
  if (!d) c.dayAgg.set(e.day, (d = new Map()));
  for (const k of [ALL_AGENTS, agentOf(e)]) { if (!d.has(k)) d.set(k, newDaySlot()); addToSlot(d.get(k), e); }
}
// prefix counts of micro-payments in a slot, for the micro-allowance in force (rebuilt when it changes)
function microPrefix(s, micro) {
  if (s.mp && s.micro === micro) return s.mp;
  s.micro = micro; s.mp = [0];
  for (const e of s.list) s.mp.push(s.mp[s.mp.length - 1] + (isMicro(e, micro) ? 1 : 0));
  return s.mp;
}
/** The first index whose running maximum is above `lo` (every entry before it is at or before `lo`). */
export function firstAbove(pmax, lo) {
  let a = 0, b = pmax.length;
  while (a < b) { const m = (a + b) >> 1; if (pmax[m] > lo) b = m; else a = m + 1; }
  return a;
}

// Look-alike recipients (address poisoning): the counterparties the owner or agent actually paid, indexed as the ledger is
// ingested (each line once), so a check is a few set lookups whatever the ledger's size. Only entries of the verified
// chain count (an entry after a break in the chain is never trusted to make an address known). Only counterparties the
// owner meant are known (red team AE): one an owner approval covered (its counterparty, its x402 / MPP pay-to and the
// look-alikes it confirmed), one the owner named in a grant, session or intent mandate the spend was charged to (its
// counterparty), and one paid at least LOOKALIKE_KNOWN_MIN_USD on LOOKALIKE_KNOWN_DAYS different UTC days without an
// owner (counterparty and pay-to). A single payment the policy let through on its own never makes an address known, so a
// poisoner who is paid once (a look-alike merchant pay-to, a micro-payment) does not turn the genuine address into the
// "look-alike"; and a $0 action or dust never counts (a zero-value transfer is the poisoner's own move). Addresses the
// owner configured are known too (configKnownIndex). Hosts are not indexed: look-alike merchant names are another problem.
const LOOKALIKE_KNOWN_MIN_USD = 0.01, LOOKALIKE_KNOWN_DAYS = 2;
const knownIndex = () => lookalikeIndex({ prefix: policy.lookalikePrefix, suffix: policy.lookalikeSuffix });
function rememberRepeat(c, a, day) {
  if (typeof a !== 'string' || !a || c.known.has(a)) return;
  const first = c.paidOnce.get(a);
  if (first === undefined) c.paidOnce.set(a, day);
  else if (first !== day) { c.paidOnce.delete(a); c.known.add(a); }
}
function rememberCounterparty(c, e) {
  const ownerApproved = (typeof e.approval === 'string' && e.approval !== '') || /^approval:/.test(String(e.approvedBy ?? ''));
  // a spend restored from the pending-spend journal (`journaled`; the journal is not hashed): only what the drain checked
  // against the ledger makes an address known, that is the counterparty of an owner approval it kept (journalTrusted:
  // the counterparty of the approval_decided entry). Never its pay-to, `confirmed` addresses, the counterparty of a grant,
  // session or mandate it names (the drain does not compare it with the permission) or a repeat payment on two days
  // (its time is the line's own) (hands-on re-review 1.6.0, R160-1)
  if (typeof e.journaled === 'string' && e.journaled) {
    if (ownerApproved && typeof e.counterparty === 'string' && e.counterparty) { c.known.add(e.counterparty); rememberOwnerSeen(c, { counterparty: e.counterparty }, false); }
    return;
  }
  const ownerNamed = Boolean(e.grant || e.session || e.mandate);
  if (ownerApproved || ownerNamed) rememberOwnerSeen(c, e, ownerApproved);
  if (!(e.valueUsd >= LOOKALIKE_KNOWN_MIN_USD) && !ownerApproved) return;
  if (!ownerApproved) {
    if (ownerNamed) c.known.add(e.counterparty); else rememberRepeat(c, e.counterparty, String(e.day));
    rememberRepeat(c, e.payTo, String(e.day));
    return;
  }
  c.known.add(e.counterparty);
  if (typeof e.payTo === 'string') c.known.add(e.payTo);
  // look-alikes the owner confirmed with this approval (record: `confirmed`), wherever the spend found them (a token
  // recipient, a forwarded transfer, a bridge recipient in the calldata): known from then on
  if (ownerApproved && Array.isArray(e.confirmed)) for (const a of e.confirmed.slice(0, LOOKALIKE_CONFIRMED_MAX)) c.known.add(a);
}
const LOOKALIKE_CONFIRMED_MAX = 16;
// New recipients (LEEWAY_NEW_RECIPIENT): the counterparties the owner meant, addresses and merchant hosts alike, from the
// verified chain only: an owner approval covered the spend (its counterparty, its pay-to and the addresses it confirmed),
// or a grant, session or intent mandate it was charged to named it (its counterparty). Unlike the look-alike index, a
// counterparty paid on two days without an owner is NOT known here: the rule is about the owner having seen it.
function rememberOwnerSeen(c, e, approved) {
  const add = (x) => { if (typeof x === 'string' && x.trim() && x.length <= 300) c.ownerSeen.add(normCounterparty(x)); };
  add(e.counterparty);
  if (!approved) return;
  add(e.payTo);
  if (Array.isArray(e.confirmed)) for (const a of e.confirmed.slice(0, LOOKALIKE_CONFIRMED_MAX)) add(a);
}
// Addresses the owner configured: the allowlist and the counterparty budgets, read once. Only from the owner's own
// configuration: the environment as it was before a config file was merged (load-config.js keeps that snapshot, as
// Leeway Verified uses it), or a trusted file. An untrusted file (writable by the agent's OS user, and every file on
// Windows) may add an allowlist or a counterparty budget, which only tightens spending, but it never makes an address
// known: a look-alike it names stays a look-alike.
// While an owner change is held (ownerstate.js applyOwnerState), only the entries the anchored owner state has count:
// an allowlist entry or a counterparty budget the held change adds is in force (it only tightens spending) but makes
// nothing known until the owner confirms it (round 1, report 72). null: nothing held, every configured entry counts.
let ownerKnown = null;
/** Called by applyOwnerState: { allowlist, budgets } (canonical names) the anchored owner state has, or null. */
export function setOwnerKnownFilter(f) {
  ownerKnown = f ? { allow: new Set(f.allowlist ?? []), budgets: new Set(f.budgets ?? []) } : null;
  configKnown = null; configCps = null; configIds.clear();
}
// The owner's allowlist and budget names as configured (see above), filtered by the anchored owner state while a change is held
function configKnownNames(st, before) {
  let allow, budgets;
  if (st?.exists && !st.trusted && before) {
    allow = String(before.LEEWAY_ALLOWLIST ?? '').split(',');
    budgets = String(before.LEEWAY_COUNTERPARTY_LIMITS ?? '').split(',').map((p) => { const i = p.lastIndexOf('='); return i > 0 ? p.slice(0, i) : ''; });
  } else { allow = [...policy.allowlist]; budgets = Object.keys(policy.counterpartyLimits); }
  if (ownerKnown) {
    const keep = (set) => (x) => { const s = String(x).trim(); return Boolean(s) && !counterpartyEntryError(s) && set.has(normCounterparty(s)); };
    allow = allow.filter(keep(ownerKnown.allow)); budgets = budgets.filter(keep(ownerKnown.budgets));
  }
  return [...allow, ...budgets];
}
let configKnown = null;
export function configKnownAddresses(st = configLoaded.status, before = configLoaded.envBefore) {
  return configKnownNames(st, before).map(normAddress).filter(Boolean);
}
function configKnownIndex() {
  if (configKnown) return configKnown;
  configKnown = knownIndex();
  for (const a of configKnownAddresses()) configKnown.add(a);
  return configKnown;
}
/**
 * The look-alikes among `addresses` (the counterparty and whoever receives value or rights): each new address that shares
 * the first lookalikePrefix and last lookalikeSuffix hex characters with a known counterparty (paid before, or
 * configured) but is a different address, as [{ target, address, source }]. An exact known address is never one.
 */
export function lookalikesOf(addresses, c = readLog()) {
  const sources = [{ index: c.known, source: 'ledger' }, { index: configKnownIndex(), source: 'config' }];
  const out = [];
  for (const t of new Set(addresses.map(normAddress).filter(Boolean))) {
    const m = findLookalike(sources, t);
    if (m) out.push({ target: t, ...m });
  }
  return out;
}
/** True when `a` is an address known to the owner for the look-alike rule (the ledger or the owner's configuration). */
export function ownerKnownAddress(a, c = readLog()) {
  const x = normAddress(a);
  return Boolean(x && (c.known.has(x) || configKnownIndex().has(x)));
}
// Two texts. The agent, policy_check / policy_explain, tool results and Firewall clients get a shortened diff of both
// addresses and never the known address in full or where it is known from (no oracle for which addresses the owner
// pays). The owner's approval channels and the CLI get both full addresses and the source (lookalikeOwnerReasons).
const LOOKALIKE_TAG = 'look-alike address: ';
const lookalikeRule = () => `same first ${policy.lookalikePrefix} and last ${policy.lookalikeSuffix} hex characters`;
const lookalikeReason = ({ target, address }) => `${LOOKALIKE_TAG}${showDiff(target, address)} looks like a counterparty known to the owner (${showDiff(address, target)}; ${lookalikeRule()}, a different address); possible address poisoning, so the owner must compare the full address (no micro-allowance, grant, session or mandate covers it)`;
const lookalikeOwnerReason = ({ target, address, source }) => `${LOOKALIKE_TAG}${target} looks like ${address} ${source === 'ledger' ? 'you paid before' : 'from your allowlist or counterparty budgets'} (${lookalikeRule()}, different in between: ${showDiff(target, address)} vs ${showDiff(address, target)}); possible address poisoning, so a human must compare the full address (no micro-allowance, grant, session or mandate covers it)`;
/** True for a look-alike reason (either text). */
export const isLookalikeReason = (r) => String(r).startsWith(LOOKALIKE_TAG);
/**
 * The reasons for the owner's approval channels and the CLI: the agent-facing look-alike reasons of `policy` replaced
 * by the full ones (both addresses, the source), recomputed from the targets the decision names. Other reasons as given.
 */
export function lookalikeOwnerReasons(reasons, policy) {
  const hits = Array.isArray(policy?.lookalike) ? lookalikesOf(policy.lookalike.map((l) => l.address)) : [];
  if (!hits.length) return reasons;
  return [...hits.map(lookalikeOwnerReason), ...reasons.filter((r) => !isLookalikeReason(r))];
}
/** The agent-facing text of a reason: a full look-alike reason (owner channels) shortened again; others unchanged. */
export function agentReason(r) {
  const m = /^look-alike address: (0x[0-9a-f]{40}) looks like (0x[0-9a-f]{40}) /.exec(String(r));
  if (m) return lookalikeReason({ target: m[1], address: m[2] });
  // the owner's x402 pay-to texts (payToOwnerReason): shortened again, without the source
  const l = /^x402 pay-to look-alike: (\S+) asks to be paid at (\S+), which looks like (\S+) /.exec(String(r));
  if (l) { const f = familyOf(l[2]); if (f) return payToReason({ code: PAYTO_LOOKALIKE, family: f, payTo: l[2], imitates: l[3] }, l[1]); }
  const ch = /^x402 seller changed pay-to: (\S+) was paid at (\S+)(?: last on [^()]+?)?(?: \(one of \d+ pay-tos it was paid at\))? and now asks for (\S+) /.exec(String(r));
  if (ch) { const f = familyOf(ch[3]); if (f) return payToReason({ code: PAYTO_CHANGED, family: f, payTo: ch[3], previous: ch[2] }, ch[1]); }
  return r;
}

/* ---------------- x402 pay-to (LEEWAY_X402_PAYTO_CHECK) ---------------- */
// A merchant names the pay-to of an x402 (or MPP) payment in its 402 answer, so whoever controls that answer (a hacked
// seller, a proxy on the way, a look-alike host) chooses where the money goes. Before such a payment is signed, its pay-to
// is compared, per address family (EVM case-insensitively, a Solana or Stellar id exactly as given), with:
//   - every address this ledger PAID: an x402 / MPP pay-to and an on-chain counterparty, each from a verified spend that
//     moved value and did not fail (rememberPaid; never a journalled entry, whose line is not hashed, never $0);
//   - the pay-tos the same merchant host was paid at (a host this ledger paid at other pay-tos that names a new one:
//     "seller changed pay-to");
//   - the owner's configured counterparties (allowlist, counterparty budgets) and the addresses the owner knows
//     (approved, named, or paid on two days: the look-alike index above).
// A pay-to that imitates one of them (the same first and last characters, a different id: lookalike-core.js, the rule
// Leeway Guard uses) is a look-alike: refused with LEEWAY_X402_PAYTO_CHECK=deny, held for the owner by default. A new
// pay-to of a host paid before, that imitates nothing, is held for the owner. An exact known id is never either (an
// exact pay-to of a configured counterparty never counts as a change). No micro-allowance, grant, session or mandate
// covers either; the approval offers no grant or session. The policy result carries { payToCheck }, the ledger entry of
// the refusal or approval request its code (`payToCheck`), and the export shows it.
export const PAYTO_LOOKALIKE = 'x402_payto_lookalike', PAYTO_CHANGED = 'x402_payto_changed';
const PAYTO_CODES = new Set([PAYTO_LOOKALIKE, PAYTO_CHANGED]);
// pay-tos remembered per host (the oldest are dropped past it: a host that rotates more pay-tos than this asks again)
const HOST_PAYTO_MAX = 64;
function paidIndexes() {
  return Object.fromEntries(ADDRESS_FAMILIES.map((f) => [f, lookalikeIndex({ prefix: policy.lookalikePrefix, suffix: policy.lookalikeSuffix, family: f })]));
}
// an id as this ledger keeps it: an EVM address lower case; a Solana address in its own case (counterpartyExact, or the
// counterparty when it was all lower case already); a Stellar id never survives the lower-casing of counterparty
const ledgerId = (raw) => { const f = familyOf(raw); const id = f ? normId(raw, f) : null; return id ? { f, id } : null; };
function rememberPaid(c, e) {
  if (!(typeof e.valueUsd === 'number' && e.valueUsd > 0) || (e.kind && e.kind !== 'mandate_used') || e.outcome === 'failed' || (typeof e.journaled === 'string' && e.journaled)) return;
  if (e.tool === 'x402' || e.tool === 'mpp') {
    const x = typeof e.payTo === 'string' ? ledgerId(e.payTo) : null;
    if (!x) return;
    c.paid[x.f].add(x.id);
    // a paid MCP payment (via mcp) is paid, but its server's pay-to history is paidmcp.js's pins, not this one
    const host = typeof e.counterparty === 'string' && e.via !== 'mcp' ? e.counterparty : '';
    if (!host) return;
    let m = c.hostPay.get(host);
    if (!m) c.hostPay.set(host, (m = new Map()));
    m.delete(x.id); // the newest last
    m.set(x.id, { at: String(e.at ?? ''), f: x.f });
    if (m.size > HOST_PAYTO_MAX) m.delete(m.keys().next().value);
    return;
  }
  const raw = typeof e.counterpartyExact === 'string' && e.counterpartyExact.toLowerCase() === e.counterparty ? e.counterpartyExact : e.counterparty;
  const x = typeof raw === 'string' ? ledgerId(raw) : null;
  if (x) c.paid[x.f].add(x.id);
}
// the owner's configured counterparties of a family other than EVM, exactly as written (the allowlist and budget names
// configKnownCounterparties trusts, compared lower case there, in their own case here)
const configIds = new Map();
function configIdIndex(f) {
  if (f === 'evm') return configKnownIndex();
  if (configIds.has(f)) return configIds.get(f);
  const ix = lookalikeIndex({ prefix: policy.lookalikePrefix, suffix: policy.lookalikeSuffix, family: f });
  const trusted = configCpSet();
  const names = (e) => [...String(e?.LEEWAY_ALLOWLIST ?? '').split(','), ...String(e?.LEEWAY_COUNTERPARTY_LIMITS ?? '').split(',').map((p) => { const i = p.lastIndexOf('='); return i > 0 ? p.slice(0, i) : ''; })];
  for (const n of [...names(env), ...names(configLoaded.envBefore)]) { const x = String(n).trim(); if (x && familyOf(x) === f && trusted.has(normCounterparty(x))) ix.add(x); }
  configIds.set(f, ix);
  return ix;
}
/**
 * The x402 pay-to check for a payment of `host` (normCounterparty of the merchant) to `payTo`, or null: { code, family,
 * payTo, imitates, source } for a look-alike (source: host, paid, ledger, config), { code, family, payTo, previous,
 * previousAt, count } for a changed pay-to (`changed` false: never; paid MCP). Pure reads of the ledger cache `c`.
 */
export function payToCheckOf(c, host, payTo, { changed = true } = {}) {
  const f = familyOf(payTo);
  const id = f ? normId(payTo, f) : null;
  if (!id) return null;
  const seen = host ? c.hostPay.get(host) : null;
  const atHost = seen ? [...seen].filter(([, v]) => v.f === f) : [];
  if (atHost.some(([a]) => a === id)) return null; // this host was paid at this pay-to before
  // strongest evidence first: what the owner configured or meant (only that exempts the pay-to: one paid once is still a
  // look-alike of an address the owner knows), then what was only paid (attributed to this host when it was its pay-to)
  const strong = [{ index: configIdIndex(f), source: 'config' }, ...(f === 'evm' ? [{ index: c.known, source: 'ledger' }] : [])];
  const m = findLookalike(strong, id) ?? findLookalike([...strong, { index: c.paid[f], source: 'paid' }], id);
  if (m) return { code: PAYTO_LOOKALIKE, family: f, payTo: id, imitates: m.address, source: m.source === 'paid' && atHost.some(([a]) => a === m.address) ? 'host' : m.source };
  if (!changed || !atHost.length || configIdIndex(f).has(id)) return null;
  const [prev, last] = atHost[atHost.length - 1];
  return { code: PAYTO_CHANGED, family: f, payTo: id, previous: prev, previousAt: last.at, count: atHost.length };
}
const PAYTO_TAG = 'x402 pay-to look-alike: ', CHANGED_TAG = 'x402 seller changed pay-to: ';
const PAYTO_COVER = 'no micro-allowance, grant, session or mandate covers it';
const ruleText = (f) => `same first ${policy.lookalikePrefix} and last ${policy.lookalikeSuffix} ${f === 'evm' ? 'hex ' : ''}characters`;
const hostText = (h) => String(h ?? '').replace(/[\u0000-\u001f\u007f\s]/g, '').slice(0, 80) || 'the merchant';
/** The agent-facing reason (both addresses shortened, never where the known one is known from). */
// Worded both ways round ("looks like", never "imitates"): when the known address was only paid, the ledger cannot tell
// which of the two is genuine (red team AE), so neither text calls the earlier one the real one.
export function payToReason(p, host, refused = false) {
  if (p.code === PAYTO_LOOKALIKE) return `${PAYTO_TAG}${hostText(host)} asks to be paid at ${showDiff(p.payTo, p.imitates, p.family)}, which looks like ${showDiff(p.imitates, p.payTo, p.family)}, another address this ledger paid or the owner knows (${ruleText(p.family)}): possible address poisoning, ${refused ? 'refused (LEEWAY_X402_PAYTO_CHECK=deny), nothing was signed' : `so the owner must compare the full address (${PAYTO_COVER})`}`;
  return `${CHANGED_TAG}${hostText(host)} was paid at ${showDiff(p.previous, p.payTo, p.family)} before and now asks for ${showDiff(p.payTo, p.previous, p.family)} (a new pay-to for this seller, not a look-alike): the owner confirms it (${PAYTO_COVER})`;
}
const SOURCE_TEXT = { host: (h) => `that ${h} was paid at before`, paid: () => 'that this wallet paid before (x402 or on-chain)', ledger: () => 'you paid before', config: () => 'from your allowlist or counterparty budgets' };
// a look-alike of an address that was only paid (no owner approval, grant, configuration or second day): either may be the poisoner's
const PAID_ONLY = 'one of the two may belong to a poisoner (the earlier payment may already have gone to one), so confirm the full address with the seller before you approve';
/** The owner's text (approval channels, the CLI): both full ids and where the known one is from. */
export function payToOwnerReason(p, host) {
  const h = hostText(host);
  if (p.code === PAYTO_LOOKALIKE) return `${PAYTO_TAG}${h} asks to be paid at ${p.payTo}, which looks like ${p.imitates} ${(SOURCE_TEXT[p.source] ?? SOURCE_TEXT.paid)(h)} (${ruleText(p.family)}, different in between: ${showDiff(p.payTo, p.imitates, p.family)} vs ${showDiff(p.imitates, p.payTo, p.family)}); possible address poisoning, ${p.source === 'paid' || p.source === 'host' ? PAID_ONLY : 'so a human must compare the full address'} (${PAYTO_COVER})`;
  const when = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(p.previousAt) ? ` last on ${p.previousAt.slice(0, 16).replace('T', ' ')} UTC` : '';
  return `${CHANGED_TAG}${h} was paid at ${p.previous}${when}${p.count > 1 ? ` (one of ${p.count} pay-tos it was paid at)` : ''} and now asks for ${p.payTo} (differs at ${showDiff(p.payTo, p.previous, p.family)}); approve only if the seller really moved its pay-to (${PAYTO_COVER})`;
}
/** True for an x402 pay-to reason (either text, either code). */
export const isPayToReason = (r) => String(r).startsWith(PAYTO_TAG) || String(r).startsWith(CHANGED_TAG);
/** What the agent and the ledger see of a pay-to check (no source, the known id shortened). */
export function payToView(p) {
  return p.code === PAYTO_LOOKALIKE
    ? { code: p.code, pay_to: p.payTo, looks_like: showDiff(p.imitates, p.payTo, p.family) }
    : { code: p.code, pay_to: p.payTo, previous: showDiff(p.previous, p.payTo, p.family), previous_count: p.count };
}
/**
 * The reasons for the owner's approval channels and the CLI: the ledger look-alike reasons (lookalikeOwnerReasons) and
 * the x402 pay-to reasons of `pol` replaced by the full ones, recomputed from the ledger. Other reasons as given.
 */
export function ownerReasons(reasons, pol) {
  let out = Array.isArray(pol?.lookalike) && pol.lookalike.length ? lookalikeOwnerReasons(reasons, pol) : reasons;
  const v = pol?.payToCheck;
  if (v && PAYTO_CODES.has(v.code)) {
    const p = payToCheckOf(readLog(), pol.counterparty || '', v.pay_to);
    if (p && p.code === v.code) out = out.map((r) => (isPayToReason(r) ? payToOwnerReason(p, pol.counterparty) : r));
  }
  return out;
}

/* ---------------- new recipients (LEEWAY_NEW_RECIPIENT) ---------------- */
// A value transfer or x402 / MPP payment to a counterparty the owner never dealt with is parked (approve) or refused (deny),
// whatever its size: the micro-allowance and the limits are about amounts, and a drain that stays inside them pays a
// fresh address. "Known" (recipientChecker) is what the owner meant, never what the policy let through on its own:
//   - the owner's configuration: the allowlist and the counterparty budgets (from the environment as it was before an
//     untrusted config file, like the look-alike check); the contracts on LEEWAY_CONTRACT_ALLOWLIST for this chain and
//     the spenders pinned in LEEWAY_APPROVE_ALLOW (an untrusted file can only narrow both) only as a contract the agent
//     CALLS with calldata (`called`), never as the payee of a plain token or native transfer (red team AL-2: value
//     parked in a sweepable router is anyone's);
//   - the verified ledger: a spend an owner approval covered (counterparty, pay-to, confirmed addresses), or one charged
//     to a grant, session or intent mandate (its counterparty) (rememberOwnerSeen);
//   - an owner grant or budget session on record that names it (any but an unsigned one: the owner named it), or an
//     approved, recorded intent mandate (the resolver intents.js registers).
// An x402 merchant host on the allowlist is known, so it is exempt. Checked: the counterparty and the recipients the
// caller passes (onchain.js: addresses that receive value and that the agent named, and calldata addresses without
// code). Callers that pass no `recipients` (swaps, older callers) are not checked. More than RECIPIENTS_MAX candidates, or
// a caller that could not list them all (`recipientsIncomplete`), fails closed like a new recipient (red team AL-3).
const mandateNameResolvers = new Map();
/**
 * Called once at load by intents.js (intent mandates) and mandates.js (portable mandates): fn(usage, now, agentId) -> Set
 * of counterparties (addresses, hosts) its mandates name. `key` names the caller (one resolver each).
 */
export function setMandateNamesResolver(fn, key = 'intents') { if (typeof fn === 'function') mandateNameResolvers.set(key, fn); else mandateNameResolvers.delete(key); }
let configCps = null;
/** The counterparties (addresses and hosts) of the owner's own allowlist and counterparty budgets (see configKnownAddresses). */
export function configKnownCounterparties(st = configLoaded.status, before = configLoaded.envBefore) {
  const names = configKnownNames(st, before);
  return [...new Set(names.map((x) => String(x).trim()).filter((x) => x && !counterpartyEntryError(x)).map(normCounterparty))];
}
const configCpSet = () => (configCps ??= new Set(configKnownCounterparties()));
const contractCache = new Map();
/** Owner-configured contracts on `chain`: LEEWAY_CONTRACT_ALLOWLIST entries for it (or every chain) and the pinned spenders. */
function knownContracts(chain) {
  const k = String(chain ?? '*');
  if (contractCache.has(k)) return contractCache.get(k);
  let entries = [];
  try { entries = parseContractAllowlist(env.LEEWAY_CONTRACT_ALLOWLIST).entries ?? []; } catch { entries = []; }
  const out = new Set([...entries.filter((e) => e.chain === '*' || e.chain === k).map((e) => String(e.address).toLowerCase()), ...pinSpenders(chain ?? null)]);
  contractCache.set(k, out);
  return out;
}
// a grant the owner revoked, or a session the owner ended, no longer makes its counterparty known (the owner may have
// stopped it because the payee went bad), like a revoked mandate or an ended intent; expiry or a used-up budget ends the
// authority, not the owner's knowledge of the payee, so those still count
const OWNER_GRANT_STATUSES = new Set(['active', 'used_up', 'expired', 'over_limit']); // not: revoked, unsigned, unscoped
const OWNER_SESSION_STATUSES = new Set(['active', 'used_up', 'expired']); // not: ended, invalid, unsigned
export const RECIPIENTS_MAX = 4096;
/**
 * A checker for one decision: known(x) says whether the owner knows counterparty `x` (normalised), see above. The owner
 * records (grants, sessions, mandates) are read once, on the first address the configuration and the ledger do not know,
 * so thousands of candidates cost set lookups. `called`: the contracts the agent calls with calldata; `host`: the x402
 * session key of the paid URL.
 */
function recipientChecker(c, { chain = null, host = '', agentId = null, now = Date.now(), claims = readClaims(), called = [] } = {}) {
  const calledSet = new Set((Array.isArray(called) ? called : []).map((a) => String(a).toLowerCase()));
  let records = null;
  const load = () => {
    if (records) return records;
    const grants = new Set(readGrants().filter((g) => typeof g?.counterparty === 'string' && sameAgent(g, agentId) && OWNER_GRANT_STATUSES.has(grantView(g, c, now, claims).status)).map((g) => normCounterparty(g.counterparty)));
    const sessions = readSessions().filter((s) => sameAgent(s, agentId) && Array.isArray(s.merchants) && OWNER_SESSION_STATUSES.has(sessionView(s, c, now, claims).status)).flatMap((s) => s.merchants);
    let mandates = new Set();
    for (const resolve of mandateNameResolvers.values()) { try { for (const x of resolve((id) => mandateUsageIn(c, claims, String(id)), now, agentId)) mandates.add(x); } catch { /* unknown: not known */ } }
    return (records = { grants, sessions, mandates });
  };
  return (x) => {
    if (!x) return true;
    if (x.startsWith(UNVERIFIED_RECIPIENT)) return false; // a bridge recipient no address stands for: never known
    if (configCpSet().has(x) || c.ownerSeen.has(x) || (calledSet.has(x) && knownContracts(chain).has(x))) return true;
    const r = load();
    if (r.grants.has(x) || r.mandates.has(x)) return true;
    if (!/^0x[0-9a-f]{40}$/.test(x) && r.sessions.some((m) => { try { return sessionMerchantMatches(m, host || x) || sessionMerchantMatches(m, x); } catch { return false; } })) return true;
    return false;
  };
}
/** Whether policy file `doc` tests the recipient condition (then the status is computed even with LEEWAY_NEW_RECIPIENT off). */
const docUsesRecipient = (doc) => Boolean(doc?.rules?.some((r) => r?.when?.recipient));
const NEW_RECIPIENT_TAG = 'new recipient: ';
// A bridge recipient that no address can stand for (onchain.js bridgeRecipients: a 32-byte recipient with non-zero upper
// bytes, a non-EVM destination): its candidate starts with this prefix (onchain.js uses the same), is never known, and
// its reason says the destination recipient cannot be verified (red team AL N-1)
const UNVERIFIED_RECIPIENT = 'unverifiable destination recipient: ';
const isUnverified = (x) => String(x).startsWith(UNVERIFIED_RECIPIENT);
const newRecipientReason = (list, mode, unattended, tooMany = false) => {
  const how = `LEEWAY_NEW_RECIPIENT=${policy.newRecipient}${unattended && policy.newRecipient === 'approve' ? ' in unattended mode' : ''}`;
  if (tooMany) return `${NEW_RECIPIENT_TAG}too many recipients to check (more than ${RECIPIENTS_MAX} addresses, or not every address could be read) and ${how}: ${mode === 'deny' ? 'refused' : 'the owner decides'} (no micro-allowance, grant, session or mandate covers it)`;
  const addrs = list.filter((x) => !isUnverified(x)), unv = list.filter(isUnverified).map((x) => x.slice(UNVERIFIED_RECIPIENT.length));
  const parts = [
    ...(addrs.length ? [`${addrs.join(', ')} ${addrs.length > 1 ? 'are' : 'is'} not known to the owner (never paid with an owner approval or under an owner grant, session or mandate, not on the allowlist, in the counterparty budgets or the contract allowlist)`] : []),
    ...(unv.length ? [`the destination recipient cannot be verified (${unv.join('; ')}: a 32-byte or non-EVM recipient that no address known to the owner can match)`] : []),
  ];
  return `${NEW_RECIPIENT_TAG}${parts.join('; ')} and ${how}: ${mode === 'deny' ? 'a first payment to it is refused' : 'the owner decides a first payment to it'} whatever the amount (no micro-allowance, grant, session or mandate covers it)`;
};
/** True for a new-recipient reason. */
export const isNewRecipientReason = (r) => String(r).startsWith(NEW_RECIPIENT_TAG);
/** Whether the new-recipient rule or the policy file's recipient condition needs the recipients (simulateTx reads code for them). */
export const recipientRuleActive = () => policy.newRecipient !== 'off' || docUsesRecipient(policyFile.doc);

// The head the next append chains onto (c.tip): the seq and hash of the last line that carries both. A line that does not
// (too long, not JSON, no seq or hash) takes the next seq and keeps the hash before it, so an append after a bad line
// still works (the chain stays broken at that line) and the owner's commands that append keep working.
const tipAfter = (c, e) => (e && typeof e === 'object' && Number.isSafeInteger(e.seq) && typeof e.hash === 'string' && /^[0-9a-f]{64}$/.test(e.hash) ? { seq: e.seq, hash: e.hash } : { seq: c.tip.seq + 1, hash: c.tip.hash });
// The verified entries are not kept (red team round on memory: +50 MB at 60k entries). Per verified entry the cache keeps
// its chain hash (32 bytes, vHash) and the byte offset of its line (vOff); vEnd is the offset just after the last verified
// line. The read paths keep their own small typed records (below); the rare ones that need whole entries (the radar's
// first pass, its fallback, ledgerLive().entries) read them again from the file and check every line read against what
// was verified (liveEntries). Nothing holds the ledger's text either: a line is decoded on its own (a slice of the
// decoded chunk would keep the whole chunk alive).
function pushVerified(c, hash, off) {
  const i = c.vN;
  if ((i + 1) * 32 > c.vHash.length) {
    const cap = Math.max(256, Math.ceil(i * 1.5));
    const h = Buffer.alloc(cap * 32); c.vHash.copy(h, 0, 0, i * 32); c.vHash = h;
    const o = new Float64Array(cap); o.set(c.vOff.subarray(0, i)); c.vOff = o;
  }
  c.vHash.write(hash, i * 32, 32, 'hex');
  c.vOff[i] = off;
  c.vN = i + 1;
}
const verifiedHash = (c, i) => c.vHash.toString('hex', i * 32, i * 32 + 32);
// the first verified approval_decided of an id, as ledgerDecisionsOf returns it (frozen; callers get copies)
const str0 = (v) => (typeof v === 'string' ? v : null);
const decisionRecord = (e) => Object.freeze({
  seq: e.seq, hash: e.hash, decision: e.decision === 'approve' ? 'approve' : e.decision === 'deny' ? 'deny' : null, paramsHash: str0(e.paramsHash), useBy: str0(e.useBy), by: str0(e.by), at: str0(e.at),
  // what the owner approved it for (decisionTag writes it through cpText, at most CP_TEXT_MAX characters): a longer value
  // was not written by Leeway and is kept as `false`, which matches no counterparty (the pending-spend journal drain)
  counterparty: e.counterparty == null ? null : typeof e.counterparty === 'string' && e.counterparty.length <= CP_TEXT_MAX ? e.counterparty : false,
  proof: e.proof && typeof e.proof === 'object' && typeof e.proof.via === 'string' && typeof e.proof.sig === 'string' ? Object.freeze({ via: e.proof.via, sig: e.proof.sig }) : null, passkey: Boolean(e.passkey),
  // an Owner Console approval (ownerconsole/, preview): the device and the command nonce it approved with
  console: e.console && typeof e.console === 'object' && typeof e.console.dev === 'string' && typeof e.console.n === 'string' ? Object.freeze({ dev: e.console.dev, n: e.console.n }) : null,
});
// Owner trust facts in the ledger (1.9.0, ownertrust.js): the first owner state head 1.9.0 saw (owner_trust_seen), key
// confirmations and "not mine" answers from the Telegram owner chat, owner alerts sent, and the last owner-state reset
const OWNER_TRUST_KINDS = new Set(['owner_trust_seen', 'owner_key_confirmed', 'owner_key_disowned', 'owner_alert_sent', 'owner_state_reset', 'owner_limits_recorded']);
const OWNER_TRUST_MAX = 2000; // per list: a flooded ledger keeps the first ones (the earliest "seen" decides); alerts keep the latest
function noteOwnerTrust(c, e) {
  const o = c.ownerTrust;
  const at = Date.parse(e.at);
  const item = Object.freeze({ seq: e.seq, at: Number.isFinite(at) ? at : null, target: typeof e.target === 'string' ? e.target : null, by: typeof e.by === 'string' ? e.by : null, reason: typeof e.reason === 'string' ? e.reason : '' });
  const list = { owner_trust_seen: o.seen, owner_key_confirmed: o.confirmed, owner_key_disowned: o.disowned, owner_alert_sent: o.alerted }[e.kind];
  if (list) { if (list.length < OWNER_TRUST_MAX) list.push(item); else if (e.kind === 'owner_alert_sent') { list.shift(); list.push(item); } }
  else if (e.kind === 'owner_state_reset') o.reset = item;
  else if (e.kind === 'owner_limits_recorded' && e.bound && typeof e.bound === 'object') { if (o.bounds.length < OWNER_TRUST_MAX) o.bounds.push(e.bound); o.lastBound = e.bound; }
}
// Owner safety facts in the ledger (1.15, ownerstate.js pendingLoosenings, docs/LOOSEN_DELAY.md): the ledger clock (the
// running maximum of the `at` of the verified entries; an entry dated more than CLOCK_SKEW_MS ahead of this process's
// clock when read does not move it, so a far-future entry cannot freeze every loosening, and an entry dated in the past
// cannot move it back), and, per target, the latest clock at an `owner_loosen_queued` entry (the held record's nonce) and
// at an `owner_change_confirmed` entry (the change id: what an older version that writes no queued entry leaves). A
// loosening is in force no earlier than that clock plus the delay. Cancelled and applied entries are informational
const OWNER_SAFETY_KINDS = new Set(['owner_loosen_queued', 'owner_change_confirmed', 'owner_loosen_cancelled', 'owner_loosen_applied']);
const OWNER_SAFETY_MAX = 2000;
// the exact shape of a wait proof's signature (review 3, R3-L3): an Ed25519 signature (64 bytes) or a Telegram HMAC-SHA256
// attestation (32 bytes), in padded base64 as Leeway writes them. Anything else never verifies and is not kept
export const WAIT_SIG_RE = { owner: /^[A-Za-z0-9+/]{86}==$/, telegram: /^[A-Za-z0-9+/]{43}=$/ };
// the running tag of the owner safety entries kept (review 3, R3-L3): it changes whenever one is, so the server's minute poll
// compares one string instead of serialising every entry
const safetyTag = (o, ...parts) => { o.tag = createHash('sha256').update(`${o.tag}|${parts.join('|')}`).digest('hex'); };
// `lockMin` (review 4, R4-L1): the earliest `at` of the entries after each lock entry, as groups {i: the first lock index,
// v} with v never decreasing. A lock's ledger clock is read as at most that plus a day (ledgerOwnerSafety), so an entry
// dated ahead, then followed by entries dated now, never moves a lock's clock forward once its time comes: the same ledger
// reads the same whenever it is read. (A day, not the skew: a system clock set back by minutes after an honest lock must
// not cut its date)
const LOCK_MIN_SLACK_MS = 86_400_000;
function noteLockMin(o, t) {
  let start = -1;
  while (o.lockMin.length && o.lockMin.at(-1).v > t) start = o.lockMin.pop().i;
  if (start >= 0) { o.lockMin.push({ i: start, v: t }); return true; }
  return false;
}
function noteOwnerSafety(c, e) {
  const o = c.ownerSafety;
  const at = Date.parse(e.at);
  if (Number.isFinite(at) && noteLockMin(o, at)) safetyTag(o, 'min', e.seq, at);
  if (Number.isFinite(at) && at <= Date.now() + CLOCK_SKEW_MS && at > o.clock) o.clock = at;
  // a policy lock (1.15, policylock.js): kept as written, with the ledger clock at its entry (`ledgerAt`: its signed
  // dates are bounded by it, review 3, R3-M1), verified by the reader against the owner keys of the owner state.
  // Never capped (review 2, R2-M1): a flood of made-up locks before it must not leave the owner's lock out
  if (e.kind === 'owner_policy_lock') { if (e.policyLock && typeof e.policyLock === 'object' && typeof e.policyLock.sig === 'string' && typeof e.policyLock.key === 'string') { o.locks.push(Object.freeze({ ...e.policyLock, seq: e.seq, ledgerAt: o.clock })); o.lockMin.push({ i: o.locks.length - 1, v: Infinity }); safetyTag(o, 'lock', e.seq, e.hash); } return; }
  if (!OWNER_SAFETY_KINDS.has(e.kind) || typeof e.target !== 'string') return;
  // the latest ledger clock per target, for every target (review 2, R2-M1: a capped map let made-up targets keep the
  // owner's out): one number each
  const map = { owner_loosen_queued: o.queued, owner_change_confirmed: o.confirmed, owner_loosen_cancelled: o.cancelled }[e.kind];
  if (map) map.set(e.target, Math.max(map.get(e.target) ?? 0, o.clock));
  // every wait an identity loosening started (owner_loosen_queued with identity, 1.15) that carries a proof, as written,
  // and every cancel ({at: the ledger clock, seq}): ownerstate.js identityWait reads whether a wait the owner identity in
  // force started (its proof verifies, for the wait after the last cancel before it) ran its delay before the
  // confirmation, with no cancel since. A wait without a proof never counts and is not kept; nothing here is capped or
  // pushed out (review 2, R2-M1: made-up entries, for other targets or for this one, never hide the owner's wait)
  if (e.kind === 'owner_loosen_queued' && e.identity === true) {
    const via = e.waitProof?.via, sig = e.waitProof?.sig;
    if ((via === 'owner' || via === 'telegram') && typeof sig === 'string' && WAIT_SIG_RE[via].test(sig)) { const a = o.waits.get(e.target) ?? []; a.push(Object.freeze({ at: o.clock, seq: e.seq, via, sig })); o.waits.set(e.target, a); safetyTag(o, 'wait', e.seq, e.hash); }
  } else if (e.kind === 'owner_loosen_cancelled') { const a = o.cancels.get(e.target) ?? []; a.push(Object.freeze({ at: o.clock, seq: e.seq })); o.cancels.set(e.target, a); safetyTag(o, 'cancel', e.seq, e.hash); }
  else if (e.kind === 'owner_loosen_applied' && o.applied.size < OWNER_SAFETY_MAX) o.applied.add(e.target);
}
// a team entry kept for the live roster check; teamTip (the last one's ledger hash) keys team.js's verdict memo
function teamPush(c, e, kept) { c.teamLog.push(kept); c.teamTip = typeof e.hash === 'string' ? e.hash : `seq:${e.seq}`; }
// `checked`: the parallel verifier (ledgerverify.js) found this line's hash and canonical form correct (the same checks as
// below, made by a worker); anything else is checked here
function ingest(c, line, off = 0, end = 0, checked = false) {
  c.lines++;
  let e = null, noted = false;
  c.lastHash = undefined; // the last line's own `hash` (rewindOf), never its text
  if (overlong(line)) { brokenAt(c, c.lines, OVERLONG); c.tip = tipAfter(c, null); return; } // never parsed (red team AB-4)
  try { e = JSON.parse(line); } catch { if (c.chainOk) c.bad = { seq: c.lines, error: 'line is not valid JSON' }; c.chainOk = false; c.tip = tipAfter(c, null); return; }
  if (e && typeof e === 'object') c.lastHash = e.hash;
  c.tip = tipAfter(c, e);
  if (c.chainOk) {
    if (!e || typeof e !== 'object' || e.seq !== c.lines || e.prev !== c.prevHash || (!checked && (!hashMatches(e) || !canonicalOk(e, line))) || (e.kind === ROTATED_KIND && !rotationFits(e))) { c.chainOk = false; c.bad = { seq: c.lines, error: lineProblem(e, line, c.lines, c.prevHash) }; }
    else {
      c.prevHash = e.hash; pushVerified(c, e.hash, off); c.vEnd = end;
      // the first verified approval_decided of each id (ledgerDecisionsOf)
      if (e.kind === 'approval_decided' && typeof e.approval === 'string' && !c.decidedFirst.has(e.approval)) c.decidedFirst.set(e.approval, decisionRecord(e));
      // Owner Console devices (ownerconsole/, preview): the first verified enrollment of each device id
      else if (e.kind === 'console_enrolled' && typeof e.dev === 'string' && !c.consoleEnrolled.has(e.dev)) c.consoleEnrolled.set(e.dev, Object.freeze({ keyHash: typeof e.keyHash === 'string' ? e.keyHash : '', seq: e.seq, label: typeof e.label === 'string' ? e.label : '' }));
      // the amount the owner was asked to approve: the first verified approval_requested of each well-formed id (the
      // pending-spend journal drain compares a journalled spend with it: approvalUsedBy)
      // 1.9.0: the same first entry also says whether the value could be priced (`unpriced`: usd 0 stands for an unknown
      // value) and for whom: an approval on probation is bounded by this record, never by approvals.json (ledgerApprovalRequest)
      else if (e.kind === 'approval_requested' && typeof e.approval === 'string' && LEDGER_APPROVAL_ID_RE.test(e.approval) && typeof e.usd === 'number' && Number.isFinite(e.usd) && e.usd >= 0 && !c.requested.has(e.approval)) { c.requested.set(e.approval, e.usd); const pm = paidMcpRecord(e.paidMcp); c.requestedOf.set(e.approval, Object.freeze({ unpriced: e.unpriced === true, counterparty: typeof e.counterparty === 'string' ? e.counterparty : '', ...(typeof e.termsHash === 'string' && /^[0-9a-f]{64}$/.test(e.termsHash) && { termsHash: e.termsHash }), ...(pm && { paidMcp: pm, ...(typeof e.expiresAt === 'string' && Number.isFinite(Date.parse(e.expiresAt)) && { expiresAt: e.expiresAt }) }) })); if (pm) { const ids = c.paidMcpBy.get(pm.server); if (ids) ids.push(e.approval); else c.paidMcpBy.set(pm.server, [e.approval]); } }
      // owner trust facts (1.9.0, ownertrust.js): read from verified lines only, so a line appended by hand without a
      // valid chain hash never counts
      else if (OWNER_TRUST_KINDS.has(e.kind)) noteOwnerTrust(c, e);
      // the ledger clock and the queued loosenings (1.15): every verified entry moves the clock
      noteOwnerSafety(c, e);
      // the loss-rate circuit breaker's rolling windows (breaker.js): spends and refusals of the verified chain, every
      // process's, each folded once here; nothing is kept while the breaker is off
      // `brkEv`: the last entry that can change a trip (a spend, a refusal, a resume), for breakerCheckNow
      if (breakerConfig.enabled) { breakerFold(c.brk, e); if (e.kind === 'policy_denied' || e.kind === 'spend_resume' || ((!e.kind || e.kind === 'mandate_used') && typeof e.valueUsd === 'number')) c.brkEv = e.seq; }
      // trading limits (trading.js, 1.14): the simulated loss of each signed trade, per UTC day, for the daily loss stop
      // (tradeLossToday). Verified spend entries only, each folded once here
      { const t = tradeLossOf(e); if (t) c.tradeLoss.push(t); }
      // the 1.12 ledger marker (LEDGER_MARK): decision entries without it after the first marked entry (or the era
      // recorded outside the ledger)
      noteMark(c, e);
      noted = true;
    }
  }
  // a line that does not verify (the chain broke at it or before it: an unended line an older version ended when it
  // appended, a line written by hand): an unmarked decision on it counts too, so an older version deciding after a broken
  // line is named as well as the break (review V1 F3). Such lines never set the era or a reset: they only add warnings
  if (!noted && e && typeof e === 'object') noteMark(c, e, false);
  if (mark && c.lines === mark.seq) c.hashAtMark = e?.hash;
  // the roster cut-over carried as a field by the first entry 1.5.3 wrote (appendEntry); a roster_cutover entry: below
  if (e?.rosterCutover === true && e.kind !== CUTOVER_KIND && !c.cutover) { c.cutover = { seq: e.seq, at: e.at }; teamPush(c, e, { kind: CUTOVER_KIND, seq: e.seq, at: e.at }); }
  // a used owner approval (see markApprovalUsed): not a spend, never counted against limits. The first entry of an id is
  // kept with its time and agent (the pending-spend journal drain and approvals.js read them: ledgerApprovalUse). Only an
  // id an approval can have is kept (markApprovalUsed only ever writes those), and an agent id of at most AGENT_ID_MAX
  // characters: a longer one was not written by Leeway, so the use stands (the approval reads as used and is never used
  // again) but matches no agent (`agentInvalid`), and the cache never holds a line's worth of either (hands-on review
  // 1.5.1, P3-B)
  if (e?.kind === 'approval_used' && typeof e.approval === 'string') {
    if (LEDGER_APPROVAL_ID_RE.test(e.approval) && !c.consumed.has(e.approval)) {
      const ag = e.agentId == null || e.agentId === '' ? null : typeof e.agentId === 'string' && e.agentId.length <= AGENT_ID_MAX ? e.agentId : undefined;
      c.consumed.set(e.approval, Object.freeze(ag === undefined ? { at: Date.parse(e.at), agentId: null, agentInvalid: true } : { at: Date.parse(e.at), agentId: ag }));
    }
    c.valid++; c.last = e; return;
  }
  // an owner approval settled unused (see markApprovalVoided, 1.11): refused for other pins than it was asked against, so it
  // is never used later, whatever approvals.json says. Not a spend; the first entry of an id stands. It only takes
  // permission away, so it counts from any line, as approval_used does. Older versions skip the kind (no valueUsd)
  if (e?.kind === 'approval_voided' && typeof e.approval === 'string') {
    if (LEDGER_APPROVAL_ID_RE.test(e.approval) && !c.voided.has(e.approval)) c.voided.set(e.approval, Object.freeze({ at: Date.parse(e.at), reason: typeof e.reason === 'string' ? e.reason.slice(0, 40) : '' }));
    c.valid++; c.last = e; return;
  }
  // an ended budget session (see endSession): not a spend; the session stays ended whatever sessions.json says
  if (e?.kind === 'session_ended' && typeof e.session === 'string') { c.ended.add(e.session); endedSeen.add(e.session); c.valid++; c.last = e; return; }
  // a started budget session (see createSession): not a spend. Since 1.4 the entry also carries the terms the owner
  // approved and `bound`, the SHA-256 of their signed payload; the first entry of an id stands (sessionView compares it)
  if (e?.kind === 'session_started' && typeof e.session === 'string') { if (!c.sessionsStarted.has(e.session)) c.sessionsStarted.set(e.session, { bound: typeof e.bound === 'string' && /^[0-9a-f]{64}$/.test(e.bound) ? e.bound : null, seq: e.seq }); c.valid++; c.last = e; return; }
  // a created spend grant (see createGrant): not a spend
  if (e?.kind === 'grant_created' && typeof e.grant === 'string') { c.grantsCreated.add(e.grant); c.valid++; c.last = e; return; }
  // distributed-team grants (teamgrants.js, preview): a proposal (the record's payload hash, its expiry, the quorum it
  // needs and the roster it was made under; the first record of an id stands) and a revoked grant; not spends. A
  // grant_revoked entry is honoured whatever grants.json says, also with the preview off (it only takes permission away)
  if (e?.kind === 'team_grant_proposed' && typeof e.target === 'string') { if (!c.teamGrantProposals.has(e.target)) c.teamGrantProposals.set(e.target, { subject: String(e.subject), bound: String(e.bound), useBy: String(e.useBy), need: Array.isArray(e.need) ? e.need : [], rosterHash: String(e.rosterHash ?? ''), seq: e.seq }); c.valid++; c.last = e; return; }
  if (e?.kind === 'grant_revoked' && typeof e.grant === 'string') { c.grantsRevoked.add(e.grant); grantsRevokedSeen.add(e.grant); c.valid++; c.last = e; return; }
  // an owner approval decided (see recordApprovalDecision): not a spend; spend radar reads its decision too
  if (e?.kind === 'approval_decided' && typeof e.approval === 'string') { c.decided.add(e.approval); c.valid++; c.last = e; return; }
  // team approvals (team.js): one approver's signed vote (on an approval, a grant, a session or a mandate), the quorum a
  // request needs (written when it is created) and a disabled approver; not spends
  if (e?.kind === 'approval_vote' && typeof e.target === 'string' && typeof e.subject === 'string') {
    const k = `${e.subject}:${e.target}`;
    if (!c.votes.has(k)) c.votes.set(k, []);
    c.votes.get(k).push({ approver: String(e.approver), decision: e.decision === 'approve' ? 'approve' : 'deny', via: e.via === 'telegram' ? 'telegram' : 'key', sigHash: String(e.sigHash), hash: String(e.hash ?? '') });
    // a key-signed vote on a request that counts key votes only (every roster change is one): kept with its signature for
    // the live roster check (teamlog.js walkTeamEntries via team.js)
    if (e.subject === 'approval' && e.via !== 'telegram' && typeof e.sig === 'string' && c.keyRequests.has(e.target)) teamPush(c, e, { kind: e.kind, seq: e.seq, at: e.at, subject: e.subject, target: e.target, approver: String(e.approver), decision: e.decision, via: e.via, sig: e.sig, sigHash: e.sigHash, ...(typeof e.bound === 'string' && { bound: e.bound }), ...(e.useBy !== undefined && { useBy: e.useBy }) });
    c.valid++; c.last = e; return;
  }
  if (e?.kind === 'approval_quorum' && typeof e.approval === 'string') {
    if (!c.quorumNeed.has(e.approval)) c.quorumNeed.set(e.approval, { paramsHash: String(e.paramsHash), useBy: e.useBy == null ? null : String(e.useBy), need: Array.isArray(e.need) ? e.need : [] });
    if (Array.isArray(e.need) && e.need.length && e.need.every((r) => r?.via === 'key') && !c.keyRequests.has(e.approval)) { c.keyRequests.add(e.approval); teamPush(c, e, { kind: e.kind, seq: e.seq, at: e.at, approval: e.approval, paramsHash: e.paramsHash, need: e.need, useBy: e.useBy ?? null }); }
    c.valid++; c.last = e; return;
  }
  if (e?.kind === 'approver_disabled' && typeof e.approver === 'string') { c.approversDisabled.add(e.approver); approversDisabledSeen.add(e.approver); teamPush(c, e, { kind: e.kind, seq: e.seq, at: e.at, approver: e.approver }); c.valid++; c.last = e; return; }
  // MCP spend firewall upstream entries (upstreams.js): each owner add, replace or remove of an upstream entry, and the one
  // adoption of the entries that existed before these records (the first load after the upgrade). Not spends. Kept for
  // the load check: an entry that is not the latest one recorded for its name, or whose name was removed, is refused
  // (`prev` is kept: an owner-signed record names the entry it follows, so it verifies only at its place in this ledger)
  if ((e?.kind === 'upstream_changed' && typeof e.name === 'string') || (e?.kind === 'upstreams_adopted' && Array.isArray(e.entries))) { const { hash, day, ...rest } = e; c.upstreamLog.push(rest); c.valid++; c.last = e; return; }
  // the team's roster (team.js): the last roster_changed entry of the ledger is the roster in force (version, roster hash,
  // seq and its ledger entry hash `entry`); the file must match it. Versions are labels (1.5.3): the ledger position decides,
  // and a version outside 1 to MAX_ROSTER_VERSION is not one. Every roster entry is kept, with its ledger entry hash, for
  // the live roster check (team.js rosterChain): one that neither the roster before it approved nor the owner key signed,
  // bound to this ledger, makes team approvals refuse
  if (e?.kind === 'roster_changed' && Number.isInteger(e.version) && typeof e.rosterHash === 'string') { if (rosterVersionOk(e.version)) c.roster = { version: e.version, hash: e.rosterHash, seq: e.seq, at: e.at, entry: typeof e.hash === 'string' ? e.hash : null }; const { prev, ...rest } = e; teamPush(c, e, rest); c.valid++; c.last = e; return; }
  // the owner's deny veto setting (team.js recordDenyVeto: signed with the owner key, bound to this ledger): kept for
  // team.js ownerVetoSetting, which checks it; and the nonce that gives an empty ledger a first entry before a first roster
  // (also kept with the team entries: the roster check counts a change with the veto in force where it sits, 1.5.3)
  if (e?.kind === 'team_deny_veto') { c.vetoLog.push({ seq: e.seq, hash: typeof e.hash === 'string' ? e.hash : null, veto: e.veto, ledgerTip: e.ledgerTip ?? null, proof: e.proof ?? null }); teamPush(c, e, { kind: e.kind, seq: e.seq, at: e.at, veto: e.veto, ledgerTip: e.ledgerTip ?? null, proof: e.proof ?? null }); c.valid++; c.last = e; return; }
  if (e?.kind === 'roster_nonce') { c.valid++; c.last = e; return; }
  // the roster cut-over (teamlog.js CUTOVER_KIND, written by appendEntry and ensureRosterCutover): 1.5.2-format roster
  // entries count only before the first one. Only the first is kept; its position is all that is read
  if (e?.kind === CUTOVER_KIND) { if (!c.cutover) { c.cutover = { seq: e.seq, at: e.at }; teamPush(c, e, { kind: e.kind, seq: e.seq, at: e.at }); } c.valid++; c.last = e; return; }
  // a refused vote (expired or decided request, replay, unknown approver, bad signature): not a spend; the team log shows it
  if (e?.kind === 'vote_refused') { c.valid++; c.last = e; return; }
  // spend radar entries (see recordEvent): not spends; their amount is `usd`, never `valueUsd`
  // a wrong passphrase or code on a decision link (decisions.js): not a spend; spend radar reads it (link_guessing)
  // a wrong one is also kept (time, request, channel) for the decision endpoint's guess budgets (decisions.js, red team AI-2)
  // An entry dated in the future (beyond clock skew) is not counted at all, and one entry never weighs more than the
  // per-hour cap recordEvent writes (EVENT_MAX_PER_HOUR): a single appended line can then lock link approvals for one
  // LOCK_MS at most, never until 2099 (red team AR-2). The budget is the entry's `budget` (1.4) or, before, its `by`.
  if (e?.kind === 'link_auth_failed') {
    const t = Date.parse(e.at), dropped = Math.min(EVENT_MAX_PER_HOUR, Math.max(0, Math.floor(Number(e.dropped)) || 0));
    if (Number.isFinite(t) && t <= Date.now() + LINK_FAIL_SKEW_MS) {
      const chat = e.budget === 'chat' || (e.budget !== 'owner' && e.by === CHAT_LINK);
      c.linkFails.push({ t: Math.min(t, Date.now()), approval: typeof e.approval === 'string' ? e.approval : null, chat, n: e.aggregate ? dropped : 1 + dropped });
      if (c.linkFails.length > LINK_FAILS_KEPT) c.linkFails.splice(0, c.linkFails.length - LINK_FAILS_KEPT);
    }
    c.valid++; c.last = e; return;
  }
  if (e?.kind === 'policy_denied' || e?.kind === 'approval_requested' || e?.kind === 'x402_unsupported' || e?.kind === 'x402_mcp_refused' || e?.kind === 'x402_client_failed' || e?.kind === 'outbound_refused') { c.valid++; c.last = e; return; }
  if (typeof e?.kind === 'string' && e.kind.startsWith('owner_') && typeof e.valueUsd !== 'number') { c.valid++; c.last = e; return; }
  // a radar pause (setRadarPause): not a spend; every process reads the latest-ending one from here, so deleting
  // ledger.pause.json does not lift it
  if (e?.kind === 'radar_pause' && Number.isFinite(Date.parse(e.until))) { if (!c.pause || Date.parse(e.until) > Date.parse(c.pause.until)) c.pause = { until: new Date(Date.parse(e.until)).toISOString(), rules: Array.isArray(e.rules) ? e.rules.map(String).slice(0, 20) : [], seqs: Array.isArray(e.seqs) ? e.seqs.filter(Number.isInteger).slice(0, 50) : [], seq: e.seq }; c.valid++; c.last = e; return; }
  // the stop switch (stopSpending / resumeSpending): not spends. Every stop is kept (a resume lifts the ones up to the stop
  // it names); a resume is kept with its proof, which spendStop checks against the owner key or Telegram chat in force
  if (e?.kind === 'spend_stop') {
    const until = typeof e.until === 'string' && Number.isFinite(Date.parse(e.until)) ? new Date(Date.parse(e.until)).toISOString() : null;
    c.stops.push({ seq: e.seq, hash: typeof e.hash === 'string' ? e.hash : null, at: typeof e.at === 'string' ? e.at : '', until, by: typeof e.by === 'string' ? e.by.slice(0, 48) : 'unknown', reason: typeof e.reason === 'string' ? e.reason.slice(0, STOP_REASON_MAX) : '', ...(e.by === BREAKER_STOP_BY && e.breaker && typeof e.breaker === 'object' && { breaker: true, ...(e.breaker.signal === 'trade_loss' && { tradeLoss: true }) }), ...tgTag(e.tg), ...(e.notified === true && { notified: true }), ...(e.mode === REDUCE_MODE && { mode: REDUCE_MODE }) });
    c.valid++; c.last = e; return;
  }
  // a revoke that passed a stop without the owner (takeStopRevoke, red team R2-4): counted per stop, under the ledger lock
  if (e?.kind === 'stop_revoke') {
    if (Number.isInteger(e.stop) && typeof e.key === 'string') c.stopRevokes.push({ stop: e.stop, key: e.key.slice(0, 200) });
    c.valid++; c.last = e; return;
  }
  // resumes announced to the owner up to seq `upTo` (claimResumeAnnouncements, red team R2-6). It covers only resumes
  // written before it (an entry cannot announce what comes after it)
  if (e?.kind === 'resume_announced') {
    if (Number.isInteger(e.upTo) && e.upTo > 0) c.announced = Math.max(c.announced, Math.min(e.upTo, e.seq - 1));
    c.valid++; c.last = e; return;
  }
  if (e?.kind === 'spend_resume') {
    if (Number.isInteger(e.upTo) && typeof e.upToHash === 'string') c.resumes.push({ seq: e.seq, hash: typeof e.hash === 'string' ? e.hash : null, upTo: e.upTo, upToHash: e.upToHash, at: typeof e.at === 'string' ? e.at : '', by: typeof e.by === 'string' ? e.by.slice(0, 48) : 'unknown', proof: e.proof && typeof e.proof === 'object' ? { via: String(e.proof.via), sig: String(e.proof.sig) } : null, ...tgTag(e.tg) });
    c.valid++; c.last = e; return;
  }
  // intent mandates (intents.js): approved (scope hash and validity bound here) and ended; not spends. A spend under a
  // mandate is a normal spend entry of kind mandate_used carrying the mandate id (counted below)
  if (e?.kind === 'mandate_created' && typeof e.mandate === 'string') { if (!c.mandateCreated.has(e.mandate)) c.mandateCreated.set(e.mandate, { scopeHash: String(e.scopeHash), validUntil: String(e.validUntil), seq: e.seq }); c.valid++; c.last = e; return; }
  if (e?.kind === 'mandate_ended' && typeof e.mandate === 'string') { c.mandateEnded.add(e.mandate); mandateEndedSeen.add(e.mandate); c.valid++; c.last = e; return; }
  // portable owner-signed mandates (mandates.js, preview): registered (digest and validity bound here, the signed mandate
  // embedded) and revoked; not spends. They share the intent-mandate maps (their ids start with lm_), so usage, claims
  // and the daily cap for mandate-covered spending work the same way; the first registration of an id stands
  if (e?.kind === 'mandate_issued' && typeof e.mandate === 'string') { if (!c.mandateCreated.has(e.mandate)) c.mandateCreated.set(e.mandate, { scopeHash: String(e.mandateDigest), digest: String(e.mandateDigest), validUntil: String(e.validUntil), seq: e.seq, portable: true }); c.valid++; c.last = e; return; }
  if (e?.kind === 'mandate_revoked' && typeof e.mandate === 'string') { c.mandateEnded.add(e.mandate); mandateEndedSeen.add(e.mandate); c.valid++; c.last = e; return; }
  // a ledger head anchor (anchor.js): not a spend
  if (e?.kind === 'ledger_anchor') { c.valid++; c.last = e; return; }
  // a rotation (ledgersegments.js: the first entry of the active file names the segment it sealed): not a spend
  if (e?.kind === ROTATED_KIND) { c.valid++; c.last = e; return; }
  // agent registry events (agents.js, owner CLI): not spends. A disabled agent or a revoked token stays refused
  // whatever the registry file says later (restoring an older signed copy of it does not revive either)
  if (e?.kind === 'agent_added' && typeof e.agentId === 'string') { c.agentsAdded++; c.agentSetup++; c.valid++; c.last = e; return; }
  if (e?.kind === 'agent_disabled' && typeof e.agentId === 'string') { c.agentsDisabled.add(e.agentId); agentsDisabledSeen.add(e.agentId); c.agentSetup++; c.valid++; c.last = e; return; }
  if (e?.kind === 'agent_token_revoked' && typeof e.tokenHash === 'string') { c.tokensRevoked.add(e.tokenHash); tokensRevokedSeen.add(e.tokenHash); c.agentSetup++; c.valid++; c.last = e; return; }
  // the owner accepted a ledger that went backwards (see acknowledgeRewind): not a spend
  if (e?.kind === 'rewind_acknowledged') { c.valid++; c.last = e; return; }
  // a Leeway Verified statement issued (see recordVerifiedIssued): not a spend; the first record of an id stands
  if (e?.kind === 'verified_issued' && typeof e.statement === 'string') { if (!c.verifiedIssued.has(e.statement)) c.verifiedIssued.set(e.statement, { statementHash: String(e.statementHash ?? ''), seq: e.seq, expiresAt: String(e.expiresAt ?? ''), agentId: e.agentId ?? null }); c.valid++; c.last = e; return; }
  // an Agent Passport issued (see recordPassportIssued, passport.js): not a spend; the first record of an id stands
  if (e?.kind === 'passport_issued' && typeof e.passport === 'string') { if (!c.passportIssued.has(e.passport)) c.passportIssued.set(e.passport, { passportHash: String(e.passportHash ?? ''), policyHash: String(e.policyHash ?? ''), seq: e.seq, expiresAt: String(e.expiresAt ?? ''), agentId: e.agentId ?? null }); c.valid++; c.last = e; return; }
  // Safe proposals (signers/safe-propose.js, LEEWAY_SIGNER=safe-propose): proposed is not spent. A proposal is settled
  // once, by the spend entry that carries its safeTx (the owners executed it) or by safe_settled (it failed, or another
  // Safe transaction used its nonce)
  if (e?.kind === 'safe_proposed' && typeof e.safeTxHash === 'string') { c.safeProposed.set(e.safeTxHash, e); c.valid++; c.last = e; return; }
  if (e?.kind === 'safe_settled' && typeof e.safeTxHash === 'string') { c.safeSettled.add(e.safeTxHash); c.valid++; c.last = e; return; }
  // passkey approvals (passkeys.js, preview): an enrolled and a revoked passkey; not spends. A revocation stands whatever
  // passkeys.json says later (restoring an older copy of it does not bring a revoked passkey back)
  if ((e?.kind === 'passkey_enrolled' || e?.kind === 'passkey_revoked') && typeof e.cred === 'string') { c.valid++; c.last = e; return; }
  // Owner Console devices (ownerconsole/, preview): not spends. A revocation counts from any line, also after a break in the
  // chain (it only takes power away); enrollments are read from verified lines only (above)
  if ((e?.kind === 'console_enrolled' || e?.kind === 'console_revoked') && typeof e.dev === 'string') { if (e.kind === 'console_revoked') c.consoleRevoked.add(e.dev); c.valid++; c.last = e; return; }
  // authorized-maximum reservations (openReservation): not spends. An open one counts its maximum minus what settled
  // against the limits (readClaims) until a final settle, a release, or its `until`; the first entry of an id stands
  if (e?.kind === 'reservation_opened' && typeof e.reservation === 'string') {
    const at = Date.parse(e.at), until = Date.parse(e.until), decidedAt = typeof e.decidedAt === 'string' ? Date.parse(e.decidedAt) : NaN;
    if (!c.reservations.has(e.reservation) && typeof e.usd === 'number' && Number.isFinite(e.usd) && e.usd >= 0 && Number.isFinite(at) && Number.isFinite(until)) {
      c.reservations.set(e.reservation, { id: e.reservation, usd: e.usd, settledUsd: 0, settlements: 0, at, ...(Number.isFinite(decidedAt) && decidedAt > at && { decidedAt }), until, closed: null, counterparty: typeof e.counterparty === 'string' ? e.counterparty : '', ...(typeof e.counterpartyExact === 'string' && { counterpartyExact: e.counterpartyExact }), protocol: typeof e.protocol === 'string' ? e.protocol : '', ...(typeof e.approval === 'string' && LEDGER_APPROVAL_ID_RE.test(e.approval) && { approval: e.approval.toUpperCase() }), ...(typeof e.grant === 'string' && { grant: e.grant }), ...(typeof e.session === 'string' && { session: e.session }), ...(typeof e.mandate === 'string' && { mandate: e.mandate }), agentId: e.agentId ?? null, ...(e.action && typeof e.action === 'object' && { action: e.action }), ...(e.tool === 'x402' && e.httpMethod === 'POST' && typeof e.bodyDigest === 'string' && /^[0-9a-f]{64}$/.test(e.bodyDigest) && { postDigest: e.bodyDigest, ...(Number.isSafeInteger(e.bodyBytes) && e.bodyBytes >= 0 && { postBytes: e.bodyBytes }) }), seq: e.seq });
      c.openRes.add(e.reservation);
    }
    c.valid++; c.last = e; return;
  }
  if (e?.kind === 'reservation_released' && typeof e.reservation === 'string') {
    const r = c.reservations.get(e.reservation);
    if (r && !r.closed) { r.closed = { seq: e.seq, at: e.at, reason: typeof e.reason === 'string' ? e.reason : 'released' }; c.openRes.delete(r.id); }
    c.valid++; c.last = e; return;
  }
  if (!e || typeof e.valueUsd !== 'number' || badAmount(e)) return; // never counted, also after a break in the chain
  if (typeof e.journaled === 'string') c.journaled.add(e.journaled); // a journalled spend (see journalSpend) is in the ledger now
  // the owner approvals spend entries were written with (a journalled spend keeps one only while no other spend has it)
  { const m = /^approval:(.+)$/.exec(String(e.approvedBy ?? '')); for (const a of [e.approval, m?.[1]]) if (typeof a === 'string' && a) c.approvalSpent.add(a.toUpperCase()); }
  c.valid++; c.last = e;
  if (typeof e.safeTx?.hash === 'string') c.safeSettled.add(e.safeTx.hash);
  if (!c.byDay.has(e.day)) c.byDay.set(e.day, []);
  c.byDay.get(e.day).push(e);
  addDayAgg(c, e);
  // raw running sums, rounded where they are read: rounding at each step would drop amounts below the rounding unit
  if (e.grant) c.byGrant.set(e.grant, (c.byGrant.get(e.grant) ?? 0) + e.valueUsd);
  if (e.session) { const u = c.bySession.get(e.session) ?? { usd: 0, n: 0 }; c.bySession.set(e.session, { usd: u.usd + e.valueUsd, n: u.n + 1 }); }
  if (e.kind === 'mandate_used' && typeof e.mandate === 'string') { const u = c.byMandate.get(e.mandate) ?? { usd: 0, n: 0, uses: [] }; u.uses.push([Date.parse(e.at), e.valueUsd + allowanceOf(e)]); c.byMandate.set(e.mandate, { usd: u.usd + e.valueUsd + allowanceOf(e), n: u.n + 1, uses: u.uses }); }
  // a settlement of an authorized-maximum reservation: counted above like any spend, and taken off what the reservation
  // still holds; a final one closes it (the rest of the maximum is released)
  if (typeof e.reservation === 'string') {
    const r = c.reservations.get(e.reservation);
    if (r) { r.settledUsd += e.valueUsd; r.settlements++; if (e.reservationFinal === true && !r.closed) { r.closed = { seq: e.seq, at: e.at, reason: 'settled' }; c.openRes.delete(r.id); } }
  }
  if (c.chainOk) { rememberCounterparty(c, e); rememberPaid(c, e); }
}
function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  let got = 0;
  while (got < len) { const n = fs.readSync(fd, b, got, len - got, pos + got); if (!n) break; got += n; }
  return b.subarray(0, got);
}
// The file's identity as sync() compares it (bigint stat: exact inode numbers and nanosecond times). The birth time
// counts where the OS reports a real one (Windows, macOS); elsewhere libuv may report ctime in its place.
const REAL_BIRTHTIME = process.platform === 'win32' || process.platform === 'darwin';
const identityOf = (st) => ({ size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, birthNs: REAL_BIRTHTIME ? st.birthtimeNs : 0n, ino: st.ino, dev: st.dev });
const sameFile = (st, s) => Boolean(st && s) && st.ino === s.ino && st.dev === s.dev && (!REAL_BIRTHTIME || st.birthtimeNs === s.birthNs);
const sameIdentity = (st, s) => sameFile(st, s) && st.size === s.size && st.mtimeNs === s.mtimeNs && st.ctimeNs === s.ctimeNs;
const statOrNull = (f) => { try { return fs.statSync(f, { bigint: true }); } catch { return null; } };
// What a missing or resized segment does to the chain (ledgersegments.js): the ledger fails verification at entry 1
const segmentProblem = (p) => (p.want != null
  ? `ledger segment ${p.name} has ${p.bytes} bytes, but entry ${p.namedBy} recorded ${p.want} when it was sealed: the segment was cut, extended or replaced`
  : `ledger segment ${p.name} is missing (entry ${p.namedBy} names it): the entries it held are gone`);

// The logical ledger as one read sees it: the sealed segments (ledgersegments.js), in order, then the active file, opened
// once (its identity from the open file, so a rotation between a stat and a read is never mixed up), read as one stream of
// bytes. `c`: the cache, whose segment list is reused while the active file is the one it ingested (no first-line read per
// call; each segment is still stat'ed, so a sealed segment edited, replaced or deleted is noticed on the next call as an
// edit of ledger.jsonl is). Null when there is no active file (an empty ledger); with `strict`, a read error other than a
// missing file throws (as fs.readFileSync did), otherwise it is an empty ledger too (as the stat in sync() was).
function openLedger(c, { strict = false } = {}) {
  let fd;
  try { fd = fs.openSync(logFile, 'r'); } catch (e) { if (strict && e.code !== 'ENOENT') throw e; return null; }
  const fds = [];
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    let segs, problem = null;
    if (c && !c.invalid && sameFile(st, c.seen)) { segs = c.segs.map((x) => ({ n: x.n, file: x.file, link: x.link, st: statOrNull(x.file) })); problem = c.segProblem ?? null; }
    else {
      const f = ledgerSegments(logFile, { fd });
      segs = f.segments.map((x) => ({ n: x.n, file: x.file, link: x.link, st: statOrNull(x.file) }));
      problem = f.missing ?? f.mismatch;
    }
    let base = 0;
    for (const x of segs) {
      x.base = base; x.size = x.st ? Number(x.st.size) : 0; base += x.size;
      if (!x.st && !problem) problem = { name: x.link.name, n: x.n, namedBy: x.link.seq }; // deleted after it was found
    }
    const files = [...segs.map((x) => ({ file: x.file, base: x.base, size: x.size, fd: null })), { file: logFile, base, size: Number(st.size), fd }];
    const fdOf = (f) => { if (f.fd == null) { f.fd = fs.openSync(f.file, 'r'); fds.push(f.fd); } return f.fd; };
    // bytes [pos, pos + len) of the logical ledger (fewer at its end)
    const readLogical = (pos, len) => {
      const parts = [];
      for (const f of files) {
        if (len <= 0) break;
        if (pos >= f.base + f.size) continue;
        const from = Math.max(0, pos - f.base), n = Math.min(f.size - from, len);
        const b = readAt(fdOf(f), from, n);
        parts.push(b);
        pos += b.length; len -= b.length;
        if (b.length < n) break; // a file shorter than its stat: stop there
      }
      return parts.length === 1 ? parts[0] : Buffer.concat(parts);
    };
    // the same into `target` (from its start): the bytes read
    const readInto = (target, pos, len) => {
      let got = 0;
      for (const f of files) {
        if (len - got <= 0) break;
        if (pos + got >= f.base + f.size) continue;
        const from = Math.max(0, pos + got - f.base), n = Math.min(f.size - from, len - got);
        let k = 0;
        while (k < n) { const r = fs.readSync(fdOf(f), target, got + k, n - k, from + k); if (!r) break; k += r; }
        got += k;
        if (k < n) break;
      }
      return got;
    };
    let closed = false;
    return { st, segs, base, size: base + Number(st.size), problem, readAt: readLogical, readInto, close: () => { if (closed) return; closed = true; for (const x of [fd, ...fds]) { try { fs.closeSync(x); } catch { /* closed */ } } } };
  } catch (e) {
    for (const x of [fd, ...fds]) { try { fs.closeSync(x); } catch { /* closed */ } }
    if (strict) throw e;
    return null;
  }
}
// Why the bytes already ingested may no longer be the bytes on disk, or null. Every call compares the last bytes ingested
// (the head record): TAIL_SETTLED of them when nothing changed, TAIL_BYTES after a change or within SETTLE_MS of one. On
// Windows the file's owner can set every NTFS time back, ChangeTime included (red team AB-1), so file times alone never
// vouch for the bytes. A sealed segment must be exactly the one ingested (same file, size and times); 'rotated' is the
// active file replaced by a rotation (continueRotation decides whether it is one).
function rewriteReason(c, L) {
  const s = c.seen, st = L.st;
  if (!s) return 'unknown';
  for (let i = 0; i < c.segs.length; i++) {
    const a = L.segs[i]?.st, b = c.segs[i].id; // both null: still missing (already a break in the chain), not a new change
    if (!L.segs[i] || L.segs[i].n !== c.segs[i].n || ((a || b) && !sameIdentity(a, b))) return 'a sealed segment changed';
  }
  if (!sameFile(st, s)) return L.segs.length === c.segs.length + 1 ? 'rotated' : 'replaced';
  if (L.segs.length !== c.segs.length) return 'replaced';
  if (L.size < c.size + c.pend) return 'truncated';
  const timesChanged = st.mtimeNs !== s.mtimeNs || st.ctimeNs !== s.ctimeNs;
  if (st.size === s.size && timesChanged) return 'rewritten in place';
  const n = st.size !== s.size || timesChanged || c.unsettled ? c.tail.length : Math.min(c.tail.length, TAIL_SETTLED);
  if (!L.readAt(c.size - n, n).equals(c.tail.subarray(c.tail.length - n))) return 'earlier bytes rewritten';
  return null;
}
// A rotation seen by a process that had ingested the active file (this one or another, ledgersegments.js): the newest
// segment must be a byte copy of exactly what this cache ingested from the active file (its size, and the SHA-256 of the
// active file's ingested bytes), with nothing half-read. Then the logical ledger is the same bytes plus whatever the new
// active file holds, and ingesting continues from where it was (no re-read of the history). Otherwise the cache starts
// over (re-read and re-verified from the first byte), as for any rewrite.
// The SHA-256 of what the cache ingested from the active file: the active digest while one is kept, else (no segments,
// so the active file is the whole ledger) the running digest of every ingested byte; null if neither applies.
function activeDigest(c) {
  if (c.adigest) return c.adigest.copy().digest('hex');
  return c.base === 0 ? c.digest.copy().digest('hex') : null;
}
function continueRotation(c, L) {
  const seg = L.segs.at(-1);
  if (c.pend || c.overlong || !seg?.st || seg.size !== c.size - c.base || L.base !== c.size) return false;
  const h = createHash('sha256');
  let fd;
  try {
    fd = fs.openSync(seg.file, 'r');
    const buf = Buffer.alloc(Math.min(REVERIFY_CHUNK, Math.max(1, seg.size)));
    for (let pos = 0; pos < seg.size;) { const n = fs.readSync(fd, buf, 0, Math.min(buf.length, seg.size - pos), pos); if (!n) return false; h.update(buf.subarray(0, n)); pos += n; }
  } catch { return false; } finally { if (fd != null) fs.closeSync(fd); }
  const want = activeDigest(c);
  if (!want || h.digest('hex') !== want) return false;
  c.segs = L.segs.map((x) => ({ n: x.n, file: x.file, link: x.link, id: identityOf(x.st) }));
  c.base = c.size;
  c.adigest = createHash('sha256');
  return true;
}
// Fresh ingests read at most this many bytes at once (a large ledger is never held in memory whole while it is verified)
const INGEST_CHUNK = 16 << 20;
// The complete lines buf[0, end) at the cache's end, line by line, each decoded on its own with its byte offsets
// (pushVerified); a line feed byte never occurs inside a UTF-8 sequence, so these are the lines a decode of the whole
// chunk split at '\n' gives. `parts`: what the parallel verifier found for ranges of buf (ledgerverify.js), or none.
function ingestChunk(c, buf, end, parts = null) {
  const chunk = buf.subarray(0, end);
  let pi = 0, k = 0; // the range of `parts` the line is in, and the line's index in it
  for (let p = 0; p < end;) {
    const q = chunk.indexOf(0x0a, p);
    const s = chunk.toString('utf8', p, q);
    if (parts) while (pi < parts.length && p >= parts[pi].to) { pi++; k = 0; }
    if (s.trim()) {
      const r = parts?.[pi];
      ingest(c, s, c.size + p, c.size + q + 1, Boolean(r?.ok && p >= r.from && k < r.lines && k !== r.firstBad && (r.firstBad < 0 || k < r.firstBad)));
      k++;
    }
    p = q + 1;
  }
  c.digest.update(chunk);
  if (c.adigest && c.size + end > c.base) c.adigest.update(chunk.subarray(Math.max(0, c.base - c.size)));
  c.size += end;
  c.tail = Buffer.from(chunk.length >= TAIL_BYTES ? chunk.subarray(chunk.length - TAIL_BYTES) : Buffer.concat([c.tail, chunk]).subarray(-TAIL_BYTES));
}
// A large read from the cache's end (a fresh start on a big ledger): windows of the ledger are copied into shared memory,
// worker threads check each line's hash and canonical form (ledgerverify.js) while the main thread ingests the window
// before, in order. Stops before a window with no line break (the caller's loop handles a long or unended last line).
// Without workers (LEEWAY_LEDGER_VERIFY_THREADS=0, a single CPU, workers that do not start) it does nothing.
let verifierOff = false;
function parallelIngest(c, L, size) {
  if (verifierOff) return;
  const V = createVerifier();
  if (!V) { verifierOff = true; return; }
  try {
    const load = (s, from) => {
      const want = Math.min(V.window, size - from);
      if (want <= 0) return null;
      const got = L.readInto(V.view(s), from, want);
      const end = V.view(s).subarray(0, got).lastIndexOf(0x0a) + 1;
      if (!end) return null;
      return { s, from, end, parts: V.dispatch(s, end) };
    };
    let cur = load(0, c.size);
    while (cur && c.size === cur.from) {
      const next = V.usable ? load(1 - cur.s, cur.from + cur.end) : null; // checked by the workers while this one is ingested
      const parts = V.collect(cur.s, cur.parts);
      ingestChunk(c, V.view(cur.s), cur.end, parts);
      if (!V.usable) { if (next) V.collect(next.s, next.parts, 1); break; }
      cur = next;
    }
  } finally { V.close(); }
}
// A large read from the cache's end, through one reusable buffer (a buffer per chunk is external memory the GC has to
// account for: on a 1M-entry ledger the start cost much more CPU in collections): the complete lines, chunk by chunk,
// the part of a line at a chunk's end moved to the buffer's start. Leaves the last partial line, and anything without a
// line break in a whole chunk (longer than any line Leeway writes), to the byte-exact loop in sync().
function bulkIngest(c, L, size) {
  const buf = Buffer.allocUnsafe(INGEST_CHUNK);
  let carry = 0;
  while (c.size + carry < size) {
    const n = L.readInto(buf.subarray(carry), c.size + carry, Math.min(buf.length - carry, size - c.size - carry));
    if (!n) break;
    const avail = carry + n, end = buf.subarray(0, avail).lastIndexOf(0x0a) + 1;
    if (!end) break;
    ingestChunk(c, buf, end);
    carry = avail - end;
    if (carry) buf.copyWithin(0, end, avail);
  }
}
function sync() {
  const L = openLedger(cache);
  if (!L) return (cache = emptyCache());
  try {
    // the breaker turned on after this cache was read (the owner state in force keeps it on: breaker.js applyBreakerState):
    // read the ledger again, so its windows hold the evidence written before (nothing is folded while it is off)
    if (cache && breakerConfig.enabled && !cache.brkOn) cache = null;
    if (cache && cache.invalid) cache = null;
    else if (cache && cache.size + cache.pend) {
      const why = rewriteReason(cache, L);
      if (why && !(why === 'rotated' && continueRotation(cache, L))) cache = null;
    }
    const fresh = !cache;
    if (fresh) {
      cache = emptyCache();
      cache.segs = L.segs.map((x) => ({ n: x.n, file: x.file, link: x.link, id: x.st ? identityOf(x.st) : null }));
      cache.base = L.base;
      // the SHA-256 of what was ingested from the active file (a rotation checks its copy with it): only while segments
      // exist or this process rotates (otherwise a rotation seen later is checked against the running digest instead)
      cache.adigest = L.segs.length || ROTATE_BYTES ? createHash('sha256') : null;
      cache.segProblem = L.problem; // kept: later reads reuse this segment list and must report the same problem
      cache.mk.since = readEra(firstHashOf(L)); // the marker's era as recorded outside the ledger (LEDGER_MARK, lwSince)
      if (L.problem) brokenAt(cache, 1, segmentProblem(L.problem));
    }
    const size = L.size;
    if (size - cache.size >= PARALLEL_MIN_BYTES && !cache.pend && !cache.overlong) parallelIngest(cache, L, size);
    if (size - cache.size > INGEST_CHUNK && !cache.pend && !cache.overlong) bulkIngest(cache, L, size);
    for (;;) {
      const scanned = cache.size + cache.pend;
      if (size <= scanned) break;
      // only the bytes not scanned yet (red team AB-4): an unterminated tail is never re-read whole on every call
      const more = L.readAt(scanned, Math.min(size - scanned, INGEST_CHUNK));
      if (!more.length) break;
      if (more.indexOf(0x0a) < 0) {
        cache.pend += more.length; // a half-written line waits
        if (cache.pend > MAX_LINE && !cache.overlong) { cache.overlong = true; brokenAt(cache, cache.lines + 1, UNENDED); }
        continue;
      }
      if (cache.overlong) {
        cache.invalid = true; // the overlong line ended: start over (the full read marks it broken)
        L.close();
        return sync();
      }
      const buf = cache.pend ? L.readAt(cache.size, cache.pend + more.length) : more;
      const end = buf.lastIndexOf(0x0a) + 1; // complete lines only
      ingestChunk(cache, buf, end);
      cache.pend = buf.length - end;
      if (cache.pend > MAX_LINE) { cache.overlong = true; brokenAt(cache, cache.lines + 1, UNENDED); }
    }
    const st = L.st;
    cache.seen = identityOf(st);
    cache.mtimeMs = Number(st.mtimeMs);
    // the last change, by mtime or ctime: a clock behind the file's counts as recent
    const changed = Math.max(cache.mtimeMs, Number(st.ctimeMs));
    cache.unsettled = !(Date.now() + settleSkew - changed >= SETTLE_MS);
    if (cache.size) armReverify(cache.unsettled ? Math.min(changed, Date.now()) + SETTLE_MS : 0);

    // a re-read (the file was rewritten) that lost the highest entry seen so far, or changed it: went backwards
    if (fresh && mark && !rewoundHere && (cache.lines < mark.seq || cache.hashAtMark !== mark.hash)) {
      rewoundHere = `the ledger went backwards: entry ${mark.seq} (${String(mark.hash).slice(0, 12)}…) seen by this process is ${cache.lines < mark.seq ? `gone (${cache.lines} entries now)` : 'different now'}`;
    }
    if (cache.chainOk && cache.lines && (!mark || cache.lines >= mark.seq)) mark = { seq: cache.lines, hash: cache.prevHash };
    return cache;
  } finally { L.close(); }
}
function brokenAt(c, seq, error) { if (c.chainOk) c.bad = { seq, error }; c.chainOk = false; }

// Background re-hash of everything ingested (bytes [0, size)), compared with the running digest: async 1 MiB reads, so
// the event loop runs between chunks. Due once the file has settled after a change seen within one clock tick (an
// in-place edit then keeps every file time), at most every REVERIFY_GAP_MS while writes continue, and every
// REVERIFY_EVERY_MS. A mismatch invalidates the cache: the next sync() re-reads and re-verifies the file and checks the
// entry this process saw last (rewind), as for an edit seen on the request path. Timers are unref()ed.
const rv = { timer: null, timerAt: 0, running: null, lastStart: -Infinity, due: 0, periodic: null, listeners: new Set(), failed: null, retry: null };
function armReverify(due) {
  if (!rv.periodic) { rv.periodic = setInterval(() => { reverifyLedger().catch(() => {}); }, REVERIFY_EVERY_MS); rv.periodic.unref?.(); }
  if (due > rv.due) rv.due = due;
  if (!rv.due || rv.running) return;
  const at = Math.max(rv.due + 50, rv.lastStart + REVERIFY_GAP_MS);
  if (rv.timer && rv.timerAt <= at) return;
  if (rv.timer) clearTimeout(rv.timer);
  rv.timerAt = at;
  rv.timer = setTimeout(() => { rv.timer = null; reverifyLedger().catch(() => {}); }, Math.min(Math.max(0, at - Date.now()), REVERIFY_EVERY_MS));
  rv.timer.unref?.();
}
/**
 * Tests only: take the file's current identity as the one last seen, as if an edit made since had kept every file time
 * (an edit within one clock tick of the last change). `settled`: also as if that change were older than SETTLE_MS.
 */
export function _assumeSameTickForTest({ settled = true } = {}) {
  if (!cache) readLog(); // no sync() otherwise: the edit must not be seen first
  cache.seen = identityOf(fs.statSync(logFile, { bigint: true }));
  cache.unsettled = !settled;
}
// Tests only: file times read as this much older when deciding whether the last change has settled (a file whose times
// were all put back, red team AB-1)
let settleSkew = 0;
export function _settleClockForTest(ms = 0) { settleSkew = ms; }
/**
 * Tests only (test/ledger-scale.js): a SHA-256 over everything the ledger cache derived from the ledger (every field
 * but the file's identity and times, the running digests and closures), to compare caches built different ways (with
 * and without the parallel verifier, fresh and continued after a rotation).
 */
export function _cacheSummaryForTest({ raw = false } = {}) {
  const c = readLog();
  const skip = new Set(['gen', 'seen', 'mtimeMs', 'unsettled', 'digest', 'adigest', 'segs', 'base', 'tail', 'known']);
  const SLOT_KEYS = ['list', 'pmax', 'sum', 'byCp', 'mono'];
  const ser = (v) => {
    if (v instanceof Map) return { map: [...v].map(([k, x]) => [ser(k), ser(x)]) };
    if (v instanceof Set) return { set: [...v].map(ser) };
    if (Buffer.isBuffer(v)) return { buf: v.toString('hex') };
    if (ArrayBuffer.isView(v)) return { view: Array.from(v) };
    if (typeof v === 'function') return '[fn]';
    if (Array.isArray(v)) return v.map(ser);
    // a day slot (newDaySlot): what the ledger put in it; the rest are memos built on first use (microPrefix and the like)
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).filter((k) => !('pmax' in v) || SLOT_KEYS.includes(k)).sort().map((k) => [k, ser(v[k])]));
    return v;
  };
  const out = {};
  for (const k of Object.keys(c).sort()) {
    if (skip.has(k)) continue;
    if (k === 'vHash') out[k] = c.vHash.subarray(0, c.vN * 32).toString('hex');
    else if (k === 'vOff') out[k] = Array.from(c.vOff.subarray(0, c.vN));
    else out[k] = ser(c[k]);
  }
  return raw ? out : createHash('sha256').update(JSON.stringify(out)).digest('hex');
}
/** Calls `fn()` when the background re-hash found ingested bytes changed (radar.js: alert without waiting a minute). */
export function onLedgerReverifyFailed(fn) { rv.listeners.add(fn); return () => rv.listeners.delete(fn); }
/**
 * Re-hashes every byte the cache ingested and compares it with the running digest (the background check; exported
 * for tests and the bench). Resolves to { ok, bytes } or { skipped }; on a mismatch the cache is re-read at once.
 */
export function reverifyLedger() {
  if (rv.running) return rv.running;
  rv.running = (async () => {
    const c = cache;
    const started = Date.now();
    rv.lastStart = started;
    if (!c || !c.size || c.invalid) return { skipped: 'nothing ingested' };
    const len = c.size, want = c.digest.copy().digest('hex'), id = c.seen, segs = c.segs.slice(), base = c.base;
    const h = createHash('sha256');
    let pos = 0, fh;
    const sfh = []; // the sealed segments' handles (ledgersegments.js), opened before anything is read
    // a read that fails for any other reason than a missing or replaced file (a byte-range lock held by another process,
    // an I/O error) is a failed check (red team AB-5): reported to the listeners (radar), counted against the ledger
    // (ledgerDistrust, ledgerLive) and retried soon, until a re-hash completes
    const failed = (e) => {
      rv.failed = { at: new Date(started).toISOString(), error: String(e?.code ?? e?.message ?? e) };
      for (const fn of rv.listeners) { try { fn(); } catch { /* never breaks the check */ } }
      if (!rv.retry) { rv.retry = setTimeout(() => { rv.retry = null; reverifyLedger().catch(() => {}); }, REVERIFY_RETRY_MS); rv.retry.unref?.(); }
      return { ok: false, unreadable: true, error: rv.failed.error };
    };
    try { fh = await fs.promises.open(logFile, 'r'); } catch (e) { return e?.code === 'ENOENT' ? { skipped: 'no ledger file' } : failed(e); }
    try {
      const st = await fh.stat({ bigint: true });
      if (!id || st.ino !== id.ino || st.dev !== id.dev) return { skipped: 'file replaced' }; // sync() sees that itself
      // the bytes [0, len): every sealed segment (a segment replaced or deleted is seen by sync() itself, by its identity),
      // then the active file from its start (logical offset `base`)
      for (const x of segs) {
        let f;
        try { f = await fs.promises.open(x.file, 'r'); } catch (e) { if (e?.code === 'ENOENT') return { skipped: 'segment missing' }; throw e; }
        sfh.push(f);
        if (!x.id || !sameFile(await f.stat({ bigint: true }), x.id)) return { skipped: 'segment replaced' };
      }
      const buf = Buffer.alloc(Math.min(REVERIFY_CHUNK, Math.max(1, len)));
      const parts = [...segs.map((x, i) => ({ f: sfh[i], from: 0, to: Number(x.id.size) })), { f: fh, from: 0, to: Math.max(0, len - base) }];
      for (const part of parts) {
        for (let p = part.from; p < part.to && pos < len;) {
          const { bytesRead } = await part.f.read(buf, 0, Math.min(buf.length, part.to - p, len - pos), p);
          if (!bytesRead) break;
          h.update(buf.subarray(0, bytesRead));
          pos += bytesRead; p += bytesRead;
        }
      }
    } catch (e) { return failed(e); } finally { await fh.close().catch(() => {}); for (const f of sfh) await f.close().catch(() => {}); }
    rv.failed = null;
    const ok = pos === len && h.digest('hex') === want;
    if (!ok && cache === c) {
      c.invalid = true;
      try { sync(); } catch { /* the next call re-reads */ }
      for (const fn of rv.listeners) { try { fn(); } catch { /* never breaks the check */ } }
    }
    return { ok, bytes: len };
  })();
  return rv.running.finally(() => {
    const started = rv.lastStart;
    rv.running = null;
    if (rv.due && rv.due + 50 <= started) rv.due = 0; // this pass started after the last unsettled change had settled
    if (rv.due) armReverify(0);
  });
}

// The ledger marker (1.12, red team N4 round 2, V1). Every entry this version writes carries `lw: 1`, right after its seq
// (team entries excepted, NO_CUTOVER_FIELD: team.js and teamlog.js check their shape). No earlier version writes the field,
// and none takes a top-level field from what an agent sends (entries are built field by field: cleanMeta, recordEvent), so
// a decision entry without it after the ledger's first marked entry was written by an older version (1.11 or earlier), or
// by hand. That is how a start sees an older version that decided spends while LEEWAY_ALLOWLIST_PARTIES was on even when
// the older start recorded nothing in the owner state (ownerstate.js olderAckView), and how the owner names what was
// reviewed (`owner-state acknowledge-older`). The field is hashed with the entry like any other, so older versions verify
// and read a marked ledger as before.
// The marker is not a secret: anything running as this OS user can append a marked line, with a valid chain hash. That adds
// lines; it never marks or removes a line already written. An older version's unmarked line can only be marked or removed
// by rewriting the ledger from it on, which the head marker, the copies outside the state folder and the Telegram pin see
// (ledgerRewind), unless the agent rewrites the copies too and no Telegram pin names a later entry (docs/AGENT_PROOF.md).
export const LEDGER_MARK = 'lw';
// What an older version records when it decides a spend: a spend (allowed), a denial, an approval asked or used, a hold, a
// Safe proposal, a paid MCP or x402 refusal. Owner actions, registry and owner-state events are not decisions.
const DECISION_KINDS = new Set(['mandate_used', 'policy_denied', 'approval_requested', 'approval_used', 'reservation_opened', 'safe_proposed', 'x402_mcp_refused', 'x402_unsupported']);
/** Whether ledger entry `e` records a spend decision (LEDGER_MARK). */
export const isDecisionEntry = (e) => Boolean(e) && typeof e === 'object' && ((e.kind == null && typeof e.valueUsd === 'number') || DECISION_KINDS.has(e.kind));
const MARK_RUNS_MAX = 256; // runs kept per ledger; past it the last one grows (it then spans marked entries too)
const isoOrNull = (t) => (typeof t === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(t) ? t : null);
// The era also lives outside the ledger (review V1 F3): `lwSince`, the seq of the last entry before it, in ledger.head.json
// and in the copies outside the state folder (anchorstore.js), written by the first start of this version that records
// anything (ensureLedgerMarker). An unmarked decision entry after it counts even when no marked entry follows yet, so a
// line left unended at that start, cut off later, does not keep the era from starting. The lowest value found counts (a
// lower one only makes more entries warn). Older versions rewrite ledger.head.json without it, and their owner-state reset
// rewrites the copies without it (review V1 F7): so it is also written once to files of its own that no older version
// writes, rewrites or deletes, ledger.era.json in the state folder and era-<id>.json next to each copy (anchorstore.js),
// and the reader takes the lowest value of all five. The copies' value and the era files are bound to their ledger by the
// hash of entry 1 (review V1 F8: a state folder deleted and started over leaves the files outside it behind); one written
// for another ledger, or for none, is not used (an older version's reset never rewrites entry 1).
const sinceOk = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : null);
const minOf = (...xs) => { const v = xs.map(sinceOk).filter((x) => x != null); return v.length ? Math.min(...v) : null; };
function readEra(entry1) {
  let a = null, h = null, s = null, x = null;
  try { h = readMark()?.lwSince; } catch { h = null; }
  if (typeof entry1 !== 'string') return sinceOk(h);
  s = readEraFile(entry1);
  if (HWM_ON) {
    try { a = minOf(...readAnchors(logFile).eras.filter((r) => r.entry1 === entry1).map((r) => r.lwSince)); } catch { a = null; }
    try { x = readEraCopies(logFile, entry1); } catch { x = null; }
  }
  return minOf(h, a, s, x);
}
// The hash of ledger entry 1, which binds the era records to this ledger (F8): from the verified chain, or (before the
// cache has read the ledger) the first line's own `hash` (a first line whose hash does not match it breaks the chain)
const entry1Of = (c) => (c.vN >= 1 ? verifiedHash(c, 0) : null);
function firstHashOf(L) {
  try {
    if (!L.size) return null;
    const b = L.readAt(0, Math.min(L.size, MAX_LINE + 2));
    const i = b.indexOf(0x0a);
    if (i < 0) return null;
    const e = JSON.parse(b.subarray(0, i).toString('utf8'));
    return e && e.seq === 1 && typeof e.hash === 'string' && /^[0-9a-f]{64}$/.test(e.hash) ? e.hash : null;
  } catch { return null; }
}
// One verified ledger entry, for the marker: the first marked entry (the era), the runs of decision entries without the
// marker after it or after the recorded era (each {from, to, n, spends, usd, firstAt, lastAt}; a marked entry ends a run,
// except a running server's older_seen_live record),
// and the owner-state resets. An owner_state_reset without the marker after the era start (an older version's `owner-state
// reset`, review V1 F7) is no reset here: it ends nothing and clears no run, and counts in a run like a decision entry
function noteMark(c, e, verified = true) {
  const m = c.mk;
  if (!Number.isSafeInteger(e.seq)) return;
  const reset = e.kind === 'owner_state_reset';
  const noteReset = () => { if (verified) { m.resets.push(e.seq); if (m.resets.length > 64) m.resets.shift(); } };
  if (e[LEDGER_MARK] === 1) {
    if (verified) {
      if (reset) noteReset();
      if (m.first == null) m.first = e.seq;
      // a running server's own record that it saw a range (older_seen_live) ends no run: an older version deciding at
      // agent pace next to an idle server stays one range, not one range per decision
      if (e.kind !== OLDER_LIVE_KIND) m.open = false;
      // a running server saw these ranges appear (olderwatch.js): the first verified entry naming each range's first seq
      if (e.kind === OLDER_LIVE_KIND && Array.isArray(e.runs)) for (const r of e.runs.slice(0, 32)) if (Number.isSafeInteger(r?.from) && !m.live.has(r.from)) { m.live.set(r.from, { seq: e.seq, at: isoOrNull(e.at) }); if (m.live.size > 256) m.live.delete(m.live.keys().next().value); }
    }
    return;
  }
  const inEra = m.first != null || (m.since != null && e.seq > m.since);
  if (reset && !inEra) { noteReset(); return; }
  if (!inEra || !(reset || isDecisionEntry(e))) return;
  let r = m.open || m.runs.length >= MARK_RUNS_MAX ? m.runs.at(-1) : null;
  if (!r) { r = { from: e.seq, to: e.seq, n: 0, spends: 0, usd: 0, firstAt: isoOrNull(e.at), lastAt: null }; m.runs.push(r); }
  r.to = e.seq; r.n++; r.lastAt = isoOrNull(e.at) ?? r.lastAt;
  if ((e.kind == null || e.kind === 'mandate_used') && typeof e.valueUsd === 'number' && Number.isFinite(e.valueUsd) && e.valueUsd >= 0) { r.spends++; r.usd = round(r.usd + e.valueUsd); }
  m.open = true;
  markTouched();
}
// Live detection (1.13, olderwatch.js): a decision entry without the marker was just counted in a run, on a read or an
// append of this process (sync). The listeners run once, after the current call (never under the ledger lock or inside
// sync); a full re-read (a rotation, a rewrite, a lower era) counts the same runs again, and the listener compares them
// with what it knew, so nothing it saw before is new. Nothing here changes a decision.
const markListeners = new Set();
let markQueued = false;
function markTouched() {
  if (!markListeners.size || markQueued) return;
  markQueued = true;
  const t = setImmediate(() => { markQueued = false; for (const fn of markListeners) { try { fn(); } catch { /* the listener's own problem */ } } });
  t.unref?.();
}
/** Calls `fn` (no arguments) after a read or append of this process counted an unmarked decision entry; returns the unsubscribe. */
export function onLedgerMarkChange(fn) { markListeners.add(fn); return () => markListeners.delete(fn); }
// The ledger entry a running server writes when it saw older-version ranges appear while it ran (olderwatch.js): for doctor
// ("seen live"), never a decision, never proof and never a mute (anything running as this OS user can append one)
export const OLDER_LIVE_KIND = 'older_seen_live';
/**
 * Records that this running server saw the ranges `runs` ([{from, to, n}]) appear: one `older_seen_live` entry naming the
 * ranges no verified entry named yet (another process of this version may have recorded them first). Returns the entry,
 * or null when every range was named already or the ledger cannot take an entry now (chain broken, went backwards).
 */
export function recordOlderSeenLive(runs, now = Date.now()) {
  const ok = (Array.isArray(runs) ? runs : []).filter((r) => r && Number.isSafeInteger(r.from) && Number.isSafeInteger(r.to) && Number.isSafeInteger(r.n) && r.from >= 1 && r.from <= r.to && r.n >= 1).slice(0, 32);
  if (!ok.length) return null;
  return withLock(() => {
    const c = sync();
    if (!c.chainOk || c.pend || rewindOf(c, readMark()).rewound) return null;
    const fresh = ok.filter((r) => !c.mk.live.has(r.from) && r.to <= (c.tip?.seq ?? 0));
    if (!fresh.length) return null;
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: OLDER_LIVE_KIND, runs: fresh.map((r) => ({ from: r.from, to: r.to, n: r.n })), pid: process.pid, note: 'a running leeway-mcp server saw these decision entries without the ledger marker appear while it ran' });
  });
}
/**
 * The ledger marker as the verified chain has it (LEDGER_MARK): {first: the seq of the first marked entry or null, runs:
 * [{from, to, n, spends, usd, firstAt, lastAt}] (decision entries without the marker after it, oldest first), resets:
 * [seq] (owner_state_reset entries, the last 64), live: [{from, seq, at}] (the ranges a running server recorded it saw
 * appear, older_seen_live, 1.13), chainOk}. Copies: nothing the caller does changes the cache.
 */
export function ledgerMarkState() {
  let c = sync();
  // another process recorded the era (or a lower one) since this cache was read: read the ledger again with it
  const s = readEra(entry1Of(c));
  if (s != null && (c.mk.since == null || s < c.mk.since)) { cache = null; c = sync(); if (c.mk.since == null || s < c.mk.since) c.mk.since = s; }
  return { first: c.mk.first, since: c.mk.since, runs: c.mk.runs.map((r) => ({ ...r })), resets: [...c.mk.resets], live: [...c.mk.live].map(([from, x]) => ({ from, ...x })), chainOk: c.chainOk };
}
// Records the marker's era (lwSince) in ledger.head.json and the copies outside the state folder, when they do not have
// it or have a later one, and in the era files (ledger.era.json, era-<id>.json) when they have none for this ledger yet
// (all but ledger.head.json bound to its entry 1); best effort (the other places, and the marked entries themselves, remain)
function recordEra(since, c) {
  if (sinceOk(since) == null) return;
  c.mk.since = minOf(c.mk.since, since);
  try { const m = readMark(); if (m && !(sinceOk(m.lwSince) != null && m.lwSince <= since)) writeMark({ ...m, lwSince: since }, m); } catch { /* best effort */ }
  // the records outside ledger.head.json are bound to this ledger's entry 1 (F8): none before there is a verified one
  const entry1 = entry1Of(c);
  if (entry1 == null) return;
  const low = c.mk.since ?? since; // the lowest era known (another record may hold a lower one than this start's)
  writeEraFile(low, entry1);
  if (HWM_ON) { try { writeEraCopies(logFile, low, entry1); } catch { /* best effort */ } try { writeEraFiles(logFile, low, entry1); } catch { /* best effort */ } }
}
/**
 * A start of this version on a ledger with entries and no marked entry yet (an upgrade: the start may write nothing else)
 * appends `ledger_marked`, so that the marker's era begins before anything an older version decides next. Not on a ledger
 * whose chain fails, that went backwards or ends in an unterminated line (left as it is: the next entry written carries
 * the marker anyway); the era is recorded outside the ledger in every case (recordEra). Returns {seq (null: no marked
 * entry yet), written, since}.
 */
export function ensureLedgerMarker(now = Date.now()) {
  return withLock(() => {
    const c = sync();
    // the era, recorded outside the ledger too (review V1 F3): the last entry before the first marked one, else the
    // ledger's tip now, so whatever is written next counts. Also when no marker entry can be written below (an unended
    // last line: a crash, another process mid-line, or something else; left as it is, as 1.11 leaves it): cutting that
    // line off later does not move the era (the reader takes the lowest lwSince), and the next start or the next entry
    // written carries the marker
    recordEra(c.mk.first != null ? c.mk.first - 1 : (c.tip?.seq ?? 0), c);
    if (c.mk.first != null) return { seq: c.mk.first, written: false, since: c.mk.since };
    if (!c.lines || !c.chainOk || c.pend || c.vN !== c.lines || rewindOf(c, readMark()).rewound) return { seq: null, written: false, since: c.mk.since };
    const at = new Date(now).toISOString();
    const e = appendEntry({ at, day: dayOf(at), kind: 'ledger_marked', note: 'from here on, every entry leeway-mcp 1.12 or later writes carries lw: 1; a decision entry without it was written by an older version, or by hand' });
    return { seq: e.seq, written: true, since: c.mk.since };
  });
}

// Never a line longer than MAX_LINE (red team AE): an entry whose JSON would be longer is cut down before it is hashed,
// the same way every time. The largest field (ties: by name) is shortened first (strings to ENTRY_CLIP_TEXT characters,
// arrays and objects to their first ENTRY_CLIP_ITEMS items, nesting to ENTRY_CLIP_DEPTH), and removed when that does not
// make it smaller; repeated until the line fits. The fields cut are listed in `truncated`. The fields that decide what a
// spend counts against and who it was for (ENTRY_KEEP: seq, at, day, kind, valueUsd, prev, counterparty, agentId, grant, session,
// mandate, approval, approvedBy, journaled and rules) are never cut: when the line cannot fit without cutting one, the
// entry is refused (nothing is written) instead. Callers bound what outside parties control at the source; this is the
// backstop.
const ENTRY_KEEP = new Set(['seq', LEDGER_MARK, 'at', 'day', 'kind', 'valueUsd', 'prev', 'counterparty', 'grant', 'session', 'mandate', 'mandateDigest', 'allowanceUsd', 'approval', 'approvedBy', 'journaled', 'rules', 'agentId', 'reservation', 'reservationFinal', 'usd', 'until', 'trade']);
const ENTRY_CLIP_TEXT = 256, ENTRY_CLIP_ITEMS = 16, ENTRY_CLIP_DEPTH = 4;
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v) ?? '');
function clipValue(v, depth = 0) {
  if (typeof v === 'string') return v.length > ENTRY_CLIP_TEXT ? `${v.slice(0, ENTRY_CLIP_TEXT)}…` : v;
  if (!v || typeof v !== 'object') return v;
  if (depth >= ENTRY_CLIP_DEPTH) return null;
  if (Array.isArray(v)) return v.slice(0, ENTRY_CLIP_ITEMS).map((x) => clipValue(x, depth + 1));
  return Object.fromEntries(Object.keys(v).slice(0, ENTRY_CLIP_ITEMS).map((k) => [k.slice(0, ENTRY_CLIP_TEXT), clipValue(v[k], depth + 1)]));
}
// The cutting loop (fitEntry, and boundJournalSpec for a pending-spend journal line): shortens or removes the largest field
// not in `keep` of `e` (in place) until fits(e, cut) holds. The names cut, or null when only kept fields are left.
function cutToFit(e, keep, fits, size = jsonBytes) {
  const cut = [];
  for (;;) {
    if (fits(e, cut)) return cut;
    const k = Object.keys(e).filter((x) => !keep.has(x)).map((x) => [x, size(e[x])]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
    if (k == null) return null;
    const small = clipValue(e[k]);
    if (size(small) < size(e[k])) e[k] = small; else delete e[k];
    if (!cut.includes(k)) cut.push(k);
  }
}
function fitEntry(entry) {
  const line = (e) => jsonBytes({ ...e, hash: GENESIS });
  if (line(entry) <= MAX_LINE) return entry;
  const { prev, ...e } = entry;
  const cut = cutToFit(e, ENTRY_KEEP, (x, c) => line({ ...x, truncated: [...c].sort(), prev }) <= MAX_LINE);
  if (!cut) throw new Error(`a ledger entry cannot be made to fit one line (${MAX_LINE} bytes) without cutting a field that decides what it counts against (${[...ENTRY_KEEP].filter((k) => k in e).join(', ')}): it was refused and nothing was written`);
  return { ...e, truncated: [...cut].sort(), prev };
}

// The roster cut-over (1.5.3, review r8): the first entry this version writes to a ledger carries `rosterCutover: true`
// (a team entry gets a `roster_cutover` entry before it instead, and so does a ledger with entries at the first server start
// of 1.5.3: ensureRosterCutover), so that roster entries in the format of 1.5.2 and earlier
// (which name no ledger entry and could be copied in from another ledger of the same owner) count only before it
// (teamlog.js walkTeamEntries). Not on a ledger whose chain fails, that went backwards or ends in an unterminated line:
// the next write that can carries it.
function cutoverDue(c = sync()) {
  if (c.cutover || !c.chainOk || c.pend || c.vN !== c.lines) return false;
  return !rewindOf(c, readMark()).rewound; // never ledgerRewind() here (see appendEntry)
}
const cutoverBody = (c, at) => ({ at, day: dayOf(at), kind: CUTOVER_KIND, ledgerTip: c.lines ? { seq: c.tip.seq, hash: c.tip.hash } : null, note: 'from here on, roster entries in the format of leeway-mcp 1.5.2 or earlier do not count' });
// Appends one entry as a single line, chained to the last one. Callers hold the lock.
function appendEntry(body) {
  if (body?.kind !== CUTOVER_KIND && cutoverDue()) {
    if (!NO_CUTOVER_FIELD.has(body?.kind)) body = { ...body, rosterCutover: true };
    else appendEntry(cutoverBody(sync(), typeof body?.at === 'string' ? body.at : new Date().toISOString()));
  }
  const c = sync();
  const last = c.lines ? c.tip : null; // the last line's seq and hash (a bad last line: see tipAfter)
  // while the ledger has gone backwards the head marker stays where it is: entries written meanwhile (denials, for one)
  // must not carry it past the lost head, or a restart would no longer see the rewind (1.0.3 recheck). The owner's
  // acknowledgement is the one append that moves it on (acknowledgeRewind resets it). Fast path: marker at the head.
  const m0 = readMark();
  const wasRewound = body.kind !== 'rewind_acknowledged'
    && !(!rewoundHere && m0 && m0.seq > 0 && m0.seq === c.lines && m0.hash === last?.hash)
    && rewindOf(c, m0).rewound; // under the ledger lock with `c` just synced: no writer between a line and its marker, and
    // never ledgerRewind() here (its readLog() may import legacy entries, which appends: recursion under the reentrant lock)
  // the ledger marker (LEDGER_MARK, 1.12): on every entry but the team entries, right after the seq
  const entry = fitEntry({ seq: (last?.seq ?? 0) + 1, ...(!NO_CUTOVER_FIELD.has(body?.kind) && { [LEDGER_MARK]: 1 }), ...body, prev: last?.hash ?? GENESIS });
  entry.hash = hashOf(entry);
  // an unterminated line at the end (a crashed writer, or someone else): end it first, so it stays a line of its own and
  // never swallows this entry (red team AB-4); the chain then fails at that line, and this spend still counts
  fs.appendFileSync(logFile, (c.pend ? '\n' : '') + JSON.stringify(entry) + '\n');
  // head marker for other processes (doctor): only ever moves forward, so a later rebuild cannot hide
  const m = m0; // read above under the same lock: nobody moved it since
  if (!wasRewound && !(m?.seq >= entry.seq)) {
    // best effort: a marker that could not be written lags behind until the next append writes it; say so once per
    // process (rewind detection only covers entries up to the marker meanwhile; doctor shows the lag; review 1.5.0 P3-10)
    try { writeMark({ seq: entry.seq, hash: entry.hash, at: entry.at }, m); } catch (e) {
      if (!markWarned) { markWarned = true; console.error(`[leeway-mcp] warning: ${headFile} could not be written (${e.code ?? e.message}); the head marker lags behind the ledger until a later write succeeds`); }
    }
    if (HWM_ON) writeHwm(logFile, { seq: entry.seq, hash: entry.hash, at: entry.at });
  }
  const after = sync();
  scheduleRotation(after);
  // a spend this process wrote counts in the day's high-water mark at once (red team AB-2, stateSeen)
  if (typeof entry.valueUsd === 'number' && !badAmount(entry)) { const t = Date.parse(entry.at); if (Number.isFinite(t)) for (const a of new Set([undefined, entry.agentId ?? null])) stateSeen(after, t, [], a); }
  for (const fn of appendListeners) { try { fn(entry); } catch { /* a listener never breaks a write */ } }
  otelNoteLedger(entry); // OpenTelemetry (otel.js, opt-in): returns at once when the export is off, never throws
  breakerAfter(after, entry);
  return entry;
}
const headFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.head.json');
// ledger.era.json (review V1 F7): the marker's era (lwSince) in a file of its own, which no older version writes, rewrites
// or deletes. Bound to the ledger by the hash of its entry 1 (F8). Written once (a file that holds a well-formed value for
// this ledger is never changed), only into a state folder that exists
const eraFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.era.json');
function readEraFile(entry1) {
  try { const j = JSON.parse(fs.readFileSync(eraFile, 'utf8')); return typeof entry1 === 'string' && j?.entry1 === entry1 ? sinceOk(j.lwSince) : null; } catch { return null; }
}
function writeEraFile(since, entry1) {
  if (sinceOk(since) == null || typeof entry1 !== 'string' || readEraFile(entry1) != null) return;
  const tmp = `${eraFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, lwSince: since, entry1, at: new Date().toISOString() }));
    renameRetry(tmp, eraFile);
  } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } }
}
// ledger.head.json is replaced in one step (a temp file renamed over it): a reader never sees it missing or half written
let markWarned = false;
// a rename that Windows refuses for a moment (a reader holds the marker open): retried, as approvals.js does. The set was
// lost when the lock code moved to lockfile.js, so such a rename threw a ReferenceError (hands-on review 1.5.0)
const MARK_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);
function writeMark(m0, prev = undefined) {
  // the marker's era (lwSince, LEDGER_MARK) is kept on every rewrite: the lowest of the new value, the old file's, and this
  // process's cache (an older version rewrites the file without it)
  let keep = null;
  try { keep = minOf(m0.lwSince, (prev === undefined ? readMark() : prev)?.lwSince, cache?.mk?.since); } catch { keep = null; }
  const m = keep == null ? m0 : { ...m0, lwSince: keep };
  const tmp = `${headFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(m));
  try { renameRetry(tmp, headFile); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } throw e; }
}
// renameSync, retried while Windows refuses it for a moment (MARK_RETRY: a reader holding the target open). The head
// marker and the claims file use the defaults; a rotation (rotateLedger, joinLedger) waits longer, since a scanner may
// hold a whole segment or the active file open
function renameRetry(from, to, tries = 50, waitMs = 5) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (!MARK_RETRY.has(e.code) || i >= tries) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs); // Windows: a reader or a scanner holding it a moment
    }
  }
}
/* ---------------- ledger rotation (opt-in; ledgersegments.js, docs/LEDGER-SCALE.md) ---------------- */
// (LEEWAY_LEDGER_ROTATE_MB: ROTATE_BYTES, next to the ledger paths)
/** The rotation threshold in bytes (0: off). */
export const ledgerRotateBytes = () => ROTATE_BYTES;
const ROTATE_RENAME_TRIES = 100, ROTATE_RENAME_WAIT_MS = 10; // renameRetry for the segment, the active file swap and join
// index of the first verified entry at or after logical byte `off` (the first entry of the active file)
function firstEntryAt(c, off) {
  let a = 0, b = c.vN;
  while (a < b) { const m = (a + b) >> 1; if (c.vOff[m] < off) a = m + 1; else b = m; }
  return a;
}
let rotateWarned = false, rotateScheduled = false;
/**
 * Seals the active ledger file into the next segment and starts a new active file with one `ledger_rotated` entry that
 * names it (ledgersegments.js): the chain goes on unchanged (that entry is chained to the last one like any append).
 * Under the ledger lock. Only a ledger whose chain verifies to its last line, that did not go backwards and ends in a
 * whole line is rotated; anything else throws and nothing is moved. Returns the entry, or null when the active file
 * holds no entry yet.
 * Crash safety: the segment is written to a temporary file, flushed and renamed into place first, and its bytes are
 * checked against what the cache verified; the active file is replaced in one rename after that. A crash before the
 * replace leaves a segment no entry names (not part of the ledger; the next rotation overwrites it) and the active file
 * as it was; a crash after it leaves the head marker one entry behind, as a crash after any append does.
 */
export function rotateLedger({ by = 'cli', now = Date.now(), swapTries = 300 } = {}) {
  return withLock(() => {
    let c = sync();
    if (c.lines && cutoverDue(c)) { appendEntry(cutoverBody(c, new Date(now).toISOString())); c = sync(); }
    if (!c.chainOk) throw new Error(`the ledger fails verification${c.bad ? ` at entry ${c.bad.seq} (${c.bad.error})` : ''}: it is not rotated (run \`leeway-mcp ledger verify\`)`);
    if (c.pend) throw new Error('the ledger ends in a line that is not complete (a writer was interrupted): it is not rotated until the next write ends that line');
    const rw = rewindOf(c, readMark());
    if (rw.rewound) throw new Error(`the ledger went backwards (${rw.detail}): it is not rotated`);
    const bytes = c.size - c.base;
    if (bytes <= 0 || !c.lines || c.vN !== c.lines) return null;
    const firstSeq = firstEntryAt(c, c.base) + 1, lastSeq = c.lines, lastHash = c.prevHash;
    // nothing since the last rotation: the active file holds only the entry that records it
    if (firstSeq > lastSeq || (c.base > 0 && firstSeq === lastSeq)) return null;
    const n = (c.segs.at(-1)?.n ?? 0) + 1, name = segmentName(logFile, n), file = segmentPath(logFile, n), tmp = `${file}.${process.pid}.tmp`;
    // a reader follows rotation entries up to segment MAX_SEGMENTS only (ledgersegments.js rotationLink): a rotation past it
    // would leave a ledger that no longer verifies from entry 1 (spending stopped for good). Refused, nothing moved
    if (n > MAX_SEGMENTS) throw new Error(`the ledger has reached the last segment number (${MAX_SEGMENTS}): it is not rotated again. Appends go on in ${path.basename(logFile)}; raise LEEWAY_LEDGER_ROTATE_MB or unset it to stop rotating`);
    fs.mkdirSync(segmentsDirOf(logFile), { recursive: true });
    // a byte copy of exactly what was ingested from the active file: it must hash to what the cache verified
    const h = createHash('sha256');
    const src = fs.openSync(logFile, 'r');
    try {
      if (!sameFile(fs.fstatSync(src, { bigint: true }), c.seen)) throw new Error('the active ledger file was replaced while it was rotated: nothing was rotated, try again');
      const out = fs.openSync(tmp, 'w');
      try {
        const buf = Buffer.alloc(Math.min(INGEST_CHUNK, bytes));
        for (let pos = 0; pos < bytes;) {
          const k = fs.readSync(src, buf, 0, Math.min(buf.length, bytes - pos), pos);
          if (!k) throw new Error('the active ledger file is shorter than what was verified: nothing was rotated');
          h.update(buf.subarray(0, k));
          for (let w = 0; w < k;) w += fs.writeSync(out, buf, w, k - w);
          pos += k;
        }
        fs.fsyncSync(out);
      } finally { fs.closeSync(out); }
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } throw e; } finally { fs.closeSync(src); }
    const sha256 = h.digest('hex');
    if (sha256 !== activeDigest(c)) { fs.rmSync(tmp, { force: true }); throw new Error('the active ledger file is not the one verified (its bytes changed): nothing was rotated'); }
    renameRetry(tmp, file, ROTATE_RENAME_TRIES, ROTATE_RENAME_WAIT_MS);
    const at = new Date(now).toISOString();
    const entry = { seq: lastSeq + 1, at, day: dayOf(at), kind: ROTATED_KIND, segment: { n, name, firstSeq, lastSeq, bytes, sha256, lastHash }, by: String(by).slice(0, 48), prev: lastHash };
    entry.hash = hashOf(entry);
    const next = `${logFile}.rotate.${process.pid}.tmp`;
    const fd = fs.openSync(next, 'w');
    try { fs.writeSync(fd, JSON.stringify(entry) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // Windows: a file another process (or a scanner) holds open cannot be replaced; then nothing is rotated: the new
    // active file and the sealed copy no entry names yet are removed, and the ledger is exactly as it was
    try { renameRetry(next, logFile, swapTries, ROTATE_RENAME_WAIT_MS); } catch (e) {
      for (const x of [next, file]) { try { fs.rmSync(x, { force: true }); } catch { /* none */ } }
      throw new Error(`the active ledger file could not be replaced (${e.code ?? e.message}; another program may hold it open): nothing was rotated`);
    }
    // the head marker and the copies outside the state folder move forward, as after an append (never while rewound:
    // refused above)
    const m = readMark();
    if (!(m?.seq >= entry.seq)) {
      try { writeMark({ seq: entry.seq, hash: entry.hash, at }); } catch (e) {
        if (!markWarned) { markWarned = true; console.error(`[leeway-mcp] warning: ${headFile} could not be written (${e.code ?? e.message}); the head marker lags behind the ledger until a later write succeeds`); }
      }
      if (HWM_ON) writeHwm(logFile, { seq: entry.seq, hash: entry.hash, at });
    }
    sync();
    for (const fn of appendListeners) { try { fn(entry); } catch { /* a listener never breaks a write */ } }
    otelNoteLedger(entry);
    return entry;
  });
}
/**
 * `leeway-mcp ledger join --out <file>`: the logical ledger (every sealed segment, then the active file) written as one
 * file, byte for byte: what a ledger that was never rotated holds. Its rotation entries stay in it as ordinary chained
 * entries. For going back to a version before rotation existed (docs/LEDGER-SCALE.md): stop the server, join, put the
 * file in place of ledger.jsonl and move ledger.segments away. Only a ledger that verifies and did not go backwards is
 * joined; the copy must hash to what was verified. Never touches the ledger itself. Returns { file, entries, bytes, segments }.
 */
export function joinLedger(out, { force = false } = {}) {
  return withLock(() => {
    const c = sync();
    if (!c.chainOk) throw new Error(`the ledger fails verification${c.bad ? ` at entry ${c.bad.seq} (${c.bad.error})` : ''}: it is not joined (run \`leeway-mcp ledger verify\`)`);
    const rw = rewindOf(c, readMark());
    if (rw.rewound) throw new Error(`the ledger went backwards (${rw.detail}): it is not joined`);
    const target = path.resolve(out);
    for (const f of [logFile, ...c.segs.map((x) => x.file)]) if (path.resolve(f) === target) throw new Error('--out is a file of the ledger itself: give another path');
    if (!force && fs.existsSync(target)) throw new Error(`${target} exists: give --force to replace it`);
    const bytes = c.size, tmp = `${target}.${process.pid}.tmp`, h = createHash('sha256');
    if (!bytes) throw new Error('the ledger is empty: nothing to join');
    const L = openLedger(c, { strict: true });
    if (!L) throw new Error(`${logFile} is missing: nothing to join`);
    try {
      if (L.problem) throw new Error(`${segmentProblem(L.problem)}: it is not joined`);
      const fd = fs.openSync(tmp, 'w');
      try {
        const buf = Buffer.allocUnsafe(Math.min(INGEST_CHUNK, bytes));
        for (let pos = 0; pos < bytes;) {
          const n = L.readInto(buf, pos, Math.min(buf.length, bytes - pos));
          if (!n) throw new Error('the ledger is shorter than what was verified: it is not joined');
          h.update(buf.subarray(0, n));
          for (let w = 0; w < n;) w += fs.writeSync(fd, buf, w, n - w);
          pos += n;
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } throw e; } finally { L.close(); }
    if (h.digest('hex') !== c.digest.copy().digest('hex')) { fs.rmSync(tmp, { force: true }); throw new Error('the ledger changed while it was joined (its bytes are not the ones verified): nothing was written'); }
    renameRetry(tmp, target, ROTATE_RENAME_TRIES, ROTATE_RENAME_WAIT_MS);
    return { file: target, entries: c.lines, bytes, segments: c.segs.length };
  });
}
// after an append that took the active file past LEEWAY_LEDGER_ROTATE_MB: a rotation soon, off the request path (a busy
// lock or any other failure leaves it for the next append; said once per process)
function scheduleRotation(c) {
  if (!ROTATE_BYTES || rotateScheduled || c.size - c.base < ROTATE_BYTES) return;
  rotateScheduled = true;
  const t = setTimeout(function attempt() {
    // never while this process's background re-hash holds the active file open (it could not be replaced on Windows)
    if (rv.running) { const again = () => { const t2 = setTimeout(attempt, 0); t2.unref?.(); }; rv.running.then(again, again); return; }
    rotateScheduled = false;
    try { rotateLedger({ by: 'auto', swapTries: 20 }); } catch (e) {
      if (!rotateWarned) { rotateWarned = true; console.error(`[leeway-mcp] warning: the ledger could not be rotated (${e.message}); the next append tries again`); }
    }
  }, 0);
  t.unref?.();
}

// The ledger's high-water mark outside the state folder (anchorstore.js, 1.5.2, red team F2a): only for the default ledger
// (no LEEWAY_LEDGER / LEEWAY_LEDGER_LOG). A restart no longer forgets the head this or another process wrote: a ledger
// truncated or rebuilt together with ledger.head.json reads as a rewind at the next start. Defense in depth, not a
// boundary: the same OS user can rewrite the copies too (docs/THREAT_MODEL.md L3).
export const HWM_ON = !String(env.LEEWAY_LEDGER ?? '').trim() && !String(env.LEEWAY_LEDGER_LOG ?? '').trim();
/**
 * With a custom ledger path (LEEWAY_LEDGER or LEEWAY_LEDGER_LOG, 1.5.3) the rewind defense above is off: no ledger head or
 * owner state copy outside the state folder, no check of the owner state against the ledger. Said at every server start
 * and in doctor (`!`), not only in the docs (adversary emulation W1). Returns {vars, text, fix}, or null on the default path.
 * Expected in the Docker image and the systemd units, where the agent cannot reach the state folder (the boundary there).
 */
export function rewindProtectionOff() {
  if (HWM_ON) return null;
  const vars = ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG'].filter((k) => String(env[k] ?? '').trim());
  return {
    vars,
    text: `rewind protection off: custom ledger path (${vars.join(', ')}). For a custom ledger path Leeway keeps no copy of the ledger head or the owner state outside the state folder and does not check the owner state against the ledger, so a ledger cut back or rebuilt together with its head marker by something running as your OS user (the agent?) is not detected after a restart`,
    fix: 'unset LEEWAY_LEDGER and LEEWAY_LEDGER_LOG to use the default ledger path, or keep the state folder out of the agent\'s reach (Docker HTTP mode or a separate OS user, docs/ISOLATION.md; the official image and systemd units set a custom path on purpose)',
  };
}
/** The high-water mark the anchor copies hold for this ledger, or null (none, or a custom ledger path). */
export const ledgerHwm = () => (HWM_ON ? readAnchors(logFile).hwm : null);
/** Where the anchor copies of this ledger live (empty for a custom ledger path). */
export const ledgerAnchorFiles = () => (HWM_ON ? anchorFiles(logFile) : []);
const readMark = () => { try { const m = JSON.parse(fs.readFileSync(headFile, 'utf8')); return Number.isInteger(m?.seq) && typeof m.hash === 'string' ? m : null; } catch { return null; } };

// What to tell the owner about a ledger that went backwards, per case. The recovery is the same for every case:
// restore the newest copy from a backup, or accept the ledger as it is now (an owner-only terminal command).
const REWIND_RECOVERY = 'or, if you changed it on purpose and accept the ledger as it is now, run `leeway-mcp ledger acknowledge-rewind` in a terminal; then restart the server. If you deleted the state folder on purpose to start over, or the owner key or its passphrase is lost, run `leeway-mcp owner-state reset` in your own terminal instead (it records the reset in the ledger)';
const REWIND_FIX = {
  process: `this running server saw a ledger entry that is gone or different now: the ledger was truncated, rebuilt or replaced while it ran. Restore the newest copy of the ledger from a backup, ${REWIND_RECOVERY}`,
  shorter: `the ledger was truncated or restored from an older copy after ledger.head.json recorded a later entry. Restore the newest copy of the ledger from a backup, ${REWIND_RECOVERY}`,
  different: `the ledger was rebuilt or replaced after ledger.head.json recorded its head. Restore the matching ledger from a backup, ${REWIND_RECOVERY}`,
  'no-marker': `ledger.head.json was deleted (or the ledger comes from another setup). Restore ledger.head.json together with the ledger from a backup, ${REWIND_RECOVERY}`,
  hwm: `the ledger was truncated, rebuilt or replaced together with ledger.head.json after a later entry was written (Leeway keeps a copy of the head outside the state folder since 1.5.2). Restore the newest copy of the ledger and ledger.head.json from a backup, ${REWIND_RECOVERY}`,
  telegram: `the ledger was truncated, rebuilt or replaced together with ledger.head.json and the head copies outside the state folder: the head Leeway pinned in the Telegram owner chat names a later or different entry. Restore the newest copy of the ledger from a backup, ${REWIND_RECOVERY}. An acknowledgement accepts the pin only under the owner key it names: if the owner key changed since, or you reset the owner state or started over on purpose, unpin the "Leeway ledger anchor" message in your Telegram owner chat yourself and restart (Leeway pins the current head again)`,
  emptied: `the ledger was emptied or deleted (and ledger.head.json with it) while state that Leeway (0.7.5 and later) records in the ledger still exists. Restore ledger.jsonl and ledger.head.json from a backup, ${REWIND_RECOVERY}`,
};
const rewound = (kind, detail) => ({ rewound: true, kind, detail, fix: REWIND_FIX[kind] });
// Upgrade from 0.7.4: grants created before 0.7.5 have 3-byte ids (G + 6 hex) and no grant_created ledger entry. 0.7.5
// creates 8-byte ids (G + 16 hex) and records every one in the ledger first. The id is part of what the owner signs.
const LEGACY_GRANT_ID = /^G[0-9A-F]{6}$/i;
// Leeway Verified statements stored in the statement folder (verified.js; LEEWAY_VERIFIED_DIR is environment-only) that
// have not expired. Each one was recorded in the ledger (verified_issued) before it was stored.
export const statementDirOf = (e = env) => e.LEEWAY_VERIFIED_DIR || path.join(os.homedir(), '.leeway-mcp', 'verified');
function liveStatements(t = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(statementDirOf()).filter((n) => n.endsWith('.json') && !n.endsWith('.wallet-proof.json')); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    try { const s = JSON.parse(fs.readFileSync(path.join(statementDirOf(), name), 'utf8')); if (typeof s?.payload?.id === 'string' && t < Date.parse(s.payload.expires_at)) n++; } catch { /* not a statement */ }
  }
  return n;
}
// State that every write since 0.7.5 records in the ledger first (session_started, grant_created, approval_decided,
// mandate_created, verified_issued): any of it alongside an empty ledger means the ledger was emptied. State from before
// 0.7.5 (legacy ids) is counted apart.
// For a ledger with entries and a seq-0 head marker: the first piece of state that names a creating entry the ledger
// does not have (session_started, grant_created, mandate_created), as text, or null. Legacy grants (before 0.7.5) never
// had one.
function entriesMissing(c, t = Date.now()) {
  const sessions = readSessions().filter((x) => typeof x.id === 'string' && !c.sessionsStarted.has(x.id)).length;
  if (sessions) return `sessions.json lists ${sessions} budget session(s) whose session_started entry is not in the ledger`;
  const grants = readGrants().filter((g) => g && typeof g === 'object' && !g.revokedAt && t < Date.parse(g.expiresAt) && !LEGACY_GRANT_ID.test(String(g.id ?? '')) && !c.grantsCreated.has(String(g.id))).length;
  if (grants) return `grants.json lists ${grants} unexpired grant(s) whose grant_created entry is not in the ledger`;
  const mandates = readIntentsRaw().filter((i) => i?.status === 'approved' && !i.endedAt && t < Date.parse(i.validUntil) && !c.mandateCreated.has(String(i.id))).length;
  if (mandates) return `intents.json lists ${mandates} approved intent mandate(s) whose mandate_created entry is not in the ledger`;
  return null;
}
function stateNeedingEntries(t = Date.now()) {
  const live = readGrants().filter((g) => g && typeof g === 'object' && !g.revokedAt && t < Date.parse(g.expiresAt));
  const legacyGrants = live.filter((g) => LEGACY_GRANT_ID.test(String(g.id ?? ''))).length;
  const mandates = readIntentsRaw().filter((i) => i?.status === 'approved' && !i.endedAt && t < Date.parse(i.validUntil)).length;
  return { sessions: readSessions().length, grants: live.length - legacyGrants, legacyGrants, approvals: readDecidedApprovals(t), legacyApprovals: readDecidedApprovals(t, true), mandates, statements: liveStatements(t), roster: rosterFileVersion() };
}
// Entry kinds only a version that writes head markers (0.7.5 and later) ever appends: a ledger holding any of them and
// no marker had its marker removed, and the first-start migration (initHeadMarker) must not write a fresh one for it.
// (safe_proposed / safe_settled: Safe proposals, LEEWAY_SIGNER=safe-propose, 0.9 and later.)
export const MARKER_ERA_KINDS = /^(ledger_marked|reservation_opened|reservation_released|rewind_acknowledged|verified_issued|passport_issued|mandate_[a-z_]+|agent_[a-z_]+|approval_vote|approval_quorum|approver_[a-z_]+|roster_[a-z_]+|upstream_changed|upstreams_adopted|vote_refused|radar_pause|spend_stop|spend_resume|stop_revoke|resume_announced|policy_denied|x402_unsupported|x402_mcp_refused|x402_client_failed|outbound_refused|approval_requested|approval_voided|link_auth_failed|safe_proposed|safe_settled|idempotency_refused|idempotency_commit_failed|team_[a-z_]+|grant_revoked|owner_[a-z_]+|ledger_rotated|older_seen_live)$/;

/**
 * Whether the ledger went backwards: this process saw an entry that is gone or different now, or the head
 * marker (ledger.head.json, written on every append and never moved back) names an entry the ledger no longer
 * has, or the ledger is empty while state that 0.7.5 records in it exists. The hash chain alone cannot see a
 * truncated or rebuilt file. An agent that can write the state files can also rewrite the marker, so this flags
 * a rewind; it does not prove there was none. Used by doctor, list_sessions and the payment path; while it holds,
 * no approval is used and no grant or budget session covers anything.
 * @returns {{rewound: boolean, kind?: string, detail?: string, fix?: string}}
 */
export function ledgerRewind() { const m = readMark(); return rewindOf(readLog(), m); }
// The marker before the ledger: a writer appends its line first and moves the marker after, so a marker read first never
// names an entry the ledger read next does not have yet (a concurrent append is not a rewind). `c` was synced by the
// caller before; it is synced again only when the marker is ahead of it.
function rewindNow(c) { const m = readMark(); return rewindOf(m && m.seq > c.lines ? readLog() : c, m); }
// ledgerRewind() for a cache and marker the caller already read (in that order: the marker first)
function rewindOf(c, m = readMark()) {
  if (rewoundHere) return rewound('process', rewoundHere);
  // m: the head marker (read by the caller when it already has it)
  // the first start of 0.7.5 writes the marker (see initHeadMarker): seq 0 on an empty ledger, the head of an older
  // ledger otherwise. A ledger with entries and no marker was rebuilt, or the marker was removed.
  if (!m && c.lines) return rewound('no-marker', `the ledger has ${c.lines} entries but no head marker (ledger.head.json is missing)`);
  if (!m || m.seq === 0) {
    // a seq-0 marker carries no hash to compare, so a ledger emptied and given back its first-start marker would read as
    // a first start after one more write (any entry, a denial included). It is one only when the state files name
    // nothing the ledger should hold: a session, grant or intent mandate whose creating entry is missing means the
    // entries were lost (1.0.3 recheck P2). A marker that merely lags after a crash never meets that.
    if (c.lines) {
      const miss = entriesMissing(c);
      return miss ? rewound('emptied', `${miss}, but the ledger does not have it and its head marker records no entry (ledger.head.json at entry 0, ${c.lines} entries now)`) : hwmRewind(c);
    }
    const s = stateNeedingEntries();
    const none = m ? 'its head marker records no entry' : 'there is no head marker';
    if (s.sessions) return rewound('emptied', `sessions.json lists ${s.sessions} budget session(s), but the ledger is empty and ${none}`);
    if (s.grants) return rewound('emptied', `grants.json lists ${s.grants} unexpired grant(s) created by 0.7.5, but the ledger is empty and ${none}`);
    // every 0.7.5 approval decision is recorded in the ledger too (approval_decided): a decided approval that can still
    // be used, without any ledger entry, means the ledger was emptied (and with it the record that it was used)
    if (s.approvals) return rewound('emptied', `approvals.json lists ${s.approvals} approved (or team-voted) request(s) still inside their use window, but the ledger is empty and ${none}`);
    // every approved intent mandate is recorded in the ledger (mandate_created) before it can cover anything
    if (s.mandates) return rewound('emptied', `intents.json lists ${s.mandates} approved intent mandate(s), but the ledger is empty and ${none}`);
    // every Leeway Verified statement is recorded in the ledger (verified_issued) before it is stored
    if (s.statements) return rewound('emptied', `the statement folder holds ${s.statements} unexpired Leeway Verified statement(s), but the ledger is empty and ${none}`);
    // every roster is recorded in the ledger (roster_changed) before the roster file is written
    if (s.roster) return rewound('emptied', `the approver registry carries roster v${s.roster}, but the ledger is empty and ${none}`);
    return hwmRewind(c);
  }
  if (c.lines < m.seq) return rewound('shorter', `the ledger has ${c.lines} entries, but entry ${m.seq} (${m.hash.slice(0, 12)}…) was written to it earlier (ledger.head.json)`);
  // the marked entry's hash: from the verified chain hashes in the cache when it is among them, the last line's own hash
  // when it is the last line, else read from the file
  let h;
  if (m.seq >= 1 && m.seq <= c.vN) h = verifiedHash(c, m.seq - 1);
  else if (c.lines === m.seq) h = c.lastHash;
  else { try { h = JSON.parse(readLines()[m.seq - 1])?.hash; } catch { /* reported below */ } }
  return h !== undefined && h === m.hash ? hwmRewind(c) : rewound('different', `entry ${m.seq} of the ledger is not the one written earlier (ledger.head.json names ${m.hash.slice(0, 12)}…)`);
}
// The hash of entry `seq` of the ledger: from the verified chain hashes in the cache when it is among them, the last line's
// own hash when it is the last line, else read from the file (undefined when it cannot be read)
function hashAtSeq(c, seq) {
  if (seq >= 1 && seq <= c.vN) return verifiedHash(c, seq - 1);
  if (c.lines === seq) return c.lastHash;
  try { return JSON.parse(readLines()[seq - 1])?.hash; } catch { return undefined; }
}
// The same comparison against the high-water mark kept outside the state folder (see HWM_ON): a ledger shorter than it, or
// different at its seq, went backwards even when ledger.head.json was rewritten to match. Then against the head pinned in
// the Telegram owner chat (tganchor.js), when this process read one.
function hwmRewind(c) {
  const w = ledgerHwm();
  if (w && w.seq > 0) {
    const where = `the copy outside the state folder (${ledgerAnchorFiles()[0]})`;
    if (c.lines < w.seq) return rewound('hwm', `the ledger has ${c.lines} entries, but entry ${w.seq} (${w.hash.slice(0, 12)}…) was written to it earlier (${where} records it; ledger.head.json was rewritten or removed with the ledger)`);
    const h = hashAtSeq(c, w.seq);
    if (h === undefined || h !== w.hash) return rewound('hwm', `entry ${w.seq} of the ledger is not the one written earlier (${where} names ${w.hash.slice(0, 12)}…)`);
  }
  return tgRewind(c);
}

// The ledger head pinned in the Telegram owner chat (tganchor.js, 1.5.2): out of band, so an agent that rewrites the ledger,
// ledger.head.json and the copies outside the state folder together is still caught at the next start, unless it can also
// use the bot token (keep the token out of the agent's reach). Null until this process read a pinned anchor that verifies.
let tgAnchor = null;
const tgAckSeen = new Map(); // `${seq}:${hash}` of an anchor -> whether an acknowledgement in the ledger accepted it (per ledger head)
/** Sets the head the Telegram owner chat holds for this ledger ({seq, hash, at}, or null): compared on every rewind check. */
export function setTelegramAnchor(a) {
  tgAnchor = a && Number.isSafeInteger(a.seq) && a.seq >= 0 && typeof a.hash === 'string' && /^[0-9a-f]{64}$/.test(a.hash) ? Object.freeze({ seq: a.seq, hash: a.hash, at: String(a.at ?? ''), owner: typeof a.owner === 'string' && /^(k[0-9a-f]{16}|u|n)$/.test(a.owner) ? a.owner : null }) : null;
}
/** The head the Telegram owner chat holds for this ledger, as this process read or wrote it last, or null. */
export const telegramAnchor = () => tgAnchor;
/** The ledger file (JSON lines) this process uses. */
export const ledgerLogFile = () => logFile;
// The payload an owner signed to acknowledge a rewind (acknowledgeRewind), rebuilt from its ledger entry
const ackPayload = (e) => ({ t: 'leeway-rewind-ack', v: 1, detail: e.detail, entries: e.seq - 1, head: e.prev, at: e.at, ...(e.tgAnchor && { tgAnchor: e.tgAnchor }) });
// Whether a rewind_acknowledged entry accepted the Telegram anchor `a` (the owner acknowledged the ledger while the owner
// chat still pinned the older head). Only under the owner trust the pin names (`a.owner`, owner.js ownerTrustTag): an
// agent that rebuilds the ledger can also rewrite the owner state (its own key, or no key with the opt-out) and sign its
// own acknowledgement, but it cannot change who the pin says decides. Then a valid owner signature counts (none while an
// owner key change is held: verifyProof), or, with the opt-out honoured when the pin was written, any entry. A pin from
// another owner key (a key change confirmed since) is accepted by unpinning it in the owner chat (REWIND_FIX.telegram).
export const tgAnchorOwnerMatches = (a = tgAnchor) => Boolean(a?.owner) && a.owner === ownerTrustTag();
function tgAcknowledged(c, a) {
  if (!tgAnchorOwnerMatches(a)) return false;
  const k = `${a.seq}:${a.hash}:${a.owner}:${c.lines}:${c.prevHash}`;
  if (tgAckSeen.has(k)) return tgAckSeen.get(k);
  // read in 1 MiB chunks, only the acknowledgement lines (1.5.3: it read every line of the ledger at once, on a rewind)
  let ok = false;
  try {
    ok = forEachLedgerLine(logFile, '"rewind_acknowledged"', (l) => {
      if (!l.includes(a.hash)) return false;
      let e; try { e = JSON.parse(l); } catch { return false; }
      if (e?.kind !== 'rewind_acknowledged' || e.tgAnchor?.seq !== a.seq || e.tgAnchor?.hash !== a.hash) return false;
      return !ownerProofRequired() || Boolean(e.proof?.via === 'owner' && verifyProof(ackPayload(e), e.proof));
    });
  } catch { /* unreadable: not acknowledged */ }
  if (tgAckSeen.size > 64) tgAckSeen.clear();
  tgAckSeen.set(k, ok);
  return ok;
}
function tgRewind(c) {
  const a = tgAnchor;
  if (!a || a.seq === 0) return { rewound: false };
  const where = 'the head pinned in the Telegram owner chat';
  if (c.lines < a.seq) return tgAcknowledged(c, a) ? { rewound: false } : rewound('telegram', `the ledger has ${c.lines} entries, but entry ${a.seq} (${a.hash.slice(0, 12)}…) was written to it earlier (${where} records it; the ledger, ledger.head.json and the copies outside the state folder were rewritten together)`);
  const h = hashAtSeq(c, a.seq);
  return h !== undefined && h === a.hash ? { rewound: false } : tgAcknowledged(c, a) ? { rewound: false } : rewound('telegram', `entry ${a.seq} of the ledger is not the one written earlier (${where} names ${a.hash.slice(0, 12)}…)`);
}
/** The head marker as stored (ledger.head.json), or null. For doctor. */
export const ledgerHead = () => readMark();

/**
 * Wrong passphrases or codes on decision links recorded in the ledger (link_auth_failed) since `since` (ms), of chat-client
 * links (`chat: true`, by passphrase:chat-link) or of the owner's other links (`chat: false`): [{t, approval, n}]. The
 * decision endpoint's guess budgets count them, so restarting the process that serves /decide resets nothing (red team
 * AI-2). Entries are read whatever the chain says: more counted failures only lock link approvals sooner.
 */
export function ledgerLinkFails({ since = 0, chat = false } = {}) {
  return readLog().linkFails.filter((f) => f.t >= since && f.chat === Boolean(chat));
}
// The payment path: incremental chain state, this process's memory, and the head marker, checked like
// ledgerRewind (the entry at the marker's seq must carry the marker's hash, whether or not entries follow it).
// The marker normally names the last entry, so the common case reads nothing beyond the cache.
function sessionLedgerOk(c) {
  if (!c.chainOk || rewoundHere) return false;
  return !rewindNow(c).rewound;
}

// First start of 0.7.5 (no marker has ever been written):
//  - an older ledger with entries gets a marker for its head, when the chain verifies and nothing in the ledger or
//    sessions.json comes from a version that writes markers (no budget session exists, none is recorded);
//  - an empty ledger gets a seq-0 marker ("first start"), unless state that 0.7.5 records in the ledger exists
//    (sessions, grants with 0.7.5 ids, approvals 0.7.5 decided): then the ledger was emptied, and that stays a rewind.
//    Grants and approved requests from 0.7.4 (legacy ids) carry no ledger entry and are not a rewind signal.
// Otherwise a missing marker stays a rewind (ledgerRewind): deleting it while the server is stopped does not re-arm a
// rebuilt ledger. After this first start every append moves the marker forward.
function initHeadMarker() {
  try {
    if (readMark() || fs.existsSync(headFile)) return;
    const lines = readLines();
    if (!lines.length) {
      if (legacyEntries().length) return; // a pre-0.6 ledger.json is imported on the first read, which writes the marker
      // nothing is created for an install that has no state directory yet (`--version`, `doctor` on a new machine)
      if (!fs.existsSync(path.dirname(headFile))) return;
      const s = stateNeedingEntries();
      if (s.sessions || s.grants || s.approvals || s.mandates || s.statements || s.roster) return;
      withLock(() => {
        if (readMark() || fs.existsSync(headFile) || readLines().length) return;
        writeMark(({ seq: 0, hash: GENESIS, at: new Date().toISOString(), init: 'first start of 0.7.5 on an empty ledger', ...(s.legacyGrants && { legacyGrants: s.legacyGrants }), ...(s.legacyApprovals && { legacyApprovals: s.legacyApprovals }) }));
      });
      return;
    }
    if (readSessions().length || readIntentsRaw().some((i) => i?.status === 'approved')) return;
    // a spend entry with `envDigest` (written by every spend since 1.0, which writes markers too) means a marker existed:
    // a spends-only ledger whose ledger.head.json was deleted stays a rewind (release review P3-2)
    if (lines.some((l) => { try { const e = JSON.parse(l); return e?.session != null || e?.kind === 'session_ended' || e?.kind === 'grant_created' || e?.kind === 'approval_decided' || MARKER_ERA_KINDS.test(String(e?.kind)) || typeof e?.envDigest === 'string' || e?.[LEDGER_MARK] === 1; } catch { return true; } })) return;
    withLock(() => {
      if (readMark() || fs.existsSync(headFile)) return;
      const v = verifyLedger();
      if (!v.ok || !v.entries) return;
      const last = JSON.parse(readLines()[v.entries - 1]);
      writeMark({ seq: v.entries, hash: v.head, at: last.at, init: 'first start with head markers' });
    });
  } catch { /* best effort: without a marker, sessions stay off and doctor says why */ }
}

/**
 * Owner-only (`leeway-mcp ledger acknowledge-rewind`, on a terminal): accepts the ledger as it is now after it went
 * backwards. Appends a rewind_acknowledged entry (what was detected, the previous marker, who acknowledged, and the
 * owner's signature when an owner key is configured) and moves the head marker to that entry. Refuses when the chain
 * does not verify (restore that from a backup) or when nothing went backwards. Spends, grant and session usage and
 * single-use approval records that the lost entries held are gone for good: that is what the owner accepts.
 * A running server keeps refusing until it is restarted (it remembers what it saw).
 */
export function acknowledgeRewind({ by = 'cli', signer = null, now = Date.now() } = {}) {
  return withLock(() => {
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): acknowledge-rewind only accepts a ledger whose chain is intact; restore ${v.file} from a backup`);
    const rw = ledgerRewind();
    if (!rw.rewound) throw new Error('the ledger has not gone backwards: nothing to acknowledge');
    const prev = readMark();
    const at = new Date(now).toISOString();
    // the Telegram anchor this acknowledgement accepts (tganchor.js): a later start that still reads it from the owner chat
    // (the new head could not be pinned yet) finds it accepted here
    const tg = tgAnchor && tgAnchor.seq > 0 ? { seq: tgAnchor.seq, hash: tgAnchor.hash } : null;
    if (tg && rw.kind === 'telegram' && !tgAnchorOwnerMatches()) throw new Error(`acknowledge-rewind refused: the head pinned in the Telegram owner chat was written while ${tgAnchor.owner ? 'another owner key (or none) was trusted' : 'Leeway did not record which owner key was trusted'}, so an acknowledgement made here does not accept it. If the owner key changed on purpose, or you reset the owner state or started over, unpin the "Leeway ledger anchor" message in your Telegram owner chat yourself and restart: Leeway pins the current head again`);
    const payload = { t: 'leeway-rewind-ack', v: 1, detail: rw.detail, entries: v.entries, head: v.head, at, ...(tg && { tgAnchor: tg }) };
    const proof = signer && signer !== 'telegram' ? proofFor(signer, payload) : null;
    if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: the acknowledgement must be signed with it (run `leeway-mcp ledger acknowledge-rewind` in a terminal and enter the owner passphrase)');
    if (ownerProofRequired() && !proof) throw new Error(`acknowledge-rewind refused: no owner key (it lets spending resume). ${noKeyHint}`);
    const entry = appendEntry({ at, day: dayOf(at), kind: 'rewind_acknowledged', by: String(by), detail: rw.detail, previousHead: prev ? { seq: prev.seq, hash: prev.hash } : null, ...(tg && { tgAnchor: tg }), ...(proof && { proof }) });
    // the marker only ever moves forward on append; here it is reset to the new head on purpose
    writeMark({ seq: entry.seq, hash: entry.hash, at, acknowledged: true });
    if (HWM_ON) writeHwm(logFile, { seq: entry.seq, hash: entry.hash, at }, { force: true });
    mark = { seq: entry.seq, hash: entry.hash };
    return { seq: entry.seq, detail: rw.detail, kind: rw.kind, previous: prev, signed_via: proof?.via ?? null, file: v.file, ...(tg && { telegram_anchor: tg }) };
  });
}
/**
 * The owner's reset (`leeway-mcp owner-state reset`, ownerstate.js resetOwnerState): appends `owner_state_reset` and moves
 * the head marker and the copies outside the state folder to it, also when the ledger went backwards (a state folder
 * deleted to start over, a lost owner passphrase: acknowledge-rewind needs the owner key). Not a boundary: anything
 * running as this OS user can rewrite the marker and the copies; this way it is one loud ledger entry (and an alert).
 */
export function recordOwnerReset({ by = 'cli', now = Date.now() } = {}) {
  return withLock(() => {
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): restore ${v.file} from a backup first`);
    const rw = ledgerRewind();
    const prev = readMark();
    const at = new Date(now).toISOString();
    const reason = `owner state and its copies outside the state folder reset (leeway-mcp owner-state reset)${rw.rewound ? `; the ledger is accepted as it is: ${rw.detail}` : ''}`.replace(/[\u0000-\u001f]/g, ' ').slice(0, 160);
    const entry = appendEntry({ at, day: dayOf(at), kind: 'owner_state_reset', by: String(by).slice(0, 64), reason, previousHead: prev ? { seq: prev.seq, hash: prev.hash } : null });
    writeMark({ seq: entry.seq, hash: entry.hash, at, acknowledged: true });
    mark = { seq: entry.seq, hash: entry.hash };
    return { entry, rewound: rw.rewound ? rw.detail : null };
  });
}
/**
 * The owner's acknowledgement of an exempt anchoring (`leeway-mcp owner-state acknowledge-setup`, ownerstate.js
 * acknowledgeSetupRecords, which checks the signature before it calls this): appends `owner_state_setup_acknowledged`
 * with the anchoring entry it names (`anchoring`: {seq, hash}), the exemption it saw, the owner key that signed, the
 * ledger tip it was signed to follow (`ledgerTip`: {seq, hash}), `by`, `reason` and the owner signature (`proof`), which
 * covers all of them (hands-on review 1.9.0d). Written only right after `ledgerTip` (checked under the lock), and as
 * given: a `by` or `reason` this writer would have to change is refused, as the signature covers them. A writer only:
 * doctor counts the entry only when the signature verifies and it is still where it was signed (ownerstate.js
 * setupAckStatus); anything running as this OS user can append such a line, never one that verifies without the key.
 */
export function recordSetupAcknowledgement({ anchoring, setupExempt, key, proof, at, by = 'cli', reason, ledgerTip }) {
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  if (!anchoring || !Number.isSafeInteger(anchoring.seq) || typeof anchoring.hash !== 'string' || !/^[0-9a-f]{64}$/.test(anchoring.hash)) throw new Error('the acknowledgement names no anchoring ledger entry');
  if (proof?.via !== 'owner' || typeof proof.sig !== 'string' || proof.sig.length > 200 || typeof key !== 'string' || key.length > 200 || !Number.isFinite(Date.parse(at))) throw new Error('the acknowledgement is not signed with an owner key');
  if (typeof by !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(by) || typeof reason !== 'string' || !reason || reason.length > 160 || /[\u0000-\u001f\u007f]/.test(reason)) throw new Error('the acknowledgement\'s `by` or `reason` would not be written as signed');
  if (!ledgerTip || !Number.isSafeInteger(ledgerTip.seq) || typeof ledgerTip.hash !== 'string' || !/^[0-9a-f]{64}$/.test(ledgerTip.hash)) throw new Error('the acknowledgement names no ledger tip');
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const tip = ledgerTipNow();
    if (!tip || tip.seq !== ledgerTip.seq || tip.hash !== ledgerTip.hash) throw new Error('the ledger moved on since the acknowledgement was signed (it is signed to follow ledger entry ' + ledgerTip.seq + '): nothing was recorded, run it again');
    const x = setupExempt ?? {};
    const entry = appendEntry({ at, day: dayOf(at), kind: 'owner_state_setup_acknowledged', by, anchoring: { seq: anchoring.seq, hash: anchoring.hash }, setupExempt: { upstream: n(x.upstream), adopted: n(x.adopted), agents: n(x.agents), through: n(x.through) }, key, ledgerTip: { seq: ledgerTip.seq, hash: ledgerTip.hash }, reason, proof: { via: 'owner', sig: proof.sig } });
    if (entry.seq !== ledgerTip.seq + 1 || entry.prev !== ledgerTip.hash) throw new Error(`the acknowledgement was written as ledger entry ${entry.seq}, not right after ledger entry ${ledgerTip.seq}: it does not count; run it again`);
    return entry;
  });
}
/**
 * The owner's acknowledgement of an older-version record (`leeway-mcp owner-state acknowledge-older`, ownerstate.js
 * acknowledgeOlderRecord, which checks the signature before it calls this): appends `owner_state_older_acknowledged` with
 * the records it names (`records`: [{head, at}], the owner state heads of their history entries and the time each showed,
 * a valid ISO time or null), the owner key that signed, the
 * ledger tip it was signed to follow, `by`, `reason` and the owner signature (`proof`), which covers all of them. Written
 * only right after `ledgerTip` (checked under the lock), and as given. A writer only: a start and doctor count the entry
 * only when the signature verifies and it is still where it was signed (ownerstate.js olderAckStatus).
 */
export function recordOlderAcknowledgement({ records, key, proof, at, by = 'cli', reason, ledgerTip, unmarked = null }) {
  // format 3 (1.12): `unmarked`, the ranges of decision entries without the ledger marker it names ([{from, to, n}], at most
  // 32, each before the ledger tip); then `records` may be empty
  if (unmarked != null && (!Array.isArray(unmarked) || !unmarked.length || unmarked.length > 32 || !unmarked.every((u) => u && Number.isSafeInteger(u.from) && Number.isSafeInteger(u.to) && Number.isSafeInteger(u.n) && u.from >= 1 && u.from <= u.to && u.n >= 1 && u.to <= (ledgerTip?.seq ?? 0)))) throw new Error('the acknowledgement names no well-formed ranges of unmarked ledger entries (each from, to and a count, before the ledger tip)');
  if (!Array.isArray(records) || (!records.length && !unmarked) || records.length > 32 || !records.every((r) => r && typeof r.head === 'string' && /^[0-9a-f]{64}$/.test(r.head) && (r.at === null || (typeof r.at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(r.at))))) throw new Error('the acknowledgement names no owner state records (each a head and a valid time or none)');
  if (proof?.via !== 'owner' || typeof proof.sig !== 'string' || proof.sig.length > 200 || typeof key !== 'string' || key.length > 200 || !Number.isFinite(Date.parse(at))) throw new Error('the acknowledgement is not signed with an owner key');
  if (typeof by !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(by) || typeof reason !== 'string' || !reason || reason.length > 160 || /[\u0000-\u001f\u007f]/.test(reason)) throw new Error('the acknowledgement\'s `by` or `reason` would not be written as signed');
  if (!ledgerTip || !Number.isSafeInteger(ledgerTip.seq) || typeof ledgerTip.hash !== 'string' || !/^[0-9a-f]{64}$/.test(ledgerTip.hash)) throw new Error('the acknowledgement names no ledger tip');
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const tip = ledgerTipNow();
    if (!tip || tip.seq !== ledgerTip.seq || tip.hash !== ledgerTip.hash) throw new Error('the ledger moved on since the acknowledgement was signed (it is signed to follow ledger entry ' + ledgerTip.seq + '): nothing was recorded, run it again');
    const entry = appendEntry({ at, day: dayOf(at), kind: 'owner_state_older_acknowledged', by, records: records.map((r) => ({ head: r.head, at: r.at })), ...(unmarked && { unmarked: unmarked.map((u) => ({ from: u.from, to: u.to, n: u.n })) }), key, ledgerTip: { seq: ledgerTip.seq, hash: ledgerTip.hash }, reason, proof: { via: 'owner', sig: proof.sig } });
    if (entry.seq !== ledgerTip.seq + 1 || entry.prev !== ledgerTip.hash) throw new Error(`the acknowledgement was written as ledger entry ${entry.seq}, not right after ledger entry ${ledgerTip.seq}: it does not count; run it again`);
    return entry;
  });
}
// Free text and names on spend entries are bounded where they are written (red team AE): a counterparty (an address or a
// host, which DNS caps at 253 characters) to CP_TEXT_MAX characters, a memo (it can quote a merchant's host or an error)
// to MEMO_MAX characters without control characters. appendEntry (fitEntry) is the backstop for everything else.
const CP_TEXT_MAX = 300, MEMO_MAX = 2000;
const cpText = (v) => { const s = normCounterparty(v) || ''; return s.length > CP_TEXT_MAX ? s.slice(0, CP_TEXT_MAX) : s; };
// A Solana (base58) payee as it was given: `counterparty` holds the lower-case form every list, budget and approval
// compares (cpText), which names another, invalid address, so the exact form is written beside it (review 1.8.0, P3-2).
// Only a 32-byte base58 address whose lower-case form is the counterparty; anything else is null (not written).
const cpExact = (v, counterparty = v) => { const s = typeof v === 'string' ? v.trim() : ''; return s && s !== s.toLowerCase() && isSolanaAddress(s) && s.toLowerCase() === cpText(counterparty) ? s : null; };
const memoText = (m) => { const s = String(m ?? ''); return (s.length > MEMO_MAX * 2 ? s.slice(0, MEMO_MAX * 2) : s).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MEMO_MAX); };
// `agentId` (multi-agent mode, or LEEWAY_AGENT_ID as a label) is part of the hashed entry: changing who spent breaks the
// chain like any other edit. Every other entry kind carries it too when the agent is known (agentTag).
// a mandate_used entry's `allowanceUsd` (1.5.4): the USD of the pinned allowances the spend granted, charged to the mandate
// (its budget and LEEWAY_INTENT_DAILY_CAP_USD) on top of valueUsd, never to the daily spend; older entries have none
function allowanceOf(e) { return e?.kind === 'mandate_used' && Number.isFinite(e.allowanceUsd) && e.allowanceUsd > 0 ? e.allowanceUsd : 0; }
function append({ at, valueUsd, counterparty, counterpartyExact, memo, grant, session, mandate, mandateDigest, rail, payee, funding, action, rules, meta, agentId, safeTx, approvedBy, approval, sim, envDigest, screened, confirmed, journaled, reservation, reservationFinal, bookedAt, allowanceUsd, trade }) {
  return appendEntry({ ...(mandate && { kind: 'mandate_used', mandate: String(mandate), ...(Number(allowanceUsd) > 0 && { allowanceUsd: Number(allowanceUsd) }) }), ...(mandate && typeof mandateDigest === 'string' && /^[0-9a-f]{64}$/.test(mandateDigest) && { mandateDigest }), ...(mandate && typeof rail === 'string' && rail && { rail: rail.slice(0, 16) }), ...(mandate && typeof payee === 'string' && payee && { payee: payee.slice(0, 260) }), at, day: dayOf(at), valueUsd, counterparty: cpText(counterparty), ...((v) => v && { counterpartyExact: v })(cpExact(counterpartyExact, counterparty) ?? cpExact(counterparty)), memo: memoText(memo), ...(grant && { grant: String(grant) }), ...(session && { session: String(session) }), ...(RESERVATION_RE.test(String(reservation ?? '')) && { reservation: String(reservation), reservationFinal: reservationFinal !== false }), ...(funding && { funding }), ...(action && { action }), ...(rules && { rules }), ...((t) => t && { trade: t })(tradeTag(trade)), ...(safeTx && { safeTx }), ...(approvedBy && { approvedBy }), ...(approval && { approval }), ...(sim && { sim }), ...(envDigest && { envDigest }), ...(screened && typeof screened === 'object' && { screened }), ...(confirmed?.length && { confirmed }), ...cleanMeta(meta), ...agentTag(agentId), ...(typeof journaled === 'string' && JOURNAL_ID_RE.test(journaled) && { journaled }), ...(typeof bookedAt === 'string' && Number.isFinite(Date.parse(bookedAt)) && { bookedAt }) });
}
/**
 * SHA-256 (hex) of the limits that guard a spend of `agentId` now (the live policy; in multi-agent mode the agent's own
 * limits, clamped by the global ones), over the canonical object of verified-core.js policyDigestInput. Written to
 * every spend entry since 1.0; a Leeway Verified statement's limits digest to the same value when they are the ones
 * in force, which is how an attestation is matched against a statement.
 */
export function envPolicyDigest(agentId = null) {
  const a = agentId ? resolveAgent(agentId) : null;
  const L = a?.limits ?? {};
  const pick = (k) => (L[k] == null ? policy[k] : Math.min(Number(L[k]), policy[k]));
  const input = policyDigestInput({ dailyUsd: pick('dailyLimitUsd'), perTxUsd: pick('perTxLimitUsd'), hardCapUsd: pick('hardCapUsd'), microAllowanceUsd: policy.microAllowanceUsd, maxTxPerHour: pick('maxTxPerHour'), maxMicroPerHour: pick('maxMicroPerHour'), requireApproval: policy.requireApproval });
  return createHash('sha256').update(verifiedCanonical(input)).digest('hex');
}
/** SHA-256 (hex) of a simulation summary (what the owner saw: assets out and in, approvals, warnings, risk) and its verdict. */
export const simulationDigest = (details, verdict) => createHash('sha256').update(verifiedCanonical(JSON.parse(JSON.stringify({ details: details ?? {}, verdict: String(verdict ?? '') }, (k, v) => (typeof v === 'bigint' ? v.toString() : v))))).digest('hex');

/**
 * Leeway Verified attestations (verified.js attestEntry): the evidence the ledger holds about spend entry `seq`, read
 * straight from the file (no lock, no cache, nothing written): the entry, the approval decision and votes it used, the
 * statement that was in force when it was recorded, and the current head. Null when there is no such spend entry.
 * Throws when the chain does not verify: an attestation is never built on a broken ledger.
 */
export function attestationContext(seq) {
  const v = verifyLedger();
  if (!v.ok) throw new Error(`the ledger does not verify (entry ${v.firstBadSeq}: ${v.error}): no attestation is issued on a broken ledger`);
  const n = Number(seq);
  if (!Number.isSafeInteger(n) || n < 1 || n > v.entries) return null;
  const lines = readLines();
  const parse = (i) => { try { return JSON.parse(lines[i]); } catch { return null; } };
  const entry = parse(n - 1);
  if (!entry || typeof entry.valueUsd !== 'number' || (entry.kind && entry.kind !== 'mandate_used')) return null;
  const before = [];
  for (let i = 0; i < n - 1; i++) { const e = parse(i); if (e) before.push(e); }
  const agentOfEntry = entry.agentId ?? null;
  const approval = entry.approval ? {
    decided: before.filter((e) => e.kind === 'approval_decided' && e.approval === entry.approval).at(-1) ?? null,
    used: before.filter((e) => e.kind === 'approval_used' && e.approval === entry.approval).at(-1) ?? null,
    quorum: before.find((e) => e.kind === 'approval_quorum' && e.approval === entry.approval) ?? null,
    votes: before.filter((e) => e.kind === 'approval_vote' && e.subject === 'approval' && e.target === entry.approval),
  } : null;
  // the statement in force: the last verified_issued for this agent before the entry, unexpired at the entry's time
  const t = Date.parse(entry.at);
  const statement = before.filter((e) => e.kind === 'verified_issued' && (e.agentId ?? null) === agentOfEntry && Date.parse(e.expiresAt) > t).at(-1) ?? null;
  return { entry, approval, statement, head: { seq: v.entries, head: v.head }, file: v.file };
}
/** `{ agentId }` for a known agent id, else nothing (single-agent entries stay as they were). */
export const agentTag = (id) => (id != null && id !== '' ? { agentId: String(id) } : {});

/**
 * Owner-only (agents.js CLI): records an agent registry event in the hash-chained ledger, not a spend.
 * kind: agent_added | agent_disabled | agent_token_revoked.
 */
export function recordAgentEvent(kind, { agentId, tokenHash, by = 'cli', now = Date.now() } = {}) {
  if (!['agent_added', 'agent_disabled', 'agent_token_revoked'].includes(kind)) throw new Error(`unknown agent event ${kind}`);
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind, agentId: String(agentId), ...(tokenHash && { tokenHash: String(tokenHash) }), by: String(by) });
  });
}
/** Agent ids disabled and token hashes revoked, from the ledger and this process's memory; `entries` = ledger lines. */
export function agentRevocations() {
  const c = readLog();
  return { disabled: new Set([...c.agentsDisabled, ...agentsDisabledSeen]), revoked: new Set([...c.tokensRevoked, ...tokensRevokedSeen]), entries: c.lines, added: c.agentsAdded, chainOk: c.chainOk };
}

// Spend radar (radar.js) metadata on ledger entries: what kind of action, where, which asset, which contract method,
// which paid URL (as a 16-hex key: a URL can carry an API key, so the ledger never stores it). Every field is
// optional, checked against a strict shape and dropped otherwise, so nothing free-form reaches the ledger or the
// owner's alert messages. Entries written before 0.9 have none of them (radar derives tool and chain from the memo).
// x402_mcp: paid MCP refusals (x402_mcp_refused events, paidmcp.js); spends of that path are recorded as x402
const META_TOOLS = new Set(['tx', 'swap', 'x402', 'mpp', 'x402_mcp', 'mcp_upstream']);
function cleanMeta(m) {
  if (!m || typeof m !== 'object') return {};
  const out = {};
  if (META_TOOLS.has(m.tool)) out.tool = m.tool;
  if (typeof m.chain === 'string' && /^[a-z0-9-]{1,32}$/.test(m.chain)) out.chain = m.chain;
  if (typeof m.asset === 'string' && m.asset) out.asset = /^[A-Za-z0-9._-]{1,16}$/.test(m.asset) ? m.asset : 'other';
  if (typeof m.method === 'string' && /^0x[0-9a-f]{8}$/.test(m.method)) out.method = m.method;
  // MPP (tool mpp): the payment method (usdc, evm) and the challenge id, bounded; the merchant's realm never reaches here
  if (out.tool === 'mpp' && typeof m.method === 'string' && /^[a-z]{1,16}$/.test(m.method)) out.method = m.method;
  // paid MCP (tool x402_mcp): the MCP tool name, bounded like a tool name
  if (out.tool === 'x402_mcp' && typeof m.mcpTool === 'string' && /^[A-Za-z0-9_./-]{1,128}$/.test(m.mcpTool)) out.mcpTool = m.mcpTool;
  // MCP spend firewall (tool mcp_upstream, mcpgateway.js): the upstream, its tool, how the mapping classed it and the
  // SHA-256 of the canonical arguments (what an approval bound); never the arguments themselves
  if (out.tool === 'mcp_upstream') {
    if (typeof m.upstream === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(m.upstream)) out.upstream = m.upstream;
    if (typeof m.mcpTool === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(m.mcpTool)) out.mcpTool = m.mcpTool;
    if (typeof m.argsDigest === 'string' && /^[0-9a-f]{64}$/.test(m.argsDigest)) out.argsDigest = m.argsDigest;
    if (['spend', 'hold', 'unmapped', 'deny', 'execute'].includes(m.mcpClass)) out.mcpClass = m.mcpClass;
    // a spend whose USD value the gateway could not read or price: recorded at $0 against the limits, and marked so the
    // report never counts it as a $0 call (red team 1.8.0, P2-2)
    if (m.valueUnknown === true) out.valueUnknown = true;
    // its asset could not be read: valueUsd is the amount counted at one dollar a unit against the limits, not a value
    // (red team 1.8.0 round 4, R4-2)
    if (m.valueUnknown === true && m.assumedUsd === true) out.assumedUsd = true;
  }
  if (out.tool === 'mpp' && typeof m.challengeId === 'string' && /^[A-Za-z0-9._~+/=:-]{1,128}$/.test(m.challengeId)) out.challengeId = m.challengeId;
  // the challenge-bound EIP-3009 nonce, how long its authorization lives and whether the chain showed it settled: the
  // re-signing guard (execute.js payMPP) and the radar rule re_signed_nonce read them
  if (out.tool === 'mpp' && typeof m.nonce === 'string' && /^0x[0-9a-f]{64}$/.test(m.nonce)) out.nonce = m.nonce;
  if (out.tool === 'mpp' && Number.isSafeInteger(m.validUntil) && m.validUntil > 0) out.validUntil = m.validUntil;
  if (out.tool === 'mpp' && ['confirmed_onchain', 'unconfirmed', 'unknown'].includes(m.settlement)) out.settlement = m.settlement;
  // x402 / MPP: the authorization was sent and the merchant failed (HTTP error, redirect, no answer), from the protocol
  // result in execute.js, never from merchant text: the circuit breaker's failed_payments signal reads it
  if ((out.tool === 'x402' || out.tool === 'mpp') && m.outcome === 'failed') out.outcome = 'failed';
  if (typeof m.to === 'string' && /^0x[0-9a-f]{40}$/.test(m.to)) out.to = m.to;
  // x402 / MPP: the address the merchant named to receive the payment. The look-alike check knows it like a counterparty:
  // when an owner approval covered the spend, or once it is paid at least $0.01 on two different UTC days (rememberCounterparty)
  if ((out.tool === 'x402' || out.tool === 'mpp') && typeof m.payTo === 'string' && /^0x[0-9a-f]{40}$/.test(m.payTo.toLowerCase())) out.payTo = m.payTo.toLowerCase();
  if (typeof m.urlKey === 'string' && /^[0-9a-f]{16}$/.test(m.urlKey)) out.urlKey = m.urlKey;
  // since 1.4, x402 / MPP: the paid URL's key without its query (pathKeyOf: the same endpoint whatever query the agent
  // adds) and the exact merchant key a session must name for it (sessionHostOf: host[:port], the port kept). `session
  // suggest` reads both (red team AR-3, AR-4): a price change on one endpoint, and the origin the owner actually approved
  if ((out.tool === 'x402' || out.tool === 'mpp') && typeof m.pathKey === 'string' && /^[0-9a-f]{16}$/.test(m.pathKey)) out.pathKey = m.pathKey;
  if ((out.tool === 'x402' || out.tool === 'mpp') && typeof m.sessionHost === 'string' && m.sessionHost.length <= 300 && /^[a-z0-9.-]+(:\d{1,5})?$/.test(m.sessionHost)) out.sessionHost = m.sessionHost;
  // an x402 spend made for a paid MCP tool call (x402_mcp_pay): paidmcp.js reads it to tell a missing pins file from none yet
  if (out.tool === 'x402' && m.via === 'mcp') out.via = 'mcp';
  // x402 POST (1.10 preview, x402-post.js): the method and the SHA-256 of the exact body sent (what the approval bound),
  // never the body itself. A GET has neither, so 1.9.0 entries and GET entries read as before
  if (out.tool === 'x402' && m.httpMethod === 'POST') out.httpMethod = 'POST';
  if (out.tool === 'x402' && m.httpMethod === 'POST' && typeof m.bodyDigest === 'string' && /^[0-9a-f]{64}$/.test(m.bodyDigest)) out.bodyDigest = m.bodyDigest;
  // 1.13: the size of that body in bytes (x402-post.js requestMeta), with its digest only; never the body
  if (out.tool === 'x402' && out.bodyDigest && Number.isSafeInteger(m.bodyBytes) && m.bodyBytes >= 0 && m.bodyBytes <= 1 << 20) out.bodyBytes = m.bodyBytes;
  // an x402 spend authorized for the agent's own HTTP client (x402_authorize, x402client.js: @x402/fetch / @x402/axios hook)
  if (out.tool === 'x402' && m.via === 'sdk') out.via = 'sdk';
  // its method as the caller declared it (red team 1.11 RT-1): Leeway never sees that request, so this is a statement only
  if (out.tool === 'x402' && m.via === 'sdk' && (m.declaredMethod === 'GET' || m.declaredMethod === 'POST')) out.declaredMethod = m.declaredMethod;
  // the amount of `asset` that left (a decimal string in token units, as the simulation or quote gave it); ledger export
  if (typeof m.amount === 'string' && /^\d{1,40}(\.\d{1,36})?$/.test(m.amount)) out.amount = m.amount;
  // since 1.0.4: the raw amount that left, in the token's base units (wei, USDC's 6-decimal units), and which token
  // ("native" or its contract): exact where `amount` is a display value and valueUsd a price estimate. Older entries
  // have neither; the hash chain covers whatever fields an entry has, so they verify as before
  if (typeof m.amountRaw === 'string' && /^\d{1,78}$/.test(m.amountRaw)) out.amountRaw = m.amountRaw;
  if (typeof m.token === 'string' && (m.token === 'native' || /^0x[0-9a-f]{40}$/.test(m.token))) out.token = m.token;
  // a module signer path (safe-allowance, safe-roles): which signer, the module or Roles modifier, and the role key
  if (typeof m.signer === 'string' && /^[a-z][a-z0-9-]{1,23}$/.test(m.signer)) out.signer = m.signer;
  if (typeof m.modifier === 'string' && /^0x[0-9a-f]{40}$/.test(m.modifier)) out.modifier = m.modifier;
  if (typeof m.role === 'string' && /^0x[0-9a-f]{64}$/.test(m.role)) out.role = m.role;
  return out;
}
/** Ledger key of a paid URL: the first 16 hex of SHA-256 over the URL without its fragment. Never the URL itself. */
export function urlKeyOf(url) {
  try { const u = new URL(String(url)); u.hash = ''; return createHash('sha256').update(u.href).digest('hex').slice(0, 16); } catch { return null; }
}
/** Ledger key of a paid endpoint: like urlKeyOf, without the query too (scheme, host, port and path). */
export function pathKeyOf(url) {
  try { const u = new URL(String(url)); u.hash = ''; u.search = ''; return createHash('sha256').update(`path:${u.href}`).digest('hex').slice(0, 16); } catch { return null; }
}

/**
 * Records a decision that is not a spend: `policy_denied` (an action the policy refused at execution),
 * or `approval_requested` (an action parked for the owner); the owner's approve / deny is `approval_decided`, written once
 * per decision by recordApprovalDecision (never through here, so it is never rate-limited or dropped). These
 * entries carry no valueUsd (the amount is `usd`), so they never count against a limit; they exist so that spend
 * radar can compute approvals and denials from the verified ledger. Best effort: a failure to record never changes
 * the decision.
 *
 * Bounded growth without blinding the radar: each kind has its own cap of EVENT_MAX_PER_HOUR entries per process per
 * hour (so a flood of parked requests can never use up the room denials need, and the other way round). Above the
 * cap, events are counted, not written: at most one entry per kind per minute is still written and carries `dropped`,
 * the number of events of that kind not written since the last one, and a counter left over is flushed a minute later
 * as an entry with `aggregate: true` (it stands only for the dropped events). Radar counts every entry as
 * 1 + dropped (an aggregate as dropped alone), so denial_burst sees every denial. At most cap + 60 + 60 entries per
 * kind per hour reach the file.
 */
// x402_mcp_refused (paidmcp.js): a paid MCP server's own answer refused (options that differ from what the client saw,
// another x402 version, an oversized challenge). Like x402_unsupported, never policy_denied: the server chooses what it
// answers, so these never count towards spend radar's denial_burst or a radar pause, and they have their own cap.
// outbound_refused (execute.js, paidmcp.js, since 1.5.0): the outbound guard refused an x402 / MPP merchant or a paid MCP
// server (a private, loopback, metadata or reserved address, a URL that is not https, a redirect, a host name that does
// not resolve to a public address). The owner sees it in
// the ledger, its export, `leeway-mcp radar` and the radar dashboard; never policy_denied and never counted by spend
// radar's rules: a redirect, or a name that moves to a private address, is the merchant's doing, as with x402_unsupported.
// The entry names the host and the class (`guard`) only, never a resolved address, path or query. Capped per class (laneOf).
// x402_client_failed (x402client.js, 1.11): the agent's own HTTP client reported that the merchant did not answer 2xx to
// the request it sent with a header x402_authorize signed (x402_authorize_outcome). The spend stays recorded (the
// merchant can settle the header until it expires); this entry is the failure the circuit breaker's failed_payments
// signal and spend radar count, as they count an x402_pay spend with outcome "failed". Once per authorized key.
// owner state (ownerstate.js, 1.5.2): a looser owner state held, confirmed or rejected, a first owner key accepted without
// confirmation, the owner state anchored on a used ledger or restored from its copy, the owner key file changed while a
// server ran. Not spends; `leeway-mcp ledger export` lists them like other events
export const OWNER_EVENT_KINDS = ['owner_change_held', 'owner_change_confirmed', 'owner_change_rejected', 'owner_key_anchored', 'owner_state_anchored', 'owner_state_changed', 'owner_state_restored', 'owner_state_reset', 'owner_key_file_changed', 'owner_change_withdrawn', 'owner_state_reset_accepted', 'owner_key_confirmed', 'owner_key_disowned', 'owner_trust_seen', 'owner_alert_sent', 'owner_limits_recorded', 'owner_loosen_queued', 'owner_loosen_cancelled', 'owner_loosen_applied', 'owner_policy_lock'];
const EVENT_KINDS = new Set(['policy_denied', 'x402_unsupported', 'x402_mcp_refused', 'x402_client_failed', 'outbound_refused', 'approval_requested', 'link_auth_failed', 'vote_refused', 'idempotency_refused', 'idempotency_commit_failed', ...OWNER_EVENT_KINDS]);
const EVENT_AGG_MS = 60_000;
// per-kind caps that differ from EVENT_MAX_PER_HOUR: `max` entries per lane and hour, and above it at most one entry per
// `aggMs` (the radar does not read these kinds, so the count of what was dropped need not arrive within a minute)
const EVENT_LIMITS = { outbound_refused: { max: OUTBOUND_REFUSED_MAX_PER_HOUR, aggMs: HOUR_MS } };
// kind (or kind + lane, see laneOf) -> { kind, extra, times, dropped, lastAgg, timer, max, aggMs }
const eventState = new Map();
// link_auth_failed is counted per guess budget (decisions.js): the owner's links and chat-client links each have their
// own cap, their own dropped counter and their own aggregate entries, every one of them naming its budget, so failures
// on chat-client links never reach the owner's budget, not even as an aggregate (red team AR-2).
// outbound_refused is counted per guard class (a flood of one class cannot hide another, every entry names its class),
// and every refusal of a host name in one lane ("name"): the cap then treats a name that resolves to a private address
// exactly like one that does not resolve (red team N6)
const laneOf = (kind, body) => (kind === 'link_auth_failed' ? (body?.by === CHAT_LINK ? 'chat' : 'owner')
  : kind === 'outbound_refused' ? (body?.stage === 'name' ? 'name' : body?.guard) : null);
const evState = (kind, lane = null) => {
  const k = lane ? `${kind}:${lane}` : kind;
  const lim = EVENT_LIMITS[kind];
  if (!eventState.has(k)) eventState.set(k, { kind, extra: !lane ? {} : kind !== 'outbound_refused' ? { budget: lane } : lane === 'name' ? { stage: 'name' } : { guard: lane }, times: [], dropped: 0, lastAgg: -Infinity, timer: null, max: lim?.max ?? EVENT_MAX_PER_HOUR, aggMs: lim?.aggMs ?? EVENT_AGG_MS });
  return eventState.get(k);
};
function appendEvent(e, st) {
  const dropped = st.dropped;
  if (dropped) e.dropped = dropped;
  return withLock(() => { if (!sync().lines) importLegacy(); const entry = appendEntry(e); st.dropped -= dropped; return entry; });
}
/**
 * The reasons a ledger entry keeps: at most three, in the decision's order. A policy-file rule's reason (`policy rule
 * "<name>": ...`) always has a place: the rules take slots first (up to three), the other reasons fill the rest in order.
 * Before, the first three were kept, so reasons the environment listed first (amounts, recipients, velocity: values a
 * merchant or agent can choose) could push the deciding rule out of the ledger and the export's policy_rules column.
 * With three or fewer reasons nothing changes. Each is cut by the caller (160 characters).
 */
export function ledgerReasons(reasons) {
  if (!Array.isArray(reasons)) return [];
  if (reasons.length <= 3) return reasons.slice();
  const isRule = (r) => typeof r === 'string' && r.startsWith('policy rule "');
  const keep = new Set();
  for (let i = 0; i < reasons.length && keep.size < 3; i++) if (isRule(reasons[i])) keep.add(i);
  for (let i = 0; i < reasons.length && keep.size < 3; i++) keep.add(i);
  return [...keep].sort((a, b) => a - b).map((i) => reasons[i]);
}

/** Writes the dropped-event counters as aggregate entries (also called by a timer a minute after events were dropped). */
export function flushDroppedEvents(now = Date.now(), { only = null } = {}) {
  const t = new Date(now).getTime();
  for (const st of only ? [only] : eventState.values()) {
    // a lane with a longer aggregation window (EVENT_LIMITS) is flushed by its own timer, or by a call made for it
    if (!only && st.aggMs > EVENT_AGG_MS && st.timer && t - st.lastAgg < st.aggMs) continue;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    if (!st.dropped) continue;
    try { const at = new Date(t).toISOString(); appendEvent({ at, day: dayOf(at), kind: st.kind, ...st.extra, aggregate: true }, st); st.lastAgg = t; } catch { /* best effort */ }
  }
}
export function recordEvent(kind, body = {}, now = Date.now()) {
  if (!EVENT_KINDS.has(kind)) return null;
  // an outbound_refused event names one of the guard's classes (a host name also `dns`: it did not resolve), or it is not written
  if (kind === 'outbound_refused' && !(GUARD_CLASSES.includes(body?.guard) || (body?.stage === 'name' && body?.guard === 'dns'))) return null;
  try {
    const t = new Date(now).getTime();
    const st = evState(kind, laneOf(kind, body));
    while (st.times.length && t - st.times[0] > HOUR_MS) st.times.shift();
    const over = st.times.length >= st.max;
    if (over && t - st.lastAgg < st.aggMs) {
      st.dropped++;
      if (!st.timer) {
        // a longer window flushes its own lane; the others keep flushing every lane at once, as before
        st.timer = setTimeout(() => { st.timer = null; if (st.aggMs > EVENT_AGG_MS) flushDroppedEvents(Date.now(), { only: st }); else flushDroppedEvents(); }, st.aggMs);
        st.timer.unref?.();
      }
      return null;
    }
    if (over) st.lastAgg = t; else st.times.push(t);
    const at = new Date(t).toISOString();
    const e = { at, day: dayOf(at), kind, ...st.extra };
    if (body.usd != null && Number.isFinite(Number(body.usd))) e.usd = round(Number(body.usd));
    if (body.counterparty) e.counterparty = cpText(body.counterparty);
    if (typeof body.approval === 'string' && /^[0-9A-F]{6,16}$/i.test(body.approval)) e.approval = body.approval.toUpperCase();
    if (body.decision === 'approve' || body.decision === 'deny') e.decision = body.decision;
    if (body.by) e.by = String(body.by).replace(/[\u0000-\u001f]/g, ' ').slice(0, 64);
    // team approvals (vote_refused): the approver (or Telegram user) whose vote was refused, the request and why
    if (typeof body.approver === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(body.approver)) e.approver = body.approver;
    if (typeof body.target === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.target) && e.approval == null) e.target = body.target;
    if (typeof body.subject === 'string' && SUBJECTS.includes(body.subject)) e.subject = body.subject;
    if (typeof body.reason === 'string' && body.reason) e.reason = body.reason.replace(/[\u0000-\u001f]/g, ' ').slice(0, 160);
    for (const k of ['expiresAt', 'useBy']) if (body[k] && Number.isFinite(Date.parse(body[k]))) e[k] = new Date(Date.parse(body[k])).toISOString();
    // a delayed identity loosening (1.15, ownerstate.js): the wait it started, or the cancel of that wait
    if ((kind === 'owner_loosen_queued' || kind === 'owner_loosen_cancelled') && body.identity === true) e.identity = true;
    // the wait's proof (ownerstate.js identityWaitPayload): signed by the owner identity that may confirm the change, so a
    // wait counts only when that identity started it (the reader verifies it)
    // an owner-state reset accepted with the owner key (review 3, R3-M1, ownerstate.js acceptOwnerReset): the key and its
    // signature over the reset accepted, which the reader verifies
    if (kind === 'owner_state_reset_accepted' && body.acceptProof && typeof body.acceptProof === 'object' && typeof body.acceptProof.key === 'string' && /^[A-Za-z0-9+/]{1,200}={0,2}$/.test(body.acceptProof.key) && WAIT_SIG_RE.owner.test(String(body.acceptProof.sig ?? ''))) e.acceptProof = { key: body.acceptProof.key, sig: body.acceptProof.sig };
    if (kind === 'owner_loosen_queued' && body.identity === true && body.waitProof && typeof body.waitProof === 'object' && (body.waitProof.via === 'owner' || body.waitProof.via === 'telegram') && typeof body.waitProof.sig === 'string' && WAIT_SIG_RE[body.waitProof.via].test(body.waitProof.sig)) e.waitProof = { via: body.waitProof.via, sig: body.waitProof.sig };
    // a paid MCP request (approval_requested, 1.11): the hash of its terms without the pins, the agent included (execute.js
    // gate). approvals.js voidApproval settles an approval only for these recorded terms; older versions ignore the field
    if (kind === 'approval_requested' && typeof body.termsHash === 'string' && /^[0-9a-f]{64}$/.test(body.termsHash)) e.termsHash = body.termsHash;
    // a paid MCP request (1.12): its terms hash, the server and price pin keys and the pins it was asked against
    // (paidMcpRecord), which the owner-approved parameters are the hash of (execute.js paidMcpApprovalParams): approvals.js
    // settles it when an approved payment moves those pins (voidMovedPins) or when it is refused for other pins
    // (voidApproval). Older versions ignore the field (1.11 reads only a top-level termsHash, never written with it)
    if (kind === 'approval_requested' && body.paidMcp) { const pm = paidMcpRecord(body.paidMcp); if (pm) e.paidMcp = pm; }
    if (Array.isArray(body.reasons)) e.reasons = ledgerReasons(body.reasons).map((r) => String(r).replace(/[\u0000-\u001f]/g, ' ').slice(0, 160));
    // x402 Trust Index: the facts the decision saw, with the index's status and, when it could not be read, why
    // (normalised like a spend entry's action.x402Index), so a refusal or an approval request records every use
    // an approval request whose value could not be priced (1.9.0): usd stays 0 for older readers, this says it is unknown
    if (kind === 'approval_requested' && body.unpriced === true) e.unpriced = true;
    // x402_client_failed: the HTTP status the agent's client reported (0: no answer)
    if (kind === 'x402_client_failed' && Number.isInteger(body.httpStatus) && body.httpStatus >= 0 && body.httpStatus <= 599) e.httpStatus = body.httpStatus;
    if ((kind === 'policy_denied' || kind === 'approval_requested') && body.x402Index) { const ix = normIndexFacts(body.x402Index); if (ix) e.x402Index = ix; }
    // the x402 pay-to check that refused or parked it (LEEWAY_X402_PAYTO_CHECK): its code, for the export and radar
    if ((kind === 'policy_denied' || kind === 'approval_requested') && PAYTO_CODES.has(body.payToCheck)) e.payToCheck = body.payToCheck;
    // recipient screening hits, structured (sanctions.js): the radar reads these, never the reason text
    const listed = Array.isArray(body.sanctioned) ? body.sanctioned.filter((h) => h && /^0x[0-9a-f]{40}$/.test(String(h.address)) && typeof h.list === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(String(h.list_date))).slice(0, 10) : [];
    if (listed.length) e.sanctioned = listed.map((h) => ({ address: String(h.address), list: String(h.list).replace(/[\u0000-\u001f]/g, ' ').slice(0, 64), list_date: String(h.list_date), ...(h.kind === 'malicious' && { kind: 'malicious' }) }));
    Object.assign(e, cleanMeta(body));
    // an owner state anchored on a ledger that held only setup records (1.9.0, ownerstate.js ownerRecordsOnly): how many
    // of each kind it held, and the seq of the last one, so the exemption stays visible after the start log (doctor)
    if (kind === 'owner_state_anchored' && body.setupExempt && typeof body.setupExempt === 'object') { const x = body.setupExempt, n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0); e.setupExempt = { upstream: n(x.upstream), adopted: n(x.adopted), agents: n(x.agents), through: n(x.through) }; }
    // anchored at the first start after an upgrade from leeway-mcp 1.5.1 or earlier (1.9.0, ownerstate.js pre152Why)
    if (kind === 'owner_state_anchored' && body.upgradedFromPre152 === true) e.upgradedFromPre152 = true;
    // the limits in force (1.9.0, ownertrust.js compactBound): numbers, flags and short lists only
    // a policy lock (1.15, policylock.js): the signed lock body as given (the reader verifies it); a lock entry without it is not written
    if (kind === 'owner_policy_lock') { let b = null; try { b = body.policyLock && typeof body.policyLock === 'object' ? JSON.parse(JSON.stringify(body.policyLock)) : null; } catch { b = null; } if (!b || JSON.stringify(b).length > 4096) return null; e.policyLock = b; }
    if (kind === 'owner_limits_recorded' && body.bound && typeof body.bound === 'object') { try { const b = JSON.parse(JSON.stringify(body.bound)); if (JSON.stringify(b).length <= 8192) e.bound = b; } catch { /* not written */ } }
    if (typeof body.agentId === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(body.agentId)) e.agentId = body.agentId;
    // a refusal of a host name carries a random salt: the agent's ledger_export shows such a row without its class, and
    // without the salt the class cannot be found again by hashing candidate entries against the exported entry_hash
    if (kind === 'outbound_refused') { e.guard = body.guard; if (body.stage === 'name') { e.stage = 'name'; e.salt = randomBytes(8).toString('hex'); } }
    return appendEvent(e, st);
  } catch { return null; }
}

/**
 * The ledger as one verified snapshot: the file is read once, its chain checked, and the parsed entries returned
 * only when every line verifies (radar computes nothing from a ledger that does not). `rewind` reports a ledger that
 * went backwards (see ledgerRewind): the chain itself still verifies, so it is shown as a warning, not a refusal.
 * @returns {{ok: boolean, entries: object[], count: number, head: string, file: string, firstBadSeq?: number, error?: string, rewind: {rewound: boolean, detail?: string}}}
 */
export function ledgerSnapshot({ readOnly = false } = {}) {
  // the incremental verifier's entries when it covers the whole file (as verifyLedger): every line was chain-checked when
  // it was ingested, and the bytes read again now must hash to what was ingested (liveEntries); fresh objects (callers may
  // change them). Otherwise the line-by-line read below decides
  try {
    const c = sync(); // never readLog() here: it may import a pre-0.6 ledger (a write), which this read never does
    if (c.lines && c.chainOk && !c.pend && c.vN === c.lines) {
      const entries = liveEntries(c, 0, c.vN, c.vEnd, c.size, c.digest.copy().digest('hex'), { fresh: true });
      let rewind = { rewound: false };
      try { rewind = readOnly ? rewindOf(sync(), readMark()) : ledgerRewind(); } catch { /* best effort */ }
      return { ok: true, entries, count: c.lines, head: c.prevHash, file: logFile, rewind };
    }
  } catch { /* changed meanwhile, or unreadable: the full read below reports it */ }
  let lines, problem;
  try { ({ lines, problem } = readLinesP()); } catch (e) { return { ...unreadable(e), entries: [], count: 0, unreadable: true, rewind: { rewound: false } }; }
  if (problem) return { ok: false, entries: [], count: lines.length, firstBadSeq: 1, error: segmentProblem(problem), head: GENESIS, file: logFile, rewind: { rewound: false } };
  // read-only callers (`session suggest`): an empty log next to a pre-0.6 ledger.json is reported, never imported (the
  // import is a write), and the rewind check reads the cache as it is (readLog would import it too)
  if (readOnly && !lines.length && legacyEntries().length) return { ok: false, legacyOnly: true, entries: [], count: 0, head: GENESIS, file: logFile, error: 'only a pre-0.6 ledger.json', rewind: { rewound: false } };
  const out = [];
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e = null;
    try { if (!overlong(lines[i])) e = JSON.parse(lines[i]); } catch { /* reported below */ } // MAX_LINE as in ingest (red team AE)
    const why = lineProblem(e, lines[i], i + 1, prev);
    if (why) return { ok: false, entries: [], count: lines.length, firstBadSeq: i + 1, error: why, head: prev, file: logFile, rewind: { rewound: false } };
    prev = e.hash;
    out.push(e);
  }
  let rewind = { rewound: false };
  try { rewind = readOnly ? rewindOf(sync(), readMark()) : ledgerRewind(); } catch { /* best effort */ }
  return { ok: true, entries: out, count: lines.length, head: prev, file: logFile, rewind };
}

/**
 * Every line of the ledger with its own chain status, read past the first break: for `leeway-mcp ledger export
 * --allow-broken` only (a forensic copy of a ledger that fails verification, every row marked). The same per-line check
 * as verifyLedger and ledgerSnapshot (lineProblem); after a bad line the chain is followed from the hash that line
 * claims, so one edited line does not mark every later one as broken (later lines are still only "unanchored": nothing
 * ties them to the start of the ledger any more). Never used to decide anything: spending stays stopped while the
 * ledger fails verification.
 * @returns {{ok: boolean, items: {line: number, entry: object|null, problem: string|null, lineSha256: string}[], count: number, firstBadSeq: number|null, error: string|null, verifiedThrough: {seq: number, hash: string}, file: string}}
 */
export function ledgerAudit() {
  let lines;
  try { lines = readLines(); } catch (e) { return { ...unreadable(e), items: [], count: 0, verifiedThrough: { seq: 0, hash: GENESIS } }; }
  const items = [];
  let prev = GENESIS, firstBad = null, through = { seq: 0, hash: GENESIS };
  for (let i = 0; i < lines.length; i++) {
    let e = null;
    try { if (!overlong(lines[i])) e = JSON.parse(lines[i]); } catch { /* reported below */ }
    const problem = lineProblem(e, lines[i], i + 1, prev);
    if (problem && !firstBad) firstBad = { seq: i + 1, error: problem };
    const obj = e && typeof e === 'object' && !Array.isArray(e) ? e : null;
    if (!firstBad) through = { seq: i + 1, hash: e.hash };
    items.push({ line: i + 1, entry: obj, problem, lineSha256: createHash('sha256').update(lines[i]).digest('hex') });
    prev = obj && typeof obj.hash === 'string' ? obj.hash : null;
  }
  return { ok: !firstBad, items, count: lines.length, firstBadSeq: firstBad?.seq ?? null, error: firstBad?.error ?? null, verifiedThrough: through, file: logFile };
}

/**
 * The ledger as the cache has verified it (the incremental verifier: every line chain-checked once when ingested,
 * rewrites caught by identity, tail and background re-hash; docs/design/incremental-ledger.md), in the shape of
 * ledgerSnapshot() plus `gen` (changes whenever the cache starts over), `n` (the verified entries) and `entriesFrom(i)`:
 * the verified entries from index i to n. The cache keeps no entries (pushVerified): they are read again from the file
 * when asked for, the new ones only on the spend radar's pass after an append (its index keeps what its rules need).
 * Reading throws when the file no longer holds what was verified (liveEntries); the cache then starts over.
 */
export function ledgerLive() {
  const c = readLog();
  if (rv.failed) return { ok: false, unreadable: true, gen: c.gen, entries: [], count: c.lines, firstBadSeq: 0, error: `the ledger could not be read in full to re-verify it (${rv.failed.error} since ${rv.failed.at}); another process may hold a lock on it`, head: c.prevHash, file: logFile, rewind: { rewound: false } };
  if (!c.chainOk) return { ok: false, gen: c.gen, entries: [], count: c.lines, firstBadSeq: c.bad?.seq ?? c.lines, error: c.bad?.error ?? 'line is not valid JSON', head: c.prevHash, file: logFile, rewind: { rewound: false } };
  let rewind = { rewound: false };
  try { rewind = rewindNow(c); } catch { /* best effort */ }
  // what was verified as of this call: n entries ending at byte `end`, and the digest of the `size` bytes ingested
  const n = c.vN, end = c.vEnd, size = c.size, digest = c.digest.copy().digest('hex');
  const from = (i) => liveEntries(c, Math.max(0, Math.min(n, i | 0)), n, end, size, digest);
  let copy = null;
  return { ok: true, gen: c.gen, n, count: n, head: c.prevHash, file: logFile, rewind, entriesFrom: from, get entries() { return (copy ??= from(0)); } };
}
// The verified entries [from, n) of cache `c`, read again from the file (ledgerLive). What is read must be what was verified,
// or it is not used: from the start, the `size` bytes read must hash to the cache's running digest (then they are the bytes
// that were ingested and chain-checked); from a later entry, each line must be the canonical JSON of an entry with the seq
// and the chain hash the cache recorded for it (hashOf over the entry read). Fail closed: any other content, a short read
// or a different line count throws, and the cache starts over at once (the next sync() re-reads and re-verifies the file,
// and the background re-hash listeners, the radar, are told). A spend comes back as the object the day totals hold.
function liveEntries(c, from, n, end, size, digest, { fresh = false } = {}) {
  if (from >= n) return [];
  const fail = (why) => {
    if (cache === c) {
      c.invalid = true;
      try { sync(); } catch { /* the next call re-reads */ }
      for (const fn of rv.listeners) { try { fn(); } catch { /* never breaks the check */ } }
    }
    throw Object.assign(new Error(`the ledger changed after it was verified (${why}): it is read and verified again`), { code: 'ELEDGERCHANGED' });
  };
  const start = from === 0 ? 0 : c.vOff[from], stop = from === 0 ? size : end;
  const whole = from === 0;
  // read in chunks (a large ledger is never held whole, docs/LEDGER-SCALE.md), the logical ledger (segments, then the
  // active file); the whole-prefix digest is compared once every byte was read, and nothing is returned before
  let L;
  try { L = openLedger(c, { strict: true }); } catch (e) { return fail(`read failed: ${e?.code ?? e?.message}`); }
  if (!L) return fail('read failed: ENOENT');
  const h = whole ? createHash('sha256') : null;
  const out = [], limit = end - start, total = stop - start;
  // one buffer for the whole read (a buffer per chunk is external memory the GC has to account for: on a large ledger
  // that made the read cost twice the CPU); the part of a line left at its end is moved to its start
  const buf = Buffer.allocUnsafe(Math.max(1, Math.min(total, INGEST_CHUNK)));
  let k = from, got = 0, carry = 0;
  try {
    while (got < total) {
      let read;
      try { read = L.readInto(buf.subarray(carry), start + got, Math.min(buf.length - carry, total - got)); } catch (e) { return fail(`read failed: ${e?.code ?? e?.message}`); }
      if (!read) break;
      h?.update(buf.subarray(carry, carry + read));
      const bufStart = got - carry; // offset (from `start`) of the first byte of buf
      const avail = carry + read;
      got += read;
      let p = 0;
      for (;;) {
        if (bufStart + p >= limit) { p = avail; break; }
        const q = buf.indexOf(0x0a, p);
        if (q < 0 || q >= avail) break;
        if (bufStart + q >= limit) return fail('a verified line is not where it was');
        const line = buf.toString('utf8', p, q);
        p = q + 1;
        if (!line.trim()) continue;
        if (k >= n) return fail('more lines than were verified');
        let e = null;
        try { if (!overlong(line)) e = JSON.parse(line); } catch { /* below */ }
        // the whole-prefix digest is checked below: these are the verified lines themselves; otherwise each is checked against its hash
        if (!e || typeof e !== 'object' || e.seq !== k + 1 || e.hash !== verifiedHash(c, k) || (!whole && (!hashMatches(e) || !canonicalOk(e, line)))) return fail(`entry ${k + 1}`);
        out.push(fresh ? e : spendObject(c, e) ?? e);
        k++;
      }
      carry = avail - p;
      if ((carry > MAX_LINE + 1 || carry === buf.length) && bufStart + p < limit) return fail('a verified line is not where it was');
      if (carry) buf.copyWithin(0, p, avail);
    }
  } finally { L.close(); }
  if (got !== total) return fail('shorter than what was verified');
  if (carry && got - carry < limit) return fail('a verified line is not where it was');
  if (whole && h.digest('hex') !== digest) return fail('bytes differ from the ones verified');
  if (from + out.length !== n) return fail('fewer lines than were verified');
  return out;
}
// the object the day totals hold for verified spend `e` (same seq), so the radar's index and the cache share it, or null
function spendObject(c, e) {
  if (typeof e.valueUsd !== 'number') return null;
  const list = c.byDay.get(e.day);
  if (!list) return null;
  let a = 0, b = list.length;
  while (a < b) { const m = (a + b) >> 1; if (list[m].seq < e.seq) a = m + 1; else b = m; }
  return list[a]?.seq === e.seq && list[a].hash === e.hash ? list[a] : null;
}

/* ---------------- radar pause (LEEWAY_RADAR_PAUSE_ON) ---------------- */
// A radar rule listed in LEEWAY_RADAR_PAUSE_ON fired: for LEEWAY_RADAR_PAUSE_MIN minutes every decision that would be
// `allow` becomes `needs_approval` (micro-payments, grants and budget sessions included). Tighten-only: a pause never
// turns a deny or needs_approval into anything else, and an owner approval still works. Kept in this process's memory
// (a running server never forgets it, whatever the files say), as a radar_pause entry in the hash-chained ledger (every
// process reads it; removing it breaks the chain) and in ledger.pause.json; a pause in any of them counts, so editing
// or deleting the file can only add one, never lift one.
const pauseFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.pause.json');
let pauseMem = null;
let pauseIgnoreSeq = null; // tests (_clearRadarPause): pause entries up to this seq are ignored
let pauseFileCache = { mtimeMs: -1, size: -1, value: null };
function filePause() {
  try {
    const st = fs.statSync(pauseFile);
    if (st.mtimeMs !== pauseFileCache.mtimeMs || st.size !== pauseFileCache.size) {
      const d = JSON.parse(fs.readFileSync(pauseFile, 'utf8'));
      pauseFileCache = { mtimeMs: st.mtimeMs, size: st.size, value: d && Number.isFinite(Date.parse(d.until)) ? { until: new Date(Date.parse(d.until)).toISOString(), rules: Array.isArray(d.rules) ? d.rules.map(String).slice(0, 20) : [], seqs: Array.isArray(d.seqs) ? d.seqs.filter(Number.isInteger).slice(0, 50) : [] } : null };
    }
    return pauseFileCache.value;
  } catch { return null; }
}
/** The radar pause in force at `now`, or null. */
export function radarPause(now = Date.now()) {
  const t = new Date(now).getTime();
  let fromLedger = null;
  try { const c = readLog(); fromLedger = c.pause && !(pauseIgnoreSeq != null && c.pause.seq <= pauseIgnoreSeq) ? c.pause : null; } catch { /* unreadable ledger: memory and file still count */ }
  const live = [pauseMem, filePause(), fromLedger].filter((p) => p && t < Date.parse(p.until));
  if (!live.length) return null;
  live.sort((a, b) => Date.parse(b.until) - Date.parse(a.until));
  return { until: live[0].until, rules: [...new Set(live.flatMap((p) => p.rules))], seqs: [...new Set(live.flatMap((p) => p.seqs))].slice(0, 50) };
}
/** Starts (or extends, never shortens) the radar pause. Called by radar.js when a rule in LEEWAY_RADAR_PAUSE_ON fires. */
export function setRadarPause({ rules = [], minutes, seqs = [] }, now = Date.now()) {
  const t = new Date(now).getTime();
  if (!(minutes > 0)) return radarPause(t);
  const until = new Date(t + minutes * 60_000).toISOString();
  const cur = radarPause(t);
  const next = { until: cur && Date.parse(cur.until) > Date.parse(until) ? cur.until : until, rules: [...new Set([...(cur?.rules ?? []), ...rules.map(String)])], seqs: [...new Set([...(cur?.seqs ?? []), ...seqs.filter(Number.isInteger)])].slice(-50), at: new Date(t).toISOString() };
  pauseMem = next;
  try { withLock(() => { if (!sync().lines) importLegacy(); appendEntry({ at: next.at, day: dayOf(next.at), kind: 'radar_pause', until: next.until, rules: next.rules, seqs: next.seqs.slice(-20) }); }); } catch { /* memory and the file still hold it */ }
  try { fs.mkdirSync(path.dirname(pauseFile), { recursive: true }); fs.writeFileSync(pauseFile, JSON.stringify(next)); } catch { /* memory still holds it */ }
  return radarPause(t);
}
/** Tests only: forget the in-memory pause and remove the pause file. */
export function _clearRadarPause() { pauseMem = null; try { pauseIgnoreSeq = sync().lines; } catch { /* none */ } pauseFileCache = { mtimeMs: -1, size: -1, value: null }; try { fs.rmSync(pauseFile, { force: true }); } catch { /* none */ } }

/* ---------------- stop switch (leeway-mcp stop / resume, Telegram /stop, /resume) ---------------- */
// Anyone may stop spending (it only tightens): a `spend_stop` entry in the hash-chained ledger, read by every process that
// shares the ledger at its next decision, so the stdio server, the HTTP server, the Firewall and the MCP gateway stop
// together without a restart. Removing the entry breaks the hash chain (and a broken or rewound ledger stops spending on
// its own). A stop is lifted only by a `spend_resume` entry whose proof verifies: the owner key in force, or the Telegram
// owner chat; unsigned only where owner actions need no proof (no owner key and LEEWAY_UNKEYED_OWNER set). A resume names
// the stop it lifts by seq and entry hash, so it lifts that stop and every one before it, on this ledger only; a stop
// written after it needs a resume of its own. A stop with `until` lifts itself at that time.
const STOP_BY_RE = /^[a-z0-9][a-z0-9:_.@-]{0,47}$/i;
// the Telegram message a stop or resume was made from (red team R1 P2-2): { chat, msg }, so a re-delivered update is not
// acted on twice, in any process, after any restart
// A tag counts only with `att`: an attestation under the bot token over (chat, message id, kind), which the process that
// handled the Telegram message makes and an agent without the token cannot (red team R2-2: a planted message id used to
// silence every later /stop). Without a token here no tag is written
function tgTag(t) {
  if (!t || typeof t !== 'object') return {};
  const chat = String(t.chat ?? ''), msg = Number(t.msg);
  if (!(/^-?\d{1,20}$/.test(chat) && Number.isSafeInteger(msg) && msg > 0)) return {};
  return { tg: { chat, msg, ...(Number.isSafeInteger(t.from) && t.from > 0 && { from: t.from }), ...(typeof t.att === 'string' && /^[A-Za-z0-9+/=]{20,64}$/.test(t.att) && { att: t.att }) } };
}
const tgCmdPayload = (chat, msg, kind) => ({ v: 'leeway-telegram-command-1', chat: String(chat), msg: Number(msg), kind });
function tgStamp(t, kind) {
  const x = tgTag(t).tg;
  const att = x ? attestTelegram(tgCmdPayload(x.chat, x.msg, kind)) : null;
  // `from` (1.11, the stop card): the Telegram user id of who pressed it, display only (not attested, never matched). A
  // stop-card press is recorded with its chat, message and presser even where this process cannot attest (a held
  // Telegram owner chat): nothing matches a stop-card tag, it only says who pressed
  if (!att) return kind === 'stop-card' && x ? { tg: { chat: x.chat, msg: x.msg, ...(x.from && { from: x.from }) } } : {};
  return { tg: { chat: x.chat, msg: x.msg, ...(x.from && { from: x.from }), att } };
}
/**
 * The ledger seq of the stop (kind 'stop') or resume (kind 'resume') that this exact Telegram message (chat, message id)
 * already made, or 0. Only entries whose tag attestation verifies under the bot token in force count, and only an exact
 * id match (red team R2-2).
 */
export function telegramCommandSeen(chat, msg, kind) {
  let c;
  try { c = readLog(); } catch { return 0; }
  const want = attestTelegram(tgCmdPayload(chat, msg, kind));
  if (!want) return 0;
  const hit = (kind === 'stop' ? c.stops : c.resumes).find((x) => x.tg && x.tg.chat === String(chat) && x.tg.msg === Number(msg) && x.tg.att === want);
  return hit ? hit.seq : 0;
}
// with an owner key, or an owner key file this process did not load (created after it started: its key is pinned at
// start), a Telegram attestation does not lift a stop (red team R1 P2-1, R2-5)
const telegramResumeBarred = () => ownerKeyConfigured() || ownerKeyFileWaiting();
/** The most a revoke may cost (fee included) to pass while spending is stopped; above it the owner decides (red team R1 P3-1). */
export const STOP_REVOKE_MAX_USD = 1;
/** How many revokes may pass a stop without the owner, per stop (red team R1 P3-1). */
export const STOP_REVOKES_PER_STOP = 10;
const stopText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
/** The payload a resume proof signs: the stop it lifts (seq and ledger entry hash) and when. */
export const resumePayload = ({ upTo, upToHash, at }) => ({ v: 'leeway-spend-resume-1', upTo, upToHash, at });
const resumeChecked = new Map(); // `${resume seq}:${hash}:${owner trust tag}` -> boolean (an Ed25519 check per decision is wasteful)
function resumeValid(c, r) {
  const stop = c.stops.find((s) => s.seq === r.upTo);
  if (!stop || stop.hash !== r.upToHash || !(r.seq > r.upTo)) return false;
  if (r.proof == null) return !ownerProofRequired();
  // with an owner key, only the owner key lifts a stop: a Telegram attestation (the bot token, which an agent that reads the
  // MCP client config has) counts for nothing there
  if (r.proof.via === 'telegram' && telegramResumeBarred()) return false;
  // probation in the key: a resume refused while the key was on probation counts once it is confirmed (RT1-1)
  const k = `${r.seq}:${r.hash}:${ownerTrustTag()}:${probationBinds(r.proof) ? 'p' : ''}`;
  if (!resumeChecked.has(k)) { if (resumeChecked.size > 256) resumeChecked.clear(); resumeChecked.set(k, verifyProof(resumePayload({ upTo: r.upTo, upToHash: r.upToHash, at: r.at }), r.proof)); }
  return resumeChecked.get(k);
}
// the stop copies outside the state folder (anchorstore.js), default ledger only (like the head copies); read again only
// when one of the files changed (size or mtime)
let stopCopyCache = { key: null, value: [] };
let stopCopyPaths = null;
function stopCopies() {
  if (!HWM_ON) return [];
  stopCopyPaths ??= stopCopyFiles(logFile);
  const key = stopCopyPaths.map((f) => { try { const st = fs.statSync(f); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; } }).join('|');
  if (key !== stopCopyCache.key) stopCopyCache = { key, value: readStopCopies(logFile) };
  return stopCopyCache.value;
}
/**
 * The stop in force at `now`, or null: `{ since, seq, hash, by, reason, until, count, resumedUpTo }` where seq/hash name the
 * latest stop still in force (the one a resume must name), `until` is null unless every stop in force is timed.
 */
export function spendStop(now = Date.now()) {
  let c;
  try { c = readLog(); } catch { return null; } // an unreadable ledger stops spending through the ledger checks
  return stopIn(c, now);
}
// spendStop over a ledger state already read (evaluate's own read: no second pass over the file per decision)
function stopIn(c, now) {
  if (!c.stops.length && !stopCopies().length) return null;
  const t = new Date(now).getTime();
  let lifted = -1;
  for (const r of c.resumes) if (r.upTo > lifted && resumeValid(c, r)) lifted = r.upTo;
  const live = c.stops.filter((s) => s.seq > lifted && !(s.until && t >= Date.parse(s.until)));
  // a stop the copies outside the state folder hold that this ledger no longer has (cut back or rebuilt to before it, and
  // then perhaps accepted by an owner-state reset): it still holds. Resuming restores it in the ledger first (resumeSpending)
  const lost = stopCopies().filter((x) => !(x.until && t >= Date.parse(x.until)) && !c.stops.some((s) => s.seq === x.seq && s.hash === x.hash));
  // a stop only the copies hold reads as a full stop (the copies keep no mode: stricter)
  if (lost.length) { const x = lost.sort((a, b) => b.seq - a.seq)[0]; return { since: x.at, lastAt: x.at, seq: x.seq, hash: x.hash, ...stopShown(x), until: x.until, count: live.length + 1, fromCopy: true, mode: 'full' }; }
  if (!live.length) return null;
  const last = live[live.length - 1];
  const timed = live.every((s) => s.until);
  // a resume that names the latest stop in force and that this process does not accept, whatever the reason (red team R1
  // P2-1, R2-5): here the stop holds, but a process with another configuration (the bot token, no owner key loaded yet,
  // the unkeyed opt-out) may treat spending as resumed. Reported, never obeyed
  const unv = c.resumes.filter((r) => r.upTo >= last.seq && r.seq > r.upTo && c.stops.some((s) => s.seq === r.upTo && s.hash === r.upToHash)).at(-1);
  // the agent's own stop (stop_spending) never hides why someone else stopped: the latest stop in force not written by the
  // agent is the one shown (seq, hash and lastAt stay the latest stop's: the one a resume names)
  const shown = live.findLast((s) => s.by !== AGENT_STOP_BY) ?? last;
  const byAgent = live.filter((s) => s.by === AGENT_STOP_BY).length;
  // reduce-only (1.15) only while every stop in force is a reduce-only stop: one full stop makes the mode full
  const mode = live.every((s) => s.mode === REDUCE_MODE) ? REDUCE_MODE : 'full';
  return { since: live[0].at, lastAt: last.at, seq: last.seq, hash: last.hash, ...stopShown(shown), mode, until: timed ? live.map((s) => s.until).sort().at(-1) : null, count: live.length, ...(byAgent && { byAgent }), ...(lifted >= 0 && { resumedUpTo: lifted }), ...(unv && { unverifiedResume: { seq: unv.seq, at: unv.at, by: unv.by, via: unv.proof?.via ?? 'unsigned', upTo: unv.upTo, why: rejectedWhy(unv) } }) };
}
// why this process does not accept a resume (stopIn's unverifiedResume)
function rejectedWhy(r) {
  if (r.proof?.via === 'telegram') {
    if (ownerKeyConfigured()) return 'an owner key is set here, so a Telegram resume does not count; a server started before the key was created may still obey it until it restarts';
    if (ownerKeyFileWaiting()) return 'an owner key file exists, so a Telegram resume does not count here; a server started before the key may still obey it until it restarts';
    if (!telegramCanAttest()) return 'this process has no bot token, so it cannot check the Telegram attestation; processes that hold the token may treat spending as resumed';
    return 'its Telegram attestation does not verify under the bot token here';
  }
  if (r.proof == null) return 'it is unsigned; a process run with the unkeyed opt-out (LEEWAY_UNKEYED_OWNER) would accept it';
  if (r.proof?.via === 'owner' && probationBinds(r.proof)) return 'it is signed with the owner key in force, which is on probation here: a key on probation lifts no stop until it is confirmed';
  return 'its owner signature does not verify under the owner key here; a process with another owner key may accept it';
}
/** The stop's reason as the owner's tools show it: text whoever stopped wrote, labelled as such (not from Leeway). */
// an agent stop's reason (stop_spending) already carries AGENT_REASON_LABEL (stopShown): shown once, not labelled twice
export const stopReasonLabel = (s) => {
  if (!s?.reason) return '';
  const kind = stopReasonKind(s);
  if (kind === 'agent') return `reason: ${s.agentWritten ? s.reason : agentReasonShown(s.reason)}`;
  if (kind === 'leeway') return `${OWN_REASON_LABEL}: ${s.reason}`;
  return `reason given by ${s.by} (their words, not Leeway's): "${s.reason}"`;
};
/**
 * The ways this process's owner can resume (stopadvice.js resumeWays): with an owner key the Telegram chat only stops (red
 * team 1.9.0 pass 1, RT1-3); without one, only the ways this install has (hands-on review 1.9.0 final, D).
 */
export const resumeWaysHere = (fmt) => resumeWays({ keyed: ownerKeyConfigured(), optOut: unkeyedOwnerActions(), telegram: telegramCanAttest() && Boolean(String(process.env.LEEWAY_TELEGRAM_CHAT_ID ?? '').trim()) }, fmt);
/** The one-line reason a stopped spend carries. */
export const stopReason = (s) => { const w = resumeWaysHere(); return `spending is stopped${s.mode === REDUCE_MODE ? ' in reduce-only mode (only revokes and exits on the owner\'s exit list, LEEWAY_REDUCE_EXITS, are signed)' : ''} (${s.by} at ${String(s.since).slice(0, 16).replace('T', ' ')} UTC${s.reason ? `: ${s.reason}` : ''}${s.until ? `; lifts itself at ${s.until.slice(0, 16).replace('T', ' ')} UTC` : ''}): nothing is signed until ${s.until ? 'then, or until ' : ''}the owner resumes it (${w.length ? w.join(', or ') : `nothing on this install can resume it yet: ${NO_RESUME_WAY}`})`; };
/**
 * Whether an action may still pass the gate while spending is stopped: only a revoke (an ERC-20 approve(spender, 0)
 * that grants nothing). Cutting allowances is what an owner wants during an incident; it still goes through every other check.
 */
export const stopExempt = (action) => { const a = normAction(action && typeof action === 'object' ? action : {}); return a.type === 'revoke' && !(a.approvals > 0); };
/** Records a stop (anyone may: it only tightens). `minutes` > 0 makes it lift itself. Returns the entry's seq, hash and times. */
export function stopSpending(opts = {}, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    return stopLocked(opts, now);
  });
}
// stopSpending under the ledger lock (the circuit breaker writes its stop from appendEntry, where the lock is held).
// `breaker`: the signal that tripped and its evidence (ledger seqs), kept in the entry
function stopLocked({ by = 'cli', reason = '', minutes = null, tg = null, tgKind = 'stop', breaker = null, mode = 'full' } = {}, now = Date.now()) {
  const who = STOP_BY_RE.test(String(by)) ? String(by) : 'unknown';
  const why = stopText(reason, STOP_REASON_MAX);
  // never in the future (red team R2 I-3: a stop dated a year ahead made every /resume "sent before the stop")
  const t = Math.min(new Date(now).getTime(), Date.now());
  const at = new Date(t).toISOString();
  const until = Number(minutes) > 0 ? new Date(t + Math.min(Number(minutes), 366 * 24 * 60) * 60_000).toISOString() : null;
  // reduce-only (1.15): never for a circuit breaker trip, except the trading daily loss stop with
  // LEEWAY_TRADE_LOSS_STOP=reduce-only (tradeLossStop)
  const reduceOk = mode === REDUCE_MODE && (!breaker || breaker.signal === 'trade_loss');
  const e = appendEntry({ at, day: dayOf(at), kind: 'spend_stop', by: who, ...(why && { reason: why }), ...(until && { until }), ...tgStamp(tg, tgKind === 'stop-card' ? 'stop-card' : 'stop'), ...(breaker && { breaker }), ...(reduceOk && { mode: REDUCE_MODE }) });
  // the stop in force, outside the state folder too (a verified resume clears it). A later stop replaces it unless it
  // ends sooner: a stop already over, or a timed one while the copy holds one in force that lasts as long or longer, never
  // replaces it (red team R2-8)
  if (HWM_ON) {
    const clock = Date.now();
    const cur = stopCopies().filter((x) => !(x.until && clock >= Date.parse(x.until)));
    const over = until && clock >= Date.parse(until);
    const outlasted = until && cur.some((x) => !x.until || Date.parse(x.until) >= Date.parse(until));
    if (!over && !outlasted) writeStopCopies(logFile, { seq: e.seq, hash: e.hash, at, by: who, reason: why, until });
  }
  return { seq: e.seq, hash: e.hash, at, until, by: who, reason: why, mode: reduceOk ? REDUCE_MODE : 'full' };
}
/*
 * The loss-rate circuit breaker (breaker.js, docs/BREAKER.md, LEEWAY_BREAKER=on): after a spend or a refusal this process
 * wrote, under the ledger lock with the cache just synced (so every process's entries are in the windows), a signal over
 * its threshold writes a stop by `breaker`. Only evidence written after the owner's last resume counts, so a resume is
 * not undone by the evidence the owner already saw; a resume nobody could prove (resumeValid) does not reset it. Nothing
 * is written while a stop is in force. The owner is told by the append listener (breakeralert.js) of the process that tripped.
 * 1.11 (red team RT-2): entries other processes wrote are checked too (breakerCheckNow, which a server runs on a timer),
 * so a server trips on spends and refusals an older Leeway on the same folder wrote (one that runs its own settings),
 * not only at its own next write.
 */
let brkChecked = 0;
function breakerEval(c, now) {
  // while a stop is in force (any: the owner's, a timed self-stop, the breaker's) nothing is written and the evidence is
  // not marked checked: it is checked again once no stop is in force, so a stop that ends by itself (a timed self-stop)
  // or a resume that keeps the evidence does not leave it untripped until the next entry (red team 1.11 round 2, N1)
  if (stopIn(c, now)) return null;
  brkChecked = Math.max(brkChecked, c.brkEv ?? 0);
  const trip = breakerTrip(c.brk, { now, cutoff: resumeCutoff(c), dailyLimitUsd: policy.dailyLimitUsd, known: (cp) => configCpSet().has(normCounterparty(cp)), perAgent: policyMultiAgent() });
  if (!trip) return null;
  return stopLocked({ by: 'breaker', reason: `circuit breaker: ${trip.text}`, breaker: { signal: trip.signal, evidence: trip.seqs, ...(trip.agent && { agent: trip.agent }) } }, now);
}
function breakerAfter(c, entry) {
  if (!breakerConfig.enabled || !c?.chainOk) return;
  const spend = typeof entry.valueUsd === 'number' && (!entry.kind || entry.kind === 'mandate_used');
  if (!spend && entry.kind !== 'policy_denied') return;
  try { breakerEval(c, Date.now()); } catch { /* never breaks the write that triggered it: the next spend or refusal checks again */ }
}
/**
 * Checks the circuit breaker over the entries folded since the last check, whoever wrote them (another process, an
 * older Leeway on the same folder): a trip writes the stop as after this process's own write. Takes the ledger lock only
 * when there is something new to check. Returns the stop entry it wrote, or null. Never throws.
 */
export function breakerCheckNow(now = Date.now()) {
  if (!breakerConfig.enabled) return null;
  try {
    const c0 = sync();
    // nothing new, or a stop in force (the evidence stays pending: breakerEval): no lock taken
    if (!c0?.chainOk || !((c0.brkEv ?? 0) > brkChecked) || stopIn(c0, now)) return null;
    return withLock(() => { const c = sync(); return c?.chainOk ? breakerEval(c, now) : null; });
  } catch { return null; }
}
/**
 * Whether the owner is told about breaker stop `seq` (breakeralert.js), decided from the ledger so every process agrees:
 * at most BREAKER_ALERT_MAX breaker stops are told in any BREAKER_ALERT_WINDOW_MS, as the CLI's stop notifications
 * (red team 1.11 round 2, N3: a trip / resume loop must not flood the owner chat). {notify, suppressed}: `suppressed`
 * is how many breaker stops since the last one told were not (the next message says so).
 */
export const BREAKER_ALERT_MAX = 3;
export const BREAKER_ALERT_WINDOW_MS = 10 * 60_000;
export function breakerAlertPlan(seq) {
  let c;
  try { c = readLog(); } catch { return { notify: true, suppressed: 0 }; }
  const told = [];
  let skipped = 0;
  for (const s of c.stops.filter((x) => x.by === 'breaker' && x.seq <= seq).sort((a, b) => a.seq - b.seq)) {
    const t = Date.parse(s.at);
    const notify = told.filter((x) => t >= x && t - x < BREAKER_ALERT_WINDOW_MS).length < BREAKER_ALERT_MAX;
    if (s.seq === seq) return { notify, suppressed: notify ? skipped : 0 };
    if (notify) { told.push(t); skipped = 0; } else skipped++;
  }
  return { notify: true, suppressed: 0 };
}
// The breaker's evidence cutoff: the seq of the latest resume that verifies and lifted a breaker stop (0: none). A resume
// of another stop (the CLI's, Telegram's, the agent's own) leaves it where it was: the evidence the owner saw when lifting
// it was not the breaker's (red team R1 A-8). A resume lifts every stop up to the one it names (stopIn).
/*
 * Trading limits (trading.js, docs/TRADING_LIMITS.md, 1.14): the daily loss stop. Each signed trade's spend entry carries
 * `trade: { lossUsd }`, the value it gave away at the simulation's prices (never cut from the entry: ENTRY_KEEP). The
 * cache folds verified spend entries (ingest); the day's total counts only entries after the owner's last valid resume
 * of a trading daily loss stop (tradeResumeCutoff), so that resume is not undone by the losses the owner saw. Resuming
 * another stop (a refusal burst, an outflow spike) says nothing about losses and keeps the day's count. A reservation
 * (reserveSpend, claimMandate) carries its trade's loss (`tradeLoss`) and counts against the cap until it is recorded or
 * released (tradeRoom), so trades decided at the same moment cannot all pass against the same room.
 */
function tradeTag(t) {
  const n = Number(t?.lossUsd);
  return t && typeof t === 'object' && Number.isFinite(n) && n >= 0 && n <= 1e12 ? { lossUsd: Number(n.toFixed(6)) } : null;
}
function tradeLossOf(e) {
  if (!e || !((!e.kind || e.kind === 'mandate_used') && typeof e.valueUsd === 'number')) return null;
  const t = tradeTag(e.trade);
  if (!t || !(t.lossUsd > 0) || typeof e.at !== 'string' || !Number.isFinite(Date.parse(e.at))) return null;
  return { seq: e.seq, day: dayOf(e.at), usd: t.lossUsd };
}
/**
 * Today's (UTC) recorded trade losses: { usd, seqs }, counted after the owner's last valid resume of a stop Leeway wrote
 * (the breaker's or the trading loss stop's). null when the ledger cannot be trusted (the caller then holds the trade).
 */
export function tradeLossToday(now = Date.now()) {
  let c;
  try { c = readLog(); } catch { return null; }
  if (!c?.chainOk || ledgerDistrust(c)) return null;
  const day = dayOf(now), cut = tradeResumeCutoff(c);
  let usd = 0;
  const seqs = [];
  for (const x of c.tradeLoss) if (x.day === day && x.seq > cut) { usd += x.usd; seqs.push(x.seq); }
  return { usd: Number(usd.toFixed(6)), seqs };
}
/**
 * The trading daily loss stop: writes a stop by `breaker` (signal trade_loss, the evidence seqs) unless a stop is in force.
 * Only the owner resumes it, as every stop. `mode` 'reduce' (LEEWAY_TRADE_LOSS_STOP=reduce-only, 1.15): a reduce-only
 * stop. Returns the stop written, or null.
 */
export function tradeLossStop({ reason = '', evidence = [], mode = 'full', overReduce = false } = {}, now = Date.now()) {
  return withLock(() => {
    const c = sync();
    if (!c.lines) importLegacy();
    // a stop in force already: nothing to add, except a full stop over a reduce-only one (a rotation exit that crossed the
    // daily loss cap while the reduce-only stop held: reduceonly.js exitTradingCfg)
    const st = stopIn(sync(), now);
    if (st && !(overReduce && st.mode === REDUCE_MODE && mode !== REDUCE_MODE)) return null;
    return stopLocked({ by: BREAKER_STOP_BY, reason: `trading daily loss stop${mode === REDUCE_MODE ? ' (reduce-only)' : ''}: ${reason}`, mode: mode === REDUCE_MODE ? REDUCE_MODE : 'full', breaker: { signal: 'trade_loss', evidence: (Array.isArray(evidence) ? evidence : []).filter(Number.isInteger).slice(-16) } }, now);
  });
}
// The seq of the owner's last valid resume that lifted a trading daily loss stop (0: none), as resumeCutoff below.
function tradeResumeCutoff(c) {
  let k = 0, lifted = -1;
  for (const r of [...c.resumes].sort((a, b) => a.seq - b.seq)) {
    if (!(r.upTo > lifted) || !resumeValid(c, r)) continue;
    if (c.stops.some((s) => s.tradeLoss && s.seq > lifted && s.seq <= r.upTo)) k = r.seq;
    lifted = r.upTo;
  }
  return k;
}
/**
 * Under the ledger lock, with `claims` the reservations in flight: why a trade with a loss (`prior.trade`: { lossUsd,
 * dailyCapUsd }, trading.js applyTrade) may not be reserved now, or null. The day's recorded losses plus the losses of
 * the trades in flight plus this one may not go above the daily loss cap.
 */
function tradeRoom(prior, claims, t) {
  const loss = tradeTag(prior?.trade)?.lossUsd, cap = Number(prior?.trade?.dailyCapUsd);
  if (!(loss > 0) || prior?.trade?.dailyCapUsd == null || !Number.isFinite(cap)) return null;
  const c = cache ?? sync();
  if (!c?.chainOk || ledgerDistrust(c)) return 'trading limit (daily loss): today\'s trade losses could not be read from the ledger: refused rather than reserved without them; retry';
  const day = dayOf(t), cut = tradeResumeCutoff(c);
  const done = c.tradeLoss.filter((x) => x.day === day && x.seq > cut).reduce((a, x) => a + x.usd, 0);
  const open = claims.filter((x) => Number(x.tradeLoss) > 0 && Number.isFinite(Number(x.at)) && dayOf(Number(x.at)) === day).reduce((a, x) => a + Number(x.tradeLoss), 0);
  if (!(done + open + loss > cap + 1e-9)) return null;
  return `trading limit (daily loss): trades lost $${done.toFixed(2)} today (UTC) and trades in flight would lose $${open.toFixed(2)}, so this one (a loss of $${loss.toFixed(2)}) would go above the $${cap.toFixed(2)} daily loss limit (LEEWAY_TRADE_DAILY_LOSS_USD): refused, nothing was signed`;
}
const tradeClaimTag = (prior) => { const l = tradeTag(prior?.trade)?.lossUsd; return l > 0 ? { tradeLoss: l } : {}; };
function resumeCutoff(c) {
  let k = 0, lifted = -1;
  for (const r of [...c.resumes].sort((a, b) => a.seq - b.seq)) {
    if (!(r.upTo > lifted) || !resumeValid(c, r)) continue;
    if (c.stops.some((s) => s.by === 'breaker' && s.seq > lifted && s.seq <= r.upTo)) k = r.seq;
    lifted = r.upTo;
  }
  return k;
}
/**
 * Lifts the stop in force (and every stop before it) with a proof from `signer`: an owner private key (the CLI after the
 * passphrase), 'telegram' (the Telegram owner chat), or null where owner actions need no proof. Refused, and nothing
 * written, when nothing is stopped or the proof would not count.
 */
// `toReduce` (1.15, `leeway-mcp resume --reduce-only`): the full stops are lifted and a reduce-only stop takes their place.
// The reduce-only stop is written first, then the resume of the stops before it, under the same lock: there is no moment
// without a stop. The proof is the one a resume needs (the same payload: it lifts the same stops).
export function resumeSpending({ signer = null, by = 'cli', notBefore = null, tg = null, toReduce = false } = {}, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    let s = spendStop(now);
    if (!s) return { resumed: false, why: 'spending is not stopped' };
    if (toReduce && s.mode === REDUCE_MODE) return { resumed: false, why: 'the stop in force is reduce-only already: `leeway-mcp resume` lifts it' };
    // with an owner key, Telegram may stop but not resume (owner decision 8; red team R1 P2-1): the bot token is in the MCP
    // client config an agent with a shell can read
    if (signer === 'telegram' && telegramResumeBarred()) return { resumed: false, why: `an owner key is set${ownerKeyConfigured() ? '' : ' (created after this server started: restart it to load the key)'}: the Telegram owner chat can stop spending, but only the owner key lifts a stop (\`leeway-mcp resume\` in your own terminal, with the passphrase)` };
    // `notBefore`: when the resume was asked for (a Telegram message's date). One asked for before the latest stop in force
    // was written does not lift it (a queued or re-delivered /resume; red team R1 P2-2). Same second counts as before
    if (notBefore != null && !(Number(notBefore) > Date.parse(s.lastAt ?? s.since))) return { resumed: false, why: `the /resume was sent before the stop it would lift (stop ${s.seq} at ${String(s.lastAt ?? s.since).slice(0, 19).replace('T', ' ')} UTC): send /resume again if you mean it` };
    // a key on probation lifts no stop (red team 1.9.0 pass 1, RT1-1): refused before anything is signed or written
    if (signer && typeof signer === 'object' && probationBinds({ via: 'owner' })) return { resumed: false, why: `${PROBATION_RESUME}. ${PROBATION_HOW}` };
    const tgT = tgTag(tg).tg ?? null;
    const seen = tgT ? telegramCommandSeen(tgT.chat, tgT.msg, 'resume') : 0;
    if (seen) return { resumed: false, why: `Telegram message ${tgT.msg} was already acted on (resume at ledger entry ${seen})` };
    const at = new Date(Math.min(new Date(now).getTime(), Date.now())).toISOString();
    // a stop only the copies outside the state folder still hold (the ledger lost it): restored as a ledger entry first, so
    // the resume names an entry of this ledger
    if (s.fromCopy) {
      const r = appendEntry({ at, day: dayOf(at), kind: 'spend_stop', by: 'restored', reason: stopText(`restored from the copy outside the state folder (stop ${s.seq} by ${s.by}${s.reason ? `: ${s.reason}` : ''}); the ledger no longer had it`, STOP_REASON_MAX) });
      s = { ...s, seq: r.seq, hash: r.hash, fromCopy: false };
    }
    const payload = resumePayload({ upTo: s.seq, upToHash: s.hash, at });
    const proof = signer == null ? null : proofFor(signer, payload);
    if (signer != null && !proof) return { resumed: false, why: signer === 'telegram' ? 'the Telegram owner chat is not trusted by this server (no bot token, or a chat the owner state does not hold)' : 'no proof could be made' };
    if (proof == null && ownerProofRequired()) return { resumed: false, why: `a stop is lifted only by the owner: ${ownerKeyConfigured() ? 'sign the resume with the owner key (leeway-mcp resume asks for the passphrase)' : `${OWNER_KEY_HINT}, or send /resume from the Telegram owner chat`}` };
    if (proof && !verifyProof(payload, proof)) return { resumed: false, why: proof.via === 'owner' ? 'the key that signed is not the owner key in force' : 'the Telegram attestation does not verify' };
    const who = STOP_BY_RE.test(String(by)) ? String(by) : 'unknown';
    const reduced = toReduce ? stopLocked({ by: 'owner-resume', reason: 'the owner resumed to reduce-only (leeway-mcp resume --reduce-only)', mode: REDUCE_MODE }, now) : null;
    const e = appendEntry({ at, day: dayOf(at), kind: 'spend_resume', upTo: s.seq, upToHash: s.hash, by: who, ...(proof && { proof }), ...(tgT && tgStamp(tgT, 'resume')) });
    if (HWM_ON) writeStopCopies(logFile, null);
    // the reduce-only stop is the one in force now: kept outside the state folder too (a copy reads as a full stop: stricter)
    if (reduced && HWM_ON) writeStopCopies(logFile, { seq: reduced.seq, hash: reduced.hash, at: reduced.at, by: reduced.by, reason: reduced.reason, until: null });
    const after = spendStop(now);
    if (reduced) return { resumed: after?.mode === REDUCE_MODE, reduceOnly: true, seq: e.seq, reduceSeq: reduced.seq, lifted: s, ...(after && { still: after }) };
    return { resumed: !after, seq: e.seq, lifted: s, ...(after && { still: after }) };
  });
}

/** How many stops were written at or after `t` (the CLI's notification rate limit). */
export function stopsSince(t) {
  let c;
  try { c = readLog(); } catch { return 0; }
  return c.stops.filter((s) => Date.parse(s.at) >= t).length;
}
/**
 * Takes one of the revoke slots a stop allows without the owner (red team R1 P3-1, R2-4), under the ledger lock and
 * recorded there (a `stop_revoke` entry) before anything is signed, so parallel calls and other processes cannot pass
 * more than STOP_REVOKES_PER_STOP, or the same allowance (`key`: chain, token, spender) twice, per stop. A slot is kept
 * even when the revoke then fails (the owner decides the rest). Returns { ok } or { ok: false, why }.
 */
export function takeStopRevoke(key) {
  return withLock(() => {
    const c = readLog();
    const s = stopIn(c, Date.now());
    if (!s) return { ok: true, stopped: false };
    const mine = c.stopRevokes.filter((x) => x.stop === s.seq);
    if (mine.some((x) => x.key === key)) return { ok: false, why: 'spending is stopped: this allowance was already revoked once during this stop' };
    if (mine.length >= STOP_REVOKES_PER_STOP) return { ok: false, why: `spending is stopped: ${STOP_REVOKES_PER_STOP} revokes already passed this stop without you` };
    const at = new Date().toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'stop_revoke', stop: s.seq, key: String(key).slice(0, 200) });
    return { ok: true };
  });
}
// whether a resume's proof counts here: 'verifies', 'fails', or 'unchecked' (a Telegram attestation without the bot token)
const resumeCheck = (c, r) => (r.proof?.via === 'telegram' && !telegramCanAttest() && !telegramResumeBarred() ? 'unchecked' : resumeValid(c, r) ? 'verifies' : 'fails');
const resumeView = (c, r) => ({ seq: r.seq, at: r.at, by: r.by, upTo: r.upTo, via: r.proof?.via ?? null, check: resumeCheck(c, r), ...(r.tg && { tg: { chat: r.tg.chat, msg: r.tg.msg } }) });
/** The spend_resume entries after seq `afterSeq`, with whether each proof counts here. */
export function resumesAfter(afterSeq) {
  let c;
  try { c = readLog(); } catch { return []; }
  return c.resumes.filter((r) => r.seq > afterSeq).map((r) => resumeView(c, r));
}
/** How long a resume nobody announced yet is still announced at a server start (red team R2-6). */
export const RESUME_ANNOUNCE_WINDOW_MS = 24 * 3600_000;
/**
 * The resumes no server announced yet (written in the last RESUME_ANNOUNCE_WINDOW_MS, after the last
 * `resume_announced` entry), claimed for this process: a `resume_announced` entry is written under the ledger lock, so
 * one process announces each resume, also one written while no server ran (red team R2-6). Lock-free when there is none.
 */
export function claimResumeAnnouncements(now = Date.now()) {
  const pick = (c) => c.resumes.filter((r) => r.seq > c.announced && now - Date.parse(r.at) < RESUME_ANNOUNCE_WINDOW_MS);
  let c;
  try { c = readLog(); } catch { return []; }
  if (!pick(c).length) return [];
  return withLock(() => {
    const c2 = readLog();
    const rs = pick(c2);
    if (!rs.length) return [];
    const at = new Date().toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'resume_announced', upTo: Math.max(...rs.map((r) => r.seq)) });
    return rs.map((r) => resumeView(c2, r));
  });
}

/*
 * The agent's own stop (MCP tool stop_spending, only with LEEWAY_AGENT_SELF_STOP=1; selfstop.js): an agent that suspects a
 * prompt injection freezes spending, and only the owner lifts it (the same spend_resume as every stop: there is no tool for
 * it). It can only tighten:
 *  - nothing is written while the stop in force already covers it (untimed, or lifting itself no earlier than this one
 *    would): a repeated call changes nothing and notifies nobody;
 *  - it never shortens or lifts a stop: spendStop keeps every stop in force (the latest end wins, an untimed one wins over
 *    all), and the copies outside the state folder are only replaced by a stop that lasts at least as long;
 *  - more than AGENT_STOP_WRITES_MAX agent stops in an hour (an agent extending a timed stop a minute at a time): the next
 *    one is written untimed, after which every call is a no-op;
 *  - `notified` in the entry says whether the owner is told: at most AGENT_STOP_NOTIFY_MAX agent stops an hour, decided
 *    under the ledger lock so every process sharing the ledger agrees.
 * The reason is the agent's text: agentReasonText neutralises what a chat app would turn into a command, a link or a
 * mention, and every place that shows it labels it (stopShown).
 */
export const AGENT_STOP_NOTIFY_MAX = 3;
export const AGENT_STOP_WRITES_MAX = 10;
export const AGENT_STOP_WINDOW_MS = HOUR_MS;
export const AGENT_STOP_MAX_MINUTES = 7 * 24 * 60;
/** The agent's stop reason as written to the ledger: one line, at most STOP_REASON_MAX characters, nothing a chat renders as a command, link or mention. */
// (red team R1 B-2..B-4) every control (C0 and C1) and line or paragraph separator becomes a space and every format
// character (bidi marks and overrides incl. U+061C, zero-width, tags) is dropped before anything is stored; every
// double-quote mark becomes ' so the text cannot seem to close the label's quotes; every full stop (ASCII before a letter or
// digit, IDN and IPs included; the full-width, ideographic and halfwidth ones always) becomes U+2024; # and a $ before a
// letter (hashtags, cashtags) are swapped for look-alikes
const AGENT_QUOTES_RE = /["\u00ab\u00bb\u201c-\u201f\u2033\u2036\u275d\u275e\u2e42\u301d-\u301f\uff02]/g;
export const agentReasonText = (s) => stopText(String(s ?? '').slice(0, 4096).replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/\p{Cf}/gu, ''), 4 * STOP_REASON_MAX)
  .replace(/[/\uff0f]/g, '\u2215').replace(/[\\\uff3c]/g, '\u2216').replace(/@/g, '\uff20').replace(/[`\uff40]/g, "'").replace(/[<\uff1c]/g, '\u2039').replace(/[>\uff1e]/g, '\u203a')
  .replace(AGENT_QUOTES_RE, "'").replace(/[#\uff03]/g, '\u266f').replace(/\$(?=\p{L})/gu, '\uff04')
  .replace(/[\uff0e\u3002\uff61\ufe52]/g, '\u2024').replace(/\.(?=[\p{L}\p{N}])/gu, '\u2024').slice(0, STOP_REASON_MAX).trim();
export function selfStopSpending({ reason = '', minutes = null, agentId = null } = {}, now = Date.now()) {
  const why = agentReasonText(reason);
  // `now` is never the agent's: the stop_spending tool has no time argument (tools.js, selfstop.js take the clock), so the
  // stop switch's future-date clamp (red team R2 I-3, stopSpending) is not needed here, and the tests move `now` forward
  const t = new Date(now).getTime();
  const at = new Date(t).toISOString();
  const asked = Number(minutes) > 0 ? new Date(t + Math.min(Number(minutes), AGENT_STOP_MAX_MINUTES) * 60_000).toISOString() : null;
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const c = readLog();
    const before = stopIn(c, t);
    const recent = c.stops.filter((s) => s.by === AGENT_STOP_BY && Date.parse(s.at) <= t && t - Date.parse(s.at) < AGENT_STOP_WINDOW_MS);
    const capped = Boolean(asked) && recent.length >= AGENT_STOP_WRITES_MAX;
    const until = capped ? null : asked;
    // a call without `for` over a timed stop keeps that stop's expiry (hands-on review 1.9.0 pre-final, P4-1: it wrote an
    // untimed stop over it, while the answer said "calling stop_spending again changes nothing"); only a longer `for`
    // extends it, and the flood cap below still ends in an untimed stop
    if (before && (!before.until || !asked || (until && Date.parse(until) <= Date.parse(before.until)))) return { written: false, stop: before, asked: { until }, ...(!asked && before.until && { keptUntil: before.until }) };
    const notified = recent.filter((s) => s.notified).length < AGENT_STOP_NOTIFY_MAX;
    const e = appendEntry({ at, day: dayOf(at), kind: 'spend_stop', by: AGENT_STOP_BY, ...(why && { reason: why }), ...(until && { until }), ...agentTag(agentId), ...(notified && { notified: true }) });
    if (HWM_ON) {
      const copy = stopCopies().filter((x) => !(x.until && t >= Date.parse(x.until))).sort((a, b) => (a.until ? Date.parse(a.until) : Infinity) - (b.until ? Date.parse(b.until) : Infinity)).at(-1);
      if (!copy || (copy.until && (!until || Date.parse(until) >= Date.parse(copy.until)))) writeStopCopies(logFile, { seq: e.seq, hash: e.hash, at, by: AGENT_STOP_BY, reason: why, until });
    }
    return { written: true, seq: e.seq, hash: e.hash, at, until, reason: why, notified, ...(capped && { capped: true }), unnotified: recent.filter((s) => !s.notified).length, before, stop: stopIn(sync(), t) };
  });
}

/* ---------------- append listeners (radar) ---------------- */
const appendListeners = new Set();
/** Calls `fn(entry)` after every entry this process appends. Listener errors are ignored. */
export function onLedgerAppend(fn) { appendListeners.add(fn); return () => appendListeners.delete(fn); }

/**
 * Records that owner approval `id` is being used, in the hash-chained ledger, under the ledger lock, before
 * anything is signed. An approval is single-use for good: once its entry exists this refuses it again,
 * whatever approvals.json says (a flag set back to unused, a fresh process). It also refuses while the
 * ledger fails verification, so the entry cannot be edited out without stopping every approval.
 * It also refuses while spending is stopped (stop switch), read here under the ledger lock: execute.gate() checks the stop
 * before it takes the lock, so a stop written between that check and this use would otherwise let an approval the owner
 * gave before the stop sign once. The approval is not used and still holds after the owner resumes. `stopExempt`: the
 * action is a revoke (execute.js revokeShaped), which may pass a stop.
 * @returns {string|null} null when recorded, otherwise why the approval may not be used
 */
export function markApprovalUsed(id, paramsHash, now = Date.now(), agentId = null, { stopExempt = false, reduceExit = false } = {}) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) return `the spend ledger fails verification (${v.error}, entry ${v.firstBadSeq}): approvals are refused until the owner checks ${v.file}`;
    // a ledger that went backwards may have lost the record that this approval was used: no approval is used meanwhile
    const rw = ledgerRewind();
    if (rw.rewound) return rewindRefusal(rw);
    // a pending-spend journal line that cannot be read: spending stops (ledgerDistrust), so no approval is used either
    const jp = journalProblem() ?? claimsProblem();
    if (jp) return `${jp.replace(/^the /, 'approvals are refused: the ')}`;
    if (sync().consumed.has(String(id))) return `approval ${id} was already used`;
    if (sync().voided.has(String(id))) return APPROVAL_VOIDED_TEXT(id, sync().voided.get(String(id))?.reason);
    // `reduceExit` (1.15): an exit the reduce-only stop lets through (reduceonly.js), used only while the stop in force is
    // still reduce-only (a full stop written since refuses it)
    if (!stopExempt) { const s = stopIn(sync(), now); if (s && !(reduceExit && s.mode === REDUCE_MODE)) return `${stopReason(s)}. Approval ${id} was not used: it still holds after the resume, until its use-by time`; }
    const at = new Date(now).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'approval_used', approval: String(id), paramsHash: String(paramsHash), ...agentTag(agentId) });
    return null;
  });
}
/** Why a voided approval is refused (approvals.js and markApprovalUsed say the same). */
// `reason` the ledger's: "pins moved" (1.12, voidMovedPins: an approved or policy payment moved the pins it was asked
// against) says so; any other ("stale pins", 1.11) keeps the 1.11 text
export const APPROVAL_VOIDED_TEXT = (id, reason = null) => `approval ${id} no longer applies: ${reason === PINS_MOVED ? 'a payment moved the pay-to or price pins it was asked against: it is settled' : 'it was refused for other pins than it was asked against and is settled'}, so it is never used. Ask the owner for a new approval`;
/** The approval_voided reason of a paid MCP approval settled because a payment moved its pins (1.12). */
export const PINS_MOVED = 'pins moved';
/**
 * Settles owner approval `id` unused (1.11, paid MCP): it was refused because the pay-to or price pins it was asked against
 * changed, and it must not pay if they return to those values within its use-by time. One `approval_voided` entry
 * (reason, e.g. "stale pins"), under the ledger lock; from then on markApprovalUsed refuses the id, whatever approvals.json
 * says, in any process. Not a spend (no valueUsd: older versions skip the entry). Refused (a reason, nothing written) when
 * the ledger already records the approval as used; null when recorded, or already voided.
 */
export function markApprovalVoided(id, paramsHash, { reason = 'stale pins', agentId = null } = {}, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const k = String(id);
    if (!LEDGER_APPROVAL_ID_RE.test(k)) return `approval ${k} is not an approval id`;
    if (sync().consumed.has(k)) return `approval ${k} was already used`;
    if (sync().voided.has(k)) return null;
    const at = new Date(now).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'approval_voided', approval: k, paramsHash: String(paramsHash), reason: String(reason).replace(/[\u0000-\u001f]/g, ' ').slice(0, 40), ...agentTag(agentId) });
    return null;
  });
}
/**
 * Records the owner's decision on request `approval` (approve or deny) in the hash-chained ledger, before the decision
 * is stored: one `approval_decided` entry per decision, never rate-limited and not best effort (it throws when the
 * ledger cannot be written, and then nothing is decided). It carries the union of what the rewind check (D-6:
 * `approval`, `paramsHash`) and spend radar (`decision`, `by`, `useBy`) need. A ledger that has decided
 * approvals therefore always has entries and a head marker, so emptying it and removing the marker while
 * approvals.json still lists a usable approval counts as a rewind. Not a spend.
 */
export function recordApprovalDecision({ approval, paramsHash, decision = 'approve', by = 'owner', useBy = null, agentId = null, passkey = null, proof = null, counterparty = null, sessionHost = null, first = false, console: consoleProof = null } = {}, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    // `first` (an owner approval, approvals.js decide; red team AH-1.5 F4): refused when the ledger already holds a decision
    // for this approval id, checked under the ledger lock. The first approval_decided of an id is the one later checks read
    if (first && sync().decided.has(String(approval))) throw Object.assign(new Error(`approval ${approval} already has a decision recorded in the ledger: nothing was decided (deny it, and ask the agent to request it again)`), { code: 'EDECIDED' });
    const at = new Date(now).toISOString();
    const u = useBy && Number.isFinite(Date.parse(useBy)) ? new Date(Date.parse(useBy)).toISOString() : null;
    const ok = decision === 'approve';
    return appendEntry({ at, day: dayOf(at), kind: 'approval_decided', approval: String(approval), paramsHash: String(paramsHash), decision: ok ? 'approve' : 'deny', by: String(by ?? 'owner').replace(CTRL_RE, ' ').slice(0, 64), ...(u && { useBy: u }), ...decisionTag(ok ? proof : null, counterparty, sessionHost), ...passkeyTag(passkey), ...consoleTag(consoleProof), ...agentTag(agentId) });
  });
}
// Since 1.4 an approval's ledger entry carries the owner's decision proof (owner key signature or Telegram attestation
// over approvals.js decisionPayload: id, paramsHash, decision, useBy), so a reader can check that the OWNER approved it and
// not only that a line says so (`session suggest`, red team AR-1), plus what the request was for as the server stored it
// when the owner decided: its counterparty and, for x402, the exact session host (host[:port]).
function decisionTag(proof, counterparty, sessionHost) {
  const out = {};
  if (proof && (proof.via === 'owner' || proof.via === 'telegram') && typeof proof.sig === 'string' && /^[A-Za-z0-9+/=]{1,200}$/.test(proof.sig)) out.proof = { via: proof.via, sig: proof.sig };
  if (counterparty != null && String(counterparty)) out.counterparty = cpText(counterparty);
  if (typeof sessionHost === 'string' && sessionHost.length <= 300 && /^[a-z0-9.-]+(:\d{1,5})?$/.test(sessionHost)) out.sessionHost = sessionHost;
  return out;
}
// passkey approvals (preview): which passkey approved (a hash of its credential id, never the id) and its signature counter.
// Since 1.5.0 also `n`, the challenge nonce the server issued for that page (red team NEW-3): when the approval is used, the
// stored assertion must be over that nonce. An optional field: entries written before it have none and verify as before.
// Since 1.5.0 also the assertion it approved with (red team AH-1.5 F5): `ad` (authenticator data, base64url), `sig` (the
// signature, base64url) and `cdjHash` (SHA-256 of the client data JSON, hex), so the counter it records can be checked
// against the passkey's key before it raises the counter floor. Optional too, written only all three together.
const PASSKEY_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
// Owner Console approvals (ownerconsole/, preview): which enrolled device approved and the nonce of its signed command; the
// approval's stored proof must name the same pair when it is used (ownerconsole/proof.js)
// an Owner Console decision (approve or deny) names its device and command nonce: a deny's never proves anything (proof.js
// reads it for approvals only); it lets the console read back the outcome of a command after a crash (hands-on review F8)
const consoleTag = (p) => (p && /^[A-Za-z0-9_-]{22}$/.test(String(p.dev)) && /^[A-Za-z0-9_-]{22}$/.test(String(p.n)) ? { console: { dev: String(p.dev), n: String(p.n) } } : {});
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const assertionTag = (p) => (typeof p.ad === 'string' && p.ad.length <= 2800 && B64U_RE.test(p.ad) && typeof p.sig === 'string' && p.sig.length <= 280 && B64U_RE.test(p.sig) && typeof p.cdjHash === 'string' && /^[0-9a-f]{64}$/.test(p.cdjHash) ? { ad: p.ad, sig: p.sig, cdjHash: p.cdjHash } : {});
const passkeyTag = (p) => (p && /^[0-9a-f]{32}$/.test(String(p.cred)) && Number.isSafeInteger(p.signCount) && p.signCount >= 0 ? { passkey: { cred: String(p.cred), signCount: p.signCount, ...(p.be != null && { be: !!p.be, bs: !!p.bs }), ...(typeof p.n === 'string' && PASSKEY_NONCE_RE.test(p.n) && { n: p.n }), ...assertionTag(p) } } : {});
/**
 * Passkey approvals (passkeys.js, preview): records an enrolled (`passkey_enrolled`) or revoked (`passkey_revoked`)
 * passkey in the hash-chained ledger, before the passkey store is changed. Never rate-limited, not best effort: it throws
 * when the ledger cannot be written, fails verification or went backwards (then nothing is enrolled or revoked).
 * `sign` (a revocation with an owner key, since 1.5.0, red team N-1): called under the ledger lock with what the owner
 * key signs: { cred, label, reason, at, anchor } where `anchor` is the entry the revocation follows ({ seq, hash }, the
 * current head). It returns the proof ({ via: 'owner', sig }); the entry then carries `anchor` and `proof`, so the
 * revocation is an owner statement tied to its place in the chain. New optional fields: older entries hash as before.
 */
export function recordPasskeyEvent(kind, { cred, keyHash = null, alg = null, label = null, be = null, bs = null, signCount = null, reason = null, sign = null } = {}, now = Date.now()) {
  if (kind !== 'passkey_enrolled' && kind !== 'passkey_revoked') throw new Error(`unknown passkey event ${kind}`);
  if (!/^[0-9a-f]{32}$/.test(String(cred))) throw new Error('a passkey event needs the credential id hash');
  if (sign != null && (kind !== 'passkey_revoked' || typeof sign !== 'function')) throw new Error('only a passkey revocation is signed here');
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): no passkey is ${kind === 'passkey_enrolled' ? 'enrolled' : 'revoked'}`);
    if (ledgerRewind().rewound) throw new Error('the ledger went backwards: no passkey change until the owner checks it');
    const at = new Date(now).toISOString();
    const lbl = label ? String(label).replace(CTRL_RE, ' ').slice(0, 40) : null, why = reason ? String(reason).replace(CTRL_RE, ' ').slice(0, 120) : null;
    // `v: 2` marks an enrollment written since 1.5.0, whose approvals always record their assertion (passkeys.js: counterFloor)
    const body = { at, day: dayOf(at), kind, ...(kind === 'passkey_enrolled' && { v: 2 }), cred: String(cred), ...(keyHash && { keyHash: String(keyHash) }), ...(alg != null && { alg: Number(alg) }),
      ...(lbl && { label: lbl }), ...(be != null && { be: !!be, bs: !!bs }), ...(Number.isSafeInteger(signCount) && signCount >= 0 && { signCount }), ...(why && { reason: why }) };
    if (sign) {
      // the head this entry will follow, read under the same lock appendEntry then holds (as appendEntry computes seq and prev)
      const c = sync(), last = c.lines ? c.tip : null;
      const anchor = { seq: last?.seq ?? 0, hash: last?.hash ?? GENESIS };
      const proof = sign({ cred: body.cred, label: lbl ?? '', reason: why, at, anchor });
      if (!proof || proof.via !== 'owner' || typeof proof.sig !== 'string' || !/^[A-Za-z0-9+/=]{1,200}$/.test(proof.sig)) throw new Error('the revocation could not be signed: nothing was revoked');
      Object.assign(body, { anchor, proof: { via: 'owner', sig: proof.sig } });
    }
    return appendEntry(body);
  });
}
// Passkey state is read on every decision page (red team AH-1.5 re-check NF-4). What the last read verified is kept as a
// SHA-256 over the verified part of the file (whole lines), its length, its line count and last hash, and the passkey state
// folded from it, never the ledger text or its entries (round 2: memory). A later read whose first bytes hash to that
// digest verifies and folds only the lines after them; any other file is verified from the start. The digest covers the
// whole verified part, so an edit of an earlier line, of any length, is verified again.
// A revocation is kept as its seq, credential and the byte range of its line (`revs`), not as a record (memory: a forged
// line costs a few numbers, not its fields): the records are built when read, from the bytes this read verified (the
// memo's digest matched them, or they were checked line by line here), and only for the credentials asked for. The
// approval path asks for the credentials that can approve (passkeys.json and the ledger's enrollments): their records
// are kept with the memo once built (`revRec`, by index: the memo's bytes never change under it; a memo that starts over
// starts a new one), so revocations aimed at a real passkey cost a parse once, as before; others are never kept.
let pkMemo = null;
const pkEmpty = () => ({ enrolled: new Map(), revs: { seq: [], off: [], len: [], cred: [] }, revRec: new Map(), revokedAny: new Set(), counters: new Map(), counterLog: new Map(), flags: new Map(), decided: new Map(), nonceSince: null, proofSince: null });
const pkCopy = (s) => ({ enrolled: new Map(s.enrolled), revs: { seq: s.revs.seq.slice(), off: s.revs.off.slice(), len: s.revs.len.slice(), cred: s.revs.cred.slice() }, revRec: s.revRec, revokedAny: new Set(s.revokedAny), counters: new Map(s.counters), counterLog: new Map([...s.counterLog].map(([k, v]) => [k, v.slice()])), flags: new Map(s.flags), decided: new Map(s.decided), nonceSince: s.nonceSince, proofSince: s.proofSince });
// what a read returns: its own Maps, Sets and arrays (round 3), with the revocation records built for it
const pkView = (s, revocations) => ({ enrolled: new Map(s.enrolled), revocations, revokedAny: new Set(s.revokedAny), counters: new Map(s.counters), counterLog: new Map([...s.counterLog].map(([k, v]) => [k, v.slice()])), flags: new Map(s.flags), decided: new Map(s.decided), nonceSince: s.nonceSince, proofSince: s.proofSince });
// fields are passed on only with the type Leeway writes (red team AH-1.5 F1): a hand-appended entry with an object where a
// string belongs must not make every reader of passkey state throw. This shapes what is read; it changes no entry
const pkStr = (v) => (typeof v === 'string' ? v : undefined);
const pkObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const pkAnchor = (a) => (a == null ? undefined : pkObj(a) ? { seq: Number.isSafeInteger(a.seq) ? a.seq : null, hash: pkStr(a.hash) ?? null } : { seq: null, hash: null });
const pkProof = (p) => (p == null ? undefined : pkObj(p) && typeof p.via === 'string' && typeof p.sig === 'string' ? { via: p.via, sig: p.sig } : { via: null, sig: null });
// the records it folds are frozen, and every read returns its own Maps, Sets and arrays (round 3: a caller cannot change
// what the next read returns)
const frz = (o) => (o && typeof o === 'object' ? Object.freeze(o) : o);
const pkRevocation = (e) => frz({ seq: e.seq, prev: e.prev, hash: e.hash, at: pkStr(e.at), cred: e.cred, label: pkStr(e.label), reason: pkStr(e.reason), anchor: frz(pkAnchor(e.anchor)), proof: frz(pkProof(e.proof)) });
function pkFold(st, e, off, len) {
  if (e.kind === 'passkey_enrolled' && typeof e.cred === 'string' && !st.enrolled.has(e.cred)) st.enrolled.set(e.cred, frz({ keyHash: pkStr(e.keyHash) ?? '', seq: e.seq, signCount: Number.isSafeInteger(e.signCount) ? e.signCount : 0, label: pkStr(e.label) ?? '', v: Number.isSafeInteger(e.v) ? e.v : 1 }));
  else if (e.kind === 'passkey_revoked' && typeof e.cred === 'string') {
    st.revokedAny.add(e.cred);
    st.revs.seq.push(e.seq); st.revs.off.push(off); st.revs.len.push(len); st.revs.cred.push(e.cred);
  } else if (e.kind === 'approval_decided') {
    const pk = e.passkey && typeof e.passkey === 'object' && typeof e.passkey.cred === 'string' && Number.isSafeInteger(e.passkey.signCount) ? frz({ ...e.passkey }) : null;
    if (typeof e.approval === 'string' && !st.decided.has(e.approval)) st.decided.set(e.approval, frz({ seq: e.seq, decision: e.decision, passkey: pk }));
    if (pk) {
      if (st.nonceSince == null && typeof pk.n === 'string') st.nonceSince = e.seq;
      const withAssertion = typeof pk.ad === 'string' && typeof pk.sig === 'string' && typeof pk.cdjHash === 'string';
      if (st.proofSince == null && withAssertion) st.proofSince = e.seq;
      st.counters.set(pk.cred, Math.max(st.counters.get(pk.cred) ?? 0, pk.signCount));
      if (!st.counterLog.has(pk.cred)) st.counterLog.set(pk.cred, []);
      st.counterLog.get(pk.cred).push(frz({ seq: e.seq, hash: e.hash, signCount: pk.signCount, ...(withAssertion && { ad: pk.ad, sig: pk.sig, cdjHash: pk.cdjHash }) }));
      if (typeof pk.bs === 'boolean') st.flags.set(pk.cred, frz({ be: !!pk.be, bs: pk.bs })); // the latest approval's
    }
  }
}
/**
 * Passkey state from the VERIFIED ledger, or null when the ledger fails verification or went backwards (then no passkey
 * approves anything: fail closed):
 *   enrolled     Map(cred -> {keyHash, seq, signCount, label, v}), the first passkey_enrolled of each credential (v: 2 when
 *                written since 1.5.0, else 1)
 *   revocations  the passkey_revoked entries ({seq, prev, hash, at, cred, label, reason, anchor, proof}, each field with the
 *                type Leeway writes, else left out or null: anchor {seq, hash}, proof {via, sig}), in ledger order; which of
 *                them count is decided in passkeys.js (revocationState: the owner signature, legacy unsigned entries).
 *                Every one, or with `only` (a Set of credential id hashes) those of the credentials in it or enrolled in
 *                the ledger (the approval path: records of other credentials cannot change what can approve)
 *   revokedAny   Set(cred) with any passkey_revoked entry, valid or not (a credential in it is never enrolled again)
 *   counters     Map(cred -> highest signCount an approval recorded, unchecked); counterLog Map(cred -> [{seq, hash, signCount,
 *                and ad, sig, cdjHash when the entry records its assertion}])
 *   decided      Map(approval id -> its first approval_decided: {seq, decision, passkey})
 *   nonceSince   seq of the first passkey approval_decided that records the challenge nonce (`passkey.n`), or null
 *   proofSince   seq of the first passkey approval_decided that records its assertion (`passkey.ad`, `sig`, `cdjHash`), or null
 */
export function ledgerPasskeys({ only = null } = {}) {
  // the same reading and per-line checks as ledgerSnapshot (readLines, lineProblem): a ledger that fails verification or
  // went backwards gives null (fail closed)
  let buf;
  // (the logical ledger: every sealed segment, then the active file; a missing segment fails the line checks at entry 1)
  try { const r = readLedgerBytes(); if (r.problem) return null; buf = r.buf; } catch { return null; }
  // the cache's cross-check hashes the bytes it ingested; when that is the length needed here, its digest is reused
  const known = buf.length ? crossCheck(buf) : null;
  const digestOf = (n) => (known && known.bytes === n ? known.hex : createHash('sha256').update(buf.subarray(0, n)).digest('hex'));
  const m = pkMemo;
  const reuse = m && m.file === logFile && buf.length >= m.bytes && digestOf(m.bytes) === m.digest;
  let count = reuse ? m.count : 0, prev = reuse ? m.head : GENESIS;
  const st = !reuse ? pkEmpty() : buf.length > m.bytes ? pkCopy(m.state) : m.state;
  // line by line from the first byte not verified yet (each decoded on its own, with its byte range); a last line without
  // a line break is checked too (a line still being written fails until it is whole, as before)
  for (let p = reuse ? m.bytes : 0; p < buf.length;) {
    let q = buf.indexOf(0x0a, p);
    if (q < 0) q = buf.length;
    const line = buf.toString('utf8', p, q);
    const off = p;
    p = q + 1;
    if (!line.trim()) continue;
    let e = null;
    try { if (!overlong(line)) e = JSON.parse(line); } catch { /* reported below */ }
    if (lineProblem(e, line, ++count, prev)) return null;
    prev = e.hash;
    pkFold(st, e, off, q - off);
  }
  // kept only for whole lines (a file that ends in a line break): a last line still being written is read again
  const keep = !buf.length || buf[buf.length - 1] === 0x0a;
  if (keep) pkMemo = { file: logFile, bytes: buf.length, digest: reuse && buf.length === m.bytes ? m.digest : digestOf(buf.length), count, head: prev, state: st };
  try { if (ledgerRewind().rewound) return null; } catch { /* best effort, as ledgerSnapshot */ }
  // the revocation records asked for, built from `buf` (verified above: the memo's digest or the line checks)
  const want = only instanceof Set ? (c) => only.has(c) || st.enrolled.has(c) : null;
  const r = st.revs, revocations = [];
  for (let i = 0; i < r.seq.length; i++) {
    if (want && !want(r.cred[i])) continue;
    let rec = want ? st.revRec.get(i) : undefined;
    if (!rec) {
      let e = null;
      try { e = JSON.parse(buf.toString('utf8', r.off[i], r.off[i] + r.len[i])); } catch { return null; }
      if (!e || e.seq !== r.seq[i] || e.cred !== r.cred[i] || e.kind !== 'passkey_revoked') return null; // never: fail closed
      rec = pkRevocation(e);
      if (want && keep) st.revRec.set(i, rec); // st is the memo's state now: index i stands for these verified bytes
    }
    revocations.push(rec);
  }
  return pkView(st, revocations);
}
/**
 * The first approval_decided of each of the approval `ids` the verified ledger holds one for, from the incremental cache:
 * Map(id -> { seq, hash, decision, paramsHash, useBy, by, at, proof, passkey (true when a passkey approved) }); empty when none
 * does, or when the ledger fails verification or went backwards. approvals.js completes a request whose store write failed after its decision was recorded (round 3, R3-1).
 */
export function ledgerDecisionsOf(ids) {
  const out = new Map();
  const c = sync();
  const want = [...ids].map(String).filter((id) => c.decidedFirst.has(id));
  if (!want.length || !c.chainOk) return out;
  try { if (ledgerRewind().rewound) return out; } catch { return out; }
  // the cache keeps a small frozen record per id (decisionRecord), never the entry: each caller gets its own copy
  for (const id of want) { const r = c.decidedFirst.get(id); out.set(id, { ...r, proof: r.proof ? { ...r.proof } : null }); }
  return out;
}
const CTRL_RE = /[\u0000-\u001f]/g;
/**
 * Owner Console (ownerconsole/, preview): records an enrolled (`console_enrolled`) or revoked (`console_revoked`) console
 * device in the hash-chained ledger, before the device store changes. An enrollment is refused while the ledger fails
 * verification or went backwards; a revocation is written whenever the ledger can be appended to (it only takes power away).
 */
export function recordConsoleEvent(kind, { dev, keyHash = null, label = null, reason = null } = {}, now = Date.now()) {
  if (kind !== 'console_enrolled' && kind !== 'console_revoked') throw new Error(`unknown console event ${kind}`);
  if (!/^[A-Za-z0-9_-]{22}$/.test(String(dev))) throw new Error('a console event needs the device id');
  return withLock(() => {
    if (!sync().lines) importLegacy();
    if (kind === 'console_enrolled') {
      const v = verifyLedger();
      if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): no console device is enrolled`);
      if (ledgerRewind().rewound) throw new Error('the ledger went backwards: no console device is enrolled until the owner checks it');
    }
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind, dev: String(dev), ...(keyHash && { keyHash: String(keyHash).slice(0, 64) }), ...(label && { label: String(label).replace(CTRL_RE, ' ').slice(0, 40) }), ...(reason && { reason: String(reason).replace(CTRL_RE, ' ').slice(0, 120) }) });
  });
}
/**
 * Owner Console devices as the ledger records them: { enrolled: Map(dev -> {keyHash, seq, label}) from verified lines,
 * revoked: Set(dev) from any line, ok: the chain verifies and did not go backwards }. Read only.
 */
export function ledgerConsole() {
  const c = sync();
  let rewound = false;
  try { rewound = Boolean(ledgerRewind().rewound); } catch { rewound = true; }
  return { enrolled: new Map(c.consoleEnrolled), revoked: new Set(c.consoleRevoked), ok: Boolean(c.chainOk) && !rewound };
}
/** The first verified approval_decided of approval `id` (seq, decision, by, console), or null. */
export function ledgerFirstDecision(id) {
  const r = sync().decidedFirst.get(String(id));
  return r ? { ...r } : null;
}

/* ---------------- team approvals (team.js) ---------------- */
/**
 * Records one approver's signed decision in the hash-chained ledger: kind approval_vote, for an approval, a grant, a
 * session or a mandate (`subject`), with the hash it is bound to and a hash of the signature. Written before the vote
 * is stored, never rate-limited, and it throws when the ledger cannot be written (then nothing is decided). A vote
 * counts only while its entry is in the ledger, and a deny recorded here stands whatever the JSON files say.
 */
export function recordVote({ subject, id, hash, useBy, vote, agentId = null }, now = Date.now()) {
  if (!SUBJECTS.includes(subject)) throw new Error(`unknown vote subject ${subject}`);
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    // a key-signed vote carries its Ed25519 signature and the use-by time it covers, so the team log (teamlog.js) and
    // anyone holding a ledger export can verify it offline against the roster the ledger records; a Telegram attestation
    // (an HMAC keyed by the bot token) is recorded by its hash only
    const key = vote.via !== 'telegram';
    // `hash` is overwritten by the chain hash in appendEntry (every entry's `hash` is its own hash): the bound hash is `bound`
    return appendEntry({ at, day: dayOf(at), kind: 'approval_vote', subject, target: String(id), hash: String(hash), bound: String(hash), ...(useBy !== undefined && { useBy: useBy == null ? null : String(useBy) }), approver: String(vote.approver), decision: vote.decision === 'approve' ? 'approve' : 'deny', via: key ? 'key' : 'telegram', sigHash: sigHash(vote.sig), ...(key && typeof vote.sig === 'string' && { sig: vote.sig }), ...agentTag(agentId) });
  });
}
/** The approval_vote entries the ledger holds for one subject: [{approver, decision, sigHash, hash}]. */
export const ledgerVotes = (subject, id) => [...(sync().votes.get(`${subject}:${id}`) ?? [])];
/**
 * Team mode: records the quorum an approval request needs when it is created (kind approval_quorum), so editing the
 * request's value, kind or agent in approvals.json cannot lower it, nor its use-by time be stretched before the approvers
 * sign it. Throws when the ledger cannot be written.
 */
export function recordQuorumNeed({ approval, paramsHash, need, useBy = null, agentId = null }, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'approval_quorum', approval: String(approval), paramsHash: String(paramsHash), need: need.map((r) => ({ key: String(r.key), n: Number(r.n), role: r.role ?? null, ...(r.via === 'key' && { via: 'key' }) })), ...(useBy && { useBy: String(useBy) }), ...agentTag(agentId) });
  });
}
/** The quorum recorded for approval `id` when it was created, or null. */
export const ledgerQuorumNeed = (id) => sync().quorumNeed.get(String(id)) ?? null;
/** Owner-only (approvers CLI): an approver disabled for good, in the ledger. */
export function recordApproverEvent(kind, { approverId, by = 'cli', now = Date.now() } = {}) {
  if (kind !== 'approver_disabled') throw new Error(`unknown approver event ${kind}`);
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind, approver: String(approverId), by: String(by) });
  });
}
/** Approver ids disabled in the ledger or seen disabled by this process. */
export const approverRevocations = () => new Set([...sync().approversDisabled, ...approversDisabledSeen]); // sync(), not readLog(): never takes the lock (called from inside it)
setApproverRevocations(approverRevocations);
/**
 * The team's roster (team.js): records a roster (kind roster_changed: version, hash, approvers with their public keys,
 * quorum, the change and the request that carried it) before the roster file is written. Throws when the ledger cannot
 * be written, fails verification or went backwards (then nothing changes).
 */
export function recordRosterChange(entry, now = Date.now()) {
  if (entry?.kind !== 'roster_changed') throw new Error('not a roster entry');
  return withLock(() => {
    if (!sync().lines) importLegacy();
    if (!sync().chainOk) throw new Error('the ledger fails verification: no roster change until the owner checks it');
    const rw = ledgerRewind();
    if (rw.rewound) throw new Error(rewindRefusal(rw));
    const at = new Date(now).toISOString();
    // the proof travels with the entry: the first roster signed with the owner key in force, a later one approved by the
    // roster before it (its request and key-signed votes already in the ledger) or signed with the owner key. Checked here,
    // whoever calls this, so an in-process call cannot anchor a roster nobody approved (team.js rosterEntryProblem)
    const { seq: _seq, prev: _prev, hash: _hash, ...body } = entry;
    // the cut-over goes in before the check, so the check sees the seq this entry gets
    if (cutoverDue()) appendEntry(cutoverBody(sync(), at));
    const c = sync();
    const why = rosterEntryProblem({ at, day: dayOf(at), ...body, seq: (c.lines ? c.tip.seq : 0) + 1 });
    if (why) throw new Error(why);
    return appendEntry({ at, day: dayOf(at), ...body });
  });
}
/**
 * The MCP spend firewall's upstream records (upstreams.js upstreamVerdicts), in ledger order, and why they cannot be relied
 * on (the ledger fails verification or went backwards: an owner's record may be missing), or null.
 * @returns {{records: object[], distrust: string|null}}
 */
export function ledgerUpstreams() {
  const c = readLog();
  if (!c.chainOk) return { records: c.upstreamLog, distrust: `the spend ledger fails verification${c.bad ? ` at entry ${c.bad.seq}` : ''}: the owner's upstream records cannot be checked (\`leeway-mcp ledger verify\`)` };
  const rw = ledgerRewind();
  if (rw.rewound) return { records: c.upstreamLog, distrust: `the spend ledger went backwards (${rw.detail}): the owner's upstream records cannot be checked` };
  return { records: c.upstreamLog, distrust: null };
}
/**
 * The ledger's setup records when every entry is one: an upstream record (`upstream_changed` or `upstreams_adopted`) or
 * an agent registry record (`agent_added`, `agent_disabled`, `agent_token_revoked`), the whole ledger verifies and it did
 * not go backwards; else null. `{ upstream, agents, through }`: the upstream records, how many agent records, and the seq
 * of the last entry (every entry up to it is a setup record). ownerstate.js: a
 * first start after `upstream add` (or `agents add`, 1.9.0) on a fresh install anchors on such a ledger without the "ledger
 * that already has entries" alarm (review 180c, P3-3), when its upstream records are all the owner's signed records.
 * Stop switch entries (`spend_stop`, `spend_resume`: `stops`, how many) count with them: anyone may stop, and a stop
 * written before the first start (`leeway-mcp stop`, Telegram /stop) is no sign that a server ever started on this ledger
 * (integration of the stop switch with 1.9.0: such a stop must not put a new install on probation).
 * sync(), never ledgerRewind(): called from inside the lock (see appendEntry).
 */
export function ledgerOnlySetupRecords() {
  const c = sync();
  const stops = c.stops.length + c.resumes.length;
  if (!c.chainOk || !c.lines || c.pend || c.vN !== c.lines || c.upstreamLog.length + c.agentSetup + stops !== c.lines) return null;
  if (rewindOf(c, readMark()).rewound) return null;
  return { upstream: c.upstreamLog, agents: c.agentSetup, stops, through: c.lines };
}
/**
 * Owner-only (upstreams.js addUpstream, removeUpstream, adoptUpstreams, and the one adoption at the first load after the
 * upgrade): appends the entry `build(records, {tip})` returns, under the ledger lock, so the version it names follows the
 * records it read and the entry it is bound to (`tip`: the seq and hash of the ledger's last entry) is
 * the one it follows. Throws when the ledger cannot be written, fails verification or went backwards (then nothing changes).
 */
export function recordUpstreamChange(build, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    if (!sync().chainOk) throw new Error('the ledger fails verification: no upstream change until the owner checks it (`leeway-mcp ledger verify`)');
    const rw = ledgerRewind();
    if (rw.rewound) throw new Error(rewindRefusal(rw));
    const c = sync();
    const body = build(c.upstreamLog, { tip: c.lines ? { seq: c.tip.seq, hash: c.tip.hash } : { seq: 0, hash: GENESIS } });
    if (!body) return null;
    if (body.kind !== 'upstream_changed' && body.kind !== 'upstreams_adopted') throw new Error('not an upstream record');
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), ...body });
  });
}
/** The roster the ledger records ({version, hash, seq, at, entry}), or null. sync(), not readLog(): called from inside the lock. */
export const ledgerRoster = () => sync().roster ?? null;
/** The hash of ledger entry `seq` when the chain verifies up to it, else undefined (team.js: what a roster entry is bound to). */
export const ledgerHashAt = (seq) => { const c = sync(); return Number.isSafeInteger(seq) && seq >= 1 && seq <= c.vN ? verifiedHash(c, seq - 1) : undefined; };
/** The last ledger entry ({seq, hash}) when the whole ledger verifies, else null (an empty ledger: null). */
export const ledgerTipNow = () => { const c = sync(); return c.chainOk && c.lines && c.vN === c.lines ? { seq: c.vN, hash: verifiedHash(c, c.vN - 1) } : null; };
/** Gives an empty ledger its first entry (a random nonce), so that a first roster signed on it is bound to an entry of its own. */
export function openLedgerForRoster(now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    if (!sync().chainOk) throw new Error('the ledger fails verification: no roster change until the owner checks it');
    if (sync().lines) return null;
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'roster_nonce', nonce: randomBytes(32).toString('hex') });
  });
}
/**
 * The roster cut-over at a server start (index.js): writes a `roster_cutover` entry when a ledger with entries has no
 * cut-over yet, the first start of 1.5.3 on it (a write before that start already carries it: appendEntry). An empty
 * ledger gets none: its first entry carries it. Returns {seq, written}, or null when it cannot be written now (an empty
 * ledger; one that fails verification or went backwards: the next write that can carries it).
 */
export function ensureRosterCutover(now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const c = sync();
    if (c.cutover) return { seq: c.cutover.seq, written: false };
    if (!c.lines || !cutoverDue(c)) return null;
    const e = appendEntry(cutoverBody(c, new Date(now).toISOString()));
    return { seq: e.seq, written: true };
  });
}
/** The ledger's roster cut-over ({seq, at}: its first marker), or null. */
export const ledgerCutover = () => sync().cutover ?? null;
/** The owner's deny veto settings in the ledger (team_deny_veto), in order; team.js checks their signatures. */
export const ledgerVetoRecords = () => sync().vetoLog;
/** Records the owner's deny veto setting (team.js recordDenyVeto checked its signature); throws when the ledger cannot be written. */
export function recordVetoSetting(entry, now = Date.now()) {
  if (entry?.kind !== 'team_deny_veto') throw new Error('not a deny veto entry');
  return withLock(() => {
    if (!sync().chainOk) throw new Error('the ledger fails verification: nothing is recorded until the owner checks it');
    const rw = ledgerRewind();
    if (rw.rewound) throw new Error(rewindRefusal(rw));
    const at = new Date(now).toISOString();
    const { seq: _s, prev: _p, hash: _h, ...body } = entry;
    return appendEntry({ at, day: dayOf(at), ...body });
  });
}
/** The team entries the live roster check reads (team.js rosterChain), in ledger order. sync(): never takes the lock. */
export const ledgerTeamEntries = () => sync().teamLog;
/** What the live roster verdict depends on in the ledger: the cache generation (a rewrite reloads it) and the last team entry's hash. */
export const ledgerTeamStamp = () => { const c = sync(); return `${c.gen}:${c.teamLog.length}:${c.teamTip ?? '-'}`; };
setRosterLedger({ latest: ledgerRoster, entries: ledgerTeamEntries, stamp: ledgerTeamStamp, record: recordRosterChange, hashAt: ledgerHashAt, tip: ledgerTipNow, open: openLedgerForRoster, vetoRecords: ledgerVetoRecords, recordVeto: recordVetoSetting });
checkTeamStartup();

// A grant or session in team mode counts only with the votes its quorum needs (team.js): signatures over the payload
// hash and expiry, each recorded in the ledger (approval_vote). Teams create grants and sessions from the CLI only, so
// only key-signed votes count (a Telegram attestation never does). `c` is the ledger cache (no lock is taken here).
function teamQuorum(c, subject, id, payload, useBy, votes, ctx) {
  const ref = { subject, id, hash: payloadHash(payload), useBy };
  return tally(ref, votes, requirementFor(ctx), { ledger: c.votes.get(`${subject}:${id}`) ?? [], keyOnly: true });
}
// Team mode creation, from the CLI only: every given approver signs with their own key (`approvers`: [{id, key}], each
// key unlocked with that approver's passphrase on a terminal; the same approver twice counts once). No Telegram press,
// owner key or other channel creates a team grant or session. The votes must meet the quorum, and they are written to
// the ledger before the grant or session is stored.
function teamCreate(subject, id, payload, useBy, approvers, ctx) {
  const ref = { subject, id, hash: payloadHash(payload), useBy };
  const seen = new Set(), votes = [];
  for (const a of Array.isArray(approvers) ? approvers : []) {
    if (!a || seen.has(String(a.id))) continue;
    if (!a.key || typeof a.key !== 'object' || a.key.asymmetricKeyType !== 'ed25519') throw new Error(`team approvals: ${subject}s are created from the CLI only, each approver signing with their own key (\`--as ${a.id}\` and that approver's passphrase)`);
    seen.add(String(a.id));
    votes.push(castVote({ ...ref, decision: 'approve', approver: a.id, signer: a.key }));
  }
  const t = tally(ref, votes, requirementFor(ctx), { keyOnly: true });
  if (!t.met) throw new Error(`team approvals: this ${subject} needs its quorum (${progressText(t)}): sign it with \`--as <approver>\` for each approver`);
  return { ref, votes };
}
// Approved requests in approvals.json still inside their use window (used or not): each one has an approval_decided
// entry. Counted from what makes an approval usable (status approved, or a use-by time or owner proof, inside the same
// window consume() checks), never from decidedAt, which consume() does not need and which can be deleted.
// Upgrade from 0.7.4: requests created before 0.7.5 have 3-byte ids (approvals.js LEGACY_ID) and, when 0.7.4 approved
// them, no approval_decided entry; they are not a rewind signal. 0.7.5 only creates 8-byte ids and never approves a
// 3-byte one (approvals.js decide: the agent requests it again), so every approved 3-byte request was decided by 0.7.4;
// the id is part of what the owner signs, so a 0.7.5 approval cannot be relabelled as a legacy one when an owner key is set.
const approvalsFile = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
const LEGACY_APPROVAL_ID = /^[0-9A-F]{6}$/i;
function readDecidedApprovals(t, legacy = false) {
  try {
    const d = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
    return (Array.isArray(d.items) ? d.items : []).filter((a) => a && typeof a === 'object' && LEGACY_APPROVAL_ID.test(String(a.id ?? '')) === legacy
      && (a.status === 'approved' || a.useBy != null || a.proof != null || (Array.isArray(a.votes) && a.votes.length > 0)) && t <= Date.parse(a.useBy ?? a.expiresAt)).length;
  } catch { return 0; }
}
/** What the agent is told while the ledger reads as rewound (approvals refused, grants and sessions off). */
export const rewindRefusal = (rw) => `the spend ledger went backwards (${rw.detail}): no approval can be used and no grant, session or intent mandate covers anything until the owner restores the ledger from a backup or runs \`leeway-mcp ledger acknowledge-rewind\` in a terminal, then restarts the server`;
/**
 * Leeway Verified (verified.js issueStatement): records an issued statement in the hash-chained ledger, kind
 * verified_issued, with its id, the SHA-256 of what the owner signed, its expiry, the issuer fingerprint, the ledger
 * head it attests and the agent it is for. Written before the statement is stored; throws when the ledger cannot be
 * written (then nothing is stored) or when the ledger fails verification or went backwards.
 */
export function recordVerifiedIssued({ statement, statementHash, agentId = null, expiresAt, issuer, attestedSeq }, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): no statement is issued`);
    if (ledgerRewind().rewound) throw new Error('the ledger went backwards: no statement is issued until the owner checks it');
    // the statement attests the head it was built on: an entry appended since (another process) makes it stale
    if (attestedSeq != null && v.entries !== attestedSeq) throw new Error(`the ledger moved while the statement was being signed (entry ${v.entries}, the statement attests ${attestedSeq}): issue it again`);
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'verified_issued', statement: String(statement), statementHash: String(statementHash), expiresAt: String(expiresAt), issuer: String(issuer ?? ''), attestedSeq: Number(attestedSeq ?? 0), ...agentTag(agentId) });
  });
}
/** The verified_issued record of statement `id` ({statementHash, seq, expiresAt, agentId}), or null. */
export const ledgerVerifiedIssued = (id) => sync().verifiedIssued.get(String(id)) ?? null;
/**
 * Agent Passport (passport.js issuePassport): records an issued passport in the hash-chained ledger, kind passport_issued,
 * with its id, the SHA-256 of what the owner signed, the policy hash it names, its expiry, the owner key fingerprint and
 * the agent it is for. Written before the passport is stored; throws when the ledger cannot be written (then nothing is
 * stored) or when the ledger fails verification or went backwards (no passport is issued on a broken ledger).
 */
export function recordPassportIssued({ passport, passportHash, policyHash, agentId = null, expiresAt, owner }, now = Date.now()) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the ledger fails verification (${v.error}, entry ${v.firstBadSeq}): no passport is issued`);
    if (ledgerRewind().rewound) throw new Error('the ledger went backwards: no passport is issued until the owner checks it');
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'passport_issued', passport: String(passport), passportHash: String(passportHash), policyHash: String(policyHash), expiresAt: String(expiresAt), owner: String(owner ?? ''), ...agentTag(agentId) });
  });
}
/** The passport_issued record of passport `id` ({passportHash, policyHash, seq, expiresAt, agentId}), or null. */
export const ledgerPassportIssued = (id) => sync().passportIssued.get(String(id)) ?? null;
/** True when the ledger records approval `id` as used. */
export const approvalUsedInLedger = (id) => readLog().consumed.has(String(id));
/** The ledger's records of approvals settled unused: id -> {at, reason} (each id's first approval_voided entry). Read only. */
export const ledgerApprovalsVoided = () => readLog().voided;
/** The ledger's record that approval `id` was settled unused ({at, reason}: its first approval_voided entry), or null. */
export const ledgerApprovalVoid = (id) => readLog().voided.get(String(id)) ?? null;
/** The ledger's record that approval `id` was used ({at: epoch ms or NaN, agentId}: its first approval_used entry), or null. */
export const ledgerApprovalUse = (id) => readLog().consumed.get(String(id)) ?? null;
/**
 * The ledger's record of the request of approval `id` (its first verified approval_requested entry): {usd, unpriced,
 * counterparty}, or null when the ledger holds none. 1.9.0 probation binds an approval's value to it (approvals.js), never
 * to the value approvals.json stores. sync(), not readLog(): called under the ledger lock (consume).
 */
export function ledgerApprovalRequest(id) {
  const c = sync(), k = String(id).toUpperCase();
  if (!c.requested.has(k)) return null;
  return { usd: c.requested.get(k), ...(c.requestedOf.get(k) ?? { unpriced: false, counterparty: '' }) };
}
/**
 * Paid MCP (1.12): the first verified approval_requested entries that record a paid MCP request for pin key `server`
 * (scope|host, paidmcp.js), in ledger order: [{ id, paidMcp, expiresAt }]. approvals.js voidMovedPins settles the open
 * ones whose pins a payment moved. sync(), not readLog(): called under the ledger lock.
 */
export function ledgerPaidMcpRequests(server) {
  const c = sync();
  return (c.paidMcpBy.get(String(server)) ?? []).map((id) => { const r = c.requestedOf.get(id); return { id, paidMcp: r.paidMcp, expiresAt: r.expiresAt ?? null }; });
}
/**
 * One read of the ledger's approval records, for a whole approvals.js read() (red team RT-F3 round 2, N2): each lookup
 * below would otherwise sync() again. `use(id)` and `void(id)` as ledgerApprovalUse / ledgerApprovalVoid, `voided` as
 * ledgerApprovalsVoided. Throws as readLog() does (a ledger that cannot be read).
 */
export function ledgerApprovalState() {
  const c = readLog();
  return Object.freeze({ use: (id) => c.consumed.get(String(id)) ?? null, used: (id) => c.consumed.has(String(id)), void: (id) => c.voided.get(String(id)) ?? null, voided: c.voided });
}
/** True when the ledger already records a decision (approve or deny) on approval `id`: decision links refuse a second one. */
export const approvalDecidedInLedger = (id) => readLog().decided.has(String(id));

// Today's entries from a pre-0.6 ledger.json, imported once into an empty log.
function legacyEntries() {
  try {
    const old = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    return old?.day === dayOf(Date.now()) && Array.isArray(old.entries) ? old.entries : [];
  } catch { return []; }
}
function importLegacy() {
  for (const e of legacyEntries()) append({ at: e.at, valueUsd: Number(e.valueUsd) || 0, counterparty: e.counterparty, memo: e.memo });
}

// One sync() per read: right after a write (within SETTLE_MS) each sync() re-reads and re-hashes the whole file, so a
// second back-to-back call doubled that cost for nothing (docs/BENCHMARKS.md).
function readLog() {
  const c = sync();
  if (c.lines || !legacyEntries().length) return c;
  withLock(() => { if (!sync().lines) importLegacy(); });
  return sync();
}

// In-flight spends (claims) at or before `t`, shaped like ledger entries (the agent a claim was made for included).
// `open`: a hold (a reservation, not a journalled spend) that is still open. record() writes its spend at the time it is
// called, which is after now, so an open hold is a spend of today whatever day it was asked on (1.5.3 review r2, F1): a
// hold asked before 00:00 UTC and decided after it, or decided before it and recorded after it, counts in today's totals.
// A journalled spend keeps its own time in the ledger (journalSpend), so it counts on its own day.
// A decision about now (`t` no more than NEAR_CLOCK_MS before the clock, or later: what reserveSpend, evaluate and the
// views ask) counts every in-flight spend, whatever its stamp: a hold stamped after `t` was made before a backwards step
// of the clock (a manual change, a large NTP correction) or by a process whose clock is ahead, and it is in flight now. It
// counts as made at `t` (its day and the last hour), so the step never frees budget until the clock catches up (red team
// r1-midnight, 1.12). A question about a time well before the clock (a replay, a test of another day) keeps the stamps:
// only what was in flight at or before `t` counts.
const pendingOf = (claims, t, agent = undefined) => {
  const live = t >= Date.now() - NEAR_CLOCK_MS;
  return claims.filter((x) => typeof x.at === 'number' && (x.at <= t || (live && Number.isFinite(x.at))) && (agent === undefined || sameAgent({ agentId: x.agent }, agent))).map((x) => { const at = Math.min(x.at, t); return { at: new Date(at).toISOString(), day: dayOf(at), valueUsd: x.usd, counterparty: x.who || '', ...(x.action && { action: x.action }), ...(x.agent != null && { agentId: String(x.agent) }), ...(!x.journal && { open: true }) }; });
};
// The in-flight spends that count on UTC day `day`: the open holds, and the journalled spends of that day
const pendingOn = (pending, day) => pending.filter((e) => e.open || e.day === day);

/**
 * The spends the policy file's budgets look at for a decision at `t`: every ledger spend on the last `days` UTC days
 * (today included) plus every in-flight reservation, all agents. Read under the ledger lock by reserveSpend, so two
 * parallel spends never both pass a daily, weekly or monthly budget.
 */
function policyHistory(c, t, days, claims = readClaims()) {
  const keys = new Set(Array.from({ length: Math.max(1, days) }, (_, i) => dayOf(t - i * 24 * HOUR_MS)));
  // an open hold counts at the decision time: its spend is recorded at or after it (pendingOf), so a hold asked before
  // 00:00 UTC (or a policy file's local midnight) counts in the day, week or month the decision is made in
  const at = new Date(t).toISOString(), day = dayOf(t);
  return [...[...keys].flatMap((d) => c.byDay.get(d) ?? []), ...pendingOf(claims, t).map((e) => (e.open ? { ...e, at, day } : e)).filter((e) => keys.has(e.day))];
}
const contexts = [new WeakMap(), new WeakMap()]; // [single-agent, multi-agent]: ledger entry -> its action context
const contextOf = (e, multiAgent) => {
  const m = contexts[multiAgent ? 1 : 0];
  let c = m.get(e);
  if (!c) { c = entryContext(e, { multiAgent }); m.set(e, c); }
  return c;
};
/** Multi-agent mode (a registry is configured): rules see the authenticated agent; otherwise SINGLE_AGENT. */
export const policyMultiAgent = () => { try { return Boolean(agentRegistryOn()); } catch { return true; } };

// Totals for the UTC day of `now`, per counterparty, and the rolling 60-minute window ending at `now`.
// In-flight spends (reservations made right before signing, see reserveSpend) count like ledger
// entries, so parallel requests cannot all pass against the same remaining budget.
// `agent` (an id, or undefined for everything): only that agent's entries and in-flight claims (multi-agent mode).
// From the running day totals (addDayAgg): O(counterparties today + entries in the last hour), not O(today's entries).
function stateAt(c, now, claims = readClaims(), agent = undefined) {
  const t = new Date(now).getTime(), day = dayOf(t);
  const key = agent === undefined ? ALL_AGENTS : agentOf({ agentId: agent === '' ? null : agent });
  const pending = pendingOf(claims, t, agent).map(({ agentId, ...e }) => e); // eslint-disable-line no-unused-vars
  const slotOf = (d) => c.dayAgg.get(d)?.get(key);
  const s = slotOf(day);
  // every open hold counts today, whatever day it was asked on (pendingOf): a decision after 00:00 UTC sees the holds of
  // requests asked before it (lockedNow) and of spends decided before it and recorded after it
  const pendingToday = pendingOn(pending, day);
  let spent = s ? s.sum : 0;
  for (const e of pendingToday) spent += e.valueUsd;
  const byCounterparty = {};
  if (s) for (const [k, v] of s.byCp) byCounterparty[k] = v;
  for (const e of pendingToday) if (e.counterparty) byCounterparty[e.counterparty] = (byCounterparty[e.counterparty] ?? 0) + e.valueUsd;
  for (const k of Object.keys(byCounterparty)) byCounterparty[k] = round(byCounterparty[k]); // summed raw, rounded once
  // what reached an address or host as a party of a spend (not its counterparty) today: LEEWAY_COUNTERPARTY_LIMITS
  const byParty = {};
  if (s?.byParty) for (const [k, v] of s.byParty) byParty[k] = v;
  for (const e of pendingToday) for (const p of partiesOf(e)) byParty[p] = (byParty[p] ?? 0) + e.valueUsd;
  for (const k of Object.keys(byParty)) byParty[k] = round(byParty[k]);
  // the rolling 60-minute window: entries of this day and the day an hour ago whose time is in (t - 1 h, t]
  const lo = t - HOUR_MS;
  let transactions = 0, microPayments = 0;
  const count = (e) => {
    const at = Date.parse(e.at);
    if (!(at > lo && at <= t)) return;
    transactions++;
    // $0 entries (calls that moved no priced value) count as transactions, not as micro-payments
    if (e.valueUsd > 0 && e.valueUsd <= policy.microAllowanceUsd) microPayments++;
  };
  for (const d of new Set([dayOf(lo), day])) {
    const x = slotOf(d);
    if (!x) continue;
    const a = firstAbove(x.pmax, lo);
    if (x.mono) {
      const b = firstAbove(x.pmax, t), mp = microPrefix(x, policy.microAllowanceUsd);
      transactions += b - a; microPayments += mp[b] - mp[a];
    } else for (let i = a; i < x.list.length; i++) count(x.list[i]);
  }
  for (const e of pending) count(e);
  // the day's micro-payments the policy let through on its own (LEEWAY_MICRO_DAILY_USD), in-flight micro claims included
  let microSpent = s ? ownMicroSum(s) : 0;
  for (const e of pendingToday) if (isMicro(e, policy.microAllowanceUsd)) microSpent += e.valueUsd;
  return {
    day, byCounterparty, byParty,
    spentUsd: round(spent),
    microSpentUsd: round(microSpent),
    lastHour: { transactions, microPayments },
    // the day's entries (report, policy-file rules), built only when read
    get today() { return [...(s ? s.list : []), ...pendingToday]; },
  };
}
/** Tests only: stateAt() over the current ledger and claims (the incremental day totals). */
export const _stateAtForTest = (now = Date.now(), agent = undefined) => { const r = stateAt(readLog(), now, readClaims(), agent); return { ...r, today: r.today }; };

/**
 * Evaluate a proposed spend. `now` (Date or ms) is injectable for tests. `grants: false` ignores spend
 * grants (equity buys). `grantScope` narrows which grants may cover the spend: swaps pass
 * swapGrantScope(chain, sellToken), so only a grant for that exact scope matches, while limits, budgets
 * and lists still apply to the counterparty ("kyberswap"). When a grant covers the spend, `grant` is its
 * id and `coveredReasons` what it waived.
 * @returns {{decision: 'allow'|'needs_approval'|'deny', reasons: string[], remainingTodayUsd: number, counterparty: string, lastHour: {transactions: number, microPayments: number}, grantScope?: string, grant?: string, coveredReasons?: string[]}}
 */
/**
 * The policy decision, in three layers (each spend is charged to at most one permission):
 *   1. evaluateEnv: environment limits, then a budget session or spend grant (intent mandates: claimMandate, which
 *      runs the same layers on the mandate's decision);
 *   2. policyLayer: the policy file (tighten only; a tightened decision loses grant / session / mandate coverage);
 *   3. radarLayer: the spend radar pause (tighten only).
 */
export function evaluate(args = {}) {
  const t0 = otelEvalStart(); // OpenTelemetry (otel.js, opt-in): 0 and no work when the export is off
  // the policy file's recipient condition needs the new-recipient status even with LEEWAY_NEW_RECIPIENT off
  const doc = args.policyDoc === undefined ? policyFile.doc : args.policyDoc;
  const r = stopLayer(radarLayer(policyLayer(evaluateEnv({ ...args, recipientStatus: docUsesRecipient(doc) }), args), args), args);
  if (t0) otelNoteEvaluation(r, args, t0);
  return r;
}

/**
 * The stop switch, the very last layer (leeway-mcp stop, Telegram /stop): while spending is stopped every decision is a
 * deny that names the stop, whatever a grant, session, mandate or the micro-allowance would cover; only a revoke
 * (stopExempt) keeps the decision it had. execute.js gate() checks the stop again before anything is signed.
 */
function stopLayer(r, { now = Date.now(), action, valueUsd } = {}) {
  if (r.decision === 'deny' && r.stopped) return r;
  // evaluateEnv read the ledger a moment ago in this same synchronous call: its state is the module cache
  const s = cache ? stopIn(cache, now) : spendStop(now);
  if (!s) return r;
  if (stopExempt(action ?? r.action)) {
    // a revoke passes a stop only when it costs next to nothing (the fee is what the policy prices for it): one that would
    // burn fees goes to the owner, never refused (revokes must stay possible during an incident)
    const v = Number(valueUsd) || 0;
    if (!(v > STOP_REVOKE_MAX_USD) || r.decision === 'deny') return r;
    const { grant, session, mandate, coveredReasons, ...rest } = r;
    return { ...rest, decision: 'needs_approval', reasons: [`${stopReason(s)}; a revoke may pass it only when it costs at most $${STOP_REVOKE_MAX_USD} (fee included), this one is priced at $${v.toFixed(2)}: the owner decides`], stopped: s };
  }
  const { grant, session, mandate, coveredReasons, ...rest } = r;
  // reduce-only (1.15): the decision it had before the stop is kept under a symbol key (never serialised), for the exit
  // check after the simulation (reduceonly.js reduceExitGate); a deny stays a deny
  return { ...rest, decision: 'deny', reasons: [stopReason(s), ...(r.decision === 'deny' ? r.reasons : [])], stopped: s, ...(s.mode === REDUCE_MODE && r.decision !== 'deny' && { [PRE_STOP]: r }) };
}

/**
 * Spend radar pause (LEEWAY_RADAR_PAUSE_ON), the last layer: what would pass now needs the owner; no grant, session,
 * mandate or micro-allowance covers it. Never turns a deny or needs_approval into anything else.
 */
function radarLayer(r, { now = Date.now() } = {}) {
  const pause = r.decision === 'allow' ? radarPause(now) : null;
  if (!pause) return r;
  const { grant, session, mandate, coveredReasons, ...rest } = r;
  return { ...rest, decision: 'needs_approval', reasons: [`spend radar pause: rule ${pause.rules.join(', ')} fired (LEEWAY_RADAR_PAUSE_ON); every action needs the owner until ${pause.until.slice(0, 16).replace('T', ' ')} UTC`], radarPause: pause };
}

/**
 * An action decided (and counted) before, signed now: the MCP gateway's `execute` tools sign what a prepare call the
 * policy decided returned (red team presets R2, M1). The owner's brakes are read again, as a call of the decided
 * counterparty that moves no new value: the agent registry (an agent disabled since: deny), the denylist and the
 * screening lists, the policy file, the spend radar pause, the stop switch, a ledger that cannot be trusted (spending
 * stops), and a day's spend above the daily limit as it is now (a limit lowered since; `daily` false skips it for an action
 * the owner approved one by one, which may itself be what took the day over the limit). Two rules are not applied again,
 * since the action was counted when it was decided: the allowlist's park of a call that moves no value, and the velocity
 * limits.
 * The stop switch (1.9.0, docs/STOP.md: `leeway-mcp stop`, Telegram /stop, the circuit breaker, the agent's self-stop) is a
 * deny that names the stop, whatever else the recheck says, and it has no revoke exemption here: what the upstream signs
 * for an execute is not read by Leeway, so it cannot be told to only take authority away (1.9.0 merge of the presets).
 * @returns {{decision: 'allow'|'needs_approval'|'deny', reasons: string[], stopped?: object}}
 */
export function recheckDecided({ counterparty = '', parties = [], action = null, agent = null, daily = true, now = Date.now() } = {}) {
  const kinds = [];
  const args = { valueUsd: 0, recipient: counterparty, parties: Array.isArray(parties) ? parties : [], action, agent, now, grants: false, sessions: false, kindsOut: kinds };
  let r = evaluateEnv({ ...args, recipientStatus: docUsesRecipient(policyFile.doc) });
  if (r.decision === 'needs_approval') {
    const waived = new Set(kinds.filter((x) => x.kind === 'allowlist' || x.kind === 'velocity').map((x) => x.reason));
    if (r.reasons.length && r.reasons.every((x) => waived.has(x))) r = { ...r, decision: 'allow', reasons: ['within all limits'] };
  }
  r = radarLayer(policyLayer(r, args), args);
  // an unreadable ledger is refused below (readLog throws), as before; the stop is read from the same state
  let c = null;
  try { c = readLog(); } catch { c = null; }
  const stop = c ? stopIn(c, now) : null;
  if (stop) return { decision: 'deny', reasons: [stopReason(stop), ...(r.decision === 'deny' ? r.reasons : [])], stopped: stop };
  if (r.decision !== 'allow') return { decision: r.decision, reasons: r.reasons };
  if (!c) c = readLog();
  const distrust = ledgerDistrust(c);
  if (distrust) return { decision: 'deny', reasons: [distrust] };
  if (!daily) return { decision: 'allow', reasons: r.reasons };
  const claims = readClaims(now);
  const g = stateSeen(c, now, claims);
  if (!fitsBudget(g.spentUsd, 0, policy.dailyLimitUsd)) return { decision: 'needs_approval', reasons: [`today's spend ($${usdShown(g.spentUsd)}) is above the daily limit of $${policy.dailyLimitUsd}`] };
  const ag = agent == null || agent === '' ? null : resolveAgent(String(agent));
  if (ag?.limits) {
    const la = stateSeen(c, now, claims, String(agent));
    if (!fitsBudget(la.spentUsd, 0, ag.limits.dailyLimitUsd)) return { decision: 'needs_approval', reasons: [`agent ${agent}: today's spend ($${usdShown(la.spentUsd)}) is above its daily limit of $${ag.limits.dailyLimitUsd}`] };
  }
  return { decision: 'allow', reasons: r.reasons };
}

/**
 * The policy file as the final, restricting layer: matching rules can turn allow into needs_approval or deny, and
 * needs_approval into deny, never the other way. A tightened decision loses any grant or session coverage. Every
 * decision carries the action context (`action`, so reserveSpend re-evaluates the same action) and, with a policy file,
 * `policy_file`: its sha256, the rules that matched and (with `trace: true`) why each other rule did not.
 * `policyDoc` overrides the file in force (tests, policy_explain, replay); null disables it.
 */
function policyLayer(r, { valueUsd, parties = [], action, policyDoc, trace = false, agent = null, now = Date.now() }) {
  // the parties travel in the action (normalised), so the claim, the ledger entry and reserveSpend's re-evaluation keep them
  const act = normAction({ ...(action && typeof action === 'object' ? action : {}), parties: [...(Array.isArray(action?.parties) ? action.parties : []), ...(Array.isArray(parties) ? parties : [])] });
  const doc = policyDoc === undefined ? policyFile.doc : policyDoc;
  const out = { ...r, ...(Object.keys(act).length && { action: act }) };
  if (!doc) return out;
  const t = new Date(now).getTime();
  // the acting agent: in multi-agent mode the agent this request authenticated as (none: unknown, fails closed), else
  // the fixed SINGLE_AGENT (LEEWAY_AGENT_ID is only a label there)
  const multiAgent = policyMultiAgent();
  const who = multiAgent ? (agent == null || agent === '' ? null : String(agent)) : SINGLE_AGENT;
  const input = { ...act, counterparty: r.counterparty, parties: act.parties ?? [], ...(who && { agent: who }), ...(r.recipientStatus && { recipient: r.recipientStatus }), valueUsd: Number(valueUsd) || 0, at: t };
  const history = policyHistory(readLog(), t, historyDays(doc)).map((e) => contextOf(e, multiAgent));
  lockHeartbeat();
  // bounded (BUDGET_LIMITS: past it the decision is deny), with the ledger lock's heartbeat while it counts
  const res = applyRules(doc, input, { base: r.decision, history, tick: lockHeartbeat });
  const info = { sha256: doc.sha256, matched: res.matched.map((m) => m.rule), ...(input.parties.length && { parties: input.parties }), ...(trace && { trace: res.trace }) };
  const decision = stricter(r.decision, res.decision); // never looser than the environment policy, whatever applyRules says
  if (rank(decision) === rank(r.decision)) return { ...out, reasons: [...r.reasons, ...res.reasons], policy_file: info };
  // tightened: the allow reasons (micro-allowance, grant, session or mandate coverage) no longer hold; what a grant,
  // session or mandate waived is a reason again
  const { grant, session, mandate, coveredReasons, ...rest } = out;
  const kept = r.decision === 'allow' ? (coveredReasons ?? []) : r.reasons;
  return { ...rest, decision, reasons: [...kept, ...res.reasons], policy_file: info };
}

// Red team AB-2: a ledger that fails verification or went backwards is no basis for budgets (totals rebuilt from it can
// be lower than what was really spent): every spend that moves value needs a human while it holds. Why the ledger
// cannot be trusted now, or null.
// While it holds an approval cannot be used either (markApprovalUsed refuses), so the spend is blocked, not parked, and the
// reason says how to recover. `locked`: the caller holds the ledger lock (reserveSpend, claimMandate). A pending-spend
// journal line that cannot be read stops spending the same way (journalProblem): it may be a spend the totals lack.
const REWIND_STOP = 'spending stops until the owner checks the ledger: restore the newest copy of ledger.jsonl and ledger.head.json from a backup, or, if the change was the owner\'s, accept the ledger as it is with `leeway-mcp ledger acknowledge-rewind` in a terminal; then restart the server';
function ledgerDistrust(c, locked = false) {
  const jp = journalProblem();
  if (jp) return jp;
  const cp = claimsProblem();
  if (cp) return cp;
  if (!c.chainOk) {
    const at = c.bad ? `at entry ${c.bad.seq} (${c.bad.error})` : '(an entry was edited, removed, reordered or inserted)';
    return `the spend ledger fails verification ${at}: spending stops until the owner checks the ledger. Run verify_ledger (\`leeway-mcp ledger verify\`) to see the entry; restore ledger.jsonl from a backup, or cut it back to the entries before that one, run \`leeway-mcp ledger acknowledge-rewind\` in a terminal and restart the server`;
  }
  if (rewoundHere) return `the spend ledger went backwards while this server ran (${rewoundHere.replace(/^the ledger went backwards: /, '')}): ${REWIND_STOP}`;
  if (rv.failed) return `the spend ledger could not be read in full to re-verify it (${rv.failed.error}): spending stops until it can be read again (another process may hold a lock on ledger.jsonl)`;
  const m = readMark();
  // null only when the rewind check passes: a seq-0 marker (or none) on an empty ledger is a first start only when no
  // state names entries the ledger lacks (rewindOf), and an emptied ledger given back its seq-0 marker is blocked like a
  // shorter one (1.0.3 recheck P2)
  let rw = rewindOf(m && m.seq > c.lines ? readLog() : c, m); // the marker was read after `c`: re-sync when it is ahead
  // a rewind seen outside the lock is confirmed under it, where no other writer can be between its ledger line and its
  // marker (the reads are ordered for that too; this is the backstop)
  if (rw.rewound && rw.kind !== 'process' && !locked) rw = withLock(() => ledgerRewind());
  return rw.rewound ? `the spend ledger went backwards (${rw.detail}): ${REWIND_STOP}` : null;
}
// Red team AB-2: the highest ledger total this process has seen for each UTC day, overall and per agent. A re-read of a
// ledger that lost or lowered entries never lowers a day's total below it (like endedSeen for sessions).
const daySpentSeen = new Map();
function stateSeen(c, now, claims = readClaims(), agent = undefined) {
  const st = stateAt(c, now, claims, agent);
  const ledgerOnly = claims.length ? stateAt(c, now, [], agent).spentUsd : st.spentUsd;
  const k = `${st.day}|${agent === undefined ? '*' : agentOf({ agentId: agent === '' ? null : agent }) ?? '-'}`;
  const seen = daySpentSeen.get(k) ?? 0;
  if (ledgerOnly >= seen) { daySpentSeen.set(k, ledgerOnly); return st; }
  return { ...st, spentUsd: round(st.spentUsd + (seen - ledgerOnly)) };
}

/** Why a micro-payment over the micro daily cap needs a human (LEEWAY_MICRO_DAILY_USD, 1.5.3). */
export const microCapReason = (spent, cap) => `micro-payments today: $${usdShown(spent)} of the $${cap} micro daily cap (LEEWAY_MICRO_DAILY_USD): a human decides${strictUnkeyed() ? ` (without an owner key the default cap is $${MICRO_DAILY_UNKEYED_USD} a day)` : ''}`;
/** Why unpriced value needs a human (onchain.js simulateTx and firewall.js give the same reason). */
export const UNPRICED_REASON = 'outgoing value could not be priced: a human decides (the micro-allowance and grants do not apply to unpriced value)';
// `valueUsd` is the unrounded USD value (callers never round it; round only for display). `unpriced`: part of the value
// could not be priced (valueUsd holds the priced part only). `movesValue` (simulateTx): whether anything leaves at all,
// from raw amounts (gas left out); undefined for callers without a simulation.
/**
 * LEEWAY_ALLOWLIST_PARTIES=on (1.11, opt-in): the addresses of one spend that the allowlist binds besides its counterparty
 * `who` (canonical, each once, `who` left out). Off (the default) the allowlist checks the counterparty only. `bind` (the
 * simulation, onchain.js simulateTx) is what a transaction binds: every address the simulation traces receiving value,
 * whoever moved it (value a listed contract passes on included), the destination-chain recipient of a known bridge call
 * and every spender granted a right (a revoke grants none); on a swap on Leeway's own route the sold token sent to the
 * aggregator (at most the quoted amount in) is not bound while the bought token reaches the wallet at the quote's
 * minimum, anything else is, and everything traced is when the bought token does not arrive. Callers without
 * a simulation pass `parties`: the x402 / MPP pay-to, every spender of a permit the firewall decodes, the payee and the
 * addresses beside it of an MCP gateway call (docs/POLICY.md, "The allowlist and the parties of a spend").
 */
export function allowlistPartiesOf({ who = '', parties = [], bind = null } = {}) {
  const list = Array.isArray(bind) ? bind : Array.isArray(parties) ? parties : [];
  return [...new Set(list.filter((x) => typeof x === 'string' && x).map(normCounterparty))].filter((p) => p && p !== who);
}

function evaluateEnv({ valueUsd, recipient = '', merchant = '', flagged = false, reputationUnavailable = false, grants = true, grantScope = '', parties = [], receivers = null, bind = null, bindExchange = null, bindUnverified = [], bindNamed = [], bindNamedContract = [], bindNamedLoose = [], bindNamedRevoke = [], bindNamedUnread = 0, bindNamedCapped = false, named = null, namedRevoke = null, namedSkip = [], screen = null, alsoScreen = [], lookalike = null, lookalikeIncomplete = false, x402 = false, x402Host = '', x402Via = '', sessions = true, agent = null, now = Date.now(), kindsOut = null, ledgerLocked = false, recipients = null, recipientStatus = false, action = null, called = null, unpriced = false, partyValueUsd = null, partyUnpriced = null, movesValue, recipientsIncomplete = false }) {
  const c = readLog();
  const claims = readClaims();
  const l = stateSeen(c, now, claims);
  const who = normCounterparty(merchant || recipient);
  const reasons = [];
  let decision = 'allow';
  const deny = (r) => { decision = 'deny'; reasons.push(r); };
  // kindsOut (internal, claimMandate): which kind of rule asked for a human, so an intent mandate waives only the
  // approval-type ones (owner rule, per-transaction limit, remaining daily budget)
  const ask = (r, kind) => { if (decision !== 'deny') decision = 'needs_approval'; reasons.push(r); if (kindsOut) kindsOut.push({ kind, reason: r }); };
  let velocity = false; // a velocity limit was hit: no budget session waives it

  // Multi-agent mode: the spend counts against this agent's own budget AND the global (treasury) one. The agent's
  // limits come already clamped by the global ones (agents.js), so they can only be stricter. An id that is not an
  // active registered agent (unknown, disabled, token revoked, unsigned) is denied.
  const agentId = agent == null || agent === '' ? null : String(agent);
  const ag = agentId ? resolveAgent(agentId) : null;
  const A = ag?.limits ?? null;
  const la = A ? stateSeen(c, now, claims, agentId) : null;
  const agentRemaining = A ? Math.max(0, A.dailyLimitUsd - la.spentUsd) : Infinity;
  const remaining = Math.min(Math.max(0, policy.dailyLimitUsd - l.spentUsd), agentRemaining);
  if (agentId && !ag) deny(`agent ${agentId} is not an active registered agent (unknown, disabled or its token was revoked)`);

  if (!(valueUsd >= 0)) deny('value must be a non-negative number');
  if (flagged) deny('counterparty is flagged as malicious');
  // a Solana address is named in a reason as it was given, not in the lower case every list compares (red team 1.8.0
  // round 5, R5-3); anything else as compared
  const shownParty = (n) => [merchant, recipient, ...parties, ...(Array.isArray(alsoScreen) ? alsoScreen : [])].map((x) => cpExact(x, n)).find(Boolean) ?? n;
  // a host entry also denies its subdomains (deniedBy, 1.5.4)
  { const e = who && deniedBy(who); if (e) deny(deniedWhy(who, e, shownParty(who))); }
  // whoever really receives the value (x402 pay-to, token transfer recipients, allowance spenders)
  // `alsoScreen`: other addresses the call carries (the MCP gateway: every address in a held call's arguments): only the
  // denylist and the lists below see them, so a listed one is refused by name (red team 1.8.0 round 3, R3-3)
  const extraScreen = Array.isArray(alsoScreen) ? alsoScreen : [];
  // `receivers` (the simulation): every address that receives value in the transaction, value a called contract passes on
  // included (onchain.js); the denylist checks each one
  const received = Array.isArray(receivers) ? receivers.filter((x) => typeof x === 'string' && x) : [];
  const deniedParty = new Set();
  for (const p of new Set([...parties, ...extraScreen, ...received].map(normCounterparty))) { const e = p && p !== who && deniedBy(p); if (e) { deniedParty.add(p); deny(deniedWhy(p, e, shownParty(p))); } }
  // N3 (1.12) `named` (the simulation): the calldata of the agent's calls and their targets; a denylisted address it names
  // is refused, whatever moves (an escrow's depositFor(0xB…, amount) credits 0xB… inside the contract, with no transfer)
  const deniedNamed = deniedNamedIn(named, namedSkip);
  for (const p of deniedNamed) if (p !== who && !deniedParty.has(p)) deny(`${p} is on the denylist (the calldata of this spend names it)`);
  // `namedRevoke` (the simulation): revoke-shaped calls Leeway could not confirm as plain revokes (a contract that is not a
  // known token, no Approval(0) event); a listed address only they name is decided below, once `valueMoves` is known
  const revokeNamed = deniedNamedIn(namedRevoke, namedSkip).filter((p) => p !== who && !deniedParty.has(p) && !deniedNamed.includes(p));
  // recipient screening (sanctions.js, LEEWAY_SANCTIONS): a listed counterparty or recipient is a hard deny, like the
  // denylist; deny is sticky, so no owner approval, grant, session or mandate covers it. `screen` (the simulation) lists the
  // every from and to of every traced transfer and the spenders that receive rights (a plain revoke's spender is left
  // out); other callers screen every party. The hits are returned as `sanctioned` (ledger policy_denied, radar)
  const screened = screenReasonsDetail([who, ...(Array.isArray(screen) ? screen : parties), ...extraScreen]);
  for (const r of screened.reasons) deny(r);
  if (valueUsd > policy.hardCapUsd) deny(`exceeds hard cap of $${policy.hardCapUsd}`);
  else if (A && valueUsd > A.hardCapUsd) deny(`exceeds the hard cap of agent ${agentId} ($${A.hardCapUsd})`);
  // The allowlist applies to every amount except a priced payment within the micro-allowance. With a micro-allowance of
  // 0 nothing is exempt. A spend off the allowlist that moves value (any raw outflow, priced or not: dust, 1 wei, an
  // unpriced token) is refused. A call that moves no value at all (a revoke, a $0 call, a $0 permit) is parked: the
  // owner decides, and no micro-allowance, grant, session or mandate covers it. The same rule for the agent's own
  // allowlist (multi-agent mode). `movesValue` comes from the simulation (raw outflows, gas left out); callers without
  // one fall back to the value they name. The exemption is judged on the value the parties receive: `partyValueUsd` /
  // `partyUnpriced` (the simulation, when the client set network fee fields) leave the network fee out, which no party
  // receives, so a request decides the same with fee fields (the firewall) as without (send_transaction); the limits
  // below still count the fee in `valueUsd`.
  const fromParty = typeof partyValueUsd === 'number' && partyValueUsd >= 0 && partyValueUsd <= valueUsd && typeof partyUnpriced === 'boolean';
  const exemptUsd = fromParty ? partyValueUsd : valueUsd;
  const exemptUnpriced = fromParty ? partyUnpriced : unpriced;
  const microExempt = !exemptUnpriced && exemptUsd > 0 && exemptUsd <= policy.microAllowanceUsd;
  const valueMoves = typeof movesValue === 'boolean' ? movesValue : (valueUsd > 0 || unpriced === true);
  const offList = policy.allowlist.length && who && !policy.allowlist.includes(who) ? `${who} is not on the allowlist`
    : A?.allowlist && who && !A.allowlist.includes(who) ? `${who} is not on the allowlist of agent ${agentId}` : null;
  // LEEWAY_ALLOWLIST_PARTIES=on (1.11, opt-in): every address the spend binds must be on the list too (allowlistPartiesOf),
  // by the same rule as the counterparty: value moves, refused; nothing moves, parked; a priced payment within the
  // micro-allowance exempt. A bridge destination no address can stand for is parked. Off (the default), nothing below runs.
  // A swap on Leeway's own route that bought a token outside Leeway's known-token list (onchain.js `bindExchange`): its
  // narrower exchange binding counts only when that token is on every allowlist in force; else `bind` (every receiver)
  const apOn = Boolean(policy.allowlistParties && who && (policy.allowlist.length || A?.allowlist));
  const exToken = bindExchange && typeof bindExchange === 'object' && Array.isArray(bindExchange.bind) ? normCounterparty(bindExchange.token) : '';
  const exListed = Boolean(exToken && (policy.allowlist.length || A?.allowlist) && (!policy.allowlist.length || policy.allowlist.includes(exToken)) && (!A?.allowlist || A.allowlist.includes(exToken)));
  // N3 (1.12) `bindNamed` (the simulation): accounts the calldata names as typed address arguments, bound like a receiver
  const namedBind = Array.isArray(bindNamed) ? bindNamed.filter((x) => typeof x === 'string' && x) : [];
  const bindIn = exListed ? bindExchange.bind : Array.isArray(bind) && namedBind.length ? [...bind, ...namedBind] : bind;
  const apBound = policy.allowlistParties && Array.isArray(bindIn) ? allowlistPartiesOf({ bind: bindIn }) : null;
  const apParties = apOn ? allowlistPartiesOf({ who, parties, bind: bindIn }) : [];
  const namedOnly = new Set(allowlistPartiesOf({ bind: namedBind }).filter((p) => !(Array.isArray(bind) && allowlistPartiesOf({ bind }).includes(p))));
  const offG = policy.allowlist.length ? apParties.filter((p) => !policy.allowlist.includes(p)) : [];
  const offA = A?.allowlist ? apParties.filter((p) => !A.allowlist.includes(p) && !offG.includes(p)) : [];
  const names = (xs) => `${xs.slice(0, 3).map(shownParty).join(', ')}${xs.length > 3 ? ` (+${xs.length - 3})` : ''}`;
  const partyWhy = (xs, list) => `${names(xs)} ${xs.length > 1 ? 'are' : 'is'} not on the allowlist${list ? ` of agent ${agentId}` : ''} (a party of this spend: ${xs.every((x) => namedOnly.has(x)) ? `the calldata names ${xs.length > 1 ? 'them as accounts' : 'it as an account'} (no contract code), which the called contract may credit with value` : `${xs.length > 1 ? 'they receive' : 'it receives'} value or a right in it`}; LEEWAY_ALLOWLIST_PARTIES=on)`;
  const partyHow = (xs, list) => `to allow ${xs.length > 1 ? 'them' : 'it'}, add ${xs.length > 1 ? 'them' : 'it'} to ${list ? `the allowlist of agent ${agentId}` : 'LEEWAY_ALLOWLIST'} (a contract the protocol routes the value through, such as a pool, a strategy or a receipt token, counts too)`;
  const partyOff = offG.length ? [partyWhy(offG, false), partyHow(offG, false)] : offA.length ? [partyWhy(offA, true), partyHow(offA, true)] : null;
  const unverifiedDest = apOn && !microExempt && Array.isArray(bindUnverified) ? bindUnverified.filter((x) => typeof x === 'string' && x) : [];
  // N3 (1.12): off the list, the owner decides for `bindNamedContract` (contracts named as typed address arguments),
  // `bindNamedLoose` (address-shaped words of calldata no known signature decodes, with no contract code: a large number
  // can look like one) and `bindNamedRevoke` (whom a revoke Leeway could not confirm takes a right from: a revoke grants
  // nothing, so never refused); `bindNamedUnread`: more addresses than could be read (`bindNamedCapped`: the scan stopped
  // at its cap)
  const offLists = (p) => Boolean((policy.allowlist.length && !policy.allowlist.includes(p)) || (A?.allowlist && !A.allowlist.includes(p)));
  const namedOff = (xs) => (apOn && !microExempt && Array.isArray(xs) ? allowlistPartiesOf({ who, bind: xs }).filter((p) => offLists(p) && !apParties.includes(p)) : []);
  const contractOff = namedOff(bindNamedContract);
  const looseOff = namedOff(bindNamedLoose).filter((p) => !contractOff.includes(p));
  const revokeOff = namedOff(bindNamedRevoke).filter((p) => !contractOff.includes(p) && !looseOff.includes(p) && !revokeNamed.includes(p));
  const namedUnread = apOn && !microExempt && Number.isSafeInteger(bindNamedUnread) && bindNamedUnread > 0 ? bindNamedUnread : 0;
  const allowlistPark = (Boolean(offList || partyOff) && !microExempt && !valueMoves) || unverifiedDest.length > 0 || contractOff.length > 0 || looseOff.length > 0 || revokeOff.length > 0 || namedUnread > 0 || revokeNamed.length > 0;
  const PARK = 'the call moves no value, so the owner decides (no micro-allowance, grant, session or mandate covers it)';
  // N3 (1.12): a listed spender named only by an unverified revoke: removing an allowance is the owner's safety action, so
  // it is parked (never refused) while nothing moves; with value moving it is refused, as any address the calldata names
  for (const p of revokeNamed) {
    if (valueMoves) deny(`${p} is on the denylist (the calldata of this spend names it)`);
    else ask(`${p} is on the denylist, and this spend is an unverified revoke of its allowance or other right (the contract is not a token Leeway knows, and no event in the simulation confirms the revoke): approving revokes it; the owner decides (no micro-allowance, grant, session or mandate covers it)`, 'denylist');
  }
  if (offList && !microExempt) { if (valueMoves) deny(offList); else ask(`${offList}: ${PARK}`, 'allowlist'); }
  if (partyOff && !microExempt) { if (valueMoves) deny(`${partyOff[0]}; ${partyOff[1]}`); else ask(`${partyOff[0]}: ${PARK}; ${partyOff[1]}`, 'allowlist'); }
  if (unverifiedDest.length) ask(`a destination of this spend cannot be checked against the allowlist (${unverifiedDest.slice(0, 3).join('; ')}; LEEWAY_ALLOWLIST_PARTIES=on): the owner decides (no micro-allowance, grant, session or mandate covers it)`, 'allowlist');
  // the hint comes before the rest, so a channel that cuts a long reason (the Telegram card) still shows it; none for a
  // word that reads as a number (an amount changes with every trade: listing it would not help)
  const them = (xs) => (xs.length > 1 ? 'them' : 'it');
  const askNamed = (xs, what, hint = true) => ask(`${names(xs)} ${xs.length > 1 ? 'are' : 'is'} named in the calldata of this spend (${what}) and not on the allowlist${hint ? `; to allow ${them(xs)} without asking, add ${them(xs)} to the allowlist` : ''} (LEEWAY_ALLOWLIST_PARTIES=on; the called contract may credit ${them(xs)} with value): the owner decides (no micro-allowance, grant, session or mandate covers it)`, 'allowlist');
  if (contractOff.length) askNamed(contractOff, contractOff.length > 1 ? 'contracts, as address arguments' : 'a contract, as an address argument');
  // a codeless word with 6 or more leading zero bytes (below 2^112) reads as a number, such as an amount, more likely
  // than as an account: shown as a number too, with no hint
  const numberLike = (p) => /^0x0{12}/.test(p);
  const looseAddr = looseOff.filter((p) => !numberLike(p)), looseNum = looseOff.filter(numberLike);
  if (looseAddr.length) askNamed(looseAddr, looseAddr.length > 1 ? 'address-shaped words with no contract code' : 'an address-shaped word with no contract code');
  if (looseNum.length) askNamed(looseNum, `${looseNum.length > 1 ? 'address-shaped words with no contract code; they may be numbers, such as amounts' : 'an address-shaped word with no contract code; it may be a number, such as an amount'}: ${looseNum.slice(0, 3).map((p) => BigInt(p).toString()).join(', ')}`, false);
  if (revokeOff.length) ask(`${names(revokeOff)} ${revokeOff.length > 1 ? 'are' : 'is'} not on the allowlist, and this spend is an unverified revoke of ${revokeOff.length > 1 ? 'their' : 'its'} allowance or other right (the contract is not a token Leeway knows, and no event in the simulation confirms the revoke; LEEWAY_ALLOWLIST_PARTIES=on): a revoke grants nothing, so approving only revokes it; the owner decides (no micro-allowance, grant, session or mandate covers it)`, 'allowlist');
  // past the cap of the calldata scan, the look-alike check says the same (below): one reason for one cause
  const namedWhy = `the calldata of this spend names ${namedUnread} addresses${bindNamedCapped ? ' or more' : ''}, too many to check each one against the allowlist (LEEWAY_ALLOWLIST_PARTIES=on): the owner decides (no micro-allowance, grant, session or mandate covers it)`;
  if (namedUnread && !(bindNamedCapped && lookalikeIncomplete)) ask(namedWhy, 'allowlist');
  else if (namedUnread && decision !== 'deny') { decision = 'needs_approval'; if (kindsOut) kindsOut.push({ kind: 'allowlist', reason: namedWhy }); }
  // a spend that names no counterparty cannot be checked against a configured allowlist or denylist: a human decides
  // (never allowed, micro-payments included; grants and sessions need a counterparty, and mandates never waive this)
  if (decision !== 'deny' && !who && (valueUsd > 0 || unpriced) && (policy.allowlist.length || policy.denylist.length || A?.allowlist)) {
    ask(`the spend names no counterparty, so the ${policy.allowlist.length || A?.allowlist ? 'allowlist' : 'denylist'} cannot be checked: a human decides`, 'counterparty_unknown');
  }
  // address poisoning: a new address that imitates one paid before (or configured) needs a human whatever the amount;
  // no micro-allowance, grant, session or intent mandate covers it (an owner approval does, and the address is then
  // known). Checked: the counterparty and whoever receives value or rights. The simulation passes `lookalike`: every
  // traced transfer recipient (forwarded value included), every granted spender and every address-shaped word of the
  // calldata, never the sender's own accounts or a plain revoke's spender (onchain.js lookalikeCandidates). Other
  // callers: the parties; with a `screen`, a plain revoke's spender (in parties, not in screen) is left out
  const inScreen = Array.isArray(screen) ? new Set(screen.map(normAddress)) : null;
  const candidates = Array.isArray(lookalike) ? lookalike : parties.filter((p) => !inScreen || inScreen.has(normAddress(p)));
  const lookalikesAll = decision === 'deny' ? [] : lookalikesOf([who, ...candidates], c);
  // x402 / MPP pay-to (LEEWAY_X402_PAYTO_CHECK, payToCheckOf): the pay-to (the first party an x402 caller passes) against
  // the addresses this ledger paid, the pay-tos this host was paid at and the configured counterparties. With `deny`
  // a look-alike is refused and the ledger look-alike reason for the same address is not repeated; with `approve` a
  // pay-to the ledger look-alike check already holds keeps that reason alone (the check result still names the code)
  const pays402 = x402 === true || (typeof x402Host === 'string' && x402Host !== '');
  const payTo = pays402 && policy.x402PayTo !== 'off' && decision !== 'deny' ? parties.find((x) => typeof x === 'string' && familyOf(x)) : null;
  // a paid MCP payment (x402Via mcp): its server's pay-to switch is paidmcp.js's pin (per server and scope); the look-alike part applies
  const ptc = payTo ? payToCheckOf(c, who, payTo, { changed: x402Via !== 'mcp' }) : null;
  // deny refuses a look-alike of what the owner configured or meant, or of a pay-to this host was paid at. A look-alike of
  // an address only paid elsewhere is held even then: the ledger cannot tell which of the two is genuine, and a poisoner
  // paid once first must not get the genuine pay-to refused (red team AE)
  const ptDeny = ptc?.code === PAYTO_LOOKALIKE && policy.x402PayTo === 'deny' && ptc.source !== 'paid';
  const sameTarget = (l) => ptc?.code === PAYTO_LOOKALIKE && ptc.family === 'evm' && l.target === ptc.payTo;
  const lookalikes = ptDeny ? lookalikesAll.filter((l) => !sameTarget(l)) : lookalikesAll;
  for (const l of lookalikes) ask(lookalikeReason(l), 'lookalike');
  if (ptc) {
    const why = payToReason(ptc, who, ptDeny);
    if (ptDeny) deny(why);
    else if (!lookalikes.some(sameTarget)) ask(why, 'payto');
    else if (kindsOut) kindsOut.push({ kind: 'payto', reason: why });
  }
  const payToBlock = Boolean(ptc);
  // the calldata held more address-shaped words than the scan reads (onchain.js calldataAddresses): not every recipient
  // was compared, so it fails closed like a look-alike (red team AE)
  const scanIncomplete = Boolean(lookalikeIncomplete) && decision !== 'deny';
  if (scanIncomplete) ask('the calldata holds more address-shaped words than the look-alike check reads, so not every recipient could be compared with the addresses known to the owner: a human decides (no micro-allowance, grant, session or mandate covers it)', 'lookalike');
  const lookalikeBlock = lookalikes.length > 0 || scanIncomplete;
  // first payments to new recipients (LEEWAY_NEW_RECIPIENT, see recipientChecker): checked when the caller names the
  // recipients (value transfers, x402 / MPP payments) and the rule is on, or the policy file tests the condition. The
  // rule itself applies to spends that move value; a deny is sticky, so nothing below (micro-allowance, grant, session,
  // mandate) covers it, and an approve is never covered by a grant, session or mandate either (newRecipientBlock).
  const allChecked = Array.isArray(recipients) && (policy.newRecipient !== 'off' || recipientStatus) && decision !== 'deny'
    ? [...new Set([who, ...recipients.filter((x) => typeof x === 'string').map((x) => (isUnverified(x) ? x : normCounterparty(x)))].filter(Boolean))] : null;
  // red team AL-3: above the cap, or when the caller could not list every recipient, the check fails closed
  const tooMany = Boolean(allChecked) && (allChecked.length > RECIPIENTS_MAX || recipientsIncomplete === true);
  const checked = allChecked && allChecked.length > RECIPIENTS_MAX ? allChecked.slice(0, RECIPIENTS_MAX) : allChecked;
  const rChain = typeof action?.chain === 'string' ? action.chain.toLowerCase() : null;
  const known = checked ? recipientChecker(c, { chain: rChain, host: typeof x402Host === 'string' ? x402Host : '', agentId: agent == null || agent === '' ? null : String(agent), now, claims, called }) : null;
  const newRecipients = checked ? checked.filter((x) => !known(x)) : [];
  // value without a price and NFTs count as value (red team AL-4): the rule applies and its reason stays. So does any raw
  // outflow the simulation saw (`movesValue`), however small its USD estimate: 1 wei or 1 USDC unit to a new address is a
  // first payment too (red team AM-3). `valueUsd` is the unrounded value.
  const spendsValue = valueUsd > 0 || unpriced === true || movesValue === true;
  const newRecipientBlock = policy.newRecipient !== 'off' && (newRecipients.length > 0 || tooMany) && spendsValue;
  if (newRecipientBlock) {
    const unattended = unattendedSetting().deny; // nobody will decide: approve reads as deny
    const mode = policy.newRecipient === 'deny' || unattended ? 'deny' : 'approve';
    const why = newRecipientReason(newRecipients, mode, unattended, tooMany && !newRecipients.length);
    if (mode === 'deny') deny(why); else ask(why, 'new_recipient');
  }
  if (decision !== 'deny') {
    const micro = !unpriced && valueUsd <= policy.microAllowanceUsd; // unpriced value is never a micro-payment
    // the micro daily cap (LEEWAY_MICRO_DAILY_USD, 1.5.3): what the micro-allowance pays without a human per UTC day;
    // compared like the budgets (fitsBudget, 1.7.0), so nanopayments that fill the cap exactly still fit
    const microCap = microDailyCapUsd();
    const microCapHit = micro && valueUsd > 0 && !fitsBudget(l.microSpentUsd ?? 0, valueUsd, microCap);
    // a micro-allowance set above the per-transaction limit (or the agent's) never lets a payment above that limit through
    // without a human: the per-transaction limit is checked below (fuzzer F2)
    const microOk = micro && !microCapHit && valueUsd <= policy.perTxLimitUsd && (!A || valueUsd <= A.perTxLimitUsd) && fitsBudget(l.spentUsd, valueUsd, policy.dailyLimitUsd) && (!A || fitsBudget(la.spentUsd, valueUsd, A.dailyLimitUsd));
    // velocity: a loop of small spends surfaces to a human instead of quietly draining the budget
    // $0 actions count toward the transaction limit only (they are recorded too, see execute.js gate)
    if (micro && valueUsd > 0 && l.lastHour.microPayments >= policy.maxMicroPerHour) { velocity = true; ask(`more than ${policy.maxMicroPerHour} micro-payments in the last hour`, 'velocity'); }
    else if (A && micro && valueUsd > 0 && la.lastHour.microPayments >= A.maxMicroPerHour) { velocity = true; ask(`agent ${agentId}: more than ${A.maxMicroPerHour} micro-payments in the last hour`, 'velocity'); }
    if (l.lastHour.transactions >= policy.maxTxPerHour) { velocity = true; ask(`more than ${policy.maxTxPerHour} transactions in the last hour`, 'velocity'); }
    else if (A && la.lastHour.transactions >= A.maxTxPerHour) { velocity = true; ask(`agent ${agentId}: more than ${A.maxTxPerHour} transactions in the last hour`, 'velocity'); }
    // LEEWAY_COUNTERPARTY_LIMITS: a daily budget for an address or host counts what reached it today as the counterparty
    // or as a party of a spend (an x402 pay-to, a token recipient, a spender), and applies when it is either one now, as the
    // denylist and the policy file's party rules do (red team round 1, 87)
    const spentOn = (x) => round((l.byCounterparty[x] ?? 0) + (l.byParty?.[x] ?? 0));
    for (const x of new Set([who, ...parties.map(normCounterparty)])) {
      const cap = x ? policy.counterpartyLimits[x] : undefined;
      if (cap == null) continue;
      const spentX = spentOn(x);
      if (!fitsBudget(spentX, valueUsd, cap)) ask(`above daily budget for ${x} ($${usdShown(spentX)} of $${cap})`, 'counterparty_budget');
    }
    if (microOk && decision === 'allow' && !reputationUnavailable) {
      reasons.push(valueUsd === 0 ? `moves no priced value (counts toward the limit of ${policy.maxTxPerHour} transactions per hour)` : `within micro-payment allowance ($${policy.microAllowanceUsd})`);
    } else if (!microOk) {
      const globalRemaining = Math.max(0, policy.dailyLimitUsd - l.spentUsd);
      if (valueUsd > policy.perTxLimitUsd) ask(`above per-transaction limit of $${policy.perTxLimitUsd}`, 'per_tx');
      else if (A && valueUsd > A.perTxLimitUsd) ask(`above the per-transaction limit of agent ${agentId} ($${A.perTxLimitUsd})`, 'per_tx');
      if (valueUsd > 0 && !fitsBudget(l.spentUsd, valueUsd, policy.dailyLimitUsd)) ask(`above remaining daily budget ($${usdShown(globalRemaining)} of $${policy.dailyLimitUsd})`, 'daily');
      if (A && valueUsd > 0 && !fitsBudget(la.spentUsd, valueUsd, A.dailyLimitUsd)) ask(`above the remaining daily budget of agent ${agentId} ($${usdShown(agentRemaining)} of $${A.dailyLimitUsd})`, 'daily');
      if (decision === 'allow' && policy.requireApproval && valueUsd > policy.microAllowanceUsd) ask('owner requires approval for non-micro spends', 'owner_rule');
      // a micro-payment over the micro daily cap: a human decides (with approval off the owner asked for none up to the
      // per-transaction limit, and the checks above decide)
      else if (decision === 'allow' && policy.requireApproval && microCapHit) ask(microCapReason(l.microSpentUsd ?? 0, microCap), 'owner_rule');
    }
  }
  // value that could not be priced: a human decides; no micro-allowance, grant or session covers it
  if (unpriced) ask(UNPRICED_REASON, 'unpriced');
  // reputation that could not be read is unknown, not clean: a human decides, and no grant waives it
  if (reputationUnavailable) ask('counterparty reputation unavailable (reputation service down or rate-limited): the micro-allowance and grants do not apply only because reputation is unknown; retry in a minute', 'reputation');
  // red team AB-2: fail closed on a ledger that cannot be trusted for budgets (see ledgerDistrust): no allowance, grant,
  // session or mandate covers a spend while it holds
  const distrust = spendsValue && decision !== 'deny' ? ledgerDistrust(c, ledgerLocked) : null;
  if (distrust) {
    if (decision === 'allow') reasons.length = 0; // the allowance reasons no longer hold
    deny(distrust); // blocked: no approval can be used until the owner checks the ledger, so none is requested
  }
  if (decision === 'allow' && !reasons.length) reasons.push('within all limits');
  const scope = String(grantScope || '').toLowerCase();
  // Budget sessions cover x402 payments only: the executor passes x402Host (sessionHostOf the paid URL) from
  // payX402 / x402_quote and nowhere else. A session never overrides a deny, never waives a velocity limit
  // or unknown reputation, and must name this exact host (or a wildcard suffix of it).
  const host = typeof x402Host === 'string' ? x402Host : '';
  const isX402 = x402 === true || Boolean(host);
  // 1.9.0 probation (probation.js): a grant or session the unconfirmed owner key (or a Telegram chat paired after it)
  // signed covers a spend only while today's spend, in-flight spends included, plus this one stays within the daily limit
  // in force (the global one and the agent's own). Under the ledger lock when the spend is reserved (reserveSpend)
  const probationFull = onProbation() && valueUsd > 0 && !(fitsBudget(l.spentUsd, valueUsd, policy.dailyLimitUsd) && (!A || fitsBudget(la.spentUsd, valueUsd, A.dailyLimitUsd)));
  const probationOk = (x) => !probationFull || !probationBinds({ via: x.signed_via });
  const exactWho = cpExact(merchant || recipient);
  const base = { remainingTodayUsd: Number(remaining.toFixed(2)), counterparty: who, ...(exactWho && { counterpartyExact: exactWho }), lastHour: l.lastHour, ...(screened.sanctioned.length && { sanctioned: screened.sanctioned }), ...(lookalikes.length && { lookalike: lookalikes.map((l) => ({ address: l.target, looks_like: showDiff(l.address, l.target) })) }), ...(scanIncomplete && { lookalikeIncomplete: true }), ...(ptc && { payToCheck: payToView(ptc) }), ...(checked && { recipients: checked.filter((x) => x !== who), ...(Array.isArray(called) && called.length && { called: [...called] }), ...(tooMany && { recipientsIncomplete: true }), recipientStatus: newRecipients.length || tooMany ? 'new' : 'known' }), ...(newRecipients.length && { newRecipients }), ...(apBound && { bound: apBound }), ...(scope && { grantScope: scope }), ...(isX402 && { x402: true, ...(host && { x402Host: host }), ...(x402Via === 'mcp' && { x402Via: 'mcp' }) }), ...(agentId && { agent: agentId, ...(A && { agentLastHour: la.lastHour, agentRemainingTodayUsd: Number(agentRemaining.toFixed(2)) }) }) };
  // Only a payment that would otherwise need a human: micro-payments the policy already allows are not charged
  // to a session. A ledger that fails its chain or went backwards stops every session. A session covers only the
  // agent it was started for (agentId), never another one.
  if (sessions && host && who && normCounterparty(host) === who && decision === 'needs_approval' && !velocity && !reputationUnavailable && !unpriced && !allowlistPark && !distrust && !lookalikeBlock && !payToBlock && !newRecipientBlock && valueUsd > 0 && sessionLedgerOk(c)) {
    const s = matchSession(c, host, valueUsd, now, agentId, probationOk);
    if (s) return { decision: 'allow', reasons: [`covered by session ${s.id} (before this payment: ${s.left}; max $${s.maxUsdPerPayment} per payment, expires ${s.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`], ...(decision === 'needs_approval' && { coveredReasons: reasons }), session: s.id, ...base };
  }
  // deny is sticky above, so needs_approval here only ever carries approval-type reasons (per-tx limit, daily
  // budget, owner approval, counterparty budget): those a grant may waive. A velocity limit is never waived.
  // An x402 payment matches a grant only when its URL's canonical key (sessionHostOf: https, no credentials, no
  // trailing dot, default port) IS the grant's host: http, another port or userinfo never borrow a host's grant.
  const x402Ok = !isX402 || (host !== '' && host === who);
  // a grant covers only the agent it was made for (agentId), never another one
  const g = decision === 'needs_approval' && grants && !velocity && !reputationUnavailable && !unpriced && !allowlistPark && !distrust && !lookalikeBlock && !payToBlock && !newRecipientBlock && x402Ok && who && valueUsd > 0 && !(agentId && !ag) ? matchGrant(c, scope || (SWAP_SCOPE_RE.test(who) ? '' : who), valueUsd, now, agentId, probationOk) : null;
  if (g) return { decision: 'allow', reasons: [`covered by grant ${g.id} ($${g.remainingUsd.toFixed(2)} of $${g.maxUsdTotal} left, expires ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`], coveredReasons: reasons, grant: g.id, ...base };
  // a session or grant names this merchant but does not cover the payment: say why, so the agent does not just retry
  if (decision === 'needs_approval' && who && valueUsd > 0) {
    const why = uncoveredReason(c, { who, host, isX402, scope: scope || (SWAP_SCOPE_RE.test(who) ? '' : who), valueUsd, velocity, reputationUnavailable, lookalike: lookalikeBlock, payTo: payToBlock && !lookalikeBlock ? ptc.code : null, newRecipient: newRecipientBlock, unpriced, grants, sessions, now, probationFull });
    if (why) reasons.push(why);
  }
  return { decision, reasons, ...base };
}

// Why the sessions and grants that name this counterparty do not cover a payment that needs approval, or null.
function uncoveredReason(c, { who, host, isX402, scope, valueUsd, velocity, reputationUnavailable, lookalike = false, payTo = null, newRecipient = false, unpriced = false, grants, sessions, now, probationFull = false }) {
  const bare = (h) => String(h).replace(/:\d+$/, '');
  const ss = isX402 && sessions ? readSessions().map((s) => sessionView(s, c, now)).filter((s) => s.merchants.some((m) => (host ? sessionMerchantMatches(m, host) : false) || bare(m) === bare(who) || (m.startsWith('*.') && bare(who).endsWith(m.slice(1))))) : [];
  const gs = grants ? readGrants().map((g) => grantView(g, c, now)).filter((g) => g.counterparty === (isX402 ? who : scope) || (isX402 && bare(g.counterparty) === bare(who))) : [];
  if (!ss.length && !gs.length) return null;
  const names = [...ss.map((s) => `session ${s.id}`), ...gs.map((g) => `grant ${g.id}`)].join(', ');
  const not = (what) => `${names} ${ss.length + gs.length > 1 ? 'do' : 'does'} not cover this payment: ${what}`;
  if (velocity) return not('a velocity limit was hit, and sessions and grants never waive one');
  if (reputationUnavailable) return not('the counterparty reputation is unknown, and sessions and grants never cover that');
  if (unpriced) return not('the value could not be priced, and sessions and grants never cover that');
  if (lookalike) return not('a look-alike address is involved (or not every recipient could be checked for one), and sessions and grants never cover that');
  if (payTo === PAYTO_LOOKALIKE) return not('the pay-to looks like another address this ledger paid or the owner knows (LEEWAY_X402_PAYTO_CHECK), and sessions and grants never cover that');
  if (payTo === PAYTO_CHANGED) return not('the seller changed its pay-to (LEEWAY_X402_PAYTO_CHECK), and sessions and grants never cover a pay-to the owner has not confirmed');
  if (newRecipient) return not('a recipient the owner does not know is involved (LEEWAY_NEW_RECIPIENT), and a session or grant covers only the counterparty it names');
  if (!c.chainOk || rewoundHere || ledgerRewind().rewound) return not('the spend ledger fails verification or went backwards, so no session or grant covers anything');
  if (probationFull) return not('the owner key is unconfirmed (1.9.0 probation): a grant or session it signed covers a spend only within what is left of the daily limit in force');
  if (isX402 && !host) return not(`the URL is not a plain https URL (sessions and grants cover https only; plain http only for a loopback host with LEEWAY_SESSION_HTTP_LOOPBACK=on; no credentials in the URL)`);
  // each session and grant that names the merchant, with its own reason (the agent sees why every one of them did not apply)
  // a record signed with another key than the owner key Leeway trusts (a key file swapped or made by the agent) says so
  const statusText = (x, label) => `${label} ${x.id} is ${x.notCounted ? 'signed, not counted' : x.status.replace('_', ' ')}${x.why ? ` (${x.why})` : x.status === 'unsigned' && ownerKeyConfigured() ? (ownerKeyRefusedWhy() && x.signed_via === 'owner' ? ' (key-signed records count for nothing while an owner key change is held: see `leeway-mcp owner-key changes`)' : x.signed_via === 'owner' ? ' (signed with a key that is not the owner key Leeway trusts)' : ' (no valid owner signature)') : ''}`;
  // the status first: a session that ended or expired is reported as such, not by a host it names (review 1.8.0, P4-2)
  const sessionWhy = (s) => {
    if (s.status !== 'active') return statusText(s, 'session');
    if (host && !s.merchants.some((m) => sessionMerchantMatches(m, host))) return `session ${s.id} names ${s.merchants.join(', ')}, not ${host} (host and port must match exactly)`;
    if (valueUsd > s.maxUsdPerPayment) return `$${valueUsd} is above the per-payment cap of $${s.maxUsdPerPayment} of session ${s.id}`;
    if (s.paymentsLeft === 0) return `all ${s.maxPayments} payments of session ${s.id} are used`;
    if (s.remainingUsd < valueUsd) return `only $${s.remainingUsd} of $${s.maxUsdTotal} of session ${s.id} is left`;
    return `the daily cap for all sessions (LEEWAY_SESSION_DAILY_CAP_USD, $${policy.sessionDailyCapUsd}) would be exceeded`;
  };
  const grantWhy = (g) => {
    if (g.status !== 'active') return statusText(g, 'grant');
    if (isX402 && host !== who) return `grant ${g.id} is for ${g.counterparty}; an x402 payment matches a grant only for the exact https host, without another port`;
    if (g.remainingUsd < valueUsd) return `only $${g.remainingUsd} of $${g.maxUsdTotal} of grant ${g.id} is left`;
    if (g.maxUsdPerTx != null && valueUsd > g.maxUsdPerTx) return `$${valueUsd} is above the per-transaction cap of $${g.maxUsdPerTx} of grant ${g.id}`;
    return null;
  };
  const whys = [...new Set([...ss.map(sessionWhy), ...gs.map(grantWhy)].filter(Boolean))];
  return whys.length ? not(whys.join('; ')) : null;
}

/**
 * Append a spend to the proof ledger. `counterparty` is the merchant or recipient the policy evaluated.
 * A spend under a grant passes the `claim` id claimGrant() returned: the entry is appended and the claim
 * released under the same ledger lock, so the grant's room is never counted twice or not at all.
 * `funding` (0.8 on-chain limits only) records what was pulled under which spend permission.
 * `approvedBy` (the executor's approved_by: an owner approval id, or grant:/session:/mandate:<id>) is written as the
 * entry's `approvedBy`: "approval:<id>", "grant:<id>", "session:<id>", "mandate:<id>" or "policy" (ledger export).
 */
const APPROVED_BY_RE = /^(?:(grant|session|mandate|approval):)?([A-Za-z0-9_-]{1,40})$/;
export function approvedByTag({ approvedBy, grant, session, mandate }) {
  const m = APPROVED_BY_RE.exec(String(approvedBy ?? ''));
  if (m && approvedBy !== 'policy') return m[1] ? `${m[1]}:${m[2]}` : `approval:${m[2]}`;
  return grant ? `grant:${grant}` : session ? `session:${session}` : mandate ? `mandate:${mandate}` : 'policy';
}
// The spend entry record() writes, prepared outside the lock (markSent keeps the same with a sent reservation). `claim`
// may be an authorized-maximum reservation (R…): the entry then settles it, finally (the rest of the maximum is released)
// unless `reservationFinal` is false.
function spendSpec({ valueUsd, counterparty = '', memo, grant, session, mandate, claim, funding, policy: decision, meta, approval = null, sim = null, agent = null, approvedBy = null, reservationFinal = true, now = Date.now() }) {
  // the action context and, with a policy file, the rules that matched (and the file's hash): replay and per-rule
  // daily budgets read them back. Since 1.0 the full file hash is written (older entries hold its first 16 hex).
  const act = normAction(decision?.action);
  const pf = decision?.policy_file;
  const tags = { ...(Object.keys(act).length && { action: act }), ...(pf && { rules: { sha256: String(pf.sha256), matched: [...(pf.matched ?? [])].map(String) } }) };
  // Leeway Verified attestations (verified.js) are built from the ledger alone, so the decision evidence is written
  // here: the owner approval the spend used (`approval`; a grant, session or mandate is its own field), the SHA-256 of
  // the execution-time simulation summary (what an approval message shows) and its verdict (`sim`), and the digest of the limits that guarded the spend
  // (`envDigest`: verified-core.js policyDigestInput over the live policy for this agent), and what recipient screening
  // checked it against (`screened`: each list's name, date and addresses digest, an extra list skipped under
  // LEEWAY_SANCTIONS_ON_ERROR=open, or {on: false}; sanctions.js screeningTag).
  const approvalId = typeof approval === 'string' && /^[0-9A-F]{6,16}$/i.test(approval) ? approval.toUpperCase() : null;
  // look-alike addresses an owner approval confirmed (the decision's `lookalike` targets): written with the spend, so
  // they are known from then on wherever the spend found them (rememberCounterparty)
  // and the new recipients it confirmed (LEEWAY_NEW_RECIPIENT: an address the agent named behind the counterparty)
  // only those the owner was shown: a new recipient counts as confirmed when the approval request's reasons named it in a
  // new-recipient reason (red team AL-4: approving an "unpriced value" request never confirms an address)
  const shown = approvalId && Array.isArray(decision?.newRecipients) && decision.newRecipients.length ? (approvalItems().find((a) => String(a?.id ?? '').toUpperCase() === approvalId)?.reasons ?? []).filter(isNewRecipientReason).join(' ').toLowerCase() : '';
  const confirmedNew = shown ? decision.newRecipients.map((a) => normAddress(a)).filter((a) => a && shown.includes(a)) : [];
  const confirmedList = approvalId ? [...new Set([...(Array.isArray(decision?.lookalike) ? decision.lookalike.map((l) => normAddress(l?.address)) : []), ...confirmedNew].filter(Boolean))].slice(0, LOOKALIKE_CONFIRMED_MAX) : [];
  const confirmed = approvalId && (Array.isArray(decision?.lookalike) || confirmedList.length) ? confirmedList : null;
  const simTag = sim && typeof sim === 'object' && /^[0-9a-f]{64}$/.test(String(sim.sha256)) ? { sha256: String(sim.sha256), verdict: String(sim.verdict ?? 'unknown').replace(CTRL_RE, ' ').slice(0, 32) } : null;
  const at = new Date(now).toISOString();
  // a spend is charged to at most one owner permission: a grant, a session or an intent mandate, never two
  if ([grant, session, mandate].filter(Boolean).length > 1) throw new Error('a spend is charged to one grant, session or mandate, not several');
  // the agent that spent: given by the executor, or the one its reservation (claim) was made for
  const held = claim ? readClaims().find((x) => x.id === claim) : null;
  const agentId = agent ?? held?.agent ?? null;
  // a mandate claim that covered pinned allowances: their USD goes to the entry (allowanceOf), so the mandate stays charged
  const allowanceUsd = mandate && held?.mandate === String(mandate) && Number(held.allowanceUsd) > 0 ? round(Number(held.allowanceUsd)) : 0;
  // trading limits (trading.js, 1.14): the trade's simulated loss, which the daily loss stop sums (tradeLossOf)
  const trade = tradeTag(decision?.trade);
  return { at, valueUsd: Number(valueUsd) || 0, counterparty, memo, grant, session, mandate, ...(allowanceUsd > 0 && { allowanceUsd }), funding, ...tags, ...(trade && { trade }), meta, agentId, approvedBy: approvedByTag({ approvedBy, grant, session, mandate }), approval: approvalId, sim: simTag, envDigest: envPolicyDigest(agentId), screened: screeningTag(), confirmed, claim: claim ?? null, ...(isReservationId(claim) && { reservationFinal: reservationFinal !== false }), pid: process.pid };
}
export function record(args) {
  const spec = spendSpec(args);
  const claim = spec.claim;
  try {
    const out = withLock(() => { if (!sync().lines) importLegacy(); return recordLocked(spec); });
    sentHere.delete(claim);
    return out;
  } catch (e) {
    // record() runs after the money moved: neither a busy lock (red team AE) nor a ledger that cannot be written now (a
    // disk error, a full disk, a file another program holds: any system error, one with a code; Round 1, report 37) loses
    // it. The spend goes to the journal, where it counts until the next lock holder moves it into the ledger. Only when
    // the journal cannot be written either does record() throw (a sent reservation then keeps counting and becomes the
    // spend later: markSent). An entry the ledger refuses as it is (no code: one that fits only by cutting a field that
    // decides what it counts against, pre-release P3-8) is refused here as before, as the journal drain refuses it.
    if (!e?.code) { if (sentHere.has(claim)) sentHere.set(claim, 'unrecorded'); throw e; }
    try {
      const out = journalSpend(spec);
      sentHere.delete(claim);
      return out;
    } catch {
      if (sentHere.has(claim)) sentHere.set(claim, 'unrecorded');
      throw e;
    }
  }
}
// Appends a spend (record's fields, prepared) and drops its reservation. Callers hold the ledger lock. A spend written
// late (`journaled`, or `late`: a lapsed hold booked afterwards) keeps its own time and also carries `bookedAt`, when it
// was written: the circuit breaker counts it then (breaker.js, red team R1 A-7). A reservation already converted into its
// spend (a sent one in the claims file, see markSent) is not written twice.
function recordLocked(spec, journaled = null, late = false) {
  const { claim, pid, ...fields } = spec;
  if (claim) { const done = convertedClaim(claim); if (done) return done; }
  if (typeof fields.mandate === 'string' && PORTABLE_MANDATE_RE.test(fields.mandate)) {
    const reg = sync().mandateCreated.get(fields.mandate);
    const tag = !claim ? null : isReservationId(claim) ? reservationTags.get(claim) ?? null : readClaims().find((x) => x.id === claim)?.tag;
    Object.assign(fields, { mandateDigest: reg?.portable ? reg.digest : null, ...(tag?.rail && { rail: tag.rail }), ...(tag?.payee && { payee: tag.payee }) });
  }
  const nowIso = new Date().toISOString();
  const bookedAt = (journaled || late) && Date.parse(nowIso) - Date.parse(fields.at) > 1000 ? nowIso : null;
  const entry = append({ ...fields, ...(journaled && { journaled }), ...(isReservationId(claim) && { reservation: claim }), ...(bookedAt && { bookedAt }) });
  // the spend is in the ledger now: a reservation that cannot be dropped this time is kept from being converted
  // into a second copy of it (see convertSent) and dropped by a later write
  try {
    // a ledger reservation: the entry itself settles it (ingest); a final one also ends its sent mark (markSent)
    if (isReservationId(claim)) { if (fields.reservationFinal !== false) { reservationTags.delete(claim); dropSentReservation(claim); } }
    else if (claim) dropClaim((x) => x.id === claim);
    else if (spec.grant) dropClaim((x) => x.grant === spec.grant && x.pid === pid);
    else if (spec.session) dropClaim((x) => x.session === spec.session && x.pid === pid);
    else if (spec.mandate) dropClaim((x) => x.mandate === spec.mandate && x.pid === pid);
  } catch { if (claim && !isReservationId(claim)) undropped.add(claim); }
  return entry;
}

/*
 * Pending-spend journal (red team AE). A spend whose ledger lock stays busy past LOCK.waitMs after the money moved is
 * written to ledger.pending.jsonl (one JSON line, appended without the lock) instead of being lost. Its fields are bounded
 * first, as append bounds them (boundJournalSpec), so the line is never longer than MAX_LINE. Until it reaches the ledger
 * it counts like a reservation that never lapses (readClaims: day total, velocity, counterparty budgets, grant, session and
 * mandate room), in place of the claim it was made under. The next process that takes the ledger lock (any write: a spend,
 * a denial, a reservation) moves every journalled spend into the ledger first, in order, with its original time and
 * `journaled: <id>`; an id already in the ledger is never appended twice. A timer retries every JOURNAL_RETRY_MS while the
 * lock file exists no longer. Chosen over retrying under the lock: the lock is synchronous (a retry blocks the server for
 * as long as the holder keeps it) and the reservation cannot be kept alive without it.
 *
 * The journal is not hashed: anything that can write the state folder can write it (docs/THREAT_MODEL.md). So a line that
 * cannot be read (not JSON, too long, not a pending spend) is never skipped: it may be a spend that happened, so spending
 * stops until the owner checks it (journalProblem). The drain sets such lines aside in ledger.pending.jsonl.unreadable,
 * where they keep spending stopped until the owner moves that file away. And a journalled spend keeps the owner approval
 * it names (approval, approvedBy) only when the ledger's approval_used entry shows that approval used by this spend, and
 * `confirmed` never (journalTrusted); the look-alike index takes only that approved counterparty from a journalled entry
 * (rememberCounterparty): a line written into the file can never make an address known to the look-alike check.
 */
const pendingFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.pending.jsonl');
const drainingFile = `${pendingFile}.draining`;
const unreadableFile = `${pendingFile}.unreadable`;
// Every journalled spend also gets an empty marker file named after its id in this folder (1.5.2, red team F3), written
// after its line and removed once the spend is in the ledger (or set aside). A marker whose spend is neither in the ledger
// nor in a journal file means its line was deleted: spending stops as for a line that cannot be read. Defense in depth:
// the same OS user can delete the marker as well (docs/THREAT_MODEL.md L3).
const journalIdsDir = `${pendingFile}.ids`;
const journalIds = () => { try { return fs.readdirSync(journalIdsDir).filter((n) => JOURNAL_ID_RE.test(n)); } catch { return []; } };
const dropJournalId = (id) => { try { fs.rmSync(path.join(journalIdsDir, id), { force: true }); } catch { /* the next drain tries again */ } };
const idOfRaw = (raw) => /"id":"(P[0-9a-f]{16})"/.exec(String(raw ?? ''))?.[1] ?? null;
const JOURNAL_RETRY_MS = 5000;
const JOURNAL_ID_RE = /^P[0-9a-f]{16}$/;
const JOURNAL_SET_ASIDE_MAX = 64 * 1024; // characters of an unreadable line kept in the .unreadable file
const bigintSafe = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
let journalTimer = null, draining = false;
// What decides what a journalled spend counts against and who it was for: never cut (as ENTRY_KEEP for ledger entries)
const JOURNAL_KEEP = new Set(['at', 'valueUsd', 'counterparty', 'counterpartyExact', 'grant', 'session', 'mandate', 'allowanceUsd', 'approval', 'approvedBy', 'rules', 'agentId', 'claim', 'pid', 'reservationFinal', 'trade']);
function boundJournalSpec(spec) {
  const exact = cpExact(spec.counterpartyExact, spec.counterparty) ?? cpExact(spec.counterparty);
  const s = { ...spec, counterparty: cpText(spec.counterparty), ...(exact && { counterpartyExact: exact }), memo: memoText(spec.memo), ...(spec.meta && { meta: cleanMeta(spec.meta) }) };
  const size = (v) => Buffer.byteLength(JSON.stringify(v, bigintSafe) ?? '');
  // the rest (funding, action, sim, confirmed...) is cut as fitEntry cuts it. A line that still cannot fit (only kept
  // fields are left, and their sources bound them) is written as it is: unreadable, so spending stops; never lost
  cutToFit(s, JOURNAL_KEEP, (x) => size({ id: 'P0000000000000000', spec: x }) <= MAX_LINE, size);
  return s;
}
function journalSpend(spec) {
  const id = 'P' + randomBytes(8).toString('hex');
  const bounded = boundJournalSpec(spec);
  fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
  fs.appendFileSync(pendingFile, JSON.stringify({ id, spec: bounded }, bigintSafe) + '\n');
  try { fs.mkdirSync(journalIdsDir, { recursive: true }); fs.writeFileSync(path.join(journalIdsDir, id), '', { flag: 'wx' }); } catch { /* the line is written: the spend still counts */ }
  armJournalRetry();
  return { journaled: id, pending: true, at: bounded.at, valueUsd: bounded.valueUsd, counterparty: bounded.counterparty };
}
// One journal file's lines: the pending spends (`items`, the first line of each id) and the lines that cannot be read
// (`bad`). A last line without its newline is still being appended in pendingFile and waits, unless it is already too
// long; in the draining file (renamed from pendingFile) nothing is appended any more (`ended`), so it is unreadable there.
function parseJournal(text, file, { ended = false, keepRaw = false } = {}) {
  const items = [], bad = [];
  const lines = text.split('\n');
  const tail = lines.pop(); // '' when the file ends with a newline
  const tooLong = `a line longer than ${MAX_LINE} characters`;
  const problem = (line) => {
    if (line.length > MAX_LINE) return tooLong;
    let p;
    try { p = JSON.parse(line); } catch { return 'a line that is not valid JSON'; }
    const ok = p && typeof p === 'object' && JOURNAL_ID_RE.test(String(p.id)) && p.spec && typeof p.spec === 'object' && !Array.isArray(p.spec) && Number.isFinite(p.spec.valueUsd) && p.spec.valueUsd >= 0 && Number.isFinite(Date.parse(p.spec.at));
    if (!ok) return 'a line that is not a pending spend (its id, amount or time is missing or invalid)';
    if (!items.some((x) => x.id === p.id)) items.push(keepRaw ? { ...p, raw: line } : p);
    return null;
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    const why = problem(line);
    if (why) bad.push({ file, why, ...(keepRaw && { raw: line }) });
  }
  if (tail.trim() && (ended || tail.length > MAX_LINE)) bad.push({ file, why: tail.length > MAX_LINE ? tooLong : 'a line that never ends (a writer stopped in the middle of it)', ...(keepRaw && { raw: tail }) });
  return { items, bad };
}
// Both journal files, read again only when one changed (identity, size or times)
let journalMemo = { key: null, value: { items: [], bad: [] } };
const fileKey = (f) => { try { const st = fs.statSync(f, { bigint: true }); return `${st.ino}:${st.dev}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`; } catch { return '-'; } };
function readJournal() {
  const key = `${fileKey(drainingFile)}|${fileKey(pendingFile)}`;
  if (key === journalMemo.key) return journalMemo.value;
  const items = [], bad = [];
  for (const [f, ended] of [[drainingFile, true], [pendingFile, false]]) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') bad.push({ file: f, why: `the file cannot be read (${e.code ?? e.message})` }); continue; }
    const r = parseJournal(text, f, { ended });
    for (const p of r.items) if (!items.some((x) => x.id === p.id)) items.push(p);
    bad.push(...r.bad);
  }
  journalMemo = { key, value: { items, bad } };
  return journalMemo.value;
}
const journalPresent = () => fs.existsSync(pendingFile) || fs.existsSync(drainingFile);
function setAsideCount() {
  if (!fs.existsSync(unreadableFile)) return 0;
  try { return fs.readFileSync(unreadableFile, 'utf8').split('\n').filter((s) => s.trim()).length; } catch (e) { return e.code === 'ENOENT' ? 0 : 1; }
}
const JOURNAL_FIX = `compare the line(s) with the wallet's recent transactions (a spend the ledger lacks is not counted in today's limits). The next ledger write (any spend attempt) moves the readable journalled spends into the ledger and the unreadable lines into ${path.basename(unreadableFile)}; once you have checked them, move ${unreadableFile} out of the folder and spending resumes`;
/** Why the pending-spend journal stops spending (a line that cannot be read, or lines a drain set aside), or null. */
function journalProblem() {
  const { bad, items } = journalPresent() ? readJournal() : { bad: [], items: [] };
  const aside = setAsideCount();
  const ids = journalIds();
  if (ids.length) {
    const done = cache?.journaled ?? new Set();
    const lost = ids.filter((id) => !done.has(id) && !items.some((p) => p.id === id) && !sync().journaled.has(id));
    if (lost.length) return `the pending-spend journal (${pendingFile}) lost ${lost.length} line(s): spend ${lost.slice(0, 3).join(', ')}${lost.length > 3 ? ', ...' : ''} was journalled (${path.basename(journalIdsDir)}${path.sep}${lost[0]}) but its line is gone and it is not in the ledger. It may be a spend that already happened and is missing from today's limits, so spending stops until the owner checks: compare with the wallet's recent transactions, then remove ${path.join(journalIdsDir, lost[0])}${lost.length > 1 ? ' (and the other files named above)' : ''} to resume`;
  }
  if (!bad.length && !aside) return null;
  const where = bad.length
    ? `${bad.length} line(s) of ${[...new Set(bad.map((b) => path.basename(b.file)))].join(' and ')} cannot be read (${bad[0].why})${aside ? `, and ${aside} more are set aside in ${path.basename(unreadableFile)}` : ''}`
    : `${aside} line(s) that could not be read are set aside in ${path.basename(unreadableFile)}`;
  return `the pending-spend journal (${pendingFile}) cannot be read in full: ${where}. A line there may be a spend that already happened, so spending stops until the owner checks: ${JOURNAL_FIX}`;
}
/** Journalled spends not in the ledger yet, as reservations that do not lapse (see readClaims). */
function journalClaims() {
  if (!journalPresent()) return [];
  const done = cache?.journaled ?? new Set();
  return readJournal().items.filter((p) => !done.has(p.id)).map(({ id, spec: s }) => ({ id, journal: true, covers: s.claim ?? null, final: s.reservationFinal !== false, ...(s.grant && { grant: String(s.grant) }), ...(s.session && { session: String(s.session) }), ...(s.mandate && { mandate: String(s.mandate) }), ...(s.agentId != null && { agent: String(s.agentId) }), usd: s.valueUsd, who: cpText(s.counterparty), ...(s.action && { action: s.action }), ...(tradeTag(s.trade)?.lossUsd > 0 && { tradeLoss: tradeTag(s.trade).lossUsd }), at: Date.parse(s.at), pid: s.pid, until: Number.MAX_SAFE_INTEGER }));
}
// approvals.json as approvals.js keeps it (read here directly: approvals.js imports this module)
const approvalsStore = env.LEEWAY_APPROVALS || path.join(os.homedir(), '.leeway-mcp', 'approvals.json');
function approvalItems() {
  try { const d = JSON.parse(fs.readFileSync(approvalsStore, 'utf8')); return Array.isArray(d?.items) ? d.items : []; } catch { return []; }
}
const APPROVAL_TAG_RE = /^approval:([A-Za-z0-9_-]{1,40})$/;
const APPROVAL_CLOCK_SKEW_MS = 5000;
// Whether the ledger shows owner approval `id` used by this journalled spend: its approval_used entry (the single-use
// record, written under the ledger lock before anything was signed), by the same agent, before the spend was recorded,
// and carried by no spend entry yet. The ledger's own entry is the record, not approvals.json: since 1.5.0 a use whose
// approvals.json write failed goes ahead with the file's `used` flag behind (approvals.js consume), and its spend must
// still carry the approval when it reaches the ledger through the journal (hands-on review 1.5.0, N1).
// The spend must also be what the owner approved (hands-on review 1.5.1, P3-A): the first approval_decided of the id is an
// approval for the spend's counterparty, the use came before its use-by time and the spend was recorded at most
// APPROVAL_SPEND_GRACE_MS after it (the money moves after the use; a slow chain or merchant takes a while), and the amount
// is at most the one its approval_requested asked for (APPROVAL_USD_DRIFT over it: an on-chain amount is priced again when
// it is sent). Anything missing (no decision, no request entry, no use-by) keeps the approval off the spend: the spend is
// still recorded and counted, only as `policy` (or its grant, session or mandate), never as owner-approved.
const APPROVAL_SPEND_GRACE_MS = 10 * 60_000;
const APPROVAL_USD_DRIFT = 0.05;
function approvalUsedBy(id, spec) {
  const c = sync();
  const use = c.consumed.get(id); // ids are stored and used upper case (approvals.js only())
  if (!use || use.agentInvalid) return false;
  if (c.approvalSpent.has(id)) return false;
  if ((use.agentId ?? null) !== (spec.agentId != null && spec.agentId !== '' ? String(spec.agentId) : null)) return false;
  const at = Date.parse(spec.at);
  if (!(Number.isFinite(use.at) && use.at <= at + APPROVAL_CLOCK_SKEW_MS)) return false;
  const dec = c.decidedFirst.get(id);
  const useBy = Date.parse(dec?.useBy ?? '');
  if (!dec || dec.decision !== 'approve' || !Number.isFinite(useBy)) return false;
  if (use.at > useBy + APPROVAL_CLOCK_SKEW_MS || at > useBy + APPROVAL_SPEND_GRACE_MS) return false;
  if ((dec.counterparty ?? '') !== cpText(spec.counterparty)) return false;
  const asked = c.requested.get(id);
  const usd = Number(spec.valueUsd);
  return Number.isFinite(asked) && Number.isFinite(usd) && usd <= asked * (1 + APPROVAL_USD_DRIFT) + 0.01;
}
// A journalled spend as the drain appends it: the owner approval it names (approval, approvedBy) only when approvalUsedBy
// holds; else those are dropped (approvedBy becomes the grant, session or mandate tag, or "policy"). `confirmed` (the
// look-alikes and new recipients an approval confirmed) is always dropped: approvalUsedBy checks the counterparty, the
// amount and the time against the ledger, but nothing in the ledger shows which other addresses the owner confirmed, and a
// forged line under a genuine approval that was used without a spend (a refused signer, a crash) could otherwise name any
// address (hands-on re-review 1.6.0, R160-1). A look-alike the owner approved stays a look-alike: the next payment to it
// asks again. The look-alike index reads a journalled entry the same way (rememberCounterparty).
function journalTrusted(spec) {
  const tag = APPROVAL_TAG_RE.exec(String(spec.approvedBy ?? ''));
  const named = [...new Set([spec.approval, tag?.[1]].filter((x) => x != null && x !== '').map((x) => String(x).toUpperCase()))];
  const { approval, approvedBy, confirmed, ...rest } = spec;
  if (named.length === 1 && approvalUsedBy(named[0], spec)) return { ...rest, approval, approvedBy };
  return { ...rest, approvedBy: approvedByTag({ grant: rest.grant, session: rest.session, mandate: rest.mandate }) };
}
// Lines the drain could not append, kept for the owner (see journalProblem)
function setAside(list) {
  const at = new Date().toISOString();
  fs.appendFileSync(unreadableFile, list.map((b) => JSON.stringify({ at, from: path.basename(b.file ?? drainingFile), why: b.why, chars: b.raw?.length ?? 0, line: String(b.raw ?? '').slice(0, JOURNAL_SET_ASIDE_MAX) })).join('\n') + '\n');
}
// Under the ledger lock: every journalled spend into the ledger (see above). Each journal file is read once per drain,
// and the lock's heartbeat is kept fresh while it runs. Never throws: a file error leaves the journal for the next holder.
function drainJournal() {
  if (!draining && !journalPresent() && fs.existsSync(journalIdsDir)) { const done = sync().journaled; for (const id of journalIds()) if (done.has(id)) dropJournalId(id); }
  if (draining || !journalPresent()) return;
  draining = true;
  try {
    if (!sync().lines) importLegacy();
    for (let round = 0; round < 2; round++) {
      // the pending file is renamed first, so a spend journalled meanwhile goes to a new pending file and is never lost
      if (!fs.existsSync(drainingFile)) { try { fs.renameSync(pendingFile, drainingFile); } catch { /* none, or busy this instant */ } }
      const file = fs.existsSync(drainingFile) ? drainingFile : fs.existsSync(pendingFile) ? pendingFile : null;
      if (!file) break;
      const own = file === drainingFile; // a pending file read in place (it could not be renamed) is never removed or set aside
      const { items, bad } = parseJournal(fs.readFileSync(file, 'utf8'), file, { ended: own, keepRaw: own });
      const refused = own ? [...bad] : [];
      for (const p of items) {
        lockHeartbeat();
        if (sync().journaled.has(p.id)) { dropJournalId(p.id); continue; }
        try { recordLocked(journalTrusted(p.spec), p.id); dropJournalId(p.id); } catch (e) {
          if (sync().journaled.has(p.id)) { dropJournalId(p.id); continue; } // it landed (only its reservation was not dropped)
          if (e?.code) throw e; // the ledger cannot be written now: the next lock holder tries again
          if (own) refused.push({ file, why: `the ledger refused it (${String(e?.message ?? e).slice(0, 200)})`, raw: p.raw });
        }
      }
      if (!own) break;
      if (refused.length) setAside(refused);
      // a line set aside keeps spending stopped from the .unreadable file now: its id marker has done its job
      for (const b of refused) { const id = idOfRaw(b.raw); if (id) dropJournalId(id); }
      fs.rmSync(drainingFile, { force: true });
    }
  } catch { /* the next lock holder tries again */ } finally { draining = false; }
}
function armJournalRetry() {
  if (journalTimer) return;
  journalTimer = setInterval(() => {
    if (!journalPresent()) { clearInterval(journalTimer); journalTimer = null; return; }
    if (fs.existsSync(logFile + '.lock')) return; // still held: the holder (or a later writer) drains it
    try { withLock(() => {}); } catch { /* busy again: next tick */ }
  }, JOURNAL_RETRY_MS);
  journalTimer.unref?.();
}
/** Tests and doctor: the journalled spends not in the ledger yet. */
export function pendingSpends() { return journalClaims().map(({ id, usd, who, at }) => ({ id, usd, counterparty: who, at: new Date(at).toISOString() })); }
/**
 * Doctor: the pending-spend journal. `pending`: the journalled spends not in the ledger yet (pendingSpends); `problem`: why
 * it stops spending (journalProblem), or null; `unreadable` / `setAside`: lines of the journal that cannot be read and lines
 * a drain set aside; and the two files.
 */
export function journalStatus() {
  return { pending: pendingSpends(), problem: journalProblem(), unreadable: journalPresent() ? readJournal().bad.length : 0, setAside: setAsideCount(), file: pendingFile, setAsideFile: unreadableFile };
}

/**
 * Recompute the hash chain. Any edited, removed, reordered or inserted line breaks it.
 * @returns {{ok: boolean, entries: number, firstBadSeq?: number, error?: string, head: string, file: string}} head = hash of the last valid entry
 */
export function verifyLedger() {
  const v = verifyChain();
  if (!v.ok) return v;
  const sg = segmentChecksums();
  if (!sg) return v;
  if (sg.problem) return { ...v, ok: false, firstBadSeq: sg.problem.seq, error: sg.problem.error, segments: sg.count };
  return { ...v, segments: sg.count };
}
// A rotated ledger (ledgersegments.js): every sealed segment hashes to the SHA-256 its rotation entry records (the chain
// already binds every entry in it; this checks the files byte for byte, as an auditor would). Null when not rotated.
function segmentChecksums() {
  let found;
  try { found = ledgerSegments(logFile); } catch (e) { return { count: 0, problem: { seq: 1, error: `a ledger segment cannot be read (${e.code ?? e.message})` } }; }
  if (!found.segments.length && !found.missing && !found.mismatch) return null;
  if (found.missing || found.mismatch) return { count: found.segments.length, problem: { seq: 1, error: segmentProblem(found.missing ?? found.mismatch) } };
  const buf = Buffer.alloc(REVERIFY_CHUNK);
  for (const x of found.segments) {
    const h = createHash('sha256');
    let fd;
    try {
      fd = fs.openSync(x.file, 'r');
      for (let pos = 0; ;) { const n = fs.readSync(fd, buf, 0, buf.length, pos); if (!n) break; h.update(buf.subarray(0, n)); pos += n; }
    } catch (e) { return { count: found.segments.length, problem: { seq: x.link.seq, error: `ledger segment ${x.name} cannot be read (${e.code ?? e.message})` } }; } finally { if (fd != null) fs.closeSync(fd); }
    if (h.digest('hex') !== x.link.sha256) return { count: found.segments.length, problem: { seq: x.link.seq, error: `ledger segment ${x.name} does not match the SHA-256 its rotation entry (entry ${x.link.seq}) records` } };
  }
  return { count: found.segments.length, problem: null };
}
function verifyChain() {
  // the incremental verifier's result when it covers the whole file (docs/LEDGER-SCALE.md): every line was chain-checked
  // when it was ingested (the same checks as below, lineProblem), and every byte is re-read now and must hash to what was
  // ingested; one pass over the bytes instead of a parse and hash of every line. Otherwise (a chain that fails, a last
  // line without a line break, bytes that changed) the line-by-line check below decides, with its own report.
  try {
    const c = sync();
    if (c.lines && c.chainOk && !c.pend && c.vN === c.lines && bytesStillVerified(c)) return { ok: true, entries: c.lines, head: c.prevHash, file: logFile };
  } catch { /* the full check below reports it */ }
  let lines, problem;
  try { ({ lines, problem } = readLinesP()); } catch (e) { return unreadable(e); }
  if (problem) return { ok: false, entries: lines.length, firstBadSeq: 1, error: segmentProblem(problem), head: GENESIS, file: logFile };
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e = null;
    try { if (!overlong(lines[i])) e = JSON.parse(lines[i]); } catch { /* reported below */ } // MAX_LINE as in ingest (red team AE)
    const why = lineProblem(e, lines[i], i + 1, prev);
    if (why) return { ok: false, entries: lines.length, firstBadSeq: i + 1, error: why, head: prev, file: logFile };
    prev = e.hash;
  }
  return { ok: true, entries: lines.length, head: prev, file: logFile };
}

/**
 * `leeway-mcp ledger verify` and the MCP tool verify_ledger: the hash chain (verifyLedger) AND the head marker
 * (ledgerRewind). A chain that verifies but is shorter than, or different at, the entry ledger.head.json recorded is a
 * truncated or replaced ledger: ok is false, `rewind` says what was seen. A truncated tail whose marker was rewritten
 * too is only detectable against a copy of the head kept elsewhere (docs/LEDGER_EXPORT.md).
 * A marker that is behind the ledger (its write failed) leaves ok true and says so: head_marker_behind (only then) and warning.
 * @returns {{ok: boolean, chain_ok: boolean, entries: number, head: string, file: string, firstBadSeq?: number, error?: string, rewind: {rewound: boolean, kind?: string, detail?: string, fix?: string}, head_marker: object|null, head_marker_behind?: number, warning?: string}}
 */
export function verifyLedgerFull() {
  const v = verifyLedger();
  let rewind = { rewound: false };
  if (v.ok) { try { rewind = ledgerRewind(); } catch (e) { rewind = { rewound: true, kind: 'error', detail: `the head marker could not be checked (${e.message})` }; } }
  const ok = v.ok && !rewind.rewound;
  const mark = v.ok ? ledgerHead() : null;
  // a marker behind the ledger (a write of ledger.head.json failed: a full disk, permissions, another program holding it)
  // is not a rewind, but a truncation back to the entry it records would not be detected until it is written again: said
  // here as doctor says it, never as "matches" (hands-on review 1.5.0, P3-10)
  const behind = ok && mark && Number.isInteger(v.entries) && mark.seq < v.entries ? v.entries - mark.seq : 0;
  return { ...v, ok, chain_ok: v.ok, ...(v.ok && rewind.rewound && { error: /^the ledger went backwards/.test(rewind.detail) ? rewind.detail : `the ledger went backwards: ${rewind.detail}` }), rewind, head_marker: mark, ...(behind > 0 && { head_marker_behind: behind, warning: `the head marker is ${behind} behind the ledger (it records entry ${mark.seq} of ${v.entries}): ledger.head.json could not be written; a truncation back to entry ${mark.seq} would not be detected until it is written again (the next ledger write retries it)` }) };
}

/**
 * The incremental chain state (the cache evaluate() keeps: parsed once, only appended bytes read since), for callers
 * that cache a parsed snapshot: when size, mtime and head are unchanged the file was not rewritten.
 * @returns {{size: number, mtimeMs: number, lines: number, head: string, chainOk: boolean}}
 */
export function ledgerChainState() {
  const c = readLog();
  return { size: c.size, mtimeMs: c.mtimeMs, lines: c.lines, head: c.prevHash, chainOk: c.chainOk };
}

/** Spend today (UTC day), per-day totals for the last `days` days (max 30), current hour counts and the active policy. */
// `agent` (multi-agent mode, an active registered agent id): that agent's own spend, limits, grants and sessions,
// plus the treasury (global) totals it also counts against. Other agents' entries are not shown.
export function report({ days = 1, now = Date.now(), agent } = {}) {
  const c = readLog();
  const claims = readClaims();
  const A = agent === undefined ? null : resolveAgent(agent)?.limits ?? null;
  if (agent !== undefined && !A) throw new Error(`agent ${agent} is not an active registered agent`);
  const g = stateAt(c, now, claims);
  const l = A ? stateAt(c, now, claims, agent) : g;
  const lim = A ?? policy;
  const mine = A ? (e) => sameAgent(e, agent) : () => true;
  const n = Math.min(30, Math.max(1, Math.floor(days) || 1));
  const history = Array.from({ length: n }, (_, i) => {
    const day = dayOf(new Date(now).getTime() - i * 24 * HOUR_MS);
    const es = (c.byDay.get(day) ?? []).filter(mine);
    return { day, spentUsd: round(es.reduce((a, e) => a + e.valueUsd, 0)), transactions: es.length };
  });
  const counterparties = Object.fromEntries(Object.entries(l.byCounterparty).map(([k, v]) => [k, { spentUsd: v, ...(policy.counterpartyLimits[k] != null && { limitUsd: policy.counterpartyLimits[k] }) }]));
  const treasuryLeft = Math.max(0, policy.dailyLimitUsd - g.spentUsd);
  return {
    ...(A && { agent: String(agent) }),
    day: l.day, spentUsd: l.spentUsd, remainingUsd: A ? Math.min(Math.max(0, lim.dailyLimitUsd - l.spentUsd), treasuryLeft) : treasuryLeft,
    entries: l.today.map(({ seq, at, valueUsd, counterparty, memo, grant, session, mandate, rules, safeTx }) => ({ seq, at, valueUsd, counterparty, memo, grant, ...(session && { session }), ...(mandate && { mandate }), ...(rules?.matched?.length && { rules: rules.matched }), ...(safeTx?.hash && { safe_tx: safeTx.hash }) })),
    counterparties,
    lastHour: { ...l.lastHour, maxTransactions: lim.maxTxPerHour, maxMicroPayments: lim.maxMicroPerHour },
    history,
    ...(A && { treasury: { spentUsd: g.spentUsd, dailyLimitUsd: policy.dailyLimitUsd, remainingUsd: treasuryLeft, lastHour: { ...g.lastHour, maxTransactions: policy.maxTxPerHour, maxMicroPayments: policy.maxMicroPerHour } } }),
    ledger: { file: logFile, entries: c.valid, head: c.last?.hash ?? GENESIS },
    // authorized maximums not settled yet (x402 upto, MPP): spentUsd above already counts them, as the limits do
    reserved: reservationsView({ now, ...(A && { agent }) }),
    grants: listGrants({ now, ...(A && { agent }) }).filter((x) => x.status === 'active'),
    sessions: listSessions({ now, ...(A && { agent }) }).filter((x) => x.status === 'active').map(({ id, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, spentUsd, remainingUsd, payments, paymentsLeft, expiresAt, template }) => ({ id, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, spentUsd, remainingUsd, payments, paymentsLeft, expiresAt, ...(template && { template }) })),
    policy: A ? { ...policy, agentLimits: A } : policy,
  };
}

/**
 * Owner trust facts from the verified lines of the ledger (1.9.0, ownertrust.js): {seen, confirmed, disowned, alerted:
 * [{seq, at, target, by, reason}], reset, chainOk}. Lines after a break in the chain are not read.
 */
// The owner readers (ledgerOwnerTrust, ledgerOwnerSafety, 1.15) never take a ledger that could not be read for an empty
// one: the ledger file is there with bytes in it and nothing was read from it (an open error other than a missing file:
// a permission error, a file another program holds open) throws, so a reader keeps what it read before (policy locks:
// ownerstate.js policyLocksOf) and owner confirmations are refused until it can be read. An empty or missing ledger is
// an empty one, as before
function ownerReadable(c) {
  if (c.lines || c.pend || c.segs?.length) return c;
  let size = 0;
  try { size = fs.statSync(logFile).size; } catch (e) { if (e?.code === 'ENOENT') return c; throw new Error(`the ledger (${logFile}) cannot be read (${e?.code ?? e?.message})`); }
  if (!(size > 0)) return c;
  let why = 'nothing could be read from it';
  try { fs.closeSync(fs.openSync(logFile, 'r')); } catch (e) { why = e?.code ?? String(e?.message ?? e); }
  throw new Error(`the ledger (${logFile}, ${size} bytes) cannot be read (${why})`);
}
export function ledgerOwnerTrust() {
  // read only (sync, not readLog): a pre-0.6 ledger.json is not imported here, as importing is a write and every owner
  // command reads the owner trust at its start (`session suggest` promises to write nothing); such a ledger has no owner
  // trust entries to read anyway
  const c = ownerReadable(sync());
  const o = c.ownerTrust;
  return { seen: [...o.seen], confirmed: [...o.confirmed], disowned: [...o.disowned], alerted: [...o.alerted], reset: o.reset, bounds: [...o.bounds], lastBound: o.lastBound, chainOk: c.chainOk };
}

/**
 * The owner safety facts of the verified ledger (1.15, noteOwnerSafety): {clock, queued, confirmed, cancelled: Map target ->
 * ledger clock (ms) at its latest entry, applied: Set, chainOk}. Read only, as ledgerOwnerTrust.
 */
/** The running tag of the ledger's owner safety entries (noteOwnerSafety): it changes whenever a lock, wait or cancel is added. */
export function ledgerOwnerSafetyTag() {
  return ownerReadable(sync()).ownerSafety.tag;
}
// the lock entries, each with its ledger clock bounded by the entries after it (noteLockMin)
function locksRead(o) {
  const out = [...o.locks];
  for (let g = 0; g < o.lockMin.length; g++) {
    const { i, v } = o.lockMin[g], end = g + 1 < o.lockMin.length ? o.lockMin[g + 1].i : out.length;
    if (!Number.isFinite(v)) continue;
    for (let k = i; k < end; k++) if (out[k].ledgerAt > v + LOCK_MIN_SLACK_MS) out[k] = Object.freeze({ ...out[k], ledgerAt: v + LOCK_MIN_SLACK_MS });
  }
  return out;
}
export function ledgerOwnerSafety() {
  const c = ownerReadable(sync());
  const o = c.ownerSafety;
  return { clock: o.clock, queued: new Map(o.queued), confirmed: new Map(o.confirmed), cancelled: new Map(o.cancelled), applied: new Set(o.applied), locks: locksRead(o), waits: new Map([...o.waits].map(([k, v]) => [k, [...v]])), cancels: new Map([...o.cancels].map(([k, v]) => [k, [...v]])), chainOk: c.chainOk };
}

/**
 * Probation (1.9.0, probation.js): why `usd` more today would go above a daily limit in force (the global one, and agent
 * `agentId`'s own in multi-agent mode), counting the ledger and every in-flight spend, or null when it fits. A caller that
 * acts on the answer holds the ledger lock (probationClaim, evaluate under reserveSpend).
 */
export function probationDailyProblem(usd, agentId = null, now = Date.now()) {
  const c = readLog(), claims = readClaims();
  const g = stateSeen(c, now, claims);
  if (!fitsBudget(g.spentUsd, usd, policy.dailyLimitUsd)) return `$${usdShown(usd)} would take today's spend ($${usdShown(g.spentUsd)}, in-flight spends included) above the daily limit ($${policy.dailyLimitUsd})`;
  const A = agentId == null || agentId === '' ? null : resolveAgent(String(agentId))?.limits ?? null;
  if (A) { const a = stateSeen(c, now, claims, String(agentId)); if (!fitsBudget(a.spentUsd, usd, A.dailyLimitUsd)) return `$${usdShown(usd)} would take agent ${agentId}'s spend today ($${usdShown(a.spentUsd)}) above its daily limit ($${A.dailyLimitUsd})`; }
  return null;
}
/** Probation: the per-transaction limit in force for agent `agentId` (its own in multi-agent mode, at most the global one). */
export function probationPerTx(agentId = null) {
  const A = agentId == null || agentId === '' ? null : resolveAgent(String(agentId))?.limits ?? null;
  return A ? Math.min(A.perTxLimitUsd, policy.perTxLimitUsd) : policy.perTxLimitUsd;
}
/**
 * Probation: under the ledger lock, checks that `usd` fits the daily limits in force (probationDailyProblem) and reserves
 * it as an in-flight spend (a claim that record() settles or releaseClaim() drops), so parallel approvals cannot each pass
 * against the same remaining budget. Returns {claim} or {why}. approvals.js consume calls it in the same lock as the
 * check and the single-use record of the approval.
 */
export function probationClaim(usd, { agentId = null, counterparty = '', now = Date.now() } = {}) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const why = probationDailyProblem(usd, agentId, now);
    if (why) return { why };
    const claims = readClaims();
    const claim = { id: 'C' + randomBytes(6).toString('hex'), ...(agentId != null && agentId !== '' && { agent: String(agentId) }), usd: Number(usd), who: normCounterparty(counterparty || ''), at: new Date(now).getTime(), pid: process.pid, until: Date.now() + CLAIM_MS };
    writeClaims([...claims, claim]);
    return { claim: claim.id };
  });
}

/**
 * my_budget: what the calling agent may still spend. Single-agent mode (agent null): the global limits. Multi-agent
 * mode: the agent's own limits (already clamped by the global ones) and what it spent, plus the treasury (global)
 * budget it also counts against; effectiveRemainingUsd is the smaller of the two.
 */
export function agentBudget(agent = null, now = Date.now()) {
  const c = readLog(), claims = readClaims();
  const g = stateSeen(c, now, claims);
  const ag = agent == null ? null : resolveAgent(agent);
  if (agent != null && !ag) throw new Error(`agent ${agent} is not an active registered agent`);
  const A = ag?.limits ?? null;
  const a = A ? stateSeen(c, now, claims, agent) : g;
  const lim = A ?? policy;
  const treasuryLeft = round(Math.max(0, policy.dailyLimitUsd - g.spentUsd));
  const ownLeft = round(Math.max(0, lim.dailyLimitUsd - a.spentUsd));
  // "spent" (settled: ledger spends only) and "at risk" (authorized maximums not settled yet: open reservations). Both,
  // and any other in-flight spend, are in spentTodayUsd, which is what the limits count
  const reserved = reservationsView({ agent: ag ? agent : undefined, now });
  const settled = stateAt(c, now, [], ag ? agent : undefined).spentUsd;
  return {
    agent: ag ? { id: ag.id, name: ag.name } : null,
    day: g.day,
    spentTodayUsd: a.spentUsd,
    settledTodayUsd: settled,
    atRiskUsd: reserved.atRiskUsd,
    reservations: { open: reserved.open, atRiskUsd: reserved.atRiskUsd, ttlSeconds: reserved.ttlSeconds, items: reserved.items.slice(0, 10) },
    dailyLimitUsd: lim.dailyLimitUsd,
    remainingTodayUsd: ownLeft,
    perTxLimitUsd: lim.perTxLimitUsd,
    hardCapUsd: lim.hardCapUsd,
    microAllowanceUsd: policy.microAllowanceUsd,
    // the micro daily cap (1.5.3) and what the micro-allowance paid under it today (all agents)
    microDailyUsd: microDailyCapUsd(),
    microSpentTodayUsd: g.microSpentUsd ?? 0,
    lastHour: { transactions: a.lastHour.transactions, maxTransactions: lim.maxTxPerHour, microPayments: a.lastHour.microPayments, maxMicroPayments: lim.maxMicroPerHour },
    ...(A && { allowlist: A.allowlist ?? (policy.allowlist.length ? policy.allowlist : null), chains: A.chains }),
    treasury: { spentTodayUsd: g.spentUsd, dailyLimitUsd: policy.dailyLimitUsd, remainingTodayUsd: treasuryLeft },
    effectiveRemainingUsd: Math.min(ownLeft, treasuryLeft),
    requireApproval: policy.requireApproval,
    // the owner's active budget sessions this agent may pay under (x402 only), with what each has left
    sessions: activeSessionsFor(c, claims, agent, now),
    // the stop switch: while it holds nothing can be spent, whatever the numbers above say
    ...(() => { const st = stopIn(c, now); return st ? { stopped: { since: st.since, by: st.by, ...(st.reason && { reason: st.reason }), ...(st.agentWritten && { reasonWrittenBy: 'agent' }), ...(st.byAgent && { stopsByAgent: st.byAgent }), until: st.until, note: stopReason(st) }, effectiveRemainingUsd: 0 } : {}; })(),
  };
}
// Active sessions as my_budget shows them: the terms and what is left, nothing the agent could use to widen one. Only
// the sessions that may cover this caller's payments (matchSession): those started for this agent, or with no agent
// for a caller with none, never every agent's sessions (red team AR I-8)
function activeSessionsFor(c, claims, agent, now) {
  return readSessions().filter((s) => sameAgent(s, agent)).map((s) => sessionView(s, c, now, claims)).filter((s) => s.status === 'active')
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
    .map(({ id, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, remainingUsd, paymentsLeft, payments, expiresAt, left }) => ({ id, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, remainingUsd, paymentsLeft, payments, expiresAt, left }));
}

/**
 * The last `limit` spends (newest first) of the last `days` UTC days, for the budget card (budgetcard.js). Read-only.
 * `agent` undefined: every spend (single-agent mode, as my_budget's global view); otherwise that agent's own only.
 * `via` says what let the spend through: the policy itself, a session, a grant, a mandate or an owner approval.
 * @returns {{seq: number, at: string, valueUsd: number, counterparty: string|null, memo: string|null, tool: string|null, via: string}[]}
 */
export function recentSpends({ agent, limit = 5, days = 7, now = Date.now() } = {}) {
  const c = readLog(), t = new Date(now).getTime(), out = [];
  for (let i = 0; i < Math.min(31, days) && out.length < limit; i++) {
    const es = c.byDay.get(dayOf(t - i * 24 * HOUR_MS)) ?? [];
    for (let j = es.length - 1; j >= 0 && out.length < limit; j--) {
      const e = es[j];
      if ((agent !== undefined && !sameAgent(e, agent)) || !(Date.parse(e.at) <= t)) continue;
      const via = e.session ? 'session' : e.grant ? 'grant' : e.mandate ? 'mandate' : /^approval:/.test(String(e.approvedBy ?? '')) || e.approval ? 'owner' : 'policy';
      out.push({ seq: e.seq, at: e.at, valueUsd: e.valueUsd, counterparty: e.counterparty ?? null, memo: e.memo ?? null, tool: e.tool ?? null, via });
    }
  }
  return out;
}

/**
 * Owner dashboard: per-agent spend today and over the last `days` UTC days, transaction counts and the last
 * `last` ledger actions of each agent (newest first). Entries without an agent are grouped under null.
 * @returns {Map<string|null, {todayUsd: number, periodUsd: number, todayTx: number, periodTx: number, last: object[]}>}
 */
export function agentActivity({ days = 7, last = 5, now = Date.now() } = {}) {
  const c = readLog();
  const t = new Date(now).getTime(), today = dayOf(t);
  const out = new Map();
  const slot = (id) => { if (!out.has(id)) out.set(id, { todayUsd: 0, periodUsd: 0, todayTx: 0, periodTx: 0, last: [] }); return out.get(id); };
  for (let i = days - 1; i >= 0; i--) {
    const day = dayOf(t - i * 24 * HOUR_MS);
    for (const e of c.byDay.get(day) ?? []) {
      const s = slot(agentOf(e));
      s.periodUsd = round(s.periodUsd + e.valueUsd); s.periodTx++;
      if (day === today) { s.todayUsd = round(s.todayUsd + e.valueUsd); s.todayTx++; }
      s.last.push({ seq: e.seq, at: e.at, valueUsd: e.valueUsd, counterparty: e.counterparty, memo: e.memo, ...(e.grant && { grant: e.grant }), ...(e.session && { session: e.session }) });
    }
  }
  for (const s of out.values()) s.last = s.last.slice(-last).reverse();
  return out;
}

/* ---------------- spend grants ---------------- */
// A grant is the owner's time-boxed pre-approval: "up to $X to counterparty Y until T". It can only turn
// needs_approval into allow, never override a deny. Only the owner creates grants (Telegram button, CLI);
// no MCP tool writes this file. Usage is summed from ledger entries carrying the grant id, so it cannot
// drift from the proof ledger.
const grantsFile = env.LEEWAY_GRANTS || path.join(path.dirname(logFile), 'grants.json');
const COUNTERPARTY_RE = /^(0x[0-9a-f]{40}|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?)$/;
// Swap grants are scoped to one sold token on one chain: "kyberswap:<chain>:<sellTokenAddress>" (native
// coin = 0xeeee…eeee). A bare "kyberswap" grant (0.7.0 and earlier) covered every swap: it can no longer
// be created and no longer covers anything (listed with status "unscoped" until it expires).
const SWAP_SCOPE_RE = /^kyberswap:([a-z0-9-]+):(0x[0-9a-f]{40})$/;
const UNSCOPED = new Set(['kyberswap']);
/** Grant scope for a KyberSwap swap selling `sellToken` (address, or the 0xeeee… native placeholder) on `chain`. */
export const swapGrantScope = (chain, sellToken) => `kyberswap:${String(chain).toLowerCase()}:${String(sellToken).toLowerCase()}`;
const scopeOf = (counterparty) => {
  const m = SWAP_SCOPE_RE.exec(counterparty);
  if (m) return { kind: 'swap', chain: m[1], sellToken: m[2] };
  return UNSCOPED.has(counterparty) ? { kind: 'unscoped_swap' } : { kind: 'counterparty' };
};
const readGrants = () => { try { const d = JSON.parse(fs.readFileSync(grantsFile, 'utf8')); return Array.isArray(d.grants) ? d.grants : []; } catch { return []; } };
function writeGrants(grants) {
  const tmp = `${grantsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ grants }, null, 2));
  fs.renameSync(tmp, grantsFile);
}
// In-flight spends under a grant: claimed by the executor right before signing, released by record()
// (or releaseClaim() when the spend fails). Claims live in a file next to the ledger and are only written
// under the ledger lock, so two processes sharing one ledger (stdio + HTTP) cannot both reserve the last
// of a grant's room. A claim never released lapses after 10 min, except a sent one (markSent, 1.5.4: its authorization
// left the process): that one never lapses, and becomes its ledger spend if no record() ends it (convertSent).
const claimsFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.claims.json');
const CLAIM_MS = 10 * 60 * 1000;
// The claims file: the open reservations (`claims`) and the ids of sent reservations already converted into their
// ledger spend (`converted`, see markSent; kept CONVERTED_KEEP_MS, written only while there are some).
// It is replaced in one step (writeClaims: a temp file renamed over it), and a file that is there but cannot be read
// (a torn write from before 1.5.4, a disk error, an edit) is never taken for "no reservations" (Round 1, report 76): it
// may hold a payment authorization already sent. claimsDoc throws ELEEWAYCLAIMS then; decisions stop on it (claimsProblem,
// in ledgerDistrust), no reservation is written over it, and a spend that happened is still recorded (the file is left).
// Reads of the reservations file that failed (not ENOENT), in this process. A writer compares it before and after it read
// the file: one failed read in between (a moment of EBUSY / EPERM / EMFILE) was taken for "no reservations" by
// fileClaims, so what it decided or would write next does not see the reservations in flight (a sent one included)
let claimsReadErrors = 0;
function claimsUnreadable(why) { claimsReadErrors++; return Object.assign(new Error(`the reservations file (${claimsFile}) cannot be read: ${why}. It may hold a payment that was sent and is not in the ledger yet, so spending stops until the owner checks: compare the reservations in it with the wallet's recent transactions, then move ${claimsFile} out of the folder and spending resumes`), { code: 'ELEEWAYCLAIMS' }); }
function claimsDoc() {
  let text;
  try { text = fs.readFileSync(claimsFile, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { claims: [], converted: [], sentReservations: [] }; throw claimsUnreadable(`${e.code ?? e.message}`); }
  let d;
  try { d = JSON.parse(text); } catch { throw claimsUnreadable('it is not valid JSON (a write that stopped in the middle, or an edit)'); }
  if (!d || typeof d !== 'object' || !Array.isArray(d.claims) || (d.converted != null && !Array.isArray(d.converted)) || (d.sentReservations != null && !Array.isArray(d.sentReservations))) throw claimsUnreadable('it does not hold a list of reservations');
  // a ledger reservation (R…) is counted from the ledger only (reservationClaims): a copy in this file (one written before
  // the fix below) is never read as a claim
  return { claims: d.claims.filter((x) => x && typeof x === 'object' && !isReservationId(x.id)), converted: (d.converted ?? []).filter((x) => x && typeof x.id === 'string'), sentReservations: (d.sentReservations ?? []).filter((x) => x && isReservationId(x.id) && Number.isFinite(x.sentAt)) };
}
/** Why the reservations file stops spending (it is there but cannot be read), or null. */
function claimsProblem() {
  try { claimsDoc(); return null; } catch (e) { if (e?.code === 'ELEEWAYCLAIMS') return e.message; throw e; }
}
/**
 * Doctor: the reservations file. `problem`: why it stops spending (claimsProblem), or null; `sent`: the payment
 * authorizations that left the process (markSent) and are not in the ledger yet (each counts against the limits until
 * record() or convertSent ends it); `file`: its path.
 */
export function claimsStatus(now = Date.now()) {
  try {
    const sent = claimsDoc().claims.filter((x) => x.sent && x.until > now).map((x) => ({ id: String(x.id), usd: Number(x.usd) || 0, counterparty: String(x.who ?? ''), sentAt: new Date(Number(x.sent?.sentAt) || Number(x.at) || now).toISOString() }));
    return { problem: null, sent, file: claimsFile };
  } catch (e) { if (e?.code === 'ELEEWAYCLAIMS') return { problem: e.message, sent: [], file: claimsFile }; throw e; }
}
// A hold stamped far ahead of the clock (more than NEAR_CLOCK_MS: made before a large backwards step of the clock, or by
// a process whose clock is ahead) counts for decisions about now (pendingOf), but its `until` is on that clock too: left
// open by a process that stopped, it held its amount for the whole step plus its time to live (1.12 review F3). It lapses
// one time to live after this process first sees it stamped ahead, or at its `until` if that comes first. `seen` is kept
// in this process only (the stamps are never rewritten: a caller's own `now` still reads them as they are), so a process
// started later counts it one time to live from its start, never past `until`. A hold marked sent keeps its rule (it
// counts until it is recorded or its `until`), and a question about another time than now (stateAt of the past, a caller's own `now`) reads the stamps as they are.
// 1.13 (approvals-hardening review I6): a hold seen ahead keeps that end once the clock gets within NEAR_CLOCK_MS of its
// stamp (it used to count again, from about `at` - 30 s until its `until`). The time since it was first seen is measured
// on the monotonic clock (performance.now), not the wall clock, so no step of the wall clock after that (forward: the
// catch-up itself, or a correction past `at` that stays before `until`) ends it before one real time to live has passed
// since it was seen, which is after it was made. A step back after it was seen does not make it count again for longer
// either. The monotonic clock may not advance while the machine sleeps: the hold then counts longer, never past `until`.
const aheadSeen = new Map();
const monoNow = () => performance.now();
function holdLive(x, live, keep = false) {
  if (!(x.until > live)) return false;
  const at = Number(x.at);
  // (an `until` not after `at` was not set on the clock that stamped `at`: it is read as it is)
  if (keep || !Number.isFinite(at) || !(x.until > at) || Math.abs(live - Date.now()) > NEAR_CLOCK_MS) return true;
  const key = `${x.id}|${at}`;
  let seen = aheadSeen.get(key)?.mono;
  if (seen === undefined) {
    // not seen stamped ahead yet: a hold stamped near or before the clock reads as it is
    if (!(at > live + NEAR_CLOCK_MS)) return true;
    // kept until its stamped `until` has passed (forgetting it sooner would count it again from the next read)
    if (aheadSeen.size >= 4096) for (const [k, v] of aheadSeen) if (!(v.until > live)) aheadSeen.delete(k);
    seen = monoNow(); aheadSeen.set(key, { mono: seen, until: x.until });
  }
  return monoNow() - seen < x.until - at;
}
// Journalled spends (journalSpend) count here too, in place of the claim each was made under, until the ledger has them.
// A reservations file that cannot be read gives none here: every decision is stopped by claimsProblem meanwhile.
function fileClaims(live = Date.now()) {
  try { return claimsDoc().claims.filter((x) => holdLive(x, live, Boolean(x.sent))); } catch (e) { if (e?.code === 'ELEEWAYCLAIMS') return []; throw e; }
}
function readClaims(live = Date.now()) {
  // the cache as the caller just synced it (every caller reads the ledger first; under the lock, sync() ran): a second
  // sync() here would compare the file's tail again on every call while the file is unsettled
  // one read of the reservations file: its open reservations, and the ledger reservations marked sent (null when it cannot
  // be read: every decision stops on it meanwhile, claimsProblem, and every held maximum keeps counting)
  let doc = null;
  try { doc = claimsDoc(); } catch (e) { if (e?.code !== 'ELEEWAYCLAIMS') throw e; }
  const file = doc ? doc.claims.filter((x) => holdLive(x, live, Boolean(x.sent))) : [];
  const claims = [...file, ...reservationClaims(cache ?? sync(), live, doc ? new Map(doc.sentReservations.map((x) => [x.id, x])) : null)];
  const j = journalClaims();
  if (!j.length) return claims;
  // a journalled settlement stands in for its reservation only when it was the final one (a partial one leaves the rest held)
  const covered = new Set(j.filter((x) => x.covers && (!isReservationId(x.covers) || x.final)).map((x) => x.covers));
  return [...claims.filter((x) => !covered.has(x.id)), ...j];
}
// Open authorized-maximum reservations from the ledger (openReservation), shaped like claims: what each still holds (its
// maximum minus what settled under it) counts against the daily budget, counterparty budgets, velocity, and the grant,
// session or mandate it was made under, until a final settlement, a release, or its `until`. A protocol whose lapse is a
// spend (BOOKED_ON_LAPSE) keeps counting past its `until` until that spend is recorded.
// A reservation marked sent (markSent, `sent`: their ids, or null when unknown: all count) counts past its `until` too.
function reservationClaims(c, live = Date.now(), sent = sentReservationIds()) {
  const out = [];
  for (const id of c.openRes) {
    const r = c.reservations.get(id);
    if (!r || r.closed || (!holdLive(r, live) && !lapseIsSpend(r, sent, true))) continue;
    const left = round(Math.max(0, r.usd - r.settledUsd));
    if (!(left > 0)) continue;
    out.push({ id, reservation: true, protocol: r.protocol, ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), ...(r.mandate && { mandate: r.mandate }), ...(r.agentId != null && { agent: String(r.agentId) }), usd: left, maxUsd: r.usd, settledUsd: round(r.settledUsd), who: r.counterparty, ...(r.action && { action: r.action }), at: r.at, pid: null, until: r.until, seq: r.seq });
  }
  return out;
}
// Callers hold the ledger lock. Expired claims are pruned on every write.
// claimsDoc() throws (ELEEWAYCLAIMS) when the file there cannot be read: it is never written over (see above)
// `sentReservations` (1.9.0): the ledger reservations marked sent (markSent), kept as they are unless given; a mark older
// than SENT_MARK_KEEP_MS is dropped (a reservation lives a day at most)
const SENT_MARK_KEEP_MS = 2 * 86_400_000;
function writeClaims(claims, converted, sentReservations) {
  if (converted === undefined || sentReservations === undefined) { const d = claimsDoc(); converted ??= d.converted; sentReservations ??= d.sentReservations; }
  const t = Date.now();
  const kept = converted.filter((x) => x.until > t);
  const marks = sentReservations.filter((x) => t - x.sentAt < SENT_MARK_KEEP_MS);
  const tmp = `${claimsFile}.${process.pid}.tmp`;
  try {
    // journalled spends live in their own file, ledger reservations in the ledger: callers pass readClaims(), which holds
    // both, and a copy here was counted a second time (and after its settlement) until its `until`
    fs.writeFileSync(tmp, JSON.stringify({ claims: claims.filter((x) => !x.journal && x.reservation !== true && !isReservationId(x.id)), ...(kept.length && { converted: kept }), ...(marks.length && { sentReservations: marks }) }));
    renameRetry(tmp, claimsFile);
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } throw e; }
}
// Only the claims file is read and written here (never the journal: a drain drops one claim per journalled spend)
function dropClaim(pred) {
  // a reservations file that cannot be read is left as it is for the owner (spending stays stopped): nothing dropped
  const e0 = claimsReadErrors;
  if (claimsProblem()) return false;
  const kept = fileClaims();
  if (claimsReadErrors !== e0) return false; // a read failed: [] is not what the file holds
  const i = kept.findIndex(pred);
  if (i >= 0) kept.splice(i, 1);
  if (i >= 0 || fs.existsSync(claimsFile)) writeClaims(kept);
  return i >= 0;
}

// What the owner signs when creating a grant (owner key mode): every field that decides what it covers.
// The agent a grant is bound to (multi-agent mode) is signed too, only when set, so grants made before keep verifying.
// (grantPayload and sessionPayload live in grantpayload.js: an approver's CLI recomputes them before signing a vote)
// with an owner key, a grant without a valid owner signature or Telegram attestation covers nothing
// team mode (team.js): the owner signature is replaced by the quorum of approver votes, recorded in the ledger
const grantCtx = (g) => ({ kind: 'grant', valueUsd: g.maxUsdTotal, agentId: g.agentId ?? null });
// without an owner key (1.3.0) the same holds unless the owner opted out (owner.js ownerProofRequired): only a Telegram
// attestation can then sign a grant, so a grant written by the CLI or into grants.json by another process covers nothing
// 1.9.0 probation (probation.js probationTeamProblem): a team's votes are bounded like the owner key on probation, so a
// team grant counts only up to the per-transaction limit in force (a roster the key on probation could have made counts no
// more than the key itself)
// a record that is signed (or met its quorum) but counts for nothing on probation: why, or null (P3-2 of the release review)
const probationWhy = (payload, proof, quorumMet) => (teamEnabled() ? (probationTeamProblem(payload) && quorumMet() ? probationTeamProblem(payload) : null) : probationNotCounted(payload, proof));
const unsigned = (g, c = readLog()) => (teamEnabled() ? !teamQuorum(c, 'grant', g.id, grantPayload(g), g.expiresAt, g.quorum, grantCtx(g)).met || Boolean(probationTeamProblem(grantPayload(g))) : ownerProofRequired() && !verifyProof(grantPayload(g), g.proof));

// A stored grant above today's limits covers nothing (red team round 1, 52): its total above LEEWAY_GRANT_MAX_USD or the
// hard cap, its per-transaction cap above the hard cap, or its window longer than LEEWAY_GRANT_MAX_HOURS (the owner
// tightened them after the grant was made). Mirrors the session check (wellFormed). Why, or null when it fits.
function grantOverLimit(g) {
  const cap = Math.min(policy.grantMaxUsd, policy.hardCapUsd);
  const total = Number(g.maxUsdTotal), perTx = g.maxUsdPerTx == null ? null : Number(g.maxUsdPerTx);
  if (!(total <= cap + 1e-9)) return `its $${g.maxUsdTotal} total is above today's grant cap of $${cap} (LEEWAY_GRANT_MAX_USD, hard cap)`;
  if (perTx != null && !(perTx <= policy.hardCapUsd + 1e-9)) return `its $${g.maxUsdPerTx} per-transaction cap is above today's hard cap of $${policy.hardCapUsd}`;
  const span = Date.parse(g.expiresAt) - Date.parse(g.createdAt);
  if (!(span <= policy.grantMaxHours * HOUR_MS + 1000)) return `its window is longer than today's LEEWAY_GRANT_MAX_HOURS (${policy.grantMaxHours}h)`;
  return null;
}
function grantView(g, c, now, claims = readClaims()) {
  const t = new Date(now).getTime();
  const spentUsd = round(c.byGrant.get(g.id) ?? 0);
  const remainingUsd = Math.max(0, round(g.maxUsdTotal - spentUsd - claims.filter((x) => x.grant === g.id).reduce((a, x) => a + x.usd, 0)));
  const scope = scopeOf(g.counterparty);
  // !(t < expiry): an unparseable or missing expiry counts as expired, never as forever
  if (c.grantsRevoked.has(g.id)) grantsRevokedSeen.add(g.id);
  const over = grantOverLimit(g);
  const status = g.revokedAt || grantsRevokedSeen.has(g.id) ? 'revoked' : !(t < Date.parse(g.expiresAt)) ? 'expired' : unsigned(g, c) ? 'unsigned' : over ? 'over_limit' : scope.kind === 'unscoped_swap' ? 'unscoped' : remainingUsd <= 0 ? 'used_up' : 'active';
  const { proof, quorum, ...rest } = g;
  // signed, but above what a key on probation can authorize: said so, not "unsigned" (hands-on review of the release head, P3-2)
  const notCounted = status === 'unsigned' ? probationWhy(grantPayload(g), proof, () => teamQuorum(c, 'grant', g.id, grantPayload(g), g.expiresAt, g.quorum, grantCtx(g)).met) : null;
  // unsigned with no owner key loaded: say why it counts for nothing and what to do (an upgrade from 1.0.x, a key made later)
  const why = notCounted ?? (status === 'over_limit' ? over : status === 'unsigned' && !teamEnabled() ? unsignedNoKeyWhy(proof) : null);
  return { ...rest, maxUsdPerTx: g.maxUsdPerTx ?? null, scope, spentUsd, remainingUsd, status, ...(why && { why }), ...(notCounted && { notCounted: 'probation' }), ...(proof && { signed_via: proof.via }), ...(Array.isArray(quorum) && { approved_by: quorum.map((v) => v?.approver).filter(Boolean) }) };
}
function matchGrant(c, key, valueUsd, now, agentId = null, also = null) {
  if (!key || UNSCOPED.has(key)) return null; // a swap evaluated without its scope is never covered by a grant
  // a ledger that went backwards no longer holds what was spent under a grant: no grant covers anything
  if (rewoundHere || ledgerRewind().rewound) return null;
  const claims = readClaims();
  return readGrants().map((g) => grantView(g, c, now, claims))
    .filter((g) => g.status === 'active' && g.counterparty === key && sameAgent(g, agentId) && g.remainingUsd >= valueUsd && (g.maxUsdPerTx == null || valueUsd <= g.maxUsdPerTx) && (!also || also(g)))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))[0] ?? null;
}

// The time a decision taken under the ledger lock is made at (1.5.3: two processes sharing one ledger). stateAt,
// policyHistory and recentSafeProposals count only what is stamped at or before the decision time, and a hold another
// process opened while this one waited for the lock is stamped with that process's time, later than a `now` read before
// the wait: deciding at that `now` missed it, so both could pass the same limit. The decision time therefore moves on by
// the wait (`entered`: the clock when the caller asked, before the lock), and a `now` near the clock (what every caller
// passes outside tests) is never earlier than the clock read once the lock is held. A `now` far from the clock (a test
// replaying another day) keeps its place, moved on by the wait only. What is written keeps the `now` it was asked with
// (a hold's stamp, a ledger entry's time): an earlier stamp is only counted sooner by the decisions after it, and an open
// hold stamped on an earlier UTC day still counts in today's totals (pendingOf: review r2, F1).
const NEAR_CLOCK_MS = 30_000;
function lockedNow(now, entered) {
  const n = new Date(now ?? NaN).getTime(), clock = Date.now();
  if (!Number.isFinite(n)) return clock;
  const t = n + Math.max(0, clock - entered);
  return Math.abs(entered - n) <= NEAR_CLOCK_MS ? Math.max(t, clock) : t;
}

/**
 * Re-checks a grant right before signing and reserves `valueUsd` of its room. The check and the reservation
 * happen under the cross-process ledger lock, against the ledger and every process's open claims.
 * @returns {string|false} a claim id to pass to record() (or releaseClaim()), or false if the grant no longer covers it
 */
export function claimGrant(id, valueUsd, now = Date.now(), agentId = null) {
  const entered = Date.now();
  const g = readGrants().find((x) => x.id === id);
  if (!g || !(valueUsd > 0) || !sameAgent(g, agentId)) return false; // another agent's grant is never claimed
  if (!(Date.now() < Date.parse(g.expiresAt))) return false; // the real clock, whatever `now` says
  return withLock(() => {
    if (!sync().lines) importLegacy();
    if (!(Date.now() < Date.parse(g.expiresAt))) return false; // again once the lock is held: it may have ended meanwhile
    const e0 = claimsReadErrors;
    if (claimsProblem()) return false; // never reserved over a reservations file that cannot be read
    const claims = readClaims();
    if (claimsReadErrors !== e0) return false; // a read failed in between: not reserved on what it gave
    const v = grantView(g, sync(), lockedNow(now, entered), claims);
    if (v.status !== 'active' || v.remainingUsd < valueUsd || (v.maxUsdPerTx != null && valueUsd > v.maxUsdPerTx)) return false;
    const claim = { id: 'C' + randomBytes(6).toString('hex'), grant: id, ...(agentId != null && { agent: String(agentId) }), usd: Number(valueUsd), who: g.counterparty, at: Date.now(), pid: process.pid, until: Date.now() + CLAIM_MS };
    writeClaims([...claims, claim]);
    return claim.id;
  });
}

/**
 * Re-evaluates a spend the policy allowed and reserves it, right before signing, under the cross-process
 * ledger lock. The reservation counts against the daily budget, counterparty budgets, velocity limits and
 * (if a grant covers it) the grant's room until record() or releaseClaim() drops it, so parallel requests
 * in this or any other process cannot all pass against the same remaining budget.
 * `prior` is the evaluation the caller acted on: a grant is used only if `prior` was covered by one.
 * @returns {{claim?: string, grant?: string, policy: object}} `claim` when it is still allowed, otherwise the new evaluation
 */
export function reserveSpend(prior, valueUsd, now = Date.now(), opts = {}) {
  try { return reserveLocked(prior, valueUsd, now, opts, Date.now()); } catch (e) {
    if (e?.code !== 'ELOCKBUSY') throw e;
    // the ledger lock could not be taken: refused, never reserved without it (fail closed)
    return { policy: { ...(prior && typeof prior === 'object' ? prior : {}), grant: undefined, session: undefined, mandate: undefined, decision: 'deny', reasons: [...(Array.isArray(prior?.reasons) ? prior.reasons : []), `${e.message}: the spend was refused rather than reserved without the lock; retry`] } };
  }
}
function reserveLocked(prior, valueUsd, now, { reservation = null } = {}, entered = Date.now()) {
  return withLock(() => {
    const e0 = claimsReadErrors;
    if (!sync().lines) importLegacy();
    if (reservation) sweepExpiredReservations();
    // decided at the time the lock was taken (lockedNow): holds other processes opened while this one waited count; what
    // is written (the claim's or the reservation's stamp) keeps `now`. A reservation decided in a later quarter hour than its
    // stamp (a lock wait across one), or later than its stamp with a rolling budget in force, also records that time
    // (`decidedAt`), so a lapse books it in the day, week, month or rolling window whose decision counted it, whatever time
    // zone a budget uses (hands-on review of 1.8.0, P3-1; review 180b, P3-E; review 180c, P3-4)
    const t = lockedNow(now, entered);
    // multi-agent mode: re-evaluated for the same agent (its own budget, velocity and grants), never without one
    // the parties of the original decision (x402 pay-to, token recipients), for the policy file's party budgets; screening
    // stays as it was here (screen: the counterparty only: the original decision screened the parties it had to)
    const args = { valueUsd, merchant: prior?.counterparty || '', grants: Boolean(prior?.grant), grantScope: prior?.grantScope || '', agent: prior?.agent ?? null, parties: prior?.action?.parties ?? prior?.policy_file?.parties ?? [], ...(Array.isArray(prior?.bound) && { bind: prior.bound }), screen: [], ...(Array.isArray(prior?.recipients) && { recipients: prior.recipients, recipientStatus: true, called: prior.called ?? [], recipientsIncomplete: prior.recipientsIncomplete === true }), now: t };
    // a session is used only if `prior` was covered by one, and only while the ledger's chain holds and it did
    // not go backwards (checked incrementally in evaluate, see sessionLedgerOk): editing or deleting session
    // spends or a session_ended entry stops every session instead of freeing budget
    // an x402 spend is re-evaluated as one (its canonical host decides whether a grant may cover it)
    const p0 = evaluate({ ...args, x402: Boolean(prior?.x402), x402Host: prior?.x402Host || '', x402Via: prior?.x402Via || '', sessions: Boolean(prior?.session), action: prior?.action, ledgerLocked: true });
    // reduce-only (1.15): an exit the check after the simulation passed (reduceonly.js) is re-evaluated as any spend while
    // the stop in force is still reduce-only (its budgets, velocity and grants below, as for any allowed spend); a full stop
    // written since refuses it here
    const p = prior?.reduceExit && p0.decision === 'deny' && p0.stopped?.mode === REDUCE_MODE && p0[PRE_STOP] ? p0[PRE_STOP] : p0;
    if (p.decision !== 'allow') return { policy: p };
    // a reservations file that cannot be read: never reserved over it, a $0 action included (claimsProblem)
    const cp = claimsProblem();
    if (cp) return { policy: { ...p, grant: undefined, session: undefined, decision: 'deny', reasons: [cp] } };
    // an authorized maximum (x402 upto, an MPP charge): reserved in the ledger itself, in this same lock
    if (reservation) {
      // a Solana counterparty keeps its case (the decision compares the lower-case form; review 180b, P3-F)
      const r = appendReservation({ ...reservation, usd: Number(valueUsd) || 0, counterparty: p.counterparty, counterpartyExact: prior?.counterpartyExact ?? null, grant: p.grant, session: p.session, agentId: p.agent ?? null, action: p.action, now, decidedAt: t });
      return { claim: r.reservation, reservation: r, ...(p.grant && { grant: p.grant }), ...(p.session && { session: p.session }), policy: p };
    }
    const claims = readClaims();
    // a read of the reservations file failed while this was decided: the decision or the list below may lack the holds in flight
    if (claimsReadErrors !== e0) return { policy: { ...p, grant: undefined, session: undefined, decision: 'deny', reasons: [`the reservations file (${claimsFile}) could not be read for a moment: the spend was refused rather than reserved without the reservations in flight; retry`] } };
    // trading limits (1.14): the day's loss room, with every trade in flight
    const room = tradeRoom(prior, claims, t);
    if (room) return { policy: { ...p, grant: undefined, session: undefined, decision: 'deny', reasons: [room] } };
    const claim = { id: 'C' + randomBytes(6).toString('hex'), ...(p.grant && { grant: p.grant }), ...(p.session && { session: p.session }), ...(p.agent && { agent: p.agent }), usd: Number(valueUsd), who: p.counterparty, ...(p.action && { action: p.action }), ...tradeClaimTag(prior), at: new Date(now).getTime(), pid: process.pid, until: Date.now() + CLAIM_MS };
    writeClaims([...claims, claim]);
    return { claim: claim.id, ...(p.grant && { grant: p.grant }), ...(p.session && { session: p.session }), policy: p };
  });
}

/**
 * The same spend at a new value, right before it is sent (a swap whose route was rebuilt after the gate, Round 1 report
 * 30): its own reservation `claim` is replaced by a new one at `valueUsd`, re-evaluated as reserveSpend does (daily,
 * per-transaction and counterparty limits, velocity, a covering grant's room) with every other in flight, in one step under
 * the ledger lock. When it no longer passes, the old reservation is dropped as well and nothing is reserved: the caller
 * sends nothing. A sent reservation is never replaced.
 * @returns {{claim?: string, grant?: string, policy: object}} as reserveSpend
 */
export function reserveAgain(claim, prior, valueUsd, now = Date.now()) {
  const entered = Date.now();
  try {
    return withLock(() => {
      if (claim && claimsDoc().claims.some((x) => x.id === claim && x.sent)) return { policy: { ...(prior ?? {}), decision: 'deny', reasons: ['the reservation was already sent'] } };
      if (claim) dropClaim((x) => x.id === claim);
      return reserveLocked(prior, valueUsd, now, {}, entered);
    });
  } catch (e) {
    if (e?.code !== 'ELOCKBUSY' && e?.code !== 'ELEEWAYCLAIMS') throw e;
    return { policy: { ...(prior && typeof prior === 'object' ? prior : {}), grant: undefined, session: undefined, mandate: undefined, decision: 'deny', reasons: [`${e.message}: the spend was refused rather than reserved again without the lock; retry`] } };
  }
}

/** Releases the claim of a spend that did not happen (failed payment or swap). True if it was still open. */
export function releaseClaim(claim) {
  if (!claim) return false;
  // a sent reservation is never released: its authorization left the process (markSent); record() or convertSent ends it
  // (a ledger reservation marked sent: releaseReservation refuses it)
  if (isReservationId(claim)) return releaseReservation(claim, 'failed');
  return withLock(() => dropClaim((x) => x.id === claim && !x.sent));
}

/*
 * Sent reservations (Round 1, reports 13, 14, 37). Once a signed payment authorization has left the process (x402, MPP),
 * the merchant can settle it until it expires, whatever it answers, so its reservation must not lapse before the spend
 * is in the ledger. markSent() is called right before the send, under the ledger lock: the reservation (or a new one,
 * for a spend an owner approval covers) becomes a sent one that never lapses, carrying the spend as record() would
 * write it, with a memo saying the paying process did not record the outcome. It counts like any open reservation
 * (daily total, velocity, counterparty budgets, grant, session and mandate room). record() drops it as it drops any
 * reservation. When it cannot be written, nothing is sent (the caller fails closed).
 * A sent reservation still open SENT_RECORD_MS after its send (the paying process died, hung or its record() failed:
 * at once when this process saw record() fail) is converted into that ledger spend by the next holder of the ledger
 * lock (convertSent, at its send time, with the journal's trust rules: an owner approval it names counts only when the
 * ledger shows it used, journalTrusted). Its id is then kept in the claims file for CONVERTED_KEEP_MS, so a late
 * record() of the same spend (a machine that slept through the request) is not written a second time.
 * The claims file is not hashed (as the journal, docs/THREAT_MODEL.md L3): a sent reservation written into it can only
 * add a spend, never an owner approval.
 * 1.9.0: an authorized maximum held in the ledger itself (x402 upto, an MPP charge: a reservation R…) is not moved into the
 * claims file. markSent() marks it sent instead (`sentReservations` in the claims file: its id and send time). A marked
 * reservation keeps counting past its `until` and, like an x402-gateway hold (BOOKED_ON_LAPSE), is recorded as the spend
 * it stood for once it lapses with no recorded outcome (bookLapsedHolds), never released; record() settles it as before
 * and ends the mark. A mark only ever adds a spend (what the reservation_opened entry already holds), never an approval.
 */
const SENT_RECORD_MS = CLAIM_MS;
const SENT_FIELDS = new Set(['at', 'valueUsd', 'counterparty', 'counterpartyExact', 'memo', 'grant', 'session', 'mandate', 'allowanceUsd', 'funding', 'action', 'rules', 'meta', 'agentId', 'approvedBy', 'approval', 'sim', 'envDigest', 'screened', 'confirmed']);
const CONVERTED_KEEP_MS = 7 * 24 * HOUR_MS;
const sentHere = new Map(); // claim id -> 'inflight' (markSent) | 'unrecorded' (its record() failed), this process
const undropped = new Set(); // sent reservations whose spend this process recorded but could not drop
let converting = false;
/**
 * The executor, right before a signed payment authorization leaves the process: `args` as for record() (with the
 * reservation in `claim`, or none), `memo` the one the ledger keeps if the outcome is never recorded.
 * @returns {string} the sent reservation's id, to pass to record() as `claim`. Throws when it cannot be written: then
 *   nothing may be sent.
 */
export function markSent(args) {
  const spec = spendSpec(args);
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const now = Date.now();
    const doc = claimsDoc(); // throws on a file that cannot be read: nothing is sent
    if (isReservationId(spec.claim)) {
      // an authorized maximum held in the ledger: marked sent (see above); a reservation that is no longer open (settled,
      // released, or past its `until`, when it could be released as expired) is never sent under
      const r = sync().reservations.get(spec.claim);
      if (!r || r.closed || !holdLive(r, now)) throw new Error(`reservation ${spec.claim} is no longer open (it lapsed or was closed before the payment left): nothing was sent`);
      writeClaims(doc.claims, doc.converted, [...doc.sentReservations.filter((x) => x.id !== spec.claim), { id: spec.claim, sentAt: now, memo: memoText(spec.memo) }]);
      return spec.claim;
    }
    const claims = doc.claims.filter((x) => holdLive(x, now, Boolean(x.sent)));
    const i = spec.claim ? claims.findIndex((x) => x.id === spec.claim) : -1;
    const id = i >= 0 ? claims[i].id : 'C' + randomBytes(6).toString('hex');
    const base = i >= 0 ? claims[i] : { id, ...(spec.grant && { grant: String(spec.grant) }), ...(spec.session && { session: String(spec.session) }), ...(spec.mandate && { mandate: String(spec.mandate) }), ...(spec.agentId != null && { agent: String(spec.agentId) }), usd: spec.valueUsd, who: cpText(spec.counterparty), ...(spec.action && { action: spec.action }), at: now, pid: process.pid };
    const sent = { ...boundJournalSpec({ ...spec, claim: id }), sentAt: now };
    writeClaims([...claims.filter((_, j) => j !== i), { ...base, sent, until: Number.MAX_SAFE_INTEGER }]);
    sentHere.set(id, 'inflight');
    return id;
  });
}
// The ledger answer for a reservation already converted into its spend, or null
function convertedClaim(id) {
  let c;
  try { c = claimsDoc().converted.find((x) => x.id === id); } catch (e) { if (e?.code === 'ELEEWAYCLAIMS') return null; throw e; } // the spend is written; the file is the owner's to check
  return c ? { converted: true, claim: id, ...(Number.isSafeInteger(c.seq) && { seq: c.seq }) } : null;
}
// Under the ledger lock (withLock): sent reservations due (see above) into the ledger. Never throws: what cannot be
// converted now stays a sent reservation (it keeps counting) for the next lock holder.
function convertSent() {
  if (converting || !fs.existsSync(claimsFile)) return;
  converting = true;
  try {
    const now = Date.now();
    const due = (claims) => claims.filter((x) => x.sent && typeof x.sent === 'object' && x.until > now && (sentHere.get(x.id) === 'unrecorded' || undropped.has(x.id) || !(now - Number(x.sent.sentAt) < SENT_RECORD_MS)));
    if (!due(claimsDoc().claims).length) return;
    if (!sync().lines) importLegacy();
    const covered = new Set(journalClaims().map((j) => j.covers).filter(Boolean)); // its spend is in the journal: the drain lands it
    for (const x of due(claimsDoc().claims)) {
      if (covered.has(x.id)) continue;
      lockHeartbeat();
      let entry = null;
      if (!undropped.has(x.id)) {
        // only the fields record() writes for a spend (spendSpec): nothing else in the file (a `journaled` id, a Safe
        // settlement) reaches the ledger through a sent reservation
        const s = Object.fromEntries(Object.entries(x.sent).filter(([k]) => SENT_FIELDS.has(k)));
        // a sent spec that cannot be read is still a spend: the reservation's own amount, time and counterparty
        const valid = Number.isFinite(s.valueUsd) && s.valueUsd >= 0 && Number.isFinite(Date.parse(s.at));
        const fields = valid ? s : { at: new Date(Number.isFinite(x.at) ? x.at : now).toISOString(), valueUsd: Number(x.usd) || 0, counterparty: x.who || '', memo: 'payment authorization sent; its outcome was not recorded (recorded from its reservation)', ...(x.grant && { grant: x.grant }), ...(x.session && { session: x.session }), ...(x.mandate && { mandate: x.mandate }), ...(x.mandate && Number(x.allowanceUsd) > 0 && { allowanceUsd: Number(x.allowanceUsd) }), ...(x.agent != null && { agentId: x.agent }) };
        // written late: `bookedAt` (when it was written) next to its own time, as recordLocked does (breaker.js, R1 A-7)
        const bookedAt = now - Date.parse(fields.at) > 1000 ? new Date(now).toISOString() : null;
        entry = append({ ...journalTrusted(fields), memo: memoText(`${fields.memo ?? ''} [recorded from its reservation ${x.id}]`), ...(bookedAt && { bookedAt }) });
      }
      undropped.delete(x.id);
      sentHere.delete(x.id);
      const d = claimsDoc();
      try { writeClaims(d.claims.filter((y) => y.id !== x.id), [...d.converted, { id: x.id, ...(entry?.seq != null && { seq: entry.seq }), until: now + CONVERTED_KEEP_MS }]); } catch { undropped.add(x.id); }
    }
  } catch { /* the next lock holder tries again */ } finally { converting = false; }
}

/* ---------------- authorized-maximum reservations (docs/design/authorized-max-budget.md) ---------------- */
// With x402 "upto" (the client authorizes a maximum, the merchant settles at most that) and an MPP charge, what can leave
// the wallet once the authorization is signed is the authorized maximum, not the price that will settle. A reservation
// holds that maximum against the limits in the hash-chained ledger itself:
//   reservation_opened    { reservation, usd (the maximum), until, protocol, counterparty, grant / session / mandate, agentId,
//                           approval (since 1.7.0: the owner approval the spend was let through with, when there was one) }
//   a spend entry         { reservation, reservationFinal, valueUsd (what settled) }: one final settlement, or several
//                         partial ones (cumulative vouchers, settleVoucher) and a release
//   reservation_released  { reservation, usd (what was released), reason: failed | expired | closed }
// An open reservation counts its maximum minus what settled (readClaims), in every process sharing the ledger and after
// a restart, since it is read back from the ledger; it is opened, settled and released under the ledger lock only, so two
// agents (or processes) cannot both pass a cap with the same remaining budget. After `until` it stops counting (and the
// next reservation write records it as released, reason expired), except an x402-gateway one: it keeps counting and is
// recorded as a spend (BOOKED_ON_LAPSE below).

// Appends a reservation_opened entry. Callers hold the ledger lock.
// rail and payee of the portable mandate claim a reservation replaced (openReservation), read by record() for the
// mandate_used entry that settles it. In memory: the reservation is opened and settled by the same process
const reservationTags = new Map();
const QUARTER_HOUR_MS = 900_000;
// whether the policy file in force has a rolling weekly or monthly budget (the 7 or 30 x 24 hours before each decision):
// one with no boundary to align to (review 180c, P3-4)
const rollingBudgetInForce = () => Boolean(policyFile.doc?.rules?.some((r) => r?.budget && typeof r.budget === 'object' && r.budget.window === 'rolling'));
function appendReservation({ usd, counterparty = '', counterpartyExact = null, grant, session, mandate, agentId = null, action, protocol = '', ttlMs = RESERVATION_TTL_MS, meta = null, approval = null, now = Date.now(), decidedAt = null }) {
  const id = 'R' + randomBytes(8).toString('hex');
  const t = new Date(now).getTime();
  // the decision time (reserveLocked: after the wait for the ledger lock), kept as `decidedAt` (the time a lapse books it
  // at) when it can fall in another budget window than the stamp:
  // - calendar budgets (the UTC day, and a policy-file day, week or month in any `tz`): their boundaries lie at a zone's
  //   midnight, and every zone's offset is a whole number of quarter hours, so no calendar boundary lies between two
  //   times in the same quarter hour; kept when the decision is in a later quarter hour (hands-on review 180b, P3-E);
  // - a rolling policy-file budget (weekly_usd or monthly_usd with window "rolling") has no boundary to align to: kept
  //   whenever the decision is later than the stamp, so a lapsed hold leaves the 7 or 30 days the lock wait late, never
  //   early (review 180c, P3-4).
  // Otherwise the hold is booked at its stamp, as before. The built-in 60-minute counts date every claim and hold at its
  // stamp while it is open too (every claim is), so a hold can leave them up to one lock wait (LOCK.waitMs) early
  const dt = decidedAt == null ? NaN : new Date(decidedAt).getTime();
  const later = Number.isFinite(dt) && Number.isFinite(t) && dt > t;
  const decided = later && (Math.floor(dt / QUARTER_HOUR_MS) !== Math.floor(t / QUARTER_HOUR_MS) || rollingBudgetInForce()) ? new Date(dt).toISOString() : null;
  // never shorter than the configured TTL, never longer than a day
  const until = new Date(t + Math.min(86_400_000, Math.max(RESERVATION_TTL_MS, Number(ttlMs) || 0))).toISOString();
  const act = normAction(action);
  const proto = /^[a-z0-9-]{1,24}$/.test(String(protocol)) ? String(protocol) : 'other';
  if ([grant, session, mandate].filter(Boolean).length > 1) throw new Error('a reservation is charged to one grant, session or mandate, not several');
  // the owner approval the held spend was let through with (gate: used just before), so a hold booked on lapse keeps it
  const appr = typeof approval === 'string' && LEDGER_APPROVAL_ID_RE.test(approval) ? approval.toUpperCase() : null;
  appendEntry({ kind: 'reservation_opened', at: new Date(t).toISOString(), ...(decided && { decidedAt: decided }), reservation: id, usd: Number(usd) || 0, until, protocol: proto, counterparty: cpText(counterparty), ...((v) => v && { counterpartyExact: v })(cpExact(counterpartyExact, counterparty) ?? cpExact(counterparty)), ...(appr && { approval: appr }), ...(grant && { grant: String(grant) }), ...(session && { session: String(session) }), ...(mandate && { mandate: String(mandate) }), ...(Object.keys(act).length && { action: act }), ...cleanMeta(meta), ...agentTag(agentId) });
  return { reservation: id, usd: Number(usd) || 0, until };
}

// Reservations whose lapse is a spend, never a release (x402-gateway: a Circle Gateway authorization, circle.js). What is
// signed under one stays valid for days, longer than a reservation lives (24 hours at most), and execute.js records the
// spend before the authorization leaves the process. So one that reaches its `until` with neither a settlement nor a
// release means the process stopped between the decision and that record: nothing in the ledger shows the authorization
// was not signed (a remote signer such as Circle may hold it), so it keeps counting (reservationClaims) until the next
// ledger write, the server's start, a ledger export or a budget read records it as spent (bookLapsedHolds; before 1.7.0
// shipped, only the next reservation write did: hands-on re-review 1.7.0, R170-1). A stop before anything was signed is
// counted too: the ledger cannot tell. So is a hold whose release could not be written (the ledger could not be
// written when the payment was refused, and this process stopped before a later write could release it: R170-2).
const BOOKED_ON_LAPSE = new Set(['x402-gateway']);
// The ledger reservations marked sent (markSent, 1.9.0): a Map of id -> mark ({id, sentAt, memo}), or null when the
// reservations file cannot be read.
function sentReservationIds() {
  try { return new Map(claimsDoc().sentReservations.map((x) => [x.id, x])); } catch (e) { if (e?.code === 'ELEEWAYCLAIMS') return null; throw e; }
}
// Whether open reservation `r` is due to be booked as spent now: past its `until` with a lapse that is a spend, or marked
// sent SENT_RECORD_MS ago with no recorded outcome (the paying process died, hung or could not record it), as a sent
// reservation in the claims file is (convertSent). A late record() of it is then not written a second time (converted).
const lapsedSpendDue = (r, sent, now) => (!(r.until > now) && lapseIsSpend(r, sent)) || (sent?.has(r.id) === true && !(now - Number(sent.get(r.id).sentAt) < SENT_RECORD_MS));
// Whether lapsed reservation `r` is a spend (booked) rather than a release: its protocol (BOOKED_ON_LAPSE), or a mark that
// its authorization was sent. `sent` null (marks unknown): `unknownIs` decides (true where it only keeps it counting)
const lapseIsSpend = (r, sent, unknownIs = false) => BOOKED_ON_LAPSE.has(r.protocol) || (sent === null ? unknownIs : sent.has(r.id));
// Ends the sent mark of reservation `id` (its spend is in the ledger). Callers hold the ledger lock; never over a
// reservations file that cannot be read (a mark left behind only matters while its reservation is open)
function dropSentReservation(id) {
  let d;
  try { d = claimsDoc(); } catch (e) { if (e?.code === 'ELEEWAYCLAIMS') return; throw e; }
  if (d.sentReservations.some((x) => x.id === id)) writeClaims(d.claims, d.converted, d.sentReservations.filter((x) => x.id !== id));
}
// Under the ledger lock: the spend that settles lapsed reservation `r`, at the time it was decided (the day and the budgets
// it was held against: the time it was opened, or `decidedAt` when the decision came after a lock wait that crossed a quarter
// hour, or with a rolling budget in force (appendReservation); hands-on
// review of 1.8.0, P3-1, and 180b, P3-E), charged to its grant, session or mandate and agent like the spend it
// stood for.
// An owner-approved hold keeps its approval (`approval`, `approvedBy: approval:<id>`) when the ledger proves it
// (holdApproval); otherwise the spend is charged as the hold was (its grant, session or mandate, or `policy`).
// `mark`: the reservation was marked sent (markSent): its memo is the one the paying process gave for an unrecorded outcome
function bookLapsedReservation(r, mark = null) {
  const left = round(Math.max(0, r.usd - r.settledUsd));
  const appr = holdApproval(r, left);
  const memo = mark ? `${typeof mark.memo === 'string' && mark.memo ? mark.memo : 'payment authorization sent; its outcome was not recorded'} [recorded from its reservation ${r.id}]` : `${r.protocol} reservation ${r.id} lapsed with no recorded outcome: recorded as spent (an authorization signed under it may still be settled)`;
  // an x402 POST hold (1.10 preview) keeps its method and body digest on the spend it becomes, as the paying process would have
  const spec = spendSpec({ valueUsd: left, counterparty: r.counterparty, memo, grant: r.grant, session: r.session, mandate: r.mandate, claim: r.id, agent: r.agentId ?? null, policy: r.action ? { action: r.action } : null, ...(r.postDigest && { meta: { tool: 'x402', httpMethod: 'POST', bodyDigest: r.postDigest, ...(r.postBytes != null && { bodyBytes: r.postBytes }) } }), ...(appr && { approval: appr, approvedBy: `approval:${appr}` }), now: Math.max(r.at, r.decidedAt ?? r.at) });
  if (r.counterpartyExact) spec.counterpartyExact = r.counterpartyExact; // checked again against the counterparty (append)
  return recordLocked(spec, null, true);
}
// The owner approval a lapsed hold was opened under, when the ledger proves it (hands-on re-review 1.7.0, R170-3): the
// hold's reservation_opened entry names it, the approval's approval_used entry is in the ledger at most
// APPROVAL_CLOCK_SKEW_MS after the hold was opened and by the same agent (an approval used in single-agent mode binds no
// agent), no spend carries it yet, its first approval_decided entry approved the hold's counterparty before the hold was
// opened past its use-by time, and the hold is at most the amount its approval_requested entry asked for (as
// approvalUsedBy). Otherwise null: the spend is booked without it, as before.
function holdApproval(r, usd) {
  const id = r.approval;
  if (!id) return null;
  const c = sync();
  const use = c.consumed.get(id);
  if (!use || use.agentInvalid || c.approvalSpent.has(id)) return null;
  if (use.agentId != null && use.agentId !== (r.agentId != null ? String(r.agentId) : null)) return null;
  if (!(Number.isFinite(use.at) && use.at <= r.at + APPROVAL_CLOCK_SKEW_MS)) return null;
  const dec = c.decidedFirst.get(id);
  const useBy = Date.parse(dec?.useBy ?? '');
  if (!dec || dec.decision !== 'approve' || !Number.isFinite(useBy) || use.at > useBy + APPROVAL_CLOCK_SKEW_MS || r.at > useBy + APPROVAL_SPEND_GRACE_MS) return null;
  if ((dec.counterparty ?? '') !== cpText(r.counterparty)) return null;
  const asked = c.requested.get(id);
  return Number.isFinite(asked) && Number.isFinite(usd) && usd <= asked * (1 + APPROVAL_USD_DRIFT) + 0.01 ? id : null;
}
// Under the ledger lock: every open hold past its `until` whose lapse is a spend (BOOKED_ON_LAPSE) is recorded as that
// spend, unless a journalled final settlement of it lands with the next drain instead (the lock was busy when it was
// recorded). Returns how many were booked.
function bookLapsedHolds(now = Date.now()) {
  const c = sync();
  if (!c.openRes.size) return 0;
  let journalled = null, n = 0, sent;
  for (const id of [...c.openRes]) {
    const r = c.reservations.get(id);
    if (!r || r.closed) continue;
    sent ??= sentReservationIds();
    if (!lapsedSpendDue(r, sent, now)) continue;
    journalled ??= new Set(journalClaims().filter((x) => x.covers && x.final).map((x) => x.covers));
    if (journalled.has(id)) continue;
    const mark = sent?.get(id) ?? null;
    const entry = bookLapsedReservation(r, mark);
    n++;
    // a marked one is kept as converted for CONVERTED_KEEP_MS, so a late record() of it is not written a second time
    if (mark) { try { const d = claimsDoc(); writeClaims(d.claims, [...d.converted.filter((x) => x.id !== id), { id, ...(entry?.seq != null && { seq: entry.seq }), until: Date.now() + CONVERTED_KEEP_MS }], d.sentReservations.filter((x) => x.id !== id)); } catch { /* the mark ended with the spend (recordLocked) */ } }
  }
  return n;
}
// The same on every ledger write (withLock), after the journal drain, while the chain verifies (a broken chain refuses
// every spend anyway, and the owner's commands keep working). Never throws: a ledger that cannot be written now leaves
// the hold counting (reservationClaims) for the next write, and the caller's own write reports the error.
function bookLapsedHoldsQuiet() {
  try { applyPendingReleases(); const c = sync(); if (c.chainOk && c.openRes.size) bookLapsedHolds(); } catch { /* the next lock holder tries again */ }
}
// Releases this process decided but could not write (releaseReservation: the ledger could not be written, or its lock
// stayed busy), written by its next ledger write, before any lapsed hold is booked (hands-on re-review 1.7.0, R170-2):
// a Gateway payment refused because its spend could not be recorded before sending was never sent, so its hold is
// released, not booked as a spend, once the ledger can be written again. Only in memory: if the process stops first,
// the hold keeps counting and a Gateway one is recorded as spent once it lapses (documented in CIRCLE.md).
const pendingReleases = new Map(); // reservation id -> reason
function applyPendingReleases() {
  if (!pendingReleases.size) return;
  const c = sync(), sent = sentReservationIds();
  for (const [id, why] of [...pendingReleases]) {
    const r = c.reservations.get(id);
    if (r && !r.closed && !sent?.has(id)) appendEntry({ kind: 'reservation_released', at: new Date().toISOString(), reservation: id, usd: round(Math.max(0, r.usd - r.settledUsd)), reason: why, counterparty: r.counterparty, ...agentTag(r.agentId) });
    pendingReleases.delete(id);
  }
}
/**
 * Books every lapsed hold whose lapse is a spend (an x402-gateway reservation past its `until`) now, if there is one:
 * at server start and before a ledger export or a budget read, so the ledger, its exports and Verified show the spend the
 * limits already count. Takes the ledger lock only when there is such a hold; never throws (a busy lock leaves it for the
 * next write). Returns how many were booked.
 */
export function bookLapsedReservations(now = Date.now()) {
  try {
    const lapsed = () => { const c = sync(), sent = sentReservationIds(); return [...c.openRes].filter((id) => { const r = c.reservations.get(id); return r && !r.closed && lapsedSpendDue(r, sent, now); }).length; };
    const before = lapsed();
    if (!before && !pendingReleases.size) return 0;
    withLock(() => {});
    return Math.max(0, before - lapsed());
  } catch { return 0; }
}
/**
 * Records every open reservation past its `until` as released (reason expired), except a protocol in BOOKED_ON_LAPSE:
 * that one is recorded as a final spend of what it still holds, dated when it was decided (its `decidedAt` after a lock
 * wait, else when it was opened: bookLapsedReservation).
 * Callers hold the ledger lock.
 */
function sweepExpiredReservations(now = Date.now()) {
  bookLapsedHolds(now);
  const c = sync();
  let sent;
  for (const id of [...c.openRes]) {
    const r = c.reservations.get(id);
    if (!r || r.closed || r.until > now) continue;
    sent ??= sentReservationIds();
    if (lapseIsSpend(r, sent, true)) continue; // booked (bookLapsedHolds) or, marks unknown, kept until they can be read
    appendEntry({ kind: 'reservation_released', at: new Date(now).toISOString(), reservation: id, usd: round(Math.max(0, r.usd - r.settledUsd)), reason: 'expired', counterparty: r.counterparty, ...agentTag(r.agentId) });
  }
}

/**
 * Holds `usd` (an authorized maximum) in the ledger for a spend the gate already let through: an owner approval (no
 * claim), an intent mandate's claim, or a plain claim, which is moved into the reservation in the same lock (its grant,
 * session, mandate, agent and action carried over). Never re-evaluates: what decided the spend stands.
 * @returns {{reservation: string, usd: number, until: string}}
 */
export function openReservation({ claim = null, usd, counterparty = '', counterpartyExact = null, grant, session, mandate, agentId = null, action, protocol, ttlMs, meta, approval = null, now = Date.now() }) {
  if (isReservationId(claim)) { const r = sync().reservations.get(claim); return { reservation: claim, usd: r?.usd ?? Number(usd) ?? 0, until: r ? new Date(r.until).toISOString() : null }; }
  return withLock(() => {
    if (!sync().lines) importLegacy();
    sweepExpiredReservations();
    let base = null;
    if (claim) {
      const kept = fileClaims();
      const i = kept.findIndex((x) => x.id === claim);
      if (i >= 0) { base = kept[i]; kept.splice(i, 1); writeClaims(kept); }
    }
    const r = appendReservation({ usd: Math.max(Number(usd) || 0, base?.usd ?? 0), counterparty: base?.who ?? counterparty, counterpartyExact, grant: base ? base.grant : grant, session: base ? base.session : session, mandate: base ? base.mandate : mandate, agentId: base?.agent ?? agentId, action: base?.action ?? action, protocol, ttlMs, meta, approval, now });
    if (base?.tag && typeof base.tag === 'object') reservationTags.set(r.reservation, base.tag);
    return r;
  });
}

/**
 * Closes an open reservation without (more) settlement: what it still holds is released. `reason`: failed (nothing was
 * signed or sent), closed (a cumulative reservation is done), or released (explicit). True if it was open.
 */
export function releaseReservation(id, reason = 'released', now = Date.now()) {
  if (!isReservationId(id)) return false;
  reservationTags.delete(id);
  const why = ['failed', 'closed', 'released'].includes(reason) ? reason : 'released';
  try {
    return withLock(() => {
      pendingReleases.delete(id);
      const r = sync().reservations.get(id);
      if (!r || r.closed) return false;
      // marked sent (markSent): its authorization left the process, so it is never released; record() or a lapse ends it
      if (sentReservationIds()?.has(id)) return false;
      appendEntry({ kind: 'reservation_released', at: new Date(now).toISOString(), reservation: id, usd: round(Math.max(0, r.usd - r.settledUsd)), reason: why, counterparty: r.counterparty, ...agentTag(r.agentId) });
      return true;
    });
  } catch (e) {
    // not written (the ledger cannot be written, or its lock stayed busy): this process writes it with its next ledger
    // write (applyPendingReleases); the caller still sees the error
    pendingReleases.set(id, why);
    throw e;
  }
}

/**
 * A cumulative voucher under an open reservation (a payment channel or session drawn down by signed cumulative totals):
 * the new total is checked and its increase recorded as a spend, under the ledger lock, BEFORE the voucher is signed (a
 * signed voucher can be redeemed). Refused, nothing recorded: a total above the reserved maximum, a total below what
 * already settled (vouchers only grow), an expired, closed or unknown reservation.
 * @returns {{ok: true, entry: object, deltaUsd: number, settledUsd: number, leftUsd: number} | {ok: false, refused: string}}
 */
export function settleVoucher(id, cumulativeUsd, { memo = '', meta = null, approvedBy = null, now = Date.now() } = {}) {
  const total = Number(cumulativeUsd);
  if (!isReservationId(id)) return { ok: false, refused: 'not a reservation id' };
  if (!Number.isFinite(total) || total < 0) return { ok: false, refused: 'the voucher total must be a non-negative number of USD' };
  const pre = sync().reservations.get(id);
  if (!pre) return { ok: false, refused: `reservation ${id} is not in the ledger` };
  const spec = spendSpec({ valueUsd: 0, counterparty: pre.counterparty, memo, grant: pre.grant, session: pre.session, mandate: pre.mandate, claim: id, reservationFinal: false, meta, agent: pre.agentId, approvedBy, now });
  return withLock(() => {
    const r = sync().reservations.get(id);
    if (r.closed) return { ok: false, refused: `reservation ${id} is closed (${r.closed.reason}): no voucher is signed under it` };
    if (!holdLive(r, Date.now())) return { ok: false, refused: `reservation ${id} expired at ${new Date(r.until).toISOString()}: no voucher is signed under it` };
    const EPS = 1e-9;
    if (total > r.usd + EPS) return { ok: false, refused: `voucher total $${total} is above the reserved maximum $${r.usd}: refused, nothing signed` };
    if (total + EPS < r.settledUsd) return { ok: false, refused: `voucher total $${total} is below the $${round(r.settledUsd)} already settled: cumulative vouchers only grow; refused, nothing signed` };
    const delta = round(Math.max(0, total - r.settledUsd));
    const entry = recordLocked({ ...spec, valueUsd: delta });
    const after = sync().reservations.get(id);
    return { ok: true, entry, deltaUsd: delta, settledUsd: round(after.settledUsd), leftUsd: round(Math.max(0, after.usd - after.settledUsd)) };
  });
}

/**
 * What open reservations hold now ("at risk": authorized, not settled yet), for my_budget and the reports. `agent`:
 * undefined for all, else that agent's (null: entries without an agent). Read-only: an expired one is simply not listed.
 */
export function reservationsView({ agent = undefined, now = Date.now(), limit = 20 } = {}) {
  const t = new Date(now).getTime();
  const open = reservationClaims(readLog(), t).filter((x) => agent === undefined || sameAgent({ agentId: x.agent }, agent)).sort((a, b) => a.at - b.at);
  return {
    atRiskUsd: round(open.reduce((a, x) => a + x.usd, 0)),
    open: open.length,
    ttlSeconds: RESERVATION_TTL_MS / 1000,
    items: open.slice(0, limit).map((x) => ({ id: x.id, protocol: x.protocol, counterparty: x.who, maxUsd: x.maxUsd, settledUsd: x.settledUsd, atRiskUsd: x.usd, openedAt: new Date(x.at).toISOString(), until: new Date(x.until).toISOString(), ...(x.grant && { grant: x.grant }), ...(x.session && { session: x.session }), ...(x.mandate && { mandate: x.mandate }), ...(x.agent != null && { agent: x.agent }) })),
  };
}
/** One reservation as the ledger has it now (tests, the CLI): its maximum, what settled, and whether / why it closed. */
export function reservationState(id) {
  const r = readLog().reservations.get(String(id));
  return r ? { id: r.id, usd: r.usd, settledUsd: round(r.settledUsd), settlements: r.settlements, until: new Date(r.until).toISOString(), closed: r.closed, protocol: r.protocol, open: !r.closed && r.until > Date.now() } : null;
}

/**
 * Owner-only: create a grant. Never exposed as an MCP tool.
 * Limits: hours <= LEEWAY_GRANT_MAX_HOURS, maxUsdTotal <= LEEWAY_GRANT_MAX_USD (and the hard cap).
 */
export function createGrant({ counterparty, maxUsdTotal, maxUsdPerTx, hours, agent = null, createdVia = 'owner', signer = null, approvers = null, now = Date.now() }) {
  const t = new Date(now).getTime();
  const g = newGrantRecord({ counterparty, maxUsdTotal, maxUsdPerTx, hours, agent, createdVia }, t);
  const team = teamEnabled() ? teamCreate('grant', g.id, grantPayload(g), g.expiresAt, approvers, grantCtx(g)) : null;
  if (team) g.quorum = team.votes;
  else {
    const proof = proofFor(signer, grantPayload(g));
    if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: grants must be signed with it (run `leeway-mcp grant ...` in a terminal and enter the owner passphrase) or come from the Telegram owner chat');
    if (ownerProofRequired() && !proof) throw new Error(`grant refused: no owner key. ${noKeyHint}`);
    if (proof) g.proof = proof;
  }
  if (team) for (const v of team.votes) recordVote({ subject: 'grant', id: g.id, hash: team.ref.hash, useBy: team.ref.useBy, vote: v, agentId: g.agentId ?? null }, t);
  storeGrantRecord(g, t);
  return grantView(g, readLog(), now);
}
// The validated terms of a grant (every check createGrant makes, in its order) as a new record with a fresh id and window.
function newGrantRecord({ counterparty, maxUsdTotal, maxUsdPerTx, hours, agent = null, createdVia = 'owner' }, t) {
  const who = normCounterparty(counterparty);
  const total = Number(maxUsdTotal), perTx = maxUsdPerTx == null ? null : Number(maxUsdPerTx), h = Number(hours);
  const maxUsd = Math.min(policy.grantMaxUsd, policy.hardCapUsd);
  if (UNSCOPED.has(who)) throw new Error('swap grants are scoped to the sold token: use kyberswap:<chain>:<sellTokenAddress> (0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee for the native coin)');
  const swap = SWAP_SCOPE_RE.exec(who);
  if (swap && !CHAINS[swap[1]]) throw new Error(`unknown chain "${swap[1]}" in swap grant scope`);
  if (!swap && !COUNTERPARTY_RE.test(who)) throw new Error(`counterparty must be a merchant host, a 0x address or kyberswap:<chain>:<sellTokenAddress>, got "${counterparty}"`);
  if (deniedBy(who) || (swap && policy.denylist.includes('kyberswap'))) throw new Error(swap ? 'kyberswap is on the denylist' : deniedWhy(who, deniedBy(who)));
  // recipient screening: a grant for a listed address could never cover anything (the policy denies it): refused here
  const listed = screenReasons([who]);
  if (listed.length) throw new Error(`no grant: ${listed[0]}`);
  if (!(total > 0)) throw new Error('grant amount must be a positive USD value');
  if (total > maxUsd) throw new Error(`grant amount $${total} is above LEEWAY_GRANT_MAX_USD ($${maxUsd})`);
  if (perTx != null && !(perTx > 0 && perTx <= total)) throw new Error('per-transaction cap must be positive and at most the grant amount');
  if (!(h > 0)) throw new Error('grant duration must be a positive number of hours');
  if (h > policy.grantMaxHours) throw new Error(`grant duration ${h}h is above LEEWAY_GRANT_MAX_HOURS (${policy.grantMaxHours}h)`);
  const agentId = checkGrantAgent(agent);
  return { id: 'G' + randomBytes(8).toString('hex').toUpperCase(), counterparty: who, maxUsdTotal: round(total), ...(perTx != null && { maxUsdPerTx: round(perTx) }), expiresAt: new Date(t + h * HOUR_MS).toISOString(), createdAt: new Date(t).toISOString(), createdVia: String(createdVia), ...(agentId && { agentId }) };
}
function storeGrantRecord(g, t) {
  // recorded in the ledger first (kind grant_created, not a spend), like a session start: a ledger with live grants
  // always has entries and a head marker, so emptying it and removing the marker is seen as a rewind (ledgerRewind)
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(t).toISOString();
    appendEntry({ at, day: dayOf(at), kind: 'grant_created', grant: g.id, ...agentTag(g.agentId) });
  });
  withLock(() => writeGrants([...readGrants().filter((x) => t - Date.parse(x.expiresAt) < 7 * 24 * HOUR_MS), g]), grantsFile + '.lock');
}

/**
 * Owner-only: revoke a grant. Spends already recorded under it stay in the ledger. Like a team revocation
 * (revokeTeamGrantStored), grant_revoked goes to the hash-chained ledger first, then revokedAt to grants.json: removing
 * revokedAt from the file (or restoring an older copy) does not bring the grant back, with or without an owner key.
 */
export function revokeGrant(id, by = 'owner', now = Date.now()) {
  const key = String(id).trim().toUpperCase();
  const g0 = readGrants().find((x) => x.id === key);
  if (!g0) throw new Error(`no grant with id ${id}`);
  // already revoked: in the ledger. A grant revoked only in grants.json (by 1.5.3, or while the ledger could not be
  // written) gets its ledger entry now
  if (readLog().grantsRevoked.has(key)) throw new Error(`grant ${key} is already revoked`);
  // A ledger that cannot be written now (a system error such as EPERM / ENOSPC, or a busy lock) never keeps the grant
  // alive: spends still reach the pending-spend journal then (round 1, 37), so revokedAt is written to grants.json all the
  // same, and the answer says the ledger entry is missing (revoke again once the ledger can be written)
  let ledgerError = null;
  try {
    withLock(() => {
      if (!sync().lines) importLegacy();
      const at = new Date(now).toISOString();
      appendEntry({ at, day: dayOf(at), kind: 'grant_revoked', grant: key, by: String(by).replace(CTRL_RE, ' ').slice(0, 64), ...agentTag(g0.agentId) });
    });
  } catch (e) { if (!e?.code) throw e; ledgerError = e; }
  grantsRevokedSeen.add(key);
  const v = withLock(() => {
    const all = readGrants();
    const g = all.find((x) => x.id === key);
    if (g && !g.revokedAt) { Object.assign(g, { revokedAt: new Date(now).toISOString(), revokedBy: String(by) }); writeGrants(all); }
    return grantView(g ?? g0, readLog(), now);
  }, grantsFile + '.lock');
  return ledgerError ? { ...v, ledger_warning: `grant_revoked could not be written to the ledger (${ledgerError.code}): the grant is revoked in grants.json and stops covering spends now; run the revoke again once the ledger can be written, so that an older copy of grants.json cannot bring it back` } : v;
}

/**
 * How many grants and sessions would still count but are unsigned while no owner key is loaded (made before 1.3.0, or
 * by a CLI without an owner key): the start-up line counts them. 0 with an owner key, the opt-out or in team mode.
 */
export function unsignedWithoutKeyCount({ now = Date.now() } = {}) {
  if (ownerKeyConfigured() || !ownerProofRequired() || teamEnabled()) return 0;
  const c = readLog(), claims = readClaims();
  return readGrants().map((g) => grantView(g, c, now, claims)).filter((g) => g.status === 'unsigned' && g.why && !g.notCounted).length
    + readSessions().map((x) => sessionView(x, c, now, claims)).filter((x) => x.status === 'unsigned' && x.why && x.why !== SESSION_TAMPERED && !x.notCounted).length;
}
/**
 * Active grants, plus those that expired, ran out or were revoked in the last `sinceHours` hours, and
 * pre-0.7.1 unscoped swap grants until they expire. Newest first. `scope` says what each grant covers.
 */
export function listGrants({ now = Date.now(), sinceHours = 24, agent } = {}) {
  const c = readLog(), t = new Date(now).getTime(), claims = readClaims();
  return readGrants().filter((g) => agent === undefined || sameAgent(g, agent)).map((g) => grantView(g, c, now, claims))
    .filter((g) => g.status === 'active' || g.status === 'unscoped' || !(t - Math.min(t, Date.parse(g.revokedAt ?? g.expiresAt)) >= sinceHours * HOUR_MS))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/* ---------------- budget sessions (x402) ---------------- */
// A budget session is an owner-signed spend grant scoped to x402 payments: "up to $B in total, at most $P per
// payment, to these merchant hosts, until T (and at most N payments)". It closes the approval gap for cents-sized
// paywalls without widening anything else: only payX402 / x402_quote pass the host a session can match (see
// evaluate), so send_transaction, swaps, allowances, rights and contract calls are never covered. Like grants,
// it only turns needs_approval into allow (never a deny), never waives a velocity limit or unknown reputation,
// and is created only by the owner (CLI, Telegram): no MCP tool writes sessions.json. Usage is summed from
// ledger entries carrying the session id, in-flight payments are reserved under the ledger lock (claims), and
// ending a session is written to the hash-chained ledger as well.
const sessionsFile = env.LEEWAY_SESSIONS || path.join(path.dirname(logFile), 'sessions.json');
const LOOPBACK = (h) => h === 'localhost' || /^127(\.\d{1,3}){3}$/.test(h);
// HOST_RE, the Public Suffix List and merchant patterns live in hosts.js (shared with the policy file)
const SESSION_MAX_MERCHANTS = 20;
const SESSION_MAX_PAYMENTS = 100000;

/**
 * The exact merchant key a session must name for an x402 payment to `url`: host[:port] as the WHATWG URL
 * parser canonicalises it (lower case, IDN as punycode, default port dropped). null when no session may cover
 * the URL at all: unparseable, credentials in the URL, a host with a trailing dot, an IPv6 literal, or not
 * https (plain http only on loopback, so nobody on the path can swap the pay-to under a session).
 */
export function sessionHostOf(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  const h = u.hostname;
  if (u.username || u.password || !HOST_RE.test(h)) return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK(h) && policy.sessionHttpLoopback)) return null;
  return u.port ? `${h}:${u.port}` : h;
}


// Built-in templates the owner can start by name; LEEWAY_SESSION_TEMPLATES adds or overrides them:
// "name=budget/perPayment/hours[/maxPayments][@merchant|merchant...]", comma-separated. An invalid entry is a
// configuration error (the server refuses to start) and is never offered.
const BUILTIN_TEMPLATES = {
  'data-apis': { budgetUsd: 1, perPaymentUsd: 0.05, hours: 24, maxPayments: null, merchants: [], description: '$1/day, $0.05 per call' },
  research: { budgetUsd: 5, perPaymentUsd: 0.25, hours: 24, maxPayments: null, merchants: [], description: '$5/day, $0.25 per call' },
};
function parseTemplates(v) {
  const out = {};
  for (const item of String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([a-z0-9][a-z0-9_-]{0,31})=(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)(?:\/(\d+))?(?:@(.+))?$/i.exec(item);
    try {
      if (!m) throw new Error('expected name=budget/perPayment/hours[/maxPayments][@merchant|merchant]');
      const [, name, b, pp, h, n, ms] = m;
      const t = { budgetUsd: Number(b), perPaymentUsd: Number(pp), hours: Number(h), maxPayments: n ? Number(n) : null, merchants: ms ? ms.split('|').map(normSessionMerchant) : [] };
      if (!(t.budgetUsd > 0 && t.perPaymentUsd > 0 && t.perPaymentUsd <= t.budgetUsd && t.hours > 0)) throw new Error('budget, per-payment cap and hours must be positive, per-payment at most the budget');
      if (t.maxPayments != null && !(t.maxPayments >= 1 && t.maxPayments <= SESSION_MAX_PAYMENTS)) throw new Error(`max payments must be 1..${SESSION_MAX_PAYMENTS}`);
      t.description = `$${t.budgetUsd} per ${t.hours}h, $${t.perPaymentUsd} per call${t.maxPayments ? `, at most ${t.maxPayments} calls` : ''}`;
      out[name.toLowerCase()] = t;
    } catch (e) { configErrors.push(`LEEWAY_SESSION_TEMPLATES entry "${item}" is invalid: ${e.message}`); }
  }
  return out;
}
const sessionTemplatesAll = { ...BUILTIN_TEMPLATES, ...parseTemplates(env.LEEWAY_SESSION_TEMPLATES) };
/** Session templates by name (built-in plus LEEWAY_SESSION_TEMPLATES). */
export const sessionTemplates = () => Object.entries(sessionTemplatesAll).map(([name, t]) => ({ name, ...t, merchants: [...t.merchants] }));

const readSessions = () => { try { const d = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')); return Array.isArray(d.sessions) ? d.sessions.filter((x) => x && typeof x === 'object') : []; } catch { return []; } };
function writeSessions(sessions) {
  fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
  const tmp = `${sessionsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sessions }, null, 2));
  fs.renameSync(tmp, sessionsFile);
}
// What the owner signs when starting a session (owner key mode): every field that decides what it covers (sessionPayload,
// grantpayload.js).
const sessionCtx = (s) => ({ kind: 'session', valueUsd: s.maxUsdTotal, agentId: s.agentId ?? null });
// a stored session that is not well formed covers nothing (a hand-edited file, a future format), and neither does one
// above today's limits: a budget above LEEWAY_GRANT_MAX_USD or the hard cap, a per-payment cap above the hard cap (the
// owner lowered them after it started, or `init` started it under the old ones: red team AR-5)
const wellFormed = (s) => /^S[0-9A-F]{16}$/.test(s.id) && Date.parse(s.expiresAt) - Date.parse(s.createdAt) <= policy.sessionMaxHours * HOUR_MS + 1000 && Array.isArray(s.merchants) && s.merchants.length > 0 && s.merchants.length <= SESSION_MAX_MERCHANTS && s.merchants.every((m) => { try { return normSessionMerchant(m) === m; } catch { return false; } })
  && s.maxUsdTotal > 0 && s.maxUsdPerPayment > 0 && s.maxUsdPerPayment <= s.maxUsdTotal && (s.maxPayments == null || (Number.isInteger(s.maxPayments) && s.maxPayments >= 1))
  && s.maxUsdTotal <= Math.min(policy.grantMaxUsd, policy.hardCapUsd) + 1e-9 && s.maxUsdPerPayment <= policy.hardCapUsd + 1e-9;

const SESSION_TAMPERED = 'terms do not match the signed session';
function sessionView(s, c, now, claims = readClaims()) {
  const t = new Date(now).getTime();
  const used = c.bySession.get(s.id) ?? { usd: 0, n: 0 };
  const open = claims.filter((x) => x.session === s.id);
  const remainingUsd = Math.max(0, round(Number(s.maxUsdTotal) - used.usd - open.reduce((a, x) => a + x.usd, 0)));
  const paymentsLeft = s.maxPayments == null ? null : Math.max(0, s.maxPayments - used.n - open.length);
  if (s.endedAt || c.ended.has(s.id)) endedSeen.add(s.id);
  const ended = endedSeen.has(s.id);
  // the ledger is the record of what the owner approved: a session with no session_started entry was never started
  // through createSession (written into sessions.json by hand), and one whose terms no longer hash to the entry's `bound`
  // was changed after it started (a raised budget, another merchant, a later expiry). Neither covers anything, with or
  // without an owner key. Entries written before 1.4 carry no `bound`: only the entry itself is required for them.
  const rec = c.sessionsStarted.get(s.id);
  const status = !wellFormed(s) ? 'invalid' : ended ? 'ended' : !(t < Date.parse(s.expiresAt)) ? 'expired'
    : (teamEnabled() ? !teamQuorum(c, 'session', s.id, sessionPayload(s), s.expiresAt, s.quorum, sessionCtx(s)).met || Boolean(probationTeamProblem(sessionPayload(s))) : ownerProofRequired() && !verifyProof(sessionPayload(s), s.proof)) ? 'unsigned'
    : !rec ? 'unrecorded' : rec.bound && rec.bound !== payloadHash(sessionPayload(s)) ? 'altered'
    : remainingUsd <= 0 || paymentsLeft === 0 ? 'used_up' : 'active';
  const { proof, quorum, ...rest } = s;
  // terms edited after the session started (they no longer hash to the ledger entry's `bound`): whatever the status says,
  // the terms shown are not the ones the owner signed (`session list` says so; red team P3-7)
  const tampered = Boolean(rec?.bound) && rec.bound !== payloadHash(sessionPayload(s));
  const notCounted = status === 'unsigned' ? probationWhy(sessionPayload(s), proof, () => teamQuorum(c, 'session', s.id, sessionPayload(s), s.expiresAt, s.quorum, sessionCtx(s)).met) : null;
  const why = tampered ? SESSION_TAMPERED : notCounted ?? (status === 'unsigned' && !teamEnabled() ? unsignedNoKeyWhy(proof) : null);
  const view = { ...rest, ...(Array.isArray(quorum) && { approved_by: quorum.map((v) => v?.approver).filter(Boolean) }), scope: 'x402', maxPayments: s.maxPayments ?? null, spentUsd: round(used.usd), payments: used.n, inFlight: open.length, remainingUsd, paymentsLeft, status, ...(why && { why }), ...(notCounted && { notCounted: 'probation' }), ...(proof && { signed_via: proof.via }) };
  view.left = sessionLeftText(view); // "$0.40 of $0.50 left (2 of 5 payments left)": the same words on every surface
  return view;
}
function matchSession(c, key, valueUsd, now, agentId = null, also = null) {
  const claims = readClaims();
  // LEEWAY_SESSION_DAILY_CAP_USD: everything spent (or in flight) under any session today, this payment included
  const day = dayOf(new Date(now).getTime());
  const today = (c.byDay.get(day) ?? []).filter((e) => e.session).reduce((a, e) => a + e.valueUsd, 0) + claims.filter((x) => x.session).reduce((a, x) => a + x.usd, 0);
  if (round(today + valueUsd) > policy.sessionDailyCapUsd) return null;
  return readSessions().map((s) => sessionView(s, c, now, claims))
    .filter((s) => s.status === 'active' && sameAgent(s, agentId) && s.merchants.some((m) => sessionMerchantMatches(m, key)) && valueUsd <= s.maxUsdPerPayment && s.remainingUsd >= valueUsd && (s.paymentsLeft == null || s.paymentsLeft >= 1) && (!also || also(s)))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))[0] ?? null;
}

/**
 * Owner-only: start a budget session. Never exposed as an MCP tool. `template` (a name from sessionTemplates())
 * fills in what is not given. Limits: hours <= LEEWAY_GRANT_MAX_HOURS, budget <= LEEWAY_GRANT_MAX_USD (and the
 * hard cap), per-payment cap <= budget, 1..20 merchants. With an owner key, `signer` (the unlocked owner key or
 * 'telegram') is required.
 */
export function createSession({ merchants, budgetUsd, perPaymentUsd, hours, maxPayments, template, agent = null, createdVia = 'owner', signer = null, approvers = null, now = Date.now() } = {}) {
  const t = new Date(now).getTime();
  const s = newSessionRecord({ merchants, budgetUsd, perPaymentUsd, hours, maxPayments, template, agent, createdVia }, t);
  const team = teamEnabled() ? teamCreate('session', s.id, sessionPayload(s), s.expiresAt, approvers, sessionCtx(s)) : null;
  if (team) s.quorum = team.votes;
  else {
    const proof = proofFor(signer, sessionPayload(s));
    if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: sessions must be signed with it (run `leeway-mcp session start ...` in a terminal and enter the owner passphrase) or come from the Telegram owner chat');
    if (ownerProofRequired() && !proof) throw new Error(`session start refused: no owner key. ${noKeyHint}`);
    if (proof) s.proof = proof;
  }
  if (team) for (const v of team.votes) recordVote({ subject: 'session', id: s.id, hash: team.ref.hash, useBy: team.ref.useBy, vote: v, agentId: s.agentId ?? null }, t);
  storeSessionRecord(s, t);
  return sessionView(s, readLog(), now);
}
// The validated terms of a session (every check createSession makes, in its order) as a new record with a fresh id and window.
function newSessionRecord({ merchants, budgetUsd, perPaymentUsd, hours, maxPayments, template, agent = null, createdVia = 'owner' }, t) {
  let tpl = null;
  if (template != null && template !== '') {
    tpl = sessionTemplatesAll[String(template).trim().toLowerCase()];
    if (!tpl) throw new Error(`unknown session template "${template}" (available: ${Object.keys(sessionTemplatesAll).join(', ')})`);
  }
  const given = (v) => v != null && v !== '';
  const list = (Array.isArray(merchants) ? merchants : given(merchants) ? String(merchants).split(',') : tpl?.merchants ?? []).map((m) => String(m).trim()).filter(Boolean);
  const pats = [...new Set(list.map(normSessionMerchant))];
  const total = Number(given(budgetUsd) ? budgetUsd : tpl?.budgetUsd), per = Number(given(perPaymentUsd) ? perPaymentUsd : tpl?.perPaymentUsd), h = Number(given(hours) ? hours : tpl?.hours);
  const n = given(maxPayments) ? Number(maxPayments) : tpl?.maxPayments ?? null;
  const maxUsd = Math.min(policy.grantMaxUsd, policy.hardCapUsd);
  if (!pats.length) throw new Error('a session needs at least one merchant host (--merchant api.example.com, a comma list, or *.api.example.com)');
  if (pats.length > SESSION_MAX_MERCHANTS) throw new Error(`a session covers at most ${SESSION_MAX_MERCHANTS} merchants`);
  for (const p of pats) { const h = normCounterparty(p.startsWith('*.') ? p.slice(2) : p), e = deniedBy(h); if (e) throw new Error(deniedWhy(h, e)); }
  if (!(total > 0)) throw new Error('session budget must be a positive USD value');
  if (total > maxUsd) throw new Error(`session budget $${total} is above LEEWAY_GRANT_MAX_USD ($${maxUsd})`);
  if (!(per > 0 && per <= total)) throw new Error('per-payment cap must be positive and at most the session budget');
  if (!(h > 0)) throw new Error('session duration must be a positive number of hours');
  if (h > policy.sessionMaxHours) throw new Error(`session duration ${h}h is above LEEWAY_SESSION_MAX_HOURS (${policy.sessionMaxHours}h)`);
  if (n != null && !(Number.isInteger(n) && n >= 1 && n <= SESSION_MAX_PAYMENTS)) throw new Error(`max payments must be a whole number from 1 to ${SESSION_MAX_PAYMENTS}`);
  const agentId = checkGrantAgent(agent);
  return { id: 'S' + randomBytes(8).toString('hex').toUpperCase(), scope: 'x402', merchants: pats, maxUsdTotal: round(total), maxUsdPerPayment: round(per), maxPayments: n, expiresAt: new Date(t + h * HOUR_MS).toISOString(), createdAt: new Date(t).toISOString(), createdVia: String(createdVia), ...(tpl && { template: String(template).trim().toLowerCase() }), ...(agentId && { agentId }) };
}
function storeSessionRecord(s, t) {
  // recorded in the ledger first (kind session_started, not a spend): a ledger that has sessions always has entries
  // and a head marker, so emptying it and removing the marker is seen as a rewind too (ledgerRewind)
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(t).toISOString();
    // the terms the owner approved, and the hash of their signed payload (sessionView refuses a record that no longer
    // matches it): the ledger, not sessions.json, is the record of what a session may cover
    appendEntry({ at, day: dayOf(at), kind: 'session_started', session: s.id, bound: payloadHash(sessionPayload(s)), merchants: [...s.merchants], maxUsdTotal: s.maxUsdTotal, maxUsdPerPayment: s.maxUsdPerPayment, maxPayments: s.maxPayments ?? null, expiresAt: s.expiresAt, createdVia: String(s.createdVia ?? 'owner').replace(CTRL_RE, ' ').slice(0, 64), ...agentTag(s.agentId) });
  });
  withLock(() => writeSessions([...readSessions().filter((x) => !(t - Date.parse(x.expiresAt) >= 7 * 24 * HOUR_MS)), s]), sessionsFile + '.lock');
}

/**
 * Owner-only: end a session now. Payments already recorded (or in flight) under it stay in the ledger. The end
 * is written to sessions.json and, durably, to the hash-chained ledger (kind session_ended), so restoring the
 * file does not bring the session back. Ending needs no signature: it only takes permission away.
 */
export function endSession(id, by = 'owner', now = Date.now(), out = null) {
  const key = String(id).trim().toUpperCase();
  const v = withLock(() => {
    const all = readSessions();
    const s = all.find((x) => x.id === key);
    if (!s) throw new Error(`no session with id ${id}`);
    if (s.endedAt || readLog().ended.has(key) || endedSeen.has(key)) throw new Error(`session ${key} has already ended`);
    endedSeen.add(key);
    Object.assign(s, { endedAt: new Date(now).toISOString(), endedBy: String(by) });
    writeSessions(all);
    return s;
  }, sessionsFile + '.lock');
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    const entry = appendEntry({ at, day: dayOf(at), kind: 'session_ended', session: key, by: String(by), ...agentTag(v?.agentId) });
    if (out) out.entry = entry;
  });
  return sessionView(v, readLog(), now);
}

/* ---------------- distributed-team grants and sessions (teamgrants.js, preview: LEEWAY_TEAM_GRANTS=preview) ---------------- */
// teamgrants.js owns the proposals and the votes; the records, their checks and the ledger entries stay here. A proposal
// fixes the whole record (id, window, terms) when it is made, so the approvers' votes are exactly the votes `grant --as`
// casts (subject grant / session over the payload hash and expiry), and the stored grant is checked on every match by
// the code above (teamQuorum): nothing about matching changes.
const TEAM_SUBJECTS = new Set(['grant', 'session']);
const subjectOk = (subject) => { if (!TEAM_SUBJECTS.has(subject)) throw new Error(`a team grant is a grant or a session, not ${subject}`); };
/** A new grant or session record from the terms an approver proposes: the checks of `grant` / `session start`. */
export function newTeamGrantRecord(subject, terms = {}, now = Date.now()) {
  subjectOk(subject);
  const t = new Date(now).getTime();
  return subject === 'grant'
    ? newGrantRecord({ counterparty: terms.counterparty, maxUsdTotal: terms.maxUsdTotal, maxUsdPerTx: terms.maxUsdPerTx ?? null, hours: terms.hours, agent: terms.agent ?? null, createdVia: 'team-proposal' }, t)
    : newSessionRecord({ merchants: terms.merchants, budgetUsd: terms.budgetUsd, perPaymentUsd: terms.perPaymentUsd, hours: terms.hours, maxPayments: terms.maxPayments, template: terms.template, agent: terms.agent ?? null, createdVia: 'team-proposal' }, t);
}
/** What a team grant's votes are bound to: the payload hash and the expiry (the use-by time of every vote). */
export const teamGrantRef = (subject, r) => ({ subject, id: r.id, hash: payloadHash(teamGrantPayload(subject, r)), useBy: r.expiresAt });
/** The quorum context of a grant or session (kind, amount for over: rules, bound agent). */
export const teamGrantCtx = (subject, r) => (subject === 'session' ? sessionCtx(r) : grantCtx(r));
// a stored record must be what today's checks would build from its own terms (limits may have been tightened since the
// proposal, an agent disabled, a counterparty listed): the same functions, the same messages
function recheckRecord(subject, r) {
  const hours = (Date.parse(r.expiresAt) - Date.parse(r.createdAt)) / HOUR_MS;
  const again = subject === 'grant'
    ? newGrantRecord({ counterparty: r.counterparty, maxUsdTotal: r.maxUsdTotal, maxUsdPerTx: r.maxUsdPerTx ?? null, hours, agent: r.agentId ?? null }, Date.parse(r.createdAt))
    : newSessionRecord({ merchants: r.merchants, budgetUsd: r.maxUsdTotal, perPaymentUsd: r.maxUsdPerPayment, hours, maxPayments: r.maxPayments ?? null, agent: r.agentId ?? null }, Date.parse(r.createdAt));
  const { id: _a, createdVia: _b, template: _c, ...want } = again, { id: _d, createdVia: _e, template: _f, quorum: _g, proof: _h, ...have } = r;
  if (canonicalJson(want) !== canonicalJson(have)) throw new Error(`${subject} ${r.id} is not in canonical form (its record was changed): nothing was created`);
}
const canonicalJson = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]` : JSON.stringify(v ?? null));
/**
 * Records a proposal in the ledger (kind team_grant_proposed): the record's payload hash and expiry, the quorum it needs
 * and the roster it was made under. Written before the proposal is stored; throws when the ledger fails verification,
 * went backwards or already holds a proposal with this id.
 */
export function recordTeamGrantProposal({ subject, id, hash, useBy, need, rosterVersion, rosterHash, by, agentId = null }, now = Date.now()) {
  subjectOk(subject);
  return withLock(() => {
    if (!sync().lines) importLegacy();
    if (!sync().chainOk) throw new Error('the ledger fails verification: no team grant can be proposed until the owner checks it');
    const rw = ledgerRewind();
    if (rw.rewound) throw new Error(rewindRefusal(rw));
    if (sync().teamGrantProposals.has(String(id))) throw new Error(`a proposal ${id} is already recorded in the ledger`);
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'team_grant_proposed', subject, target: String(id), bound: String(hash), useBy: String(useBy), need: need.map((r) => ({ key: String(r.key), n: Number(r.n), role: r.role ?? null, ...(r.via === 'key' && { via: 'key' }) })), rosterVersion: rosterVersion ?? null, rosterHash: String(rosterHash ?? ''), by: String(by ?? '').replace(CTRL_RE, ' ').slice(0, 64), ...agentTag(agentId) });
  });
}
/** The ledger's record of proposal `id` ({subject, bound, useBy, need, rosterHash, seq}), or null. */
export const ledgerTeamGrantProposal = (id) => readLog().teamGrantProposals.get(String(id)) ?? null;
/**
 * Stores a team grant or session whose proposal met its quorum: the record is checked again against today's limits,
 * the votes (each already recorded in the ledger as approval_vote) must meet today's quorum for it, an id is created
 * once, then grant_created / session_started goes to the ledger and the record to grants.json / sessions.json.
 */
export function storeTeamGrant(subject, record, votes, now = Date.now()) {
  subjectOk(subject);
  const t = new Date(now).getTime();
  const r = { ...record };
  if (!(t < Date.parse(r.expiresAt))) throw new Error(`${subject} ${r.id} expired at ${r.expiresAt}: nothing was created`);
  recheckRecord(subject, r);
  const c = readLog();
  if (c.grantsCreated.has(r.id) || (subject === 'session' && readSessions().some((x) => x.id === r.id)) || (subject === 'grant' && readGrants().some((x) => x.id === r.id))) throw new Error(`${subject} ${r.id} was already created`);
  const ref = teamGrantRef(subject, r);
  const q = teamQuorum(c, subject, r.id, teamGrantPayload(subject, r), r.expiresAt, votes, teamGrantCtx(subject, r));
  if (!q.met) throw new Error(`team approvals: this ${subject} needs its quorum (${progressText(q)})`);
  r.quorum = votes.filter((v) => v?.decision === 'approve');
  if (subject === 'grant') { storeGrantRecord(r, t); return { ref, view: grantView(r, readLog(), now) }; }
  storeSessionRecord(r, t);
  return { ref, view: sessionView(r, readLog(), now) };
}
/** The stored grant or session with this id (as written, with its votes), or null. */
export function teamGrantStored(subject, id) {
  subjectOk(subject);
  const key = String(id ?? '').trim().toUpperCase();
  const all = (subject === 'grant' ? readGrants() : readSessions()).filter((x) => x?.id === key);
  return all.length === 1 ? all[0] : null;
}
/** The current view (status, spent, left) of a stored grant or session, or null. */
export function teamGrantView(subject, id, now = Date.now()) {
  const r = teamGrantStored(subject, id);
  return r ? (subject === 'grant' ? grantView(r, readLog(), now) : sessionView(r, readLog(), now)) : null;
}
/**
 * One approver revoked a grant or ended a session (their signed deny is already in the ledger): grant_revoked goes to
 * the ledger first, then revokedAt to grants.json (a session: endSession, session_ended). Restoring the file does not
 * bring it back: the ledger entry stands.
 */
export function revokeTeamGrantStored(subject, id, by, now = Date.now(), out = null) {
  subjectOk(subject);
  if (subject === 'session') return endSession(id, by, now, out);
  const key = String(id).trim().toUpperCase();
  const g0 = teamGrantStored('grant', key);
  if (!g0) throw new Error(`no grant with id ${id}`);
  if (g0.revokedAt || readLog().grantsRevoked.has(key) || grantsRevokedSeen.has(key)) throw new Error(`grant ${key} is already revoked`);
  withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    const entry = appendEntry({ at, day: dayOf(at), kind: 'grant_revoked', grant: key, by: String(by).replace(CTRL_RE, ' ').slice(0, 64), ...agentTag(g0.agentId) });
    if (out) out.entry = entry;
  });
  grantsRevokedSeen.add(key);
  return withLock(() => {
    const all = readGrants();
    const g = all.find((x) => x.id === key);
    if (g && !g.revokedAt) { Object.assign(g, { revokedAt: new Date(now).toISOString(), revokedBy: String(by) }); writeGrants(all); }
    return grantView(g ?? g0, readLog(), now);
  }, grantsFile + '.lock');
}
/** Where proposals are kept: next to grants.json (teamgrants.js). */
export const teamGrantProposalsFile = path.join(path.dirname(grantsFile), 'team-grant-proposals.json');

/** Active sessions plus those that ended, expired or ran out in the last `sinceHours` hours. Newest first. */
export function listSessions({ now = Date.now(), sinceHours = 24, agent } = {}) {
  const c = readLog(), t = new Date(now).getTime(), claims = readClaims();
  return readSessions().filter((s) => agent === undefined || sameAgent(s, agent)).map((s) => sessionView(s, c, now, claims))
    .filter((s) => s.status === 'active' || !(t - Math.min(t, Date.parse(s.endedAt ?? s.expiresAt)) >= sinceHours * HOUR_MS))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * The sessions that name x402 merchant key `host` (exact host, host:port, or a wildcard suffix of it) for agent `agentId`,
 * as an approval request shows them: active ones and those that ran out, expired or ended in the last 24 hours, at most
 * three, active first. Display only: what covers a payment is decided by evaluate().
 */
export function sessionsForHost(host, agentId = null, now = Date.now()) {
  const key = typeof host === 'string' ? host : '';
  if (!key) return [];
  const rank = (s) => (s.status === 'active' ? 0 : s.status === 'used_up' ? 1 : 2);
  const found = listSessions({ now, agent: agentId == null || agentId === '' ? null : String(agentId) })
    .filter((s) => Array.isArray(s.merchants) && s.merchants.some((m) => { try { return sessionMerchantMatches(m, key); } catch { return false; } }))
    .sort((a, b) => rank(a) - rank(b) || Date.parse(a.expiresAt) - Date.parse(b.expiresAt)).slice(0, 3);
  // the first listed session that made payments carries what it bought (one recap per request keeps every message bounded)
  const recapOf = found.find((s) => s.payments > 0 || s.inFlight > 0) ?? null;
  return found.map((s) => {
    const { id, status, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, remainingUsd, paymentsLeft, payments, expiresAt, left } = s;
    const recap = s === recapOf ? sessionRecap(s, now) : null;
    return { id, status, merchants, maxUsdTotal, maxUsdPerPayment, maxPayments, remainingUsd, paymentsLeft, payments, expiresAt, left, ...(recap && { recap }) };
  });
}

/** Items a session recap lists (newest first); older payments are counted in `more`. */
export const SESSION_RECAP_ITEMS = 9;
const RECAP_LABEL_MAX = 64;
// A merchant label in a recap: the ledger entry's counterparty, cleaned like a memo (memoText: control characters become
// spaces) and further to one bounded line with no format (bidi, zero-width), C1 control or line-separator characters.
// Data only: every channel escapes it again for its own markup.
const recapLabel = (v) => memoText(v).replace(/[\p{Cf}\p{Zl}\p{Zp}\u0080-\u009f]/gu, '').replace(/\s+/g, ' ').trim().slice(0, RECAP_LABEL_MAX) || '?';
/**
 * What budget session `s` (a sessionView) already bought, for the approval request that comes after it:
 * its payments and their total (the ledger sums sessionView reads) and its last SESSION_RECAP_ITEMS
 * spends, newest first, as { session, payments, spent_usd, items: [{ merchant, usd, at }], more }, plus { in_flight,
 * in_flight_usd } while payments under it are held and not recorded yet (an open reservation of an x402 `upto`, MPP or
 * Gateway payment, or a payment being signed: the session's `left` already subtracts them). Read from the ledger
 * already loaded, over the UTC days from the session's start to now. Display only: it never decides anything. Null when
 * the session made no payment and holds none.
 */
function sessionRecap(s, now = Date.now()) {
  const from = Date.parse(s.createdAt), t = new Date(now).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(t)) return null;
  const c = readLog();
  const first = dayOf(Math.min(from, t));
  const items = [];
  // newest day first, newest entry first. A session lasts at most LEEWAY_GRANT_MAX_HOURS and is listed for a day after it
  // ends, so this reads a few days; the day count is bounded anyway
  for (let d = dayOf(t), n = 0; items.length < SESSION_RECAP_ITEMS && n < 400; n++) {
    const es = c.byDay.get(d) ?? [];
    for (let k = es.length - 1; k >= 0 && items.length < SESSION_RECAP_ITEMS; k--) {
      const e = es[k];
      if (e.session === s.id) items.push({ merchant: recapLabel(e.counterparty), usd: round(e.valueUsd), at: typeof e.at === 'string' ? e.at.slice(0, 24) : null });
    }
    if (d <= first) break;
    d = dayOf(Date.parse(`${d}T00:00:00Z`) - HOUR_MS);
  }
  const payments = Math.max(Number(s.payments) || 0, items.length);
  const open = readClaims().filter((x) => x.session === s.id && x.usd > 0);
  if (!payments && !open.length) return null;
  return { session: s.id, payments, spent_usd: round(Number(s.spentUsd) || 0), items, more: payments - items.length, ...(open.length && { in_flight: open.length, in_flight_usd: round(open.reduce((a, x) => a + x.usd, 0)) }) };
}

/**
 * Sessions whose end the ledger and sessions.json disagree on, for `doctor`: the ledger records session_ended but
 * the file lost endedAt (edited to revive it: a running server keeps it ended, a fresh one too while that ledger
 * entry exists), or the file says ended without a ledger entry (the entry was removed). endedAt is not part of
 * what the owner signs, so the two records are compared instead.
 * @returns {{id: string, problem: string}[]}
 */
export function sessionEndMismatches() {
  const c = readLog();
  const out = [];
  for (const s of readSessions()) {
    if (typeof s.id !== 'string') continue;
    if (c.ended.has(s.id) && !s.endedAt) out.push({ id: s.id, problem: 'the ledger records it as ended, but sessions.json has no endedAt (the file was edited)' });
    else if (s.endedAt && !c.ended.has(s.id)) out.push({ id: s.id, problem: `sessions.json says it ended at ${s.endedAt}, but the ledger has no session_ended entry for it (the ledger was rebuilt)` });
  }
  return out;
}

/** Ledger entries of the last `days` UTC days (oldest first), for on-chain reconciliation (0.8). */
export function ledgerEntries({ days = 2, now = Date.now() } = {}) {
  const c = readLog();
  const t = new Date(now).getTime();
  return Array.from({ length: Math.max(1, days) }, (_, i) => dayOf(t - (days - 1 - i) * 24 * HOUR_MS)).flatMap((d) => c.byDay.get(d) ?? []);
}

/** Whether the ledger holds an x402 spend made for a paid MCP tool call (`via: "mcp"`): a missing pins file is then corrupt. */
export function ledgerHasPaidMcpSpend() {
  const c = readLog();
  for (const es of c.byDay.values()) if (es.some((e) => e.via === 'mcp')) return true;
  return false;
}

/**
 * Every spend entry of the ledger, read straight from the file: no lock, no import of a legacy ledger, no cache, no
 * write of any kind (policy replay). Lines that are not spends (approvals used, sessions, grants) are left out.
 * @returns {{entries: object[], verify: object}}
 */
export function readLedgerSpends() {
  const entries = [];
  let lines = [];
  try { lines = readLines(); } catch { /* verify (below) reports it */ }
  for (const l of lines) { try { const e = JSON.parse(l); if (e && typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used')) entries.push(e); } catch { /* verify reports it */ } }
  return { entries, verify: verifyLedger() };
}

/* ---------------- intent mandates: ledger side (the store and the matching live in intents.js) ---------------- */
// intents.json holds proposed and approved mandates; intents.js owns it. Read here only for rewind detection.
export const intentsFile = env.LEEWAY_INTENTS || path.join(path.dirname(logFile), 'intents.json');
function readIntentsRaw() { try { const d = JSON.parse(fs.readFileSync(intentsFile, 'utf8')); return Array.isArray(d.intents) ? d.intents.filter((x) => x && typeof x === 'object') : []; } catch { return []; } }
// The rules an intent mandate may stand in for: the owner's approval rule, the per-transaction limit and the
// remaining daily budget. Never: a deny, the hard cap, velocity limits, counterparty budgets, unknown reputation.
const MANDATE_WAIVABLE = new Set(['owner_rule', 'per_tx', 'daily']);

/**
 * Records that the owner approved intent mandate `mandate` (kind mandate_created, not a spend), binding its scope hash
 * and validity. A mandate whose entry is missing, or names another scope hash or end, covers nothing (intents.js).
 * Refused while the ledger fails verification.
 */
export function recordMandateCreated({ mandate, scopeHash, validUntil, agentId = null, now = Date.now() }) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the spend ledger fails verification (${v.error}, entry ${v.firstBadSeq}): no mandate can be approved until the owner checks ${v.file}`);
    if (sync().mandateCreated.has(String(mandate))) throw new Error(`mandate ${mandate} is already recorded in the ledger`);
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'mandate_created', mandate: String(mandate), scopeHash: String(scopeHash), validUntil: String(validUntil), ...agentTag(agentId) });
  });
}
/** Portable mandate ids (mandates.js): lm_ + 16 hex. */
export const PORTABLE_MANDATE_RE = /^lm_[0-9a-f]{16}$/;
/**
 * Registers a portable owner-signed mandate (kind mandate_issued, not a spend): its id, digest, validity, the issuing
 * owner key and the signed mandate itself, so a ledger export carries everything needed to verify it. Refused while the
 * ledger fails verification or went backwards, and for an id the ledger already holds.
 */
export function recordMandateIssued({ mandate, digest, validUntil, issuer, envelope, agentId = null, now = Date.now() }) {
  if (!PORTABLE_MANDATE_RE.test(String(mandate)) || !/^[0-9a-f]{64}$/.test(String(digest))) throw new Error('a portable mandate needs an lm_ id and a sha256 digest');
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the spend ledger fails verification (${v.error}, entry ${v.firstBadSeq}): no mandate can be issued until the owner checks ${v.file}`);
    const c = sync();
    if (rewindOf(c, readMark()).rewound) throw new Error('the spend ledger went backwards: no mandate can be issued until the owner checks it');
    if (c.mandateCreated.has(String(mandate))) throw new Error(`mandate ${mandate} is already recorded in the ledger`);
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'mandate_issued', mandate: String(mandate), mandateDigest: String(digest), validUntil: String(validUntil), issuer: String(issuer), envelope, ...agentTag(agentId) });
  });
}
/** Records the revocation of portable mandate `mandate` (kind mandate_revoked). This process never treats it as active again. */
export function recordMandateRevoked(mandate, by = 'owner', now = Date.now(), agentId = null) {
  mandateEndedSeen.add(String(mandate));
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'mandate_revoked', mandate: String(mandate), by: String(by), ...agentTag(agentId) });
  });
}
/** The registration of a portable mandate in the ledger ({digest, validUntil, seq}), or null. */
export function mandateRegistration(id) { const r = readLog().mandateCreated.get(String(id)); return r?.portable ? { digest: r.digest, validUntil: r.validUntil, seq: r.seq } : null; }
/**
 * The hash of ledger entry `seq` (0: the genesis), read under the lock from a verified chain, and the current head:
 * { seq, hash, head: {seq, hash} }. Throws when the ledger does not verify or has no such entry (anchor.js).
 */
export function ledgerHeadAt(seq = null) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const v = verifyLedger();
    if (!v.ok) throw new Error(`the spend ledger fails verification (${v.error}, entry ${v.firstBadSeq}): it cannot be anchored`);
    const head = { seq: v.entries, hash: v.head };
    const want = seq == null ? head.seq : Number(seq);
    if (!Number.isSafeInteger(want) || want < 0 || want > head.seq) throw new Error(`the ledger has ${head.seq} entries: there is no entry ${seq} to anchor`);
    if (want === head.seq) return { seq: want, hash: head.hash, head };
    if (want === 0) return { seq: 0, hash: GENESIS, head };
    const line = readLines()[want - 1];
    const e = JSON.parse(line);
    if (e?.seq !== want || !/^[0-9a-f]{64}$/.test(String(e.hash))) throw new Error(`ledger entry ${want} cannot be read`);
    return { seq: want, hash: e.hash, head };
  });
}
/** Records a ledger head anchor (kind ledger_anchor, not a spend): the head it anchors and, when sent, the transaction. */
export function recordLedgerAnchor({ anchor, chain, chainId, mode, data, txHash = null, explorer = null, from = null, to = null, by = 'cli', now = Date.now() }) {
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'ledger_anchor', anchor: { seq: Number(anchor.seq), head: String(anchor.head) }, chain: String(chain), chainId: Number(chainId), mode: String(mode), data: String(data), ...(txHash && { txHash: String(txHash) }), ...(explorer && { explorer: String(explorer) }), ...(from && { from: String(from).toLowerCase() }), ...(to && { to: String(to).toLowerCase() }), by: String(by) });
  });
}
/** The ledger's anchor entries, oldest first (export manifests carry the latest ones). */
export function ledgerAnchors(entries) { return entries.filter((e) => e?.kind === 'ledger_anchor' && e.anchor && typeof e.anchor === 'object'); }
/** Records the end of intent mandate `mandate` (kind mandate_ended). This process never treats it as active again. */
export function recordMandateEnded(mandate, by = 'owner', now = Date.now(), agentId = null) {
  mandateEndedSeen.add(String(mandate));
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'mandate_ended', mandate: String(mandate), by: String(by), ...agentTag(agentId) });
  });
}
// usage of one mandate: ledger spends (mandate_used), open claims, its mandate_created entry, whether it ended
function mandateUsageIn(c, claims, id) {
  const u = c.byMandate.get(id) ?? { usd: 0, n: 0, uses: [] };
  const open = claims.filter((x) => x.mandate === id);
  // uses: [time ms, USD] of every recorded spend and every claim in flight (portable mandates' budget periods). A hold that
  // is still open (a claim or a reservation, not a journalled spend: pendingOf) is marked [time, USD, true]: its spend is
  // recorded at or after the decision, so it counts in the period the decision is made in (mandates.js usesAt)
  return { spentUsd: round(u.usd), transactions: u.n, inFlightUsd: round(open.reduce((a, x) => a + x.usd, 0)), inFlight: open.length, created: c.mandateCreated.get(id) ?? null, ended: c.mandateEnded.has(id) || mandateEndedSeen.has(id), uses: [...u.uses, ...open.map((x) => [Number(x.at) || Date.now(), Number(x.usd) || 0, ...(x.journal ? [] : [true])])] };
}
/** What the ledger says about intent mandate `id`: spent USD and transactions, open claims, its mandate_created entry, whether it ended. */
export function mandateUsage(id) { return mandateUsageIn(readLog(), readClaims(), String(id)); }
/** True while the ledger's chain holds and it did not go backwards: otherwise no mandate covers anything. */
export const mandateLedgerOk = () => sessionLedgerOk(readLog());

/**
 * Re-checks a spend an intent mandate may cover and reserves it, right before signing, under the cross-process ledger
 * lock. Layer 1 (environment limits, without grants and sessions, which were tried first and keep precedence): the
 * spend must not be denied, and every rule that asks for a human must be one a mandate may waive (MANDATE_WAIVABLE).
 * `pick(usage)` (intents.js) then chooses the mandate, with `usage(id)` reading spent, in-flight and ledger records
 * under the same lock, so parallel spends in this or another process cannot overspend a mandate's budget or count.
 * Everything mandates cover in one UTC day stays within LEEWAY_INTENT_DAILY_CAP_USD. The mandate's decision then goes
 * through layers 2 and 3 like any other: a policy-file rule or the radar pause that tightens it drops the mandate
 * coverage (the normal approval flow runs). Each spend is charged to exactly one permission.
 * @returns {{claim?: string, mandate?: string, policy?: object, refused?: {mandate?: string, why: string}[]}}
 */
export function claimMandate({ prior, valueUsd, allowanceUsd = 0, pick, now = Date.now() }) {
  const entered = Date.now();
  return withLock(() => {
    if (!sync().lines) importLegacy();
    // decided at the time the lock was taken (lockedNow): holds other processes opened while this one waited count. The
    // hold below keeps the time it was asked with
    const e0 = claimsReadErrors;
    const asked = now;
    now = lockedNow(asked, entered);
    const c = sync();
    if (!sessionLedgerOk(c)) return { refused: [{ why: 'the ledger fails verification or went backwards: no mandate covers anything until the owner checks it' }] };
    // the re-evaluation below sees the counterparty and the parties of the first decision (prior.action.parties, as
    // reserveSpend reads them: LEEWAY_COUNTERPARTY_LIMITS binds a party too, round 1 87); a look-alike the first evaluation found among the parties
    // (a pay-to, a token recipient, a spender) still refuses the mandate
    // a hold only the simulation can know (onchain.js simulationHolds: an address argument with non-zero upper bytes, an
    // unattributed balance drop, an untraced smart-account call, ...): the re-evaluation below cannot see it, so no
    // mandate covers it, whichever executor built the fact
    if (Array.isArray(prior?.simulationHolds) && prior.simulationHolds.length) return { refused: [{ why: `a mandate never covers what the simulation held for a human (${prior.simulationHolds.map(String).join(', ')})` }], policy: prior };
    if (prior?.lookalikeIncomplete) return { refused: [{ why: 'a mandate never covers a call whose recipients could not all be checked for look-alikes' }], policy: prior };
    if (Array.isArray(prior?.lookalike) && prior.lookalike.length) return { refused: [{ why: `a mandate never covers a look-alike address (${prior.lookalike.map((l) => `${l.address} looks like ${l.looks_like}`).join('; ')})` }], policy: prior };
    if (prior?.payToCheck && PAYTO_CODES.has(prior.payToCheck.code)) return { refused: [{ why: prior.payToCheck.code === PAYTO_LOOKALIKE ? `a mandate never covers an x402 pay-to that looks like another known address (${prior.payToCheck.pay_to} looks like ${prior.payToCheck.looks_like})` : `a mandate never covers a pay-to the seller changed (${prior.payToCheck.pay_to}, before ${prior.payToCheck.previous})` }], policy: prior };
    // a recipient no mandate names (LEEWAY_NEW_RECIPIENT; a counterparty an approved mandate names is known already)
    if (policy.newRecipient !== 'off' && Array.isArray(prior?.newRecipients) && prior.newRecipients.length) return { refused: [{ why: `a mandate never covers a first payment to a recipient the owner does not know (${prior.newRecipients.join(', ')})` }], policy: prior };
    const kinds = [];
    const args = { valueUsd, merchant: prior?.counterparty || '', grants: false, sessions: false, x402: Boolean(prior?.x402), x402Host: prior?.x402Host || '', x402Via: prior?.x402Via || '', grantScope: prior?.grantScope || '', ...(prior?.action && { action: prior.action }), parties: prior?.action?.parties ?? prior?.policy_file?.parties ?? [], ...(Array.isArray(prior?.bound) && { bind: prior.bound }), ...(prior?.agent && { agent: prior.agent }), ...(Array.isArray(prior?.recipients) && { recipients: prior.recipients, recipientStatus: true, called: prior.called ?? [], recipientsIncomplete: prior.recipientsIncomplete === true }), now };
    const p = evaluateEnv({ ...args, kindsOut: kinds, ledgerLocked: true });
    if (p.decision === 'deny') return { refused: [{ why: `policy denies it (${p.reasons.join('; ')}): a mandate never overrides a deny` }], policy: p };
    const hard = kinds.filter((k) => !MANDATE_WAIVABLE.has(k.kind));
    if (hard.length) return { refused: [{ why: `a mandate never waives: ${hard.map((k) => k.reason).join('; ')}` }], policy: p };
    const cp = claimsProblem();
    if (cp) return { refused: [{ why: cp }], policy: p };
    const claims = readClaims();
    if (claimsReadErrors !== e0) return { refused: [{ why: `the reservations file (${claimsFile}) could not be read for a moment: not covered rather than reserved without the reservations in flight; retry` }], policy: p };
    // LEEWAY_INTENT_DAILY_CAP_USD: everything spent (or in flight) under any mandate today, this spend included
    const day = dayOf(new Date(now).getTime());
    const today = round((c.byDay.get(day) ?? []).filter((e) => e.kind === 'mandate_used').reduce((a, e) => a + e.valueUsd + allowanceOf(e), 0) + claims.filter((x) => x.mandate).reduce((a, x) => a + x.usd, 0));
    if (round(today + (Number(valueUsd) || 0)) > policy.intentDailyCapUsd) return { refused: [{ why: `$${Number(valueUsd) || 0} is above what is left today of the daily cap for mandate-covered spending ($${today.toFixed(2)} of $${policy.intentDailyCapUsd}, LEEWAY_INTENT_DAILY_CAP_USD)` }], policy: p };
    const room = tradeRoom(prior, claims, now);
    if (room) return { refused: [{ why: room }], policy: { ...p, decision: 'deny', reasons: [room] } };
    const r = pick((id) => mandateUsageIn(c, claims, String(id)), now);
    if (!r?.mandate) return { refused: r?.refused?.length ? r.refused : [{ why: 'no active mandate covers this' }], policy: p };
    const covered = { ...p, decision: 'allow', reasons: [r.reason], ...(p.decision === 'needs_approval' && { coveredReasons: p.reasons }), mandate: r.mandate };
    // layers 2 and 3 (tighten only): the policy file and the radar pause apply to the mandate's decision as well
    const layered = radarLayer(policyLayer(covered, args), args);
    if (layered.decision !== 'allow') return { refused: [{ mandate: r.mandate, why: `the mandate covers it, but ${layered.radarPause ? 'the spend radar pause' : 'the policy file'} tightens the decision: ${layered.reasons.filter((x) => !p.reasons.includes(x)).join('; ') || layered.reasons.join('; ')}` }], policy: layered };
    // `allowanceUsd`: the part of `usd` that is pinned allowances (intents.js pinValue), written to the mandate_used entry
    const claim = { id: 'C' + randomBytes(6).toString('hex'), mandate: r.mandate, ...tradeClaimTag(prior), usd: Number(valueUsd) || 0, ...(Number(allowanceUsd) > 0 && { allowanceUsd: round(Number(allowanceUsd)) }), who: p.counterparty, ...(p.agent && { agent: p.agent }), ...(r.tag && typeof r.tag === 'object' && { tag: { rail: String(r.tag.rail ?? ''), payee: String(r.tag.payee ?? '') } }), at: new Date(asked).getTime(), pid: process.pid, until: Date.now() + CLAIM_MS };
    writeClaims([...claims, claim]);
    return { claim: claim.id, mandate: r.mandate, policy: layered };
  });
}

/* ---------------- Safe proposals (LEEWAY_SIGNER=safe-propose) ---------------- */
// A proposal is a request to the Safe owners, not a spend: it is recorded as safe_proposed (its simulated value in `usd`,
// never `valueUsd`, so it counts against no limit) and becomes a spend only when the Safe executes it (settleSafeProposal,
// from signers/safe-propose.js reconcile). Each proposal settles at most once, under the ledger lock, so two processes
// reconciling at the same time cannot record it twice.
const SAFE_TX_RE = /^0x[0-9a-f]{64}$/;
const cleanText = (r) => String(r).replace(CTRL_RE, ' ').slice(0, 160);
// Provisional slots: a proposal being made (signed and posted) holds its nonce and a place under the hourly cap, in a file
// next to the ledger, written under the ledger lock. Dropped when the proposal is recorded or fails; a slot of a crashed
// process lapses after SLOT_MS.
const slotsFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.safe-slots.json');
const SLOT_MS = 5 * 60_000;
function readSlots(live = Date.now()) {
  try { const d = JSON.parse(fs.readFileSync(slotsFile, 'utf8')); return Array.isArray(d.slots) ? d.slots.filter((x) => x && x.until > live && typeof x.id === 'string') : []; } catch { return []; }
}
const writeSlots = (slots) => fs.writeFileSync(slotsFile, JSON.stringify({ slots }));
/**
 * Reserves the next Safe proposal under the ledger lock (LEEWAY_SIGNER=safe-propose). The hourly cap counts recorded
 * proposals and the slots in flight; the nonce is above the Safe's on-chain nonce, every pending nonce the Transaction
 * Service listed, every open recorded proposal of this Safe and every slot in flight for it. Parallel calls, in this or
 * another process, therefore never pass the cap together nor take the same nonce.
 * @returns {{slot: string, nonce: number} | {refused: string}}
 */
export function reserveSafeProposal({ safe, chain, onchainNonce, pendingNonces = [], maxPerHour, now = Date.now() }) {
  const entered = Date.now();
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const t = new Date(now).getTime();
    const slots = readSlots();
    // counted at the time the lock was taken (lockedNow): a proposal another process recorded while this one waited counts
    if (recentSafeProposals(HOUR_MS, lockedNow(now, entered)) + slots.length >= maxPerHour) return { refused: `more than ${maxPerHour} Safe proposals in the last hour (LEEWAY_MAX_TX_PER_HOUR): nothing was proposed` };
    const sf = String(safe).toLowerCase(), base = BigInt(onchainNonce);
    let nonce = base;
    const above = (n) => { try { const b = BigInt(n); if (b >= base && b + 1n > nonce) nonce = b + 1n; } catch { /* not a nonce */ } };
    for (const n of pendingNonces) above(n);
    for (const p of openSafeProposals({ safe: sf, chain })) above(p.nonce);
    for (const x of slots) if (x.safe === sf && x.chain === chain) above(x.nonce);
    const slot = { id: 'S' + randomBytes(6).toString('hex'), safe: sf, chain, nonce: Number(nonce), at: t, pid: process.pid, until: Date.now() + SLOT_MS };
    writeSlots([...slots, slot]);
    return { slot: slot.id, nonce: slot.nonce };
  });
}
/** Drops a provisional slot (the proposal failed). True if it was still held. */
export function releaseSafeSlot(id) {
  if (!id) return false;
  return withLock(() => {
    const all = readSlots();
    const kept = all.filter((x) => x.id !== id);
    if (kept.length !== all.length || fs.existsSync(slotsFile)) writeSlots(kept);
    return kept.length !== all.length;
  });
}
/**
 * Records a Safe transaction proposed to the Safe Transaction Service (not a spend), and drops its provisional slot in the
 * same lock. `block`: the chain's block number read before the proposal was made (reconcile searches the Safe's
 * execution events from there).
 */
export function recordSafeProposal({ safeTxHash, safe, chain, nonce, block = null, slot = null, usd, counterparty = '', decision, reasons = [], action = null, meta, agent = null, trade = null, now = Date.now() }) {
  const h = String(safeTxHash).toLowerCase();
  if (!SAFE_TX_RE.test(h)) throw new Error('safeTxHash must be 0x followed by 64 hex characters');
  const act = normAction(action);
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const at = new Date(now).toISOString();
    const e = appendEntry({ at, day: dayOf(at), kind: 'safe_proposed', safeTxHash: h, safe: String(safe).toLowerCase(), chain: /^[a-z0-9-]{1,32}$/.test(String(chain)) ? String(chain) : '', nonce: Number(nonce), ...(Number.isSafeInteger(block) && block >= 0 && { block }), usd: round(Number(usd) || 0), counterparty: cpText(counterparty), decision: ['allow', 'needs_approval'].includes(decision) ? decision : 'needs_approval', reasons: ledgerReasons(reasons).map(cleanText), ...(Object.keys(act).length && { action: act }), ...cleanMeta(meta), ...agentTag(agent), ...((t) => t && { trade: t })(tradeTag(trade)) });
    if (slot) { const all = readSlots(); const kept = all.filter((x) => x.id !== slot); if (kept.length !== all.length) writeSlots(kept); }
    return e;
  });
}
/** Proposals not settled yet (optionally for one Safe and chain), oldest first. */
export function openSafeProposals({ safe, chain } = {}) {
  const c = readLog();
  return [...c.safeProposed.values()].filter((p) => !c.safeSettled.has(p.safeTxHash) && (!safe || p.safe === String(safe).toLowerCase()) && (!chain || p.chain === chain));
}
/** How many proposals were recorded in the window of `ms` ending at `now` (the hourly transaction limit counts them). */
export function recentSafeProposals(ms = HOUR_MS, now = Date.now()) {
  const t = new Date(now).getTime();
  return [...readLog().safeProposed.values()].filter((p) => { const at = Date.parse(p.at); return at > t - ms && at <= t; }).length;
}
/**
 * Settles a proposal once: outcome 'executed' appends the spend (the proposal's simulated value, counterparty, action and
 * agent, with `safeTx`), 'failed' or 'replaced' a safe_settled entry. Returns the entry, or null when the proposal is
 * unknown or already settled.
 *
 * An executed proposal is a spend of the agent that proposed it, counted against the daily budget of the day it is dated
 * (owner decision): it is dated by `executedAt`, the block time of the Safe's ExecutionSuccess for it (`block`: that
 * block's number), when that time could be read and is plausible: not before the proposal was recorded (allowing
 * SAFE_SKEW_MS of clock skew) and not after `now` (same skew). Otherwise it is dated by the record time. The memo says
 * which, and `safeTx.dated` is 'block' or 'record'. A lying RPC can therefore move a spend at most back to the time it was
 * proposed, never to an earlier day.
 */
const SAFE_SKEW_MS = 10 * 60_000;
export function settleSafeProposal(safeTxHash, { outcome, txHash = null, executedAt = null, block = null, now = Date.now() } = {}) {
  const h = String(safeTxHash).toLowerCase();
  if (!['executed', 'failed', 'replaced'].includes(outcome)) throw new Error(`unknown proposal outcome ${outcome}`);
  const tx = txHash && SAFE_TX_RE.test(String(txHash).toLowerCase()) ? String(txHash).toLowerCase() : null;
  return withLock(() => {
    if (!sync().lines) importLegacy();
    const c = sync();
    const p = c.safeProposed.get(h);
    if (!p || c.safeSettled.has(h)) return null;
    const rec = new Date(now).getTime();
    if (outcome === 'executed') {
      const bt = executedAt == null || executedAt === '' ? NaN : Number(executedAt);
      const blockNo = Number.isSafeInteger(Number(block)) && Number(block) >= 0 ? Number(block) : null;
      const proposed = Date.parse(p.at);
      let dated = 'record', note;
      if (!Number.isFinite(bt)) note = 'dated by the record time: the ExecutionSuccess block time was not readable';
      else if (Number.isFinite(proposed) && bt < proposed - SAFE_SKEW_MS) note = `dated by the record time: the block time read (${new Date(bt).toISOString()}) is before the proposal`;
      else if (bt > rec + SAFE_SKEW_MS) note = `dated by the record time: the block time read (${new Date(bt).toISOString()}) is in the future`;
      else { dated = 'block'; note = `dated by the ExecutionSuccess block time${blockNo != null ? ` (block ${blockNo})` : ''}`; }
      const at = new Date(dated === 'block' ? bt : rec).toISOString();
      return append({ at, valueUsd: Number(p.usd) || 0, counterparty: p.counterparty || '', memo: `safe tx ${tx ?? '(hash unknown)'} on ${p.chain} (proposal ${h.slice(0, 10)}…, executed by the Safe owners; ${note})`, action: p.action, safeTx: { hash: h, ...(tx && { tx }), nonce: p.nonce, safe: p.safe, dated, ...(dated === 'block' && blockNo != null && { block: blockNo }) }, meta: { tool: p.tool, chain: p.chain, asset: p.asset, method: p.method, to: p.to }, agentId: p.agentId ?? null, trade: p.trade });
    }
    const at = new Date(rec).toISOString();
    return appendEntry({ at, day: dayOf(at), kind: 'safe_settled', safeTxHash: h, outcome, ...(tx && { tx }), ...agentTag(p.agentId) });
  });
}

/** Paths of the state files, for `doctor`. */
export const stateFiles = { ledgerLog: logFile, pendingJournal: pendingFile, grantsFile, sessionsFile, intentsFile, ledgerHead: headFile, radarPause: pauseFile };

// `leeway-mcp session suggest` only reads: it never writes the first-start head marker either (a ledger without one is
// refused by it, and the next command that may write creates the marker as before)
// read-only commands: `session suggest` and `watch` (docs/WATCH.md) never write the head marker either
const readOnlyRun = ((process.argv[2] === 'session' || process.argv[2] === 'sessions') && process.argv[3] === 'suggest') || process.argv[2] === 'watch';
if (!readOnlyRun) initHeadMarker();
