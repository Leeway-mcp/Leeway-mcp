// The offline guard of `leeway-mcp try --scenario` (tryscenario.js): installed in the scenario's own child process before
// any Leeway module loads, it refuses every way out of the machine Node offers without the fetch global (which the
// runner replaces itself):
//   - TCP: net.connect, net.createConnection and, under all of them, net.Socket.prototype.connect (a raw
//     new net.Socket().connect, an http.Agent that captured net.createConnection at load as Node 18's does, http2,
//     undici): let through only to 127.0.0.1 / ::1 on a port in `loopbackPorts`, which the runner fills with the ports
//     it listens on itself (the Leeway Firewall and the synthetic node). Pipes and socket files are refused.
//   - TLS: tls.connect, always.
//   - DNS: dns.lookup and dns.promises.lookup (a loopback IP literal is answered as itself: listening on 127.0.0.1
//     looks it up), and every resolve* / reverse / lookupService, as module functions and as Resolver methods, callback
//     and promise APIs alike.
//   - UDP: dgram sockets cannot send or connect.
//   - globalThis.WebSocket and globalThis.EventSource (undici clients): constructing one throws.
// `refuse(what)` records the refusal and returns the Error that is thrown (or passed to a callback).
// It is a guard for a demo run, not a sandbox: native addons and child processes are outside it (a scenario starts
// neither). test/try-trading-scenarios.js checks each path.
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import dgram from 'node:dgram';

export function installOfflineGuard({ refuse, loopbackPorts }) {
  const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
  for (const [mod, fn] of [[net, 'connect'], [net, 'createConnection'], [tls, 'connect']]) {
    const real = mod[fn];
    mod[fn] = function (...a) {
      const o = a[0] && typeof a[0] === 'object' ? a[0] : { port: a[0], host: typeof a[1] === 'string' ? a[1] : undefined };
      if (mod !== tls && !o.path && LOOPBACK.has(String(o.host ?? o.hostname ?? '')) && loopbackPorts.has(Number(o.port))) return real.apply(this, a);
      throw refuse(`a ${mod === tls ? 'TLS' : 'TCP'} connection`);
    };
  }
  // every TCP connection, whatever the entry point (net.connect, new net.Socket().connect, an http.Agent that captured
  // net.createConnection at load, http2, tls over a socket), ends in net.Socket.prototype.connect: the same rule there
  const realSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...a) {
    const first = Array.isArray(a[0]) ? a[0][0] : a[0]; // net.connect passes its normalized [options, cb] array
    const o = first && typeof first === 'object' ? first : { port: first, host: typeof a[1] === 'string' ? a[1] : undefined, path: typeof first === 'string' && !/^\d+$/.test(first) ? first : undefined };
    if (!o.path && LOOPBACK.has(String(o.host ?? o.hostname ?? '127.0.0.1')) && loopbackPorts.has(Number(o.port))) return realSocketConnect.apply(this, a);
    throw refuse(o.path ? 'a pipe or socket-file connection' : 'a TCP connection');
  };
  // DNS: a loopback IP literal is answered as itself (listening on, and connecting to, 127.0.0.1 looks it up); every
  // other lookup or query, callback or promise API, module function or Resolver method, is refused
  const realLookup = dns.lookup;
  dns.lookup = (host, ...rest) => {
    if (host === '127.0.0.1' || host === '::1') return realLookup(host, ...rest);
    const cb = rest.at(-1); const e = refuse(`a DNS lookup of ${host}`); if (typeof cb === 'function') process.nextTick(() => cb(e)); else throw e;
  };
  const realPLookup = dns.promises.lookup;
  dns.promises.lookup = (host, ...rest) => (host === '127.0.0.1' || host === '::1' ? realPLookup(host, ...rest) : Promise.reject(refuse(`a DNS lookup of ${host}`)));
  const DNS_QUERY = /^(resolve|reverse|lookupService$)/;
  for (const [obj, promised] of [[dns, false], [dns.Resolver.prototype, false], [dns.promises, true], [dns.promises.Resolver.prototype, true]]) {
    for (const k of Object.getOwnPropertyNames(obj)) {
      if (!DNS_QUERY.test(k) || typeof obj[k] !== 'function') continue;
      obj[k] = promised ? (q) => Promise.reject(refuse(`a DNS query (${k} ${q})`))
        : (q, ...rest) => { const cb = rest.at(-1); const e = refuse(`a DNS query (${k} ${q})`); if (typeof cb === 'function') process.nextTick(() => cb(e)); else throw e; };
    }
  }
  // UDP and the global WebSocket / EventSource clients (undici, not net) are refused too
  dgram.Socket.prototype.send = function () { throw refuse('a UDP datagram'); };
  dgram.Socket.prototype.connect = function () { throw refuse('a UDP connection'); };
  for (const k of ['WebSocket', 'EventSource']) {
    if (typeof globalThis[k] === 'function') globalThis[k] = class { constructor(u) { throw refuse(`a ${k} connection to ${(() => { try { return new URL(String(u)).host; } catch { return 'an unreadable URL'; } })()}`); } };
  }
}
