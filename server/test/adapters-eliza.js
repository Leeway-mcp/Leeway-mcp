// The ElizaOS adapter (leeway-mcp/adapters/eliza, preview), offline. ElizaOS is replaced by a fake of the interfaces the
// plugin uses, matching @elizaos/core 2.0.5: an action's handler(runtime, message, state, options, callback) with the
// validated `options.parameters`; runtime.getCache / setCache / deleteCache / getSetting / agentId; and core's
// requireConfirmation({ runtime, message, actionName, pendingKey, prompt, callback, ttlMs }) (a cache record per room,
// user, action and pending key; the request message itself never answers it; a later plain yes confirms, a no cancels,
// anything else asks again). Leeway is keyedLeeway() (outcomes recorded by idempotency key), then the real Leeway MCP
// server with the chain stub and a key it made itself. The real @elizaos/core runs in test/adapters-frameworks.js.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLeewayGuard, connectLeeway, SERVER_ENTRY } from 'leeway-mcp/adapters';
import {
  leewayElizaPlugin, leewayElizaActions, elizaParameters, elizaActionName, elizaCallKey, elizaPendingKey, elizaParked,
  agentKeySettings, ELIZA_CONFIRM_ACTION, ELIZA_DEFAULT_TOOLS,
} from 'leeway-mcp/adapters/eliza';
import { keyedLeeway, TO } from './fixtures/eliza-kit.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ---------------- a fake ElizaOS ---------------- */
const YES = new Set(['yes', 'yeah', 'yep', 'y', 'ok', 'okay', 'sure', 'confirm', 'confirmed', 'proceed', 'approve', 'approved']);
const NO = new Set(['no', 'n', 'nope', 'nah', 'not', 'never', 'cancel', 'abort', 'stop', 'wait', "don't", 'dont']);
function classify(text) {
  const words = String(text).toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  if (words.some((w) => NO.has(w))) return 'negative';
  if (/\?/.test(text)) return 'unclear';
  return YES.has(words[0]) ? 'affirmative' : 'unclear';
}
const fakeCore = {
  async requireConfirmation({ runtime, message, actionName, pendingKey, prompt, callback, ttlMs = 300_000, metadata }) {
    const key = `confirmation:${message.roomId}:${message.entityId}:${actionName}:${pendingKey}`;
    const existing = await runtime.getCache(key);
    if (existing && Date.now() - existing.createdAt <= existing.ttlMs) {
      if (existing.requestMessageId === String(message.id)) return { status: 'pending' };
      const r = classify(message.content?.text ?? '');
      if (r !== 'unclear') { await runtime.deleteCache(key); return { status: r === 'affirmative' ? 'confirmed' : 'cancelled', metadata: existing.metadata }; }
    }
    await runtime.setCache(key, { actionName, pendingKey, prompt, createdAt: Date.now(), ttlMs, metadata, requestMessageId: String(message.id) });
    if (callback) await callback({ text: prompt, source: message.content?.source });
    return { status: 'pending' };
  },
};
function fakeRuntime(settings = {}) {
  const cache = new Map();
  return {
    agentId: 'agent-1', cache,
    getCache: async (k) => (cache.has(k) ? structuredClone(cache.get(k)) : undefined),
    setCache: async (k, v) => { cache.set(k, structuredClone(v)); return true; },
    deleteCache: async (k) => cache.delete(k),
    getSetting: (k) => settings[k] ?? null,
  };
}
let seq = 0;
const said = [], results = [];
const msg = (text, { room = 'room-1', user = 'user-1' } = {}) => ({ id: `msg-${++seq}`, entityId: user, roomId: room, content: { text, source: 'test' } });
async function act(rt, actions, message, name, params) {
  const a = actions.find((x) => x.name === name);
  const out = [];
  const r = await a.handler(rt, message, { values: {}, data: {}, text: '' }, { parameters: params }, async (c) => { out.push(c.text); said.push(c.text); return []; });
  results.push(r);
  return { r, out: out.join('\n') };
}
const SEND = 'LEEWAY_SEND_TRANSACTION';
const pay = (value) => ({ chain: 'base-sepolia', to: TO, value });

/* ---------------- shapes ---------------- */
const params = elizaParameters({ type: 'object', properties: { chain: { type: 'string', enum: ['base-sepolia'], default: 'base-sepolia' }, to: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$', description: 'Recipient' }, max_usd: { type: 'number', exclusiveMinimum: 0 }, approval_id: { type: 'string' }, idempotency_key: { type: 'string' } }, required: ['to', 'approval_id'] });
check('elizaParameters: Leeway\'s schema as ElizaOS parameters, without approval_id / idempotency_key', params.map((p) => p.name).join() === 'chain,to,max_usd' && params.find((p) => p.name === 'to').required === true && params.find((p) => p.name === 'chain').schema.default === 'base-sepolia' && params.find((p) => p.name === 'to').schema.pattern && !('exclusiveMinimum' in params.find((p) => p.name === 'max_usd').schema), JSON.stringify(params));
check('elizaActionName: send_transaction -> LEEWAY_SEND_TRANSACTION', elizaActionName('send_transaction') === SEND && elizaActionName('wallet_send') === 'LEEWAY_WALLET_SEND');
const k1 = elizaCallKey({ runtime: { agentId: 'a' }, message: { id: 'm', roomId: 'r' }, actionName: SEND });
check('elizaCallKey: the agent, the room, the message and the action (no newline); null without a message id', k1 === 'eliza:["","a","r","m","LEEWAY_SEND_TRANSACTION"]' && elizaCallKey({ runtime: {}, message: {}, actionName: SEND }) === null && !k1.includes('\n'));
check('elizaPendingKey: bound to the tool and the exact arguments (key order does not matter)', elizaPendingKey('send_transaction', { to: TO, value: '1' }) === elizaPendingKey('send_transaction', { value: '1', to: TO }) && elizaPendingKey('send_transaction', { to: TO, value: '1' }) !== elizaPendingKey('send_transaction', { to: TO, value: '1.0' }));

// red team AM info 8: each signing action's routing hint says what it is for (x402_mcp_pay is not a token transfer)
{
  const fakeTool = (name) => ({ name, signing: true, description: name, inputSchema: { type: 'object', properties: {} } });
  const acts = await leewayElizaActions({ tools: async () => ['send_transaction', 'x402_mcp_pay', 'revoke_allowance'].map(fakeTool) }, { core: null, tools: ['send_transaction', 'x402_mcp_pay', 'revoke_allowance'] });
  const hint = (n) => acts.find((a) => a.name === elizaActionName(n))?.routingHint ?? '';
  check('routingHint: x402_mcp_pay is a paid MCP tool call payment (never "send or transfer tokens"); send_transaction keeps its hint; a revoke is a revoke', /^pay for one call of a paid MCP tool/.test(hint('x402_mcp_pay')) && !/send or transfer/.test(hint('x402_mcp_pay')) && /^send or transfer tokens/.test(hint('send_transaction')) && /^revoke a token allowance/.test(hint('revoke_allowance')), JSON.stringify(acts.map((a) => a.routingHint?.slice(0, 60))));
}

/* ---------------- the plugin with ElizaOS's confirmation ---------------- */
{
  const L = keyedLeeway();
  const guard = createLeewayGuard({ client: L, signingTimeoutMs: 250 });
  const plugin = await leewayElizaPlugin(guard, { core: fakeCore });
  const A = plugin.actions;
  const rt = fakeRuntime();
  check('the plugin: Leeway\'s default tools as actions (the ones this Leeway offers), a provider and an init', A.map((a) => a.name).join() === 'LEEWAY_POLICY_CHECK,LEEWAY_SEND_TRANSACTION,LEEWAY_EXECUTE_SWAP' && plugin.providers[0].name === 'LEEWAY_PARKED_SPENDS' && typeof plugin.init === 'function' && ELIZA_DEFAULT_TOOLS.includes('x402_pay'));
  const send = A.find((a) => a.name === SEND);
  check('a spend action: similes route plugin-evm intents to it, wallet contexts, a send capability tag, no approval_id parameter', send.similes.includes('TRANSFER') && send.similes.includes('EVM_TRANSFER_TOKENS') && send.contexts.includes('wallet') && send.tags.includes('capability:send') && !send.parameters.some((p) => p.name === 'approval_id' || p.name === 'idempotency_key'));
  check('a read action has no send tag', !A.find((a) => a.name === 'LEEWAY_POLICY_CHECK').tags);

  const m1 = msg('send 0.1');
  const a1 = await act(rt, A, m1, SEND, pay('0.1'));
  check('allowed: sent, the reply names the hash, an applied receipt bound to the reply text', a1.r.success && L.executed.length === 1 && a1.out === a1.r.userFacingText && a1.r.userFacingEffectReceiptIds?.[0] === a1.r.effectReceipts?.[0]?.receiptId && a1.r.effectReceipts[0].outcome === 'applied', a1.out);
  const a1b = await act(rt, A, m1, SEND, pay('0.1'));
  check('the same message again (the planner retrying): the same call, no second spend', a1b.r.success && L.executed.length === 1);
  const a1c = await act(rt, A, m1, SEND, pay('0.3'));
  check('the same message and action, other arguments: refused as a reused call id, nothing sent', !a1c.r.success && /tool call id reused with other arguments; nothing was sent/.test(a1c.r.text) && !L.requests.some((r) => r.value === '0.3'), a1c.r.text);
  const a2 = await act(rt, A, msg('send 0.1 again'), SEND, pay('0.1'));
  check('a new message with the same arguments is a new spend, which Leeway decides afresh', a2.r.success && L.executed.length === 2);

  const p = await act(rt, A, msg('send 1'), SEND, pay('1'));
  const id = p.r.data.leeway.approval_id;
  check('parked: awaiting the user (ElizaOS confirmation), Leeway\'s approval id and reason, a preview receipt, nothing sent', p.r.success && p.r.data.awaitingUserInput && p.r.data.requiresConfirmation && /approval [0-9A-F]{16}/.test(p.out) && p.r.effectReceipts?.[0]?.outcome === 'preview' && L.executed.length === 2 && p.out === p.r.userFacingText, p.out);
  check('the confirmation record is core\'s (requireConfirmation, action LEEWAY_SPEND, keyed by the arguments and the approval id)', [...rt.cache.keys()].some((k) => k === `confirmation:room-1:user-1:${ELIZA_CONFIRM_ACTION}:${elizaPendingKey('send_transaction', pay('1'))}:${id}`));
  check('another user in the room cannot answer it', (await elizaParked(rt, msg('?', { user: 'user-2' }))).length === 0 && (await elizaParked(rt, msg('?'))).length === 1);
  const pv = await plugin.providers[0].get(rt, msg('?'), {});
  check('the provider tells the planner the parked spend, its exact parameters and approval id', pv.text.includes(id) && pv.text.includes('"value":"1"') && pv.values.leewayParkedCount === 1, pv.text);
  const y0 = await act(rt, A, msg('yes'), SEND, pay('1'));
  check('"yes" before the owner approved: still waiting, nothing sent, the user is asked again', y0.r.success && y0.r.data.leeway.still_pending && /has not approved/.test(y0.out) && L.executed.length === 2, y0.out);
  const other = await act(rt, A, msg('yes'), SEND, pay('1.5'));
  check('a "yes" routed with other parameters confirms nothing: it is a new call, which Leeway parks on its own', other.r.data.leeway.approval_id !== id && L.executed.length === 2);
  L.approve(id);
  const y1 = await act(rt, A, msg('yes'), SEND, pay('1'));
  const first = L.requests.find((r) => r.value === '1' && !r.approval_id);
  const retry = L.requests.filter((r) => r.approval_id === id);
  check('after the owner approved, "yes" sends it once, with the approval id and the first call\'s idempotency key', y1.r.success && L.executed.length === 3 && retry.length === 1 && retry[0].idempotency_key === first.idempotency_key, y1.out);
  const y2 = await act(rt, A, msg('yes'), SEND, pay('1'));
  check('a later identical request is a new spend: Leeway parks it again (the used approval never pays twice)', y2.r.data.leeway.status === 'pending_owner_approval' && y2.r.data.leeway.approval_id !== id && L.executed.length === 3);

  const pd = await act(rt, A, msg('send 2'), SEND, pay('2'));
  L.deny(pd.r.data.leeway.approval_id);
  const yd = await act(rt, A, msg('yes please'), SEND, pay('2'));
  check('the owner denied: "yes" is refused, nothing sent, a rejected receipt', !yd.r.success && /the owner denied/.test(yd.out) && yd.r.effectReceipts[0].failure.acceptance === 'rejected' && L.executed.length === 3, yd.out);
  const pn = await act(rt, A, msg('send 3'), SEND, pay('3'));
  const un = await act(rt, A, msg('hmm?'), SEND, pay('3'));
  const nn = await act(rt, A, msg('no, cancel'), SEND, pay('3'));
  check('unclear asks again; "no" drops it (the approval stays open in Leeway), nothing sent', un.r.data.awaitingUserInput && !nn.r.success && /Dropped/.test(nn.out) && L.approvals.get(pn.r.data.leeway.approval_id).status === 'pending' && L.executed.length === 3, nn.out);

  const cap = await act(rt, A, msg('send 100'), SEND, pay('100'));
  check('refused by policy: success false, the reason, nothing sent', !cap.r.success && /hard cap/.test(cap.out) && L.executed.length === 3);

  L.slow(700);
  const mU = msg('send 0.2');
  const u1 = await act(rt, A, mU, SEND, pay('0.2'));
  check('timed out: failed, outcome unknown, an "unknown" receipt (never "nothing was sent")', !u1.r.success && /outcome unknown/.test(u1.r.text) && u1.r.effectReceipts[0].failure.acceptance === 'unknown' && !/nothing was sent/.test(u1.r.text));
  await sleep(900);
  L.slow(0);
  const u2 = await act(rt, A, msg('try again'), SEND, pay('0.2'));
  const same = L.requests.filter((r) => r.value === '0.2');
  check('outcome unknown, asked again from a new message: the same idempotency key, Leeway\'s recorded outcome, one spend', u2.r.success && same.length === 2 && same[0].idempotency_key === same[1].idempotency_key && L.executed.filter((e) => e.value === '0.2').length === 1, JSON.stringify(same));

  const sw = await act(rt, A, msg('swap'), 'LEEWAY_EXECUTE_SWAP', { chain: 'base-sepolia', sell: 'USDC', buy: 'ETH', amount: '5' });
  check('partial: failed, "partial:", the sent step applied and the batch failed (rejected)', !sw.r.success && /partial:/.test(sw.r.text) && sw.r.data.leeway.partial === true && sw.r.effectReceipts.map((x) => x.outcome).join() === 'applied,failed', sw.out);

  const pc = await act(rt, A, msg('check'), 'LEEWAY_POLICY_CHECK', { value_usd: 9 });
  check('a read: done, no receipts', pc.r.success && /needs_approval/.test(pc.r.text) && !pc.r.effectReceipts);
}

/* ---------------- callId, no confirmation helper, key settings ---------------- */
{
  const L = keyedLeeway();
  const A = await leewayElizaActions(createLeewayGuard({ client: L }), { core: fakeCore, callId: ({ options }) => options.hostCallId ?? null });
  const rt = fakeRuntime();
  const run = async (message, p, hostCallId) => A.find((a) => a.name === SEND).handler(rt, message, {}, { parameters: p, hostCallId }, async () => []);
  await run(msg('a'), pay('0.1'), 'tc-9');
  const re = await run(msg('b'), pay('0.2'), 'tc-9');
  check('callId: the host\'s tool call id reused with other arguments is refused (nothing sent)', !re.success && /reused with other arguments/.test(re.text) && L.executed.length === 1, re.text);
}
{
  const L = keyedLeeway();
  const A = await leewayElizaActions(createLeewayGuard({ client: L }), { core: {} }); // a core without requireConfirmation
  const rt = fakeRuntime();
  const p = await act(rt, A, msg('send 1'), SEND, pay('1'));
  check('without requireConfirmation: an honest "awaiting the owner" reply that says how to re-check, nothing sent', p.r.success && p.r.data.awaitingUserInput && /Ask me again with the same request once the owner has approved/.test(p.out) && !/Reply "yes"/.test(p.out) && L.executed.length === 0, p.out);
  const s = await act(rt, A, msg('send 1 now'), SEND, pay('1'));
  check('... a later call with the same parameters looks again: still waiting, nothing sent', /has not approved/.test(s.out) && L.executed.length === 0);
  L.approve(p.r.data.leeway.approval_id);
  const d = await act(rt, A, msg('send 1 now?'), SEND, pay('1'));
  check('... and once the owner approved, sends it once with the approval id', d.r.success && L.executed.length === 1 && L.requests.filter((r) => r.approval_id).length === 1, d.out);
}
{
  const plugin = await leewayElizaPlugin(createLeewayGuard({ client: keyedLeeway() }), { core: fakeCore });
  const secret = '0x' + 'ab'.repeat(32);
  let e1 = null; try { await plugin.init({}, fakeRuntime({ EVM_PRIVATE_KEY: secret })); } catch (e) { e1 = e; }
  let e2 = null; try { await plugin.init({}, fakeRuntime({ LEEWAY_AGENT_KEY: secret })); } catch (e) { e2 = e; }
  let e3 = 'none'; try { await plugin.init({}, fakeRuntime({ OTHER: 'x' })); e3 = null; } catch (e) { e3 = e; }
  const lax = await leewayElizaPlugin(createLeewayGuard({ client: keyedLeeway() }), { core: fakeCore, allowAgentKeys: true });
  let e4 = 'none'; try { await lax.init({}, fakeRuntime({ EVM_PRIVATE_KEY: secret })); e4 = null; } catch (e) { e4 = e; }
  check('init refuses a runtime with a wallet key setting (EVM_PRIVATE_KEY, LEEWAY_AGENT_KEY), names it, never echoes it', /EVM_PRIVATE_KEY/.test(e1?.message) && /LEEWAY_AGENT_KEY/.test(e2?.message) && !e1.message.includes('ab'.repeat(32)) && e3 === null, e1?.message);
  check('allowAgentKeys: true starts anyway (the operator\'s explicit choice); agentKeySettings names the settings only', e4 === null && agentKeySettings(fakeRuntime({ SOLANA_PRIVATE_KEY: 'k' })).join() === 'SOLANA_PRIVATE_KEY');
}

/* ---------------- the real Leeway server: the key stays in Leeway ---------------- */
let client = null;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-eliza-'));
try {
  const STUB_LOG = path.join(ROOT, 'stub.jsonl');
  const ENV = {
    HOME: ROOT, USERPROFILE: ROOT, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: '', LEEWAY_LEDGER_LOG: '', LEEWAY_APPROVALS: '', LEEWAY_GRANTS: '', LEEWAY_SESSIONS: '', LEEWAY_INTENTS: '',
    LEEWAY_IDEMPOTENCY: '', LEEWAY_OWNER_KEY_FILE: '', LEEWAY_AGENT_KEY_FILE: '', LEEWAY_AGENT_KEY: '', LEEWAY_DECISION_SECRET_FILE: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', STUB_LOG,
  };
  const stub = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
  const cli = (...a) => spawnSync(process.execPath, ['--import', stub, SERVER_ENTRY, ...a], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER'))), ...ENV }, encoding: 'utf8', timeout: 60_000 });
  check('Leeway makes its own key (init-wallet in its HOME)', cli('init-wallet').status === 0);
  const pk = JSON.parse(fs.readFileSync(path.join(ROOT, '.leeway-mcp', 'agent-key.json'), 'utf8')).privateKey;
  client = await connectLeeway({ env: ENV, args: ['--import', stub, SERVER_ENTRY], stderr: 'ignore' });
  const store = new Map();
  const plugin = await leewayElizaPlugin(createLeewayGuard({ client, store }), { core: fakeCore });
  const rt = fakeRuntime({ NOTE: 'nothing secret' });
  await plugin.init({}, rt);
  const A = plugin.actions;
  const signed = () => (fs.existsSync(STUB_LOG) ? fs.readFileSync(STUB_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'BROADCAST_ATTEMPT_REFUSED').length : 0);
  check('real Leeway: the plugin offers what the server offers (execution on)', A.some((a) => a.name === 'LEEWAY_X402_PAY') && A.some((a) => a.name === SEND));
  const cap = await act(rt, A, msg('send 1'), SEND, pay('1'));
  check('real Leeway: 1 ETH is refused by the hard cap, nothing signed', !cap.r.success && /hard cap of \$50/.test(cap.out) && signed() === 0, cap.out);
  const ok = await act(rt, A, msg('send 0.001'), SEND, pay('0.001'));
  check('real Leeway: 0.001 ETH ($3) is let through and signed by Leeway once (the stub refuses the broadcast: failed, not done)', !ok.r.success && signed() === 1 && /after Leeway let it through/.test(ok.out), ok.out);
  const p = await act(rt, A, msg('send 0.002'), SEND, pay('0.002'));
  const id = p.r.data.leeway.approval_id;
  check('real Leeway: 0.002 ETH ($6) is parked, nothing signed', /^[0-9A-F]{16}$/.test(id ?? '') && signed() === 1, p.out);
  const y0 = await act(rt, A, msg('yes'), SEND, pay('0.002'));
  check('real Leeway: "yes" before the owner approved signs nothing', /has not approved/.test(y0.out) && signed() === 1, y0.out);
  const ap = cli('approve', id);
  check('real Leeway: the owner approves (CLI)', ap.status === 0, ap.stderr);
  await act(rt, A, msg('yes'), SEND, pay('0.002'));
  await act(rt, A, msg('yes'), SEND, pay('0.002'));
  check('real Leeway: "yes" after the owner approved signs the approved call once, and never again', signed() === 2);
  const hex = pk.toLowerCase().slice(2);
  const leak = [['callbacks', said], ['results', results], ['runtime cache', [...rt.cache]], ['guard store', [...store]], ['actions', A.map((a) => ({ ...a, handler: String(a.handler) }))], ['provider', await plugin.providers[0].get(rt, msg('?'), {})], ['agent env', process.env]]
    .filter(([, v]) => JSON.stringify(v).toLowerCase().includes(hex)).map(([k]) => k);
  check('real Leeway: the key Leeway holds appears nowhere on the agent\'s side (callbacks, results, cache, guard store, actions, provider, env)', leak.length === 0 && /^0x[0-9a-f]{64}$/i.test(pk), leak.join(', '));
} catch (e) {
  check(`real Leeway run threw: ${e?.stack ?? e}`, false);
} finally {
  await client?.close().catch(() => {});
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a child may still hold a file */ }
}

console.log(failed ? `\n${failed} ElizaOS adapter check(s) FAILED` : '\nall ElizaOS adapter checks passed');
process.exit(failed ? 1 : 0);
