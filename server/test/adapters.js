// Framework adapters (leeway-mcp/adapters/*): the guard, the outcomes, the framework bindings and the Firewall
// helpers. Offline: the framework libraries are replaced by small fakes of the interfaces the adapters use (the real
// libraries are tested by test/adapters-frameworks.js, which needs an optional install), and the Leeway processes run
// with test/fixtures/chain-stub.mjs (simulation, prices, reputation local) against a fake upstream node in this process.
// Every Leeway process gets its own HOME and state paths under the temp directory.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createWalletClient, keccak256, parseTransaction, parseEther, toHex } from 'viem';
import { baseSepolia } from 'viem/chains';
// through the package's own exports map (self-reference), as an app would import them
import { connectLeeway, createLeewayGuard, classifyToolResult, outcomeForModel, canonicalJson, modelSchema, approvalPrompt, frameworkModule, SIGNING_TOOLS, idempotencyKeyFor, fileStore, UNKNOWN_PREFIX, namespacedKey, isSameCall, isLoopbackHost, STORE_RENAME_BACKOFF_MS } from 'leeway-mcp/adapters';
import { firewallSend, firewallTransport, firewallOutcome, firewallHealth, firewallRpc, rpcErrorOutcome, startFirewall } from 'leeway-mcp/adapters/firewall';
import { leewayAiTools, leewayToolApproval } from 'leeway-mcp/adapters/vercel-ai';
import { leewayAgentTools, leewayInterruption } from 'leeway-mcp/adapters/openai-agents';
import { leewayLangChainTools, leewayInterruptOn } from 'leeway-mcp/adapters/langchain';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-adapters-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] });
const ID = 'ABCDEF0123456789';

/* ---------------- 1. outcomes ---------------- */
check('a pending_approval result is parked with its approval id and reasons',
  ((o) => o.status === 'parked' && o.approvalId === ID && o.reason === 'above per-transaction limit of $5')(classifyToolResult('send_transaction', text({ status: 'pending_approval', approval_id: ID.toLowerCase(), reasons: ['above per-transaction limit of $5'], expires_at: 'x' }))));
check('a blocked result is refused with the policy reasons', ((o) => o.status === 'refused' && /policy denied: above hard cap/.test(o.reason))(classifyToolResult('send_transaction', text({ status: 'blocked', reason: 'policy denied', policy: { reasons: ['above hard cap $50'] } }))));
check('"approval X is pending" (an id presented too early) stays parked, never refused or done', ((o) => o.status === 'parked' && o.stillPending && o.approvalId === ID)(classifyToolResult('x402_pay', text({ status: 'blocked', reason: `approval ${ID} is pending` }))));
check('an MCP error result is refused', classifyToolResult('send_transaction', { isError: true, content: [{ type: 'text', text: 'Error: execution is turned off (LEEWAY_EXECUTION=off)' }] }).status === 'refused');
check('a signing tool answer that is not JSON is refused (never assumed done)', classifyToolResult('send_transaction', text('ok, sent!')).status === 'refused');
check('no content at all is refused', classifyToolResult('send_transaction', null).status === 'refused' && classifyToolResult('policy_check', {}).status === 'refused');
check('pending_approval without a usable approval id is refused', classifyToolResult('send_transaction', text({ status: 'pending_approval', approval_id: 'nope' })).status === 'refused');
check('a failed broadcast is "failed"', classifyToolResult('send_transaction', text({ status: 'failed', reason: 'nonce too low', broadcast: 'not_sent' })).status === 'failed');
check('a sent transaction is done', ((o) => o.status === 'done' && o.data.tx_hash === '0x1')(classifyToolResult('send_transaction', text({ status: 'sent', tx_hash: '0x1' }))));
const parkedText = JSON.parse(outcomeForModel({ status: 'parked', tool: 'x402_pay', approvalId: ID, reason: 'r', expiresAt: 't' }));
check('the model sees a parked call as pending_owner_approval, told it cannot approve', parkedText.status === 'pending_owner_approval' && parkedText.approval_id === ID && /you cannot/.test(parkedText.note));
check('the model sees a refusal as refused_by_leeway', JSON.parse(outcomeForModel({ status: 'refused', tool: 't', reason: 'r' })).status === 'refused_by_leeway');
check('the approver prompt says approving in the framework does not approve the spend', /does not approve the spend/.test(approvalPrompt({ status: 'parked', tool: 'x', approvalId: ID, reason: 'r' })) && approvalPrompt({ status: 'done' }) === '');
check('canonical JSON ignores key order', canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }) === canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
const ms = modelSchema({ $schema: 'x', type: 'object', properties: { to: { type: 'string' }, approval_id: { type: 'string' }, idempotency_key: { type: 'string' } }, required: ['to', 'approval_id'] });
check('model schemas drop approval_id and idempotency_key (the adapter attaches both itself)', !('approval_id' in ms.properties) && !('idempotency_key' in ms.properties) && ms.required.join() === 'to' && !ms.$schema);
check('idempotencyKeyFor is deterministic, differs per call id and fits Leeway\'s key rule', idempotencyKeyFor('t', '{}', 'c1') === idempotencyKeyFor('t', '{}', 'c1') && idempotencyKeyFor('t', '{}', 'c1') !== idempotencyKeyFor('t', '{}', 'c2') && /^lw1-[0-9a-f]{40}$/.test(idempotencyKeyFor('t', '{}', 'c1')));
check('SIGNING_TOOLS lists Leeway\'s signing tools', ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'].every((t) => SIGNING_TOOLS.includes(t)));
let fwErr = null;
try { await frameworkModule(null, 'leeway-no-such-framework-xyz', 'test'); } catch (e) { fwErr = e; }
check('a missing framework library is a clear error, never a silent fallback', /needs leeway-no-such-framework-xyz/.test(fwErr?.message));

/* ---------------- 2. the guard (fake Leeway client) ---------------- */
function fakeLeeway() {
  const calls = [];
  const approvals = new Map();
  let nextPark = true;
  const client = {
    calls, approvals,
    parkNext: (v) => { nextPark = v; },
    listTools: async () => [
      { name: 'policy_check', description: 'policy', inputSchema: { type: 'object', properties: { value_usd: { type: 'number' } } } },
      { name: 'send_transaction', description: 'send', inputSchema: { type: 'object', properties: { to: { type: 'string' }, value: { type: 'string' }, approval_id: { type: 'string' } }, required: ['to'] } },
    ],
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'approval_status') { const a = approvals.get(args.approval_id); return a ? text({ id: args.approval_id, status: a.status, used: a.used }) : { isError: true, content: [{ type: 'text', text: 'Error: no approval' }] }; }
      if (name === 'policy_check') return text({ decision: 'allow', reasons: [] });
      if (name === 'send_transaction') {
        if (args.approval_id) {
          const a = approvals.get(args.approval_id);
          if (!a || a.status !== 'approved') return text({ status: 'blocked', reason: `approval ${args.approval_id} is ${a?.status ?? 'unknown'}` });
          if (a.used) return text({ status: 'blocked', reason: `approval ${args.approval_id} was already used` });
          a.used = true;
          return text({ status: 'sent', tx_hash: '0xabc', approved_by: args.approval_id });
        }
        if (nextPark) { const id = (ID.slice(0, 12) + String(1000 + approvals.size)).toUpperCase(); approvals.set(id, { status: 'pending', used: false }); return text({ status: 'pending_approval', approval_id: id, reasons: ['above per-transaction limit of $5'], expires_at: '2099-01-01T00:00:00Z' }); }
        return text({ status: 'sent', tx_hash: '0xdef' });
      }
      return { isError: true, content: [{ type: 'text', text: `Error: unknown tool ${name}` }] };
    },
  };
  return client;
}
const sends = (c) => c.calls.filter((x) => x.name === 'send_transaction');

{
  const L = fakeLeeway();
  const g = createLeewayGuard({ client: L });
  const args = { to: '0x1111111111111111111111111111111111111111', value: '0.01' };
  const o1 = await g.run('send_transaction', args, { key: 'call-1' });
  check('guard: an over-limit spend comes back parked', o1.status === 'parked' && /^[0-9A-F]{16}$/.test(o1.approvalId));
  const o2 = await g.run('send_transaction', { value: '0.01', to: args.to }, { key: 'call-1' });
  check('guard: the same call again while the owner has not decided stays parked, with no new spend request', o2.status === 'parked' && o2.stillPending && sends(L).length === 1);
  check('guard: approval status was read from Leeway (approval_status), not assumed', L.calls.some((x) => x.name === 'approval_status' && x.args.approval_id === o1.approvalId));
  L.approvals.get(o1.approvalId).status = 'approved';
  const o3 = await g.run('send_transaction', args, { key: 'call-1' });
  const retry = sends(L).at(-1);
  check('guard: once the owner approved, the SAME call is sent again with that approval id, once', o3.status === 'done' && retry.args.approval_id === o1.approvalId && retry.args.to === args.to && retry.args.value === args.value && sends(L).length === 2);
  const o4 = await g.run('send_transaction', args, { key: 'call-1' });
  check('guard: a finished call is not sent again under the same key', o4.status === 'done' && sends(L).length === 2);
  const o5 = await g.run('send_transaction', { ...args, value: '5' }, { key: 'call-1' });
  check('guard: a tool call id reused with other arguments is refused, never a second spend and never the first call\'s outcome', o5.status === 'refused' && /reused with other arguments; nothing was sent/.test(o5.reason) && !('data' in o5) && !JSON.stringify(o5).includes('0xabc') && sends(L).length === 2);
  const o6 = await g.run('policy_check', { value_usd: 1 }, { key: 'call-1' });
  check('guard: another tool under a key that already ran is refused, without the first call\'s outcome', o6.status === 'refused' && !JSON.stringify(o6).includes('0xabc') && !JSON.stringify(outcomeForModel(o6)).includes('0xabc'));
  // Y-A2: two agents sharing a guard whose frameworks produce the same call id ("call_0")
  L.parkNext(false);
  const ya = await g.run('send_transaction', { to: args.to, value: '0.001' }, { key: 'call_0' });
  const yb = await g.run('send_transaction', { to: '0x2222222222222222222222222222222222222222', value: '0.002' }, { key: 'call_0' });
  check('guard: another agent\'s call under the same call id gets a refusal, not the first agent\'s result (nothing sent for it)', ya.status === 'done' && yb.status === 'refused' && !JSON.stringify(yb).includes(ya.data.tx_hash) && !sends(L).some((s) => s.args.to === '0x2222222222222222222222222222222222222222'));
  L.parkNext(true);
  const yp = await g.run('send_transaction', { to: args.to, value: '0.03' }, { key: 'call_p' });
  const yq = await g.run('send_transaction', { to: args.to, value: '0.04' }, { key: 'call_p' });
  check('guard: a reused call id with other arguments does not replace a parked call: refused, no new request, the parked call stays resumable', yp.status === 'parked' && yq.status === 'refused' && g.recall('call_p')?.parked?.approvalId === yp.approvalId && g.recall('call_p').canon === canonicalJson({ to: args.to, value: '0.03' }) && !sends(L).some((s) => s.args.value === '0.04'));
  L.approvals.get(yp.approvalId).status = 'approved';
  const yr = await g.run('send_transaction', { to: args.to, value: '0.03' }, { key: 'call_p' });
  check('guard: ... and is sent once with its approval id after the owner approved', yr.status === 'done' && sends(L).filter((s) => s.args.approval_id === yp.approvalId).length === 1);
  check('guard: recall() keeps the first parked outcome', g.recall('call-1')?.parked?.approvalId === o1.approvalId && g.recall('call-1').parkedOnce);

  const p = await g.run('send_transaction', args, { key: 'call-2' });
  L.approvals.get(p.approvalId).status = 'denied';
  const d = await g.run('send_transaction', args, { key: 'call-2' });
  check('guard: an approval the owner denied is a refusal, and nothing is retried', d.status === 'refused' && /denied/.test(d.reason) && !sends(L).some((x) => x.args.approval_id === p.approvalId));
  const q = await g.run('send_transaction', args, { key: 'call-3' });
  L.approvals.get(q.approvalId).status = 'expired';
  check('guard: an expired approval is a refusal', (await g.run('send_transaction', args, { key: 'call-3' })).status === 'refused');

  const before = sends(L).length;
  const [r1, r2] = await Promise.all([g.run('send_transaction', args, { key: 'call-4' }), g.run('send_transaction', args, { key: 'call-4' })]);
  check('guard: two concurrent runs of one call reach Leeway once', r1 === r2 && sends(L).length === before + 1);
  const nokey = await g.run('send_transaction', args);
  check('guard: without a key every run is a new call to Leeway', nokey.status === 'parked' && sends(L).length === before + 2);

  const twArgs = { to: args.to, value: '7' };
  const tw1 = await g.run('send_transaction', twArgs, { key: 'tw-1' });
  const cnt = sends(L).length;
  const tw2 = await g.run('send_transaction', { value: '7', to: args.to }, { key: 'tw-2' });
  check('guard: a new call identical to a parked one waits on the same approval (no second request to the owner)', tw2.status === 'parked' && tw2.approvalId === tw1.approvalId && sends(L).length === cnt);
  L.approvals.get(tw1.approvalId).status = 'approved';
  const tw3 = await g.run('send_transaction', twArgs, { key: 'tw-3' });
  check('guard: once approved, the repeated call is sent once with that approval id', tw3.status === 'done' && tw3.data.approved_by === tw1.approvalId && sends(L).filter((x) => x.args.approval_id === tw1.approvalId).length === 1);
  const tw4 = await g.run('send_transaction', twArgs, { key: 'tw-4' });
  check('guard: after it ran, an identical call is a new spend request (not a replay)', tw4.status === 'parked' && tw4.approvalId !== tw1.approvalId);

  // the owner approves while the guard waits
  const w = createLeewayGuard({ client: L, waitForOwnerMs: 2000, pollMs: 50 });
  const pw = await w.run('send_transaction', args, { key: 'wait-1' });
  setTimeout(() => { L.approvals.get(pw.approvalId).status = 'approved'; }, 150);
  const dw = await w.run('send_transaction', args, { key: 'wait-1' });
  check('guard: waitForOwnerMs waits for the owner, then retries once with the approval id', dw.status === 'done' && dw.data.approved_by === pw.approvalId);

  const tools = await g.tools();
  check('guard: tools() lists the server\'s tools and marks the signing ones', tools.find((t) => t.name === 'send_transaction')?.signing === true && tools.find((t) => t.name === 'policy_check')?.signing === false);
}

{
  // fail closed
  const down = createLeewayGuard({ client: { callTool: async () => { throw new Error('connect ECONNREFUSED'); }, listTools: async () => [] } });
  const o = await down.run('send_transaction', { to: '0x1' }, { key: 'k' });
  check('fail closed: Leeway unreachable is a refusal (nothing assumed sent)', o.status === 'refused' && /could not be reached/.test(o.reason));
  check('fail closed: an unreadable approval status is not an approval', (await down.status(ID)) === 'unknown');
  const weird = createLeewayGuard({ client: { callTool: async () => ({ content: [{ type: 'text', text: '{"status":"pending_approval"}' }] }), listTools: async () => [] } });
  check('fail closed: a parked answer without an approval id is a refusal', (await weird.run('x402_pay', { url: 'https://a.example' })).status === 'refused');
  let threw = null;
  try { createLeewayGuard({}); } catch (e) { threw = e; }
  check('a guard needs a client or an action', /needs a Leeway client/.test(threw?.message));
}

/* ---------------- 3. framework bindings (fake framework modules) ---------------- */
{
  // Vercel AI SDK: tool() and jsonSchema() are the interface the adapter uses
  const L = fakeLeeway();
  const g = createLeewayGuard({ client: L });
  const ai = { tool: (t) => ({ ...t, kind: 'ai-tool' }), jsonSchema: (s) => ({ jsonSchema: s }) };
  const { tools, toolApproval } = await leewayAiTools(g, { ai });
  check('vercel-ai: every Leeway tool becomes an AI SDK tool with a JSON schema (no approval_id)', tools.send_transaction?.kind === 'ai-tool' && tools.policy_check && !('approval_id' in tools.send_transaction.inputSchema.jsonSchema.properties));
  check('vercel-ai: read-only tools need no approval', (await toolApproval({ toolCall: { toolName: 'policy_check', toolCallId: 'c0', input: {} } })) === undefined);
  const call = { toolName: 'send_transaction', toolCallId: 'v1', input: { to: '0x1111111111111111111111111111111111111111', value: '1' } };
  const a1 = await toolApproval({ toolCall: call });
  check('vercel-ai: a spend Leeway parks becomes an AI SDK user-approval request naming the approval id', a1?.type === 'user-approval' && a1.reason.includes(g.recall('v1').parked.approvalId));
  const a2 = await toolApproval({ toolCall: call });
  check('vercel-ai: the same call asks again the same way (stable answer), without a new spend request', a2?.type === 'user-approval' && sends(L).length === 1);
  // the app clicks approve (or an automatic "approved" status): the AI SDK runs execute; the owner has not approved
  const e1 = JSON.parse(await tools.send_transaction.execute(call.input, { toolCallId: 'v1' }));
  check('vercel-ai: approving in the app does not approve the spend: still pending_owner_approval, nothing sent', e1.status === 'pending_owner_approval' && !sends(L).some((x) => x.args.approval_id));
  L.approvals.get(g.recall('v1').parked.approvalId).status = 'approved';
  const e2 = JSON.parse(await tools.send_transaction.execute(call.input, { toolCallId: 'v1' }));
  check('vercel-ai: after the owner approved in Leeway, execute sends it with the approval id', e2.status === 'sent' && e2.approved_by === g.recall('v1').parked.approvalId);
  L.parkNext(false);
  const call2 = { toolName: 'send_transaction', toolCallId: 'v2', input: { to: '0x1111111111111111111111111111111111111111', value: '0.001' } };
  check('vercel-ai: a spend Leeway allows needs no approval request', (await toolApproval({ toolCall: call2 })) === undefined);
  const n = sends(L).length;
  const e3 = JSON.parse(await tools.send_transaction.execute(call2.input, { toolCallId: 'v2' }));
  check('vercel-ai: execute returns the outcome the approval hook already got, without sending twice', e3.status === 'sent' && sends(L).length === n);
  check('vercel-ai: leewayToolApproval ignores tools that are not Leeway signing tools', (await leewayToolApproval(g)({ toolCall: { toolName: 'my_tool', toolCallId: 'z', input: {} } })) === undefined);
}
{
  // OpenAI Agents SDK: tool({ name, parameters, strict: false, needsApproval, execute })
  const L = fakeLeeway();
  const g = createLeewayGuard({ client: L });
  const agents = { tool: (o) => ({ ...o, type: 'function' }) };
  const tools = await leewayAgentTools(g, { agents });
  const send = tools.find((t) => t.name === 'send_transaction');
  const pc = tools.find((t) => t.name === 'policy_check');
  check('openai-agents: function tools, non-strict JSON schema, approval only on signing tools', send?.strict === false && send.parameters.type === 'object' && pc.needsApproval === false && typeof send.needsApproval === 'function');
  const input = { to: '0x1111111111111111111111111111111111111111', value: '1' };
  check('openai-agents: needsApproval is true when Leeway parks the call', (await send.needsApproval({}, input, 'o1')) === true);
  check('openai-agents: and stays true for that call (after state restoration too)', (await send.needsApproval({}, input, 'o1')) === true && sends(L).length === 1);
  const info = leewayInterruption(g, { rawItem: { callId: 'o1' } });
  check('openai-agents: leewayInterruption() gives the app the approval id and reason', info?.approvalId === g.recall('o1').parked.approvalId && /per-transaction/.test(info.reason));
  const x1 = JSON.parse(await send.execute(input, {}, { toolCall: { callId: 'o1' } }));
  check('openai-agents: state.approve() / alwaysApprove does not approve the spend: still pending', x1.status === 'pending_owner_approval' && !sends(L).some((x) => x.args.approval_id));
  L.approvals.get(info.approvalId).status = 'approved';
  const x2 = JSON.parse(await send.execute(input, {}, { toolCall: { callId: 'o1' } }));
  check('openai-agents: after the owner approved, execute sends it with the approval id', x2.status === 'sent' && x2.approved_by === info.approvalId);
  check('openai-agents: without a call id there is no interruption and nothing is cached', (await send.needsApproval({}, input, undefined)) === false);
  check('openai-agents: no interruption info for calls Leeway did not park', leewayInterruption(g, { rawItem: { callId: 'nope' } }) === null);
}
{
  // LangChain: tool(fn, { name, description, schema }) and the HITL middleware's interruptOn
  const L = fakeLeeway();
  const g = createLeewayGuard({ client: L });
  const lc = { tool: (fn, o) => ({ ...o, invoke: fn }) };
  const tools = await leewayLangChainTools(g, { tools: lc });
  const send = tools.find((t) => t.name === 'send_transaction');
  check('langchain: structured tools with JSON schemas', send && send.schema.type === 'object' && !('approval_id' in send.schema.properties));
  const io = leewayInterruptOn(g);
  check('langchain: interruptOn covers the signing tools, approve or reject only', io.send_transaction && io.x402_pay && !io.policy_check && io.send_transaction.allowedDecisions.join() === 'approve,reject');
  const tc = { id: 'l1', name: 'send_transaction', args: { to: '0x1111111111111111111111111111111111111111', value: '1' } };
  check('langchain: when() interrupts when Leeway parks the call', (await io.send_transaction.when({ toolCall: tc })) === true);
  check('langchain: when() gives the same answer when the run resumes', (await io.send_transaction.when({ toolCall: tc })) === true && sends(L).length === 1);
  check('langchain: the interrupt description carries Leeway\'s approval id', io.send_transaction.description(tc).includes(g.recall('l1').parked.approvalId));
  const r1 = JSON.parse(await send.invoke(tc.args, { toolCall: tc }));
  check('langchain: resuming with approve does not approve the spend: still pending', r1.status === 'pending_owner_approval');
  L.approvals.get(g.recall('l1').parked.approvalId).status = 'approved';
  const r2 = JSON.parse(await send.invoke(tc.args, { toolCall: tc }));
  check('langchain: after the owner approved, the tool sends it with the approval id', r2.status === 'sent');
}
{
  // Y-A2: one guard shared by two conversations whose providers produce the same tool call id ("call_0")
  check('namespacedKey: the id alone without a namespace, a namespaced key otherwise, null without an id, never a newline', namespacedKey(null, 'c') === 'c' && namespacedKey('n', 'c') === 'ns:["n","c"]' && namespacedKey('n', null) === null && !namespacedKey('a\nb', 'c\nd').includes('\n') && isSameCall({ name: 't', canon: canonicalJson({ a: 1 }) }, 't', { a: 1, approval_id: 'X' }) && !isSameCall({ name: 't', canon: canonicalJson({ a: 1 }) }, 't', { a: 2 }));
  const A ='0x1111111111111111111111111111111111111111', B = '0x2222222222222222222222222222222222222222';
  const sentTo = (L, to) => sends(L).filter((x) => x.args.to === to && !x.args.approval_id).length;
  {
    const L = fakeLeeway(); L.parkNext(false);
    const g = createLeewayGuard({ client: L });
    const ai = { tool: (t) => t, jsonSchema: (s) => s };
    const a = await leewayAiTools(g, { ai, namespace: 'conv-a' });
    const b = await leewayAiTools(g, { ai, namespace: 'conv-b' });
    const ra = JSON.parse(await a.tools.send_transaction.execute({ to: A, value: '0.001' }, { toolCallId: 'call_0' }));
    const rb = JSON.parse(await b.tools.send_transaction.execute({ to: B, value: '0.001' }, { toolCallId: 'call_0' }));
    check('vercel-ai: with a namespace per conversation, the same tool call id in two conversations is two calls (Y-A2)', ra.status === 'sent' && rb.status === 'sent' && sentTo(L, A) === 1 && sentTo(L, B) === 1);
    L.parkNext(true);
    const pa = await a.toolApproval({ toolCall: { toolName: 'send_transaction', toolCallId: 'call_1', input: { to: A, value: '1' } } });
    const pb = await b.toolApproval({ toolCall: { toolName: 'send_transaction', toolCallId: 'call_1', input: { to: B, value: '2' } } });
    const pid = g.recall('ns:["conv-a","call_1"]')?.parked?.approvalId;
    check('vercel-ai: another conversation\'s approval request never shows the first conversation\'s approval', pa?.type === 'user-approval' && pb?.type === 'user-approval' && pid && !pb.reason.includes(pid));
    const shared = await leewayAiTools(g, { ai });
    const s1 = await shared.toolApproval({ toolCall: { toolName: 'send_transaction', toolCallId: 'call_9', input: { to: A, value: '3' } } });
    const s2 = await shared.toolApproval({ toolCall: { toolName: 'send_transaction', toolCallId: 'call_9', input: { to: B, value: '4' } } });
    const e2 = JSON.parse(await shared.tools.send_transaction.execute({ to: B, value: '4' }, { toolCallId: 'call_9' }));
    check('vercel-ai: without a namespace, a reused tool call id with other arguments gets no approval request naming the first call and is refused', s1?.type === 'user-approval' && s2 === undefined && e2.status === 'refused_by_leeway' && /reused with other arguments/.test(e2.reason) && !sends(L).some((x) => x.args.value === '4'));
  }
  {
    const L = fakeLeeway(); L.parkNext(false);
    const g = createLeewayGuard({ client: L });
    const agents = { tool: (o) => o };
    const a = (await leewayAgentTools(g, { agents, namespace: 'conv-a' })).find((t) => t.name === 'send_transaction');
    const b = (await leewayAgentTools(g, { agents, namespace: 'conv-b' })).find((t) => t.name === 'send_transaction');
    check('openai-agents: with a namespace per conversation, the same call id in two conversations is two calls (Y-A2)', (await a.needsApproval({}, { to: A, value: '0.001' }, 'call_0')) === false && (await b.needsApproval({}, { to: B, value: '0.001' }, 'call_0')) === false && JSON.parse(await b.execute({ to: B, value: '0.001' }, {}, { toolCall: { callId: 'call_0' } })).status === 'sent' && sentTo(L, A) === 1 && sentTo(L, B) === 1);
    L.parkNext(true);
    await a.needsApproval({}, { to: A, value: '1' }, 'call_1');
    check('openai-agents: leewayInterruption() reads the call in its own namespace only', leewayInterruption(g, { rawItem: { callId: 'call_1' } }, { namespace: 'conv-a' })?.approvalId && leewayInterruption(g, { rawItem: { callId: 'call_1' } }, { namespace: 'conv-b' }) === null);
    const plain = (await leewayAgentTools(g, { agents })).find((t) => t.name === 'send_transaction');
    const n1 = await plain.needsApproval({}, { to: A, value: '5' }, 'call_7');
    const n2 = await plain.needsApproval({}, { to: B, value: '6' }, 'call_7');
    check('openai-agents: without a namespace, a reused call id with other arguments raises no interruption for the first call and is refused', n1 === true && n2 === false && JSON.parse(await plain.execute({ to: B, value: '6' }, {}, { toolCall: { callId: 'call_7' } })).status === 'refused_by_leeway' && !sends(L).some((x) => x.args.value === '6'));
  }
  {
    const L = fakeLeeway(); L.parkNext(false);
    const g = createLeewayGuard({ client: L });
    const lc = { tool: (fn, o) => ({ ...o, invoke: fn }) };
    const send = (await leewayLangChainTools(g, { tools: lc })).find((t) => t.name === 'send_transaction');
    const io = leewayInterruptOn(g);
    const tc = (args) => ({ id: 'call_0', name: 'send_transaction', args });
    const wa = await io.send_transaction.when({ toolCall: tc({ to: A, value: '0.001' }), runtime: { configurable: { thread_id: 'T1' } } });
    const ra = JSON.parse(await send.invoke({ to: A, value: '0.001' }, { toolCall: tc({ to: A, value: '0.001' }), configurable: { thread_id: 'T1' } }));
    const wb = await io.send_transaction.when({ toolCall: tc({ to: B, value: '0.001' }), runtime: { configurable: { thread_id: 'T2' } } });
    const rb = JSON.parse(await send.invoke({ to: B, value: '0.001' }, { toolCall: tc({ to: B, value: '0.001' }), configurable: { thread_id: 'T2' } }));
    check('langchain: calls are keyed by the LangGraph thread: the same tool call id in two threads is two calls, and the tool and when() agree (Y-A2)', wa === false && wb === false && ra.status === 'sent' && rb.status === 'sent' && sentTo(L, A) === 1 && sentTo(L, B) === 1);
    L.parkNext(true);
    await io.send_transaction.when({ toolCall: { id: 'call_1', name: 'send_transaction', args: { to: A, value: '1' } }, runtime: { configurable: { thread_id: 'T1' } } });
    const desc = io.send_transaction.description({ id: 'call_1' }, {}, { configurable: { thread_id: 'T1' } });
    const other = io.send_transaction.description({ id: 'call_1' }, {}, { configurable: { thread_id: 'T2' } });
    check('langchain: the interrupt description reads the call in its own thread only', /approval [0-9A-F]{16}/.test(desc) && !/approval [0-9A-F]{16}/.test(other));
    const ion = leewayInterruptOn(g, { namespace: 'tenant-1' });
    check('langchain: leewayInterruptOn() takes { names, namespace } (an array is still names)', Object.keys(leewayInterruptOn(g, ['x402_pay'])).join() === 'x402_pay' && ion.send_transaction && (await ion.send_transaction.when({ toolCall: { id: 'call_1', name: 'send_transaction', args: { to: A, value: '1' } }, runtime: { configurable: { thread_id: 'T1' } } })) === true && g.recall('ns:["tenant-1","call_1"]')?.parkedOnce);
  }
}
{
  // AgentKit: the wallet provider wrapper and the action wrapper
  const provider = { sendTransaction: async () => '0xhash', signMessage: async () => '0xsig', signTypedData: async () => '0xsig', sign: async () => '0xsig', getAddress() { return '0xabc'; } };
  const gp = guardWalletProvider(provider);
  let e1 = null; try { await gp.signTypedData({}); } catch (e) { e1 = e; }
  let e2 = null; try { await gp.signMessage('hi'); } catch (e) { e2 = e; }
  check('agentkit: signatures made without an RPC call are refused (the firewall would never see them)', /refused/.test(e1?.message) && /refused/.test(e2?.message));
  check('agentkit: transactions and reads pass through to the real provider', (await gp.sendTransaction({})) === '0xhash' && gp.getAddress() === '0xabc');
  check('agentkit: a reviewed signature method can be allowed explicitly', (await guardWalletProvider(provider, { allow: ['signMessage'] }).signMessage('x')) === '0xsig');
  const acts = leewayAgentKitActions([
    { name: 'WalletActionProvider_native_transfer', invoke: async () => `Error during transaction: Leeway Firewall: needs owner approval (above per-transaction limit of $5). approval_id ${ID}` },
    { name: 'X_transfer_refused', invoke: async () => { throw Object.assign(new Error('RPC Request failed.'), { cause: { code: -32041, message: 'Leeway Firewall: refused (DO_NOT_SIGN: policy denied: above hard cap $50)', data: { leeway: 'blocked', reason: 'DO_NOT_SIGN: policy denied: above hard cap $50' } } }); } },
    { name: 'Y_plain', invoke: async () => 'Balance: 1 ETH' },
  ]);
  const park = JSON.parse(await acts[0].invoke({}));
  check('agentkit: a parked transfer reaches the model as pending_owner_approval with the approval id', park.status === 'pending_owner_approval' && park.approval_id === ID);
  const ref = JSON.parse(await acts[1].invoke({}));
  check('agentkit: a refused action reaches the model as refused_by_leeway with the reason', ref.status === 'refused_by_leeway' && /above hard cap/.test(ref.reason));
  check('agentkit: other results are unchanged', (await acts[2].invoke({})) === 'Balance: 1 ETH');
}

/* ---------------- 4. firewall error reading ---------------- */
{
  const viemLike = Object.assign(new Error('An unknown RPC error occurred.'), { name: 'UnknownRpcError', code: -1, cause: Object.assign(new Error('Leeway Firewall: needs owner approval (x). approval_id ' + ID), { code: -32040, data: { leeway: 'needs_approval', approval_id: ID, reason: 'above per-transaction limit of $5', expires_at: 't' } }) });
  const o = firewallOutcome(viemLike);
  check('firewallOutcome reads a parked answer out of a viem error chain', o?.status === 'parked' && o.approvalId === ID && /per-transaction/.test(o.reason));
  const ethersLike = { code: 'UNKNOWN_ERROR', info: { error: { code: -32041, message: 'Leeway Firewall: refused (WILL_REVERT)', data: { leeway: 'blocked', reason: 'WILL_REVERT' } } } };
  check('firewallOutcome reads a refusal out of an ethers error', firewallOutcome(ethersLike)?.status === 'refused' && firewallOutcome(ethersLike).reason === 'WILL_REVERT');
  check('firewallOutcome ignores errors that are not the firewall\'s', firewallOutcome(new Error('insufficient funds for gas')) === null && firewallOutcome({ code: -32000, message: 'nonce too low' }) === null);
  check('a -32050 (upstream did not answer) is "failed", never done', rpcErrorOutcome('w', { code: -32050, message: 'Leeway Firewall: the upstream did not answer' }).status === 'failed');
  check('an error the upstream returned after Leeway let it through is "failed", not a Leeway refusal', ((x) => x.status === 'failed' && /upstream node refused/.test(x.reason))(rpcErrorOutcome('w', { code: -32602, message: 'unknown account' })));
  check('the firewall own -32600 / -32001 answers are refusals', rpcErrorOutcome('w', { code: -32600, message: 'Leeway Firewall: request body above 1 MB' }).status === 'refused' && rpcErrorOutcome('w', { code: -32001, message: 'Leeway Firewall: unauthorized' }).status === 'refused');
  check('an approval presented before the owner decided reads as still parked', ((x) => x.status === 'parked' && x.stillPending)(rpcErrorOutcome('w', { code: -32041, message: `Leeway Firewall: refused (approval ${ID} is pending)`, data: { leeway: 'blocked', reason: `approval ${ID} is pending` } })));
}

/* ---------------- 4b. hardening regressions (review O) ---------------- */
{
  // a JSON-RPC node that is not a Leeway Firewall (no x-leeway-firewall header), optionally faking /health's body
  const nodeSeen = [];
  const plainNode = (chainHex = '0x1', fakeHealth = false) => http.createServer((req, res) => {
    if (req.method === 'GET') { nodeSeen.push({ method: 'GET ' + req.url, auth: req.headers.authorization ?? null }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(fakeHealth ? { ok: true, name: 'leeway-firewall' } : { ok: true })); return; }
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const j = JSON.parse(b);
      nodeSeen.push({ method: j.method, auth: req.headers.authorization ?? null });
      const r = j.method === 'eth_chainId' ? { result: chainHex } : j.method === 'eth_sendRawTransaction' || j.method === 'eth_sendTransaction' ? { result: '0x' + 'bb'.repeat(32) } : j.method === 'eth_getTransactionCount' ? { result: '0x0' } : j.method === 'eth_getBlockByNumber' ? { result: { baseFeePerGas: '0x1' } } : j.method === 'eth_estimateGas' ? { result: '0x5208' } : { result: '0x1' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...r }));
    });
  });
  const listen = async (srv) => { await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); return `http://127.0.0.1:${srv.address().port}`; };
  const acct = privateKeyToAccount(generatePrivateKey());
  const TO = '0x1234567890123456789012345678901234567890';
  const n1 = plainNode('0x1'), n2 = plainNode('0x14a34', true);
  const u1 = await listen(n1), u2 = await listen(n2);
  for (const [label, u] of [['a plain node', u1], ['a node that fakes /health but has no firewall header', u2]]) {
    nodeSeen.length = 0;
    const o = await firewallSend({ url: u, token: 'proxy-token-0123456789', account: acct, chainId: 84532 }).run({ to: TO, value: '1' });
    check(`wrong firewall URL (${label}): firewallSend is refused, nothing signed or sent, no token sent`, o.status === 'refused' && /not a Leeway Firewall/.test(o.reason) && !nodeSeen.some((x) => /^eth_send/.test(x.method)) && !nodeSeen.some((x) => x.auth), o.reason);
    const g = createLeewayGuard({ actions: { wallet_send: firewallSend({ url: u, from: '0x' + '5'.repeat(40) }) } });
    const og = await g.run('wallet_send', { to: TO, value: '1' }, { key: 'rt-' + label });
    check(`wrong firewall URL (${label}): eth_sendTransaction is refused, nothing sent`, og.status === 'refused' && !nodeSeen.some((x) => /^eth_send/.test(x.method)));
    nodeSeen.length = 0;
    let te = null;
    const w = createWalletClient({ account: acct, chain: baseSepolia, transport: firewallTransport({ url: u, token: 'tok-tok-tok-tok-tok' }) });
    try { await w.sendRawTransaction({ serializedTransaction: await acct.signTransaction({ type: 'eip1559', chainId: 84532, nonce: 0, gas: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, to: TO, value: 1n }) }); } catch (e) { te = e; }
    check(`wrong firewall URL (${label}): firewallTransport refuses, the node never gets the transaction or the token`, te && !nodeSeen.some((x) => /^eth_send/.test(x.method)) && !nodeSeen.some((x) => x.auth));
  }
  n1.close(); n2.close();
  const saved = process.env.LEEWAY_FIREWALL_URL;
  delete process.env.LEEWAY_FIREWALL_URL;
  const noUrl = await firewallSend({ account: acct, chainId: 84532 }).run({ to: TO, value: '1' });
  check('no firewall URL (no url, no LEEWAY_FIREWALL_URL): refused, never a default port', noUrl.status === 'refused' && /no Leeway Firewall URL/.test(noUrl.reason));
  let tErr = null;
  try { firewallTransport(); } catch (e) { tErr = e; }
  check('firewallTransport() without a URL throws before any wallet is built', /no Leeway Firewall URL/.test(tErr?.message));
  if (saved !== undefined) process.env.LEEWAY_FIREWALL_URL = saved;
  check('firewallSend({ account }) without an expected chain refuses to sign', (await firewallSend({ url: 'http://127.0.0.1:1', account: acct }).run({ to: TO, value: '1' })).status === 'refused');
  check('a -32040 without the firewall marker is not a park', rpcErrorOutcome('w', { code: -32040, message: 'x approval_id ABCDEF0123456789', data: { approval_id: 'ABCDEF0123456789' } }).status === 'failed');

  // an MCP URL that is not Leeway: the token is never sent
  const mcpSeen = [];
  const fakeMcp = http.createServer((req, res) => { mcpSeen.push({ url: req.url, auth: req.headers.authorization ?? null }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, name: 'something-else' })); });
  const um = await listen(fakeMcp);
  let me = null;
  try { await connectLeeway({ url: `${um}/mcp`, token: 'agent-token-0123456789' }); } catch (e) { me = e; }
  check('connectLeeway to a URL that is not Leeway throws and never sends the token', /not a Leeway MCP server/.test(me?.message) && !mcpSeen.some((x) => x.auth));
  fakeMcp.close();

  // red team AC-P3: plain http only to loopback; the token never leaves for another host over http
  let plain = null;
  const plainStarted = Date.now();
  try { await connectLeeway({ url: 'http://192.0.2.10:3333/mcp', token: 'agent-token-0123456789' }); } catch (e) { plain = e; }
  check('AC-P3: connectLeeway refuses plain http to a non-loopback host before any request (the token is never sent)', /refusing plain http to 192\.0\.2\.10:3333/.test(plain?.message) && /nothing was sent/.test(plain.message) && Date.now() - plainStarted < 2000, plain?.message);
  check('AC-P3: loopback hosts are 127.0.0.0/8, ::1 and localhost only', isLoopbackHost('127.0.0.1') && isLoopbackHost('127.1.2.3') && isLoopbackHost('[::1]') && isLoopbackHost('LOCALHOST') && !isLoopbackHost('10.0.0.1') && !isLoopbackHost('127.0.0.1.example.com') && !isLoopbackHost('localhost.example.com') && !isLoopbackHost('::ffff:7f00:1'));

  // red team AC-P2: a store write that fails after Leeway sent is never an exception: the real outcome, flagged
  {
    const P2TO = '0x1234567890123456789012345678901234567890';
    const sentCalls = [];
    const okClient = { listTools: async () => [{ name: 'send_transaction', inputSchema: { type: 'object', properties: { idempotency_key: {} } } }], callTool: async (name, a) => { sentCalls.push(a); return text({ status: 'sent', tx_hash: '0x' + 'ee'.repeat(32) }); } };
    const sf = path.join(ROOT, 'p2', 'guard.json');
    const realRename = fs.renameSync;
    const realError = console.error;
    const logged = [];
    let failNext = 0;
    fs.renameSync = (...a) => { if (failNext > 0) { failNext--; const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; } return realRename(...a); };
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      const st = fileStore(sf);
      failNext = 2; // a reader holds the file for a moment (Windows sharing violation): retried with backoff
      const g2 = createLeewayGuard({ client: okClient, store: st });
      const t1 = await g2.run('send_transaction', { to: P2TO, value: '0.1' }, { key: 'p2-a' });
      check('AC-P2: a rename that fails twice is retried with backoff and written (no flag)', t1.status === 'done' && !t1.storeWriteFailed && st.writeFailures === 0 && fileStore(sf).has('p2-a') && STORE_RENAME_BACKOFF_MS.length >= 3);
      failNext = 1000; // the file stays locked
      let threw = null, t2 = null;
      try { t2 = await g2.run('send_transaction', { to: P2TO, value: '0.2' }, { key: 'p2-b' }); } catch (e) { threw = e; }
      check('AC-P2: a store that cannot be written after Leeway sent: no exception, the real outcome (hash) flagged storeWriteFailed, logged', !threw && t2?.status === 'done' && t2.data.tx_hash === '0x' + 'ee'.repeat(32) && t2.storeWriteFailed === true && st.writeFailures > 0 && logged.some((l) => /could not write the guard store/.test(l)), threw?.message ?? JSON.stringify(t2));
      const t3 = await g2.run('send_transaction', { to: P2TO, value: '0.2' }, { key: 'p2-b' });
      check('AC-P2: the record is kept in memory: the same tool call is not sent again', t3.status === 'done' && sentCalls.length === 2 && !fileStore(sf).has('p2-b'));
      failNext = 0;
      check('AC-P2: flush() writes the kept record once the file can be replaced', st.flush() === true && fileStore(sf).has('p2-b') && st.lastWriteError === null && !fs.readdirSync(path.dirname(sf)).some((f) => f.endsWith('.tmp')));
      // a custom store whose set throws: caught by the guard, never raised
      const throwing = new Map();
      throwing.set = () => { throw new Error('disk full'); };
      let threw2 = null, t4 = null;
      try { t4 = await createLeewayGuard({ client: okClient, store: throwing }).run('send_transaction', { to: P2TO, value: '0.3' }, { key: 'p2-c' }); } catch (e) { threw2 = e; }
      check('AC-P2: a custom store that throws on write: no exception, the real outcome flagged storeWriteFailed', !threw2 && t4?.status === 'done' && t4.storeWriteFailed === true, threw2?.message);
    } finally {
      fs.renameSync = realRename;
      console.error = realError;
    }
  }

  // timeouts on signing calls: outcome unknown, and an identical new call does not run again
  let executed = 0;
  const slow = {
    listTools: async () => [],
    callTool: async (name, args, { timeoutMs } = {}) => {
      if (name !== 'send_transaction') return text({ status: 'pending' });
      executed++;
      const work = new Promise((ok) => setTimeout(() => ok(text({ status: 'sent', tx_hash: '0x1' })), 300));
      return Promise.race([work, new Promise((_, no) => setTimeout(() => no(new Error('MCP error -32001: Request timed out')), timeoutMs))]);
    },
  };
  const gs = createLeewayGuard({ client: slow, signingTimeoutMs: 50 });
  const t1 = await gs.run('send_transaction', { to: TO, value: '0.01' }, { key: 't1' });
  check('a signing call that times out is "failed, outcome unknown", never "nothing was signed"', t1.status === 'failed' && t1.unknown && /outcome unknown/.test(t1.reason) && !/nothing was signed/.test(t1.reason), t1.reason);
  const t2 = await gs.run('send_transaction', { value: '0.01', to: TO }, { key: 't2' });
  check('an identical new call during the cooling period reports the same unknown outcome and does not run again', t2 === t1 && executed === 1);
  const t3 = await gs.run('send_transaction', { to: TO, value: '0.01' });
  check('also without a tool call id', t3 === t1 && executed === 1);

  // the model cannot attach an approval id or a leeway member
  const L = fakeLeeway();
  const g2 = createLeewayGuard({ client: L });
  const p = await g2.run('send_transaction', { to: TO, value: '0.01' }, { key: 'm1' });
  L.approvals.get(p.approvalId).status = 'approved';
  const m2 = await g2.run('send_transaction', { to: TO, value: '0.01', approval_id: 'DEADBEEFDEADBEEF', leeway: { approval_id: 'DEADBEEFDEADBEEF' } }, { key: 'm2' });
  check('model-supplied approval_id / leeway are stripped: the call is the same call, resumed with Leeway\'s own approval id', m2.status === 'done' && !sends(L).some((x) => x.args.approval_id === 'DEADBEEFDEADBEEF' || x.args.leeway) && sends(L).at(-1).args.approval_id === p.approvalId);
  check('model schemas allow no extra properties', modelSchema({ type: 'object', properties: { a: {} } }).additionalProperties === false);

  // parallel identical calls file one owner request
  const L2 = fakeLeeway();
  const g3 = createLeewayGuard({ client: L2 });
  const [c1, c2] = await Promise.all([g3.run('send_transaction', { to: TO, value: '0.02' }, { key: 'p1' }), g3.run('send_transaction', { to: TO, value: '0.02' }, { key: 'p2' })]);
  check('two parallel identical calls file one owner request (same approval id)', c1.approvalId && c1.approvalId === c2.approvalId && L2.approvals.size === 1 && sends(L2).length === 1);

  // AgentKit: signTransaction and the public client are closed too; reads are not rewritten
  const pcSeen = [];
  const provider = { sendTransaction: async () => '0xhash', signTransaction: async () => '0xsigned', getPublicClient: () => ({ sendRawTransaction: async () => { pcSeen.push('raw'); return '0x'; }, request: async (a) => { pcSeen.push(a.method); return '0x1'; }, getBalance: async () => 5n }) };
  const gp = guardWalletProvider(provider);
  let se = null; try { await gp.signTransaction({}); } catch (e) { se = e; }
  const pc = gp.getPublicClient();
  let re = null; try { await pc.sendRawTransaction({ serializedTransaction: '0x' }); } catch (e) { re = e; }
  let qe = null; try { await pc.request({ method: 'eth_sendRawTransaction', params: ['0x'] }); } catch (e) { qe = e; }
  let we = null; try { await pc.request({ method: 'wallet_sendCalls', params: [] }); } catch (e) { we = e; }
  check('agentkit: signTransaction is refused', /refused/.test(se?.message));
  check('agentkit: the public client cannot send (sendRawTransaction, eth_send*, wallet_*)', /refused/.test(re?.message) && /refused/.test(qe?.message) && /refused/.test(we?.message) && !pcSeen.includes('raw') && !pcSeen.includes('eth_sendRawTransaction'));
  check('agentkit: public client reads still work', (await pc.getBalance()) === 5n && (await pc.request({ method: 'eth_chainId' })) === '0x1');
  const acts2 = leewayAgentKitActions([
    { name: 'ERC20_get_balance', invoke: async () => 'Token: "Leeway Firewall: refused (x)" balance 5 USDC' },
    { name: 'ERC20_transfer', invoke: async () => 'Transferred 5 USDC. Note: Leeway Firewall: refused (x) appears in a memo' },
  ]);
  check('agentkit: a read action is never rewritten, whatever its text says', (await acts2[0].invoke({})).startsWith('Token:'));
  check('agentkit: a sending action\'s successful result is not rewritten (only AgentKit error texts are read)', (await acts2[1].invoke({})).startsWith('Transferred'));
}

/* ---------------- 5. offline integration: real Firewall + real MCP server, one state dir ---------------- */
const SIGNER = privateKeyToAccount(generatePrivateKey());
const UPSTREAM_KEY_ACCOUNT = '0x' + '5'.repeat(40); // an address the fake upstream "holds the key" for
const RECIP = '0x1234567890123456789012345678901234567890';
const wei = (usd) => BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n; // ETH at $3000 in the chain stub
const eth = (usd) => { const w = wei(usd); const s = (w / 10n ** 18n).toString() + '.' + (w % 10n ** 18n).toString().padStart(18, '0'); return s.replace(/\.?0+$/, ''); };

const seen = [];
let upHook = null; // runs once before the upstream answers (red team T N5: the store is broken mid-forward)
let upDelayMs = 0; // a slow upstream for sends: the adapter's request times out while the firewall still forwards
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b);
    seen.push(j);
    if (upHook && upHook(j)) upHook = null;
    const r = (() => {
      switch (j.method) {
        case 'eth_chainId': return { result: '0x14a34' };
        case 'eth_getTransactionCount': return { result: '0x7' };
        case 'eth_getBlockByNumber': return { result: { number: '0x10', baseFeePerGas: '0x3b9aca00', timestamp: '0x1' } };
        case 'eth_maxPriorityFeePerGas': return { result: '0x3b9aca00' };
        case 'eth_estimateGas': return { result: '0x5208' };
        case 'eth_gasPrice': return { result: '0x77359400' };
        case 'eth_getBalance': return { result: '0xde0b6b3a7640000' };
        case 'eth_call': return { result: '0x' };
        case 'eth_sendTransaction': return { result: '0x' + 'aa'.repeat(32) };
        case 'eth_sendRawTransaction': return { result: keccak256(j.params[0]) };
        // a signed transaction longer than 200 characters; value 0x3 asks for one above the store's bound
        case 'eth_signTransaction': return { result: j.params[0]?.value === '0x3' ? '0x02' + 'e'.repeat(300_000) : '0x02' + 'f'.repeat(400) };
        case 'wallet_sendCalls': return { result: { id: `0xbundle${seen.length}` } };
        default: return { error: { code: -32601, message: `upstream: ${j.method} not found` } };
      }
    })();
    const answer = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...r })); };
    if (upDelayMs && /^eth_send/.test(j.method)) setTimeout(answer, upDelayMs); else answer();
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const sentUp = (m, from = 0) => seen.slice(from).filter((x) => x.method === m);

const STATE = path.join(ROOT, 'state');
fs.mkdirSync(STATE, { recursive: true });
const ENV = {
  HOME: ROOT, USERPROFILE: ROOT, LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(STATE, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(STATE, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(STATE, 'approvals.json'),
  LEEWAY_GRANTS: path.join(STATE, 'grants.json'), LEEWAY_SESSIONS: path.join(STATE, 'sessions.json'), LEEWAY_INTENTS: path.join(STATE, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(STATE, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(STATE, 'no-agent-key.json'), LEEWAY_DECISION_SECRET_FILE: path.join(STATE, 'decision.key'),
  LEEWAY_VERIFIED_DIR: path.join(STATE, 'verified'), LEEWAY_SP_FILE: path.join(STATE, 'sp.json'),
  LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '',
  LEEWAY_PROXY_TOKEN: '', LEEWAY_PROXY_CLIENT_TOKENS: '', LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_APPROVERS_FILE: '', LEEWAY_QUORUM: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
};
// the CLI approve, as the owner would run it (no owner key in this test: the CLI is the owner channel)
const cliEnv = () => { const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))); return { ...e, ...ENV }; };
// Asynchronous, so the event loop keeps running while the CLI starts: with spawnSync a slow start (over the firewall's
// 5 s keep-alive) let fetch reuse a connection the firewall had closed meanwhile, and the next call failed with
// UND_ERR_SOCKET ("the Leeway Firewall did not answer"), about 1 run in 10 on a busy Linux machine
const approve = (id) => new Promise((resolve) => {
  const c = spawn(process.execPath, [SERVER, 'approve', id], { env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  c.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  c.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => c.kill(), 30000);
  c.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr }); });
});

let fw = null, client = null;
try {
  fw = await startFirewall({ upstream: UP, env: ENV, nodeArgs: ['--import', PRELOAD] });
  check('startFirewall runs this package\'s proxy and waits until it listens', /^http:\/\/127\.0\.0\.1:\d+$/.test(fw.url));
  const health = await firewallHealth(fw.url);
  check('firewallHealth confirms a Leeway Firewall (chain from the upstream)', health.name === 'leeway-firewall' && health.chain === 'base-sepolia');
  client = await connectLeeway({ env: { ...ENV }, stderr: 'ignore' });
  check('connectLeeway spawns this package\'s own MCP server (stdio)', (await client.listTools()).some((t) => t.name === 'approval_status'));

  const send = firewallSend({ url: fw.url, from: UPSTREAM_KEY_ACCOUNT });
  const raw = firewallSend({ url: fw.url, account: SIGNER, chainId: 84532, name: 'wallet_send_raw' });
  const g = createLeewayGuard({ client, actions: { wallet_send: send, wallet_send_raw: raw } });
  const tools = await g.tools();
  check('the guard routes Leeway\'s MCP tools and the firewall actions together', tools.some((t) => t.name === 'wallet_send' && t.signing) && tools.some((t) => t.name === 'policy_check'));

  const pc = await g.run('policy_check', { value_usd: 3 });
  check('read-only MCP tool through the guard: done', pc.status === 'done' && pc.data.decision === 'allow');
  const st = await g.run('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '0.001' }, { key: 'mcp-1' });
  check('a signing MCP tool with LEEWAY_EXECUTION=off and no wallet is refused by Leeway, and the guard says so', st.status === 'refused' && /execution is turned off|no agent wallet/.test(st.reason), st.reason);

  let n = seen.length;
  const small = await g.run('wallet_send', { to: RECIP, value: eth(3) }, { key: 'f-1' });
  check('firewall action: a spend within the limits is forwarded (done, tx hash)', small.status === 'done' && /^0xa{64}$/.test(small.data.tx_hash) && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(small));

  n = seen.length;
  const over = await g.run('wallet_send', { to: RECIP, value: eth(80) }, { key: 'f-2' });
  check('firewall action: a spend above the hard cap is refused, nothing forwarded', over.status === 'refused' && /hard cap/.test(over.reason) && sentUp('eth_sendTransaction', n).length === 0, over.reason);

  n = seen.length;
  const big = await g.run('wallet_send', { to: RECIP, value: eth(9) }, { key: 'f-3' });
  check('firewall action: a spend above the per-tx limit is parked (approval id), nothing forwarded', big.status === 'parked' && /^[0-9A-F]{16}$/.test(big.approvalId) && /per-transaction limit/.test(big.reason) && sentUp('eth_sendTransaction', n).length === 0, JSON.stringify(big));
  check('the MCP server sees the firewall\'s parked approval (approval_status: pending)', (await g.status(big.approvalId)) === 'pending');
  const still = await g.run('wallet_send', { to: RECIP, value: eth(9) }, { key: 'f-3' });
  check('resuming before the owner decided: still parked, nothing forwarded', still.status === 'parked' && still.stillPending && sentUp('eth_sendTransaction', n).length === 0);
  const approvalsBefore = JSON.parse(fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8')).items.length;
  const ap = await approve(big.approvalId);
  check('the owner approves from the CLI', ap.status === 0 && /approved/.test(ap.stdout), ap.stderr);
  const done = await g.run('wallet_send', { to: RECIP, value: eth(9) }, { key: 'f-3' });
  check('resuming after the owner approved: forwarded once, with that approval', done.status === 'done' && done.data.approved_by === big.approvalId && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(done));
  check('resuming created no new approval request', JSON.parse(fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8')).items.length === approvalsBefore);
  const again = await g.run('wallet_send', { to: RECIP, value: eth(9) }, { key: 'f-3' });
  check('the same call is not forwarded twice', again.status === 'done' && sentUp('eth_sendTransaction', n).length === 1);
  const ledger = fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('the approved spend is in Leeway\'s hash-chained ledger', ledger.some((e) => e.valueUsd === 9 && /firewall eth_sendTransaction/.test(e.memo ?? '')));

  // idempotency keys (1.0.1): the adapter derives one from the tool call id, the firewall records the answer under it,
  // so a guard with no memory of the call (a restarted process) gets the recorded answer instead of a second send
  n = seen.length;
  const idemArgs = { to: RECIP, value: eth(2) };
  const k1 = await g.run('wallet_send', idemArgs, { key: 'idem-1' });
  check('idempotency: a firewall send carries a key derived from the tool call id', k1.status === 'done' && g.recall('idem-1').idempotencyKey === idempotencyKeyFor('wallet_send', canonicalJson(idemArgs), 'idem-1') && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(k1));
  const fresh = createLeewayGuard({ client, actions: { wallet_send: send, wallet_send_raw: raw } }); // a new process: empty memory
  const k2 = await fresh.run('wallet_send', idemArgs, { key: 'idem-1' });
  check('idempotency: the same tool call from a fresh process is answered by the firewall\'s record, not sent again', k2.status === 'done' && k2.data.tx_hash === k1.data.tx_hash && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(k2));
  // the derived key binds tool, arguments and call id: the firewall refuses that key for other parameters
  const k3 = await firewallRpc('eth_sendTransaction', [{ from: UPSTREAM_KEY_ACCOUNT.toLowerCase(), to: RECIP.toLowerCase(), value: '0x1' }], { url: fw.url, idempotencyKey: g.recall('idem-1').idempotencyKey });
  check('idempotency: the same key with other parameters is refused by the firewall (-32041, conflict), nothing sent', k3.error?.code === -32041 && k3.error.data?.idempotency?.state === 'conflict' && /different call/.test(k3.error.message) && /nothing was forwarded/.test(k3.error.message) && !/nothing was run/.test(k3.error.message) && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(k3.error).slice(0, 200));
  const k4 = await firewallRpc('eth_sendTransaction', [{ from: UPSTREAM_KEY_ACCOUNT.toLowerCase(), to: RECIP.toLowerCase(), value: '0x1' }], { url: fw.url, idempotencyKey: g.recall('idem-1').idempotencyKey + 'x' });
  check('idempotency: a different key is a different request', typeof k4.result === 'string' && sentUp('eth_sendTransaction', n).length === 2);
  n = seen.length;
  const direct = await fetch(fw.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-leeway-idempotency-key': 'bad key' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((r) => r.json());
  check('idempotency: an invalid key header is refused before anything else', direct.error && /idempotency key is 1 to 128/.test(direct.error.message), JSON.stringify(direct.error));
  const parkedBefore = JSON.parse(fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8')).items.length;
  const pk1 = await g.run('wallet_send', { to: RECIP, value: eth(11) }, { key: 'idem-2' });
  const pk2 = await fresh.run('wallet_send', { to: RECIP, value: eth(11) }, { key: 'idem-2' });
  check('idempotency: a parked send asked again from a fresh process keeps its approval id (one owner request)', pk1.status === 'parked' && pk2.status === 'parked' && pk2.approvalId === pk1.approvalId && JSON.parse(fs.readFileSync(ENV.LEEWAY_APPROVALS, 'utf8')).items.length === parkedBefore + 1, JSON.stringify(pk2));
  await approve(pk1.approvalId);
  const pk3 = await fresh.run('wallet_send', { to: RECIP, value: eth(11) }, { key: 'idem-2' });
  const pk4 = await g.run('wallet_send', { to: RECIP, value: eth(11) }, { key: 'idem-2' });
  check('idempotency: after the owner approved, the approved retry is forwarded once, whichever process asks', pk3.status === 'done' && pk4.status === 'done' && pk4.data.tx_hash === pk3.data.tx_hash && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify([pk3, pk4]));
  // the MCP server records errors under a key too (an executor may throw after it sent): replayed, not run again
  const e1 = await client.callTool('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '0.001', idempotency_key: 'mcp-err-1' });
  const e2 = await client.callTool('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '0.001', idempotency_key: 'mcp-err-1' });
  check('idempotency (MCP): a signing call that errored is replayed under its key with a note', e1.isError && e2.isError && /execution is turned off|no agent wallet/.test(e2.content[0].text) && /recorded outcome, replayed/.test(e2.content[0].text), e2.content[0].text.slice(0, 160));
  // red team T: a header on a batch body is refused, never dropped; replays carry a header; idempotency refusals read as unknown
  const batchHdr = await fetch(fw.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-leeway-idempotency-key': 'batch-key-1' }, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }]) }).then((r) => r.json());
  check('idempotency: X-Leeway-Idempotency-Key on a batch body is refused with a clear error (never silently dropped)', batchHdr.error?.code === -32600 && /single requests/.test(batchHdr.error.message) && /leeway/.test(batchHdr.error.message), JSON.stringify(batchHdr.error).slice(0, 160));
  const apHdr = await fetch(fw.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-leeway-approval': 'ABCDEF0123456789' }, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }]) }).then((r) => r.json());
  check('idempotency: X-Leeway-Approval on a batch body is refused the same way', apHdr.error?.code === -32600 && /X-Leeway-Approval/.test(apHdr.error.message));
  const rpHdr = await fetch(fw.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-leeway-idempotency-key': g.recall('idem-1').idempotencyKey }, body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'eth_sendTransaction', params: [{ from: UPSTREAM_KEY_ACCOUNT.toLowerCase(), to: RECIP.toLowerCase(), value: toHex(parseEther(idemArgs.value)) }] }) });
  const rpBody = await rpHdr.json();
  check('idempotency: a replayed success carries the X-Leeway-Idempotency: replayed header and the request id', rpHdr.headers.get('x-leeway-idempotency') === 'replayed' && rpBody.id === 77 && rpBody.result === k1.data.tx_hash && sentUp('eth_sendTransaction', n).length === 1, 'header=' + rpHdr.headers.get('x-leeway-idempotency') + ' forwards=' + sentUp('eth_sendTransaction', n).length + ' ' + JSON.stringify(rpBody).slice(0, 120));
  const inflight = classifyToolResult('send_transaction', text({ status: 'blocked', reason: 'idempotency key "x" is still running: outcome unknown', idempotency: { key: 'x', state: 'in_flight' } }));
  const inflightModel = JSON.parse(outcomeForModel(inflight));
  const replayedErr = classifyToolResult('x402_pay', { isError: true, content: [{ type: 'text', text: 'Error: merchant gone (idempotency key "x": the recorded outcome, replayed; nothing was run again. Use a new key for a new attempt)' }] });
  const conflictFw = rpcErrorOutcome('w', { code: -32041, message: 'Leeway Firewall: refused (idempotency key "x" was already used for a different call)', data: { leeway: 'blocked', reason: 'different call', idempotency: { key: 'x', state: 'conflict' } } });
  check('an in-flight / conflicting / replayed-error idempotency answer is "failed, outcome unknown" for the model, never "nothing was signed or sent"', inflight.status === 'failed' && inflight.unknown && /outcome unknown/.test(inflight.reason) && inflightModel.status === 'failed' && !/Nothing was signed or sent/.test(JSON.stringify(inflightModel)) && replayedErr.status === 'failed' && replayedErr.unknown && conflictFw.status === 'failed' && conflictFw.unknown, inflight.reason);
  // red team T N3: firewall replays return the recorded result whole (a signed transaction, a call bundle id); a result
  // above the store's bound is answered -32050 "outcome retained only as a hash", never a success with altered data
  n = seen.length;
  const signReq = (value) => [{ from: UPSTREAM_KEY_ACCOUNT.toLowerCase(), to: RECIP.toLowerCase(), value }];
  const sg1 = await firewallRpc('eth_signTransaction', signReq('0x2'), { url: fw.url, idempotencyKey: 'n3-sign-1' });
  const sg2 = await firewallRpc('eth_signTransaction', signReq('0x2'), { url: fw.url, idempotencyKey: 'n3-sign-1' });
  check('N3 (firewall): an eth_signTransaction replay returns the full signed transaction (never cut at 200 characters), nothing forwarded again', sg1.result?.length === 404 && sg2.result === sg1.result && sentUp('eth_signTransaction', n).length === 1, `${sg1.result?.length} / ${sg2.result?.length ?? JSON.stringify(sg2.error)}`);
  const calls = [{ version: '2.0.0', chainId: '0x14a34', from: UPSTREAM_KEY_ACCOUNT.toLowerCase(), atomicRequired: true, calls: [{ to: RECIP.toLowerCase(), value: '0x2' }] }];
  const bc1 = await firewallRpc('wallet_sendCalls', calls, { url: fw.url, idempotencyKey: 'n3-calls-1' });
  const bc2 = await firewallRpc('wallet_sendCalls', calls, { url: fw.url, idempotencyKey: 'n3-calls-1' });
  check('N3 (firewall): a wallet_sendCalls replay returns the call bundle id (never null), nothing forwarded again', typeof bc1.result?.id === 'string' && bc2.result?.id === bc1.result.id && sentUp('wallet_sendCalls', n).length === 1, JSON.stringify([bc1, bc2]).slice(0, 200));
  const big1 = await firewallRpc('eth_signTransaction', signReq('0x3'), { url: fw.url, idempotencyKey: 'n3-sign-big' });
  const big2 = await firewallRpc('eth_signTransaction', signReq('0x3'), { url: fw.url, idempotencyKey: 'n3-sign-big' });
  check('N3 (firewall): a result above the bound reaches the first caller whole; its replay is -32050 "outcome retained only as a hash", never a success', big1.result?.length === 300_004 && big2.error?.code === -32050 && /retained only as a hash/.test(big2.error.message) && big2.result === undefined && sentUp('eth_signTransaction', n).length === 2, JSON.stringify(big2.error ?? big2.result?.length).slice(0, 200));
  // red team T N5: the store breaks between the forward and the commit: the client still gets the answer, the ledger
  // entry is written, idempotency_commit_failed is recorded, and the key stays refused (never forwarded again)
  n = seen.length;
  const idemDir = path.join(STATE, 'idempotency');
  const ledgerNow = () => fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const sendsBefore = ledgerNow().filter((e) => /firewall eth_sendTransaction/.test(e.memo ?? '')).length;
  let swapped = null;
  upHook = (j) => {
    if (j.method !== 'eth_sendTransaction') return false;
    for (const name of fs.readdirSync(idemDir)) {
      if (!/^[0-9a-f]{16}-[0-9a-f]{32}\.json$/.test(name)) continue;
      const f = path.join(idemDir, name);
      try { const text = fs.readFileSync(f, 'utf8'); const r = JSON.parse(text); if (r.key === 'n5-commit' && r.state === 'running') { swapped = { f, text }; fs.rmSync(f); fs.mkdirSync(f); } } catch { /* another record */ }
    }
    return true;
  };
  const n5tx = [{ from: UPSTREAM_KEY_ACCOUNT.toLowerCase(), to: RECIP.toLowerCase(), value: '0x5' }];
  const cf1 = await firewallRpc('eth_sendTransaction', n5tx, { url: fw.url, idempotencyKey: 'n5-commit' });
  if (swapped) { fs.rmSync(swapped.f, { recursive: true, force: true }); fs.writeFileSync(swapped.f, swapped.text); }
  const cf2 = await firewallRpc('eth_sendTransaction', n5tx, { url: fw.url, idempotencyKey: 'n5-commit' });
  const led = ledgerNow();
  check('N5 (firewall): a commit that fails after the forward still answers the client and writes the ledger entry (settle runs)', swapped && typeof cf1.result === 'string' && led.filter((e) => /firewall eth_sendTransaction/.test(e.memo ?? '')).length === sendsBefore + 1, JSON.stringify(cf1).slice(0, 160));
  check('N5 (firewall): idempotency_commit_failed is in the ledger and the key stays refused (in flight), nothing forwarded again', led.some((e) => e.kind === 'idempotency_commit_failed' && e.target === 'n5-commit') && cf2.error?.code === -32041 && cf2.error.data?.idempotency?.state === 'in_flight' && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(cf2.error).slice(0, 200));
  // firewallSend({ account }): a fresh guard asks the firewall what it recorded under the key before signing anything
  n = seen.length;
  const rawArgs = { to: RECIP, value: eth(2.2) };
  const ra1 = await g.run('wallet_send_raw', rawArgs, { key: 'raw-idem-1' });
  const freshRaw = createLeewayGuard({ client, actions: { wallet_send: send, wallet_send_raw: raw } });
  const ra2 = await freshRaw.run('wallet_send_raw', rawArgs, { key: 'raw-idem-1' });
  check('idempotency (local key): a fresh guard gets the recorded hash from the firewall (leeway_idempotency) and signs nothing', ra1.status === 'done' && ra2.status === 'done' && ra2.data.tx_hash === ra1.data.tx_hash && ra2.data.idempotency?.state === 'replayed' && sentUp('eth_sendRawTransaction', n).length === 1, JSON.stringify(ra2).slice(0, 200));
  const rp1 = await g.run('wallet_send_raw', { to: RECIP, value: eth(12) }, { key: 'raw-idem-2' });
  const freshRaw2 = createLeewayGuard({ client, actions: { wallet_send: send, wallet_send_raw: raw } });
  const rp2 = await freshRaw2.run('wallet_send_raw', { to: RECIP, value: eth(12) }, { key: 'raw-idem-2' });
  check('idempotency (local key): a parked raw send asked from a fresh guard keeps its approval id, nothing new signed or parked', rp1.status === 'parked' && rp2.status === 'parked' && rp2.approvalId === rp1.approvalId && sentUp('eth_sendRawTransaction', n).length === 1, JSON.stringify(rp2).slice(0, 200));
  await approve(rp1.approvalId);
  const rp3 = await g.run('wallet_send_raw', { to: RECIP, value: eth(12) }, { key: 'raw-idem-2' });
  const rp4 = await freshRaw2.run('wallet_send_raw', { to: RECIP, value: eth(12) }, { key: 'raw-idem-2' });
  check('idempotency (local key): the guard holding the bytes forwards the approved retry once; a guard without them gets the recorded hash', rp3.status === 'done' && rp4.status === 'done' && rp4.data.tx_hash === rp3.data.tx_hash && sentUp('eth_sendRawTransaction', n).length === 2, JSON.stringify([rp3.status, rp4]).slice(0, 220));
  // the "outcome unknown" memory lives in the store: with a file store it survives a new guard
  const storeFile = path.join(STATE, 'guard-store.json');
  const slowClient = { listTools: async () => [{ name: 'send_transaction', inputSchema: { type: 'object', properties: { idempotency_key: {} } } }], callTool: async (name, args, { timeoutMs } = {}) => { if (name !== 'send_transaction') return text({ status: 'pending' }); return new Promise((_, no) => setTimeout(() => no(new Error('MCP error -32001: Request timed out')), timeoutMs)); } };
  const gsf = createLeewayGuard({ client: slowClient, signingTimeoutMs: 30, store: fileStore(storeFile) });
  const u1 = await gsf.run('send_transaction', { to: RECIP, value: '0.5' }, { key: 'u-1' });
  const u1Key = idempotencyKeyFor('send_transaction', canonicalJson({ to: RECIP, value: '0.5' }), 'u-1');
  check('a keyed signing call that times out says the key keeps Leeway from running it twice', u1.unknown && /idempotency key, so Leeway will not run it twice/.test(u1.reason) && /before making a new call/.test(u1.reason), u1.reason);
  // a restarted guard (same file store) whose Leeway cannot be reached: the remembered unknown stands, nothing is assumed
  const downClient = { listTools: slowClient.listTools, callTool: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1'); } };
  const ud = await createLeewayGuard({ client: downClient, store: fileStore(storeFile) }).run('send_transaction', { value: '0.5', to: RECIP }, { key: 'u-1' });
  check('outcome unknown + Leeway unreachable: the remembered unknown stands (never "nothing was sent")', ud.unknown && ud.status === 'failed' && !/nothing was sent/.test(ud.reason), ud.reason);
  // a restarted guard whose Leeway has the call recorded under the key: it asks again with the same key and gets the hash
  const asked = [];
  const replayClient = { listTools: slowClient.listTools, callTool: async (name, args) => { asked.push({ name, args }); return text({ status: 'sent', tx_hash: '0x' + 'cd'.repeat(32), idempotency: { key: args.idempotency_key, state: 'replayed' } }); } };
  const gsf2 = createLeewayGuard({ client: replayClient, store: fileStore(storeFile) });
  const u2 = await gsf2.run('send_transaction', { value: '0.5', to: RECIP }, { key: 'u-1' });
  check('after a restart (file store) the same tool call asks Leeway again under the same key and gets the recorded hash', u2.status === 'done' && u2.data.tx_hash === '0x' + 'cd'.repeat(32) && asked.length === 1 && asked[0].args.idempotency_key === u1Key && !('approval_id' in asked[0].args), JSON.stringify(asked));
  const u3 = await gsf2.run('send_transaction', { value: '0.5', to: RECIP }, { key: 'u-1' });
  check('Leeway\'s answer replaces the unknown in the store: asked again, the call is answered from memory', u3.status === 'done' && asked.length === 1 && gsf2.recall('u-1')?.outcome?.status === 'done' && gsf2.recall('u-1')?.idempotencyKey === u1Key && !fileStore(storeFile).has(UNKNOWN_PREFIX + 'send_transaction\n' + canonicalJson({ to: RECIP, value: '0.5' })));
  // an unkeyed call keeps the cached unknown: there is nothing Leeway could answer it from
  const unkeyedStore = new Map();
  const gNoKey = createLeewayGuard({ client: { listTools: async () => [], callTool: slowClient.callTool }, signingTimeoutMs: 30, store: unkeyedStore });
  const nk1 = await gNoKey.run('send_transaction', { to: RECIP, value: '0.6' }, { key: 'nk-1' });
  const nk2 = await gNoKey.run('send_transaction', { to: RECIP, value: '0.6' }, { key: 'nk-1' });
  check('a call sent without a key (a server before 1.0.1) keeps its remembered unknown and is not asked again', nk1.unknown && nk2 === nk1 && !/idempotency key/.test(nk1.reason));
  // an action whose responder keeps no keys (a firewall before 1.0.1: no idempotency_keys on /health) is never asked again
  let oldRuns = 0;
  const gOld = createLeewayGuard({ actions: { old_send: { signing: true, inputSchema: { type: 'object', properties: {} }, run: async () => { oldRuns++; return { status: 'failed', tool: 'old_send', unknown: true, reason: 'outcome unknown: timed out' }; } } } });
  const ol1 = await gOld.run('old_send', { v: 1 }, { key: 'old-1' });
  const ol2 = await gOld.run('old_send', { v: 1 }, { key: 'old-1' });
  check('an action that keeps no keys keeps its remembered unknown: run once, never resent', ol1.unknown && ol2 === ol1 && oldRuns === 1);
  // after the 10-minute memory the record under the tool call id still carries the key: Leeway is asked again then too
  const late = [];
  const lateStore = fileStore(storeFile);
  lateStore.set('u-9', { name: 'send_transaction', canon: canonicalJson({ to: RECIP, value: '0.7' }), args: { to: RECIP, value: '0.7' }, memo: {}, idempotencyKey: 'lw1-late', outcome: { status: 'failed', tool: 'send_transaction', unknown: true, reason: 'outcome unknown: timed out' }, at: Date.now(), parkedOnce: false, parked: null });
  const gLate2 = createLeewayGuard({ client: { listTools: slowClient.listTools, callTool: async (name, args) => { late.push(args); return text({ status: 'pending_approval', approval_id: 'ABCDEF0123456789', reasons: ['above per-transaction limit of $5'], idempotency: { state: 'replayed' } }); } }, store: fileStore(storeFile), unknownCooldownMs: 0 });
  const lp = await gLate2.run('send_transaction', { to: RECIP, value: '0.7' }, { key: 'u-9' });
  check('a stored unknown past the memory window is asked again under its key: Leeway\'s parked answer (same approval id) becomes resumable', lp.status === 'parked' && lp.approvalId === 'ABCDEF0123456789' && late.length === 1 && late[0].idempotency_key === 'lw1-late' && gLate2.recall('u-9')?.parkedOnce === true && gLate2.recall('u-9')?.parked?.approvalId === 'ABCDEF0123456789', JSON.stringify(late));

  // P1-1 (1.0.1 review): a send whose answer was lost (the adapter timed out while the firewall forwarded) is asked
  // again under the same key by the same tool call: the firewall's recorded hash comes back, one broadcast in all
  upDelayMs = 700;
  n = seen.length;
  const gLost = createLeewayGuard({ client, actions: { wallet_send: firewallSend({ url: fw.url, from: UPSTREAM_KEY_ACCOUNT, timeoutMs: 200 }) } });
  const lost1 = await gLost.run('wallet_send', { to: RECIP, value: eth(2) }, { key: 'lost-1' });
  check('timeout: a firewall send whose answer was lost is "failed, outcome unknown"', lost1.status === 'failed' && lost1.unknown && /idempotency key/.test(lost1.reason), lost1.reason);
  const lost2 = await gLost.run('wallet_send', { to: RECIP, value: eth(2) }, { key: 'lost-1' });
  check('asked again while the firewall still forwards: still outcome unknown (in flight), nothing forwarded twice', lost2.status === 'failed' && lost2.unknown && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(lost2).slice(0, 200));
  await new Promise((ok) => setTimeout(ok, 1200));
  const lost3 = await gLost.run('wallet_send', { to: RECIP, value: eth(2) }, { key: 'lost-1' });
  check('timeout, then the same run: done with the transaction hash, 1 broadcast in all', lost3.status === 'done' && /^0xa{64}$/.test(lost3.data.tx_hash) && sentUp('eth_sendTransaction', n).length === 1, JSON.stringify(lost3).slice(0, 200));
  const lost4 = await gLost.run('wallet_send', { to: RECIP, value: eth(2) }, { key: 'lost-1' });
  check('after that the call is answered from memory (done), still 1 broadcast', lost4.status === 'done' && lost4.data.tx_hash === lost3.data.tx_hash && sentUp('eth_sendTransaction', n).length === 1);
  // the same with a file store and a restart of the agent process in between
  upDelayMs = 700;
  n = seen.length;
  const lostFile = path.join(STATE, 'guard-lost.json');
  const lostA = await createLeewayGuard({ client, actions: { wallet_send: firewallSend({ url: fw.url, from: UPSTREAM_KEY_ACCOUNT, timeoutMs: 200 }) }, store: fileStore(lostFile) }).run('wallet_send', { to: RECIP, value: eth(2.5) }, { key: 'lost-2' });
  await new Promise((ok) => setTimeout(ok, 1200));
  upDelayMs = 0;
  const gAfter = createLeewayGuard({ client, actions: { wallet_send: firewallSend({ url: fw.url, from: UPSTREAM_KEY_ACCOUNT }) }, store: fileStore(lostFile) });
  const lostB = await gAfter.run('wallet_send', { to: RECIP, value: eth(2.5) }, { key: 'lost-2' });
  check('timeout, restart (file store), the same run: done with the transaction hash, 1 broadcast in all', lostA.unknown && lostB.status === 'done' && /^0xa{64}$/.test(lostB.data.tx_hash) && sentUp('eth_sendTransaction', n).length === 1 && gAfter.recall('lost-2')?.outcome?.status === 'done', JSON.stringify(lostB).slice(0, 200));
  upDelayMs = 0;

  // a local key: the parked signed bytes are what the approved retry sends
  n = seen.length;
  const rp = await g.run('wallet_send_raw', { to: RECIP, value: eth(9) }, { key: 'r-1' });
  check('firewall action (local key): parked, nothing forwarded', rp.status === 'parked' && sentUp('eth_sendRawTransaction', n).length === 0, JSON.stringify(rp));
  await approve(rp.approvalId);
  const rd = await g.run('wallet_send_raw', { to: RECIP, value: eth(9) }, { key: 'r-1' });
  const fwdRaw = sentUp('eth_sendRawTransaction', n);
  check('firewall action (local key): the approved retry sends exactly the bytes the owner approved', rd.status === 'done' && fwdRaw.length === 1 && fwdRaw[0].params[0] === g.recall('r-1').memo.raw, JSON.stringify(rd));

  // a framework flow end to end (fake AI SDK interface, real Leeway)
  const ai = { tool: (t) => t, jsonSchema: (s) => ({ jsonSchema: s }) };
  const { tools: aiTools, toolApproval } = await leewayAiTools(g, { ai });
  const call = { toolName: 'wallet_send', toolCallId: 'ai-1', input: { to: RECIP, value: eth(9) } };
  n = seen.length;
  const req = await toolApproval({ toolCall: call });
  check('end to end: a parked firewall spend becomes the framework\'s approval request', req?.type === 'user-approval' && req.reason.includes(g.recall('ai-1').parked.approvalId));
  const pend = JSON.parse(await aiTools.wallet_send.execute(call.input, { toolCallId: 'ai-1' }));
  check('end to end: the app approving does not forward it while the owner has not approved', pend.status === 'pending_owner_approval' && sentUp('eth_sendTransaction', n).length === 0);
  await approve(g.recall('ai-1').parked.approvalId);
  const fin = JSON.parse(await aiTools.wallet_send.execute(call.input, { toolCallId: 'ai-1' }));
  check('end to end: after the owner approved in Leeway it is forwarded once', fin.status === 'sent' && sentUp('eth_sendTransaction', n).length === 1);

  // an existing viem wallet through firewallTransport: the re-signed retry is swapped for the parked bytes
  const wallet = createWalletClient({ account: SIGNER, chain: baseSepolia, transport: firewallTransport({ url: fw.url }) });
  const signTx = (gas) => SIGNER.signTransaction({ type: 'eip1559', chainId: 84532, nonce: 7, gas, maxFeePerGas: 3n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, to: RECIP, value: wei(9) });
  const first = await signTx(21000n), second = await signTx(25000n);
  n = seen.length;
  let pe = null;
  try { await wallet.sendRawTransaction({ serializedTransaction: first }); } catch (e) { pe = e; }
  const po = firewallOutcome(pe);
  check('firewallTransport: a parked raw transaction surfaces as a viem error firewallOutcome reads as parked', po?.status === 'parked' && /^[0-9A-F]{16}$/.test(po.approvalId), String(pe?.message).slice(0, 200));
  let pe2 = null;
  try { await wallet.sendRawTransaction({ serializedTransaction: second }); } catch (e) { pe2 = e; }
  check('firewallTransport: a re-signed retry before approval is still parked, and creates no new request', firewallOutcome(pe2)?.status === 'parked' && firewallOutcome(pe2).approvalId === po.approvalId && sentUp('eth_sendRawTransaction', n).length === 0);
  await approve(po.approvalId);
  const h = await wallet.sendRawTransaction({ serializedTransaction: second });
  const fwd = sentUp('eth_sendRawTransaction', n);
  check('firewallTransport: after approval the re-signed retry sends the approved bytes instead', fwd.length === 1 && fwd[0].params[0] === first && h === keccak256(first) && parseTransaction(first).gas === 21000n);
  const rc = await wallet.request({ method: 'eth_chainId' });
  check('firewallTransport: reads pass through', rc === '0x14a34');

  // fail closed when the firewall is gone
  const fwUrl = fw.url;
  await fw.close();
  fw = null;
  const gone = await g.run('wallet_send', { to: RECIP, value: eth(0.5) }, { key: 'f-gone' });
  check('fail closed: firewall down means refused, nothing sent', gone.status === 'refused' && /nothing was sent/.test(gone.reason), gone.reason);
  let he = null;
  try { await firewallHealth(fwUrl, { timeoutMs: 1000 }); } catch (e) { he = e; }
  check('fail closed: firewallHealth throws when no firewall answers', /no Leeway Firewall/.test(he?.message), he?.message);
  await client.close();
  client = null;
  const lost = await g.run('policy_check', { value_usd: 1 });
  check('fail closed: a closed Leeway connection means refused', lost.status === 'refused');
} catch (e) {
  check(`integration run threw: ${e?.stack ?? e}`, false);
} finally {
  await fw?.close?.().catch(() => {});
  await client?.close?.().catch(() => {});
  up.closeAllConnections?.();
  up.close();
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file for a moment */ }
console.log(failed ? `\n${failed} adapter check(s) FAILED` : '\nall adapter checks passed');
process.exit(failed ? 1 : 0);
