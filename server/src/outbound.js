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
//     IPv6 unique-local / link-local / site-local, and IPv4-mapped and IPv4-translated forms of them are refused. A NAT64
//     address (64:ff9b::/96, and 64:ff9b:1::/96 of the local-use 64:ff9b:1::/48) is judged as the IPv4 address it
//     carries, with no flag: a public one passes (an IPv4-only merchant seen through DNS64), any other is refused. The
//     rest of 64:ff9b::/32 (64:ff9b:1::/48 included: where the IPv4 address sits depends on the operator's prefix
//     length) and 6to4 (2002::/16) stay refused whole. Not covered: a network-specific NAT64 prefix (RFC 6052) that an
//     operator picks for its own DNS64 network is ordinary public IPv6 here, so a name that resolves to such a prefix
//     with a private IPv4 address embedded reaches that address through the operator's translator (THREAT_MODEL S49).
//     If ANY address of the name is refused, the request is not made. Loopback (127.0.0.0/8, ::1)
//     only with the loopback flag; the other private ranges never (paid MCP's LEEWAY_PAID_MCP_LOCAL alone also allows private
//     and link-local networks, as documented for it; cloud metadata addresses stay refused even then).
//   - The address that was checked is the address connected to (the request's own DNS lookup is replaced), so a name
//     that resolves differently a moment later (DNS rebinding) cannot redirect the request. TLS still verifies the
//     certificate for the host name.
//   - Redirects are never followed (a 3xx is returned as it is, or refused with redirect: 'error'), every request uses a
//     fresh connection (agent: false), the response body is capped (64 KB for webhooks, 1 MiB for merchants) and every
//     request has a total deadline (connection, request and the whole response: a server that sends a byte now and
//     then cannot hold it open).
// Errors name the host at most, never the path or query of the URL (Slack and Discord put their secret there).
// With `neutral` (merchants, paid MCP servers: the agent reads the error), a name that does not resolve and a name that
// resolves to a refused address get one message, so the refusal cannot tell an agent which internal names exist; the
// error's non-enumerable `guard` ({ cls, reason }) keeps the precise reason for the owner's ledger (never an address).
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
  ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 32], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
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
// even where private networks are allowed (LEEWAY_PAID_MCP_LOCAL). Mapped forms are unmapped first; NAT64 forms are
// judged as their IPv4 address with no flag; 6to4 and IPv4-compatible forms are in `blocked`, which allowPrivate never opens.
const metadata = new net.BlockList();
for (const a of ['169.254.169.254', '169.254.170.2', '100.100.100.200']) metadata.addAddress(a, 'ipv4');
metadata.addAddress('fd00:ec2::254', 'ipv6');
// the fix a loopback refusal names: the flag to set (webhooks, paid MCP: the operator reads it), or `hint` where the
// agent reads the refusal (x402 / MPP merchants: X402_LOOPBACK_HINT)
const loopbackFix = (flag, hint) => hint ?? `set ${flag}=on in the environment to allow it`;

// an IPv6 address as its 16 bytes (any spelling: '::', a dotted IPv4 tail, leading zeros, a zone id), or null
function v6Bytes(ip) {
  let s = String(ip).replace(/%.*$/, '');
  if (!net.isIPv6(s)) return null;
  let tail = null;
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) { if (!net.isIPv4(dotted[2])) return null; tail = dotted[2].split('.').map(Number); s = `${dotted[1]}0:0`; }
  const [head, rest] = s.split('::');
  const hs = head ? head.split(':') : [];
  const rs = rest === undefined ? null : rest ? rest.split(':') : [];
  const groups = rs === null ? hs : [...hs, ...Array(Math.max(0, 8 - hs.length - rs.length)).fill('0'), ...rs];
  if (groups.length !== 8) return null;
  const b = groups.flatMap((g) => { const v = parseInt(g, 16); return [v >> 8, v & 255]; });
  if (tail) b.splice(12, 4, ...tail);
  return b;
}
const v4At = (b, i) => `${b[i]}.${b[i + 1]}.${b[i + 2]}.${b[i + 3]}`;
const zeros = (b, from, to) => b.slice(from, to).every((x) => x === 0);

// IPv4-mapped (::ffff:0:0/96, any spelling) -> the IPv4 address ('::ffff:7f00:1' -> '127.0.0.1'); any other address unchanged
function unmap(ip) {
  const b = net.isIPv6(String(ip).replace(/%.*$/, '')) ? v6Bytes(ip) : null;
  return b && zeros(b, 0, 10) && b[10] === 255 && b[11] === 255 ? v4At(b, 12) : ip;
}
/**
 * NAT64 (RFC 6052 / RFC 8215): the IPv4 address a NAT64 address stands for, or null. The well-known prefix
 * 64:ff9b::/96 carries it in the last 32 bits. In the local-use 64:ff9b:1::/48 the operator picks the prefix length, and
 * with it where the IPv4 address sits, so only 64:ff9b:1::/96 (bits 48-95 zero) is decoded: read with any shorter
 * prefix length, such an address carries an address in 0.0.0.0/8, which no translator forwards. Exported for tests.
 */
export function nat64Embedded(ip) {
  const b = v6Bytes(String(ip).replace(/^\[|\]$/g, ''));
  if (!b || !(b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b)) return null;
  if (zeros(b, 4, 12)) return v4At(b, 12);
  if (b[4] === 0 && b[5] === 1 && zeros(b, 6, 12)) return v4At(b, 12);
  return null;
}

/**
 * The guard's classes of a refused destination: loopback, metadata (cloud metadata endpoints), private (RFC 1918, CGNAT,
 * link-local, IPv6 unique-local and link-local), reserved (everything else in `blocked`); urlVerdict adds not_https,
 * credentials and invalid; callers add redirect and dns. The owner's ledger records the class (outbound_refused).
 */
function classOf(a, type) {
  if (loopback.check(a, type)) return 'loopback';
  if (metadata.check(a, type)) return 'metadata';
  if (privateNet.check(a, type)) return 'private';
  if (blocked.check(a, type)) return 'reserved';
  return null;
}
// what the owner's ledger says a refused address is (outbound_refused): the class, never the address
const OWNER_DESC = { loopback: 'a loopback address', metadata: 'a cloud metadata address', private: 'a private or link-local address', reserved: 'a reserved address' };
const GENERIC = 'a private, link-local or reserved address';

/**
 * Why `ip` may not be a destination, as { cls, why, owner }, or null. `why` is the refusal text (as in 1.4 but for NAT64),
 * `owner` the owner-facing description of the class. `allowLoopback`: 127.0.0.0/8 and ::1 (named after `flag` when
 * refused, or `hint` instead). `allowPrivate` (paid MCP's LEEWAY_PAID_MCP_LOCAL only): loopback, private and link-local
 * networks, cloud metadata addresses excepted. A NAT64 address is judged as its IPv4 address with neither flag: the
 * translator is not this machine, and a NAT64 form of a private address is a way into someone's private network.
 */
export function addressVerdict(ip, { allowLoopback = loopbackAllowed(), allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint } = {}) {
  const raw = String(ip).replace(/^\[|\]$/g, '');
  const n64 = nat64Embedded(raw);
  if (n64) {
    const cls = classOf(n64, 'ipv4');
    return cls ? { cls, nat64: true, why: `a NAT64 form of ${cls === 'loopback' ? 'a loopback address' : cls === 'metadata' && allowPrivate ? 'a cloud metadata address' : GENERIC} (never allowed)`, owner: `${OWNER_DESC[cls]} (NAT64 form)` } : null;
  }
  const a = unmap(raw);
  const type = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
  if (!type) return { cls: 'invalid', why: 'not an IP address', owner: 'not an IP address' };
  const cls = classOf(a, type);
  if (!cls) return null;
  const v = (why) => ({ cls, why, owner: OWNER_DESC[cls] });
  if (cls === 'loopback') return allowLoopback || allowPrivate ? null : v(`a loopback address (${loopbackFix(flag, hint)})`);
  if (cls === 'metadata') return v(allowPrivate ? 'a cloud metadata address (never allowed)' : GENERIC);
  if (cls === 'private') return allowPrivate ? null : v(GENERIC);
  return v(GENERIC);
}
/** Why `ip` may not be a destination, or null (addressVerdict's text). */
export const addressError = (ip, opts = {}) => addressVerdict(ip, opts)?.why ?? null;

export const isLoopbackName = (h) => { const x = String(h).replace(/\.$/, ''); return x === 'localhost' || x.endsWith('.localhost'); };
export const isLoopbackIp = (ip) => { const a = unmap(String(ip).replace(/^\[|\]$/g, '')); return net.isIP(a) ? loopback.check(a, net.isIPv4(a) ? 'ipv4' : 'ipv6') : false; };

/**
 * Synchronous checks of a URL: parses, http(s) only, https (or http to a loopback host with the flag), no credentials,
 * and a literal IP or "localhost" host checked against the address rules. Names are checked when the request is made.
 * @returns {{ cls: string, why: string, owner: string, host: string }|null} why the URL is refused (`why`: the refusal
 * text; `owner`: the owner's ledger text, host only; `cls`: the guard class, see classOf), or null
 */
export function urlVerdict(raw, { allowLoopback = loopbackAllowed(), allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { return { cls: 'invalid', why: 'not a valid URL', owner: 'not a valid URL', host: '' }; }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  // any other scheme is refused outright, whatever fetch would make of it (file:, data:, ftp:, ws:, javascript:, blob:)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { cls: 'not_https', why: `a ${u.protocol} URL is not https (only https URLs are requested)`, owner: `a ${u.protocol.replace(/[^a-z0-9+.:-]/gi, '?').slice(0, 20)} URL (not https)`, host };
  if (u.username || u.password) return { cls: 'credentials', why: `credentials in the URL are not allowed (${host})`, owner: `${host}: credentials in the URL`, host };
  const literal = net.isIP(host) ? host : null;
  const local = literal ? isLoopbackIp(literal) : isLoopbackName(host);
  const lit = literal ? addressVerdict(literal, { allowLoopback, allowPrivate, flag, hint }) : null;
  if (u.protocol !== 'https:' && !(local && (allowLoopback || allowPrivate))) {
    const why = local ? `${u.protocol}//${host} is not https (plain http only to this machine, ${hint ? `and ${hint}` : `with ${flag}=on in the environment`})` : `${u.protocol}//${host} is not https`;
    // the owner's class: the address's own when the literal is refused anyway, else not_https
    return lit ? { cls: lit.cls, why, owner: `${host} is ${lit.owner} (plain http)`, host } : local ? { cls: 'loopback', why, owner: `${host} is this machine (plain http)`, host } : { cls: 'not_https', why, owner: `http://${host} is not https`, host };
  }
  if (lit) return { cls: lit.cls, why: `${host} is ${lit.why}`, owner: `${host} is ${lit.owner}`, host };
  if (!literal && isLoopbackName(host) && !(allowLoopback || allowPrivate)) return { cls: 'loopback', why: `${host} is a loopback address (${loopbackFix(flag, hint)})`, owner: `${host} is a loopback name`, host };
  return null;
}
/** Why a URL is refused before any request (urlVerdict's text), or null. */
export const urlError = (raw, opts = {}) => urlVerdict(raw, opts)?.why ?? null;

/**
 * The DNS lookup every guarded request uses unless one is passed in. Tests replace `lookup` to stub DNS (a name that
 * resolves to a private address, a rebinding answer) without any real resolution; nothing else does.
 */
export const resolver = { lookup: null };

/**
 * A dns.lookup replacement that refuses a name when any of its addresses is refused, and returns only checked ones.
 * `loopbackOnly` (plain http): every address must be a loopback address. `neutral` (merchants, paid MCP servers: the
 * agent reads the refusal): a name that does not resolve, has no address, or has any refused address other than this
 * machine is refused with one message (code ELEEWAYSSRF), "<label> host <name> does not resolve to a public address",
 * so the answer does not tell an internal name from a missing one; a loopback answer keeps its own message (with the
 * hint). The error's non-enumerable `guard` ({ cls, reason, stage: 'name' }) has the precise class (`dns` when the name
 * does not resolve) and reason for the owner: the host name and the class of the address, never the address. Exported
 * for tests.
 */
export function guardedLookup({ allowLoopback = false, allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint, lookup, loopbackOnly = false, label = 'webhook', neutral = false } = {}) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    const resolve = lookup ?? resolver.lookup ?? dns.lookup;
    const refuse = (cls, precise, owner) => {
      const e = Object.assign(new Error(neutral && cls !== 'loopback' ? `${label} host ${hostname} does not resolve to a public address` : `${label} host ${hostname} ${precise}`), { code: 'ELEEWAYSSRF' });
      Object.defineProperty(e, 'guard', { value: { cls, reason: `${hostname} ${owner}`, stage: 'name' }, enumerable: false });
      return cb(e);
    };
    resolve(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
      if (err) return neutral ? refuse('dns', 'does not resolve', `does not resolve (${String(err.code ?? 'DNS error').replace(/[^A-Z0-9_]/gi, '').slice(0, 24)})`) : cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIPv6(addrs) ? 6 : 4 }];
      if (!list.length) return neutral ? refuse('dns', 'has no address', 'has no address') : cb(Object.assign(new Error(`${hostname} has no address`), { code: 'ENOTFOUND' }));
      // every answer is judged; the refusal reported is the first one that is not this machine, if any (so a name
      // with a loopback and a private answer gets the neutral message)
      let first = null;
      for (const x of list) {
        const v = addressVerdict(x.address, { allowLoopback, allowPrivate, flag, hint });
        const r = loopbackOnly && !isLoopbackIp(x.address)
          ? { cls: v?.cls ?? 'not_https', why: 'a non-loopback address over plain http', owner: v ? `${v.owner} (plain http)` : 'a non-loopback address over plain http' }
          : v;
        if (r && (!first || (first.cls === 'loopback' && r.cls !== 'loopback'))) first = r;
      }
      if (first) return refuse(first.cls, `resolves to ${first.why}`, `resolves to ${first.owner}`);
      if (options?.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

/**
 * The owner's ledger text for a redirect the guard refused: the host, the status and the host the Location names (never
 * its path or query: a Location can carry a token), at most 100 characters of host-name characters.
 */
export function redirectOwnerText(host, status, location) {
  let to = '';
  try { if (location) to = new URL(String(location), `https://${host}/`).host; } catch { to = ''; }
  to = to.toLowerCase().replace(/[^a-z0-9.:[\]-]/g, '?').slice(0, 100);
  return `${host} answered with a redirect${Number.isInteger(status) ? ` (HTTP ${status})` : ''}${to ? ` to ${to}` : ''}`;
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
 *   neutral        one refusal text for a name that does not resolve and one that resolves to a refused address
 *                  (merchants, paid MCP: the agent reads it); the precise reason stays in the error's `guard`
 *   redirect       'manual' (default): a 3xx is returned as it is, never followed; 'error': a 3xx rejects
 *   lookup         a dns.lookup replacement (tests)
 * Resolves to a standard Response (its `url` is empty: nothing was followed). Rejects with code ELEEWAYSSRF when the URL
 * or an address of its host is refused (nothing was sent), ETIMEDOUT after the deadline, or the network error code.
 */
export function guardedFetch(input, init = {}) {
  const { method = 'GET', headers, body, signal, redirect = 'manual', timeout = 15000, maxBytes = 1 << 20, allowLoopback = false, allowPrivate = false, flag = WEBHOOK_LOOPBACK_FLAG, hint, label = 'request', lookup, neutral = false } = init;
  return new Promise((resolve, reject) => {
    const href = hrefOf(input);
    const v = urlVerdict(href, { allowLoopback, allowPrivate, flag, hint });
    if (v) {
      const e = Object.assign(new Error(`${label} URL refused: ${v.why}`), { code: 'ELEEWAYSSRF' });
      Object.defineProperty(e, 'guard', { value: { cls: v.cls, reason: v.owner }, enumerable: false });
      return reject(e);
    }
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
      if (status >= 300 && status < 400 && redirect === 'error') {
        const e = Object.assign(new TypeError(`${label} ${host} answered with a redirect (HTTP ${status}); redirects are not followed`), { code: 'EREDIRECT' });
        Object.defineProperty(e, 'guard', { value: { cls: 'redirect', reason: redirectOwnerText(host, status, res.headers?.location) }, enumerable: false });
        return fail(e);
      }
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
        lookup: guardedLookup({ allowLoopback, allowPrivate, flag, hint, lookup, loopbackOnly: u.protocol !== 'https:', label, neutral }),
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
export const merchantUrlError = (url, env = process.env) => merchantUrlVerdict(url, env)?.why ?? null;
/** merchantUrlError with the guard class and the owner's text (urlVerdict), or null. */
export const merchantUrlVerdict = (url, env = process.env) => urlVerdict(url, { allowLoopback: x402LoopbackAllowed(env), flag: X402_LOOPBACK_FLAG, hint: X402_LOOPBACK_HINT });
/**
 * The fetch x402_quote and x402_pay use by default: guarded (public https merchants only; loopback with
 * LEEWAY_X402_ALLOW_LOOPBACK=on), never following a redirect, 1 MiB at most, a 30 s total deadline (callers pass a
 * shorter signal), and the neutral refusal for names (see guardedLookup).
 */
export const merchantFetch = (input, init = {}) => (merchantTransport.fetch
  ? merchantTransport.fetch(input, init)
  : guardedFetch(input, { ...init, timeout: 30000, maxBytes: MERCHANT_MAX_BYTES, allowLoopback: x402LoopbackAllowed(), allowPrivate: false, flag: X402_LOOPBACK_FLAG, hint: X402_LOOPBACK_HINT, label: 'merchant', neutral: true }));
/**
 * What merchantFetch sends through. Test fixtures that answer stub merchants inside the server process (a `node --import`
 * preload such as test/fixtures/chain-stub.mjs) set `fetch`; nothing else does. It replaces only the transport: the
 * merchant URL is still checked first (execute.js), so it never widens what an agent may name.
 */
export const merchantTransport = { fetch: null };
