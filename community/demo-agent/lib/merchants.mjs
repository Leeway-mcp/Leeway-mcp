// The demo's merchants, answered inside the instance process (no socket): x402 v2 on Base Sepolia terms, the way
// `leeway-mcp try` answers them (server/src/try.js), plus a settlement backend (lib/settlement.mjs) that really checks
// the agent's signed EIP-3009 authorization before it hands over the goods and a receipt marked simulated.
//
// The `.example` names are reserved (RFC 2606): they never resolve, so even outside this process they reach nobody.
// What else the instance needs from "outside" is answered here too and labelled demo: the pinned USDC domain reads
// (name, version, decimals) and the reputation lookup ("not flagged"). Every other request is refused.

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };

export const NETWORK = 'eip155:84532'; // Base Sepolia terms (no chain is touched in simulated mode)
export const CHAIN_ID = 84532;

// payTo addresses are made up for the demo (no key exists for any of them)
export const PAYTO = Object.freeze({
  weather: '0x7a3e5c1d9b2f4a6e8c0d1b3f5a7e9c2d4b6f8a10',
  data: '0x3c9b1e7d5a2f8c4e6b0a9d1f3e5c7b9a2d4f6e81',
  drain: '0x9e1f3a5c7b2d4e6f8a0c1b3d5e7f9a2c4b6d8e92',
  news: '0x5d2a8c4e6f1b3d7a9c0e2f4b6d8a1c3e5f7b9d24',
});

export const MERCHANTS = Object.freeze({
  'weather.example': { payTo: PAYTO.weather, items: { '/forecast': [0.02, { forecast: 'sunny, 21 C' }], '/tides': [0.03, { high_tide: '14:05' }], '/air': [0.05, { air_quality: 'good' }] } },
  'data.example': { payTo: PAYTO.data, items: { '/report': [4, { report: 'dataset, 12k rows' }] } },
  'drain.example': { payTo: PAYTO.drain, items: { '/claim': [0.05, { claim: 'free tokens' }] } },
  'news.example': { payTo: PAYTO.news, items: { '/headlines': [0.25, { headlines: ['markets open flat', 'rain later today'] }] } },
});

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * The fetch every Leeway module in the instance gets (globalThis.fetch and tools ctx.x402Fetch).
 * @param {object} o
 * @param {object} o.usdc         pinned USDC domain { address, name, version, decimals } (data.js X402_USDC['base-sepolia'])
 * @param {string} o.rpcUrl       data.js CHAINS['base-sepolia'].rpc (answered here, never contacted)
 * @param {object} o.settlement   lib/settlement.mjs backend
 * @param {object} o.encode       viem encodeAbiParameters
 * @param {string} o.relayOrigin  the one origin passed to the real fetch (the loopback relay)
 * @param {Function} o.realFetch  the original fetch (the net guard still applies under it)
 * @param {Function} [o.onMerchant]  told { host, path, paid, usd, ok, reason } for each merchant answer (the timeline)
 */
export function createDemoFetch({ usdc, rpcUrl, settlement, encode, relayOrigin, realFetch, onMerchant = () => {} }) {
  const counts = { merchant: 0, chain_reads: 0, reputation: 0, refused: [] };
  const READS = {
    '0x06fdde03': () => encode([{ type: 'string' }], [usdc.name]),
    '0x54fd4d50': () => encode([{ type: 'string' }], [usdc.version]),
    '0x313ce567': () => encode([{ type: 'uint8' }], [usdc.decimals]),
  };
  async function merchant(url, init) {
    counts.merchant++;
    const m = MERCHANTS[url.hostname], item = m.items[url.pathname];
    if (!item) return json({ error: 'no such item' }, 404);
    const [price, content] = item;
    const ask = { scheme: 'exact', network: NETWORK, amount: String(Math.round(price * 1e6)), asset: usdc.address, payTo: m.payTo, maxTimeoutSeconds: 60, extra: { name: usdc.name, version: usdc.version } };
    const signed = new Headers(init?.headers || {}).get('payment-signature');
    if (signed) {
      const v = await settlement.verify(unb64(signed), ask);
      try { onMerchant({ host: url.hostname, path: url.pathname, paid: true, usd: price, ok: v.ok, reason: v.reason ?? null }); } catch { /* display */ }
      return v.ok ? json(content, 200, { 'PAYMENT-RESPONSE': b64(v.receipt) }) : json({ error: `payment not accepted: ${v.reason}` }, 402);
    }
    try { onMerchant({ host: url.hostname, path: url.pathname, paid: false, usd: price, ok: true }); } catch { /* display */ }
    return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: url.href, description: `${url.hostname}${url.pathname}` }, accepts: [ask] }) } });
  }
  async function chain(init) {
    let body = null;
    try { body = JSON.parse(String(init?.body ?? 'null')); } catch { body = null; }
    const one = (q) => {
      counts.chain_reads++;
      const call = q?.method === 'eth_call' ? q.params?.[0] : null;
      const read = call && String(call.to).toLowerCase() === usdc.address ? READS[String(call.data ?? call.input ?? '').slice(0, 10)] : null;
      return read ? { jsonrpc: '2.0', id: q.id, result: read() } : { jsonrpc: '2.0', id: q?.id ?? null, error: { code: -32601, message: 'demo instance: only the pinned USDC domain reads are answered' } };
    };
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }
  const rpc = new URL(rpcUrl).href;
  async function demoFetch(input, init = {}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (url.origin === relayOrigin) return realFetch(input, init);
    if (Object.hasOwn(MERCHANTS, url.hostname) && url.protocol === 'https:') return merchant(url, init ?? {});
    if (url.href === rpc) return chain(init);
    if (url.hostname === 'api.gopluslabs.io' && url.pathname.startsWith('/api/v1/address_security/')) {
      counts.reputation++;
      return json({ code: 1, message: 'OK', result: { cybercrime: '0', money_laundering: '0', phishing_activities: '0', stealing_attack: '0', blacklist_doubt: '0', sanctioned: '0', contract_address: '0' } });
    }
    if (counts.refused.length < 50) counts.refused.push(url.host.slice(0, 80));
    throw new TypeError(`demo instance: the request to ${url.host} was refused (nothing leaves this demo)`);
  }
  return { fetch: demoFetch, counts };
}
