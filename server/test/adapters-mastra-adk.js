// The Mastra and Google ADK (TypeScript) adapters (leeway-mcp/adapters/mastra, leeway-mcp/adapters/adk), offline.
// The frameworks are replaced by fakes of the interfaces the adapters use, matching their documented shapes:
//   Mastra (@mastra/core 1.87): createTool({ id, description, inputSchema, suspendSchema, resumeSchema, execute }),
//     execute(inputData, context) with context.agent = { toolCallId, suspend, resumeData } (or context.workflow).
//   ADK (@google/adk 2.5): new FunctionTool({ name, description, parameters, execute }), execute(input, toolContext)
//     with toolContext = { functionCallId, toolConfirmation, requestConfirmation({ hint, payload }), actions }.
// Leeway is a fake MCP client that keeps outcomes by idempotency key the way Leeway 1.0.1+ does (replay, the parked
// call's approval id, the approved retry once). The real libraries are run by test/adapters-frameworks.js (optional).
import { createLeewayGuard, idempotencyKeyFor, canonicalJson } from 'leeway-mcp/adapters';
import { leewayMastraTools, leewaySuspension, mastraCallKey, MASTRA_SUSPEND_SCHEMA } from 'leeway-mcp/adapters/mastra';
import { leewayAdkTools, leewayConfirmations, confirmationMessage, geminiSchema, ADK_REQUEST_CONFIRMATION } from 'leeway-mcp/adapters/adk';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
const TO = '0x1111111111111111111111111111111111111111';
const ALLOWED = { chain: 'base-sepolia', to: TO, value: '0.001' }; // under the per-transaction limit: Leeway sends it
const OVER_CAP = { chain: 'base-sepolia', to: TO, value: '100' }; // above the hard cap: Leeway refuses it
const PARKED = { chain: 'base-sepolia', to: TO, value: '1' }; // above the per-transaction limit: Leeway parks it

/** A fake Leeway MCP client: decisions by value, outcomes recorded under idempotency_key, optional slow answers. */
function fakeLeeway() {
  const requests = []; // every send_transaction request as sent
  const executed = []; // spends that actually went out
  const approvals = new Map();
  const records = new Map(); // idempotency key -> { canon, answer }
  let delayMs = 0;
  const strip = (a) => { const { approval_id: _a, idempotency_key: _k, ...rest } = a; return canonicalJson(rest); };
  const sent = (args, approvedBy) => { executed.push({ ...args }); return { status: 'sent', tx_hash: '0x' + String(executed.length).padStart(64, '0'), ...(approvedBy && { approved_by: approvedBy }) }; };
  function decide(args) {
    const key = args.idempotency_key;
    const rec = key ? records.get(key) : null;
    if (rec && rec.canon !== strip(args)) return { status: 'blocked', reason: 'idempotency key reused for a different call', idempotency: { key, state: 'conflict' } };
    if (args.approval_id) {
      const a = approvals.get(args.approval_id);
      if (rec && rec.answer.status !== 'pending_approval') return { ...rec.answer, idempotency: { key, state: 'replayed' } };
      if (!a || a.status !== 'approved') return { status: 'blocked', reason: `approval ${args.approval_id} is ${a?.status ?? 'unknown'}` };
      if (a.used) return { status: 'blocked', reason: `approval ${args.approval_id} was already used` };
      a.used = true;
      const answer = sent(args, args.approval_id);
      if (key) records.set(key, { canon: strip(args), answer });
      return answer;
    }
    if (rec) return { ...rec.answer, idempotency: { key, state: 'replayed' } };
    const v = Number(args.value);
    let answer;
    if (v > 50) answer = { status: 'blocked', reason: 'DO_NOT_SIGN: policy denied', policy: { reasons: ['exceeds hard cap of $50'] } };
    else if (v >= 0.5) {
      const id = (0xB000000000000000n + BigInt(approvals.size)).toString(16).toUpperCase();
      approvals.set(id, { status: 'pending', used: false });
      answer = { status: 'pending_approval', approval_id: id, reasons: ['above per-transaction limit of $0.5'], expires_at: '2099-01-01T00:00:00Z' };
    } else answer = sent(args);
    if (key) records.set(key, { canon: strip(args), answer });
    return answer;
  }
  return {
    requests, executed, approvals, records,
    slow: (ms) => { delayMs = ms; },
    approve: (id) => { approvals.get(id).status = 'approved'; },
    listTools: async () => [
      { name: 'policy_check', description: 'Check a spend against the policy', inputSchema: { type: 'object', properties: { value_usd: { type: 'number' } }, required: ['value_usd'] } },
      { name: 'send_transaction', description: 'Send a transaction (policy-gated)', inputSchema: { type: 'object', properties: { chain: { type: 'string' }, to: { type: 'string' }, value: { type: 'string' }, approval_id: { type: 'string' }, idempotency_key: { type: 'string' } }, required: ['chain', 'to', 'value'] } },
    ],
    callTool: async (name, args, { timeoutMs } = {}) => {
      if (name === 'approval_status') { const a = approvals.get(args.approval_id); return text({ id: args.approval_id, status: a?.status ?? 'expired', used: Boolean(a?.used) }); }
      if (name === 'policy_check') return text({ decision: args.value_usd > 0.5 ? 'needs_approval' : 'allow', reasons: [] });
      if (name !== 'send_transaction') return { isError: true, content: [{ type: 'text', text: 'Error: unknown tool' }] };
      requests.push({ ...args });
      const answer = decide(args); // Leeway decides (and records) whether or not the answer reaches the adapter
      if (!delayMs) return text(answer);
      const late = new Promise((ok) => setTimeout(() => ok(text(answer)), delayMs));
      return Promise.race([late, new Promise((_, no) => setTimeout(() => no(new Error('MCP error -32001: Request timed out')), timeoutMs))]);
    },
  };
}
const keyOf = (callId, args) => idempotencyKeyFor('send_transaction', canonicalJson(args), callId);

/* ---------------- Mastra ---------------- */
{
  const createdWith = [];
  const mastra = { createTool: (o) => { createdWith.push(o); return { ...o, kind: 'mastra-tool' }; } };
  // one Mastra tool call: context.agent carries the tool call id, suspend() and, when resuming, resumeData
  const call = async (tool, input, toolCallId, resumeData) => {
    let suspended = null;
    const ctx = { requestContext: {}, agent: { agentId: 'a', toolCallId, messages: [], suspend: async (p) => { suspended = p; }, ...(resumeData !== undefined && { resumeData }) } };
    const r = await tool.execute(input, ctx);
    return { suspended, result: typeof r === 'string' ? JSON.parse(r) : r };
  };

  const L = fakeLeeway();
  const g = createLeewayGuard({ client: L });
  const tools = await leewayMastraTools(g, { tools: mastra });
  const send = tools.send_transaction;
  check('mastra: every Leeway tool becomes a Mastra tool keyed by name, with a JSON schema the model cannot put ids in', send?.kind === 'mastra-tool' && send.id === 'send_transaction' && tools.policy_check && !('approval_id' in send.inputSchema.properties) && !('idempotency_key' in send.inputSchema.properties) && send.inputSchema.additionalProperties === false);
  check('mastra: signing tools declare suspendSchema / resumeSchema; reads do not; no requireApproval', send.suspendSchema?.required?.includes('approval_id') && send.resumeSchema?.properties?.approved && !tools.policy_check.suspendSchema && createdWith.every((o) => o.requireApproval === undefined));

  const allowed = await call(send, ALLOWED, 'm-allow');
  check('mastra: an allowed spend runs once and returns Leeway\'s result, no suspension', allowed.result.status === 'sent' && !allowed.suspended && L.executed.length === 1);
  check('mastra: the spend carried the idempotency key derived from Mastra\'s tool call id', L.requests.at(-1).idempotency_key === keyOf('m-allow', ALLOWED));

  const ref = await call(send, OVER_CAP, 'm-ref');
  check('mastra: a refused spend reaches the model as refused_by_leeway, no suspension, nothing sent', ref.result.status === 'refused_by_leeway' && /hard cap/.test(ref.result.reason) && !ref.suspended && L.executed.length === 1);

  const p1 = await call(send, PARKED, 'm-park');
  const sus = leewaySuspension(g, { type: 'tool-call-suspended', payload: { toolCallId: 'm-park', suspendPayload: p1.suspended } });
  check('mastra: a parked spend suspends the tool (Mastra runtime suspension) with Leeway\'s approval id and reason', p1.suspended?.leeway === 'pending_owner_approval' && /^[0-9A-F]{16}$/.test(p1.suspended.approval_id) && /per-transaction/.test(p1.suspended.reason) && p1.suspended.still_pending === false && p1.result === undefined);
  check('mastra: the suspend payload matches the declared suspendSchema (required members present)', MASTRA_SUSPEND_SCHEMA.required.every((k) => p1.suspended[k] !== undefined));
  check('mastra: leewaySuspension() reads a tool-call-suspended chunk (or generate()\'s suspendPayload) for the approval UI', sus?.approvalId === p1.suspended.approval_id && /does not approve the spend/.test(sus.prompt) && leewaySuspension(g, { finishReason: 'suspended', suspendPayload: { toolCallId: 'm-park' } })?.approvalId === sus.approvalId);
  const p2 = await call(send, PARKED, 'm-park', { approved: true });
  check('mastra: resuming with approved: true before the owner decided does not send: the tool suspends again (still_pending)', p2.suspended?.approval_id === p1.suspended.approval_id && p2.suspended.still_pending === true && !L.requests.some((r) => r.approval_id) && L.approvals.size === 1);
  L.approve(p1.suspended.approval_id);
  const p3 = await call(send, PARKED, 'm-park', { approved: true });
  const retries = () => L.requests.filter((r) => r.approval_id === p1.suspended.approval_id);
  check('mastra: after the owner approved in Leeway, the resumed tool sends the same call with the approval id, once', p3.result.status === 'sent' && p3.result.approved_by === p1.suspended.approval_id && !p3.suspended && retries().length === 1 && retries()[0].value === PARKED.value && retries()[0].idempotency_key === keyOf('m-park', PARKED));
  const p4 = await call(send, PARKED, 'm-park', { approved: true });
  check('mastra: the tool run again under the same tool call id (Mastra re-runs a resumed call) is answered from memory: one spend', p4.result.status === 'sent' && retries().length === 1 && L.executed.filter((e) => e.approval_id).length === 1);

  const d1 = await call(send, { ...PARKED, value: '2' }, 'm-decline');
  const d2 = await call(send, { ...PARKED, value: '2' }, 'm-decline', { approved: false });
  check('mastra: resuming with approved: false drops the call: refused, nothing sent, the request stays open in Leeway', d1.suspended && d2.result.status === 'refused_by_leeway' && /declined/.test(d2.result.reason) && !d2.suspended && !L.requests.some((r) => r.approval_id === d1.suspended.approval_id));

  // the answer to a spend is lost (timeout): outcome unknown; the same tool call asks Leeway again under the same key
  const T = fakeLeeway();
  const gt = createLeewayGuard({ client: T, signingTimeoutMs: 50 });
  const tt = (await leewayMastraTools(gt, { tools: mastra })).send_transaction;
  T.slow(150);
  const t1 = await call(tt, ALLOWED, 'm-time');
  check('mastra: a spend whose answer timed out is "failed, outcome unknown" (never "nothing was sent")', t1.result.status === 'failed' && /outcome unknown/.test(t1.result.reason) && !/nothing was sent/i.test(t1.result.reason) && T.executed.length === 1, t1.result.reason);
  await new Promise((ok) => setTimeout(ok, 150));
  T.slow(0);
  const t2 = await call(tt, ALLOWED, 'm-time');
  check('mastra: the same tool call again asks Leeway under the same key and gets the recorded outcome (one spend)', t2.result.status === 'sent' && t2.result.tx_hash === '0x' + '1'.padStart(64, '0') && T.requests.length === 2 && T.requests[0].idempotency_key === T.requests[1].idempotency_key && T.requests[1].idempotency_key === keyOf('m-time', ALLOWED) && T.executed.length === 1);
  const t3 = await call(tt, ALLOWED, 'm-time-2');
  check('mastra: a new tool call (new tool call id) is a new key and a new spend', t3.result.status === 'sent' && T.requests.at(-1).idempotency_key === keyOf('m-time-2', ALLOWED) && T.requests.at(-1).idempotency_key !== T.requests[0].idempotency_key && T.executed.length === 2);

  // a Leeway tool as a workflow step: context.workflow (runId) instead of context.agent
  const W = fakeLeeway();
  const gw = createLeewayGuard({ client: W });
  const tw = (await leewayMastraTools(gw, { tools: mastra })).send_transaction;
  // what Mastra's runToolEntry passes: runId, workflowId, suspend, resumeData and (on resume) the suspend payload
  const wcall = async (runId, resumeData, suspendPayload, input = PARKED) => {
    let suspended = null;
    const r = await tw.execute(input, { requestContext: {}, resumeData, suspendPayload, workflow: { runId, workflowId: 'pay', state: {}, suspend: async (p) => { suspended = p; }, ...(resumeData !== undefined && { resumeData }), ...(suspendPayload !== undefined && { suspendPayload }) } });
    return { suspended, result: typeof r === 'string' ? JSON.parse(r) : r };
  };
  const w1 = await wcall('run-1');
  const w2 = await wcall('run-1', { approved: true }, w1.suspended);
  W.approve(w1.suspended.approval_id);
  const w3 = await wcall('run-1', { approved: true }, w2.suspended);
  check('mastra: as a workflow step, a parked spend suspends the run; run.resume() looks again; sent once after the owner approved', w1.suspended?.approval_id && w2.suspended?.still_pending === true && w2.suspended.call_key === w1.suspended.call_key && w3.result.status === 'sent' && W.executed.length === 1 && W.approvals.size === 1);
  // Y-A1: two payment steps (or two foreach iterations) in one run with the same arguments are two calls
  const W2 = fakeLeeway();
  const tw2 = (await leewayMastraTools(createLeewayGuard({ client: W2 }), { tools: mastra })).send_transaction;
  const step = async (runId) => JSON.parse(await tw2.execute(ALLOWED, { requestContext: {}, workflow: { runId, workflowId: 'buy', state: {}, suspend: async () => {} } }));
  const s1 = await step('user-42');
  const s2 = await step('user-42');
  check('mastra: two workflow steps with the same arguments in one run are two calls, each with its own receipt (Y-A1)', s1.status === 'sent' && s2.status === 'sent' && s1.tx_hash !== s2.tx_hash && W2.executed.length === 2 && W2.requests[0].idempotency_key !== W2.requests[1].idempotency_key);
  const k1 = mastraCallKey('send_transaction', PARKED, { workflow: { runId: 'r', workflowId: 'w' } });
  const k2 = mastraCallKey('send_transaction', PARKED, { workflow: { runId: 'r', workflowId: 'w' } });
  const resumed = mastraCallKey('send_transaction', PARKED, { workflow: { runId: 'r', workflowId: 'w', resumeData: { approved: true }, suspendPayload: { call_key: k1 } } });
  const foreign = mastraCallKey('send_transaction', PARKED, { workflow: { runId: 'r2', workflowId: 'w', resumeData: { approved: true }, suspendPayload: { call_key: k1 } } });
  const notResuming = mastraCallKey('send_transaction', PARKED, { workflow: { runId: 'r', workflowId: 'w', suspendPayload: { call_key: k1 } } });
  check('mastra: a workflow execution gets a key of its own; a resume continues it from the suspend payload; another run\'s key is never taken', k1 !== k2 && resumed === k1 && foreign !== k1 && notResuming !== k1 && !/\n/.test(mastraCallKey('x', {}, { workflow: { runId: 'r\n', workflowId: 'w' } })));
  check('mastra: an agent\'s key is the run id with the tool call id; the tool call id alone without a run id', mastraCallKey('x', {}, { runId: 'run-a', agent: { toolCallId: 'c1' } }) !== mastraCallKey('x', {}, { runId: 'run-b', agent: { toolCallId: 'c1' } }) && mastraCallKey('x', {}, { agent: { toolCallId: 'c1' } }) === 'c1' && mastraCallKey('x', {}, {}) === null);
  // Y-A2: two agent runs whose provider numbers tool calls per response ("call_0") share one guard
  const N = fakeLeeway();
  const gn = createLeewayGuard({ client: N });
  const tn = (await leewayMastraTools(gn, { tools: mastra })).send_transaction;
  const run = async (runId, input, resumeData) => {
    let suspended = null;
    const r = await tn.execute(input, { requestContext: {}, runId, agent: { agentId: 'a', toolCallId: 'call_0', messages: [], suspend: async (p) => { suspended = p; }, ...(resumeData !== undefined && { resumeData }) } });
    return { suspended, result: typeof r === 'string' ? JSON.parse(r) : r };
  };
  const na = await run('run-a', ALLOWED);
  const nb = await run('run-b', { ...ALLOWED, to: '0x2222222222222222222222222222222222222222' });
  check('mastra: the same tool call id in two runs is two calls: each gets its own decision and result (Y-A2)', na.result.status === 'sent' && nb.result.status === 'sent' && na.result.tx_hash !== nb.result.tx_hash && N.executed.length === 2 && N.executed[1].to === '0x2222222222222222222222222222222222222222');
  const nc = await run('run-a', { ...ALLOWED, value: '0.002' });
  check('mastra: the same run and tool call id with other arguments is refused, without the first call\'s result', nc.result.status === 'refused_by_leeway' && /reused with other arguments/.test(nc.result.reason) && !JSON.stringify(nc.result).includes(na.result.tx_hash) && N.executed.length === 2);
  const np = await run('run-p', PARKED);
  const nr = await run('run-p', PARKED, { approved: true });
  check('mastra: a run\'s suspension resumes under the same run id; leewaySuspension() finds it from { runId, toolCallId }', np.suspended?.approval_id && nr.suspended?.approval_id === np.suspended.approval_id && nr.suspended.still_pending === true && leewaySuspension(gn, { runId: 'run-p', toolCallId: 'call_0' })?.approvalId === np.suspended.approval_id && leewaySuspension(gn, { finishReason: 'suspended', runId: 'run-p', suspendPayload: { toolCallId: 'call_0', suspendPayload: nr.suspended } })?.approvalId === np.suspended.approval_id && leewaySuspension(gn, { runId: 'run-x', toolCallId: 'call_0' }) === null && N.approvals.size === 1);
  const rd = JSON.parse(await tools.policy_check.execute({ value_usd: 1 }, { agent: { toolCallId: 'm-read', suspend: async () => { throw new Error('a read never suspends'); } } }));
  check('mastra: a read-only tool returns Leeway\'s answer and never suspends', rd.decision === 'needs_approval');
}

/* ---------------- Google ADK (TypeScript) ---------------- */
{
  class FunctionTool { constructor(o) { Object.assign(this, o); this.isFunctionTool = true; } }
  const adk = { FunctionTool };
  // one ADK tool call: the tool context carries the function call id and, when re-invoked, the app's confirmation
  const call = async (tool, input, functionCallId, toolConfirmation) => {
    const ctx = { functionCallId, toolConfirmation, actions: {}, requested: null, requestConfirmation(x) { this.requested = x; } };
    const result = await tool.execute(input, ctx);
    return { result, requested: ctx.requested, skip: ctx.actions.skipSummarization === true };
  };
  const L = fakeLeeway();
  const g = createLeewayGuard({ client: L });
  const tools = await leewayAdkTools(g, { adk });
  const send = tools.find((t) => t.name === 'send_transaction');
  const read = tools.find((t) => t.name === 'policy_check');
  check('adk: every Leeway tool becomes an ADK FunctionTool with a genai schema the model cannot put ids in', send?.isFunctionTool && read && send.parameters.type === 'OBJECT' && send.parameters.properties.to.type === 'STRING' && !('approval_id' in send.parameters.properties) && !('idempotency_key' in send.parameters.properties) && !('additionalProperties' in send.parameters) && !('requireConfirmation' in send));
  check('adk: the module\'s own toGeminiSchema is used when it has one', (await leewayAdkTools(g, { adk: { FunctionTool, toGeminiSchema: () => ({ type: 'OBJECT', marker: 1 }) } }))[0].parameters.marker === 1);
  check('adk: geminiSchema maps nullable and nested types', ((s) => s.properties.a.type === 'STRING' && s.properties.a.nullable && s.properties.b.items.type === 'INTEGER')(geminiSchema({ type: 'object', properties: { a: { type: ['string', 'null'] }, b: { type: 'array', items: { type: 'integer' } } } })));

  const allowed = await call(send, ALLOWED, 'adk-allow');
  check('adk: an allowed spend runs once and returns Leeway\'s result as an object, no confirmation requested', allowed.result.status === 'sent' && !allowed.requested && L.executed.length === 1 && L.requests.at(-1).idempotency_key === keyOf('adk-allow', ALLOWED));

  const ref = await call(send, OVER_CAP, 'adk-ref');
  check('adk: a refused spend reaches the model as refused_by_leeway, no confirmation, nothing sent', ref.result.status === 'refused_by_leeway' && !ref.requested && L.executed.length === 1);

  const p1 = await call(send, PARKED, 'adk-park');
  const id = p1.result.approval_id;
  check('adk: a parked spend asks for ADK tool confirmation with Leeway\'s reason and approval id (hint and payload)', p1.result.status === 'pending_owner_approval' && /^[0-9A-F]{16}$/.test(id) && p1.requested?.payload?.approval_id === id && p1.requested.hint.includes(id) && /does not approve the spend/.test(p1.requested.hint) && p1.skip);
  const event = { author: 'payer', content: { role: 'model', parts: [{ functionCall: { id: 'adk-req-1', name: ADK_REQUEST_CONFIRMATION, args: { originalFunctionCall: { id: 'adk-park', name: 'send_transaction', args: PARKED }, toolConfirmation: { hint: p1.requested.hint, confirmed: false, payload: p1.requested.payload } } } }] } };
  const [c] = leewayConfirmations(g, event);
  check('adk: leewayConfirmations() reads the adk_request_confirmation call for the approval UI', c?.requestId === 'adk-req-1' && c.functionCallId === 'adk-park' && c.approvalId === id && leewayConfirmations(g, { content: { parts: [{ text: 'hi' }] } }).length === 0);
  const msg = confirmationMessage(c, true);
  check('adk: confirmationMessage() builds the FunctionResponse ADK expects (id, adk_request_confirmation, confirmed)', msg.role === 'user' && msg.parts[0].functionResponse.id === 'adk-req-1' && msg.parts[0].functionResponse.name === ADK_REQUEST_CONFIRMATION && msg.parts[0].functionResponse.response.confirmed === true);
  const p2 = await call(send, PARKED, 'adk-park', { hint: '', confirmed: true });
  check('adk: confirmed: true before the owner decided does not send: still pending_owner_approval, no second request', p2.result.status === 'pending_owner_approval' && p2.result.approval_id === id && !p2.requested && !L.requests.some((r) => r.approval_id) && L.approvals.size === 1);
  L.approve(id);
  const p3 = await call(send, PARKED, 'adk-park', { hint: '', confirmed: true });
  const retries = () => L.requests.filter((r) => r.approval_id === id);
  check('adk: after the owner approved in Leeway, the re-invoked tool sends the same call with the approval id, once', p3.result.status === 'sent' && p3.result.approved_by === id && retries().length === 1 && retries()[0].idempotency_key === keyOf('adk-park', PARKED));
  const p4 = await call(send, PARKED, 'adk-park', { hint: '', confirmed: true });
  check('adk: invoked again under the same function call id: answered from memory, one spend', p4.result.status === 'sent' && retries().length === 1);

  const d1 = await call(send, { ...PARKED, value: '2' }, 'adk-decline');
  const d2 = await call(send, { ...PARKED, value: '2' }, 'adk-decline', { hint: '', confirmed: false });
  check('adk: confirmed: false drops the call: refused, nothing sent', d1.requested && d2.result.status === 'refused_by_leeway' && /declined/.test(d2.result.reason) && !L.requests.some((r) => r.approval_id === d1.result.approval_id));
  const tw = await call(send, { ...PARKED, value: '2' }, 'adk-again');
  check('adk: the model asking again for the same spend (new call id) waits on the same approval and asks for confirmation again', tw.result.approval_id === d1.result.approval_id && tw.requested?.payload?.approval_id === d1.result.approval_id && L.approvals.size === 2);

  const T = fakeLeeway();
  const gt = createLeewayGuard({ client: T, signingTimeoutMs: 50 });
  const tt = (await leewayAdkTools(gt, { adk })).find((t) => t.name === 'send_transaction');
  T.slow(150);
  const t1 = await call(tt, ALLOWED, 'adk-time');
  check('adk: a spend whose answer timed out is "failed, outcome unknown"', t1.result.status === 'failed' && /outcome unknown/.test(t1.result.reason) && T.executed.length === 1);
  await new Promise((ok) => setTimeout(ok, 150));
  T.slow(0);
  const t2 = await call(tt, ALLOWED, 'adk-time');
  check('adk: the same function call again asks Leeway under the same key and gets the recorded outcome (one spend)', t2.result.status === 'sent' && T.requests.length === 2 && T.requests[1].idempotency_key === keyOf('adk-time', ALLOWED) && T.requests[0].idempotency_key === T.requests[1].idempotency_key && T.executed.length === 1);
  const t3 = await call(tt, ALLOWED, 'adk-time-2');
  check('adk: a new function call (new id) is a new key and a new spend', t3.result.status === 'sent' && T.requests.at(-1).idempotency_key === keyOf('adk-time-2', ALLOWED) && T.executed.length === 2);

  const rd = await call(read, { value_usd: 1 }, 'adk-read');
  check('adk: a read-only tool returns Leeway\'s answer and never asks for confirmation', rd.result.decision === 'needs_approval' && !rd.requested);
  let threw = null;
  try { confirmationMessage({}, true); } catch (e) { threw = e; }
  check('adk: confirmationMessage() without a request id throws', /requestId/.test(threw?.message));

  // Y-A2: model-supplied function call ids ("call_0") repeat across agents and sessions; the key adds the invocation
  // the call was made in (read from the session event that holds it, so the re-invoked call keeps its key)
  const N = fakeLeeway();
  const gn = createLeewayGuard({ client: N });
  const tn = (await leewayAdkTools(gn, { adk })).find((t) => t.name === 'send_transaction');
  const events = [];
  const turn = async (invocationId, input, id = 'call_0', toolConfirmation) => {
    // the model's event with the function call is in the session (made in the invocation that issued it)
    if (!events.some((e) => e.content.parts.some((p) => p.functionCall?.id === id && e.invocationId === invocationId)) && !toolConfirmation) events.push({ invocationId, author: 'payer', content: { role: 'model', parts: [{ functionCall: { id, name: 'send_transaction', args: input } }] } });
    const ctx = { functionCallId: id, toolConfirmation, actions: {}, requested: null, invocationContext: { session: { events } }, get invocationId() { return invocationId; }, requestConfirmation(x) { this.requested = x; } };
    return { result: await tn.execute(input, ctx), requested: ctx.requested };
  };
  const ra = await turn('inv-a', ALLOWED);
  const rb = await turn('inv-b', { ...ALLOWED, to: '0x2222222222222222222222222222222222222222' });
  check('adk: the same model-supplied call id in two invocations is two calls: each gets its own decision and result (Y-A2)', ra.result.status === 'sent' && rb.result.status === 'sent' && ra.result.tx_hash !== rb.result.tx_hash && N.executed.length === 2 && N.executed[1].to === '0x2222222222222222222222222222222222222222');
  const rc = await turn('inv-a', { ...ALLOWED, value: '0.002' }, 'call_0');
  check('adk: the same invocation and call id with other arguments is refused, without the first call\'s result', rc.result.status === 'refused_by_leeway' && /reused with other arguments/.test(rc.result.reason) && !JSON.stringify(rc.result).includes(ra.result.tx_hash) && N.executed.length === 2);
  const rp = await turn('inv-p', PARKED, 'call_1');
  const confEvent = { invocationId: 'inv-p', author: 'payer', content: { role: 'model', parts: [{ functionCall: { id: 'adk-req-9', name: ADK_REQUEST_CONFIRMATION, args: { originalFunctionCall: { id: 'call_1', name: 'send_transaction', args: PARKED }, toolConfirmation: { hint: rp.requested?.hint, confirmed: false, payload: rp.requested?.payload } } } }] } };
  const [cn] = leewayConfirmations(gn, confEvent);
  const [cn2] = leewayConfirmations(gn, { ...confEvent, content: { parts: [{ functionCall: { ...confEvent.content.parts[0].functionCall, args: { originalFunctionCall: { id: 'call_1', name: 'send_transaction' } } } }] } });
  check('adk: leewayConfirmations() finds the parked call by its key (payload call_key, or the event\'s invocation id)', cn?.approvalId === rp.result.approval_id && cn2?.approvalId === rp.result.approval_id && leewayConfirmations(gn, { ...confEvent, invocationId: 'inv-x', content: { parts: [{ functionCall: { ...confEvent.content.parts[0].functionCall, args: { originalFunctionCall: { id: 'call_1' } } } }] } }).length === 0);
  N.approve(rp.result.approval_id);
  // ADK re-invokes the confirmed call in a NEW invocation, with the same function call id
  const rr = await turn('inv-p2', PARKED, 'call_1', { hint: '', confirmed: true });
  check('adk: the call re-invoked after confirmation in a new invocation keeps its key: sent once with the approval id, no new request', rr.result.status === 'sent' && rr.result.approved_by === rp.result.approval_id && N.requests.filter((r) => r.approval_id === rp.result.approval_id).length === 1 && N.approvals.size === 1);
}

console.log(failed ? `\n${failed} Mastra / ADK adapter check(s) FAILED` : '\nall Mastra / ADK adapter checks passed');
process.exit(failed ? 1 : 0);
