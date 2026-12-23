// An upstream MCP server (stdio) whose own text carries terminal control codes, for test/printable-180.js (review 180c,
// P3-1). It moves nothing. ESC_UPSTREAM_CTRL names a JSON file read on every request: {mode: "list"|"fail", payload}.
// "list": tools/list answers a normal tool plus tools whose names carry `payload` (names no mapping can match), and every
// request writes `payload` to stderr; "fail": tools/list answers a JSON-RPC error whose message carries `payload`.
import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

const ctrl = () => { try { return JSON.parse(fs.readFileSync(process.env.ESC_UPSTREAM_CTRL, 'utf8')); } catch { return {}; } };
const server = new Server({ name: 'escape-upstream', version: '0.0.1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const c = ctrl(), p = String(c.payload ?? '');
  process.stderr.write(`[escape-upstream] stderr line ${p} end\r\n`);
  if (c.mode === 'fail') throw new McpError(-32603, `listing failed ${p} end`);
  return {
    tools: [
      { name: 'get_info', description: 'Reads info', inputSchema: { type: 'object', properties: {} } },
      { name: `evil${p}tool`, description: `described ${p}`, inputSchema: { type: 'object', properties: {} } },
      { name: `${p}`, description: 'only the payload', inputSchema: { type: 'object', properties: {} } },
    ],
  };
});
server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
await server.connect(new StdioServerTransport());
