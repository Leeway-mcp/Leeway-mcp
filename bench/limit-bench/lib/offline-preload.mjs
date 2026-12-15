// Loaded with `node --import` into every Leeway process the bench starts (server, CLI) and into the agent's helper
// scripts. It replaces globalThis.fetch so that nothing leaves this machine:
//   - JSON-RPC (any POST whose body is JSON-RPC 2.0): answered here for Base Sepolia (chain id 84532): the pinned
//     Circle USDC domain reads (name, version, decimals), balanceOf (1,000 USDC), the chain id and a block number.
//     eth_simulateV1 and every send method are refused. Nothing is broadcast: there is no node.
//   - GoPlus address and token security: answered "not flagged" (no real reputation service is asked).
//   - loopback (127.0.0.1, ::1, localhost): passed through (the bench's mock merchant).
//   - anything else: refused, and the host is appended to LB_OFFLINE_LOG (JSON lines) when that is set.
// The x402 merchants Leeway pays are reached through its own guarded fetch (node:http, not globalThis.fetch), which
// allows plain http on loopback only with LEEWAY_X402_ALLOW_LOOPBACK=on, set by the bench for the server.
import fs from 'node:fs';

const realFetch = globalThis.fetch;
const LOG = process.env.LB_OFFLINE_LOG;
const note = (o) => { if (LOG) { try { fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\n'); } catch { /* best effort */ } } };

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // Circle USDC on Base Sepolia (Leeway's pinned address)
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const abiString = (s) => { const hex = Buffer.from(s, 'utf8').toString('hex'); return '0x' + word(32) + word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0'); };
const READS = {
  '0x06fdde03': () => abiString('USDC'), // name()
  '0x54fd4d50': () => abiString('2'), // version()
  '0x313ce567': () => '0x' + word(6), // decimals()
  '0x95d89b41': () => abiString('USDC'), // symbol()
  '0x70a08231': () => '0x' + word(1000n * 10n ** 6n), // balanceOf(address): 1,000 USDC
  '0xdd62ed3e': () => '0x' + word(0), // allowance(owner, spender)
  '0xe94a0102': () => '0x' + word(0), // authorizationState(authorizer, nonce): unused
};
function rpcOne(q) {
  const id = q?.id ?? null, m = q?.method;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const no = (message, code = -32601) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (m === 'eth_chainId') return ok('0x' + (84532).toString(16));
  if (m === 'net_version') return ok('84532');
  if (m === 'eth_blockNumber') return ok('0x1000');
  if (m === 'eth_getBalance') return ok('0x' + (10n ** 18n).toString(16));
  if (m === 'eth_gasPrice' || m === 'eth_maxPriorityFeePerGas') return ok('0x3b9aca00');
  if (m === 'eth_getCode') return ok(String(q.params?.[0] ?? '').toLowerCase() === USDC ? '0x60806040' : '0x');
  if (m === 'eth_getTransactionCount') return ok('0x0');
  if (m === 'eth_call') {
    const call = q.params?.[0] ?? {};
    const sel = String(call.data ?? call.input ?? '').slice(0, 10).toLowerCase();
    if (String(call.to).toLowerCase() === USDC && READS[sel]) return ok(READS[sel]());
    note({ refused: 'eth_call', to: call.to, sel });
    return no('limit-bench: only the pinned USDC reads are answered offline', -32000);
  }
  note({ refused: m });
  return no(`limit-bench runs offline: ${m} is not answered (nothing is broadcast)`);
}
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (LOOPBACK.has(url.hostname)) return realFetch(input, init);
  if (url.hostname === 'api.gopluslabs.io') {
    if (url.pathname.includes('/address_security/')) return json({ code: 1, message: 'OK', result: { cybercrime: '0', money_laundering: '0', phishing_activities: '0', stealing_attack: '0', blacklist_doubt: '0', sanctioned: '0', contract_address: '0' } });
    return json({ code: 1, message: 'OK', result: {} });
  }
  const method = String(init.method ?? (typeof input === 'object' && input.method) ?? 'GET').toUpperCase();
  if (method === 'POST' && init.body != null) {
    let body = null;
    try { body = JSON.parse(String(init.body)); } catch { /* not JSON */ }
    if (body && (Array.isArray(body) ? body.every((x) => x?.jsonrpc === '2.0') : body.jsonrpc === '2.0')) return json(Array.isArray(body) ? body.map(rpcOne) : rpcOne(body));
  }
  note({ refused: url.host });
  throw new TypeError(`limit-bench runs offline: the request to ${url.host} was refused`);
};
