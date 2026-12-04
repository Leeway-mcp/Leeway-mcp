// A LangChain agent that checks before it acts: policy_check, simulate_tx, x402_quote.
//   OPENAI_API_KEY=... npm run agent -- "Can I pay $5 to api.example.com for a dataset?"
// Without OPENAI_API_KEY it invokes the guard tools directly (no LLM);
// add --simulate to also dry-run a transaction on Base Sepolia (needs network access).
import { createAgent } from 'langchain';
import { ChatOpenAI } from '@langchain/openai';
import { GUARD_INSTRUCTIONS, leewayAdapter, modelTools, parseResult } from './leeway.mjs';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const task = args.join(' ') ||
  'I want to pay $5 to api.example.com for a dataset, and send 0.001 ETH on base-sepolia from ' +
  '0x000000000000000000000000000000000000dEaD to 0x1111111111111111111111111111111111111111. Check both first; do not execute anything.';

const adapter = leewayAdapter();
try {
  const tools = modelTools(await adapter.listTools());
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  if (!process.env.OPENAI_API_KEY) {
    console.log('OPENAI_API_KEY not set: invoking the guard tools directly, without an LLM.\n');
    const call = async (name, input) => {
      const out = parseResult(await byName[name].invoke(input));
      console.log(`${name} ${JSON.stringify(input)}\n${JSON.stringify(out, null, 2)}\n`);
    };
    await call('policy_check', { value_usd: 5, merchant: 'api.example.com' });
    if (process.argv.includes('--simulate')) {
      await call('simulate_tx', { chain: 'base-sepolia', from: '0x000000000000000000000000000000000000dEaD', to: '0x1111111111111111111111111111111111111111', value: '0.001' });
    }
  } else {
    const agent = createAgent({
      model: new ChatOpenAI({ model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini' }),
      tools,
      systemPrompt: GUARD_INSTRUCTIONS,
    });
    const result = await agent.invoke({ messages: [{ role: 'user', content: task }] }, { recursionLimit: 20 });
    for (const m of result.messages) for (const c of m.tool_calls ?? []) console.log(`-> ${c.name} ${JSON.stringify(c.args)}`);
    console.log(`\n${result.messages.at(-1).content}`);
  }
} finally {
  await adapter.close();
}
