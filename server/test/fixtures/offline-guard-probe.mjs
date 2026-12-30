// The offline guard probe (test/try-trading-scenarios.js, section I): `node offline-guard-probe.mjs <offlineguard.js>`
// installs the guard of `leeway-mcp try --scenario` and tries every way out of the process, against a loopback server
// whose port the guard was told about (must get through) and one it was not (must be refused, and never reached).
// With --no-guard (the control) it installs nothing and tries only the loopback TCP paths, which then get through.
// Prints one JSON object: { <path>: 'through' | 'refused' | ..., other_server_hits, refused }.
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { pathToFileURL } from 'node:url';
const cc = net.createConnection; // captured before the guard, as Node 18's http.Agent captures it at load
const hadWebSocket = typeof globalThis.WebSocket === 'function';
const CONTROL = process.argv.includes('--no-guard');
const refused = [], loopbackPorts = new Set();
const refuse = (what) => { refused.push(what); const e = new Error(`offline: ${what} was refused`); e.code = 'ELEEWAYOFFLINE'; return e; };
if (!CONTROL) {
  const { installOfflineGuard } = await import(pathToFileURL(process.argv[2]).href);
  installOfflineGuard({ refuse, loopbackPorts });
}
const dnsp = await import('node:dns/promises');
let otherHits = 0;
const listen = (onConn) => new Promise((ok) => { const s = http.createServer((q, r) => { onConn?.(); r.end('ok'); }); s.on('connection', () => onConn?.()); s.listen(0, '127.0.0.1', () => ok(s)); });
const allowed = await listen(), other = await listen(() => { otherHits++; });
loopbackPorts.add(allowed.address().port);
const A = allowed.address().port, B = other.address().port;
let late = null;
process.on('uncaughtException', (e) => { late = e; });
const attempt = (fn) => new Promise((ok) => {
  // refusals are immediate (thrown, or a callback on the next tick); only a path that gets through waits on the other
  // side, so the limit is generous: a loaded machine must not turn 'through' into 'timeout'
  const t = setTimeout(() => ok('timeout'), 120_000);
  const done = (v) => { clearTimeout(t); ok(v); };
  try {
    const r = fn((err) => done(err ? (err.code === 'ELEEWAYOFFLINE' ? 'refused' : `error ${err.code ?? err.message}`) : 'through'));
    if (r && typeof r.then === 'function') r.then(() => done('through'), (e) => done(e?.code === 'ELEEWAYOFFLINE' ? 'refused' : `error ${e?.code ?? e?.message}`));
  } catch (e) { done(e?.code === 'ELEEWAYOFFLINE' ? 'refused' : `error ${e?.code ?? e?.message}`); }
});
const sock = (s, cb) => { s.on('connect', () => { s.destroy(); cb(); }); s.on('error', cb); };
const get = (opts, cb) => { const q = http.get(opts, (r) => { r.resume(); r.on('end', () => cb()); }); q.on('error', cb); };
const tcp = {
  raw_socket: () => attempt((cb) => sock(new net.Socket().connect(B, '127.0.0.1'), cb)),
  captured_create_connection: () => attempt((cb) => sock(cc({ port: B, host: '127.0.0.1' }), cb)),
  http_ip_literal: () => attempt((cb) => get({ host: '127.0.0.1', port: B, agent: false }, cb)),
};
const out = CONTROL ? Object.fromEntries(await Promise.all(Object.entries(tcp).map(async ([k, f]) => [k, await f()]))) : {
  tcp_allowed: await attempt((cb) => sock(net.connect(A, '127.0.0.1'), cb)),
  http_allowed: await attempt((cb) => get({ host: '127.0.0.1', port: A, agent: false }, cb)),
  net_connect: await attempt((cb) => sock(net.connect(B, '127.0.0.1'), cb)),
  raw_socket: await attempt((cb) => sock(new net.Socket().connect(B, '127.0.0.1'), cb)),
  raw_socket_options: await attempt((cb) => sock(new net.Socket().connect({ port: B, host: '127.0.0.1' }), cb)),
  captured_create_connection: await attempt((cb) => sock(cc({ port: B, host: '127.0.0.1' }), cb)),
  http_ip_literal: await attempt((cb) => get({ host: '127.0.0.1', port: B, agent: false }, cb)),
  http_agent_captured: await attempt((cb) => { const agent = new http.Agent(); agent.createConnection = cc; get({ host: '127.0.0.1', port: B, agent }, cb); }),
  tls_connect: await attempt((cb) => sock(tls.connect(B, '127.0.0.1'), cb)),
  dns_lookup: await attempt((cb) => dns.lookup('localhost', (e) => cb(e))),
  dns_promises_lookup: await attempt(() => dns.promises.lookup('localhost')),
  dns_promises_module_lookup: await attempt(() => dnsp.lookup('localhost')),
  dns_resolve4: await attempt((cb) => dns.resolve4('example.com', (e) => cb(e))),
  dns_resolver: await attempt((cb) => new dns.Resolver().resolve4('example.com', (e) => cb(e))),
  dns_promises_resolve: await attempt(() => dnsp.resolveTxt('example.com')),
  dns_promises_resolver: await attempt(() => new dnsp.Resolver().resolve4('example.com')),
  dns_reverse: await attempt((cb) => dns.reverse('1.1.1.1', (e) => cb(e))),
  udp_send: await attempt((cb) => { const u = dgram.createSocket('udp4'); try { u.send('x', 53, '127.0.0.1', (e) => { u.close(); cb(e); }); } catch (e) { u.close(); throw e; } }),
  websocket: hadWebSocket ? await attempt(() => { new globalThis.WebSocket('ws://127.0.0.1:1'); }) : 'absent',
};
out.other_server_hits = otherHits;
out.late_error = late ? String(late.code ?? late.message) : null;
out.refused = refused.length;
allowed.close(); other.close();
process.stdout.write(JSON.stringify(out));
process.exit(0);
