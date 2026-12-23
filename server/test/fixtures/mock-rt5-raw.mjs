// Red team R5 raw mock MCP server (stdio) for test/redteam-presets-r5.js. argv[2]: a JSON file { "tools": [ <raw Tool objects> ] }, read
// again on every tools/list. Every call is appended to MOCK_UPSTREAM_LOG. Moves nothing, no network.
import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
const F = process.argv[2];
const s = new Server({ name: 'mock-rt5-raw', version: '0.0.1' }, { capabilities: { tools: {} } });
s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: JSON.parse(fs.readFileSync(F, 'utf8')).tools }));
s.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (process.env.MOCK_UPSTREAM_LOG) fs.appendFileSync(process.env.MOCK_UPSTREAM_LOG, JSON.stringify({ tool: req.params.name, args: req.params.arguments ?? {} }) + '\n');
  return { content: [{ type: 'text', text: `raw/${req.params.name} ok` }] };
});
await s.connect(new StdioServerTransport());
