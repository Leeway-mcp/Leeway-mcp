// A local x402 merchant stub for the demo: x402 v2, scheme "exact", Base Sepolia USDC terms. It binds to 127.0.0.1
// only (never a public interface: there is no option to change that), answers only requests addressed to that host
// and port, and settles nothing: a paid request is answered with the content and an unsigned receipt, and the signed
// authorization goes nowhere else. The pay-to address is a demo address nobody holds the key for.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const NETWORK = 'eip155:84532'; // Base Sepolia
export const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // Circle USDC on Base Sepolia (the pinned x402 asset)
export const PAY_TO = '0x5e1f0a7c3b9d2e4f6a8c0b1d3e5f7a9c2b4d6e83';
// path -> [price in USD, content]
export const ITEMS: Readonly<Record<string, readonly [number, object]>> = Object.freeze({
  '/forecast': [0.02, { forecast: 'sunny, 21 C' }],
  '/tides': [0.03, { high_tide: '14:05' }],
  '/air': [0.05, { air_quality: 'good' }],
  '/report': [0.4, { report: 'premium report: 30-day outlook' }],
});

export interface Merchant {
  url: string;
  host: string;
  address: AddressInfo;
  paid: { path: string; amount: number }[];
  close(): Promise<void>;
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s: unknown): any => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };

/** Start the stub on 127.0.0.1 and a free port. */
export async function startMerchant(): Promise<Merchant> {
  const paid: Merchant['paid'] = [];
  let host = '';
  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    // DNS rebinding: only requests addressed to this exact loopback host and port
    if (req.headers.host !== host) return send(421, { error: 'wrong host' });
    const path = new URL(req.url ?? '/', `http://${host}`).pathname;
    const item = req.method === 'GET' && Object.hasOwn(ITEMS, path) ? ITEMS[path] : null;
    if (!item) return send(404, { error: 'no such item' });
    const [price, content] = item;
    const amount = String(Math.round(price * 1e6));
    const offer = { scheme: 'exact', network: NETWORK, asset: USDC, payTo: PAY_TO, amount, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } };
    const signed = req.headers['payment-signature'];
    if (signed) {
      // a real merchant verifies the signature and settles through a facilitator; the stub only checks the terms
      const p = unb64(signed);
      const a = p?.accepted, auth = p?.payload?.authorization;
      const ok = p?.x402Version === 2 && a?.network === NETWORK && String(a?.asset).toLowerCase() === USDC.toLowerCase() && String(a?.payTo).toLowerCase() === PAY_TO && a?.amount === amount
        && typeof p?.payload?.signature === 'string' && String(auth?.to).toLowerCase() === PAY_TO && String(auth?.value) === amount;
      if (!ok) return send(402, { error: 'payment does not match the offer' });
      paid.push({ path, amount: price });
      return send(200, content, { 'PAYMENT-RESPONSE': b64({ success: true, network: NETWORK, payer: auth?.from ?? null }) });
    }
    res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: `http://${host}${path}`, description: `demo ${path}` }, accepts: [offer] }), 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((ok, ko) => { server.once('error', ko); server.listen(0, '127.0.0.1', () => ok()); });
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') { server.close(); throw new Error(`the merchant stub must listen on 127.0.0.1 only, not ${JSON.stringify(address)}`); }
  host = `127.0.0.1:${address.port}`;
  return { url: `http://${host}`, host, paid, address, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}
