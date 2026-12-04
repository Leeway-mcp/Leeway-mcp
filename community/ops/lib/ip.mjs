// IP helpers for Leeway Ops: parse IPv4/IPv6, truncate (IPv4 /24, IPv6 /48, the same masks as the site's Caddy
// access log), 16-byte sortable keys for the offline range databases, and the daily visitor id.
// Nothing here touches the disk or the network.
import { createHmac, randomBytes } from 'node:crypto';
import net from 'node:net';

export const V4_PREFIX = 24;
export const V6_PREFIX = 48;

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
  // expand "::" and an embedded IPv4 tail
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

/** 16-byte big-endian key; IPv4 is mapped to ::ffff:a.b.c.d so one memcmp order covers both families. */
export function ipKey(ip) {
  const n = normalizeIp(ip);
  if (!n) return null;
  if (net.isIPv4(n)) { const b = Buffer.alloc(16); b[10] = 0xff; b[11] = 0xff; n.split('.').forEach((x, i) => { b[12 + i] = Number(x); }); return b; }
  return v6Bytes(n);
}

/** RFC 5952 text: the longest run (2+) of zero groups becomes "::". */
function v6Text(b) {
  const g = []; for (let i = 0; i < 16; i += 2) g.push(b.readUInt16BE(i));
  let best = -1, bestLen = 1;
  for (let i = 0; i < 8;) { if (g[i] !== 0) { i++; continue; } let j = i; while (j < 8 && g[j] === 0) j++; if (j - i > bestLen) { best = i; bestLen = j - i; } i = j; }
  const hex = g.map((x) => x.toString(16));
  if (best < 0) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

/** "203.0.113.77" -> "203.0.113.0/24"; "2001:db8:1:2::5" -> "2001:db8:1::/48". null when not an IP. */
export function truncateIp(ip) {
  const n = normalizeIp(ip);
  if (!n) return null;
  if (net.isIPv4(n)) { const p = n.split('.'); return `${p[0]}.${p[1]}.${p[2]}.0/${V4_PREFIX}`; }
  const b = v6Bytes(n); b.fill(0, V6_PREFIX / 8);
  return `${v6Text(b)}/${V6_PREFIX}`;
}

export const ipFamily = (ip) => { const n = normalizeIp(ip); return n ? net.isIP(n) : 0; };

/** Is this a private, loopback, link-local or otherwise non-public address? (no lookup, no flags) */
export function isPrivateIp(ip) {
  const n = normalizeIp(ip);
  if (!n) return true;
  if (net.isIPv4(n)) {
    const [a, b] = n.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const k = v6Bytes(n);
  return n === '::1' || n === '::' || (k[0] & 0xfe) === 0xfc || (k[0] === 0xfe && (k[1] & 0xc0) === 0x80) || k[0] === 0xff;
}

/**
 * Daily rotating salt, kept in memory only: a new random salt each UTC day, never written to disk, so yesterday's
 * visitor ids cannot be linked to today's and a copy of the database cannot be used to test (prefix, user agent)
 * guesses. A restart in the middle of a day picks a new salt (returning visitors may be counted twice that day).
 */
export function dailySalt(now = Date.now, rnd = () => randomBytes(32)) {
  let day = null; let salt = null;
  return () => { const d = new Date(now()).toISOString().slice(0, 10); if (d !== day) { day = d; salt = rnd(); } return { day, salt }; };
}

/** visitor id = HMAC-SHA256(daily salt, truncated IP + "\n" + user agent), first 16 hex characters. */
export const visitorId = (salt, ipPrefix, ua) => createHmac('sha256', salt).update(`${ipPrefix}\n${String(ua ?? '').slice(0, 512)}`).digest('hex').slice(0, 16);
