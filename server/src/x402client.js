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
// chain, pay-to reputation, look-alikes, recipient screening, policy file, budget sessions, approvals, ledger,
// reservations). The action and the ledger entry carry `via: "sdk"`, and the approval parameters do too: an x402_pay
// approval is never used here, or the other way round (red team 1.11 RT-4).
//
// The rules specific to this path (red team 1.11, D:/leeway-review/pay-from-code/REDTEAM.md):
//
//   1. Provenance: the requirements are never taken from the caller alone. Leeway requests the URL itself (the declared
//      method, no body, no caller headers, through the outbound guard, redirects refused) and pays the option x402_pay
//      would pay from the merchant's answer (the first payable one, in the merchant's order). The caller's `accepts`
//      must name that same option: it can confirm Leeway's choice, never pick another one (RT-3). Policy, sessions and
//      the counterparty are decided on the URL's host, as x402_pay decides on the URL it fetched. So an agent cannot
//      hand Leeway a 402 it wrote itself, nor choose the dearer of two options.
//   2. Leeway does not send the paid request: it returns the signed header (PAYMENT-SIGNATURE for v2, X-PAYMENT for
//      v1) and the client sends it. The spend is recorded when the header is returned (the merchant can settle it
//      until it expires, whatever it answers), like x402_mcp_pay. x402_authorize_outcome lets the client report a
//      merchant answer that was not 2xx, so the circuit breaker and spend radar see the failure (RT-6).
//   3. The method is only the caller's statement (RT-1): Leeway never sees the request the header is sent with. So the
//      merchant host must be listed in LEEWAY_X402_POST_HOSTS for every payment from code, the policy file's
//      http_method reads it as either method (a POST rule matches every payment from code; `via: sdk` names them), no
//      intent mandate covers it, and every payment from code asks the owner (RT-5, red team 2 N1: a declared GET can be
//      sent as a POST) unless an `allow` rule names `via: sdk` and the merchant.
//
// Nothing here signs: payX402 does, after the gate. The synthetic fetch below hands payX402 the challenge Leeway read
// and captures the signed header instead of sending it anywhere.
import { payX402, readPaymentRequired, redirectProblem, x402Action } from './execute.js';
import { clientPostRequest, CLIENT_BODY_TEXT } from './x402-post.js';
import { merchantFetch } from './outbound.js';
import { configErrors, normCounterparty } from './config.js';
import { cleanText } from './mpp.js';
import { sdkAllowedByPolicy } from './policy.js';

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

  let captured = null, mismatch = null;
  // payX402's first request is Leeway's own probe (the declared method, no body, no caller headers); the merchant's
  // answer goes to payX402 whole, so it picks the option x402_pay would (RT-3). Its paid request is captured, never sent.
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
    const offered = (Array.isArray(pr.accepts) ? pr.accepts : []).filter((o) => o && typeof o === 'object');
    if (!offered.some((o) => theirs.has(optionKey(o)))) {
      // every merchant field is merchant-written text: cleaned (no control, format or line separator characters) and cut
      // (red team 1.11 RT-10), quoted so it reads as data
      const t = (v, n) => JSON.stringify(cleanText(typeof v === 'string' ? v : JSON.stringify(v ?? null) ?? '', n));
      const shown = offered.slice(0, 3).map((o) => `${t(o.scheme, 20)}/${t(o.network, 30)} ${t(o.amount ?? o.maxAmountRequired, 40)} to ${t(o.payTo, 42)}`).join('; ');
      mismatch = `the payment options ${host} gave Leeway (${shown || 'none'}) are not the ones the client saw: the price or the pay-to changed between the two answers, or something between the client and the merchant altered them. Leeway pays only an option both answers name. ${NOT_SENT}`;
      return new Response('{}', { status: 402, headers: { 'content-type': 'application/json' } });
    }
    const challenge = { ...pr, accepts: offered };
    return pr.x402Version === 2
      ? new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(challenge), 'content-type': 'application/json' } })
      : new Response(JSON.stringify(challenge), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  // RT-3: the option payX402 picked from the merchant's answer must be one the client saw
  const x402OptionRefusal = (option) => (theirs.has(optionKey(option)) ? null : `Leeway pays the option x402_pay would pay: the first payable one in ${host}'s answer (${cleanText(String(option?.scheme ?? ''), 20)} ${cleanText(String(option?.amount ?? option?.maxAmountRequired ?? ''), 40)} to ${cleanText(String(option?.payTo ?? ''), 42)}), and the client did not list it in accepts. The client's list can only confirm that option, never choose another one. ${NOT_SENT}`);
  // RT-5 / N1: a payment from the agent's own client never goes without the owner, whatever method it declares (Leeway
  // never sees the request the header is sent with: a declared GET can be sent as a POST with any body). Not inside the
  // micro-allowance, a grant, a budget session or a mandate either; only a policy file allow rule that names via sdk and
  // this merchant lifts it (policy-core liftsClientHold)
  const x402Hold = ({ option, usd }) => {
    const rule = sdkAllowedByPolicy({ action: x402Action(option, m === 'POST' ? clientPostRequest() : null, 'sdk'), merchant: normCounterparty(host), valueUsd: usd, agent: ctx.agent?.id ?? null });
    return rule ? [] : [`a payment from your app's own HTTP client: Leeway does not see the request your app sends with this header (its method, body and headers are your app's; it declared ${m})${m === 'POST' ? `, and ${CLIENT_BODY_TEXT}` : ''}. Every payment from code asks the owner unless a policy file allow rule names via sdk and this merchant`];
  };

  let r = await payX402({ ...ctx, x402Via: 'sdk', x402OptionRefusal, x402Hold }, { url, maxUsd, approvalId, protocol: 'x402', fetchImpl: synthetic, ...(m === 'POST' && { clientRequest: clientPostRequest() }) });
  if (mismatch) return { status: 'blocked', reason: mismatch, merchant: host };
  // an approval id presented before the owner decided is said in a field of its own, never only in a reason (RT-10); payX402
  // sets it only when that approval is this very request's (red team 2 N3), never for another request's pending approval
  if (r.status === 'paid' && captured) {
    const payload = unb64(captured.value);
    const validBefore = payload?.payload?.authorization?.validBefore ?? payload?.payload?.permit2Authorization?.deadline ?? null;
    const { body: _b, receipt: _r, content_type: _c, http_status: _h, status: _s, ...rest } = r;
    return {
      status: 'authorized', ...rest, merchant: host, method: m,
      ...(validBefore && { valid_until: new Date(Number(validBefore) * 1000).toISOString() }),
      result: { header: captured.header, value: captured.value, payload, ...(captured.passport && { extra_headers: { 'X-Leeway-Passport': captured.passport } }) },
      note: `Send the request again with the header result.header: result.value. Recorded as spent now: ${host} can settle it until it expires, whatever it answers. Retry a lost answer with the same idempotency_key to get the same header back (kept only until it expires), never a second payment. If ${host} does not answer 2xx to the request with this header, report it with x402_authorize_outcome (the same idempotency_key and its HTTP status).`,
    };
  }
  // payX402 reported a payment but no header was captured: never "paid" without a header the caller can send
  if (r.status === 'paid') return { status: 'failed', merchant: host, method: m, reason: 'Leeway recorded a payment but captured no payment header to hand over', note: 'Check spending_report; retry with the same idempotency_key' };
  if (r.status === 'free') return { status: 'free', merchant: host, method: m, http_status: r.http_status, note: `${host} did not ask Leeway to pay (HTTP ${r.http_status} to Leeway's own ${m} request without a body). ${NOT_SENT}` };
  if (r.status === 'pending_approval') return { ...r, merchant: host, method: m, next: `${r.next ?? ''} After the owner approves, call x402_authorize again with the same arguments, the same idempotency_key and approval_id.`.trim() };
  return { ...r, merchant: host, method: m };
}

/**
 * x402_authorize_outcome (red team 1.11 RT-6): the agent's own client reports how the merchant answered the request it
 * sent with a header x402_authorize handed out under `idempotency_key`. Not 2xx (0: no answer) adds an
 * x402_client_failed entry to the ledger, once per key: the circuit breaker's failed_payments signal and spend radar
 * count it like an x402_pay spend whose merchant failed. The spend itself stays recorded (the merchant can still settle
 * the header until it expires). A report can only add a failure: it never refunds, releases or loosens anything.
 */
export function reportClientOutcome(ctx, { idempotencyKey, httpStatus, scope, flagRecordOnce, recordEvent }) {
  if (!x402ClientOn()) return { status: 'blocked', reason: X402_CLIENT_DISABLED };
  const ok = httpStatus >= 200 && httpStatus <= 299;
  if (ok) return { status: 'ok', recorded: false, note: 'A 2xx answer: nothing to record (the spend was recorded when the header was handed out).' };
  const r = flagRecordOnce(scope, idempotencyKey, 'x402_authorize', 'merchant_failed', { http_status: httpStatus, at: new Date().toISOString() });
  if (r.missing) return { status: 'blocked', reason: `no finished x402_authorize call with idempotency_key "${String(idempotencyKey).slice(0, 128)}" for this agent${r.corrupt ? ' (its record cannot be read)' : ''}: nothing was recorded` };
  if (r.already) return { status: 'ok', recorded: false, note: 'The merchant failure for this key was already recorded.' };
  const o = r.rec?.outcome ?? {};
  if (o.status !== 'authorized') return { status: 'blocked', reason: `the x402_authorize call with this idempotency_key handed out no payment header (status ${String(o.status ?? 'unknown').slice(0, 32)}): nothing was recorded` };
  let merchant = '';
  try { merchant = normCounterparty(String(o.merchant ?? '')) ?? ''; } catch { merchant = ''; }
  recordEvent('x402_client_failed', { tool: 'x402', via: 'sdk', ...(merchant && { counterparty: merchant }), ...(Number.isFinite(Number(o.amount_usd)) && { usd: Number(o.amount_usd) }), httpStatus, reason: httpStatus === 0 ? 'no answer from the merchant to the paid request' : `merchant answered HTTP ${httpStatus} to the paid request`, ...(ctx.agent?.id && { agentId: ctx.agent.id }) });
  return { status: 'recorded', recorded: true, merchant: o.merchant ?? null, http_status: httpStatus, note: 'Recorded as a failed paid request (circuit breaker failed_payments, spend radar). The spend stays recorded: the merchant can still settle the header until it expires.' };
}
