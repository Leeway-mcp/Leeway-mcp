// --offline (and `npm test`): loaded with `node --import` into the Leeway server process, so the demo runs with no
// network at all. Only two kinds of outside request are answered here, with what Base Sepolia and the reputation
// service answer for the demo:
//   - JSON-RPC to the Base Sepolia RPC endpoint Leeway is configured with (RPC_HOSTS below, nothing else): eth_call to
//     Base Sepolia USDC for name(), version() and decimals(), the values Leeway pins for that contract ("USDC", "2", 6),
//     which Leeway compares before it signs; eth_chainId: Base Sepolia
//   - the address reputation lookup (api.gopluslabs.io address_security): "not flagged". A stand-in, not a reputation
//     check: the offline demo pays only its own local stub, and the answer never leaves this demo's server process.
// Requests to a loopback IP literal (127.x.x.x or ::1, where the local merchant stub listens) go through for real. A host
// name is never treated as loopback (not even "localhost", which DNS or a hosts file could point anywhere). Everything
// else is refused, at fetch and at the socket: nothing leaves this machine.
import net from 'node:net';
import tls from 'node:tls';

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const abiString = (s) => { const hex = Buffer.from(s, 'utf8').toString('hex'); return '0x' + word(32) + word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0'); };
const READS = { '0x06fdde03': abiString('USDC'), '0x54fd4d50': abiString('2'), '0x313ce567': '0x' + word(6) };
/** The Base Sepolia RPC host Leeway uses (data.js CHAINS['base-sepolia'].rpc): the only JSON-RPC endpoint answered. */
const RPC_HOSTS = new Set(['base-sepolia-rpc.publicnode.com']);
/** A loopback IP literal: 127.0.0.0/8 in dotted-quad form, or ::1 (with or without brackets). Never a host name. */
export function isLoopbackLiteral(h) {
  if (h == null) return false;
  const s = String(h).toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (net.isIPv4(s)) return s.split('.')[0] === '127';
  if (net.isIPv6(s)) return s === '::1' || s === '0:0:0:0:0:0:0:1' || /^::ffff:127\.\d+\.\d+\.\d+$/.test(s);
  return false;
}
const realFetch = globalThis.fetch;
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function rpc(q) {
  if (q?.method === 'eth_chainId') return { jsonrpc: '2.0', id: q.id, result: '0x14a34' };
  const call = q?.method === 'eth_call' ? q.params?.[0] : null;
  const read = call && String(call.to).toLowerCase() === USDC ? READS[String(call.data ?? call.input ?? '').slice(0, 10)] : null;
  return read ? { jsonrpc: '2.0', id: q.id, result: read } : { jsonrpc: '2.0', id: q?.id ?? null, error: { code: -32601, message: 'offline demo: only the Base Sepolia USDC domain reads are answered' } };
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (url.protocol === 'http:' && isLoopbackLiteral(url.hostname)) return realFetch(input, init);
  if (url.protocol === 'https:' && url.hostname === 'api.gopluslabs.io' && url.pathname.startsWith('/api/v1/address_security/')) {
    return json({ code: 1, message: 'OK', result: { cybercrime: '0', money_laundering: '0', phishing_activities: '0', stealing_attack: '0', blacklist_doubt: '0', sanctioned: '0', contract_address: '0' } });
  }
  let body = null;
  try { body = JSON.parse(String(init.body ?? '')); } catch { /* not JSON-RPC */ }
  if (url.protocol === 'https:' && RPC_HOSTS.has(url.hostname) && body && (Array.isArray(body) ? body.every((q) => q?.jsonrpc === '2.0') : body.jsonrpc === '2.0')) return json(Array.isArray(body) ? body.map(rpc) : rpc(body));
  throw new TypeError(`offline demo: the request to ${url.host} was refused (nothing leaves this machine)`);
};

// below fetch: any socket to a host that is not a loopback IP literal (no host given: Node would look up "localhost")
const loopback = (h) => isLoopbackLiteral(h);
const refuse = (what, host) => { throw new Error(`offline demo: the request to ${host} was refused (${what}; nothing leaves this machine)`); };
const target = (args) => (args[0] && typeof args[0] === 'object' ? args[0].host ?? args[0].hostname : typeof args[1] === 'string' ? args[1] : typeof args[0] === 'string' && !/^\d+$/.test(args[0]) ? null : 'localhost');
const pipe = (args) => typeof args[0] === 'string' && !/^\d+$/.test(args[0]); // connect(path): a pipe or Unix socket
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const a = Array.isArray(args[0]) ? args[0] : args;
  if (a[0] && typeof a[0] === 'object' && a[0].path) return connect.apply(this, args); // pipes (stdio, IPC)
  if (pipe(a)) return connect.apply(this, args);
  const host = target(a);
  if (!loopback(host)) refuse('socket', host);
  return connect.apply(this, args);
};
const tlsConnect = tls.connect;
tls.connect = function guarded(...args) { const host = target(args); if (!loopback(host)) refuse('TLS', host); return tlsConnect.apply(this, args); };
