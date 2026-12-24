// Owner Console (PREVIEW) core: what Leeway does with an envelope from the owner's phone, and the state it sends back.
// No network here (link.js moves envelopes). Every command is checked in this order (docs/OWNER_CONSOLE.md):
// shape, addressed to this machine, from a device that can act now and arrived in that device's own mailbox, device
// signature, freshness, single use of its nonce (persisted), decryption, then the command's own checks. A console command
// can only approve or deny a pending request (approvals.js decide, with the console proof) or stop spending (policy.js
// stopSpending). There is no command that resumes, grants, opens a session, changes a limit or pairs a device.
import { machine, activeDevice, claimNonce, nextSeq, notePinFail, notePinOk, updateDevices, approveSetting, PIN_TRIES } from './store.js';
import { shapeProblem, freshnessProblem, envelopeSigned, openBody, seal, verifyWith, decisionPayloadOf, stopPayloadOf, pinOk, unb64u, SKEW_MS, NOTE_MAX_MS, ID_RE, STATE_MAX } from './wire.js';
import { approveRuleProblem } from './proof.js';
import { getApprovalRecord, decide, listApprovals, APPROVAL_ID_RE, approvalUseMin } from '../approvals.js';
import { contentDigest } from '../decisions.js';
import { teamEnabled, teamRequested } from '../team.js';
// team mode for the console, as for decision links: any team setting in the environment, also one that does not load (a
// quorum without a registry, both registry settings): a console command carries no approver identity (red team RT-C5)
const teamOn = () => teamEnabled() || teamRequested();
import { ownerKeyConfigured } from '../owner.js';
import { ownerTrustNow } from '../probation.js';
import { stopSpending, spendStop, verifyLedger, report, recordConsoleEvent, ledgerApprovalRequest } from '../policy.js';
import { stateInsights, insightsSetting } from './insights.js';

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

/**
 * Handles one envelope that arrived in mailbox `mbox`. Returns { drop: why } when nothing can be answered (it is not
 * from a device that can act here), else { dev, reply: { ref, kind, ok, code, message, ... } } for link.js to seal and
 * send. `hooks.onStop(stop)` (optional): told after a stop was written; `hooks.onApprove(a)`: told after a console
 * approval was recorded (owner notifications, ownerconsole/announce.js).
 */
export function handleEnvelope(env, { mbox, now = Date.now(), hooks = {} } = {}) {
  const bad = shapeProblem(env);
  if (bad) return { drop: `malformed envelope: ${bad}` };
  if (!['decision', 'stop', 'ping'].includes(env.kind)) return { drop: `a ${env.kind} envelope is not a command` };
  const m = machine();
  if (!m || env.to !== m.id) return { drop: 'addressed to another machine' };
  // a stop is taken from an enrolled device also while the ledger fails verification (store.js deviceProblem forStop)
  const d = activeDevice(env.from, { forStop: env.kind === 'stop' });
  if (!d.entry) return { drop: `device ${env.from.slice(0, 8)}: ${d.problem}` };
  if (d.entry.record.mbox !== mbox) return { drop: 'arrived in another device\'s mailbox' };
  if (!envelopeSigned(env, d.signKey)) return { drop: 'bad device signature' };
  const dev = env.from;
  const reply = (code, message, extra = {}) => ({ dev, reply: { ref: env.n, kind: env.kind, ok: code === 'ok', code, message, ...extra } });
  const fresh = freshnessProblem(env, now);
  if (fresh) return reply('expired', `the command was refused: ${fresh} (send it again)`);
  let first;
  try { first = claimNonce(dev, env.n, env.exp + SKEW_MS, now); } catch (e) { return reply('internal', `the command could not be checked (${clean(e.message, 120)}): nothing was done`); }
  if (!first) return reply('replay', 'this command was already received once: nothing was done again');
  let body;
  try { body = openBody(env, m.boxPriv); } catch { return reply('bad-body', 'the command could not be decrypted: nothing was done'); }
  if (!body || typeof body !== 'object') return reply('bad-body', 'the command body is malformed: nothing was done');
  if (env.kind === 'ping') return reply('ok', 'pong');
  if (env.kind === 'stop') return doStop(env, body, d, m, reply, hooks);
  return doDecision(env, body, d, m, reply, now, hooks);
}

function doStop(env, body, d, m, reply, hooks) {
  const p = body.d;
  const reason = typeof p?.reason === 'string' ? clean(p.reason, STOP_REASON_MAX) : '';
  const signed = p && typeof p === 'object' ? stopPayloadOf({ machine: m.id, dev: env.from, reason: typeof p.reason === 'string' ? p.reason : '', n: env.n, iat: env.iat, exp: env.exp }) : null;
  if (!signed || p.t !== 'leeway-console-stop' || p.machine !== m.id || p.dev !== env.from || p.n !== env.n || p.iat !== env.iat || p.exp !== env.exp || !verifyWith(d.signKey, 'stop', signed, body.s)) return reply('bad-signature', 'the stop is not signed by this device: nothing was done (stop from your terminal: leeway-mcp stop)');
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
  if (p.decision === 'deny') {
    try { const out = decide(rec.id, 'deny', by, { guard }); return reply('ok', `request ${rec.id} denied`, { approval: { id: out.id, status: out.status } }); } catch (e) { return reply('refused', clean(e.message, 300), { approval }); }
  }
  if (teamOn()) return reply('team', 'team approvals are on: approve as a registered approver (your own key or your own Telegram button); the console can only deny', { approval });
  if (!ownerKeyConfigured()) return reply('no-owner-key', 'console approvals need an owner key on this machine', { approval });
  const req = ledgerApprovalRequest(rec.id);
  const rule = approveRuleProblem({ usd: req?.usd ?? null, unpriced: !req || req.unpriced, entry: d.entry });
  if (rule) return reply(approveSetting(d.entry).mode !== 'full' ? 'mode' : 'cap', `not approved: ${rule}`, { approval });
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

const insightsOn = () => insightsSetting() === 'on';
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
/** The state body for device `dev` (protocol section 4.1). Display data only; nothing in it decides anything. */
export function stateBody(dev, now = Date.now()) {
  const m = machine();
  const d = activeDevice(dev);
  const set = approveSetting(d.entry ?? null);
  const team = teamOn();
  const pending = [], recent = [];
  let items = [];
  try { items = listApprovals(); } catch { items = []; }
  for (const a of items) {
    if (a.status === 'pending' && a.kind !== 'roster') {
      const rec = getApprovalRecord(a.id);
      if (!rec || rec.status !== 'pending') continue;
      const req = ledgerApprovalRequest(a.id);
      const why = !d.entry ? `this device cannot approve now: ${d.problem}` : team ? 'team approvals are on: the console can only deny' : !ownerKeyConfigured() ? 'no owner key on this machine' : approveRuleProblem({ usd: req?.usd ?? null, unpriced: !req || req.unpriced, entry: d.entry });
      pending.push({ id: a.id, kind: a.kind, chain: a.chain ?? null, summary: a.summary, value_usd: num(a.value_usd), counterparty: a.counterparty ?? null, reasons: a.reasons ?? [], details: a.details ?? null, agent_id: a.agent_id ?? null, agent_name: a.agent_name ?? null, agent_label: a.agent_label ?? null, session_host: a.session_host ?? null, sessions: a.sessions ?? [], created_at: a.created_at, expires_at: a.expires_at, params_hash: rec.paramsHash, c: contentDigest(rec), can_approve: !why, why_not: why || null });
    } else if (recent.length < 10 && a.status !== 'pending') recent.push({ id: a.id, status: a.effective_status ?? a.status, decided_by: a.decided_by ?? null, summary: a.summary, value_usd: num(a.value_usd) });
  }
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
  // label and PIN count also for a device that can only stop now (the ledger fails verification: RT-C7)
  const view = d.entry ? d : activeDevice(dev, { forStop: true });
  const fails = Number(view.entry?.pinFails) || 0;
  return {
    kind: 'state', generated_at: now,
    machine: { id: m?.id ?? null, label: m?.label ?? null },
    console: { mode: team ? 'deny-only' : set.mode, approve_max_usd: set.maxUsd, use_min: approvalUseMin(), device: { id: dev, label: view.entry?.record?.label ?? null }, pin_tries_left: Math.max(0, PIN_TRIES - fails) },
    stop, ledger, trust: t ? { label: t.label ?? null, probation: Boolean(t.probation) } : null, today, sessions, pending: pending.slice(0, 50), recent,
    // opt-in (LEEWAY_CONSOLE_INSIGHTS=on): the last 14 days aggregated and capped (insights.js); absent otherwise
    ...(ledger.ok && insightsOn() && { insights: stateInsights({ now }) }),
  };
}
/** The sealed state envelope for device `dev`, or null when the device cannot act. Keeps it under STATE_MAX. */
export function sealedState(dev, now = Date.now()) {
  const m = machine();
  const d = activeDevice(dev, { forStop: true });
  if (!m || !d.entry) return null;
  const body = stateBody(dev, now);
  let env = seal({ kind: 'state', from: m.id, to: dev, seq: nextSeq(dev), body, signPriv: m.signPriv, toBoxPub: d.boxPub, now, ttlMs: NOTE_MAX_MS });
  // too large (long MCP arguments): drop the details of the pending requests, then say so
  if (Buffer.byteLength(JSON.stringify(env)) > STATE_MAX) {
    body.pending = body.pending.map((x) => ({ ...x, details: null, truncated: true }));
    env = seal({ kind: 'state', from: m.id, to: dev, seq: nextSeq(dev), body, signPriv: m.signPriv, toBoxPub: d.boxPub, now, ttlMs: NOTE_MAX_MS });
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
