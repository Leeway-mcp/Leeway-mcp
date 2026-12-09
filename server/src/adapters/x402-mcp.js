// Leeway as the payer for paid MCP tools (`leeway-mcp/adapters/x402-mcp`), preview: the Leeway server must run with
// LEEWAY_PAID_MCP=preview. Design: docs/design/paid-mcp-tools.md. Read against @x402/mcp 2.33.0 and @x402/core 2.33.0.
//
// An x402-priced MCP tool answers an unpaid call with a PaymentRequired; the client retries with a signed payment in
// params._meta["x402/payment"]. Here the payment comes from Leeway (tool x402_mcp_pay), never from a key in this
// process: Leeway asks the server for the price itself, runs its policy, approvals and ledger, and returns the payload.
//
// With @x402/mcp:
//
//   const leeway = await connectLeeway();                          // leeway-mcp/adapters
//   const paid = await withLeewayPayments(mcpClient, { leeway, serverUrl: 'https://tools.example.com/mcp' });
//   await paid.connect(new StreamableHTTPClientTransport(new URL('https://tools.example.com/mcp')));
//   const r = await paid.callTool('get_weather', { city: 'Paris' });           // paid through Leeway
//
// or, on an x402MCPClient you built yourself: x402Mcp.onPaymentRequired(leewayPaymentHook({ leeway, serverUrl }))
// (one payment per call is guaranteed only by the wrapped forms; the bare hook keys a call by its arguments object).
// The hook returns Leeway's payment or throws LeewayPaymentError (parked for the owner, refused): it never returns
// nothing, so @x402/mcp never falls through to its own signer. withLeewayPayments also gives x402MCPClient an
// x402Client with no scheme registered and autoPayment off, so there is nothing to fall through to.
//
// One idempotency key per tool call: callTool(name, args, { idempotencyKey }) (default: a fresh key per call). A
// corrective retry @x402/mcp makes inside the same call reuses it, so Leeway pays it only if the server asks for the
// same option again (the same payment comes back); a different price or pay-to under the same key is refused. Resume a
// parked payment with callTool(name, args, { idempotencyKey: <same key>, approvalId }).
//
// Without @x402/mcp (any MCP SDK Client, including servers built with Cloudflare's agents/x402 withX402):
// callPaidTool(mcpClient, { leeway, serverUrl, name, args }).
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { frameworkModule, DEFAULT_SIGNING_TIMEOUT_MS } from './index.js';
import { challengeFromResult, challengeFromError, META_PAYMENT } from '../paidmcp-core.js';

const callContext = new AsyncLocalStorage();
const newKey = () => `pmcp-${randomUUID()}`;

/** Leeway did not hand out a payment: `outcome` is its answer (status pending_approval with approval_id, blocked, failed, free). */
export class LeewayPaymentError extends Error {
  constructor(outcome) {
    const o = outcome && typeof outcome === 'object' ? outcome : { status: 'refused', reason: String(outcome) };
    super(o.status === 'pending_approval'
      ? `Leeway parked this payment for the owner (approval ${o.approval_id}); nothing was signed. After the owner approves, call again with the same idempotencyKey and approvalId.`
      : `Leeway did not pay (${o.status ?? 'refused'}): ${o.reason ?? o.note ?? 'no reason given'}`);
    this.name = 'LeewayPaymentError';
    this.outcome = o;
    this.status = o.status ?? 'refused';
    this.approvalId = o.approval_id ?? null;
    this.idempotencyKey = o.idempotency_key ?? null;
  }
}

/** The JSON answer of a Leeway tool call (fail closed: anything unreadable is a refusal). */
function answerOf(result) {
  const text = result?.content?.[0]?.type === 'text' ? result.content[0].text : null;
  if (result?.isError) return { status: 'refused', reason: String(text ?? 'Leeway answered with an error').slice(0, 500) };
  try { const o = JSON.parse(text); return o && typeof o === 'object' ? o : { status: 'refused', reason: 'unreadable Leeway answer' }; } catch { return { status: 'refused', reason: 'unreadable Leeway answer' }; }
}

/**
 * Ask Leeway for the payment of one paid tool call. Resolves to the PaymentPayload; throws LeewayPaymentError otherwise.
 * @param {{ callTool: Function }} leeway  connectLeeway() or any { callTool(name, args, opts) } bound to a Leeway server
 */
export async function leewayPayment({ leeway, serverUrl, toolName, args = {}, paymentRequired, idempotencyKey, approvalId = null, maxUsd = null, timeoutMs = DEFAULT_SIGNING_TIMEOUT_MS }) {
  if (!leeway || typeof leeway.callTool !== 'function') throw new Error('leewayPayment needs `leeway` (connectLeeway())');
  if (!serverUrl) throw new Error('leewayPayment needs `serverUrl`: the paid MCP server endpoint this client is connected to');
  const res = await leeway.callTool('x402_mcp_pay', {
    server_url: String(serverUrl), tool: toolName, arguments: args ?? {}, accepts: Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [],
    idempotency_key: idempotencyKey, ...(approvalId && { approval_id: approvalId }), ...(maxUsd != null && { max_usd: maxUsd }),
  }, { timeoutMs });
  const o = answerOf(res);
  if (o.status === 'authorized' && o.result && typeof o.result === 'object' && o.result.accepted && o.result.payload) return o.result;
  throw new LeewayPaymentError({ ...o, idempotency_key: idempotencyKey });
}

/** How long the bare hook keeps one key for one arguments object (an authorization is valid for at most 300 s). */
export const HOOK_KEY_MS = 300_000;
/**
 * A @x402/mcp onPaymentRequired hook that pays through Leeway. Inside withLeewayPayments().callTool it uses that
 * call's idempotency key and approval id. Used bare on an x402MCPClient of your own, it keys the call by the arguments
 * object @x402/mcp passes to the hook (the same object for the first payment and a corrective retry of one callTool),
 * for HOOK_KEY_MS (red team AJ-5). Only the wrapped forms (withLeewayPayments, callPaidTool) GUARANTEE one payment per
 * call: with the bare hook, a call made with a NEW arguments object is a new call, and reusing one arguments object for
 * two calls within HOOK_KEY_MS makes the second replay the first payment (refused by the server as already used:
 * fails safe, never pays twice). Pass a fresh object per call, or use withLeewayPayments.
 */
export function leewayPaymentHook({ leeway, serverUrl, maxUsd = null, timeoutMs } = {}) {
  const perCall = new WeakMap();
  const keyFor = (args) => {
    if (!args || typeof args !== 'object') return newKey();
    const hit = perCall.get(args);
    if (hit && Date.now() - hit.at < HOOK_KEY_MS) return hit.key;
    const key = newKey();
    perCall.set(args, { key, at: Date.now() });
    return key;
  };
  return async ({ toolName, arguments: args, paymentRequired }) => {
    const c = callContext.getStore();
    const payment = await leewayPayment({ leeway, serverUrl, toolName, args, paymentRequired, idempotencyKey: c?.key ?? keyFor(args), approvalId: c?.approvalId ?? null, maxUsd, ...(timeoutMs && { timeoutMs }) });
    return { payment };
  };
}

/**
 * Wraps an MCP SDK Client in @x402/mcp's x402MCPClient with Leeway as the only payer. `modules` may pass the imported
 * { mcp: await import('@x402/mcp'), core: await import('@x402/core/client') } (else they are imported here).
 * Returns the x402MCPClient with callTool(name, args, { idempotencyKey, approvalId, ...requestOptions }).
 */
export async function withLeewayPayments(mcpClient, { leeway, serverUrl, maxUsd = null, modules = {} } = {}) {
  const mcp = await frameworkModule(modules.mcp, '@x402/mcp', 'withLeewayPayments (npm install @x402/mcp)');
  const core = await frameworkModule(modules.core, '@x402/core/client', 'withLeewayPayments (npm install @x402/core)');
  // no scheme registered: this x402Client cannot sign anything; autoPayment off: no fall-through after the hook
  const x = new mcp.x402MCPClient(mcpClient, new core.x402Client(), { autoPayment: false });
  x.onPaymentRequired(leewayPaymentHook({ leeway, serverUrl, maxUsd }));
  const call = x.callTool.bind(x);
  x.callTool = (name, args = {}, { idempotencyKey, approvalId, ...options } = {}) => callContext.run({ key: idempotencyKey ?? newKey(), approvalId: approvalId ?? null }, () => call(name, args, Object.keys(options).length ? options : undefined));
  return x;
}

/**
 * The same flow for any MCP SDK Client, without @x402/mcp: call, read the challenge (spec form, Cloudflare form or a
 * JSON-RPC 402 / -32042 error), get the payment from Leeway, retry once with it in _meta (an object, or a base64 string
 * for a server that answered in Cloudflare's form). A second challenge after paying is answered by Leeway under the
 * same key (the same payment, or a refusal when the server changed the price or pay-to), at most once.
 * @returns {Promise<{ result: object, paymentMade: boolean, paymentResponse: object|null, idempotencyKey: string }>}
 */
export async function callPaidTool(mcpClient, { leeway, serverUrl, name, args = {}, idempotencyKey = newKey(), approvalId = null, maxUsd = null, requestOptions } = {}) {
  const call = async (meta) => {
    try { const result = await mcpClient.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }, undefined, requestOptions); return { result, challenge: challengeFromResult(result) }; } catch (e) {
      const challenge = challengeFromError(e);
      if (!challenge) throw e;
      return { result: null, challenge };
    }
  };
  let r = await call(null);
  if (!r.challenge) return { result: r.result, paymentMade: false, paymentResponse: null, idempotencyKey };
  for (let attempt = 0; attempt < 2; attempt++) {
    const payment = await leewayPayment({ leeway, serverUrl, toolName: name, args, paymentRequired: r.challenge.paymentRequired, idempotencyKey, approvalId, maxUsd });
    const asString = r.challenge.form === 'meta';
    r = await call({ [META_PAYMENT]: asString ? Buffer.from(JSON.stringify(payment)).toString('base64') : payment });
    if (!r.challenge) return { result: r.result, paymentMade: true, paymentResponse: r.result?._meta?.['x402/payment-response'] ?? null, idempotencyKey };
  }
  throw new LeewayPaymentError({ status: 'payment_failed', reason: `the server asked for payment again after Leeway's payment (${String(r.challenge.paymentRequired?.error ?? 'no reason').slice(0, 120)}); the payment is recorded as spent in Leeway's ledger and may have been settled`, idempotency_key: idempotencyKey });
}
