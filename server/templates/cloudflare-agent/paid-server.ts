// A local paid MCP server built with Cloudflare's own withX402 (agents/x402) and the MCP SDK's McpServer, on
// 127.0.0.1 only. Testnet terms only (Base Sepolia USDC). Its facilitator is a STUB, also on 127.0.0.1: it checks the
// EIP-3009 signature, amount, pay-to, validity window and nonce, then "settles" on paper by marking the nonce used.
// Nothing is broadcast, nothing moves.
//
//   get_weather   $0.01 per call (inside the demo's micro-allowance: Leeway pays it)
//   deep_report   $0.40 per call (above it: Leeway parks it for the owner)
import http from 'node:http';
import { createHash } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { withX402 } from 'agents/x402';
import { verifyTypedData, getAddress, type Hex } from 'viem';
import { z } from 'zod';

export const PAY_TO = '0x2222222222222222222222222222222222222222';
const NETWORK = 'eip155:84532';
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] } as const;
const lc = (s: unknown) => String(s ?? '').toLowerCase();
type Handler = (req: http.IncomingMessage, body: any, res: http.ServerResponse) => Promise<[number, unknown]>;

/** An HTTP server on 127.0.0.1 that answers only requests addressed to its own host and port (421 otherwise). */
async function serve(handler: Handler) {
  let host = '';
  const server = http.createServer(async (req, res) => {
    if (req.headers.host !== host) { res.writeHead(421).end(); return; }
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 1_000_000) { res.writeHead(413).end(); return; } }
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { res.writeHead(400).end(); return; }
    const [status, out] = await handler(req, body, res).catch((): [number, unknown] => [500, { error: 'internal' }]);
    if (out === undefined) return; // the handler answered itself
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  return { host, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

/** The stub facilitator, over HTTP as withX402's HTTPFacilitatorClient calls it: /supported, /verify, /settle. */
async function startFacilitator() {
  const used = new Set<string>();
  const settlements: { to: string; value: string; transaction: string }[] = [];
  const check = async (p: any, req: any): Promise<string | null> => {
    const a = p?.payload?.authorization;
    if (!a || !p.payload.signature) return 'invalid_payload';
    if (lc(a.to) !== lc(req?.payTo) || String(a.value) !== String(req?.amount) || req?.network !== NETWORK) return 'wrong_terms';
    const now = Math.floor(Date.now() / 1000);
    if (!(Number(a.validAfter) <= now && now < Number(a.validBefore))) return 'expired';
    if (used.has(lc(a.nonce))) return 'nonce_already_used';
    const domain = { name: req.extra?.name ?? 'USDC', version: req.extra?.version ?? '2', chainId: 84532, verifyingContract: getAddress(req.asset) };
    const message = { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) };
    const ok = await verifyTypedData({ address: getAddress(a.from), domain, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature: p.payload.signature as Hex }).catch(() => false);
    return ok ? null : 'invalid_signature';
  };
  const s = await serve(async (req, body) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (req.method === 'GET' && path === '/supported') return [200, { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} }];
    const p = body?.paymentPayload, r = body?.paymentRequirements, payer = p?.payload?.authorization?.from;
    const why = req.method === 'POST' ? await check(p, r) : 'not_found';
    if (path === '/verify') return [200, why ? { isValid: false, invalidReason: why, payer } : { isValid: true, payer }];
    if (path !== '/settle') return [404, { error: 'not found' }];
    if (why) return [200, { success: false, errorReason: why, transaction: '', network: NETWORK, payer }];
    used.add(lc(p.payload.authorization.nonce));
    const transaction = `0x${createHash('sha256').update(lc(p.payload.authorization.nonce)).digest('hex')}`;
    settlements.push({ to: lc(p.payload.authorization.to), value: String(p.payload.authorization.value), transaction });
    return [200, { success: true, transaction, network: NETWORK, payer }];
  });
  return { url: `http://${s.host}`, settlements, close: s.close };
}

export async function startPaidServer() {
  const facilitator = await startFacilitator();
  const paidRequests: string[] = []; // tools called with a payment attached, as the server received them
  const build = () => {
    const server = withX402(new McpServer({ name: 'paid-mcp-demo', version: '1.0.0' }), { network: 'base-sepolia', recipient: PAY_TO, facilitator: { url: facilitator.url } });
    server.paidTool('get_weather', 'Weather for a city', 0.01, { city: z.string().max(64) }, {}, async ({ city }) => ({ content: [{ type: 'text', text: JSON.stringify({ city, forecast: 'sunny, 21 C' }) }] }));
    server.paidTool('deep_report', 'A long report on a topic', 0.4, { topic: z.string().max(64) }, {}, async ({ topic }) => ({ content: [{ type: 'text', text: JSON.stringify({ topic, report: 'twelve pages of findings' }) }] }));
    return server;
  };
  const s = await serve(async (req, body, res) => {
    if (req.method !== 'POST') return [405, { error: 'POST only' }];
    if (body?.params?._meta?.['x402/payment'] !== undefined) paidRequests.push(String(body.params.name));
    const server = build();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return [200, undefined];
  });
  return {
    url: `http://${s.host}/mcp`, host: s.host, settlements: facilitator.settlements, paidRequests,
    close: async () => { await s.close(); await facilitator.close(); },
  };
}
