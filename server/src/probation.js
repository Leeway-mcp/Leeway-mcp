// The owner trust this process applied (1.9.0, ownertrust.js sets it), and the probation checks the places that verify
// owner proofs call. No imports: owner.js, approvals.js, policy.js, content.js and mandates.js read it without an import
// cycle.
//
// Probation: an owner key nobody confirmed out of band (the first owner key of an install with no key and no Telegram
// owner chat, a key anchored after an owner-state reset or on a used ledger, a key added after the LEEWAY_UNKEYED_OWNER
// opt-out, adopted or anchored by 1.9.0 or later) can approve and tighten, but cannot loosen anything:
//   - an approval proven only by that key (its signature, or a passkey it enrolled) counts only for a request that fits
//     the limits in force: at most the per-transaction limit, and within what is left of the daily limit (the global one
//     and the agent's own), checked and reserved under the ledger lock when the approval is used (approvals.js consume);
//   - a grant or budget session it signs counts only up to the per-transaction limit in force, and covers a spend only
//     while today's spend plus that spend stays within the daily limit in force (policy.js evaluate, under the ledger lock
//     when the spend is reserved);
//   - an intent mandate or a portable mandate it signs counts for nothing (a standing authority is a loosening);
//   - an upstream tool mapping it signs can only hold or deny a tool (upstreams.js);
//   - it creates no other approval authority: no team roster (team.js initRoster), and an approver entry it signs counts
//     for nothing; in team mode the team's votes are bounded exactly like the key (approvals, grants, sessions, intent
//     mandates), so a roster that key could have set up counts no more than the key itself;
//   - the value an approval is bounded by is the one the hash-chained ledger recorded when it was requested
//     (approval_requested), and the one the executor priced when it is used: never the value approvals.json stores. An
//     approval whose value could not be priced (an unmapped or held gateway tool, an unpriced token) never counts, nor one
//     whose value has no bound (execute.js gate, hands-on review round 3, P1-A): an allowance or other authority granted,
//     a permit, order or delegation, any signature but a priced transfer authorization, personal_sign, and any
//     transaction the simulation held (what leaves could not be measured), and a gateway spend call held because Leeway
//     cannot see who is paid or how much leaves (no payee in the mapping, a payee it cannot screen, a decimals argument
//     the mapping does not read, a changed schema, undeclared arguments: mcpgateway.js): these are recorded unpriced;
//   - the limits, chains and micro daily cap in force are the stricter of what was anchored before the key appeared and
//     what is anchored now (ownertrust.js): nothing that key, or a Telegram chat paired after it, confirmed is applied.
// A Telegram owner chat paired after the key appeared is the key holder's too: its decisions are bounded the same way.
// Only a Telegram owner chat anchored before the key appeared decides without these bounds.

let trust = null; // the trust view (ownertrust.js trustView), or null before the owner state was applied
// {perTxUsd: () => number, dailyProblem: (usd, agentId) => string|null, telegramCounts: boolean}
let probation = null;

/** Sets the trust view and the probation hooks (null: no probation). */
export function setOwnerTrust(view, p = null) {
  trust = view ? Object.freeze({ ...view }) : null;
  probation = p && view?.probation ? p : null;
}
/** The owner trust this process applied: {label, via, probation, ...}, or null. */
export const ownerTrustNow = () => trust;
/** True while the owner key is on probation in this process. */
export const onProbation = () => Boolean(probation);
/**
 * Whether a record proven with `proof` ({via}) is bounded by probation: every proof while on probation, except a
 * decision of the Telegram owner chat that was anchored before the key on probation appeared.
 */
export const probationBinds = (proof) => Boolean(probation) && !(proof?.via === 'telegram' && probation.telegramCounts === true);

/** How an owner gets off probation, for every refusal: only what nothing local can produce. */
export const PROBATION_HOW = 'nothing this key signs, and no command run on this state folder, lifts probation: only a Confirm press in a Telegram owner chat that was anchored before this key appeared (when there is one), or running `leeway-mcp setup` yourself on a fresh state folder, or declaring LEEWAY_OWNER=self in the MCP client config env if the agent may be its own owner (docs/AGENT_PROOF.md)';
/**
 * Why a key on probation lifts no stop (red team 1.9.0 pass 1, RT1-1), and what still does: a stop given with --for lifts
 * itself; once the key is confirmed, `leeway-mcp resume` with it.
 */
export const PROBATION_RESUME = 'the owner key in force is on probation, and lifting a stop is a loosening: a resume signed with it lifts no stop (Leeway cannot tell whether a person or the agent created the key). A stop given with --for still lifts itself; once the key is confirmed, `leeway-mcp resume` lifts the stop';
/** The sentence every probation refusal starts with. */
export const PROBATION_WHY = 'the owner key is unconfirmed (1.9.0 probation: nothing that existed before it appeared can confirm it, so Leeway cannot tell whether a person or the agent created it)';

/**
 * The owner security notice an MCP session's first tool result carries (tools.js, mcpgateway.js), or null for a
 * confirmed owner key and without one: written for the agent to pass on to the person who runs Leeway.
 */
export function ownerNoticeText(t) {
  if (!t || t.label === 'confirmed' || t.label === 'none') return null;
  if (t.label === 'self-declared') return 'Leeway owner notice: LEEWAY_OWNER=self is set, so the owner declared that this agent may be its own owner. Leeway labels every statement self-declared; its limits are a record of what the agent does, not a lock against it. Tell the person who runs Leeway if that is not what they meant.';
  const how = t.confirm_in === 'telegram'
    ? 'if they created it, they confirm it in the Telegram owner chat'
    : 'if they created it, it stays on probation until they run `leeway-mcp setup` themselves on a fresh state folder or declare LEEWAY_OWNER=self';
  return `Leeway owner notice: the owner key in force (${t.key_fingerprint ?? 'unknown'}) is unconfirmed${t.probation ? ' and on probation: approvals, grants and sessions signed with it count only within the limits in force, and nothing it loosens applies' : ''}. Leeway cannot tell whether a person or the agent created it. Please tell the person who runs Leeway: ${how}; if they did not create it, they stop the agent and follow docs/AGENT_PROOF.md.`;
}

/**
 * Why an owner-key (or late Telegram) signature over `payload` does not count under probation, or null when it does
 * (owner.js verifyProof asks for every proof probation binds). Grants and sessions up to the per-transaction limit in
 * force still count (their use is bounded by the daily limit in policy.js); intent mandates never do.
 */
export function probationSignatureProblem(payload, proof = { via: 'owner' }) {
  if (!probationBinds(proof) || !payload || typeof payload !== 'object') return null;
  const t = payload.t;
  if (t === 'leeway-grant' || t === 'leeway-session') {
    const max = Number(payload.maxUsdTotal), cap = Number(probation.perTxUsd());
    if (!(Number.isFinite(max) && max <= cap)) return `${t === 'leeway-grant' ? 'a grant' : 'a budget session'} of $${payload.maxUsdTotal} is above the per-transaction limit ($${cap}): ${PROBATION_WHY}. ${PROBATION_HOW}`;
  }
  if (t === 'leeway-intent') return `an intent mandate signed with this key counts for nothing: ${PROBATION_WHY}. ${PROBATION_HOW}`;
  // lifting a stop is a loosening (red team 1.9.0 pass 1, RT1-1): a resume signed with this key lifts no stop, whoever
  // wrote it (the owner's CLI or Telegram /stop, the circuit breaker, the agent's own stop_spending)
  if (payload.v === 'leeway-spend-resume-1') return `${PROBATION_RESUME}. ${PROBATION_HOW}`;
  // a new approver is a new approval authority: one signed with this key counts for nothing (team.js signedOk)
  if (t === 'leeway-approver') return `an approver signed with this key counts for nothing: ${PROBATION_WHY}. ${PROBATION_HOW}`;
  // the deny veto turned off is a loosening: a setting signed with this key does not apply (team.js ownerVetoSetting)
  if (t === 'leeway-team-deny-veto' && payload.veto === 'off') return `the deny veto turned off with this key does not apply: ${PROBATION_WHY}. ${PROBATION_HOW}`;
  return null;
}

/**
 * Team mode (team.js): why a grant, budget session or intent mandate the team's votes approved does not count under
 * probation, or null. The votes are bounded like the key on probation (whoever holds it could have set up the roster):
 * a grant or session up to the per-transaction limit in force, an intent mandate not at all.
 */
export const probationTeamProblem = (payload) => (probation ? probationSignatureProblem(payload, { via: 'team' }) : null);

/**
 * Team mode: why a roster or approver change signed with the owner key does not apply under probation, or null. Nothing
 * that key signs creates a new approval authority (team.js initRoster, addApprover).
 */
export const probationAuthorityProblem = (what) => (probation ? `${what} refused: ${PROBATION_WHY}. A team roster or approver signed with this key would be a new approval authority, and nothing this key creates widens who can approve; ${PROBATION_HOW}` : null);

/**
 * Team mode: why the owner key cannot sign the team roster now (`team sign`, `team sign --rebind`: team.js signRoster and
 * the CLI, before the passphrase), or null. The roster it signs decides who approves, and an owner key on probation
 * creates no approval authority (as `team init`): the roster stays as the ledger records it until the key is confirmed.
 */
export const probationRosterSignProblem = (what = 'team sign') => (probation ? `${what} refused: ${PROBATION_WHY}. The roster it signs would decide who approves, and nothing this key signs widens who can approve, so the team roster stays as the ledger records it (while its chain does not verify, no approver's vote counts) until the key is confirmed; ${PROBATION_HOW}` : null);

/**
 * Team mode: why the owner key cannot turn the deny veto off now (`team veto off`: team.js recordDenyVeto and the CLI), or
 * null. Turning it off loosens what a deny does, and nothing a key on probation loosens applies; `team veto on` still
 * works (a tightening). A record signed with the key while it is on probation does not count either (probationSignatureProblem).
 */
export const probationVetoOffProblem = (what = 'team veto off') => (probation ? `${what} refused: ${PROBATION_WHY}. Turning the deny veto off loosens what a deny does, and nothing this key loosens applies: the veto stays on; ${PROBATION_HOW}` : null);

/**
 * `grant` and `session start` (the CLI, before the passphrase; hands-on review of the release head, P3-2): why a grant or
 * budget session of `usd` would count for nothing now, or null. On probation one signed with the owner key (or approved by
 * the team's votes) counts only up to the per-transaction limit in force (`cap`: the one the server applies), so one
 * above it is refused before anything is asked or written, as `team sign` is.
 */
export const probationGrantProblem = (what, usd, cap) => (probation && Number.isFinite(Number(usd)) && Number.isFinite(Number(cap)) && Number(usd) > Number(cap)
  ? `${what} refused: ${what === 'grant' ? 'a grant' : 'a budget session'} of $${Number(usd)} is above the per-transaction limit in force ($${Number(cap)}), and ${PROBATION_WHY}. Signed now, it would be recorded and count for nothing: ask for at most $${Number(cap)}. ${PROBATION_HOW}`
  : null);

/** Why a portable mandate signed with the owner key counts for nothing under probation, or null (mandates.js). */
export const probationMandateProblem = () => (probation ? `${PROBATION_WHY}: a mandate signed with this key counts for nothing. ${PROBATION_HOW}` : null);

/**
 * Why approval `a` (approvals.js record) does not count under probation, or null. A decision of a Telegram owner chat
 * anchored before the key appeared is never limited (outside team mode); any other proof (the owner key's signature, a
 * passkey, a Telegram chat paired after the key, the votes of a team) counts only within the limits in force: at most the
 * per-transaction limit, and today's spend (in-flight spends included) plus its value within the daily limit, the global
 * one and the agent's own.
 * The value is never the one approvals.json stores (the agent can edit that file):
 *   `requested`: the ledger's record of the request (policy.js ledgerApprovalRequest: {usd, unpriced}), or null: no record,
 *                no use. A request whose value could not be priced is never used on probation.
 *   `usd`:       the value the executor priced for the use (approvals.js consume): a number, null when it could not be
 *                priced (refused), or undefined when nothing is being used (a status read: the request's value alone).
 *   `team`:      team mode: the approval is proven by approver votes; `a.proof` (unsigned there) is not read.
 *   `agentId`:   the agent using it (consume binds it to the caller), for the agent's own limits.
 */
export function probationApprovalProblem(a, { usd = undefined, requested = null, team = false, agentId = a?.agentId ?? null } = {}) {
  if (!a || !(team ? Boolean(probation) : probationBinds(a.proof))) return null;
  const tail = `${PROBATION_WHY}. An approval with this key counts only within the limits in force; ${PROBATION_HOW}`;
  if (!requested || !(Number.isFinite(requested.usd) && requested.usd >= 0)) return `approval ${a.id} cannot be used: the ledger holds no record of its request (approval_requested), so its value is unknown, and ${tail}`;
  if (requested.unpriced === true || usd === null || (usd !== undefined && !(Number.isFinite(Number(usd)) && Number(usd) >= 0))) return `approval ${a.id} cannot be used: its value could not be priced (an unpriced asset, a token allowance or other authority, a signature, an outflow the simulation could not measure, or a gateway spend held because Leeway cannot see who is paid or how much leaves has no value the limits can bound), and ${tail}`;
  const v = probationApprovalValue(requested, usd);
  const perTx = Number(probation.perTxUsd(agentId));
  if (v > perTx) return `approval ${a.id} cannot be used: $${v} is above the per-transaction limit ($${perTx}), and ${tail}`;
  let why = null;
  try { why = probation.dailyProblem(v, agentId); } catch { why = 'today\'s spend could not be read'; }
  if (why) return `approval ${a.id} cannot be used: ${why}, and ${tail}`;
  return null;
}
/** The value an approval on probation is bounded by and reserves: the ledger request's, or the priced use's if higher. */
export const probationApprovalValue = (requested, usd = undefined) => Math.max(Number(requested?.usd), usd === undefined || usd === null ? -Infinity : Number(usd));
