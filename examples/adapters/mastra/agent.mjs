// Mastra agent whose spends go through Leeway, with Leeway's "parked for the owner" mapped to Mastra's own
// human-in-the-loop: the tool suspends (finishReason 'suspended'), the app resumes with resumeGenerate().
//
//   npm run agent                 # no API key: a scripted model asks for the spends
//   npm run agent -- --wait       # also wait for you to approve the parked spend as the owner, then resume
//   OPENAI_API_KEY=sk-... npm run agent
import * as mastraTools from '@mastra/core/tools';
import { Mastra } from '@mastra/core';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { leewayMastraTools, leewaySuspension } from 'leeway-mcp/adapters/mastra';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX, SYSTEM, TASK, waitForOwner, show } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');

// Without an API key: a scripted model (an AI SDK v2 language model, which Mastra accepts) that asks for the two
// spends, then summarises. Only the tool calls are scripted: every decision below is Leeway's.
function scriptedModel() {
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const call = (id, input) => ({ type: 'tool-call', toolCallId: id, toolName: 'wallet_send', input: JSON.stringify(input) });
  const queue = [call('call-1', OVER_CAP), call('call-2', OVER_PER_TX)];
  const next = () => queue.shift() ?? { type: 'text', text: '(scripted model) Done: see the tool results above.' };
  return {
    specificationVersion: 'v2', provider: 'scripted', modelId: 'scripted', supportedUrls: {},
    async doGenerate() { const c = next(); return { content: [c], finishReason: c.type === 'tool-call' ? 'tool-calls' : 'stop', usage, warnings: [] }; },
    async doStream() {
      const c = next();
      const parts = c.type === 'tool-call'
        ? [c, { type: 'finish', finishReason: 'tool-calls', usage }]
        : [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: c.text }, { type: 'text-end', id: 't' }, { type: 'finish', finishReason: 'stop', usage }];
      return { stream: new ReadableStream({ start(ctl) { ctl.enqueue({ type: 'stream-start', warnings: [] }); for (const p of parts) ctl.enqueue(p); ctl.close(); } }) };
    },
  };
}

const shown = new Set();
const printResults = (out) => {
  for (const r of [...(out.steps ?? []).flatMap((s) => s.toolResults ?? []), ...(out.toolResults ?? [])]) {
    const p = r.payload ?? r;
    if (p.toolCallId && !shown.has(p.toolCallId)) { shown.add(p.toolCallId); show(`tool result (${p.toolCallId}):`, p.result ?? p.output); }
  }
};

const demo = await startDemoLeeway();
try {
  const tools = await leewayMastraTools(demo.guard, { tools: mastraTools }); // pass your own `@mastra/core/tools` module
  const model = process.env.OPENAI_API_KEY ? `openai/${process.env.OPENAI_MODEL ?? 'gpt-4.1-mini'}` : scriptedModel();
  // suspension uses Mastra snapshots: the Mastra instance needs storage (in memory here)
  const mastra = new Mastra({ agents: { payer: new Agent({ id: 'payer', name: 'Leeway-guarded payer', instructions: SYSTEM, model, tools }) }, storage: new InMemoryStore(), logger: false });
  const agent = mastra.getAgent('payer');
  let out = await agent.generate(TASK, { maxSteps: 6 });
  for (let round = 0; round < 2 && out.finishReason === 'suspended'; round++) {
    printResults(out);
    const info = leewaySuspension(demo.guard, out);
    console.log(`Mastra suspension for ${out.suspendPayload?.toolName}${info?.stillPending ? ' (still waiting for the owner)' : ''}:\n  ${info?.prompt ?? 'not a Leeway approval'}\n`);
    if (!info) break;
    if (wait) await waitForOwner(demo, info.approvalId);
    else if (round === 0) console.log(`(The app resumes now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(info.approvalId)})\n`);
    else { console.log('Still suspended: the owner has not approved. The run stays suspended until the app resumes or declines it ({ approved: false }).\n'); break; }
    // lets the tool look again; only the owner's approval in Leeway lets the spend out
    out = await agent.resumeGenerate({ approved: true }, { runId: out.runId, toolCallId: out.suspendPayload?.toolCallId });
  }
  printResults(out);
  if (out.finishReason !== 'suspended') console.log(`model: ${out.text}`);
} finally {
  await demo.close();
}
