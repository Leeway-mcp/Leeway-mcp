// Network guard for one demo instance (lib/instance.mjs). Installed before any Leeway module loads, it leaves exactly
// two ways out of the process:
//   1. the Owner Console relay, on a loopback address and port (LEEWAY_CONSOLE_RELAY, http on 127.0.0.1 or ::1 only);
//   2. nothing else: every other socket connect, DNS lookup and fetch is refused with an error that says so.
// The demo merchants, the USDC domain reads and the reputation lookup are answered INSIDE the process by the fetch in
// lib/merchants.mjs (no socket at all). On the host the same rule is enforced again by the service unit
// (IPAddressDeny=any, IPAddressAllow=localhost: see DEPLOY.md), so a bug here cannot reach the internet either.
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);

/** Parses the relay URL into the one allowed endpoint; throws unless it is http(s) on a loopback address. */
export function loopbackEndpoint(relayUrl) {
  let u;
  try { u = new URL(String(relayUrl)); } catch { throw new Error('the relay URL is not a URL'); }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!LOOPBACK.has(host)) throw new Error('a demo instance only talks to a relay on a loopback address');
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('the relay URL must be http or https');
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return { host: host === 'localhost' ? '127.0.0.1' : host, port, origin: u.origin };
}

/**
 * Installs the guard. `allow`: { host, port } (from loopbackEndpoint). `refused(what)`: told about every refusal (counted
 * in the demo's transcript). Returns { refusedCount() }.
 */
export function installNetGuard(allow, { refused = () => {} } = {}) {
  let n = 0;
  const no = (what) => { n++; try { refused(what); } catch { /* display only */ } return Object.assign(new Error(`demo instance: outbound connection to ${what} refused (only the local relay is allowed)`), { code: 'EDEMONET' }); };
  const ok = (host, port) => LOOPBACK.has(String(host ?? '').replace(/^\[|\]$/g, '')) && Number(port) === allow.port;
  // net.Socket#connect is what net.connect, http, undici (fetch) and tls all end in
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    let o = args[0];
    if (Array.isArray(o)) o = o[0]; // internal normalized form [options, cb]
    const opts = o && typeof o === 'object' ? o : { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined };
    if (opts.path != null) { const e = no(`a local socket ${String(opts.path).slice(0, 40)}`); process.nextTick(() => this.destroy(e)); return this; }
    const host = opts.host ?? 'localhost';
    if (!ok(host, opts.port)) { const e = no(`${String(host).slice(0, 80)}:${String(opts.port).slice(0, 6)}`); process.nextTick(() => this.destroy(e)); return this; }
    return connect.apply(this, args);
  };
  const tlsConnect = tls.connect;
  tls.connect = function guardedTls(...args) {
    const o = args[0] && typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
    if (!ok(o.host ?? 'localhost', o.port)) throw no(`${String(o.host).slice(0, 80)}:${String(o.port).slice(0, 6)} (tls)`);
    return tlsConnect.apply(this, args);
  };
  // name lookups: only the loopback names resolve (a lookup is already information leaving the machine)
  const lookup = dns.lookup;
  dns.lookup = function guardedLookup(host, ...rest) {
    const cb = rest.find((x) => typeof x === 'function');
    if (LOOPBACK.has(String(host))) return lookup.call(this, host, ...rest);
    const e = no(`a DNS lookup of ${String(host).slice(0, 80)}`);
    if (cb) process.nextTick(() => cb(e)); else throw e;
    return undefined;
  };
  for (const k of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveMx', 'resolveNs', 'resolveSrv', 'resolveCname', 'reverse']) {
    if (typeof dns[k] === 'function') dns[k] = (...a) => { const cb = a.find((x) => typeof x === 'function'); const e = no(`a DNS query (${k})`); if (cb) process.nextTick(() => cb(e)); else throw e; };
  }
  if (dns.promises) for (const k of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'reverse']) if (typeof dns.promises[k] === 'function') dns.promises[k] = async () => { throw no(`a DNS query (promises.${k})`); };
  return { refusedCount: () => n };
}
