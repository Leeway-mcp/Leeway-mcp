// Google ADK (TypeScript) agent whose spends go through Leeway, with Leeway's "parked for the owner" mapped to ADK's
// tool confirmation: an adk_request_confirmation call, answered by the app with a FunctionResponse.
//
//   npm run agent                 # no API key: a scripted model asks for the spends
//   npm run agent -- --wait       # also wait for you to approve the parked spend as the owner, then resume
//   GEMINI_API_KEY=... npm run agent
import * as adk from '@google/adk';
import { leewayAdkTools, leewayConfirmations, confirmationMessage } from 'leeway-mcp/adapters/adk';
import { startDemoLeeway, OVER_CAP, OVER_PER_TX, SYSTEM, TASK, waitForOwner, show } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');
const hasKey = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY);

// Without an API key: a scripted model (an ADK BaseLlm) that asks for the two spends, then summarises. Only the tool
// calls are scripted: every decision below is Leeway's.
class ScriptedLlm extends adk.BaseLlm {
  constructor() {
    super({ model: 'scripted' });
    this.queue = [{ id: 'call-1', args: OVER_CAP }, { id: 'call-2', args: OVER_PER_TX }];
  }
  async *generateContentAsync() {
    const c = this.queue.shift();
    const part = c ? { functionCall: { id: c.id, name: 'wallet_send', args: c.args } } : { text: '(scripted model) Done: see the tool results above.' };
    yield { content: { role: 'model', parts: [part] }, turnComplete: true };
  }
  async connect() { throw new Error('the scripted model has no live mode'); }
}

const shown = new Set();
const printEvents = (events) => {
  for (const e of events) {
    for (const p of e.content?.parts ?? []) {
      const r = p.functionResponse;
      if (r && r.name !== 'adk_request_confirmation' && !shown.has(r.id + JSON.stringify(r.response))) { shown.add(r.id + JSON.stringify(r.response)); show(`tool result (${r.id}):`, JSON.stringify(r.response)); }
      if (p.text && e.author !== 'user') console.log(`model: ${p.text}\n`);
    }
  }
};

const demo = await startDemoLeeway();
try {
  const tools = await leewayAdkTools(demo.guard, { adk }); // pass your own `@google/adk` module
  const agent = new adk.LlmAgent({ name: 'leeway_payer', model: hasKey ? (process.env.GEMINI_MODEL ?? 'gemini-flash-latest') : new ScriptedLlm(), instruction: SYSTEM, tools });
  const runner = new adk.InMemoryRunner({ agent, appName: 'leeway-demo' });
  const session = await runner.sessionService.createSession({ appName: 'leeway-demo', userId: 'demo' });
  const turn = async (newMessage) => { const events = []; for await (const e of runner.runAsync({ userId: 'demo', sessionId: session.id, newMessage })) events.push(e); return events; };

  let events = await turn({ role: 'user', parts: [{ text: TASK }] });
  printEvents(events);
  for (let round = 0; round < 2; round++) {
    const asks = events.flatMap((e) => leewayConfirmations(demo.guard, e));
    if (!asks.length) break;
    for (const c of asks) {
      console.log(`ADK tool confirmation for ${c.tool}:\n  ${c.prompt}\n`);
      if (wait) await waitForOwner(demo, c.approvalId);
      else console.log(`(The app confirms now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(c.approvalId)})\n`);
    }
    // confirmed: true lets the tool look again; only the owner's approval in Leeway lets the spend out
    events = await turn({ role: 'user', parts: asks.flatMap((c) => confirmationMessage(c, true).parts) });
    printEvents(events);
  }
} finally {
  await demo.close();
}
