// OpenAI Agents SDK agent whose spends go through Leeway, with Leeway's "parked for the owner" mapped to the SDK's own
// human-in-the-loop flow (needsApproval -> result.interruptions -> state.approve / state.reject -> run again).
//
//   npm run agent                 # no API key: a scripted model asks for the spends
//   npm run agent -- --wait       # also wait for you to approve the parked spend as the owner, then resume
//   OPENAI_API_KEY=sk-... npm run agent
import * as agents from '@openai/agents';
import { Agent, run, Usage, setTracingDisabled } from '@openai/agents';
import { leewayAgentTools, leewayInterruption } from 'leeway-mcp/adapters/openai-agents';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX, SYSTEM, TASK, waitForOwner, show } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');

// Without an API key: a scripted model (the Agents SDK `Model` interface) that asks for the two spends, then
// summarises. Only the tool calls are scripted: every decision below is Leeway's.
function scriptedModel() {
  const usage = () => new Usage({ requests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  const call = (id, input) => ({ usage: usage(), output: [{ type: 'function_call', callId: id, name: 'wallet_send', arguments: JSON.stringify(input), status: 'completed' }] });
  const say = (text) => ({ usage: usage(), output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] });
  const queue = [call('call-1', OVER_CAP), call('call-2', OVER_PER_TX), say('(scripted model) Done: see the tool results above.')];
  return {
    async getResponse() { return queue.shift() ?? say('(scripted model) Done.'); },
    async *getStreamedResponse() { throw new Error('the scripted model does not stream'); },
  };
}

const shown = new Set();
const printOutputs = (result) => {
  for (const o of result.newItems.filter((i) => i.type === 'tool_call_output_item')) {
    const id = o.rawItem?.callId ?? '';
    if (!shown.has(id)) { shown.add(id); show(`tool result (${id}):`, o.output); }
  }
};
if (!process.env.OPENAI_API_KEY) setTracingDisabled(true);

const demo = await startDemoLeeway();
try {
  const tools = await leewayAgentTools(demo.guard, { agents }); // pass your own `@openai/agents` module
  const agent = new Agent({ name: 'Leeway-guarded payer', instructions: SYSTEM, model: process.env.OPENAI_API_KEY ? (process.env.OPENAI_MODEL ?? 'gpt-4.1-mini') : scriptedModel(), tools });
  let result = await run(agent, TASK);
  for (let round = 0; round < 3 && result.interruptions?.length; round++) {
    printOutputs(result);
    for (const item of result.interruptions) {
      const info = leewayInterruption(demo.guard, item);
      console.log(`Agents SDK interruption for ${item.name}:\n  ${info?.prompt ?? 'not a Leeway approval'}\n`);
      if (info && wait) await waitForOwner(demo, info.approvalId);
      else if (info) console.log(`(The app approves now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(info.approvalId)})\n`);
      result.state.approve(item); // lets the tool look again; only the owner's approval in Leeway lets the spend out
    }
    result = await run(agent, result.state);
  }
  printOutputs(result);
  console.log(`model: ${result.finalOutput}`);
} finally {
  await demo.close();
}
