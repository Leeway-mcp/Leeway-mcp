// What is signed for a spend grant or a budget session: every field that decides what it covers. The owner signs it
// outside team mode (owner.js proofFor); in team mode each approver's vote covers its SHA-256 (team.js payloadHash).
// Pure functions, no state: policy.js uses them on every match, and an approver's CLI (teamgrants.js, distributed-team
// grants) recomputes the hash from the terms it shows before signing, so it never signs a hash it cannot check.

// The agent a grant is bound to (multi-agent mode) is signed too, only when set, so grants made before keep verifying.
export const grantPayload = (g) => ({ t: 'leeway-grant', v: 1, id: g.id, counterparty: g.counterparty, maxUsdTotal: g.maxUsdTotal, maxUsdPerTx: g.maxUsdPerTx ?? null, expiresAt: g.expiresAt, createdAt: g.createdAt, ...(g.agentId != null && { agentId: g.agentId }) });
export const sessionPayload = (s) => ({ t: 'leeway-session', v: 1, id: s.id, scope: 'x402', merchants: s.merchants, maxUsdTotal: s.maxUsdTotal, maxUsdPerPayment: s.maxUsdPerPayment, maxPayments: s.maxPayments ?? null, expiresAt: s.expiresAt, createdAt: s.createdAt, ...(s.agentId != null && { agentId: s.agentId }) });
/** The payload of a grant (subject 'grant') or a session (subject 'session'). */
export const teamGrantPayload = (subject, r) => (subject === 'session' ? sessionPayload(r) : grantPayload(r));
