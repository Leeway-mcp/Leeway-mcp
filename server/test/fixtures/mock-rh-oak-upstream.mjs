// A fake MCP server (stdio) for test/gateway-presets-rh-oak.js: it offers the tool names of the robinhood-trading-mcp or
// the oak-agent-kit-mcp preset (argv[2]) plus one tool neither preset names (`brand_new_tool`). It moves nothing, holds no
// key and reaches no network: every call it receives is appended to MOCK_UPSTREAM_LOG, so the test sees exactly what the
// gateway forwarded.
//
// Input schemas:
// - Robinhood publishes none. The order tools below use an ASSUMED schema (dollar_amount or quantity, symbol, side, type,
//   ref_id), the one examples/spend-firewall/robinhood-assumed-mapping.json is written against. Every other tool takes a
//   loose object.
// - Oak: swap takes the fields Oak's tool reference documents (from, to, amountIn in base units, slippageBps, quoteId). Like
//   the real server, an action tool only prepares: it answers with an action ID, and oak_execute "signs" an action ID this
//   server issued, once.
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
const note = (tool, args, extra = {}) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ preset, tool, args, ...extra }) + '\n'); };
const opt = z.string().optional();

// ASSUMED Robinhood order schema (Robinhood publishes none)
const rhOrder = {
  account_number: opt, symbol: z.string(), side: z.enum(['buy', 'sell']), type: z.enum(['market', 'limit', 'stop_limit', 'stop_market']),
  dollar_amount: opt, quantity: opt, limit_price: opt, stop_price: opt, time_in_force: opt, ref_id: z.string(),
};
const SCHEMAS = {
  'robinhood-trading-mcp': {
    place_equity_order: rhOrder,
    place_crypto_order: rhOrder,
    get_equity_quotes: { symbols: z.string() },
  },
  'oak-agent-kit-mcp': {
    swap: { from: z.string(), to: z.string(), amountIn: opt, slippageBps: z.number().int().optional(), quoteId: opt },
    quote: { from: z.string(), to: z.string(), amountIn: z.string(), slippageBps: z.number().int().optional() },
    oak_execute: { actionId: z.string() },
    balances: {},
  },
};
const ACTION_TOOLS = new Set(['swap', 'send', 'bridge', 'lend', 'withdraw', 'borrow', 'repay', 'park_cash', 'collect_earnings', 'move_pool', 'pay_many', 'oak_prepare', 'run_tool', 'oak_plan_run']);
const issued = new Map(); // actionId -> { tool, args, executed }
let seq = 0;

const server = new McpServer({ name: `mock-${preset}`, version: '0.0.1' });
const own = SCHEMAS[preset] ?? {};
for (const t of [...Object.keys(doc.tools), 'brand_new_tool']) {
  const inputSchema = own[t] ?? { note: opt, query: opt, id: opt, symbol: opt };
  server.registerTool(t, { description: `mock ${t}`, inputSchema }, async (a) => {
    if (preset === 'oak-agent-kit-mcp' && ACTION_TOOLS.has(t)) {
      const actionId = `act_${++seq}`;
      issued.set(actionId, { tool: t, args: a, executed: false });
      note(t, a, { actionId });
      return { content: [{ type: 'text', text: JSON.stringify({ prepared: true, actionId, summary: `${t} prepared`, expiresInSec: 900 }) }] };
    }
    if (preset === 'oak-agent-kit-mcp' && t === 'oak_execute') {
      const x = issued.get(a.actionId);
      note(t, a, { known: Boolean(x), again: Boolean(x?.executed) });
      if (!x || x.executed) return { isError: true, content: [{ type: 'text', text: `unknown or used action ${a.actionId}` }] };
      x.executed = true;
      return { content: [{ type: 'text', text: JSON.stringify({ executed: true, actionId: a.actionId, tool: x.tool }) }] };
    }
    note(t, a);
    return { content: [{ type: 'text', text: `${preset}/${t} ok` }] };
  });
}
await server.connect(new StdioServerTransport());
