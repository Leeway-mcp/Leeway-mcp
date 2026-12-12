// Outbound requests to URLs that come from configuration or from the agent: approval webhooks (Slack incoming webhooks
// and Web API, Discord webhooks, the approval webhook), x402 / MPP merchants (x402_quote, x402_pay) and paid MCP
// servers (x402_mcp_pay). One guard, so such a URL cannot make the server talk to something on its own network.
//
//   - https only. Any other scheme (file:, data:, ftp:, ws:, ...) is refused. Plain http only to a loopback host, and
//     only with the caller's loopback flag (environment only, configfile.js): LEEWAY_WEBHOOK_ALLOW_LOOPBACK for
//     webhooks, LEEWAY_X402_ALLOW_LOOPBACK for x402 and MPP merchants (a mock in tests, a merchant on this machine),
//     LEEWAY_PAID_MCP_LOCAL for paid MCP servers.
//   - No credentials in the URL (user:pass@host).
//   - The host must resolve to public unicast addresses only: loopback, private (RFC 1918), CGNAT, link-local (cloud
//     metadata at 169.254.169.254 included), unspecified, multicast, reserved, documentation and benchmark ranges,
//     IPv6 unique-local / link-local / site-local, and IPv4-mapped, IPv4-translated, NAT64 and 6to4 forms of them are
//     refused. If ANY address of the name is refused, the request is not made. Loopback (127.0.0.0/8, ::1) only with
//     the loopback flag; the other private ranges never (paid MCP's LEEWAY_PAID_MCP_LOCAL alone also allows private
//     and link-local networks, as documented for it; cloud metadata addresses stay refused even then).
//   - The address that was checked is the address connected to (the request's own DNS lookup is replaced), so a name
//     that resolves differently a moment later (DNS rebinding) cannot redirect the request. TLS still verifies the
//     certificate for the host name.
//   - Redirects are never followed (a 3xx is returned as it is, or refused with redirect: 'error'), every request uses a
//     fresh connection (agent: false), the response body is capped (64 KB for webhooks, 1 MiB for merchants) and every
//     request has a total deadline (connection, request and the whole response: a server that sends a byte now and
//     then cannot hold it open).
// Errors name the host at most, never the path or query of the URL (Slack and Discord put their secret there).
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

const ON = ['on', 'true', '1', 'yes'];
export const WEBHOOK_LOOPBACK_FLAG = 'LEEWAY_WEBHOOK_ALLOW_LOOPBACK';
export const X402_LOOPBACK_FLAG = 'LEEWAY_X402_ALLOW_LOOPBACK';
/** LEEWAY_WEBHOOK_ALLOW_LOOPBACK: allow loopback webhook hosts (and plain http to them). Environment only (configfile.js). */
export const loopbackAllowed = (env = process.env) => ON.includes(String(env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK ?? '').trim().toLowerCase());
/**
 * LEEWAY_X402_ALLOW_LOOPBACK: allow x402 and MPP merchants on this machine (127.0.0.0/8, ::1, localhost), plain http
 * included, for local testing. Private and link-local networks stay refused. Environment only (configfile.js).
 */
export const x402LoopbackAllowed = (env = process.env) => ON.includes(String(env.LEEWAY_X402_ALLOW_LOOPBACK ?? '').trim().toLowerCase());
/**
 * What a refused local merchant tells the agent instead of the flag's name: merchant refusals reach the agent, and the
 * agent must not be told which switch opens this machine (the operator finds the flag in the docs).
 */
export const X402_LOOPBACK_HINT = 'local merchants are disabled, see the docs';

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
// the "this machine or a private network" ranges paid MCP's LEEWAY_PAID_MCP_LOCAL allows (allowPrivate): RFC 1918,
// CGNAT, link-local, IPv6 unique-local and link-local. Unspecified, multicast, reserved and documentation stay refused.
const privateNet = new net.BlockList();
for (const [a, p] of [['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) privateNet.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['fc00::', 7], ['fe80::', 10]]) privateNet.addSubnet(a, p, 'ipv6');
// cloud metadata endpoints (AWS / GCP / Azure / OpenStack, ECS task metadata, Alibaba Cloud, AWS IMDS over IPv6): refused
// even where private networks are allowed (LEEWAY_PAID_MCP_LOCAL). Mapped forms are unmapped first; NAT64, 6to4 and
// IPv4-compatible forms are in `blocked`, which allowPrivate never opens.
const metadata = new net.BlockList();
for (const a of ['169.254.169.254', '169.254.170.2', '100.100.100.200']) metadata.addAddress(a, 'ipv4');
metadata.addAddress('fd00:ec2::254', 'ipv6');
// the fix a loopback refusal names: the flag to set (webhooks, paid MCP: the operator reads it), or `hint` where the
// agent reads the refusal (x402 / MPP merchants: X402_LOOPBACK_HINT)
const loopbackFix = (flag, hint) => hint ?? `set ${flag}=on in the environment to allow it`;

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

/**
 * Why `ip` may not be a destination, or null. `allowLoopback`: 127.0.0.0/8 and ::1 (named after `flag` when refused,
 * or `hint` instead). `allowPrivate` (paid MCP's LEEWAY_PAID_MCP_LOCAL only): loopback, private and link-local
 * networks, cloud metadata addresses excepted.
 */
export function addressError(ip, { allowLoopback = loopbackAllowed(), allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint } = {}) {
  const a = unmap(String(ip).replace(/^\[|\]$/g, ''));
  const type = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
  if (!type) return 'not an IP address';
  if (loopback.check(a, type)) return allowLoopback || allowPrivate ? null : `a loopback address (${loopbackFix(flag, hint)})`;
  if (allowPrivate && metadata.check(a, type)) return 'a cloud metadata address (never allowed)';
  if (allowPrivate && privateNet.check(a, type)) return null;
  if (blocked.check(a, type)) return 'a private, link-local or reserved address';
  return null;
}

export const isLoopbackName = (h) => { const x = String(h).replace(/\.$/, ''); return x === 'localhost' || x.endsWith('.localhost'); };
export const isLoopbackIp = (ip) => { const a = unmap(String(ip).replace(/^\[|\]$/g, '')); return net.isIP(a) ? loopback.check(a, net.isIPv4(a) ? 'ipv4' : 'ipv6') : false; };

/**
 * Synchronous checks of a URL: parses, http(s) only, https (or http to a loopback host with the flag), no credentials,
 * and a literal IP or "localhost" host checked against the address rules. Names are checked when the request is made.
 * @returns {string|null} why the URL is refused, or null
 */
export function urlError(raw, { allowLoopback = loopbackAllowed(), allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { return 'not a valid URL'; }
  // any other scheme is refused outright, whatever fetch would make of it (file:, data:, ftp:, ws:, javascript:, blob:)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return `a ${u.protocol} URL is not https (only https URLs are requested)`;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (u.username || u.password) return `credentials in the URL are not allowed (${host})`;
  const literal = net.isIP(host) ? host : null;
  const local = literal ? isLoopbackIp(literal) : isLoopbackName(host);
  if (u.protocol !== 'https:' && !(local && (allowLoopback || allowPrivate))) return local ? `${u.protocol}//${host} is not https (plain http only to this machine, ${hint ? `and ${hint}` : `with ${flag}=on in the environment`})` : `${u.protocol}//${host} is not https`;
  if (literal) { const why = addressError(literal, { allowLoopback, allowPrivate, flag, hint }); if (why) return `${host} is ${why}`; }
  else if (isLoopbackName(host) && !(allowLoopback || allowPrivate)) return `${host} is a loopback address (${loopbackFix(flag, hint)})`;
  return null;
}

/**
 * The DNS lookup every guarded request uses unless one is passed in. Tests replace `lookup` to stub DNS (a name that
 * resolves to a private address, a rebinding answer) without any real resolution; nothing else does.
 */
export const resolver = { lookup: null };

/**
 * A dns.lookup replacement that refuses a name when any of its addresses is refused, and returns only checked ones.
 * `loopbackOnly` (plain http): every address must be a loopback address. Exported for tests.
 */
export function guardedLookup({ allowLoopback = false, allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint, lookup, loopbackOnly = false, label = 'webhook' } = {}) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    const resolve = lookup ?? resolver.lookup ?? dns.lookup;
    resolve(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIPv6(addrs) ? 6 : 4 }];
      if (!list.length) return cb(Object.assign(new Error(`${hostname} has no address`), { code: 'ENOTFOUND' }));
      for (const x of list) {
        const why = loopbackOnly && !isLoopbackIp(x.address) ? 'a non-loopback address over plain http' : addressError(x.address, { allowLoopback, allowPrivate, flag, hint });
        if (why) return cb(Object.assign(new Error(`${label} host ${hostname} resolves to ${why}`), { code: 'ELEEWAYSSRF' }));
      }
      if (options?.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

const hrefOf = (input) => (typeof input === 'string' ? input : input instanceof URL ? input.href : typeof input?.url === 'string' ? input.url : String(input));
function bodyBytes(body) {
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  throw new TypeError('guarded request: unsupported body type');
}

/**
 * fetch(), through the guard above. `init` takes fetch's method, headers, body (string or bytes) and signal, plus:
 *   timeout        total deadline in ms (connection, request and the whole response body), default 15 s
 *   maxBytes       response body cap: the body ends after this many bytes (the rest is never read), default 1 MiB
 *   allowLoopback  loopback hosts (and plain http to them); allowPrivate: private networks too (paid MCP local only)
 *   flag           the environment flag named when a loopback host is refused
 *   hint           said instead of the flag when the refusal reaches the agent (merchants: X402_LOOPBACK_HINT)
 *   label          what the host is, in error messages ("merchant", "webhook", ...): errors name the host only
 *   redirect       'manual' (default): a 3xx is returned as it is, never followed; 'error': a 3xx rejects
 *   lookup         a dns.lookup replacement (tests)
 * Resolves to a standard Response (its `url` is empty: nothing was followed). Rejects with code ELEEWAYSSRF when the URL
 * or an address of its host is refused (nothing was sent), ETIMEDOUT after the deadline, or the network error code.
 */
export function guardedFetch(input, init = {}) {
  const { method = 'GET', headers, body, signal, redirect = 'manual', timeout = 15000, maxBytes = 1 << 20, allowLoopback = false, allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint, label = 'request', lookup } = init;
  return new Promise((resolve, reject) => {
    const href = hrefOf(input);
    const why = urlError(href, { allowLoopback, allowPrivate, flag, hint });
    if (why) return reject(Object.assign(new Error(`${label} URL refused: ${why}`), { code: 'ELEEWAYSSRF' }));
    const u = new URL(href);
    const host = u.hostname;
    let data;
    try { data = bodyBytes(body); } catch (e) { return reject(e); }
    if (signal?.aborted) return reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const hdrs = {};
    for (const [k, v] of new Headers(headers ?? {})) hdrs[k] = v;
    if (!('user-agent' in hdrs)) hdrs['user-agent'] = 'leeway-mcp';
    hdrs['accept-encoding'] = 'identity'; // the body is read as sent: no decompression bomb, the cap counts real bytes
    if (data) hdrs['content-length'] = String(data.length);
    else delete hdrs['content-length'];
    const mod = u.protocol === 'https:' ? https : http;
    // one total deadline and one abort path for the whole exchange, response body included; the settle-once guard makes
    // a late event unable to resolve after a rejection
    let settled = false, finished = false, req = null, res0 = null, sc = null;
    const cleanup = () => { finished = true; clearTimeout(deadline); signal?.removeEventListener?.('abort', onAbort); };
    const fail = (e) => {
      if (finished) return;
      cleanup();
      if (!settled) { settled = true; reject(e); } else { try { sc?.error(e); } catch { /* already closed */ } }
      res0?.destroy(); req?.destroy();
    };
    const onAbort = () => fail(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const deadline = setTimeout(() => fail(Object.assign(new Error(`${label} ${host} timed out`), { code: 'ETIMEDOUT' })), timeout);
    deadline.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const onResponse = (res) => {
      res0 = res;
      const status = res.statusCode;
      if (!(status >= 200 && status <= 599)) return fail(Object.assign(new Error(`${label} ${host} answered with HTTP status ${status}`), { code: 'EBADSTATUS' }));
      if (status >= 300 && status < 400 && redirect === 'error') return fail(Object.assign(new TypeError(`${label} ${host} answered with a redirect (HTTP ${status}); redirects are not followed`), { code: 'EREDIRECT' }));
      const h = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) { try { h.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch { /* a header fetch would refuse */ } }
      const noBody = method === 'HEAD' || [204, 205, 304].includes(status);
      let n = 0;
      const stream = noBody ? null : new ReadableStream({
        start(c) { sc = c; },
        cancel() { cleanup(); res.destroy(); req.destroy(); },
      });
      const end = () => { if (finished) return; cleanup(); try { sc?.close(); } catch { /* cancelled */ } };
      res.on('data', (chunk) => {
        if (finished || !sc) return;
        const room = maxBytes - n;
        if (chunk.length < room) { n += chunk.length; sc.enqueue(new Uint8Array(chunk)); return; }
        // the cap: keep what fits and stop reading (the rest of the body is never read)
        if (room > 0) sc.enqueue(new Uint8Array(chunk.subarray(0, room)));
        n = maxBytes; end(); res.destroy(); req.destroy();
      });
      res.on('end', end);
      res.on('error', (e) => fail(Object.assign(new Error(`${label} ${host}: ${e?.code || 'response failed'}`), { code: e?.code })));
      res.on('close', () => { if (!res.complete) fail(Object.assign(new Error(`${label} ${host}: the response ended early`), { code: 'ECONNRESET' })); else end(); });
      let out;
      try { out = new Response(stream, { status, statusText: String(res.statusMessage ?? ''), headers: h }); } catch { out = new Response(stream, { status, headers: h }); }
      settled = true;
      resolve(out);
      if (noBody) res.resume();
    };
    try {
      req = mod.request(u, {
        method, headers: hdrs,
        lookup: guardedLookup({ allowLoopback, allowPrivate, flag, hint, lookup, loopbackOnly: u.protocol !== 'https:', label }),
        agent: false, // a fresh connection: never a pooled socket opened to an address checked under other rules
      }, onResponse);
    } catch (e) { return fail(e); } // a connection refused synchronously (a sandbox's socket guard): nothing was sent
    req.on('error', (e) => fail(e?.code === 'ELEEWAYSSRF' || e?.code === 'ETIMEDOUT' ? e : Object.assign(new Error(`${label} ${host}: ${e?.code || 'request failed'}`), { code: e?.code })));
    req.end(data ?? undefined);
  });
}

/**
 * POSTs a JSON body to a webhook URL through the guard. Resolves to { ok, status, text } (text: the response body, at
 * most 64 KB); rejects when the URL or its address is refused, on a network error or after the timeout.
 */
export async function postJson(raw, body, { headers = {}, timeout = 5000, allowLoopback = loopbackAllowed(), lookup, maxBytes = 65536 } = {}) {
  const res = await guardedFetch(raw, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'leeway-mcp', ...headers },
    timeout, maxBytes, allowLoopback, lookup, label: 'webhook', flag: WEBHOOK_LOOPBACK_FLAG,
  });
  let text = '';
  try { text = await res.text(); } catch (e) { if (e?.code === 'ETIMEDOUT' || e?.code === 'ELEEWAYSSRF') throw e; /* a body cut short: what arrived is enough */ }
  return { ok: res.status >= 200 && res.status < 300, status: res.status, text };
}

/** What notify.js sends through. Tests that capture outbound requests in-process replace `post`; nothing else does. */
export const transport = { post: postJson };

/* ---------------- x402 and MPP merchants ---------------- */
/** The largest merchant response body Leeway reads (x402_quote, x402_pay, MPP): the rest is never read. */
export const MERCHANT_MAX_BYTES = 1 << 20;
/** Why a merchant URL is refused before any request is made (x402_quote, x402_pay, MPP), or null. */
export const merchantUrlError = (url, env = process.env) => urlError(url, { allowLoopback: x402LoopbackAllowed(env), flag: X402_LOOPBACK_FLAG, hint: X402_LOOPBACK_HINT });
/**
 * The fetch x402_quote and x402_pay use by default: guarded (public https merchants only; loopback with
 * LEEWAY_X402_ALLOW_LOOPBACK=on), never following a redirect, 1 MiB at most, a 30 s total deadline (callers pass a
 * shorter signal).
 */
export const merchantFetch = (input, init = {}) => (merchantTransport.fetch
  ? merchantTransport.fetch(input, init)
  : guardedFetch(input, { ...init, timeout: 30000, maxBytes: MERCHANT_MAX_BYTES, allowLoopback: x402LoopbackAllowed(), allowPrivate: false, flag: X402_LOOPBACK_FLAG, hint: X402_LOOPBACK_HINT, label: 'merchant' }));
/**
 * What merchantFetch sends through. Test fixtures that answer stub merchants inside the server process (a `node --import`
 * preload such as test/fixtures/chain-stub.mjs) set `fetch`; nothing else does. It replaces only the transport: the
 * merchant URL is still checked first (execute.js), so it never widens what an agent may name.
 */
export const merchantTransport = { fetch: null };
