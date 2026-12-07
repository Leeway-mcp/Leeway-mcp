// Framework adapters against the REAL framework libraries (optional: not part of `npm test`).
//
//   mkdir /tmp/lw-fw && cd /tmp/lw-fw && npm init -y && npm i ai@7.1.1 @openai/agents@0.23.1 langchain@1.6.10 \
//     @langchain/core@1.5.2 @langchain/langgraph@1.7.7 @mastra/core@1.87.0 @google/adk@2.5.0 zod@4.6.7
//   LEEWAY_ADAPTER_FRAMEWORKS=/tmp/lw-fw node test/adapters-frameworks.js      (npm run test:adapters-frameworks)
//
// Each framework runs its own agent loop with a scripted model (no API key, no network): the model asks for a spend,
// Leeway (a fake Leeway client here: the routing to real Leeway processes is covered by test/adapters.js) parks it,
// and the test checks that the framework's native approval flow shows it, that approving in the framework does not
// send it while the owner has not approved, and that it is sent once, with the approval id, after the owner approved.
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createLeewayGuard } from 'leeway-mcp/adapters';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';
import { leewayAgentTools, leewayInterruption } from 'leeway-mcp/adapters/openai-agents';
import { leewayLangChainTools, leewayInterruptOn } from 'leeway-mcp/adapters/langchain';
import { leewayMastraTools, leewaySuspension } from 'leeway-mcp/adapters/mastra';
import { leewayAdkTools, leewayConfirmations, confirmationMessage } from 'leeway-mcp/adapters/adk';

const DIR = process.env.LEEWAY_ADAPTER_FRAMEWORKS;
if (!DIR) { console.log('skipped: set LEEWAY_ADAPTER_FRAMEWORKS to a folder where the framework libraries are installed (see the header of this file)'); process.exit(0); }
const req = createRequire(path.join(path.resolve(DIR), 'noop.js'));
// a framework that is not installed in DIR skips its section (install only the ones you want to check)
const load = async (spec) => {
  let resolved;
  try { resolved = req.resolve(spec); } catch { throw Object.assign(new Error(`${spec} is not installed in ${DIR}`), { skip: true }); }
  return import(pathToFileURL(resolved).href);
};
const skipped = (e, label) => { if (!e?.skip) return false; console.log(`- ${label}: skipped (${e.message})`); return true; };

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
const TO = '0x1111111111111111111111111111111111111111';

function fakeLeeway() {
  const sends = [];
  const approvals = new Map();
  return {
    sends, approvals,
    approveAll: () => { for (const a of approvals.values()) a.status = 'approved'; },
    listTools: async () => [
      { name: 'policy_check', description: 'Check a spend against the policy', inputSchema: { type: 'object', properties: { value_usd: { type: 'number' } }, required: ['value_usd'] } },
      { name: 'send_transaction', description: 'Send a transaction (policy-gated)', inputSchema: { type: 'object', properties: { chain: { type: 'string' }, to: { type: 'string' }, value: { type: 'string' }, approval_id: { type: 'string' } }, required: ['chain', 'to', 'value'] } },
    ],
    callTool: async (name, args) => {
      if (name === 'approval_status') { const a = approvals.get(args.approval_id); return text({ id: args.approval_id, status: a?.status ?? 'expired', used: Boolean(a?.used) }); }
      if (name === 'policy_check') return text({ decision: args.value_usd > 5 ? 'needs_approval' : 'allow', reasons: [] });
      if (name === 'send_transaction') {
        sends.push(args);
        if (args.approval_id) {
          const a = approvals.get(args.approval_id);
          if (a?.status !== 'approved' || a.used) return text({ status: 'blocked', reason: `approval ${args.approval_id} is ${a?.status ?? 'unknown'}` });
          a.used = true;
          return text({ status: 'sent', tx_hash: '0x' + 'ab'.repeat(32), approved_by: args.approval_id });
        }
        if (Number(args.value) >= 0.01) { const id = (0xA000000000000000n + BigInt(approvals.size)).toString(16).toUpperCase(); approvals.set(id, { status: 'pending' }); return text({ status: 'pending_approval', approval_id: id, reasons: ['above per-transaction limit of $5'], expires_at: '2099-01-01T00:00:00Z' }); }
        return text({ status: 'sent', tx_hash: '0x' + 'cd'.repeat(32) });
      }
      return { isError: true, content: [{ type: 'text', text: 'Error: unknown tool' }] };
    },
  };
}
const spendArgs = { chain: 'base-sepolia', to: TO, value: '0.05' };

/* ---------------- Vercel AI SDK ---------------- */
try {
  const ai = await load('ai');
  const { MockLanguageModelV4 } = await load('ai/test');
  const L = fakeLeeway();
  const guard = createLeewayGuard({ client: L });
  const { tools, toolApproval } = await leewayAiTools(guard, { ai });
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const call = (id) => ({ content: [{ type: 'tool-call', toolCallId: id, toolName: 'send_transaction', input: JSON.stringify(spendArgs) }], finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage, warnings: [] });
  const say = (t) => ({ content: [{ type: 'text', text: t }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });
  const queue = [call('call-ai-1'), say('waiting for the owner'), call('call-ai-2'), say('paid')];
  const model = new MockLanguageModelV4({ doGenerate: async () => queue.shift() });
  const lastPrompt = () => JSON.stringify(model.doGenerateCalls.at(-1)?.prompt ?? []);
  const r1 = await ai.generateText({ model, tools, toolApproval, prompt: 'pay', stopWhen: ai.stepCountIs(3) });
  const reqPart = r1.content.find((p) => p.type === 'tool-approval-request');
  check('vercel-ai: a parked spend comes back as a tool-approval-request with the Leeway reason', reqPart && /approval [0-9A-F]{16}/.test(reqPart.reason ?? '') && L.sends.length === 1, JSON.stringify(reqPart ?? r1.content).slice(0, 300));
  // the app approves while the owner has not: the AI SDK runs the tool, which tells the model it is still waiting
  const msgs = [{ role: 'user', content: 'pay' }, ...r1.response.messages, { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: reqPart?.approvalId, approved: true }] }];
  const r2 = await ai.generateText({ model, tools, toolApproval, messages: msgs, stopWhen: ai.stepCountIs(3) });
  check('vercel-ai: approving in the app does not send it while the owner has not approved', /pending_owner_approval/.test(lastPrompt()) && !L.sends.some((s) => s.approval_id), lastPrompt().slice(-300));
  // the owner approves in Leeway; the model asks for the same spend again (a new tool call): no new request, sent once
  L.approveAll();
  const parkedCount = L.approvals.size;
  const r3 = await ai.generateText({ model, tools, toolApproval, messages: [...msgs, ...(r2.initialResponseMessages ?? []), ...r2.response.messages, { role: 'user', content: 'the owner approved, retry' }], stopWhen: ai.stepCountIs(3) });
  check('vercel-ai: after the owner approved, the repeated call is sent once with that approval id (no new request)', /\\"status\\":\\"sent\\"/.test(lastPrompt()) && L.sends.filter((s) => s.approval_id).length === 1 && L.approvals.size === parkedCount && r3.text === 'paid', lastPrompt().slice(-300));
  const denyModel = new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: 'tool-call', toolCallId: 'call-ai-9', toolName: 'send_transaction', input: JSON.stringify({ ...spendArgs, value: '0.07' }) }], finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage, warnings: [] }) });
  const d1 = await ai.generateText({ model: denyModel, tools, toolApproval: { send_transaction: 'approved' }, prompt: 'pay', stopWhen: ai.stepCountIs(1) });
  const dOut = JSON.stringify(d1.steps.flatMap((s) => s.toolResults ?? []).map((x) => x.output));
  check('vercel-ai: an automatic "approved" status cannot get past Leeway (the tool reports the park)', /pending_owner_approval/.test(dOut), dOut.slice(0, 200));
} catch (e) { if (!skipped(e, 'vercel-ai')) check(`vercel-ai run threw: ${e?.stack ?? e}`, false); }

/* ---------------- OpenAI Agents SDK ---------------- */
try {
  const agents = await load('@openai/agents');
  const L = fakeLeeway();
  const guard = createLeewayGuard({ client: L });
  const tools = await leewayAgentTools(guard, { agents });
  let n = 0, runNo = 0;
  const usage = { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model = {
    async getResponse() {
      n++;
      if (n === 1) return { usage: new agents.Usage(usage), output: [{ type: 'function_call', callId: `call-oa-${++runNo}`, name: 'send_transaction', arguments: JSON.stringify(spendArgs), status: 'completed' }], responseId: 'r1' };
      return { usage: new agents.Usage(usage), output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] }], responseId: `r${n}` };
    },
    async *getStreamedResponse() { throw new Error('not used'); },
  };
  const agent = new agents.Agent({ name: 'payer', instructions: 'pay', model, tools });
  const r1 = await agents.run(agent, 'pay');
  const item = r1.interruptions?.[0];
  const info = leewayInterruption(guard, item);
  check('openai-agents: a parked spend interrupts the run, and leewayInterruption names the approval', item && info?.approvalId && L.sends.length === 1, JSON.stringify(info));
  r1.state.approve(item);
  const r2 = await agents.run(agent, r1.state);
  const outs2 = JSON.stringify(r2.newItems.filter((i) => i.type === 'tool_call_output_item').map((i) => i.output));
  check('openai-agents: state.approve() without the owner\'s approval does not send it', /pending_owner_approval/.test(outs2) && !L.sends.some((s) => s.approval_id), outs2.slice(0, 300));
  // a new run where the owner approves before the app resumes
  n = 0;
  const r3 = await agents.run(agent, 'pay again');
  const item3 = r3.interruptions?.[0];
  L.approveAll();
  r3.state.approve(item3);
  const r4 = await agents.run(agent, r3.state);
  const outs4 = JSON.stringify(r4.newItems.filter((i) => i.type === 'tool_call_output_item').map((i) => i.output));
  check('openai-agents: once the owner approved, resuming sends it with the approval id', /\\"status\\":\\"sent\\"|"status":"sent"/.test(outs4) && L.sends.filter((s) => s.approval_id).length === 1, outs4.slice(0, 300));
  n = 0;
  const r5 = await agents.run(agent, 'pay, rejected');
  r5.state.reject(r5.interruptions[0]);
  const before = L.sends.length;
  await agents.run(agent, r5.state);
  check('openai-agents: state.reject() drops it (no call to Leeway)', L.sends.length === before);
} catch (e) { if (!skipped(e, 'openai-agents')) check(`openai-agents run threw: ${e?.stack ?? e}`, false); }

/* ---------------- LangChain ---------------- */
try {
  const lcTools = await load('@langchain/core/tools');
  const { createAgent, humanInTheLoopMiddleware, AIMessage } = await load('langchain');
  const { fakeModel } = await load('@langchain/core/testing');
  const { MemorySaver, Command } = await load('@langchain/langgraph');
  const L = fakeLeeway();
  const guard = createLeewayGuard({ client: L });
  const tools = await leewayLangChainTools(guard, { tools: lcTools });
  const mk = (id) => fakeModel().respondWithTools([{ name: 'send_transaction', args: spendArgs, id }]).respond(new AIMessage('done')).respond(new AIMessage('done'));
  const agent = createAgent({ model: mk('call-lc-1'), tools, checkpointer: new MemorySaver(), middleware: [humanInTheLoopMiddleware({ interruptOn: leewayInterruptOn(guard) })] });
  const cfg = { configurable: { thread_id: 't1' } };
  const r1 = await agent.invoke({ messages: [{ role: 'user', content: 'pay' }] }, cfg);
  const intr = JSON.stringify(r1.__interrupt__ ?? []);
  check('langchain: a parked spend stops the graph with the HITL interrupt carrying Leeway\'s approval id', /approval [0-9A-F]{16}/.test(intr) && L.sends.length === 1, intr.slice(0, 300));
  check('langchain: the call is keyed by the LangGraph thread with the tool call id (when() and the description agree)', guard.recall('ns:["t1","call-lc-1"]')?.parkedOnce === true && guard.recall('call-lc-1') === null);
  const r2 = await agent.invoke(new Command({ resume: { decisions: [{ type: 'approve' }] } }), cfg);
  const tm2 = JSON.stringify(r2.messages.filter((m) => m._getType?.() === 'tool' || m.type === 'tool').map((m) => m.content));
  check('langchain: resuming with approve while the owner has not approved does not send it', /pending_owner_approval/.test(tm2) && !L.sends.some((s) => s.approval_id), tm2.slice(0, 300));
  // owner approves; a new thread resumes after the owner's decision
  const agent2 = createAgent({ model: mk('call-lc-2'), tools, checkpointer: new MemorySaver(), middleware: [humanInTheLoopMiddleware({ interruptOn: leewayInterruptOn(guard) })] });
  const cfg2 = { configurable: { thread_id: 't2' } };
  const guard2Calls = L.sends.length;
  await agent2.invoke({ messages: [{ role: 'user', content: 'pay' }] }, cfg2);
  L.approveAll();
  const r4 = await agent2.invoke(new Command({ resume: { decisions: [{ type: 'approve' }] } }), cfg2);
  const tm4 = JSON.stringify(r4.messages.filter((m) => m._getType?.() === 'tool' || m.type === 'tool').map((m) => m.content));
  check('langchain: once the owner approved, resuming sends it once with the approval id', /\\"status\\":\\"sent\\"|"status":"sent"/.test(tm4) && L.sends.slice(guard2Calls).filter((s) => s.approval_id).length === 1, tm4.slice(0, 300));
} catch (e) { if (!skipped(e, 'langchain')) check(`langchain run threw: ${e?.stack ?? e}`, false); }

/* ---------------- Mastra ---------------- */
try {
  const mastraTools = await load('@mastra/core/tools');
  const { Agent } = await load('@mastra/core/agent');
  const { Mastra } = await load('@mastra/core');
  const { InMemoryStore } = await load('@mastra/core/storage');
  const L = fakeLeeway();
  const guard = createLeewayGuard({ client: L });
  const tools = await leewayMastraTools(guard, { tools: mastraTools });
  // a scripted AI SDK (v2 specification) model: per step a tool call or text
  const queue = [];
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const parts = (step) => (step.call
    ? [{ type: 'stream-start', warnings: [] }, { type: 'tool-call', toolCallId: step.call, toolName: 'send_transaction', input: JSON.stringify(step.args ?? spendArgs) }, { type: 'finish', finishReason: 'tool-calls', usage }]
    : [{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: step.text }, { type: 'text-end', id: 't' }, { type: 'finish', finishReason: 'stop', usage }]);
  const model = {
    specificationVersion: 'v2', provider: 'scripted', modelId: 'scripted', supportedUrls: {},
    async doGenerate() {
      const step = queue.shift() ?? { text: 'done' };
      return step.call
        ? { content: [{ type: 'tool-call', toolCallId: step.call, toolName: 'send_transaction', input: JSON.stringify(step.args ?? spendArgs) }], finishReason: 'tool-calls', usage, warnings: [] }
        : { content: [{ type: 'text', text: step.text }], finishReason: 'stop', usage, warnings: [] };
    },
    async doStream() { const step = queue.shift() ?? { text: 'done' }; return { stream: new ReadableStream({ start(c) { for (const p of parts(step)) c.enqueue(p); c.close(); } }) }; },
  };
  const mastra = new Mastra({ agents: { payer: new Agent({ id: 'payer', name: 'payer', instructions: 'pay', model, tools }) }, storage: new InMemoryStore(), logger: false });
  const agent = mastra.getAgent('payer');
  const results = (r) => JSON.stringify([r.toolResults, r.steps?.map((s) => s.toolResults)]);
  queue.push({ call: 'call-ma-1' }, { text: 'done' });
  const r1 = await agent.generate('pay');
  const s1 = leewaySuspension(guard, r1);
  check('mastra: a parked spend suspends the run (finishReason suspended) with Leeway\'s approval id in the suspend payload', r1.finishReason === 'suspended' && s1?.approvalId && r1.suspendPayload?.suspendPayload?.approval_id === s1.approvalId && L.sends.length === 1, JSON.stringify({ f: r1.finishReason, p: r1.suspendPayload, e: r1.error?.message }).slice(0, 400));
  const r2 = await agent.resumeGenerate({ approved: true }, { runId: r1.runId });
  check('mastra: resumeGenerate({ approved: true }) while the owner has not approved does not send: suspended again, still_pending', r2.finishReason === 'suspended' && r2.suspendPayload?.suspendPayload?.still_pending === true && r2.suspendPayload?.toolCallId === 'call-ma-1' && !L.sends.some((s) => s.approval_id), JSON.stringify({ f: r2.finishReason, p: r2.suspendPayload, e: r2.error?.message }).slice(0, 400));
  L.approveAll();
  const r3 = await agent.resumeGenerate({ approved: true }, { runId: r2.runId ?? r1.runId });
  check('mastra: once the owner approved, the resumed tool (same tool call id) sends it once with the approval id', r3.finishReason !== 'suspended' && L.sends.filter((s) => s.approval_id === s1?.approvalId).length === 1 && /sent/.test(results(r3)), JSON.stringify({ f: r3.finishReason, out: results(r3), e: r3.error?.message }).slice(0, 400));
  queue.push({ call: 'call-ma-2', args: { ...spendArgs, value: '0.06' } }, { text: 'dropped' });
  const r4 = await agent.generate('pay again');
  const before = L.sends.length;
  const r5 = await agent.resumeGenerate({ approved: false }, { runId: r4.runId });
  check('mastra: resumeGenerate({ approved: false }) drops it: refused, no call to Leeway', r4.finishReason === 'suspended' && r5.finishReason !== 'suspended' && /declined/.test(results(r5)) && L.sends.length === before, JSON.stringify({ f4: r4.finishReason, f5: r5.finishReason, out: results(r5) }).slice(0, 400));
} catch (e) { if (!skipped(e, 'mastra')) check(`mastra run threw: ${e?.stack ?? e}`, false); }

/* ---------------- Google ADK (TypeScript) ---------------- */
try {
  const adk = await load('@google/adk');
  const L = fakeLeeway();
  const guard = createLeewayGuard({ client: L });
  const tools = await leewayAdkTools(guard, { adk });
  const queue = [];
  class ScriptedLlm extends adk.BaseLlm {
    constructor() { super({ model: 'scripted' }); }
    async *generateContentAsync() {
      const step = queue.shift() ?? { text: 'done' };
      yield { content: { role: 'model', parts: [step.call ? { functionCall: { id: step.call, name: 'send_transaction', args: step.args ?? spendArgs } } : { text: step.text }] }, turnComplete: true };
    }
    async connect() { throw new Error('not used'); }
  }
  const agent = new adk.LlmAgent({ name: 'payer', model: new ScriptedLlm(), instruction: 'pay', tools });
  const runner = new adk.InMemoryRunner({ agent, appName: 'leeway-test' });
  const session = await runner.sessionService.createSession({ appName: 'leeway-test', userId: 'u' });
  const runOnce = async (newMessage) => { const evs = []; for await (const ev of runner.runAsync({ userId: 'u', sessionId: session.id, newMessage })) evs.push(ev); return evs; };
  const responses = (evs) => JSON.stringify(evs.flatMap((e) => e.content?.parts ?? []).filter((p) => p.functionResponse?.name === 'send_transaction').map((p) => p.functionResponse.response));
  const dump = (evs) => JSON.stringify(evs.map((e) => e.content?.parts ?? e.errorMessage ?? e)).slice(0, 500);
  queue.push({ call: 'call-adk-1' }, { text: 'done' });
  const e1 = await runOnce({ role: 'user', parts: [{ text: 'pay' }] });
  const c1 = e1.flatMap((e) => leewayConfirmations(guard, e))[0];
  check('adk: a parked spend raises ADK\'s adk_request_confirmation, and leewayConfirmations names the approval', c1?.approvalId && c1.functionCallId === 'call-adk-1' && L.sends.length === 1, dump(e1));
  const e2 = await runOnce(confirmationMessage(c1, true));
  check('adk: confirmed: true while the owner has not approved does not send it (the model is told it is still waiting)', /pending_owner_approval/.test(responses(e2)) && !L.sends.some((s) => s.approval_id), dump(e2));
  // a new call: the owner approves before the app confirms
  queue.push({ call: 'call-adk-2', args: { ...spendArgs, value: '0.08' } }, { text: 'done' });
  const e3 = await runOnce({ role: 'user', parts: [{ text: 'pay again' }] });
  const c3 = e3.flatMap((e) => leewayConfirmations(guard, e))[0];
  const key3 = e3.flatMap((e) => e.content?.parts ?? []).find((p) => p.functionCall?.name === 'adk_request_confirmation')?.functionCall.args?.toolConfirmation?.payload?.call_key;
  const inv3 = e3.find((e) => (e.content?.parts ?? []).some((p) => p.functionCall?.id === 'call-adk-2'))?.invocationId;
  check('adk: the call is keyed by the invocation it was made in with its function call id', typeof key3 === 'string' && key3 === `adk:${JSON.stringify([inv3, 'call-adk-2'])}`, String(key3));
  L.approveAll();
  const e4 = await runOnce(confirmationMessage(c3, true));
  check('adk: once the owner approved, the re-invoked tool (same function call id) sends it once with the approval id', /"status":"sent"/.test(responses(e4)) && L.sends.filter((s) => s.approval_id === c3?.approvalId).length === 1, dump(e4));
  check('adk: the call re-invoked after the confirmation (a new invocation) kept its key', guard.recall(key3)?.outcome?.status === 'done' && !e4.some((e) => e.invocationId === inv3) === true, JSON.stringify({ inv3, inv4: e4.map((e) => e.invocationId) }));
  queue.push({ call: 'call-adk-3', args: { ...spendArgs, value: '0.09' } }, { text: 'dropped' });
  const c5 = (await runOnce({ role: 'user', parts: [{ text: 'pay a third time' }] })).flatMap((e) => leewayConfirmations(guard, e))[0];
  const before = L.sends.length;
  const e6 = await runOnce(confirmationMessage(c5, false));
  check('adk: confirmed: false drops it: refused, no call to Leeway', c5 && /refused_by_leeway|declined|rejected/.test(responses(e6)) && L.sends.length === before, dump(e6));
} catch (e) { if (!skipped(e, 'adk')) check(`adk run threw: ${e?.stack ?? e}`, false); }

console.log(failed ? `\n${failed} framework check(s) FAILED` : '\nall framework checks passed');
process.exit(failed ? 1 : 0);
