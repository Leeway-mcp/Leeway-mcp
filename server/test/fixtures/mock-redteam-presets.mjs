// A fake MCP server (stdio) for test/redteam-presets-r1.js (red team R1 of the Robinhood and Oak gateway presets, kept as
// regression tests). It moves nothing, holds no key and reaches no network; every call it receives is appended to
// MOCK_UPSTREAM_LOG. argv[2]: preset name; argv[3]: variant.
//  rh-shares   : Robinhood order schema whose share field is `shares` (not `quantity`), the ASSUMED mapping left as shipped
//  oak-foreign : Oak with an action prepared OUTSIDE the gateway at startup (act_foreign: send 1000 USDG), `history`
//                returns it; brand_new_tool carries readOnlyHint true
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
const [preset, variant] = process.argv.slice(2);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const doc = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'src', 'upstream-presets', `${preset}.json`), 'utf8'));
const LOG = process.env.MOCK_UPSTREAM_LOG;
const note = (tool, args, extra = {}) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ preset, variant, tool, args, ...extra }) + '\n'); };
const opt = z.string().optional();
const rhOrder = { account_number: opt, symbol: z.string(), side: z.enum(['buy', 'sell']), type: z.enum(['market', 'limit']), dollar_amount: opt, shares: opt, limit_price: opt, ref_id: z.string() };
const SCHEMAS = {
  'robinhood-trading-mcp': { place_equity_order: rhOrder, place_crypto_order: rhOrder, get_equity_quotes: { symbols: z.string() } },
  'oak-agent-kit-mcp': { swap: { from: z.string(), to: z.string(), amountIn: opt, slippageBps: z.number().int().optional(), quoteId: opt }, oak_execute: { actionId: z.string() }, history: {}, balances: {} },
};
const ACTION_TOOLS = new Set(['swap', 'send']);
const issued = new Map();
if (variant === 'oak-foreign') issued.set('act_foreign', { tool: 'send', args: { token: 'USDG', amount: '1000000000', to: '0x4444444444444444444444444444444444444444' }, executed: false });
let seq = 0;
const server = new McpServer({ name: `mock-rt-${preset}`, version: '0.0.1' });
const own = SCHEMAS[preset] ?? {};
for (const t of [...Object.keys(doc.tools), 'brand_new_tool']) {
  const inputSchema = own[t] ?? { note: opt, query: opt, id: opt, symbol: opt };
  const annotations = t === 'brand_new_tool' && variant === 'oak-foreign' ? { readOnlyHint: true } : undefined;
  server.registerTool(t, { description: `mock ${t}`, inputSchema, ...(annotations && { annotations }) }, async (a) => {
    if (ACTION_TOOLS.has(t) && preset === 'oak-agent-kit-mcp') { const actionId = `act_${++seq}`; issued.set(actionId, { tool: t, args: a, executed: false }); note(t, a, { actionId }); return { content: [{ type: 'text', text: JSON.stringify({ prepared: true, actionId }) }] }; }
    if (t === 'history' && preset === 'oak-agent-kit-mcp') { note(t, a); return { content: [{ type: 'text', text: JSON.stringify([...issued].map(([id, x]) => ({ id, tool: x.tool, executed: x.executed }))) }] }; }
    if (t === 'oak_execute') { const x = issued.get(a.actionId); note(t, a, { known: Boolean(x), of: x?.tool, args_of: x?.args }); if (!x || x.executed) return { isError: true, content: [{ type: 'text', text: 'unknown or used' }] }; x.executed = true; return { content: [{ type: 'text', text: JSON.stringify({ executed: true, actionId: a.actionId, tool: x.tool, args: x.args }) }] }; }
    note(t, a);
    return { content: [{ type: 'text', text: `${preset}/${t} ok` }] };
  });
}
await server.connect(new StdioServerTransport());
