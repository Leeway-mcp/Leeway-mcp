// Red team R3 of the gateway presets: a mock Robinhood MCP server (stdio), used by test/redteam-presets-r3.js. Its order
// schema is dollar_amount + quantity + one extra field (argv[2]): sharecount, cryptoamt, contractcount (a size field the R2
// name list missed) or extended (extended_hours, a field the assumed mapping neither reads nor lists in unread_ok). The
// tools are those of examples/spend-firewall/robinhood-assumed-mapping.json. Logs calls to MOCK_UPSTREAM_LOG.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const doc = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json'), 'utf8'));
const extra = { sharecount: 'share_count', cryptoamt: 'crypto_amount', contractcount: 'contract_count', extended: 'extended_hours' }[process.argv[2]] ?? 'share_count';
const opt = z.string().optional();
const order = { account_number: opt, symbol: z.string(), side: z.enum(['buy', 'sell']), type: z.enum(['market', 'limit']), dollar_amount: opt, quantity: opt, [extra]: opt, ref_id: z.string() };
const s = new McpServer({ name: 'mock-rt3-rh', version: '0.0.1' });
for (const t of Object.keys(doc.tools)) {
  const isOrder = doc.tools[t]?.class === 'spend';
  s.registerTool(t, { description: `mock ${t}`, inputSchema: isOrder ? order : { symbols: opt, id: opt } }, async (a) => { fs.appendFileSync(process.env.MOCK_UPSTREAM_LOG, JSON.stringify({ tool: t, args: a }) + '\n'); return { content: [{ type: 'text', text: `rh/${t} ok` }] }; });
}
await s.connect(new StdioServerTransport());
