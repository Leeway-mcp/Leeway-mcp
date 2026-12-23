// Red team R4 mock Robinhood MCP server (stdio) for test/redteam-presets-r4.js. Low-level SDK Server, so the order tools can list
// any raw JSON schema: argv[2] is a JSON file { "<tool>": <inputSchema>, ... } read on every tools/list (a schema can drift
// by editing the file). Tools not in the file list { symbols, id }. The tool names are those of
// examples/spend-firewall/robinhood-assumed-mapping.json. Moves nothing, no network; every call goes to MOCK_UPSTREAM_LOG.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const doc = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', '..', 'examples', 'spend-firewall', 'robinhood-assumed-mapping.json'), 'utf8'));
const SCHEMAS = process.argv[2];
const schemas = () => { try { return JSON.parse(fs.readFileSync(SCHEMAS, 'utf8')); } catch { return {}; } };
const s = new Server({ name: 'mock-rt4-rh-raw', version: '0.0.1' }, { capabilities: { tools: {} } });
s.setRequestHandler(ListToolsRequestSchema, async () => {
  const sc = schemas();
  return { tools: Object.keys(doc.tools).map((t) => ({ name: t, description: `mock ${t}`, inputSchema: sc[t] ?? { type: 'object', properties: { symbols: { type: 'string' }, id: { type: 'string' } } } })) };
});
s.setRequestHandler(CallToolRequestSchema, async (req) => {
  fs.appendFileSync(process.env.MOCK_UPSTREAM_LOG, JSON.stringify({ tool: req.params.name, args: req.params.arguments ?? {} }) + '\n');
  return { content: [{ type: 'text', text: `rh/${req.params.name} ok` }] };
});
await s.connect(new StdioServerTransport());
