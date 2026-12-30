// x402 Radar for the Leeway Mini App (/app-api/radar/*): a live view of the paid x402 APIs in Leeway's open x402 index.
// A refresher in the crew service probes every listed endpoint WITHOUT PAYING (radar-probe.mjs: one GET, no body, no
// payment header, no redirects followed, public addresses only, robots.txt honoured, one request at a time) every
// 30 minutes (jittered), keeps a compact history (radar-store.mjs), and tells a member through @LeewayProBot when a
// merchant they watch changes its terms (cost per call, pay-to, options, x402 version). Facts, never ratings: lists are
// alphabetical unless the reader sorts them, a failed probe is shown as failed, and nothing here endorses a merchant.
//
//   GET    /app-api/radar/summary           every followed host: status now, cost now, 7-day sparkline, last checked
//   GET    /app-api/radar/merchant/<host>   its endpoints: last answer, advertised options with leeway-mcp's verdict on
//                                           each, 7-day history, cost changes; the host's change events (30 days)
//   GET    /app-api/radar/events            changes across the index, last 7 days (newest first)
//   GET    /app-api/radar/watches           the hosts this account watches, alert delivery state
//   POST   /app-api/radar/watches           { host }   watch a host the index lists (at most 20)
//   DELETE /app-api/radar/watches/<host>    stop watching one; DELETE /app-api/radar/watches stops all (forgets the account)
//   POST   /app-api/radar/alerts            { on }     Telegram alerts on or off for this account
//
// Sessions: index.mjs runs auth.requireSession before any module route (the Telegram id is `session.sub`, also the
// private chat id the bot writes to). Answers are built once per refresh and served from memory.
//
// Switches (environment, read at start): CREW_X402_RADAR=1 turns Radar on (default off: every route answers 503
// radar_off and nothing is probed); CREW_X402_RADAR_ALERTS=1 also sends Telegram alerts (needs CREW_BOT_TOKEN).
// Live kill switch, no restart: the file <CREW_DATA_DIR>/x402-radar.pause stops probing at the next request (the data
// stays readable, marked paused) until it is removed. CREW_X402_RADAR_EVERY_MIN (30; 10 to 1440), CREW_X402_RADAR_MAX
// (endpoints, 200; at most 500), CREW_X402_RADAR_PER_HOST (5; at most 10), CREW_X402_RADAR_INDEX (the index file;
// default site/x402-index/index.json of this checkout). Data: <CREW_DATA_DIR>/x402-radar.json (history) and
// x402-radar-watches.json (who watches what).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProber, roundRobin, targetsFromIndex, KINDS, RADAR_UA } from './radar-probe.mjs';
import { openRadarStore, openWatchStore, WATCH_LIMITS } from './radar-store.mjs';
import { loadExclude } from '../../../x402-index/lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_INDEX = path.resolve(HERE, '../../../../site/x402-index/index.json');
export const RADAR_DEFAULTS = Object.freeze({
  everyMs: 30 * 60_000, jitter: 0.2, firstDelayMs: 90_000, maxEndpoints: 200, maxPerHost: 5, intervalMs: 1000, perHostMs: 5000,
  cycleBudgetMs: 25 * 60_000, sparkBuckets: 28, sparkDays: 7, eventsShown: 100, hostEventsShown: 50, maxBackoff: 8,
});
export const PAUSE_FILE = 'x402-radar.pause';
export const STORE_FILE = 'x402-radar.json';
export const WATCH_FILE = 'x402-radar-watches.json';
const HOST_RE = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/;
const decode = (s) => { try { return decodeURIComponent(s).toLowerCase(); } catch { return ''; } };
const DAY = 86_400;
const iso = (s) => (Number.isFinite(s) ? new Date(s * 1000).toISOString() : null);
const err = (status, error, message, headers) => ({ status, body: { error, message }, ...(headers ? { headers } : {}) });
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const short = (a) => { const s = String(a ?? ''); return s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };
const ANSWERED = new Set(['v', 'i', 'o', 'r']);

/** The cost an endpoint asks under some terms: the option Leeway would pay, else the first priced in a pinned asset, else the first amount. */
export function costOf(terms) {
  if (!terms) return null;
  const o = terms.s >= 0 ? terms.o[terms.s] : terms.o.find((x) => x.u != null) ?? terms.o.find((x) => x.m != null);
  if (!o) return null;
  return { usd: o.u, atomic: o.m, symbol: o.sy, chain: o.ch, network: o.n, scheme: o.sc, upto: !!o.up, payable: terms.s >= 0 };
}
const fmtCost = (c) => (!c ? 'no amount' : c.u != null ? `$${Number(c.u.toPrecision(4))}` : c.m != null ? `${c.m} atomic units` : 'no amount');

/** Plain-text lines for one terms change (alerts and the app's change list say the same thing). */
export function changeLines(ev) {
  const where = ev.path || '/';
  return (ev.diff ?? []).map((d) => {
    const on = d.option ? `${d.option.sc ?? '?'} · ${d.option.ch ?? d.option.n ?? '?'}` : '';
    if (d.kind === 'cost') return `${where}: cost per call ${fmtCost(d.from)} → ${fmtCost(d.to)}${d.option?.sy ? ` ${d.option.sy}` : ''} (${on})`;
    if (d.kind === 'pay_to') return `${where}: pay-to ${short(d.from)} → ${short(d.to)} (${on})`;
    if (d.kind === 'added') return `${where}: new option ${on}, ${fmtCost(d.to)}`;
    if (d.kind === 'removed') return `${where}: option ${on} withdrawn`;
    if (d.kind === 'leeway_pays') return `${where}: ${d.to ? 'now has an option Leeway pays in' : 'no longer has an option Leeway pays in'}`;
    if (d.kind === 'version') return `${where}: x402 version ${d.from ?? '?'} → ${d.to ?? '?'}`;
    return `${where}: terms changed`;
  });
}

/** The Telegram alert for one host's changes in one refresh (HTML, every merchant-derived string escaped). */
export function alertMessage(host, events, { botUsername = null, now = Date.now() } = {}) {
  const lines = events.flatMap(changeLines);
  const shown = lines.slice(0, 6).map((l) => `• ${esc(l)}`);
  if (lines.length > 6) shown.push(`• and ${lines.length - 6} more`);
  const at = new Date(now).toISOString().slice(0, 16).replace('T', ' ');
  return [
    `<b>x402 Market · ${esc(host)}</b>`,
    `Its x402 terms changed (seen by an unpaid probe, ${at} UTC):`,
    ...shown,
    '',
    'Your Leeway limits still decide every payment your agents make.',
    botUsername ? `Open: https://t.me/${esc(botUsername)}/app?startapp=merchants` : 'Open the Leeway app: More, x402 Market.',
    'Stop these alerts: x402 Market, Watching.',
  ].join('\n');
}

/**
 * @param {object} [o]
 * @param {boolean} [o.enabled]        Radar on (routes answer, the refresher may run)
 * @param {string}  [o.indexFile]      the x402 index (re-read when it changes)
 * @param {string}  [o.dataDir]        where the store, the watch list and the pause file live (memory only when omitted)
 * @param {object}  [o.notifier]       lib/watch/notifier.mjs makeNotifier(): send(chatId, html) -> {ok, blocked?}
 * @param {boolean} [o.alerts]         send Telegram alerts (needs o.notifier)
 * @param {string}  [o.botUsername]    for the Mini App link in alerts
 * @param {object}  [o.prober]         radar-probe.mjs createProber() (tests); else made from o.proberOptions
 * @param {boolean} [o.allowLoopback]  tests only: loopback merchants (never set by server.mjs)
 */
export function createRadar(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[crew] x402 radar: ${m}`));
  const R = { ...RADAR_DEFAULTS, ...(o.limits || {}) };
  const enabled = o.enabled === true;
  const indexFile = o.indexFile || DEFAULT_INDEX;
  const dataDir = o.dataDir || null;
  const pauseFile = dataDir ? path.join(dataDir, PAUSE_FILE) : null;
  const store = o.store || openRadarStore({ file: dataDir ? path.join(dataDir, STORE_FILE) : null, now, log, limits: o.storeLimits });
  const watches = o.watches || openWatchStore({ file: dataDir ? path.join(dataDir, WATCH_FILE) : null, now, log, limits: o.watchLimits });
  const allowLoopback = o.allowLoopback === true;
  const exclude = o.exclude === undefined ? loadExclude() : o.exclude;
  const prober = o.prober || createProber({ now, allowLoopback, intervalMs: R.intervalMs, perHostMs: R.perHostMs, ...(o.proberOptions || {}) });
  const alertsOn = Boolean(o.alerts && o.notifier && typeof o.notifier.send === 'function');
  const random = o.random || Math.random;

  let index = null, indexMtime = -1, indexError = null, targets = [], hosts = new Set();
  let version = 0, running = false, timer = null, stopped = false, nextAt = null;
  const cache = { v: -1, summary: null, events: null, merchants: new Map() };

  function loadIndex() {
    try {
      const st = fs.statSync(indexFile);
      if (st.mtimeMs === indexMtime && index) return;
      if (st.size > 16 * 1024 * 1024) throw new Error('index file over 16 MB');
      const j = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      if (!j || j.schema !== 'leeway-x402-index' || !Array.isArray(j.endpoints)) throw new Error('not an x402 index');
      index = { generatedAt: typeof j.generated_at === 'string' ? j.generated_at.slice(0, 40) : null, method: String(j.method_version ?? '').slice(0, 12), endpoints: j.endpoints.length };
      const t = targetsFromIndex(j, { maxEndpoints: R.maxEndpoints, maxPerHost: R.maxPerHost, exclude, allowLoopback });
      targets = t.targets; hosts = t.hosts; indexMtime = st.mtimeMs; indexError = null; version++;
      log(`index ${index.generatedAt}: following ${targets.length} endpoints on ${hosts.size} hosts (${t.refused.length} not requested)`);
    } catch (e) { indexError = String(e.message || e).slice(0, 120); if (!index) log(`index not read: ${indexError}`); }
  }
  const paused = () => Boolean(pauseFile && fs.existsSync(pauseFile));

  /** Whether an endpoint is due this refresh (an endpoint that keeps failing is probed less often, at most every 8th). */
  function due(key, nowS) {
    const e = store.endpoint(key);
    const last = e?.samples?.[e.samples.length - 1];
    if (!last) return true;
    const mult = e.fails > 1 ? Math.min(2 ** (e.fails - 1), R.maxBackoff) : 1;
    return nowS >= last[0] + (R.everyMs / 1000) * (mult - 0.5);
  }

  /** One refresh: every due endpoint once, in host round-robin, within the cycle budget. Never throws. */
  async function runCycle() {
    if (!enabled || running) return null;
    running = true;
    const start = now();
    const c = { start: Math.floor(start / 1000), end: null, probed: 0, valid: 0, failed: 0, skipped: 0, deferred: 0, events: 0 };
    const events = [];
    try {
      loadIndex();
      if (paused()) { c.paused = true; log('paused (pause file present): nothing probed'); return c; }
      store.touchListed(targets);
      for (const t of roundRobin(targets)) {
        if (stopped || paused()) { c.skipped++; continue; }
        if (now() - start > Math.min(R.cycleBudgetMs, R.everyMs * 0.8)) { c.skipped++; continue; }
        if (!due(t.key, Math.floor(now() / 1000))) { c.deferred++; continue; }
        const s = await prober.probe(t);
        c.probed++;
        if (s.k === 'v') c.valid++; else if (s.k !== 'b') c.failed++;
        events.push(...store.record(t, s));
      }
      c.events = events.length;
    } catch (e) { log(`refresh failed: ${String(e.message).slice(0, 160)}`); } finally {
      c.end = Math.floor(now() / 1000);
      store.cycle(c);
      store.save();
      version++;
      running = false;
    }
    if (events.length) log(`refresh: ${c.probed} probed, ${c.valid} valid 402, ${c.failed} failed, ${events.length} change(s)`);
    await deliver(events).catch((e) => log(`alert delivery failed: ${String(e.message).slice(0, 120)}`));
    return c;
  }

  /** Telegram alerts for the terms changes of one refresh: one message per watched host, a daily cap per account. */
  async function deliver(events) {
    if (!alertsOn) return { sent: 0 };
    const by = new Map();
    for (const ev of events) if (ev.type === 'terms') { if (!by.has(ev.host)) by.set(ev.host, []); by.get(ev.host).push(ev); }
    let sent = 0;
    for (const [host, evs] of by) {
      for (const { sub, u } of watches.watchersOf(host)) {
        if (!u.alerts || u.blocked) continue;
        if (!watches.canSend(sub)) { watches.sent(sub, 'capped'); continue; }
        let r;
        try { r = await o.notifier.send(sub, alertMessage(host, evs, { botUsername: o.botUsername, now: now() })); } catch { r = { ok: false }; }
        watches.sent(sub, r?.ok ? 'sent' : r?.blocked ? 'blocked' : 'failed');
        if (r?.ok) sent++;
      }
    }
    return { sent };
  }

  function schedule(ms) {
    if (stopped) return;
    clearTimeout(timer);
    nextAt = now() + ms;
    timer = setTimeout(async () => { await runCycle(); schedule(R.everyMs * (1 + (random() * 2 - 1) * R.jitter)); }, ms);
    timer.unref?.();
  }

  /* ---------------- views ---------------- */
  const nowS = () => Math.floor(now() / 1000);
  function endpointStats(e, since) {
    const ss = (e?.samples ?? []).filter((x) => x[0] >= since && x[1] !== 'b');
    const answered = ss.filter((x) => ANSWERED.has(x[1]) && x[2] < 500);
    return {
      probes7d: ss.length,
      uptime7d: ss.length ? Number((answered.length / ss.length).toFixed(4)) : null,
      valid7d: ss.length ? Number((ss.filter((x) => x[1] === 'v').length / ss.length).toFixed(4)) : null,
      medianMs: median(answered.map((x) => x[3]).filter((x) => x >= 0)),
    };
  }
  const lastOf = (e) => e?.samples?.[e.samples.length - 1] ?? null;
  const lastView = (e) => { const l = lastOf(e); return l ? { at: iso(l[0]), kind: KINDS[l[1]] ?? 'unknown', http: l[2] || null, ms: l[3] >= 0 ? l[3] : null, why: l[1] === 'v' ? null : l[4] ?? null } : null; };

  function merchantRows() {
    const T = nowS(), since = T - R.sparkDays * DAY, width = (R.sparkDays * DAY) / R.sparkBuckets;
    const byHost = new Map();
    for (const t of targets) { if (!byHost.has(t.host)) byHost.set(t.host, []); byHost.get(t.host).push(t); }
    const evs = store.events(since);
    const rows = [];
    for (const [host, ts] of byHost) {
      const spark = Array(R.sparkBuckets).fill(null), ribbon = Array(R.sparkBuckets).fill(0), sparkUnit = { usd: 0, atomic: 0 };
      let lastT = null, valid = 0, checked = 0, payable = false, answered = 0, probes = 0, valids = 0;
      const ms = [], costs = [];
      for (const t of ts) {
        const e = store.endpoint(t.key);
        if (!e || !e.samples.length) continue;
        checked++;
        const l = lastOf(e);
        lastT = Math.max(lastT ?? 0, l[0]);
        if (l[1] === 'v') { valid++; const tm = store.termsOf(t.key, l[4]); const c = costOf(tm); if (c) costs.push(c); if (tm && tm.s >= 0) payable = true; }
        for (const x of e.samples) {
          if (x[0] < since || x[1] === 'b') continue;
          probes++;
          if (ANSWERED.has(x[1]) && x[2] < 500) { answered++; if (x[3] >= 0) ms.push(x[3]); }
          const b = Math.min(R.sparkBuckets - 1, Math.floor((x[0] - since) / width));
          const ok = x[1] === 'v';
          if (ok) valids++;
          ribbon[b] = ribbon[b] === 0 ? (ok ? 1 : 3) : ribbon[b] === (ok ? 1 : 3) ? ribbon[b] : 2;
          if (ok) {
            const c = costOf(store.termsOf(t.key, x[4]));
            const val = c?.usd ?? (c?.atomic != null ? Number(c.atomic) : null);
            if (val != null) { if (c.usd != null) sparkUnit.usd++; else sparkUnit.atomic++; spark[b] = spark[b] == null ? val : Math.min(spark[b], val); }
          }
        }
      }
      const usd = costs.filter((c) => c.usd != null);
      const syms = [...new Set(usd.map((c) => c.symbol).filter(Boolean))];
      const status = !checked ? 'unchecked' : valid === checked ? 'valid' : valid ? 'partial' : 'failing';
      const hostEvents = evs.filter((x) => x.host === host && x.type === 'terms');
      rows.push({
        host, endpoints: ts.length, checked, valid, status, payable,
        lastCheckedAt: iso(lastT),
        cost: usd.length ? { min: Math.min(...usd.map((c) => c.usd)), max: Math.max(...usd.map((c) => c.usd)), unit: 'usd', symbol: syms.length === 1 ? syms[0] : null }
          : costs.length ? { atomic: costs[0].atomic, unit: 'atomic', network: costs[0].network } : null,
        spark, sparkUnit: sparkUnit.usd && !sparkUnit.atomic ? 'usd' : sparkUnit.atomic && !sparkUnit.usd ? 'atomic' : sparkUnit.usd ? 'mixed' : null, ribbon,
        uptime7d: probes ? Number((answered / probes).toFixed(4)) : null, valid7d: probes ? Number((valids / probes).toFixed(4)) : null,
        medianMs: median(ms), changes7d: hostEvents.length, lastChangeAt: hostEvents.length ? iso(hostEvents[hostEvents.length - 1].t) : null,
      });
    }
    return rows.sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  }

  function meta() {
    const lc = store.lastCycle();
    return {
      on: enabled, paused: paused(), cadenceMin: Math.round(R.everyMs / 60_000), userAgent: RADAR_UA,
      index: index ? { ...index, error: indexError } : { generatedAt: null, method: null, endpoints: 0, error: indexError },
      following: { endpoints: targets.length, hosts: hosts.size },
      cycle: lc ? { startedAt: iso(lc.start), finishedAt: iso(lc.end), probed: lc.probed, valid: lc.valid, failed: lc.failed, skipped: lc.skipped, deferred: lc.deferred ?? 0, paused: !!lc.paused } : null,
      nextAt: nextAt && !stopped ? new Date(nextAt).toISOString() : null,
      alerts: { on: alertsOn },
    };
  }
  function fresh() { if (cache.v !== version) { cache.v = version; cache.summary = null; cache.events = null; cache.merchants.clear(); } }

  function summary(sub) {
    fresh();
    cache.summary ??= { ...meta(), merchants: merchantRows() };
    const mine = new Set(watches.hostsOf(sub));
    return { ok: true, ...cache.summary, paused: paused(), watching: [...mine].filter((h) => hosts.has(h)) };
  }

  function optionView(x) {
    return { scheme: x.sc, network: x.n, chain: x.ch, asset: x.a, symbol: x.sy, amountAtomic: x.m, usd: x.u, upto: !!x.up, payTo: x.to, payable: !!x.ok, problem: x.p };
  }
  function merchant(host) {
    fresh();
    if (cache.merchants.has(host)) return cache.merchants.get(host);
    const T = nowS(), since = T - R.sparkDays * DAY;
    const eps = targets.filter((t) => t.host === host).map((t) => {
      const e = store.endpoint(t.key);
      const l = lastOf(e);
      const lastValid = e?.lastValidFp ? store.termsOf(t.key, e.lastValidFp) : null;
      const cur = l && l[1] === 'v' ? store.termsOf(t.key, l[4]) : null;
      const shownTerms = cur ?? lastValid;
      const samples = (e?.samples ?? []).filter((x) => x[0] >= since);
      return {
        key: t.key, path: t.path, last: lastView(e), validNow: Boolean(cur),
        terms: shownTerms ? { current: Boolean(cur), x402Version: shownTerms.v, options: shownTerms.o.map(optionView), settle: shownTerms.s, noOption: shownTerms.no, since: iso(shownTerms.first), seenAt: iso(shownTerms.last) } : null,
        cost: costOf(shownTerms),
        history: samples.map((x) => [x[0], x[1], x[2], x[3]]),
        costs: samples.filter((x) => x[1] === 'v').map((x) => { const c = costOf(store.termsOf(t.key, x[4])); return [x[0], c?.usd ?? null, c?.atomic ?? null]; }),
        ...endpointStats(e, since), fails: e?.fails ?? 0,
      };
    });
    const events = store.events(T - 30 * DAY).filter((x) => x.host === host).slice(-R.hostEventsShown).reverse().map(eventView);
    const v = { ok: true, host, endpoints: eps, events, cadenceMin: Math.round(R.everyMs / 60_000), index: index ? { generatedAt: index.generatedAt } : null };
    cache.merchants.set(host, v);
    if (cache.merchants.size > 500) cache.merchants.delete(cache.merchants.keys().next().value);
    return v;
  }
  const eventView = (x) => ({ at: iso(x.t), host: x.host, path: x.path, type: x.type, ...(x.diff && { diff: x.diff, lines: changeLines(x) }), ...(x.type === 'down' && { kind: KINDS[x.kind] ?? null, why: x.why ?? null }) });

  function watchView(sub) {
    const u = watches.get(sub);
    return { ok: true, hosts: watches.hostsOf(sub).map((h) => ({ host: h, since: iso(u.hosts[h]), listed: hosts.has(h) })), alerts: { on: alertsOn, account: u ? u.alerts !== false : true, blocked: !!u?.blocked, last: u?.last ? { at: new Date(u.last.at).toISOString(), result: u.last.result } : null }, max: (o.watchLimits?.perUser ?? WATCH_LIMITS.perUser) };
  }

  async function route({ method, path: p, session, body, rate }) {
    if (!enabled) return err(503, 'radar_off', 'x402 Market is off on this server.');
    const sub = String(session?.sub ?? '');
    if (!/^[1-9]\d{0,15}$/.test(sub)) return err(401, 'no_session', 'Please sign in again.');
    if (method === 'GET' && p === 'summary') return { status: 200, body: summary(sub) };
    if (method === 'GET' && p === 'events') { fresh(); cache.events ??= store.events(nowS() - 7 * DAY).slice(-R.eventsShown).reverse().map(eventView); return { status: 200, body: { ok: true, events: cache.events } }; }
    const mm = /^merchant\/(.+)$/.exec(p);
    if (mm) {
      if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
      const host = decode(mm[1]);
      if (!HOST_RE.test(host) || !hosts.has(host)) return err(404, 'not_followed', 'x402 Market does not follow that host (it is not in the x402 index).');
      return { status: 200, body: merchant(host) };
    }
    if (p === 'watches') {
      if (method === 'GET') return { status: 200, body: watchView(sub) };
      if (method === 'POST') {
        const lim = rate?.('watch'); if (lim) return lim;
        const host = String(body?.host ?? '').toLowerCase().trim();
        if (!HOST_RE.test(host) || !hosts.has(host)) return err(400, 'not_followed', 'x402 Market does not follow that host (it is not in the x402 index).');
        const r = watches.add(sub, host);
        if (r === 'limit') return err(409, 'watch_limit', `You watch ${watches.hostsOf(sub).length} merchants, the most x402 Market keeps per account. Stop one first.`);
        if (r === 'full') return err(503, 'busy', 'x402 Market cannot take more accounts right now.');
        return { status: r === 'added' ? 201 : 200, body: watchView(sub) };
      }
      if (method === 'DELETE') { const lim = rate?.('watch'); if (lim) return lim; watches.forget(sub); return { status: 200, body: watchView(sub) }; }
      return err(405, 'method', 'Method not allowed.');
    }
    const wm = /^watches\/(.+)$/.exec(p);
    if (wm) {
      if (method !== 'DELETE') return err(405, 'method', 'Method not allowed.');
      const lim = rate?.('watch'); if (lim) return lim;
      const host = decode(wm[1]);
      if (!HOST_RE.test(host)) return err(400, 'bad_host', 'That is not a host name.');
      watches.remove(sub, host);
      return { status: 200, body: watchView(sub) };
    }
    if (p === 'alerts') {
      if (method !== 'POST') return err(405, 'method', 'Method not allowed.');
      const lim = rate?.('watch'); if (lim) return lim;
      if (typeof body?.on !== 'boolean') return err(400, 'bad_field', 'Send { "on": true } or { "on": false }.');
      if (!watches.get(sub)) return err(409, 'no_watches', 'Watch a merchant first.');
      watches.setAlerts(sub, body.on);
      return { status: 200, body: watchView(sub) };
    }
    return err(404, 'not_found', 'Not found.');
  }

  if (enabled) loadIndex();
  return {
    route, fields: { watches: ['host'], alerts: ['on'] },
    runCycle, deliver,
    /** Starts the refresher (the first refresh after firstDelayMs, then every everyMs ± jitter). */
    start() { if (!enabled || stopped) return false; schedule(R.firstDelayMs * (0.5 + random())); return true; },
    stop() { stopped = true; clearTimeout(timer); store.save(); },
    forgetUser: (sub) => watches.forget(String(sub)),
    store, watches, get targets() { return targets; }, get version() { return version; },
    enabled, alertsOn, cadenceMs: R.everyMs,
  };
}

/** From the environment (server.mjs: one line). Off unless CREW_X402_RADAR=1. */
export function createRadarFromEnv({ env = process.env, dataDir, notifier = null, botUsername = null, log } = {}) {
  const on = (v) => ['1', 'on', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
  return createRadar({
    enabled: on(env.CREW_X402_RADAR), dataDir, log,
    indexFile: String(env.CREW_X402_RADAR_INDEX || '').trim() || DEFAULT_INDEX,
    notifier, alerts: on(env.CREW_X402_RADAR_ALERTS) && Boolean(notifier), botUsername,
    limits: {
      everyMs: num(env.CREW_X402_RADAR_EVERY_MIN, 30, 10, 1440) * 60_000,
      maxEndpoints: num(env.CREW_X402_RADAR_MAX, 200, 1, 500),
      maxPerHost: num(env.CREW_X402_RADAR_PER_HOST, 5, 1, 10),
    },
  });
}
