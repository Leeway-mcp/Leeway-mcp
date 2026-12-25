// A fake exchange MCP server (stdio) for test/trading-pack.js: it offers the tool names of the ccxt-mcp or the okx-trade-mcp
// gateway preset (argv[2]), plus tools neither preset names: `brand_new_tool`, and for ccxt `execute_route` (in the ccxt
// repository after 0.1.3, not in the preset). It reaches no exchange, holds no key and moves nothing: every call it
// receives is appended to MOCK_UPSTREAM_LOG, so the test sees exactly what the gateway forwarded.
//
// The order and funds tools take the input fields of the published packages (ccxt-mcp 0.1.3 js/tools/trade.js and
// funds.js; @okx_ai/okx-trade-mcp 1.5.3 dist/index.js); every other tool takes a loose object.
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
const params = z.record(z.string(), z.any()).optional();

const SCHEMAS = {
  'ccxt-mcp': {
    create_order: { account: opt, symbol: z.string(), type: z.string(), side: z.enum(['buy', 'sell']), amount: z.number().positive().optional(), cost: z.number().positive().optional(), price: z.number().positive().optional(), params, confirm: opt },
    edit_order: { account: opt, id: z.string(), symbol: z.string(), type: opt, side: z.enum(['buy', 'sell']).optional(), amount: z.number().positive().optional(), price: z.number().positive().optional(), params, confirm: opt },
    cancel_order: { account: opt, id: z.string(), symbol: opt, params },
    withdraw: { account: opt, code: z.string(), amount: z.number().positive(), address: z.string(), tag: opt, network: opt, params, confirm: opt },
    transfer: { account: opt, code: z.string(), amount: z.number().positive(), fromAccount: z.string(), toAccount: z.string(), params, confirm: opt },
    set_leverage: { account: opt, leverage: z.number().positive(), symbol: opt, params, confirm: opt },
    get_tickers: { exchange: opt, symbols: z.array(z.string()).optional() },
    get_balance: { account: opt },
  },
  'okx-trade-mcp': {
    spot_place_order: { instId: z.string(), tdMode: z.enum(['cash', 'cross', 'isolated']), side: z.enum(['buy', 'sell']), ordType: z.enum(['market', 'limit', 'post_only', 'fok', 'ioc']), sz: z.string(), tgtCcy: z.enum(['base_ccy', 'quote_ccy']).optional(), px: opt, clOrdId: opt },
    spot_cancel_order: { instId: z.string(), ordId: opt, clOrdId: opt },
    account_transfer: { ccy: z.string(), amt: z.string(), from: z.string(), to: z.string(), type: opt, subAcct: opt, clientId: opt },
    spot_set_leverage: { instId: opt, ccy: opt, lever: z.string(), mgnMode: z.string() },
    market_get_ticker: { instId: z.string() },
    account_get_balance: { ccy: opt },
  },
};
const own = SCHEMAS[preset] ?? {};
const extra = preset === 'ccxt-mcp' ? ['brand_new_tool', 'execute_route'] : ['brand_new_tool', 'swap_place_order'];
const server = new McpServer({ name: `mock-${preset}`, version: '0.0.1' });
for (const t of [...Object.keys(doc.tools), ...extra]) {
  const inputSchema = own[t] ?? { note: opt, query: opt, id: opt, symbol: opt, instId: opt };
  server.registerTool(t, { description: `mock ${t}`, inputSchema }, async (a) => {
    note(t, a);
    return { content: [{ type: 'text', text: `${preset}/${t} ok` }] };
  });
}
await server.connect(new StdioServerTransport());
