// The session offer on a pending x402 approval card (LEEWAY_MCP_APPS=preview, card.js): when `leeway-mcp session
// suggest` would propose a budget session for the merchant of the payment on the card, the card shows those terms and
// the exact `leeway-mcp session start` command next to the decision-page button. Read-only and display only:
// - the suggestion is the CLI's (sessionsuggest.js suggestSessions) over the same verified, read-only ledger snapshot,
//   with the same inputs (owner-proof verification, the 1.3.0 owner-key rule, denylist, look-alike and known hosts,
//   active sessions), so the card never offers what the terminal would not;
// - nothing is started and nothing is written. The card cannot start a session and no tool can: the owner runs the
//   command in a terminal, where it asks for the owner passphrase (owner key) like every other `session start`;
// - no offer without an owner key (then `session start` is either refused, or, under the LEEWAY_UNKEYED_OWNER opt-out,
//   needs no passphrase: the card data reaches the agent too, so it would be handed a command that works without the
//   owner), in team mode (sessions are proposals with votes there), when the ledger cannot be used (fails
//   verification, went backwards, empty), or when the suggestion is for another agent.
// The suggestion is computed at most once a minute while the ledger and the sessions are unchanged (the approval card
// re-reads approval_status while it waits for the owner).
import { ledgerSnapshot, ledgerChainState, listSessions, policy } from './policy.js';
import { suggestSessions, ledgerRefusal, DEFAULT_DAYS, DEFAULT_HOURS } from './sessionsuggest.js';
import { decisionPayload } from './approvals.js';
import { verifyProof, ownerProofRequired, ownerKeyConfigured } from './owner.js';
import { teamEnabled } from './team.js';

let cached = { key: null, r: null };

/** Why no session offer can be made here right now, or null. */
export function offerRefusal() {
  if (!ownerKeyConfigured()) return 'no owner key: a session start would be refused, or would need no passphrase';
  if (teamEnabled()) return 'team mode: sessions are proposed and voted on';
  return null;
}

/** All suggestions as `leeway-mcp session suggest` computes them now (default window and length), or null. */
export function currentSuggestions(now = Date.now()) {
  if (offerRefusal()) return null;
  let st;
  try { st = ledgerChainState(); } catch { return null; }
  if (!st || !st.chainOk || !st.lines) return null;
  const recent = listSessions({ sinceHours: DEFAULT_DAYS * 24, now });
  const active = recent.filter((s) => s.status === 'active');
  const key = [st.size, st.mtimeMs, st.head, Math.floor(now / 60_000), recent.map((s) => `${s.id}:${s.status}`).join(',')].join('|');
  if (cached.key === key) return cached.r;
  const snap = ledgerSnapshot({ readOnly: true });
  if (ledgerRefusal(snap)) { cached = { key, r: null }; return null; }
  const knownHosts = recent.filter((s) => ['active', 'used_up', 'expired', 'ended'].includes(s.status)).flatMap((s) => s.merchants);
  const verifyDecision = (d) => verifyProof(decisionPayload(d.approval, d.paramsHash, d.useBy), d.proof);
  let r = null;
  try {
    r = suggestSessions({
      entries: snap.entries, now, days: DEFAULT_DAYS, hours: Math.min(policy.sessionMaxHours, DEFAULT_HOURS),
      limits: { sessionMaxHours: policy.sessionMaxHours, maxUsd: Math.min(policy.grantMaxUsd, policy.hardCapUsd), denylist: policy.denylist, knownHosts },
      activeSessions: active, verifyDecision, requireVerified: ownerProofRequired(),
    });
  } catch { r = null; }
  cached = { key, r };
  return r;
}

/**
 * The offer for a pending x402 request to merchant key `host` from agent `agentId` (null in single-agent mode), or
 * null: { merchant, budget_usd, per_payment_usd, max_payments, hours, trust, approvals, verified, command, covers_this }.
 * `covers_this`: whether the payment on the card (value_usd) would fit the proposed per-payment cap.
 */
export function sessionOfferFor({ host, agentId = null, valueUsd = null, now = Date.now() } = {}) {
  if (typeof host !== 'string' || !host) return null;
  let r;
  try { r = currentSuggestions(now); } catch { return null; }
  const s = r?.suggestions?.find((x) => x.merchant === host && (x.agent ?? null) === (agentId ?? null));
  if (!s) return null;
  return {
    merchant: s.merchant, budget_usd: s.budgetUsd, per_payment_usd: s.perPaymentUsd, max_payments: s.maxPayments, hours: s.hours,
    trust: s.trust === 'verified' ? 'verified' : 'ledger', approvals: s.evidence.approvals, verified: s.evidence.verified,
    command: s.command, covers_this: typeof valueUsd === 'number' && Number.isFinite(valueUsd) ? valueUsd <= s.perPaymentUsd : null,
  };
}

/** Tests: forget the cached suggestion. */
export function _forgetSessionOffer() { cached = { key: null, r: null }; }
