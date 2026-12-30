// A stub of the x402 Radar API (/app-api/radar/*) over RADAR_SAMPLES, for the dev page, the app demo (?demo=1 on
// loopback) and the browser smoke. Not loaded by a deployed app. Sample data only: every host is a made-up .example.
// shift: true moves every timestamp so the sample's last refresh is a few minutes ago (the samples are a fixed week).
import { RADAR_SAMPLES } from './radar-samples.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const LIMIT = 20;

function shifted(v, by) {
  if (typeof v === 'string') return ISO.test(v) ? new Date(Date.parse(v) + by).toISOString() : v;
  if (Array.isArray(v)) return v.map((x) => shifted(x, by));
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = shifted(v[k], by); return o; }
  return v;
}

/** An error shaped like shell/ctx.js ApiError, without importing the shell. */
function fail(code, message, status) { const e = new Error(message); e.code = code; e.status = status; return e; }

/**
 * @param {object} [o]
 * @param {boolean} [o.shift=true]     move the sample week so it ends now
 * @param {'on'|'off'|'auth'} [o.mode] 'off' answers 503 radar_off, 'auth' answers 401 no_session
 * @param {number} [o.delayMs=0]
 * @returns {{ api: (rel: string, opts?: object) => Promise<any>, calls: Array<[string, string]> }}
 */
export function radarDemo({ shift = true, mode = 'on', delayMs = 0 } = {}) {
  const by = shift ? Date.now() - 4 * 60e3 - Date.parse(RADAR_SAMPLES.now) : 0;
  const S = shifted(RADAR_SAMPLES, by);
  const listed = new Set(S.summary.merchants.map((m) => m.host));
  const mine = new Map(S.watches.hosts.map((x) => [x.host, x.since]));
  let account = S.watches.alerts.account;
  const calls = [];
  const watchView = () => ({ ok: true, hosts: [...mine].map(([host, since]) => ({ host, since, listed: listed.has(host) })), alerts: { ...S.watches.alerts, account }, max: LIMIT });

  async function api(rel, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const path = String(rel).replace(/^\/+/, '').replace(/^app-api\//, '').replace(/^radar\//, '');
    calls.push([method, path]);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (mode === 'off') throw fail('radar_off', 'x402 Radar is off on this server.', 503);
    if (mode === 'auth') throw fail('no_session', 'Open the app inside Telegram.', 401);
    const [head, ...rest] = path.split('/');
    const arg = rest.length ? decodeURIComponent(rest.join('/')) : null;
    if (head === 'summary' && method === 'GET') return { ...S.summary, watching: [...mine.keys()].filter((h) => listed.has(h)) };
    if (head === 'events' && method === 'GET') return S.events;
    if (head === 'merchant' && method === 'GET') {
      const d = S.merchants[arg];
      if (!d) throw fail('not_found', 'Radar does not follow that host.', 404);
      return d;
    }
    if (head === 'watches') {
      if (method === 'GET' && !arg) return watchView();
      if (method === 'POST' && !arg) {
        const host = String(opts.body?.host || '');
        if (!listed.has(host)) throw fail('not_found', 'Radar does not follow that host.', 404);
        if (!mine.has(host) && mine.size >= LIMIT) throw fail('watch_limit', `You watch ${mine.size} merchants, the most Radar keeps per account. Stop one first.`, 409);
        if (!mine.has(host)) mine.set(host, new Date().toISOString());
        return watchView();
      }
      if (method === 'DELETE') { if (arg) mine.delete(arg); else mine.clear(); return watchView(); }
    }
    if (head === 'alerts' && method === 'POST') {
      if (!mine.size) throw fail('no_watches', 'Watch a merchant first.', 409);
      account = opts.body?.on === true;
      return watchView();
    }
    throw fail('not_found', 'No such Radar route.', 404);
  }
  return { api, calls };
}
