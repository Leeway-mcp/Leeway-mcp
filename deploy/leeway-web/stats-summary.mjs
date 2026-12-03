#!/usr/bin/env node
// Aggregate traffic summary from the Caddy JSON access log (no dependencies).
//
//   node stats-summary.mjs [--days 7] [--top 10] [--json] <log files or directories...>
//   e.g. on the server:
//   docker run --rm -v leeway_caddy-logs:/logs:ro -v "$PWD/repo/deploy/leeway-web:/app:ro" \
//     node:22-alpine node /app/stats-summary.mjs --days 7 /logs
//
// Unique visitors = distinct (day, masked IP, user agent) hashes. IPs are already
// truncated by Caddy before they reach the log; nothing here is stored or sent.
// Counts page views only: GET, status 2xx, HTML-ish paths, bots and /_stats excluded.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BOT_RE = /bot|crawl|spider|slurp|preview|fetch|scan|monitor|curl|wget|python|go-http|httpclient|axios|node-fetch|headless|lighthouse|facebookexternalhit|embedly|whatsapp|telegram/i;
const ASSET_RE = /\.(css|js|mjs|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|json|xml|txt|webmanifest)$/i;

const first = (h, name) => {
  if (!h) return '';
  const v = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
};

/** Parse one log line into a page view, or null if it is not one. */
export function toPageView(line, ownHost = 'leeway.icu') {
  let e;
  try { e = JSON.parse(line); } catch { return null; }
  const r = e?.request;
  if (!r || typeof e.ts !== 'number') return null;
  if (r.method !== 'GET' || !(e.status >= 200 && e.status < 300)) return null;
  const path = String(r.uri ?? '/').split('?')[0].split('#')[0] || '/';
  if (path.startsWith('/_stats') || ASSET_RE.test(path)) return null;
  const ua = first(r.headers, 'User-Agent');
  if (!ua || BOT_RE.test(ua)) return null;
  const day = new Date(e.ts * 1000).toISOString().slice(0, 10);
  const ip = r.client_ip ?? r.remote_ip ?? '';
  const visitor = createHash('sha256').update(`${day}|${ip}|${ua}`).digest('hex').slice(0, 16);
  let referrer = null;
  const ref = first(r.headers, 'Referer');
  if (ref) {
    try {
      const host = new URL(ref).hostname.replace(/^www\./, '');
      if (host && host !== ownHost && !host.endsWith(`.${ownHost}`)) referrer = host;
    } catch { /* ignore malformed referrers */ }
  }
  const page = path.endsWith('/index.html') ? path.slice(0, -'index.html'.length) : path;
  return { day, visitor, page, referrer };
}

const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);
const bump = (map, k) => map.set(k, (map.get(k) ?? 0) + 1);

/** Summarise log text. `days` keeps only the last N calendar days present (relative to `today`). */
export function summarize(text, { days = 30, top: n = 10, today = new Date(), ownHost = 'leeway.icu' } = {}) {
  const cutoff = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (days - 1)))
    .toISOString().slice(0, 10);
  const end = today.toISOString().slice(0, 10);
  const perDay = new Map();
  const pages = new Map();
  const refs = new Map();
  const all = new Set();
  let views = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const v = toPageView(line, ownHost);
    if (!v || v.day < cutoff || v.day > end) continue;
    views++;
    if (!perDay.has(v.day)) perDay.set(v.day, { visitors: new Set(), views: 0 });
    const d = perDay.get(v.day);
    d.visitors.add(v.visitor); d.views++;
    all.add(v.visitor);
    bump(pages, v.page);
    if (v.referrer) bump(refs, v.referrer);
  }
  const daily = [...perDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([day, d]) => ({ day, visitors: d.visitors.size, views: d.views }));
  return {
    from: cutoff,
    views,
    // Sum of daily uniques (a returning visitor counts once per day).
    visitorDays: daily.reduce((s, d) => s + d.visitors, 0),
    daily,
    topPages: top(pages, n).map(([page, views]) => ({ page, views })),
    topReferrers: top(refs, n).map(([host, views]) => ({ host, views })),
  };
}

export function readLogs(paths) {
  const files = [];
  for (const p of paths) {
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p).sort()) if (/^access.*\.log$/.test(f)) files.push(join(p, f));
    } else files.push(p);
  }
  return files.map((f) => readFileSync(f, 'utf8')).join('\n');
}

export function format(s) {
  const out = [`Traffic since ${s.from} (page views, bots excluded)`, ''];
  out.push('day          visitors  views');
  for (const d of s.daily) out.push(`${d.day}  ${String(d.visitors).padStart(8)}  ${String(d.views).padStart(5)}`);
  out.push(`total        ${String(s.visitorDays).padStart(8)}  ${String(s.views).padStart(5)}   (visitor-days)`, '');
  out.push('Top pages');
  for (const p of s.topPages) out.push(`  ${String(p.views).padStart(6)}  ${p.page}`);
  out.push('', 'Top referrers');
  if (!s.topReferrers.length) out.push('  (none)');
  for (const r of s.topReferrers) out.push(`  ${String(r.views).padStart(6)}  ${r.host}`);
  return out.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const opt = { days: 30, top: 10 };
  const paths = [];
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--days') opt.days = Number(args[++i]);
    else if (args[i] === '--top') opt.top = Number(args[++i]);
    else if (args[i] === '--json') json = true;
    else paths.push(args[i]);
  }
  if (!paths.length || !(opt.days > 0) || !(opt.top > 0)) {
    console.error('usage: node stats-summary.mjs [--days N] [--top N] [--json] <log files or dirs...>');
    process.exit(1);
  }
  const s = summarize(readLogs(paths), opt);
  console.log(json ? JSON.stringify(s, null, 2) : format(s));
}
