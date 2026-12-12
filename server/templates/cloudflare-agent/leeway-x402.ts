// Cloudflare's withX402Client (agents/x402) with Leeway deciding every payment. Uses Leeway's paid MCP tools, a
// preview (LEEWAY_PAID_MCP=preview, set by leeway.ts).
//
//   const paid = withLeeway(mcpClient, { leeway, serverUrl, network: 'base-sepolia', maxUsd: 1 });
//   const { result, paid } = await paid.callTool({ name: 'get_weather', arguments: { city: 'Lisbon' } });
//
// withX402Client asks a confirmation callback before it pays. Here that callback is Leeway: it sends the server's
// payment options to Leeway (x402_mcp_pay), which asks the server for the price itself, runs its limits, approvals and
// ledger, and returns a signed payment or a refusal. withX402Client then builds a payload of its own with `account`,
// and that payload never leaves this process: `account` is a stand-in with no key (its signatures are zeros), and the
// MCP client's callTool is wrapped BEFORE withX402Client binds it, so a paid request goes out with Leeway's payment
// in place of the stand-in's, or not at all. A paid request with no Leeway payment for that call (withX402Client used
// directly, a callback that said yes on its own, a second paid request in one call) throws: nothing is sent.
//
// Fails closed: parked for the owner, refused, Leeway unreachable or too slow, an unreadable answer, no option within
// the cap, a payment for an option the server did not offer: the callback says no and callTool throws
// LeewayPaymentError (status, approvalId). One idempotency key per call: resume a parked payment with
// callTool(params, { idempotencyKey: <the same key>, approvalId }) once the owner approved it in Leeway.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { withX402Client, normalizeNetwork } from 'agents/x402';
import { leewayPayment, LeewayPaymentError, type PaymentPayload } from 'leeway-mcp/adapters/x402-mcp';
import type { LeewayClient } from 'leeway-mcp/adapters';

const META = 'x402/payment';
export type Params = { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
type Option = { scheme: string; network: string; amount: string; asset: string; payTo: string; [k: string]: unknown };
interface Call { key: string; approvalId: string | null; payment: PaymentPayload | null; sent: boolean; refusal: LeewayPaymentError | null }
export interface PaidResult { result: any; paid: boolean; paymentResponse: unknown; idempotencyKey: string }
export interface LeewayX402Client { callTool(params: Params, o?: { idempotencyKey?: string; approvalId?: string | null }): Promise<PaidResult> }

const calls = new AsyncLocalStorage<Call>();
const sameOption = (a: Option, b: any) => (['scheme', 'network', 'asset', 'payTo', 'amount'] as const).every((k) => typeof b?.[k] === 'string' && b[k].toLowerCase() === String(a[k]).toLowerCase());

/**
 * Wrap an MCP SDK client (connected or not) so that Leeway pays its paid tool calls through withX402Client.
 * `maxUsd`: the most one call may cost (withX402Client's maxPaymentValue, USDC units); Leeway's limits apply on top.
 */
export function withLeeway(client: any, { leeway, serverUrl, network, maxUsd = 1, timeoutMs = 120_000 }: { leeway: Pick<LeewayClient, 'callTool'>; serverUrl: string; network: string; maxUsd?: number; timeoutMs?: number }): LeewayX402Client {
  if (typeof client?.callTool !== 'function') throw new Error('withLeeway needs an MCP SDK client');
  // SDK v2 clients (getProtocolEra) may send paid requests through request(), around the guard below: refused
  if (typeof client.getProtocolEra === 'function') throw new Error('withLeeway supports MCP SDK v1 clients only (@modelcontextprotocol/sdk 1.x, as package.json pins)');
  if (!(maxUsd > 0 && maxUsd <= 1000)) throw new Error('withLeeway: maxUsd must be above 0 and at most 1000');
  const wanted = normalizeNetwork(network);
  const cap = BigInt(Math.round(maxUsd * 1e6)); // USDC: 6 decimals

  // 1. the guard, in place before withX402Client binds callTool: only Leeway's payment for this call goes out
  const send = client.callTool.bind(client);
  Object.defineProperty(client, 'callTool', {
    configurable: true, writable: false, enumerable: false,
    value: (params: Params, ...rest: unknown[]) => {
      if (params?._meta?.[META] === undefined) return send(params, ...rest);
      const c = calls.getStore();
      if (!c?.payment || c.sent) throw new LeewayPaymentError({ status: 'refused', reason: 'a paid request with no Leeway payment for this call: nothing was sent (only Leeway pays here)' });
      c.sent = true;
      return send({ ...params, _meta: { ...params._meta, [META]: Buffer.from(JSON.stringify(c.payment)).toString('base64') } }, ...rest);
    },
  });

  // 2. Cloudflare's client with a stand-in account: it holds no key and its signatures are zeros (never sent)
  const account = { address: `0x${'00'.repeat(20)}` as const, signTypedData: async () => `0x${'00'.repeat(65)}` as const };
  const config = { account, network: wanted, maxPaymentValue: cap };
  const cf: any = withX402Client(client, config);

  // 3. the confirmation callback: Leeway's decision
  const decide = (c: Call, params: Params) => async (accepts: Option[]): Promise<boolean> => {
    // the options withX402Client would pay: exact, on this network, within the cap
    const usable = (Array.isArray(accepts) ? accepts : []).filter((r) => r?.scheme === 'exact' && r.network === wanted && /^\d{1,30}$/.test(String(r.amount)) && BigInt(r.amount) <= cap);
    try {
      if (!usable.length) throw new LeewayPaymentError({ status: 'refused', reason: `no payment option on ${network} within this client's cap ($${maxUsd}); Leeway was not asked`, idempotency_key: c.key });
      const p = await leewayPayment({ leeway, serverUrl, toolName: params.name, args: params.arguments ?? {}, paymentRequired: { accepts: usable }, idempotencyKey: c.key, approvalId: c.approvalId, timeoutMs });
      if (!usable.some((o) => sameOption(o, p?.accepted))) throw new LeewayPaymentError({ status: 'refused', reason: 'the payment is for an option the server did not offer: not sent', idempotency_key: c.key });
      c.payment = p;
      return true;
    } catch (e: any) {
      c.refusal = e instanceof LeewayPaymentError ? e : new LeewayPaymentError({ status: 'failed', reason: `no answer from Leeway (${String(e?.message ?? e).slice(0, 200)}): nothing was paid`, idempotency_key: c.key });
      return false;
    }
  };

  return {
    async callTool(params, { idempotencyKey = `cf-${randomUUID()}`, approvalId = null } = {}) {
      const c: Call = { key: idempotencyKey, approvalId, payment: null, sent: false, refusal: null };
      const result = await calls.run(c, () => cf.callTool(decide(c, params), params));
      if (c.refusal) throw c.refusal;
      const challenge = result?.isError ? result?._meta?.['x402/error'] : null;
      if (c.sent && challenge) throw new LeewayPaymentError({ status: 'payment_failed', reason: `the server refused Leeway's payment (${String(challenge.error ?? 'no reason').slice(0, 120)}); it is recorded as spent in Leeway's ledger and may have been settled`, idempotency_key: c.key });
      if (c.payment && !c.sent) throw new LeewayPaymentError({ status: 'failed', reason: 'withX402Client did not send the payment; nothing was sent. Leeway recorded it: call again with the same idempotencyKey to get the same payment', idempotency_key: c.key });
      if (challenge) throw new LeewayPaymentError({ status: 'refused', reason: `the server asks for a payment this client does not make (${String(challenge.error ?? 'no option it can pay').slice(0, 120)})`, idempotency_key: c.key });
      return { result, paid: c.sent, paymentResponse: result?._meta?.['x402/payment-response'] ?? null, idempotencyKey: c.key };
    },
  };
}
