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
//   2. Pins: the first paid call to a server pins its pay-to (per server) and each tool's price (per tool, scheme,
//      network and asset). A later pay-to switch or a raised price goes to the owner (x402Hold in payX402): no
//      micro-allowance, grant, session or mandate covers it. An approved payment updates the pins.
//   3. One payment per call: the caller's idempotency key covers one tool call. A retry with the same key and the same
//      accepts gets the recorded PaymentPayload back (same EIP-3009 nonce: it can be settled once at most); the same key
//      with other accepts (a server that asks again at another price or pay-to inside one call) is refused.
//
// Nothing here signs: payX402 does, after the gate. The synthetic fetch below hands payX402 the challenge Leeway read
// and captures the signed payload instead of sending it anywhere; the client sends it to the server it is talking to.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { payX402 } from './execute.js';
import { recordEvent, normCounterparty } from './policy.js';
import { configErrors } from './config.js';
import { showDiff } from './lookalike-core.js';

const env = process.env;
const lc = (s) => String(s ?? '').toLowerCase();

/* ---------------- flag ---------------- */
// LEEWAY_PAID_MCP: off (default) | preview. Read at call time; any other value is a configuration error and counts as
// off (fail closed). configfile.js lets a config file set it to off only: the preview is enabled from the client env.
const VALUES = ['off', 'preview'];
{
  const raw = String(env.LEEWAY_PAID_MCP ?? '').trim().toLowerCase();
  if (raw && !VALUES.includes(raw)) configErrors.push(`LEEWAY_PAID_MCP="${env.LEEWAY_PAID_MCP}" is invalid: expected off or preview`);
}
export const paidMcpOn = (e = process.env) => String(e.LEEWAY_PAID_MCP ?? '').trim().toLowerCase() === 'preview';
export const PAID_MCP_DISABLED = 'paid MCP tools are disabled (LEEWAY_PAID_MCP is off; set LEEWAY_PAID_MCP=preview in the MCP client config env to pay x402-priced MCP tool calls). Nothing was signed';

/* ---------------- the MCP payment challenge (paidmcp-core.js) ---------------- */
import { challengeFromResult, challengeFromError, META_PAYMENT } from './paidmcp-core.js';
export { challengeFromResult, challengeFromError, META_PAYMENT, META_PAYMENT_RESPONSE, META_CF_ERROR } from './paidmcp-core.js';

/* ---------------- input checks ---------------- */
const TOOL_RE = /^[A-Za-z0-9_.\-/]{1,128}$/;
const MAX_ARGS_CHARS = 65536;
const MAX_ACCEPTS = 8;
const LOOPBACK = (h) => h === 'localhost' || /^127(\.\d{1,3}){3}$/.test(h) || h === '[::1]';
/**
 * Why `serverUrl` cannot be a paid MCP server Leeway talks to, or null. Streamable HTTP only (a stdio server has no
 * host the policy could name); https, or plain http on loopback; no credentials in the URL, no fragment.
 */
export function serverUrlProblem(serverUrl) {
  let u;
  try { u = new URL(String(serverUrl)); } catch { return 'server_url is not a URL'; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK(u.hostname))) return `server_url must be https (plain http only on loopback), not ${u.protocol}//${u.hostname}: a payment is decided on the server's host, so nobody on the path may change the price or the pay-to`;
  if (u.username || u.password) return 'server_url must not carry credentials';
  if (u.hash) return 'server_url must not carry a fragment';
  if (/^0x[0-9a-f]{40}$/i.test(u.hostname)) return 'server_url host looks like an address: paid MCP servers are identified by their host';
  return null;
}
/** The URL payX402 decides on: the server endpoint, with the tool in the fragment (the ledger's urlKey drops it; the approval binds it). */
export const resourceUrlOf = (serverUrl, tool) => { const u = new URL(String(serverUrl)); u.hash = `tool=${encodeURIComponent(tool)}`; return u.href; };

/* ---------------- what Leeway asks the server itself ---------------- */
/**
 * Calls `tool` on the Streamable HTTP MCP server at `serverUrl` with `args` and no payment, over Leeway's own MCP
 * connection, and returns the payment challenge it answers with. Redirects are refused (as for x402). The call is a
 * real tools/call: a tool that does not ask for payment RUNS (it was free).
 * @returns {Promise<{ paymentRequired: object, form: string } | { free: true }>}
 */
export async function probeTool({ serverUrl, tool, args, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  const noRedirect = (input, init = {}) => fetchImpl(input, { ...init, redirect: 'error' });
  const client = new Client({ name: 'leeway-paid-mcp', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), { fetch: noRedirect });
  try {
    await client.connect(transport, { timeout: timeoutMs });
    let result;
    try { result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs }); } catch (e) {
      const c = challengeFromError(e);
      if (c) return c;
      throw e;
    }
    return challengeFromResult(result) ?? { free: true };
  } finally {
    await client.close().catch(() => {});
  }
}

/* ---------------- pins: pay-to per server, price per tool ---------------- */
const pinsFile = () => env.LEEWAY_PAID_MCP_PINS || path.join(path.dirname(env.LEEWAY_SESSIONS || env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json')), 'paid-mcp-pins.json');
function readPins() {
  try { const p = JSON.parse(fs.readFileSync(pinsFile(), 'utf8')); return p && typeof p === 'object' && p.v === 1 ? p : { v: 1, payTo: {}, price: {} }; } catch { return { v: 1, payTo: {}, price: {} }; }
}
function writePins(p) {
  const f = pinsFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
  fs.renameSync(tmp, f);
}
const serverKey = (scope, serverUrl) => { const u = new URL(serverUrl); return `${scope}|${u.protocol}//${u.host}${u.pathname}`; };
const priceKey = (scope, serverUrl, tool, o) => `${serverKey(scope, serverUrl)}|${tool}|${o.scheme}|${o.network}|${lc(o.asset)}`;
const atomicOf = (o) => (/^\d{1,40}$/.test(String(o?.amount ?? '')) ? BigInt(o.amount) : null);
/** What changed against the pins for this server and tool: owner-facing reasons (empty when nothing did). */
export function pinReasons({ scope, serverUrl, tool, option, pins = readPins() }) {
  const out = [];
  const host = new URL(serverUrl).host;
  const pt = pins.payTo[serverKey(scope, serverUrl)];
  if (pt && lc(pt.payTo) !== lc(option.payTo)) out.push(`paid MCP pay-to switch: ${host} was paid at ${lc(pt.payTo)} (pinned ${pt.at.slice(0, 16).replace('T', ' ')} UTC) and now asks for ${lc(option.payTo)} (differs at ${showDiff(option.payTo, pt.payTo)}); the owner compares the full address (no micro-allowance, grant, session or mandate covers it)`);
  const pr = pins.price[priceKey(scope, serverUrl, tool, option)];
  const now = atomicOf(option);
  if (pr && now != null && now > BigInt(pr.amount)) out.push(`paid MCP price raised: tool ${tool} on ${host} was ${pr.amount} atomic units (pinned ${pr.at.slice(0, 16).replace('T', ' ')} UTC) and now asks for ${now} (no micro-allowance, grant, session or mandate covers a raised price)`);
  return out;
}
function pinAfterPayment({ scope, serverUrl, tool, option, now = new Date() }) {
  try {
    const p = readPins();
    const at = now.toISOString();
    p.payTo[serverKey(scope, serverUrl)] = { payTo: lc(option.payTo), at };
    p.price[priceKey(scope, serverUrl, tool, option)] = { amount: String(option.amount), at };
    writePins(p);
  } catch { /* best effort: a pin that could not be written only means the next change is not seen as one */ }
}
/** Test and doctor helper: the pins as stored. */
export const pinsForTest = () => readPins();

/* ---------------- x402_mcp_pay ---------------- */
// the fields an option is matched on between the server's answer to Leeway and the caller's view
const optionKey = (o) => JSON.stringify([o?.scheme, o?.network, lc(o?.asset), String(o?.amount ?? o?.maxAmountRequired ?? ''), lc(o?.payTo), lc(o?.extra?.facilitatorAddress ?? '')]);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
const NOT_SENT = 'Nothing was signed';

/**
 * x402_mcp_pay: a signed x402 PaymentPayload for one paid MCP tool call, or why not. Leeway asks `serverUrl` for the
 * tool's price itself, pays only an option the caller's `accepts` also lists, through the x402_pay gate. The payload is
 * returned as `result` (put it in params._meta["x402/payment"]; `payment_token` is its base64 form for servers that
 * read a string, such as Cloudflare's agents/x402). The spend is recorded when the payload is returned: from then on
 * the server can settle it until it expires, whatever it answers.
 */
export async function payMcpTool(ctx, { serverUrl, tool, args = {}, accepts, maxUsd, approvalId, probe = probeTool }) {
  if (!paidMcpOn()) return { status: 'blocked', reason: PAID_MCP_DISABLED };
  const bad = serverUrlProblem(serverUrl);
  if (bad) return { status: 'blocked', reason: `${bad}. ${NOT_SENT}` };
  if (typeof tool !== 'string' || !TOOL_RE.test(tool)) return { status: 'blocked', reason: `tool must be an MCP tool name (1-128 characters: letters, digits, _ . - /). ${NOT_SENT}` };
  if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > MAX_ARGS_CHARS) return { status: 'blocked', reason: `arguments must be an object of at most ${MAX_ARGS_CHARS} characters as JSON. ${NOT_SENT}` };
  if (!Array.isArray(accepts) || !accepts.length || accepts.length > MAX_ACCEPTS) return { status: 'blocked', reason: `accepts must list the 1 to ${MAX_ACCEPTS} payment options the server offered the client. ${NOT_SENT}` };
  const host = new URL(serverUrl).host;
  const counterparty = normCounterparty(new URL(serverUrl).hostname);
  const refuse = (reason, extra = {}) => {
    recordEvent('policy_denied', { tool: 'x402_mcp', usd: 0, counterparty, reasons: [reason.slice(0, 160)], ...(ctx.agent?.id && { agentId: ctx.agent.id }) });
    return { status: 'blocked', reason, server: host, tool, ...extra };
  };

  // 1. the server's own answer to Leeway
  let seen;
  try { seen = await probe({ serverUrl, tool, args, fetchImpl: ctx.paidMcpFetch ?? globalThis.fetch }); } catch (e) {
    return { status: 'blocked', reason: `Leeway could not read the price of ${tool} from ${host} itself (${String(e?.message ?? e).slice(0, 200)}): a payment is only signed for requirements the server gave Leeway. ${NOT_SENT}`, server: host, tool };
  }
  if (seen.free) return { status: 'free', server: host, tool, note: `${host} did not ask Leeway to pay for ${tool}: the tool ran on Leeway's call without payment. Call it again without payment, or check the server.` };
  const pr = seen.paymentRequired;
  if (pr.x402Version !== 2) return refuse(`${host} answered with x402 version ${JSON.stringify(pr.x402Version ?? null)}: the MCP transport is defined for x402 v2 only. ${NOT_SENT}`);

  // 2. pay only what both the server told Leeway and the caller saw
  const theirs = new Set(accepts.filter((o) => o && typeof o === 'object').map(optionKey));
  const both = (Array.isArray(pr.accepts) ? pr.accepts : []).filter((o) => o && typeof o === 'object' && theirs.has(optionKey(o)));
  if (!both.length) {
    const shown = (pr.accepts ?? []).slice(0, 3).map((o) => `${o?.scheme}/${o?.network} ${o?.amount} to ${o?.payTo}`).join('; ');
    return refuse(`the payment options ${host} gave Leeway for ${tool} (${shown || 'none'}) are not the ones the client saw: the price or the pay-to changed between the two answers, or something between the client and the server altered them. Leeway pays only an option both answers name. ${NOT_SENT}`);
  }

  // 3. the x402_pay gate, fed the server's own challenge; the signed payload is captured, never sent by Leeway
  const scope = ctx.agent?.bindId ?? '';
  const url = resourceUrlOf(serverUrl, tool);
  const challenge = { ...pr, x402Version: 2, accepts: both };
  let captured = null;
  const fetchImpl = async (_u, init = {}) => {
    const sig = init.headers?.['PAYMENT-SIGNATURE'];
    if (!sig) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(challenge), 'content-type': 'application/json' } });
    captured = unb64(sig);
    return new Response(JSON.stringify({ handed_to_client: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const x402Hold = ({ option }) => pinReasons({ scope, serverUrl, tool, option });
  const r = await payX402({ ...ctx, x402Hold }, { url, maxUsd, approvalId, protocol: 'x402', fetchImpl });

  if (r.status === 'paid' && captured) {
    pinAfterPayment({ scope, serverUrl, tool, option: captured.accepted });
    const validBefore = captured.payload?.authorization?.validBefore ?? captured.payload?.permit2Authorization?.deadline ?? null;
    const { body: _b, receipt: _r, content_type: _c, http_status: _h, status: _s, ...rest } = r;
    return {
      status: 'authorized', ...rest, server: host, tool,
      ...(validBefore && { valid_until: new Date(Number(validBefore) * 1000).toISOString() }),
      result: captured, payment_token: b64(captured),
      note: `Put result in params._meta["${META_PAYMENT}"] of the same tools/call (payment_token is the base64 form for servers that read a string). Recorded as spent now: ${host} can settle it until it expires, whatever it answers. Retry a lost call with the same idempotency_key to get the same payment back, never a second one.`,
    };
  }
  if (r.status === 'pending_approval') return { ...r, server: host, tool, next: `${r.next ?? ''} Call x402_mcp_pay again with the same arguments, the same idempotency_key and approval_id.`.trim() };
  return { ...r, server: host, tool };
}
