// Owner state (1.5.2, "agent-proof"): what the owner set up, anchored when Leeway first runs, and held when it later loosens.
//
// The owner state is: who the owner is (an owner key, or no key with or without the LEEWAY_UNKEYED_OWNER opt-out), which
// Telegram bot and owner chat count as the owner's, the spending limits, and which chains may execute. Before 1.5.2 the
// server trusted whatever it found at start, so an agent that could edit the MCP client config (or replace the owner key
// file) and restart the server could pin its own key, set the opt-out, point Telegram at its own chat or raise a limit,
// silently. Now:
//   - the first server start anchors the owner state in <ledger>.owner.jsonl (next to the ledger) and, for the default
//     ledger, in a copy outside the state folder (anchorstore.js);
//   - a later start that finds the same or a stricter state records it and goes on (tightening is free);
//   - a start that finds a LOOSER state (another owner key, the key removed, the opt-out set, Telegram added or changed, a
//     limit raised, a chain added) keeps the anchored state in force, records the change as held (in the owner state
//     file and as an `owner_change_held` entry in the ledger), says so on every start and in `doctor` (✗), and asks the
//     Telegram owner chat to confirm it. It takes effect only when confirmed: signed with the anchored owner key
//     (`leeway-mcp owner-key confirm <id>`, the owner passphrase) or pressed in the anchored Telegram owner chat;
//   - one exception: the first owner key of an install that has neither a key nor a Telegram owner chat is accepted at once
//     (there is no secret to check it against: whoever creates the first owner key is the owner), loudly: an
//     `owner_key_anchored` ledger entry, a WARNING and a doctor row;
//   - with the opt-out anchored (a throwaway demo), nothing is protected anyway: changes are recorded with a WARNING.
//
// What this is not: a boundary against an agent that runs as the same OS user and rewrites the owner state file, its copy
// and the ledger (or points Leeway at a fresh state folder): that is detected only as a re-anchor (a WARNING, a doctor
// row, an `owner_state_anchored` ledger entry and a Telegram message when the ledger already has entries). A record it
// appends that Leeway never writes (a setting of the wrong type or out of range: invalidSetting) is ignored and set aside
// with a WARNING; one Leeway could have written still needs the owner key or Telegram owner chat to move the state.
// OS-user or container isolation is the boundary (docs/ISOLATION.md, docs/AGENT_PROOF.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { forEachLedgerLine } from './ledgerscan.js';
import { policy, recordEvent, stateFiles, HWM_ON, withLock, recordOwnerReset, microDailyDefault, reservationTtlMs, setReservationTtlSeconds, RESERVATION_TTL_DEFAULT_SECONDS, ANCHORED_RANGES, inAnchoredRange, setOwnerKnownFilter, ledgerOnlySetupRecords, recordSetupAcknowledgement, recordOlderAcknowledgement, ledgerTipNow, ledgerRewind, ledgerMarkState, ensureLedgerMarker, LEDGER_MARK } from './policy.js';
import { execution } from './wallet.js';
import { CHAINS } from './data.js';
import { readAnchors, writeOwnerCopy, anchorFiles, anchorDirs, resetAnchorCopies, acceptResetCopies } from './anchorstore.js';
import { ownerRecordBy } from './upstreams.js';
import {
  configuredOwnerKeyB64, unkeyedOptOutConfiguredNow, parseOwnerPublicKey, setTrustedOwner, setOwnerChain, ownerKeyFingerprint, UNKEYED_ENV, UNKEYED_VALUE,
  verifyOwnerSigBy, proofFor,
} from './owner.js';
// an import cycle (ownertrust.js imports this module): neither uses the other's bindings while it is evaluated
import { ownerTrust, probationMayConfirm, recordedBreaker } from './ownertrust.js';
import { PROBATION_WHY, PROBATION_HOW } from './probation.js';
import { printableText } from './teamlog.js';
import { breakerConfigured, breakerStateOf, breakerStateInvalid, breakerLooser, breakerStricter, breakerCarry, breakerKnown, applyBreakerState, breakerSummary } from './breaker.js';
import { tradingStateOf, tradingStateInvalid, tradingLooser, tradingStricter } from './trading-core.js';
import { tradingConfigured, applyTradingState, TRADE_KEYS } from './trading.js';
import { reduceStateConfigured, reduceLooserOf, reduceStricterOf, reduceStateInvalid, applyReduceState, REDUCE_KEYS } from './reduceonly.js';
import { ledgerOwnerSafety, ledgerOwnerTrust } from './policy.js';
import { configErrors } from './config.js';
import { parseDelay, formatDelay, delayStateInvalid, delayOf, whenText, DELAY_ENV } from './ownersafety-core.js';
import { clampState, locksOf, lockedItems, rulesFor, parseUntil, signLock, rulesText, LOCK_ID_RE } from './policylock.js';
// LEEWAY_LOOSEN_DELAY (1.15, docs/LOOSEN_DELAY.md), as this process configures it; an invalid value is a configuration
// error (the server refuses to start) and reads as off here
const DELAY_CFG = parseDelay(process.env[DELAY_ENV]);
if (DELAY_CFG.error) configErrors.push(DELAY_CFG.error);

const env = process.env;
const ledgerLog = stateFiles.ledgerLog;
// this package's version, named in advice that must not run an older leeway-mcp (a 1.5.2 `owner-key confirm` of a micro
// daily cap raise is kept again at the next start: review r2, F3-2)
const VERSION = (() => { try { return String(JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? ''); } catch { return ''; } })();
const THIS_CLI = /^\d+\.\d+\.\d+$/.test(VERSION) ? `npx -y leeway-mcp@${VERSION}` : 'leeway-mcp';
export const ownerStateFile = path.join(path.dirname(ledgerLog), path.basename(ledgerLog, path.extname(ledgerLog)) + '.owner.jsonl');
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const stateHash = (s) => sha(canonical(s));
export const changeId = (from, to) => `C${sha(`${from}:${to}`).slice(0, 16).toUpperCase()}`;
const fp = (b64) => { try { return ownerKeyFingerprint(b64).slice(0, 23); } catch { return '?'; } };

// limits where a lower value is stricter, with the setting that sets them
export const LOWER = {
  dailyLimitUsd: 'LEEWAY_DAILY_LIMIT_USD', perTxLimitUsd: 'LEEWAY_PER_TX_LIMIT_USD', hardCapUsd: 'LEEWAY_HARD_CAP_USD',
  microAllowanceUsd: 'LEEWAY_MICRO_ALLOWANCE_USD', maxTxPerHour: 'LEEWAY_MAX_TX_PER_HOUR', maxMicroPerHour: 'LEEWAY_MAX_MICRO_PER_HOUR',
  grantMaxHours: 'LEEWAY_GRANT_MAX_HOURS', grantMaxUsd: 'LEEWAY_GRANT_MAX_USD', sessionMaxHours: 'LEEWAY_SESSION_MAX_HOURS',
  sessionDailyCapUsd: 'LEEWAY_SESSION_DAILY_CAP_USD', intentMaxHours: 'LEEWAY_INTENT_MAX_HOURS', intentMaxUsd: 'LEEWAY_INTENT_MAX_USD',
  intentDailyCapUsd: 'LEEWAY_INTENT_DAILY_CAP_USD', microDailyUsd: 'LEEWAY_MICRO_DAILY_USD',
};
// settings where a HIGHER value is stricter (1.6.0), with the setting and the default. A state holds the field only when
// it differs from the default, so an owner state anchored by 1.5.x (which has no such field) is neither looser nor
// tighter than a 1.6.0 start with the default, and two such processes on one state folder do not record changes back and
// forth. A record this version writes lists these fields in `knows` (KNOWS): there a missing field is the default. A
// record without `knows` (written by 1.5.x, which cannot have changed a setting it does not know) inherits the accepted
// value instead (inheritMissing), so a 1.5.x start never drops a TTL the owner raised.
// LEEWAY_RESERVATION_TTL_SECONDS: a lower value lets an unsettled authorized maximum stop counting sooner (a loosening,
// held); added on the owner's behalf in the 1.5.2 merge (docs/releases/v1.6.0.md).
export const HIGHER = { reservationTtlSeconds: { env: 'LEEWAY_RESERVATION_TTL_SECONDS', def: RESERVATION_TTL_DEFAULT_SECONDS } };
const higherOf = (l, k) => { const v = l?.[k]; return typeof v === 'number' && Number.isFinite(v) ? v : HIGHER[k].def; };
// switches where ON is stricter (1.11), with the setting. A state holds the field (true) only when it is on, so an owner
// state anchored by an older version (which has no such field) and a 1.11 start with the setting off read the same, and
// processes of both versions on one state folder record nothing back and forth while it is off. Turning one off is a held
// loosening (looser), turning it on is a tightening (free). A record of an older version (its `knows` does not name the
// field) inherits the accepted value (inheritMissing), so a start of an older version never turns it off; such a version
// does not enforce the setting either, it only carries it in the state. Any value but `false` reads as on (flagOn: a
// record Leeway never writes only ever reads stricter), and none is set aside for its value, so every version takes the
// same records as before and agrees on the owner state head.
export const FLAGS = { allowlistParties: { env: 'LEEWAY_ALLOWLIST_PARTIES' } };
export const flagOn = (l, k) => Boolean(l && typeof l === 'object' && Object.hasOwn(l, k) && l[k] !== false);
// the fields a record of this version leaves out at their default (its `knows`), and the ones a record may name there
// 1.11: `limits.breaker` too (the circuit breaker, held only while on: a record of this version without it has it off),
// and the 1.11 switches (FLAGS). The v3 decision signature binds only the fields 1.6.0 to 1.10 know (KNOWS_V3, the same
// as LEGACY_KNOWS), so those versions still verify a decision this version writes; v4 binds every field of `knows`
// (decisionKnows). The circuit breaker's proof is its own signature (breakerPayload, proof.sigBreaker: v4-shaped, it binds
// the held record and its `knows`): a looser breaker that is still on is taken with a valid one alone (keepBreaker), and
// sig4 matters only for removing the breaker entirely, as a missing field is inherited unless a v4 proves it (inheritMissing;
// red team 1.11 owner state, F-3)
export const KNOWS_V3 = Object.keys(HIGHER).map((k) => `limits.${k}`);
// 1.14: `limits.trading` (the trading limits, docs/TRADING_LIMITS.md; held only while one is set: a record of this version
// without it has none set). A record or a confirmation of an older version does not name it: the field is inherited
// (inheritMissing) and never loosened by such a confirmation (keepTrading)
// 1.15: `limits.reduce` (the reduce-only exit list and base assets, docs/STOP.md "Reduce-only"), the same way: held only
// while one is set, inherited from an older version's record, never loosened by its confirmation (keepReduce)
// 1.15: `limits.loosenDelaySeconds` (LEEWAY_LOOSEN_DELAY, docs/LOOSEN_DELAY.md), the same way (keepDelay). Not in HIGHER:
// KNOWS_V3 must not change
export const KNOWS = [...[...Object.keys(HIGHER), ...Object.keys(FLAGS)].map((k) => `limits.${k}`), 'limits.breaker', 'limits.trading', 'limits.reduce', 'limits.loosenDelaySeconds'];
// what 1.6.0 to 1.10 name in `knows` (their KNOWS): a decision they sign binds only these (decisionKnows)
export const LEGACY_KNOWS = Object.freeze(['limits.reservationTtlSeconds']);
const knownOf = (r) => (Array.isArray(r?.knows) ? r.knows.filter((x) => KNOWS.includes(x)) : []);
const NEW_RECIPIENT_ORDER = ['deny', 'approve', 'off']; // strictest first
// caps whose default is the daily limit (policy.js)
const DERIVED = ['grantMaxUsd', 'sessionDailyCapUsd', 'intentMaxUsd', 'intentDailyCapUsd'];
// An allowlist that two owner states share nothing of: matches no counterparty (an empty list would mean "any")
export const NO_COUNTERPARTY = '!none';

/** Telegram identity: a hash of the owner chat id and of the key derived from the bot token (never the token), or null. */
export function telegramIdentity(e = env) {
  const token = String(e.LEEWAY_TELEGRAM_BOT_TOKEN ?? '').trim(), chat = String(e.LEEWAY_TELEGRAM_CHAT_ID ?? '').trim();
  if (!token || !chat) return null;
  const k = crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(token).digest('base64');
  return sha(`leeway-tg-id/v1:${chat}:${k}`).slice(0, 32);
}
// the Telegram attestation of `payload` with the bot token in this process's environment (owner.js attestTelegram, without
// its trust flag: confirmations are checked against the anchored identity here)
const tgAttest = (payload) => {
  const token = String(env.LEEWAY_TELEGRAM_BOT_TOKEN ?? '');
  if (!token) return null;
  const k = crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(token).digest();
  return crypto.createHmac('sha256', k).update(canonical(payload)).digest('base64');
};

let configured = null; // the state as configured when this process first looked (before applyOwnerState changed anything)
/** The owner state as this process's settings configure it. */
export function configuredState() {
  if (configured) return configured;
  configured = stateWithKey(configuredOwnerKeyB64());
  return configured;
}
/**
 * The owner state these settings configure with owner key `keyB64` in force (base64 SPKI): what the next start sees right
 * after `owner-key init` made it. Read only (evaluateOwnerState `configuredAs`): never anchored or recorded.
 */
export const configuredStateWithKey = (keyB64) => stateWithKey(keyB64);
/**
 * What the next server start does with an owner key created now (`owner-key init`), from `ev` (an evaluateOwnerState
 * this process made with its own settings): 'probation' (the owner state was anchored without an owner key, or nothing is
 * anchored yet but the start would anchor on a used ledger or after an owner-state reset), 'confirmed' (nothing is
 * anchored yet and the start would confirm the key: a brand-new state folder, or one holding only stops), or null (an
 * owner key is already anchored, or there is no evaluation). Read only. When nothing is anchored, the next start is
 * evaluated as doctor does it, with the configured state as it is with that key (`keyB64`, or a throwaway key when none
 * exists yet: the outcome depends on the ledger and the owner state, not on which new key it is). A check that throws
 * answers 'probation' (the strict reading). Shared by owner-key init, stop / resume and doctor (hands-on review 1.10.0
 * L1; wave 6: the stop advice read the in-memory anchor of a brand-new folder as "Leeway already ran").
 */
export function newKeyOutlook(ev, keyB64 = null) {
  const acc = ev?.accepted ?? null;
  if (!acc || acc.owner?.mode === 'key') return null;
  if (!ev.anchoredNow) return 'probation';
  try {
    const key = keyB64 ?? crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const next = evaluateOwnerState({ configuredAs: configuredStateWithKey(key) });
    return ownerTrust({ records: next.records }).probation === true ? 'probation' : 'confirmed';
  } catch { return 'probation'; }
}
function stateWithKey(key) {
  const lim = {};
  for (const k of Object.keys(LOWER)) if (policy[k] != null) lim[k] = Number(policy[k]);
  // the micro daily cap (1.5.3): its default follows the owner mode (the daily limit with a key or the opt-out, $5 without
  // either); `microDailyDefault`
  // says it was not set, so a default that moves with an owner key or the daily limit is not a loosening of its own
  lim.microDailyUsd = policy.microDailyUsd ?? microDailyDefault(!key && !unkeyedOptOutConfiguredNow(), Number(policy.dailyLimitUsd));
  lim.microDailyDefault = policy.microDailyUsd == null;
  lim.requireApproval = Boolean(policy.requireApproval);
  lim.counterpartyLimits = Object.fromEntries(Object.entries(policy.counterpartyLimits ?? {}).sort());
  lim.allowlist = [...new Set(policy.allowlist ?? [])].sort();
  lim.denylist = [...new Set(policy.denylist ?? [])].sort();
  lim.newRecipient = policy.newRecipient ?? 'off';
  for (const k of Object.keys(FLAGS)) if (policy[k] === true) lim[k] = true;
  const ttl = Math.round(reservationTtlMs() / 1000);
  if (ttl !== HIGHER.reservationTtlSeconds.def) lim.reservationTtlSeconds = ttl;
  // the circuit breaker (1.11), as configured here (before the owner state applied the anchored one): only while it is on
  const brk = breakerStateOf(breakerConfigured);
  if (brk) lim.breaker = brk;
  // the trading limits (1.14), as configured here: only while one is set
  const trd = tradingStateOf(tradingConfigured);
  if (trd) lim.trading = trd;
  // the reduce-only exit list (1.15), as configured here: only while one is set
  const red = reduceStateConfigured();
  if (red) lim.reduce = red;
  // the loosen delay (1.15), as configured here: only while it is on
  if (DELAY_CFG.seconds > 0) lim.loosenDelaySeconds = DELAY_CFG.seconds;
  return {
    v: 1,
    owner: key ? { mode: 'key', key } : { mode: unkeyedOptOutConfiguredNow() ? 'opt-out' : 'strict', key: null },
    telegram: telegramIdentity(),
    limits: lim,
    execution: { enabled: Boolean(execution.enabled), chains: [...new Set(execution.chains)].sort() },
  };
}

// The micro daily cap of state `s` is at its default: not set (`microDailyDefault`) and equal to the default that the
// state's own owner mode and daily limit imply. The flag alone is not taken as proof: a record carries it, and an older
// record inherits it (inheritMissing), so a value the flag calls a default is checked against the default itself.
export function microAtDefault(s) {
  const l = s?.limits ?? {};
  return l.microDailyDefault === true && l.microDailyUsd != null && l.microDailyUsd === microDailyDefault(s.owner?.mode === 'strict', Number(l.dailyLimitUsd));
}
// `acc` with the owner `owner`: a micro daily cap at its default follows the owner mode (an adoption, see adoptable)
function withOwner(acc, owner) {
  const s = { ...acc, owner };
  if (microAtDefault(acc)) s.limits = { ...acc.limits, microDailyUsd: microDailyDefault(owner.mode === 'strict', Number(acc.limits.dailyLimitUsd)) };
  return s;
}

/** How state `b` is looser than `a`, as sentences (empty when it is the same or stricter in every part). */
export function looser(a, b) {
  const out = [];
  const A = a.owner, B = b.owner;
  if (A.mode === 'strict' && B.mode === 'opt-out') out.push(`${UNKEYED_ENV}=${UNKEYED_VALUE} was set (owner actions without an owner key)`);
  if (A.mode === 'strict' && B.mode === 'key') out.push(`an owner key appeared (${fp(B.key)})`);
  if (A.mode === 'key' && B.mode === 'key' && A.key !== B.key) out.push(`the owner key changed from ${fp(A.key)} to ${fp(B.key)}`);
  if (A.mode === 'key' && B.mode !== 'key') out.push(`the owner key ${fp(A.key)} was removed${B.mode === 'opt-out' ? ` and ${UNKEYED_ENV}=${UNKEYED_VALUE} was set` : ''}`);
  if ((a.telegram ?? null) !== (b.telegram ?? null)) out.push(a.telegram == null ? 'a Telegram bot and owner chat appeared' : b.telegram == null ? 'the Telegram owner chat was removed' : 'the Telegram bot or owner chat changed');
  const la = a.limits ?? {}, lb = b.limits ?? {};
  for (const [k, name] of Object.entries(LOWER)) {
    const x = la[k], y = lb[k];
    if (x == null && y == null) continue;
    // a cap that follows the daily limit in both states (its default) moves with it: the daily line says it (review P3-3)
    if (DERIVED.includes(k) && x === la.dailyLimitUsd && y === lb.dailyLimitUsd) continue;
    // the micro daily cap at its default in both states moves with the owner key and the daily limit, whose own changes are
    // held or (the first owner key of an install with no key and no Telegram) adopted (1.5.3). Both values must be the
    // defaults their own states imply (microAtDefault): a record that only says "default" is compared like any other
    // A default that rises with the owner mode (no key, $5, to a key or the opt-out, the daily limit) is said with the owner
    // change it comes with, so the owner sees it before confirming it (review r2, F3-5)
    if (k === 'microDailyUsd' && microAtDefault(a) && microAtDefault(b)) {
      if (A.mode !== B.mode && y > x) out.push(`${name} ${x} -> ${y} (its default, which follows the owner key)`);
      continue;
    }
    if (x != null && (y == null || y > x)) out.push(`${name} ${x} -> ${y ?? 'unset'}`);
  }
  for (const [k, { env: name }] of Object.entries(HIGHER)) {
    const x = higherOf(la, k), y = higherOf(lb, k);
    if (y < x) out.push(`${name} ${x} -> ${y}`);
  }
  if (la.requireApproval && !lb.requireApproval) out.push('LEEWAY_REQUIRE_APPROVAL true -> false');
  for (const [n, v] of Object.entries(la.counterpartyLimits ?? {})) {
    const w = lb.counterpartyLimits?.[n];
    if (w == null || w > v) out.push(`LEEWAY_COUNTERPARTY_LIMITS ${n} $${v ?? 0} -> ${w == null ? 'none' : `$${w}`}`);
  }
  const gone = (la.denylist ?? []).filter((x) => !(lb.denylist ?? []).includes(x));
  if (gone.length) out.push(`LEEWAY_DENYLIST lost ${gone.slice(0, 3).join(', ')}${gone.length > 3 ? ` (+${gone.length - 3})` : ''}`);
  const al = la.allowlist ?? [], bl = lb.allowlist ?? [];
  if (al.length && !bl.length) out.push('LEEWAY_ALLOWLIST was removed');
  else if (al.length) { const add = bl.filter((x) => !al.includes(x)); if (add.length) out.push(`LEEWAY_ALLOWLIST gained ${add.slice(0, 3).join(', ')}${add.length > 3 ? ` (+${add.length - 3})` : ''}`); }
  const ra = NEW_RECIPIENT_ORDER.indexOf(la.newRecipient ?? 'off'), rb = NEW_RECIPIENT_ORDER.indexOf(lb.newRecipient ?? 'off');
  if (rb > ra) out.push(`LEEWAY_NEW_RECIPIENT ${la.newRecipient} -> ${lb.newRecipient}`);
  // the circuit breaker (1.11): off after on, a count or amount raised, a window shortened, a signal dropped
  out.push(...breakerLooser(la.breaker, lb.breaker));
  // the trading limits (1.14): one removed, a router or a token added, a cap or a loss limit raised
  out.push(...tradingLooser(la.trading, lb.trading));
  // the reduce-only exit list (1.15): an exit added or widened, a base asset added
  out.push(...reduceLooserOf(la.reduce, lb.reduce));
  // the loosen delay (1.15): shortened or turned off (it then waits the old delay, once confirmed)
  if (delayOf(lb) < delayOf(la)) out.push(`${DELAY_ENV} ${formatDelay(delayOf(la))} -> ${formatDelay(delayOf(lb))}`);
  for (const [k, { env: name }] of Object.entries(FLAGS)) if (flagOn(la, k) && !flagOn(lb, k)) out.push(`${name} on -> off`);
  const ea = a.execution ?? { enabled: false, chains: [] }, eb = b.execution ?? { enabled: false, chains: [] };
  if (!ea.enabled && eb.enabled) out.push('LEEWAY_EXECUTION off -> on');
  const addc = (eb.chains ?? []).filter((c) => !(ea.chains ?? []).includes(c));
  if (eb.enabled && addc.length) out.push(`LEEWAY_EXECUTION_CHAINS gained ${addc.map((c) => `${c}${CHAINS[c]?.testnet ? '' : ' (not a testnet)'}`).join(', ')}`);
  return out;
}

/**
 * What a change from `a` (anchored) to `b` makes known to the owner beyond what `a` does: a budget for a counterparty `a`
 * has none for, or an allowlist where `a` has none. Both only restrict spending (stricterOf applies them at once), but a
 * budgeted or allowlisted address counts as known to the owner (policy.js configKnownAddresses: exempt from
 * LEEWAY_NEW_RECIPIENT and never a look-alike), so a change that adds one is held until the owner confirms it (round 1,
 * 72). Not part of looser(): the fold still takes a "tightened" record that has one (as older versions wrote them), so
 * every version reads the same records; this version holds such a change (evaluateOwnerState) instead of recording it.
 */
// what confirming a knownGained change does (1.9.1; red team rt-110 E-1): an entry counts as known only from the
// environment or a trusted config file (policy.js configKnownNames), never from a file Leeway does not trust
const KNOWN_IF = 'once this change is confirmed, an entry set in the environment (the MCP client config) or in a config file Leeway trusts counts as known to the owner, with no new-recipient or look-alike check; one from a config file it does not trust (every config file on Windows) never does, confirmed or not';
export function knownGained(a, b) {
  const la = a?.limits ?? {}, lb = b?.limits ?? {}, out = [];
  const list = (v) => (Array.isArray(v) ? v : []);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const newBudgets = Object.keys(obj(lb.counterpartyLimits)).filter((n) => !Object.hasOwn(obj(la.counterpartyLimits), n));
  if (newBudgets.length) out.push(`LEEWAY_COUNTERPARTY_LIMITS gained ${newBudgets.slice(0, 3).join(', ')}${newBudgets.length > 3 ? ` (+${newBudgets.length - 3})` : ''} (the budget applies now; ${KNOWN_IF})`);
  const al = list(la.allowlist), bl = list(lb.allowlist);
  if (!al.length && bl.length) out.push(`LEEWAY_ALLOWLIST set (it was empty) to ${bl.slice(0, 3).join(', ')}${bl.length > 3 ? ` (+${bl.length - 3})` : ''} (the allowlist applies now; ${KNOWN_IF})`);
  return out;
}
/** What a change from `a` to `b` needs the owner for: looser() and knownGained(). */
const heldItems = (a, b) => [...looser(a, b), ...knownGained(a, b)];

/** The state in force while `b` (configured) waits for confirmation against `a` (anchored): the stricter of each part. */
export function stricterOf(a, b) {
  const la = a.limits ?? {}, lb = b.limits ?? {};
  const lim = {};
  for (const k of Object.keys(LOWER)) {
    if (la[k] == null && lb[k] == null) continue;
    lim[k] = la[k] == null ? lb[k] : lb[k] == null ? la[k] : Math.min(la[k], lb[k]);
  }
  if (la.microDailyDefault != null || lb.microDailyDefault != null) lim.microDailyDefault = la.microDailyDefault !== false && lb.microDailyDefault !== false;
  for (const k of Object.keys(HIGHER)) { const v = Math.max(higherOf(la, k), higherOf(lb, k)); if (v !== HIGHER[k].def) lim[k] = v; }
  lim.requireApproval = Boolean(la.requireApproval || lb.requireApproval);
  const cp = { ...(lb.counterpartyLimits ?? {}) };
  for (const [n, v] of Object.entries(la.counterpartyLimits ?? {})) cp[n] = cp[n] == null ? v : Math.min(cp[n], v);
  lim.counterpartyLimits = Object.fromEntries(Object.entries(cp).sort());
  lim.denylist = [...new Set([...(la.denylist ?? []), ...(lb.denylist ?? [])])].sort();
  const al = la.allowlist ?? [], bl = lb.allowlist ?? [];
  lim.allowlist = !al.length ? bl : !bl.length ? al : (() => { const both = al.filter((x) => bl.includes(x)); return both.length ? both : [NO_COUNTERPARTY]; })();
  lim.newRecipient = NEW_RECIPIENT_ORDER[Math.min(NEW_RECIPIENT_ORDER.indexOf(la.newRecipient ?? 'off'), NEW_RECIPIENT_ORDER.indexOf(lb.newRecipient ?? 'off'))] ?? 'deny';
  const brk = breakerStricter(la.breaker, lb.breaker);
  if (brk) lim.breaker = brk;
  const trd = tradingStricter(la.trading, lb.trading);
  if (trd) lim.trading = trd;
  const red = reduceStricterOf(la.reduce, lb.reduce);
  if (red) lim.reduce = red;
  const dl = Math.max(delayOf(la), delayOf(lb));
  if (dl > 0) lim.loosenDelaySeconds = dl;
  for (const k of Object.keys(FLAGS)) if (flagOn(la, k) || flagOn(lb, k)) lim[k] = true;
  const ea = a.execution ?? { enabled: false, chains: [] }, eb = b.execution ?? { enabled: false, chains: [] };
  const ownerLooser = looser({ ...a, telegram: null, limits: {}, execution: { enabled: true, chains: [] } }, { ...b, telegram: null, limits: {}, execution: { enabled: true, chains: [] } }).length > 0;
  return {
    v: 1,
    owner: ownerLooser ? a.owner : b.owner,
    telegram: a.telegram ?? null,
    limits: lim,
    execution: { enabled: Boolean(ea.enabled && eb.enabled), chains: (eb.chains ?? []).filter((c) => (ea.chains ?? []).includes(c)) },
  };
}

/**
 * The first setting of state `s` that is not one Leeway writes, as `limits.<name>` or `execution.<name>`, or null: an anchored
 * number (ANCHORED_RANGES in policy.js, the range the setting is read with) out of its range or of another type, a flag that
 * is not a boolean, a list that is not a list of strings (the allowlist, the denylist, the execution chains), a
 * new-recipient mode Leeway does not know, or a counterparty budget that is not a finite number from 0. A record with one
 * is never accepted, whatever its kind (1.6.0 review: a value the settings cannot
 * hold would otherwise be compared as a stricter one and then not be put in force). A setting the state lacks is not
 * checked here (inheritMissing). 1.5.3 applies the same rule with the same ranges (ANCHORED_RANGES, the reservation TTL
 * included), so both take the same records and agree on the owner state head. A record without `knows` is checked like
 * any other, its reservation TTL included: reading that TTL from the accepted state first (as readState does for a valid
 * one) would take a record 1.5.3 sets aside, and the two would part on the head (1.5.3 review r3, R3-1).
 */
export function invalidSetting(s, { breaker = true } = {}) {
  const l = s?.limits;
  if (!l || typeof l !== 'object' || Array.isArray(l)) return 'limits';
  for (const k of Object.keys(ANCHORED_RANGES)) if (k in l && !inAnchoredRange(k, l[k])) return `limits.${k}`;
  for (const k of ['requireApproval', 'microDailyDefault']) if (k in l && typeof l[k] !== 'boolean') return `limits.${k}`;
  for (const k of ['allowlist', 'denylist']) if (k in l && !(Array.isArray(l[k]) && l[k].every((x) => typeof x === 'string'))) return `limits.${k}`;
  if ('newRecipient' in l && !NEW_RECIPIENT_ORDER.includes(l.newRecipient)) return 'limits.newRecipient';
  // the circuit breaker (1.11): every threshold inside the breaker's own range (breaker.js). An anchor with another value
  // is set aside. A later record with one is not (`breaker: false`, fold): 1.10 and earlier do not read the field and take
  // it, so this version takes it too and keeps the breaker in force for that field (breakerRead: an invalid value never
  // changes the breaker), on the same head (red team 1.11 owner state round 2, G-1)
  if (breaker && 'breaker' in l && breakerStateInvalid(l.breaker)) return 'limits.breaker';
  // the trading limits (1.14), as for the breaker: an anchor with a value Leeway never writes is set aside, a later record
  // with one is read with the trading limits in force (breakerRead)
  if (breaker && 'trading' in l && tradingStateInvalid(l.trading)) return 'limits.trading';
  // the reduce-only exit list (1.15), the same way
  if (breaker && 'reduce' in l && reduceStateInvalid(l.reduce)) return 'limits.reduce';
  // the loosen delay (1.15), the same way
  if (breaker && 'loosenDelaySeconds' in l && delayStateInvalid(l.loosenDelaySeconds)) return 'limits.loosenDelaySeconds';
  if ('counterpartyLimits' in l) {
    const c = l.counterpartyLimits;
    // null (JSON's spelling of a number too large to be one: 1.5.2 read a budget of hundreds of digits as Infinity and
    // recorded it so) is accepted and applied as $0, the strictest (applyOwnerState), like 1.5.x compares it: ignoring the
    // record would leave this version on another owner state head than the 1.5.x that wrote it (1.6.0 re-review P2-2)
    if (!c || typeof c !== 'object' || Array.isArray(c) || Object.values(c).some((v) => !(v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0)))) return 'limits.counterpartyLimits';
  }
  const e = s?.execution;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'execution';
  if ('enabled' in e && typeof e.enabled !== 'boolean') return 'execution.enabled';
  if ('chains' in e && !(Array.isArray(e.chains) && e.chains.every((x) => typeof x === 'string'))) return 'execution.chains';
  return null;
}
const validShape = (s) => s && typeof s === 'object' && s.owner && ['key', 'strict', 'opt-out'].includes(s.owner.mode)
  && (s.owner.mode !== 'key' || Boolean(parseOwnerPublicKey(s.owner.key))) && s.limits && typeof s.limits === 'object' && s.execution && typeof s.execution === 'object';
const validState = (s) => Boolean(validShape(s)) && !invalidSetting(s);
// a record after the anchor: its circuit breaker is not checked here (breakerRead decides how it reads: G-1)
const validRecord = (s) => Boolean(validShape(s)) && !invalidSetting(s, { breaker: false });
// why a record's state is not valid, for the list of ignored records
const invalidWhy = (s, o) => (validShape(s) && invalidSetting(s, o) ? `a setting out of range or of the wrong type (${invalidSetting(s, o)})` : null);
/**
 * Record state `s` as this version reads it after `acc` for the circuit breaker (1.11, red team 1.11 owner state round 2,
 * G-1): a `limits.breaker` that is not a valid breaker (null, false, {on: false}, a threshold missing: breakerStateInvalid)
 * is a value Leeway never writes, and anything running as the OS user can write one into a record that needs no proof (a
 * tightening). 1.10 and earlier do not read the field and take the record, so this version takes it too, on the same
 * head, but reads that field as the breaker in force in `acc` (on as it was, or off where it was off): an invalid value
 * never changes the breaker, never loosens it. {state, bad}
 */
function breakerRead(acc, s) {
  const l = s?.limits;
  if (!l || typeof l !== 'object') return { state: s, bad: false, tradingBad: false, reduceBad: false, delayBad: false };
  const bad = 'breaker' in l && breakerStateInvalid(l.breaker), tradingBad = 'trading' in l && Boolean(tradingStateInvalid(l.trading));
  const reduceBad = 'reduce' in l && Boolean(reduceStateInvalid(l.reduce)), delayBad = 'loosenDelaySeconds' in l && Boolean(delayStateInvalid(l.loosenDelaySeconds));
  if (!bad && !tradingBad && !reduceBad && !delayBad) return { state: s, bad: false, tradingBad: false, reduceBad: false, delayBad: false };
  const lim = { ...l };
  // the trading limits (1.14) and the reduce-only exit list (1.15) the same way: an invalid value reads as the one in
  // force in `acc`
  for (const [k, b] of [['breaker', bad], ['trading', tradingBad], ['reduce', reduceBad], ['loosenDelaySeconds', delayBad]]) {
    if (!b) continue;
    if (acc?.limits && typeof acc.limits === 'object' && k in acc.limits) lim[k] = acc.limits[k];
    else delete lim[k];
  }
  return { state: { ...s, limits: lim }, bad, tradingBad, reduceBad, delayBad };
}
const DELAY_NOT_READ = ' (a loosen delay Leeway never writes is not read; kept: limits.loosenDelaySeconds)';
export const DELAY_NOT_READ_ITEM = 'the loosen delay in this change is not a value Leeway writes: it is not read, and the delay in force stays as it is';
const REDUCE_NOT_READ = ' (a reduce-only exit list Leeway never writes is not read; kept: limits.reduce)';
export const REDUCE_NOT_READ_ITEM = 'the reduce-only exit list in this change is not a value Leeway writes: it is not read, and the exit list in force stays as it is';
const TRADING_NOT_READ = ' (a trading limits value Leeway never writes is not read; kept: limits.trading)';
export const TRADING_NOT_READ_ITEM = 'the trading limits in this change are not a value Leeway writes: they are not read, and the trading limits in force stay as they are';
// how a record whose breaker breakerRead did not read is said in the history (KEPT_NAMES reads `limits.breaker` in it)
const BREAKER_NOT_READ = ' (a circuit breaker value Leeway never writes is not read; kept: limits.breaker)';
// the item a held change with such a value lists, so the owner sees it before confirming (G-1)
export const BREAKER_NOT_READ_ITEM = 'the circuit breaker in this change is not a value Leeway writes: it is not read, and the circuit breaker in force stays as it is';
/**
 * What an owner signs (or the Telegram owner chat attests) to confirm or reject a held change. Bound to the one `held`
 * record it answers: its random nonce and the chain head (`base`) the change was held at, so a confirmation is used once
 * and never again after the owner state moved on (a replayed confirmation is ignored: hands-on review 1.5.2, P2-c).
 *
 * v3 (1.6.0) also binds the held record's `knows` (the fields it leaves out at their default, see HIGHER): with it the
 * owner signs how the change reads, not only its hashes. A decision this version writes on a record with `knows` names the
 * same `knows` and carries both signatures: v3 in `proof.sig3`, and v2 in `proof.sig` for 1.5.x, which checks that one and
 * does not read `knows`. A decision that names `knows` is checked with v3 only, and must name the held record's. A
 * decision without `knows` (1.5.x writes no other: its CLI and its Telegram button, also on a record 1.6.0 held) is checked
 * with v2 and read as 1.5.x reads it (readState): every setting the state lacks is inherited, and a setting 1.5.x does not
 * know never ends up looser than the accepted one (keepUnknown). So 1.6.0 takes the records 1.5.x takes, and the owner
 * state head the ledger recorded matches. A v2 signature binds the state hash, not what the confirming version showed:
 * keepUnknown covers the settings 1.5.x does not know (the reservation TTL, 1.6.0 final review F2), and keepUnshown
 * (below) the micro daily cap, which 1.5.3 shows and 1.5.2 does not. A decision without a valid `proof.sigShows` (1.5.2
 * writes none) never loosens the micro daily cap; 1.5.3 reads it the same way, on the same head (re-review P2-1).
 */
const knowsOf = (r) => [...new Set(knownOf(r))].sort();
// the `knows` a v3 signature binds: the fields 1.6.0 to 1.10 know (they verify it with their own KNOWS)
const knowsOf3 = (r) => knowsOf(r).filter((x) => KNOWS_V3.includes(x));
const legacyOf = (k) => k.filter((x) => LEGACY_KNOWS.includes(x));
// v4 (1.11) binds every field of `knows`, the 1.11 switches (FLAGS) included; v3 binds the ones 1.6.0 to 1.10 know
// (LEGACY_KNOWS), as they sign it: their KNOWS filters the held record's `knows`. A decision this version writes carries
// both (sig4 and sig3), so 1.6.0 to 1.10 take it too (decisionKnows)
const extraKnows = (k) => k.some((x) => !LEGACY_KNOWS.includes(x));
export const changePayload = (r, decision = 'confirm', v = knowsOf(r).length ? 3 : 2) => ({ t: 'leeway-owner-change', v, decision, change: r.change, from: r.from, to: r.to, nonce: r.nonce, base: r.base, ...(v === 3 && { knows: legacyOf(knowsOf(r)) }), ...(v >= 4 && { knows: knowsOf(r) }) });
/**
 * The settings a decision's writer shows the owner that 1.5.2 does not: the micro daily cap (1.5.3). 1.5.2 has no micro
 * daily cap, so its CLI and Telegram button never show a raise of it, yet its v2 signature binds the whole target state
 * (1.6.0 re-review P2-1). 1.5.3 and this version sign the v2 payload plus `shows` too (`proof.sigShows`, on every
 * decision, with or without `knows`); a confirmation without a valid one (1.5.2) is read with the micro daily cap never
 * looser than the accepted one (keepUnshown), exactly as 1.5.3 reads it, so both stay on the same owner state and head.
 * The marker is the signature: an edited line cannot claim it, a stripped one only reads stricter.
 */
export const SHOWS = ['limits.microDailyUsd'];
export const shownPayload = (r, decision = 'confirm') => ({ ...changePayload(r, decision, 2), shows: SHOWS });
/**
 * What an owner signs to confirm a held change with the circuit breaker in it as this version shows it (1.11): the v2
 * payload with every `knows` of the held record and `shows` naming the breaker. A confirmation without a valid one (any
 * older version: its CLI and its Telegram button do not show the breaker), or one from the Telegram owner chat while an
 * owner key is anchored (only the owner key loosens the breaker, as only it lifts a stop), is read with the breaker never
 * looser than in the state accepted before it (keepBreaker). The record is still taken with its own hash, so the chain
 * and its head are what an older version computes.
 */
export const BREAKER_SHOWS = ['limits.breaker', ...SHOWS];
export const breakerPayload = (r, decision = 'confirm') => ({ ...changePayload(r, decision, 2), v: 4, knows: knowsOf(r), shows: BREAKER_SHOWS });
function proofOk(acc, payload, proof, tgNow) {
  if (!proof || typeof proof.sig !== 'string') return false;
  try {
    if (proof.via === 'owner') {
      const k = acc.owner.mode === 'key' ? parseOwnerPublicKey(acc.owner.key) : null;
      return Boolean(k) && crypto.verify(null, Buffer.from(canonical(payload)), k, Buffer.from(proof.sig, 'base64'));
    }
    if (proof.via === 'telegram') {
      if (!acc.telegram || acc.telegram !== tgNow) return false;
      const want = tgAttest(payload);
      return Boolean(want) && want.length === proof.sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(proof.sig));
    }
  } catch { /* malformed */ }
  return false;
}
// a decision record `r` (confirmed or rejected) answering held record `h` is proven: one that names `knows` with v3 over the
// same `knows` as `h`; one without `knows` with v2 (it is then read as 1.5.x reads it: readState). Returns the `knows` the
// proof binds (the record is read with these: readState), or null when it is not proven:
//   - none named: v2, and [] (read as 1.5.x reads it);
//   - a 1.11 field named (FLAGS): v4 over the same `knows` as `h` (proof.sig4), and all of them;
//   - else, or without a valid v4: v3 over the fields of `h` that 1.6.0 to 1.10 know (proof.sig3), and only those. A field
//     the decision does not prove is inherited from the accepted state when it is read (inheritMissing), so a confirmation
//     an older version signed never loosens a setting it cannot show (a 1.11 switch stays on)
// (the circuit breaker, 1.11, is also checked by its own signature on a confirmation: breakerShownOk, keepBreaker)
// Known, and kept as it is (red team 1.11 owner state, F-4): an edit to a genuine confirmation can make versions read it
// differently, e.g. sig3 stripped (this version takes it with sig4, 1.6.0 to 1.10 need sig3 and set it aside) or `knows`
// edited to a 1.11 field only (this version finds no v3 over the legacy fields and sets it aside; older versions take it
// with v2). Neither goes past what the owner confirmed, and each needs a genuine owner confirmation first: the effect is a
// split of the owner state heads between versions, which fails closed (a denial of service: the heads disagree, starts
// warn, and the copies outside the state folder heal it unless the agent edits them too), never a loosening
function decisionKnows(acc, h, r, decision, tgNow) {
  const k = knowsOf(r), p = r.proof && typeof r.proof === 'object' ? r.proof : null;
  if (!k.length) return proofOk(acc, changePayload(h, decision, 2), r.proof, tgNow) ? [] : null;
  if (extraKnows(k) && canonical(knowsOf(h)) === canonical(k) && p && proofOk(acc, changePayload(h, decision, 4), { via: p.via, sig: p.sig4 }, tgNow)) return k;
  const old = legacyOf(k);
  if (!old.length || canonical(legacyOf(knowsOf(h))) !== canonical(old)) return null;
  return p && proofOk(acc, changePayload(h, decision, 3), { via: p.via, sig: p.sig3 }, tgNow) ? old : null;
}
// decision `r` answering held record `h` was written by a version that shows the owner the micro daily cap (SHOWS)
const shownOk = (acc, h, r, decision, tgNow) => Boolean(r.proof && typeof r.proof === 'object' && typeof r.proof.sigShows === 'string')
  && proofOk(acc, shownPayload(h, decision), { via: r.proof.via, sig: r.proof.sigShows }, tgNow);
// confirmation `r` of held record `h` may loosen the circuit breaker (1.11): it carries a valid breaker signature, by the
// owner key, or by the Telegram owner chat where no owner key is anchored
const breakerShownOk = (acc, h, r, tgNow) => Boolean(r.proof && typeof r.proof === 'object' && typeof r.proof.sigBreaker === 'string')
  && (r.proof.via === 'owner' || acc?.owner?.mode !== 'key')
  && proofOk(acc, breakerPayload(h, 'confirm'), { via: r.proof.via, sig: r.proof.sigBreaker }, tgNow);
/**
 * The breaker of `s` never looser than in `acc` (the state accepted before it): the stricter of the two in every part. A
 * breaker that is the same or stricter stays as it is. {state, fields}
 */
export function keepBreaker(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object' || !breakerLooser(la.breaker, ls.breaker).length) return { state: s, fields: [] };
  const lim = { ...ls, breaker: breakerStricter(la.breaker, ls.breaker) };
  return { state: { ...s, limits: lim }, fields: ['limits.breaker'] };
}
/**
 * Whether going from `acc` to `s` loosens the circuit breaker while an owner key is anchored (1.11): such a change is
 * confirmed with the owner key only (\`leeway-mcp owner-key confirm <id>\`), never with a Telegram button, as a stop is
 * lifted with the owner key only (docs/STOP.md): the bot token sits in the MCP client config, which an agent may read.
 */
export const breakerNeedsKey = (acc, s) => acc?.owner?.mode === 'key' && breakerLooser(acc?.limits?.breaker, s?.limits?.breaker).length > 0;
// loosening the trading limits (1.14) with an owner key anchored: the owner key only, in a terminal, as for the breaker
export const tradingNeedsKey = (acc, s) => acc?.owner?.mode === 'key' && tradingLooser(acc?.limits?.trading, s?.limits?.trading).length > 0;
/**
 * The trading limits of `s` never looser than in `acc` (1.14): the stricter of the two. For a confirmation whose proof does
 * not bind `limits.trading` (an older version, which cannot show them) or one from the Telegram owner chat while an owner
 * key is anchored. The record is still taken with its own hash. {state, fields}
 */
// widening the reduce-only exit list (1.15) with an owner key anchored: the owner key only, as for the trading limits
export const reduceNeedsKey = (acc, s) => acc?.owner?.mode === 'key' && reduceLooserOf(acc?.limits?.reduce, s?.limits?.reduce).length > 0;
/** The reduce-only exit list of `s` never looser than in `acc` (1.15), as keepTrading. {state, fields} */
export function keepReduce(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object' || !reduceLooserOf(la.reduce, ls.reduce).length) return { state: s, fields: [] };
  const lim = { ...ls };
  const t = reduceStricterOf(la.reduce, ls.reduce);
  if (t) lim.reduce = t; else delete lim.reduce;
  return { state: { ...s, limits: lim }, fields: ['limits.reduce'] };
}
// shortening or turning off the loosen delay (1.15) with an owner key anchored: the owner key only, as for the trading limits
export const delayNeedsKey = (acc, s) => acc?.owner?.mode === 'key' && delayOf(s?.limits) < delayOf(acc?.limits);
/** The loosen delay of `s` never shorter than in `acc` (1.15), as keepTrading. {state, fields} */
export function keepDelay(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object' || !(delayOf(ls) < delayOf(la))) return { state: s, fields: [] };
  return { state: { ...s, limits: { ...ls, loosenDelaySeconds: delayOf(la) } }, fields: ['limits.loosenDelaySeconds'] };
}
export function keepTrading(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object' || !tradingLooser(la.trading, ls.trading).length) return { state: s, fields: [] };
  const lim = { ...ls };
  const t = tradingStricter(la.trading, ls.trading);
  if (t) lim.trading = t; else delete lim.trading;
  return { state: { ...s, limits: lim }, fields: ['limits.trading'] };
}
// turning a 1.11 switch (FLAGS) off with an owner key anchored: the owner key only, in a terminal, as for the circuit
// breaker (red team 1.11 owner state round 2, G-2). The Telegram owner chat can keep the settings, never confirm it
export const flagNeedsKey = (acc, s) => acc?.owner?.mode === 'key' && Object.keys(FLAGS).some((k) => flagOn(acc?.limits, k) && !flagOn(s?.limits, k));
// a confirmation from the Telegram owner chat while an owner key is anchored: every switch on in `acc` stays on (G-2).
// The record is still taken with its own hash (older versions take it as it is and do not enforce the switch). {state, fields}
function keepFlagsByKey(acc, s, via) {
  if (via !== 'telegram' || acc?.owner?.mode !== 'key') return { state: s, fields: [] };
  const keep = Object.keys(FLAGS).filter((k) => flagOn(acc.limits, k) && !flagOn(s?.limits, k));
  if (!keep.length) return { state: s, fields: [] };
  const lim = { ...s.limits };
  for (const k of keep) lim[k] = true;
  return { state: { ...s, limits: lim }, fields: keep.map((k) => `limits.${k}`) };
}
/**
 * A confirmation without the SHOWS signature (1.5.2) is read with the micro daily cap never looser than in `acc`, the state
 * accepted before it (the comparison `looser` makes); a stricter one stays. The record is still taken with its own hash
 * (`to`): the chain and its head are what 1.5.2 and 1.5.3 compute. A start with the raised cap holds it again (from == to).
 */
export function keepUnshown(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object') return { state: s, fields: [] };
  const x = la.microDailyUsd, y = ls.microDailyUsd;
  if (x == null || !(y == null || y > x) || (microAtDefault(acc) && microAtDefault(s))) return { state: s, fields: [] };
  const lim = { ...ls, microDailyUsd: x };
  if ('microDailyDefault' in la) lim.microDailyDefault = la.microDailyDefault; else delete lim.microDailyDefault;
  return { state: { ...s, limits: lim }, fields: ['limits.microDailyUsd'] };
}
/**
 * Whether going from `acc` (anchored) to `s` removes the owner key: an anchored owner key and no key, or the opt-out, after
 * it (1.5.3). Such a change is never confirmed with a Telegram button, only with the anchored owner key in a terminal
 * (`leeway-mcp owner-key confirm <id>`): it is almost always a client or service started without the owner key settings,
 * and one tap would remove the owner key (hands-on re-review 1.5.2, N3). A key swapped for another key is not one.
 */
export const keyDowngrade = (acc, s) => acc?.owner?.mode === 'key' && Boolean(s?.owner) && s.owner.mode !== 'key';
// One owner alert per identical held change per 24 hours (1.5.3, N3). Identical: the same change id (the same anchored
// state and the same new settings) held at the same owner state head (`base`), so a change held again after the state
// moved on (confirmed, then tightened back, then raised again) alerts again. A held record written within 24 hours of an
// alerted identical one is marked `alert: false`. The ledger entry and the start WARNING stay for every one.
export const ALERT_EVERY_MS = 24 * 3600_000;
const lastAlertAt = (records, id, base, now) => {
  let t = null;
  for (const r of records) {
    if (r?.kind !== 'held' || r.change !== id || r.base !== base || r.alert === false || r.computedHere) continue;
    const x = Date.parse(r.at);
    if (Number.isFinite(x) && x <= now && (t == null || x > t)) t = x; // a time in the future mutes nothing
  }
  return t;
};
const alertedRecently = (records, id, base, now) => { const t = lastAlertAt(records, id, base, now); return t != null && now - t < ALERT_EVERY_MS; };
// The first owner key of an install that has no key and no Telegram owner chat (nothing else may loosen with it)
const adoptable = (acc, s) => acc.owner.mode === 'strict' && acc.telegram == null && s.owner.mode === 'key';

// The owner state chain: every record that moves the state (anchor, tightened, adopted, unprotected, confirmed) extends a
// hash chain; on the default ledger path each head is also written to the ledger (owner_state_anchored, owner_state_changed),
// which is append-only and whose head is kept outside the state folder. A file whose anchor is not the one the ledger
// recorded first, or that lacks a head the ledger recorded, was replaced or cut: see corroborate().
const recDigest = (r) => { const { computedHere, ...x } = r; return sha(canonical(x)); }; // eslint-disable-line no-unused-vars
const nextHead = (prev, r) => sha(`leeway-owner-chain/v1:${prev ?? ''}:${recDigest(r)}`);

/**
 * Reads the owner state file: its records, the number of lines that could not be read, and every line as written
 * (`lines`: {text, r}, `r` the record read from it or null), so a rewrite keeps the text of what it does not move.
 */
export function readRecords(file = ownerStateFile) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { records: [], bad: e.code === 'ENOENT' ? 0 : 1, missing: e.code === 'ENOENT', lines: [] }; }
  const records = [], lines = []; let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r = null;
    try { const x = JSON.parse(line); if (x && typeof x === 'object' && !Array.isArray(x)) r = x; } catch { /* unreadable */ }
    if (r) records.push(r); else bad++;
    lines.push({ text: line, r });
  }
  return { records, bad, missing: false, lines };
}

/**
 * Folds owner state records, in order: the first anchor is the baseline; a tightening, an adoption (see adoptable), an
 * unprotected change (opt-out anchored) or a proven confirmation of a held record (once, at the head it was held at)
 * moves it; anything else is ignored (and listed).
 */
// A record written by an older Leeway (1.5.3 review P1-1): its state lacks the fields added since (the micro daily cap in
// 1.5.3, and any later anchored setting). A field the state lacks entirely, at the top level or inside `limits` or
// `execution`, is taken from the state accepted before it, for the comparison and for the limits in force: an older
// version cannot have changed a setting it does not know, and the value an owner anchored survives (a plain skip would
// let one start of an older version drop an anchored cap). The record keeps its own hash (`to`), so the chain the older
// version wrote, and the next record's `from`, still match. Never looser than the accepted state.
// `known` (1.6.0): the fields the record's writer knows and leaves out at their default (its `knows`, see HIGHER, such as
// the reservation TTL): those are not inherited, a missing one is the default. Only the KNOWS fields count there.
const NESTED = ['limits', 'execution'];
export function inheritMissing(acc, s, known = []) {
  if (!acc || !s || typeof s !== 'object') return { state: s, fields: [] };
  const out = { ...s }, fields = [];
  for (const k of Object.keys(acc)) if (!(k in s)) { out[k] = acc[k]; fields.push(k); }
  for (const n of NESTED) {
    const a = acc[n], b = s[n];
    if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b) || !(n in s)) continue;
    // a 1.11 switch (FLAGS) that is on in `acc` and not on in the record is inherited, like a missing field, unless the
    // record's proven `knows` names it: Leeway never writes an explicit `false` (a state holds the field only when on), so
    // a held change carrying one, confirmed by an older version that cannot show the switch, never turns it off. The
    // record is still taken with its own hash, so every version stays on the same head (red team 1.11 owner state, F-1).
    // The circuit breaker needs no such rule: keepBreaker compares values, and any value that is not a valid breaker makes
    // the record invalid here (set aside: fails closed)
    const miss = Object.keys(a).filter((k) => (!(k in b) || (n === 'limits' && Object.hasOwn(FLAGS, k) && flagOn(a, k) && !flagOn(b, k))) && !(KNOWS.includes(`${n}.${k}`) && known.includes(`${n}.${k}`)));
    if (miss.length) { out[n] = { ...b, ...Object.fromEntries(miss.map((k) => [k, a[k]])) }; fields.push(...miss.map((k) => `${n}.${k}`)); }
  }
  return { state: fields.length ? out : s, fields };
}
/**
 * A record without `knows` is read as 1.5.x reads it (1.6.0 final review F2): 1.5.x does not know the HIGHER settings (the
 * reservation TTL), neither shows them to the owner nor compares them, so such a record never makes one of them looser
 * than in `acc` (the state accepted before it): a value it has that is looser is replaced by the accepted one. A stricter
 * one stays (tightening is free). Only the settings 1.5.x does not know are touched, so whether the record is taken (the
 * other settings, its hash `to`, the chain head) is what 1.5.x decides.
 */
export function keepUnknown(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object') return { state: s, fields: [] };
  const keep = Object.keys(HIGHER).filter((k) => higherOf(ls, k) < higherOf(la, k));
  if (!keep.length) return { state: s, fields: [] };
  const lim = { ...ls };
  for (const k of keep) { if (k in la) lim[k] = la[k]; else delete lim[k]; }
  return { state: { ...s, limits: lim }, fields: keep.map((k) => `limits.${k}`) };
}
// how the state `s` of record `r` reads after `acc`: what it lacks inherited (but the `knows` fields it names), and for a
// record without `knows`, no setting 1.5.x does not know looser than in `acc`
export function readState(acc, s, r) {
  const known = knownOf(r);
  const a = inheritMissing(acc, s, known);
  if (known.length || !acc) return a;
  const b = keepUnknown(acc, a.state);
  return { state: b.state, fields: [...a.fields, ...b.fields] };
}

// `onTake` (1.9.0, ownertrust.js): called with (record, accepted state, how, head) for every record that moves the state; it
// only observes (the owner key's origin and probation), the fold is the same with or without it
export function fold(records, { tgNow = telegramIdentity(), onTake = null } = {}) {
  let acc = null, accHash = null, anchor = null, head = null, anchorHead = null;
  const heldByNonce = new Map(), rejected = new Set(), used = new Set(), withdrawn = new Set(), ignored = [], history = [], heads = new Set();
  // `hash`: the hash the record wrote (`to`), which differs from stateHash(s) when fields were inherited (inheritMissing)
  // `key`: the owner key of the state taken (display only: `team sign` says which owner key of this history signed a roster;
  // nothing counts a roster signed with a key that is not the one in force)
  // `proves` (a confirmation): the `knows` its proof binds (decisionKnows), so a reader can tell a 1.11 confirmation (v4,
  // the 1.11 fields included) from one an older version signed (olderUnenforcedAt)
  const take = (r, s, how, hash = stateHash(s), proves = null) => { acc = s; accHash = hash; head = nextHead(head, r); heads.add(head); history.push({ at: r.at, how, hash: accHash, head, change: r.change ?? null, via: r.via ?? null, key: s?.owner?.mode === 'key' && typeof s.owner.key === 'string' ? s.owner.key : null, ...(Array.isArray(proves) && { proves: [...proves] }), ...(flagOn(s?.limits, 'allowlistParties') && { ap: true }) }); if (onTake) onTake(r, s, how, head); };
  let proven = null;
  const answers = (r) => { const h = heldByNonce.get(r.nonce); return h && h.change === r.change && h.from === r.from && h.to === r.to && h.base === head && h.from === accHash && !used.has(r.nonce) && !withdrawn.has(r.nonce) ? h : null; };
  for (const r of records) {
    const s = r.state;
    if (r.kind === 'anchor') { if (!acc && validState(s)) { anchor = r; take(r, s, 'anchored'); anchorHead = head; } else if (acc) ignored.push({ r, why: 'a second anchor' }); else if (invalidWhy(s)) ignored.push({ r, why: `an anchor with ${invalidWhy(s)}`, invalid: true }); continue; }
    if (r.kind === 'held' && typeof r.change === 'string' && typeof r.nonce === 'string' && /^[0-9a-f]{16}$/.test(r.nonce)) { if (!heldByNonce.has(r.nonce)) heldByNonce.set(r.nonce, r); continue; }
    // a held change withdrawn (a start with the anchored settings: whoever asked for it has put the settings back). Needs no
    // proof: it only drops a pending loosening, and never moves the state (hands-on re-review P2)
    if (r.kind === 'withdrawn' && typeof r.nonce === 'string' && heldByNonce.has(r.nonce)) { withdrawn.add(r.nonce); continue; }
    if (!acc) { ignored.push({ r, why: 'before the anchor' }); continue; }
    if (r.kind === 'rejected') { const h = answers(r); if (h && decisionKnows(acc, h, r, 'reject', tgNow)) rejected.add(r.nonce); else ignored.push({ r, why: 'an unproven or replayed rejection' }); continue; }
    if (!validRecord(s) || r.from !== accHash || stateHash(s) !== r.to) { const w = invalidWhy(s, { breaker: false }); ignored.push({ r, why: w ?? 'does not follow the anchored state', ...(w && { invalid: true }) }); continue; }
    // an invalid circuit breaker value is read as the breaker in force (breakerRead, G-1); the record keeps its own hash
    const br = breakerRead(acc, s), sr = br.state, brNote = `${br.bad ? BREAKER_NOT_READ : ''}${br.tradingBad ? TRADING_NOT_READ : ''}${br.reduceBad ? REDUCE_NOT_READ : ''}${br.delayBad ? DELAY_NOT_READ : ''}`;
    const { state: m, fields } = readState(acc, sr, r);
    const how = (x) => `${fields.length ? `${x} (read as an older version reads it; kept: ${fields.join(', ')})` : x}${brNote}`;
    // limits.breaker (1.11): decided on the part this version knows (breaker.js breakerKnown); unknown fields in it are
    // ignored and carried. RULE: never add a setting inside limits.breaker (breaker.js, breakerStateInvalid): a new
    // breaker setting is its own owner state field with its own `knows` entry
    if (r.kind === 'tightened' && !looser(acc, m).length) take(r, m, how('tightened'), r.to);
    else if (r.kind === 'adopted' && adoptable(acc, m) && !looser(withOwner(acc, m.owner), m).length) take(r, m, how('adopted'), r.to);
    else if (r.kind === 'unprotected' && acc.owner.mode === 'opt-out' && m.owner.mode === 'opt-out') take(r, m, how('unprotected'), r.to);
    else if (r.kind === 'confirmed' && r.change === changeId(r.from, r.to) && answers(r) && (proven = decisionKnows(acc, answers(r), r, 'confirm', tgNow))) {
      // read with the `knows` its proof binds (decisionKnows): a field an older version's signature does not bind is inherited
      const d = canonical(proven) === canonical(knownOf(r)) ? { state: m, fields } : readState(acc, sr, { knows: proven });
      const howD = (x) => `${d.fields.length ? `${x} (read as an older version reads it; kept: ${d.fields.join(', ')})` : x}${brNote}`;
      // confirmed with a version that cannot show the micro daily cap (no SHOWS signature: 1.5.2): that cap is not loosened
      const k0 = shownOk(acc, answers(r), r, 'confirm', tgNow) ? { state: d.state, fields: [] } : keepUnshown(acc, d.state);
      // the circuit breaker (1.11): loosened only by a confirmation that shows it, with the owner key where one is anchored
      const kb = breakerShownOk(acc, answers(r), r, tgNow) ? { state: k0.state, fields: [] } : keepBreaker(acc, k0.state);
      // a 1.11 switch: turned off only with the owner key where one is anchored (G-2)
      const kf = keepFlagsByKey(acc, kb.state, r.proof.via);
      const tgKey = r.proof.via === 'telegram' && acc.owner.mode === 'key';
      // the trading limits (1.14): loosened only by a confirmation whose proof binds them (v4 with limits.trading), and
      // with the owner key where one is anchored
      const kt = proven.includes('limits.trading') && !tgKey ? { state: kf.state, fields: [] } : keepTrading(acc, kf.state);
      // the reduce-only exit list (1.15), as the trading limits
      const kr = proven.includes('limits.reduce') && !tgKey ? { state: kt.state, fields: [] } : keepReduce(acc, kt.state);
      // the loosen delay (1.15), as the trading limits: a delay is never shortened by a proof that does not bind it
      const kd = proven.includes('limits.loosenDelaySeconds') && !tgKey ? { state: kr.state, fields: [] } : keepDelay(acc, kr.state);
      const k = { state: kd.state, fields: [...k0.fields, ...kb.fields, ...kt.fields, ...kr.fields, ...kd.fields] };
      const kept = `${k.fields.length ? ` (confirmed with an older version that cannot show it${kb.fields.length && tgKey ? ', or in the Telegram owner chat while an owner key is anchored' : ''}; kept: ${k.fields.join(', ')})` : ''}${kf.fields.length ? ` (confirmed in the Telegram owner chat while an owner key is anchored; kept: ${kf.fields.join(', ')})` : ''}`;
      used.add(r.nonce); take(r, k.state, `${howD(`confirmed (${r.proof.via === 'owner' ? 'owner key' : 'Telegram owner chat'})`)}${kept}`, r.to, proven);
    }
    else ignored.push({ r, why: r.kind === 'confirmed' && used.has(r.nonce) ? 'a replayed confirmation' : `an unproven ${r.kind ?? 'record'}` });
  }
  // the held records that wait at the current head (a change held earlier, before the state moved, is stale)
  const held = new Map();
  for (const h of heldByNonce.values()) if (h.base === head && h.from === accHash && !used.has(h.nonce) && !withdrawn.has(h.nonce)) held.set(h.nonce, h);
  return { accepted: acc, acceptedHash: accHash, anchor, anchorHead, head, heads, held, rejected, ignored, history };
}

/**
 * The owner keys of an owner state history other than `current`, each once, with how it entered the state and when
 * ([{key, how, at}], oldest first). Display only (`team sign` names the key that signed a roster); never a trust anchor.
 */
export function historyOwnerKeys(history, current = null) {
  const out = new Map();
  for (const h of Array.isArray(history) ? history : []) if (h?.key && h.key !== current && !out.has(h.key)) out.set(h.key, { key: h.key, how: h.how ?? null, at: h.at ?? null });
  return [...out.values()];
}

function appendRecord(r, file = ownerStateFile) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(r) + '\n', { mode: 0o600 });
}
// Entries that only record how the owner set up agents and upstreams. Owner commands write them before any server start
// (`agents add`, `upstream add`, `upstream presets apply`, and the gateway's adoption of the upstream entries right before
// its first anchor), so a ledger holding nothing else has never seen a server start: the first start on it is a fresh
// state folder's, not an owner state started over. 1.9.0 puts a key anchored on a used ledger on probation and bounds its
// limits by the defaults (ownertrust.js `tainted`), so these must not count (mcp-spend-firewall-hardening: `agents add`
// or `upstream add` before the first gateway start put an install with no key under the default limits, and the
// gateway's own adoption did the same at its first start). With an owner key the narrower 1.8.0 rule below decides.
const SETUP_KINDS = new Set(['agent_added', 'agent_disabled', 'agent_token_revoked', 'upstream_changed', 'upstreams_adopted']);
// The stop switch (policy.js stopSpending / resumeSpending) counts like them: anyone may stop, and a stop written before
// the first start (`leeway-mcp stop`, Telegram /stop) says nothing about a server having started on this ledger
const STOP_KINDS = new Set(['spend_stop', 'spend_resume']);
// a rotation (ledgersegments.js) records where the entries before it are stored, nothing else: it counts like them too
const NEUTRAL_KINDS = new Set([...STOP_KINDS, 'ledger_rotated']);
const ledgerHasLines = () => { try { return fs.statSync(ledgerLog).size > 0; } catch { return false; } };
/** Whether the ledger holds an entry other than the setup records above (an unreadable line counts: fail closed). */
const ledgerEntries = () => {
  if (!ledgerHasLines()) return false;
  try {
    return forEachLedgerLine(ledgerLog, '', (l) => {
      if (!l.trim()) return false;
      let k; try { k = JSON.parse(l)?.kind; } catch { return true; }
      return !SETUP_KINDS.has(k) && !NEUTRAL_KINDS.has(k);
    });
  } catch { return true; }
};
// The first 1.9.0 start after an upgrade from leeway-mcp 1.5.1 or earlier (1.9.0 upgrade path, option A): those versions
// kept no owner state, wrote no owner_* entry and no roster cut-over, and kept no copy of the ledger head outside the
// state folder, so the first start of a newer version always found a ledger with entries and nothing else. 1.5.2 to
// 1.8.x anchored it as "on a ledger that already had entries" without a bound, and 1.9.0 reads such an anchor as one from
// before 1.9.0 (legacy: not bounded, a key unconfirmed but not on probation). 1.9.0 anchoring it itself put it under the
// probation bound (execution off, approval for every non-micro spend, the default limits) at the first start after the
// upgrade, with nothing in the install to lift it. Such a ledger is recognised by everything that is NOT in it: no owner
// state file, no entry any version from 1.5.2 on writes at its first start (owner_state_anchored and every other owner_*
// entry, owner_trust_seen among them; a roster_cutover entry or a rosterCutover field, which 1.5.3 and later put on the
// first entry they write), no ledger head copy outside the state folder (1.5.2 and later write one with every entry), and
// a chain that verifies and did not go backwards. An owner state deleted on a ledger any newer version ever started on
// still fails these and stays bounded. What is left (docs/AGENT_PROOF.md): replacing the ledger with one rebuilt without
// those entries, deleting its head copies and the owner state together, looks the same; that is the fresh state folder
// residual (deleting all of it starts a new install with no bound either). Returns null when it is such a ledger, or why not.
const pre152Why = (ownerFileMissing) => {
  if (!ownerFileMissing) return 'the owner state file was there';
  if (anchorFiles(ledgerLog).some((f) => fs.existsSync(f))) return 'a copy of its head outside the state folder exists';
  try { if (!ledgerTipNow()) return 'the ledger fails verification'; if (ledgerRewind().rewound) return 'the ledger went backwards'; } catch { return 'the ledger cannot be verified'; }
  try {
    const newer = forEachLedgerLine(ledgerLog, '', (l) => {
      if (!l.trim()) return false;
      let e; try { e = JSON.parse(l); } catch { return true; }
      if (!e || typeof e !== 'object') return true;
      return (typeof e.kind === 'string' && (e.kind.startsWith('owner_') || e.kind === 'roster_cutover')) || e.rosterCutover === true;
    });
    return newer ? 'the ledger has entries leeway-mcp 1.5.2 or later wrote' : null;
  } catch { return 'the ledger cannot be read'; }
};
// The probation bound of an anchoring on a used ledger, and the ways out, said at start (a WARNING, also sent to the
// owner channels) and in doctor (1.9.0 upgrade path, option B's notice for what option A does not recognise)
export const USED_LEDGER_BOUND = 'until an owner is confirmed, Leeway bounds what is in force by its defaults and the strictest limits the ledger recorded: no transaction execution, approval for every spend above the micro allowance, the default limits';
export const USED_LEDGER_WAYS_OUT = 'if you upgraded, reset or deleted the owner state yourself: declare LEEWAY_OWNER=self in the MCP client config env if the agent may be its own owner, or start over on a fresh state folder with `leeway-mcp setup` (the old folder keeps the ledger history). If you did not, something running as your OS user (the agent?) deleted the owner state: see docs/AGENT_PROOF.md';
// With an owner key (1.8.0, review 180c, P3-3): the documented first run is `owner-key init`, then `upstream add` or
// `presets apply` (signed upstream records in the ledger), and since 1.9.0 `agents add` (agent records) and the gateway's
// adoption of the upstream entries right before its first anchor (`upstreams_adopted`): records that carry no signature
// by design. A ledger whose every entry is such a setup record, every `upstream_changed` among them signed by the owner
// key this start anchors (at its place in this ledger), that verifies and did not go backwards, is anchored on as a new
// one: no owner state can have been anchored on it before, since every anchoring start records its head in the default
// ledger (an `owner_state_anchored` entry) and an owner reset writes one too. An `upstream_changed` the key did not sign
// (unsigned, or another key's) still means the alarm (printable-180 F4, F5). The same on a custom LEEWAY_LEDGER /
// LEEWAY_LEDGER_LOG path (hands-on review 1.9.0c, P3): 1.8.0 kept the alarm there because an anchoring start wrote
// nothing to such a ledger, but every 1.9.0 start writes owner_trust_seen and owner_limits_recorded entries, so a ledger
// that saw a start is never setup records only. The alarm bought nothing there either: with no copies outside the state
// folder, deleting the ledger, its head and the owner state anchors with no alarm at all, and the documented order
// (`owner-key init`, `agents add`, first start) put the install on probation for good.
// Returns `{ upstream, adopted, agents, through }` (how many records of each the ledger holds, and the seq of the last)
// or null (not such a ledger).
const ownerRecordsOnly = (cur) => {
  if (cur?.owner?.mode !== 'key' || typeof cur.owner.key !== 'string') return null;
  const recs = ledgerOnlySetupRecords();
  if (!recs || !(recs.upstream.length + recs.agents)) return null;
  const adopted = recs.upstream.filter((r) => r.kind === 'upstreams_adopted').length;
  if (!recs.upstream.every((r) => r.kind === 'upstreams_adopted' || ownerRecordBy(r, cur.owner.key))) return null;
  return { upstream: recs.upstream.length - adopted, adopted, agents: recs.agents, through: recs.through };
};
// The exemption trusts the head marker and the copies outside the state folder, as every rewind check does: a ledger cut
// back to the owner's first upstream record, with the marker rewritten and the outside copies and the owner state file
// deleted, looks the same (THREAT_MODEL S58, the documented residual). So an exempt anchoring says so in one line at
// start, never silently (review 180d, P3-B), and its owner_state_anchored ledger entry records it (`setupExempt`: how
// many records of each kind, and the seq of the last), which doctor shows as a `!` row for as long as the ledger holds
// it (hands-on review 1.9.0c, P3: a start-log line alone left no lasting trace)
const exemptParts = ({ upstream, adopted, agents }) => ({
  what: [upstream && `${upstream} upstream record(s) signed with your owner key`, adopted && `${adopted} upstream adoption record(s)`, agents && `${agents} agent setup record(s)`].filter(Boolean).join(' and ') || 'setup records',
  after: [upstream && '`upstream add` or `presets apply`', adopted && 'a gateway start with an upstreams file', agents && '`agents add`'].filter(Boolean).join(', and ') || 'setup commands',
});
const exemptNote = (x) => {
  const { what, after } = exemptParts(x);
  return `NOTE: the owner state was anchored on a ledger that holds only ${what}: expected on a new install after ${after}; if this is not a new install, a ledger cut back to such records looks the same: see docs/AGENT_PROOF.md. On a new install, \`leeway-mcp owner-state acknowledge-setup\` in your own terminal signs that these records are yours (doctor shows a \`!\` row until then)`;
};
/**
 * The exempt anchoring the ledger records (an owner_state_anchored entry with `setupExempt`), the latest since the last
 * owner-state reset: {seq, at, upstream, adopted, agents, through}, or null. A later anchoring entry without the field
 * does not hide it (anything running as this OS user can append one); a reset does, and has a doctor row of its own.
 */
export function ledgerAnchorExemption(file = ledgerLog) {
  let found = null;
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  forEachLedgerLine(file, '"owner_state_', (line) => {
    let e; try { e = JSON.parse(line); } catch { return; }
    if (e?.kind === 'owner_state_reset') found = null;
    else if (e?.kind === 'owner_state_anchored' && e.setupExempt && typeof e.setupExempt === 'object') {
      const x = e.setupExempt;
      // `hash`: what an owner acknowledgement names (acks: the owner_state_setup_acknowledged entries after this one, as
      // written; setupAckStatus decides which count). A new exempt anchoring starts with none: an acknowledgement of an
      // earlier one names another entry
      found = { seq: Number.isSafeInteger(e.seq) ? e.seq : null, hash: typeof e.hash === 'string' ? e.hash : null, at: typeof e.at === 'string' ? e.at : null, upstream: n(x.upstream), adopted: n(x.adopted), agents: n(x.agents), through: n(x.through), acks: [] };
    } else if (e?.kind === 'owner_state_setup_acknowledged' && found) { found.acks.push(e); if (found.acks.length > 64) found.acks.shift(); }
  });
  return found;
}

/* ---------------- the owner's acknowledgement of an exempt anchoring (`owner-state acknowledge-setup`) ---------------- */
// A new keyed install that follows the documented order (`owner-key init`, `upstream add` / `agents add`, first start)
// always gets the `!` row above. The owner silences it for that one anchoring with an acknowledgement signed with the
// owner key in force (an owner_state_setup_acknowledged ledger entry): the signature covers the anchoring entry's seq and
// hash and the exemption it recorded, so an acknowledgement copied onto another anchoring (a ledger cut back and anchored
// again, another state folder) names another entry and counts for nothing. Never while that key is on probation: an
// unconfirmed key (Leeway cannot tell whether a person or the agent created it) must not turn the one trace of a ledger
// cut back to its setup records into a ✓, as nothing it signs loosens anything (probation.js). No MCP tool reaches it.
// Format 2 (hands-on review 1.9.0d): the signature also covers the ledger's tip when the owner signed (`ledgerTip`: the
// seq and hash of the entry the acknowledgement follows) and the entry's `by` and `reason`, so an acknowledgement counts
// only at its own place: one kept while entries between the anchoring and it are removed and the ledger rechained (P3-2)
// follows another entry and counts for nothing. With LEEWAY_OWNER_PUBKEY set only the pinned key counts (P3-1: on a custom
// ledger path the key in force comes from the owner state file, which is not checked against the ledger); on a custom
// path without the pin an acknowledgement is never shown as the owner's with a ✓. 1.9.0 is the first release with
// acknowledgements, so format 1 never left a test and is not read.
const ACK_FORMAT = 2;
/** The `reason` an acknowledgement entry of anchoring `x` carries (signed with it). */
export const setupAckReason = (x) => `setup records of the anchoring at ledger entry ${x?.seq ?? '?'} acknowledged by the owner`;
const ackCounts = (x) => ({ upstream: x?.upstream ?? 0, adopted: x?.adopted ?? 0, agents: x?.agents ?? 0, through: x?.through ?? 0 });
/**
 * What the owner key signs to acknowledge exempt anchoring `x` (ledgerAnchorExemption), with key `keyB64` at `at`, as
 * the entry that follows ledger entry `ledgerTip` ({seq, hash}), with its `by` and `reason`.
 */
export const setupAckPayload = (x, keyB64, at, { ledgerTip = null, by = 'cli', reason = setupAckReason(x) } = {}) => ({ t: 'leeway-setup-ack', v: ACK_FORMAT, anchoring: { seq: x?.seq ?? null, hash: x?.hash ?? null }, setupExempt: ackCounts(x), key: keyB64, at, ledgerTip: ledgerTip && typeof ledgerTip === 'object' ? { seq: ledgerTip.seq ?? null, hash: ledgerTip.hash ?? null } : null, by, reason });
// an acknowledgement entry at the place it was signed for: right after the entry its ledgerTip names
const ackPlaced = (e) => Boolean(e?.ledgerTip) && typeof e.ledgerTip === 'object' && Number.isSafeInteger(e.ledgerTip.seq) && e.ledgerTip.seq === e.seq - 1 && typeof e.ledgerTip.hash === 'string' && e.ledgerTip.hash === e.prev;
/** The owner key LEEWAY_OWNER_PUBKEY pins (base64 SPKI as Leeway writes it), or null (not set, or not a valid key). */
export function pinnedOwnerKey(e = env) {
  const s = String(e.LEEWAY_OWNER_PUBKEY ?? '').trim();
  if (!s) return null;
  const k = parseOwnerPublicKey(s);
  return k ? k.export({ format: 'der', type: 'spki' }).toString('base64') : null;
}
const customLedgerVars = (e = env) => ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG'].filter((k) => String(e[k] ?? '').trim());
const sameCounts = (a, b) => { const p = ackCounts(a), q = ackCounts(b); return p.upstream === q.upstream && p.adopted === q.adopted && p.agents === q.agents && p.through === q.through; };
/**
 * Whether exempt anchoring `x` is acknowledged: {ack: {seq, at, fingerprint} | null, bad: [seq] (acknowledgement entries
 * that do not count: unsigned, another key's, a bad signature, another anchoring), moved: [seq] (signed with the key in
 * force, but no longer at the place they were signed for), notPinned: [{seq, fingerprint}] (signed with the key in force,
 * which is not the pinned key), earlier, probation: boolean, key, pin, pinMismatch: boolean, unpinned: boolean}. `key`:
 * the owner key in force (base64 SPKI) or null; `probation`: that key is on probation (ownertrust.js), and then nothing
 * counts; `pin`: the key LEEWAY_OWNER_PUBKEY pins or null; while it differs from the key in force nothing counts;
 * `custom`: a custom ledger path, where without a pin an acknowledgement is `unpinned` (never a ✓ row).
 */
export function setupAckStatus(x, { key = null, probation = false, earlierKeys = [], pin = null, custom = false } = {}) {
  const pinMismatch = Boolean(pin && key && pin !== key);
  const out = { ack: null, bad: [], moved: [], notPinned: [], earlier: [], probation: Boolean(probation), key, pin, pinMismatch, unpinned: false };
  if (!x || !Number.isSafeInteger(x.seq) || typeof x.hash !== 'string') return out;
  const signedBy = (e, k) => typeof k === 'string' && e.key === k && verifyOwnerSigBy(k, setupAckPayload(x, k, e.at, { ledgerTip: e.ledgerTip, by: e.by, reason: e.reason }), e.proof);
  for (const e of x.acks ?? []) {
    const names = e?.anchoring && e.anchoring.seq === x.seq && e.anchoring.hash === x.hash && sameCounts(e.setupExempt, x) && Number.isSafeInteger(e.seq) && e.seq > x.seq && typeof e.at === 'string';
    const good = Boolean(key) && names && signedBy(e, key);
    if (!good) {
      // signed with an owner key this owner state held before the one in force (a rotation since): said apart, never counted
      if (names && earlierKeys.some((k) => k !== key && signedBy(e, k))) out.earlier.push({ seq: e.seq, fingerprint: fp(e.key) });
      else out.bad.push(Number.isSafeInteger(e?.seq) ? e.seq : null);
      continue;
    }
    // signed for another place in the ledger (entries before it removed or rewritten, the ledger rechained): never counted
    if (!ackPlaced(e)) { out.moved.push({ seq: e.seq, after: e.ledgerTip?.seq ?? null }); continue; }
    // LEEWAY_OWNER_PUBKEY set: only the pinned key counts (on a custom ledger path the key in force is whatever the owner
    // state file names, which nothing checks there)
    if (pinMismatch) { out.notPinned.push({ seq: e.seq, fingerprint: fp(key) }); continue; }
    if (!out.ack) out.ack = { seq: e.seq, at: e.at, fingerprint: fp(key) };
  }
  if (out.probation) out.ack = null;
  if (out.ack && custom && !pin) out.unpinned = true;
  return out;
}
/** The owner key in force for an evaluation (evaluateOwnerState), or null. */
const keyInForce = (ev) => { const s = ev?.recorded?.accepted ?? ev?.accepted; return s?.owner?.mode === 'key' && typeof s.owner.key === 'string' ? s.owner.key : null; };
/**
 * The exempt anchoring this ledger holds and whether the owner acknowledged it: {x, status} (x null: none). For doctor and
 * the CLI; `ev` is an evaluateOwnerState() result and `trust` the ownerTrust() of its records.
 */
export function setupAckView(ev, trust = ownerTrust({ records: ev.records }), e = env) {
  const x = ledgerAnchorExemption();
  const earlierKeys = [...new Set((ev.history ?? []).map((h) => h?.key).filter((k) => typeof k === 'string'))];
  return { x, status: x ? setupAckStatus(x, { key: keyInForce(ev), probation: Boolean(trust?.probation), earlierKeys, pin: pinnedOwnerKey(e), custom: customLedgerVars(e).length > 0 }) : null };
}
/**
 * LEEWAY_OWNER_PUBKEY set to another key than the owner key in force (hands-on review 1.9.0d, P3-1), for doctor's
 * `owner key pin` row: {text, fix, pin, key} or null. On a custom ledger path the key in force comes from the owner state
 * file, which is not checked against the ledger there, so anything running as this OS user can put its own key in it; on
 * the default path the owner state matches the ledger and the difference is an owner change a start holds.
 */
export function pinnedKeyMismatch(ev, e = env) {
  const pin = pinnedOwnerKey(e);
  const key = keyInForce(ev);
  if (!pin || !key || pin === key) return null;
  const custom = customLedgerVars(e);
  // the default path: a start recorded the pin as a held owner change, whose ✗ `owner change` row says what to do
  if (!custom.length && (ev?.recordedHeld ?? []).some((h) => h?.state?.owner?.key === pin)) return null;
  return {
    pin, key,
    text: `LEEWAY_OWNER_PUBKEY pins owner key ${fp(pin)}, but the owner key in force (the owner state, ${ownerStateFile}) is ${fp(key)}${custom.length ? `: on this custom ledger path (${custom.join(', ')}) the owner state file is not checked against the ledger, so if you did not rotate your owner key, something running as your OS user (the agent?) put its own key there` : ': a start holds the difference as an owner change until the owner key in force or the Telegram owner chat confirms it'}. Nothing signed with ${fp(key)} acknowledges the setup records while the pin differs`,
    fix: custom.length
      ? `if you did not rotate your owner key, stop the agent, compare the ledger with a backup, then run \`leeway-mcp owner-state reset\` in your own terminal so the next start anchors the pinned key; see docs/AGENT_PROOF.md. If you did, confirm the held change (\`leeway-mcp owner-key changes\`) or set LEEWAY_OWNER_PUBKEY back`
      : 'if you rotated your owner key, confirm the held change (`leeway-mcp owner-key changes`, `leeway-mcp owner-key confirm <id>`); if you did not, set LEEWAY_OWNER_PUBKEY back to the anchored key in every MCP client config and see docs/AGENT_PROOF.md',
  };
}
/** The ledger entries 1 to `through` (the setup records an exempt anchoring counted), as {seq, at, kind, what}. */
export function setupRecordsOf(x, key = null, file = ledgerLog) {
  const out = [];
  if (!x?.through) return out;
  forEachLedgerLine(file, '', (line) => {
    let e; try { e = JSON.parse(line); } catch { return false; }
    if (!Number.isSafeInteger(e?.seq) || e.seq > x.through) return true;
    const what = e.kind === 'upstream_changed' ? `${e.removed === true ? 'removed' : 'set'} upstream ${String(e.name ?? '?')} (version ${e.version ?? '?'})${key && ownerRecordBy(e, key) ? `, signed with the owner key ${fp(key)}` : e.proof?.via === 'owner' ? ', signed with another owner key' : ', not signed'}`
      : e.kind === 'upstreams_adopted' ? `upstream entries adopted by the gateway's first start${Array.isArray(e.entries) ? `: ${e.entries.slice(0, 8).map((u) => String(u?.name ?? '?')).join(', ')}` : ''}, not signed`
      // agent records carry no owner signature (`agents add` writes them unsigned), so nothing in them shows who wrote them
      : /^agent_/.test(String(e.kind)) ? `${`${String(e.kind).replace('agent_', 'agent ').replace('_', ' ')} ${String(e.agentId ?? '')}`.trim()}, unsigned (agent records are never signed)`
      : String(e.kind ?? '?');
    out.push({ seq: e.seq, at: typeof e.at === 'string' ? e.at : null, kind: String(e.kind ?? '?'), what: printableLine(what) });
    return e.seq >= x.through;
  });
  return out;
}
const printableLine = (s) => printableText(String(s).replace(/\n/g, ' ')).slice(0, 200);
/**
 * The owner acknowledges the exempt anchoring the ledger records (`leeway-mcp owner-state acknowledge-setup`, a terminal,
 * a typed confirmation and the owner passphrase): `signer` must be the private key of the owner key in force, which must
 * not be on probation; the ledger records `owner_state_setup_acknowledged`. Checked here, not only in the CLI.
 */
export function acknowledgeSetupRecords({ signer = null, by = 'cli', now = Date.now() } = {}) {
  return withLock(() => {
    const ev = evaluateUnlocked();
    if (ev.anchoredNow) throw new Error('nothing is anchored yet: start the server once first');
    const trust = ownerTrust({ records: ev.records });
    const { x, status } = setupAckView(ev, trust);
    if (!x) throw new Error('the ledger records no owner state anchored on a ledger of setup records only (or an owner-state reset came after it): nothing to acknowledge');
    if (!Number.isSafeInteger(x.seq) || typeof x.hash !== 'string') throw new Error('the anchoring ledger entry has no seq or hash: nothing an acknowledgement can name');
    const key = keyInForce(ev);
    if (!key) throw new Error('no owner key is in force: an acknowledgement is signed with the owner key');
    if (trust.probation) throw new Error(`acknowledge-setup refused: ${PROBATION_WHY}, and an acknowledgement signed with it would hide the one trace of a ledger cut back to its setup records. ${PROBATION_HOW}`);
    if (status.pinMismatch) throw new Error(`acknowledge-setup refused: LEEWAY_OWNER_PUBKEY pins owner key ${fp(status.pin)}, not the owner key in force (${fp(key)}); only the pinned key acknowledges the setup records (\`leeway-mcp doctor\` shows the \`owner key pin\` row)`);
    if (status.ack) throw new Error(`the setup records of the anchoring at ledger entry ${x.seq} were acknowledged already (ledger entry ${status.ack.seq})`);
    if (!signer || typeof signer !== 'object') throw new Error('acknowledging the setup records needs the owner key (its passphrase): run `leeway-mcp owner-state acknowledge-setup` in your own terminal');
    let pub = null;
    try { pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64'); } catch { pub = null; }
    if (pub !== key) throw new Error(`this key (${pub ? fp(pub) : 'not a key'}) is not the owner key in force (${fp(key)})`);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(String(by))) throw new Error('acknowledge-setup: `by` names the caller in lower case (cli)');
    // the place the entry is written at (under the ledger lock, held here): the entry right after the ledger's last one
    const ledgerTip = ledgerTipNow();
    if (!ledgerTip) throw new Error('the ledger fails verification (`leeway-mcp ledger verify`): an acknowledgement is bound to its place in the ledger, so nothing was recorded');
    const at = new Date(now).toISOString();
    const reason = setupAckReason(x);
    const payload = setupAckPayload(x, key, at, { ledgerTip, by, reason });
    const proof = proofFor(signer, payload);
    if (!verifyOwnerSigBy(key, payload, proof)) throw new Error('the owner key signature does not verify');
    const entry = recordSetupAcknowledgement({ anchoring: { seq: x.seq, hash: x.hash }, setupExempt: ackCounts(x), key, proof, at, by, reason, ledgerTip });
    return { seq: entry.seq, at, anchoring: { seq: x.seq, hash: x.hash }, exemption: x, fingerprint: fp(key) };
  });
}
/** The doctor row for an exempt anchoring (ledgerAnchorExemption): {text, fix}. */
export function anchorExemptionText(x) {
  const { what, after } = exemptParts(x);
  const at = String(x.at ?? '').slice(0, 16).replace('T', ' ');
  return {
    text: `anchored${at ? ` ${at} UTC` : ''} on a ledger that held only ${what}${x.through ? ` (entries 1 to ${x.through})` : ''}, so it counted as a new install's first start, not as an owner state started over${x.seq ? ` (ledger entry ${x.seq})` : ''}. Expected on a new install after ${after}; a ledger cut back to such records, with the owner state${HWM_ON ? ' and the head copies outside the state folder' : ''} deleted, looks the same`,
    fix: 'if this was a new install (you ran `owner-key init`, then `upstream add` or `agents add`, then the first start), run `leeway-mcp owner-state acknowledge-setup` in your own terminal: it shows these records and signs an acknowledgement with your owner key. If it was not, compare the ledger with a backup (`leeway-mcp ledger verify`, `leeway-mcp ledger export`) and see docs/AGENT_PROOF.md',
  };
}
/**
 * The doctor row for exempt anchoring `x` with its acknowledgement status (setupAckStatus): {ok: true, text} when the
 * owner acknowledged it, else {ok: false, text, fix} (the `!` row).
 */
export function setupAckRow(x, status) {
  const at = String(x.at ?? '').slice(0, 16).replace('T', ' ');
  const ackAt = (a) => String(a.at).slice(0, 16).replace('T', ' ');
  // a custom ledger path without LEEWAY_OWNER_PUBKEY (hands-on review 1.9.0d, P3-1): the key in force is whatever the
  // owner state file names, which nothing checks there, so a signature of it does not show the owner made it. A `!` row,
  // like the ✗ `owner key pin` row next to it, not a ✓: anything running as this OS user can put its own key in that file
  // and sign such an entry
  if (status?.ack && status.unpinned) {
    return { ok: false, text: `setup records acknowledged on ${ackAt(status.ack)} UTC (ledger entry ${status.ack.seq}) with owner key ${status.ack.fingerprint}, the key the owner state file names: on this custom ledger path that file is not checked against the ledger and LEEWAY_OWNER_PUBKEY is not set, so this does not show that the owner signed it. The anchoring${at ? ` ${at} UTC` : ''} on a ledger that held only ${exemptParts(x).what}${x.through ? ` (entries 1 to ${x.through})` : ''} counted as a new install's first start${x.seq ? ` (ledger entry ${x.seq})` : ''}`, fix: `compare ${status.ack.fingerprint} with the public key \`leeway-mcp owner-key init\` printed for you: if it is yours, set LEEWAY_OWNER_PUBKEY to it in the environment of every MCP client and service that uses this state folder (then only that key's acknowledgement counts and this row is ✓); if it is not, stop the agent and see docs/AGENT_PROOF.md` };
  }
  if (status?.ack) {
    return { ok: true, text: `setup records acknowledged by the owner on ${ackAt(status.ack)} UTC (ledger entry ${status.ack.seq}, owner key ${status.ack.fingerprint}): the anchoring${at ? ` ${at} UTC` : ''} on a ledger that held only ${exemptParts(x).what}${x.through ? ` (entries 1 to ${x.through})` : ''} was this install's first start` };
  }
  const r = anchorExemptionText(x);
  const moved = status?.moved ?? [];
  const movedText = moved.length ? `. Ledger entr${moved.length > 1 ? 'ies' : 'y'} ${moved.map((m) => `${m.seq} (signed to follow entry ${m.after ?? '?'})`).join(', ')} acknowledge${moved.length > 1 ? '' : 's'} it with the owner key in force but ${moved.length > 1 ? 'are' : 'is'} no longer where ${moved.length > 1 ? 'they were' : 'it was'} signed: entries before ${moved.length > 1 ? 'them' : 'it'} were removed or rewritten and the ledger rebuilt, so ${moved.length > 1 ? 'they do' : 'it does'} not count` : '';
  const notPinned = status?.notPinned ?? [];
  const pinText = status?.pinMismatch ? `. LEEWAY_OWNER_PUBKEY pins owner key ${fp(status.pin)}, not the owner key in force (${fp(status.key)}): only an acknowledgement signed with the pinned key counts${notPinned.length ? ` (ledger entr${notPinned.length > 1 ? 'ies' : 'y'} ${notPinned.map((n) => n.seq).join(', ')}, signed with ${notPinned[0].fingerprint}, do${notPinned.length > 1 ? '' : 'es'} not)` : ''}` : '';
  const bad = (status?.bad ?? []).filter((s) => s != null);
  const badText = bad.length ? `. Ledger entr${bad.length > 1 ? 'ies' : 'y'} ${bad.join(', ')} claim${bad.length > 1 ? '' : 's'} to acknowledge it but ${bad.length > 1 ? 'do' : 'does'} not count (not signed with the owner key in force, or naming another anchoring)${status?.probation ? '' : ': if you did not write them, something running as your OS user did'}` : '';
  const earlier = status?.earlier ?? [];
  const earlierText = earlier.length ? `. Ledger entr${earlier.length > 1 ? 'ies' : 'y'} ${earlier.map((e) => `${e.seq} (owner key ${e.fingerprint})`).join(', ')} acknowledged it with an earlier owner key of this owner state; only the owner key in force counts` : '';
  if (status?.pinMismatch) return { ok: false, text: `${r.text}${pinText}${movedText}${earlierText}${badText}`, fix: 'see the `owner key pin` or `owner change` row: once the owner key in force is the pinned key, run `leeway-mcp owner-state acknowledge-setup` in your own terminal' };
  if (status?.probation) return { ok: false, text: `${r.text}${movedText}${earlierText}${badText}`, fix: `the owner key in force is on probation, so it cannot acknowledge these records (${PROBATION_HOW}). If this was not a new install, compare the ledger with a backup (\`leeway-mcp ledger verify\`, \`leeway-mcp ledger export\`) and see docs/AGENT_PROOF.md` };
  return { ok: false, text: `${r.text}${movedText}${earlierText}${badText}`, fix: earlier.length ? `run \`leeway-mcp owner-state acknowledge-setup\` again in your own terminal: it signs with the owner key in force. ${r.fix.replace(/^if this was a new install[^.]*\. /, '')}` : r.fix };
}

// Corroboration (default ledger path, where the ledger's head is kept outside the state folder): the owner state heads the
// ledger recorded since the last owner reset, in order. The first is the anchor's.
const CORROBORATE = HWM_ON;
const HEAD_RE = /^[0-9a-f]{64}$/;
// The ledger's lines are read in 1 MiB chunks (ledgerscan.js forEachLedgerLine), not the whole file at once
export function ledgerOwnerHeads(file = ledgerLog) {
  let anchor = null, heads = [], resetAt = null, resetSeq = null, resetBy = null;
  // the owner states before each reset (their anchor and heads), for the policy locks a reset does not end (1.15)
  const eras = [];
  // the owner-state resets accepted with an owner key signature (review 3, R3-M1): {seq, resetSeq, key, sig}
  const accepts = [];
  forEachLedgerLine(file, '"owner_state_', (line) => {
    let e; try { e = JSON.parse(line); } catch { return; }
    if (e?.kind === 'owner_state_reset_accepted') { const m = /^entry-(\d{1,15})$/.exec(String(e.target ?? '')); if (m && e.acceptProof && typeof e.acceptProof.key === 'string' && typeof e.acceptProof.sig === 'string' && Number.isSafeInteger(e.seq) && Number(m[1]) < e.seq && accepts.length < 10_000) accepts.push({ seq: e.seq, resetSeq: Number(m[1]), key: e.acceptProof.key, sig: e.acceptProof.sig }); return; }
    if (e?.kind === 'owner_state_reset') { if (anchor) eras.push({ anchor, heads, resetAt: e.at ?? null, resetSeq: Number.isSafeInteger(e.seq) ? e.seq : null, prevResetSeq: resetSeq }); anchor = null; heads = []; resetAt = e.at ?? null; resetSeq = Number.isSafeInteger(e.seq) ? e.seq : null; resetBy = e.by ?? null; return; }
    if ((e?.kind === 'owner_state_anchored' || e?.kind === 'owner_state_changed') && HEAD_RE.test(String(e.target ?? ''))) {
      if (e.kind === 'owner_state_anchored' && !anchor) anchor = e.target;
      if (anchor) heads.push(e.target);
    }
  });
  return { anchor, heads, resetAt, resetSeq, resetBy, eras, accepts };
}
// why `records` do not match what the ledger recorded, or null when they do
function mismatch(records, L) {
  const f = fold(records);
  if (!f.accepted) return 'it has no anchor';
  if (f.anchorHead !== L.anchor) return 'its anchor is not the one the ledger recorded';
  const lost = L.heads.filter((h) => !f.heads.has(h));
  if (lost.length) return `${lost.length} owner state change(s) the ledger recorded are missing from it${invalidNote(f)}`;
  return null;
}
// the records a fold ignored for a setting Leeway never writes (invalidSetting), said with a mismatch: an older version
// takes such a record and may have recorded a head on top of it
const invalidRecords = (f) => f.ignored.filter((x) => x.invalid && !x.r.computedHere);
const invalidList = (xs) => [...new Set(xs.map((x) => `${x.r.kind ?? 'record'} ${x.r.at ?? ''}: ${invalidSetting(x.r.state) ?? 'state'}`.replace(' :', ':')))].slice(0, 3).join('; ');
// the older version that may take a record this one ignores for a setting it never writes (invalidSetting). 1.5.2 takes
// any; 1.5.3 to 1.10 check the settings they know with the same ranges (1.5.3 review r3, R3-1), and since 1.11 a later
// record's circuit breaker is read, not set aside (G-1). Named as a range: the operator need not know which of them ran
// (red team 1.11 owner state round 2, G-1: "Leeway 1.5.2" was named for a record 1.10 took)
const OLDER_TAKES = '1.10 or earlier';
const invalidNote = (f) => { const xs = invalidRecords(f); return xs.length ? `; it also holds ${xs.length} record(s) with a setting out of range or of the wrong type (${invalidList(xs)}), which this version ignores and an older Leeway (${OLDER_TAKES}) may not` : ''; };
const RESET_HOW = 'run `leeway-mcp owner-state reset` in your own terminal (it records the reset in the ledger and alerts the owner channels; the next server start anchors the settings it starts with)';
// the refusal's advice when the ledger recorded a change on top of a record this version ignores (invalidNote): a backup
// from before that record lacks the change too, so it is refused the same way; only a reset recovers (review r3, R3-4)
const ON_TOP_HOW = (name) => `an older Leeway (${OLDER_TAKES}) may take such a record and record its own changes on top of it, so a backup of ${name} lacks the missing change as well and is refused the same way. Stop running Leeway ${OLDER_TAKES} on this state folder, then ${RESET_HOW}`;
// a ledger event that carries an owner state head (corroboration); best effort: a head missing from the ledger is not a
// mismatch (only a head the ledger has and the file lacks is)
function recordHead(kind, head, reason, extra = {}) {
  if (CORROBORATE) recordEvent(kind, { ...extra, target: head, reason: String(reason).slice(0, 160) });
}

/**
 * Moves the lines of the records in `drop` (and the lines that cannot be read) out of `file` into `aside`, as written:
 * `file` is rewritten with the other lines (their own text), and only once that worked are the moved lines appended to
 * `aside`, so a failed start never adds them twice. `aside` must be a plain file or absent: never a directory, a link,
 * a junction or a hard link (a file with another name), and it is never written through one. When the append fails
 * after the rewrite, `file` is put back as it was. A tmp file is never left behind when its write or the rename fails.
 * Returns {ok, records, lines, unreadable} or {ok: false, error}; when `file` cannot be put back either (a full disk),
 * {ok: false, lost: true, error, restoreError, records, lines, unreadable}: `file` holds the other lines (`records`,
 * `lines`) and the moved lines are in neither file (review r4, R4-3).
 */
// the tmp files moveAside writes (`<file>.<pid>.<8 hex>.tmp`). A recording start removes those a crash between the write
// and the rename left behind, under the ledger lock, once they are TMP_MAX_AGE_MS old: never a tmp another process may
// still be writing, nor a file of any other name (review r4, R4-2)
const TMP_RE = /^\.\d+\.[0-9a-f]{8}\.tmp$/;
const TMP_MAX_AGE_MS = 5 * 60_000;
function sweepTmp(file, now = Date.now()) {
  const dir = path.dirname(file), base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.startsWith(`${base}.`) || !TMP_RE.test(n.slice(base.length))) continue;
    try { const p = path.join(dir, n), st = fs.lstatSync(p); if (st.isFile() && now - st.mtimeMs > TMP_MAX_AGE_MS) fs.rmSync(p, { force: true }); } catch { /* gone, or in use */ }
  }
}
function moveAside(file, aside, lines, drop) {
  const keep = lines.filter((l) => l.r && !drop.has(l.r)), out = lines.filter((l) => !l.r || drop.has(l.r));
  const kept = { records: keep.map((l) => l.r), lines: keep, unreadable: out.filter((l) => !l.r).length };
  const text = (ls) => ls.map((l) => l.text).join('\n') + (ls.length ? '\n' : '');
  const notPlain = (st) => (st.isSymbolicLink() ? 'a link or junction' : st.isDirectory() ? 'a directory' : st.isFile() && st.nlink > 1 ? `a hard link (one of ${st.nlink} names of the same file)` : 'not a plain file');
  const lstat = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const replace = (body) => {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    // removed unless the rename took it, also when the write fails part way (a full disk); never one this call did not
    // create (`wx` failing with EEXIST) (review r4, R4-2)
    let ours = false;
    try {
      try { fs.writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' }); } catch (e) { ours = e.code !== 'EEXIST'; throw e; }
      ours = true;
      fs.renameSync(tmp, file);
      ours = false;
    } finally { if (ours) try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } }
  };
  const err = (e) => String(e?.code ? `${e.code}: ${e.message}` : e?.message ?? e).replace(/^(\w+): \1: /, '$1: ').slice(0, 300);
  let original;
  try {
    const st = lstat(aside);
    if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`${aside} is ${notPlain(st)}`);
    // a file made read-only is left as it is on every platform: on Linux and macOS the rename below would replace it
    // anyway (a read-only file in a writable folder), and with mode 600, so only Windows kept it (Linux CI, 1.5.3)
    fs.accessSync(file, fs.constants.W_OK);
    original = fs.readFileSync(file, 'utf8');
    replace(text(keep));
  } catch (e) { return { ok: false, error: err(e) }; }
  let fd = null;
  try {
    // created here (`wx`: fails on anything already there, a link included), or an existing plain file opened without
    // creating anything; then the path must still name the file that was opened (not a link put there meanwhile), and the
    // file must have no other name: a hard link to another file (the ledger, say) is refused like a link (review r4, R4-1).
    // Checked on the open file, after the rewrite: a hard link to the owner state file itself then names only its old text
    try { fd = fs.openSync(aside, 'wx', 0o600); } catch (e) { if (e.code !== 'EEXIST') throw e; fd = fs.openSync(aside, 'r+'); }
    const st = fs.fstatSync(fd), ls = fs.lstatSync(aside);
    if (!st.isFile() || st.nlink !== 1 || ls.isSymbolicLink() || !ls.isFile() || st.ino !== ls.ino || st.dev !== ls.dev) throw new Error(`${aside} is ${notPlain(st.isFile() && st.nlink !== 1 && !ls.isSymbolicLink() ? st : ls)}`);
    // on a line of their own when the file there does not end with a newline (review r4, R4-4)
    let lead = '';
    if (st.size > 0) { const last = Buffer.alloc(1); fs.readSync(fd, last, 0, 1, st.size - 1); if (last[0] !== 0x0a) lead = '\n'; }
    fs.writeSync(fd, lead + text(out), st.size);
  } catch (e) {
    // the moved lines were ignored anyway; the WARNING names the error, and says so when they are in neither file
    try { replace(original); } catch (e2) { return { ok: false, lost: true, error: err(e), restoreError: err(e2), ...kept }; }
    return { ok: false, error: err(e) };
  } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
  return { ok: true, ...kept };
}

/**
 * Compares the configured owner state with the anchored one. `write` (the server at start, and after a confirmation):
 * anchors, records tightenings and held changes, writes ledger entries. Without `write` (doctor, CLI commands) it only
 * reads. Throws when the owner state file does not match what the ledger recorded and no copy does (fail closed: the
 * server does not start). Returns {accepted, configured, effective, held: [{change, nonce, items, from, to, state,
 * rejected}], notes, warnings, newlyHeld, anchoredNow, records, corroborated}.
 */
/** The start of the warning an adoption of the first owner key gives (doctor shows it in the owner trust row instead). */
export const ADOPTED_WARNING_RE = /^the first owner key \([^)]*\) was accepted without confirmation/;
export function evaluateOwnerState(opts = {}) {
  // `configuredAs` (configuredStateWithKey): another configured state, to read what a start with it would see; never written
  if (opts.write && opts.configuredAs) throw new Error('evaluateOwnerState: configuredAs is read only');
  return opts.write ? withLock(() => evaluateUnlocked(opts)) : evaluateUnlocked(opts);
}
function evaluateUnlocked({ write = false, follow = false, now = Date.now(), file = ownerStateFile, configuredAs = null } = {}) {
  let cur = configuredAs ?? configuredState();
  let curHash = stateHash(cur);
  let { records, bad, missing, lines } = readRecords(file);
  const ownerFileMissing = missing;
  const notes = [], warnings = [];
  // warnings said at start but not sent to the owner channels again (an alert for the same held change went out in the
  // last 24 hours: ALERT_EVERY_MS)
  const muted = [];
  const at = new Date(now).toISOString();
  const copies = HWM_ON ? anchorFiles(ledgerLog) : [];
  // `follow` (the firewall proxy): it anchors a state folder nobody anchored yet, and otherwise only reads: it runs with the
  // stricter of anchored and its own settings and records nothing (a firewall.env that differs from leeway.env must not
  // hold or tighten the owner state for every client: hands-on re-review P2)
  const record = write && !follow;
  if (record) sweepTmp(file);
  const L = CORROBORATE ? ledgerOwnerHeads() : null;
  let reset = null;
  if (CORROBORATE) {
    if (L.anchor) {
      const why = mismatch(records, L);
      if (why) {
        // a copy outside the state folder that matches the ledger: restore it (a deleted, emptied or replaced file). Every
        // copy is tried, not only the longest (hands-on re-review P3-1)
        const copy = readAnchors(ledgerLog).owners.find((c) => !mismatch(c.records, L));
        if (copy) {
          warnings.push(`the owner state file ${file} was ${missing ? 'deleted' : `replaced or edited (${why})`}; Leeway restored it from its copy outside the state folder (${copies.join(', ')}), which matches the ledger. If you did not do this, something running as your OS user (the agent?) tried to change what the owner set up. To start over on purpose: ${RESET_HOW}`);
          records = copy.records; lines = records.map((r) => ({ text: JSON.stringify(r), r }));
          if (write) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 }); recordEvent('owner_state_restored', { reason: `owner state file ${missing ? 'deleted' : 'replaced or edited'}; restored from the copy outside the state folder` }); }
        } else {
          const fx = fold(records), onTop = invalidRecords(fx).length > 0 && L.heads.some((h) => !fx.heads.has(h));
          throw new Error(`the owner state file ${file} ${missing ? 'is missing' : `does not match the owner state the ledger recorded (${why})`}, and no copy outside the state folder matches the ledger either (${copies.join(', ') || 'none'}). ${onTop ? `Leeway refuses to start, and owner actions are refused: ${ON_TOP_HOW(path.basename(file))}` : `Something replaced or deleted them: if you did not, something running as your OS user (the agent?) did. Leeway refuses to start, and owner actions are refused, until the owner checks: restore ${path.basename(file)} from a backup, or, to start over, ${RESET_HOW}`}. See docs/AGENT_PROOF.md`);
        }
      }
    } else if (records.some((r) => r.kind === 'anchor')) {
      // an owner state the ledger never recorded (planted before the first start, or left from before an owner reset)
      warnings.push(`the owner state file ${file} is not recorded in the ledger${L.resetAt ? ` (the owner state was reset ${String(L.resetAt).slice(0, 16).replace('T', ' ')} UTC)` : ''}: Leeway ignored it and anchors the settings it starts with`);
      if (write) { try { fs.renameSync(file, `${file}.unrecorded-${Date.now()}`); } catch { /* the anchor below is appended after its records: fold keeps the first anchor, so: */ fs.writeFileSync(file, '', { mode: 0o600 }); } }
      records = []; lines = []; missing = true;
    }
  }
  if (bad) warnings.push(`${bad} line(s) of ${file} cannot be read and were ignored`);
  let f = fold(records);
  // records with a setting Leeway never writes (a limit that is not a number, out of range, ...: invalidSetting). The fold
  // ignores them; a recording start also moves them out of the file into <file>.invalid (a ledger entry records it), so
  // an older version on the same state folder (1.5.2, which takes such a record without proof and then puts NaN limits in
  // force) never reads them either, and says so (review r2, F2). The owner state head does not change: no version that
  // ignores them counts them, and none of them is in the ledger. Lines that cannot be read go with them, as written. A
  // move that fails (<file>.invalid is not a plain file, the file is read-only, ...) changes nothing: the records stay
  // ignored, the server starts, and a WARNING names the path and the error (review r3, R3-2)
  const invalid = invalidRecords(f);
  if (invalid.length) {
    const what = `${invalid.length} record(s) in ${file} with a setting out of range or of the wrong type (${invalidList(invalid)})`;
    const why = 'Leeway never writes such a record (it could turn limits off in Leeway 1.5.2). If you did not edit the file, something running as your OS user (the agent?) tried to change what the owner set up: see docs/AGENT_PROOF.md';
    if (record) {
      const aside = `${file}.invalid`;
      const moved = moveAside(file, aside, lines, new Set(invalid.map((x) => x.r)));
      if (moved.ok) {
        records = moved.records; lines = moved.lines;
        recordEvent('owner_state_restored', { reason: `${invalid.length} owner state record(s) with a setting out of range or of the wrong type moved to ${path.basename(aside)}` });
        f = fold(records);
        warnings.push(`${what}${moved.unreadable ? ` and ${moved.unreadable} line(s) that cannot be read` : ''} were ignored and moved to ${aside}. ${why}`);
      } else if (moved.lost) {
        // the append and the putting back both failed (a full disk): the file holds every other record, as it was, and
        // the moved lines are in neither file (review r4, R4-3)
        records = moved.records; lines = moved.lines;
        f = fold(records);
        warnings.push(`${what}${moved.unreadable ? ` and ${moved.unreadable} line(s) that cannot be read` : ''} are ignored and were taken out of ${path.basename(file)}, but could not be written to ${aside} (${moved.error}), and ${path.basename(file)} could not be put back as it was either (${moved.restoreError}): those lines could not be kept in either file. Every other record in ${path.basename(file)} is kept as it was, and Leeway starts. Free disk space and check ${path.basename(aside)}. ${why}`);
      } else warnings.push(`${what} are ignored, but could not be moved to ${aside} (${moved.error}). Leeway starts and keeps ignoring them; Leeway 1.5.2 still reads them from ${path.basename(file)}. Make ${path.basename(aside)} a plain file or move it away, make ${path.basename(file)} writable, and restart. ${why}`);
    } else warnings.push(`${what} are ignored. ${why}`);
  }
  // 1.11 forward compatibility (breaker.js breakerCarry): a breaker field or signal of a later version that this version
  // does not know is kept in what this start writes, so a start here never drops it (it is ignored for every decision)
  if (cur.limits?.breaker && f.accepted?.limits?.breaker) {
    const carried = breakerCarry(f.accepted.limits.breaker, cur.limits.breaker);
    if (carried !== cur.limits.breaker) { cur = { ...cur, limits: { ...cur.limits, breaker: carried } }; curHash = stateHash(cur); }
  }
  // an older version (1.10 or earlier) started on this state folder while LEEWAY_ALLOWLIST_PARTIES was on: it does not
  // enforce the switch, and the state it recorded keeps it only because this version reads that record so (inheritMissing).
  // Said at every start (and by doctor) until the owner acknowledges that record with the owner key (`owner-state
  // acknowledge-older`: a signed ledger entry naming its head), confirms a change on this version, or resets
  // 1.12: and decision entries without the ledger marker after its first marked entry (an older version decided, whether or
  // not its start recorded anything in the owner state: red team N4 round 2, V1), until acknowledged the same way
  const older = olderAckView(f, { records, now });
  const olderAt = older.recs.length ? older.pending.at(-1).at : null;
  if (write) warnings.push(...olderWarnings(older));
  let anchoredNow = false, exemptAlert = null;
  const newlyHeld = [];
  // a record this process only computed (it does not write: doctor, CLI commands, the firewall) is marked, so doctor can
  // tell what the server recorded from what its own settings would change
  const add = (r, w = record) => { if (w) appendRecord(r, file); records.push(w ? r : { ...r, computedHere: true }); };
  if (!f.accepted) {
    // with an owner key, the 1.8.0 first-run exemption (owner-signed upstream records, agent records); without one, the
    // 1.9.0 rule (setup records never make the ledger used)
    const keyed = cur?.owner?.mode === 'key';
    // with a key, a ledger holding only stop switch entries is a new one too (no setup record to exempt: no NOTE)
    const stopsOnly = keyed && ledgerHasLines() && ((r) => Boolean(r) && !(r.upstream.length + r.agents) && r.stops === r.through)(ledgerOnlySetupRecords());
    const exempt = keyed && ledgerHasLines() && !stopsOnly ? ownerRecordsOnly(cur) : null;
    const used = keyed ? ledgerHasLines() && !exempt && !stopsOnly : ledgerEntries();
    const notPre152 = used ? pre152Why(ownerFileMissing) : 'unused';
    const upgraded = used && notPre152 == null;
    anchoredNow = true;
    add({ v: 1, at, kind: 'anchor', state: cur, hash: curHash, ...(used && { onUsedLedger: true }), ...(upgraded && { upgradedFromPre152: true }) }, write);
    f = fold(records);
    const others = otherAnchors();
    if (others.length) warnings.push(`a new owner state was anchored for ${ledgerLog}, but this OS user already has Leeway owner states anchored for ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` (+${others.length - 3})` : ''}. If you did not point Leeway at a new state folder (LEEWAY_LEDGER, HOME or USERPROFILE in the MCP client config), something running as your OS user (the agent?) did, possibly to leave the owner's settings behind`);
    if (upgraded) {
      warnings.push(`the owner state was anchored now, at what looks like the first start after an upgrade from leeway-mcp 1.5.1 or earlier: the ledger has entries, but none that leeway-mcp 1.5.2 or later writes, and no copy of its head outside the state folder. It is anchored as an upgraded install, like one that ran 1.5.2 to 1.8.x first: not bounded${keyed ? ', and the owner key is unconfirmed (it existed before this start) but not on probation' : ''}. If you did not upgrade from such a version, something running as your OS user (the agent?) replaced the ledger, its head copies and the owner state together: see docs/AGENT_PROOF.md. Anchored: ${describe(cur)}`);
      const why = `anchored at the first start after an upgrade from leeway-mcp 1.5.1 or earlier: ${describe(cur)}`;
      if (write) { if (CORROBORATE) recordHead('owner_state_anchored', f.head, why, { upgradedFromPre152: true }); else recordEvent('owner_state_anchored', { upgradedFromPre152: true, reason: why.slice(0, 160) }); }
    } else if (used) {
      const upgradeCase = notPre152 !== 'the ledger has entries leeway-mcp 1.5.2 or later wrote' && notPre152 !== 'the owner state file was there';
      warnings.push(`the owner state was anchored now, on a ledger that already has entries: an owner reset, or the owner state file was deleted${upgradeCase ? `, or an upgrade from leeway-mcp 1.5.1 or earlier that Leeway could not tell apart from those (${notPre152})` : ''}. ${USED_LEDGER_BOUND}. Ways out: ${USED_LEDGER_WAYS_OUT}. Anchored: ${describe(cur)}`);
      if (write) { if (CORROBORATE) recordHead('owner_state_anchored', f.head, `anchored on a ledger with entries: ${describe(cur)}`); else recordEvent('owner_state_anchored', { reason: `anchored on a ledger with entries: ${describe(cur)}`.slice(0, 160) }); }
    } else {
      notes.push(`owner state anchored: ${describe(cur)}`);
      if (exempt) notes.push(exemptNote(exempt));
      // an exempt anchoring is recorded on a custom ledger path too (with no head: nothing corroborates it there)
      const setupExempt = exempt ? { upstream: exempt.upstream, adopted: exempt.adopted, agents: exempt.agents, through: exempt.through } : null;
      if (write && CORROBORATE) recordHead('owner_state_anchored', f.head, `anchored: ${describe(cur)}`, setupExempt ? { setupExempt } : {});
      else if (write && setupExempt) recordEvent('owner_state_anchored', { setupExempt, reason: `anchored: ${describe(cur)}`.slice(0, 160) });
      if (write && exempt) exemptAlert = exemptNote(exempt);
    }
  }
  let acc = f.accepted;
  // the owner identity in force (1.15, trustWalk): an owner identity loosening recorded without its wait leaves the one
  // before it in force, so the opt-out it recorded lets nothing through unprotected
  const trust0 = acc ? identityInForce(records.filter((r) => !r.computedHere)) : null;
  const optOutInForce = !trust0?.identity || trust0.owner.mode === 'opt-out';
  // the accepted state differs from this process's: another hash, or (1.6.0) the same hash with a field the accepted
  // state inherited from before an older version's record (inheritMissing) that this process has looser, e.g. a 1.5.3
  // record of the default settings after the owner raised the reservation TTL: its hash is the one a 1.6.0 start with the
  // default TTL computes, and going back to the default is still a held loosening
  const differs = () => f.acceptedHash !== curHash || heldItems(f.accepted, cur).length > 0;
  if (differs()) {
    let items = heldItems(acc, cur);
    if (items.length && adoptable(acc, cur)) {
      const s = { ...acc, owner: cur.owner };
      // the micro daily cap at its default follows the owner key (1.5.3): recorded in the adoption itself, not as a
      // "tightened" record (review P3-2), and never above the anchored daily limit
      const la = acc.limits ?? {}, lc = cur.limits ?? {};
      const microMoves = microAtDefault(acc) && lc.microDailyDefault === true && lc.microDailyUsd != null
        && Math.min(lc.microDailyUsd, la.dailyLimitUsd ?? Infinity) !== la.microDailyUsd;
      if (microMoves) s.limits = { ...la, microDailyUsd: Math.min(lc.microDailyUsd, la.dailyLimitUsd ?? Infinity) };
      // `probation` (1.9.0, ownertrust.js): adopted by a version that puts an unconfirmed owner key on probation; older
      // versions ignore the field (the record's hash covers it as written, so the chain is the same for every version)
      add({ v: 1, at, kind: 'adopted', from: f.acceptedHash, to: stateHash(s), state: s, knows: KNOWS, probation: true });
      warnings.push(`the first owner key (${fp(cur.owner.key)}) was accepted without confirmation: this install had no owner key and no Telegram owner chat, so nothing can tell whether you or the agent created it.${microMoves ? ` With it, the default micro daily cap (LEEWAY_MICRO_DAILY_USD) moves from $${la.microDailyUsd} to $${s.limits.microDailyUsd}.` : ''} If you did not run \`leeway-mcp owner-key init\`, the agent is the owner now: see docs/AGENT_PROOF.md. From 1.9.0 the key is on probation: it approves and tightens, but nothing it loosens${microMoves ? ', this move included,' : ''} applies. Nothing that existed before it can confirm it, so it stays on probation until you run \`leeway-mcp setup\` yourself on a fresh state folder, or declare LEEWAY_OWNER=self`);
      f = fold(records); acc = f.accepted; items = heldItems(acc, cur);
      if (record) { recordEvent('owner_key_anchored', { reason: `first owner key ${fp(cur.owner.key)} accepted (no owner key or Telegram owner chat to confirm it)` }); recordHead('owner_state_changed', f.head, `adopted the first owner key ${fp(cur.owner.key)}`); }
    }
    if (!items.length) {
      if (f.acceptedHash !== curHash) {
        add({ v: 1, at, kind: 'tightened', from: f.acceptedHash, to: curHash, state: cur, knows: KNOWS }); f = fold(records); acc = f.accepted;
        if (record) recordHead('owner_state_changed', f.head, `tightened: ${describe(cur)}`);
      }
    } else if (acc.owner.mode === 'opt-out' && cur.owner.mode === 'opt-out' && optOutInForce) {
      add({ v: 1, at, kind: 'unprotected', from: f.acceptedHash, to: curHash, state: cur, knows: KNOWS });
      warnings.push(`applied without confirmation because ${UNKEYED_ENV}=${UNKEYED_VALUE} is anchored (nothing is protected): ${items.join('; ')}`);
      f = fold(records); acc = f.accepted;
      if (record) recordHead('owner_state_changed', f.head, `unprotected (opt-out anchored): ${items.join('; ')}`);
    } else {
      const from = f.acceptedHash, id = changeId(from, curHash);
      if (![...f.held.values()].some((h) => h.change === id && h.to === curHash)) {
        // held at this head with a fresh nonce: a change held again after the state moved on is a new held record (a new
        // ledger entry and alert, hands-on review P3-1), and only a confirmation of this record moves the state
        const quiet = record && alertedRecently(records, id, f.head, now);
        const r = { v: 1, at, kind: 'held', change: id, nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from, to: curHash, state: cur, knows: KNOWS, items, ...(quiet && { alert: false }) };
        add(r); if (record) newlyHeld.push(r); f = fold(records);
        if (record) recordEvent('owner_change_held', { target: id, reason: items.join('; ').slice(0, 160) });
      }
    }
  }
  // A start with the anchored settings withdraws the held changes recorded at this state: whoever asked for them has put
  // the settings back (a limit set back, a client given the owner key settings again), so "undone" means undone and no
  // stale held change keeps doctor failing (hands-on re-review P2)
  const withdrawnNow = [];
  if (record && !differs()) {
    for (const h of [...f.held.values()].filter((x) => !x.computedHere)) {
      add({ v: 1, at, kind: 'withdrawn', change: h.change, nonce: h.nonce, base: h.base });
      withdrawnNow.push(h);
      recordEvent('owner_change_withdrawn', { target: h.change, reason: `this start has the anchored settings: ${(h.items ?? []).join('; ')}`.slice(0, 160) });
    }
    if (withdrawnNow.length) {
      f = fold(records);
      const w = `held owner change${withdrawnNow.length > 1 ? 's' : ''} ${withdrawnNow.map((h) => h.change).join(', ')} (${withdrawnNow.flatMap((h) => h.items ?? []).join('; ')}) withdrawn: this server starts with the anchored settings. A start with other settings recorded ${withdrawnNow.length > 1 ? 'them' : 'it'}: if another MCP client, the firewall or a container shares this state folder, give it the same owner settings as this one (${withdrawnNow.some((h) => keyDowngrade(f.accepted, h.state)) && f.accepted?.owner?.mode === 'key' ? `LEEWAY_OWNER_PUBKEY=${f.accepted.owner.key}` : 'owner key'}, Telegram owner chat, limits); if you did not start one, something running as your OS user (the agent?) tried other settings`;
      warnings.push(w);
      // withdrawing held records whose own alert was muted is not alerted either (one held and one withdrawn alert per change per 24 h)
      if (withdrawnNow.every((h) => h.alert === false)) muted.push(w);
    }
  }
  // what the file holds (without the records this process only computed): the state a confirmation must answer
  const fRec = fold(records.filter((r) => !r.computedHere));
  // 1.9.0 probation (ownertrust.js): a held loosening an unconfirmed owner key cannot confirm says so, and what works
  let trustNow = null;
  try { trustNow = ownerTrust({ records }); } catch { trustNow = null; }
  // policy locks (1.15, policylock.js): the ledger's lock entries signed with an owner key of the recorded history
  const lockView = policyLocksOf(records.filter((r) => !r.computedHere), now, file);
  const activeLocks = lockView.locks.filter((l) => l.active);
  // (a lock whose key cannot be checked, policyLocksOf, is a ceiling only: it never refuses a confirmation, review 3, R3-M1)
  const refusing = activeLocks.filter((l) => !l.unverifiedKey);
  const lockedOf = (ff, r) => (refusing.length && ff.accepted ? lockedItems(ff.accepted, readState(ff.accepted, breakerRead(ff.accepted, r.state).state, r).state, refusing, looser) : []);
  const probationOf = (items) => (trustNow?.probation && !probationMayConfirm({ items }) ? (trustNow.telegramCounts && trustNow.telegramAnchored ? 'telegram' : 'bound') : null);
  // the loosening items of a held record, read as its version reads it (readState, 1.5.3 parity)
  // (a circuit breaker value Leeway never writes is listed too, as not read: G-1, the owner sees it before confirming)
  const heldOf = (ff, r) => { const br = breakerRead(ff.accepted, r.state); return [...heldItems(ff.accepted, readState(ff.accepted, br.state, r).state), ...(br.bad ? [BREAKER_NOT_READ_ITEM] : []), ...(br.tradingBad ? [TRADING_NOT_READ_ITEM] : []), ...(br.reduceBad ? [REDUCE_NOT_READ_ITEM] : []), ...(br.delayBad ? [DELAY_NOT_READ_ITEM] : [])]; };
  // the wait of a held identity loosening (1.15): started by a first confirmation, the change applies at a confirmation after it
  let Lw = null;
  try { Lw = ledgerOwnerSafety(); } catch { Lw = null; }
  // (a wait counts only when the owner identity in force started it: identityWait)
  const authOf = (ff) => (trust0?.identity ? { owner: trust0.owner, telegram: trust0.telegram } : ff.accepted ? identityOf(ff.accepted) : null);
  const waitOf = (ff, r) => {
    const d = ff.accepted ? delayOf(ff.accepted.limits) : 0;
    if (!(d > 0)) return null;
    const idi = identityItems(ff.accepted, readState(ff.accepted, breakerRead(ff.accepted, r.state).state, r).state);
    const q = idi.length ? identityWait(Lw, r, authOf(ff)) : null;
    return q == null ? null : { startedAt: q, eta: q + d * 1000, delay: d, items: idi };
  };
  const view = (ff) => (r) => { const items = heldOf(ff, r), pr = probationOf(items), wt = waitOf(ff, r); return { change: r.change, nonce: r.nonce, base: r.base, at: r.at, ...itemsOf(items, r, ff), ...(pr && { probation: pr }), ...(wt && { identityWait: wt }), from: r.from, to: r.to, state: r.state, ...(knownOf(r).length && { knows: knownOf(r) }), rejected: ff.rejected.has(r.nonce), ...(r.alert === false && { alert: false }), ...(keyDowngrade(ff.accepted, r.state) && { keyDowngrade: true, ownerKey: ff.accepted.owner.key }), ...(breakerNeedsKey(ff.accepted, readState(ff.accepted, r.state, r).state) && { breakerKey: true }), ...(flagNeedsKey(ff.accepted, readState(ff.accepted, breakerRead(ff.accepted, r.state).state, r).state) && { flagKey: true }), ...(tradingNeedsKey(ff.accepted, readState(ff.accepted, breakerRead(ff.accepted, r.state).state, r).state) && { tradingKey: true }), ...(reduceNeedsKey(ff.accepted, readState(ff.accepted, breakerRead(ff.accepted, r.state).state, r).state) && { reduceKey: true }), ...(delayNeedsKey(ff.accepted, readState(ff.accepted, breakerRead(ff.accepted, r.state).state, r).state) && { delayKey: true }), ...((() => { const lk = lockedOf(ff, r); return lk.length ? { locked: lk } : {}; })()), ...(noConfirmer(ff.accepted) && { noConfirmer: true }), ...(follow && { follow: true }) }; };
  const held = [...f.held.values()].filter((r) => r.to === curHash).map(view(f));
  let effective = held.length ? stricterOf(f.accepted, cur) : cur;
  // delayed loosening (1.15, docs/LOOSEN_DELAY.md): a confirmed loosening waits its delay; until then the limits and
  // execution of the state accepted before it are in force too (the stricter of each part)
  const delayed = pendingLoosenings(records.filter((r) => !r.computedHere), { now });
  for (const p of delayed) if (p.status === 'pending' || p.status === 'undated') effective = withFloor(effective, p.floor);
  // an owner identity loosening recorded without its wait (1.15, identityInForce): the owner key and Telegram owner chat
  // before it stay the ones in force, and nothing that identity did not decide loosens the limits past the state before
  // it (a floor no cancel lifts)
  const trust = identityInForce(records.filter((r) => !r.computedHere));
  const identityHeld = trust?.identity ? trust : null;
  if (trust?.floor) effective = withFloor(effective, trust.floor);
  // and the policy locks in force: nothing they hold goes past its ceiling before its date, whatever the owner state says
  if (activeLocks.length) effective = clampState(effective, activeLocks.map((l) => l.rules));
  if (identityHeld) effective = { ...effective, owner: identityHeld.owner, telegram: identityHeld.telegram };
  if (write && HWM_ON) writeOwnerCopy(ledgerLog, records.filter((r) => !r.computedHere));
  // every held change recorded against the anchored state, whatever settings this process has (doctor runs with the
  // terminal's settings, not the MCP client's)
  const recordedHeld = fRec.accepted ? [...fRec.held.values()].filter((r) => !r.computedHere && validRecord(r.state)).map(view(fRec)) : [];
  // held changes another start recorded (other settings than this process's): said at start, never applied here
  if (write) {
    for (const h of recordedHeld.filter((x) => !held.some((y) => y.nonce === x.nonce))) {
      const w = `owner change ${h.change} is held, recorded by a start with other settings than this one (${h.items.join('; ')}); it is not in force. ${heldAdvice(h)}`;
      warnings.push(w);
      if (alertedRecently(records, h.change, h.base, now)) muted.push(w);
    }
  }
  // an owner-state reset in the ledger (default ledger path): loud at every start until the owner accepts it, whoever
  // anchored after it (an agent can append the reset and an anchor of its own: hands-on re-review P1). The copies outside
  // the state folder keep the reset seq the owner accepted; `owner-state reset` clears it
  // the ledger marker's era (1.12, policy.js ensureLedgerMarker): a recording start on a ledger with no marked entry yet (an
  // upgrade) appends one, so that whatever an older version decides after this start is told apart. Best effort: the next
  // entry written carries the marker anyway
  if (record) { try { ensureLedgerMarker(now); } catch { /* the next write marks the ledger */ } }
  if (CORROBORATE && L.resetSeq) {
    const seen = readAnchors(ledgerLog).resetSeen;
    reset = { seq: L.resetSeq, at: L.resetAt, by: L.resetBy, accepted: seen >= L.resetSeq };
    if (write && !reset.accepted) warnings.push(`the owner state was reset at ${String(L.resetAt ?? '').slice(0, 16).replace('T', ' ')} UTC (ledger entry ${L.resetSeq}), and the settings anchored after it are in force: ${describe(fRec.accepted ?? cur)}${resetBreakerNote(fRec.accepted ?? cur)}. If you did not run \`leeway-mcp owner-state reset\`, something running as your OS user (the agent?) replaced what the owner set up: stop the agent and see docs/AGENT_PROOF.md. Once you have checked these settings, run \`leeway-mcp owner-state accept-reset\` in your own terminal (this warning repeats at every start until then)${resetRunsText(older, L.resetSeq)}`);
  }
  return { accepted: f.accepted, acceptedHash: f.acceptedHash, anchor: f.anchor, head: fRec.head, recorded: { accepted: fRec.accepted, acceptedHash: fRec.acceptedHash, head: fRec.head, heads: [...fRec.heads] }, configured: cur, effective, delayed, identityHeld, identityFloor: trust?.floor ? { ...trust.floor, items: trust.floorItems, change: trust.change } : null, locks: lockView, held, recordedHeld, withdrawn: withdrawnNow, reset, notes, warnings, muted, newlyHeld, anchoredNow, ignored: f.ignored, history: f.history, file, records, corroborated: CORROBORATE, follow, exemptAlert, ...(olderAt && { olderUnenforced: olderAt }), ...((older.pending.length || older.allRuns.length) && { olderRecord: older }) };
}

// Owner states anchored for other ledgers of this OS user (their copies outside the state folder), looked up in the anchor
// folders of the home folder in use and of the OS account's own home folder (os.userInfo(), which HOME or USERPROFILE do not
// change): a fresh anchor while others exist may be the agent pointing Leeway at a new state folder (hands-on review P2-d).
// `before` (ms): only the states anchored before that time (the anchor record's own time)
function otherAnchors({ before = null } = {}) {
  const homes = new Set([os.homedir()]);
  try { homes.add(os.userInfo().homedir); } catch { /* no passwd entry (a container) */ }
  const mine = new Set(HWM_ON ? anchorFiles(ledgerLog).map((f) => path.basename(f)) : []);
  const out = new Set();
  for (const h of homes) for (const d of anchorDirs(h)) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (!/^anchor-[0-9a-f]{16}\.json$/.test(n) || mine.has(n)) continue;
      try {
        const x = JSON.parse(fs.readFileSync(path.join(d, n), 'utf8'));
        const same = x?.ledger && path.resolve(x.ledger).toLowerCase() === path.resolve(ledgerLog).toLowerCase();
        if (!same && (x?.host == null || x.host === os.hostname()) && Array.isArray(x?.owner?.records) && x.owner.records.some((r) => r?.kind === 'anchor' && (before == null || Date.parse(r.at) < before))) out.add(String(x.ledger ?? n));
      } catch { /* unreadable */ }
    }
  }
  return [...out];
}

/**
 * The other owner states of this OS user that were anchored BEFORE this state folder's own anchor, while the owner key in
 * force is "confirmed (first start)" (hands-on review of the 1.9.0 release head, P3-3 H2; red-team 2, F4): an agent that
 * points LEEWAY_LEDGER (or HOME) at a new folder and runs setup there gets a key confirmed by that folder's first start.
 * The anchoring start warns once; this keeps it a start WARNING and a doctor `!` row at every later start while those
 * other states exist. `ev`: an evaluation (evaluateOwnerState), `trust`: ownertrust.js ownerTrust of its records.
 * Returns {others, text, fix}, or null (the anchoring start itself, which already warns, included).
 */
export function otherOwnerStatesBefore(ev, trust) {
  if (!ev || ev.anchoredNow || !trust?.key || trust.selfDeclared || trust.basis !== 'confirmed' || trust.via !== 'first-start') return null;
  const at = Date.parse(ev.anchor?.at ?? '');
  if (!Number.isFinite(at)) return null;
  let others = [];
  try { others = otherAnchors({ before: at }); } catch { return null; }
  if (!others.length) return null;
  const list = `${others.slice(0, 3).join(', ')}${others.length > 3 ? ` (+${others.length - 3})` : ''}`;
  return {
    others,
    text: `this state folder (${ledgerLog}) was anchored ${String(ev.anchor.at).slice(0, 16).replace('T', ' ')} UTC, when this OS user already had Leeway owner states anchored for ${list}: its owner key (${trust.fingerprint}) is "confirmed" only by this folder's own first start. If you did not point Leeway at a new state folder (LEEWAY_LEDGER, HOME or USERPROFILE in the MCP client config), something running as your OS user (the agent?) did, possibly to leave the owner's settings behind and start over with its own key`,
    fix: 'if you moved Leeway to this state folder yourself, nothing to do (this stays a `!` row while the other owner states exist); if you did not, stop the agent, put back the LEEWAY_LEDGER, HOME and USERPROFILE settings of the MCP client config, and see docs/AGENT_PROOF.md',
  };
}

/**
 * A custom ledger path (LEEWAY_LEDGER or LEEWAY_LEDGER_LOG) with an owner key in use (configured, or anchored) and no
 * LEEWAY_OWNER_PUBKEY pin (1.5.3): there the owner state is not checked against the ledger and has no copies outside the
 * state folder, so the pin is what keeps the owner key. Returns {text, fix, key} for the start WARNING and the doctor row,
 * or null. `ev` is an evaluation (evaluateOwnerState), when there is one. Without any owner key there is nothing to pin:
 * the "no owner key" warning covers that case.
 */
export function unpinnedCustomLedger(ev = null, e = env) {
  const custom = ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG'].filter((k) => String(e[k] ?? '').trim());
  if (!custom.length || String(e.LEEWAY_OWNER_PUBKEY ?? '').trim()) return null;
  const anchored = ev?.recorded?.accepted ?? ev?.accepted ?? null;
  const key = anchored?.owner?.mode === 'key' ? anchored.owner.key : configuredOwnerKeyB64();
  if (!key) return null;
  return {
    key,
    text: `${custom.join(' and ')} ${custom.length > 1 ? 'are' : 'is'} set (a custom ledger path) and LEEWAY_OWNER_PUBKEY is not: on a custom ledger path the owner state is not checked against the ledger and has no copy outside the state folder, so only the pin keeps the owner key (${fp(key)}). Something running as your OS user (the agent?) that deletes the owner state file and replaces the key file gets its own key anchored at the next start, with a WARNING at that one start`,
    fix: `set LEEWAY_OWNER_PUBKEY=${key} in the environment of every MCP client and service that uses this state folder (the MCP client config env; leeway.env and firewall.env for Docker; the unit's Environment= for systemd), then restart them`,
  };
}

// the time an older version last recorded the owner state while LEEWAY_ALLOWLIST_PARTIES was on (its record lacks the
// switch, which this version keeps: "kept: limits.allowlistParties"), else null. The whole history is read, not only its
// head: a record anything running as this OS user can append (a tightening needs no proof) must not hide it (red team
// round 2, N4). What clears it: a later change confirmed on this version with the owner key or the Telegram owner chat
// (a record only the owner can make; its proof must bind limits.allowlistParties, which only a v4 signature of 1.11 does:
// a confirmation an older CLI signed does not clear it, red team 1.11 owner state, F-2), or an owner state started over (`owner-state reset`: a new history). With
// LEEWAY_UNKEYED_OWNER=agent-can-approve (`opt-out`: no owner proof exists, the agent is its own owner) any later record of
// this version clears it, as nothing there is the owner's alone
const OLDER_KEPT_AP = /^(?:tightened|adopted|unprotected|confirmed \([^)]*\)) \(read as an older version reads it; kept: [^)]*limits\.allowlistParties/;
const OWNER_CONFIRMED = /^confirmed \((?:owner key|Telegram owner chat)\)/;
// Every such record since the last clearing (`pending`, oldest first), each {at (as the record says), head (the owner
// state head its history entry ends on, which names it in an owner acknowledgement, `owner-state acknowledge-older`),
// prevAt (the time of the history entry before it)}. A record anything running as this OS user can append (a tightening
// needs no proof) only adds to the list: it never hides an earlier one (red team N4-ack R2)
export const olderUnenforcedRecords = (f) => {
  const optOut = f?.accepted?.owner?.mode === 'opt-out';
  let recs = [], prevAt = null;
  for (const h of Array.isArray(f?.history) ? f.history : []) {
    const how = String(h?.how ?? '');
    if (OLDER_KEPT_AP.test(how)) recs.push({ at: String(h.at ?? '') || 'an unknown time', head: typeof h.head === 'string' && HEAD_RE.test(h.head) ? h.head : null, prevAt });
    else if (recs.length && !how.includes('read as an older version') && (optOut || (OWNER_CONFIRMED.test(how) && Array.isArray(h.proves) && h.proves.includes('limits.allowlistParties')))) recs = [];
    prevAt = typeof h?.at === 'string' ? h.at : prevAt;
  }
  return recs;
};
/** The latest record of olderUnenforcedRecords as {at, head}, else null. */
export const olderUnenforcedRecord = (f) => { const r = olderUnenforcedRecords(f).at(-1); return r ? { at: r.at, head: r.head } : null; };
// whether the owner state head is such a record (nothing of this version recorded the state after it)
const headIsOlder = (f) => OLDER_KEPT_AP.test(String(f?.history?.at(-1)?.how ?? ''));
export const olderUnenforcedAt = (f) => olderUnenforcedRecord(f)?.at ?? null;
export const olderUnenforcedText = (at) => `an older Leeway version (1.10 or earlier) started on this state folder${at && at !== 'an unknown time' ? ` at ${at.slice(0, 16).replace('T', ' ')} UTC` : ''} while LEEWAY_ALLOWLIST_PARTIES was on. That version does not enforce it: the spends it decided were checked against the allowlist by their counterparty only, not by every address they pay. Review the ledger entries since then (the ledger file, or the owner dashboard). The owner state keeps the switch on. This warning stays, at every start and in doctor, until you acknowledge the older-version records with the owner key (\`leeway-mcp owner-state acknowledge-older\` in your own terminal, once you have reviewed those entries and a start of this version has recorded the state since), an owner-state change is confirmed on this version with the owner key or the Telegram owner chat, or the owner state is started over (\`leeway-mcp owner-state reset\`); with ${UNKEYED_ENV}=${UNKEYED_VALUE} the next start of this version clears it. If you did not start an older version, something running as your OS user (the agent?) did: see docs/AGENT_PROOF.md`;

/* -------- the owner's acknowledgement of older-version records (`owner-state acknowledge-older`, 1.11) -------- */
// An owner who reviewed what an older version decided, and has no owner-state change to confirm, silences the warning above
// with an acknowledgement signed with the owner key in force: an owner_state_older_acknowledged ledger entry, built like
// the setup acknowledgement (owner_state_setup_acknowledged, format 2). It names every older-version record not yet
// acknowledged since the last clearing (`records`: their owner state heads, and the time each shows: a valid ISO time
// that is not in the future nor before the entry ahead of it, else null), and the signature covers them with the ledger
// tip it follows (`ledgerTip`: its place in the ledger), `by` and `reason`. A record counts as acknowledged when a counting
// entry names its head; a later recording start of an older version writes a new record (another head), which warns
// again, and an acknowledgement copied after it names the old heads. Refused while the owner state head is itself such a
// record (red team N4-ack R1): a restart of the same older version would then find its own state in force and write
// nothing, so a 1.11 start must record the state with the switch first. Never while the key is on probation; with
// LEEWAY_OWNER_PUBKEY set only the pinned key counts; on a custom ledger path without the pin it is never counted (the
// key in force comes from the owner state file, which nothing checks there). One signed by an earlier owner key of this
// history is said apart, never counted. No Telegram path, as for acknowledge-setup, and no MCP tool reaches it. A ledger
// entry (not an owner state record), so no version's owner state fold changes: versions from 1.5.2 on count any `owner_*`
// ledger entry without a value as a non-spend event, and the owner state heads the ledger corroborates are read from
// owner_state_anchored / owner_state_changed entries only. Format 1 never left a test and is not read.
export const OLDER_ACK_KIND = 'owner_state_older_acknowledged';
const OLDER_ACK_FORMAT = 2;
const OLDER_ACK_FORMAT_MARKED = 3; // 1.12: the acknowledgement also names ranges of unmarked decision entries (`unmarked`)
const OLDER_ACK_MAX = 32; // records one acknowledgement names (more: refused, the warning stays; an owner-state reset clears it)
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const AT_SKEW_MS = 5 * 60_000;
/** The time older-version record `r` shows (olderUnenforcedRecords): its own when valid, else null ("an unknown time"). */
export function olderShownAt(r, now = Date.now()) {
  const at = r?.at;
  if (typeof at !== 'string' || !ISO_AT.test(at)) return null;
  const t = Date.parse(at);
  if (!Number.isFinite(t) || t < Date.parse('2020-01-01T00:00:00Z') || t > now + AT_SKEW_MS) return null;
  const p = typeof r.prevAt === 'string' && ISO_AT.test(r.prevAt) ? Date.parse(r.prevAt) : NaN;
  if (Number.isFinite(p) && t < p) return null;
  return at;
}
const atText = (at) => (at ? `${at.slice(0, 16).replace('T', ' ')} UTC` : 'an unknown time');
/**
 * The `reason` an acknowledgement of `records` carries (signed with it); with `unmarked` (format 3, 1.12: ranges of
 * decision entries without the ledger marker) it names them too.
 */
export const olderAckReason = (records, unmarked = null) => (Array.isArray(unmarked) && unmarked.length
  ? `${records?.length ?? 0} older-version record(s) and ${unmarked.length} unmarked ledger range(s) acknowledged by the owner, the last ending at ledger entry ${unmarked.at(-1)?.to ?? '?'}`
  : `${records?.length ?? 0} older-version record(s) acknowledged by the owner, the last at owner state head ${String(records?.at(-1)?.head ?? '?').slice(0, 16)}`);
/**
 * What the owner key signs to acknowledge `records` ([{head, at}]) with key `keyB64` at `at`, after ledger entry `ledgerTip`.
 * With `unmarked` ([{from, to, n}]: the ranges of decision entries without the ledger marker it names) it is format 3; a
 * format-2 signature (1.11, records only) never verifies as format 3, nor the other way round (`v` differs).
 */
export const olderAckPayload = (records, keyB64, at, { ledgerTip = null, by = 'cli', reason, unmarked = null } = {}) => ({ t: 'leeway-older-ack', v: Array.isArray(unmarked) ? OLDER_ACK_FORMAT_MARKED : OLDER_ACK_FORMAT, records: (Array.isArray(records) ? records : []).map((r) => ({ head: r?.head ?? null, at: r?.at ?? null })), ...(Array.isArray(unmarked) && { unmarked: unmarked.map((u) => ({ from: u?.from ?? null, to: u?.to ?? null, n: u?.n ?? null })) }), key: keyB64, at, ledgerTip: ledgerTip && typeof ledgerTip === 'object' ? { seq: ledgerTip.seq ?? null, hash: ledgerTip.hash ?? null } : null, by, reason: reason ?? olderAckReason(records, unmarked) });
/** The owner_state_older_acknowledged entries of the ledger since the last owner-state reset (at most the last 64), as written. */
export function ledgerOlderAcks(file = ledgerLog) {
  let acks = [];
  try {
    forEachLedgerLine(file, '"owner_state_', (line) => {
      let e; try { e = JSON.parse(line); } catch { return; }
      if (e?.kind === 'owner_state_reset') acks = [];
      else if (e?.kind === OLDER_ACK_KIND) { acks.push(e); if (acks.length > 64) acks.shift(); }
    });
  } catch { acks = []; }
  return acks;
}
/** The ledger entries that recorded owner state heads since the last owner-state reset: Map(head -> {seq, at}), the first of each. */
export function ledgerHeadEntries(file = ledgerLog) {
  let m = new Map();
  // `ever` (1.12): each head's first entry in the whole ledger, across resets (a reset clears the ledger-marker ranges
  // before it only when the anchoring after it names a head no entry named before it: review V1 F2)
  let ever = new Map();
  try {
    forEachLedgerLine(file, '"owner_state_', (line) => {
      let e; try { e = JSON.parse(line); } catch { return; }
      if (e?.kind === 'owner_state_reset') m = new Map();
      else if ((e?.kind === 'owner_state_anchored' || e?.kind === 'owner_state_changed') && HEAD_RE.test(String(e.target ?? ''))) {
        const p = { seq: Number.isSafeInteger(e.seq) ? e.seq : null, at: typeof e.at === 'string' && ISO_AT.test(e.at) ? e.at : null };
        if (!m.has(e.target)) m.set(e.target, p);
        if (!ever.has(e.target)) ever.set(e.target, p);
      }
    });
  } catch { m = new Map(); ever = new Map(); }
  m.ever = ever;
  return m;
}
/**
 * Each held owner change's first `owner_change_held` entry in the ledger: change id -> seq (1.12). The entry is written by
 * the start that held the change, and that start warned about the ledger-marker ranges before it (unmarkedRunsOf).
 */
export function ledgerHeldSeqs(file = ledgerLog) {
  const m = new Map();
  try {
    forEachLedgerLine(file, '"owner_change_held"', (line) => {
      let e; try { e = JSON.parse(line); } catch { return; }
      if (e?.kind === 'owner_change_held' && typeof e.target === 'string' && Number.isSafeInteger(e.seq) && !m.has(e.target)) m.set(e.target, e.seq);
    });
  } catch { /* none */ }
  return m;
}
const recsOf = (e) => (Array.isArray(e?.records) ? e.records : []);
// the ranges of unmarked decision entries a format-3 acknowledgement names (well-formed ones only)
const unmarkedOf = (e) => (Array.isArray(e?.unmarked) ? e.unmarked.filter((u) => u && Number.isSafeInteger(u.from) && Number.isSafeInteger(u.to) && u.from >= 1 && u.from <= u.to) : []);
const runKey = (r) => `${r.from}-${r.to}`;
/**
 * Which of `pending` (olderUnenforcedRecords, each with a head) `acks` (ledgerOlderAcks) acknowledge: {covered: Set(head),
 * acks: [{seq, at, fingerprint, heads}] (counting entries that name a pending record), bad: [seq] (unsigned, badly signed,
 * another key's), earlier: [{seq, fingerprint}] (signed with an earlier owner key of this history), moved: [{seq, after}]
 * (no longer where it was signed), notPinned: [seq], unpinned: [seq] (custom path, no pin), others: [seq] (they name no
 * record still waiting: earlier ones), probation, key, pin, pinMismatch}. As setupAckStatus.
 */
export function olderAckStatus(pending, acks = [], { key = null, probation = false, pin = null, custom = false, earlierKeys = [], runs = [] } = {}) {
  const pinMismatch = Boolean(pin && key && pin !== key);
  const out = { covered: new Set(), coveredRuns: new Set(), acks: [], bad: [], earlier: [], moved: [], notPinned: [], unpinned: [], others: [], probation: Boolean(probation), key, pin, pinMismatch };
  const heads = new Set((Array.isArray(pending) ? pending : []).map((r) => r?.head).filter((h) => typeof h === 'string'));
  const seqOf = (e) => (Number.isSafeInteger(e?.seq) ? e.seq : null);
  // format 3 (1.12) when the entry has `unmarked`: the signature covers those ranges as written
  const signedBy = (e, k) => typeof k === 'string' && e.key === k && typeof e.at === 'string' && recsOf(e).length + unmarkedOf(e).length > 0 && verifyOwnerSigBy(k, olderAckPayload(recsOf(e), k, e.at, { ledgerTip: e.ledgerTip, by: e.by, reason: e.reason, unmarked: Array.isArray(e.unmarked) ? e.unmarked : null }), e.proof);
  for (const e of Array.isArray(acks) ? acks : []) {
    const named = recsOf(e).map((r) => r?.head).filter((h) => heads.has(h));
    // a run of unmarked decision entries is named when one range the entry lists holds all of it; a range can only hold
    // entries before the acknowledgement (its ledger tip), so a later run is never named
    const namedRuns = (Array.isArray(runs) ? runs : []).filter((r) => unmarkedOf(e).some((u) => u.from <= r.from && r.to <= u.to && (!Number.isSafeInteger(e.ledgerTip?.seq) || u.to <= e.ledgerTip.seq)));
    if (!named.length && !namedRuns.length) { out.others.push(seqOf(e)); continue; }
    if (!signedBy(e, key)) {
      if ((earlierKeys ?? []).some((k) => k !== key && signedBy(e, k))) out.earlier.push({ seq: seqOf(e), fingerprint: fp(e.key) });
      else out.bad.push(seqOf(e));
      continue;
    }
    if (!ackPlaced(e)) { out.moved.push({ seq: e.seq, after: e.ledgerTip?.seq ?? null }); continue; }
    if (pinMismatch) { out.notPinned.push(e.seq); continue; }
    if (out.probation) continue;
    if (custom && !pin) { out.unpinned.push(e.seq); continue; }
    out.acks.push({ seq: e.seq, at: e.at, fingerprint: fp(key), heads: named, runs: namedRuns.map(runKey) });
    for (const h of named) out.covered.add(h);
    for (const r of namedRuns) out.coveredRuns.add(runKey(r));
  }
  return out;
}
/**
 * The older-version records of fold `f` and whether the owner acknowledged them: {pending, recs (those not acknowledged,
 * each with `shownAt` and `ledger`: the ledger entry that recorded its head, or null), status, counts (nothing waits)}.
 * `records`: what `f` folded (for probation, ownerTrust); fails closed: an unreadable trust reads as probation.
 */
export function olderAckView(f, { records = [], trust = null, e = env, acks = null, now = Date.now(), marks = null } = {}) {
  const pending = olderUnenforcedRecords(f);
  // the ledger marker (1.12): runs of decision entries without it after the first marked entry
  let mk = marks;
  if (!mk) { try { mk = ledgerMarkState(); } catch { mk = { first: null, runs: [], resets: [] }; } }
  const raw = Array.isArray(mk?.runs) ? mk.runs : [];
  const markFirst = mk?.first ?? null;
  // where this ledger's entries carry the marker from: the first marked entry, else the era recorded outside the ledger
  const markFrom = Number.isSafeInteger(mk?.since) ? Math.min(mk.since + 1, markFirst ?? Infinity) : markFirst;
  if (!pending.length && !raw.length) return { pending, allRuns: [], runs: [], recs: [], status: null, counts: true, markFirst, markFrom };
  const L = ledgerHeadEntries();
  let t = trust;
  if (!t) { try { t = ownerTrust({ records }); } catch { t = { probation: true }; } }
  let resetSeen = 0;
  if (raw.length && CORROBORATE) { try { resetSeen = readAnchors(ledgerLog).resetSeen; } catch { resetSeen = 0; } }
  const allRuns = unmarkedRunsOf(f, mk, L, { confirmed: t?.label === 'confirmed' && !t?.probation, resetSeen, held: () => ledgerHeldSeqs() });
  if (!pending.length && !allRuns.length) return { pending, allRuns, runs: [], recs: [], status: null, counts: true, markFirst, markFrom };
  const s = f?.accepted;
  const key = s?.owner?.mode === 'key' && typeof s.owner.key === 'string' ? s.owner.key : null;
  const earlierKeys = [...new Set((f?.history ?? []).map((h) => h?.key).filter((k) => typeof k === 'string' && k !== key))];
  const status = olderAckStatus(pending, acks ?? ledgerOlderAcks(), { key, probation: Boolean(t?.probation), pin: pinnedOwnerKey(e), custom: customLedgerVars(e).length > 0, earlierKeys, runs: allRuns });
  const recs = pending.filter((r) => !(r.head && status.covered.has(r.head))).map((r) => ({ head: r.head, at: r.at, shownAt: olderShownAt(r, now), ledger: (r.head && L.get(r.head)) || null }));
  const runs = allRuns.filter((r) => !status.coveredRuns.has(runKey(r)));
  const seqs = [recs.length ? reviewSeqOf(f?.history ?? [], recs, status, L) : null, runs[0]?.from ?? null].filter((x) => Number.isSafeInteger(x));
  // the waiting ranges a running server of this version saw appear while it ran (1.13, olderwatch.js): for doctor only
  const live = new Map((Array.isArray(mk?.live) ? mk.live : []).map((x) => [x.from, x]));
  const seenLive = runs.filter((r) => live.has(r.from)).map((r) => ({ ...r, liveSeq: live.get(r.from).seq, liveAt: live.get(r.from).at }));
  return { pending, allRuns, runs, recs, status, counts: recs.length === 0 && runs.length === 0, headIsOlder: headIsOlder(f), reviewSeq: seqs.length ? Math.min(...seqs) : null, markFirst, markFrom, keyed: f?.accepted?.owner?.mode === 'key', optOut: f?.accepted?.owner?.mode === 'opt-out', seenLive };
}
/**
 * The runs of decision entries without the ledger marker (policy.js ledgerMarkState) that still warn, for fold `f` and the
 * owner state heads the ledger recorded (`L`, ledgerHeadEntries): each {from, to, n, spends, usd, firstAt, lastAt}. A run
 * warns while LEEWAY_ALLOWLIST_PARTIES was on in the state in force when it began or at any time during it (turning the
 * switch off needs the owner; turning it on is a tightening anything can record, which only makes more runs warn). What
 * else clears a run, besides an acknowledgement (`owner-state acknowledge-older`, counted by olderAckStatus) (review V1):
 * - an owner-state reset after it, once accepted (`owner-state accept-reset`, `resetSeen`), while the owner key anchored
 *   after it is confirmed (`confirmed`: ownerTrust says so, not on probation), and only when that anchoring names a head
 *   no ledger entry named before the reset
 *   (F2: two appended lines re-naming the old head clear nothing);
 * - without an owner key (the Telegram owner chat confirms): a change confirmed there that binds the switch clears the
 *   runs that ended before the start that held it (`held`: ledgerHeldSeqs). That start warned about them, and the
 *   Telegram message for the change lists them (F1). With an owner key, a confirmation clears nothing;
 * - with LEEWAY_UNKEYED_OWNER=agent-can-approve (nothing is owner-protected), any later record of this version, as for the
 *   owner state records. Where the ledger places no owner state head (a custom ledger path) such a record counts by its
 *   time, and the switch by the whole history.
 */
export function unmarkedRunsOf(f, mk, L = new Map(), { confirmed = false, resetSeen = 0, held = null } = {}) {
  let runs = Array.isArray(mk?.runs) ? mk.runs : [];
  if (!runs.length) return [];
  const hist = Array.isArray(f?.history) ? f.history : [];
  const seqOf = (h) => { const s = L.get(h?.head)?.seq; return Number.isSafeInteger(s) ? s : null; };
  const mode = f?.accepted?.owner?.mode;
  const everSeq = (L.ever instanceof Map ? L.ever : L).get(f?.anchorHead)?.seq;
  if (mode === 'key' && confirmed === true && Number.isSafeInteger(everSeq)) {
    const reset = Math.max(0, ...(mk.resets ?? []).filter((x) => Number.isSafeInteger(x) && x < everSeq));
    if (reset && Number.isSafeInteger(resetSeen) && resetSeen >= reset) runs = runs.filter((r) => r.to > reset);
  }
  let clearSeq = 0, clearAt = 0;
  if (mode === 'opt-out') {
    for (const h of hist) {
      const how = String(h?.how ?? '');
      if (how.includes('read as an older version') || /^anchored/.test(how)) continue;
      const s = seqOf(h);
      if (s != null) clearSeq = Math.max(clearSeq, s);
      else if (!L.size && typeof h.at === 'string' && ISO_AT.test(h.at)) clearAt = Math.max(clearAt, Date.parse(h.at));
    }
  } else if (mode !== 'key') {
    let hs = null;
    for (const h of hist) {
      const how = String(h?.how ?? '');
      if (how.includes('read as an older version') || !OWNER_CONFIRMED.test(how) || !(Array.isArray(h.proves) && h.proves.includes('limits.allowlistParties')) || typeof h.change !== 'string') continue;
      if (!hs) hs = typeof held === 'function' ? held() : held instanceof Map ? held : new Map();
      const s = hs.get(h.change);
      if (Number.isSafeInteger(s)) clearSeq = Math.max(clearSeq, s);
    }
  }
  runs = runs.filter((r) => r.to > clearSeq && !(clearAt && r.lastAt && Date.parse(r.lastAt) < clearAt));
  // the history entries in force during the run: from the last one the ledger placed before it up to (not including) the
  // first one it placed after it; entries it places nowhere count where they are in the history (more on, never less).
  // No history (nothing anchored yet: the start after a reset, a deleted owner state file), or a history the ledger places
  // only after the run (an owner state anchored after a reset): the state in force during the run is unknown, so it warns
  // (review V1 F2: an owner state anchored after a reset with the switch off does not decide for runs before it)
  const placed = hist.some((h) => seqOf(h) != null);
  return runs.filter((r) => {
    if (!hist.length) return true;
    let i0 = -1, i1 = hist.length;
    for (let i = 0; i < hist.length; i++) { const s = seqOf(hist[i]); if (s != null && s < r.from) i0 = i; if (s != null && s > r.to && i > i0) { i1 = i; break; } }
    if (i0 < 0 && placed) return true;
    return hist.slice(Math.max(0, i0), i1).some((h) => h?.ap === true);
  }).map((r) => ({ from: r.from, to: r.to, n: r.n, spends: r.spends, usd: r.usd, firstAt: r.firstAt ?? null, lastAt: r.lastAt ?? null }));
}
// Where the owner's review starts (red team N4-ack round 2, P1): the earliest of the ledger entries of the records waiting
// and of the history entries before the first of them, back to the last one that needs a proof (the anchor, a change
// confirmed on this version) or one an earlier acknowledgement covers (its own ledger entry then). A tightening needs no
// proof, so a record and an owner_state_changed line naming it can both be the agent's, appended after the decisions to
// point the review past them; such a line is always appended after what it would hide (the ledger is a hash chain whose
// head is kept outside the state folder), so the earliest pointer is never later than the first older-version decision.
// null: nothing places it (a custom ledger path, where no head is recorded in the ledger)
function reviewSeqOf(hist, recs, status, L) {
  const seqs = [];
  for (const r of recs) if (Number.isSafeInteger(r.ledger?.seq)) seqs.push(r.ledger.seq);
  const ackOf = new Map();
  for (const a of status?.acks ?? []) for (const h of a.heads) if (!ackOf.has(h) || ackOf.get(h) > a.seq) ackOf.set(h, a.seq);
  const first = hist.findIndex((h) => h?.head === recs[0]?.head);
  for (let i = first - 1; i >= 0; i--) {
    const h = hist[i], how = String(h?.how ?? '');
    if (ackOf.has(h.head)) { seqs.push(ackOf.get(h.head)); break; }
    const p = L.get(h.head)?.seq;
    if (Number.isSafeInteger(p)) seqs.push(p);
    if (/^anchored/.test(how) || (OWNER_CONFIRMED.test(how) && !how.includes('read as an older version'))) break;
  }
  return seqs.length ? Math.min(...seqs) : null;
}
// the records waiting, for a person: when each shows, and the ledger entry that recorded it (written by the start itself)
const recListText = (recs) => {
  const one = (r) => `${String(r.head ?? '?').slice(0, 12)}… at ${r.shownAt ? atText(r.shownAt) : 'an unknown time (it could not be validated: see the ledger entry)'}, ${r.ledger ? `ledger entry ${r.ledger.seq}${r.ledger.at ? ` (${atText(r.ledger.at)})` : ''}` : 'no ledger entry records it'}`;
  return `${recs.slice(0, 8).map(one).join('; ')}${recs.length > 8 ? `; and ${recs.length - 8} more` : ''}`;
};
/** Where the owner's review starts, for `view` (olderAckView): a ledger entry (reviewSeqOf), else the start of the ledger. */
export const olderReviewFrom = (view) => (Number.isSafeInteger(view?.reviewSeq) ? `ledger entry ${view.reviewSeq}` : 'the start of the ledger (no ledger entry places these records)');
// Why the review starts before the older start's own ledger entries, as a sentence, or '' (hands-on review 1.11, N5:
// "review from ledger entry 1" read as "review everything"). The text only: reviewSeqOf decides where it starts.
export const olderReviewWhy = (view) => {
  const own = (view?.recs ?? []).map((r) => r?.ledger?.seq).filter(Number.isSafeInteger);
  return Number.isSafeInteger(view?.reviewSeq) && own.length && view.reviewSeq < Math.min(...own) ? ` Ledger entry ${view.reviewSeq} is the last owner state only the owner could have written (such as the anchor or a confirmed change): what came after it could be the agent's.` : '';
};
// what the start warning adds about acknowledgement entries that do not count
const olderAckNote = (st) => {
  if (!st) return '';
  const parts = [];
  const pl = (n, one, many) => (n > 1 ? many : one);
  const bad = st.bad.filter((x) => x != null);
  if (bad.length) parts.push(`ledger entr${pl(bad.length, 'y', 'ies')} ${bad.join(', ')} claim${pl(bad.length, 's', '')} to acknowledge these records but ${pl(bad.length, 'is', 'are')} not signed with the owner key in force: if you did not write ${pl(bad.length, 'it', 'them')}, something running as your OS user did`);
  if (st.earlier.length) parts.push(`ledger entr${pl(st.earlier.length, 'y', 'ies')} ${st.earlier.map((x) => `${x.seq} (owner key ${x.fingerprint})`).join(', ')} ${pl(st.earlier.length, 'was', 'were')} signed with an earlier owner key of this owner state; only the owner key in force counts: run \`leeway-mcp owner-state acknowledge-older\` again`);
  if (st.moved.length) parts.push(`ledger entr${pl(st.moved.length, 'y', 'ies')} ${st.moved.map((m) => m.seq).join(', ')} acknowledge${pl(st.moved.length, 's', '')} them but ${pl(st.moved.length, 'is', 'are')} no longer where ${pl(st.moved.length, 'it was', 'they were')} signed (entries before ${pl(st.moved.length, 'it', 'them')} were removed or rewritten): ${pl(st.moved.length, 'it does', 'they do')} not count`);
  const others = st.others.filter((x) => x != null);
  if (others.length) parts.push(`ledger entr${pl(others.length, 'y', 'ies')} ${others.join(', ')} acknowledge${pl(others.length, 's', '')} an earlier older-version record, not ${pl(others.length, 'one', 'any')} of these`);
  if (st.pinMismatch) parts.push(`LEEWAY_OWNER_PUBKEY pins owner key ${fp(st.pin)}, not the owner key in force (${fp(st.key)}): only the pinned key acknowledges them`);
  if (st.probation) parts.push(`the owner key in force is on probation, so it cannot acknowledge them (${PROBATION_HOW})`);
  if (st.unpinned.length) parts.push(`ledger entr${pl(st.unpinned.length, 'y', 'ies')} ${st.unpinned.join(', ')} acknowledge${pl(st.unpinned.length, 's', '')} them with the key the owner state file names: on this custom ledger path that file is not checked against the ledger and LEEWAY_OWNER_PUBKEY is not set, so ${pl(st.unpinned.length, 'it does', 'they do')} not count until you set LEEWAY_OWNER_PUBKEY to your key`);
  return parts.length ? ` (${parts.join('; ')})` : '';
};
/** The start warning for the records waiting in `view` (olderAckView). */
export const olderUnenforcedWarning = (view) => `${olderUnenforcedText(view.recs[0]?.shownAt ?? null)}. Older-version record${view.recs.length > 1 ? `s (${view.recs.length})` : ''} not acknowledged: ${recListText(view.recs)}; review from ${olderReviewFrom(view)}${olderAckNote(view.status)}.${olderReviewWhy(view)}`;
// a range of unmarked decision entries, for a person (times only when they are valid ISO times: isoOrNull in policy.js)
const usdText = (n) => { const r = Number(Number(n).toFixed(6)); return `$${Math.abs(r * 100 - Math.round(r * 100)) < 1e-6 ? r.toFixed(2) : String(r)}`; };
const runText = (r) => `ledger entr${r.from === r.to ? `y ${r.from}` : `ies ${r.from}–${r.to}`} (${r.n} decision${r.n > 1 ? 's' : ''}${r.spends ? `, ${r.spends} spend${r.spends > 1 ? 's' : ''} for ${usdText(r.usd)}` : ''}${r.firstAt ? `, from ${atText(r.firstAt)}` : ''})`;
export const runListText = (runs) => `${runs.slice(0, 8).map(runText).join('; ')}${runs.length > 8 ? `; and ${runs.length - 8} more` : ''}`;
/**
 * What the reset warning and the `accept-reset` prompt add about the ledger-marker ranges before the reset at `seq` (review
 * V1 F2): accepting the reset does not hide them unless the owner key anchored after it is confirmed.
 */
export const resetRunsText = (view, seq) => {
  const runs = (view?.runs ?? []).filter((r) => Number.isSafeInteger(seq) && r.to < seq);
  return runs.length ? `. Before the reset, ${runs.length} range(s) of decision entries without the ledger marker wait: ${runListText(runs)}. They stay named after you accept the reset until the owner key anchored after it is confirmed (the owner trust row of \`leeway-mcp doctor\`), or you acknowledge them: review them before you accept it` : '';
};
/** The first words of the warning about decision entries without the ledger marker (unmarkedRunsWarning). */
export const UNMARKED_WARNING_START = 'an older Leeway version decided on this state folder while LEEWAY_ALLOWLIST_PARTIES was on: decision entries without the ledger marker';
// what clears the ranges, for the owner mode of `view` (unmarkedRunsOf)
const runsClearText = (view) => view?.optOut
  ? `with ${UNKEYED_ENV}=${UNKEYED_VALUE} anchored (nothing is owner-protected), a later change this version records clears it too`
  : view?.keyed
    ? 'or until you accept an owner-state reset (`leeway-mcp owner-state accept-reset`) while the owner key anchored after it is confirmed (the owner trust row of `leeway-mcp doctor`); confirming an owner-state change does not clear it'
    : 'without an owner key, a change you confirm in the Telegram owner chat clears the ranges that ended before the start that held that change (that start warned about them, and the Telegram message lists them); setting an owner key lets you acknowledge them';
/** The ranges waiting in `view` (olderAckView), in one sentence for the CLI and the Telegram owner chat, or ''. */
export const olderRunsLine = (view) => (view?.runs?.length ? `${view.runs.length} range(s) of decision entries without the ledger marker wait (an older Leeway version decided while LEEWAY_ALLOWLIST_PARTIES was on, or something running as your OS user wrote them): ${runListText(view.runs)}` : '');
/** What confirming a held change does to the ranges waiting in `view`, for the Telegram owner chat's message about it. */
export const olderRunsConfirmNote = (view) => (view?.keyed ? 'Confirming this change does not clear them: review them and run `leeway-mcp owner-state acknowledge-older` in your own terminal.' : view?.optOut ? 'A later change this version records clears them (nothing is owner-protected).' : 'Confirming this change also clears that warning for them: review them first (docs/AGENT_PROOF.md).');
/** The start warning for the runs of decision entries without the ledger marker waiting in `view` (olderAckView). */
export const unmarkedRunsWarning = (view) => `${UNMARKED_WARNING_START} (\`${LEDGER_MARK}\`), which every entry of Leeway 1.12 and later carries (this ledger's entries carry it from entry ${view.markFrom ?? view.markFirst ?? '?'} on): ${runListText(view.runs)}. Leeway 1.10 and earlier do not enforce the switch: the spends they decided were checked against the allowlist by their counterparty only, not by every address they pay. If the older version was 1.11, it enforced the switch: review and acknowledge these entries. Review them in the ledger file, \`leeway-mcp ledger export\` or the owner dashboard. This warning stays, at every start and in doctor, until you acknowledge them with the owner key (\`leeway-mcp owner-state acknowledge-older\` in your own terminal), ${runsClearText(view)}. If you did not run an older version, something running as your OS user (the agent?) did, or wrote these entries itself: see docs/AGENT_PROOF.md${view.recs.length ? '' : olderAckNote(view.status)}`;
/** Every start warning for `view` (olderAckView): the owner state records, then the unmarked ledger ranges. */
export const olderWarnings = (view) => [...(view?.recs?.length ? [olderUnenforcedWarning(view)] : []), ...(view?.runs?.length ? [unmarkedRunsWarning(view)] : [])];
// what the ✓ row says after an acknowledgement: what a later older-version decision does
const OLDER_ACK_LATER = 'A later decision of an older version warns again: every entry Leeway 1.12 and later writes carries the ledger marker, and a decision entry without it is named whether or not that version recorded anything in the owner state. With an owner key, only another acknowledgement, or an owner-state reset you accept while the owner key anchored after it is confirmed, clears it; confirming a change does not. What the marker does not prove (a rewrite of the ledger together with the head copies outside the state folder, an older version on another state folder): docs/AGENT_PROOF.md';
/** The doctor row for `view` (olderAckView): {ok: true, text} when the owner acknowledged every record, else {ok: false, text, fix}. */
export function olderAckRow(view) {
  const st = view?.status;
  if (view?.counts) {
    const last = st?.acks?.at(-1);
    const first = view.pending[0];
    const what = [
      ...(view.pending.length ? [`an older Leeway version (1.10 or earlier) started on this state folder at ${atText(olderShownAt(first))} while LEEWAY_ALLOWLIST_PARTIES was on (${view.pending.length} record${view.pending.length === 1 ? '' : 's'})`] : []),
      ...(view.allRuns?.length ? [`${view.allRuns.length} range(s) of decision entries without the ledger marker (an older Leeway version decided while LEEWAY_ALLOWLIST_PARTIES was on; the first: ${runText(view.allRuns[0])})`] : []),
    ].join(', and ');
    return { ok: true, text: `${what}: acknowledged by the owner on ${String(last?.at ?? '').slice(0, 16).replace('T', ' ')} UTC (ledger entry ${last?.seq ?? '?'}, owner key ${last?.fingerprint ?? '?'}). ${OLDER_ACK_LATER}` };
  }
  // the 1.11 ways out hold for the owner state records only; the ledger ranges clear as unmarkedRunsOf says (review V1 F1)
  const recWays = view.runs?.length ? '' : '; a change confirmed on this version, or `leeway-mcp owner-state reset`, clears it too';
  const runWays = view.runs?.length ? `; for the ledger ranges: ${runsClearText(view).replace(/^or until you /, 'or ')}` : '';
  const fix = st?.probation ? `review the ledger from ${olderReviewFrom(view)}. The owner key in force is on probation, so it cannot acknowledge this (${PROBATION_HOW})${recWays}${view.runs?.length ? '; once probation is lifted, acknowledge the ledger ranges' : ''}; keep older versions off this state folder`
    : st?.pinMismatch ? 'review the ledger entries since then; see the `owner key pin` or `owner change` row: once the owner key in force is the pinned key, run `leeway-mcp owner-state acknowledge-older` in your own terminal; keep older versions off this state folder'
    : st?.unpinned?.length ? 'set LEEWAY_OWNER_PUBKEY to your owner key in the environment of every MCP client and service that uses this state folder (then the acknowledgement counts); if the key the owner state file names is not yours, stop the agent and see docs/AGENT_PROOF.md'
    : st?.key ? `review the ledger from ${olderReviewFrom(view)}, then run \`leeway-mcp owner-state acknowledge-older\` in your own terminal (it signs with your owner key that you reviewed these ${view.recs.length ? 'records' : 'entries'})${view.recs.length && view.headIsOlder ? ' after one start of this version with LEEWAY_ALLOWLIST_PARTIES=on' : ''}${view.runs?.length ? '' : '; a change you confirm on this version with the owner key or the Telegram owner chat (\`leeway-mcp owner-key changes\`), or \`leeway-mcp owner-state reset\`, clears it too'}${runWays}; keep older versions off this state folder`
      : view.runs?.length ? `review the ledger entries since then; ${runsClearText(view)} (\`owner-state acknowledge-older\` needs an owner key); keep older versions off this state folder`
      : 'review the ledger entries since then; the row clears after an owner-state change you confirm on this version with the owner key or the Telegram owner chat (`leeway-mcp owner-key changes`), or after `leeway-mcp owner-state reset` (`owner-state acknowledge-older` needs an owner key); keep older versions off this state folder';
  return { ok: false, text: `${olderWarnings(view).join(' ')}${liveSeenText(view)}`, fix };
}
// doctor (1.13): the waiting ranges a running server saw appear while it ran (older_seen_live ledger entries)
const liveSeenText = (view) => {
  const s = view?.seenLive ?? [];
  if (!s.length) return '';
  const first = s[0];
  return ` A running Leeway server saw entries of ${s.length === 1 ? 'this range' : `${s.length} of these ranges`} appear while it ran (${s.slice(0, 4).map((r) => (r.from === r.to ? `entry ${r.from}` : `entries ${r.from}–${r.to}`)).join(', ')}${s.length > 4 ? ', …' : ''}; first recorded ${first.liveAt ? `at ${atText(first.liveAt)} ` : ''}in ledger entry ${first.liveSeq}): an older version was deciding on this state folder while this version ran. That server kept enforcing every limit.`;
};
/**
 * The warning a running server raises when ranges of decision entries without the ledger marker appear while it runs
 * (olderwatch.js): the start warning for `view` (olderAckView), then the ranges new since this server started or last
 * looked (`fresh`); `again`: the ranges with new entries since this server's last alert, sent again for new spends.
 */
export const olderLiveWarning = (view, fresh, { again = false } = {}) => `${unmarkedRunsWarning(view)}. Seen while this server was running${again ? ', since its last alert' : ''}: ${runListText(fresh)}. This server keeps enforcing every limit; an older Leeway version (or something writing the ledger by hand) is deciding on this state folder now`;
const sameRecs = (a, b) => canonical((a ?? []).map((r) => ({ head: r?.head ?? null, at: r?.at ?? null }))) === canonical((b ?? []).map((r) => ({ head: r?.head ?? null, at: r?.at ?? null })));
const sameRuns = (a, b) => canonical((a ?? []).map((r) => ({ from: r?.from ?? null, to: r?.to ?? null, n: r?.n ?? null }))) === canonical((b ?? []).map((r) => ({ from: r?.from ?? null, to: r?.to ?? null, n: r?.n ?? null })));
/**
 * Why older-version records cannot be acknowledged now (before any passphrase), or null: `view` (olderAckView) and
 * `trust` (ownerTrust). The CLI and acknowledgeOlderRecord both check it.
 */
export function olderAckRefusal(view, trust) {
  const runs = view.runs ?? [];
  if (!view.recs.length && !runs.length) return null;
  if (view.recs.some((r) => !r.head)) return 'an older-version record has no owner state head: nothing an acknowledgement can name';
  if (view.recs.length > OLDER_ACK_MAX) return `${view.recs.length} older-version records wait (more than ${OLDER_ACK_MAX} for one acknowledgement): something running as your OS user (the agent?) may be appending them; review the ledger and see docs/AGENT_PROOF.md. The warning also clears after an owner-state change you confirm on this version with the owner key or the Telegram owner chat (\`leeway-mcp owner-key changes\`), or after \`leeway-mcp owner-state reset\``;
  // more ranges than one acknowledgement names: it names the oldest OLDER_ACK_MAX, and the command is run again for the rest
  if (!view.status.key) return runs.length ? `no owner key is in force: an acknowledgement is signed with the owner key. For the ledger ranges: ${runsClearText(view)}` : 'no owner key is in force: an acknowledgement is signed with the owner key. Without one, an owner-state change you confirm on this version in the Telegram owner chat, or `leeway-mcp owner-state reset`, clears the warning';
  if (trust?.probation || view.status.probation) return `acknowledge-older refused: ${PROBATION_WHY}, and an acknowledgement signed with it would hide what an older version decided: the warning stays. ${PROBATION_HOW}`;
  if (view.status.pinMismatch) return `acknowledge-older refused: LEEWAY_OWNER_PUBKEY pins owner key ${fp(view.status.pin)}, not the owner key in force (${fp(view.status.key)}): only the pinned key acknowledges it (\`leeway-mcp doctor\` shows the \`owner key pin\` row)`;
  if (view.recs.length && view.headIsOlder) return 'acknowledge-older refused: the owner state head is still the record the older version wrote, so a restart of that version would write nothing and could not warn again. Start Leeway 1.11 once with LEEWAY_ALLOWLIST_PARTIES=on first (it records the state with the switch), then run this again. If it still refuses after such a start, something running as your OS user (the agent?) is appending records: see docs/AGENT_PROOF.md; a change you confirm on this version, or `leeway-mcp owner-state reset`, also clears the warning';
  return null;
}
/** The records an acknowledgement of `view` signs: [{head, at}] (`at` the time each shows, or null). */
export const olderAckRecords = (view) => view.recs.map((r) => ({ head: r.head, at: r.shownAt }));
/** The ranges of unmarked decision entries an acknowledgement of `view` signs: [{from, to, n}]. */
export const olderAckRuns = (view) => (view.runs ?? []).slice(0, OLDER_ACK_MAX).map((r) => ({ from: r.from, to: r.to, n: r.n }));
/**
 * The owner acknowledges the older-version records and the ranges of unmarked decision entries waiting (`leeway-mcp
 * owner-state acknowledge-older`, a terminal, a typed confirmation and the owner passphrase): `signer` must be the private
 * key of the owner key in force (not on probation, not differing from LEEWAY_OWNER_PUBKEY); `expect` (the CLI: what it
 * showed, {records: olderAckRecords, runs: olderAckRuns}; an array: the records alone, with no range waiting) must still be
 * what waits under the lock, else nothing is signed (red team N4-ack R3). The ledger records owner_state_older_acknowledged
 * (format 3 when ranges wait, format 2 otherwise, as 1.11 wrote it).
 */
export function acknowledgeOlderRecord({ signer = null, by = 'cli', now = Date.now(), expect = null } = {}) {
  return withLock(() => {
    const ev = evaluateUnlocked();
    if (ev.anchoredNow) throw new Error('nothing is anchored yet: start the server once first');
    const trust = ownerTrust({ records: ev.records });
    const fileRecs = ev.records.filter((r) => !r.computedHere);
    const view = olderAckView(fold(fileRecs), { records: fileRecs, now });
    if (!view.recs.length && !view.runs.length) throw new Error('nothing to acknowledge: no owner state record of an older version (1.10 or earlier, which does not enforce LEEWAY_ALLOWLIST_PARTIES) and no range of decision entries without the ledger marker (an older version, 1.11 included) still warns');
    const records = olderAckRecords(view), runs = olderAckRuns(view);
    if (expect) {
      const ex = Array.isArray(expect) ? { records: expect, runs: [] } : expect;
      if (!sameRecs(ex.records, records) || !sameRuns(ex.runs, runs)) throw new Error('the older-version records changed while you were typing (another older start, an older-version decision, or a record appended): nothing was signed; run `leeway-mcp owner-state acknowledge-older` again and review what it shows');
    }
    const why = olderAckRefusal(view, trust);
    if (why) throw new Error(why);
    if (!signer || typeof signer !== 'object') throw new Error('acknowledging the older-version records needs the owner key (its passphrase): run `leeway-mcp owner-state acknowledge-older` in your own terminal');
    const key = view.status.key;
    let pub = null;
    try { pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64'); } catch { pub = null; }
    if (pub !== key) throw new Error(`this key (${pub ? fp(pub) : 'not a key'}) is not the owner key in force (${fp(key)})`);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(String(by))) throw new Error('acknowledge-older: `by` names the caller in lower case (cli)');
    const ledgerTip = ledgerTipNow();
    if (!ledgerTip) throw new Error('the ledger fails verification (`leeway-mcp ledger verify`): an acknowledgement is bound to its place in the ledger, so nothing was recorded');
    const unmarked = runs.length ? runs : null;
    const at = new Date(now).toISOString();
    const reason = olderAckReason(records, unmarked);
    const payload = olderAckPayload(records, key, at, { ledgerTip, by, reason, unmarked });
    const proof = proofFor(signer, payload);
    if (!verifyOwnerSigBy(key, payload, proof)) throw new Error('the owner key signature does not verify');
    const entry = recordOlderAcknowledgement({ records, key, proof, at, by, reason, ledgerTip, ...(unmarked && { unmarked }) });
    return { seq: entry.seq, at, records, runs, fingerprint: fp(key) };
  });
}
/** One line for a state: owner, Telegram, the main limits, execution. */
// After an owner-state reset (or an anchor on a used ledger) the probation bound keeps the strictest circuit breaker the
// ledger recorded (ownertrust.js recordedBreaker, red team 1.11 RT-1): the reset warning says so when the state anchored
// after it has the breaker off or looser, so it never reads as if the reset had turned the breaker off
export function resetBreakerNote(s) {
  let rb = null;
  try { rb = recordedBreaker(); } catch { rb = null; }
  if (!rb || !breakerLooser(rb, s?.limits?.breaker ?? null).length) return '';
  return `; the circuit breaker stays on under probation, at the strictest the ledger recorded before (${breakerSummary({ ...breakerStricter(rb, s?.limits?.breaker ?? null), enabled: true })}), until probation is lifted (docs/AGENT_PROOF.md, "What lifts probation")`;
}
export function describe(s) {
  const o = s.owner.mode === 'key' ? `owner key ${fp(s.owner.key)}` : s.owner.mode === 'opt-out' ? `no owner key, ${UNKEYED_ENV}=${UNKEYED_VALUE}` : 'no owner key';
  const l = s.limits ?? {};
  return `${o} · Telegram owner chat ${s.telegram ? 'on' : 'none'} · $${l.perTxLimitUsd}/tx, $${l.dailyLimitUsd}/day, micro $${l.microAllowanceUsd}${l.microDailyUsd != null ? ` (≤ $${l.microDailyUsd}/day)` : ''}, approval ${l.requireApproval ? 'required' : 'off'}${flagOn(l, 'allowlistParties') ? ', allowlist parties on' : ''} · execution ${s.execution?.enabled ? (s.execution.chains.join(', ') || 'no chain') : 'off'}${l.breaker ? ' · circuit breaker on' : ''}${l.trading ? ' · trading limits on' : ''}${l.reduce?.exits ? ' · reduce-only exits set' : ''}${delayOf(l) ? ` · loosen delay ${formatDelay(delayOf(l))}` : ''}`;
}
// nothing anchored can confirm a change: no owner key and no Telegram owner chat (a strict install without either)
const noConfirmer = (acc) => acc.owner.mode !== 'key' && acc.telegram == null;
const NO_CONFIRMER = (id) => `nothing on this install can confirm it (no owner key and no Telegram owner chat were anchored). If you made this change: run \`leeway-mcp owner-key init\` yourself (it is accepted as the first owner key, with a WARNING and a ledger entry), restart your MCP client, then confirm the change with \`leeway-mcp owner-key confirm <id>\` (\`owner-key changes\` lists it), or set the old value back (the next start with the anchored settings withdraws it); if you did not, something running as your OS user (the agent?) changed Leeway's settings (${id}): see docs/AGENT_PROOF.md`;
// the version that writes this advice (THIS_CLI, from package.json): an older CLI first on PATH cannot show every setting
// of this version (red team 1.11 owner state, Q2), as for BREAKER_KEY and HOW_TO_CONFIRM_KEPT
const HOW_TO_CONFIRM = (id) => `if you made this change, confirm it with \`${THIS_CLI} owner-key confirm ${id}\` (your owner passphrase) or the button in the Telegram owner chat, then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md`;
// a change an older version's confirmation kept in part (the micro daily cap: keepUnshown): confirmed again with this
// version, named exactly, since a \`leeway-mcp\` that resolves to 1.5.2 would keep it again at the next start (review r2, F3-2)
const HOW_TO_CONFIRM_KEPT = (id) => `if you made this change, confirm it with this version: \`${THIS_CLI} owner-key confirm ${id}\` (your owner passphrase; an older version cannot show this setting, so its confirmation keeps it again) or the button in the Telegram owner chat, then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md`;
// a removed owner key is almost always a client or service started without the owner key settings: confirming it would
// remove the owner key (hands-on re-review P2)
// Since 1.5.3 it names the exact setting, and a removal is confirmed only with the anchored owner key in a terminal (N3)
const KEY_REMOVED = (id, key) => `if a client or service runs without your owner key settings (another MCP client, the Docker firewall service, a terminal): give it the same LEEWAY_OWNER_PUBKEY or LEEWAY_OWNER_KEY_FILE as the others and restart it${key ? ` (LEEWAY_OWNER_PUBKEY=${key})` : ''}; a start with the anchored settings withdraws ${id}. Do not confirm ${id} unless you mean to remove the owner key: that is confirmed only with \`leeway-mcp owner-key confirm ${id}\` and the anchored owner key, in your own terminal (there is no Telegram button for it). If you did not start such a process, something running as your OS user (the agent?) did: see docs/AGENT_PROOF.md`;
const KEY_REMOVAL_TG = (id, key) => `Removing the owner key is not confirmed in Telegram. If a client or service started without your owner key settings, give it the same LEEWAY_OWNER_PUBKEY (LEEWAY_OWNER_PUBKEY=${key}) and restart it: that withdraws ${id}. To remove the owner key on purpose, run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the anchored owner key`;
// loosening the circuit breaker with an owner key anchored (1.11): the owner key only, in a terminal (breakerNeedsKey)
const BREAKER_KEY = (id) => `if you made this change, confirm it with \`${THIS_CLI} owner-key confirm ${id}\` in your own terminal (your owner passphrase): with an owner key, only the owner key turns the circuit breaker off or loosens it (a Telegram button does not), then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md and docs/BREAKER.md`;
// turning LEEWAY_ALLOWLIST_PARTIES off with an owner key anchored (G-2): the owner key only, as for the breaker
const FLAG_KEY = (id) => `if you made this change, confirm it with \`${THIS_CLI} owner-key confirm ${id}\` in your own terminal (your owner passphrase): with an owner key, only the owner key turns LEEWAY_ALLOWLIST_PARTIES off (a Telegram button does not), then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md and docs/POLICY.md`;
export const FLAG_TG = (id) => `Turning LEEWAY_ALLOWLIST_PARTIES off is not confirmed in Telegram while an owner key is set: run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the owner key (docs/POLICY.md). If you did not change it, keep the current settings and see docs/AGENT_PROOF.md`;
// loosening the trading limits with an owner key anchored (1.14): the owner key only, as for the breaker
const TRADING_KEY = (id) => `if you made this change, confirm it with \`${THIS_CLI} owner-key confirm ${id}\` in your own terminal (your owner passphrase): with an owner key, only the owner key removes or loosens the trading limits (a Telegram button does not), then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md and docs/TRADING_LIMITS.md`;
const REDUCE_KEY = (id) => `if you made this change, confirm it with \`${THIS_CLI} owner-key confirm ${id}\` in your own terminal (your owner passphrase): with an owner key, only the owner key widens the reduce-only exit list (a Telegram button does not), then restart your MCP client; to undo it, set the old value back and restart; if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md and docs/STOP.md`;
export const REDUCE_TG = (id) => `Widening the reduce-only exit list is not confirmed in Telegram while an owner key is set: run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the owner key (docs/STOP.md). If you did not change it, keep the current settings and see docs/AGENT_PROOF.md`;
const DELAY_KEY = (id) => `if you made this change, confirm it with \`${THIS_CLI} owner-key confirm ${id}\` in your own terminal (your owner passphrase): with an owner key, only the owner key shortens or turns off the loosen delay (a Telegram button does not); once confirmed it waits the old delay. To undo it, set the old value back and restart; if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md and docs/LOOSEN_DELAY.md`;
export const DELAY_TG = (id) => `Shortening or turning off the loosen delay is not confirmed in Telegram while an owner key is set: run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the owner key (docs/LOOSEN_DELAY.md). If you did not change it, keep the current settings and see docs/AGENT_PROOF.md`;
export const TRADING_TG = (id) => `Loosening the trading limits is not confirmed in Telegram while an owner key is set: run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the owner key (docs/TRADING_LIMITS.md). If you did not change them, keep the current settings and see docs/AGENT_PROOF.md`;
const BREAKER_TG = (id) => `Loosening the circuit breaker is not confirmed in Telegram while an owner key is set: run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the owner key (docs/BREAKER.md). If you did not change the breaker settings, keep the current settings and see docs/AGENT_PROOF.md`;
const FOLLOW = 'this firewall runs with the anchored settings and records nothing: give firewall.env the same owner settings as leeway.env (owner key, Telegram owner chat, limits; docs/AGENT_PROOF.md)';
/** What to do about a held change. */
// 1.9.0 probation (hands-on review 1.9.0, P3): `owner-key confirm` refuses a loosening while the owner key is on probation,
// so the advice names what works: the Telegram owner chat anchored before the key, or withdrawing the change
const ON_PROBATION = (id, how) => `the owner key is on probation (unconfirmed), so \`leeway-mcp owner-key confirm\` cannot confirm this loosening${how === 'telegram' ? `: if you made this change, confirm it with the button in the Telegram owner chat (anchored before the key appeared), then restart your MCP client` : ''}; to undo it, set the old value back and restart (a start with the anchored settings withdraws it). ${how === 'telegram' ? 'To lift probation, press Confirm on the key message in that chat' : PROBATION_HOW}; if you did not make this change, something running as your OS user (the agent?) changed Leeway's settings (${id}): see docs/AGENT_PROOF.md`;
const LOCKED = (h) => `LOCKED: ${h.locked.map((x) => `lock ${x.lock} holds ${x.items.map((i) => i.split(' ')[0]).join(', ')} until ${whenText(Date.parse(x.until))}`).join('; ')}. A locked setting is not loosened before its date, not even with the owner key (docs/POLICY_LOCK.md): \`owner-key confirm\` and the Telegram button refuse this change. To withdraw it, set the old value back and restart; if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md`;
export const heldAdvice = (h) => (h.locked?.length ? LOCKED(h) : h.follow ? FOLLOW : h.keyDowngrade || h.items.some((i) => /^the owner key \S+ was removed/.test(i)) ? KEY_REMOVED(h.change, h.ownerKey) : h.probation ? ON_PROBATION(h.change, h.probation) : h.noConfirmer ? NO_CONFIRMER(h.change) : h.breakerKey ? BREAKER_KEY(h.change) : h.flagKey ? FLAG_KEY(h.change) : h.tradingKey ? TRADING_KEY(h.change) : h.reduceKey ? REDUCE_KEY(h.change) : h.delayKey ? DELAY_KEY(h.change) : h.kept ? HOW_TO_CONFIRM_KEPT(h.change) : HOW_TO_CONFIRM(h.change));
/** The startup and doctor lines for held changes. */
export const heldLine = (h) => `owner change ${h.change} HELD (not applied${h.rejected ? '; rejected in the Telegram owner chat' : ''}${h.kept ? `; ${h.kept}` : ''}): ${h.items.join('; ')}. Leeway keeps the anchored settings; ${heldAdvice(h)}`;

/**
 * Applies an evaluation: the anchored owner key is the one trusted; while a change of the owner key is held (a swapped
 * key file, another LEEWAY_OWNER_PUBKEY pin, a removed key, the opt-out) NO key counts for key-signed owner actions and
 * records, neither the anchored nor the configured one (never more than the pin: hands-on review 1.5.2, P1-a), and the
 * Telegram owner chat stays; a held opt-out is not honoured, a held Telegram change makes Telegram presses count for
 * nothing, and the limits and chains in force are the stricter of anchored and configured. `limits` false (CLI
 * commands): only the owner part.
 */
export function applyOwnerState(ev, { limits = true } = {}) {
  const eff = ev.effective;
  // this process's OWN key difference only: its settings carry another key, no key or the opt-out than the anchored ones
  // (a CLI command run with the agent's settings computes its own). A held key change another start recorded does not
  // refuse keys here: one client started without the key settings must not void every key-signed record for all of them
  // (hands-on re-review P2); the anchored key stays the only one trusted either way
  const keyHeldBy = ev.held.find((h) => h.items.some((i) => /owner key|UNKEYED/.test(i)));
  const why = keyHeldBy ? `owner change ${keyHeldBy.change} is held (${keyHeldBy.items.filter((i) => /owner key|UNKEYED/.test(i)).join('; ')}): this process's settings name another owner key than the anchored one, so no owner key counts here until the change is confirmed or the settings are put back; ${heldAdvice(keyHeldBy)}` : null;
  const anchoredKey = eff.owner.mode === 'key' ? eff.owner.key : null;
  const fromAnchor = anchoredKey && anchoredKey !== configuredOwnerKeyB64();
  setTrustedOwner({
    key: anchoredKey,
    optOut: eff.owner.mode === 'opt-out',
    from: fromAnchor ? `the owner state anchored in ${ev.file} (${fp(anchoredKey)})` : null,
    held: why,
    refuseKey: keyHeldBy && anchoredKey ? why : null,
    telegram: (ev.configured.telegram ?? null) === (eff.telegram ?? null),
  });
  // the owner state chain (its head and history), for the head pinned in the Telegram owner chat (tganchor.js)
  setOwnerChain(ev.recorded?.heads?.length ? { head: ev.recorded.head, heads: ev.recorded.heads } : null);
  if (!limits) return;
  // the fold accepts no record with a value out of range (invalidSetting); should one reach here anyway, it fails closed
  // (ANCHORED_RANGES failClosed: 0 for a limit, the longest TTL) and is never skipped for this process's own value (review
  // r2, F2: Math.min("x", 50) is NaN, and NaN passes every limit check)
  for (const k of Object.keys(LOWER)) if (eff.limits[k] != null && k in policy) policy[k] = inAnchoredRange(k, eff.limits[k]) ? eff.limits[k] : ANCHORED_RANGES[k].failClosed;
  policy.requireApproval = eff.limits.requireApproval !== false;
  policy.counterpartyLimits = Object.assign(Object.create(null), Object.fromEntries(Object.entries(eff.limits.counterpartyLimits ?? {}).map(([n, v]) => [n, typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0])));
  // lists and modes of another type fail closed too: an allowlist that matches nothing, the configured denylist kept, deny
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  policy.allowlist = strings(eff.limits.allowlist) ? [...eff.limits.allowlist] : [NO_COUNTERPARTY];
  if (strings(eff.limits.denylist)) policy.denylist = [...eff.limits.denylist];
  policy.newRecipient = NEW_RECIPIENT_ORDER.includes(eff.limits.newRecipient) ? eff.limits.newRecipient : 'deny';
  // the 1.11 switches (FLAGS): on when the state in force has them on (undefined when off: policy.js allowlistParties)
  for (const k of Object.keys(FLAGS)) policy[k] = flagOn(eff.limits, k) || undefined;
  const ttl = eff.limits.reservationTtlSeconds;
  setReservationTtlSeconds(ttl === undefined ? HIGHER.reservationTtlSeconds.def : ttl);
  // the circuit breaker in force (1.11): the anchored one while a looser configured one is held (stricterOf); never
  // looser than this process's own settings (breaker.js applyBreakerState)
  applyBreakerState(eff.limits.breaker ?? null);
  // the trading limits in force (1.14): the anchored ones while a looser configured set is held; never looser than this
  // process's own settings (trading.js applyTradingState)
  applyTradingState(eff.limits.trading ?? null);
  // the reduce-only exit list in force (1.15): the anchored one while a wider configured one is held
  applyReduceState(eff.limits.reduce ?? null);
  // the addresses the owner configured count as known (no new-recipient or look-alike check) only as far as the anchored
  // state has them: while a change is held, an allowlist entry or budget it adds is in force but not known (round 1, 72)
  // (the lists in force, as set above; an anchored list of another type makes nothing known)
  const acc = ev.accepted?.limits ?? {};
  const accBudgets = acc.counterpartyLimits && typeof acc.counterpartyLimits === 'object' ? acc.counterpartyLimits : {};
  setOwnerKnownFilter(eff === ev.configured ? null : {
    allowlist: policy.allowlist.filter((x) => strings(acc.allowlist) && acc.allowlist.includes(x)),
    budgets: Object.keys(policy.counterpartyLimits).filter((n) => Object.hasOwn(accBudgets, n)),
  });
  execution.enabled = eff.execution.enabled === true;
  execution.offBy = execution.configured && !execution.enabled ? 'LEEWAY_EXECUTION is on here, but the owner state in force keeps execution off (`leeway-mcp doctor` says why)' : null;
  execution.chains.splice(0, execution.chains.length, ...execution.chains.filter((c) => strings(eff.execution.chains) && eff.execution.chains.includes(c)));
}
/** When the owner state cannot be verified (a CLI command): no key-signed owner action counts; the server does not start. */
export function refuseOwnerKeyFor(why) {
  const k = configuredOwnerKeyB64();
  setTrustedOwner({ key: k, optOut: false, from: null, held: why, refuseKey: k ? why : null, telegram: false });
}

/** The held change `id` in an evaluation, or a clear error. */
export function heldChange(ev, id) {
  // this process's own differences, then the changes a server recorded with its settings (a limit raised in the MCP
  // client config is confirmed from a terminal that does not have that config)
  const all = allHeld(ev);
  const h = all.find((x) => x.change === String(id).toUpperCase());
  if (!h) throw new Error(all.length ? `no held owner change ${id}: held now ${all.map((x) => x.change).join(', ')}` : `no owner change is held (the settings in force are the anchored ones)`);
  return h;
}
// A held change from == to: the state it asks for is the one accepted, but a setting in it was kept as it was because an
// older version that cannot show it confirmed (or recorded) that state: the reservation TTL (1.5.x, keepUnknown) or the
// micro daily cap (1.5.2, keepUnshown). The WARNING says so, so the owner knows why it is held again
const KEPT_NAMES = [['reservationTtlSeconds', /^LEEWAY_RESERVATION_TTL_SECONDS /, 'the TTL'], ['microDailyUsd', /^LEEWAY_MICRO_DAILY_USD /, 'the micro daily cap'], ['breaker', /^LEEWAY_BREAKER/, 'the circuit breaker'], ['trading', new RegExp(`^(${TRADE_KEYS.join('|')}) `), 'the trading limits'], ['reduce', new RegExp(`^(${REDUCE_KEYS.join('|')}) `), 'the reduce-only exit list'], ['loosenDelaySeconds', new RegExp(`^${DELAY_ENV} `), 'the loosen delay'],
  ...Object.entries(FLAGS).map(([k, { env: name }]) => [k, new RegExp(`^${name} `), name])];
function itemsOf(items, r, ff) {
  const how = String(ff.history?.at(-1)?.how ?? '');
  const names = r.from === r.to ? KEPT_NAMES.filter(([k, re]) => how.includes(`limits.${k}`) && items.some((i) => re.test(i))).map((x) => x[2]) : [];
  return { items, ...(names.length && { kept: `${/^confirmed/.test(how) ? 'confirmed' : 'recorded'} with an older version that cannot show ${names.join(' or ')}` }) };
}
/** Held changes: this process's own differences and the ones a server recorded, once each. */
export const allHeld = (ev) => [...ev.held, ...(ev.recordedHeld ?? []).filter((r) => !ev.held.some((x) => x.nonce === r.nonce))];
/**
 * Whether the circuit breaker is owner-protected (1.11, docs/BREAKER.md), for doctor and the Owner Console: the owner
 * state a server recorded (`ev`, evaluateOwnerState) holds it, and an owner key (or a Telegram owner chat) must confirm
 * a looser setting. {protected, anchoredOn, anchored (the owner state's breaker, or null), by, held: [change ids that loosen it], text}
 */
export function breakerProtection(ev) {
  const acc = ev?.recorded?.accepted ?? null;
  const held = ev ? allHeld(ev).filter((h) => (h.items ?? []).some((i) => /^LEEWAY_BREAKER/.test(i))).map((h) => h.change) : [];
  if (!acc) return { protected: false, protectedBy: null, anchoredOn: false, anchored: null, inForce: null, probation: false, by: null, held, text: 'not owner-protected yet: the first server start anchors the owner state' };
  const anchoredOn = Boolean(acc.limits?.breaker), anchored = anchoredOn ? acc.limits.breaker : null;
  // on probation (an owner-state reset, a used ledger, an unconfirmed key) the bound's breaker is in force too: the
  // strictest the ledger recorded (red team 1.11 RT-1)
  let shadow = null;
  try { shadow = ownerTrust({ records: ev.records })?.shadow?.limits?.breaker ?? null; } catch { shadow = null; }
  const bound = shadow && breakerLooser(shadow, anchored).length ? shadow : null;
  const inForce = bound ? breakerStricter(anchored, bound) : anchored;
  const probationText = bound ? `kept on by the probation bound (an owner-state reset, or an owner state anchored on a used ledger): the strictest breaker the ledger recorded stays in force until probation is lifted (docs/AGENT_PROOF.md, "What lifts probation")${anchoredOn ? '' : ', although the owner state anchored after it has the breaker off'}` : null;
  if (acc.owner?.mode === 'opt-out') return { protected: Boolean(bound), protectedBy: bound ? 'probation' : null, anchoredOn, anchored, inForce, probation: Boolean(bound), by: null, held, text: probationText ?? `not owner-protected: ${UNKEYED_ENV}=${UNKEYED_VALUE} is anchored, so a change to it applies without confirmation` };
  const by = acc.owner?.mode === 'key' ? 'owner key' : acc.telegram ? 'Telegram owner chat' : null;
  const who = by === 'owner key' ? 'the owner key' : by ? 'the Telegram owner chat' : 'an owner (no owner key or Telegram owner chat is anchored yet, so nothing can confirm it)';
  // without an owner key the Telegram owner chat confirms: anything that reads its bot token (the MCP client config, which
  // an agent with a shell may read) can confirm a loosening too (red team 1.11 RT-3), so that is not owner protection
  const tgOnly = by === 'Telegram owner chat';
  const tgNote = 'protected by the Telegram owner chat only: anything that can read its bot token can confirm a loosening. Set an owner key (`leeway-mcp owner-key init`) so that only the owner key loosens it';
  let text;
  if (probationText) text = `${probationText}${anchoredOn ? `; loosening the owner state's breaker is held until ${who} confirms it` : ''}`;
  else if (anchoredOn) text = tgOnly
    ? `${tgNote}: on in the owner state; turning it off or loosening it is held until the Telegram owner chat confirms it${held.length ? ` (held now: ${held.join(', ')})` : ''}`
    : by ? `owner-protected: on in the owner state; turning it off or loosening it is held until ${who} confirms it${held.length ? ` (held now: ${held.join(', ')})` : ''}`
    // nothing anchored that can confirm (a strict install with no owner key or Telegram owner chat): held, but not claimed
    // as owner protection, as owner_protected is false (red team 1.11 owner state round 2, G-3)
    : `on in the owner state; turning it off or loosening it is held, but no owner key or Telegram owner chat is anchored, so nothing can confirm it: set an owner key (\`leeway-mcp owner-key init\`)${held.length ? ` (held now: ${held.join(', ')})` : ''}`;
  else text = `off in the owner state: turning it on is recorded at the next server start (free), and from then on loosening it needs ${who}${tgOnly ? ` (${tgNote})` : ''}`;
  const protectedBy = bound ? 'probation' : anchoredOn ? (by === 'owner key' ? 'owner_key' : tgOnly ? 'telegram' : null) : null;
  return { protected: protectedBy === 'owner_key' || protectedBy === 'probation', protectedBy, anchoredOn, anchored, inForce, probation: Boolean(bound), by, held, text };
}
/**
 * Who confirms turning a 1.11 switch (FLAGS, today LEEWAY_ALLOWLIST_PARTIES) off, for doctor and the Owner Console (red
 * team 1.11 owner state, F-5). As for the circuit breaker: with an owner key anchored only the owner key turns it off (the
 * Telegram owner chat can keep the settings, never confirm it: flagNeedsKey, red team round 2, G-2). Without an owner key
 * the Telegram owner chat confirms it, and anything that reads its bot token can, so that is `!` like the breaker row
 * (RT-3), not owner protection. With neither, nothing can confirm it, and that is not claimed as owner protection either
 * (G-3). On probation the bound keeps the switch on as recorded (ownertrust.js).
 * {protected, protectedBy: 'owner_key' | 'probation' | 'telegram' | null, anchoredOn, by, held: [change ids that turn it off], text}
 */
export function flagProtection(ev, k = 'allowlistParties') {
  const acc = ev?.recorded?.accepted ?? null;
  const name = FLAGS[k]?.env ?? k;
  const held = ev ? allHeld(ev).filter((h) => (h.items ?? []).some((i) => i.startsWith(`${name} `))).map((h) => h.change) : [];
  if (!acc) return { protected: false, protectedBy: null, anchoredOn: false, by: null, held, text: 'not owner-protected yet: the first server start anchors the owner state' };
  const anchoredOn = flagOn(acc.limits, k);
  let shadowOn = false;
  try { shadowOn = flagOn(ownerTrust({ records: ev.records })?.shadow?.limits, k); } catch { shadowOn = false; }
  const bound = shadowOn && !anchoredOn;
  const heldNow = held.length ? ` (held now: ${held.join(', ')})` : '';
  if (bound) return { protected: true, protectedBy: 'probation', anchoredOn, by: null, held, text: 'kept on by the probation bound (an owner-state reset, or an owner state anchored on a used ledger) until probation is lifted (docs/AGENT_PROOF.md, "What lifts probation")' };
  if (acc.owner?.mode === 'opt-out') return { protected: false, protectedBy: null, anchoredOn, by: null, held, text: `not owner-protected: ${UNKEYED_ENV}=${UNKEYED_VALUE} is anchored, so turning it off applies without confirmation` };
  const keyed = acc.owner?.mode === 'key';
  const by = keyed ? 'owner key' : acc.telegram ? 'Telegram owner chat' : null;
  const who = keyed ? 'the owner key' : by ? 'the Telegram owner chat' : 'an owner (no owner key or Telegram owner chat is anchored yet, so nothing can confirm it)';
  const tgOnly = by === 'Telegram owner chat';
  const tgNote = 'protected by the Telegram owner chat only: anything that can read its bot token can confirm turning it off. Set an owner key (`leeway-mcp owner-key init`) so that only the owner key turns it off';
  const text = !anchoredOn ? `off in the owner state: turning it on is recorded at the next server start (free), and from then on turning it off needs ${who}${tgOnly ? ` (${tgNote})` : ''}`
    : tgOnly ? `${tgNote}: on in the owner state; turning it off is held until the Telegram owner chat confirms it${heldNow}`
    : keyed ? `owner-protected: on in the owner state; turning it off is held until the owner key confirms it (a Telegram button does not)${heldNow}`
    : `on in the owner state; turning it off is held, but no owner key or Telegram owner chat is anchored, so nothing can confirm it: set an owner key (\`leeway-mcp owner-key init\`)${heldNow}`;
  const protectedBy = anchoredOn ? (keyed ? 'owner_key' : tgOnly ? 'telegram' : null) : null;
  return { protected: protectedBy === 'owner_key', protectedBy, anchoredOn, by, held, text };
}
/**
 * Confirms (or rejects) a held change: `signer` is the anchored owner key's private key (CLI) or 'telegram' (the server,
 * for a press in the owner chat). Appends the record and ledger entries; the caller re-evaluates and applies.
 */
export function decideChange(id, { signer, by = 'cli', decision = 'confirm', ev = null, now: now0 = Date.now(), file = ownerStateFile } = {}) {
  // never later than this process's clock: a later time is only ever a forgery of a wait or a delay (a test passes an
  // earlier one, or stubs the clock)
  const now = Number.isFinite(Number(now0)) ? Math.min(Number(now0), Date.now()) : Date.now();
  return withLock(() => {
    // under the ledger lock, against the owner state as it is now (another process may have moved it meanwhile)
    const cur = evaluateUnlocked({ file, now });
    if (ev && ev.head !== cur.head) throw new Error('the owner state changed meanwhile: run the command again');
    const acc = cur.recorded.accepted;
    // only a change a server recorded (its held record and nonce are in the file) can be confirmed
    const h = cur.recordedHeld.find((x) => x.change === String(id).toUpperCase());
    if (!h) { heldChange(cur, id); throw new Error(`owner change ${id} was not recorded by a server yet: start the server with these settings first, then confirm the change it records`); }
    // the policy locks cannot be read now (a ledger or file read error): no confirmation until they can (fail closed)
    if (decision === 'confirm' && cur.locks?.unknown) throw new Error(`not confirmed: the policy locks cannot be read now (${cur.locks.unknown}), so Leeway cannot tell whether this change loosens a locked setting. Fix the read error (\`leeway-mcp doctor\`) and run the command again`);
    // 1.9.0 probation, enforced here and not only in the CLI (hands-on review 1.9.0, P1-2): an owner key on probation, or a
    // Telegram chat paired after it, confirms only a new Telegram owner chat or another key, never a loosening. The trust is
    // computed from the owner state as it is now, whatever this process applied
    if (decision === 'confirm') {
      let tr = null;
      try { tr = ownerTrust({ records: cur.records }); } catch (err) { throw new Error(`not confirmed: the owner trust cannot be read (${err.message})`); }
      const bound = tr.probation && (signer !== 'telegram' || !tr.telegramCounts);
      if (bound && !probationMayConfirm(h)) throw new Error(`not confirmed: ${PROBATION_WHY}${signer === 'telegram' ? ' (this Telegram owner chat was paired after the key appeared, so it decides like the key)' : ''}. A loosening is never confirmed on probation; the change stays held (set the old value back and restart to withdraw it). ${PROBATION_HOW}`);
    }
    // removing the owner key (or setting the opt-out over it) is confirmed with the anchored owner key only (1.5.3, N3)
    if (signer === 'telegram' && decision === 'confirm' && keyDowngrade(acc, h.state)) throw new Error(KEY_REMOVAL_TG(h.change, acc.owner.key));
    // loosening the circuit breaker with an owner key anchored: the owner key only (1.11), as for lifting a stop
    if (signer === 'telegram' && decision === 'confirm' && breakerNeedsKey(acc, h.state)) throw new Error(BREAKER_TG(h.change));
    if (signer === 'telegram' && decision === 'confirm' && flagNeedsKey(acc, readState(acc, breakerRead(acc, h.state).state, h).state)) throw new Error(FLAG_TG(h.change));
    if (signer === 'telegram' && decision === 'confirm' && tradingNeedsKey(acc, readState(acc, breakerRead(acc, h.state).state, h).state)) throw new Error(TRADING_TG(h.change));
    if (signer === 'telegram' && decision === 'confirm' && reduceNeedsKey(acc, readState(acc, breakerRead(acc, h.state).state, h).state)) throw new Error(REDUCE_TG(h.change));
    if (signer === 'telegram' && decision === 'confirm' && delayNeedsKey(acc, readState(acc, breakerRead(acc, h.state).state, h).state)) throw new Error(DELAY_TG(h.change));
    // a policy lock in force (1.15): no confirmation of a change that loosens a locked setting, with any proof
    if (decision === 'confirm' && h.locked?.length) throw new Error(`not confirmed: ${LOCKED(h)}`);
    // v2 always (the one 1.5.x checks); v3, which binds `knows`, when the held record has it (changePayload: the fields
    // 1.6.0 to 1.10 know, which they check); v4 when it names a 1.11 switch too (decisionKnows)
    // and the v2 payload with SHOWS (what this version shows the owner beyond 1.5.2: keepUnshown), on every decision
    // and (1.11) the breaker payload on a confirmation: this version shows the circuit breaker (breakerPayload)
    const payload = changePayload(h, decision, 2), payload3 = legacyOf(knowsOf(h)).length ? changePayload(h, decision, 3) : null, payloadShown = shownPayload(h, decision);
    const payload4 = extraKnows(knowsOf(h)) ? changePayload(h, decision, 4) : null;
    const payloadBreaker = decision === 'confirm' ? breakerPayload(h, decision) : null;
    let proof = null;
    // who decides: the owner identity in force (1.15: the one before an identity loosening recorded without its wait)
    const auth = cur.identityHeld ? { owner: cur.identityHeld.owner, telegram: cur.identityHeld.telegram } : { owner: acc.owner, telegram: acc.telegram ?? null };
    if (signer === 'telegram') { const sig = tgAttest(payload), sig3 = payload3 && tgAttest(payload3), sig4 = payload4 && tgAttest(payload4), sigShows = tgAttest(payloadShown), sigBreaker = payloadBreaker && tgAttest(payloadBreaker); proof = sig && sigShows && auth.telegram && auth.telegram === telegramIdentity() ? { via: 'telegram', sig, ...(sig3 && { sig3 }), ...(sig4 && { sig4 }), sigShows, ...(sigBreaker && { sigBreaker }) } : null; }
    else if (signer && typeof signer === 'object') {
      if (auth.owner.mode !== 'key') throw new Error('no owner key is anchored: this change can only be confirmed in the Telegram owner chat');
      const pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
      if (pub !== auth.owner.key) throw new Error(`this key (${fp(pub)}) is not the anchored owner key (${fp(auth.owner.key)}): use --key-file with the anchored key's file`);
      const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), signer).toString('base64');
      proof = { via: 'owner', sig: sign(payload), ...(payload3 && { sig3: sign(payload3) }), ...(payload4 && { sig4: sign(payload4) }), sigShows: sign(payloadShown), ...(payloadBreaker && { sigBreaker: sign(payloadBreaker) }) };
    }
    if (!proof) throw new Error(signer === 'telegram' ? 'this Telegram bot or chat is not the anchored owner chat' : 'a confirmation needs the anchored owner key or the anchored Telegram owner chat');
    // the owner state verifies a decision against the identity it records: one the identity in force makes cannot be
    // recorded on top of an identity change that is not in force (identityInForce), so say so instead of writing a record
    // nothing takes
    if (cur.identityHeld && !(proof.via === 'owner' ? acc.owner.mode === 'key' && acc.owner.key === auth.owner.key : acc.telegram != null && acc.telegram === auth.telegram && canonical(acc.owner) === canonical(auth.owner))) throw new Error(`not ${decision === 'confirm' ? 'confirmed' : 'rejected'}: the owner state records owner change ${cur.identityHeld.change ?? '?'} (${cur.identityHeld.items.join('; ')}) without the wait the loosen delay asks for, so the owner identity it records is not in force and cannot record this decision. Start the server with the owner settings in force (the owner key and Telegram owner chat before that change): a start with them records the owner identity back where that is a tightening. Otherwise \`${THIS_CLI} owner-state reset\` starts over (docs/LOOSEN_DELAY.md)`);
    // an owner identity loosening with a loosen delay in force (1.15): the first confirmation starts the wait (a ledger
    // entry, nothing recorded in the owner state); one after the wait, with no cancel since, records the change
    // (the delay in force: the recorded one, or the longer one of a floor the identity in force holds: trustWalk)
    const delay = decision === 'confirm' ? Math.max(delayOf(acc.limits), delayOf(cur.identityFloor?.limits ?? {})) : 0;
    const target = decision === 'confirm' ? readState(acc, breakerRead(acc, h.state).state, h).state : null;
    const idItems = delay > 0 ? identityItems(acc, target) : [];
    if (idItems.length) {
      let Lq = null;
      try { Lq = ledgerOwnerSafety(); } catch { Lq = null; }
      const q = identityWait(Lq, h, auth);
      if (q == null) {
        // the wait carries the proof of the identity that starts it (identityWaitPayload): a wait entry anything else
        // appends never counts
        // bound to this wait: the last cancel of this change's wait before it (Lq, read under the ledger lock)
        if (!Lq) throw new Error(`not confirmed: the ledger's owner safety entries cannot be read (${ledgerLog}); the change stays held`);
        const wp = identityWaitPayload(h, lastCancelSeq(Lq, h.nonce));
        const waitProof = proof.via === 'owner' ? { via: 'owner', sig: crypto.sign(null, Buffer.from(canonical(wp)), signer).toString('base64') } : { via: 'telegram', sig: tgAttest(wp) };
        if (!waitProof.sig || !recordEvent('owner_loosen_queued', { target: h.nonce, by, identity: true, waitProof, expiresAt: new Date(now + delay * 1000).toISOString(), reason: `${h.change}: ${idItems.join('; ')}`.slice(0, 160) }, now)) throw new Error(`not confirmed: the wait cannot be recorded in the ledger (${ledgerLog}); the change stays held`);
        let q1 = now;
        try { q1 = identityWait(ledgerOwnerSafety(), h, auth) ?? now; } catch { q1 = now; }
        looseningChanged();
        return { change: h.change, items: h.items, via: proof.via, waiting: { change: h.change, id: h.nonce, items: idItems, delay, eta: q1 + delay * 1000, started: true, by, identity: idItems } };
      }
      if (now < q + delay * 1000) return { change: h.change, items: h.items, via: proof.via, waiting: { change: h.change, id: h.nonce, items: idItems, delay, eta: q + delay * 1000, started: false, by, identity: idItems } };
    }
    const r = { v: 1, at: new Date(now).toISOString(), kind: decision === 'confirm' ? 'confirmed' : 'rejected', change: h.change, nonce: h.nonce, from: h.from, to: h.to, ...(decision === 'confirm' && { state: h.state }), ...(h.knows?.length && { knows: h.knows }), shows: SHOWS, via: proof.via, by: String(by).slice(0, 64), proof };
    // delayed loosening (1.15): with a delay in force, a loosening of the limits or execution is queued. The ledger entry
    // is written first, so the ledger clock dates it (pendingLoosenings): a confirmation with no entry is not confirmed.
    // A change with an identity loosening waited already (above): its wait dates it, nothing more is queued
    const delayItems = delay > 0 && !idItems.length ? looserLimits(acc, target) : [];
    if (delayItems.length && !recordEvent('owner_loosen_queued', { target: h.nonce, by, expiresAt: new Date(now + delay * 1000).toISOString(), reason: `${h.change}: ${delayItems.join('; ')}`.slice(0, 160) }, now)) throw new Error(`not confirmed: the queued loosening cannot be recorded in the ledger (${ledgerLog}); the change stays held`);
    appendRecord(r, file);
    recordEvent(decision === 'confirm' ? 'owner_change_confirmed' : 'owner_change_rejected', { target: h.change, by, reason: h.items.join('; ').slice(0, 160) }, now);
    if (decision === 'confirm') {
      const f = fold([...cur.records.filter((x) => !x.computedHere), r]);
      if (f.head !== cur.head) recordHead('owner_state_changed', f.head, `confirmed ${h.change} (${proof.via === 'owner' ? 'owner key' : 'Telegram owner chat'})`);
      if (HWM_ON) writeOwnerCopy(ledgerLog, [...cur.records.filter((x) => !x.computedHere), r]);
    }
    const queued0 = delayItems.length ? pendingLoosenings([...cur.records.filter((x) => !x.computedHere), r], { now }).find((p) => p.id === h.nonce) ?? null : null;
    const queued = queued0 && (queued0.status === 'pending' || queued0.status === 'undated') ? queued0 : null;
    if (queued) looseningChanged();
    return { change: h.change, items: h.items, via: proof.via, ...(queued && { queued }) };
  });
}

/* ---------------- policy locks (1.15, docs/POLICY_LOCK.md) ---------------- */

/**
 * The owner keys whose policy locks count for owner state `records` (base64 SPKI, ownertrust.js lockKeys): every owner
 * key of its history that was in force confirmed, never one on probation (the CLI refuses to sign a lock with one, and
 * the reader applies the same rule, so a lock an unconfirmed key signs by hand does not count).
 */
function lockKeysOf(records, opts = {}) {
  let tr = null;
  try { tr = ownerTrust({ records, ...opts }); } catch { tr = null; }
  return new Set(tr?.lockKeys ?? []);
}
// the lock keys of era `e` of the ledger (an owner state before a reset: ledgerOwnerHeads) read from the records `recs` of
// a moved-aside file: only its records up to the last head the ledger recorded for it (anything appended after counts for
// nothing), when they hold its anchor and every head it recorded; the keys as the owner trust read them then (the ledger's
// owner trust facts before that reset). null when the file is not that owner state
function eraLockKeys(recs, e, Lt) {
  const last = e.heads.at(-1);
  let cut = -1;
  fold(recs, { onTake: (r, s, how, head) => { if (cut < 0 && head === last) cut = recs.indexOf(r); } });
  if (cut < 0) return null;
  const pre = recs.slice(0, cut + 1);
  const g = fold(pre);
  if (g.anchorHead !== e.anchor || !e.heads.every((h) => g.heads.has(h))) return null;
  const before = (x) => Number.isSafeInteger(x?.seq) && Number.isSafeInteger(e.resetSeq) && x.seq < e.resetSeq;
  const L = { ...Lt, seen: (Lt.seen ?? []).filter(before), confirmed: (Lt.confirmed ?? []).filter(before), disowned: (Lt.disowned ?? []).filter(before), alerted: (Lt.alerted ?? []).filter(before), reset: e.prevResetSeq != null ? { seq: e.prevResetSeq } : null };
  return lockKeysOf(pre, { ledger: L });
}
const RESET_FILE_MAX = 16 * 1024 * 1024;
/**
 * The lock keys of the owner states before an owner-state reset (1.15): a reset does not end a policy lock. Read from the
 * owner state files a reset moved aside: first the one each reset names (resetOwnerState: <owner state file>.reset-<the
 * reset entry's time>), then any other <file>.reset-* or <file>.unrecorded-* (a start moves the file aside under that name
 * when the ledger records a reset it did not make: review 3, R3-M1) for an era still unmatched (every name, never a capped
 * listing). A file counts for an era only as eraLockKeys reads it. {keys, unknown, unmatched, notes, accepts}: `unknown`
 * says why the ledger could not be read (the locks then fail closed: policyLocksOf); `unmatched`, the eras whose file was
 * not found or could not be read (`notes` says which could not), read by policyLocksOf's fallback.
 */
function preResetKeys(file = ownerStateFile) {
  // unmatched: the eras (their ledger seq range) whose moved-aside file was not found, or could not be read
  const out = { keys: new Set(), unknown: null, unmatched: [], notes: [], accepts: [] };
  let H = null;
  try { H = ledgerOwnerHeads(); } catch (e) { out.unknown = `the ledger's owner state heads cannot be read (${e.message})`; return out; }
  out.accepts = H?.accepts ?? [];
  const eras = H?.eras ?? [];
  if (!eras.length) return out;
  let Lt = null;
  try { Lt = ledgerOwnerTrust(); } catch (e) { out.unknown = `the ledger's owner trust facts cannot be read (${e.message})`; return out; }
  const dir = path.dirname(file), base = path.basename(file);
  const left = new Set(eras.keys());
  const note = (t) => { if (out.notes.length < 5 && !out.notes.includes(t)) out.notes.push(t); };
  const tryFile = (p) => {
    let st = null;
    try { st = fs.statSync(p); } catch (e) { if (e.code !== 'ENOENT') note(`${path.basename(p)} cannot be read (${e.code ?? e.message})`); return; }
    if (!st.isFile() || st.size > RESET_FILE_MAX) return;
    const rr = readRecords(p);
    // a read error (not content that does not parse: a decoy of garbage is only a file that matches no era)
    if (rr.bad && !rr.lines.length && !rr.missing) { note(`${path.basename(p)} cannot be read`); return; }
    for (const i of [...left]) { let ks = null; try { ks = eraLockKeys(rr.records, eras[i], Lt); } catch { ks = null; } if (ks) { left.delete(i); for (const k of ks) out.keys.add(k); } }
  };
  for (const i of eras.keys()) { const t = Date.parse(eras[i].resetAt ?? ''); if (left.has(i) && Number.isFinite(t)) tryFile(path.join(dir, `${base}.reset-${t}`)); }
  if (left.size) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.startsWith(`${base}.reset-`) || n.startsWith(`${base}.unrecorded-`)); } catch (e) { note(`the owner state folder cannot be listed (${e.code ?? e.message})`); }
    for (const n of names) { if (!left.size) break; tryFile(path.join(dir, n)); }
  }
  for (const i of left) out.unmatched.push({ from: Number.isSafeInteger(eras[i].prevResetSeq) ? eras[i].prevResetSeq : 0, to: Number.isSafeInteger(eras[i].resetSeq) ? eras[i].resetSeq : 0, resetAt: eras[i].resetAt ?? null });
  return out;
}
/** The payload the owner key signs to accept the owner-state reset at ledger entry `resetSeq` (acceptOwnerReset). */
export const acceptPayload = (resetSeq) => ({ t: 'leeway-accept-reset', v: 1, resetSeq });
const acceptOk = (a) => { try { return WAIT_SIG_LEN(a.sig) && crypto.verify(null, Buffer.from(canonical(acceptPayload(a.resetSeq))), crypto.createPublicKey({ key: Buffer.from(a.key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(a.sig, 'base64')); } catch { return false; } };
const WAIT_SIG_LEN = (sig) => typeof sig === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(sig);
// the active policy locks of the last read that succeeded, per owner state file: kept in force when a later read fails
const lastLocks = new Map();
/**
 * The policy locks of the ledger for the owner state `records` (policylock.js locksOf): {locks, problems, unknown}. Fails
 * closed: when the lock entries or the ledger facts they need cannot be read, `unknown` says why, the locks of the last
 * read that succeeded in this process stay in force (`kept`), confirmations are refused (decideChange) and doctor warns.
 *
 * A lock entry of an era whose moved-aside owner state file is gone or cannot be read (review 2, R2-M2) counts by its own
 * signature (`unverifiedKey`): nothing can tell the owner's key from another then. Such a lock (review 3, R3-M1) is a
 * ceiling only: it clamps the state in force, it never refuses a confirmation and never makes the locks unknown, and its
 * dates are bounded by the ledger clock at its entry (locksOf). The owner ends it for keys other than the owner key in
 * force: `owner-state accept-reset` signs the reset with that key, and the locks of every era up to that reset signed with
 * another key stop counting (those the owner key in force signed keep their ceiling until they end).
 */
function policyLocksOf(records, now = Date.now(), file = ownerStateFile) {
  let entries = [], unknown = null;
  const problems = [];
  try { entries = ledgerOwnerSafety().locks ?? []; } catch (e) { unknown = `the ledger's lock entries cannot be read (${e.message})`; }
  const keys = lockKeysOf(records);
  // a lock signed with a key of an owner state before a reset still counts (read only when one needs it)
  let fallback = null;
  if (entries.some((e) => typeof e?.key === 'string' && !keys.has(e.key))) {
    const pr = preResetKeys(file);
    for (const k of pr.keys) keys.add(k);
    unknown ??= pr.unknown;
    if (pr.unmatched.length) {
      // the owner keys of this owner state (each one that was the owner key in force at a step of its history: review 4,
      // R4-L2, so a rotation after the accept keeps it), and the resets they accepted with their signature
      const ownerKeys = new Set();
      try { const f0 = fold(records); for (const h of f0.history ?? []) if (typeof h?.key === 'string') ownerKeys.add(h.key); const a = f0.accepted; if (a?.owner?.mode === 'key' && typeof a.owner.key === 'string') ownerKeys.add(a.owner.key); } catch { /* none */ }
      let upTo = 0;
      for (const a of pr.accepts) if (ownerKeys.has(a.key) && a.resetSeq > upTo && acceptOk(a)) upTo = a.resetSeq;
      const eraOf = (e) => (Number.isSafeInteger(e?.seq) ? pr.unmatched.find((u) => e.seq > u.from && e.seq < u.to) : undefined);
      // an entry of such an era, signed with a key that does not count otherwise: by its own signature, unless an owner key
      // of this owner state accepted a reset at or after that era and none of them signed it
      const counts = (e) => { const u = eraOf(e); return Boolean(u) && typeof e?.key === 'string' && !keys.has(e.key) && (ownerKeys.has(e.key) || u.to > upTo); };
      fallback = new Set();
      for (const e of entries) if (counts(e)) fallback.add(e.key);
      // such a key counts only for the entries of those eras
      if (fallback.size) entries = entries.filter((e) => !(fallback.has(e?.key) && !counts(e)));
      if (fallback.size) problems.push({ lock: null, seq: null, why: `the owner state file an owner-state reset moved aside is missing or cannot be read${pr.notes.length ? ` (${pr.notes.join('; ')})` : ''}, so the keys of ${fallback.size} lock key(s) of that owner state cannot be checked: their locks count by their own signature, as ceilings only (they never refuse a confirmation), until they end. Restore the file (<owner state file>.reset-<time>), or run \`leeway-mcp owner-state accept-reset\` with the owner key: the locks of those owner states that another key signed then stop counting. Without an owner key nothing can sign it: the ceiling then holds until its date (at most 366 days), unless you run \`owner-state reset\`, set up an owner key and accept the reset with it (docs/POLICY_LOCK.md)` });
    }
    if (!fallback?.size && pr.notes.length) problems.push({ lock: null, seq: null, why: `${pr.notes.join('; ')} (an owner state file an owner-state reset moved aside)` });
  }
  const v = locksOf(entries, fallback?.size ? new Set([...keys, ...fallback]) : keys, now);
  if (fallback?.size) { const fb = fallback; v.locks = v.locks.map((l) => (fb.has(l.key) && !keys.has(l.key) ? { ...l, unverifiedKey: true } : l)); }
  v.problems = [...problems, ...v.problems];
  if (!unknown) { lastLocks.set(file, v.locks.filter((l) => l.active)); return { ...v, unknown: null }; }
  const kept = (lastLocks.get(file) ?? []).filter((l) => !v.locks.some((x) => x.id === l.id)).map((l) => ({ ...l, active: Date.parse(l.until) > now, kept: true }));
  return { locks: [...v.locks, ...kept], problems: [...v.problems, { lock: null, seq: null, why: `${unknown}: the locks read before stay in force and confirmations are refused until it can be read` }], unknown };
}
/** The policy locks as the owner state in force reads them (doctor, `lock list`, Leeway Verified). */
export function policyLocksView({ now = Date.now(), file = ownerStateFile } = {}) {
  const ev = evaluateOwnerState({ now, file });
  return ev.locks ?? { locks: [], problems: [] };
}
// what a lock needs from the owner key: in force, confirmed (a lock cannot be undone, and Leeway cannot tell the owner
// from the agent while the key is on probation)
function lockSignerCheck(cur, signer) {
  // the owner key in force (1.15: the one before an identity loosening recorded without its wait)
  const own = cur.identityHeld?.owner ?? cur.recorded.accepted?.owner ?? null;
  if (!own || own.mode !== 'key') throw new Error('a policy lock is signed with the owner key, and no owner key is anchored (a Telegram owner chat cannot sign one: anyone who reads the bot token could force a lock on you)');
  const pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
  if (pub !== own.key) throw new Error(`this key (${fp(pub)}) is not the anchored owner key (${fp(own.key)}): use --key-file with the anchored key's file`);
  let tr = null;
  try { tr = ownerTrust({ records: cur.records }); } catch (e) { throw new Error(`the owner trust cannot be read (${e.message})`); }
  if (tr?.probation) throw new Error(`the owner key is on probation (unconfirmed): it cannot create or extend a lock, which nobody can undo. ${PROBATION_HOW}`);
}
/**
 * A new policy lock (`leeway-mcp lock add`): `wanted` ([{name, value}]) against the state in force as the anchored
 * settings are run (held changes, delay floors and the locks already in force applied), until `until` (--until text),
 * signed with the owner key and written to the ledger. Returns {lock, rules, until, seq}.
 */
export function addPolicyLock(wanted, { signer, until, now = Date.now(), file = ownerStateFile } = {}) {
  return withLock(() => {
    const cur0 = evaluateUnlocked({ file, now });
    lockSignerCheck(cur0, signer);
    const inForce = evaluateUnlocked({ file, now, configuredAs: cur0.recorded.accepted }).effective;
    const rules = rulesFor(wanted, inForce);
    const u = parseUntil(until, now);
    const body = signLock({ lock: `pl_${crypto.randomBytes(8).toString('hex')}`, op: 'add', rules, until: u, at: new Date(now).toISOString() }, signer);
    const e = recordEvent('owner_policy_lock', { policyLock: body, reason: `lock until ${u.slice(0, 16)}: ${rulesText(rules)}`.slice(0, 160) }, now);
    if (!e) throw new Error(`the lock could not be written to the ledger (${ledgerLog}): nothing is locked`);
    return { lock: body.lock, rules, until: u, seq: e.seq, inForce };
  });
}
/** Moves lock `id`'s date later (`leeway-mcp lock extend`), with its own rules. Returns {lock, rules, until, was, seq}. */
export function extendPolicyLock(id, { signer, until, now = Date.now(), file = ownerStateFile } = {}) {
  return withLock(() => {
    const cur = evaluateUnlocked({ file, now });
    lockSignerCheck(cur, signer);
    const l = (cur.locks?.locks ?? []).find((x) => x.id === String(id ?? '').trim().toLowerCase());
    if (!LOCK_ID_RE.test(String(id ?? '').trim().toLowerCase()) || !l) throw new Error(`no policy lock ${String(id ?? '').slice(0, 30)} (\`leeway-mcp lock list\` lists them)`);
    const u = parseUntil(until, now);
    if (Date.parse(u) <= Date.parse(l.until)) throw new Error(`--until must be later than the lock's date now (${whenText(Date.parse(l.until))}): a lock only moves later`);
    const body = signLock({ lock: l.id, op: 'extend', rules: l.rules, until: u, at: new Date(now).toISOString() }, signer);
    const e = recordEvent('owner_policy_lock', { policyLock: body, reason: `lock ${l.id} extended to ${u.slice(0, 16)}` }, now);
    if (!e) throw new Error(`the extension could not be written to the ledger (${ledgerLog}): the lock keeps its date`);
    return { lock: l.id, rules: l.rules, until: u, was: l.until, seq: e.seq };
  });
}

/* ---------------- delayed loosening (1.15, docs/LOOSEN_DELAY.md) ---------------- */

/** The loosening items of `a` -> `b` in the limits and execution only. */
export const looserLimits = (a, b) => looser({ ...a, owner: b.owner, telegram: b.telegram ?? null }, b);
/**
 * The owner-identity loosening items of `a` -> `b` (1.15): an owner key that appears, changes or is removed, the opt-out,
 * a Telegram owner chat added, changed or removed. With a loosen delay they wait too (identityWait): the first
 * confirmation starts the wait, a confirmation after it applies the change.
 */
export const identityItems = (a, b) => { const lim = new Set(looserLimits(a, b)); return looser(a, b).filter((i) => !lim.has(i)); };
/**
 * The payload the owner identity signs to start the wait of held identity change `h` (1.15): the owner key's signature,
 * or the Telegram owner chat's attestation where Telegram may confirm the change. A wait counts only with it.
 */
// `after`: the ledger seq of the last cancel of this change's wait before the wait starts (0: none). It binds the proof to
// one wait: after a cancel, a copy of the proof that started the cancelled wait verifies for nothing (review 2, R2-H1)
export const identityWaitPayload = (h, after = 0) => ({ t: 'leeway-identity-wait', v: 2, change: h.change, nonce: h.nonce, from: h.from, to: h.to, after: Number.isSafeInteger(after) && after > 0 ? after : 0 });
// the seq of the last cancel of nonce `nonce`'s wait before ledger entry `seq` (Infinity: any), 0 when none
// (review 3, R3-M2: no argument spread over ledger data, which a flood of cancels overflows. The cancels of a nonce are
// kept in ledger order, so by seq: a binary search, with a loop for a list that is not in order)
export function lastCancelSeq(L, nonce, seq = Infinity) {
  const a = L?.cancels?.get(nonce) ?? [];
  const sq = (c) => (Number.isSafeInteger(c?.seq) ? c.seq : -1);
  let sorted = true;
  for (let i = 1; i < a.length && sorted; i++) if (sq(a[i]) < sq(a[i - 1])) sorted = false;
  if (!sorted) { let m = 0; for (const c of a) { const x = sq(c); if (x > m && x < seq) m = x; } return m; }
  let lo = 0, hi = a.length; // the first index whose seq is >= seq
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (sq(a[mid]) < seq) lo = mid + 1; else hi = mid; }
  for (let i = lo - 1; i >= 0; i--) { const x = sq(a[i]); if (x > 0) return x; }
  return 0;
}
// whether wait entry `w` ({via, sig}) of held change `h` was started by owner identity `auth` ({owner, telegram}): one
// that may confirm it (a removal of the owner key: the owner key only, as decideChange)
// (checked once per process for each wait entry of each held change and identity: a flood of made-up proofs costs one
// check each. Review 3, R3-L3: kept per change and identity, for every wait entry the ledger holds, so a flood larger than
// a capped memo is not checked again at every evaluation; at most WAIT_MEMO_CTX of those, least recently used out first)
const waitProofMemo = new Map(), WAIT_MEMO_CTX = 64;
function waitProofOk(auth, h, w, after = 0, tgNow = telegramIdentity()) {
  if (!auth?.owner || !w || typeof w.sig !== 'string' || (w.via !== 'owner' && w.via !== 'telegram')) return false;
  if (w.via === 'telegram' && keyDowngrade(auth, h?.state)) return false;
  const payload = identityWaitPayload(h, after);
  const ctx = `${canonical({ ...payload, after: 0 })}:${canonical({ owner: auth.owner, telegram: auth.telegram ?? null })}:${canonical(tgNow ?? null)}`;
  let m = waitProofMemo.get(ctx);
  if (m) { waitProofMemo.delete(ctx); waitProofMemo.set(ctx, m); }
  else { m = new Map(); waitProofMemo.set(ctx, m); if (waitProofMemo.size > WAIT_MEMO_CTX) waitProofMemo.delete(waitProofMemo.keys().next().value); }
  const k = `${w.via}:${payload.after}:${w.sig}`;
  if (m.has(k)) return m.get(k);
  const ok = proofOk({ owner: auth.owner, telegram: auth.telegram ?? null }, payload, { via: w.via, sig: w.sig }, tgNow);
  m.set(k, ok);
  return ok;
}
/**
 * The ledger clock (ms) at which the wait of held identity change `h` ({change, nonce, from, to, state}: the held record
 * or its confirmation) started: the first `owner_loosen_queued` entry with `identity` for it whose proof verifies under
 * `auth` (the owner identity that decides it: identityWaitPayload), after its last `owner_loosen_cancelled` entry, both
 * up to `at`. null when none. An entry without a valid proof (anything can append one) never counts.
 */
export function identityWait(L, h, auth, at = Infinity) {
  const nonce = h?.nonce;
  let cut = 0;
  for (const c of L?.cancels?.get(nonce) ?? []) { const t = typeof c === 'object' ? c?.at : c; if (Number.isFinite(t) && t <= at && t > cut) cut = t; }
  // oldest first; the first whose proof verifies for the wait it claims to be (the last cancel before it) is the wait.
  // A wait entry without a proof of the exact shape is not read (noteOwnerSafety keeps none)
  const w = (L?.waits?.get(nonce) ?? []).filter((x) => x && typeof x === 'object' && x.at > cut && x.at <= at).sort((a, b) => a.at - b.at || a.seq - b.seq);
  for (const x of w) if (waitProofOk(auth, h, x, lastCancelSeq(L, nonce, x.seq))) return x.at;
  return null;
}
// whether confirmed record `r` (delay `delay` seconds, decided by owner identity `auth`) ran its identity wait: a wait
// `auth` started before the ledger's owner_change_confirmed entry for its change, at least the delay before it, with no
// cancel between. A record written without that (another tool, an older version, a copied file, a script) is not in
// force for its owner identity
function identityWaited(L, r, delay, auth) {
  const conf = L?.confirmed?.get(r.change) ?? 0;
  const q = conf && auth ? identityWait(L, r, auth, conf) : null;
  return q != null && conf >= q + delay * 1000 ? q : null;
}
const identityOf = (s) => ({ owner: s.owner, telegram: s.telegram ?? null });
const sameIdentity = (a, b) => canonical(identityOf(a)) === canonical(identityOf(b));
// `s` with the limits and execution of `a` where those are stricter (s itself when it is not looser than `a`)
const meetLimits = (a, s) => (looserLimits(a, s).length ? withFloor(s, a) : s);
/**
 * The owner state as the owner identity in force reads it (1.15, docs/LOOSEN_DELAY.md). The fold verifies each record
 * against the identity it records; this walk reads the same history with the identity that may decide it:
 *   - an owner identity loosening confirmed without its wait (identityWaited) leaves the identity before it in force,
 *     and its limits and execution count only where they are stricter;
 *   - while that holds, a record the identity in force did not decide (a confirmation verified against another owner key
 *     or chat, an `unprotected` record while the identity in force is not the opt-out, any record taken without a proof)
 *     loosens nothing past the state in force; its stricter parts apply, and its owner identity only where it is not
 *     looser than the one in force (a start with the owner settings in force takes the owner back);
 *   - limits recorded that way stay floored until a record brings them back to the state in force, whatever cancel
 *     entries the ledger holds.
 * Returns {T (the state in force), last (the state the fold accepted), held ({change, items} of the identity change not
 * in force, or null), auth (Map: confirmed record -> the owner identity that decided it)}.
 */
function trustWalk(records, L, tgNow = telegramIdentity()) {
  let T = null, prev = null, held = null;
  const auth = new Map();
  fold(records, { tgNow, onTake: (r, s) => {
    if (!T) { T = s; prev = s; return; }
    const idT = identityOf(T), via = r.proof && typeof r.proof === 'object' ? r.proof.via : null;
    // limits recorded that the identity in force did not decide
    const floor = looserLimits(T, prev).length > 0;
    const decided = r.kind === 'confirmed' && (sameIdentity(T, prev)
      || (via === 'owner' && prev.owner.mode === 'key' && T.owner.mode === 'key' && prev.owner.key === T.owner.key)
      || (via === 'telegram' && prev.telegram != null && prev.telegram === T.telegram && canonical(prev.owner) === canonical(T.owner)));
    if (decided) {
      auth.set(r, idT);
      const delay = delayOf(T.limits);
      const idi = delay > 0 ? identityItems(T, s) : [];
      if (idi.length && identityWaited(L, r, delay, idT) == null) { T = { ...meetLimits(T, s), ...idT }; held = { change: r.change, items: idi }; }
      else T = floor ? meetLimits(T, s) : s;
    } else if (!floor && sameIdentity(T, prev)) T = s; // in step with the fold: it took the record against this identity
    else if (r.kind === 'unprotected' && T.owner.mode === 'opt-out') { const m = floor ? meetLimits(T, s) : s; T = identityItems(T, s).length ? { ...m, ...idT } : m; }
    else if (r.kind === 'adopted' && T.owner.mode === 'strict' && T.telegram == null) T = floor ? meetLimits(T, s) : s;
    else {
      const m = meetLimits(T, s);
      T = identityItems(T, s).length ? { ...m, ...idT } : m;
    }
    if (sameIdentity(T, s)) held = null;
    prev = s;
  } });
  return { T, last: prev, held, auth };
}
/**
 * The owner identity and limits in force when they are not the ones the owner state records (1.15, trustWalk): {owner,
 * telegram, change, items, identity (the owner identity differs), floor ({limits, execution} of the state in force, or
 * null), floorItems}, or null. An identity change without a delay in force, or one that only tightens, is taken as recorded.
 */
export function identityInForce(records, { ledger = null } = {}) {
  let L = ledger;
  if (!L) { try { L = ledgerOwnerSafety(); } catch { L = null; } }
  const { T, last, held } = trustWalk(records, L);
  if (!T || !last) return null;
  const identity = !sameIdentity(T, last);
  const floorItems = looserLimits(T, last);
  if (!identity && !floorItems.length) return null;
  return { owner: T.owner, telegram: T.telegram ?? null, change: held?.change ?? null, items: held?.items ?? [], identity, floor: floorItems.length ? { limits: T.limits ?? {}, execution: T.execution ?? { enabled: false, chains: [] } } : null, floorItems };
}
/** `s` with the limits and execution of `floor` in force too (the stricter of each part); the owner and Telegram of `s`. */
export function withFloor(s, floor) {
  const t = stricterOf({ ...s, limits: floor.limits ?? {}, execution: floor.execution ?? { enabled: false, chains: [] } }, s);
  return { ...s, limits: t.limits, execution: t.execution };
}
/**
 * The confirmed loosenings of an owner state history that waited (or wait) a loosen delay, oldest first: [{id (the held
 * record's nonce), change, at, delay (seconds: the delay of the state accepted before it), items, floor ({limits,
 * execution} of that state), queuedAt, eta (ms, or null), status, by, via}]. `status`: 'pending' (before its ETA: the floor
 * is in force), 'undated' (no ledger entry dates it: the floor stays in force until it is cancelled), 'cancelled' (a
 * cancel record took the state back to at least the floor) or 'in-force' (its ETA passed).
 * `queuedAt` is the latest of the record's `at` and the ledger clock at the latest `owner_loosen_queued` entry for it and
 * the latest `owner_change_confirmed` entry for its change (an older version writes only the latter); with no such ledger
 * entry it is null. An ETA is never earlier than the ETA of an earlier loosening still waiting (its floor holds the
 * later one back anyway).
 */
export function pendingLoosenings(records, { now = Date.now(), ledger = null } = {}) {
  let L = ledger;
  if (!L) { try { L = ledgerOwnerSafety(); } catch { L = null; } }
  const out = [];
  let prev = null;
  const notLooser = (s, floor) => !looserLimits({ ...s, limits: floor.limits ?? {}, execution: floor.execution ?? { enabled: false, chains: [] } }, s).length;
  // the owner identity that decided each confirmation (trustWalk): an identity wait counts only when it started it
  const { auth } = trustWalk(records, L);
  fold(records, { onTake: (r, s) => {
    if (r.kind === 'confirmed' && prev) {
      const delay = delayOf(prev.limits);
      const lim = delay > 0 ? looserLimits(prev, s) : [];
      const idi = delay > 0 ? identityItems(prev, s) : [];
      const items = [...idi, ...lim];
      if (items.length) {
        const t = Date.parse(r.at);
        const q = Math.max(L?.queued?.get(r.nonce) ?? 0, L?.confirmed?.get(r.change) ?? 0);
        // an identity loosening (1.15) waited before it was recorded: its wait dates it (identityWaited); without one, undated
        const w = idi.length && auth.has(r) ? identityWaited(L, r, delay, auth.get(r)) : null;
        const queuedAt = idi.length ? w : q > 0 ? Math.max(Number.isFinite(t) ? t : 0, q) : null;
        out.push({ id: r.nonce, change: r.change, at: r.at, delay, items, ...(idi.length && { identity: idi }), floor: { limits: prev.limits ?? {}, execution: prev.execution ?? { enabled: false, chains: [] } }, queuedAt, by: typeof r.by === 'string' ? r.by : null, via: r.via ?? null, cancelled: null });
      }
    }
    // a cancel: a tightened record naming the loosening, to a state at least as strict as its floor (a record that names it
    // but tightens less cancels nothing)
    if (r.kind === 'tightened' && typeof r.cancels === 'string') { const p = out.find((x) => x.id === r.cancels && !x.cancelled); if (p && notLooser(s, p.floor)) p.cancelled = { at: r.at, by: typeof r.by === 'string' ? r.by : null }; }
    prev = s;
  } });
  // `after`: an earlier undated loosening still waits, so this one waits for it too (its floor holds this one back)
  let last = 0, blocker = null;
  for (const p of out) {
    p.eta = p.queuedAt == null ? null : Math.max(p.queuedAt + p.delay * 1000, last);
    p.status = p.cancelled ? 'cancelled' : p.eta == null ? 'undated' : p.eta > now ? 'pending' : 'in-force';
    if (blocker && p.status === 'in-force') p.status = 'pending';
    if (blocker && p.status !== 'cancelled') p.after = blocker;
    if (p.status === 'pending' && p.eta > last) last = p.eta;
    if (p.status === 'undated' && !blocker) blocker = p.change;
    p.applied = L?.applied?.has(p.id) === true;
  }
  return out;
}
// a server's re-scheduling at the nearest ETA (index.js): told when this process queues or cancels a loosening
let looseningListener = null;
export function setLooseningListener(fn) { looseningListener = typeof fn === 'function' ? fn : null; }
function looseningChanged() { try { looseningListener?.(); } catch { /* rescheduled at the next ETA or start */ } }
/** Telegram callback tag binding a Cancel button to one queued loosening (its change and the held record's nonce). */
export const looseningTag = (p) => sha(`loosen:${p.change}:${p.id}`).slice(0, 12);
/** The loosenings waiting now (pending or undated) of an evaluation. */
export const waitingLoosenings = (ev) => (ev?.delayed ?? []).filter((p) => p.status === 'pending' || p.status === 'undated');
/** One line for a waiting loosening (doctor, `owner-key changes`, the start log). */
export const pendingLine = (p) => `owner change ${p.change} confirmed${p.by ? ` by ${p.by}` : ''} and QUEUED (loosen delay ${formatDelay(p.delay)}): ${p.items.join('; ')}. ${p.status === 'undated' ? (p.identity ? 'It was recorded without the wait the loosen delay asks for an owner identity change (no confirmation after a wait in the ledger), so the owner key and Telegram owner chat before it stay in force, and its limits are not in force until it is cancelled and confirmed again' : 'No ledger entry dates the confirmation, so it is not in force until it is cancelled and confirmed again') : p.after ? `In force no earlier than ${whenText(p.eta)}, and not while the undated change ${p.after} waits` : `In force at ${whenText(p.eta)} unless cancelled`}; to cancel it: \`${THIS_CLI} owner-state cancel ${p.change}\` (or the Cancel button in the Telegram owner chat)`;
/** The held owner identity changes whose wait runs (1.15): [{change, id, items, delay, eta, startedAt}]. */
export const identityWaits = (ev) => (ev?.recordedHeld ?? []).filter((h) => h.identityWait).map((h) => ({ change: h.change, id: h.nonce, items: h.identityWait.items, delay: h.identityWait.delay, eta: h.identityWait.eta, startedAt: h.identityWait.startedAt, identity: h.identityWait.items }));
/** One line for a held identity change whose wait runs (doctor, `owner-key changes`, the start log). */
export const identityWaitLine = (w) => `owner change ${w.change} WAITING (loosen delay ${formatDelay(w.delay)}): ${w.items.join('; ')}. ${w.eta > Date.now() ? `It can be confirmed from ${whenText(w.eta)}` : 'The wait is over: it can be confirmed now'} (\`${THIS_CLI} owner-key confirm ${w.change}\` again); until then the owner key and Telegram owner chat in force stay. To cancel the wait: \`${THIS_CLI} owner-state cancel ${w.change}\` (or the Cancel button in the Telegram owner chat)`;
/**
 * Cancels a queued loosening (`owner-state cancel <id>`, the Telegram Cancel button): a tightened record (`cancels`: its
 * id) to the stricter of its floor and the accepted state (limits and execution only; owner and Telegram as accepted), so
 * every version takes it, then `owner_loosen_cancelled` in the ledger. Needs no proof: it only tightens. The client
 * config still has the looser settings, so the next start holds them again as a new change.
 */
export function cancelLoosening(id, { by = 'cli', now = Date.now(), file = ownerStateFile } = {}) {
  return withLock(() => {
    const cur = evaluateUnlocked({ file, now });
    const want = String(id ?? '').trim();
    const all = cur.delayed ?? [];
    const p = all.filter((x) => x.change === want.toUpperCase() || x.id === want.toLowerCase()).at(-1);
    // a held owner identity change whose wait runs (1.15): the cancel is a ledger entry; the change stays held
    const w = p ? null : identityWaits(cur).find((x) => x.change === want.toUpperCase() || x.id === want.toLowerCase());
    if (w) {
      if (!recordEvent('owner_loosen_cancelled', { target: w.id, by, identity: true, reason: `${w.change}: ${w.items.join('; ')}`.slice(0, 160) }, now)) throw new Error(`not cancelled: the ledger cannot be written (${ledgerLog})`);
      looseningChanged();
      return { change: w.change, items: w.items, item: w, waitCancelled: true };
    }
    if (!p) throw new Error(all.some((x) => x.status === 'pending' || x.status === 'undated') ? `no queued loosening ${want}: queued now ${waitingLoosenings(cur).map((x) => x.change).join(', ')}` : `no loosening is queued (${want})`);
    if (p.status === 'cancelled') return { change: p.change, already: true, item: p };
    if (p.status === 'in-force') throw new Error(`owner change ${p.change} is already in force (since ${whenText(p.eta)}): to undo it, set the old values back in the MCP client config and restart (a tightening applies at once)`);
    const acc = cur.recorded.accepted;
    if (!acc) throw new Error('no owner state is anchored');
    const s = withFloor(acc, p.floor);
    const r = { v: 1, at: new Date(now).toISOString(), kind: 'tightened', from: cur.recorded.acceptedHash, to: stateHash(s), state: s, knows: KNOWS, cancels: p.id, by: String(by).slice(0, 64) };
    if (!validRecord(s)) throw new Error('not cancelled: the state it would record is not one Leeway writes');
    appendRecord(r, file);
    const recs = [...cur.records.filter((x) => !x.computedHere), r];
    const f = fold(recs);
    if (f.head === cur.head) throw new Error('not cancelled: the owner state did not take the cancel record');
    recordEvent('owner_loosen_cancelled', { target: p.id, by, reason: `${p.change}: ${p.items.join('; ')}`.slice(0, 160) });
    recordHead('owner_state_changed', f.head, `cancelled the queued loosening ${p.change}`);
    if (HWM_ON) writeOwnerCopy(ledgerLog, recs);
    looseningChanged();
    // an owner identity change recorded without its wait (identityInForce): the cancel records a tightening, and the
    // identity before it stays in force with its floor (a cancel never lifts that floor)
    const stillHeld = Boolean(p.identity && cur.identityHeld && cur.identityHeld.change === p.change);
    return { change: p.change, items: p.items, item: p, ...(stillHeld && { stillHeld: true }) };
  });
}
/**
 * The loosenings of `ev` whose ETA passed and that no server recorded as applied yet: each gets one
 * `owner_loosen_applied` ledger entry (a server at start and at the ETA). Returns them.
 */
export function noteLooseningsApplied(ev) {
  const out = [];
  for (const p of ev?.delayed ?? []) {
    if (p.status !== 'in-force' || p.applied) continue;
    if (recordEvent('owner_loosen_applied', { target: p.id, reason: `${p.change}: ${p.items.join('; ')}`.slice(0, 160) })) { p.applied = true; out.push(p); }
  }
  return out;
}
/** The nearest ETA (ms) of a loosening still waiting in `ev`, or null. */
// (a loop, not an argument spread: review 3, R3-M2)
export const nextLooseningEta = (ev, now = Date.now()) => { let m = null; for (const p of waitingLoosenings(ev)) if (Number.isFinite(p.eta) && p.eta > now && (m == null || p.eta < m)) m = p.eta; return m; };

/** Telegram callback tag binding a button to one held record (its target state and nonce). */
export const changeTag = (h) => sha(`${h.change}:${h.to}:${h.nonce}`).slice(0, 12);

/**
 * The owner's way to start over (`leeway-mcp owner-state reset`, a terminal and a typed confirmation): records
 * `owner_state_reset` in the ledger first, then moves the owner state file aside and clears the copies outside the state
 * folder (the owner state and the ledger head they hold, which is set to the ledger as it is now). The next server start
 * anchors the settings it starts with, with a WARNING on a used ledger. Not a boundary: anything running as this OS user
 * can do the same; it is loud (ledger entry, owner alerts, the WARNING at the next start).
 */
export function resetOwnerState({ by = 'cli', now = Date.now(), file = ownerStateFile } = {}) {
  return withLock(() => {
    const { entry: e, rewound } = recordOwnerReset({ by, now });
    let moved = null;
    try { moved = `${file}.reset-${now}`; fs.renameSync(file, moved); } catch (err) { if (err.code !== 'ENOENT') throw err; moved = null; }
    const cleared = HWM_ON ? resetAnchorCopies(ledgerLog, { seq: e.seq, hash: e.hash, at: e.at }) : [];
    return { entry: e, moved, cleared, rewound };
  });
}

/**
 * The owner accepts the owner-state reset the ledger records last (`leeway-mcp owner-state accept-reset`, a terminal, a typed
 * confirmation and the owner passphrase when an owner key is anchored): the copies outside the state folder record it, so
 * the start stops warning, and the ledger records `owner_state_reset_accepted`. Not a boundary either (anything running as
 * this OS user can rewrite the copies); doctor keeps a row for every reset.
 */
export function acceptOwnerReset({ by = 'cli', signer = null } = {}) {
  return withLock(() => {
    if (!CORROBORATE) throw new Error('with LEEWAY_LEDGER or LEEWAY_LEDGER_LOG set there are no copies outside the state folder: nothing to accept');
    const L = ledgerOwnerHeads();
    if (!L.resetSeq) throw new Error('the ledger records no owner-state reset: nothing to accept');
    // the owner signature, checked here and not only in the CLI (hands-on review 1.9.0, P1-3): with an owner key anchored,
    // its private key must sign. Accepting stops the start warning: a key anchored after a reset stays unconfirmed and on
    // probation whoever accepts the reset (ownertrust.js). The ledger entry carries the signature over the reset
    // (acceptPayload, review 3, R3-M1): the policy locks of the owner states up to it whose keys cannot be checked, and
    // that another key signed, then stop counting (policyLocksOf). A reset accepted already without that signature, by
    // this key, can be accepted again
    const acc = evaluateUnlocked().recorded.accepted;
    const keyed = acc?.owner?.mode === 'key';
    const signedBefore = keyed && (L.accepts ?? []).some((a) => a.resetSeq === L.resetSeq && a.key === acc.owner.key && acceptOk(a));
    if (readAnchors(ledgerLog).resetSeen >= L.resetSeq && (!keyed || signedBefore)) throw new Error(`the owner-state reset at ledger entry ${L.resetSeq} was accepted already`);
    let acceptProof = null;
    if (keyed) {
      if (!signer || typeof signer !== 'object') throw new Error('accepting the reset needs the anchored owner key (its passphrase): run `leeway-mcp owner-state accept-reset` in your own terminal');
      let pub = null;
      try { pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64'); } catch { pub = null; }
      if (pub !== acc.owner.key) throw new Error(`this key (${pub ? fp(pub) : 'not a key'}) is not the anchored owner key (${fp(acc.owner.key)})`);
      const msg = Buffer.from(`leeway-accept-reset:${L.resetSeq}:${crypto.randomBytes(16).toString('hex')}`);
      if (!crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.from(acc.owner.key, 'base64'), format: 'der', type: 'spki' }), crypto.sign(null, msg, signer))) throw new Error('the owner key signature does not verify');
      acceptProof = { key: acc.owner.key, sig: crypto.sign(null, Buffer.from(canonical(acceptPayload(L.resetSeq))), signer).toString('base64') };
    }
    const copies = acceptResetCopies(ledgerLog, L.resetSeq);
    if (!copies.length) throw new Error(`the copies outside the state folder (${anchorFiles(ledgerLog).join(', ')}) cannot be written`);
    recordEvent('owner_state_reset_accepted', { target: `entry-${L.resetSeq}`, by, reason: `owner-state reset at ledger entry ${L.resetSeq} accepted`, ...(acceptProof && { acceptProof }) });
    return { seq: L.resetSeq, at: L.resetAt, copies };
  });
}

// The owner key file, watched while a server runs: one created, replaced or removed meanwhile is recorded in the ledger and
// reported at once (the key itself takes effect, or is held, at the next start). Since 1.5.3 each check also hashes the
// file's content (a key file is a few hundred bytes): a file rewritten with its modification time reset (utimes) is seen
// too (hands-on re-review 1.5.2, remaining gap). A file over 64 KiB is not a key file: its size, modification time and file id are compared.
let watchSig = null;
const KEY_HASH_MAX = 64 * 1024;
const keySig = (f) => {
  try {
    const st = fs.statSync(f);
    let h = 'big';
    if (st.size <= KEY_HASH_MAX) { try { h = sha(fs.readFileSync(f)); } catch { h = 'unreadable'; } }
    return `${st.size}:${st.mtimeMs}:${st.ino}:${h}`;
  } catch { return 'none'; }
};
/** Starts watching `file` every `ms`; `alert(text)` is called on a change. Returns a stop function. */
export function watchOwnerKeyFile(file, alert, ms = 30_000) {
  watchSig = keySig(file);
  const t = setInterval(() => {
    const s = keySig(file);
    if (s === watchSig) return;
    const what = watchSig === 'none' ? 'created' : s === 'none' ? 'removed' : 'replaced';
    watchSig = s;
    recordEvent('owner_key_file_changed', { reason: `owner key file ${what} while the server ran: ${file}`.slice(0, 160) });
    try { alert(`the owner key file ${file} was ${what} while Leeway was running. If you did not do this, something running as your OS user (the agent?) did: an owner key that differs from the anchored one is held at the next start until the anchored key or the Telegram owner chat confirms it`); } catch { /* best effort */ }
  }, ms);
  t.unref?.();
  return () => clearInterval(t);
}
