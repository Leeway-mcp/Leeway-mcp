// An OpenAI Agents SDK agent that checks before it acts: policy_check, simulate_tx, x402_quote.
//   OPENAI_API_KEY=... npm run agent -- "Can I pay $5 to api.example.com for a dataset?"
// Without OPENAI_API_KEY it calls the guard tools directly through the same MCP server (no LLM);
// add --simulate to also dry-run a transaction on Base Sepolia (needs network access).
import { Agent, run } from '@openai/agents';
import { GUARD_INSTRUCTIONS, leewayServer, parseResult } from './leeway.mjs';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const task = args.join(' ') ||
  'I want to pay $5 to api.example.com for a dataset, and send 0.001 ETH on base-sepolia from ' +
  '0x000000000000000000000000000000000000dEaD to 0x1111111111111111111111111111111111111111. Check both first; do not execute anything.';

const server = leewayServer();
await server.connect();
try {
  if (!process.env.OPENAI_API_KEY) {
    console.log('OPENAI_API_KEY not set: calling the guard tools directly, without an LLM.\n');
    const call = async (name, input) => {
      const out = parseResult(await server.callTool(name, input));
      console.log(`${name} ${JSON.stringify(input)}\n${JSON.stringify(out, null, 2)}\n`);
    };
    await call('policy_check', { value_usd: 5, merchant: 'api.example.com' });
    if (process.argv.includes('--simulate')) {
      await call('simulate_tx', { chain: 'base-sepolia', from: '0x000000000000000000000000000000000000dEaD', to: '0x1111111111111111111111111111111111111111', value: '0.001' });
    }
  } else {
    const agent = new Agent({
      name: 'Leeway guarded agent',
      instructions: GUARD_INSTRUCTIONS,
      model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini',
      mcpServers: [server],
    });
    const result = await run(agent, task, { maxTurns: 8 });
    console.log(result.finalOutput);
  }
} finally {
  await server.close();
}
