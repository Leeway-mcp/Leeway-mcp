// Start Leeway MCP read-only and list its tools. No LLM key needed.
//   npm run list-tools
import { connectLeeway, executionOn, LEEWAY_PACKAGE, modelTools, SIGNING_TOOLS } from './leeway.mjs';

const client = await connectLeeway();
try {
  const { tools } = await client.listTools();
  const forModel = modelTools(await client.tools());
  console.log(`${process.env.LEEWAY_MCP_URL ?? LEEWAY_PACKAGE} · execution ${executionOn() ? 'ON' : 'off'} · ${tools.length} tools\n`);
  for (const t of tools) {
    const tag = SIGNING_TOOLS.has(t.name) ? (executionOn() ? 'signing' : 'signing, hidden from the model') : 'read-only';
    console.log(`  ${t.name.padEnd(22)} ${tag}`);
  }
  console.log(`\n${Object.keys(forModel).length} tools would be handed to the model.`);
} finally {
  await client.close();
}
