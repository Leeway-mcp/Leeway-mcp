// Vercel AI SDK agent whose spends go through Leeway, with Leeway's "parked for the owner" mapped to the AI SDK's own
// tool approval flow (toolApproval -> tool-approval-request -> tool-approval-response).
//
//   npm run agent                 # no API key: a scripted model asks for the spends
//   npm run agent -- --wait       # also wait for you to approve the parked spend as the owner, then resume
//   OPENAI_API_KEY=sk-... npm run agent
import * as ai from 'ai';
import { generateText, stepCountIs } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX, SYSTEM, TASK, waitForOwner, show } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');

// Without an API key: a scripted model that asks for the two spends, then summarises (only the tool calls are scripted:
// every decision below is Leeway's).
function scriptedModel() {
  const usage = { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } };
  const call = (id, input) => ({ content: [{ type: 'tool-call', toolCallId: id, toolName: 'wallet_send', input: JSON.stringify(input) }], finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage, warnings: [] });
  const say = (text) => ({ content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });
  const queue = [call('call-1', OVER_CAP), call('call-2', OVER_PER_TX), say('(scripted model) Done: see the tool results above.')];
  return new MockLanguageModelV4({ doGenerate: async () => queue.shift() ?? say('(scripted model) Done.') });
}

const demo = await startDemoLeeway();
try {
  const { tools, toolApproval } = await leewayAiTools(demo.guard, { ai }); // pass your own `ai` module (pnpm, linked installs)
  const model = process.env.OPENAI_API_KEY ? (await import('@ai-sdk/openai')).openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini') : scriptedModel();
  const printResults = (r) => {
    // tools the AI SDK ran after an approval response come first (initialResponseMessages), then each step's results
    const parts = [...(r.initialResponseMessages ?? []).flatMap((m) => (m.role === 'tool' ? m.content : [])), ...r.steps.flatMap((s) => s.content)];
    for (const p of parts) if (p.type === 'tool-result') show(`tool result (${p.toolName} ${p.toolCallId}):`, p.output?.value ?? p.output);
  };
  let messages = [{ role: 'user', content: TASK }];
  let r = await generateText({ model, system: SYSTEM, tools, toolApproval, messages, stopWhen: stepCountIs(6) });
  printResults(r);
  for (let round = 0; round < 3; round++) {
    const requests = r.content.filter((p) => p.type === 'tool-approval-request');
    if (!requests.length) break;
    const responses = [];
    for (const req of requests) {
      console.log(`AI SDK approval request for ${req.toolCall.toolName}:\n  ${req.reason}\n`);
      const approvalId = demo.guard.recall(req.toolCall.toolCallId)?.parked?.approvalId;
      if (wait && approvalId) await waitForOwner(demo, approvalId);
      else if (approvalId) console.log(`(The app approves now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(approvalId)})\n`);
      responses.push({ type: 'tool-approval-response', approvalId: req.approvalId, approved: true });
    }
    messages = [...messages, ...(r.initialResponseMessages ?? []), ...r.response.messages, { role: 'tool', content: responses }];
    r = await generateText({ model, system: SYSTEM, tools, toolApproval, messages, stopWhen: stepCountIs(6) });
    printResults(r);
  }
  console.log(`model: ${r.text}`);
} finally {
  await demo.close();
}
