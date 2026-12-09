// A local paid MCP server built with @x402/mcp itself (createPaymentWrapper + x402ResourceServer + the exact EVM
// scheme), so the payment Leeway returns is checked by the real server-side code. Testnet terms only (Base Sepolia
// USDC); the facilitator is a STUB: it verifies the EIP-3009 signature, amount, pay-to, validity window and nonce,
// then "settles" by marking the nonce used and inventing a transaction hash. Nothing is broadcast, nothing moves.
//
//   get_weather   $0.01 per call (inside the demo's micro-allowance)
//   deep_report   $0.40 per call (above it: parked for the owner)
//
// Run it alone with `node paid-server.mjs` (port 4022, or PORT).
import http from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { x402ResourceServer } from '@x402/core/server';
import { registerExactEvmScheme } from '@x402/evm/exact/server';
import { createPaymentWrapper } from '@x402/mcp';
import { verifyTypedData, getAddress } from 'viem';
import { z } from 'zod';

export const PAY_TO = '0x2222222222222222222222222222222222222222';
const NETWORK = 'eip155:84532';
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
const lc = (s) => String(s ?? '').toLowerCase();

/** The stub facilitator (a FacilitatorClient of @x402/core): verifies for real, settles on paper. */
export function stubFacilitator() {
  const used = new Set();
  const settlements = [];
  const check = async (p, req) => {
    const a = p?.payload?.authorization;
    if (!a || !p.payload.signature) return 'invalid_payload';
    if (lc(a.to) !== lc(req.payTo) || String(a.value) !== String(req.amount)) return 'wrong_pay_to_or_amount';
    const now = Math.floor(Date.now() / 1000);
    if (!(Number(a.validAfter) <= now && now < Number(a.validBefore))) return 'expired';
    if (used.has(lc(a.nonce))) return 'nonce_already_used';
    const domain = { name: req.extra?.name ?? 'USDC', version: req.extra?.version ?? '2', chainId: 84532, verifyingContract: getAddress(req.asset) };
    const message = { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) };
    const ok = await verifyTypedData({ address: getAddress(a.from), domain, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature: p.payload.signature }).catch(() => false);
    return ok ? null : 'invalid_signature';
  };
  return {
    settlements,
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} }; },
    async verify(p, req) { const why = await check(p, req); return why ? { isValid: false, invalidReason: why } : { isValid: true, payer: p.payload.authorization.from }; },
    async settle(p, req) {
      const why = await check(p, req);
      if (why) return { success: false, errorReason: why, transaction: '', network: NETWORK };
      used.add(lc(p.payload.authorization.nonce));
      const transaction = '0x' + createHash('sha256').update(lc(p.payload.authorization.nonce)).digest('hex');
      settlements.push({ to: lc(p.payload.authorization.to), value: String(p.payload.authorization.value), transaction });
      return { success: true, transaction, network: NETWORK, payer: p.payload.authorization.from };
    },
  };
}

export async function startPaidServer({ port = 0 } = {}) {
  const facilitator = stubFacilitator();
  const resourceServer = new x402ResourceServer(facilitator);
  registerExactEvmScheme(resourceServer);
  await resourceServer.initialize();
  const price = (usd) => resourceServer.buildPaymentRequirements({ scheme: 'exact', network: NETWORK, payTo: PAY_TO, price: usd, maxTimeoutSeconds: 120 });
  const weather = createPaymentWrapper(resourceServer, { accepts: await price('$0.01'), resource: { url: 'mcp://tool/get_weather', description: 'Weather, $0.01' } });
  const report = createPaymentWrapper(resourceServer, { accepts: await price('$0.40'), resource: { url: 'mcp://tool/deep_report', description: 'Deep report, $0.40' } });
  const build = () => {
    const s = new McpServer({ name: 'paid-mcp-example', version: '1.0.0' });
    s.registerTool('get_weather', { description: 'Weather for a city ($0.01 per call, x402)', inputSchema: { city: z.string().max(64) } },
      weather(async ({ city }) => ({ content: [{ type: 'text', text: JSON.stringify({ city, forecast: 'sunny', note: 'paid tool output' }) }] })));
    s.registerTool('deep_report', { description: 'A long report ($0.40 per call, x402)', inputSchema: { topic: z.string().max(64) } },
      report(async ({ topic }) => ({ content: [{ type: 'text', text: JSON.stringify({ topic, report: 'twelve pages of insight' }) }] })));
    return s;
  };
  const httpServer = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    for await (const c of req) body += c;
    const server = build();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, JSON.parse(body || 'null'));
  });
  await new Promise((r) => httpServer.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${httpServer.address().port}/mcp`, settlements: facilitator.settlements, close: () => new Promise((r) => httpServer.close(r)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startPaidServer({ port: Number(process.env.PORT ?? 4022) });
  console.log(`paid MCP server (stub facilitator, nothing settles) at ${s.url}`);
}
