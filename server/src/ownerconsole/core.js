// Owner Console (PREVIEW) core: what Leeway does with an envelope from the owner's phone, and the state it sends back.
// No network here (link.js moves envelopes). Every command is checked in this order (docs/OWNER_CONSOLE.md), cheapest
// first, so an envelope a hostile relay made up or copied costs no disk or ledger work (hands-on review F2):
//   shape and size, kind, addressed to this machine, from a stored device key and in that device's own mailbox (cached
//   reads), this process's replay window (memory: a copy already answered is dropped), the poll's answer budget (a copy,
//   stale or already-seen envelope is dropped unverified once it is spent), the device signature, freshness (STOP: 7 days
//   either way), the persisted nonce (a cached read), the device's full check (owner signature, ledger enrollment and
//   revocation), the locked nonce claim, decryption, then the command's own checks.
// A console command can only approve or deny a pending request (approvals.js decide, with the console proof) or stop
// spending (policy.js stopSpending). There is no command that resumes, grants, opens a session, changes a limit or pairs a
// device.
import fs from 'node:fs';
import path from 'node:path';
import { machine, activeDevice, deviceKeyOf, claimNonce, nonceSeen, nextSeq, notePinFail, notePinOk, updateDevices, approveSetting, consoleDir, PIN_TRIES } from './store.js';
import { shapeProblem, freshnessProblem, stopFreshnessProblem, envelopeSigned, openBody, seal, verifyWith, decisionPayloadOf, stopPayloadOf, pinOk, unb64u, SKEW_MS, STOP_WINDOW_MS, NOTE_MAX_MS, ID_RE, STATE_MAX } from './wire.js';
import { approveRuleProblem } from './proof.js';
import { getApprovalRecord, decide, consoleApprovalRecords, consolePendingOrder, APPROVAL_ID_RE, approvalUseMin, approvalsFile } from '../approvals.js';
import { contentDigest } from '../decisions.js';
import { teamEnabled, teamRequested } from '../team.js';
// team mode for the console, as for decision links: any team setting in the environment, also one that does not load (a
// quorum without a registry, both registry settings): a console command carries no approver identity (red team RT-C5)
const teamOn = () => teamEnabled() || teamRequested();
import { ownerKeyConfigured } from '../owner.js';
import { ownerTrustNow } from '../probation.js';
import { stopSpending, spendStop, verifyLedger, report, recordConsoleEvent, ledgerApprovalRequest, ledgerFirstDecision, stateFiles, policy } from '../policy.js';
import { stateInsights, insightsSetting } from './insights.js';
import { breakerConfig, breakerSummary } from '../breaker.js';
import { evaluateOwnerState, breakerProtection, flagProtection, ownerStateFile } from '../ownerstate.js';

const STOP_REASON_MAX = 200;
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, n);
const byOf = (entry) => `console:${clean(entry.record.label, 40).replace(/[^\p{L}\p{N} ._'()-]/gu, '') || entry.record.dev.slice(0, 8)}`;

/** Revokes a console device: the ledger first (any process may: it only takes power away), then the store. */
export function revokeDevice(dev, reason = null, now = Date.now()) {
  if (!ID_RE.test(String(dev))) throw new Error('not a console device id');
  const e = recordConsoleEvent('console_revoked', { dev, reason }, now);
  let mbox = null, tok = null;
  try { updateDevices((d) => { const x0 = d.devices.find((x) => x.record?.dev === dev); mbox = x0?.record?.mbox ?? null; tok = x0?.tok ?? null; d.devices = d.devices.filter((x) => x.record?.dev !== dev); }); } catch { /* the ledger entry already counts */ }
  return { seq: e?.seq ?? null, mbox, tok };
}

/* ---------------- this process's replay window (hands-on review F2, F8) ---------------- */
// Every envelope that passed the device signature check is remembered here by (device, nonce) with how often it was
// answered: the first copy runs every check; a copy of a command that was carried out gets one more answer ('replay',
// with the outcome read back from the ledger, F8); everything else a relay hands over again is dropped with no work at all.
const WINDOW_MAX = 20_000;
const seenHere = new Map();
const hereKey = (dev, n) => `${dev}\0${n}`;
function noteHere(k, answers) { seenHere.delete(k); seenHere.set(k, answers); if (seenHere.size > WINDOW_MAX) seenHere.delete(seenHere.keys().next().value); }
/** Tests: forget this process's replay window (as a restart does). */
export const resetReplayWindow = () => seenHere.clear();
// answers that only say "no" or "already done" (expired, replay) cost a sealed reply each: a poll carries at most
// `budget.neg` of them (link.js); the rest are dropped unanswered and may be answered by a later poll

/**
 * Handles one envelope that arrived in mailbox `mbox`. Returns { drop: why } when nothing is answered (it is not from a
 * device that can act here, it is a copy already answered, or the poll's answer budget is spent), else
 * { dev, reply: { ref, kind, ok, code, message, ... } } for link.js to seal and send. `hooks.onStop(stop)` (optional): told
 * after a stop was written; `hooks.onApprove(a)`: told after a console approval was recorded (announce.js).
 * `budget` (link.js, per poll): { neg } the number of "no" answers this poll may still give.
 */
export function handleEnvelope(env, { mbox, now = Date.now(), hooks = {}, budget = null } = {}) {
  const bad = shapeProblem(env);
  if (bad) return { drop: `malformed envelope: ${bad}` };
  if (!['decision', 'stop', 'ping'].includes(env.kind)) return { drop: `a ${env.kind} envelope is not a command` };
  const m = machine();
  if (!m || env.to !== m.id) return { drop: 'addressed to another machine' };
  // routing and the signature against the stored key (cached reads only), before anything reads the ledger or writes
  const k = deviceKeyOf(env.from);
  if (!k) return { drop: `device ${env.from.slice(0, 8)}: unknown device (or revoked)` };
  if (k.mbox !== mbox) return { drop: 'arrived in another device\'s mailbox' };
  const dev = env.from;
  const hk = hereKey(dev, env.n);
  const here = seenHere.get(hk);
  // a (device, nonce) is marked here only after its signature verified: any later envelope with it is dropped, valid or
  // not, so the copy costs no signature check either
  if (here != null && here >= 2) return { drop: 'a copy of a command already answered' };
  // once the poll's answer budget is spent, an envelope that can only get a "no" or "already done" answer (a copy seen
  // here, stale, or a nonce already on disk) is dropped before its signature check: it stays unmarked and a later poll
  // with budget left answers it. Dropping is all an unauthenticated field can cause here, and a relay can drop anyway.
  if (budget && !(budget.neg > 0)) {
    const stale = env.kind === 'stop' ? stopFreshnessProblem(env, now) : freshnessProblem(env, now);
    if (here === 1 || stale || nonceSeen(dev, env.n, now)) return { drop: 'over this poll\'s answer budget' };
  }
  if (!envelopeSigned(env, k.signKey)) return { drop: 'bad device signature' };
  const out = (code, message, extra = {}) => ({ dev, reply: { ref: env.n, kind: env.kind, ok: code === 'ok', code, message, ...extra } });
  // the device's full check: owner signature in force, enrollment and revocation in the ledger (a stop is taken from an
  // enrolled device also while the ledger fails verification: store.js deviceProblem forStop)
  const full = () => {
    const d = activeDevice(dev, { forStop: env.kind === 'stop' });
    if (!d.entry) return { drop: `device ${dev.slice(0, 8)}: ${d.problem}` };
    if (d.entry.record.mbox !== mbox) return { drop: 'arrived in another device\'s mailbox' };
    return { d };
  };
  // an answer that only says "no" or "already done": within the poll's budget (checked before any disk work), once per
  // (device, nonce) in this process, and only to a device that can act now
  const answerOnly = (make) => {
    if (budget) { if (!(budget.neg > 0)) return { drop: 'over this poll\'s answer budget' }; budget.neg--; }
    noteHere(hk, 2);
    const c = full();
    return c.drop ? c : make();
  };
  // a copy seen in this process of a command that was carried out: its outcome once more, nothing done again
  if (here === 1) return answerOnly(() => replayAnswer(env, m, out, now));
  // a STOP is honoured with an iat up to 7 days off this clock (F5: a phone with a wrong or poisoned clock offset)
  const fresh = env.kind === 'stop' ? stopFreshnessProblem(env, now) : freshnessProblem(env, now);
  if (fresh) return answerOnly(() => out('expired', `the command was refused: ${fresh} (send it again)`));
  // the persisted nonce: a cached read first (a replay writes nothing); the locked claim only for a nonce not seen yet
  if (nonceSeen(dev, env.n, now)) return answerOnly(() => replayAnswer(env, m, out, now));
  const c = full();
  if (c.drop) { noteHere(hk, 2); return c; }
  const d = c.d;
  const no = (code, message, extra = {}) => { noteHere(hk, 2); return out(code, message, extra); };
  const until = env.kind === 'stop' ? Math.max(env.iat, now) + STOP_WINDOW_MS + SKEW_MS : env.exp + SKEW_MS;
  let first;
  try { first = claimNonce(dev, env.n, until, now); } catch (e) { return no('internal', `the command could not be checked (${clean(e.message, 120)}): nothing was done`); }
  if (!first) { noteHere(hk, 2); return replayAnswer(env, m, out, now); }
  noteHere(hk, 1);
  let body;
  try { body = openBody(env, m.boxPriv); } catch { return no('bad-body', 'the command could not be decrypted: nothing was done'); }
  if (!body || typeof body !== 'object') return no('bad-body', 'the command body is malformed: nothing was done');
  if (env.kind === 'ping') return out('ok', 'pong');
  if (env.kind === 'stop') return doStop(env, body, d, m, out, hooks);
  return doDecision(env, body, d, m, out, now, hooks);
}

/**
 * The answer to a command this machine had already received (hands-on review F8: the process may have died after it acted
 * and before its answer went out). Code `replay` (nothing is done again) with `outcome`, read back from the ledger, when
 * this very command was carried out: a decision whose ledger entry names this device and nonce, or a STOP while spending
 * is stopped. The phone shows the outcome instead of waiting for an answer that will never come.
 */
function replayAnswer(env, m, out, now) {
  const base = 'this command was already received once: nothing was done again';
  if (env.kind === 'stop') {
    let s = null;
    try { s = spendStop(now); } catch { s = null; }
    if (s) return out('replay', `${base}. Spending is stopped (ledger entry ${s.seq}). Only your terminal can resume it: leeway-mcp resume`, { outcome: { ok: true, code: 'ok', stop: { seq: s.seq, since: s.since } } });
    return out('replay', `${base}. Spending is not stopped now: it was resumed from your terminal since`);
  }
  if (env.kind !== 'decision') return out('replay', base);
  let p = null;
  try { const b = openBody(env, m.boxPriv); p = b?.d && typeof b.d === 'object' && b.d.n === env.n && b.d.dev === env.from ? b.d : null; } catch { p = null; }
  if (!p || typeof p.approval !== 'string' || !APPROVAL_ID_RE.test(p.approval)) return out('replay', base);
  let rec = null, cur = null;
  try { rec = ledgerFirstDecision(p.approval.toUpperCase()); } catch { rec = null; }
  try { cur = getApprovalRecord(p.approval); } catch { cur = null; }
  const status = cur?.status ?? (rec ? (rec.decision === 'approve' ? 'approved' : 'denied') : null);
  const approval = { id: cur?.id ?? p.approval.toUpperCase(), status };
  if (rec?.console && rec.console.dev === env.from && rec.console.n === env.n) return out('replay', `${base}. Its outcome, from the ledger: request ${approval.id} ${rec.decision === 'approve' ? 'approved' : 'denied'} by this phone`, { approval, outcome: { ok: true, code: 'ok', approval } });
  return out('replay', `${base}${status ? `. Request ${approval.id} is ${status} now` : ''}`, { approval });
}

function doStop(env, body, d, m, reply, hooks) {
  const p = body.d;
  const reason = typeof p?.reason === 'string' ? clean(p.reason, STOP_REASON_MAX) : '';
  const signed = p && typeof p === 'object' ? stopPayloadOf({ machine: m.id, dev: env.from, reason: typeof p.reason === 'string' ? p.reason : '', n: env.n, iat: env.iat, exp: env.exp }) : null;
  if (!signed || p.t !== 'leeway-console-stop' || p.machine !== m.id || p.dev !== env.from || p.n !== env.n || p.iat !== env.iat || p.exp !== env.exp || !verifyWith(d.signKey, 'stop', signed, body.s)) return reply('bad-signature', 'the stop is not signed by this device: nothing was done (stop from your terminal: leeway-mcp stop)');
  // spending already stopped, with no end, by an Owner Console STOP: that stop answers (one ledger entry, not one per press
  // or per held-back copy a relay releases at once: hands-on review F2). A stop by anyone else (the agent, the terminal,
  // the breaker) or a timed one gets this console STOP written after it, as before
  let cur = null;
  try { cur = spendStop(); } catch { cur = null; }
  if (cur && !cur.until && !cur.fromCopy && !cur.byAgent && /^console:/.test(String(cur.by ?? '')) && Number.isSafeInteger(cur.seq)) return reply('ok', `spending is stopped (ledger entry ${cur.seq}, already in force). Only your terminal can resume it: leeway-mcp resume`, { stop: { seq: cur.seq, since: cur.since } });
  // fail-safe: a stop from an enrolled device is written whatever the approve mode, team mode or probation say
  let r;
  try { r = stopSpending({ by: `console:${env.from.slice(0, 8)}`, reason: reason ? `${reason} (from the Owner Console)` : 'from the Owner Console' }); } catch (e) { return reply('internal', `the stop could not be written to the ledger (${clean(e.message, 160)}): stop from your terminal (leeway-mcp stop) or with /stop in the Telegram owner chat`); }
  try { hooks.onStop?.({ ...r, device: d.entry.record.label }); } catch { /* best effort */ }
  return reply('ok', `spending is stopped (ledger entry ${r.seq}). Only your terminal can resume it: leeway-mcp resume`, { stop: { seq: r.seq, since: r.at } });
}

function doDecision(env, body, d, m, reply, now, hooks = {}) {
  const p = body.d;
  if (!p || typeof p !== 'object' || p.t !== 'leeway-console-decision' || p.v !== 1 || (p.decision !== 'approve' && p.decision !== 'deny')) return reply('bad-body', 'the decision is malformed: nothing was decided');
  if (p.machine !== m.id || p.dev !== env.from || p.n !== env.n || p.iat !== env.iat || p.exp !== env.exp) return reply('bad-signature', 'the decision does not belong to this envelope: nothing was decided');
  if (typeof p.approval !== 'string' || !APPROVAL_ID_RE.test(p.approval) || typeof p.paramsHash !== 'string' || typeof p.c !== 'string' || (p.decision === 'approve' && typeof p.useBy !== 'string')) return reply('bad-body', 'the decision is malformed: nothing was decided');
  const signed = decisionPayloadOf({ machine: m.id, dev: env.from, approval: p.approval, decision: p.decision, paramsHash: p.paramsHash, c: p.c, useBy: p.useBy, n: env.n, iat: env.iat, exp: env.exp });
  if (!verifyWith(d.signKey, 'decision', signed, body.s)) return reply('bad-signature', 'the decision is not signed by this device: nothing was decided');
  const rec = getApprovalRecord(p.approval);
  if (!rec) return reply('not-found', `there is no request ${p.approval} on this machine`);
  const approval = { id: rec.id, status: rec.status };
  if (rec.kind === 'roster') return reply('kind', 'a team roster change is decided by the approvers only, never from the console', { approval });
  if (rec.status !== 'pending') return reply('not-pending', `request ${rec.id} is already ${rec.status}`, { approval });
  if (rec.paramsHash !== p.paramsHash || contentDigest(rec) !== p.c) return reply('changed', `request ${rec.id} is not the one your phone showed (it changed): nothing was decided`, { approval });
  // checked again under the approvals lock, against the request as stored then
  const guard = (r) => (r.paramsHash !== p.paramsHash || contentDigest(r) !== p.c ? `request ${r.id} changed after your phone showed it: nothing was decided` : null);
  const by = byOf(d.entry);
  // the ledger entry of the decision names this device and command (F8: the outcome can be read back after a crash)
  const consoleRef = { dev: env.from, n: env.n };
  if (p.decision === 'deny') {
    try { const out = decide(rec.id, 'deny', by, { guard, consoleRef }); return reply('ok', `request ${rec.id} denied`, { approval: { id: out.id, status: out.status } }); } catch (e) { return reply('refused', clean(e.message, 300), { approval }); }
  }
  if (teamOn()) return reply('team', 'team approvals are on: approve as a registered approver (your own key or your own Telegram button); the console can only deny', { approval });
  if (!ownerKeyConfigured()) return reply('no-owner-key', 'console approvals need an owner key on this machine', { approval });
  const req = ledgerApprovalRequest(rec.id);
  const rule = approveRuleProblem({ usd: req?.usd ?? null, unpriced: !req || req.unpriced, entry: d.entry });
  if (rule) return reply(approveSetting(d.entry).mode !== 'full' ? 'mode' : 'cap', `not approved: ${rule}`, { approval });
  // hands-on review F10: while spending is stopped an approval would only wait for a resume; it is refused, and said so
  let stopped = null;
  try { stopped = spendStop(now); } catch { stopped = null; }
  if (stopped) return reply('stopped', 'spending is stopped: nothing is approved while it is (resume from your terminal: leeway-mcp resume, then approve again). You can still deny', { approval });
  let pinKey;
  try { pinKey = unb64u(d.entry.pinKey, 32, 'pin key'); } catch { return reply('internal', 'this device has no PIN key stored: pair it again'); }
  // locked after PIN_TRIES wrong PINs in a row, whatever PIN comes next, also when the revocation could not be written yet
  // (the ledger could not be appended to): it is tried again, and a right PIN gets the same answer (red team RT-C4: before,
  // a failed revocation left unlimited tries, and "refused" instead of "pin" told the right PIN)
  if ((Number(d.entry.pinFails) || 0) >= PIN_TRIES) {
    try { revokeDevice(env.from, 'too many wrong PINs', now); } catch { /* tried again at the next command */ }
    return reply('pin', `wrong PIN ${PIN_TRIES} times in a row: this device is locked and is being revoked. Pair it again from your terminal (leeway-mcp console pair)`, { approval, pin_tries_left: 0, _boxPub: d.entry.record.boxPub });
  }
  if (!pinOk(pinKey, signed, body.pin)) {
    let fails = PIN_TRIES;
    try { fails = notePinFail(env.from); } catch { /* counted as the last try */ }
    if (fails >= PIN_TRIES) {
      try { revokeDevice(env.from, 'too many wrong PINs', now); } catch { /* refused below anyway */ }
      return reply('pin', `wrong PIN ${PIN_TRIES} times in a row: this device is revoked. Pair it again from your terminal (leeway-mcp console pair)`, { approval, pin_tries_left: 0, _boxPub: d.entry.record.boxPub });
    }
    return reply('pin', `wrong PIN: nothing was approved (${PIN_TRIES - fails} tries left before this device is revoked)`, { approval, pin_tries_left: PIN_TRIES - fails });
  }
  try { notePinOk(env.from); } catch { /* best effort */ }
  const proof = { via: 'console', v: 1, dev: env.from, sig: body.s, c: p.c, n: env.n, iat: env.iat, exp: env.exp, pin: body.pin, useBy: p.useBy };
  try {
    const out = decide(rec.id, 'approve', by, { signer: { via: 'console', proof }, guard });
    // told on the owner's other channels (Telegram owner chat), from this machine and not through the relay, so the relay
    // cannot hide it: the owner sees every console approval, also one made by altered Mini App code (THREAT-MODEL R1)
    try { hooks.onApprove?.({ id: out.id, summary: clean(rec.summary ?? '', 200), usd: req?.usd ?? rec.valueUsd ?? null, useBy: out.use_by ?? null, device: d.entry.record.label, dev: env.from }); } catch { /* best effort */ }
    return reply('ok', `request ${rec.id} approved: it can be used once, until ${String(out.use_by ?? '').slice(11, 16)} UTC`, { approval: { id: out.id, status: out.status } });
  } catch (e) { return reply('refused', clean(e.message, 300), { approval }); }
}

/* ---------------- state ---------------- */

// The Agent Passport (server/src/passport.js, next/1.10-passport): the state carries { policy_hash } of the policy in
// force so the phone can mark a passport stale. Optional: the module is loaded with a dynamic import the first time a
// state is due; where it does not exist (this branch alone) the field is left out and nothing else changes. Async, so the
// link refreshes it before it builds a state (refreshPassportState) and stateBody reads the cached value.
let passportLoader = () => import('../passport.js');
let passportMod = undefined; // undefined: not tried yet; null: absent
let passportState = null, passportAt = 0;
/** Tests: replace the passport module loader (a stub), or restore the real one with null. Drops the cached value. */
export function setPassportLoader(fn) { passportLoader = fn ?? (() => import('../passport.js')); passportMod = undefined; passportState = null; passportAt = 0; }
/** Refreshes the cached passport part of the state (at most every `maxAgeMs`). Never throws. Returns it (null: none). */
export async function refreshPassportState({ maxAgeMs = 30_000, now = Date.now() } = {}) {
  if (passportMod === undefined) { try { const m = await passportLoader(); passportMod = typeof m?.consolePassportState === 'function' ? m : null; } catch { passportMod = null; } }
  if (!passportMod) return null;
  if (passportAt && now - passportAt < maxAgeMs) return passportState;
  try {
    const r = await passportMod.consolePassportState();
    passportState = r && typeof r === 'object' && typeof r.policy_hash === 'string' && r.policy_hash.length <= 128 ? { policy_hash: r.policy_hash } : null;
  } catch { passportState = null; }
  passportAt = now;
  return passportState;
}

const insightsOn = () => insightsSetting() === 'on';
/** The most pending requests one state carries (PROTOCOL 4.1); `pending_total` counts them all. */
export const PENDING_MAX = 50;
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
/**
 * What every device's state shares (protocol section 4.1), built once per change for all devices (hands-on review F3):
 * one read of approvals.json (not one per pending request), the stop, the ledger check, today's report, sessions, trust.
 */
export function stateShared(now = Date.now()) {
  let items = [], pendingOmitted = 0;
  try { ({ items, pendingOmitted } = consoleApprovalRecords({ pendingMax: PENDING_MAX })); } catch { items = []; pendingOmitted = 0; }
  let stop = null, ledger = { ok: false, entries: null, error: 'unknown' }, today = null, sessions = [];
  try { const s = spendStop(now); stop = s ? { since: s.since, by: s.by, reason: s.reason ?? null, until: s.until ?? null, count: s.count ?? 1 } : null; } catch { stop = null; }
  try { const v = verifyLedger(); ledger = { ok: Boolean(v.ok), entries: Number.isSafeInteger(v.entries) ? v.entries : null, error: v.ok ? null : clean(v.error, 160) }; } catch (e) { ledger = { ok: false, entries: null, error: clean(e.message, 160) }; }
  try {
    const r = report({ days: 1, now });
    today = { spent_usd: num(r.spentUsd), left_usd: num(r.remainingUsd), daily_limit_usd: num(r.policy?.dailyLimitUsd), per_tx_limit_usd: num(r.policy?.perTxLimitUsd), count: Array.isArray(r.entries) ? r.entries.length : null };
    if (ledger.entries == null && Number.isSafeInteger(r.ledger?.entries)) ledger.entries = r.ledger.entries;
    sessions = (r.sessions ?? []).slice(0, 20).map((x) => ({ id: x.id, merchants: x.merchants ?? [], budget_usd: num(x.maxUsdTotal), left_usd: num(x.remainingUsd), per_payment_usd: num(x.maxUsdPerPayment), expires_at: x.expiresAt ?? null, agent_id: x.agentId ?? null }));
  } catch { today = null; }
  const t = ownerTrustNow();
  return { now, items, pendingOmitted, stop, ledger, today, sessions, settings: settingsRows(), trust: t ? { label: t.label ?? null, probation: Boolean(t.probation) } : null, team: teamOn(), ownerKey: ownerKeyConfigured(), insights: ledger.ok && insightsOn() ? stateInsights({ now }) : null, passport: passportState };
}
/**
 * The settings list the phone shows (1.11): the circuit breaker and LEEWAY_ALLOWLIST_PARTIES, as in force in this
 * process, and whether the owner state protects them (docs/BREAKER.md, docs/POLICY.md). `owner_protected` is true only
 * where the owner key (or the probation bound after an owner-state reset) keeps it; `protected_by` says which: 'owner_key',
 * 'probation', 'telegram' (the Telegram owner chat only, which anything that reads its bot token can answer:
 * owner_protected false, as doctor's `!`: red team 1.11 RT-3, owner state F-5), or null. Display only.
 */
let settingsCache = null;
const SETTINGS_MS = 60_000;
function settingsRows() {
  // evaluateOwnerState reads and checks the whole owner state chain (and the owner trust, the ledger's reset and recorded
  // bounds): build the rows again when that file, the owner key or the breaker in force changed, and at most once a
  // SETTINGS_MS otherwise, not on every state the phone is sent (a replay flood builds several a second)
  const key = `${fileStamp(ownerStateFile)}|${ownerKeyConfigured()}|${JSON.stringify(breakerConfig)}|${Boolean(policy.allowlistParties)}`;
  if (settingsCache?.key === key && Date.now() - settingsCache.at < SETTINGS_MS) return settingsCache.rows;
  let bp = null, fp = null, ev = null;
  try { ev = evaluateOwnerState(); } catch { ev = null; }
  try { bp = ev && breakerProtection(ev); } catch { bp = null; }
  try { fp = ev && flagProtection(ev, 'allowlistParties'); } catch { fp = null; }
  const on = Boolean(breakerConfig.enabled);
  const apOn = Boolean(policy.allowlistParties);
  const rows = [
    { id: 'circuit_breaker', label: 'Circuit breaker', on, value: on ? clean(`on: stops spending at ${breakerSummary(breakerConfig)}`, 300) : 'off', owner_protected: Boolean(bp?.protected), protected_by: bp?.protectedBy ?? null, held: (bp?.held ?? []).slice(0, 5), note: bp ? clean(bp.text, 300) : null },
    { id: 'allowlist_parties', label: 'Allowlist parties', on: apOn, value: apOn ? 'on: the allowlist binds every address a spend pays' : 'off: the allowlist checks the counterparty only', owner_protected: Boolean(fp?.protected), protected_by: fp?.protectedBy ?? null, held: (fp?.held ?? []).slice(0, 5), note: fp ? clean(fp.text, 300) : null },
  ];
  settingsCache = { key, rows, at: Date.now() };
  return rows;
}
/** The state body for device `dev` (protocol section 4.1). Display data only; nothing in it decides anything. */
export function stateBody(dev, now = Date.now(), shared = stateShared(now)) {
  const m = machine();
  const d = activeDevice(dev);
  const set = approveSetting(d.entry ?? null);
  const { team } = shared;
  const held = [], recent = [];
  for (const it of shared.items) {
    const { view: a, record: rec } = it;
    if (a.status === 'pending' && a.kind !== 'roster') { if (rec && rec.status === 'pending') held.push(it); }
    else if (recent.length < 10 && a.status !== 'pending') recent.push({ id: a.id, status: a.effective_status ?? a.status, ...(a.voided && { voided: true }), decided_by: a.decided_by ?? null, summary: a.summary, value_usd: num(a.value_usd) });
  }
  // every pending request counts (hands-on review v3 N2); the phone gets the PENDING_MAX most important ones in
  // consolePendingOrder (value, then age) and `pending_total`, so it can say how many more wait in the terminal
  held.sort((x, y) => consolePendingOrder(x.view, y.view));
  const pendingTotal = held.length + (Number(shared.pendingOmitted) || 0);
  const pending = [];
  for (const { view: a, record: rec } of held.slice(0, PENDING_MAX)) {
    const req = ledgerApprovalRequest(a.id);
    const why = !d.entry ? `this device cannot approve now: ${d.problem}` : team ? 'team approvals are on: the console can only deny' : !shared.ownerKey ? 'no owner key on this machine' : approveRuleProblem({ usd: req?.usd ?? null, unpriced: !req || req.unpriced, entry: d.entry });
    pending.push({ id: a.id, kind: a.kind, chain: a.chain ?? null, summary: a.summary, value_usd: num(a.value_usd), counterparty: a.counterparty ?? null, reasons: a.reasons ?? [], details: a.details ?? null, agent_id: a.agent_id ?? null, agent_name: a.agent_name ?? null, agent_label: a.agent_label ?? null, session_host: a.session_host ?? null, sessions: a.sessions ?? [], created_at: a.created_at, expires_at: a.expires_at, params_hash: rec.paramsHash, c: contentDigest(rec), can_approve: !why, why_not: why || null });
  }
  // label and PIN count also for a device that can only stop now (the ledger fails verification: RT-C7)
  const view = d.entry ? d : activeDevice(dev, { forStop: true });
  const fails = Number(view.entry?.pinFails) || 0;
  return {
    kind: 'state', generated_at: now,
    machine: { id: m?.id ?? null, label: m?.label ?? null },
    console: { mode: team ? 'deny-only' : set.mode, approve_max_usd: set.maxUsd, use_min: approvalUseMin(), device: { id: dev, label: view.entry?.record?.label ?? null }, pin_tries_left: Math.max(0, PIN_TRIES - fails) },
    stop: shared.stop, ledger: { ...shared.ledger }, trust: shared.trust, today: shared.today, sessions: shared.sessions, settings: shared.settings ?? [], pending, pending_total: pendingTotal, recent,
    // opt-in (LEEWAY_CONSOLE_INSIGHTS=on): the last 14 days aggregated and capped (insights.js); absent otherwise
    ...(shared.insights && { insights: shared.insights }),
    // the Agent Passport's policy hash, when that module exists here (refreshPassportState)
    ...(shared.passport && { passport: { ...shared.passport } }),
  };
}
// What the state is made of, as cheap facts (hands-on review F3): the stat of every file it is read from and the settings
// that shape it. The link rebuilds and pushes the state when this changes (and every refreshMs, and after a command),
// instead of building the whole state every cycle only to see whether it changed.
const fileStamp = (file) => { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; } };
export function stateStamp() {
  const files = [approvalsFile, stateFiles.ledgerLog, stateFiles.ledgerHead, stateFiles.grantsFile, stateFiles.sessionsFile, stateFiles.radarPause, ownerStateFile, path.join(consoleDir(), 'devices.json'), path.join(consoleDir(), 'machine.json')];
  const env = process.env;
  return [...files.map(fileStamp), passportState?.policy_hash ?? '', ownerKeyConfigured(), teamOn(), insightsSetting(), env.LEEWAY_CONSOLE_APPROVE ?? '', env.LEEWAY_CONSOLE_APPROVE_MAX_USD ?? '', approvalUseMin()].join('|');
}
/** The sealed state envelope for device `dev`, or null when the device cannot act. Keeps it under STATE_MAX. */
export function sealedState(dev, now = Date.now(), shared = null) {
  const m = machine();
  const d = activeDevice(dev, { forStop: true });
  if (!m || !d.entry) return null;
  const body = stateBody(dev, now, shared ?? stateShared(now));
  let env = seal({ kind: 'state', from: m.id, to: dev, seq: nextSeq(dev), body, signPriv: m.signPriv, toBoxPub: d.boxPub, now, ttlMs: NOTE_MAX_MS });
  // too large (long MCP arguments): drop the details of the pending requests, then say so
  if (Buffer.byteLength(JSON.stringify(env)) > STATE_MAX) {
    // an x402 POST keeps its request facts (method, size, digest, what the preview hides: about 300 bytes), so the Mini
    // App never shows less than the other channels about what the approval binds (round 2 L6)
    body.pending = body.pending.map((x) => ({ ...x, details: x.details?.request ? { request: x.details.request } : null, truncated: true }));
    env = seal({ kind: 'state', from: m.id, to: dev, seq: nextSeq(dev), body, signPriv: m.signPriv, toBoxPub: d.boxPub, now, ttlMs: NOTE_MAX_MS });
    // still too large (up to 50 long summaries): fewer of them, the most important kept; pending_total still counts all
    while (Buffer.byteLength(JSON.stringify(env)) > STATE_MAX && body.pending.length > 1) {
      body.pending = body.pending.slice(0, Math.ceil(body.pending.length / 2));
      env = seal({ kind: 'state', from: m.id, to: dev, seq: nextSeq(dev), body, signPriv: m.signPriv, toBoxPub: d.boxPub, now, ttlMs: NOTE_MAX_MS });
    }
  }
  return env;
}
/** Seals a reply from handleEnvelope for its device, or null when it cannot be answered. */
export function sealedReply(dev, reply, now = Date.now()) {
  const m = machine();
  const d = activeDevice(dev, { forStop: true });
  // a device revoked by this very command (PIN lockout) still gets its answer, with the key it was enrolled with
  const boxPub = d.entry?.record?.boxPub ?? reply?._boxPub;
  if (!m || !boxPub) return null;
  const { _boxPub, ...body } = reply;
  return seal({ kind: 'result', from: m.id, to: dev, seq: nextSeq(dev), body, signPriv: m.signPriv, toBoxPub: boxPub, now, ttlMs: 3600_000 });
}
