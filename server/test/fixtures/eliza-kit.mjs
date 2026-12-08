// Test fixtures shared by test/adapters-eliza.js (npm test) and test/adapters-frameworks.js (the real @elizaos/core):
// keyedLeeway(), a fake Leeway MCP client, and elizaKit(core), one user talking to an ElizaOS runtime in one room.
import { elizaMemoryAdapter } from './eliza-memory-adapter.mjs';

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
export const TO = '0x1111111111111111111111111111111111111111';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake Leeway that keeps outcomes by idempotency key the way Leeway 1.0.1+ does (replay, conflict, in flight, the
 * parked call's approval id, the approved retry once), honours the client's timeout, and can answer slowly. */
export function keyedLeeway() {
  const requests = [], executed = [], approvals = new Map(), records = new Map();
  let delayMs = 0, statusAsks = 0;
  const canon = (a) => { const { approval_id: _a, idempotency_key: _k, ...rest } = a; return JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]])); };
  const sent = (args, by) => { const hash = '0x' + String(executed.length + 1).padStart(64, '0'); executed.push({ ...args, hash }); return { status: 'sent', tx_hash: hash, ...(by && { approved_by: by }) }; };
  function decide(name, args) {
    const key = args.idempotency_key;
    const rec = key ? records.get(key) : null;
    if (rec && rec.canon !== canon(args)) return { status: 'blocked', reason: 'idempotency key reused for a different call', idempotency: { key, state: 'conflict' } };
    if (rec?.running) return { status: 'blocked', reason: 'a call with this idempotency key is still running', idempotency: { key, state: 'in_flight' } };
    if (args.approval_id) {
      if (rec && rec.answer.status !== 'pending_approval') return { ...rec.answer, idempotency: { key, state: 'replayed' } };
      const a = approvals.get(args.approval_id);
      if (!a || a.status !== 'approved') return { status: 'blocked', reason: `approval ${args.approval_id} is ${a?.status ?? 'unknown'}` };
      if (a.used) return { status: 'blocked', reason: `approval ${args.approval_id} was already used` };
      a.used = true;
      const answer = sent(args, args.approval_id);
      if (key) records.set(key, { canon: canon(args), answer });
      return answer;
    }
    if (rec) return { ...rec.answer, idempotency: { key, state: 'replayed' } };
    let answer;
    if (name === 'execute_swap') answer = { status: 'partial', reason: 'step 2 refused', broadcast: 'partial', steps: [{ hash: '0x' + 'e1'.repeat(32) }], refused_step: 2, note: 'step 2 was refused before it was sent, but the earlier step was sent and stays on chain' };
    else if (Number(args.value) > 50) answer = { status: 'blocked', reason: 'DO_NOT_SIGN: policy denied', policy: { reasons: ['exceeds hard cap of $50'] } };
    else if (Number(args.value) >= 0.5) {
      const id = (0xC000000000000000n + BigInt(approvals.size)).toString(16).toUpperCase();
      approvals.set(id, { status: 'pending', used: false });
      answer = { status: 'pending_approval', approval_id: id, reasons: ['above per-transaction limit of $0.5'], expires_at: new Date(Date.now() + 15 * 60_000).toISOString() };
    } else answer = sent(args);
    if (key) records.set(key, { canon: canon(args), answer });
    return answer;
  }
  const schema = (props, required) => ({ type: 'object', properties: { ...props, approval_id: { type: 'string' }, idempotency_key: { type: 'string' } }, required });
  return {
    requests, executed, approvals, records,
    get statusAsks() { return statusAsks; },
    slow: (ms) => { delayMs = ms; },
    approve: (id) => { approvals.get(id).status = 'approved'; },
    deny: (id) => { approvals.get(id).status = 'denied'; },
    listTools: async () => [
      { name: 'policy_check', description: 'Check a spend against the policy', inputSchema: { type: 'object', properties: { value_usd: { type: 'number', minimum: 0 } }, required: ['value_usd'] } },
      { name: 'send_transaction', description: 'Send a transaction (policy-gated)', inputSchema: schema({ chain: { type: 'string', enum: ['base-sepolia'], default: 'base-sepolia' }, to: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' }, value: { type: 'string', pattern: '^\\d+(\\.\\d+)?$' } }, ['to']) },
      { name: 'execute_swap', description: 'Execute a swap (policy-gated)', inputSchema: schema({ chain: { type: 'string' }, sell: { type: 'string' }, buy: { type: 'string' }, amount: { type: 'string' } }, ['sell', 'buy', 'amount']) },
      { name: 'approval_status', description: 'read an approval', inputSchema: { type: 'object', properties: { approval_id: { type: 'string' } }, required: ['approval_id'] } },
    ],
    callTool: async (name, args, opts = {}) => {
      if (name === 'approval_status') { statusAsks++; const a = approvals.get(args.approval_id); return text({ id: args.approval_id, status: a?.status ?? 'expired', used: Boolean(a?.used) }); }
      if (name === 'policy_check') return text({ decision: args.value_usd > 5 ? 'needs_approval' : 'allow', reasons: [] });
      if (name !== 'send_transaction' && name !== 'execute_swap') return { isError: true, content: [{ type: 'text', text: 'Error: unknown tool' }] };
      requests.push({ ...args });
      const key = args.idempotency_key;
      const work = (async () => {
        if (!delayMs) return text(decide(name, args));
        const known = key && records.get(key);
        if (key && !known) records.set(key, { canon: canon(args), running: true });
        await sleep(delayMs);
        if (key && !known) records.delete(key);
        return text(decide(name, args));
      })();
      if (!opts.timeoutMs) return work;
      return Promise.race([work, sleep(opts.timeoutMs).then(() => { throw new Error('MCP error -32001: Request timed out'); })]);
    },
  };
}

/** The ElizaOS side of the tests: real runtimes over the memory adapter fixture, one user in one room. */
export function elizaKit(core) {
  const ids = (s) => core.stringToUuid(`leeway-eliza-${s}`);
  const AGENT = ids('agent'), USER = ids('user'), OWNER = ids('owner'), ROOM = ids('room');
  const world = { id: ids('world'), agentId: AGENT, name: 'w', metadata: { ownership: { ownerId: OWNER }, roles: { [USER]: 'USER', [OWNER]: 'OWNER' } } };
  const said = [], results = [];
  let seq = 0;
  const mkRuntime = async (plugin, character = { name: 'Payer', bio: ['pays through Leeway'] }) => {
    const adapter = elizaMemoryAdapter({ world });
    // the runtime's own lifecycle: plugins given to the constructor, initialize() registers them (and runs their init)
    const rt = new core.AgentRuntime({ agentId: AGENT, character, adapter, plugins: [plugin], logLevel: 'fatal' });
    await rt.initialize({ skipMigrations: true });
    return { rt, adapter };
  };
  const msg = (text) => ({ id: core.stringToUuid(`m-${++seq}-${Date.now()}`), entityId: USER, agentId: AGENT, roomId: ROOM, content: { text, source: 'test' }, createdAt: Date.now() });
  // one planner tool call for one user message (the same message again: the planner calling a tool again in one turn)
  const act = async (rt, message, name, params) => {
    const out = [];
    const r = await core.executePlannedToolCall(rt, { message, state: { values: {}, data: {}, text: '' }, activeContexts: ['wallet'], callback: async (c) => { out.push(c.text); said.push(c.text); return []; } }, { id: `tc-${seq}`, name, params });
    results.push(r);
    return { r, out: out.join('\n') };
  };
  const turn = (rt, text, name, params) => act(rt, msg(text), name, params);
  return { act, turn, msg, mkRuntime, said, results, AGENT, USER, ROOM, SEND: 'LEEWAY_SEND_TRANSACTION', pay: (value) => ({ chain: 'base-sepolia', to: TO, value }) };
}
