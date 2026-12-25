// The owner message when the loss-rate circuit breaker (breaker.js, docs/BREAKER.md) stops spending: sent by the server
// process whose spend or refusal tripped it (the append listener sees only this process's own entries, so one message per
// trip), to every owner channel notify.js has (Telegram owner chat, Slack, Discord, email, the approval webhook).
// Only checked ledger fields reach it: the stop's reason (built by breaker.js from amounts, counts and minutes), the
// signal name and the evidence seq numbers; never a URL, a memo, a key or a token.
import fs from 'node:fs';
import path from 'node:path';
import { onLedgerAppend, breakerCheckNow, breakerAlertPlan, stateFiles, BREAKER_ALERT_MAX } from './policy.js';
import { breakerConfig } from './breaker.js';
import { notifyOwner } from './notify.js';
import { ownerKeyConfigured } from './owner.js';
import { onProbation } from './probation.js';

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// how this stop is lifted, for the channel the message goes to (Telegram among them)
const resumeLine = () => (!ownerKeyConfigured()
  ? '`leeway-mcp resume` in your own terminal, or /resume here (the Telegram owner chat).'
  : onProbation()
    ? 'the owner key is on probation, so it lifts no stop until it is confirmed (Confirm on Leeway\'s key message in a Telegram owner chat anchored before the key); then `leeway-mcp resume` in your own terminal. /resume here is refused while an owner key is set.'
    : '`leeway-mcp resume` in your own terminal, signed with the owner key. /resume here is refused while an owner key is set.');

/** The owner message for a breaker stop entry: { html, webhook }. */
export function breakerMessage(e) {
  const reason = String(e.reason ?? '').replace(/^circuit breaker: /, '');
  const signal = typeof e.breaker?.signal === 'string' ? e.breaker.signal : 'unknown';
  const seqs = Array.isArray(e.breaker?.evidence) ? e.breaker.evidence.filter(Number.isInteger).slice(-10) : [];
  const lines = [
    '<b>Leeway · circuit breaker: spending STOPPED</b>',
    esc(reason),
    `Signal: ${esc(signal)}${seqs.length ? ` · evidence: ledger seq ${esc(seqs.join(', '))}` : ''} · stop entry ${esc(e.seq)}`,
    'Every Leeway process on this ledger now refuses every spend (revokes still pass). Nothing resumes on its own.',
    // with an owner key the Telegram owner chat only stops: /resume there is refused (RT1-3, as selfstop.js; hands-on
    // review 1.9.0 pre-final, P3-4); a key on probation lifts no stop until it is confirmed (RT1-1)
    `When it is safe: ${resumeLine()} Check first with \`leeway-mcp radar\` or \`leeway-mcp doctor\`.`,
  ];
  return { html: lines.join('\n'), webhook: { type: 'spend_stop', by: 'breaker', signal, seq: e.seq, evidence: seqs, alerts: [`Spending STOPPED by the circuit breaker: ${reason}`] } };
}

// how often a server checks the breaker over entries other processes wrote (policy.js breakerCheckNow: an older Leeway on
// the same folder runs its own settings, red team 1.11 RT-2). Cheap when nothing new was written: one read of the ledger
// tail, no lock. The tick is the fallback: where the platform reports changes to the ledger's folder (fs.watch), a
// write there triggers the check after WATCH_DEBOUNCE_MS (red team 1.11 round 2, N2)
export const BREAKER_CHECK_MS = 15_000;
export const WATCH_DEBOUNCE_MS = 250;
// the stop card (telegram.js, docs/STOP.md#the-stop-card-1110) after a trip, to the Telegram owner chat: loaded when it is
// sent, so this module does not load the Telegram one
const sendCardDefault = () => import('./telegram.js').then((t) => t.sendStopCard()).catch(() => false);

/**
 * Watches the ledger's folder and runs `check` WATCH_DEBOUNCE_MS after the last change to the ledger file. Returns the
 * watcher, or null where fs.watch is not available (the timer alone then). It never keeps the process alive.
 */
export function watchLedger(check = breakerCheckNow, file = stateFiles.ledgerLog) {
  let timer = null;
  try {
    const name = path.basename(file);
    const w = fs.watch(path.dirname(file), { persistent: false }, (_ev, f) => {
      if (f != null && String(f) !== name) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; try { check(); } catch { /* the tick checks again */ } }, WATCH_DEBOUNCE_MS);
      timer.unref?.();
    });
    w.on('error', () => { try { w.close(); } catch { /* closed */ } });
    w.unref?.();
    return w;
  } catch { return null; }
}

let started = false;
let watcher = null;
/** Whether this process watches the ledger for the breaker check (tests, doctor). */
export const breakerWatching = () => Boolean(watcher);
/**
 * Starts the owner message in a server process (stdio, HTTP, Firewall, gateway). Returns false when the breaker is off
 * (then nothing is started: no message, no timer, no watch). After each trip this process writes (one breaker stop
 * entry), the owner channels get the breaker message and the Telegram owner chat the stop card, once: the one-tap button
 * to stop again after the owner resumes. Both are told at most BREAKER_ALERT_MAX trips in 10 minutes (policy.js
 * breakerAlertPlan, from the ledger); the next message told says how many were not. `send`, `sendCard`, `checkMs` (0: no
 * timer) and `watch` are injectable for tests.
 */
export function startBreakerAlerts({ cfg = breakerConfig, send = notifyOwner, sendCard = sendCardDefault, checkMs = BREAKER_CHECK_MS, watch = true } = {}) {
  if (started || !cfg.enabled) return false;
  started = true;
  onLedgerAppend((e) => {
    if (e?.kind !== 'spend_stop' || e.by !== 'breaker') return;
    let plan = { notify: true, suppressed: 0 };
    try { plan = breakerAlertPlan(e.seq); } catch { /* told */ }
    if (!plan.notify) return;
    const m = breakerMessage(e);
    if (plan.suppressed) {
      const more = `${plan.suppressed} circuit breaker trip${plan.suppressed > 1 ? 's' : ''} since the last message ${plan.suppressed > 1 ? 'were' : 'was'} not sent to you (at most ${BREAKER_ALERT_MAX} in 10 minutes): see \`leeway-mcp stop --status\` and the ledger.`;
      m.html = `${m.html}\n${esc(more)}`;
      m.webhook = { ...m.webhook, suppressed: plan.suppressed, alerts: [...m.webhook.alerts, more] };
    }
    setImmediate(() => { Promise.resolve().then(() => send(m)).catch(() => {}).then(() => sendCard()).catch(() => {}); });
  });
  if (checkMs > 0) {
    // first right after start (spends an older version wrote while this server was not running), then on the timer
    setTimeout(() => breakerCheckNow(), 1000).unref?.();
    setInterval(() => breakerCheckNow(), checkMs).unref?.();
  }
  if (watch) watcher = watchLedger();
  return true;
}
