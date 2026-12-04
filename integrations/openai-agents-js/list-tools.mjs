// Start Leeway MCP read-only and list its tools. No LLM key needed.
//   npm run list-tools
import { Agent, getAllMcpTools, RunContext } from '@openai/agents';
import { executionOn, LEEWAY_PACKAGE, leewayServer, SIGNING_TOOLS } from './leeway.mjs';

const server = leewayServer();
await server.connect();
try {
  const tools = await server.listTools(); // the full list, before the agent-side filter
  console.log(`${process.env.LEEWAY_MCP_URL ?? LEEWAY_PACKAGE} · execution ${executionOn() ? 'ON' : 'off'} · ${tools.length} tools\n`);
  for (const t of tools) {
    const tag = SIGNING_TOOLS.includes(t.name) ? (executionOn() ? 'signing' : 'signing, filtered out for the agent') : 'read-only';
    console.log(`  ${t.name.padEnd(22)} ${tag}`);
  }
  // what an Agent actually receives, after the tool filter
  const forAgent = await getAllMcpTools([server], new RunContext(), new Agent({ name: 'list-tools' }));
  console.log(`
${forAgent.length} tools would be handed to the agent.`);
} finally {
  await server.close();
}
