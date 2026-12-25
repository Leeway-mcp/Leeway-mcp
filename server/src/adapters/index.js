// Leeway adapters, core (`leeway-mcp/adapters`): route an agent framework's tool calls through Leeway.
//
// The adapter only routes. Every policy decision, simulation, approval and ledger entry stays in Leeway: a tool call
// goes to the Leeway MCP server (or to a Leeway Firewall action, ./firewall.js) and its answer comes back as one of
// four outcomes:
//   done     Leeway ran it (a read, or a spend the policy allowed)
//   parked   Leeway parked it for the owner's approval (approval_id). Nothing was signed
//   refused  Leeway refused it, or Leeway could not be reached or gave an answer the adapter cannot read (fail closed)
//   failed   Leeway ran it and it failed after the decision (a broadcast error, a payment the merchant refused)
//
// A parked call can be resumed: the adapter asks Leeway for the approval's status (approval_status, read-only) and,
// only when the owner approved it, sends the SAME call again with that approval_id. Leeway checks the approval
// (bound to the exact parameters, single use). The adapter never approves anything and no framework decision can:
// a framework's "approve" only lets the adapter look again.
//
// No framework is imported here. The framework bindings (./vercel-ai.js, ./openai-agents.js, ./langchain.js, ./mastra.js,
// ./adk.js, ./agentkit.js) turn a guard into that framework's tools.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The Leeway server entry point shipped in this package: a spawned server is always the same version as the adapter. */
export const SERVER_ENTRY = path.join(HERE, '..', 'index.js');

/** Leeway MCP tools that sign or move value. A framework binding maps their "parked" outcome to its approval flow. */
// x402_mcp_pay (paid MCP tools preview): signs an x402 payment, so a lost answer is never "nothing was sent" (red team AJ-6)
// x402_authorize (x402 client hook preview): signs an x402 payment the agent's own HTTP client sends, the same reason
export const SIGNING_TOOLS = Object.freeze(['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance', 'revoke_onchain_permission', 'x402_mcp_pay', 'x402_authorize']);

/** Default per-call timeout for reads. */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** Default timeout for signing calls: a spend runs a simulation, price lookups and a broadcast; x402 fetches a URL. */
export const DEFAULT_SIGNING_TIMEOUT_MS = 300_000;
/** How long an "outcome unknown" signing call answers for identical new calls instead of running again. */
export const UNKNOWN_COOLDOWN_MS = 10 * 60_000;
/** Store keys of "outcome unknown" records (a framework tool call id never contains a newline). */
export const UNKNOWN_PREFIX = 'unknown\n';

/**
 * The Leeway idempotency key of one framework tool call: the tool, its canonical arguments and the framework's tool
 * call id, hashed. Leeway (1.0.1+) records a signing call's outcome under it (at least 24 hours after it finished,
 * 7 days with a transaction hash, open while parked), so the same tool call asked again (after a timeout, or by a
 * restarted process) gets that outcome and never a second spend; a new tool call is a new spend. Fits Leeway's key
 * rule (letters, digits, "-"; 44 characters).
 */
export function idempotencyKeyFor(tool, canonicalArgs, callId) {
  return 'lw1-' + createHash('sha256').update(`${tool}\n${canonicalArgs}\n${callId}`).digest('hex').slice(0, 40);
}

/** Delays between attempts to replace the store file: on Windows a reader that opened it without FILE_SHARE_DELETE
 * (an editor, a virus scanner, a backup agent, another process) blocks the rename for a moment. */
export const STORE_RENAME_BACKOFF_MS = Object.freeze([10, 30, 60, 120, 250]);
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no Atomics.wait: retry at once */ } };

/**
 * A Map-compatible store kept in a JSON file, for `createLeewayGuard({ store })` and `firewallTransport({ store })`:
 * parked calls, "outcome unknown" records and parked signed bytes survive a restart of the agent process. Written on
 * every change (small files; one agent process per file). Values must be JSON (outcomes are).
 *
 * A write never throws: the store is written after Leeway answered, and an exception there would turn a call Leeway ran
 * into a tool error the model retries under a new call id (a second spend). The rename is retried with a short backoff
 * (STORE_RENAME_BACKOFF_MS); if the file still cannot be written, the change is kept in memory (this process still
 * knows the call), written with the next successful change or `flush()`, counted in `writeFailures` (the guard flags
 * the outcome `storeWriteFailed: true`) and logged.
 */
export function fileStore(file) {
  let items = new Map();
  let writeFailures = 0;
  let lastWriteError = null;
  try { items = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).items ?? {})); } catch { items = new Map(); }
  // 0600 and written whole (tmp + rename): the file can hold parked signed transactions (firewallTransport) that anyone
  // who reads it could broadcast around the firewall
  const save = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ items: Object.fromEntries(items) }), { mode: 0o600 });
      for (let i = 0; ; i++) {
        try { fs.renameSync(tmp, file); break; } catch (e) { if (i >= STORE_RENAME_BACKOFF_MS.length) throw e; sleepSync(STORE_RENAME_BACKOFF_MS[i]); }
      }
      lastWriteError = null;
      return true;
    } catch (e) {
      writeFailures++;
      lastWriteError = e;
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
      console.error(`leeway adapters: could not write the guard store ${file} (${e?.code ?? e?.message}); the change is kept in memory and written with the next change`);
      return false;
    }
  };
  return {
    get: (k) => items.get(k), has: (k) => items.has(k), get size() { return items.size; },
    set(k, v) { items.set(k, JSON.parse(JSON.stringify(v, (_key, x) => (typeof x === 'bigint' ? x.toString() : x)))); save(); return this; },
    delete(k) { const r = items.delete(k); if (r) save(); return r; },
    clear() { items.clear(); save(); },
    entries: () => items.entries(), keys: () => items.keys(), values: () => items.values(), forEach: (fn) => items.forEach(fn),
    [Symbol.iterator]: () => items[Symbol.iterator](),
    /** Write the file now (after a failed write); true when it was written. */
    flush: () => save(),
    /** How many writes failed since this store was opened; the last error, or null after a successful write. */
    get writeFailures() { return writeFailures; },
    get lastWriteError() { return lastWriteError; },
  };
}

/**
 * The guard's view of its store: a write that throws (a custom store) is caught and counted, never raised: it happens
 * after Leeway answered, so an exception would turn a call Leeway ran into a tool error. fileStore() counts its own.
 */
function guardStore(raw) {
  let failures = 0;
  const failed = (op, k, e) => { failures++; console.error(`leeway adapters: the guard store could not ${op} ${JSON.stringify(String(k).slice(0, 80))} (${e?.message ?? e}); the outcome is returned flagged storeWriteFailed`); };
  return {
    get: (k) => raw.get(k), has: (k) => raw.has(k),
    set(k, v) { try { raw.set(k, v); } catch (e) { failed('write', k, e); } return this; },
    delete(k) { try { return raw.delete(k); } catch (e) { failed('delete', k, e); return false; } },
    entries: () => raw.entries(), [Symbol.iterator]: () => raw[Symbol.iterator](),
    failures: () => failures + (typeof raw.writeFailures === 'number' ? raw.writeFailures : 0),
  };
}

const APPROVAL_ID = /^[0-9A-Fa-f]{16}$|^[0-9A-Fa-f]{6}$/;
// Leeway's answer when an approval id is presented before the owner decided (approvals.js unusable): still waiting
const STILL_PENDING = /\bapproval ([0-9A-Fa-f]{6}|[0-9A-Fa-f]{16}) (is pending|does not have its quorum)/;

/**
 * Connect to a Leeway MCP server.
 *
 * - `url` (or `LEEWAY_MCP_URL`): a running server over Streamable HTTP (`leeway-mcp http`), with `token`
 *   (or `LEEWAY_HTTP_TOKEN`) as the agent's bearer token. The URL is a trust decision: plain http is refused unless the
 *   host is loopback (the token would cross the network unencrypted); before the token is sent, its GET /health must
 *   answer as `leeway-mcp`; after connecting, the server must name itself `leeway-mcp` and offer `approval_status`.
 *   Anything else closes the connection and throws. These checks identify a Leeway server, they do not authenticate
 *   it: anything that answers like one gets the token. Use a URL you control (https with a certificate you trust).
 * - otherwise stdio: spawns this package's own server (`node <leeway-mcp>/src/index.js`) unless `command` / `args`
 *   say otherwise. The child gets the platform's default environment plus every `LEEWAY_*` variable of this process
 *   and `env`. Nothing else is passed, so an LLM API key never reaches Leeway.
 *
 * @returns {Promise<{callTool(name: string, args?: object, opts?: {timeoutMs?: number}): Promise<object>, listTools(): Promise<object[]>, close(): Promise<void>, mcp: Client}>}
 */
export async function connectLeeway({ url = process.env.LEEWAY_MCP_URL, token = process.env.LEEWAY_HTTP_TOKEN, command, args, env = {}, cwd, name = 'leeway-adapter', timeoutMs = DEFAULT_CALL_TIMEOUT_MS, stderr = 'inherit' } = {}) {
  const mcp = new Client({ name, version: '1.0.0' });
  let transport;
  if (url) {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`the Leeway MCP URL must be http(s), not ${u.protocol}`);
    // the agent token travels in every request: plain http only to this machine
    if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) throw new Error(`refusing plain http to ${u.host}: the agent token would cross the network unencrypted (nothing was sent). Use https, or http on loopback (127.0.0.1, ::1, localhost)`);
    const origin = `${u.protocol}//${u.host}`;
    // identity first, without the token: GET /health of `leeway-mcp http` answers { name: 'leeway-mcp' }
    let h = null;
    try { const r = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000), redirect: 'error' }); h = await r.json().catch(() => null); } catch (e) {
      throw new Error(`no Leeway MCP server at ${origin} (${e?.cause?.code ?? e?.message}): the token was not sent`);
    }
    if (h?.name !== 'leeway-mcp') throw new Error(`${origin} is not a Leeway MCP server (GET /health did not answer as leeway-mcp): the token was not sent`);
    transport = new StreamableHTTPClientTransport(u, { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } });
  } else {
    const childEnv = { ...getDefaultEnvironment() };
    for (const [k, v] of Object.entries(process.env)) if (k.startsWith('LEEWAY_') && v !== undefined) childEnv[k] = v;
    for (const [k, v] of Object.entries(env)) if (v === undefined || v === null) delete childEnv[k]; else childEnv[k] = String(v);
    transport = new StdioClientTransport({ command: command ?? process.execPath, args: args ?? [SERVER_ENTRY], env: childEnv, cwd, stderr });
  }
  await mcp.connect(transport);
  // the server must be Leeway: its own name, and the tool the adapter reads the owner's decisions from
  const info = mcp.getServerVersion?.();
  let names = [];
  try { names = (await mcp.listTools()).tools.map((t) => t.name); } catch { names = []; }
  if (info?.name !== 'leeway-mcp' || !names.includes('approval_status')) {
    await mcp.close().catch(() => {});
    throw new Error(`the MCP server is not Leeway (serverInfo.name ${JSON.stringify(info?.name ?? null)}${names.includes('approval_status') ? '' : ', no approval_status tool'})`);
  }
  return {
    mcp,
    // opts.meta: the request's params._meta (only the W3C trace context, see traceMeta), so the server's OpenTelemetry
    // spans join the agent's trace
    callTool: (toolName, toolArgs = {}, opts = {}) => mcp.callTool({ name: toolName, arguments: toolArgs, ...(opts.meta && { _meta: opts.meta }) }, undefined, { timeout: opts.timeoutMs ?? timeoutMs }),
    listTools: async () => (await mcp.listTools()).tools,
    close: () => mcp.close(),
  };
}

/**
 * The W3C trace context for params._meta of a Leeway tool call, from `traceContext` (createLeewayGuard): a function
 * returning a traceparent string or {traceparent, tracestate}, read once per call. Anything malformed is left out (the
 * server then starts a root span). Only these two keys are ever sent: nothing else of the agent's context reaches Leeway.
 */
export function traceMeta(traceContext) {
  if (typeof traceContext !== 'function') return null;
  let v;
  try { v = traceContext(); } catch { return null; }
  const tp = typeof v === 'string' ? v : v?.traceparent;
  if (typeof tp !== 'string' || !/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(tp.trim())) return null;
  const ts = typeof v === 'object' && typeof v?.tracestate === 'string' && v.tracestate.length <= 512 && /^[\x20-\x7e]+$/.test(v.tracestate) ? v.tracestate : null;
  return { traceparent: tp.trim(), ...(ts && { tracestate: ts }) };
}

/** 127.0.0.0/8, ::1 and localhost: where plain http keeps the token on this machine. */
export function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** Deterministic JSON (sorted keys): two calls with the same arguments get the same key. */
export function canonicalJson(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

const textOf = (result) => (Array.isArray(result?.content) ? result.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : '');
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const cut = (s, n = 500) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

/**
 * Turn a Leeway MCP tool result into an outcome. Anything the adapter cannot read is `refused` for a signing tool
 * (it never reports a spend it cannot see as done).
 */
export function classifyToolResult(tool, result, { signing = SIGNING_TOOLS.includes(tool) } = {}) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.content)) return refused(tool, 'Leeway gave no readable answer: nothing was assumed to have run');
  const text = textOf(result);
  // a replayed recorded executor error (idempotency key): the first attempt may have sent before it threw (an x402
  // authorization that left, then the merchant failed): never "nothing was sent"
  // also an error that names Leeway's idempotency store or a record that could not be written: the call may have run
  if (result.isError && UNKNOWN_ERROR.test(text)) return { status: 'failed', tool, unknown: true, idempotency: 'replayed', reason: `outcome unknown: ${cut(text.replace(/^Error:\s*/, ''), 400)}. Leeway may have run it; check spending_report / list_approvals / the explorer before retrying with a new tool call`, data: { idempotency: { state: 'replayed' } } };
  if (result.isError) return refused(tool, cut(text.replace(/^Error:\s*/, '')) || 'Leeway answered with an error');
  const data = parse(text);
  if (data === undefined) return signing ? refused(tool, `Leeway answered in a form the adapter cannot read: ${cut(text, 200)}`) : { status: 'done', tool, data: text };
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    // Leeway ran the call but could not record it under the key (commit_failed): a send stays done (its hash is real);
    // anything else is outcome unknown, never "nothing was sent"
    if (data.commit_failed === true && ['pending_approval', 'blocked', 'failed', 'payment_failed'].includes(data.status)) return unknownIdempotency(tool, String(data.reason ?? data.status), { ...data, idempotency: { ...(data.idempotency ?? {}), state: 'commit_failed' } });
    if (data.status === 'pending_approval' && APPROVAL_ID.test(String(data.approval_id ?? ''))) {
      return { status: 'parked', tool, approvalId: String(data.approval_id).toUpperCase(), reason: (data.reasons ?? []).join('; ') || 'needs owner approval', reasons: data.reasons ?? [], expiresAt: data.expires_at ?? null, next: data.next ?? null, data };
    }
    if (data.status === 'pending_approval') return refused(tool, 'Leeway parked the call but returned no usable approval id', data);
    if (data.status === 'blocked') {
      const reason = String(data.reason ?? 'blocked by Leeway') + ((data.policy?.reasons ?? []).length && !String(data.reason ?? '').includes(data.policy.reasons[0]) ? `: ${data.policy.reasons.join('; ')}` : '');
      // an idempotency refusal is not a policy refusal: the first call under the key may have run (in flight, a crash
      // between send and record, an unreadable store, a key the adapter derived that Leeway holds for another record)
      if (UNKNOWN_STATES.has(data.idempotency?.state)) return unknownIdempotency(tool, reason, data);
      const m = STILL_PENDING.exec(reason);
      if (m) return { status: 'parked', tool, approvalId: m[1].toUpperCase(), reason: 'the owner has not approved yet', reasons: [], expiresAt: null, next: null, stillPending: true, data };
      return refused(tool, reason, data);
    }
    if (data.status === 'failed' || data.status === 'payment_failed') return { status: 'failed', tool, reason: String(data.reason ?? data.error ?? data.status), data };
    // a sequential batch with earlier steps on chain and a later one refused: failed, and the reason says what was sent
    if (data.status === 'partial') return { status: 'failed', tool, partial: true, reason: `partial: ${String(data.note ?? data.reason ?? 'an earlier step was sent, a later one was refused')}`, data };
  }
  return { status: 'done', tool, data };
}

export function refused(tool, reason, data = null) {
  return { status: 'refused', tool, reason: String(reason), ...(data != null && { data }) };
}

/** Idempotency states under which the first call may have run: an answer the adapter never reads as "nothing was sent". */
export const UNKNOWN_STATES = new Set(['in_flight', 'unknown', 'conflict', 'store_unreadable', 'store_full', 'commit_failed']);
/** Error texts under which the call may have run: a replayed recorded error, the idempotency store, an unrecorded outcome. */
const UNKNOWN_ERROR = /recorded outcome, replayed|idempotency store|could not be recorded|outcome unknown/;
/** An idempotency refusal as the adapter reports it: failed, outcome unknown, check first. */
export function unknownIdempotency(tool, reason, data = null) {
  const state = data?.idempotency?.state ?? 'unknown';
  const what = state === 'conflict' ? 'Leeway holds another record under this call\'s idempotency key' : state === 'store_unreadable' ? 'Leeway cannot read the record of this call\'s idempotency key' : state === 'store_full' ? 'Leeway\'s idempotency store refused this call' : state === 'commit_failed' ? 'Leeway ran this call but could not record its outcome under the idempotency key' : 'the first call under this idempotency key is still running or stopped between sending and recording';
  return { status: 'failed', tool, unknown: true, idempotency: state, reason: `outcome unknown: ${what} (${cut(reason, 300)}). Leeway may have run it; check spending_report / list_approvals / the explorer before retrying with a new tool call`, ...(data != null && { data }) };
}

/** What the model sees for an outcome: short JSON that says what happened and what may happen next. */
export function outcomeForModel(o) {
  if (o.status === 'done') return typeof o.data === 'string' ? o.data : JSON.stringify(o.data ?? null);
  if (o.status === 'parked') {
    return JSON.stringify({
      status: 'pending_owner_approval', tool: o.tool, approval_id: o.approvalId, reason: o.reason, expires_at: o.expiresAt ?? undefined,
      note: 'Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit.',
    });
  }
  if (o.status === 'refused') return JSON.stringify({ status: 'refused_by_leeway', tool: o.tool, reason: o.reason, note: 'Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy.' });
  return JSON.stringify({ status: 'failed', tool: o.tool, reason: o.reason, details: o.data ?? undefined });
}

/** One line for a human: what the approver should know about a parked call. */
export function approvalPrompt(o) {
  if (o?.status !== 'parked') return '';
  return `Leeway parked ${o.tool} for the owner's approval (approval ${o.approvalId}): ${o.reason}. The owner approves in Leeway (Telegram, decision link or \`npx leeway-mcp approve ${o.approvalId}\`). Approving here does not approve the spend: it lets the agent retry once the owner has approved.`;
}

const sleep = (ms, signal) => new Promise((ok, no) => {
  if (signal?.aborted) return no(signal.reason ?? new Error('aborted'));
  const t = setTimeout(ok, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); no(signal.reason ?? new Error('aborted')); }, { once: true });
});

/**
 * A guard routes tool calls to Leeway and keeps track of parked calls.
 *
 * @param {object} o
 * @param {{callTool: Function, listTools?: Function, close?: Function}} [o.client] a Leeway MCP client (connectLeeway)
 * @param {Record<string, {description?: string, inputSchema: object, signing?: boolean, run: Function}>} [o.actions]
 *   extra actions routed the same way, e.g. firewallSend() (a spend through the Leeway Firewall). An action's
 *   run(args, { approvalId, memo }) returns an outcome; `memo` is a per-call object kept with a parked call.
 * @param {Map<string, object>} [o.store] where parked calls are kept, by key (default: in memory)
 * @param {number} [o.waitForOwnerMs] on resume, how long to wait for the owner's decision before reporting "still parked" (default 0)
 * @param {number} [o.pollMs] how often to ask Leeway while waiting (default 2000)
 * @param {string[]} [o.include] only these tools (default: every tool the server exposes, plus the actions)
 * @param {string[]} [o.exclude] never these tools
 * @param {Function} [o.traceContext] returns the agent's current W3C trace context (a traceparent string, or {traceparent,
 *   tracestate}); sent as params._meta so a server with OpenTelemetry export on (LEEWAY_OTEL_ENDPOINT) joins the agent's trace
 */
export function createLeewayGuard({ client = null, actions = {}, store: rawStore = new Map(), waitForOwnerMs = 0, pollMs = 2000, recordTtlMs = 6 * 3600_000, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS, signingTimeoutMs = DEFAULT_SIGNING_TIMEOUT_MS, unknownCooldownMs = UNKNOWN_COOLDOWN_MS, include = null, exclude = [], idempotency = true, traceContext = null } = {}) {
  if (!client && !Object.keys(actions).length) throw new Error('createLeewayGuard needs a Leeway client (connectLeeway) or at least one action');
  const store = guardStore(rawStore);
  const inflight = new Map(); // by tool call key (promises: per process by nature)
  const inflightCall = new Map(); // by (tool, canonical arguments): identical calls wait for each other
  // signing calls whose outcome is unknown live in the store too (UNKNOWN_PREFIX + tool + canonical arguments), so a
  // persistent store keeps them across a restart; a tool call id never contains a newline, so the two never collide
  let listed = null;
  let keyed = null; // MCP tools whose schema takes idempotency_key (a 1.0.x server); older servers get no key

  const signing = (name) => (actions[name] ? actions[name].signing !== false : SIGNING_TOOLS.includes(name));

  async function tools() {
    if (!listed) {
      const server = client?.listTools ? await client.listTools() : [];
      keyed = new Set(server.filter((t) => t.inputSchema?.properties && 'idempotency_key' in t.inputSchema.properties).map((t) => t.name));
      const own = Object.entries(actions).map(([name, a]) => ({ name, description: a.description ?? name, inputSchema: a.inputSchema, signing: a.signing !== false, action: true }));
      const fromServer = server.filter((t) => !actions[t.name]).map((t) => ({ name: t.name, description: t.description ?? t.name, inputSchema: t.inputSchema ?? { type: 'object', properties: {} }, signing: SIGNING_TOOLS.includes(t.name), annotations: t.annotations }));
      listed = [...fromServer, ...own].filter((t) => (!include || include.includes(t.name)) && !exclude.includes(t.name));
    }
    return listed;
  }

  // one call to Leeway; never throws. Fail closed: an exception is never "done". For a signing tool, an exception after
  // the request may have left is "failed, outcome unknown" (Leeway may have run it), never "nothing was signed".
  // `idempotencyKey` (derived from the tool call id, idempotencyKeyFor): Leeway records the outcome under it, so the
  // same call again (after a timeout, or from a restarted process) gets that outcome instead of a second spend.
  async function invoke(name, args, { approvalId = null, memo = {}, idempotencyKey = null } = {}) {
    const isSigning = signing(name);
    try {
      if (actions[name]) return await actions[name].run(args, { approvalId, memo, idempotencyKey: isSigning ? idempotencyKey : null });
      if (!client) return { ...refused(name, `no Leeway client: ${name} cannot be routed`), unreachable: true };
      if (isSigning && idempotencyKey && !keyed) await tools();
      const sent = { ...args, ...(approvalId && { approval_id: approvalId }), ...(isSigning && idempotencyKey && keyed?.has(name) && { idempotency_key: idempotencyKey }) };
      const meta = traceMeta(traceContext);
      const res = await client.callTool(name, sent, { timeoutMs: isSigning ? signingTimeoutMs : callTimeoutMs, ...(meta && { meta }) });
      return classifyToolResult(name, res);
    } catch (e) {
      const msg = cut(e?.message ?? e, 300);
      if (!isSigning || /not connected|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH/i.test(msg)) return { ...refused(name, `Leeway could not be reached (${msg}): nothing was sent`), unreachable: true };
      return unknownOutcome(name, msg, idempotencyKey && (actions[name] || keyed?.has(name)));
    }
  }

  function unknownOutcome(name, msg, keyed) {
    return { status: 'failed', tool: name, unknown: true, reason: keyed
      ? `outcome unknown: ${msg}. The call carried an idempotency key, so Leeway will not run it twice: the same tool call asked again gets Leeway's recorded outcome (the adapter asks Leeway again under the same key). Check spending_report or the explorer for the result before making a new call`
      : `outcome unknown: ${msg}. Leeway may have run it; check spending_report / list_approvals / the explorer before retrying` };
  }
  const idemKey = (name, canon, key) => (idempotency && key && signing(name) ? idempotencyKeyFor(name, canon, key) : null);
  const unknownGet = (callKey) => { const u = store.get(UNKNOWN_PREFIX + callKey); if (u && Date.now() - u.at < unknownCooldownMs) return u; if (u) store.delete(UNKNOWN_PREFIX + callKey); return null; };

  /**
   * Ask Leeway again about a remembered "outcome unknown" whose call carried an idempotency key: the same tool, the
   * same arguments, the same key (and the approval id, when it was the approved retry that went unanswered). Leeway
   * answers from its record (the transaction hash, the failure, the parked call with its approval id, or still running);
   * a call that never reached Leeway runs then, once. Returns null when the remembered unknown has to stand: an unkeyed
   * call, a server or firewall that keeps no keys (before 1.0.1), or a Leeway that cannot be reached.
   */
  async function reask(r) {
    if (!idempotency || !r?.idempotencyKey || !r.name || !signing(r.name)) return null;
    if (actions[r.name]) {
      // an action is asked again only when its responder keeps keys (firewallSend: a Leeway Firewall from 1.0.1 on)
      const keeps = typeof actions[r.name].keepsKeys === 'function' ? await Promise.resolve().then(() => actions[r.name].keepsKeys()).catch(() => false) : false;
      if (keeps !== true) return null;
    } else {
      if (!client) return null;
      if (!keyed) { try { await tools(); } catch { return null; } }
      if (!keyed?.has(r.name)) return null;
    }
    // without an approval id the first signed bytes are not resent blind: firewallSend({ account }) then asks the
    // firewall what it recorded under the key before it signs anything
    const memo = r.approvalId ? { ...(r.memo ?? {}) } : { ...(r.memo ?? {}), raw: undefined };
    const o = await invoke(r.name, r.args ?? {}, { approvalId: r.approvalId ?? null, memo, idempotencyKey: r.idempotencyKey });
    if (o?.unreachable) return null;
    return { o, memo };
  }
  /** A remembered call with Leeway's answer in place of its unknown outcome. */
  const settled = (r, o, memo) => ({ ...r, ...(memo && { memo }), outcome: o, at: Date.now(), ...(o.status === 'parked' && !o.stillPending && { parkedOnce: true, parked: r.parked ?? o }) });

  /**
   * The owner's decision on an approval, read from Leeway (approval_status, read-only):
   * 'pending' | 'approved' | 'denied' | 'expired' | 'used' | 'unknown' (could not be read: treated as not approved).
   */
  async function status(approvalId) {
    if (!client) return 'unknown';
    try {
      const o = classifyToolResult('approval_status', await client.callTool('approval_status', { approval_id: approvalId }, { timeoutMs: 30_000 }), { signing: true });
      if (o.status !== 'done' || !o.data || typeof o.data !== 'object') return 'unknown';
      if (o.data.used) return 'used';
      return ['pending', 'approved', 'denied', 'expired'].includes(o.data.status) ? o.data.status : 'unknown';
    } catch { return 'unknown'; }
  }

  /** Wait until the owner decided (or `timeoutMs` passed). Returns the last status. */
  async function waitForApproval(approvalId, { timeoutMs = waitForOwnerMs, signal } = {}) {
    const end = Date.now() + Math.max(0, timeoutMs);
    let st = await status(approvalId);
    while ((st === 'pending' || st === 'unknown') && Date.now() < end) {
      await sleep(Math.min(pollMs, Math.max(1, end - Date.now())), signal);
      st = await status(approvalId);
    }
    return st;
  }

  function purge() {
    const now = Date.now();
    for (const [k, r] of [...store]) if (now - (r?.at ?? 0) > (r?.unknown ? unknownCooldownMs : recordTtlMs)) store.delete(k);
  }

  async function resume(rec, { waitMs = waitForOwnerMs, signal, key = null } = {}) {
    const p = rec.outcome;
    const st = client ? await waitForApproval(p.approvalId, { timeoutMs: waitMs, signal }) : 'unknown';
    if (st === 'approved' || (st === 'unknown' && actions[rec.name])) {
      // approved (or, for a firewall action without a Leeway client, asked by presenting the id: the firewall refuses
      // a pending approval without creating a new request): the SAME call again, with the approval id (and the key
      // the first call carried, so Leeway runs the approved retry once)
      const o = await invoke(rec.name, rec.args, { approvalId: p.approvalId, memo: rec.memo, idempotencyKey: rec.idempotencyKey ?? idemKey(rec.name, rec.canon, key) });
      if (o.status === 'parked' && o.stillPending) return { ...p, stillPending: true };
      return o;
    }
    if (st === 'pending' || st === 'unknown') return { ...p, stillPending: true };
    if (st === 'denied') return refused(rec.name, `the owner denied approval ${p.approvalId}`);
    if (st === 'expired') return refused(rec.name, `approval ${p.approvalId} expired before it was used: the agent may ask again`);
    if (rec.idempotencyKey) {
      // used, and this call carried an idempotency key: another process (or a lost answer) ran the approved retry.
      // Leeway replays the recorded outcome under the key (never a second run); an old server still says "used"
      const o = await invoke(rec.name, rec.args, { approvalId: p.approvalId, memo: rec.memo, idempotencyKey: rec.idempotencyKey });
      if (!(o.status === 'refused' && /already used/.test(o.reason))) return o;
    }
    return refused(rec.name, `approval ${p.approvalId} was already used`);
  }

  /**
   * Route one call. With a `key` (the framework's tool call id) the outcome is remembered: the same key and the same
   * arguments return it again without a second call to Leeway, and a parked call is resumed (asked again, retried
   * with its approval id only once the owner approved). Different arguments under the same key are a new call.
   */
  async function run(name, args = {}, { key = null, waitMs, signal } = {}) {
    // a store write that failed during this call (after Leeway answered): the real outcome, flagged, never an exception
    const f0 = store.failures();
    const o = await route(name, args, { key, waitMs, signal });
    return o && typeof o === 'object' && store.failures() > f0 && !o.storeWriteFailed ? { ...o, storeWriteFailed: true } : o;
  }

  async function route(name, args = {}, { key = null, waitMs, signal } = {}) {
    args = modelArgs(args);
    const canon = canonicalJson(args);
    const callKey = `${name}\n${canon}`;
    // the "outcome unknown" memory: by tool and arguments, with what is needed to ask Leeway again under the same key
    const remember = (o, ctx = {}) => {
      if (o?.unknown) store.set(UNKNOWN_PREFIX + callKey, { unknown: true, outcome: o, at: Date.now(), name, canon, args, ...(key && { from: key }), ...ctx });
      else if (ctx.idempotencyKey && store.get(UNKNOWN_PREFIX + callKey)?.idempotencyKey === ctx.idempotencyKey) store.delete(UNKNOWN_PREFIX + callKey);
      return o;
    };
    // a recent signing call with the same arguments whose outcome is unknown: never run it again. With an idempotency
    // key Leeway is asked again under that key and its answer replaces the unknown; without one the unknown stands
    const settleUnknown = async (u) => {
      const a = await reask(u);
      if (!a) return u.outcome;
      const { o, memo } = a;
      if (o.unknown) store.set(UNKNOWN_PREFIX + callKey, { ...u, outcome: o, memo, at: Date.now() });
      else store.delete(UNKNOWN_PREFIX + callKey);
      // the tool call that first ran it, and this one, now hold Leeway's answer (and keep asking under the same key)
      for (const k of new Set([u.from, key].filter(Boolean))) {
        const r = store.get(k);
        if (r && (r.name !== name || r.canon !== canon || r.idempotencyKey !== u.idempotencyKey)) continue;
        store.set(k, settled(r ?? { name, canon, args, idempotencyKey: u.idempotencyKey, parkedOnce: false, parked: null }, o, memo));
      }
      return o;
    };
    if (!key) {
      const unk = unknownGet(callKey);
      if (unk) return settleUnknown(unk);
      return remember(await invoke(name, args));
    }
    if (inflight.has(key)) return inflight.get(key);
    // identical calls under other keys decide after the one before them (one owner request for parallel identical calls)
    const before = inflightCall.get(callKey);
    const job = (async () => {
      if (before) await before.catch(() => {});
      const unk = unknownGet(callKey);
      if (unk) return settleUnknown(unk);
      purge();
      const rec = store.get(key);
      if (rec && rec.name === name && rec.canon === canon) {
        if (rec.outcome.unknown) {
          // outcome unknown, after the 10-minute memory: Leeway is asked again under the call's key (when it had one)
          const approvalId = rec.parkedOnce ? rec.parked?.approvalId ?? null : null;
          const a = await reask({ ...rec, approvalId });
          if (!a) return rec.outcome;
          store.set(key, settled(rec, a.o, a.memo));
          return remember(a.o, { idempotencyKey: rec.idempotencyKey, approvalId, memo: a.memo });
        }
        if (rec.outcome.status !== 'parked') return rec.outcome;
        const idk = rec.idempotencyKey ?? idemKey(rec.name, rec.canon, key);
        const o = remember(await resume(rec, { waitMs, signal, key }), { idempotencyKey: idk, approvalId: rec.outcome.approvalId, memo: rec.memo });
        store.set(key, { ...rec, outcome: o, at: Date.now() });
        return o;
      }
      // the same tool call id with another tool or other arguments: a different call (another agent or thread whose
      // framework produced the same id, or a reused id). Refused, whatever the record holds: never another call's
      // outcome or content, and never a second run or a new request that would replace the record of the first call.
      if (rec) return refused(name, 'tool call id reused with other arguments; nothing was sent. Make a new tool call (a new tool call id) for this action');
      // a new tool call identical to one Leeway parked earlier (the model asks again, e.g. after the app approved while
      // the owner had not): it waits on that same approval instead of filing a second request with the owner. The
      // approval stays bound to these exact parameters and single use, in Leeway.
      if (!rec) {
        const twin = [...store.entries()].find(([k, r]) => k !== key && !r?.unknown && r.name === name && r.canon === canon && r.outcome.status === 'parked' && !r.movedTo);
        if (twin) {
          const [twinKey, t] = twin;
          store.set(twinKey, { ...t, movedTo: key });
          const o = remember(await resume(t, { waitMs, signal }), { idempotencyKey: t.idempotencyKey ?? null, approvalId: t.outcome.approvalId, memo: t.memo });
          store.set(key, { ...t, outcome: o, at: Date.now(), parkedOnce: true, movedTo: undefined });
          return o;
        }
      }
      const memo = {};
      const idempotencyKey = idemKey(name, canon, key);
      const o = remember(await invoke(name, args, { memo, idempotencyKey }), { idempotencyKey, memo });
      store.set(key, { name, canon, args, memo, idempotencyKey, outcome: o, at: Date.now(), parkedOnce: o.status === 'parked', parked: o.status === 'parked' ? o : null });
      return o;
    })();
    inflight.set(key, job);
    inflightCall.set(callKey, job);
    try { return await job; } finally { inflight.delete(key); if (inflightCall.get(callKey) === job) inflightCall.delete(callKey); }
  }

  /** The remembered call for a key, if any: { name, args, outcome, parkedOnce, parked (the first parked outcome), idempotencyKey }. */
  const recall = (key) => (key ? store.get(key) ?? null : null);

  return {
    client, actions, tools, isSigning: signing, run, status, waitForApproval, recall,
    close: async () => { await client?.close?.(); },
  };
}

/**
 * Load a framework module: the one passed in (preferred: the caller's own copy), else a dynamic import resolved from
 * the application. Framework libraries are never dependencies of leeway-mcp.
 */
export async function frameworkModule(given, specifier, what) {
  if (given) return given;
  try { return await import(specifier); } catch (e) {
    throw new Error(`${what} needs ${specifier}: install it in your app (npm i ${specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')}) or pass the module in (${e?.code ?? e?.message})`);
  }
}

/**
 * The guard key of a framework tool call id inside a namespace (a conversation, a thread, a tenant): the same tool
 * call id in another namespace is another call. Without a namespace, the id itself. No newline in a key (the guard's
 * store reserves UNKNOWN_PREFIX).
 */
export function namespacedKey(namespace, id) {
  if (id === undefined || id === null || id === '') return null;
  return namespace === undefined || namespace === null || namespace === '' ? String(id) : `ns:${JSON.stringify([String(namespace), String(id)])}`;
}

/** Whether a remembered call (guard.recall) is this call: the same tool and the same arguments. */
export function isSameCall(rec, name, args) {
  return Boolean(rec) && rec.name === name && rec.canon === canonicalJson(modelArgs(args));
}

/**
 * The arguments as the model gave them, without `approval_id`, `idempotency_key` and `leeway`: only the adapter
 * attaches an approval id (the one Leeway gave it for this exact call) and an idempotency key (derived from the
 * framework's tool call id, never chosen by the model).
 */
export function modelArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const { approval_id: _a, idempotency_key: _k, leeway: _l, ...rest } = args;
  return rest;
}

/** A tool's JSON Schema without approval_id / idempotency_key and with no extra properties: the adapter attaches both itself. */
export function modelSchema(schema) {
  const s = schema && typeof schema === 'object' ? structuredClone(schema) : { type: 'object', properties: {} };
  for (const k of ['approval_id', 'idempotency_key']) {
    if (s.properties && k in s.properties) {
      delete s.properties[k];
      if (Array.isArray(s.required)) s.required = s.required.filter((r) => r !== k);
    }
  }
  delete s.$schema;
  if (!s.type) s.type = 'object';
  if (!s.properties) s.properties = {};
  s.additionalProperties = false;
  return s;
}
