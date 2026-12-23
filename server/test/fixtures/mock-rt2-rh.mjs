// Red team R2 of the gateway presets: a mock Robinhood MCP server (stdio), used by test/redteam-presets-r2.js. Its order
// schema declares quantity AND fractional_shares. argv[2]: the mapping whose tools it lists. Logs calls to MOCK_UPSTREAM_LOG.
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
const opt = z.string().optional();
const order = { account_number: opt, symbol: z.string(), side: z.enum(['buy', 'sell']), type: z.enum(['market', 'limit']), dollar_amount: opt, quantity: opt, fractional_shares: opt, limit_price: opt, ref_id: z.string() };
const s = new McpServer({ name: 'mock-rt2-rh', version: '0.0.1' });
const doc = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
for (const t of Object.keys(doc.tools)) s.registerTool(t, { description: `mock ${t}`, inputSchema: /order/.test(t) && !/get|cancel|list/.test(t) ? order : { symbols: opt, id: opt } }, async (a) => { fs.appendFileSync(process.env.MOCK_UPSTREAM_LOG, JSON.stringify({ tool: t, args: a }) + '\n'); return { content: [{ type: 'text', text: `rh/${t} ok` }] }; });
await s.connect(new StdioServerTransport());
