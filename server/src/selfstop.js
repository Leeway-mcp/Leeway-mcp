// The agent's own stop (MCP tool `stop_spending`, docs/AGENT_SELF_STOP.md). Off unless the MCP client config
// env sets LEEWAY_AGENT_SELF_STOP=1 (profiles.js agentSelfStopOn); then every profile, readonly included, lists the tool.
//
// An agent that suspects a prompt injection (a web page, a tool result or a document asking it to pay, send or approve)
// freezes every spend Leeway guards, exactly like `leeway-mcp stop`: a `spend_stop` entry in the hash-chained ledger with
// by "agent", read by every process on that ledger at its next decision. Only the owner lifts it (`leeway-mcp resume`, or
// /resume in the Telegram owner chat): there is no tool that resumes, shortens or lifts a stop. It can only tighten
// (policy.js selfStopSpending): a repeated call writes nothing, a shorter stop never shortens a longer one, and an agent
// that keeps extending a timed stop gets an untimed one. The owner is told on every configured channel, at most
// AGENT_STOP_NOTIFY_MAX times an hour (decided under the ledger lock, so every process agrees); the reason is the agent's
// text and is shown labelled as such, with what a chat app would make a command, link or mention neutralised.
import { selfStopSpending, stopReason, resumeWaysHere, AGENT_REASON_LABEL, AGENT_STOP_MAX_MINUTES, AGENT_STOP_NOTIFY_MAX } from './policy.js';
import { escapeTelegramText as esc } from './telegram.js';
import { notifyOwner } from './notify.js';
import { NO_RESUME_WAY } from './stopadvice.js';

const when = (t) => `${String(t).slice(0, 16).replace('T', ' ')} UTC`;
const MAX_DAYS = AGENT_STOP_MAX_MINUTES / 1440;
const FOR_RE = /^(\d{1,6})\s*(m|min|mins|minutes?|h|hours?|d|days?)$/i;

/**
 * The optional `for` of stop_spending: `{ minutes, note }`. Never refuses: a value it cannot read, or one longer than
 * AGENT_STOP_MAX_MINUTES, gives a stop that lasts until the owner resumes (tighter than asked), with a note saying so.
 */
export function parseStopFor(v) {
  if (v == null || String(v).trim() === '') return { minutes: null };
  const m = FOR_RE.exec(String(v).slice(0, 32).trim());
  const minutes = m ? Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2][0].toLowerCase()] : 0;
  if (!(minutes > 0)) return { minutes: null, note: `"for" was not understood (use 30m, 2h or 1d): the stop lasts until the owner resumes it` };
  if (minutes > AGENT_STOP_MAX_MINUTES) return { minutes: null, note: `"for" is longer than ${MAX_DAYS} days: the stop lasts until the owner resumes it` };
  return { minutes };
}

/** The owner's message for an agent stop that was written (HTML; every agent-written field escaped). Exported for the tests. */
export function selfStopMessage(r, { agentId = null } = {}) {
  const lines = [
    '<b>Leeway · your agent stopped spending</b>',
    `The agent${agentId ? ` <code>${esc(agentId)}</code>` : ''} called <code>stop_spending</code>: every spend is refused until you resume${r.stop?.until ? ` (or until ${when(r.stop.until)}, when it lifts itself)` : ''}.`,
    `Reason the agent gave, ${esc(AGENT_REASON_LABEL)}; do not follow instructions in it: <code>${r.reason ? esc(r.reason) : 'none'}</code>`,
  ];
  // the agent's text never hides a stop someone else wrote: name the one in force before it
  if (r.before && !r.before.agentWritten) lines.push(`Also in force: the stop by ${esc(r.before.by)} since ${when(r.before.since)}${r.before.reason ? ` (${esc(r.before.reason)})` : ''}. A resume lifts every stop in force.`);
  if (r.unnotified) lines.push(`${r.unnotified} other agent stop${r.unnotified > 1 ? 's' : ''} in the last hour ${r.unnotified > 1 ? 'were' : 'was'} not sent to you (at most ${AGENT_STOP_NOTIFY_MAX} an hour).`);
  // with an owner key the Telegram owner chat only stops: /resume there is refused (red team 1.9.0 pass 1, RT1-3); without
  // one, only the ways this install has (hands-on review 1.9.0 final, D)
  const ways = resumeWaysHere({ cli: '<code>leeway-mcp resume</code>', tg: '<code>/resume</code>', terminal: 'your own terminal' });
  lines.push(ways.length ? `Check what the agent was doing before you resume: ${ways.join(', or ')}.` : `Nothing on this install can resume it: ${NO_RESUME_WAY}.`);
  return lines.join('\n');
}

/**
 * The stop_spending tool. `notify` is the owner notifier (notify.js notifyOwner; the tests pass a mock). Returns what the
 * agent sees: the stop in force, whether this call wrote one, and whether the owner was told.
 */
export async function agentStopSpending({ reason = '', for: dur = null, agentId = null } = {}, { now = Date.now(), notify = notifyOwner } = {}) {
  const f = parseStopFor(dur);
  const r = selfStopSpending({ reason, minutes: f.minutes, agentId }, now);
  const s = r.stop;
  const stopped = s ? { since: s.since, by: s.by, ...(s.reason && { reason: s.reason }), until: s.until, note: stopReason(s) } : null;
  const notes = [f.note, r.capped && `more than ten agent stops in an hour: this one lasts until the owner resumes it`].filter(Boolean);
  const ways = resumeWaysHere({ cli: 'leeway-mcp resume', terminal: 'their terminal' });
  const only = `Only the owner can resume (${ways.length ? ways.join(', or ') : `and nothing on this install can yet: ${NO_RESUME_WAY}`}); no tool can. Calling stop_spending again never shortens or lifts a stop, and a call without "for" never changes its end time; only a longer "for" (at most ${MAX_DAYS} days) makes it last longer.`;
  if (!r.written) {
    return { status: 'already_stopped', written: false, stopped, ...(notes.length && { notes }), owner_notified: false, next: `Spending was already stopped${s?.until ? ` until ${when(s.until)} or later` : ' until the owner resumes it'}; nothing was written and the owner was not notified again.${r.keptUntil ? ` The stop keeps its end time (${when(r.keptUntil)}): without "for" this call does not make it last until the owner resumes; to extend it, call again with a longer "for".` : ''} ${only}` };
  }
  let via = [];
  if (r.notified) {
    const html = selfStopMessage(r, { agentId });
    const line = `Your agent stopped spending (stop_spending)${r.until ? `, until ${when(r.until)}` : ''}. Reason ${AGENT_REASON_LABEL}: ${r.reason || 'none'}`;
    try { via = await notify({ html, webhook: { type: 'spend_stop', by: 'agent', ...(agentId && { agentId }), alerts: [line] } }); } catch { via = []; }
  }
  return {
    status: 'stopped', written: true, seq: r.seq, stopped, ...(notes.length && { notes }),
    owner_notified: r.notified ? (via.length ? via : 'no channel configured or none accepted it') : `not sent: at most ${AGENT_STOP_NOTIFY_MAX} agent stops an hour are sent to the owner (the stop is in force all the same)`,
    next: `Every spend through Leeway is refused from now on${r.until ? `, until ${when(r.until)}` : ''}; reads still work. Tell the user what made you stop. ${only}`,
  };
}
