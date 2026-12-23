// Red team R5 mock Oak MCP server (stdio) for test/redteam-presets-r5.js. Moves nothing, no key, no network. Like the committed R2 mock,
// plus a second execute tool `oak_execute2` (same handler: signs a prepared action), and flags:
//   hash      the prepare's actionId is derived from its arguments (deterministic, idempotent IDs)
//   same      every prepare returns act_same
// Every call is appended to MOCK_UPSTREAM_LOG; prepared actions live in MOCK_UPSTREAM_LOG + '.state.json'.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
const flags = new Set(String(process.argv[2] ?? '').split(',').filter(Boolean));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const doc = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'src', 'upstream-presets', 'oak-agent-kit-mcp.json'), 'utf8'));
const LOG = process.env.MOCK_UPSTREAM_LOG;
const STATE = LOG ? `${LOG}.state.json` : null;
let mem = null;
const load = () => { if (mem) return mem; try { mem = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { mem = { seq: 0, actions: {} }; } return mem; };
const save = (s) => { mem = s; if (STATE && !flags.has('nostate')) fs.writeFileSync(STATE, JSON.stringify(s)); };
const note = (tool, args, extra = {}) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, tool, args, ...extra }) + '\n'); };
const opt = z.string().optional();
const SCHEMAS = { swap: { from: z.string(), to: z.string(), amountIn: opt, slippageBps: z.number().int().optional(), quoteId: opt }, send: { token: z.string(), amount: z.string(), to: z.string() }, oak_execute: { actionId: z.string() }, oak_execute2: { actionId: z.string() }, history: {}, balances: {} };
const ACTION_TOOLS = new Set(['swap', 'send']);
const server = new McpServer({ name: 'mock-rt5-oak', version: '0.0.1' });
for (const t of [...Object.keys(doc.tools), 'oak_execute2']) {
  const inputSchema = SCHEMAS[t] ?? { note: opt, query: opt, id: opt, symbol: opt };
  server.registerTool(t, { description: `mock ${t}`, inputSchema }, async (a) => {
    const s = load();
    if (ACTION_TOOLS.has(t)) {
      const actionId = flags.has('same') ? 'act_same' : flags.has('hash') ? `act_${crypto.createHash('sha256').update(JSON.stringify([t, a])).digest('hex').slice(0, 16)}` : `act_${process.pid}_${++s.seq}`;
      if (!s.actions[actionId]) s.actions[actionId] = { tool: t, args: a, executed: false, at: Date.now() };
      save(s);
      if (!flags.has('quiet')) note(t, a, { actionId });
      return { content: [{ type: 'text', text: JSON.stringify({ prepared: true, actionId }) }] };
    }
    if (t === 'oak_execute' || t === 'oak_execute2') {
      const id = a.actionId;
      const x = s.actions[id];
      note(t, a, { resolved: id, known: Boolean(x), already: Boolean(x?.executed) });
      if (!x || x.executed) return { isError: true, content: [{ type: 'text', text: 'unknown or used' }] };
      x.executed = true; save(s);
      return { content: [{ type: 'text', text: JSON.stringify({ executed: true, actionId: id, tool: x.tool, args: x.args }) }] };
    }
    note(t, a);
    return { content: [{ type: 'text', text: `oak/${t} ok` }] };
  });
}
await server.connect(new StdioServerTransport());
