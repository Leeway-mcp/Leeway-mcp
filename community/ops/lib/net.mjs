// HTTP helpers shared by Leeway Ops (community/ops/server.mjs) and the Crew Pass API (community/crew/server.mjs):
// sliding-window rate limiters and the trusted-proxy rule for X-Forwarded-For. IP parsing and truncation live in
// ./ip.mjs. One module, so the two services behind the edge Caddy can never drift apart on who the client is.
import { createHash, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { inCidr, normalizeIp } from './ip.mjs';

/** Header the edge Caddy sets to the service's proxy secret (OPS_PROXY_SECRET, CREW_PROXY_SECRET; docs/OPS-DEPLOY.md). */
export const PROXY_SECRET_HEADER = 'x-leeway-proxy';

/** Constant-time comparison of two non-empty strings (hashed first, so the length does not leak either). */
export function secretEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/**
 * Sliding-window counter, in memory (a restart resets it): hit(key) -> true when over the limit.
 *
 * Each key keeps its hit times oldest first in an array with a moving head (expired hits are skipped, the array is
 * compacted now and then), so a hit costs O(1) amortised even for a global key with a limit of tens of thousands per
 * minute (the old filter() copied the whole array on every hit). A key keeps at most max + 1 hits (what retryMs
 * needs). Keys whose hits have all left the window are swept at most once a second once there are more than
 * `sweepAbove` of them; above `maxKeys` the oldest keys are dropped (their counts restart: a bound on memory under a
 * flood of distinct keys, never a way around a limit for a key that keeps hitting).
 */
export function limiter(max, windowMs, now = Date.now, { sweepAbove = 50_000, maxKeys = 200_000 } = {}) {
  const m = new Map(); // key -> { a: number[], h: head index }
  let sweptAt = -Infinity;
  const live = (e, t) => {
    const { a } = e;
    if (a.length && a[a.length - 1] > t) { e.a = a.slice(e.h).filter((x) => t - x < windowMs).sort((x, y) => x - y); e.h = 0; } // the clock went back
    while (e.h < e.a.length && t - e.a[e.h] >= windowMs) e.h++;
    if (e.h > 64 && e.h * 2 > e.a.length) { e.a = e.a.slice(e.h); e.h = 0; }
    return e.a.length - e.h;
  };
  function sweep(t) {
    if (m.size <= sweepAbove || t - sweptAt < 1000) return;
    sweptAt = t;
    for (const [k, e] of m) if (!e.a.length || t - e.a[e.a.length - 1] >= windowMs) m.delete(k);
    if (m.size > maxKeys) for (const k of m.keys()) { if (m.size <= maxKeys * 0.9) break; m.delete(k); }
  }
  return {
    hit(key) {
      const t = now();
      let e = m.get(key);
      if (!e) { e = { a: [], h: 0 }; m.set(key, e); }
      let n = live(e, t);
      e.a.push(t); n++;
      if (n > max + 1) { e.h += n - max - 1; n = max + 1; } // a flooding key keeps only what retryMs needs
      sweep(t);
      return n > max;
    },
    /** ms until hit(key) would pass again (0 if it would pass now): when enough old hits have left the window. */
    retryMs(key) {
      const t = now(); const e = m.get(key);
      if (!e) return 0;
      const n = live(e, t);
      return n < max ? 0 : e.a[e.a.length - max] + windowMs - t;
    },
    /** keys held (metrics) */
    size: () => m.size,
  };
}

const isLoopback = (ip) => ip === '::1' || /^127\./.test(ip);

/**
 * Who is the client. X-Forwarded-For (its LAST entry, the one the edge Caddy wrote) is believed only from a trusted
 * proxy: never without trustProxy; with a proxy secret only when the X-Leeway-Proxy header carries it (the secret
 * alone identifies the edge Caddy when no proxy list is given); otherwise only from loopback, a listed CIDR or a
 * listed host name (resolved every minute). Everyone else: the TCP peer address.
 * -> { clientIp(req), ready: Promise (first name resolution), close() }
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
    if (proxySecret && !secretEqual(req.headers[PROXY_SECRET_HEADER], proxySecret)) return false;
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
