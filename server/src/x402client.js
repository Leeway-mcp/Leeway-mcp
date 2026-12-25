// x402 payments for the agent's own HTTP client (x402_authorize), preview: off by default (LEEWAY_X402_CLIENT=preview).
// Design: docs/design/x402-client-guard.md. The client side is the `leeway-x402` package (packages/x402-guard), a hook
// for @x402/fetch and @x402/axios (read against @x402/core 2.35.0: x402HTTPClient.onPaymentRequired).
//
// A developer who pays x402 APIs from code makes the request with @x402/fetch or @x402/axios. On a 402 the SDK runs
// its onPaymentRequired hooks before it signs anything itself; the hook asks this tool for the payment and the SDK
// retries the request with the header it returns. Leeway is the payer: nothing in the agent's process holds a key
// (when Leeway runs isolated, see docs/ISOLATION.md).
//
// Every payment goes through payX402, the gate of x402_pay (schemes, splits, the pinned USDC / USDG domain read from the
// chain, pay-to reputation, look-alikes, recipient screening, policy file, budget sessions, intent mandates,
// approvals, ledger, reservations). It builds the same action, the same approval parameters (so the same approval
// hash) and the same ledger entry as x402_pay for the same URL and option; the entry carries `via: "sdk"`.
//
// Two rules are specific to this path:
//
//   1. Provenance: the requirements are never taken from the caller alone. Leeway requests the URL itself (the same
//      method, no body, no caller headers, through the outbound guard, redirects refused) and pays only an option that
//      is in BOTH the merchant's answer to Leeway and the `accepts` the caller saw. Policy, sessions and the
//      counterparty are decided on the URL's host, exactly as x402_pay decides on the URL it fetched. So an agent
//      cannot hand Leeway a 402 it wrote itself (its own pay-to under a merchant the owner gave a budget session).
//   2. Leeway does not send the paid request: it returns the signed header (PAYMENT-SIGNATURE for v2, X-PAYMENT for
//      v1) and the client sends it. The spend is recorded when the header is returned (the merchant can settle it
//      until it expires, whatever it answers), like x402_mcp_pay.
//
// Nothing here signs: payX402 does, after the gate. The synthetic fetch below hands payX402 the challenge Leeway read
// and captures the signed header instead of sending it anywhere.
import { payX402, readPaymentRequired, redirectProblem } from './execute.js';
import { clientPostRequest } from './x402-post.js';
import { merchantFetch } from './outbound.js';
import { configErrors } from './config.js';

const env = process.env;
const lc = (s) => String(s ?? '').toLowerCase();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };

/* ---------------- flag ---------------- */
// LEEWAY_X402_CLIENT: off (default) | preview. Read at call time; any other value is a configuration error and counts as
// off (fail closed). configfile.js lets a config file set it to off only: it is enabled from the client env.
{
  const raw = String(env.LEEWAY_X402_CLIENT ?? '').trim().toLowerCase();
  if (raw && !['off', 'preview'].includes(raw)) configErrors.push(`LEEWAY_X402_CLIENT="${env.LEEWAY_X402_CLIENT}" is invalid: expected off or preview`);
}
export const x402ClientOn = (e = process.env) => String(e.LEEWAY_X402_CLIENT ?? '').trim().toLowerCase() === 'preview';
const NOT_SENT = 'Nothing was signed';
export const X402_CLIENT_DISABLED = `x402 payments for your own HTTP client are disabled (LEEWAY_X402_CLIENT is off; set LEEWAY_X402_CLIENT=preview in the Leeway server env to use the leeway-x402 hook for @x402/fetch and @x402/axios). ${NOT_SENT}`;

/**
 * The methods Leeway repeats to read the price itself (without a body): what x402 paid endpoints use. A POST follows the
 * 1.10 x402 POST rules (x402-post.js): the merchant host must be listed in LEEWAY_X402_POST_HOSTS (Leeway's own probe is a
 * request with an effect), nothing is sent while spending is stopped, the policy action carries http_method POST (policy
 * files can tell it apart), and no intent mandate covers it. The body stays with the caller: the approval and the ledger
 * entry say POST, never a digest Leeway could not check.
 */
export const X402_CLIENT_METHODS = Object.freeze(['GET', 'POST']);
export const MAX_ACCEPTS = 8;
export const MAX_ACCEPTS_CHARS = 65536;
export const PROBE_TIMEOUT_MS = 15000;

// the identity of an option: what the authorization binds (scheme, network, asset, amount, pay-to, upto facilitator)
const optionKey = (o) => JSON.stringify([o?.scheme, o?.network, lc(o?.asset), String(o?.amount ?? o?.maxAmountRequired ?? ''), lc(o?.payTo), lc(o?.extra?.facilitatorAddress ?? '')]);

/** Why `url` is not a URL this tool takes (before anything is requested), or null. */
export function clientUrlProblem(url) {
  let u;
  try { u = new URL(String(url)); } catch { return 'url must be an absolute http(s) URL'; }
  if (!['https:', 'http:'].includes(u.protocol)) return 'url must be an http(s) URL';
  if (u.username || u.password) return 'url must not carry credentials';
  if (u.hash) return 'url must not have a fragment (#...): send the URL the client requested';
  return null;
}

/**
 * x402_authorize: the signed payment header for one paid request the caller's own x402 client makes.
 * @returns the payX402 result with status `authorized` and `result` { header, value, payload } on success; otherwise
 *   pending_approval (approval_id), blocked, failed or free, as x402_pay answers.
 */
export async function authorizeX402(ctx, { url, method = 'GET', accepts, maxUsd, approvalId, fetchImpl }) {
  if (!x402ClientOn()) return { status: 'blocked', reason: X402_CLIENT_DISABLED };
  const bad = clientUrlProblem(url);
  if (bad) return { status: 'blocked', reason: `${bad}. ${NOT_SENT}` };
  const m = String(method ?? 'GET').toUpperCase();
  if (!X402_CLIENT_METHODS.includes(m)) return { status: 'blocked', reason: `method must be one of ${X402_CLIENT_METHODS.join(', ')} (Leeway repeats the request without a body to read the price itself). ${NOT_SENT}` };
  if (!Array.isArray(accepts) || !accepts.length || accepts.length > MAX_ACCEPTS) return { status: 'blocked', reason: `accepts must list the 1 to ${MAX_ACCEPTS} payment options the merchant offered the client. ${NOT_SENT}` };
  let chars = Infinity;
  try { chars = JSON.stringify(accepts).length; } catch { /* refused below */ }
  if (chars > MAX_ACCEPTS_CHARS) return { status: 'blocked', reason: `accepts is larger than ${MAX_ACCEPTS_CHARS} characters as JSON. ${NOT_SENT}` };
  const theirs = new Set(accepts.filter((o) => o && typeof o === 'object').map(optionKey));
  const real = fetchImpl ?? ctx.x402Fetch ?? merchantFetch;
  const host = new URL(url).host;

  let captured = null, mismatch = null, unseen = 0;
  // payX402's first request is Leeway's own probe (the caller's method, no body, no caller headers); the merchant's
  // challenge is narrowed to the options the caller saw too. Its paid request is captured, never sent.
  const synthetic = async (u, init = {}) => {
    const h = init.headers ?? {};
    const sig = h['PAYMENT-SIGNATURE'] ? ['PAYMENT-SIGNATURE', h['PAYMENT-SIGNATURE']] : h['X-PAYMENT'] ? ['X-PAYMENT', h['X-PAYMENT']] : null;
    if (sig) {
      // the opt-in Agent Passport (LEEWAY_PASSPORT_HEADER=on, docs/PASSPORT.md) rides on the paid request: handed over too
      captured = { header: sig[0], value: sig[1], ...(typeof h['X-Leeway-Passport'] === 'string' && h['X-Leeway-Passport'] && { passport: h['X-Leeway-Passport'] }) };
      return new Response(JSON.stringify({ handed_to_client: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const res = await real(u, { method: m, headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (res.status !== 402 || redirectProblem(u, res)) return res;
    const pr = await readPaymentRequired(res);
    if (!pr) return new Response('{}', { status: 402, headers: { 'content-type': 'application/json' } });
    const both = (Array.isArray(pr.accepts) ? pr.accepts : []).filter((o) => o && typeof o === 'object' && theirs.has(optionKey(o)));
    unseen = (Array.isArray(pr.accepts) ? pr.accepts.length : 0) - both.length;
    if (!both.length) {
      const shown = (pr.accepts ?? []).slice(0, 3).map((o) => `${String(o?.scheme).slice(0, 20)}/${String(o?.network).slice(0, 30)} ${String(o?.amount ?? o?.maxAmountRequired).slice(0, 40)} to ${String(o?.payTo).slice(0, 42)}`).join('; ');
      mismatch = `the payment options ${host} gave Leeway (${shown || 'none'}) are not the ones the client saw: the price or the pay-to changed between the two answers, or something between the client and the merchant altered them. Leeway pays only an option both answers name. ${NOT_SENT}`;
      return new Response('{}', { status: 402, headers: { 'content-type': 'application/json' } });
    }
    const challenge = { ...pr, accepts: both };
    return pr.x402Version === 2
      ? new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(challenge), 'content-type': 'application/json' } })
      : new Response(JSON.stringify(challenge), { status: 402, headers: { 'content-type': 'application/json' } });
  };

  let r = await payX402({ ...ctx, x402Via: 'sdk' }, { url, maxUsd, approvalId, protocol: 'x402', fetchImpl: synthetic, ...(m === 'POST' && { clientRequest: clientPostRequest() }) });
  if (mismatch) return { status: 'blocked', reason: mismatch, merchant: host };
  // refused on the options both answers share, while the merchant told Leeway of others the client did not see (one of
  // them may be the one the client meant to pay, its price or pay-to changed or altered on the way): say so
  if (r.status === 'blocked' && unseen > 0) r = { ...r, reason: `${r.reason}. ${unseen} option(s) in ${host}'s answer to Leeway are not in what the client saw (a price or pay-to changed between the two answers, or something altered them on the way): those are never paid` };
  if (r.status === 'paid' && captured) {
    const payload = unb64(captured.value);
    const validBefore = payload?.payload?.authorization?.validBefore ?? payload?.payload?.permit2Authorization?.deadline ?? null;
    const { body: _b, receipt: _r, content_type: _c, http_status: _h, status: _s, ...rest } = r;
    return {
      status: 'authorized', ...rest, merchant: host, method: m,
      ...(validBefore && { valid_until: new Date(Number(validBefore) * 1000).toISOString() }),
      result: { header: captured.header, value: captured.value, payload, ...(captured.passport && { extra_headers: { 'X-Leeway-Passport': captured.passport } }) },
      note: `Send the request again with the header result.header: result.value. Recorded as spent now: ${host} can settle it until it expires, whatever it answers. Retry a lost answer with the same idempotency_key to get the same header back, never a second payment.`,
    };
  }
  // payX402 reported a payment but no header was captured: never "paid" without a header the caller can send
  if (r.status === 'paid') return { status: 'failed', merchant: host, method: m, reason: 'Leeway recorded a payment but captured no payment header to hand over', note: 'Check spending_report; retry with the same idempotency_key' };
  if (r.status === 'free') return { status: 'free', merchant: host, method: m, http_status: r.http_status, note: `${host} did not ask Leeway to pay (HTTP ${r.http_status} to Leeway's own ${m} request without a body). ${NOT_SENT}` };
  if (r.status === 'pending_approval') return { ...r, merchant: host, method: m, next: `${r.next ?? ''} After the owner approves, call x402_authorize again with the same arguments, the same idempotency_key and approval_id.`.trim() };
  return { ...r, merchant: host, method: m };
}
