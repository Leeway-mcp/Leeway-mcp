// Paid MCP tools: the pieces that neither sign nor read Leeway's state, shared by paidmcp.js (the Leeway server) and the
// adapter leeway-mcp/adapters/x402-mcp (the agent's process). No import of the policy, ledger or signers.
export const META_PAYMENT = 'x402/payment';
export const META_PAYMENT_RESPONSE = 'x402/payment-response';
export const META_CF_ERROR = 'x402/error'; // Cloudflare agents/x402
const isChallenge = (o) => Boolean(o && typeof o === 'object' && !Array.isArray(o) && Array.isArray(o.accepts));
const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
/**
 * The x402 PaymentRequired in a tools/call result, or null. Only an error result (isError: true) can carry one, as the
 * spec says: a successful result that happens to contain an `accepts` list is tool output, never a payment request.
 * Order: structuredContent (spec, preferred), _meta["x402/error"] (Cloudflare), content[0].text as JSON (spec fallback).
 * @returns {{ paymentRequired: object, form: 'structured'|'meta'|'text' } | null}
 */
export function challengeFromResult(result) {
  if (!result || typeof result !== 'object' || result.isError !== true) return null;
  if (isChallenge(result.structuredContent)) return { paymentRequired: result.structuredContent, form: 'structured' };
  const m = result._meta?.[META_CF_ERROR];
  if (isChallenge(m)) return { paymentRequired: m, form: 'meta' };
  const first = Array.isArray(result.content) ? result.content[0] : null;
  if (first?.type === 'text' && typeof first.text === 'string' && first.text.length <= 65536) {
    const o = parseJson(first.text);
    if (isChallenge(o)) return { paymentRequired: o, form: 'text' };
  }
  return null;
}
/** The PaymentRequired in a JSON-RPC error (402, or -32042 with it in data or data.x402), as @x402/mcp reads it; or null. */
export function challengeFromError(e) {
  if (!e || (e.code !== 402 && e.code !== -32042)) return null;
  const d = e.data;
  if (isChallenge(d)) return { paymentRequired: d, form: 'jsonrpc-error' };
  if (e.code === -32042 && isChallenge(d?.x402)) return { paymentRequired: d.x402, form: 'jsonrpc-error' };
  return null;
}

