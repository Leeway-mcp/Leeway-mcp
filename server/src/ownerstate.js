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
// row, an `owner_state_anchored` ledger entry and a Telegram message when the ledger already has entries). OS-user or
// container isolation is the boundary (docs/ISOLATION.md, docs/AGENT_PROOF.md).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { policy, recordEvent, stateFiles, HWM_ON } from './policy.js';
import { execution } from './wallet.js';
import { CHAINS } from './data.js';
import { readAnchors, writeOwnerCopy } from './anchorstore.js';
import {
  configuredOwnerKeyB64, unkeyedOptOutConfiguredNow, parseOwnerPublicKey, setTrustedOwner, ownerKeyFingerprint, UNKEYED_ENV, UNKEYED_VALUE,
} from './owner.js';

const env = process.env;
const ledgerLog = stateFiles.ledgerLog;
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
  intentDailyCapUsd: 'LEEWAY_INTENT_DAILY_CAP_USD',
};
const NEW_RECIPIENT_ORDER = ['deny', 'approve', 'off']; // strictest first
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
    if (x != null && (y == null || y > x)) out.push(`${name} ${x} -> ${y ?? 'unset'}`);
  }
  if (la.requireApproval && !lb.requireApproval) out.push('LEEWAY_REQUIRE_APPROVAL true -> false');
  for (const [n, v] of Object.entries(la.counterpartyLimits ?? {})) {
    const w = lb.counterpartyLimits?.[n];
    if (w == null || w > v) out.push(`LEEWAY_COUNTERPARTY_LIMITS ${n} $${v} -> ${w == null ? 'none' : `$${w}`}`);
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

/** The state in force while `b` (configured) waits for confirmation against `a` (anchored): the stricter of each part. */
export function stricterOf(a, b) {
  const la = a.limits ?? {}, lb = b.limits ?? {};
  const lim = {};
  for (const k of Object.keys(LOWER)) {
    if (la[k] == null && lb[k] == null) continue;
    lim[k] = la[k] == null ? lb[k] : lb[k] == null ? la[k] : Math.min(la[k], lb[k]);
  }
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

const validState = (s) => s && typeof s === 'object' && s.owner && ['key', 'strict', 'opt-out'].includes(s.owner.mode)
  && (s.owner.mode !== 'key' || Boolean(parseOwnerPublicKey(s.owner.key))) && s.limits && typeof s.limits === 'object' && s.execution && typeof s.execution === 'object';
/** What an owner signs (or the Telegram owner chat attests) to confirm or reject a held change. */
export const changePayload = (r, decision = 'confirm') => ({ t: 'leeway-owner-change', v: 1, decision, change: r.change, from: r.from, to: r.to });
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
// The first owner key of an install that has no key and no Telegram owner chat (nothing else may loosen with it)
const adoptable = (acc, s) => acc.owner.mode === 'strict' && acc.telegram == null && s.owner.mode === 'key';

/** Reads the owner state file: its records, and lines that could not be read. */
export function readRecords(file = ownerStateFile) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { records: [], bad: e.code === 'ENOENT' ? 0 : 1, missing: e.code === 'ENOENT' }; }
  const records = []; let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && typeof r === 'object' && !Array.isArray(r)) records.push(r); else bad++; } catch { bad++; }
  }
  return { records, bad, missing: false };
}

/**
 * Folds owner state records, in order: the first anchor is the baseline; a tightening, an adoption (see adoptable), an
 * unprotected change (opt-out anchored) or a proven confirmation moves it; anything else is ignored (and listed).
 */
export function fold(records, { tgNow = telegramIdentity() } = {}) {
  let acc = null, accHash = null, anchor = null;
  const held = new Map(), rejected = new Set(), ignored = [], history = [];
  const take = (r, s, how) => { acc = s; accHash = stateHash(s); history.push({ at: r.at, how, hash: accHash, change: r.change ?? null, via: r.via ?? null }); };
  for (const r of records) {
    const s = r.state;
    if (r.kind === 'anchor') { if (!acc && validState(s)) { anchor = r; take(r, s, 'anchored'); } else if (acc) ignored.push({ r, why: 'a second anchor' }); continue; }
    if (r.kind === 'held' && typeof r.change === 'string') { held.set(r.change, r); continue; }
    if (!acc) { ignored.push({ r, why: 'before the anchor' }); continue; }
    if (r.kind === 'rejected') { if (r.from === accHash && proofOk(acc, changePayload(r, 'reject'), r.proof, tgNow)) rejected.add(r.change); else ignored.push({ r, why: 'an unproven rejection' }); continue; }
    if (!validState(s) || r.from !== accHash || stateHash(s) !== r.to) { ignored.push({ r, why: 'does not follow the anchored state' }); continue; }
    if (r.kind === 'tightened' && !looser(acc, s).length) take(r, s, 'tightened');
    else if (r.kind === 'adopted' && adoptable(acc, s) && !looser({ ...acc, owner: s.owner }, s).length) take(r, s, 'adopted');
    else if (r.kind === 'unprotected' && acc.owner.mode === 'opt-out' && s.owner.mode === 'opt-out') take(r, s, 'unprotected');
    else if (r.kind === 'confirmed' && r.change === changeId(r.from, r.to) && proofOk(acc, changePayload(r), r.proof, tgNow)) take(r, s, `confirmed (${r.proof.via === 'owner' ? 'owner key' : 'Telegram owner chat'})`);
    else ignored.push({ r, why: `an unproven ${r.kind ?? 'record'}` });
  }
  return { accepted: acc, acceptedHash: accHash, anchor, held, rejected, ignored, history };
}

function appendRecord(r, file = ownerStateFile) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(r) + '\n', { mode: 0o600 });
}
const ledgerEntries = () => { try { return fs.statSync(ledgerLog).size > 0; } catch { return false; } };

/**
 * Compares the configured owner state with the anchored one. `write` (the server at start, and after a confirmation):
 * anchors, records tightenings and held changes, writes ledger entries. Without `write` (doctor, CLI commands) it only
 * reads. Returns {accepted, configured, effective, held: [{change, items, from, to, state, rejected}], notes, warnings,
 * newlyHeld, anchoredNow, records}.
 */
export function evaluateOwnerState({ write = false, now = Date.now(), file = ownerStateFile } = {}) {
  const cur = configuredState();
  const curHash = stateHash(cur);
  let { records, bad, missing } = readRecords(file);
  const notes = [], warnings = [];
  const at = new Date(now).toISOString();
  // the copy outside the state folder (default ledger only): a missing or emptied owner state file is restored from it
  const copy = HWM_ON ? readAnchors(ledgerLog).owner : null;
  if ((!records.length || !records.some((r) => r.kind === 'anchor')) && copy?.records?.some((r) => r?.kind === 'anchor')) {
    warnings.push(`the owner state file ${file} was ${missing ? 'deleted' : 'emptied or replaced'}; Leeway restored it from its copy outside the state folder. If you did not do this, something running as your OS user (the agent?) tried to reset what the owner set up`);
    records = copy.records;
    if (write) { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 }); recordEvent('owner_state_restored', { reason: `owner state file ${missing ? 'deleted' : 'replaced'}; restored from the copy outside the state folder` }); } catch { /* reported by doctor */ } }
  }
  if (bad) warnings.push(`${bad} line(s) of ${file} cannot be read and were ignored`);
  let f = fold(records);
  let anchoredNow = false, newlyHeld = [];
  // a record this process only computed (it does not write: doctor, CLI commands) is marked, so doctor can tell what the
  // server recorded from what its own settings would change
  const add = (r) => { if (write) appendRecord(r, file); records.push(write ? r : { ...r, computedHere: true }); };
  if (!f.accepted) {
    const used = ledgerEntries();
    anchoredNow = true;
    add({ v: 1, at, kind: 'anchor', state: cur, hash: curHash, ...(used && { onUsedLedger: true }) });
    if (used) {
      warnings.push(`the owner state was anchored now, on a ledger that already has entries: the first start of leeway-mcp 1.5.2 or later, or the owner state file was deleted (if you did not reset it, something running as your OS user did). Anchored: ${describe(cur)}`);
      if (write) recordEvent('owner_state_anchored', { reason: `anchored on a ledger with entries: ${describe(cur)}`.slice(0, 160) });
    } else notes.push(`owner state anchored: ${describe(cur)}`);
    f = fold(records);
  }
  let acc = f.accepted;
  if (stateHash(acc) !== curHash) {
    let items = looser(acc, cur);
    if (items.length && adoptable(acc, cur)) {
      const s = { ...acc, owner: cur.owner };
      add({ v: 1, at, kind: 'adopted', from: stateHash(acc), to: stateHash(s), state: s });
      warnings.push(`the first owner key (${fp(cur.owner.key)}) was accepted without confirmation: this install had no owner key and no Telegram owner chat, so nothing can tell whether you or the agent created it. If you did not run \`leeway-mcp owner-key init\`, the agent is the owner now: see docs/AGENT_PROOF.md`);
      if (write) recordEvent('owner_key_anchored', { reason: `first owner key ${fp(cur.owner.key)} accepted (no owner key or Telegram owner chat to confirm it)` });
      f = fold(records); acc = f.accepted; items = looser(acc, cur);
    }
    if (!items.length) { if (stateHash(acc) !== curHash) { add({ v: 1, at, kind: 'tightened', from: stateHash(acc), to: curHash, state: cur }); f = fold(records); acc = f.accepted; } }
    else if (acc.owner.mode === 'opt-out' && cur.owner.mode === 'opt-out') {
      add({ v: 1, at, kind: 'unprotected', from: stateHash(acc), to: curHash, state: cur });
      warnings.push(`applied without confirmation because ${UNKEYED_ENV}=${UNKEYED_VALUE} is anchored (nothing is protected): ${items.join('; ')}`);
      f = fold(records); acc = f.accepted;
    } else {
      const from = stateHash(acc), id = changeId(from, curHash);
      if (!f.held.has(id)) {
        const r = { v: 1, at, kind: 'held', change: id, from, to: curHash, state: cur, items };
        add(r); newlyHeld.push(r); f = fold(records);
        if (write) recordEvent('owner_change_held', { target: id, reason: items.join('; ').slice(0, 160) });
      }
    }
  }
  const cfgHash = curHash;
  const held = [...f.held.values()].filter((r) => r.from === f.acceptedHash && r.to === cfgHash).map((r) => ({ change: r.change, at: r.at, items: looser(f.accepted, r.state), from: r.from, to: r.to, state: r.state, rejected: f.rejected.has(r.change), ...(noConfirmer(f.accepted) && { noConfirmer: true }) }));
  const effective = held.length ? stricterOf(f.accepted, cur) : cur;
  if (write && HWM_ON) writeOwnerCopy(ledgerLog, records);
  // every held change recorded against the anchored state, whatever settings this process has (doctor runs with the
  // terminal's settings, not the MCP client's)
  const recordedHeld = [...f.held.values()].filter((r) => !r.computedHere && r.from === f.acceptedHash && validState(r.state)).map((r) => ({ change: r.change, at: r.at, items: looser(f.accepted, r.state), from: r.from, to: r.to, state: r.state, rejected: f.rejected.has(r.change), ...(noConfirmer(f.accepted) && { noConfirmer: true }) }));
  return { accepted: f.accepted, acceptedHash: f.acceptedHash, anchor: f.anchor, configured: cur, effective, held, recordedHeld, notes, warnings, newlyHeld, anchoredNow, ignored: f.ignored, history: f.history, file };
}

/** One line for a state: owner, Telegram, the main limits, execution. */
export function describe(s) {
  const o = s.owner.mode === 'key' ? `owner key ${fp(s.owner.key)}` : s.owner.mode === 'opt-out' ? `no owner key, ${UNKEYED_ENV}=${UNKEYED_VALUE}` : 'no owner key';
  const l = s.limits ?? {};
  return `${o} · Telegram owner chat ${s.telegram ? 'on' : 'none'} · $${l.perTxLimitUsd}/tx, $${l.dailyLimitUsd}/day, micro $${l.microAllowanceUsd}, approval ${l.requireApproval ? 'required' : 'off'} · execution ${s.execution?.enabled ? (s.execution.chains.join(', ') || 'no chain') : 'off'}`;
}
// nothing anchored can confirm a change: no owner key and no Telegram owner chat (a strict install without either)
const noConfirmer = (acc) => acc.owner.mode !== 'key' && acc.telegram == null;
const NO_CONFIRMER = (id) => `nothing on this install can confirm it (no owner key and no Telegram owner chat were anchored). If you made this change: run \`leeway-mcp owner-key init\` yourself (it is accepted as the first owner key, with a WARNING and a ledger entry), restart your MCP client, then confirm the change with \`leeway-mcp owner-key confirm <id>\` (\`owner-key changes\` lists it), or set the old value back; if you did not, something running as your OS user (the agent?) changed Leeway's settings (${id}): see docs/AGENT_PROOF.md`;
const HOW_TO_CONFIRM = (id) => `if you made this change, confirm it with \`leeway-mcp owner-key confirm ${id}\` (your owner passphrase) or the button in the Telegram owner chat, then restart your MCP client; if you did not, something running as your OS user (the agent?) changed Leeway's settings: see docs/AGENT_PROOF.md`;
/** The startup and doctor lines for held changes. */
export const heldLine = (h) => `owner change ${h.change} HELD (not applied${h.rejected ? '; rejected in the Telegram owner chat' : ''}): ${h.items.join('; ')}. Leeway keeps the anchored settings; ${h.noConfirmer ? NO_CONFIRMER(h.change) : HOW_TO_CONFIRM(h.change)}`;

/**
 * Applies an evaluation: the anchored owner key is the one trusted (a held key change or removal leaves it in force), a held
 * opt-out is not honoured, a held Telegram change makes Telegram presses count for nothing, and the limits and chains in
 * force are the stricter of anchored and configured. `limits` false (CLI commands): only the owner part.
 */
export function applyOwnerState(ev, { limits = true } = {}) {
  const eff = ev.effective;
  const keyHeld = ev.held.some((h) => h.items.some((i) => /owner key|UNKEYED/.test(i)));
  const why = keyHeld ? `owner change ${ev.held[0].change} is held (${ev.held[0].items.filter((i) => /owner key|UNKEYED/.test(i)).join('; ')}): ${HOW_TO_CONFIRM(ev.held[0].change)}` : null;
  const anchoredKey = eff.owner.mode === 'key' ? eff.owner.key : null;
  const fromAnchor = anchoredKey && anchoredKey !== configuredOwnerKeyB64();
  setTrustedOwner({
    key: anchoredKey,
    optOut: eff.owner.mode === 'opt-out',
    from: fromAnchor ? `the owner state anchored in ${ev.file} (${fp(anchoredKey)})` : null,
    held: why,
    telegram: (ev.configured.telegram ?? null) === (eff.telegram ?? null),
  });
  if (!limits) return;
  for (const k of Object.keys(LOWER)) if (eff.limits[k] != null && k in policy) policy[k] = eff.limits[k];
  policy.requireApproval = eff.limits.requireApproval;
  policy.counterpartyLimits = Object.assign(Object.create(null), eff.limits.counterpartyLimits);
  policy.allowlist = [...eff.limits.allowlist];
  policy.denylist = [...eff.limits.denylist];
  policy.newRecipient = eff.limits.newRecipient;
  execution.enabled = eff.execution.enabled;
  execution.chains.splice(0, execution.chains.length, ...execution.chains.filter((c) => eff.execution.chains.includes(c)));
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
/** Held changes: this process's own differences and the ones a server recorded, once each. */
export const allHeld = (ev) => [...ev.held, ...(ev.recordedHeld ?? []).filter((r) => !ev.held.some((x) => x.change === r.change))];
/**
 * Confirms (or rejects) a held change: `signer` is the anchored owner key's private key (CLI) or 'telegram' (the server,
 * for a press in the owner chat). Appends the record and a ledger entry; the caller re-evaluates and applies.
 */
export function decideChange(id, { signer, by = 'cli', decision = 'confirm', ev = evaluateOwnerState(), now = Date.now(), file = ownerStateFile } = {}) {
  const h = heldChange(ev, id);
  const payload = changePayload(h, decision);
  let proof = null;
  if (signer === 'telegram') { const sig = tgAttest(payload); proof = sig && ev.accepted.telegram && ev.accepted.telegram === telegramIdentity() ? { via: 'telegram', sig } : null; }
  else if (signer && typeof signer === 'object') {
    if (ev.accepted.owner.mode !== 'key') throw new Error('no owner key is anchored: this change can only be confirmed in the Telegram owner chat');
    const pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
    if (pub !== ev.accepted.owner.key) throw new Error(`this key (${fp(pub)}) is not the anchored owner key (${fp(ev.accepted.owner.key)}): use --key-file with the anchored key's file`);
    proof = { via: 'owner', sig: crypto.sign(null, Buffer.from(canonical(payload)), signer).toString('base64') };
  }
  if (!proof) throw new Error(signer === 'telegram' ? 'this Telegram bot or chat is not the anchored owner chat' : 'a confirmation needs the anchored owner key or the anchored Telegram owner chat');
  const r = { v: 1, at: new Date(now).toISOString(), kind: decision === 'confirm' ? 'confirmed' : 'rejected', change: h.change, from: h.from, to: h.to, ...(decision === 'confirm' && { state: h.state }), via: proof.via, by: String(by).slice(0, 64), proof };
  appendRecord(r, file);
  recordEvent(decision === 'confirm' ? 'owner_change_confirmed' : 'owner_change_rejected', { target: h.change, by, reason: h.items.join('; ').slice(0, 160) });
  return { change: h.change, items: h.items, via: proof.via };
}

/** Telegram callback tag binding a button to one held change's target state. */
export const changeTag = (h) => sha(`${h.change}:${h.to}`).slice(0, 12);

// The owner key file, watched while a server runs: one created, replaced or removed meanwhile is recorded in the ledger and
// reported at once (the key itself takes effect, or is held, at the next start).
let watchSig = null;
const keySig = (f) => { try { const st = fs.statSync(f); return `${st.size}:${st.mtimeMs}:${st.ino}`; } catch { return 'none'; } };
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
