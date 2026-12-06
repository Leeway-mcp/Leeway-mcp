// Framework adapters against the REAL framework libraries (optional: not part of `npm test`).
//
//   mkdir /tmp/lw-fw && cd /tmp/lw-fw && npm init -y && npm i ai@7.1.1 @openai/agents@0.23.1 langchain@1.6.10 \
//     @langchain/core@1.5.2 @langchain/langgraph@1.7.7 zod@4.6.7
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

const DIR = process.env.LEEWAY_ADAPTER_FRAMEWORKS;
if (!DIR) { console.log('skipped: set LEEWAY_ADAPTER_FRAMEWORKS to a folder where the framework libraries are installed (see the header of this file)'); process.exit(0); }
const req = createRequire(path.join(path.resolve(DIR), 'noop.js'));
const load = async (spec) => import(pathToFileURL(req.resolve(spec)).href);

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
} catch (e) { check(`vercel-ai run threw: ${e?.stack ?? e}`, false); }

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
} catch (e) { check(`openai-agents run threw: ${e?.stack ?? e}`, false); }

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
} catch (e) { check(`langchain run threw: ${e?.stack ?? e}`, false); }

console.log(failed ? `\n${failed} framework check(s) FAILED` : '\nall framework checks passed');
process.exit(failed ? 1 : 0);
