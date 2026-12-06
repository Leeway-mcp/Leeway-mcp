// LangChain.js agent whose spends go through Leeway, with Leeway's "parked for the owner" mapped to LangChain's own
// human-in-the-loop middleware (interrupt -> Command({ resume: { decisions } })).
//
//   npm run agent                 # no API key: a scripted model asks for the spends
//   npm run agent -- --wait       # also wait for you to approve the parked spend as the owner, then resume
//   OPENAI_API_KEY=sk-... npm run agent
import * as lcTools from '@langchain/core/tools';
import { fakeModel } from '@langchain/core/testing';
import { AIMessage } from '@langchain/core/messages';
import { MemorySaver, Command } from '@langchain/langgraph';
import { createAgent, humanInTheLoopMiddleware } from 'langchain';
import { leewayLangChainTools, leewayInterruptOn } from 'leeway-mcp/adapters/langchain';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX, SYSTEM, TASK, waitForOwner, show } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');

// Without an API key: a scripted chat model that asks for the two spends, then summarises. Only the tool calls are
// scripted: every decision below is Leeway's.
const scriptedModel = () => fakeModel()
  .respondWithTools([{ name: 'wallet_send', args: OVER_CAP, id: 'call-1' }])
  .respondWithTools([{ name: 'wallet_send', args: OVER_PER_TX, id: 'call-2' }])
  .respond(new AIMessage('(scripted model) Done: see the tool results above.'))
  .respond(new AIMessage('(scripted model) Done.'));

const shown = new Set();
const printTools = (state) => {
  for (const m of state.messages ?? []) {
    if ((m.type ?? m._getType?.()) === 'tool' && !shown.has(m.tool_call_id)) { shown.add(m.tool_call_id); show(`tool result (${m.name} ${m.tool_call_id}):`, m.content); }
  }
};

const demo = await startDemoLeeway();
try {
  const tools = await leewayLangChainTools(demo.guard, { tools: lcTools }); // pass your own @langchain/core/tools
  const model = process.env.OPENAI_API_KEY ? new (await import('@langchain/openai')).ChatOpenAI({ model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini' }) : scriptedModel();
  const agent = createAgent({
    model, tools, systemPrompt: SYSTEM,
    checkpointer: new MemorySaver(), // interrupts need a checkpointer
    middleware: [humanInTheLoopMiddleware({ interruptOn: leewayInterruptOn(demo.guard) })],
  });
  const config = { configurable: { thread_id: 'leeway-demo' } };
  let state = await agent.invoke({ messages: [{ role: 'user', content: TASK }] }, config);
  for (let round = 0; round < 3 && state.__interrupt__?.length; round++) {
    printTools(state);
    const decisions = [];
    for (const intr of state.__interrupt__) {
      for (const action of intr.value?.actionRequests ?? []) {
        console.log(`LangChain interrupt for ${action.name}:\n  ${action.description}\n`);
        const approvalId = /approval ([0-9A-F]{16})/.exec(action.description ?? '')?.[1];
        if (approvalId && wait) await waitForOwner(demo, approvalId);
        else if (approvalId) console.log(`(The app approves now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(approvalId)})\n`);
        decisions.push({ type: 'approve' }); // lets the tool look again; only the owner's approval in Leeway lets the spend out
      }
    }
    state = await agent.invoke(new Command({ resume: { decisions } }), config);
  }
  printTools(state);
  console.log(`model: ${state.messages.at(-1)?.content}`);
} finally {
  await demo.close();
}
