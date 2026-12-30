// The crew service's operations layer, around the one HTTP handler (server.mjs wraps it with one call):
//
//   GET /healthz   no auth, no secrets: {ok, draining, uptimeS, checks: {db, bot, relay}}; 200, or 503 while draining or
//                  when the database does not answer (systemd / an uptime check / the edge can use it)
//   GET /metrics   Prometheus text, only with "Authorization: Bearer <CREW_METRICS_TOKEN>" (32+ characters; unset =
//                  404, the route does not exist). Per-route request counters and latency histograms (route templates,
//                  never raw paths), in-flight requests, 429s and refusals by reason, event-loop delay, memory, relay
//                  mailbox counts, scheduler lag and overruns
//   every route    a global cap on requests in flight (long-polls are counted by the relay's own poll slots, not here):
//                  above it 429 {error: "busy"} with Retry-After; while draining 503 with Retry-After and
//                  "Connection: close"; a declared body above maxBodyBytes is refused (413) before any route reads it
//
// Also: a scheduler (every(name, ms, fn)) that never runs one job twice at once (an overrun is skipped and counted)
// and records how late each run started; a once-a-minute summary log line (counts and percentiles only); the
// graceful-shutdown sequence. Nothing here logs a path with ids, a header, a body, a token or an address.
import { timingSafeEqual, createHash } from 'node:crypto';
import { createRegistry, loopDelayProbe, routeOf } from './metrics.mjs';
import { structured } from './log.mjs';

export const OPS_DEFAULTS = Object.freeze({
  maxInflight: 512, // requests being handled at once (not counting long-polls that are waiting)
  maxBodyBytes: 300 * 1024, // the largest body any route takes is a 256 KiB console state (+ JSON framing)
  slowMs: 2000, // a non-poll request slower than this is logged (route template, status, ms)
  summaryEveryMs: 60_000,
  drainMs: 8000, // shutdown: how long in-flight requests get before the process exits anyway
});
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const sha = (s) => createHash('sha256').update(String(s)).digest();
const tokenOk = (got, want) => typeof got === 'string' && typeof want === 'string' && want.length >= 32 && timingSafeEqual(sha(got), sha(want));
const jitter = (s) => s + Math.floor(Math.random() * Math.max(1, s));

/**
 * @param {object} o
 * @param {string} [o.metricsToken]   CREW_METRICS_TOKEN (>= 32 characters); missing or short = /metrics answers 404
 * @param {Function} [o.health]       () -> { db: bool, bot: bool|null, relay: bool|null } (cheap; called per /healthz)
 * @param {Function} [o.relayStats]   () -> console relay stats() or null
 * @param {Function} [o.log]          (line) -> void
 * @param {boolean} [o.json]          JSON log lines (CREW_LOG_FORMAT=json)
 * @param {object}  [o.limits]        overrides of OPS_DEFAULTS
 * @param {string}  [o.version]
 */
export function createOps(o = {}) {
  const L = { ...OPS_DEFAULTS, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(m));
  const started = now();
  const reg = createRegistry();
  const probe = loopDelayProbe();
  const m = {
    requests: reg.counter('http_requests_total', 'HTTP requests answered, by route template, method and status class.'),
    latency: reg.histogram('http_request_duration_seconds', 'Time from request to the end of the answer, by route template and kind (api | poll).'),
    refused: reg.counter('http_refused_total', 'Requests refused by this layer before any route: busy (in-flight cap), draining, too_large.'),
    limited: reg.counter('http_429_total', 'All 429 answers by route template (rate limits of the routes and of this layer).'),
    errors5xx: reg.counter('http_5xx_total', 'All 5xx answers by route template.'),
    aborted: reg.counter('http_aborted_total', 'Requests whose client went away before the answer was sent.'),
    jobRuns: reg.counter('scheduler_runs_total', 'Scheduled job runs, by job and outcome (ok | error | skipped_overrun).'),
    jobDur: reg.histogram('scheduler_run_seconds', 'How long each scheduled job run took.', [0.01, 0.1, 0.5, 1, 5, 15, 60, 300, 1200]),
  };
  let inflight = 0; let polls = 0; let draining = false; let peakInflight = 0;
  const jobs = new Map(); // name -> { every, running, lastStart, lastEnd, lastLagMs, lastOk, lastError }
  reg.gauge('http_inflight', 'Requests being handled now (long-polls included).', () => inflight + polls);
  reg.gauge('http_polls_waiting', 'Long-polls (?wait=) open now.', () => polls);
  reg.gauge('http_inflight_peak', 'Highest number of non-poll requests in flight since start.', () => peakInflight);
  reg.gauge('process_resident_memory_bytes', 'Resident memory.', () => process.memoryUsage().rss);
  reg.gauge('process_heap_used_bytes', 'V8 heap in use.', () => process.memoryUsage().heapUsed);
  reg.gauge('process_uptime_seconds', 'Seconds since start.', () => (now() - started) / 1000);
  reg.gauge('event_loop_delay_ms', 'Event-loop delay over the last window (p50, p99, max), sampled every 10 ms.', () => { const d = probe.last(); return [[{ q: 'p50' }, d.p50], [{ q: 'p99' }, d.p99], [{ q: 'max' }, d.max]]; });
  reg.gauge('draining', '1 while the service is shutting down.', () => (draining ? 1 : 0));
  reg.gauge('scheduler_lag_ms', 'How late the last run of each job started, against its schedule.', () => [...jobs].map(([job, j]) => [{ job }, j.lastLagMs]));
  reg.gauge('scheduler_last_ok_age_seconds', 'Seconds since each job last finished without an error (-1: never).', () => [...jobs].map(([job, j]) => [{ job }, j.lastOk ? (now() - j.lastOk) / 1000 : -1]));
  reg.gauge('scheduler_running', '1 while a job runs.', () => [...jobs].map(([job, j]) => [{ job }, j.running ? 1 : 0]));
  reg.gauge('console_relay', 'Owner Console relay: mailboxes, claimed, open pairings, queued envelopes and bytes, state bytes, waiting polls, users.', () => {
    const s = o.relayStats?.();
    return s ? Object.entries(s).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => [{ what: k }, v]) : [];
  });
  for (const [name, help, fn] of o.gauges || []) reg.gauge(name, help, fn);
  // the window for event-loop delay: one second
  const lagTimer = setInterval(() => probe.read(), 1000); lagTimer.unref?.();

  const send = (res, status, body, headers = {}) => { if (res.headersSent || res.destroyed) return; res.writeHead(status, { ...JSON_HEADERS, ...headers }); res.end(body == null ? undefined : JSON.stringify(body)); };

  function healthz(res) {
    let checks = {};
    try { checks = o.health ? o.health() : {}; } catch { checks = { db: false }; }
    const ok = !draining && checks.db !== false;
    send(res, ok ? 200 : 503, { ok, draining, uptimeS: Math.round((now() - started) / 1000), version: o.version || null, checks });
  }
  function metrics(req, res) {
    const h = String(req.headers.authorization || '');
    if (!(o.metricsToken && o.metricsToken.length >= 32)) return send(res, 404, { error: 'not_found', message: 'Not found.' });
    if (!h.startsWith('Bearer ') || !tokenOk(h.slice(7), o.metricsToken)) return send(res, 401, { error: 'unauthorized', message: 'Metrics need the metrics token.' }, { 'www-authenticate': 'Bearer' });
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    res.end(reg.render());
  }

  /** The wrapped handler: (req, res) -> void. */
  function wrap(handler) {
    return (req, res) => {
      const t0 = process.hrtime.bigint();
      const r = routeOf(req.method, req.url);
      if (r.kind === 'ops') {
        if (req.method !== 'GET') return send(res, 405, { error: 'method', message: 'Method not allowed.' });
        return r.route === '/healthz' ? healthz(res) : metrics(req, res);
      }
      const labels = { route: r.route, method: r.method };
      let counted = null;
      const done = (aborted) => {
        if (counted === null) return;
        const c = counted; counted = null;
        if (c === 'poll') polls--; else inflight--;
        const s = res.statusCode || 0;
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        if (aborted && !res.writableFinished) m.aborted.inc({ route: r.route });
        m.requests.inc({ ...labels, status: `${Math.floor(s / 100)}xx` });
        m.latency.observe({ route: r.route, kind: r.kind }, ms / 1000);
        if (s === 429) m.limited.inc({ route: r.route });
        if (s >= 500) m.errors5xx.inc({ route: r.route });
        if (r.kind !== 'poll' && ms > L.slowMs) log(structured('slow_request', { route: r.route, method: r.method, status: s, ms: Math.round(ms) }, { json: o.json }));
      };
      const refuse = (status, reason, body, headers) => { m.refused.inc({ reason }); counted = 'api'; inflight++; send(res, status, body, headers); done(false); };
      if (draining) { req.resume(); return refuse(503, 'draining', { error: 'draining', message: 'The service is restarting. Please try again in a few seconds.' }, { 'retry-after': '5', connection: 'close' }); }
      const len = Number(req.headers['content-length'] || 0);
      if (len > L.maxBodyBytes) { req.resume(); return refuse(413, 'too_large', { error: 'too_large', message: 'Request too large.' }, { connection: 'close' }); }
      if (r.kind !== 'poll' && inflight >= L.maxInflight) { req.resume(); return refuse(429, 'busy', { error: 'busy', message: 'The service is busy. Please try again in a moment.' }, { 'retry-after': String(jitter(1)) }); }
      if (r.kind === 'poll') { polls++; counted = 'poll'; } else { inflight++; counted = 'api'; if (inflight > peakInflight) peakInflight = inflight; }
      res.once('finish', () => done(false));
      res.once('close', () => done(true));
      try { handler(req, res); } catch (e) { log(structured('handler_threw', { route: r.route, error: String(e?.name || 'Error') }, { json: o.json })); send(res, 500, { error: 'internal', message: 'Something went wrong. Please try again.' }); }
      return undefined;
    };
  }

  /**
   * A periodic job that never overlaps itself: a run that is still going when the next is due is skipped (counted
   * as skipped_overrun). fn may be async. -> { stop(), runNow() }. firstMs: delay of the first run (default ms).
   */
  function every(name, ms, fn, { firstMs = ms, unref = true } = {}) {
    const j = { every: ms, running: false, lastStart: 0, lastEnd: 0, lastLagMs: 0, lastOk: 0, lastError: null, due: now() + firstMs };
    jobs.set(name, j);
    let timer = null; let stopped = false;
    const run = async () => {
      if (stopped) return;
      const t = now();
      j.lastLagMs = Math.max(0, t - j.due);
      j.due = t + ms;
      if (j.running) { m.jobRuns.inc({ job: name, outcome: 'skipped_overrun' }); return; }
      j.running = true; j.lastStart = t;
      try { await fn(); j.lastOk = now(); m.jobRuns.inc({ job: name, outcome: 'ok' }); } catch (e) { j.lastError = String(e?.message || e).slice(0, 120); m.jobRuns.inc({ job: name, outcome: 'error' }); log(structured('job_failed', { job: name, error: j.lastError }, { json: o.json })); } finally {
        j.running = false; j.lastEnd = now(); m.jobDur.observe({ job: name }, (j.lastEnd - t) / 1000);
      }
    };
    const first = setTimeout(() => { run(); timer = setInterval(run, ms); if (unref) timer.unref?.(); }, firstMs);
    if (unref) first.unref?.();
    return { stop() { stopped = true; clearTimeout(first); clearInterval(timer); }, runNow: run };
  }
  /** Records a run of a job that keeps its own timer (the hourly re-check): wraps fn, same metrics as every(). */
  function track(name, fn, { everyMs = 0 } = {}) {
    if (!jobs.has(name)) jobs.set(name, { every: everyMs, running: false, lastStart: 0, lastEnd: 0, lastLagMs: 0, lastOk: 0, lastError: null, due: 0 });
    const j = jobs.get(name);
    return async (...args) => {
      const t = now();
      if (j.due) j.lastLagMs = Math.max(0, t - j.due);
      if (j.running) { m.jobRuns.inc({ job: name, outcome: 'skipped_overrun' }); return undefined; }
      j.running = true; j.lastStart = t;
      try { const v = await fn(...args); j.lastOk = now(); m.jobRuns.inc({ job: name, outcome: 'ok' }); return v; } catch (e) { j.lastError = String(e?.message || e).slice(0, 120); m.jobRuns.inc({ job: name, outcome: 'error' }); throw e; } finally { j.running = false; j.lastEnd = now(); m.jobDur.observe({ job: name }, (j.lastEnd - t) / 1000); }
    };
  }
  /** The next planned start of a tracked job (for its lag). */
  const planned = (name, at) => { const j = jobs.get(name); if (j) j.due = at; };

  // the minute summary: counts and percentiles only
  let last = { n: 0, n429: 0, n5xx: 0 };
  const sum = (c) => { let n = 0; for (const line of reg.render().split('\n')) if (line.startsWith(`crew_${c}{`)) n += Number(line.split(' ').pop()) || 0; return n; };
  const summary = setInterval(() => {
    const n = sum('http_requests_total'); const n429 = sum('http_429_total'); const n5xx = sum('http_5xx_total');
    const d = probe.last();
    const api = (q) => m.latency.merged(q, (k) => k.includes('kind="api"'));
    log(structured('minute', { req: n - last.n, r429: n429 - last.n429, r5xx: n5xx - last.n5xx, inflight, polls, peakInflight, apiP95s: api(0.95), apiP99s: api(0.99), lagP99ms: Math.round(d.p99), rssMb: Math.round(process.memoryUsage().rss / 1048576) }, { json: o.json }));
    last = { n, n429, n5xx };
  }, L.summaryEveryMs);
  summary.unref?.();

  /**
   * Graceful shutdown: refuse new requests (503 + Connection: close), close the listener and idle sockets, call
   * wakePolls() (the relay answers its waiting long-polls), wait for in-flight requests up to drainMs, then run
   * flush() (state files, the database) and resolve. The caller exits.
   */
  async function shutdown({ server, wakePolls = () => {}, flush = () => {}, drainMs = L.drainMs } = {}) {
    if (draining) return;
    draining = true;
    log(structured('shutdown', { inflight, polls }, { json: o.json }));
    try { server?.close(); } catch { /* not listening */ }
    try { server?.closeIdleConnections?.(); } catch { /* old node */ }
    try { wakePolls(); } catch { /* best effort */ }
    const until = now() + drainMs;
    while ((inflight > 0 || polls > 0) && now() < until) await new Promise((r) => setTimeout(r, 50));
    if (inflight > 0 || polls > 0) { log(structured('shutdown_forced', { inflight, polls }, { json: o.json })); try { server?.closeAllConnections?.(); } catch { /* old node */ } }
    clearInterval(summary); clearInterval(lagTimer); probe.stop();
    for (const fn of [].concat(flush)) { try { await fn(); } catch (e) { log(structured('flush_failed', { error: String(e?.message || e).slice(0, 120) }, { json: o.json })); } }
  }

  /** Open sockets (gauge) and connections the listener dropped at maxConnections (Node's 'drop' event). */
  let dropped = 0; let srv = null; let conns = 0;
  reg.gauge('http_connections', 'Open client connections (sockets), long-polls and idle keep-alive included.', () => conns);
  reg.gauge('http_connections_dropped_total', 'Connections refused because maxConnections (CREW_MAX_CONNECTIONS) was reached.', () => dropped);
  function watchServer(server) {
    srv = server;
    server.on('connection', (sock) => { conns++; sock.once('close', () => { conns--; }); });
    server.on('drop', () => { dropped++; if (dropped === 1 || dropped % 1000 === 0) log(structured('connections_dropped', { total: dropped, max: server.maxConnections }, { json: o.json })); });
  }

  return {
    wrap, every, track, planned, shutdown, watchServer, registry: reg, connections: () => ({ open: conns, dropped, server: !!srv }),
    state: () => ({ inflight, polls, draining, peakInflight }),
    get draining() { return draining; },
  };
}
