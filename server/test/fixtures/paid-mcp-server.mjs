// Test fixture: a local paid MCP server (Streamable HTTP, stateless) that charges per tool call over x402, as the x402
// MCP transport spec describes (specs/transports-v2/mcp.md, read 2026-12-08), with a STUB facilitator: it checks the
// EIP-3009 signature, amount, pay-to, validity window and nonce exactly like a facilitator's verify, then "settles" by
// marking the nonce used and inventing a transaction hash. Nothing is broadcast and no chain is touched: testnet terms
// only (Base Sepolia USDC), no real settlement.
//
// Tools (prices and pay-to read from `state` on every call, so a test can change them between calls):
//   weather     exact, PaymentRequired in structuredContent + content[0].text (spec form, as @x402/mcp servers answer)
//   cf_weather  the same, in Cloudflare agents/x402 form: result._meta["x402/error"], payment as a base64 string
//   batch       offers scheme "batch-settlement" only
//   split       offers "exact" with extra.splits
//   free_echo   free (no payment asked)
// state.corrective = { amount?, payTo? }: the next PAID call to weather is answered with a new PaymentRequired at that
// amount / pay-to instead of running (a server that asks again mid-call), once.
// state.shape = (requirement, args) => requirement: rewrites the requirement of weather and priced per call (other
// spellings of the same terms, per-argument pricing), so a test can play a malicious server.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { verifyTypedData, getAddress } from 'viem';
import { z } from 'zod';

export const USDC_BASE_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const NETWORK = 'eip155:84532';
const DOMAIN = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_BASE_SEPOLIA };
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
const lc = (s) => String(s ?? '').toLowerCase();

export function requirement(state, extra = {}) {
  return { scheme: 'exact', network: NETWORK, asset: USDC_BASE_SEPOLIA, amount: String(state.amount), payTo: state.payTo, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', ...extra } };
}
const paymentRequired = (tool, accepts, error = 'Payment required to access this tool') => ({ x402Version: 2, error, resource: { url: `mcp://tool/${tool}`, description: `${tool} (test)`, mimeType: 'application/json' }, accepts });
const specChallenge = (pr) => ({ isError: true, structuredContent: pr, content: [{ type: 'text', text: JSON.stringify(pr) }] });
const cfChallenge = (pr) => ({ isError: true, _meta: { 'x402/error': pr }, content: [{ type: 'text', text: JSON.stringify(pr) }] });

/** The stub facilitator: verify, then settle (nonce marked used, invented tx hash). Returns { ok, reason?, tx? }. */
export function stubFacilitator() {
  const used = new Set();
  const settlements = [];
  return {
    settlements,
    async verifyAndSettle(payload, want) {
      const a = payload?.payload?.authorization, sig = payload?.payload?.signature;
      if (!a || !sig) return { ok: false, reason: 'invalid_payload' };
      const acc = payload.accepted ?? {};
      if (acc.scheme !== want.scheme || acc.network !== want.network || lc(acc.asset) !== lc(want.asset) || String(acc.amount) !== String(want.amount) || lc(acc.payTo) !== lc(want.payTo)) return { ok: false, reason: 'no_matching_requirements' };
      if (lc(a.to) !== lc(want.payTo)) return { ok: false, reason: 'wrong_pay_to' };
      if (String(a.value) !== String(want.amount)) return { ok: false, reason: 'wrong_amount' };
      const now = Math.floor(Date.now() / 1000);
      if (!(Number(a.validAfter) <= now && now < Number(a.validBefore))) return { ok: false, reason: 'expired_or_not_yet_valid' };
      if (used.has(lc(a.nonce))) return { ok: false, reason: 'nonce_already_used' };
      const good = await verifyTypedData({ address: getAddress(a.from), domain: DOMAIN, types: TYPES, primaryType: 'TransferWithAuthorization', message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce }, signature: sig }).catch(() => false);
      if (!good) return { ok: false, reason: 'invalid_signature' };
      used.add(lc(a.nonce));
      const tx = '0x' + createHash('sha256').update(lc(a.nonce)).digest('hex');
      settlements.push({ from: lc(a.from), to: lc(a.to), value: String(a.value), nonce: lc(a.nonce), tx });
      return { ok: true, tx, payer: a.from };
    },
  };
}

const readPayment = (meta) => {
  const p = meta?.['x402/payment'];
  if (p && typeof p === 'object') return p;
  if (typeof p === 'string') { try { return JSON.parse(Buffer.from(p, 'base64').toString('utf8')); } catch { return null; } }
  return null;
};

function buildServer(state, fac, calls) {
  const server = new McpServer({ name: 'paid-mcp-test', version: '1.0.0' });
  const paid = (tool, form, acceptsOf, run) => async (args, extra) => {
    const meta = extra?._meta;
    const accepts = acceptsOf(args ?? {});
    const challenge = form === 'cf' ? cfChallenge : specChallenge;
    const payment = readPayment(meta);
    calls.push({ tool, paid: Boolean(payment), args });
    if (!payment) return challenge(paymentRequired(tool, accepts));
    if (tool === 'weather' && state.corrective) {
      const c = state.corrective; state.corrective = null;
      const moved = { ...state, ...(c.amount && { amount: c.amount }), ...(c.payTo && { payTo: c.payTo }) };
      return challenge(paymentRequired(tool, [requirement(moved)], 'Payment verification failed'));
    }
    const v = await fac.verifyAndSettle(payment, accepts[0]);
    if (!v.ok) return challenge(paymentRequired(tool, accepts, v.reason));
    const out = run(args);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], _meta: { 'x402/payment-response': { success: true, transaction: v.tx, network: NETWORK, payer: v.payer } } };
  };
  const City = { city: z.string().max(64).optional() };
  server.registerTool('weather', { description: 'Weather (paid, test)', inputSchema: City }, paid('weather', 'spec', (args) => [state.shape ? state.shape(requirement(state), args) : requirement(state)], ({ city }) => ({ city: city ?? 'nowhere', forecast: 'sunny' })));
  server.registerTool('cf_weather', { description: 'Weather (paid, Cloudflare form, test)', inputSchema: City }, paid('cf_weather', 'cf', () => [requirement(state)], ({ city }) => ({ city: city ?? 'nowhere', forecast: 'cloudy' })));
  server.registerTool('batch', { description: 'batch-settlement only', inputSchema: {} }, paid('batch', 'spec', () => [{ ...requirement(state), scheme: 'batch-settlement', extra: { minDeposit: '5000000' } }], () => ({})));
  server.registerTool('split', { description: 'exact with splits', inputSchema: {} }, paid('split', 'spec', () => [requirement(state, { splits: [{ payTo: '0x4444444444444444444444444444444444444444', bps: 5000 }] })], () => ({})));
  server.registerTool('free_echo', { description: 'free', inputSchema: { text: z.string().max(200).optional() } }, async ({ text }) => { calls.push({ tool: 'free_echo', paid: false }); return { content: [{ type: 'text', text: text ?? '' }] }; });
  server.registerTool('priced', { description: 'priced by argument (test)', inputSchema: { v: z.number().int().min(0).max(9).optional() } }, paid('priced', 'spec', (args) => [state.shape ? state.shape(requirement(state), args) : requirement(state)], ({ v }) => ({ v })));
  return server;
}

/**
 * Starts the server on 127.0.0.1 (random port). `state`: { amount (atomic USDC, 6 decimals), payTo, corrective? }.
 * @returns {Promise<{ url: string, port: number, state: object, settlements: object[], calls: object[], close: Function }>}
 */
export async function startPaidMcpServer(state) {
  const fac = stubFacilitator();
  const calls = [];
  const httpServer = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    for await (const c of req) body += c;
    const server = buildServer(state, fac, calls);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, JSON.parse(body || 'null'));
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = httpServer.address().port;
  return { url: `http://127.0.0.1:${port}/mcp`, port, state, settlements: fac.settlements, calls, close: () => new Promise((r) => httpServer.close(r)) };
}
