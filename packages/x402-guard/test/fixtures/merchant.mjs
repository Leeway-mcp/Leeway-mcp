// Test fixture: a local x402 HTTP merchant on 127.0.0.1 with Leeway's stub facilitator (server/test/fixtures/
// paid-mcp-server.mjs: EIP-3009 signature, amount, pay-to, validity window and single-use nonce checked like a
// facilitator's verify; "settled" by marking the nonce used). Base Sepolia USDC terms only; nothing is broadcast.
//
//   GET|POST /v2/<anything>   x402 v2: PAYMENT-REQUIRED header; pays with PAYMENT-SIGNATURE; PAYMENT-RESPONSE on success
//   GET|POST /v1/<anything>   x402 v1: JSON body (network "base-sepolia", maxAmountRequired); pays with X-PAYMENT
//   POST /post-only           v2, but GET answers 405 (a POST-only paid endpoint)
//   GET /free                 200, never asks for payment
// state: { amount, payTo, flip (alternate the pay-to on every unpaid answer), rejectAll (answer every payment with 402) }
// `log` records every request: { method, path, paid, ok, reason }.
import http from 'node:http';
import { stubFacilitator, requirement, USDC_BASE_SEPOLIA } from '../../../../server/test/fixtures/paid-mcp-server.mjs';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
export const OTHER_PAY_TO = '0x5555555555555555555555555555555555555556';

export async function startMerchant(state) {
  const fac = stubFacilitator();
  const log = [];
  let flips = 0;
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (p === '/free') { log.push({ method: req.method, path: p, paid: false }); return send(200, { free: true }); }
    if (p === '/post-only' && req.method !== 'POST') { log.push({ method: req.method, path: p, paid: false }); return send(405, { error: 'POST only' }); }
    const v1 = p.startsWith('/v1/');
    const payTo = state.flip ? (flips++ % 2 ? OTHER_PAY_TO : state.payTo) : state.payTo;
    const want = requirement({ ...state, payTo });
    const resource = { url: `http://${req.headers.host}${p}`, description: 'test resource', mimeType: 'application/json' };
    const v1Want = { scheme: 'exact', network: 'base-sepolia', asset: USDC_BASE_SEPOLIA, payTo, maxAmountRequired: String(state.amount), resource: resource.url, description: 'test', mimeType: 'application/json', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } };
    const ask = (error = 'payment required') => (v1
      ? send(402, { x402Version: 1, error, accepts: [v1Want] })
      : send(402, { error }, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, error, resource, accepts: [want] }) }));
    const hdr = v1 ? req.headers['x-payment'] : req.headers['payment-signature'];
    if (!hdr) { log.push({ method: req.method, path: p, paid: false }); return ask(); }
    const payment = unb64(hdr);
    if (state.rejectAll) { log.push({ method: req.method, path: p, paid: true, ok: false, reason: 'rejected' }); return ask('payment rejected (test)'); }
    // v1 carries no `accepted`: the facilitator compares against the requirement it was paid for
    const terms = requirement({ ...state, payTo: state.payTo });
    const v = await fac.verifyAndSettle(v1 ? { ...payment, accepted: terms } : payment, terms);
    log.push({ method: req.method, path: p, paid: true, ok: v.ok, reason: v.reason ?? null, version: payment?.x402Version ?? null });
    if (!v.ok) return ask(v.reason);
    return send(200, { ok: true, path: p, method: req.method }, { [v1 ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE']: b64({ success: true, transaction: v.tx, network: v1 ? 'base-sepolia' : 'eip155:84532', payer: v.payer }) });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = srv.address().port;
  return { url: `http://127.0.0.1:${port}`, port, state, log, settlements: fac.settlements, close: () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(() => ok()); }) };
}
