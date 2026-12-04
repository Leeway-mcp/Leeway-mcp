// An AI SDK agent that checks before it acts: policy_check, simulate_tx, x402_quote.
//   OPENAI_API_KEY=... npm run agent -- "Can I pay $5 to api.example.com for a dataset?"
// Without OPENAI_API_KEY it runs the guard calls directly (no LLM) so you can see them work;
// add --simulate to also dry-run a transaction on Base Sepolia (needs network access).
import { generateText, stepCountIs } from 'ai';
import { openai } from '@ai-sdk/openai';
import { connectLeeway, GUARD_INSTRUCTIONS, modelTools, parseResult } from './leeway.mjs';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const task = args.join(' ') ||
  'I want to pay $5 to api.example.com for a dataset, and send 0.001 ETH on base-sepolia from ' +
  '0x000000000000000000000000000000000000dEaD to 0x1111111111111111111111111111111111111111. Check both first; do not execute anything.';

const client = await connectLeeway();
try {
  const tools = modelTools(await client.tools());

  if (!process.env.OPENAI_API_KEY) {
    console.log('OPENAI_API_KEY not set: running the guard calls directly, without an LLM.\n');
    const call = async (name, input) => {
      const out = parseResult(await tools[name].execute(input, { toolCallId: `preflight-${name}`, messages: [] }));
      console.log(`${name} ${JSON.stringify(input)}\n${JSON.stringify(out, null, 2)}\n`);
    };
    await call('policy_check', { value_usd: 5, merchant: 'api.example.com' });
    if (process.argv.includes('--simulate')) {
      await call('simulate_tx', { chain: 'base-sepolia', from: '0x000000000000000000000000000000000000dEaD', to: '0x1111111111111111111111111111111111111111', value: '0.001' });
    }
  } else {
    const result = await generateText({
      model: openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini'),
      system: GUARD_INSTRUCTIONS,
      tools,
      stopWhen: stepCountIs(8),
      prompt: task,
    });
    for (const step of result.steps) {
      for (const c of step.toolCalls) console.log(`-> ${c.toolName} ${JSON.stringify(c.input)}`);
    }
    console.log(`\n${result.text}`);
  }
} finally {
  await client.close();
}
