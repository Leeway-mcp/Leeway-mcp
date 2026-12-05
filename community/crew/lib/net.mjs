// Network helpers for the Crew API: IP parsing and truncation, rate-limit keys, sliding-window limiters and the
// trusted-proxy rule for X-Forwarded-For. Same rules as Leeway Ops (community/ops/lib/ip.mjs and server.mjs on
// release/wave2); copied here because Ops is not on main yet. When both are on main, share one module.
import { createHash, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';

export const V4_PREFIX = 24;
export const V6_RATE_PREFIX = 40;
/** Header the edge Caddy sets to CREW_PROXY_SECRET (README, deploy section). */
export const PROXY_SECRET_HEADER = 'x-leeway-proxy';

/** "::ffff:1.2.3.4" -> "1.2.3.4"; strips a zone id and brackets. Returns null when not an IP. */
export function normalizeIp(raw) {
  let s = String(raw ?? '').trim();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  s = s.replace(/%.*$/, '');
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (m) s = m[1];
  const v = net.isIP(s);
  if (!v) return null;
  return v === 4 ? s.split('.').map((x) => String(Number(x))).join('.') : s.toLowerCase();
}

function v6Bytes(s) {
  let tail = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) { tail = v4[1].split('.').map(Number); s = s.slice(0, -v4[1].length) + '0:0'; }
  const [head, rest] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [];
  const r = rest === null ? [] : (rest ? rest.split(':') : []);
  const groups = rest === null ? h : [...h, ...Array(8 - h.length - r.length).fill('0'), ...r];
  const b = Buffer.alloc(16);
  groups.forEach((g, i) => b.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  if (tail.length) { b[12] = tail[0]; b[13] = tail[1]; b[14] = tail[2]; b[15] = tail[3]; }
  return b;
}
function ipKey(ip) {
  const n = normalizeIp(ip);
  if (!n) return null;
  if (net.isIPv4(n)) { const b = Buffer.alloc(16); b[10] = 0xff; b[11] = 0xff; n.split('.').forEach((x, i) => { b[12 + i] = Number(x); }); return b; }
  return v6Bytes(n);
}
function v6Text(b) {
  const g = []; for (let i = 0; i < 16; i += 2) g.push(b.readUInt16BE(i));
  let best = -1, bestLen = 1;
  for (let i = 0; i < 8;) { if (g[i] !== 0) { i++; continue; } let j = i; while (j < 8 && g[j] === 0) j++; if (j - i > bestLen) { best = i; bestLen = j - i; } i = j; }
  const hex = g.map((x) => x.toString(16));
  if (best < 0) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}
/** "203.0.113.77" -> "203.0.113.0/24"; IPv6 to /bits. null when not an IP. */
export function truncateIp(ip, v6Bits = 48) {
  const n = normalizeIp(ip);
  if (!n) return null;
  if (net.isIPv4(n)) { const p = n.split('.'); return `${p[0]}.${p[1]}.${p[2]}.0/${V4_PREFIX}`; }
  const b = v6Bytes(n); b.fill(0, v6Bits / 8);
  return `${v6Text(b)}/${v6Bits}`;
}
/** Rate-limit key: IPv4 /24, IPv6 /40 (one subscriber often holds many /48s). */
export const rateKey = (ip) => truncateIp(ip, V6_RATE_PREFIX) || 'unknown';

/** Does ip fall inside "a.b.c.d/n" or "x::/n" (or equal a plain address)? */
export function inCidr(ip, cidr) {
  const [base, bitsRaw] = String(cidr ?? '').split('/');
  const a = ipKey(ip), b = ipKey(base);
  if (!a || !b) return false;
  const v4 = net.isIPv4(normalizeIp(base));
  if (v4 !== net.isIPv4(normalizeIp(ip))) return false;
  const max = v4 ? 32 : 128;
  const bits = bitsRaw === undefined ? max : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return false;
  const total = (v4 ? 96 : 0) + bits;
  const full = Math.floor(total / 8), rest = total % 8;
  if (a.subarray(0, full).compare(b.subarray(0, full)) !== 0) return false;
  return rest === 0 || (a[full] >> (8 - rest)) === (b[full] >> (8 - rest));
}

/** Constant-time string comparison (hashes first, so lengths do not leak either). */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** Sliding-window counter in memory (a restart resets it): hit(key) -> true when over the limit. */
export function limiter(max, windowMs, now = Date.now) {
  const m = new Map();
  return {
    hit(key) {
      const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs); xs.push(t);
      if (xs.length > max + 1) xs.splice(0, xs.length - max - 1);
      m.set(key, xs);
      if (m.size > 50_000) for (const [k, v] of m) if (!v.length || t - v[v.length - 1] >= windowMs) m.delete(k);
      return xs.length > max;
    },
    /** ms until hit(key) would pass again (0 if it would pass now). */
    retryMs(key) {
      const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs);
      return xs.length < max ? 0 : xs[xs.length - max] + windowMs - t;
    },
  };
}

const isLoopback = (ip) => ip === '::1' || /^127\./.test(ip);
/**
 * Who is the client. X-Forwarded-For (its LAST entry, the one the edge Caddy wrote) is believed only from a trusted
 * proxy: never without trustProxy; with a proxy secret only when the X-Leeway-Proxy header carries it; otherwise
 * only from loopback, a listed CIDR or a listed host name (resolved every minute). Everyone else: the TCP peer.
 */
export function makeClientIp({ trustProxy = false, proxySecret = '', trustedProxies = [] } = {}) {
  const trusted = trustedProxies.map((s) => String(s).trim()).filter(Boolean);
  const literal = trusted.filter((s) => net.isIP(s.split('/')[0]));
  const names = trusted.filter((s) => !net.isIP(s.split('/')[0]));
  let resolved = new Set();
  const resolveNames = () => Promise.all(names.map((n) => dns.promises.lookup(n, { all: true }).then((xs) => xs.map((x) => normalizeIp(x.address)), () => []))).then((xs) => { resolved = new Set(xs.flat().filter(Boolean)); });
  const ready = names.length ? resolveNames() : Promise.resolve();
  const timer = names.length ? setInterval(resolveNames, 60_000) : null;
  timer?.unref?.();
  function fromTrustedProxy(req) {
    if (!trustProxy) return false;
    if (proxySecret && !safeEqual(req.headers[PROXY_SECRET_HEADER], proxySecret)) return false;
    if (proxySecret && !trusted.length) return true;
    const peer = normalizeIp(req.socket.remoteAddress) || '';
    return isLoopback(peer) || resolved.has(peer) || literal.some((c) => inCidr(peer, c));
  }
  function clientIp(req) {
    if (fromTrustedProxy(req)) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      const last = normalizeIp(xff[xff.length - 1]);
      if (last) return last;
    }
    return normalizeIp(req.socket.remoteAddress) || '0.0.0.0';
  }
  return { clientIp, ready, close: () => { if (timer) clearInterval(timer); } };
}
