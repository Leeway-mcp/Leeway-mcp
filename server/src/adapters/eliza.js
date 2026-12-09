// Leeway adapter for ElizaOS (`leeway-mcp/adapters/eliza`), PREVIEW, written against @elizaos/core 2.0.5 (its
// Action / Provider / Plugin interfaces, the planner's parameter validation and `requireConfirmation`).
//
//   import * as core from '@elizaos/core';
//   const guard = createLeewayGuard({ client: await connectLeeway(), store: fileStore('leeway-guard.json') });
//   const runtime = new core.AgentRuntime({ character, plugins: [await leewayElizaPlugin(guard, { core })], adapter });
//
// The plugin REPLACES the wallet actions of @elizaos/plugin-evm / @elizaos/plugin-wallet: those sign inside the agent
// process with a key from the character's settings (EVM_PRIVATE_KEY). Here every spend is a call to the Leeway MCP
// server (send_transaction, execute_swap, x402_pay; policy_check to ask first), and the key stays in the Leeway
// server: the character, its settings and everything the model sees hold no key. The plugin refuses to start when the
// runtime has a wallet key setting (EVM_PRIVATE_KEY, SOLANA_PRIVATE_KEY, LEEWAY_AGENT_KEY, …), unless told otherwise.
//
// Keys. ElizaOS gives an action handler no tool call id, so the call key is the user message the planner acted on
// (`message.id`) with the agent, the room and the action: the same action asked again for the same message (the
// planner retrying in one turn, a re-delivered message, a restarted agent re-processing it) is the same call, answered
// from the guard's memory or from Leeway's record under the same idempotency key, never a second spend; a second call
// of the same action for the same message with OTHER arguments is refused (nothing is sent; the user asks again in a
// new message). A new message is a new call, which Leeway decides afresh.
//
// Parked spends use ElizaOS's own confirmation for financial writes (`requireConfirmation`, the helper
// @elizaos/plugin-wallet gates its transfers with): the action replies with Leeway's approval id and reason and stashes
// a confirmation bound to the room, the user and the exact parameters. The user's own reply on a later turn decides,
// never a model parameter: when the planner calls the same action with the same parameters again, "yes" makes the
// guard ask Leeway (approval_status) and send the same call with the approval id ONLY if the owner approved it in
// Leeway; otherwise the reply says Leeway still holds it and the confirmation is asked again. "no" drops the call (the
// request stays open in Leeway until it expires). A "yes" in ElizaOS never approves a spend: only the owner does, in
// Leeway. With a core that has no `requireConfirmation` (before 2.x), the reply says the spend awaits the owner and a
// later call with the same parameters looks again.
import { createHash } from 'node:crypto';
import { frameworkModule, modelArgs, modelSchema, outcomeForModel, canonicalJson, idempotencyKeyFor } from './index.js';

/** Leeway tools the plugin offers by default (others, e.g. a firewall action, by `tools`). */
export const ELIZA_DEFAULT_TOOLS = Object.freeze(['policy_check', 'send_transaction', 'execute_swap', 'x402_pay']);
/** The `actionName` of the plugin's confirmations (core's `requireConfirmation` keys its cache record with it). */
export const ELIZA_CONFIRM_ACTION = 'LEEWAY_SPEND';
/** Runtime settings that put a wallet key in the agent: the plugin refuses to start with any of them (allowAgentKeys). */
export const ELIZA_KEY_SETTINGS = Object.freeze(['EVM_PRIVATE_KEY', 'SOLANA_PRIVATE_KEY', 'WALLET_PRIVATE_KEY', 'PRIVATE_KEY', 'LEEWAY_AGENT_KEY', 'EVM_MNEMONIC', 'WALLET_MNEMONIC', 'MNEMONIC']);
/** Default contexts of the actions (ElizaOS routes a turn to the actions of the contexts Stage 1 selected). */
export const ELIZA_CONTEXTS = Object.freeze(['wallet', 'crypto', 'payments']);

// what the planner sees for each tool, beyond Leeway's own description; similes route plugin-evm / plugin-wallet
// intents ("transfer", "swap") to the guarded action
const SIMILES = {
  send_transaction: ['TRANSFER', 'SEND_TOKENS', 'SEND_TOKEN', 'TRANSFER_TOKENS', 'TRANSFER_TOKEN', 'EVM_TRANSFER_TOKENS', 'SEND_ETH'],
  execute_swap: ['SWAP', 'SWAP_TOKENS', 'SWAP_TOKEN', 'EVM_SWAP_TOKENS', 'TOKEN_SWAP', 'TRADE_TOKENS'],
  x402_pay: ['PAY_X402', 'X402_PAYMENT', 'PAY_FOR_RESOURCE'],
  policy_check: ['CHECK_SPEND', 'SPEND_CHECK', 'CAN_I_SPEND'],
};
const SCHEMA_KEYS = ['type', 'description', 'default', 'enum', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'required', 'additionalProperties'];
const DEFAULT_TTL_MS = 15 * 60_000; // Leeway's default approval TTL (LEEWAY_APPROVAL_TTL_MIN)
const MAX_TTL_MS = 24 * 3600_000;

/** `send_transaction` → `LEEWAY_SEND_TRANSACTION`. */
export function elizaActionName(tool) {
  return `LEEWAY_${String(tool).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;
}

/** A JSON Schema property in the subset ElizaOS validates (ActionParameterSchema); Leeway checks the rest itself. */
export function elizaSchema(s) {
  if (!s || typeof s !== 'object') return { type: 'string' };
  const out = {};
  for (const k of SCHEMA_KEYS) if (s[k] !== undefined && typeof s[k] !== 'object') out[k] = s[k];
  if (Array.isArray(s.enum)) out.enum = structuredClone(s.enum);
  if (Array.isArray(s.required)) out.required = [...s.required];
  if (s.properties && typeof s.properties === 'object') out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, elizaSchema(v)]));
  if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) out.items = elizaSchema(s.items);
  for (const u of ['anyOf', 'oneOf']) if (Array.isArray(s[u])) out[u] = s[u].map(elizaSchema);
  if (Array.isArray(s.type)) { const t = s.type.filter((x) => x !== 'null'); if (t.length === 1) out.type = t[0]; else delete out.type; }
  if (!out.type && !out.anyOf && !out.oneOf) out.type = out.properties ? 'object' : 'string';
  return out;
}

/** A Leeway tool's input schema as ElizaOS action parameters (without approval_id / idempotency_key: the adapter attaches them). */
export function elizaParameters(inputSchema) {
  const s = modelSchema(inputSchema);
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  return Object.entries(s.properties ?? {}).map(([name, p]) => ({
    name,
    description: String(p?.description ?? name),
    required: required.has(name),
    schema: elizaSchema(p),
  }));
}

/**
 * The guard key of one ElizaOS action call: the user message the planner acted on, with the agent, the room and the
 * action (and `namespace`, when one guard serves several agents or tenants). null without a message id (every call
 * is then a new call). No newline: the guard's store reserves UNKNOWN_PREFIX.
 */
export function elizaCallKey({ runtime, message, actionName, namespace = null }) {
  const id = message?.id;
  if (id === undefined || id === null || id === '') return null;
  return `eliza:${JSON.stringify([namespace == null ? '' : String(namespace), String(runtime?.agentId ?? ''), String(message?.roomId ?? ''), String(id), String(actionName)])}`;
}

/** The confirmation key of a parked spend: the tool and its exact arguments (a "yes" confirms only those). */
export function elizaPendingKey(tool, args) {
  return 'lw-' + createHash('sha256').update(`${tool}\n${canonicalJson(modelArgs(args))}`).digest('hex').slice(0, 32);
}

const bookKey = (runtime, message) => `leeway:parked:${String(runtime?.agentId ?? '')}:${String(message?.roomId ?? '')}:${String(message?.entityId ?? '')}`;
const live = (e) => e && typeof e === 'object' && Number(e.until) > Date.now();
async function readBook(runtime, message) {
  try {
    const b = await runtime.getCache(bookKey(runtime, message));
    if (!b || typeof b !== 'object') return {};
    return Object.fromEntries(Object.entries(b).filter(([, e]) => live(e)));
  } catch { return {}; }
}
async function writeBook(runtime, message, book) {
  try {
    if (Object.keys(book).length) await runtime.setCache(bookKey(runtime, message), book);
    else await runtime.deleteCache?.(bookKey(runtime, message));
    return true;
  } catch (e) {
    runtime?.logger?.warn?.(`leeway: could not write the parked-spend record (${e?.message ?? e}); the spend stays parked in Leeway`);
    return false;
  }
}

/** The parked spends waiting for this user in this room: [{ tool, action, args, approvalId, reason, expiresAt }]. */
export async function elizaParked(runtime, message) {
  return Object.values(await readBook(runtime, message)).map((e) => ({ tool: e.tool, action: elizaActionName(e.tool), args: e.args, approvalId: e.approvalId, reason: e.reason, expiresAt: e.expiresAt ?? null }));
}

function parkedText(e, { confirm, still }) {
  const head = still
    ? `The owner has not approved Leeway approval ${e.approvalId} yet: Leeway still holds this ${e.tool} and nothing was signed.`
    : `Leeway parked this ${e.tool} for the owner's approval (approval ${e.approvalId}): ${e.reason}. Nothing was signed.`;
  const who = ` Only the owner can approve it, in Leeway (Telegram, a decision link or \`npx leeway-mcp approve ${e.approvalId}\`).`;
  const next = confirm
    ? ` Reply "yes" once the owner has approved and I will send it; reply "no" to drop it.`
    : ' Ask me again with the same request once the owner has approved: I will check with Leeway.';
  return head + (still ? '' : who) + next;
}
function humanText(o) {
  if (o.status === 'done') {
    const d = o.data && typeof o.data === 'object' ? o.data : null;
    const hash = d?.tx_hash ?? d?.transaction ?? d?.receipt?.transaction ?? null;
    if (hash) return `Leeway sent ${o.tool}: ${hash}${d?.approved_by ? ` (approved by the owner, approval ${d.approved_by})` : ''}${d?.idempotency?.state === 'replayed' ? ' (Leeway\'s recorded outcome: nothing was signed again)' : ''}.`;
    return typeof o.data === 'string' ? o.data : JSON.stringify(o.data ?? null);
  }
  if (o.status === 'refused') return `Leeway refused ${o.tool}: ${o.reason}. Nothing was signed or sent.`;
  if (o.partial) return `Leeway ran ${o.tool} only in part: ${o.reason}. Do not retry it: the same request is answered from Leeway's record.`;
  if (o.unknown) return `${o.tool}: ${o.reason}`;
  return `${o.tool} failed after Leeway let it through: ${o.reason}`;
}

// ElizaOS effect receipts: what the runtime may ground a completion claim on (only an applied receipt is proof)
function receipts(o, idem, approvalId) {
  const at = new Date().toISOString();
  const base = (suffix, id) => ({ receiptId: `leeway:${o.tool}:${suffix}`, operation: `leeway.${o.tool}`, resource: { kind: 'leeway.spend', id }, artifacts: [], idempotency: { key: idem ?? null, replayed: Boolean(idem) && o.data?.idempotency?.state === 'replayed' }, observedAt: at });
  if (o.status === 'done') {
    const hash = o.data?.tx_hash ?? o.data?.transaction ?? o.data?.receipt?.transaction;
    if (!hash || typeof hash !== 'string') return [];
    return [{ ...base(hash, hash), outcome: 'applied', commit: { kind: 'provider_accepted', id: hash, committedAt: at } }];
  }
  if (o.status === 'parked') return [{ ...base(`parked:${o.approvalId}`, o.approvalId), idempotency: { key: idem ?? null, replayed: false }, outcome: 'preview' }];
  const id = approvalId ?? idem ?? o.tool;
  if (o.partial) {
    const steps = Array.isArray(o.data?.steps) ? o.data.steps : [];
    const applied = steps.map((s) => s?.hash ?? s?.user_op_hash).filter((h) => typeof h === 'string').map((h) => ({ ...base(h, h), idempotency: { key: idem ?? null, replayed: false }, outcome: 'applied', commit: { kind: 'provider_accepted', id: h, committedAt: at } }));
    return [...applied, { ...base(`partial:${id}`, id), idempotency: { key: idem ?? null, replayed: false }, outcome: 'failed', failure: { code: 'LEEWAY_PARTIAL', retryable: false, acceptance: 'rejected' } }];
  }
  return [{ ...base(`${o.status}:${id}`, id), idempotency: { key: idem ?? null, replayed: false }, outcome: 'failed', failure: { code: o.status === 'refused' ? 'LEEWAY_REFUSED' : o.unknown ? 'LEEWAY_OUTCOME_UNKNOWN' : 'LEEWAY_FAILED', retryable: false, acceptance: o.status === 'refused' || (!o.unknown && !o.partial) ? 'rejected' : 'unknown' } }];
}

const jsonSafe = (v) => { try { return JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))); } catch { return null; } };

function result(actionName, o, { text, idem, approvalId, signing, awaiting = false, extra = {} }) {
  const leeway = jsonSafe({
    status: o.status === 'parked' ? 'pending_owner_approval' : o.status, tool: o.tool,
    ...(o.approvalId && { approval_id: o.approvalId }), ...(o.reason && { reason: o.reason }), ...(o.expiresAt && { expires_at: o.expiresAt }),
    ...(o.stillPending && { still_pending: true }), ...(o.unknown && { outcome_unknown: true }), ...(o.partial && { partial: true }),
    ...(o.storeWriteFailed && { store_write_failed: true }), ...(o.status !== 'parked' && o.data != null && { details: o.data }),
  });
  const success = o.status === 'done' || awaiting;
  const r = {
    success,
    text: outcomeForModel(o),
    userFacingText: text,
    verifiedUserFacing: true,
    values: { leewayStatus: leeway.status },
    data: { actionName, leeway, ...(awaiting && { requiresConfirmation: true, confirmationStatus: 'pending', awaitingUserInput: true }), ...extra },
    ...(!success && { error: o.reason ?? o.status }),
  };
  if (signing) {
    const rs = receipts(o, idem, approvalId);
    // the reply text is bound to the receipts: ElizaOS delivers an action's callback only when its text is the exact
    // userFacingText bound to the result's receipts (and grounds a completion claim only on an applied one)
    if (rs.length) { r.effectReceipts = rs; r.userFacingEffectReceiptIds = rs.map((x) => x.receiptId); }
  }
  return r;
}

/**
 * Leeway's tools as ElizaOS actions.
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {object} [o]
 * @param {object} [o.core] the `@elizaos/core` module (default: imported from your app); its requireConfirmation is used
 * @param {string[]} [o.tools] the Leeway tools to offer (default ELIZA_DEFAULT_TOOLS; any guard action by name)
 * @param {string} [o.namespace] part of every call key (several agents or tenants sharing one guard store)
 * @param {Function} [o.callId] `({ runtime, message, state, options, actionName }) => string|null`: a host that has its
 *   own tool call id passes it here; the default is elizaCallKey (the message the planner acted on)
 * @param {string[]} [o.contexts] the actions' ElizaOS contexts (default ELIZA_CONTEXTS)
 * @param {object} [o.roleGate] an ElizaOS role gate for the signing actions (e.g. { minRole: 'OWNER' })
 * @param {boolean} [o.confirm] use ElizaOS's confirmation for parked spends (default: when core has requireConfirmation)
 */
export async function leewayElizaActions(guard, { core, tools: names = ELIZA_DEFAULT_TOOLS, namespace = null, callId = null, contexts = ELIZA_CONTEXTS, roleGate = null, confirm } = {}) {
  const m = core === null ? {} : await frameworkModule(core, '@elizaos/core', 'leewayElizaActions');
  const requireConfirmation = typeof m.requireConfirmation === 'function' ? m.requireConfirmation : null;
  const useConfirm = confirm === undefined ? Boolean(requireConfirmation) : Boolean(confirm && requireConfirmation);
  const all = await guard.tools();
  const out = [];
  for (const name of names) {
    const t = all.find((x) => x.name === name);
    if (!t) continue; // not offered by this Leeway (profile, execution off) and not a guard action
    out.push(elizaAction(guard, t, { requireConfirmation: useConfirm ? requireConfirmation : null, namespace, callId, contexts, roleGate }));
  }
  return out;
}

// what each signing action is for, in the planner's routing hint (one line per Leeway signing tool)
const ROUTING_WHAT = Object.freeze({
  send_transaction: 'send or transfer tokens',
  execute_swap: 'swap tokens',
  x402_pay: 'pay an x402 (HTTP 402) URL',
  x402_mcp_pay: 'pay for one call of a paid MCP tool (x402 price the paid server asks; Leeway signs the payment, the client passes it to that tool call)',
  revoke_allowance: 'revoke a token allowance',
  revoke_onchain_permission: 'revoke the on-chain spend permission',
});

function elizaAction(guard, t, { requireConfirmation, namespace, callId, contexts, roleGate }) {
  const name = t.name;
  const actionName = elizaActionName(name);
  const signing = t.signing;
  const action = {
    name: actionName,
    description: `${t.description}${signing ? ' Leeway holds the wallet key and decides (limits, simulation, owner approval, ledger); this action only asks Leeway.' : ''}`,
    similes: [...(SIMILES[name] ?? [])],
    parameters: elizaParameters(t.inputSchema),
    contexts: [...contexts],
    ...(signing && {
      routingHint: `${ROUTING_WHAT[name] ?? 'send or transfer tokens'} from the agent wallet -> ${actionName} (Leeway decides; it may park the spend for the owner). After a Leeway "awaiting owner approval" reply, a user "yes" or "no" -> ${actionName} again with exactly the same parameters`,
      tags: ['capability:send'],
      ...(roleGate && { roleGate: structuredClone(roleGate) }),
    }),
    validate: async () => true, // Leeway decides, in the handler
    handler: async (runtime, message, state, options, callback) => {
      const opts = options && typeof options === 'object' ? options : {};
      const args = modelArgs(opts.parameters ?? {});
      const say = async (text) => { if (typeof callback === 'function') { try { await callback({ text, source: message?.content?.source }); } catch { /* delivery is the host's */ } } };
      const signal = opts.abortSignal;
      if (!signing) {
        const o = await guard.run(name, args, { signal });
        const text = humanText(o);
        return result(actionName, o, { text, signing: false });
      }
      const pend = elizaPendingKey(name, args);
      const book = await readBook(runtime, message);
      const entry = book[pend];
      // a later turn about the same parked spend (same tool, same parameters): the user's own reply decides whether
      // the guard looks again; looking again sends only what the owner approved in Leeway
      if (entry && String(message?.id ?? '') !== entry.requestMessageId) {
        if (requireConfirmation) {
          const d = await requireConfirmation({ runtime, message, actionName: ELIZA_CONFIRM_ACTION, pendingKey: `${pend}:${entry.approvalId}`, prompt: parkedText(entry, { confirm: true }), callback, ttlMs: ttl(entry) });
          if (d.status === 'pending') return parkedResult(entry, { asked: true });
          if (d.status === 'cancelled') {
            delete book[pend];
            await writeBook(runtime, message, book);
            const o = { status: 'refused', tool: name, reason: `the user dropped this ${name}; nothing was signed. Leeway approval ${entry.approvalId} stays open in Leeway until it expires` };
            const text = `Dropped: nothing was signed. Leeway approval ${entry.approvalId} stays open in Leeway until it expires; the owner can still deny it there.`;
            await say(text);
            return result(actionName, o, { text, idem: entry.idempotencyKey, approvalId: entry.approvalId, signing: true });
          }
        }
        let o = await guard.run(name, entry.args, { key: entry.key, signal });
        // a guard that lost its memory (a restart with an in-memory store) gets Leeway's replayed parked record first:
        // asked once more, it reads the owner's decision
        if (o.status === 'parked' && !o.stillPending) o = await guard.run(name, entry.args, { key: entry.key, signal });
        return finish(o, entry);
      }
      const key = callId ? normKey(callId({ runtime, message, state, options: opts, actionName })) : elizaCallKey({ runtime, message, actionName, namespace });
      const o = await guard.run(name, args, { key, signal });
      return finish(o, null, key, args);

      function ttl(e) { return Math.max(60_000, Math.min(MAX_TTL_MS, Number(e.until) - Date.now())); }
      async function parkedResult(e, { asked = false, still = false } = {}) {
        const text = parkedText(e, { confirm: Boolean(requireConfirmation), still });
        if (!asked && !requireConfirmation) await say(text);
        const o = { status: 'parked', tool: name, approvalId: e.approvalId, reason: e.reason, expiresAt: e.expiresAt, ...(still && { stillPending: true }) };
        return result(actionName, o, { text, idem: e.idempotencyKey, approvalId: e.approvalId, signing: true, awaiting: true });
      }
      async function finish(o, prev, key = prev?.key, callArgs = prev?.args) {
        const rec = key ? guard.recall(key) : null;
        const idem = rec?.idempotencyKey ?? (key ? idempotencyKeyFor(name, canonicalJson(callArgs ?? {}), key) : null);
        if (o.status === 'parked') {
          const until = Date.parse(o.expiresAt ?? '') || Date.parse(prev?.expiresAt ?? '') || Date.now() + DEFAULT_TTL_MS;
          const e = {
            tool: name, key, args: callArgs, approvalId: o.approvalId, reason: (o.stillPending ? prev?.reason : o.reason) ?? o.reason,
            expiresAt: o.expiresAt ?? prev?.expiresAt ?? null, idempotencyKey: idem, requestMessageId: String(message?.id ?? ''), at: Date.now(),
            until: Math.min(until, Date.now() + MAX_TTL_MS),
          };
          book[pend] = e;
          await writeBook(runtime, message, book);
          if (requireConfirmation) {
            // a fresh confirmation (the pending key carries the approval id, so a stale record never answers it)
            await requireConfirmation({ runtime, message, actionName: ELIZA_CONFIRM_ACTION, pendingKey: `${pend}:${e.approvalId}`, prompt: parkedText(e, { confirm: true, still: Boolean(o.stillPending) }), callback, ttlMs: ttl(e) });
            return parkedResult(e, { asked: true, still: Boolean(o.stillPending) });
          }
          return parkedResult(e, { still: Boolean(o.stillPending) });
        }
        if (prev || book[pend]) { delete book[pend]; await writeBook(runtime, message, book); }
        const text = humanText(o);
        await say(text);
        return result(actionName, o, { text, idem, approvalId: prev?.approvalId ?? null, signing: true });
      }
    },
  };
  return action;
}

function normKey(k) {
  if (k === undefined || k === null || k === '') return null;
  const s = String(k);
  return s.includes('\n') ? null : s;
}

/**
 * A provider that tells the planner which spends Leeway parked for this user in this room (tool, parameters, approval
 * id), so a "yes" or "no" reaches the same action with the same parameters. No key, no idempotency key.
 */
export function leewayParkedProvider() {
  return {
    name: 'LEEWAY_PARKED_SPENDS',
    description: 'Spends Leeway parked for the wallet owner in this conversation, and how a yes/no reply reaches them',
    dynamic: true,
    contexts: [...ELIZA_CONTEXTS],
    get: async (runtime, message) => {
      const list = await elizaParked(runtime, message);
      if (!list.length) return { text: '', values: { leewayParkedCount: 0 }, data: { parked: [] } };
      const lines = list.map((p) => `- ${p.action} ${JSON.stringify(p.args)}: parked by Leeway for the owner (approval ${p.approvalId}): ${p.reason}`);
      return {
        text: ['# Spends waiting for the wallet owner (Leeway)', ...lines, 'Only the owner approves them, in Leeway. If the user replies yes or no about one, call that action again with exactly the parameters shown; never with other parameters.'].join('\n'),
        values: { leewayParkedCount: list.length },
        data: { parked: jsonSafe(list) },
      };
    },
  };
}

/**
 * The ElizaOS plugin: Leeway's actions, the parked-spends provider, and a start-up check that the agent holds no
 * wallet key. `new AgentRuntime({ plugins: [await leewayElizaPlugin(guard, { core })] })`.
 * @param {ReturnType<import('./index.js').createLeewayGuard>} guard
 * @param {object} [o] leewayElizaActions options, plus `allowAgentKeys` (default false: refuse to start with a key setting)
 */
export async function leewayElizaPlugin(guard, { allowAgentKeys = false, ...o } = {}) {
  const actions = await leewayElizaActions(guard, o);
  return {
    name: 'leeway',
    description: 'Leeway: every spend goes to the Leeway MCP server (limits in code, owner approvals, hash-chained ledger); the wallet key stays in Leeway',
    actions,
    providers: [leewayParkedProvider()],
    init: async (_config, runtime) => {
      const held = agentKeySettings(runtime);
      if (held.length && !allowAgentKeys) {
        throw new Error(`leeway: the agent holds a wallet key setting (${held.join(', ')}): remove it (and @elizaos/plugin-evm / plugin-wallet signing) so the key stays in the Leeway server; a key in the agent can sign around Leeway. Pass allowAgentKeys: true to start anyway`);
      }
    },
  };
}

/** The wallet key settings this runtime can read (names only, never values). */
export function agentKeySettings(runtime) {
  const held = [];
  for (const k of ELIZA_KEY_SETTINGS) {
    let v = null;
    try { v = runtime?.getSetting?.(k); } catch { v = null; }
    if (typeof v === 'string' && v.trim()) held.push(k);
  }
  return held;
}

