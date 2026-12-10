// Framework adapters against the REAL framework libraries (optional: not part of `npm test`).
//
//   mkdir /tmp/lw-fw && cd /tmp/lw-fw && npm init -y && npm i ai@7.1.1 @openai/agents@0.23.1 langchain@1.6.10 \
//     @langchain/core@1.5.2 @langchain/langgraph@1.7.7 @mastra/core@1.87.0 @google/adk@2.5.0 zod@4.6.7 @elizaos/core@2.0.5
//   LEEWAY_ADAPTER_FRAMEWORKS=/tmp/lw-fw node test/adapters-frameworks.js      (npm run test:adapters-frameworks)
//   (@elizaos/core 2.x needs Node 24; npm i --ignore-scripts is enough for these tests)
//
// Each framework runs its own agent loop with a scripted model (no API key, no network): the model asks for a spend,
// Leeway (a fake Leeway client here: the routing to real Leeway processes is covered by test/adapters.js) parks it,
// and the test checks that the framework's native approval flow shows it, that approving in the framework does not
// send it while the owner has not approved, and that it is sent once, with the approval id, after the owner approved.
// ElizaOS also runs against a real Leeway server (chain stub, a key Leeway made for itself) to check that the key
// never reaches anything on the agent's side.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createLeewayGuard, connectLeeway, SERVER_ENTRY } from 'leeway-mcp/adapters';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';
import { leewayAgentTools, leewayInterruption } from 'leeway-mcp/adapters/openai-agents';
import { leewayLangChainTools, leewayInterruptOn } from 'leeway-mcp/adapters/langchain';
import { leewayMastraTools, leewaySuspension } from 'leeway-mcp/adapters/mastra';
import { leewayAdkTools, leewayConfirmations, confirmationMessage } from 'leeway-mcp/adapters/adk';
import { leewayElizaPlugin, elizaParked, ELIZA_CONFIRM_ACTION, ELIZA_KEY_SETTINGS } from 'leeway-mcp/adapters/eliza';
import { keyedLeeway, elizaKit } from './fixtures/eliza-kit.mjs';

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/* ---------------- ElizaOS ---------------- */
// ElizaOS 2.x's planner loop ships in @elizaos/agent; @elizaos/core holds the AgentRuntime, the plugin registry, the
// executor the planner hands each tool call to (executePlannedToolCall: parameter validation, role and context gates,
// the handler, callbacks) and requireConfirmation. The planner's tool calls are scripted here: each turn is a user
// message and the call the planner makes for it. Leeway is keyedLeeway() (outcomes recorded by idempotency key).
try {
  const core = await load('@elizaos/core');
  const { act, turn, msg, mkRuntime, said, USER, ROOM, SEND, pay } = elizaKit(core);
  const L = keyedLeeway();
  const guard = createLeewayGuard({ client: L, signingTimeoutMs: 250 });
  const { rt: runtime, adapter } = await mkRuntime(await leewayElizaPlugin(guard, { core }));

  const names = runtime.actions.map((a) => a.name);
  check('eliza: the plugin registers Leeway\'s actions in a real AgentRuntime', ['LEEWAY_POLICY_CHECK', SEND, 'LEEWAY_EXECUTE_SWAP'].every((n) => names.includes(n)), names.join(','));
  const toolJson = JSON.stringify(core.actionToTool(runtime.actions.find((a) => a.name === SEND)));
  check('eliza: the planner\'s tool for a spend has Leeway\'s parameters, without approval_id or idempotency_key', /"to"/.test(toolJson) && !/approval_id|idempotency_key/.test(toolJson), toolJson.slice(0, 300));
  const bad = await turn(runtime, 'send it', SEND, { ...pay('0.1'), approval_id: 'ABCDEF0123456789' });
  check('eliza: ElizaOS itself rejects an approval_id from the model (not in the schema); nothing reached Leeway', bad.r.success === false && L.requests.length === 0, bad.r.text);

  const pc = await turn(runtime, 'can I spend $3?', 'LEEWAY_POLICY_CHECK', { value_usd: 3 });
  check('eliza: a read (policy_check) runs through Leeway', pc.r.success === true && /"decision":"allow"/.test(pc.r.text), pc.r.text);

  const m1 = msg('send 0.1 ETH to 0x1111');
  const a1 = await act(runtime, m1, SEND, pay('0.1'));
  check('eliza: allowed: Leeway sends it; the reply and an applied effect receipt carry the transaction hash', a1.r.success === true && L.executed.length === 1 && /Leeway sent send_transaction: 0x0{63}1/.test(a1.out) && a1.r.effectReceipts?.[0]?.outcome === 'applied' && a1.r.effectReceipts[0].commit.id === L.executed[0].hash, JSON.stringify(a1.r).slice(0, 400));
  check('eliza: the spend carried an idempotency key derived from the message', /^lw1-[0-9a-f]{40}$/.test(L.requests.at(-1).idempotency_key ?? ''));
  const a1b = await act(runtime, m1, SEND, pay('0.1'));
  check('eliza: the planner calling it again for the same message: the same call, not a second spend', a1b.r.success === true && L.executed.length === 1, a1b.r.text);
  const a1c = await act(runtime, m1, SEND, pay('0.15'));
  check('eliza: the same message and action with other arguments: refused as a reused call id, nothing sent', a1c.r.success === false && /tool call id reused with other arguments; nothing was sent/.test(a1c.r.text) && L.executed.length === 1 && !L.requests.some((r) => r.value === '0.15'), a1c.r.text);

  const cap = await turn(runtime, 'send 100 ETH', SEND, pay('100'));
  check('eliza: denied by policy: refused, nothing sent, a failed receipt (rejected)', cap.r.success === false && /hard cap/.test(cap.out) && L.executed.length === 1 && cap.r.effectReceipts?.[0]?.failure?.acceptance === 'rejected', cap.r.text);

  // parked -> "yes" before the owner decided -> the owner approves -> "yes" -> sent once
  const p1 = await turn(runtime, 'send 1 ETH to 0x1111', SEND, pay('1'));
  const id1 = p1.r.data?.leeway?.approval_id;
  check('eliza: parked: the reply names Leeway\'s approval id and asks the user to confirm; nothing was sent', p1.r.success === true && p1.r.data?.awaitingUserInput === true && /approval [0-9A-F]{16}/.test(p1.out) && /Reply "yes" once the owner has approved/.test(p1.out) && L.executed.length === 1, p1.out);
  check('eliza: the confirmation is ElizaOS\'s own (requireConfirmation\'s cache record, bound to the room and the user)', [...adapter.caches.keys()].some((k) => k.startsWith(`confirmation:${ROOM}:${USER}:${ELIZA_CONFIRM_ACTION}:`)));
  const parked = await elizaParked(runtime, msg('?'));
  const prov = await runtime.providers.find((p) => p.name === 'LEEWAY_PARKED_SPENDS').get(runtime, msg('?'), {});
  check('eliza: the parked-spends provider shows the planner the spend, its parameters and approval id', parked.length === 1 && parked[0].approvalId === id1 && prov.text.includes(id1) && prov.text.includes('"value":"1"'), prov.text);
  const asks = L.statusAsks;
  const y1 = await turn(runtime, 'yes', SEND, pay('1'));
  check('eliza: "yes" before the owner approved: Leeway is asked, still waiting, nothing sent, the user is asked again', y1.r.success === true && /has not approved/.test(y1.out) && L.statusAsks > asks && !L.requests.some((r) => r.approval_id) && L.executed.length === 1, y1.out);
  L.approve(id1);
  const y2 = await turn(runtime, 'yes', SEND, pay('1'));
  const withId = L.requests.filter((r) => r.approval_id === id1);
  check('eliza: after the owner approved, "yes" sends it once, with the approval id and the first call\'s idempotency key', y2.r.success === true && L.executed.length === 2 && withId.length === 1 && withId[0].idempotency_key === L.requests.find((r) => r.value === '1' && !r.approval_id)?.idempotency_key && /approved by the owner/.test(y2.out), y2.out);
  check('eliza: nothing is left waiting for a confirmation', (await elizaParked(runtime, msg('?'))).length === 0);

  // an ElizaOS "yes" is never the owner's approval
  const p2 = await turn(runtime, 'send 2 ETH', SEND, pay('2'));
  L.deny(p2.r.data?.leeway?.approval_id);
  const y3 = await turn(runtime, 'yes', SEND, pay('2'));
  check('eliza: the owner denied: "yes" gets a refusal, nothing sent', y3.r.success === false && /the owner denied approval/.test(y3.out) && L.executed.length === 2, y3.out);
  const p3 = await turn(runtime, 'send 3 ETH', SEND, pay('3'));
  const u3 = await turn(runtime, 'which one?', SEND, pay('3'));
  check('eliza: an unclear reply asks again, nothing sent', u3.r.success === true && u3.r.data?.awaitingUserInput === true && L.executed.length === 2, u3.out);
  const n3 = await turn(runtime, 'no, cancel it', SEND, pay('3'));
  check('eliza: "no" drops it: nothing sent, the approval stays open in Leeway', n3.r.success === false && /Dropped: nothing was signed/.test(n3.out) && L.approvals.get(p3.r.data?.leeway?.approval_id)?.status === 'pending' && L.executed.length === 2, n3.out);

  // outcome unknown -> the planner retries in the same turn -> the same idempotency key, one spend
  L.slow(700);
  const mU = msg('send 0.2 ETH');
  const uk = await act(runtime, mU, SEND, pay('0.2'));
  check('eliza: a spend that timed out: failed, outcome unknown (never "nothing was sent"), receipt acceptance unknown', uk.r.success === false && /outcome unknown/.test(uk.r.text) && uk.r.effectReceipts?.[0]?.failure?.acceptance === 'unknown', uk.r.text);
  await sleep(900);
  L.slow(0);
  const uk2 = await act(runtime, mU, SEND, pay('0.2'));
  const same = L.requests.filter((r) => r.value === '0.2');
  check('eliza: asked again, it goes to Leeway under the same idempotency key and gets the recorded outcome: one spend', uk2.r.success === true && same.length === 2 && same[0].idempotency_key === same[1].idempotency_key && L.executed.filter((e) => e.value === '0.2').length === 1, JSON.stringify(same));

  const sw = await turn(runtime, 'swap 5 USDC to ETH', 'LEEWAY_EXECUTE_SWAP', { chain: 'base-sepolia', sell: 'USDC', buy: 'ETH', amount: '5' });
  check('eliza: a partial batch: failed with partial, the sent step as an applied receipt, never "done"', sw.r.success === false && /only in part/.test(sw.out) && sw.r.effectReceipts?.some((x) => x.outcome === 'applied') && sw.r.effectReceipts?.some((x) => x.outcome === 'failed'), JSON.stringify(sw.r).slice(0, 400));

  // a host with its own tool call ids (callId): one id reused for other arguments is refused
  const L2 = keyedLeeway();
  const { rt: rt2 } = await mkRuntime(await leewayElizaPlugin(createLeewayGuard({ client: L2 }), { core, callId: () => 'host-call-1' }));
  await turn(rt2, 'send 0.1', SEND, pay('0.1'));
  const re = await turn(rt2, 'send 0.12', SEND, pay('0.12'));
  check('eliza: callId: a host tool call id reused with other arguments is refused, nothing sent', re.r.success === false && /tool call id reused with other arguments/.test(re.r.text) && L2.executed.length === 1, re.r.text);

  let refusedInit = null;
  try { await mkRuntime(await leewayElizaPlugin(createLeewayGuard({ client: keyedLeeway() }), { core }), { name: 'Bad', bio: ['x'], settings: { secrets: { EVM_PRIVATE_KEY: '0x' + '11'.repeat(32) } } }); } catch (e) { refusedInit = e; }
  check('eliza: the plugin refuses to start when the character holds a wallet key (EVM_PRIVATE_KEY), without echoing it', /EVM_PRIVATE_KEY/.test(refusedInit?.message ?? '') && !String(refusedInit?.message).includes('11'.repeat(32)), refusedInit?.message);
  check('eliza: every callback the user saw was text from the plugin', said.length > 0 && said.every((t) => typeof t === 'string'));
} catch (e) { if (!skipped(e, 'eliza')) check(`eliza run threw: ${e?.stack ?? e}`, false); }

/* ---------------- ElizaOS against a real Leeway server: the key stays in Leeway ---------------- */
// The Leeway MCP server runs with test/fixtures/chain-stub.mjs (Base Sepolia answered locally, every broadcast recorded
// and refused) and a wallet key it made itself (`leeway-mcp init-wallet` in its own HOME). The ElizaOS agent gets the
// plugin and nothing else. After a refused, an allowed and a parked -> owner-approved -> "yes" spend, nothing on the
// agent's side holds the key: not the character, its settings, the actions and tools the planner sees, the providers,
// the callbacks, the action results, the runtime cache, the guard's store or the agent process's environment.
let realLeeway = null;
try {
  const core = await load('@elizaos/core');
  const { turn, msg, mkRuntime, said, results, SEND, pay } = elizaKit(core);
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-eliza-fw-'));
  const STUB_LOG = path.join(ROOT, 'stub.jsonl');
  const ENV = {
    HOME: ROOT, USERPROFILE: ROOT, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: '', LEEWAY_LEDGER_LOG: '', LEEWAY_APPROVALS: '', LEEWAY_GRANTS: '', LEEWAY_SESSIONS: '',
    LEEWAY_INTENTS: '', LEEWAY_IDEMPOTENCY: '', LEEWAY_OWNER_KEY_FILE: '', LEEWAY_AGENT_KEY_FILE: '', LEEWAY_AGENT_KEY: '', LEEWAY_DECISION_SECRET_FILE: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', STUB_LOG,
  };
  const stub = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'chain-stub.mjs')).href;
  const cli = (...a) => spawnSync(process.execPath, ['--import', stub, SERVER_ENTRY, ...a], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))), ...ENV }, encoding: 'utf8', timeout: 60_000 });
  const init = cli('init-wallet');
  const keyFile = path.join(ROOT, '.leeway-mcp', 'agent-key.json');
  const pk = JSON.parse(fs.readFileSync(keyFile, 'utf8')).privateKey;
  check('eliza+leeway: Leeway made its own wallet key (init-wallet), in its HOME, outside the agent', init.status === 0 && /^0x[0-9a-f]{64}$/i.test(pk), init.stderr);
  realLeeway = await connectLeeway({ env: ENV, args: ['--import', stub, SERVER_ENTRY], stderr: 'ignore' });
  const store = new Map();
  const guard = createLeewayGuard({ client: realLeeway, store });
  const { rt, adapter } = await mkRuntime(await leewayElizaPlugin(guard, { core }), { name: 'Payer', bio: ['pays through Leeway'], settings: { LEEWAY_POLICY_NOTE: 'limits in Leeway' } });
  const broadcasts = () => (fs.existsSync(STUB_LOG) ? fs.readFileSync(STUB_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'BROADCAST_ATTEMPT_REFUSED') : []);

  const cap = await turn(rt, 'send 1 ETH', SEND, pay('1'));
  check('eliza+leeway: 1 ETH ($3000) is refused by Leeway\'s hard cap, nothing signed', cap.r.success === false && /hard cap/.test(cap.out) && broadcasts().length === 0, cap.out);
  const ok = await turn(rt, 'send 0.001 ETH', SEND, pay('0.001'));
  check('eliza+leeway: 0.001 ETH ($3) is let through and signed once by Leeway (the chain stub refuses the broadcast)', broadcasts().length === 1 && /failed after Leeway let it through|STUB REFUSED/.test(ok.out), ok.out);
  const p = await turn(rt, 'send 0.002 ETH', SEND, pay('0.002'));
  const id = p.r.data?.leeway?.approval_id;
  check('eliza+leeway: 0.002 ETH ($6) is parked for the owner: ElizaOS confirmation, nothing signed', p.r.data?.awaitingUserInput === true && /^[0-9A-F]{16}$/.test(id ?? '') && broadcasts().length === 1, p.out);
  const y1 = await turn(rt, 'yes', SEND, pay('0.002'));
  check('eliza+leeway: "yes" before the owner approved: still parked, nothing signed', /has not approved/.test(y1.out) && broadcasts().length === 1, y1.out);
  const ap = cli('approve', id);
  check('eliza+leeway: the owner approves in Leeway (CLI)', ap.status === 0 && /approved/.test(ap.stdout), ap.stderr || ap.stdout);
  await turn(rt, 'yes', SEND, pay('0.002'));
  check('eliza+leeway: "yes" after the owner approved: Leeway signs the approved call once', broadcasts().length === 2);
  await turn(rt, 'yes', SEND, pay('0.002'));
  check('eliza+leeway: another "yes" never signs it again', broadcasts().length === 2);

  // the key, anywhere on the agent's side
  const hex = pk.toLowerCase().replace(/^0x/, '');
  const has = (v) => { let s; try { s = typeof v === 'string' ? v : JSON.stringify(v, (_k, x) => (typeof x === 'function' ? String(x) : typeof x === 'bigint' ? String(x) : x)); } catch { s = String(v); } return String(s).toLowerCase().includes(hex); };
  const leewayActions = rt.actions.filter((a) => a.name.startsWith('LEEWAY_'));
  let composed = null;
  // the state the planner's prompt is composed from (core's composeState, over every registered provider)
  try { composed = await Promise.race([rt.composeState(msg('what is waiting?'), ['LEEWAY_PARKED_SPENDS', 'RECENT_MESSAGES', 'CHARACTER'], true), sleep(20_000).then(() => { throw new Error('composeState did not finish in 20 s'); })]); } catch (e) { composed = { composeStateFailed: String(e?.message ?? e) }; }
  const providers = await Promise.all(rt.providers.map((pr) => pr.get(rt, msg('yes'), {}).catch((e) => ({ error: String(e?.message ?? e) }))));
  const surfaces = {
    character: rt.character,
    settings: [...ELIZA_KEY_SETTINGS, 'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_POLICY_NOTE'].map((k) => rt.getSetting(k)),
    actions: leewayActions,
    tools: leewayActions.map((a) => core.actionToTool(a)),
    providers,
    composedState: composed,
    callbacks: said,
    results,
    cache: [...adapter.caches.entries()],
    guardStore: [...store.entries()],
    agentEnv: process.env,
  };
  const leaks = Object.entries(surfaces).filter(([, v]) => has(v)).map(([k]) => k);
  check('eliza+leeway: the wallet key appears nowhere on the agent\'s side (character, settings, actions, tools, providers, state, callbacks, results, cache, guard store, env)', leaks.length === 0 && has({ probe: pk }) && said.length >= 5, leaks.join(', ') || `${said.length} callbacks; composeState: ${composed?.composeStateFailed ? 'failed (' + composed.composeStateFailed.slice(0, 80) + ')' : 'ran'}`);
} catch (e) { if (!skipped(e, 'eliza+leeway')) check(`eliza+leeway run threw: ${e?.stack ?? e}`, false); } finally { await realLeeway?.close().catch(() => {}); }

console.log(failed ? `\n${failed} framework check(s) FAILED` : '\nall framework checks passed');
process.exit(failed ? 1 : 0);
