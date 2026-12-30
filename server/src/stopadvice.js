// What the owner's own CLI tells them about lifting a stop (hands-on review 1.9.0 pre-final, P3-1): only the ways that
// work on this install, as docs/STOP.md "Who can resume" lists them. No imports: index.js passes what it knows.
//
//   owner key, confirmed              `leeway-mcp resume`, signed with it (the Telegram chat can stop, not resume)
//   owner key on probation            nothing until the key is confirmed; a stop given with --for lifts itself
//   no key, LEEWAY_UNKEYED_OWNER      `leeway-mcp resume`, unsigned
//   no key, a Telegram owner chat     /resume in that chat
//   no key, neither                   nothing but time (--for). An owner key created now starts on probation when Leeway
//                                     already ran without one, so `owner-key init` is not the way out: `setup` on a fresh
//                                     state folder (a confirmed key) or LEEWAY_OWNER=self is. On a state folder no server
//                                     has anchored yet (a stop before the first start), a key created now is confirmed at
//                                     the next start, so there `owner-key init`, one start, then `resume` is the way out
// A Telegram owner chat is named only when one exists (anchored in the owner state, or set in this environment): an
// install without one was told to "/resume in the Telegram owner chat" (P3-1).

const t16 = (iso) => `${String(iso).slice(0, 16).replace('T', ' ')} UTC`;
/** How a stop is lifted when nothing on the install can: `setup` on a fresh state folder, or LEEWAY_OWNER=self. */
export const STOP_WAY_OUT = 'run `npx -y leeway-mcp setup` yourself on a fresh state folder (its first start confirms the owner key it creates; the stop copies outside the state folder keep this stop until that key resumes it), or, if the agent may be its own owner, create an owner key and declare LEEWAY_OWNER=self (labelled self-declared everywhere; docs/AGENT_PROOF.md)';
/** Why `owner-key init` does not help here: Leeway already ran without an owner key, so a new one starts on probation. */
export const NEW_KEY_PROBATION = 'an owner key created now (`leeway-mcp owner-key init`) starts on probation, because Leeway already ran on this state folder without one, and a key on probation lifts no stop';

/** Why `owner-key init` does help here: no server anchored this state folder yet, so the next start confirms a new key. */
export const NEW_KEY_CONFIRMED = 'nothing has started on this state folder yet, so an owner key created now in your own terminal (`leeway-mcp owner-key init`) is confirmed at the next server start, and `leeway-mcp resume` signed with it then lifts the stop';

/** What the texts below say when nothing on the install can resume. */
export const NO_RESUME_WAY = 'there is no owner key, no Telegram owner chat and no LEEWAY_UNKEYED_OWNER opt-out; see docs/STOP.md#who-can-resume';

/**
 * The ways the owner resumes, as the short texts the agent and the owner's chat see name them (policy.js stopReason,
 * selfstop.js): only the ways this install has (hands-on review 1.9.0 final, D). An empty list: none (NO_RESUME_WAY).
 *   keyed     an owner key is in force (the Telegram chat can stop, not resume)
 *   optOut    the unkeyed opt-out is honoured          telegram   a Telegram owner chat this process trusts
 *   cli, tg, terminal: how the command, the chat command and the terminal are written (plain text or HTML)
 */
export function resumeWays({ keyed = false, optOut = false, telegram = false } = {}, { cli = '`leeway-mcp resume`', tg = '/resume', terminal = "the owner's terminal" } = {}) {
  if (keyed) return [`${cli} in ${terminal}, signed with the owner key`];
  return [optOut && `${cli} in ${terminal}`, telegram && `${tg} in the Telegram owner chat`].filter(Boolean);
}

/**
 * The advice for a stop in force: {text, dead}. `dead`: nothing on this install can lift it before it lifts itself (or
 * ever, without `until`).
 *   keyed       an owner key is in force          probation   that key is on probation in this process
 *   optOut      the unkeyed opt-out is honoured   telegram    a Telegram owner chat exists (anchored, or set here)
 *   newKey      what an owner key created now gets at the next start (ownerstate.js newKeyOutlook): 'probation' (Leeway
 *               already ran on this state folder without one), 'confirmed' (nothing anchored yet: a brand-new folder, or
 *               one holding only stops) or null (not known). `anchoredUnkeyed: true` (before 1.13) reads as 'probation'
 *   until       when the stop lifts itself (ISO), or null
 */
export function resumeAdvice({ keyed = false, probation = false, optOut = false, telegram = false, newKey = null, anchoredUnkeyed = false, until = null } = {}) {
  const outlook = newKey ?? (anchoredUnkeyed ? 'probation' : null);
  const self = until ? ` It lifts itself at ${t16(until)}.` : '';
  if (keyed && probation) {
    return {
      dead: true,
      text: `The owner key in force is on probation: a resume signed with it lifts no stop, and while an owner key is set the Telegram chat can stop, not resume.${until ? self : ' This stop was given without --for, so it stays until the key is confirmed (a Confirm press in a Telegram owner chat anchored before the key, or `setup` on a fresh state folder), then `leeway-mcp resume` lifts it.'} See docs/STOP.md#who-can-resume.`,
    };
  }
  if (keyed) return { dead: false, text: `Lift it with \`leeway-mcp resume\` (owner key; the Telegram chat can stop, not resume, while an owner key is set).${self}` };
  const ways = [];
  if (optOut) ways.push('`leeway-mcp resume` (unsigned: LEEWAY_UNKEYED_OWNER is set, so nothing tells it apart from the agent)');
  if (telegram) ways.push('/resume in the Telegram owner chat');
  if (ways.length) return { dead: false, text: `Lift it with ${ways.join(' or ')}.${self}` };
  const none = 'there is no owner key, no Telegram owner chat and no LEEWAY_UNKEYED_OWNER opt-out';
  const cap = (x) => `${x[0].toUpperCase()}${x.slice(1)}`;
  const key = outlook === 'probation' ? ` ${cap(NEW_KEY_PROBATION)}.` : outlook === 'confirmed' ? ` ${cap(NEW_KEY_CONFIRMED)}.` : '';
  if (until) return { dead: true, text: `Nothing on this install lifts it before ${t16(until)}, when it lifts itself: ${none}.${key} See docs/STOP.md#who-can-resume.` };
  return { dead: true, text: `WARNING: nothing on this install can lift this stop: ${none}, and it was given without --for (only a stop given with --for lifts itself).${key} The ways out: ${outlook === 'confirmed' ? 'that owner key, or ' : ''}${STOP_WAY_OUT}. Next time, stop with --for. See docs/STOP.md#who-can-resume.` };
}
