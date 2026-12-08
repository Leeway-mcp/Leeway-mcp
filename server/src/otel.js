// OpenTelemetry export (1.2.0, opt-in): Leeway's decisions as OTLP/HTTP JSON spans and a few counters, sent to the
// owner's OWN collector, next to the agent's traces. docs/OTEL.md has the attribute table and a collector example.
//
// Off by default. Nothing is sent anywhere unless the owner sets LEEWAY_OTEL_ENDPOINT in the server's environment, and
// there is no default endpoint and no Leeway-hosted collector. Every LEEWAY_OTEL_* key is env-only (configfile.js
// ENV_ONLY): a config file, trusted or not, can neither turn the export on nor point it elsewhere, and the settings are
// read from the environment as it was before the config file was applied (loaded.envBefore). The standard OTEL_*
// variables are deliberately ignored: a machine-wide OTEL_EXPORTER_OTLP_ENDPOINT must not start exporting spend data.
// Only server processes export (startOtel(): stdio, http, proxy, decisions); CLI commands and doctor never do.
//
// What leaves the machine (whitelist, never a raw tool argument or result): the tool, the outcome and policy decision,
// the action type, chain, amount in USD, counterparty (an address or a host), matched policy-file rule names, reasons
// and reason codes (trimmed and scrubbed), the approval id and status, the agent id, durations and ledger seq numbers.
// Never: keys, signatures, calldata, tokens, decision-link secrets, URL paths or query strings (host only), memo text
// (unless LEEWAY_OTEL_INCLUDE_MEMO=1). Every string goes through scrub(): URLs become their host, long hex runs (calldata,
// signatures, keys) and long base64 runs (payment headers) are cut out, bot tokens and bearer tokens are redacted.
//
// Never slows down or breaks a decision: the tool call returns first, the span is finished in a later turn of the event
// loop (setImmediate) and queued; a timer sends batches, one request at a time, with a timeout. The queue is bounded
// (MAX_QUEUE spans): past it new spans are dropped and counted. A failed batch is dropped, never retried, and the
// exporter backs off (1 s doubling to 60 s) before the next one. Every error is swallowed and counted; doctor shows the
// counters (this process's, or the status file the server writes next to the ledger).
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { loaded } from './configfile.js';

const VERSION = (() => { try { return createRequire(import.meta.url)('../package.json').version; } catch { return 'unknown'; } })();
export const OTEL_KEYS = ['LEEWAY_OTEL_ENDPOINT', 'LEEWAY_OTEL_HEADERS', 'LEEWAY_OTEL_INCLUDE_MEMO', 'LEEWAY_OTEL_SERVICE_NAME', 'LEEWAY_OTEL_TIMEOUT_MS'];
export const MAX_QUEUE = 2048;       // spans waiting to be sent; past it new spans are dropped (counted)
export const BATCH = 256;            // spans per request
export const FLUSH_MS = 1000;        // how often the queue is sent
export const METRICS_MS = 30_000;    // how often the counters are sent (cumulative)
export const DEFAULT_TIMEOUT_MS = 3000;
const BACKOFF_MIN_MS = 1000, BACKOFF_MAX_MS = 60_000;
const MAX_SERIES = 512;              // counter series (tool x outcome x ...); past it they fold into tool "other"
const STATUS_EVERY_MS = 5000;
const ON_WORDS = ['1', 'true', 'on', 'yes'];
const LOOPBACK = (h) => { const x = String(h).replace(/^\[|\]$/g, '').toLowerCase(); return x === 'localhost' || x === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(x); };
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'user-agent', 'expect', 'te', 'upgrade']);

/**
 * Parses the LEEWAY_OTEL_* settings. Pure: `env` is read, never written.
 * @returns {{on: boolean, endpoint: string|null, tracesUrl: URL|null, metricsUrl: URL|null, headers: Record<string,string>, headerNames: string[], includeMemo: boolean, serviceName: string, timeoutMs: number, errors: string[], warnings: string[]}}
 */
export function otelSettings(env = {}) {
  const s = { on: false, endpoint: null, tracesUrl: null, metricsUrl: null, headers: {}, headerNames: [], includeMemo: false, serviceName: 'leeway-mcp', timeoutMs: DEFAULT_TIMEOUT_MS, errors: [], warnings: [] };
  const raw = String(env.LEEWAY_OTEL_ENDPOINT ?? '').trim();
  if (!raw) return s;
  let u;
  try { u = new URL(raw); } catch { s.errors.push('LEEWAY_OTEL_ENDPOINT is not a URL (expected the collector\'s OTLP/HTTP base, e.g. http://127.0.0.1:4318)'); return s; }
  if (!['http:', 'https:'].includes(u.protocol)) s.errors.push(`LEEWAY_OTEL_ENDPOINT must be http(s), not ${u.protocol}`);
  if (u.username || u.password) s.errors.push('LEEWAY_OTEL_ENDPOINT must not carry credentials: put them in LEEWAY_OTEL_HEADERS (e.g. Authorization=Bearer%20...)');
  if (u.search || u.hash) s.errors.push('LEEWAY_OTEL_ENDPOINT takes no query string or fragment');
  const base = u.pathname.replace(/\/+$/, '').replace(/\/v1\/(traces|metrics)$/, '');
  s.endpoint = `${u.protocol}//${u.host}${base}`;
  // headers, as OTEL_EXPORTER_OTLP_HEADERS: key=value pairs, comma separated, values percent-decoded
  const hv = String(env.LEEWAY_OTEL_HEADERS ?? '').trim();
  if (hv) {
    if (hv.length > 8192) s.errors.push('LEEWAY_OTEL_HEADERS is longer than 8 KB');
    else for (const part of hv.split(',').map((x) => x.trim()).filter(Boolean)) {
      const i = part.indexOf('=');
      const k = i > 0 ? part.slice(0, i).trim() : '';
      let v = i > 0 ? part.slice(i + 1).trim() : '';
      try { v = decodeURIComponent(v); } catch { /* kept as written */ }
      if (!HEADER_NAME.test(k) || RESERVED_HEADERS.has(k.toLowerCase())) { s.errors.push(`LEEWAY_OTEL_HEADERS: "${k.slice(0, 40) || part.slice(0, 20)}" is not a header Leeway sends (key=value, comma separated; Host, Content-Type and the like are set by Leeway)`); continue; }
      if (/[\r\n\u0000]/.test(v)) { s.errors.push(`LEEWAY_OTEL_HEADERS: the value of ${k} contains a line break`); continue; }
      s.headers[k] = v;
    }
    s.headerNames = Object.keys(s.headers);
    if (s.headerNames.length > 16) s.errors.push('LEEWAY_OTEL_HEADERS: at most 16 headers');
    // a collector token never crosses the network in clear text (like the adapters' agent token)
    if (s.headerNames.length && u.protocol === 'http:' && !LOOPBACK(u.hostname)) s.errors.push(`refusing to send LEEWAY_OTEL_HEADERS over plain http to ${u.host}: use https, or a collector on this machine (127.0.0.1, ::1, localhost)`);
  }
  if (u.protocol === 'http:' && !LOOPBACK(u.hostname)) s.warnings.push(`plain http to ${u.host}: decision attributes cross the network unencrypted (use https, or a collector on this machine or a private network you trust)`);
  s.includeMemo = ON_WORDS.includes(String(env.LEEWAY_OTEL_INCLUDE_MEMO ?? '').trim().toLowerCase());
  const sn = String(env.LEEWAY_OTEL_SERVICE_NAME ?? '').trim();
  if (sn) { if (/^[A-Za-z0-9._:/ -]{1,64}$/.test(sn)) s.serviceName = sn; else s.errors.push('LEEWAY_OTEL_SERVICE_NAME: 1-64 letters, digits, spaces and . _ : / -'); }
  const tv = String(env.LEEWAY_OTEL_TIMEOUT_MS ?? '').trim();
  if (tv) { const n = Number(tv); if (Number.isInteger(n) && n >= 100 && n <= 30_000) s.timeoutMs = n; else s.errors.push('LEEWAY_OTEL_TIMEOUT_MS: a whole number of milliseconds from 100 to 30000'); }
  if (!s.errors.length) {
    s.tracesUrl = new URL(`${s.endpoint}/v1/traces`);
    s.metricsUrl = new URL(`${s.endpoint}/v1/metrics`);
    s.on = true;
  }
  return s;
}

/** The environment the OTel settings come from: the process environment before the config file (configfile.js). */
export const otelSourceEnv = () => loaded.envBefore ?? process.env;

/* ---------------- state ---------------- */
const als = new AsyncLocalStorage();
let active = false;          // startOtel() ran and the settings are valid: the hooks do something
let S = null;                // settings in force
let st = freshState();
function freshState() {
  return { started: false, startedAt: null, queue: [], dropped: 0, exported: 0, failed: 0, errors: 0, requests: 0, lastError: null, lastErrorAt: null, lastOkAt: null, inflight: null, backoffMs: 0, backoffUntil: 0, timer: null, metricsAt: 0, counters: new Map(), statusAt: 0, dirty: false, startNs: null };
}

/**
 * Starts the exporter for this server process when LEEWAY_OTEL_ENDPOINT is set (stdio, http, proxy and decisions
 * modes call it). Returns the settings; with the endpoint unset it does nothing at all (no timer, no socket).
 * @param {{env?: object, log?: Function}} [o]
 */
export function startOtel({ env = otelSourceEnv(), log = null } = {}) {
  const s = otelSettings(env);
  if (st.started) return S ?? s;
  S = s;
  if (!s.endpoint) return s;
  for (const e of s.errors) log?.(`OpenTelemetry export is off: ${e}`);
  if (!s.on) return s;
  for (const w of s.warnings) log?.(`warning: OpenTelemetry export: ${w}`);
  st.started = true;
  st.startedAt = new Date().toISOString();
  st.startNs = nowNs();
  active = true;
  st.timer = setInterval(() => { flush().catch(() => {}); }, FLUSH_MS);
  st.timer.unref?.();
  process.once('beforeExit', () => { if (active && (st.queue.length || st.counters.size)) flush({ force: true }).catch(() => {}); });
  return s;
}

/** True when this process exports (startOtel ran with a valid endpoint). */
export const otelActive = () => active;
/** The settings this process exports with (null when it does not). */
export const otelActiveSettings = () => (active ? S : null);

/** Stops the exporter (tests): optionally sends what is queued first. */
export async function stopOtel({ drain = false } = {}) {
  if (drain && active) { await st.inflight?.catch(() => {}); await flush({ force: true }).catch(() => {}); }
  if (st.timer) clearInterval(st.timer);
  active = false; S = null; st = freshState();
}

/* ---------------- scrubbing ---------------- */
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/g;
const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>()]+/gi;
const LONG_HEX = /\b(0x)?[0-9a-fA-F]{64,}\b/g;              // calldata, signatures, private keys (32 bytes and up: a hash too)
const LONG_B64 = /[A-Za-z0-9+/_-]{100,}={0,2}/g;            // payment headers, JWTs, encoded blobs
const BOT_TOKEN = /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g;        // Telegram bot token
const BEARER = /\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{8,}|\b(token|secret|password|passphrase|api[_-]?key)(\s*[:=]\s*)\S+/gi;
const hostOf = (u) => { try { return new URL(u).host || '[url]'; } catch { return '[url]'; } };
/** One attribute string: control characters out, URLs to their host, secrets-looking runs cut, at most `max` chars. */
export function scrub(v, max = 200) {
  let s = String(v ?? '');
  if (s.length > 4096) s = s.slice(0, 4096);
  s = s.replace(CTRL, ' ')
    .replace(URL_RE, (m) => hostOf(m))
    .replace(BOT_TOKEN, '[redacted]')
    .replace(BEARER, (m, k1, s1, k2, s2) => `${k1 ?? k2}${s1 ?? s2}[redacted]`)
    .replace(LONG_HEX, (m) => `[hex ${Math.floor(m.replace(/^0x/, '').length / 2)} bytes]`)
    .replace(LONG_B64, '[redacted]')
    .replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
// a counterparty: a 0x address, or a host (a URL becomes its host; anything else is scrubbed)
function counterpartyText(c) {
  const s = String(c ?? '').trim();
  if (!s) return null;
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return hostOf(s);
  return scrub(s, 120);
}
const chainText = (c) => (typeof c === 'string' && /^[a-z0-9-]{1,32}$/.test(c) ? c : null);
const usd = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 1e6) / 1e6);
const approvalText = (a) => (typeof a === 'string' && /^[0-9A-Fa-f]{6,16}$/.test(a) ? a.toUpperCase() : null);
const agentText = (a) => (typeof a === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(a) ? a : null);
const ruleText = (r) => scrub(r, 64);
const REASON_CODE = /^([A-Z][A-Z0-9_]{3,40})\b(?=:|$|\s)/;

/* ---------------- ids and time ---------------- */
const rid = (n) => { let h; do h = randomBytes(n).toString('hex'); while (/^0+$/.test(h)); return h; };
function nowNs() { return (BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n).toString(); }
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
/** W3C traceparent -> {traceId, spanId, flags}, or null when absent or malformed. */
export function parseTraceparent(v) {
  if (typeof v !== 'string' || v.length > 256) return null;
  const m = TRACEPARENT.exec(v.trim().toLowerCase());
  if (!m || m[1] === 'ff' || (m[1] === '00' && m[5]) || /^0+$/.test(m[2]) || /^0+$/.test(m[3])) return null;
  return { traceId: m[2], spanId: m[3], flags: parseInt(m[4], 16) };
}
const traceState = (v) => (typeof v === 'string' && v.length <= 512 && /^[\x20-\x7e]*$/.test(v) && v.trim() ? v.trim() : null);
// the agent's trace context: params._meta.traceparent / tracestate of the MCP request (the MCP semantic conventions'
// propagation), else the HTTP request's W3C headers (Streamable HTTP)
function parentOf(extra) {
  const meta = extra && typeof extra === 'object' ? extra._meta : null;
  const fromMeta = meta && typeof meta === 'object' ? parseTraceparent(meta.traceparent) : null;
  if (fromMeta) return { ...fromMeta, traceState: traceState(meta.tracestate), source: 'mcp_meta' };
  const h = extra?.requestInfo?.headers;
  const hv = h && typeof h === 'object' ? (Array.isArray(h.traceparent) ? h.traceparent[0] : h.traceparent) : null;
  const fromHeader = parseTraceparent(hv);
  if (fromHeader) return { ...fromHeader, traceState: traceState(Array.isArray(h.tracestate) ? h.tracestate[0] : h.tracestate), source: 'http_header' };
  return null;
}

/* ---------------- tool spans ---------------- */
// tools whose result carries a decision, an approval or a payment outcome: their JSON result is read (whitelisted fields)
const DECISION_TOOLS = new Set(['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance', 'revoke_onchain_permission', 'policy_check', 'policy_explain', 'simulate_tx', 'approval_status', 'propose_intent', 'equity_policy_check', 'swap_quote']);
const DRY_RUN = new Set(['policy_check', 'policy_explain', 'simulate_tx', 'equity_policy_check', 'swap_quote']);
const DECISIONS = new Set(['allow', 'needs_approval', 'deny']);

/**
 * Wraps an MCP tool callback so each call is one span (tools.js). Returns `cb` itself when the export is off, so an
 * unconfigured server runs exactly the code it ran before. The wrapper never changes the result or the error.
 */
export function traceTool(name, cb, { agentId = null } = {}) {
  if (!active) return cb;
  return async (...a) => {
    let span = null;
    try {
      const parent = parentOf(a[a.length - 1]);
      span = { tool: name, agentId: agentText(agentId), traceId: parent?.traceId ?? rid(16), spanId: rid(8), parentSpanId: parent?.spanId ?? null, traceState: parent?.traceState ?? null, source: parent?.source ?? 'root', start: nowNs(), t0: performance.now(), evals: [], ledger: [], finished: false };
    } catch { span = null; }
    if (!span) return cb(...a);
    let res, err = null;
    try {
      res = await als.run(span, () => cb(...a));
      return res;
    } catch (e) { err = e; throw e; } finally {
      const end = nowNs(), t1 = performance.now();
      span.finished = true;
      setImmediate(() => { try { finishToolSpan(span, res, err, end, t1); } catch { countError('span encoding failed'); } });
    }
  };
}

/** policy.js evaluate(): the start time, or 0 when nothing is traced (no cost when the export is off). */
export const otelEvalStart = () => (active ? performance.now() : 0);
/** policy.js evaluate(): notes a decision on the tool call in progress (never on anything else). */
export function otelNoteEvaluation(r, args, t0) {
  if (!active) return;
  try {
    const span = als.getStore();
    if (!span || span.finished || span.evals.length >= 32) return;
    span.evals.push({
      ms: t0 ? performance.now() - t0 : 0, envOnly: args?.policyDoc === null, decision: r?.decision, reasons: Array.isArray(r?.reasons) ? r.reasons.slice(0, 8) : [],
      rules: Array.isArray(r?.policy_file?.matched) ? r.policy_file.matched.slice(0, 16) : [], valueUsd: args?.valueUsd, counterparty: r?.counterparty, action: r?.action?.type, chain: r?.action?.chain,
    });
  } catch { /* never breaks a decision */ }
}

// kinds a ledger append outside a tool call becomes a span of its own for (the firewall, owner decisions)
const STANDALONE = new Set(['spend', 'policy_denied', 'approval_requested', 'approval_decided', 'mandate_used']);
/** policy.js appendEntry(): notes a ledger entry this process wrote (fields whitelisted below). */
export function otelNoteLedger(entry) {
  if (!active || !entry || typeof entry !== 'object') return;
  try {
    const e = ledgerFacts(entry);
    if (e.kind === 'spend' && e.usd > 0) count('leeway.spend.usd', { tool: e.tool ?? 'other', chain: e.chain ?? 'unknown' }, e.usd);
    const span = als.getStore();
    if (span && !span.finished) { if (span.ledger.length < 32) span.ledger.push(e); return; }
    if (STANDALONE.has(e.kind)) enqueue(ledgerSpan(e));
  } catch { /* never breaks a write */ }
}
function ledgerFacts(x) {
  const kind = typeof x.kind === 'string' ? x.kind : typeof x.valueUsd === 'number' ? 'spend' : 'entry';
  return {
    seq: Number.isSafeInteger(x.seq) ? x.seq : null, kind: /^[a-z_]{1,40}$/.test(kind) ? kind : 'entry',
    usd: usd(x.valueUsd ?? x.usd), counterparty: counterpartyText(x.counterparty), approval: approvalText(x.approval),
    decision: x.decision === 'approve' || x.decision === 'deny' ? x.decision : null, tool: typeof x.tool === 'string' && /^[a-z0-9_]{1,24}$/.test(x.tool) ? x.tool : null,
    chain: chainText(x.chain ?? x.action?.chain), action: typeof x.action?.type === 'string' ? scrub(x.action.type, 32) : null,
    rules: Array.isArray(x.rules?.matched) ? x.rules.matched.slice(0, 16).map(ruleText) : [], reasons: Array.isArray(x.reasons) ? x.reasons.slice(0, 3) : typeof x.reason === 'string' ? [x.reason] : [],
    agentId: agentText(x.agentId), memo: S?.includeMemo && typeof x.memo === 'string' && x.memo ? scrub(x.memo, 200) : null,
  };
}

function resultOf(tool, res) {
  if (!DECISION_TOOLS.has(tool) || !res || !Array.isArray(res.content)) return null;
  const text = res.content.find((c) => c?.type === 'text')?.text;
  if (typeof text !== 'string' || text.length > 512 * 1024 || res.isError) return null;
  try { const o = JSON.parse(text); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}
const OUTCOME_OF_STATUS = { pending_approval: 'parked', blocked: 'denied', sent: 'paid', paid: 'paid', proposed: 'proposed', failed: 'failed', payment_failed: 'failed', partial: 'failed', free: 'ok' };
const OUTCOME_OF_DECISION = { allow: 'allowed', needs_approval: 'parked', deny: 'denied' };

function finishToolSpan(span, res, err, end, t1) {
  const tool = span.tool;
  const isError = Boolean(err) || Boolean(res?.isError);
  const out = resultOf(tool, res);
  const ev = span.evals.find((e) => !e.envOnly) ?? span.evals[0] ?? null; // the full decision (policy_explain also runs an env-only one)
  const spend = [...span.ledger].reverse().find((e) => e.kind === 'spend' || e.kind === 'mandate_used') ?? null;
  const asked = span.ledger.find((e) => e.kind === 'approval_requested') ?? null;
  const pol = out?.policy && typeof out.policy === 'object' ? out.policy : null;
  let decision = [pol?.decision, out?.decision].find((d) => DECISIONS.has(d)) ?? null;
  if (!decision && out?.status === 'pending_approval') decision = 'needs_approval';
  if (!decision && ev && DECISIONS.has(ev.decision)) decision = ev.decision;
  let outcome = isError ? 'error' : out ? (OUTCOME_OF_STATUS[out.status] ?? (DECISIONS.has(out.decision) && !out.status ? OUTCOME_OF_DECISION[out.decision] : null)) : null;
  if (!outcome && out && DRY_RUN.has(tool) && decision) outcome = OUTCOME_OF_DECISION[decision]; // simulate_tx, swap_quote: the preview's decision
  if (!outcome) outcome = isError ? 'error' : 'ok';
  const reasonsRaw = [pol?.reasons, out?.reasons, ev?.reasons].find((r) => Array.isArray(r) && r.length) ?? (typeof out?.reason === 'string' ? [out.reason] : []);
  const reasons = reasonsRaw.slice(0, 8).map((r) => scrub(typeof r === 'string' ? r : JSON.stringify(r), 200)).filter(Boolean);
  const codeSrc = [out?.reason, out?.verdict, ...reasonsRaw].find((r) => typeof r === 'string' && REASON_CODE.test(r));
  const rules = (ev?.rules?.length ? ev.rules : spend?.rules ?? []).map(ruleText);
  const approvalId = approvalText(out?.approval_id) ?? approvalText(tool === 'approval_status' ? out?.id : null) ?? spend?.approval ?? asked?.approval ?? null;
  const amount = spend?.usd ?? usd(ev?.valueUsd) ?? usd(out?.value_usd) ?? asked?.usd ?? null;
  const counterparty = counterpartyText(pol?.counterparty) ?? counterpartyText(ev?.counterparty) ?? spend?.counterparty ?? asked?.counterparty ?? null;
  const policyMs = span.evals.reduce((n, e) => n + e.ms, 0);
  const last = span.ledger.at(-1) ?? null;
  const attrs = [
    ['mcp.method.name', 'tools/call'], ['gen_ai.operation.name', 'execute_tool'], ['gen_ai.tool.name', tool],
    ['leeway.tool', tool], ['leeway.outcome', outcome],
    ['leeway.decision', decision], ['leeway.dry_run', DRY_RUN.has(tool) || null],
    ['leeway.action', ev?.action ? scrub(ev.action, 32) : spend?.action ?? null], ['leeway.chain', chainText(ev?.chain) ?? spend?.chain ?? null],
    ['leeway.amount_usd', amount], ['leeway.counterparty', counterparty],
    ['leeway.rules', rules.length ? rules : null], ['leeway.reasons', reasons.length ? reasons : null], ['leeway.reason_code', codeSrc ? REASON_CODE.exec(codeSrc)[1] : null],
    ['leeway.approval.id', approvalId], ['leeway.approval.status', tool === 'approval_status' && typeof out?.status === 'string' && /^[a-z_]{1,24}$/.test(out.status) ? out.status : null],
    ['leeway.agent.id', span.agentId ?? spend?.agentId ?? null],
    ['leeway.duration_ms', Math.round((t1 - span.t0) * 1000) / 1000], ['leeway.policy.duration_ms', span.evals.length ? Math.round(policyMs * 1000) / 1000 : null], ['leeway.policy.evaluations', span.evals.length || null],
    ['leeway.ledger.seq', last?.seq ?? null], ['leeway.ledger.memo', spend?.memo ?? null],
    ['leeway.idempotency.replayed', out?.idempotency?.state === 'replayed' || null], ['leeway.trace.parent', span.source],
  ];
  const events = span.ledger.map((e) => ({ name: 'leeway.ledger.append', time: end, attrs: ledgerAttrs(e) }));
  const status = isError ? { code: 2, message: scrub(err?.message ?? res?.content?.find?.((c) => c?.type === 'text')?.text ?? 'error', 200) } : null;
  count('leeway.tool.calls', { tool, outcome });
  if (decision) count('leeway.decisions', { tool, decision });
  enqueue({ traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId, traceState: span.traceState, name: `tools/call ${tool}`, kind: 2, start: span.start, end, attrs, events, status });
}
function ledgerAttrs(e) {
  return [
    ['leeway.ledger.seq', e.seq], ['leeway.ledger.kind', e.kind], ['leeway.amount_usd', e.usd], ['leeway.counterparty', e.counterparty],
    ['leeway.approval.id', e.approval], ['leeway.approval.decision', e.decision], ['leeway.tool', e.tool], ['leeway.chain', e.chain], ['leeway.action', e.action],
    ['leeway.rules', e.rules.length ? e.rules : null], ['leeway.reasons', e.reasons.length ? e.reasons.map((r) => scrub(r, 200)) : null], ['leeway.agent.id', e.agentId], ['leeway.ledger.memo', e.memo],
  ];
}
function ledgerSpan(e) {
  const t = nowNs();
  return { traceId: rid(16), spanId: rid(8), parentSpanId: null, traceState: null, name: `leeway.ledger ${e.kind}`, kind: 1, start: t, end: t, attrs: ledgerAttrs(e), events: [], status: null };
}

/* ---------------- counters ---------------- */
function count(name, labels, by = 1) {
  if (!active) return;
  let key = `${name}|${Object.entries(labels).map(([k, v]) => `${k}=${v}`).join('|')}`;
  if (!st.counters.has(key) && st.counters.size >= MAX_SERIES) { labels = { ...labels, tool: 'other' }; key = `${name}|${Object.entries(labels).map(([k, v]) => `${k}=${v}`).join('|')}`; }
  const c = st.counters.get(key) ?? { name, labels, value: 0 };
  c.value += by;
  st.counters.set(key, c);
}
const COUNTER_INFO = {
  'leeway.tool.calls': { unit: '{call}', description: 'MCP tool calls by tool and outcome', int: true },
  'leeway.decisions': { unit: '{decision}', description: 'Policy decisions by tool and decision', int: true },
  'leeway.spend.usd': { unit: 'USD', description: 'USD value recorded in the spend ledger by this process', int: false },
  'leeway.otel.spans.dropped': { unit: '{span}', description: 'Spans dropped because the export queue was full', int: true },
  'leeway.otel.export.errors': { unit: '{error}', description: 'Failed export requests (timeouts, refused connections, non-2xx answers)', int: true },
};

/* ---------------- queue and export ---------------- */
function enqueue(span) {
  if (!active) return;
  if (st.queue.length >= MAX_QUEUE) { st.dropped++; st.dirty = true; count('leeway.otel.spans.dropped', {}); return; }
  st.queue.push(span);
}
function countError(msg, state = st) {
  state.errors++;
  state.dirty = true;
  state.lastError = scrub(msg, 160);
  state.lastErrorAt = new Date().toISOString();
}

function attrValue(v) {
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map((x) => ({ stringValue: String(x) })) } };
  return { stringValue: String(v) };
}
const attrList = (pairs) => pairs.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([key, v]) => ({ key, value: attrValue(v) }));
function resource() {
  return { attributes: attrList([['service.name', S?.serviceName ?? 'leeway-mcp'], ['service.version', VERSION], ['telemetry.sdk.name', 'leeway-mcp'], ['telemetry.sdk.language', 'nodejs'], ['telemetry.sdk.version', VERSION]]) };
}
const SCOPE = { name: 'leeway-mcp', version: VERSION };
/** OTLP/HTTP JSON body for `spans` (exported for tests). */
export function encodeSpans(spans) {
  return JSON.stringify({ resourceSpans: [{ resource: resource(), scopeSpans: [{ scope: SCOPE, spans: spans.map((s) => ({
    traceId: s.traceId, spanId: s.spanId, ...(s.parentSpanId && { parentSpanId: s.parentSpanId }), ...(s.traceState && { traceState: s.traceState }),
    name: s.name, kind: s.kind, startTimeUnixNano: s.start, endTimeUnixNano: s.end, attributes: attrList(s.attrs),
    ...(s.events.length && { events: s.events.map((e) => ({ timeUnixNano: e.time, name: e.name, attributes: attrList(e.attrs) })) }),
    status: s.status ? { code: s.status.code, ...(s.status.message && { message: s.status.message }) } : { code: 0 },
  })) }] }] });
}
function encodeMetrics() {
  const now = nowNs();
  const byName = new Map();
  for (const c of st.counters.values()) { if (!byName.has(c.name)) byName.set(c.name, []); byName.get(c.name).push(c); }
  const metrics = [...byName].map(([name, cs]) => {
    const info = COUNTER_INFO[name] ?? { unit: '1', description: name, int: true };
    return { name, unit: info.unit, description: info.description, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: cs.map((c) => ({
      attributes: attrList(Object.entries(c.labels)), startTimeUnixNano: st.startNs, timeUnixNano: now, ...(info.int ? { asInt: String(Math.round(c.value)) } : { asDouble: Math.round(c.value * 1e6) / 1e6 }),
    })) } };
  });
  return JSON.stringify({ resourceMetrics: [{ resource: resource(), scopeMetrics: [{ scope: SCOPE, metrics }] }] });
}

// one POST, with a timeout; resolves {ok, status?, error?}, never rejects. No redirects are followed (http.request
// does not), no keep-alive socket outlives a request, the answer body is discarded.
function post(settings, url, body, timeoutMs) {
  return new Promise((resolve) => {
    let done = false, req = null;
    const fin = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { fin({ ok: false, error: `timeout after ${timeoutMs} ms` }); try { req?.destroy(); } catch { /* gone */ } }, timeoutMs);
    timer.unref?.();
    try {
      const mod = url.protocol === 'https:' ? https : http;
      req = mod.request(url, { method: 'POST', agent: false, headers: { ...settings.headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': `leeway-mcp/${VERSION}` } }, (res) => {
        res.on('data', () => {});
        res.on('end', () => fin(res.statusCode >= 200 && res.statusCode < 300 ? { ok: true, status: res.statusCode } : { ok: false, status: res.statusCode, error: `HTTP ${res.statusCode}` }));
        res.on('error', (e) => fin({ ok: false, error: e?.code || e?.message || 'response error' }));
      });
      req.on('error', (e) => fin({ ok: false, error: e?.code || e?.message || 'request error' }));
      req.end(body);
    } catch (e) { fin({ ok: false, error: e?.code || e?.message || 'request error' }); }
  });
}

// the outcome of one request, on the state that sent it (a request still running when stopOtel() resets the state
// never counts into the next one)
function settle(state, r, spans) {
  state.requests++;
  state.dirty = true;
  if (r.ok) { state.exported += spans; state.lastOkAt = new Date().toISOString(); state.backoffMs = 0; state.backoffUntil = 0; return true; }
  state.failed += spans;
  countError(r.error ?? 'export failed', state);
  if (state === st) count('leeway.otel.export.errors', {});
  state.backoffMs = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, state.backoffMs * 2));
  state.backoffUntil = Date.now() + state.backoffMs;
  return false;
}

/**
 * Sends one batch of queued spans (and the counters when due). One request at a time; while the exporter backs off
 * after a failure nothing is sent unless `force`. Never throws.
 */
export function flush({ force = false } = {}) {
  if (!active || !S) return Promise.resolve();
  const state = st, settings = S;
  if (state.inflight) return state.inflight;
  if (!force && Date.now() < state.backoffUntil) return Promise.resolve();
  const batch = state.queue.splice(0, BATCH);
  const metricsDue = state.counters.size > 0 && (force || Date.now() - state.metricsAt >= METRICS_MS);
  if (!batch.length && !metricsDue) { writeStatus(force); return Promise.resolve(); }
  const run = (async () => {
    try {
      let ok = true;
      if (batch.length) ok = settle(state, await post(settings, settings.tracesUrl, encodeSpans(batch), settings.timeoutMs), batch.length);
      if (ok && metricsDue) { state.metricsAt = Date.now(); settle(state, await post(settings, settings.metricsUrl, encodeMetrics(), settings.timeoutMs), 0); }
    } catch (e) { countError(e?.message ?? 'export failed', state); } finally { state.inflight = null; if (state === st) writeStatus(force); }
  })();
  state.inflight = run;
  return run;
}

/* ---------------- status (doctor) ---------------- */
/** This process's export counters, or null when it does not export. */
export function otelStats() {
  if (!active) return null;
  return { endpoint: S.endpoint, startedAt: st.startedAt, queued: st.queue.length, dropped: st.dropped, exported: st.exported, failed: st.failed, errors: st.errors, requests: st.requests, lastError: st.lastError, lastErrorAt: st.lastErrorAt, lastOkAt: st.lastOkAt, backoffMs: st.backoffMs, pid: process.pid };
}
/** Where the server writes its export counters for doctor: next to the ledger. */
export function otelStatusFile(env = process.env) {
  const ledgerFile = env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json');
  const logFile = env.LEEWAY_LEDGER_LOG || path.join(path.dirname(ledgerFile), path.basename(ledgerFile, path.extname(ledgerFile)) + '.jsonl');
  return path.join(path.dirname(logFile), 'otel-status.json');
}
// written only when something changed (a request, a drop, an error): at most every STATUS_EVERY_MS, at once after an
// error or when forced (the exit flush), so an idle server does not rewrite the file
function writeStatus(force = false) {
  if (!active || !st.dirty) return;
  const t = Date.now();
  if (!force && t - st.statusAt < STATUS_EVERY_MS && !(st.errors && st.lastErrorAt && Date.parse(st.lastErrorAt) > st.statusAt)) return;
  st.statusAt = t;
  st.dirty = false;
  try {
    const file = otelStatusFile();
    if (!fs.existsSync(path.dirname(file))) return;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...otelStats(), at: new Date(t).toISOString() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* best effort: doctor then shows the settings only */ }
}
/** The status a server wrote (doctor), or null. */
export function readOtelStatus(env = process.env) {
  try { const j = JSON.parse(fs.readFileSync(otelStatusFile(env), 'utf8')); return j && typeof j === 'object' ? j : null; } catch { return null; }
}

/** Test hooks. */
export const _otelInternals = { st: () => st, settings: () => S, encodeMetrics, ledgerFacts };
