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
import { policy, recordEvent, stateFiles, HWM_ON, withLock, recordOwnerReset, microDailyDefault, ANCHORED_RANGES, inAnchoredRange, setOwnerKnownFilter } from './policy.js';
import { execution } from './wallet.js';
import { CHAINS } from './data.js';
import { readAnchors, writeOwnerCopy, anchorFiles, anchorDirs, resetAnchorCopies, acceptResetCopies } from './anchorstore.js';
import {
  configuredOwnerKeyB64, unkeyedOptOutConfiguredNow, parseOwnerPublicKey, setTrustedOwner, setOwnerChain, ownerKeyFingerprint, UNKEYED_ENV, UNKEYED_VALUE,
} from './owner.js';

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
// 1.6.0's setting where a HIGHER value is stricter: the reservation TTL (a 1.6.0 setting, default 900 s; a
// state holds it only when it differs from the default). This version neither applies nor shows it, and never writes it:
// it reads it in a record only to take exactly the records 1.6.0 takes, so both stay on the same owner state head on one
// state folder (review r3, R3-1). A record 1.6.0 writes names the fields it leaves out at their default in `knows`
// (there a missing TTL is the default); a record without `knows` (1.5.x) cannot have changed it (readState). The same
// code as 1.6.0's HIGHER, KNOWS, keepUnknown and readState; only 1.6.0 compares it in `looser` (higherLooser here)
const RESERVATION_TTL_DEFAULT_SECONDS = 900; // 1.6.0 policy.js
// (its setting is not named here: this version does not read it, and config.env would refuse it as an unknown key)
export const HIGHER = { reservationTtlSeconds: { name: "1.6.0's reservation TTL", def: RESERVATION_TTL_DEFAULT_SECONDS } };
const higherOf = (l, k) => { const v = l?.[k]; return typeof v === 'number' && Number.isFinite(v) ? v : HIGHER[k].def; };
export const KNOWS = Object.keys(HIGHER).map((k) => `limits.${k}`);
const knownOf = (r) => (Array.isArray(r?.knows) ? r.knows.filter((x) => KNOWS.includes(x)) : []);
// how `b` lowers a HIGHER setting of `a` (what 1.6.0's `looser` says of it), as sentences
const higherLooser = (a, b) => Object.entries(HIGHER).filter(([k]) => higherOf(b?.limits, k) < higherOf(a?.limits, k)).map(([k, { name }]) => `${name} ${higherOf(a?.limits, k)} -> ${higherOf(b?.limits, k)}`);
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
  const key = configuredOwnerKeyB64();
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
  configured = {
    v: 1,
    owner: key ? { mode: 'key', key } : { mode: unkeyedOptOutConfiguredNow() ? 'opt-out' : 'strict', key: null },
    telegram: telegramIdentity(),
    limits: lim,
    execution: { enabled: Boolean(execution.enabled), chains: [...new Set(execution.chains)].sort() },
  };
  return configured;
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
export function knownGained(a, b) {
  const la = a?.limits ?? {}, lb = b?.limits ?? {}, out = [];
  const list = (v) => (Array.isArray(v) ? v : []);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const newBudgets = Object.keys(obj(lb.counterpartyLimits)).filter((n) => !Object.hasOwn(obj(la.counterpartyLimits), n));
  if (newBudgets.length) out.push(`LEEWAY_COUNTERPARTY_LIMITS gained ${newBudgets.slice(0, 3).join(', ')}${newBudgets.length > 3 ? ` (+${newBudgets.length - 3})` : ''} (a budgeted counterparty counts as known to the owner: no new-recipient or look-alike check for it)`);
  const al = list(la.allowlist), bl = list(lb.allowlist);
  if (!al.length && bl.length) out.push(`LEEWAY_ALLOWLIST set (it was empty) to ${bl.slice(0, 3).join(', ')}${bl.length > 3 ? ` (+${bl.length - 3})` : ''} (the allowlist applies now; its entries count as known to the owner, with no new-recipient or look-alike check, only once confirmed)`);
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
  lim.requireApproval = Boolean(la.requireApproval || lb.requireApproval);
  const cp = { ...(lb.counterpartyLimits ?? {}) };
  for (const [n, v] of Object.entries(la.counterpartyLimits ?? {})) cp[n] = cp[n] == null ? v : Math.min(cp[n], v);
  lim.counterpartyLimits = Object.fromEntries(Object.entries(cp).sort());
  lim.denylist = [...new Set([...(la.denylist ?? []), ...(lb.denylist ?? [])])].sort();
  const al = la.allowlist ?? [], bl = lb.allowlist ?? [];
  lim.allowlist = !al.length ? bl : !bl.length ? al : (() => { const both = al.filter((x) => bl.includes(x)); return both.length ? both : [NO_COUNTERPARTY]; })();
  lim.newRecipient = NEW_RECIPIENT_ORDER[Math.min(NEW_RECIPIENT_ORDER.indexOf(la.newRecipient ?? 'off'), NEW_RECIPIENT_ORDER.indexOf(lb.newRecipient ?? 'off'))] ?? 'deny';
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
 * is never accepted, whatever its kind (review r2, F2: 1.5.2 compared a limit like "x" as never looser, took the record
 * without proof and then put NaN in force, which passes every check). The same rule as 1.6.0, so both versions accept the
 * same records and agree on the owner state head. A setting the state lacks is not checked here (inheritMissing).
 */
export function invalidSetting(s) {
  const l = s?.limits;
  if (!l || typeof l !== 'object' || Array.isArray(l)) return 'limits';
  for (const k of Object.keys(ANCHORED_RANGES)) if (k in l && !inAnchoredRange(k, l[k])) return `limits.${k}`;
  for (const k of ['requireApproval', 'microDailyDefault']) if (k in l && typeof l[k] !== 'boolean') return `limits.${k}`;
  for (const k of ['allowlist', 'denylist']) if (k in l && !(Array.isArray(l[k]) && l[k].every((x) => typeof x === 'string'))) return `limits.${k}`;
  if ('newRecipient' in l && !NEW_RECIPIENT_ORDER.includes(l.newRecipient)) return 'limits.newRecipient';
  if ('counterpartyLimits' in l) {
    const c = l.counterpartyLimits;
    // null (JSON's spelling of a number too large to be one: 1.5.2 read a budget of hundreds of digits as Infinity and
    // recorded it so) is accepted and applied as $0, the strictest (applyOwnerState), as 1.6.0 does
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
// why a record's state is not valid, for the list of ignored records
const invalidWhy = (s) => (validShape(s) && invalidSetting(s) ? `a setting out of range or of the wrong type (${invalidSetting(s)})` : null);
/**
 * What an owner signs (or the Telegram owner chat attests) to confirm or reject a held change. Bound to the one `held`
 * record it answers: its random nonce and the chain head (`base`) the change was held at, so a confirmation is used once
 * and never again after the owner state moved on (a replayed confirmation is ignored: hands-on review 1.5.2, P2-c).
 */
export const changePayload = (r, decision = 'confirm') => ({ t: 'leeway-owner-change', v: 2, decision, change: r.change, from: r.from, to: r.to, nonce: r.nonce, base: r.base });
/**
 * The settings a decision's writer shows the owner that 1.5.2 does not: the micro daily cap (1.5.3). 1.5.2 has no micro
 * daily cap: its `owner-key changes`, `owner-key confirm` and Telegram message never show a raise of it, yet its v2
 * signature binds the whole target state, so a 1.5.2 confirmation of a change 1.5.3 (or 1.6.0) held could put an unseen
 * micro daily cap raise in force (1.6.0 re-review P2-1). A decision this version writes carries, next to the v2 signature
 * 1.5.2 checks (`proof.sig`), a second one over the same payload plus `shows` (`proof.sigShows`, same key or Telegram
 * attestation). A confirmation without a valid one (1.5.2's CLI or Telegram button) is read with the micro daily cap never
 * looser than the accepted one (keepUnshown). The marker is the signature, not a field: a line edited to claim it proves
 * nothing, and one stripped of it only reads stricter. Later versions write the same `sigShows` over this same list.
 */
export const SHOWS = ['limits.microDailyUsd'];
export const shownPayload = (r, decision = 'confirm') => ({ ...changePayload(r, decision), shows: SHOWS });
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
// a decision record `r` (confirmed or rejected) answering held record `h` is proven, as 1.6.0 checks it: one that names
// `knows` (only 1.6.0 writes one) with 1.6.0's v3 signature over the same `knows` as `h` (proof.sig3); one without with v2
const knowsOf = (r) => [...new Set(knownOf(r))].sort();
function decisionOk(acc, h, r, decision, tgNow) {
  const k = knowsOf(r);
  if (!k.length) return proofOk(acc, changePayload(h, decision), r.proof, tgNow);
  if (canonical(knowsOf(h)) !== canonical(k)) return false;
  return proofOk(acc, { ...changePayload(h, decision), v: 3, knows: k }, r.proof && typeof r.proof === 'object' ? { via: r.proof.via, sig: r.proof.sig3 } : null, tgNow);
}
// decision `r` answering held record `h` was written by a version that shows the owner the micro daily cap (SHOWS)
const shownOk = (acc, h, r, decision, tgNow) => Boolean(r.proof && typeof r.proof === 'object' && typeof r.proof.sigShows === 'string')
  && proofOk(acc, shownPayload(h, decision), { via: r.proof.via, sig: r.proof.sigShows }, tgNow);
/**
 * A confirmation without the SHOWS signature (written by 1.5.2, which cannot show the micro daily cap) is read with the
 * micro daily cap never looser than in `acc`, the state accepted before it: a looser value (the comparison `looser` makes)
 * is replaced by the accepted one. A stricter one stays. The record is still taken, with its own hash (`to`): the chain
 * and its head are what 1.5.2 computes; only the cap in force differs, and a start with the raised cap holds it again,
 * for a confirmation with a version that shows it.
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
// `known`: the fields a 1.6.0 record names in `knows` (HIGHER, the reservation TTL): those are not inherited, a missing
// one is the default, as 1.6.0 reads them.
const NESTED = ['limits', 'execution'];
export function inheritMissing(acc, s, known = []) {
  if (!acc || !s || typeof s !== 'object') return { state: s, fields: [] };
  const out = { ...s }, fields = [];
  for (const k of Object.keys(acc)) if (!(k in s)) { out[k] = acc[k]; fields.push(k); }
  for (const n of NESTED) {
    const a = acc[n], b = s[n];
    if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b) || !(n in s)) continue;
    const miss = Object.keys(a).filter((k) => !(k in b) && !(KNOWS.includes(`${n}.${k}`) && known.includes(`${n}.${k}`)));
    if (miss.length) { out[n] = { ...b, ...Object.fromEntries(miss.map((k) => [k, a[k]])) }; fields.push(...miss.map((k) => `${n}.${k}`)); }
  }
  return { state: fields.length ? out : s, fields };
}
// A record without `knows` never makes a HIGHER setting (1.6.0's reservation TTL) looser than in `acc`: a looser value is
// replaced by the accepted one, as 1.6.0 reads it (1.6.0 keepUnknown). Only that setting is touched.
export function keepUnknown(acc, s) {
  const la = acc?.limits, ls = s?.limits;
  if (!la || typeof la !== 'object' || !ls || typeof ls !== 'object') return { state: s, fields: [] };
  const keep = Object.keys(HIGHER).filter((k) => higherOf(ls, k) < higherOf(la, k));
  if (!keep.length) return { state: s, fields: [] };
  const lim = { ...ls };
  for (const k of keep) { if (k in la) lim[k] = la[k]; else delete lim[k]; }
  return { state: { ...s, limits: lim }, fields: keep.map((k) => `limits.${k}`) };
}
// how the state `s` of record `r` reads after `acc`, as 1.6.0 reads it (1.6.0 readState)
export function readState(acc, s, r) {
  const known = knownOf(r);
  const a = inheritMissing(acc, s, known);
  if (known.length || !acc) return a;
  const b = keepUnknown(acc, a.state);
  return { state: b.state, fields: [...a.fields, ...b.fields] };
}

export function fold(records, { tgNow = telegramIdentity() } = {}) {
  let acc = null, accHash = null, anchor = null, head = null, anchorHead = null;
  const heldByNonce = new Map(), rejected = new Set(), used = new Set(), withdrawn = new Set(), ignored = [], history = [], heads = new Set();
  // `hash`: the hash the record wrote (`to`), which differs from stateHash(s) when fields were inherited (inheritMissing)
  // `key`: the owner key of the state taken (display only: `team sign` says which owner key of this history signed a roster;
  // nothing counts a roster signed with a key that is not the one in force)
  const take = (r, s, how, hash = stateHash(s)) => { acc = s; accHash = hash; head = nextHead(head, r); heads.add(head); history.push({ at: r.at, how, hash: accHash, head, change: r.change ?? null, via: r.via ?? null, key: s?.owner?.mode === 'key' && typeof s.owner.key === 'string' ? s.owner.key : null }); };
  const answers = (r) => { const h = heldByNonce.get(r.nonce); return h && h.change === r.change && h.from === r.from && h.to === r.to && h.base === head && h.from === accHash && !used.has(r.nonce) && !withdrawn.has(r.nonce) ? h : null; };
  for (const r of records) {
    const s = r.state;
    if (r.kind === 'anchor') { if (!acc && validState(s)) { anchor = r; take(r, s, 'anchored'); anchorHead = head; } else if (acc) ignored.push({ r, why: 'a second anchor' }); else if (invalidWhy(s)) ignored.push({ r, why: `an anchor with ${invalidWhy(s)}`, invalid: true }); continue; }
    if (r.kind === 'held' && typeof r.change === 'string' && typeof r.nonce === 'string' && /^[0-9a-f]{16}$/.test(r.nonce)) { if (!heldByNonce.has(r.nonce)) heldByNonce.set(r.nonce, r); continue; }
    // a held change withdrawn (a start with the anchored settings: whoever asked for it has put the settings back). Needs no
    // proof: it only drops a pending loosening, and never moves the state (hands-on re-review P2)
    if (r.kind === 'withdrawn' && typeof r.nonce === 'string' && heldByNonce.has(r.nonce)) { withdrawn.add(r.nonce); continue; }
    if (!acc) { ignored.push({ r, why: 'before the anchor' }); continue; }
    if (r.kind === 'rejected') { const h = answers(r); if (h && decisionOk(acc, h, r, 'reject', tgNow)) rejected.add(r.nonce); else ignored.push({ r, why: 'an unproven or replayed rejection' }); continue; }
    if (!validState(s) || r.from !== accHash || stateHash(s) !== r.to) { ignored.push({ r, why: invalidWhy(s) ?? 'does not follow the anchored state', ...(invalidWhy(s) && { invalid: true }) }); continue; }
    // read and compared as 1.6.0 does, the reservation TTL included (higherLooser), so both take the same records
    const { state: m, fields } = readState(acc, s, r);
    const how = (x) => (fields.length ? `${x} (written by an older version; kept: ${fields.join(', ')})` : x);
    if (r.kind === 'tightened' && !looser(acc, m).length && !higherLooser(acc, m).length) take(r, m, how('tightened'), r.to);
    else if (r.kind === 'adopted' && adoptable(acc, m) && !looser(withOwner(acc, m.owner), m).length && !higherLooser(acc, m).length) take(r, m, how('adopted'), r.to);
    else if (r.kind === 'unprotected' && acc.owner.mode === 'opt-out' && m.owner.mode === 'opt-out') take(r, m, how('unprotected'), r.to);
    else if (r.kind === 'confirmed' && r.change === changeId(r.from, r.to) && answers(r) && decisionOk(acc, answers(r), r, 'confirm', tgNow)) {
      // confirmed with a version that cannot show the micro daily cap (no SHOWS signature): that cap is not loosened by it
      const k = shownOk(acc, answers(r), r, 'confirm', tgNow) ? { state: m, fields: [] } : keepUnshown(acc, m);
      const kept = k.fields.length ? ` (confirmed with an older version that cannot show it; kept: ${k.fields.join(', ')})` : '';
      used.add(r.nonce); take(r, k.state, `${how(`confirmed (${r.proof.via === 'owner' ? 'owner key' : 'Telegram owner chat'})`)}${kept}`, r.to);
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
const ledgerEntries = () => { try { return fs.statSync(ledgerLog).size > 0; } catch { return false; } };

// Corroboration (default ledger path, where the ledger's head is kept outside the state folder): the owner state heads the
// ledger recorded since the last owner reset, in order. The first is the anchor's.
const CORROBORATE = HWM_ON;
const HEAD_RE = /^[0-9a-f]{64}$/;
// The ledger's lines are read in 1 MiB chunks (ledgerscan.js forEachLedgerLine), not the whole file at once
export function ledgerOwnerHeads(file = ledgerLog) {
  let anchor = null, heads = [], resetAt = null, resetSeq = null, resetBy = null;
  forEachLedgerLine(file, '"owner_state_', (line) => {
    let e; try { e = JSON.parse(line); } catch { return; }
    if (e?.kind === 'owner_state_reset') { anchor = null; heads = []; resetAt = e.at ?? null; resetSeq = Number.isSafeInteger(e.seq) ? e.seq : null; resetBy = e.by ?? null; return; }
    if ((e?.kind === 'owner_state_anchored' || e?.kind === 'owner_state_changed') && HEAD_RE.test(String(e.target ?? ''))) {
      if (e.kind === 'owner_state_anchored' && !anchor) anchor = e.target;
      if (anchor) heads.push(e.target);
    }
  });
  return { anchor, heads, resetAt, resetSeq, resetBy };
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
// the older versions that may take a record this one ignores for a setting it never writes (invalidSetting): 1.6.0 applies
// the same rule as this version, so only 1.5.2 does
const OLDER_TAKES = '1.5.2';
const invalidNote = (f) => { const xs = invalidRecords(f); return xs.length ? `; it also holds ${xs.length} record(s) with a setting out of range or of the wrong type (${invalidList(xs)}), which this version ignores and an older Leeway (${OLDER_TAKES}) may not` : ''; };
const RESET_HOW = 'run `leeway-mcp owner-state reset` in your own terminal (it records the reset in the ledger and alerts the owner channels; the next server start anchors the settings it starts with)';
// the refusal's advice when the ledger recorded a change on top of a record this version ignores (invalidNote): a backup
// from before that record lacks the change too, so it is refused the same way; only a reset recovers (review r3, R3-4)
const ON_TOP_HOW = (name) => `an older Leeway (${OLDER_TAKES}) may take such a record and record its own changes on top of it, so a backup of ${name} lacks the missing change as well and is refused the same way. Stop running Leeway ${OLDER_TAKES} on this state folder, then ${RESET_HOW}`;
// a ledger event that carries an owner state head (corroboration); best effort: a head missing from the ledger is not a
// mismatch (only a head the ledger has and the file lacks is)
function recordHead(kind, head, reason) {
  if (CORROBORATE) recordEvent(kind, { target: head, reason: String(reason).slice(0, 160) });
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
export function evaluateOwnerState(opts = {}) {
  return opts.write ? withLock(() => evaluateUnlocked(opts)) : evaluateUnlocked(opts);
}
function evaluateUnlocked({ write = false, follow = false, now = Date.now(), file = ownerStateFile } = {}) {
  const cur = configuredState();
  const curHash = stateHash(cur);
  let { records, bad, missing, lines } = readRecords(file);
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
  let anchoredNow = false;
  const newlyHeld = [];
  // a record this process only computed (it does not write: doctor, CLI commands, the firewall) is marked, so doctor can
  // tell what the server recorded from what its own settings would change
  const add = (r, w = record) => { if (w) appendRecord(r, file); records.push(w ? r : { ...r, computedHere: true }); };
  if (!f.accepted) {
    const used = ledgerEntries();
    anchoredNow = true;
    add({ v: 1, at, kind: 'anchor', state: cur, hash: curHash, ...(used && { onUsedLedger: true }) }, write);
    f = fold(records);
    const others = otherAnchors();
    if (others.length) warnings.push(`a new owner state was anchored for ${ledgerLog}, but this OS user already has Leeway owner states anchored for ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` (+${others.length - 3})` : ''}. If you did not point Leeway at a new state folder (LEEWAY_LEDGER, HOME or USERPROFILE in the MCP client config), something running as your OS user (the agent?) did, possibly to leave the owner's settings behind`);
    if (used) {
      warnings.push(`the owner state was anchored now, on a ledger that already has entries: the first start of leeway-mcp 1.5.2 or later, an owner reset, or the owner state file was deleted (if you did not reset it, something running as your OS user did). Anchored: ${describe(cur)}`);
      if (write) { if (CORROBORATE) recordHead('owner_state_anchored', f.head, `anchored on a ledger with entries: ${describe(cur)}`); else recordEvent('owner_state_anchored', { reason: `anchored on a ledger with entries: ${describe(cur)}`.slice(0, 160) }); }
    } else {
      notes.push(`owner state anchored: ${describe(cur)}`);
      if (write) recordHead('owner_state_anchored', f.head, `anchored: ${describe(cur)}`);
    }
  }
  let acc = f.accepted;
  // the accepted state differs from this process's: another hash, or the same hash with the micro daily cap kept by a
  // confirmation made with 1.5.2 (keepUnshown): the change it confirmed is this process's state, and the raise of the cap
  // it could not show is held again (from == to), for a confirmation with a version that shows it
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
      add({ v: 1, at, kind: 'adopted', from: f.acceptedHash, to: stateHash(s), state: s });
      warnings.push(`the first owner key (${fp(cur.owner.key)}) was accepted without confirmation: this install had no owner key and no Telegram owner chat, so nothing can tell whether you or the agent created it.${microMoves ? ` With it, the default micro daily cap (LEEWAY_MICRO_DAILY_USD) moves from $${la.microDailyUsd} to $${s.limits.microDailyUsd}.` : ''} If you did not run \`leeway-mcp owner-key init\`, the agent is the owner now: see docs/AGENT_PROOF.md`);
      f = fold(records); acc = f.accepted; items = heldItems(acc, cur);
      if (record) { recordEvent('owner_key_anchored', { reason: `first owner key ${fp(cur.owner.key)} accepted (no owner key or Telegram owner chat to confirm it)` }); recordHead('owner_state_changed', f.head, `adopted the first owner key ${fp(cur.owner.key)}`); }
    }
    if (!items.length) {
      if (f.acceptedHash !== curHash) {
        add({ v: 1, at, kind: 'tightened', from: f.acceptedHash, to: curHash, state: cur }); f = fold(records); acc = f.accepted;
        if (record) recordHead('owner_state_changed', f.head, `tightened: ${describe(cur)}`);
      }
    } else if (acc.owner.mode === 'opt-out' && cur.owner.mode === 'opt-out') {
      add({ v: 1, at, kind: 'unprotected', from: f.acceptedHash, to: curHash, state: cur });
      warnings.push(`applied without confirmation because ${UNKEYED_ENV}=${UNKEYED_VALUE} is anchored (nothing is protected): ${items.join('; ')}`);
      f = fold(records); acc = f.accepted;
      if (record) recordHead('owner_state_changed', f.head, `unprotected (opt-out anchored): ${items.join('; ')}`);
    } else {
      const from = f.acceptedHash, id = changeId(from, curHash);
      if (![...f.held.values()].some((h) => h.change === id && h.to === curHash)) {
        // held at this head with a fresh nonce: a change held again after the state moved on is a new held record (a new
        // ledger entry and alert, hands-on review P3-1), and only a confirmation of this record moves the state
        const quiet = record && alertedRecently(records, id, f.head, now);
        const r = { v: 1, at, kind: 'held', change: id, nonce: crypto.randomBytes(8).toString('hex'), base: f.head, from, to: curHash, state: cur, items, ...(quiet && { alert: false }) };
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
  const view = (ff) => (r) => ({ change: r.change, nonce: r.nonce, base: r.base, at: r.at, ...itemsOf(heldItems(ff.accepted, inheritMissing(ff.accepted, r.state).state), r, ff), from: r.from, to: r.to, state: r.state, rejected: ff.rejected.has(r.nonce), ...(r.alert === false && { alert: false }), ...(keyDowngrade(ff.accepted, r.state) && { keyDowngrade: true, ownerKey: ff.accepted.owner.key }), ...(noConfirmer(ff.accepted) && { noConfirmer: true }), ...(follow && { follow: true }) });
  const held = [...f.held.values()].filter((r) => r.to === curHash).map(view(f));
  const effective = held.length ? stricterOf(f.accepted, cur) : cur;
  if (write && HWM_ON) writeOwnerCopy(ledgerLog, records.filter((r) => !r.computedHere));
  // every held change recorded against the anchored state, whatever settings this process has (doctor runs with the
  // terminal's settings, not the MCP client's)
  const recordedHeld = fRec.accepted ? [...fRec.held.values()].filter((r) => !r.computedHere && validState(r.state)).map(view(fRec)) : [];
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
  if (CORROBORATE && L.resetSeq) {
    const seen = readAnchors(ledgerLog).resetSeen;
    reset = { seq: L.resetSeq, at: L.resetAt, by: L.resetBy, accepted: seen >= L.resetSeq };
    if (write && !reset.accepted) warnings.push(`the owner state was reset at ${String(L.resetAt ?? '').slice(0, 16).replace('T', ' ')} UTC (ledger entry ${L.resetSeq}), and the settings anchored after it are in force: ${describe(fRec.accepted ?? cur)}. If you did not run \`leeway-mcp owner-state reset\`, something running as your OS user (the agent?) replaced what the owner set up: stop the agent and see docs/AGENT_PROOF.md. Once you have checked these settings, run \`leeway-mcp owner-state accept-reset\` in your own terminal (this warning repeats at every start until then)`);
  }
  return { accepted: f.accepted, acceptedHash: f.acceptedHash, anchor: f.anchor, head: fRec.head, recorded: { accepted: fRec.accepted, head: fRec.head, heads: [...fRec.heads] }, configured: cur, effective, held, recordedHeld, withdrawn: withdrawnNow, reset, notes, warnings, muted, newlyHeld, anchoredNow, ignored: f.ignored, history: f.history, file, records, corroborated: CORROBORATE, follow };
}

// Owner states anchored for other ledgers of this OS user (their copies outside the state folder), looked up in the anchor
// folders of the home folder in use and of the OS account's own home folder (os.userInfo(), which HOME or USERPROFILE do not
// change): a fresh anchor while others exist may be the agent pointing Leeway at a new state folder (hands-on review P2-d).
function otherAnchors() {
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
        if (!same && (x?.host == null || x.host === os.hostname()) && Array.isArray(x?.owner?.records) && x.owner.records.some((r) => r?.kind === 'anchor')) out.add(String(x.ledger ?? n));
      } catch { /* unreadable */ }
    }
  }
  return [...out];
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

/** One line for a state: owner, Telegram, the main limits, execution. */
export function describe(s) {
  const o = s.owner.mode === 'key' ? `owner key ${fp(s.owner.key)}` : s.owner.mode === 'opt-out' ? `no owner key, ${UNKEYED_ENV}=${UNKEYED_VALUE}` : 'no owner key';
  const l = s.limits ?? {};
  return `${o} · Telegram owner chat ${s.telegram ? 'on' : 'none'} · $${l.perTxLimitUsd}/tx, $${l.dailyLimitUsd}/day, micro $${l.microAllowanceUsd}${l.microDailyUsd != null ? ` (≤ $${l.microDailyUsd}/day)` : ''}, approval ${l.requireApproval ? 'required' : 'off'} · execution ${s.execution?.enabled ? (s.execution.chains.join(', ') || 'no chain') : 'off'}`;
}
// nothing anchored can confirm a change: no owner key and no Telegram owner chat (a strict install without either)
const noConfirmer = (acc) => acc.owner.mode !== 'key' && acc.telegram == null;
const NO_CONFIRMER = (id) => `nothing on this install can confirm it (no owner key and no Telegram owner chat were anchored). If you made this change: run \`leeway-mcp owner-key init\` yourself (it is accepted as the first owner key, with a WARNING and a ledger entry), restart your MCP client, then confirm the change with \`leeway-mcp owner-key confirm <id>\` (\`owner-key changes\` lists it), or set the old value back (the next start with the anchored settings withdraws it); if you did not, something running as your OS user (the agent?) changed Leeway's settings (${id}): see docs/AGENT_PROOF.md`;
const HOW_TO_CONFIRM = (id) => `if you made this change, confirm it with \`leeway-mcp owner-key confirm ${id}\` (your owner passphrase) or the button in the Telegram owner chat, then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md`;
// a change an older version's confirmation kept in part (the micro daily cap: keepUnshown): confirmed again with this
// version, named exactly, since a \`leeway-mcp\` that resolves to 1.5.2 would keep it again at the next start (review r2, F3-2)
const HOW_TO_CONFIRM_KEPT = (id) => `if you made this change, confirm it with this version: \`${THIS_CLI} owner-key confirm ${id}\` (your owner passphrase; Leeway 1.5.2 cannot show the micro daily cap, so its confirmation keeps the cap again) or the button in the Telegram owner chat, then restart your MCP client; to undo it, set the old value back and restart (a start with the anchored settings withdraws it); if you did not make it, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md`;
// a removed owner key is almost always a client or service started without the owner key settings: confirming it would
// remove the owner key (hands-on re-review P2)
// Since 1.5.3 it names the exact setting, and a removal is confirmed only with the anchored owner key in a terminal (N3)
const KEY_REMOVED = (id, key) => `if a client or service runs without your owner key settings (another MCP client, the Docker firewall service, a terminal): give it the same LEEWAY_OWNER_PUBKEY or LEEWAY_OWNER_KEY_FILE as the others and restart it${key ? ` (LEEWAY_OWNER_PUBKEY=${key})` : ''}; a start with the anchored settings withdraws ${id}. Do not confirm ${id} unless you mean to remove the owner key: that is confirmed only with \`leeway-mcp owner-key confirm ${id}\` and the anchored owner key, in your own terminal (there is no Telegram button for it). If you did not start such a process, something running as your OS user (the agent?) did: see docs/AGENT_PROOF.md`;
const KEY_REMOVAL_TG = (id, key) => `Removing the owner key is not confirmed in Telegram. If a client or service started without your owner key settings, give it the same LEEWAY_OWNER_PUBKEY (LEEWAY_OWNER_PUBKEY=${key}) and restart it: that withdraws ${id}. To remove the owner key on purpose, run \`leeway-mcp owner-key confirm ${id}\` in your own terminal with the anchored owner key`;
const FOLLOW = 'this firewall runs with the anchored settings and records nothing: give firewall.env the same owner settings as leeway.env (owner key, Telegram owner chat, limits; docs/AGENT_PROOF.md)';
/** What to do about a held change. */
const UNSHOWN_ADVICE = 'Leeway keeps the anchored settings until the owner confirms the change with the version that recorded it (`leeway-mcp owner-key changes` there shows what it holds)';
export const heldAdvice = (h) => (h.follow ? FOLLOW : h.unshown ? UNSHOWN_ADVICE : h.keyDowngrade || h.items.some((i) => /^the owner key \S+ was removed/.test(i)) ? KEY_REMOVED(h.change, h.ownerKey) : h.noConfirmer ? NO_CONFIRMER(h.change) : h.kept ? HOW_TO_CONFIRM_KEPT(h.change) : HOW_TO_CONFIRM(h.change));
/**
 * Why this version does not confirm held change `h`: it holds a setting this version cannot show (a newer version recorded
 * it), so nothing it could sign would be what the owner saw. Said before a passphrase is asked (review r2, F3-1). There is
 * no \`owner-key reject\`: the anchored settings stay in force while the change is held.
 */
export const unshownRefusal = (h) => `owner change ${h.change} holds a setting this version of Leeway cannot show, so it is not confirmed here and nothing was signed. To apply it, confirm it with the newer version of Leeway that recorded it (its \`owner-key changes\` shows what it holds). To keep the anchored settings, which stay in force meanwhile, set that setting back in the settings of the process that runs the newer version and restart it (a start with the anchored settings withdraws the change), or press Keep in the Telegram owner chat`;
/** The startup and doctor lines for held changes. */
export const heldLine = (h) => `owner change ${h.change} HELD (not applied${h.rejected ? '; rejected in the Telegram owner chat' : ''}${h.kept ? `; ${h.kept}` : ''}): ${h.items.join('; ')}. ${h.unshown ? '' : 'Leeway keeps the anchored settings; '}${heldAdvice(h)}`;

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
  // (ANCHORED_RANGES failClosed: 0) and is never skipped for this process's own value (review r2, F2: Math.min("x", 50) is
  // NaN, and NaN passes every limit check)
  for (const k of Object.keys(LOWER)) if (eff.limits[k] != null && k in policy) policy[k] = inAnchoredRange(k, eff.limits[k]) ? eff.limits[k] : ANCHORED_RANGES[k].failClosed;
  policy.requireApproval = eff.limits.requireApproval !== false;
  // a budget that is not a finite number from 0 (a 1.5.2 record of one of hundreds of digits: null) is applied as $0, the
  // strictest; 1.5.3 itself refuses such a setting (policy.js budgets)
  policy.counterpartyLimits = Object.assign(Object.create(null), Object.fromEntries(Object.entries(eff.limits.counterpartyLimits ?? {}).map(([n, v]) => [n, typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0])));
  // lists and modes of another type fail closed too: an allowlist that matches nothing, the configured denylist kept, deny
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  policy.allowlist = strings(eff.limits.allowlist) ? [...eff.limits.allowlist] : [NO_COUNTERPARTY];
  if (strings(eff.limits.denylist)) policy.denylist = [...eff.limits.denylist];
  policy.newRecipient = NEW_RECIPIENT_ORDER.includes(eff.limits.newRecipient) ? eff.limits.newRecipient : 'deny';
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
// A held change this version finds nothing looser in: a newer version held a setting this one does not know (1.6.0 holds a
// reservation TTL kept by an older confirmation, with from == to). Said in words, not as an empty list, and not confirmed
// here: this version cannot show the owner what it would confirm. A change kept by a 1.5.2 confirmation (from == to) says why.
const UNSHOWN_ITEM = 'a setting this version of Leeway cannot show (a newer version recorded this change: see it and confirm it with that version)';
// the settings an older version's record kept as they were (keepUnshown), as the held items name them
const KEPT_NAMES = [['microDailyUsd', /^LEEWAY_MICRO_DAILY_USD /, 'the micro daily cap']];
function itemsOf(items, r, ff) {
  if (!items.length) return { items: [UNSHOWN_ITEM], unshown: true };
  const how = String(ff.history?.at(-1)?.how ?? '');
  const names = r.from === r.to ? KEPT_NAMES.filter(([k, re]) => how.includes(`limits.${k}`) && items.some((i) => re.test(i))).map((x) => x[2]) : [];
  return { items, ...(names.length && { kept: `${/^confirmed/.test(how) ? 'confirmed' : 'recorded'} with an older version that cannot show ${names.join(' or ')}` }) };
}
/** Held changes: this process's own differences and the ones a server recorded, once each. */
export const allHeld = (ev) => [...ev.held, ...(ev.recordedHeld ?? []).filter((r) => !ev.held.some((x) => x.nonce === r.nonce))];
/**
 * Confirms (or rejects) a held change: `signer` is the anchored owner key's private key (CLI) or 'telegram' (the server,
 * for a press in the owner chat). Appends the record and ledger entries; the caller re-evaluates and applies.
 */
export function decideChange(id, { signer, by = 'cli', decision = 'confirm', ev = null, now = Date.now(), file = ownerStateFile } = {}) {
  return withLock(() => {
    // under the ledger lock, against the owner state as it is now (another process may have moved it meanwhile)
    const cur = evaluateUnlocked({ file });
    if (ev && ev.head !== cur.head) throw new Error('the owner state changed meanwhile: run the command again');
    const acc = cur.recorded.accepted;
    // only a change a server recorded (its held record and nonce are in the file) can be confirmed
    const h = cur.recordedHeld.find((x) => x.change === String(id).toUpperCase());
    if (!h) { heldChange(cur, id); throw new Error(`owner change ${id} was not recorded by a server yet: start the server with these settings first, then confirm the change it records`); }
    // removing the owner key (or setting the opt-out over it) is confirmed with the anchored owner key only (1.5.3, N3)
    if (signer === 'telegram' && decision === 'confirm' && keyDowngrade(acc, h.state)) throw new Error(KEY_REMOVAL_TG(h.change, acc.owner.key));
    if (decision === 'confirm' && h.unshown) throw new Error(unshownRefusal(h));
    // v2 (what 1.5.2 checks) and the same payload with SHOWS (what this version shows the owner; keepUnshown)
    const payload = changePayload(h, decision), payloadShown = shownPayload(h, decision);
    let proof = null;
    if (signer === 'telegram') { const sig = tgAttest(payload), sigShows = tgAttest(payloadShown); proof = sig && sigShows && acc.telegram && acc.telegram === telegramIdentity() ? { via: 'telegram', sig, sigShows } : null; }
    else if (signer && typeof signer === 'object') {
      if (acc.owner.mode !== 'key') throw new Error('no owner key is anchored: this change can only be confirmed in the Telegram owner chat');
      const pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
      if (pub !== acc.owner.key) throw new Error(`this key (${fp(pub)}) is not the anchored owner key (${fp(acc.owner.key)}): use --key-file with the anchored key's file`);
      const sign = (p) => crypto.sign(null, Buffer.from(canonical(p)), signer).toString('base64');
      proof = { via: 'owner', sig: sign(payload), sigShows: sign(payloadShown) };
    }
    if (!proof) throw new Error(signer === 'telegram' ? 'this Telegram bot or chat is not the anchored owner chat' : 'a confirmation needs the anchored owner key or the anchored Telegram owner chat');
    const r = { v: 1, at: new Date(now).toISOString(), kind: decision === 'confirm' ? 'confirmed' : 'rejected', change: h.change, nonce: h.nonce, from: h.from, to: h.to, ...(decision === 'confirm' && { state: h.state }), shows: SHOWS, via: proof.via, by: String(by).slice(0, 64), proof };
    appendRecord(r, file);
    recordEvent(decision === 'confirm' ? 'owner_change_confirmed' : 'owner_change_rejected', { target: h.change, by, reason: h.items.join('; ').slice(0, 160) });
    if (decision === 'confirm') {
      const f = fold([...cur.records.filter((x) => !x.computedHere), r]);
      if (f.head !== cur.head) recordHead('owner_state_changed', f.head, `confirmed ${h.change} (${proof.via === 'owner' ? 'owner key' : 'Telegram owner chat'})`);
      if (HWM_ON) writeOwnerCopy(ledgerLog, [...cur.records.filter((x) => !x.computedHere), r]);
    }
    return { change: h.change, items: h.items, via: proof.via };
  });
}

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
export function acceptOwnerReset({ by = 'cli' } = {}) {
  return withLock(() => {
    if (!CORROBORATE) throw new Error('with LEEWAY_LEDGER or LEEWAY_LEDGER_LOG set there are no copies outside the state folder: nothing to accept');
    const L = ledgerOwnerHeads();
    if (!L.resetSeq) throw new Error('the ledger records no owner-state reset: nothing to accept');
    if (readAnchors(ledgerLog).resetSeen >= L.resetSeq) throw new Error(`the owner-state reset at ledger entry ${L.resetSeq} was accepted already`);
    const copies = acceptResetCopies(ledgerLog, L.resetSeq);
    if (!copies.length) throw new Error(`the copies outside the state folder (${anchorFiles(ledgerLog).join(', ')}) cannot be written`);
    recordEvent('owner_state_reset_accepted', { target: `entry-${L.resetSeq}`, by, reason: `owner-state reset at ledger entry ${L.resetSeq} accepted` });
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
