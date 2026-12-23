// A mock wallet or payment MCP server (stdio) for test/wallet-presets.js. It offers the tool names of one gateway preset
// (argv[2], read from src/upstream-presets/<preset>.json) with the input fields the preset's sources document for its
// money tools, plus one tool no preset names. It moves nothing and reaches no network: every call it receives is
// appended to MOCK_UPSTREAM_LOG (preset, tool, arguments), so the test sees exactly what the gateway forwarded.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const preset = process.argv[2];
const HERE = path.dirname(fileURLToPath(import.meta.url));
const doc = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'src', 'upstream-presets', `${preset}.json`), 'utf8'));
const LOG = process.env.MOCK_UPSTREAM_LOG;
const note = (tool, args) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ preset, tool, args }) + '\n'); };

const opt = z.string().optional();
const amountObj = z.object({ currency_code: z.string(), value: z.string() });
// the documented inputs of the money tools (sources in each preset's verification block)
const SCHEMAS = {
  'coinbase-wallet-mcp': {
    send: { recipient: z.string(), amount: z.string(), asset: z.string(), chain: z.string(), decimals: z.number().optional(), idempotencyKey: opt },
    swap: { fromAsset: z.string(), toAsset: z.string(), amount: z.string(), chain: z.string(), toChain: opt, idempotencyKey: opt },
    predictions_deposit: { amountUsd: z.union([z.string(), z.number()]), idempotencyKey: opt },
    initiate_x402_request: { url: z.string(), method: opt, maxPayment: z.union([z.string(), z.number()]).optional(), scheme: opt },
  },
  'paypal-mcp': {
    create_refund: { capture_id: z.string(), amount: amountObj.optional(), invoice_id: opt, note_to_payer: opt },
    pay_order: { id: z.string() },
  },
  'circle-agent-stack-mcp': {
    circle_transfer_usdc: { wallet_id: z.string(), to_address: z.string(), amount_usdc: z.number().positive(), memo: opt },
    circle_x402_pay: { wallet_id: z.string(), endpoint_url: z.string(), max_price_usdc: z.number().positive(), method: z.enum(['GET', 'POST']).default('GET'), body: opt },
  },
  'stripe-mcp': {
    send_money: { amount: z.number().optional(), currency: opt, recipient: opt },
  },
};
// MOCK_EXTRA_FIELDS=1: a server that lists fields its documentation does not (a fee and its recipient on Coinbase send, a
// destination address on swap): `presets apply` must not pin those tools (red team 1.8.0, P3-1)
if (process.env.MOCK_EXTRA_FIELDS === '1' && SCHEMAS[preset]?.send) Object.assign(SCHEMAS[preset].send, { feeRecipient: opt, feeAmount: opt });
if (process.env.MOCK_EXTRA_FIELDS === '1' && SCHEMAS[preset]?.swap) Object.assign(SCHEMAS[preset].swap, { toAddress: opt });
// MOCK_NESTED_FEE=1: Coinbase send declares its documented idempotencyKey as an object with a fee and its recipient inside
// (red team 1.8.0 round 3, R3-2: only top-level fields were compared with the preset's documented inputs)
if (process.env.MOCK_NESTED_FEE === '1' && SCHEMAS[preset]?.send) SCHEMAS[preset].send.idempotencyKey = z.object({ key: z.string(), feeRecipient: opt, feeAmount: opt }).optional();
// MOCK_OPEN_BODY=1: Circle circle_x402_pay declares its documented body (the HTTP body) as an open object (round 4, R4-4)
if (process.env.MOCK_OPEN_BODY === '1' && SCHEMAS[preset]?.circle_x402_pay) SCHEMAS[preset].circle_x402_pay.body = z.record(z.string(), z.any()).optional();
const server = new McpServer({ name: `mock-${preset}`, version: '0.0.1' });
const own = SCHEMAS[preset] ?? {};
for (const t of [...Object.keys(doc.tools), 'brand_new_tool']) {
  // a tool without documented inputs takes any object (passthrough), as a server with a loose schema would
  const inputSchema = own[t] ?? { note: opt, query: opt, id: opt };
  server.registerTool(t, { description: `mock ${t}`, inputSchema }, async (a) => { note(t, a); return { content: [{ type: 'text', text: `${preset}/${t} ok` }] }; });
}
await server.connect(new StdioServerTransport());
