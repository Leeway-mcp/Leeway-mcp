// The owner message when the loss-rate circuit breaker (breaker.js, docs/BREAKER.md) stops spending: sent by the server
// process whose spend or refusal tripped it (the append listener sees only this process's own entries, so one message per
// trip), to every owner channel notify.js has (Telegram owner chat, Slack, Discord, email, the approval webhook).
// Only checked ledger fields reach it: the stop's reason (built by breaker.js from amounts, counts and minutes), the
// signal name and the evidence seq numbers; never a URL, a memo, a key or a token.
import { onLedgerAppend, breakerCheckNow } from './policy.js';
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
// the same folder runs its own settings, red team 1.11 RT-2). Cheap when nothing new was written: one read of the ledger tail
export const BREAKER_CHECK_MS = 15_000;
// the stop card (telegram.js, docs/STOP.md#the-stop-card-1110) after a trip, to the Telegram owner chat: loaded when it is
// sent, so this module does not load the Telegram one
const sendCardDefault = () => import('./telegram.js').then((t) => t.sendStopCard()).catch(() => false);

let started = false;
/**
 * Starts the owner message in a server process (stdio, HTTP, Firewall, gateway). Returns false when the breaker is off.
 * After each trip this process writes (one breaker stop entry), the Telegram owner chat also gets the stop card, once:
 * the one-tap button to stop again after the owner resumes. `send`, `sendCard` and `checkMs` (0: no timer) are
 * injectable for tests.
 */
export function startBreakerAlerts({ cfg = breakerConfig, send = notifyOwner, sendCard = sendCardDefault, checkMs = BREAKER_CHECK_MS } = {}) {
  if (started || !cfg.enabled) return false;
  started = true;
  onLedgerAppend((e) => {
    if (e?.kind !== 'spend_stop' || e.by !== 'breaker') return;
    const m = breakerMessage(e);
    setImmediate(() => { Promise.resolve().then(() => send(m)).catch(() => {}).then(() => sendCard()).catch(() => {}); });
  });
  if (checkMs > 0) {
    // first right after start (spends an older version wrote while this server was not running), then on the timer
    setTimeout(() => breakerCheckNow(), 1000).unref?.();
    setInterval(() => breakerCheckNow(), checkMs).unref?.();
  }
  return true;
}
