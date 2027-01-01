// Owner trust (1.9.0, "the owner is a person"): who the owner is, as far as Leeway can tell, and probation for an owner
// key nobody confirmed.
//
// Until 1.9.0, the first owner key of an install that had no owner key and no Telegram owner chat was adopted at once
// (ownerstate.js `adopted`), with full owner power and a WARNING: whoever created it first, a person or the agent, was the
// owner. From 1.9.0 every surface says which of these the owner is:
//   confirmed       the key existed before Leeway's first start on a fresh state folder (anchored with it: what
//                   `leeway-mcp setup` makes when a person runs it first), or a Telegram owner chat that was anchored
//                   BEFORE the key appeared confirmed it (a held key change, or the Confirm button of an unconfirmed key)
//   unconfirmed     the key appeared with nothing that existed before it to confirm it: adopted after the first start,
//                   anchored after an owner-state reset or on a ledger that already had entries, or added after the
//                   LEEWAY_UNKEYED_OWNER opt-out. From 1.9.0 it is on probation: it approves and tightens, but nothing it
//                   loosens applies (probation.js)
//   self-declared   LEEWAY_OWNER=self in the server's environment: the owner states that the agent may be its own owner.
//                   Nothing is held for probation, and the label says so on every surface
//
// The threat model is an agent that runs as the owner's OS user: it can read and write every file, setting and the bot
// token. So nothing that key, or anything local, can produce lifts probation:
//   - a Telegram owner chat paired after the key appeared was paired by whoever held the key: it does not confirm the key,
//     and its decisions are bounded like the key's own (probation.js probationBinds);
//   - a key_confirmed record in the trust file counts only with an owner_key_confirmed entry in the hash-chained ledger
//     that the Telegram callback path wrote for a chat anchored before the key appeared, bound to that record's attestation;
//   - removing and re-adding the key, an opt-out round trip, an owner-state reset, a deleted trust file or a key swap keep
//     the probation bound: it is computed over the whole owner state chain, and its start ("1.9.0 has seen this folder")
//     is an owner_trust_seen entry in the ledger, which an older version or a deleted file does not remove.
// The ways off probation: a Confirm press in a Telegram owner chat anchored before the key appeared, a fresh state folder
// set up by a person (`leeway-mcp setup` before the first start), or LEEWAY_OWNER=self (labelled self-declared).
// What it is not: proof that a person holds the key. An agent that runs `setup` before the owner does, or that reads the
// bot token of an owner chat anchored before its key, is the owner as far as Leeway can tell (docs/AGENT_PROOF.md).
//
// Compatibility: nothing here changes the owner state chain. The one mark 1.9.0 adds is `probation: true` on the adopted
// record it writes (older versions ignore it; the record's hash covers it as written). Its ledger entries (owner_trust_seen,
// owner_limits_recorded, owner_key_confirmed, owner_key_disowned, owner_alert_sent) are owner_* events older versions read
// as non-spends. An older Leeway started on the same state folder does not apply probation (AGENT_PROOF.md).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fold, readRecords, stricterOf, telegramIdentity, applyOwnerState, ALERT_EVERY_MS, LOWER, flagOn } from './ownerstate.js';
import { ownerKeyFingerprint, telegramTrustedNow } from './owner.js';
import { configErrors } from './config.js';
import { delayOf } from './ownersafety-core.js';
import { recordEvent, withLock, stateFiles, ledgerOwnerTrust, probationDailyProblem, probationPerTx } from './policy.js';
import { setOwnerTrust } from './probation.js';
import { execution } from './wallet.js';
import { breakerKnown, breakerStricter } from './breaker.js';
import { tradingStateInvalid } from './trading-core.js';

const env = process.env;
/** The declaration that the agent may be its own owner: LEEWAY_OWNER=self, environment only (config.env cannot set it). */
export const OWNER_ENV = 'LEEWAY_OWNER';
export const OWNER_SELF = 'self';
const ownerRaw = String(env[OWNER_ENV] ?? '').trim();
if (ownerRaw && ownerRaw !== OWNER_SELF) configErrors.push(`${OWNER_ENV}="${ownerRaw.slice(0, 40)}" is invalid: the only accepted value is ${OWNER_SELF} (it declares that the agent may be its own owner: loosening is not held for an unconfirmed owner key, and every statement says "self-declared"); unset it otherwise`);
/** True when LEEWAY_OWNER=self is set in `e`. */
export const selfDeclared = (e = env) => String(e[OWNER_ENV] ?? '').trim() === OWNER_SELF;

/**
 * Q1 (an owner decision; this is the default): an owner key adopted before 1.9.0 is labelled "unconfirmed" with a doctor
 * warning, but keeps working (no probation). Probation applies to keys that appear from 1.9.0 on. Set true to put those
 * on probation too.
 */
export const PROBATION_FOR_KEYS_ADOPTED_BEFORE_190 = false;
/**
 * Q2 (an owner decision; this is the default): the out-of-band channels that can confirm an unconfirmed owner key. 1.9.0:
 * a Telegram owner chat anchored before the key appeared, only. A later channel adds an entry to CONFIRMERS with the same
 * contract: `verify(record, ctx)` true only for a proof that channel alone can make, bound to the key and its origin, and
 * backed by the ledger. A local CLI command is never a channel: anything running as the owner's OS user can run it.
 */
export const CONFIRMATION_CHANNELS = Object.freeze(['telegram']);
/** How long the Confirm / Not mine buttons of one key confirmation message count (a new message goes out daily). */
export const KEY_CONFIRM_TTL_MS = 48 * 3600_000;

const ledgerLog = stateFiles.ledgerLog;
export const trustFile = path.join(path.dirname(ledgerLog), path.basename(ledgerLog, path.extname(ledgerLog)) + '.owner-trust.jsonl');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
const fp = (k) => { try { return ownerKeyFingerprint(k).slice(0, 23); } catch { return '?'; } };
/** A short id for an owner key in ledger entries and Telegram buttons: 16 hex of its fingerprint. */
export const keyTag = (k) => { try { return ownerKeyFingerprint(k).replace(/:/g, '').slice(0, 16); } catch { return 'unknown'; } };
const sigDigest = (sig) => sha(`leeway-key-confirm-sig:${sig}`).slice(0, 16);
// the Telegram attestation of `payload` with the bot token in the environment (the anchored identity is checked apart)
const tgAttest = (payload, e = env) => {
  const token = String(e.LEEWAY_TELEGRAM_BOT_TOKEN ?? '');
  if (!token) return null;
  const k = crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(token).digest();
  return crypto.createHmac('sha256', k).update(canonical(payload)).digest('base64');
};
/** What the Telegram owner chat attests to confirm owner key `key`, bound to where it became the key and the message. */
export const keyConfirmPayload = ({ key, base, telegram, issued }) => ({ t: 'leeway-owner-key-confirm', v: 2, key, base, telegram, issued });
/** The tag of the key confirmation buttons: binds a press to the key, its origin and the message (its issue time). */
export const confirmTag = (key, base, issued = '') => sha(`leeway-key-confirm:${key}:${base}:${issued}`).slice(0, 12);
const confirmTarget = (key, base, issued) => `${keyTag(key)}-${confirmTag(key, base, issued)}`;

const NO_LEDGER = Object.freeze({ seen: [], confirmed: [], disowned: [], alerted: [], reset: null, bounds: [], lastBound: null, chainOk: true });
/** The owner trust facts of the verified ledger (policy.js ledgerOwnerTrust), or none when it cannot be read. */
export function readLedgerTrust() { try { return { ...NO_LEDGER, ...ledgerOwnerTrust() }; } catch { return NO_LEDGER; } }

/** Q2's hook: how each out-of-band channel's confirmation record is verified. */
export const CONFIRMERS = {
  telegram: {
    // a press in a Telegram owner chat anchored before the key appeared (`tgBefore`), still anchored now: the attestation
    // with its bot token, for this key at its origin and this message, AND the owner_key_confirmed ledger entry the callback
    // path wrote for it, with no "not mine" for the same message
    verify(rec, { acc, base, tgBefore, ledger, e = env }) {
      if (!acc?.telegram || !tgBefore || acc.telegram !== tgBefore || rec.telegram !== acc.telegram || telegramIdentity(e) !== acc.telegram) return false;
      if (typeof rec.issued !== 'string' || typeof rec.sig !== 'string') return false;
      const want = tgAttest(keyConfirmPayload({ key: rec.key, base, telegram: acc.telegram, issued: rec.issued }), e);
      if (!want || want.length !== rec.sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(rec.sig))) return false;
      const target = confirmTarget(rec.key, base, rec.issued);
      if ((ledger?.disowned ?? []).some((x) => x.target === target)) return false;
      return (ledger?.confirmed ?? []).some((x) => x.target === target && /^telegram/.test(String(x.by ?? '')) && String(x.reason ?? '').startsWith(`sig ${sigDigest(rec.sig)}`));
    },
  },
};

/** The records of the trust file (key confirmations; a "seen" marker from 1.9.0 drafts). Alert records are not read. */
export function readTrust(file = trustFile) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) { if (!l.trim()) continue; try { const r = JSON.parse(l); if (r && typeof r === 'object' && !Array.isArray(r)) out.push(r); } catch { /* skipped */ } }
  return out;
}
function appendTrust(r, file = trustFile) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(r) + '\n', { mode: 0o600 });
}

/**
 * Records, once per ledger, the owner state head this 1.9.0 (or later) process found before its first start recorded
 * anything (null: nothing anchored yet), as an owner_trust_seen entry of the hash-chained ledger (hands-on review 1.9.0,
 * P2-1: a file marker could be deleted). A key that appears after it is on probation even when an older version wrote
 * its adoption. Returns true when it wrote the entry.
 */
export function markSeen(head, { now = Date.now() } = {}) {
  if (readLedgerTrust().seen.length) return false;
  const e = recordEvent('owner_trust_seen', { target: typeof head === 'string' && /^[0-9a-f]{64}$/.test(head) ? head : 'none', reason: 'leeway-mcp 1.9.0 or later first started on this state folder at this owner state head' }, now);
  if (!e) throw new Error('the ledger entry owner_trust_seen could not be written');
  return true;
}

// The limits in force as a ledger entry records them (owner_limits_recorded): the numbers, the approval rule, the
// new-recipient rule, execution, the denylist and the counterparty budgets (the allowlist is left out: its stricter form
// over time is an intersection that would block everything). 1.11: and the circuit breaker while it is on (`br`, the
// part of it this version knows: breaker.js breakerKnown), so a state anchored after an owner-state reset keeps the
// strictest breaker the ledger recorded, as it keeps the strictest limits (red team 1.11 RT-1). Older versions ignore `br`
const LIST_MAX = 64;
export function compactBound(s) {
  const l = s?.limits ?? {};
  const nums = {};
  for (const k of Object.keys(LOWER)) if (typeof l[k] === 'number' && Number.isFinite(l[k]) && l[k] >= 0) nums[k] = l[k];
  return {
    l: nums, ra: Boolean(l.requireApproval), nr: ['deny', 'approve', 'off'].includes(l.newRecipient) ? l.newRecipient : 'off',
    ex: { on: Boolean(s?.execution?.enabled), chains: [...(s?.execution?.chains ?? [])].filter((c) => typeof c === 'string').slice(0, LIST_MAX).sort() },
    deny: [...(l.denylist ?? [])].filter((x) => typeof x === 'string').slice(0, LIST_MAX).sort(),
    cp: Object.fromEntries(Object.entries(l.counterpartyLimits ?? {}).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v >= 0).slice(0, LIST_MAX).sort()),
    ...(breakerKnown(l.breaker) && { br: breakerKnown(l.breaker) }),
    // LEEWAY_ALLOWLIST_PARTIES (1.11): only when on, so the entry reads as before while it is off
    ...(flagOn(l, 'allowlistParties') && { ap: true }),
    // the trading limits (1.14), only when set: a state anchored after an owner-state reset keeps the strictest ones
    // the ledger recorded, as it keeps the breaker. Older versions ignore `tr`
    ...(l.trading && !tradingStateInvalid(l.trading) && { tr: l.trading }),
    // the loosen delay (1.15, seconds), only when on: a state anchored after an owner-state reset keeps the longest one
    // the ledger recorded. Older versions ignore `ld`
    ...(delayOf(l) > 0 && { ld: delayOf(l) }),
  };
}
// a recorded bound as an owner state, for stricterOf (null when it is not one Leeway wrote)
function boundState(b) {
  if (!b || typeof b !== 'object' || !b.l || typeof b.l !== 'object') return null;
  const lim = {};
  for (const k of Object.keys(LOWER)) if (typeof b.l[k] === 'number' && Number.isFinite(b.l[k]) && b.l[k] >= 0) lim[k] = b.l[k];
  return {
    v: 1, owner: { mode: 'strict', key: null }, telegram: null,
    limits: { ...lim, requireApproval: b.ra === true, newRecipient: ['deny', 'approve', 'off'].includes(b.nr) ? b.nr : 'off', allowlist: [], denylist: Array.isArray(b.deny) ? b.deny.filter((x) => typeof x === 'string') : [], counterpartyLimits: b.cp && typeof b.cp === 'object' && !Array.isArray(b.cp) ? Object.fromEntries(Object.entries(b.cp).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) : {}, ...(breakerKnown(b.br) && { breaker: breakerKnown(b.br) }), ...(b.ap === true && { allowlistParties: true }), ...(b.tr && !tradingStateInvalid(b.tr) && { trading: b.tr }), ...(delayOf({ loosenDelaySeconds: b.ld }) > 0 && { loosenDelaySeconds: b.ld }) },
    execution: { enabled: b.ex?.on === true, chains: Array.isArray(b.ex?.chains) ? b.ex.chains.filter((c) => typeof c === 'string') : [] },
  };
}
/**
 * The strictest circuit breaker the ledger's owner_limits_recorded entries hold (owner state form), or null when none
 * recorded one on: what bounds the breaker of a state anchored after an owner-state reset or on a used ledger.
 */
export function recordedBreaker(ledger = readLedgerTrust()) {
  let b = null;
  for (const x of ledger?.bounds ?? []) { const k = breakerKnown(x?.br); if (k) b = breakerStricter(b, k); }
  return b;
}
/** Records the limits in force at a server start in the ledger when they differ from the last recorded ones. */
export function recordLimitsInForce(state, { now = Date.now() } = {}) {
  const b = compactBound(state);
  const last = readLedgerTrust().lastBound;
  if (last && canonical(last) === canonical(b)) return false;
  return Boolean(recordEvent('owner_limits_recorded', { bound: b, reason: 'the limits in force at a server start: a state anchored after a reset is bounded by the strictest the ledger recorded' }, now));
}
// Leeway's built-in defaults (policy.js) without an owner key: what bounds a state anchored after an owner-state reset or
// on a used ledger, together with every owner_limits_recorded entry. Execution is off, as by default
const DEFAULT_STATE = Object.freeze({
  v: 1, owner: { mode: 'strict', key: null }, telegram: null,
  limits: { dailyLimitUsd: 50, perTxLimitUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, maxTxPerHour: 20, maxMicroPerHour: 10, grantMaxHours: 24, grantMaxUsd: 50, sessionMaxHours: 24, sessionDailyCapUsd: 50, intentMaxHours: 24, intentMaxUsd: 50, intentDailyCapUsd: 50, microDailyUsd: 5, microDailyDefault: true, requireApproval: true, counterpartyLimits: {}, allowlist: [], denylist: [], newRecipient: 'off' },
  execution: { enabled: false, chains: [] },
});

// the state with the stricter limits and chains of `a` and `b`, and the owner and Telegram owner chat of `b`
const stricterKeep = (a, b) => ({ ...stricterOf(a, b), owner: b.owner, telegram: b.telegram ?? null });
// a held change an unconfirmed key may still confirm: one that only adds a Telegram owner chat (its decisions are then
// bounded like the key's) or swaps the key for another (which inherits its probation)
const PROBATION_OK_ITEM = /^(a Telegram bot and owner chat appeared|the owner key changed from \S+ to \S+)$/;
/** True when an unconfirmed owner key may confirm held change `h` (its items) while on probation. */
export const probationMayConfirm = (h) => Array.isArray(h?.items) && h.items.length > 0 && h.items.every((i) => PROBATION_OK_ITEM.test(i));

/**
 * The owner trust of the owner state `records` (as the file holds them): {label, basis, via, probation, legacy,
 * selfDeclared, key, fingerprint, origin, since, base, telegramAnchored, telegramPairedAfterKey, telegramCounts,
 * confirmable, confirmedAt, keyKept, shadow, text}. `shadow` (on probation only): the state whose owner, limits and chains
 * bound what is in force (probationEffective). `ledger`: the ledger's owner trust facts (readLedgerTrust).
 */
export function ownerTrust({ records = readRecords().records, trust = readTrust(), e = env, ledger = readLedgerTrust() } = {}) {
  const steps = [];
  // records this process only computed (doctor, CLI commands: an adoption the next server start writes) count, as they
  // do for the owner state these processes apply
  const f = fold(records, { onTake: (r, s, how, head) => steps.push({ r, s, how, head }) });
  const acc = f.accepted;
  const declared = selfDeclared(e);
  const L = { ...NO_LEDGER, ...(ledger ?? {}) };
  const none = (why, extra = {}) => ({ label: declared ? 'self-declared' : 'none', basis: 'none', via: null, probation: false, legacy: false, selfDeclared: declared, key: null, fingerprint: null, origin: null, telegramAnchored: Boolean(acc?.telegram), telegramPairedAfterKey: false, telegramCounts: true, confirmable: false, shadow: null, ...extra, text: declared ? `self-declared (${OWNER_ENV}=${OWNER_SELF}): the agent may be its own owner, and ${why}` : why });
  if (!acc) return none('nothing is anchored yet');

  // where 1.9.0 first saw this chain: the EARLIEST owner_trust_seen entry of the ledger (a later one, which anything can
  // append, changes nothing), or a draft's file marker when the ledger has none. Its head not in the chain (an empty
  // folder, or a chain anchored again since): every step is since 1.9.0
  const firstSeen = L.seen.length ? { head: L.seen[0].target === 'none' ? null : L.seen[0].target } : trust.find((r) => r.kind === 'seen') ?? null;
  const seenIdx = firstSeen ? steps.findIndex((s) => s.head === (firstSeen.head ?? null)) : null;
  // the anchor the first 1.9.0 start wrote after an upgrade from leeway-mcp 1.5.1 or earlier (ownerstate.js pre152Why,
  // its head in the ledger's owner_state_anchored entry): read like one an older version wrote before 1.9.0 (the 1.5.3
  // hop), not as one since 1.9.0. Never after an owner-state reset
  const upgraded = (i) => i === 0 && steps[0].r.kind === 'anchor' && steps[0].r.upgradedFromPre152 === true && steps[0].r.onUsedLedger === true && L.reset == null;
  const since190 = (i) => !upgraded(i) && (steps[i].r.probation === true || seenIdx === -1 || (seenIdx != null && i > seenIdx));
  const sameKey = (a, b) => a?.owner?.mode === 'key' && b?.owner?.mode === 'key' && a.owner.key === b.owner.key;
  // an anchor that is not a fresh state folder's first start: after an owner-state reset (the ledger records one), or on
  // a ledger that already had entries
  const tainted = (r) => r.kind === 'anchor' && (r.onUsedLedger === true || L.reset != null);
  const resetBound = () => { let b = DEFAULT_STATE; for (const x of L.bounds) { const s = boundState(x); if (s) b = stricterOf(b, s); } return b; };

  const cls = new Array(steps.length).fill(null), origin = new Array(steps.length).fill(-1);
  // `lockKeys` (1.15, ownerstate.js policyLocksOf): the owner keys that were in force and not on probation at some step,
  // and the key in force when it is not on probation now: the keys whose policy locks count
  const lockKeys = new Set();
  let bound = null, tgBefore = null, boundKeyOrigin = -1;
  for (let i = 0; i < steps.length; i++) {
    const { r, s } = steps[i];
    const prev = i > 0 ? steps[i - 1].s : null;
    const via = r.proof?.via ?? r.via;
    // a decision of the Telegram owner chat anchored before the probation began (and still that chat)
    const tgCounts = (t) => Boolean(bound) && tgBefore != null && t === tgBefore;
    let c = null;
    if (s.owner.mode === 'key') {
      if (sameKey(prev, s)) { c = cls[i - 1]; origin[i] = origin[i - 1]; } else {
        origin[i] = i;
        if (r.kind === 'anchor') {
          if (!tainted(r)) c = { label: 'confirmed', via: 'first-start', probation: false, legacy: false, origin: 'anchor' };
          else { const since = since190(i); c = { label: 'unconfirmed', via: null, probation: since || PROBATION_FOR_KEYS_ADOPTED_BEFORE_190, legacy: !since, origin: L.reset != null ? 'anchor-reset' : upgraded(i) ? 'anchor-upgraded' : 'anchor-used' }; }
        } else if (r.kind === 'adopted') {
          const since = since190(i); c = { label: 'unconfirmed', via: null, probation: since || PROBATION_FOR_KEYS_ADOPTED_BEFORE_190, legacy: !since, origin: 'adopted' };
        } else if (r.kind === 'confirmed' && via === 'telegram') {
          // a key a Telegram owner chat confirmed: confirmed, unless that chat was paired after a key on probation
          c = bound && !tgCounts(prev.telegram) ? { label: 'unconfirmed', via: null, probation: true, legacy: false, origin: cls[i - 1]?.origin ?? 'confirmed' } : { label: 'confirmed', via: 'telegram', probation: false, legacy: false, origin: 'confirmed' };
        } else if (r.kind === 'confirmed' && prev?.owner?.mode === 'key') {
          // a key change confirmed with the previous owner key: the new key is what the previous one was
          c = { ...cls[i - 1], rotated: true };
        } else if (r.kind === 'tightened' && prev?.owner?.mode === 'opt-out') {
          const since = since190(i); c = { label: 'unconfirmed', via: null, probation: since || PROBATION_FOR_KEYS_ADOPTED_BEFORE_190, legacy: !since, origin: 'tightened' };
        } else c = { label: 'unconfirmed', via: null, probation: false, legacy: false, origin: r.kind };
      }
    }
    // the probation bound, over the whole chain: what was in force before the key appeared (for an anchor after a reset or
    // on a used ledger: the defaults and the strictest limits the ledger recorded), then every later step made only
    // stricter. Only a decision of a Telegram owner chat anchored before the probation began applies as it is. The owner
    // key stays the one on probation through a removal or the opt-out (not applied); a swap moves it to the new key
    if (bound) {
      if (r.kind === 'confirmed' && via === 'telegram' && tgCounts(prev.telegram)) {
        if (s.owner.mode === 'key' && c && !c.probation) { bound = null; tgBefore = null; boundKeyOrigin = -1; } else bound = { ...s, owner: s.owner.mode === 'key' ? s.owner : bound.owner, telegram: s.telegram ?? null };
      } else {
        const keyNow = s.owner.mode === 'key' ? s.owner : bound.owner;
        if (s.owner.mode === 'key' && !sameKey(bound, s)) boundKeyOrigin = i;
        bound = { ...stricterKeep(bound, s), owner: keyNow, telegram: s.telegram ?? null };
      }
    } else if ((c?.probation && origin[i] === i) || (i === 0 && tainted(r) && since190(0))) {
      tgBefore = i === 0 ? null : prev.telegram ?? null;
      bound = { ...stricterKeep(i === 0 ? resetBound() : prev, s), owner: s.owner, telegram: s.telegram ?? null };
      boundKeyOrigin = s.owner.mode === 'key' ? i : -1;
    }
    if (bound && c && !c.probation) c = { ...c, label: 'unconfirmed', via: null, probation: true, legacy: false };
    cls[i] = c;
    if (c && !c.probation && s.owner.mode === 'key' && typeof s.owner.key === 'string') lockKeys.add(s.owner.key);
  }

  const last = steps.length - 1;
  const owner = bound ? bound.owner : acc.owner;
  const keyKept = Boolean(bound) && owner.mode === 'key' && acc.owner.mode !== 'key';
  const tgPairedAfter = Boolean(bound) && Boolean(acc.telegram) && acc.telegram !== tgBefore;
  const tgCountsNow = !bound || (tgBefore != null && acc.telegram === tgBefore);
  if (owner.mode !== 'key') {
    if (!bound) return none(acc.owner.mode === 'opt-out' ? 'no owner key (LEEWAY_UNKEYED_OWNER=agent-can-approve: anything running as this OS user can approve)' : 'no owner key', { lockKeys: [...lockKeys] });
    // a state anchored after a reset (or on a used ledger) without an owner key: its limits stay bounded
    return none(`no owner key; the owner state was anchored ${L.reset != null ? 'after an owner-state reset' : 'on a ledger that already had entries'}, so its limits and chains are bounded by Leeway's defaults and the strictest limits the ledger recorded${tgPairedAfter ? ', and the Telegram owner chat anchored with it decides only within them' : ''}`, { probation: !declared, telegramPairedAfterKey: tgPairedAfter, telegramCounts: tgCountsNow, shadow: declared ? null : bound, lockKeys: [...lockKeys] });
  }
  const key = owner.key;
  const kOrig = keyKept ? boundKeyOrigin : origin[last];
  let c = (keyKept ? cls[boundKeyOrigin] : cls[last]) ?? { label: 'unconfirmed', via: null, probation: true, legacy: false, origin: 'adopted' };
  if (bound && !c.probation) c = { ...c, label: 'unconfirmed', via: null, probation: true, legacy: false };
  const base = steps[kOrig]?.head ?? null;
  let label = c.label, via = c.via, probation = Boolean(bound) || c.probation, confirmedAt = null;
  const confirmable = Boolean(bound) && !keyKept && tgBefore != null && acc.telegram === tgBefore;
  if (probation && confirmable) {
    const ok = trust.filter((r) => r.kind === 'key_confirmed' && r.key === key && r.base === base && CONFIRMATION_CHANNELS.includes(r.via) && CONFIRMERS[r.via]?.verify(r, { acc, base, tgBefore, ledger: L, e }));
    if (ok.length) { label = 'confirmed'; via = ok[0].via; probation = false; confirmedAt = ok[0].at ?? null; bound = null; }
  }
  const out = {
    label: declared ? 'self-declared' : label, basis: label, via, probation: probation && !declared, legacy: Boolean(c.legacy) && label === 'unconfirmed' && !probation, selfDeclared: declared,
    key, fingerprint: fp(key), origin: c.origin, rotated: Boolean(c.rotated), since: steps[kOrig]?.r.at ?? null, base,
    telegramAnchored: Boolean(acc.telegram), telegramPairedAfterKey: probation && tgPairedAfter, telegramCounts: !probation || tgCountsNow,
    confirmable: probation && confirmable, confirmedAt, keyKept: probation && keyKept, shadow: probation && !declared ? bound : null,
  };
  if (!out.probation) lockKeys.add(key);
  out.lockKeys = [...lockKeys];
  out.text = trustText(out);
  return out;
}

const ORIGIN_TEXT = {
  adopted: 'was adopted after Leeway\'s first start with no owner key or Telegram owner chat to confirm it',
  'anchor-reset': 'was anchored after an owner-state reset',
  'anchor-used': 'was anchored on a ledger that already had entries (the owner state was started over)',
  'anchor-upgraded': 'was there at the first start after an upgrade from leeway-mcp 1.5.1 or earlier (anchored on a ledger no newer version had written to)',
  tightened: 'was added after the LEEWAY_UNKEYED_OWNER opt-out',
};
/** One line for a trust view: what the label means, for doctor, my_budget, the cards and the start log. */
export function trustText(t) {
  if (!t || !t.key) return t?.text ?? 'no owner key';
  const k = `owner key ${t.fingerprint}`;
  if (t.label === 'self-declared') return `self-declared (${OWNER_ENV}=${OWNER_SELF}): ${k} may be the agent's own; nothing is held for an unconfirmed key, so the limits are a record of what the agent did, not a lock against it`;
  if (t.label === 'confirmed' && t.via === 'telegram') return `confirmed: ${k} was confirmed in a Telegram owner chat anchored before it appeared${t.confirmedAt ? ` (${String(t.confirmedAt).slice(0, 16).replace('T', ' ')} UTC)` : ''}`;
  if (t.label === 'confirmed') return `confirmed (first start): ${k} existed before Leeway first ran on this state folder${t.rotated ? ' (or replaced such a key with its signature)' : ''}. Leeway cannot tell who created it before that`;
  if (t.probation) {
    const way = t.confirmable
      ? 'until it is confirmed in the Telegram owner chat, which was anchored before the key appeared (its Confirm button; Leeway sends it at start)'
      : 'and nothing on this machine can confirm it: it stays on probation until you run `leeway-mcp setup` yourself on a fresh state folder, or declare LEEWAY_OWNER=self if the agent may be its own owner';
    return `unconfirmed (probation): ${k} ${ORIGIN_TEXT[t.origin] ?? 'appeared with nothing that existed before it to confirm it'}, so Leeway cannot tell whether you or the agent created it. It approves and tightens; nothing it loosens applies (limits, chains, large grants and sessions, mandates, tool mappings, the micro daily cap), ${way}${t.telegramPairedAfterKey ? '. The Telegram owner chat was paired after the key appeared: it cannot confirm the key, and its decisions are bounded the same way' : ''}${t.keyKept ? '. A removal of the key (or the opt-out) recorded while it was on probation is not applied' : ''}`;
  }
  // a key from before the first 1.9.0 start the ledger records: what an upgraded install has, and also what a ledger that
  // lost its owner_trust_seen entry shows, so the label claims no more than that (hands-on review 1.9.0c, P3)
  if (t.legacy && t.origin === 'anchor-upgraded') return `unconfirmed: ${k} ${ORIGIN_TEXT[t.origin]} with nothing to confirm it, so it is not put on probation and keeps working, as on an install that ran 1.5.2 to 1.8.x before 1.9.0. If you did not upgrade from such a version, the ledger, its head copies and the owner state were replaced together; if you did not create the key, the agent is the owner (docs/AGENT_PROOF.md)`;
  if (t.legacy) return `unconfirmed: ${k} ${t.origin === 'adopted' ? 'was adopted before 1.9.0' : ORIGIN_TEXT[t.origin] ?? 'appeared before 1.9.0'} with nothing to confirm it, before the first 1.9.0 start this ledger records (its owner_trust_seen entry), so it is not put on probation and keeps working. Expected on an install upgraded from a Leeway older than 1.9.0; on one that never ran an older version, the ledger lost that entry. If you did not create the key, the agent is the owner (docs/AGENT_PROOF.md)`;
  return `unconfirmed: ${k} ${ORIGIN_TEXT[t.origin] ?? 'was adopted'} with nothing to confirm it. It keeps working; if you did not create it, the agent is the owner (docs/AGENT_PROOF.md)`;
}

/**
 * The state in force on probation: the stricter of the probation bound (`shadow`) and the effective state of `ev`
 * (evaluateOwnerState), with ev's Telegram owner chat and its owner key (the bound's key when ev has none: a removal or
 * the opt-out recorded on probation is not applied).
 */
export const probationEffective = (t, ev) => (t?.shadow ? { ...stricterKeep(t.shadow, ev.effective), owner: ev.effective.owner.mode === 'key' ? ev.effective.owner : t.shadow.owner } : ev.effective);

/** A trust view without the state it carries (for my_budget, statements, exports and webhooks). */
export const trustView = (t) => (t ? { label: t.label, ...(t.via && { via: t.via }), probation: Boolean(t.probation), ...(t.legacy && { adopted_before_190: true }), ...(t.key && { key_fingerprint: t.fingerprint }), ...(t.selfDeclared && { declared: `${OWNER_ENV}=${OWNER_SELF}` }), ...(t.confirmable && { confirm_in: 'telegram' }), ...(t.telegramPairedAfterKey && { telegram_paired_after_key: true }), text: t.text } : null);

/** Why execution is off when LEEWAY_EXECUTION is on and the probation bound keeps it off (the refusal, doctor). */
export const PROBATION_EXECUTION_OFF = 'LEEWAY_EXECUTION is on here, but the owner state is on probation and its bound keeps execution off (a state anchored after an owner-state reset, or on a ledger that already had entries, is bounded by Leeway\'s defaults, where execution is off). It stays off until probation is lifted: docs/AGENT_PROOF.md, "What lifts probation"; `leeway-mcp doctor` says why';

/**
 * Applies the owner state `ev` (evaluateOwnerState) with its trust: on probation the owner, limits and chains in force are
 * bound (probationEffective) and the probation checks are switched on (probation.js). `limits` false (CLI commands): only
 * the owner part, as applyOwnerState. Returns the trust.
 */
export function applyOwnerStateWithTrust(ev, { limits = true } = {}) {
  let t = null;
  try { t = ownerTrust({ records: ev.records }); } catch { t = null; }
  applyOwnerState(t?.shadow ? { ...ev, effective: probationEffective(t, ev) } : ev, { limits });
  // execution off by the probation bound (Leeway's defaults for a state anchored after a reset or on a used ledger): the
  // refusal says so, not LEEWAY_EXECUTION=off (wallet.js executionOffText)
  if (limits && t?.shadow && execution.offBy && t.shadow.execution?.enabled !== true) execution.offBy = PROBATION_EXECUTION_OFF;
  setOwnerTrust(t ? { ...trustView(t) } : null, t?.probation ? {
    perTxUsd: (agentId = null) => probationPerTx(agentId),
    dailyProblem: (usd, agentId = null) => probationDailyProblem(usd, agentId),
    telegramCounts: t.telegramCounts === true,
  } : null);
  return t;
}

/**
 * Whether an owner alert of `kind` for key `key` is due: none went out in the last 24 hours as the ledger records it
 * (owner_alert_sent entries, written by noteAlerted after a send that reached a channel). A time in the future mutes
 * nothing, and records in the trust file are not read (hands-on review 1.9.0, P2-2). `record` is ignored (older callers).
 * This is deduplication, not proof that an alert went out: the ledger has no secret, so anything running as this OS user
 * can append an owner_alert_sent entry and mute the next day's alert (hands-on review 1.9.0 round 2, P3-1; AGENT_PROOF.md
 * lists it). The start-log WARNING, the doctor row, the MCP owner_notice and the radar digest line do not depend on it.
 */
export function alertDue(kind, key, { now = Date.now() } = {}) {
  const last = readLedgerTrust().alerted.filter((x) => x.target === key && x.reason === kind && x.at != null && x.at <= now).map((x) => x.at).sort((a, b) => b - a)[0];
  return !(last != null && now - last < ALERT_EVERY_MS);
}
/** Records in the ledger that an owner alert of `kind` for key `key` reached a channel (call it after the send). */
export const noteAlerted = (kind, key, now = Date.now()) => Boolean(recordEvent('owner_alert_sent', { target: key, reason: kind }, now));

/** The Telegram owner chat's message asking to confirm an unconfirmed owner key: {text, parse_mode, reply_markup}. */
export function keyConfirmMessage(t, { now = Date.now() } = {}) {
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const issued = Math.floor(now / 1000).toString(36);
  const tag = confirmTag(t.key, t.base, issued), id = keyTag(t.key);
  const text = [
    `<b>Leeway · confirm your owner key</b>  <code>${esc(t.fingerprint)}</code>`,
    `An owner key appeared on this machine${t.since ? ` at ${esc(String(t.since).slice(0, 16).replace('T', ' '))} UTC` : ''} with nothing to confirm it. Leeway cannot tell whether you or the agent created it.`,
    t.probation ? 'Until you confirm it, it is on probation: it approves and tightens, but cannot loosen limits, chains, large grants or the micro daily cap.' : 'It works, but every statement calls it unconfirmed until you confirm it.',
    '',
    'Compare the fingerprint with `leeway-mcp owner-key show`, run yourself in your own terminal. Confirm only if you created this key.',
    'If you did not: press "Not mine" (this message then confirms nothing), stop the agent and see docs/AGENT_PROOF.md.',
    `These buttons count for ${Math.round(KEY_CONFIRM_TTL_MS / 3600_000)} hours.`,
  ].join('\n');
  return { text, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ I created this key: confirm it', callback_data: `kc:${id}:${tag}:${issued}` }], [{ text: '✕ Not mine', callback_data: `kn:${id}:${tag}:${issued}` }]] } };
}

/**
 * A press on a key confirmation button in the Telegram owner chat (telegram.js): `op` kc (confirm) or kn (not mine),
 * `issued` the message's issue time (base 36 seconds). Confirm counts only in a Telegram owner chat anchored before the
 * key appeared, within KEY_CONFIRM_TTL_MS of the message and when "Not mine" was not pressed on it: it writes the
 * owner_key_confirmed ledger entry first, then the key_confirmed record with the Telegram attestation, and applies it.
 * "Not mine" records owner_key_disowned and voids the message's Confirm: a press can never loosen by saying no. Returns
 * the note shown to the owner.
 */
export function decideKeyByTelegram(op, id, tag, { issued = '', by = 'telegram', now = Date.now(), file = trustFile, evaluate, apply = applyOwnerStateWithTrust } = {}) {
  return withLock(() => {
    const ev = evaluate();
    const t = ownerTrust({ records: ev.records });
    if (!t.key || keyTag(t.key) !== id) return 'This owner key is not the one in force any more: see `leeway-mcp owner-key show`';
    const at = /^[0-9a-z]{1,10}$/.test(String(issued)) ? parseInt(issued, 36) * 1000 : NaN;
    if (!Number.isFinite(at)) return 'This button is from an older message: use the latest one';
    if (tag !== confirmTag(t.key, t.base, issued)) return 'This button does not match the owner key in force: use the latest message';
    if (now - at > KEY_CONFIRM_TTL_MS || at - now > 300_000) return 'This button expired: the next server start sends a new message (at most once a day)';
    const acc = ev.recorded?.accepted ?? ev.accepted;
    if (!acc?.telegram || acc.telegram !== telegramIdentity() || !telegramTrustedNow()) return 'Not authorised: this bot or chat is not the Telegram owner chat Leeway anchored';
    const target = `${id}-${tag}`;
    if (op === 'kn') {
      recordEvent('owner_key_disowned', { target, by, reason: `the Telegram owner chat says it did not create owner key ${t.fingerprint}` }, now);
      return `Recorded: you did not create owner key ${t.fingerprint}. It stays unconfirmed${t.probation ? ' and on probation' : ''}, and this message confirms nothing any more. Stop the agent, then see docs/AGENT_PROOF.md`;
    }
    if (t.basis === 'confirmed') return `Owner key ${t.fingerprint} is confirmed already`;
    if (!t.confirmable) return `Not confirmed: ${t.telegramPairedAfterKey ? 'this Telegram owner chat was paired after owner key ' + t.fingerprint + ' appeared, so whoever held the key could have paired it' : 'nothing that existed before owner key ' + t.fingerprint + ' appeared can confirm it'}. It stays on probation until you run \`leeway-mcp setup\` yourself on a fresh state folder, or declare LEEWAY_OWNER=self (docs/AGENT_PROOF.md)`;
    if (readLedgerTrust().disowned.some((x) => x.target === target)) return 'Not confirmed: "Not mine" was pressed on this message. If you did create the key, wait for the next message (the next server start sends it)';
    const sig = tgAttest(keyConfirmPayload({ key: t.key, base: t.base, telegram: acc.telegram, issued }));
    if (!sig) return 'Not authorised: no Telegram bot token in this process';
    // the ledger entry first: without it the record below confirms nothing (CONFIRMERS.telegram.verify)
    const entry = recordEvent('owner_key_confirmed', { target, by, reason: `sig ${sigDigest(sig)}: owner key ${t.fingerprint} confirmed in the Telegram owner chat` }, now);
    if (!entry) return 'Not confirmed: the ledger entry could not be written. Nothing changed; press again';
    appendTrust({ v: 2, at: new Date(now).toISOString(), kind: 'key_confirmed', key: t.key, base: t.base, issued, via: 'telegram', telegram: acc.telegram, sig, by: String(by).slice(0, 64) }, file);
    try { apply(evaluate()); } catch { /* applied at the next start */ }
    return `✅ Owner key ${t.fingerprint} confirmed: ${t.probation ? 'probation is lifted' : 'it is labelled confirmed'}. Held changes still need their own confirmation`;
  });
}
