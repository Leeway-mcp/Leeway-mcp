// Outbound webhook requests (Slack incoming webhooks and Web API, Discord webhooks, the approval webhook): an SSRF
// guard, so a configured URL cannot make the server talk to something on its own network.
//
//   - https only. Plain http only to a loopback host, and only with LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on (environment
//     only: a mock in tests, a relay on this machine).
//   - No credentials in the URL (user:pass@host).
//   - The host must resolve to public unicast addresses only: loopback, private (RFC 1918), CGNAT, link-local (cloud
//     metadata at 169.254.169.254 included), unspecified, multicast, reserved, documentation and benchmark ranges,
//     IPv6 unique-local / link-local / site-local, and IPv4-mapped, NAT64 and 6to4 forms of them are refused. If ANY
//     address of the name is refused, the request is not made. Loopback (127.0.0.0/8, ::1) only with the flag above;
//     the other private ranges never.
//   - The address that was checked is the address connected to (the request's own DNS lookup is replaced), so a name
//     that resolves differently a moment later (DNS rebinding) cannot redirect the request. TLS still verifies the
//     certificate for the host name.
//   - Redirects are never followed (fetch would follow them, to any address), the response body is capped at 64 KB and
//     every request has a total deadline of 5 s (connection, request and the whole response: a server that sends a byte
//     now and then cannot hold it open).
// Errors name the host at most, never the path or query of the URL (Slack and Discord put their secret there).
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

const ON = ['on', 'true', '1', 'yes'];
/** LEEWAY_WEBHOOK_ALLOW_LOOPBACK: allow loopback webhook hosts (and plain http to them). Environment only (configfile.js). */
export const loopbackAllowed = (env = process.env) => ON.includes(String(env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK ?? '').trim().toLowerCase());

const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(a, p, 'ipv6');
const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

// '::ffff:7f00:1' / '::ffff:127.0.0.1' -> '127.0.0.1'; any other address unchanged
function unmap(ip) {
  if (net.isIPv6(ip) && /^::ffff:/i.test(ip)) {
    const rest = ip.slice(7);
    if (net.isIPv4(rest)) return rest;
    const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
    if (m) { const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16); return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  }
  return ip;
}

/** Why `ip` may not be a webhook destination, or null. */
export function addressError(ip, { allowLoopback = loopbackAllowed() } = {}) {
  const a = unmap(String(ip).replace(/^\[|\]$/g, ''));
  const type = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
  if (!type) return 'not an IP address';
  if (loopback.check(a, type)) return allowLoopback ? null : 'a loopback address (set LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on in the environment to allow it)';
  if (blocked.check(a, type)) return 'a private, link-local or reserved address';
  return null;
}

const isLoopbackName = (h) => { const x = String(h).replace(/\.$/, ''); return x === 'localhost' || x.endsWith('.localhost'); };
const isLoopbackIp = (ip) => { const a = unmap(String(ip).replace(/^\[|\]$/g, '')); return net.isIP(a) ? loopback.check(a, net.isIPv4(a) ? 'ipv4' : 'ipv6') : false; };

/**
 * Synchronous checks of a webhook URL: parses, https (or http to a loopback host with the flag), no credentials, and
 * a literal IP or "localhost" host checked against the address rules. Names are checked when the request is made.
 * @returns {string|null} why the URL is refused, or null
 */
export function urlError(raw, { allowLoopback = loopbackAllowed() } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { return 'not a valid URL'; }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (u.username || u.password) return `credentials in the URL are not allowed (${host})`;
  const literal = net.isIP(host) ? host : null;
  const local = literal ? isLoopbackIp(literal) : isLoopbackName(host);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local && allowLoopback)) return `${u.protocol}//${host} is not https`;
  if (literal) { const why = addressError(literal, { allowLoopback }); if (why) return `${host} is ${why}`; }
  else if (isLoopbackName(host) && !allowLoopback) return `${host} is a loopback address (set LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on in the environment to allow it)`;
  return null;
}

/**
 * A dns.lookup replacement that refuses a name when any of its addresses is refused, and returns only checked ones.
 * `loopbackOnly` (plain http): every address must be a loopback address.
 */
function guardedLookup(allowLoopback, lookup = dns.lookup, loopbackOnly = false) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    lookup(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIPv6(addrs) ? 6 : 4 }];
      if (!list.length) return cb(Object.assign(new Error(`${hostname} has no address`), { code: 'ENOTFOUND' }));
      for (const x of list) {
        const why = loopbackOnly && !isLoopbackIp(x.address) ? 'a non-loopback address over plain http' : addressError(x.address, { allowLoopback });
        if (why) return cb(Object.assign(new Error(`webhook host ${hostname} resolves to ${why}`), { code: 'ELEEWAYSSRF' }));
      }
      if (options?.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

/**
 * POSTs a JSON body to a webhook URL through the guard. Resolves to { ok, status, text } (text: the response body, at
 * most 64 KB); rejects when the URL or its address is refused, on a network error or after the timeout.
 */
export function postJson(raw, body, { headers = {}, timeout = 5000, allowLoopback = loopbackAllowed(), lookup, maxBytes = 65536 } = {}) {
  return new Promise((resolve, reject) => {
    const why = urlError(raw, { allowLoopback });
    if (why) return reject(Object.assign(new Error(`webhook URL refused: ${why}`), { code: 'ELEEWAYSSRF' }));
    const u = new URL(String(raw));
    const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const mod = u.protocol === 'https:' ? https : http;
    // one total deadline for the whole exchange; the settle-once guard makes a late 'close' unable to resolve after it
    let settled = false, res0 = null;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(deadline); fn(v); };
    const deadline = setTimeout(() => { const e = Object.assign(new Error(`webhook ${u.hostname} timed out`), { code: 'ETIMEDOUT' }); settle(reject, e); res0?.destroy(); req.destroy(e); }, timeout);
    const req = mod.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'leeway-mcp', ...headers, 'Content-Length': data.length },
      lookup: guardedLookup(allowLoopback, lookup, u.protocol !== 'https:'),
      timeout,
      agent: false, // a fresh connection: never a pooled socket opened to an address checked under other rules
    }, (res) => {
      res0 = res;
      const chunks = []; let n = 0;
      const done = () => settle(resolve, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
      res.on('data', (c) => { n += c.length; if (n <= maxBytes) chunks.push(c); else res.destroy(); });
      res.on('end', done);
      res.on('error', (e) => settle(reject, e));
      res.on('close', done);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error(`webhook ${u.hostname} timed out`), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => settle(reject, e?.code === 'ELEEWAYSSRF' || e?.code === 'ETIMEDOUT' ? e : Object.assign(new Error(`webhook ${u.hostname}: ${e?.code || 'request failed'}`), { code: e?.code })));
    req.end(data);
  });
}

/** What notify.js sends through. Tests that capture outbound requests in-process replace `post`; nothing else does. */
export const transport = { post: postJson };
