// leeway-x402 (working name): Leeway's limits, approvals and ledger for the x402 client SDKs (@x402/fetch, @x402/axios).
//
// Written against the public API of @x402/fetch 2.35.0, @x402/axios 2.35.0 and @x402/core 2.35.0 (client):
// x402HTTPClient.onPaymentRequired(hook). On a 402 the SDK runs that hook BEFORE it selects or signs anything itself;
// a hook that returns { headers } makes the SDK retry the request with those headers. Here the hook asks Leeway
// (tool x402_authorize, LEEWAY_X402_CLIENT=preview on the Leeway server) for the signed payment header:
//
//   allow             Leeway signs and records the spend; the SDK retries with the header Leeway returned
//   needs approval    nothing is signed; LeewayApprovalRequired carries the approval id (the owner is notified on the
//                     channels the owner configured: Telegram, Slack, Discord, email; the CLI always). Optionally the hook waits
//                     for the owner's decision (waitForApprovalMs) and then pays, once
//   deny              nothing is signed; LeewayPaymentDenied carries Leeway's reason
//   anything else     fail closed: LeewayUnavailable (Leeway not reachable, an answer that cannot be read) or
//                     LeewayOutcomeUnknown (Leeway may have signed: retry with the same idempotencyKey)
//
// The SDK's own signer is never used: withLeeway / withLeewayAxios give the SDK an x402Client with no payment scheme
// registered and a before-creation hook that aborts, so there is nothing to fall through to. The hook throws instead
// of returning nothing, and a hook error propagates out of the SDK's fetch / axios call unchanged.
//
// Two modes (docs/design/x402-client-guard.md in the Leeway repository):
//   remote  the hook talks to a separately running leeway-mcp (`leeway-mcp http`, ideally isolated: Docker or another
//           OS user, docs/ISOLATION.md). This process never holds the wallet key, and editing this process (or this
//           package) cannot raise a limit or approve a payment: Leeway decides and signs on its side.
//   local   convenience: this package starts leeway-mcp as a child process of this one (stdio), with this process's
//           LEEWAY_* environment and files. Same trust as Leeway's non-isolated profile: code running as this OS user
//           can read the key and change the settings. Fine for development and testnets; not a boundary.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const TOOL = 'x402_authorize';
/** The tool that records a merchant answer that was not 2xx (leeway-mcp 1.11, red team RT-6). */
export const OUTCOME_TOOL = 'x402_authorize_outcome';
export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_POLL_MS = 2000;
/** The x402 SDK versions this package was written and tested against (with local stand-ins, see the README). */
export const TARGET_SDK = Object.freeze({ '@x402/fetch': '2.35.0', '@x402/axios': '2.35.0', '@x402/core': '2.35.0' });

const ctxStore = new AsyncLocalStorage();
const newKey = () => `lx402-${randomUUID()}`;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const APPROVAL_RE = /^([0-9A-Fa-f]{16}|[0-9A-Fa-f]{6})$/;
// idempotency states under which the first call may have run (leeway-mcp idempotency.js): never "nothing was signed"
const UNKNOWN_STATES = new Set(['in_flight', 'unknown', 'conflict', 'store_unreadable', 'store_full', 'commit_failed']);
const UNKNOWN_ERROR = /recorded outcome, replayed|idempotency store|could not be recorded|outcome unknown/;
const cut = (s, n = 400) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

/* ---------------- errors ---------------- */
/** Base class: Leeway did not hand out a payment header. `outcome` is Leeway's answer (or null). */
export class LeewayX402Error extends Error {
  constructor(message, { status = 'refused', outcome = null, url = null, idempotencyKey = null } = {}) {
    super(message);
    this.name = 'LeewayX402Error';
    this.status = status;
    this.outcome = outcome;
    this.url = url;
    this.idempotencyKey = idempotencyKey;
    this.reason = outcome?.reason ?? message;
  }
}
/** Leeway refused the payment (policy deny, a refused merchant, a price above maxUsd, a mismatch). Nothing was signed. */
export class LeewayPaymentDenied extends LeewayX402Error {
  constructor(message, o) { super(message, { status: 'denied', ...o }); this.name = 'LeewayPaymentDenied'; }
}
/** Leeway parked the payment for the owner. Nothing was signed. Retry with the same idempotencyKey and approvalId. */
export class LeewayApprovalRequired extends LeewayX402Error {
  constructor(message, o) {
    super(message, { status: 'pending_approval', ...o });
    this.name = 'LeewayApprovalRequired';
    this.approvalId = o?.approvalId ?? null;
    this.expiresAt = o?.outcome?.expires_at ?? null;
    this.reasons = Array.isArray(o?.outcome?.reasons) ? o.outcome.reasons : [];
  }
}
/** Leeway could not be reached or gave an answer this package cannot read. Fail closed: nothing was paid by this call. */
export class LeewayUnavailable extends LeewayX402Error {
  constructor(message, o) { super(message, { status: 'unavailable', ...o }); this.name = 'LeewayUnavailable'; }
}
/** Leeway may have signed (a lost answer, an idempotency record in an unknown state). Retry with the SAME idempotencyKey. */
export class LeewayOutcomeUnknown extends LeewayX402Error {
  constructor(message, o) { super(message, { status: 'unknown', ...o }); this.name = 'LeewayOutcomeUnknown'; }
}

/** The JSON answer of a Leeway tool call, or null when it cannot be read (an isError result is { isError, text }). */
function answerOf(result) {
  const text = Array.isArray(result?.content) ? result.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : null;
  if (result?.isError) return { isError: true, text: String(text ?? '') };
  try { const o = JSON.parse(text); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/* ---------------- connecting ---------------- */
/**
 * Connect to Leeway in one of the two modes. Uses leeway-mcp's own client (leeway-mcp/adapters connectLeeway), which
 * checks that the server is Leeway before it sends the token. Throws when the server does not offer x402_authorize.
 *
 * @param {object} o
 * @param {'remote'|'local'} [o.mode]  default: 'remote' when `url` is given, else 'local'
 * @param {string} [o.url]    remote: the Leeway MCP endpoint, e.g. http://127.0.0.1:3333/mcp (https, or http on loopback)
 * @param {string} [o.token]  remote: the hook token (LEEWAY_X402_CLIENT_TOKEN of that server; an agent token works too)
 * @param {object} [o.env]    local: extra environment for the child leeway-mcp (LEEWAY_X402_CLIENT=preview is added)
 * @param {Function} [o.connectLeeway]  inject leeway-mcp's connectLeeway (tests, bundlers); default: import('leeway-mcp/adapters')
 * @returns {Promise<{ leeway: { callTool: Function, close: Function }, mode: string, isolation: string, close(): Promise<void> }>}
 */
export async function connect({ mode, url, token, env = {}, connectLeeway, stderr = 'inherit', name = 'leeway-x402' } = {}) {
  const m = mode ?? (url ? 'remote' : 'local');
  if (!['remote', 'local'].includes(m)) throw new Error(`leeway-x402: mode must be "remote" or "local" (got ${JSON.stringify(mode)})`);
  if (m === 'remote' && !url) throw new Error('leeway-x402: remote mode needs `url`, the MCP endpoint of a running leeway-mcp (`leeway-mcp http`)');
  if (m === 'local' && url) throw new Error('leeway-x402: local mode starts its own leeway-mcp; pass `url` only in remote mode');
  const cl = connectLeeway ?? (await import('leeway-mcp/adapters')).connectLeeway;
  const leeway = m === 'remote'
    ? await cl({ url, token, name })
    : await cl({ env: { LEEWAY_X402_CLIENT: 'preview', ...env }, stderr, name });
  let tools = [];
  try { tools = (await leeway.listTools()).map((t) => t.name); } catch { tools = []; }
  if (!tools.includes(TOOL)) {
    await leeway.close?.().catch(() => {});
    throw new Error(`leeway-x402: this Leeway server does not offer ${TOOL} (leeway-mcp 1.11+ with LEEWAY_X402_CLIENT=preview in the server's environment; the owner sets it).${m === 'remote' ? '' : ' Local mode sets it for the child: check the leeway-mcp version.'}`);
  }
  const isolation = m === 'remote'
    ? 'remote: Leeway runs outside this process and signs on its side; this process holds no wallet key. It is a boundary only if that server runs as another OS user, in a container or on another machine (docs/ISOLATION.md)'
    : 'local: leeway-mcp runs as a child of this process, as the same OS user, with this process\'s LEEWAY_* settings and files. Same trust as Leeway\'s non-isolated profile: not a boundary against code running as this user';
  return { leeway, mode: m, isolation, close: () => leeway.close?.() };
}

/* ---------------- the guard ---------------- */
/**
 * The core: ask Leeway for one payment header, with typed errors. Used by the hook, and directly by code that runs its
 * own x402 flow.
 *
 * @param {object} o
 * @param {{ callTool(name: string, args?: object, opts?: { timeoutMs?: number }): Promise<object> }} o.leeway
 * @param {number} [o.maxUsd]             refuse above this price (for upto: the maximum), on Leeway's side
 * @param {number} [o.waitForApprovalMs]  when Leeway parks a payment: how long to wait for the owner (default 0: throw at once)
 * @param {number} [o.pollMs]             how often to read the approval status while waiting (default 2000)
 * @param {(e: LeewayApprovalRequired) => void} [o.onApprovalRequired]  called once when a payment is parked (show the id)
 * @param {number} [o.timeoutMs]          per Leeway call (default 300000: Leeway fetches the URL and may sign)
 */
export function createX402Guard({ leeway, maxUsd = null, waitForApprovalMs = 0, pollMs = DEFAULT_POLL_MS, onApprovalRequired = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!leeway || typeof leeway.callTool !== 'function') throw new Error('leeway-x402: createX402Guard needs `leeway` (connect(), or leeway-mcp/adapters connectLeeway())');

  async function call(args, meta) {
    let res;
    try { res = await leeway.callTool(TOOL, args, { timeoutMs }); } catch (e) {
      const msg = cut(e?.message ?? e, 200);
      // a request that never left (no connection) paid nothing; a timeout or a dropped answer may have: outcome unknown
      if (/not connected|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|fetch failed/i.test(msg) && !/timed? ?out/i.test(msg)) throw new LeewayUnavailable(`leeway-x402: Leeway could not be reached (${msg}); nothing was paid`, meta);
      throw new LeewayOutcomeUnknown(`leeway-x402: the answer from Leeway was lost (${msg}). Leeway may have signed and recorded a payment, but this call never received it, so nothing was sent to the merchant. Retry with the same idempotencyKey (${args.idempotency_key}) to get the same header back, never a second payment`, meta);
    }
    return answerOf(res);
  }

  async function approvalStatus(approvalId) {
    try {
      const o = answerOf(await leeway.callTool('approval_status', { approval_id: approvalId }, { timeoutMs: 30_000 }));
      if (!o || o.isError) return 'unknown';
      if (o.used) return 'used';
      return ['pending', 'approved', 'denied', 'expired'].includes(o.status) ? o.status : 'unknown';
    } catch { return 'unknown'; }
  }

  /**
   * One payment header for one request.
   * @returns {Promise<{ headers: Record<string, string>, outcome: object, idempotencyKey: string, approvalId: string|null }>}
   */
  async function authorize({ url, method = 'GET', paymentRequired, idempotencyKey = newKey(), approvalId = null } = {}) {
    if (!KEY_RE.test(String(idempotencyKey))) throw new Error('leeway-x402: idempotencyKey must be 1-128 characters: letters, digits, _ . : - (starting with a letter or digit)');
    if (approvalId != null && !APPROVAL_RE.test(String(approvalId))) throw new Error('leeway-x402: approvalId must be the 16 (or 6) hex characters Leeway gave');
    const meta = { url, idempotencyKey };
    const accepts = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts.filter((a) => a && typeof a === 'object') : [];
    if (!accepts.length) throw new LeewayPaymentDenied('leeway-x402: the 402 names no payment option (accepts is empty); nothing was signed', meta);
    let approval = approvalId;
    let waited = false;
    for (;;) {
      const args = { url: String(url), method: String(method || 'GET').toUpperCase(), accepts: accepts.slice(0, 8), idempotency_key: idempotencyKey, ...(approval && { approval_id: approval }), ...(maxUsd != null && { max_usd: maxUsd }) };
      const o = await call(args, meta);
      if (!o) throw new LeewayUnavailable('leeway-x402: Leeway answered in a form this package cannot read; nothing was assumed to be paid', meta);
      if (o.isError) {
        if (UNKNOWN_ERROR.test(o.text)) throw new LeewayOutcomeUnknown(`leeway-x402: ${cut(o.text.replace(/^Error:\s*/, ''))}. Leeway may have signed: retry with the same idempotencyKey`, meta);
        throw new LeewayPaymentDenied(`leeway-x402: Leeway refused the call: ${cut(o.text.replace(/^Error:\s*/, ''))}`, meta);
      }
      if (o.status === 'authorized' && o.header_expired === true) throw new LeewayPaymentDenied('leeway-x402: Leeway handed out the header for this idempotencyKey earlier and it has expired (it is kept only while the merchant can settle it). The payment stays recorded as spent; nothing was signed again. Use a new idempotencyKey for a new payment', { ...meta, outcome: o, status: 'expired' });
      if (o.status === 'authorized') {
        const h = o.result?.header, v = o.result?.value;
        // the opt-in Agent Passport header (LEEWAY_PASSPORT_HEADER=on on the Leeway server) is the only extra header passed on
        const passport = o.result?.extra_headers?.['X-Leeway-Passport'];
        const extra = typeof passport === 'string' && /^[\x21-\x7e]{1,8192}$/.test(passport) ? { 'X-Leeway-Passport': passport } : {};
        if ((h === 'PAYMENT-SIGNATURE' || h === 'X-PAYMENT') && typeof v === 'string' && v.length) return { headers: { [h]: v, ...extra }, outcome: o, idempotencyKey, approvalId: approval };
        throw new LeewayOutcomeUnknown('leeway-x402: Leeway reported a payment but returned no header this package can send. Retry with the same idempotencyKey', { ...meta, outcome: o });
      }
      if (o.commit_failed === true || UNKNOWN_STATES.has(o.idempotency?.state)) throw new LeewayOutcomeUnknown(`leeway-x402: outcome unknown (${cut(o.reason ?? o.status)}). Leeway may have signed: check spending_report, then retry with the same idempotencyKey or a new one`, { ...meta, outcome: o });
      // an approval id presented before the owner decided: Leeway says so in a field of its own (approval_pending), never
      // read from a reason text, which can carry merchant-written words (red team 1.11 RT-10)
      const waitingId = o.status === 'blocked' && approval && APPROVAL_RE.test(String(o.approval_pending?.approval_id ?? '')) && String(o.approval_pending.approval_id).toUpperCase() === String(approval).toUpperCase() ? String(approval).toUpperCase() : null;
      if ((o.status === 'pending_approval' && APPROVAL_RE.test(String(o.approval_id ?? ''))) || waitingId) {
        const id = String(waitingId ?? o.approval_id).toUpperCase();
        const parked = new LeewayApprovalRequired(`leeway-x402: Leeway parked this payment for the owner (approval ${id}): ${cut((o.reasons ?? []).join('; ') || o.reason || 'needs owner approval', 300)}. Nothing was signed. The owner approves in Leeway (Telegram, a decision link or \`npx leeway-mcp approve ${id}\`, as configured); then repeat the request with the same idempotencyKey and this approvalId`, { ...meta, outcome: o, approvalId: id });
        if (!waited && typeof onApprovalRequired === 'function') { try { onApprovalRequired(parked); } catch { /* the caller's display */ } }
        if (waited || waitForApprovalMs <= 0) throw parked;
        waited = true;
        const end = Date.now() + waitForApprovalMs;
        let st = await approvalStatus(id);
        while ((st === 'pending' || st === 'unknown') && Date.now() < end) { await sleep(Math.min(pollMs, Math.max(1, end - Date.now()))); st = await approvalStatus(id); }
        if (st !== 'approved') {
          if (st === 'denied' || st === 'expired' || st === 'used') throw new LeewayPaymentDenied(`leeway-x402: the owner's decision on approval ${id} is "${st}"; nothing was signed`, { ...meta, outcome: o });
          throw parked;
        }
        approval = id; // the approved retry: same key, same arguments, the approval id (single use, bound to the payment)
        continue;
      }
      if (o.status === 'pending_approval') throw new LeewayUnavailable('leeway-x402: Leeway parked the payment but returned no usable approval id', { ...meta, outcome: o });
      if (o.status === 'blocked') throw new LeewayPaymentDenied(`leeway-x402: Leeway refused the payment: ${cut(o.reason ?? 'blocked')}${(o.policy?.reasons ?? []).length && !String(o.reason ?? '').includes(o.policy.reasons[0]) ? ` (${cut(o.policy.reasons.join('; '), 200)})` : ''}`, { ...meta, outcome: o });
      if (o.status === 'free') throw new LeewayPaymentDenied(`leeway-x402: ${cut(o.note ?? 'the merchant did not ask Leeway to pay')}`, { ...meta, outcome: o, status: 'free' });
      if (o.status === 'failed' || o.status === 'payment_failed') {
        if (o.broadcast === 'unknown' || o.approval_used === true) throw new LeewayOutcomeUnknown(`leeway-x402: ${cut(o.reason ?? o.status)}${o.note ? `; ${cut(o.note, 300)}` : ''}`, { ...meta, outcome: o });
        throw new LeewayX402Error(`leeway-x402: the payment failed in Leeway: ${cut(o.reason ?? o.status)}${o.note ? `; ${cut(o.note, 300)}` : ''}`, { ...meta, outcome: o, status: 'failed' });
      }
      throw new LeewayUnavailable(`leeway-x402: Leeway answered with status ${JSON.stringify(o.status ?? null)}; nothing was assumed to be paid`, { ...meta, outcome: o });
    }
  }

  /**
   * Tell Leeway how the merchant answered the request sent with a header this guard obtained (x402_authorize_outcome):
   * a status that is not 2xx (0: no answer) is recorded once as a failed paid request, which Leeway's circuit breaker
   * and spend radar count (red team 1.11 RT-6). Best effort: never throws, never changes what the caller gets.
   */
  async function reportOutcome({ idempotencyKey, httpStatus }) {
    const st = Number.isInteger(httpStatus) && httpStatus >= 0 && httpStatus <= 599 ? httpStatus : 0;
    if (st >= 200 && st <= 299) return null;
    try { return answerOf(await leeway.callTool(OUTCOME_TOOL, { idempotency_key: String(idempotencyKey), http_status: st }, { timeoutMs: 30_000 })); } catch { return null; }
  }

  /**
   * The @x402/core onPaymentRequired hook (x402HTTPClient.onPaymentRequired). Inside withLeeway / withLeewayAxios /
   * guard.run it uses that request's method, idempotency key and approval id. Bare (no such context), the method of the
   * request is unknown and the payment is refused (red team 1.11 RT-1): never assumed to be a GET.
   */
  async function hook({ paymentRequired, requestUrl }) {
    const rec = ctxStore.getStore();
    if (!rec?.method) throw new LeewayPaymentDenied('leeway-x402: the HTTP method of this request is unknown (the hook runs outside withLeeway, withLeewayAxios or guard.run({ method }, fn)), so Leeway was not asked: a payment is never assumed to be for a GET. Nothing was signed', { url: requestUrl, outcome: null });
    const r = await authorize({ url: requestUrl, method: rec.method, paymentRequired, idempotencyKey: rec.idempotencyKey ?? newKey(), approvalId: rec.approvalId ?? null });
    // the context remembers which key handed out a header, so the caller can report the merchant's answer
    rec.paid = { idempotencyKey: r.idempotencyKey };
    return { headers: r.headers };
  }

  /** Run `fn` with a per-request context: { method, idempotencyKey, approvalId } for the hook. */
  const run = (opts, fn) => ctxStore.run({ method: opts?.method ? String(opts.method).toUpperCase() : undefined, idempotencyKey: opts?.idempotencyKey ?? newKey(), approvalId: opts?.approvalId ?? null, paid: null }, fn);
  /** The context of the request running now (inside run), or null. */
  const current = () => ctxStore.getStore() ?? null;

  return { authorize, hook, run, current, reportOutcome, leeway };
}

/**
 * An x402Client / x402HTTPClient pair from the SDK module that can only pay through Leeway: no scheme registered, a
 * before-creation hook that aborts (belt and braces: the SDK's own signer path is unreachable), and the Leeway hook.
 */
export function leewayHttpClient(x402, guard) {
  if (!x402?.x402Client || !x402?.x402HTTPClient) throw new Error('leeway-x402: pass the SDK module (import * as x402 from "@x402/fetch" or "@x402/axios"), which exports x402Client and x402HTTPClient');
  const core = new x402.x402Client();
  if (typeof core.onBeforePaymentCreation === 'function') core.onBeforePaymentCreation(async () => ({ abort: true, reason: 'leeway-x402: this client pays through Leeway only; the SDK signer is not used' }));
  const http = new x402.x402HTTPClient(core);
  http.onPaymentRequired(guard.hook);
  return http;
}

async function sdk(given, specifier) {
  if (given) return given;
  try { return await import(specifier); } catch (e) { throw new Error(`leeway-x402: ${specifier} is not installed (npm install ${specifier}), or pass it as { x402: await import('${specifier}') } (${cut(e?.message, 120)})`); }
}
async function guardOf(opts) {
  if (opts.guard) return { guard: opts.guard, conn: null };
  if (opts.leeway) return { guard: createX402Guard(opts), conn: null };
  const conn = await connect(opts);
  return { guard: createX402Guard({ ...opts, leeway: conn.leeway }), conn };
}

/**
 * @x402/fetch with Leeway as the payer. 3 lines:
 *   import * as x402 from '@x402/fetch';
 *   const pay = await withLeeway(fetch, { x402, url: 'http://127.0.0.1:3333/mcp', token: process.env.LEEWAY_X402_CLIENT_TOKEN });
 *   const res = await pay('https://api.example.com/paid');
 * Per request: pay(url, { ...init, leeway: { idempotencyKey, approvalId } }).
 * Options: connect() options (mode, url, token, env) or `leeway` / `guard`, plus createX402Guard() options and `x402`.
 */
export async function withLeeway(fetchImpl = globalThis.fetch, opts = {}) {
  const x402 = await sdk(opts.x402, '@x402/fetch');
  if (typeof x402.wrapFetchWithPayment !== 'function') throw new Error('leeway-x402: the x402 module has no wrapFetchWithPayment (pass @x402/fetch)');
  const { guard, conn } = await guardOf(opts);
  // the status of the paid request (the one that carries the header Leeway handed out), for x402_authorize_outcome
  const paidHeader = (input, init) => {
    const hs = [init?.headers, typeof Request !== 'undefined' && input instanceof Request ? input.headers : null].filter(Boolean);
    return hs.some((h) => (typeof h.get === 'function' ? h.get('PAYMENT-SIGNATURE') || h.get('X-PAYMENT') : h['PAYMENT-SIGNATURE'] || h['X-PAYMENT']));
  };
  const tracked = async (input, init) => {
    const c = guard.current();
    const res = await fetchImpl(input, init);
    if (c?.paid && paidHeader(input, init)) c.paidStatus = res.status;
    return res;
  };
  const inner = x402.wrapFetchWithPayment(tracked, leewayHttpClient(x402, guard));
  const pay = (input, init) => {
    const { leeway: per, ...rest } = init ?? {};
    // the method without building a Request (that would use up a Request body the SDK reads next)
    const method = rest.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
    return guard.run({ method, idempotencyKey: per?.idempotencyKey, approvalId: per?.approvalId }, async () => {
      const c = guard.current();
      let res;
      try { res = await inner(input, init ? rest : undefined); } catch (e) {
        // the header was handed out and the paid request got no answer: a failed paid request for Leeway's breaker
        if (c?.paid && !(e instanceof LeewayX402Error)) await guard.reportOutcome({ idempotencyKey: c.paid.idempotencyKey, httpStatus: c.paidStatus ?? 0 });
        throw e;
      }
      if (c?.paid && !(res.status >= 200 && res.status <= 299)) await guard.reportOutcome({ idempotencyKey: c.paid.idempotencyKey, httpStatus: res.status });
      return res;
    });
  };
  pay.guard = guard;
  pay.mode = conn?.mode ?? null;
  pay.isolation = conn?.isolation ?? null;
  pay.close = () => conn?.close();
  return pay;
}

/** How long the axios path keeps a request's method and keys for its 402 (the hook sees only the URL). */
export const AXIOS_CONTEXT_MS = 120_000;
const normUrl = (u) => { try { return new URL(String(u)).href; } catch { return String(u); } };

/**
 * @x402/axios with Leeway as the payer: withLeewayAxios(axios.create(), { x402: await import('@x402/axios'), url, token }).
 * Per request: api.get(url, { leeway: { idempotencyKey, approvalId } }).
 *
 * The SDK's hook sees only the URL (red team 1.11 RT-2): a request interceptor notes each request (its method and keys)
 * under its URL, and a response interceptor drops the note as soon as that request finished without a 402 (a success,
 * another error, no answer). On a 402 the hook takes the one note pending for its URL; when there is none, or several
 * (two requests to one URL in flight at once), it refuses instead of guessing which request it pays for. Concurrent
 * requests to one URL: wrap each in api.leeway.run({ method, idempotencyKey }, () => api.post(url)).
 */
export async function withLeewayAxios(instance, opts = {}) {
  const x402 = await sdk(opts.x402, '@x402/axios');
  if (typeof x402.wrapAxiosWithPayment !== 'function') throw new Error('leeway-x402: the x402 module has no wrapAxiosWithPayment (pass @x402/axios)');
  const { guard, conn } = await guardOf(opts);
  const notes = new Map(); // normalised URL -> Map(note id -> note)
  const byId = new Map(); // note id -> note (also after the hook took it: the paid answer is reported under its key)
  const NOTE = '__leewayNote';
  const drop = (id) => { const n = byId.get(id); if (!n) return n; byId.delete(id); const l = notes.get(n.url); if (l) { l.delete(id); if (!l.size) notes.delete(n.url); } return n; };
  const has = (config, h) => Boolean(config?.headers && (typeof config.headers.get === 'function' ? config.headers.get(h) : config.headers[h]));
  // registered before wrapAxiosWithPayment, so it sees every answer first, the 402 included
  instance.interceptors.request.use((config) => {
    const now = Date.now();
    for (const [id, n] of byId) if (now - n.at >= AXIOS_CONTEXT_MS) drop(id);
    // inside api.leeway.run the context names the request; the SDK's own retries carry the payment header
    if (guard.current() || config.__is402Retry || has(config, 'PAYMENT-SIGNATURE') || has(config, 'X-PAYMENT') || config[NOTE]) return config;
    const url = normUrl(typeof instance.getUri === 'function' ? instance.getUri(config) : config.url);
    const id = randomUUID();
    const n = { id, url, at: now, method: String(config.method ?? 'get').toUpperCase(), idempotencyKey: config.leeway?.idempotencyKey, approvalId: config.leeway?.approvalId ?? null, taken: false, paidKey: null };
    byId.set(id, n);
    if (!notes.has(url)) notes.set(url, new Map());
    notes.get(url).set(id, n);
    config[NOTE] = id;
    return config;
  });
  const finished = async (config, status) => {
    const id = config?.[NOTE];
    if (!id) {
      // inside api.leeway.run: the context knows the key that handed out the header; its paid answer is reported once
      const c = guard.current();
      if (c?.paid && !c.reported && (has(config, 'PAYMENT-SIGNATURE') || has(config, 'X-PAYMENT'))) { c.reported = true; if (!(status >= 200 && status <= 299)) await guard.reportOutcome({ idempotencyKey: c.paid.idempotencyKey, httpStatus: status ?? 0 }); }
      return;
    }
    const n = byId.get(id);
    if (!n) return;
    // a 402 to the first request is the SDK's to handle (the hook takes the note); anything else ends the request
    if (status === 402 && !n.taken && !has(config, 'PAYMENT-SIGNATURE') && !has(config, 'X-PAYMENT')) return;
    drop(id);
    if (n.paidKey && !(status >= 200 && status <= 299)) await guard.reportOutcome({ idempotencyKey: n.paidKey, httpStatus: status ?? 0 });
  };
  instance.interceptors.response.use(async (response) => { await finished(response?.config, response?.status); return response; }, async (error) => { await finished(error?.config, error?.response?.status ?? 0); throw error; });
  const hook = async (ctx) => {
    if (guard.current()) return guard.hook(ctx);
    const url = normUrl(ctx.requestUrl);
    const pending = [...(notes.get(url)?.values() ?? [])].filter((n) => !n.taken);
    if (pending.length !== 1) throw new LeewayPaymentDenied(pending.length ? `leeway-x402: ${pending.length} axios requests to ${url} are in flight at once, and the 402 does not say which one it answers: refused, nothing was signed. Wrap each one in api.leeway.run({ method, idempotencyKey }, () => api.request(...))` : `leeway-x402: no request to ${url} is waiting for its 402 (the answer came from another URL, or the request was made outside this axios instance): refused, nothing was signed`, { url, outcome: null });
    const n = pending[0];
    n.taken = true;
    return guard.run({ method: n.method, idempotencyKey: n.idempotencyKey, approvalId: n.approvalId }, async () => {
      const out = await guard.hook(ctx);
      n.paidKey = guard.current()?.paid?.idempotencyKey ?? null;
      return out;
    });
  };
  const wrapped = x402.wrapAxiosWithPayment(instance, leewayHttpClient(x402, { ...guard, hook }));
  wrapped.leeway = { guard, run: guard.run, mode: conn?.mode ?? null, isolation: conn?.isolation ?? null, close: () => conn?.close() };
  return wrapped;
}
