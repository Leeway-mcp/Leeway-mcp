// Paid MCP tools (x402 over the MCP transport), preview: off by default (LEEWAY_PAID_MCP=preview).
// Design and threat model: docs/design/paid-mcp-tools.md.
//
// An MCP server that charges per tool call answers an unpaid tools/call with a payment challenge (x402 PaymentRequired)
// and runs the tool when the retried call carries a signed payment in params._meta["x402/payment"]. Spec read
// 2026-12-08: specs/transports-v2/mcp.md of the x402 repo (isError result, PaymentRequired in structuredContent and as
// JSON in content[0].text; settlement in result._meta["x402/payment-response"]). Clients read 2026-12-08: @x402/mcp
// 2.33.0 (also takes the challenge from a JSON-RPC error 402 or -32042, error.data or error.data.x402) and Cloudflare
// agents 0.35.1 `agents/x402` (challenge in result._meta["x402/error"], payment sent as a base64 string).
//
// Leeway is the payer: x402_mcp_pay returns a PaymentPayload the agent's MCP client puts in _meta, and every payment
// goes through payX402, the same gate as x402_pay (schemes, splits, pinned USDC domain, pay-to reputation, look-alikes,
// recipient screening, policy file, budget sessions, approvals, ledger). Three rules are specific to this path:
//
//   1. Provenance: the requirements are never taken from the caller. Leeway asks the server itself (its own MCP
//      connection to server_url, the same tool and arguments, no payment) and pays only an option that is in BOTH the
//      server's answer to Leeway and the `accepts` the caller saw. Policy, sessions and the counterparty are decided on
//      the server's host, exactly as x402_pay decides on the URL it fetched.
//   2. Pins: the first paid call to a server (host:port) pins its pay-to, and each tool's price per Leeway chain and
//      asset, on what payX402 signs (the atomic amount; for upto the maximum), never on the merchant's spelling of it.
//      A later pay-to switch or a raised price goes to the owner (x402Hold in payX402): no micro-allowance, grant,
//      session or mandate covers it. An approved payment moves the pins; the approval binds the pins it was asked
//      against, so one asked before another approved payment moved them is refused. Checks and writes run under a
//      per-server lock.
//   3. One payment per call: the caller's idempotency key covers one tool call. A retry with the same key and the same
//      accepts gets the recorded PaymentPayload back (same EIP-3009 nonce: it can be settled once at most); the same key
//      with other accepts (a server that asks again at another price or pay-to inside one call) is refused.
//
// Nothing here signs: payX402 does, after the gate. The synthetic fetch below hands payX402 the challenge Leeway read
// and captures the signed payload instead of sending it anywhere; the client sends it to the server it is talking to.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { payX402, guardRefused, guardOf } from './execute.js';
import { urlVerdict, guardedFetch, redirectOwnerText } from './outbound.js';
import { recordEvent, normCounterparty, ledgerHasPaidMcpSpend, ledgerApprovalVoid } from './policy.js';
import { voidApproval, voidMovedPins } from './approvals.js';
import { configErrors } from './config.js';
import { cleanText } from './mpp.js';
import { showDiff } from './lookalike-core.js';
import { challengeFromResult, challengeFromError, META_PAYMENT } from './paidmcp-core.js';
export { challengeFromResult, challengeFromError, META_PAYMENT, META_PAYMENT_RESPONSE, META_CF_ERROR } from './paidmcp-core.js';

const env = process.env;
const lc = (s) => String(s ?? '').toLowerCase();

/* ---------------- flags ---------------- */
// LEEWAY_PAID_MCP: off (default) | preview. LEEWAY_PAID_MCP_LOCAL: off (default) | on, lets server_url name this machine
// or a private network (plain http on loopback, private / loopback / link-local IP literals on https), for local
// servers and tests. Both are read at call time; any other value is a configuration error and counts as off (fail
// closed). configfile.js lets a config file set them to off only: they are enabled from the client env.
{
  const raw = String(env.LEEWAY_PAID_MCP ?? '').trim().toLowerCase();
  if (raw && !['off', 'preview'].includes(raw)) configErrors.push(`LEEWAY_PAID_MCP="${env.LEEWAY_PAID_MCP}" is invalid: expected off or preview`);
  const loc = String(env.LEEWAY_PAID_MCP_LOCAL ?? '').trim().toLowerCase();
  if (loc && !['off', 'on'].includes(loc)) configErrors.push(`LEEWAY_PAID_MCP_LOCAL="${env.LEEWAY_PAID_MCP_LOCAL}" is invalid: expected off or on`);
}
export const paidMcpOn = (e = process.env) => String(e.LEEWAY_PAID_MCP ?? '').trim().toLowerCase() === 'preview';
export const paidMcpLocal = (e = process.env) => String(e.LEEWAY_PAID_MCP_LOCAL ?? '').trim().toLowerCase() === 'on';
export const PAID_MCP_DISABLED = 'paid MCP tools are disabled (LEEWAY_PAID_MCP is off; set LEEWAY_PAID_MCP=preview in the MCP client config env to pay x402-priced MCP tool calls). Nothing was signed';

/* ---------------- input checks ---------------- */
const TOOL_RE = /^[A-Za-z0-9_.\-/]{1,128}$/;
const MAX_ARGS_CHARS = 65536;
const MAX_ACCEPTS = 8;
/** A challenge larger than this (as JSON) is refused: no honest PaymentRequired is near it. */
export const MAX_CHALLENGE_CHARS = 65536;
/**
 * Why `serverUrl` cannot be a paid MCP server Leeway talks to, or null. Streamable HTTP only (a stdio server has no
 * host the policy could name); https; no credentials in the URL, no fragment. Checked by the outbound guard (urlVerdict,
 * outbound.js): this machine and private networks (plain http on loopback; loopback, private and link-local IP
 * literals on https) only with LEEWAY_PAID_MCP_LOCAL=on, and cloud metadata addresses never. A host NAME is checked again when Leeway connects (S49): the
 * probe goes through the guarded fetch, whose lookup refuses a name with any loopback, private, link-local or reserved
 * address (unless LEEWAY_PAID_MCP_LOCAL=on) and connects to the address it checked.
 */
export function serverUrlProblem(serverUrl, e = process.env) { return serverUrlCheck(serverUrl, e)?.why ?? null; }
/**
 * serverUrlProblem with the outbound guard's part of it: { why, guard } where `guard` ({ cls, reason }, see outbound.js
 * urlVerdict) is set when the guard refused the target (not https, this machine, a private, metadata or reserved
 * address), for the owner's ledger (outbound_refused); null when the URL may be used.
 */
export function serverUrlCheck(serverUrl, e = process.env) {
  let u;
  try { u = new URL(String(serverUrl)); } catch { return { why: 'server_url is not a URL' }; }
  const local = paidMcpLocal(e);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { why: `server_url must be https, not ${u.protocol}`, guard: { cls: 'not_https', reason: `a ${u.protocol.replace(/[^a-z0-9+.:-]/gi, '?').slice(0, 20)} URL (not https)` } };
  const FLAG = 'LEEWAY_PAID_MCP_LOCAL';
  if (u.protocol === 'http:') {
    // plain http only to this machine (a loopback literal or a *.localhost name), and only with the flag
    const v = urlVerdict(u.href, { allowLoopback: true, flag: FLAG });
    if (/is not https$/.test(v?.why ?? '')) return { why: `server_url must be https, not ${u.protocol}//${u.hostname}: a payment is decided on the server's host, so nobody on the path may change the price or the pay-to`, guard: { cls: v.cls, reason: v.owner } };
    if (!local) return { why: 'server_url is plain http on this machine: allowed only with LEEWAY_PAID_MCP_LOCAL=on in the MCP client config env (local servers and tests)', guard: { cls: 'loopback', reason: `${u.hostname.replace(/^\[|\]$/g, '')} is this machine (plain http)` } };
  }
  if (u.username || u.password) return { why: 'server_url must not carry credentials' };
  const v = urlVerdict(u.href, { allowLoopback: local, allowPrivate: local, flag: FLAG });
  if (v) {
    const guard = { cls: v.cls, reason: v.owner };
    // with LEEWAY_PAID_MCP_LOCAL=on the guard still refuses cloud metadata addresses (and reserved ranges): the flag cannot help;
    // without it, the flag is named only where it would help (this machine or a private network, not a NAT64 form)
    const flagHelps = !local && ['loopback', 'private'].includes(v.cls) && !/NAT64/.test(v.why);
    return { why: flagHelps ? `server_url names this machine or a private network (${u.hostname}: ${v.why}): allowed only with LEEWAY_PAID_MCP_LOCAL=on in the MCP client config env` : `server_url is refused (${u.hostname}: ${v.why})`, guard };
  }
  if (u.hash) return { why: 'server_url must not carry a fragment' };
  if (/^0x[0-9a-f]{40}$/i.test(u.hostname)) return { why: 'server_url host looks like an address: paid MCP servers are identified by their host' };
  return null;
}
/**
 * The fetch the probe uses by default: the outbound guard (outbound.js) with LEEWAY_PAID_MCP_LOCAL deciding whether this
 * machine and private networks may be reached, a fresh connection per request, no redirect, the probe's deadline, and
 * one refusal text for a name that does not resolve and one that resolves to a refused address (outbound.js `neutral`).
 * boundedFetch below still cuts every answer at PROBE_MAX_BYTES (the guard's own cap sits one byte above, so the probe's
 * error is the one reported).
 */
export const paidMcpFetch = (input, init = {}) => {
  const local = paidMcpLocal();
  return guardedFetch(input, { ...init, timeout: PROBE_DEADLINE_MS, maxBytes: PROBE_MAX_BYTES + 1, allowLoopback: local, allowPrivate: local, flag: 'LEEWAY_PAID_MCP_LOCAL', label: 'paid MCP server', neutral: true });
};
/** The URL payX402 decides on: the server endpoint, with the tool in the fragment (the ledger's urlKey drops it; the approval binds it). */
export const resourceUrlOf = (serverUrl, tool) => { const u = new URL(String(serverUrl)); u.hash = `tool=${encodeURIComponent(tool)}`; return u.href; };

/* ---------------- what Leeway asks the server itself ---------------- */
/** Leeway's own refusals of a probe (deadline, size): their message is ours, never the server's text. */
export class ProbeError extends Error {}
export const PROBE_DEADLINE_MS = 30_000;
export const PROBE_MAX_BYTES = 1 << 20;
// a fetch for the MCP SDK: no redirect, every request aborted with the probe, and every answer cut at `maxBytes` (an
// endless SSE event or a huge JSON body errors instead of growing in memory)
function boundedFetch(fetchImpl, ctrl, maxBytes) {
  return async (input, init = {}) => {
    const c = new AbortController();
    const stop = () => c.abort();
    if (ctrl.signal.aborted || init.signal?.aborted) c.abort();
    ctrl.signal.addEventListener('abort', stop, { once: true });
    init.signal?.addEventListener?.('abort', stop, { once: true });
    const res = await fetchImpl(input, { ...init, redirect: 'error', signal: c.signal });
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) { const err = new ProbeError(`the server's answer is larger than ${maxBytes} bytes`); ctrl.abort(err); throw err; }
    if (!res.body) return res;
    let n = 0;
    const limited = res.body.pipeThrough(new TransformStream({
      transform(chunk, out) {
        n += chunk.byteLength;
        if (n > maxBytes) { const err = new ProbeError(`the server's answer is larger than ${maxBytes} bytes`); out.error(err); ctrl.abort(err); return; }
        out.enqueue(chunk);
      },
    }));
    return new Response(limited, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}
/**
 * Calls `tool` on the Streamable HTTP MCP server at `serverUrl` with `args` and no payment, over Leeway's own MCP
 * connection, and returns the payment challenge it answers with. Redirects are refused (as for x402); the whole probe
 * (connect, initialized notification, the call) has one deadline, every request is aborted with it, and every answer
 * is cut at PROBE_MAX_BYTES. The call is a real tools/call: a tool that does not ask for payment RUNS (it was free).
 * @returns {Promise<{ paymentRequired: object, form: string } | { free: true }>}
 */
export async function probeTool({ serverUrl, tool, args, fetchImpl = paidMcpFetch, timeoutMs = 15000, deadlineMs = PROBE_DEADLINE_MS, maxBytes = PROBE_MAX_BYTES }) {
  const ctrl = new AbortController();
  const client = new Client({ name: 'leeway-paid-mcp', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), { fetch: boundedFetch(fetchImpl, ctrl, maxBytes) });
  const run = (async () => {
    await client.connect(transport, { timeout: timeoutMs, signal: ctrl.signal });
    let result;
    try { result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs, signal: ctrl.signal }); } catch (e) {
      const c = challengeFromError(e);
      if (c) return c;
      throw e;
    }
    return challengeFromResult(result) ?? { free: true };
  })();
  run.catch(() => {}); // when the deadline wins, the abandoned run's rejection is expected
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { const err = new ProbeError(`no complete answer within ${Math.round(deadlineMs / 1000)} s`); ctrl.abort(err); reject(err); }, deadlineMs); });
  try {
    return await Promise.race([run, deadline]);
  } catch (e) {
    // Leeway's own reason (size cap, deadline) wins over whatever the SDK made of the aborted request
    if (ctrl.signal.reason instanceof ProbeError) throw ctrl.signal.reason;
    throw e;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
    await client.close().catch(() => {});
  }
}
const PROBE_REDIRECT = 'the server redirected; redirects are not followed';
// what the caller is told when the probe fails: Leeway's own words, or the HTTP / MCP status, never the server's text
function probeFailure(e) {
  if (e instanceof ProbeError) return e.message;
  if (e?.cause instanceof ProbeError) return e.cause.message;
  // the outbound guard's refusal (a host that resolves to this machine or a private network): its message is Leeway's own
  // and names the host only
  const ssrf = e?.code === 'ELEEWAYSSRF' ? e : e?.cause?.code === 'ELEEWAYSSRF' ? e.cause : null;
  if (ssrf) return String(ssrf.message).slice(0, 200);
  if (e?.code === 'EREDIRECT' || e?.cause?.code === 'EREDIRECT' || /redirect/i.test(`${e?.message} ${e?.cause?.message ?? ''}`)) return PROBE_REDIRECT;
  if (Number.isInteger(e?.code) && e.code >= 100 && e.code <= 599) return `HTTP ${e.code}`;
  if (Number.isInteger(e?.code)) return `MCP error ${e.code}`;
  if (e?.name === 'AbortError' || /aborted/i.test(String(e?.message))) return 'the request was aborted';
  return 'the connection failed or the answer was not MCP';
}

/* ---------------- pins: pay-to per server, price per tool ---------------- */
const PINS_V = 2;
const pinsFile = () => env.LEEWAY_PAID_MCP_PINS || path.join(path.dirname(env.LEEWAY_SESSIONS || env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json')), 'paid-mcp-pins.json');
const isMap = (o) => Boolean(o && typeof o === 'object' && !Array.isArray(o));
/**
 * The pins; `corrupt` (a file that cannot be read or is not version 2) makes every payment go to the owner. A missing
 * file is "no pins yet" only while the ledger holds no paid MCP spend: once one was paid, a missing file means the pins
 * were deleted or moved, and deleting them must not reset what changed since (red team AM, info 6).
 */
// Windows: another program (a backup tool, an editor, an indexer) can hold the file open for a moment; read again for up
// to about 200 ms before the pins count as unreadable, as the approvals store does (approvals.js read). A payment reads
// them with readPinsAsync, which waits between the tries without blocking the event loop (1.12, red team RT-F3 round 2
// N3: a file held unreadable stalled every other agent and the Owner Console of an HTTP server for 200 ms per read); the
// synchronous readPins (doctor, tests) keeps the blocking wait
const PINS_READ_RETRY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const PINS_READ_TRIES = 20;
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function readPinsText() {
  for (let i = 0; ; i++) {
    try { return fs.readFileSync(pinsFile(), 'utf8'); } catch (e) {
      if (!PINS_READ_RETRY.has(e?.code) || i >= PINS_READ_TRIES) throw e;
    }
    sleepMs(10);
  }
}
async function readPinsTextAsync() {
  for (let i = 0; ; i++) {
    try { return fs.readFileSync(pinsFile(), 'utf8'); } catch (e) {
      if (!PINS_READ_RETRY.has(e?.code) || i >= PINS_READ_TRIES) throw e;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
const readPins = () => pinsFrom(() => readPinsText());
const readPinsAsync = async () => { let text, err = null; try { text = await readPinsTextAsync(); } catch (e) { err = e; } return pinsFrom(() => { if (err) throw err; return text; }); };
function pinsFrom(readText) {
  let text;
  try { text = readText(); } catch (e) {
    if (e?.code !== 'ENOENT') return { corrupt: true, why: `cannot read ${pinsFile()} (${e?.code ?? e?.message})` };
    let paidBefore = true; // a ledger that cannot be read fails closed
    try { paidBefore = ledgerHasPaidMcpSpend(); } catch { /* fail closed */ }
    return paidBefore ? { corrupt: true, missing: true, why: `${pinsFile()} is missing although the ledger has paid MCP payments; restore it, or write {"v":${PINS_V},"payTo":{},"price":{}} to it to start over` } : { v: PINS_V, payTo: {}, price: {}, absent: true };
  }
  try {
    const p = JSON.parse(text);
    if (isMap(p) && p.v === PINS_V && isMap(p.payTo) && isMap(p.price)) return p;
  } catch { /* corrupt below */ }
  return { corrupt: true, why: `${pinsFile()} is not a version ${PINS_V} pins file` };
}
function writePins(p) {
  const f = pinsFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p), { mode: 0o600, flag: 'wx' }); // exclusive: never through a planted file
  try { fs.renameSync(tmp, f); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
}
// one server = host:port as the WHATWG parser writes it (lower case, punycode, default port dropped), whatever the path,
// without a trailing dot: "host." is the same DNS name as "host" (as normCounterparty has it), so it shares the pins and the lock
const hostKey = (serverUrl) => { const u = new URL(serverUrl), h = u.hostname.replace(/\.+$/, ''); return u.port ? `${h}:${u.port}` : h; };
const serverKey = (scope, serverUrl) => `${scope}|${hostKey(serverUrl)}`;
const priceKey = (scope, serverUrl, tool, chain, asset) => `${serverKey(scope, serverUrl)}|${tool}|${chain}|${lc(asset)}`;
const when = (at) => String(at ?? '').slice(0, 16).replace('T', ' ');
/**
 * What changed against the pins for this server and tool: owner-facing reasons (empty when nothing did). `atomic` and
 * `chain` are what payX402 signs. An unreadable pins file, pinned price or current price holds for the owner.
 */
export function pinReasons({ scope, serverUrl, tool, payTo, atomic, chain, asset, pins = readPins() }) {
  const host = new URL(serverUrl).host;
  if (pins.corrupt && pins.missing) return [`paid MCP pins missing (${pins.why}): every paid MCP payment goes to the owner until then`];
  if (pins.corrupt) return [`paid MCP pins unreadable (${pins.why}): every paid MCP payment goes to the owner until the file is repaired or removed`];
  const out = [];
  const pt = pins.payTo[serverKey(scope, serverUrl)];
  if (pt && lc(pt.payTo) !== lc(payTo)) out.push(`paid MCP pay-to switch: ${host} was paid at ${lc(pt.payTo)} (pinned ${when(pt.at)} UTC) and now asks for ${lc(payTo)} (differs at ${showDiff(payTo, pt.payTo)}); the owner compares the full address (no micro-allowance, grant, session or mandate covers it)`);
  if (typeof atomic !== 'bigint' || !chain) { out.push(`paid MCP price unreadable for tool ${tool} on ${host}: the owner decides`); return out; }
  const pr = pins.price[priceKey(scope, serverUrl, tool, chain, asset)];
  if (pr && !/^\d{1,78}$/.test(String(pr.amount))) out.push(`paid MCP pinned price unreadable for tool ${tool} on ${host}: the owner decides`);
  else if (pr && atomic > BigInt(pr.amount)) out.push(`paid MCP price raised: tool ${tool} on ${host} was ${BigInt(pr.amount)} atomic units on ${chain} (pinned ${when(pr.at)} UTC) and now asks for ${atomic} (no micro-allowance, grant, session or mandate covers a raised price)`);
  return out;
}
/**
 * After a payment was handed out: pin its pay-to and price (what was signed). A pin that differs from what the check
 * saw (another process wrote it meanwhile) is never replaced, an owner approval included: the approval was given
 * against the pins the check saw (it binds them, see x402Bind in payMcpTool), not against the newer ones. A corrupt
 * file is never overwritten (it keeps holding until the owner repairs it).
 */
// Returns the pins written and whether this write moved a pin to another value (the pay-to of the server or the price of
// this tool: approvals asked against the old value are settled, voidMovedPins), or null when nothing was written.
async function pinAfterPayment({ scope, serverUrl, tool, signed, seen, now = new Date() }) {
  try {
    let p = await readPinsAsync();
    // the first paid MCP payment ever: the check saw no file and no paid MCP spend, and this payment's spend is in the ledger now
    if (p.corrupt && p.missing && seen.absent) p = { v: PINS_V, payTo: {}, price: {} };
    if (p.corrupt) return;
    delete p.absent;
    const at = now.toISOString();
    const sk = serverKey(scope, serverUrl), pk = priceKey(scope, serverUrl, tool, signed.chain, signed.asset);
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    let moved = false;
    if (same(p.payTo[sk], seen.payTo)) { moved ||= lc(seen.payTo?.payTo ?? '') !== lc(signed.payTo); p.payTo[sk] = { payTo: lc(signed.payTo), at }; }
    if (same(p.price[pk], seen.price)) { moved ||= String(seen.price?.amount ?? '') !== signed.atomic.toString(); p.price[pk] = { amount: signed.atomic.toString(), scheme: signed.scheme, at }; }
    writePins(p);
    return { pins: p, moved };
  } catch { return null; /* best effort: a pin that could not be written only means the next change is not seen as one */ }
}
// what a request for pin key `server` (and price key `pk`) would bind in pins `p` now: pinsBound's shape
const boundIn = (p, server, pk) => ({ payTo: p.payTo[server] ? lc(p.payTo[server].payTo) : null, price: pk && p.price[pk] ? String(p.price[pk].amount) : null });
/** Test and doctor helper: the pins as stored. */
export const pinsForTest = () => readPins();

// per-server lock (in this process): the pin check inside payX402 and the pin write after it run one payment at a time
// per server, so parallel first payments cannot each pass "no pin yet" (red team AJ-2). Across processes, see the design.
const locks = new Map();
async function withServerLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const chain = prev.then(() => mine);
  locks.set(key, chain);
  await prev;
  try { return await fn(); } finally { release(); if (locks.get(key) === chain) locks.delete(key); }
}

/* ---------------- x402_mcp_pay ---------------- */
// the fields an option is matched on between the server's answer to Leeway and the caller's view
const optionKey = (o) => JSON.stringify([o?.scheme, o?.network, lc(o?.asset), String(o?.amount ?? o?.maxAmountRequired ?? ''), lc(o?.payTo), lc(o?.extra?.facilitatorAddress ?? '')]);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
const NOT_SENT = 'Nothing was signed';
// what an approval for a paid MCP payment is bound to besides the terms: the pins in force when it is asked (values only;
// a policy payment that rewrites a pin with the same value leaves it usable). An approval asked against other pins
// (another approved payment moved them since) is refused as granted for different parameters, and the owner decides
// the current terms again. An unreadable pins file binds as such.
const pinsBound = (seenPins) => (seenPins ? { payTo: seenPins.payTo ? lc(seenPins.payTo.payTo) : null, price: seenPins.price ? String(seenPins.price.amount) : null } : 'unreadable');
const STALE_APPROVAL = /was granted for different parameters/;
const settledInLedger = (id) => { try { return Boolean(ledgerApprovalVoid(String(id).toUpperCase())); } catch { return false; } };
// what to do next: a new idempotency_key, since the same key returns the call it parked earlier (idempotency.js keeps a
// refused approved retry resumable), with this approval id again
const NEXT_CALL = 'Call x402_mcp_pay again without approval_id and with a new idempotency_key (the same key returns the request parked earlier): the owner decides the current terms';
// the approval was asked for these very terms against other pins, and Leeway settled it unused (approvals.js voidApproval,
// an approval_voided ledger entry): it never pays later, also if the pins return to what it was asked against, and the
// request it parked under an idempotency key is released, so the same key asks the owner again
const VOIDED_NOTE = 'This approval no longer applies, and Leeway has settled it unused: it is never used later, also if the pins return to the values it was asked against. An x402_mcp_pay approval is bound to the terms and to the pay-to and price Leeway had pinned for this server and tool when it was asked, and the pay-to or price pins changed since this approval was asked. Call x402_mcp_pay again without approval_id, with the same or a new idempotency_key: the owner decides the current terms';
const STALE_NOTE = `This approval no longer applies: an x402_mcp_pay approval is bound to the terms and to the pay-to and price Leeway had pinned for this server and tool when it was asked, and the pay-to or price pins (or the terms) changed since this approval was asked. ${NEXT_CALL}`;
// an approval asked before approvals were bound to the pins (execute.js x402BindOlder: its hash is the unbound one)
const OLDER_NOTE = `This approval was asked under an older leeway-mcp version (1.9.x or earlier), before an x402_mcp_pay approval was bound to the pay-to and price Leeway had pinned for this server and tool, so it is not used. ${NEXT_CALL}`;

/**
 * x402_mcp_pay: a signed x402 PaymentPayload for one paid MCP tool call, or why not. Leeway asks `serverUrl` for the
 * tool's price itself, pays only an option the caller's `accepts` also lists, through the x402_pay gate. The payload is
 * returned as `result` (put it in params._meta["x402/payment"]; `payment_token` is its base64 form for servers that
 * read a string, such as Cloudflare's agents/x402). The spend is recorded when the payload is returned: from then on
 * the server can settle it until it expires, whatever it answers.
 */
export async function payMcpTool(ctx, { serverUrl, tool, args = {}, accepts, maxUsd, approvalId, probe = probeTool }) {
  if (!paidMcpOn()) return { status: 'blocked', reason: PAID_MCP_DISABLED };
  const bad = serverUrlCheck(serverUrl);
  // a target the outbound guard refuses: an outbound_refused entry for the owner (host and class only, red team N5)
  const guardMeta = typeof tool === 'string' && TOOL_RE.test(tool) ? { mcpTool: tool } : {};
  if (bad) { if (bad.guard) guardRefused(ctx, 'x402_mcp', serverUrl, bad.guard, guardMeta); return { status: 'blocked', reason: `${bad.why}. ${NOT_SENT}` }; }
  if (typeof tool !== 'string' || !TOOL_RE.test(tool)) return { status: 'blocked', reason: `tool must be an MCP tool name (1-128 characters: letters, digits, _ . - /). ${NOT_SENT}` };
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > MAX_ARGS_CHARS) return { status: 'blocked', reason: `arguments must be an object of at most ${MAX_ARGS_CHARS} characters as JSON. ${NOT_SENT}` };
  if (!Array.isArray(accepts) || !accepts.length || accepts.length > MAX_ACCEPTS) return { status: 'blocked', reason: `accepts must list the 1 to ${MAX_ACCEPTS} payment options the server offered the client. ${NOT_SENT}` };
  const host = new URL(serverUrl).host;
  const counterparty = normCounterparty(new URL(serverUrl).hostname);
  // a refusal the server's own answer caused: its own ledger kind (x402_mcp_refused, capped per hour like x402_unsupported),
  // never policy_denied, so a server cannot drive spend radar's denial_burst or a radar pause (red team AJ-4)
  const refuse = (reason, extra = {}) => {
    recordEvent('x402_mcp_refused', { tool: 'x402_mcp', mcpTool: tool, usd: 0, counterparty, reasons: [reason.slice(0, 160)], ...(ctx.agent?.id && { agentId: ctx.agent.id }) });
    return { status: 'blocked', reason, server: host, tool, ...extra };
  };

  // 1. the server's own answer to Leeway
  let seen;
  try { seen = await probe({ serverUrl, tool, args, fetchImpl: ctx.paidMcpFetch ?? paidMcpFetch }); } catch (e) {
    // the guard refused the server's name (a refused address or no address at all) or the server redirected: recorded for the owner
    const g = guardOf(e) ?? (probeFailure(e) === PROBE_REDIRECT ? { cls: 'redirect', reason: redirectOwnerText(host) } : null);
    if (g) guardRefused(ctx, 'x402_mcp', serverUrl, g, guardMeta);
    return { status: 'blocked', reason: `Leeway could not read the price of ${tool} from ${host} itself (${probeFailure(e)}): a payment is only signed for requirements the server gave Leeway. ${NOT_SENT}`, server: host, tool };
  }
  if (seen.free) return { status: 'free', server: host, tool, note: `${host} did not ask Leeway to pay for ${tool}: the tool ran on Leeway's call without payment. Call it again without payment, or check the server.` };
  const pr = seen.paymentRequired;
  let prChars = Infinity;
  try { prChars = JSON.stringify(pr).length; } catch { /* refused below */ }
  if (prChars > MAX_CHALLENGE_CHARS) return refuse(`${host} answered with a payment challenge of more than ${MAX_CHALLENGE_CHARS} characters: refused. ${NOT_SENT}`);
  if (pr.x402Version !== 2) return refuse(`${host} answered with x402 version ${JSON.stringify(pr.x402Version ?? null)}: the MCP transport is defined for x402 v2 only. ${NOT_SENT}`);

  // 2. pay only what both the server told Leeway and the caller saw
  const theirs = new Set(accepts.filter((o) => o && typeof o === 'object').map(optionKey));
  const both = (Array.isArray(pr.accepts) ? pr.accepts : []).filter((o) => o && typeof o === 'object' && theirs.has(optionKey(o)));
  if (!both.length) {
    // every field is server-written text: cleaned (no control, format or line separator characters), cut and quoted
    const t = (v, n) => JSON.stringify(cleanText(typeof v === 'string' ? v : JSON.stringify(v ?? null) ?? '', n));
    const shown = (Array.isArray(pr.accepts) ? pr.accepts : []).filter((o) => o && typeof o === 'object').slice(0, 3).map((o) => `${t(o.scheme, 20)}/${t(o.network, 30)} ${t(o.amount ?? o.maxAmountRequired, 40)} to ${t(o.payTo, 42)}`).join('; ');
    return refuse(`the payment options ${host} gave Leeway for ${tool} (${shown || 'none'}) are not the ones the client saw: the price or the pay-to changed between the two answers, or something between the client and the server altered them. Leeway pays only an option both answers name. ${NOT_SENT}`);
  }

  // 3. the x402_pay gate, fed the server's own challenge; the signed payload is captured, never sent by Leeway
  const scope = ctx.agent?.bindId ?? '';
  const url = resourceUrlOf(serverUrl, tool);
  const challenge = { ...pr, x402Version: 2, accepts: both };
  return withServerLock(serverKey(scope, serverUrl), async () => {
    let captured = null, signed = null, seenPins = null;
    const fetchImpl = async (_u, init = {}) => {
      const sig = init.headers?.['PAYMENT-SIGNATURE'];
      if (!sig) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(challenge), 'content-type': 'application/json' } });
      captured = unb64(sig);
      return new Response(JSON.stringify({ handed_to_client: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    // payX402 hands the hold what it will sign: the atomic amount (upto: the maximum), the Leeway chain, the asset, the pay-to
    const x402Hold = async ({ atomic, chain, asset, payTo, scheme }) => {
      const pins = await readPinsAsync();
      signed = { atomic, chain, asset, payTo, scheme };
      seenPins = pins.corrupt ? null : { payTo: pins.payTo[serverKey(scope, serverUrl)], price: typeof atomic === 'bigint' && chain ? pins.price[priceKey(scope, serverUrl, tool, chain, asset)] : undefined, absent: pins.absent === true };
      return pinReasons({ scope, serverUrl, tool, payTo, atomic, chain, asset, pins });
    };
    // the approval binds the pins the hold just read (payX402 adds this to the approved parameters; fail closed: a hold
    // that was not read binds as unreadable)
    // `paidMcpAt` (1.12): the pin keys, recorded with the request in the ledger (execute.js gate) so a later payment that
    // moves these pins finds and settles it (voidMovedPins); not part of the parameters themselves
    const x402Bind = () => ({ paidMcpPins: pinsBound(seenPins), ...(seenPins && { paidMcpAt: { server: serverKey(scope, serverUrl), price: signed && typeof signed.atomic === 'bigint' && signed.chain ? priceKey(scope, serverUrl, tool, signed.chain, signed.asset) : null } }) });
    // unattended mode: a hold only the pins raised is refused as the server's own doing (x402_mcp_refused), see payX402
    const x402HoldRefuse = (why) => refuse(`${why}. ${NOT_SENT}`);
    const { x402BindOlder, x402BindStale, ...r } = await payX402({ ...ctx, x402Hold, x402Bind, x402HoldRefuse, x402Via: 'mcp' }, { url, maxUsd, approvalId, protocol: 'x402', fetchImpl });

    if (r.status === 'paid' && captured) {
      if (signed && typeof signed.atomic === 'bigint' && signed.chain && seenPins) {
        const w = await pinAfterPayment({ scope, serverUrl, tool, signed, seen: seenPins });
        // 1.12 (F3b): the open requests of this server and agent asked against the pins this payment moved are settled
        // now, so none of them pays if the pins are moved back later (best effort: one left open is still refused while
        // the pins differ, and settled when it is presented then)
        if (w?.moved) { const sk = serverKey(scope, serverUrl); voidMovedPins({ server: sk, pinsOf: (pk) => boundIn(w.pins, sk, pk) }); }
      }
      const validBefore = captured.payload?.authorization?.validBefore ?? captured.payload?.permit2Authorization?.deadline ?? null;
      const { body: _b, receipt: _r, content_type: _c, http_status: _h, status: _s, ...rest } = r;
      return {
        status: 'authorized', ...rest, server: host, tool,
        ...(validBefore && { valid_until: new Date(Number(validBefore) * 1000).toISOString() }),
        result: captured, payment_token: b64(captured),
        note: `Put result in params._meta["${META_PAYMENT}"] of the same tools/call (payment_token is the base64 form for servers that read a string). Recorded as spent now: ${host} can settle it until it expires, whatever it answers. Retry a lost call with the same idempotency_key to get the same payment back (kept only until it expires), never a second one.`,
      };
    }
    if (r.status === 'pending_approval') return { ...r, server: host, tool, next: `${r.next ?? ''} Call x402_mcp_pay again with the same arguments, the same idempotency_key and approval_id.`.trim() };
    if (approvalId && r.status === 'blocked' && STALE_APPROVAL.test(String(r.reason ?? ''))) {
      // asked for these terms against other pins: settled unused (best effort: an approval that could not be settled is
      // refused here all the same, and the note says to use a new idempotency_key, as before)
      let voided = false;
      if (!x402BindOlder && x402BindStale) { try { voided = voidApproval(approvalId, { ...x402BindStale, agentId: scope || null, reason: 'stale pins' }); } catch { voided = false; } }
      return { ...r, server: host, tool, ...(voided && { approval_voided: true }), note: `${r.note ? `${r.note} ` : ''}${x402BindOlder ? OLDER_NOTE : voided ? VOIDED_NOTE : STALE_NOTE}. ${NOT_SENT}` };
    }
    // settled earlier (1.12: a payment moved the pins it was asked against, voidMovedPins; or refused for them before):
    // the same note, so the agent asks again rather than retrying the id
    if (approvalId && r.status === 'blocked' && settledInLedger(approvalId)) return { ...r, server: host, tool, approval_voided: true, note: `${r.note ? `${r.note} ` : ''}${VOIDED_NOTE}. ${NOT_SENT}` };
    return { ...r, server: host, tool };
  });
}
