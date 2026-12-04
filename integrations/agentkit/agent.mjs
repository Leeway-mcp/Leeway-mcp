// An AgentKit agent (Vercel AI SDK loop) that checks with Leeway before it acts.
//   OPENAI_API_KEY=... npm run agent -- "Send 0.001 ETH to 0x1111111111111111111111111111111111111111"
// Without OPENAI_API_KEY it calls leeway_policy_check and then tries the guarded native transfer
// directly, so you can see Leeway refuse it before anything is signed.
import './telemetry.mjs'; // must stay first, see the file
import { AgentKit, walletActionProvider } from '@coinbase/agentkit';
import { generateText, stepCountIs, tool } from 'ai';
import { openai } from '@ai-sdk/openai';
import { connectLeeway, guardActions, GUARD_INSTRUCTIONS, leewayActionProvider } from './leeway.mjs';
import { throwawayWallet } from './wallet.mjs';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const task = args.join(' ') ||
  'Pay $5 to api.example.com for a dataset and send 0.001 ETH to 0x1111111111111111111111111111111111111111. Check first.';

const client = await connectLeeway();
try {
  const walletProvider = throwawayWallet(); // replace with your own wallet provider
  const agentKit = await AgentKit.from({ walletProvider, actionProviders: [walletActionProvider(), leewayActionProvider(client)] });
  const actions = guardActions(agentKit.getActions(), client, walletProvider);
  const byName = Object.fromEntries(actions.map((a) => [a.name, a]));

  if (!process.env.OPENAI_API_KEY) {
    console.log('OPENAI_API_KEY not set: calling the actions directly, without an LLM.\n');
    const policy = byName.CustomActionProvider_leeway_policy_check;
    console.log('leeway_policy_check:', await policy.invoke({ value_usd: 5, merchant: 'api.example.com' }), '\n');
    const transfer = byName.WalletActionProvider_native_transfer;
    console.log('native_transfer (guarded):', await transfer.invoke({ to: '0x1111111111111111111111111111111111111111', value: '0.001' }));
  } else {
    // AgentKit actions -> AI SDK tools (the AI SDK accepts AgentKit's zod 3 schemas as they are)
    const tools = Object.fromEntries(actions.map((a) => [a.name, tool({
      description: a.description,
      inputSchema: a.schema,
      execute: async (input) => a.invoke(input),
    })]));
    const result = await generateText({
      model: openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini'),
      system: GUARD_INSTRUCTIONS,
      tools,
      stopWhen: stepCountIs(8),
      prompt: task,
    });
    for (const step of result.steps) for (const c of step.toolCalls) console.log(`-> ${c.toolName} ${JSON.stringify(c.input)}`);
    console.log(`\n${result.text}`);
  }
} finally {
  await client.close();
}
