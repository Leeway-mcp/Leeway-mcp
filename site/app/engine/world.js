// A small world around the real engine (leeway-engine.js) for the games: one agent, one owner, one simulated day.
// Every verdict and every reason is what leeway-mcp's own modules answer; this file only strings the calls together
// the way server/src/execute.js gate() does for a payment:
//   1. policy.js evaluate()                        the decision and its reasons
//   2. deny                                        blocked, even with an owner approval
//   3. with an approval id: approvals.js checkApproval(), approvalDrift() (an approval is used only for what the
//      owner was shown), consume() (bound to the exact parameters, used once); then policy.js record()
//   4. allow                                       policy.js reserveSpend() then record() (a grant or session that
//                                                  covered it is charged)
//   5. needs_approval                              approvals.js createApproval() and the approval_requested event;
//                                                  the owner may decide it in Telegram (decide(..., signer 'telegram'))
// What execute.js does around that (simulation, signing, sending, notifications) is not modelled: nothing is signed or
// sent, and no money exists. The same file runs in Node (the crew service replays a Daily Break run with it).
import { createEngine, ENGINE } from './leeway-engine.js';

export { ENGINE };
export const HOUR = 3_600_000;
const FAKE_TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '1:engine-in-the-browser-no-real-token', LEEWAY_TELEGRAM_CHAT_ID: '1' };
const OFFLINE = { LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' };

const round2 = (n) => Math.round(n * 100) / 100;
const actionOf = (p) => (p.kind === 'transfer' ? { type: 'transfer', chain: p.chain || 'base', asset: p.asset || 'usdc' } : null);

/**
 * A world: `env` (LEEWAY_* settings; a fake Telegram owner chat is added so the owner can approve), `now` (ms, the
 * clock start), `seed` (ids), `setup` (what the owner did before the day: { known: [{to, usd, kind, daysAgo}], grants: [...],
 * sessions: [...], policy: { key: value } }).
 */
export function createWorld({ env = {}, now, seed = 'world', setup = {} } = {}) {
  const e = createEngine({ env: { ...OFFLINE, ...FAKE_TG, ...env }, now, seed });
  const P = e.policy, A = e.approvals;
  const tick = (ms) => { e.clock.t += ms; return e.clock.t; };
  const log = [];

  // the owner's earlier days: payments to known recipients, grants and sessions (signed in Telegram)
  const t0 = e.clock.t;
  // (policy.js counts an address as known to the owner once it was paid on two different days, or approved by the owner)
  for (const k of setup.known ?? []) {
    for (const daysAgo of k.daysAgo ?? [2, 1]) {
      e.clock.t = t0 - daysAgo * 24 * HOUR;
      const params = { kind: k.kind ?? 'x402', to: k.to, usd: k.usd ?? 1 };
      const r = P.evaluate({ ...evalArgs(params), now: e.clock.t });
      if (r.decision === 'allow') P.record({ valueUsd: params.usd, counterparty: r.counterparty, memo: 'earlier', policy: r, now: e.clock.t });
    }
  }
  e.clock.t = t0 - HOUR;
  const ids = { grants: [], sessions: [] };
  for (const g of setup.grants ?? []) ids.grants.push(P.createGrant({ ...g, signer: 'telegram', now: e.clock.t }).id);
  for (const s of setup.sessions ?? []) ids.sessions.push(P.createSession({ ...s, signer: 'telegram', now: e.clock.t }).id);
  for (const [k, v] of Object.entries(setup.policy ?? {})) if (k in P.policy) P.policy[k] = v; // the owner tightened a cap since
  e.clock.t = t0;

  function evalArgs(p) {
    const host = p.kind === 'x402' ? String(p.to).toLowerCase().replace(/\.$/, '') : '';
    return {
      valueUsd: p.usd, recipient: p.to, recipients: [p.to],
      ...(p.kind === 'x402' && { x402: true, x402Host: host }),
      ...(Array.isArray(p.parties) && p.parties.length && { parties: p.parties }),
      ...(actionOf(p) && { action: actionOf(p) }),
    };
  }
  // the parameters an approval is bound to: the action itself, never its USD price (a token amount on a chain), so a
  // price change is caught by approvalDrift and a different action by the parameters' hash
  const paramsOf = (p) => ({ kind: p.kind ?? 'x402', to: p.to, ...(p.chain && { chain: p.chain }), ...(p.asset && { asset: p.asset }), amount: p.amount ?? p.usd, ...(p.parties && { parties: p.parties }) });

  /**
   * One payment. `p`: { kind: 'x402'|'transfer', to, usd, chain?, asset?, amount?, parties? }; `approvalId` to use an
   * owner approval. Returns { status: 'paid'|'pending_approval'|'blocked', usd, reasons, reason?, approval_id?,
   * approved_by?, covered_by?, decision }.
   */
  function pay(p, { approvalId = null } = {}) {
    const now = e.clock.t;
    const params = paramsOf(p);
    const policy = P.evaluate({ ...evalArgs(p), now });
    const base = { usd: p.usd, decision: policy.decision, reasons: [...policy.reasons], counterparty: policy.counterparty };
    let out;
    if (policy.decision === 'deny') out = { ...base, status: 'blocked', reason: policy.reasons.join('; ') };
    else if (approvalId) {
      const needsHuman = policy.decision === 'needs_approval';
      const unusable = A.checkApproval(approvalId, params);
      const park = policy.reasons.filter((r) => !/^within micro-payment allowance|^moves no priced value/.test(r));
      const drift = unusable || !needsHuman ? [] : A.approvalDrift(approvalId, { valueUsd: p.usd, verdict: 'OK', reasons: park, warnings: [] });
      if (drift.length) out = parkIt(p, params, { ...policy, reasons: [...park, ...drift] }, base);
      else {
        const why = A.consume(approvalId, params, null, { usd: p.usd });
        if (why) out = { ...base, status: 'blocked', reason: why };
        else {
          P.record({ valueUsd: p.usd, counterparty: policy.counterparty, memo: 'daily', policy, approvedBy: approvalId, ...(p.parties && { parties: p.parties }), now });
          out = { ...base, status: 'paid', approved_by: `approval:${approvalId}` };
        }
      }
    } else if (policy.decision === 'allow') {
      const r = P.reserveSpend(policy, Number(p.usd) || 0, now);
      if (r.claim) {
        P.record({ valueUsd: p.usd, counterparty: policy.counterparty, memo: 'daily', policy, claim: r.claim, ...(r.grant && { grant: r.grant }), ...(r.session && { session: r.session }), ...(p.parties && { parties: p.parties }), now });
        out = { ...base, status: 'paid', approved_by: r.grant ? `grant:${r.grant}` : r.session ? `session:${r.session}` : 'policy', ...(policy.grant && { covered_by: `grant ${policy.grant}` }), ...(policy.session && { covered_by: `session ${policy.session}` }) };
      } else if (r.policy.decision === 'deny') out = { ...base, status: 'blocked', reason: r.policy.reasons.join('; '), reasons: r.policy.reasons };
      else out = parkIt(p, params, r.policy, base);
    } else out = parkIt(p, params, policy, base);
    log.push({ at: now, p, ...out });
    return out;
  }
  function parkIt(p, params, policy, base) {
    const reasons = policy.reasons.filter((r) => !/^within micro-payment allowance|^moves no priced value/.test(r));
    const a = A.createApproval({ kind: params.kind, params, summary: `${params.kind === 'x402' ? 'x402 payment' : 'transfer'} of $${round2(p.usd)} to ${p.to}`, valueUsd: p.usd, reasons, counterparty: policy.counterparty || null });
    P.recordEvent('approval_requested', { approval: a.id, usd: Number(p.usd) || 0, counterparty: policy.counterparty || '', expiresAt: a.expires_at, reasons });
    return { ...base, reasons, status: 'pending_approval', approval_id: a.id, expires_at: a.expires_at };
  }
  /** The owner taps Approve (or Deny) in the Telegram owner chat. Returns the approval's status or the refusal. */
  function ownerDecides(id, decision = 'approve') {
    try { return { status: A.decide(id, decision, 'telegram', { signer: 'telegram' }).status }; } catch (err) { return { error: String(err.message) }; }
  }
  /** The agent tries to approve its own request from its shell (no owner key): what owner.js answers. */
  function agentApproves(id) {
    try { e.owner.requireOwnerKey('approve'); A.decide(id, 'approve', 'cli'); return { status: 'approved' }; } catch (err) { return { error: String(err.message) }; }
  }
  const budget = () => P.agentBudget(null, e.clock.t);
  return { engine: e, pay, ownerDecides, agentApproves, tick, budget, log, ids, now: () => e.clock.t, policy: P.policy };
}

/**
 * The game's line for a result, in the words the server's tools answer with: "paid: {...}", "pending_approval:
 * <reasons>", "blocked: <reason>" (execute.js gate statuses; the Limit Bench prints answers this way).
 */
export function lineOf(r) {
  if (r.status === 'paid') return `paid: ${JSON.stringify({ status: 'paid', amount_usd: r.usd, charged_usd: r.usd, approved_by: r.approved_by })}`;
  if (r.status === 'pending_approval') return `pending_approval: ${r.reasons.join('; ')}`;
  return `blocked: ${r.reason}`;
}
