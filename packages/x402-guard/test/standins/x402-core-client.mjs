// LOCAL STAND-IN, not the real SDK. A faithful re-implementation of the parts of @x402/core 2.35.0 (client) that
// leeway-x402 relies on, written from the published type definitions and the published ESM of @x402/fetch 2.35.0 and
// @x402/axios 2.35.0 (read on unpkg, never installed or run here; links in packages/x402-guard/README.md):
//
//   x402Client:     constructor(selector?), register(network, schemeClient), registerPolicy(policy),
//                   onBeforePaymentCreation(hook) ({ abort: true, reason } aborts), createPaymentPayload(paymentRequired)
//                   (throws when no registered scheme matches)
//   x402HTTPClient: constructor(client), onPaymentRequired(hook) (hooks in order, first to return headers wins),
//                   handlePaymentRequired(paymentRequired, requestUrl) -> headers | null,
//                   encodePaymentSignatureHeader(payload) (v2 PAYMENT-SIGNATURE, v1 X-PAYMENT, base64 JSON),
//                   getPaymentRequiredResponse(getHeader, body) (v2 PAYMENT-REQUIRED header, else a v1 body),
//                   processPaymentResult(payload, getHeader, status) -> { recovered, settleResponse }, createPaymentPayload
//
// What it does NOT reproduce (verify against the real SDK before release, see the README): spend controls and their $1
// default cap, policies' exact filtering order, extensions, scheme hooks, payment-flow filtering, the default selector's
// tie-breaking. None of these run on the Leeway path (the hook answers before selection), which is the claim to verify.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(String(s), 'base64').toString('utf8'));

export class x402Client {
  constructor(paymentRequirementsSelector) {
    this.selector = paymentRequirementsSelector ?? ((_v, reqs) => reqs[0]);
    this.schemes = new Map(); // `${version}|${network}` -> scheme client
    this.policies = [];
    this.beforeHooks = [];
    this.afterHooks = [];
    this.responseHooks = [];
    this.created = 0; // test probe: how many payloads this client signed itself
  }
  static fromConfig(config) {
    const c = new x402Client(config.paymentRequirementsSelector);
    for (const s of config.schemes ?? []) c._register(s.x402Version ?? 2, s.network, s.client);
    for (const p of config.policies ?? []) c.registerPolicy(p);
    return c;
  }
  register(network, client) { return this._register(2, network, client); }
  registerV1(network, client) { return this._register(1, network, client); }
  _register(v, network, client) { this.schemes.set(`${v}|${network}`, client); return this; }
  registerPolicy(policy) { this.policies.push(policy); return this; }
  setSpendControls() { return this; }
  registerExtension() { return this; }
  onBeforePaymentCreation(hook) { this.beforeHooks.push(hook); return this; }
  onAfterPaymentCreation(hook) { this.afterHooks.push(hook); return this; }
  onPaymentCreationFailure() { return this; }
  onPaymentResponse(hook) { this.responseHooks.push(hook); return this; }
  async handlePaymentResponse(ctx) { for (const h of this.responseHooks) { const r = await h(ctx); if (r?.recovered) return { recovered: true }; } return undefined; }
  async createPaymentPayload(paymentRequired) {
    const v = paymentRequired.x402Version ?? 2;
    const matches = (paymentRequired.accepts ?? []).filter((r) => [...this.schemes.keys()].some((k) => { const [kv, net] = k.split('|'); return Number(kv) === v && (net === r.network || (net.endsWith(':*') && String(r.network).startsWith(net.slice(0, -1)))) && this.schemes.get(k).scheme === r.scheme; }));
    let reqs = matches;
    for (const p of this.policies) reqs = p(v, reqs);
    if (!reqs.length) throw new Error(`No network/scheme registered for x402 version: ${v} which comply with the payment requirements`);
    const selected = this.selector(v, reqs);
    for (const h of this.beforeHooks) { const r = await h({ paymentRequired, selectedRequirements: selected }); if (r?.abort) throw new Error(`Payment creation aborted: ${r.reason}`); }
    const key = [...this.schemes.keys()].find((k) => { const [kv, net] = k.split('|'); return Number(kv) === v && (net === selected.network || (net.endsWith(':*') && String(selected.network).startsWith(net.slice(0, -1)))); });
    const part = await this.schemes.get(key).createPaymentPayload(v, selected);
    this.created++;
    const payload = v === 2 ? { ...part, x402Version: 2, resource: paymentRequired.resource, accepted: selected } : { ...part, x402Version: 1, scheme: selected.scheme, network: selected.network };
    for (const h of this.afterHooks) await h({ paymentRequired, selectedRequirements: selected, paymentPayload: payload });
    return payload;
  }
}

export class x402HTTPClient {
  constructor(client) { this.client = client; this.paymentRequiredHooks = []; }
  onPaymentRequired(hook) { this.paymentRequiredHooks.push(hook); return this; }
  async handlePaymentRequired(paymentRequired, requestUrl) {
    for (const hook of this.paymentRequiredHooks) {
      const r = await hook({ paymentRequired, requestUrl }); // a hook that throws: the error propagates (no try here)
      if (r && r.headers) return r.headers;
    }
    return null;
  }
  encodePaymentSignatureHeader(paymentPayload) {
    return paymentPayload.x402Version === 2 ? { 'PAYMENT-SIGNATURE': b64(paymentPayload) } : { 'X-PAYMENT': b64(paymentPayload) };
  }
  getPaymentRequiredResponse(getHeader, body) {
    const h = getHeader('PAYMENT-REQUIRED') ?? getHeader('payment-required');
    if (h) return unb64(h);
    if (body && typeof body === 'object' && Array.isArray(body.accepts)) return body;
    throw new Error('Invalid payment required response');
  }
  getPaymentSettleResponse(getHeader) {
    const h = getHeader('PAYMENT-RESPONSE') ?? getHeader('X-PAYMENT-RESPONSE');
    if (!h) throw new Error('Payment response header not found');
    return unb64(h);
  }
  createPaymentPayload(paymentRequired) { return this.client.createPaymentPayload(paymentRequired); }
  async processPaymentResult(paymentPayload, getHeader, status) {
    let settleResponse;
    try { settleResponse = this.getPaymentSettleResponse(getHeader); } catch { settleResponse = undefined; }
    if (paymentPayload.x402Version !== 2) return { recovered: false, settleResponse };
    const r = await this.client.handlePaymentResponse({ paymentPayload, requirements: paymentPayload.accepted, delivered: status >= 200 && status < 300, settleResponse });
    return { recovered: Boolean(r?.recovered), settleResponse };
  }
}
