// What leeway-mcp decides for one x402 payment on a fresh install with its default limits: nothing spent today, no
// owner key, no grants, sessions, lists, budgets or policy file, no LEEWAY_* settings. "Check before you pay" uses it to
// say whether Leeway would pay a 402 on its own, hold it for the owner, or refuse it.
//
// It is the path server/src/policy.js evaluate() takes in that state, with its reasons word for word and in its order.
// The crew service cannot run evaluate() itself (it opens the owner's ledger under ~/.leeway-mcp and needs viem from
// server/node_modules, neither of which exists on the crew host), so community/crew/test/miniapp-check.test.mjs runs the
// real evaluate() in a child process with a scratch state folder (test/miniapp-policy-probe.mjs) and compares every
// decision and reason below with it, for a grid of amounts and flags. A change in policy.js fails that test.

/** leeway-mcp's defaults (server/src/policy.js `policy`, server/src/owner.js, no LEEWAY_* in the environment). */
export const DEFAULT_LIMITS = Object.freeze({
  dailyLimitUsd: 50, // LEEWAY_DAILY_LIMIT_USD
  perTxLimitUsd: 25, // LEEWAY_PER_TX_LIMIT_USD
  hardCapUsd: 500, // LEEWAY_HARD_CAP_USD
  microAllowanceUsd: 1, // LEEWAY_MICRO_ALLOWANCE_USD
  microDailyUsd: 5, // no owner key, no opt-out: MICRO_DAILY_UNKEYED_USD (at most the daily limit)
  maxTxPerHour: 20, // LEEWAY_MAX_TX_PER_HOUR
  requireApproval: true, // LEEWAY_REQUIRE_APPROVAL
  lookalikePrefix: 4, // LEEWAY_LOOKALIKE_PREFIX (lookalike-core.js LOOKALIKE_PREFIX)
  lookalikeSuffix: 4, // LEEWAY_LOOKALIKE_SUFFIX
});

// policy.js MICRO_PER_USD, microOf, usdShown, microUp and fitsBudget, copied as they are (the test checks each line)
const MICRO_PER_USD = 1e6;
const microOf = (x) => { if (!Number.isFinite(x)) return null; const m = Math.round(x * MICRO_PER_USD); return Number.isSafeInteger(m) && Math.abs(m - x * MICRO_PER_USD) < 1e-6 ? m : null; };
const usdShown = (n) => { const r = Number(Number(n).toFixed(6)); return Math.abs(r * 100 - Math.round(r * 100)) < 1e-6 ? r.toFixed(2) : String(r); };
const microUp = (x) => { const m = microOf(x); return m === 0 && x > 0 ? 1 : m; };
const fitsBudget = (spent, add, limit) => {
  const a = microUp(spent), b = microUp(add), c = microOf(limit);
  return a != null && b != null && c != null ? a + b <= c : spent + add <= limit;
};

export const REPUTATION_UNAVAILABLE = 'counterparty reputation unavailable (reputation service down or rate-limited): the micro-allowance and grants do not apply only because reputation is unknown; retry in a minute';

/**
 * @param {object} o
 * @param {number}   o.valueUsd                 what the option charges (upto: its maximum)
 * @param {boolean}  [o.flagged]                GoPlus flags on the pay-to (x402_pay reads them before paying)
 * @param {boolean}  [o.reputationUnavailable]  GoPlus could not answer
 * @param {string[]} [o.screened]               sanctions.js screenReasons for the merchant and the pay-to
 * @param {string[]} [o.lookalikes]             look-alike reasons (the pay-to imitates an address the user knows)
 * @returns {{decision: 'allow'|'needs_approval'|'deny', reasons: string[]}}
 */
export function defaultDecision({ valueUsd, flagged = false, reputationUnavailable = false, screened = [], lookalikes = [] }, L = DEFAULT_LIMITS) {
  const reasons = [];
  let decision = 'allow';
  const deny = (r) => { decision = 'deny'; reasons.push(r); };
  const ask = (r) => { if (decision !== 'deny') decision = 'needs_approval'; reasons.push(r); };
  if (!(valueUsd >= 0)) deny('value must be a non-negative number');
  if (flagged) deny('counterparty is flagged as malicious');
  for (const r of screened) deny(r);
  if (valueUsd > L.hardCapUsd) deny(`exceeds hard cap of $${L.hardCapUsd}`);
  if (decision !== 'deny') for (const r of lookalikes) ask(r);
  if (decision !== 'deny') {
    const isMicro = valueUsd <= L.microAllowanceUsd;
    const microCapHit = isMicro && valueUsd > 0 && !fitsBudget(0, valueUsd, L.microDailyUsd);
    const microOk = isMicro && !microCapHit && valueUsd <= L.perTxLimitUsd && fitsBudget(0, valueUsd, L.dailyLimitUsd);
    if (microOk && decision === 'allow' && !reputationUnavailable) {
      reasons.push(valueUsd === 0 ? `moves no priced value (counts toward the limit of ${L.maxTxPerHour} transactions per hour)` : `within micro-payment allowance ($${L.microAllowanceUsd})`);
    } else if (!microOk) {
      if (valueUsd > L.perTxLimitUsd) ask(`above per-transaction limit of $${L.perTxLimitUsd}`);
      if (valueUsd > 0 && !fitsBudget(0, valueUsd, L.dailyLimitUsd)) ask(`above remaining daily budget ($${usdShown(L.dailyLimitUsd)} of $${L.dailyLimitUsd})`);
      if (decision === 'allow' && L.requireApproval && valueUsd > L.microAllowanceUsd) ask('owner requires approval for non-micro spends');
    }
  }
  if (reputationUnavailable) ask(REPUTATION_UNAVAILABLE);
  if (decision === 'allow' && !reasons.length) reasons.push('within all limits');
  return { decision, reasons };
}
