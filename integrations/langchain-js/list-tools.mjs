// Start Leeway MCP read-only and list its tools as LangChain tools. No LLM key needed.
//   npm run list-tools
import { executionOn, LEEWAY_PACKAGE, leewayAdapter, modelTools, SIGNING_TOOLS } from './leeway.mjs';

const adapter = leewayAdapter();
try {
  const tools = await adapter.listTools();
  console.log(`${process.env.LEEWAY_MCP_URL ?? LEEWAY_PACKAGE} · execution ${executionOn() ? 'ON' : 'off'} · ${tools.length} tools\n`);
  for (const t of tools) {
    const tag = SIGNING_TOOLS.has(t.name) ? (executionOn() ? 'signing' : 'signing, kept from the agent') : 'read-only';
    console.log(`  ${t.name.padEnd(22)} ${tag}`);
  }
  console.log(`\n${modelTools(tools).length} tools would be handed to the agent.`);
} finally {
  await adapter.close();
}
