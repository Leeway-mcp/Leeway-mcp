// Crew service scale and operations: the shared rate limiter, crash-safe writes, the ops layer (/healthz, /metrics
// auth, in-flight cap, draining, body cap, route templates), the relay's poll and memory budgets, the Daily Break board
// cache, log scrubbing, the scheduler, and one boot of the real server.mjs with a FAKE bot token behind the load-test
// preload (no network). node community/crew/test/scale.test.mjs
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { limiter } from '../../ops/lib/net.mjs';
import { cleanStaleTemps, writeFileAtomic } from '../lib/obs/atomic.mjs';
import { createOps } from '../lib/obs/ops.mjs';
import { createRegistry, routeOf } from '../lib/obs/metrics.mjs';
import { scrub } from '../lib/obs/log.mjs';
import { createConsoleRelay, CONSOLE_LIMITS } from '../lib/miniapp/console-relay.mjs';
import { APP_API_LIMITS, createMiniAppApi } from '../lib/miniapp/index.mjs';
import { createDailyRoutes } from '../lib/miniapp/daily.mjs';
import { startFakeWorld } from './load/fake-world.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
const check = (name, ok, extra = '') => { if (ok) { passed++; console.log(`✓ ${name}`); } else { failed++; console.log(`✕ ${name}${extra ? `  · ${extra}` : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || os.tmpdir(), 'crew-scale-test-'));
const b64u = (n) => crypto.randomBytes(n).toString('base64url');

function serve(handler) {
  return new Promise((ok) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => ok({ s, url: `http://127.0.0.1:${s.address().port}` })); });
}
async function call(base, method, p, { body, headers = {} } = {}) {
  const r = await fetch(`${base}${p}`, { method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json, text, headers: r.headers };
}

// ---- the shared limiter (ops/lib/net.mjs) ------------------------------------------------------------------------
{
  let t = 1_000_000; const now = () => t;
  const l = limiter(3, 60_000, now);
  const hits = [l.hit('a'), l.hit('a'), l.hit('a'), l.hit('a')];
  check('limiter: three pass, the fourth is over', hits.join() === 'false,false,false,true');
  check('limiter: another key is not affected', l.hit('b') === false);
  t += 30_000;
  check('limiter: retryMs counts down to when the oldest hit leaves the window', l.retryMs('a') === 30_000, String(l.retryMs('a')));
  t += 30_001;
  check('limiter: after the window it passes again', l.hit('a') === false && l.retryMs('a') === 0);
  t -= 120_000; // the clock went back (a test clock, an NTP step)
  check('limiter: a clock that goes back does not throw or let a flood through', l.hit('a') === false && l.hit('a') === false && l.hit('a') === true);
  // a global key with a big limit: O(1) per hit (the old filter() copied 60,000 timestamps per hit)
  let g = 0; const big = limiter(60_000, 60_000, () => g);
  const t0 = performance.now();
  for (let i = 0; i < 200_000; i++) { g += 1; big.hit('g'); }
  const ms = performance.now() - t0;
  check('limiter: 200,000 hits on one key with a 60,000/min limit take well under a second', ms < 1000, `${Math.round(ms)} ms`);
  check('limiter: and it still says over the limit at the right count', (() => { let x = 0; const k = limiter(5, 1000, () => x); for (let i = 0; i < 5; i++) k.hit('z'); return k.hit('z') === true; })());
  // many keys: swept, and bounded
  let c = 0; const many = limiter(1, 1000, () => c, { sweepAbove: 1000, maxKeys: 5000 });
  for (let i = 0; i < 20_000; i++) { c += 1; many.hit(`k${i}`); }
  check('limiter: distinct keys are swept and capped (memory bound under a key flood)', many.size() <= 5000, String(many.size()));
}

// ---- crash-safe writes ---------------------------------------------------------------------------------------------
{
  const f = path.join(tmp, 'state', 'x.json');
  writeFileAtomic(f, '{"v":1}');
  check('atomic write: creates the directory and the file', fs.readFileSync(f, 'utf8') === '{"v":1}');
  writeFileAtomic(f, '{"v":2}');
  check('atomic write: replaces the file whole', fs.readFileSync(f, 'utf8') === '{"v":2}');
  check('atomic write: no temp file left behind', fs.readdirSync(path.dirname(f)).filter((x) => x.endsWith('.tmp')).length === 0);
  check('atomic write: owner-only mode (or the platform ignores modes)', process.platform === 'win32' || (fs.statSync(f).mode & 0o077) === 0);
  // a write that cannot finish (the target is a directory) leaves the old content and no temp file
  const d = path.join(tmp, 'state', 'dir.json'); fs.mkdirSync(d);
  let threw = false; try { writeFileAtomic(d, 'new'); } catch { threw = true; }
  check('atomic write: a failed rename throws, keeps what was there and removes its temp file', threw && fs.statSync(d).isDirectory() && fs.readdirSync(path.dirname(f)).filter((x) => x.endsWith('.tmp')).length === 0);
  fs.writeFileSync(path.join(tmp, 'state', '.x.json.999.1.tmp'), 'half'); fs.writeFileSync(path.join(tmp, 'state', 'x.json.4242.tmp'), 'half'); fs.writeFileSync(path.join(tmp, 'state', 'other.tmp'), 'keep');
  check('atomic write: stale temps of a crashed process are removed at start (both name styles), others kept', cleanStaleTemps(f) === 2 && fs.existsSync(path.join(tmp, 'state', 'other.tmp')));
}

// ---- log scrubbing -------------------------------------------------------------------------------------------------
{
  const bot = '1234567890:AAFakeTokenForLoadTestsOnly_0000000';
  const line = scrub(`fetch https://api.telegram.org/bot${bot}/sendMessage auth Bearer lw1.eyJ2IjoxLCJzdWIiOiIxIn0abc.${'A'.repeat(43)} initData=query_id=AAH&user=%7B%22id%22%3A1%7D&auth_date=1&hash=${'ab'.repeat(32)} wallet 0x${'1234'.repeat(10)} key 0x${'f'.repeat(64)}`);
  check('scrub: no bot token', !line.includes('AAFakeToken'));
  check('scrub: no session token, no bearer value', !line.includes('eyJ2Ijox') && /Bearer <redacted>/.test(line));
  check('scrub: no initData fields', !line.includes('%7B%22id') && !line.includes('ab'.repeat(32)));
  check('scrub: addresses and 32-byte hex only in short form', line.includes('0x1234…1234') && !line.includes('1234'.repeat(10)) && !line.includes('f'.repeat(64)), line);
}

// ---- metrics registry and route templates --------------------------------------------------------------------------
{
  const mbox = b64u(16);
  check('route template: relay mailbox ids never become labels', routeOf('GET', `/app-api/console/m/${mbox}/outbox?wait=10`).route === '/app-api/console/m/:mbox/outbox' && routeOf('GET', `/app-api/console/v1/m/${mbox}/inbox`).route === '/app-api/console/v1/m/:mbox/inbox');
  check('route template: a long-poll is kind "poll"', routeOf('GET', `/app-api/console/m/${mbox}/outbox?wait=10`).kind === 'poll' && routeOf('GET', `/app-api/console/v1/m/${mbox}/inbox?wait=20`).kind === 'poll' && routeOf('GET', `/app-api/console/v1/m/${mbox}/inbox?wait=0`).kind === 'api');
  check('route template: ?wait= on any other route is not a poll (cannot skip the in-flight cap)', routeOf('GET', '/app-api/crew/me?wait=9').kind === 'api' && routeOf('GET', `/app-api/console/m/${mbox}/state?wait=9`).kind === 'api');
  check('route template: watch ids and alert refs are :id', routeOf('DELETE', '/app-api/crew/watches/123456').route === '/app-api/crew/watches/:id' && routeOf('GET', '/app-api/home/alert/abcDEF123').route === '/app-api/home/alert/:id');
  check('route template: feed ids and odd paths fold', routeOf('POST', '/api/crew/hook/f_abcdef').route === '/api/crew/hook/:feed' && routeOf('GET', '/wp-login.php').route === 'other' && routeOf('BREW', '/').method === 'OTHER');
  const reg = createRegistry();
  const c = reg.counter('t_total', 'test');
  for (let i = 0; i < 3000; i++) c.inc({ route: `r${i}` });
  const text = reg.render();
  check('metrics: label combinations are bounded (overflow series)', (text.match(/^crew_t_total\{/gm) || []).length <= 2001 && text.includes('route="overflow"'));
}

// ---- the ops layer -------------------------------------------------------------------------------------------------
{
  const TOKEN = 'm'.repeat(40);
  let release = null; const gate = new Promise((r) => { release = r; }); let slowAnswered = 0;
  const ops = createOps({ metricsToken: TOKEN, version: 'test', log: () => {}, limits: { maxInflight: 2, maxBodyBytes: 1024, drainMs: 2000 }, health: () => ({ db: true, bot: null }), relayStats: () => ({ mailboxes: 3, polls: 1 }) });
  const { s, url } = await serve(ops.wrap(async (req, res) => {
    if (req.url.startsWith('/slow')) await gate;
    if (req.url.startsWith('/app-api/console/m/')) { await sleep(150); }
    res.writeHead(req.url.startsWith('/teapot') ? 418 : 200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
    if (req.url.startsWith('/slow')) slowAnswered++;
  }));
  const h = await call(url, 'GET', '/healthz');
  check('/healthz: 200 with checks, version and no secret', h.status === 200 && h.json.ok === true && h.json.checks.db === true && !h.text.includes(TOKEN));
  check('/metrics: 401 without the token', (await call(url, 'GET', '/metrics')).status === 401);
  check('/metrics: 401 with a wrong token', (await call(url, 'GET', '/metrics', { headers: { authorization: `Bearer ${'x'.repeat(40)}` } })).status === 401);
  const mbox = b64u(16);
  await call(url, 'GET', `/app-api/console/m/${mbox}/outbox?wait=10`, { headers: { authorization: 'Bearer lw1.secret.secret' } });
  await call(url, 'GET', '/teapot');
  const mt = await call(url, 'GET', '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } });
  check('/metrics: 200 with the token, Prometheus text', mt.status === 200 && /text\/plain/.test(mt.headers.get('content-type')) && mt.text.includes('# TYPE crew_http_requests_total counter'));
  check('/metrics: per-route counters and latency histograms by template', mt.text.includes('route="/app-api/console/m/:mbox/outbox"') && mt.text.includes('crew_http_request_duration_seconds_bucket{route="/app-api/console/m/:mbox/outbox",kind="poll",le="0.25"}'));
  check('/metrics: event-loop delay, memory, relay counts are there', mt.text.includes('crew_event_loop_delay_ms{q="p99"}') && mt.text.includes('crew_process_resident_memory_bytes') && mt.text.includes('crew_console_relay{what="mailboxes"} 3'));
  check('/metrics: never a mailbox id, a token or a raw path', !mt.text.includes(mbox) && !mt.text.includes('lw1.') && !mt.text.includes('/teapot'));
  const noTok = createOps({ log: () => {} });
  const n = await serve(noTok.wrap((req, res) => { res.end('x'); }));
  check('/metrics: 404 when CREW_METRICS_TOKEN is not set (the route does not exist)', (await call(n.url, 'GET', '/metrics', { headers: { authorization: 'Bearer ' } })).status === 404);
  n.s.close(); noTok.shutdown({});
  // in-flight cap: two slow requests held, the third is 429 with Retry-After; a long-poll is not counted
  const p1 = call(url, 'GET', '/slow/1'); const p2 = call(url, 'GET', '/slow/2');
  await sleep(100);
  const third = await call(url, 'GET', '/app-api/crew/me');
  check('in-flight cap: over maxInflight the answer is 429 busy with Retry-After', third.status === 429 && third.json.error === 'busy' && Number(third.headers.get('retry-after')) >= 1);
  const poll = await call(url, 'GET', `/app-api/console/m/${mbox}/outbox?wait=10`);
  check('in-flight cap: a long-poll does not count against it (the relay has its own poll slots)', poll.status === 200);
  check('body cap: a declared body over maxBodyBytes is 413 before any route', (await call(url, 'POST', '/app-api/daily/submit', { body: 'x'.repeat(2000) })).status === 413);
  // draining: in-flight requests finish, new ones get 503, flush runs after the drain
  // (the server-side flag: the client's promise can resolve after the drain already saw the request finish)
  let flushed = false; let flushedAfterSlow = false;
  const down = ops.shutdown({ server: null, flush: () => { flushed = true; flushedAfterSlow = slowAnswered === 2; } });
  const during = await call(url, 'GET', '/app-api/crew/me');
  check('draining: a new request gets 503 with Retry-After and Connection: close', during.status === 503 && during.json.error === 'draining' && during.headers.get('retry-after') === '5');
  check('draining: /healthz says 503 draining', (await call(url, 'GET', '/healthz')).json?.draining === true);
  release();
  await Promise.all([p1, p2]); await down;
  check('draining: flush runs after the in-flight requests finished', flushed && flushedAfterSlow);
  s.close();
}

// ---- scheduler -----------------------------------------------------------------------------------------------------
{
  const ops = createOps({ log: () => {}, metricsToken: 't'.repeat(40) });
  let runs = 0; let releaseJob = null;
  const job = ops.every('slow-job', 40, async () => { runs++; await new Promise((r) => { releaseJob = r; }); }, { firstMs: 0 });
  await sleep(200);
  check('scheduler: a run still going is never started twice', runs === 1);
  releaseJob(); await sleep(60);
  job.stop();
  const text = ops.registry.render();
  check('scheduler: overruns are counted as skipped_overrun', /crew_scheduler_runs_total\{job="slow-job",outcome="skipped_overrun"\} [1-9]/.test(text));
  check('scheduler: lag and last-ok age are exported per job', text.includes('crew_scheduler_lag_ms{job="slow-job"}') && text.includes('crew_scheduler_last_ok_age_seconds{job="slow-job"}'));
  const tracked = ops.track('tracked', async () => { throw new Error('boom'); });
  let threw = false; try { await tracked(); } catch { threw = true; }
  check('scheduler: a tracked job still throws to its caller and counts the error', threw && /job="tracked",outcome="error"\} 1/.test(ops.registry.render()));
  await ops.shutdown({});
}

// ---- connections: open-socket gauge and the maxConnections drop counter ----------------------------------------------
{
  const lines = [];
  const ops = createOps({ log: (l) => lines.push(l) });
  const s = http.createServer((req, res) => { res.end('ok'); });
  s.maxConnections = 1;
  ops.watchServer(s);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const net = await import('node:net');
  const port = s.address().port;
  const a1 = net.connect(port, '127.0.0.1'); await new Promise((r) => a1.once('connect', r)); await sleep(50);
  const a2 = net.connect(port, '127.0.0.1'); a2.on('error', () => {}); await new Promise((r) => { a2.once('close', r); setTimeout(r, 1500); });
  const c = ops.connections();
  check('connections: a socket over maxConnections is dropped and counted, the open one is in the gauge', c.dropped === 1 && c.open === 1, JSON.stringify(c));
  check('connections: the first drop is logged once', lines.filter((l) => String(l).includes('connections_dropped')).length === 1);
  a1.destroy(); await sleep(50);
  check('connections: the gauge goes back down on close', ops.connections().open === 0);
  s.close();
  await ops.shutdown({});
}

// ---- console relay: poll slots and memory budgets ------------------------------------------------------------------
{
  const logs = [];
  const mk = (limits, file = null) => createConsoleRelay({ authUser: (req) => { const u = req.headers['x-user']; return u ? { userId: u } : null; }, allowedOrigin: () => true, log: (m) => logs.push(m), limits, file });
  let relay = mk({ pollsGlobal: 1, queueBytes: 200 * 1024, boxBytes: 150 * 1024, unclaimedBytes: 8 * 1024, stateBytes: 300 * 1024, machinePerMinute: 10_000, devicePerMinute: 10_000 });
  const { s, url } = await serve((req, res) => relay.handle(req, res));
  const M = '/app-api/console/v1'; const D = '/app-api/console';
  // ct: that many base64url characters (the relay counts the envelope's JSON text)
  const env = (kind, ct = 16) => ({ t: 'leeway-console', v: 1, kind, from: b64u(16), to: b64u(16), n: b64u(12), epk: b64u(65), iv: b64u(12), ct: b64u(Math.ceil(ct * 0.75) + 2).slice(0, ct), sig: b64u(64), seq: 1, iat: Date.now(), exp: Date.now() + 60_000 });
  async function pairFor(user) {
    const pair = b64u(16), mbox = b64u(16), tok = b64u(32);
    await call(url, 'POST', `${M}/pair/open`, { body: { pair, mbox, tokenHash: crypto.createHash('sha256').update(tok).digest('hex'), exp: Date.now() + 60_000 } });
    if (user) await call(url, 'POST', `${D}/pair/claim`, { headers: { 'x-user': user }, body: { pair, env: env('pair-commit') } });
    return { mbox, tok };
  }
  const A = await pairFor('u1');
  const B = await pairFor('u2');
  const ca = (await call(url, 'GET', `${M}/m/${A.mbox}/inbox`, { headers: { authorization: `Bearer ${A.tok}` } })).json.cursor; // the hello
  const cb = (await call(url, 'GET', `${M}/m/${B.mbox}/inbox`, { headers: { authorization: `Bearer ${B.tok}` } })).json.cursor;
  const waiting = call(url, 'GET', `${M}/m/${A.mbox}/inbox?wait=2&after=${encodeURIComponent(ca)}`, { headers: { authorization: `Bearer ${A.tok}` } });
  await sleep(100);
  const over = await call(url, 'GET', `${M}/m/${B.mbox}/inbox?wait=2&after=${encodeURIComponent(cb)}`, { headers: { authorization: `Bearer ${B.tok}` } });
  check('relay: with every poll slot taken, a long-poll gets 429 busy with Retry-After (never an empty 200 that clients re-poll at once)', over.status === 429 && over.json.error === 'busy' && Number(over.headers.get('retry-after')) >= 5);
  check('relay: a poll without wait still answers 200 when the slots are full', (await call(url, 'GET', `${M}/m/${B.mbox}/inbox`, { headers: { authorization: `Bearer ${B.tok}` } })).status === 200);
  await waiting;
  check('relay: stats count busy refusals', relay.stats().refusedBusy === 1);
  // per-mailbox byte budget (150 KiB): two 64 KiB envelopes fit, the third does not
  const send = (b, user, kind = 'decision', ct = 50 * 1024) => call(url, 'POST', `${D}/m/${b.mbox}/send`, { headers: { 'x-user': user }, body: { env: env(kind, ct) } });
  const s1 = await send(A, 'u1'); const s2 = await send(A, 'u1'); const s3 = await send(A, 'u1');
  check('relay: a mailbox over its byte budget refuses with 429 mailbox_full', s1.status === 200 && s2.status === 200 && s3.status === 429 && s3.json.error === 'mailbox_full', `${s1.status} ${s2.status} ${s3.status}`);
  const stop = await send(A, 'u1', 'stop', 64);
  check('relay: a STOP is still taken by a full mailbox', stop.status === 200);
  // global queue budget (200 KiB): B can add one, then the relay is full for everyone, except a STOP
  const b1 = await send(B, 'u2'); const b2 = await send(B, 'u2');
  check('relay: over the global queue budget a push is 503 relay_full with Retry-After', b1.status === 200 && b2.status === 503 && b2.json.error === 'relay_full' && Number(b2.headers.get('retry-after')) >= 1, `${b1.status} ${b2.status}`);
  check('relay: ... and a STOP still goes through', (await send(B, 'u2', 'stop', 64)).status === 200);
  check('relay: queued bytes are counted', relay.stats().queuedBytes > 200 * 1024 - 64 * 1024);
  // acknowledging frees the budget
  const page = await call(url, 'GET', `${M}/m/${A.mbox}/inbox`, { headers: { authorization: `Bearer ${A.tok}` } });
  await call(url, 'GET', `${M}/m/${A.mbox}/inbox?after=${encodeURIComponent(page.json.cursor)}`, { headers: { authorization: `Bearer ${A.tok}` } });
  check('relay: acknowledged envelopes leave the byte count', relay.stats().queuedBytes < 140 * 1024, String(relay.stats().queuedBytes));
  // an unclaimed mailbox takes small states only
  const U = await pairFor(null);
  const bigState = await call(url, 'PUT', `${M}/m/${U.mbox}/state`, { headers: { authorization: `Bearer ${U.tok}` }, body: { env: env('state', 20 * 1024) } });
  check('relay: an unclaimed mailbox refuses a big state (413)', bigState.status === 413);
  check('relay: ... a small one is fine', (await call(url, 'PUT', `${M}/m/${U.mbox}/state`, { headers: { authorization: `Bearer ${U.tok}` }, body: { env: env('state', 1024) } })).status === 200);
  // global state budget
  const st1 = await call(url, 'PUT', `${M}/m/${A.mbox}/state`, { headers: { authorization: `Bearer ${A.tok}` }, body: { env: env('state', 200 * 1024) } });
  const st2 = await call(url, 'PUT', `${M}/m/${B.mbox}/state`, { headers: { authorization: `Bearer ${B.tok}` }, body: { env: env('state', 200 * 1024) } });
  check('relay: over the global state budget a state is 503 relay_full', st1.status === 200 && st2.status === 503 && st2.json.error === 'relay_full', `${st1.status} ${st2.status}`);
  check('relay: replacing a state with a smaller one always works', (await call(url, 'PUT', `${M}/m/${A.mbox}/state`, { headers: { authorization: `Bearer ${A.tok}` }, body: { env: env('state', 1024) } })).status === 200);
  // dropping a mailbox returns its bytes and its index entry
  const before = relay.stats();
  await call(url, 'DELETE', `${D}/m/${B.mbox}`, { headers: { 'x-user': 'u2' } });
  const after = relay.stats();
  check('relay: a dropped mailbox gives back its bytes and its user', after.queuedBytes < before.queuedBytes && after.users === before.users - 1);
  check('relay: pairings come from the per-user index', (await call(url, 'GET', `${D}/pairings`, { headers: { 'x-user': 'u1' } })).json.items.map((x) => x.mbox).join() === A.mbox && (await call(url, 'GET', `${D}/pairings`, { headers: { 'x-user': 'u2' } })).json.items.length === 0);
  relay.close(); s.close();
  // coalesced, atomic saves
  const file = path.join(tmp, 'relay', 'console-relay.json');
  relay = mk({ saveDelayMs: 300 }, file);
  const r2 = await serve((req, res) => relay.handle(req, res));
  const open = async (user) => { const pair = b64u(16), mbox = b64u(16), tok = b64u(32); await call(r2.url, 'POST', `${M}/pair/open`, { body: { pair, mbox, tokenHash: crypto.createHash('sha256').update(tok).digest('hex'), exp: Date.now() + 60_000 } }); return call(r2.url, 'POST', `${D}/pair/claim`, { headers: { 'x-user': user }, body: { pair, env: env('pair-commit') } }); };
  await open('w1'); await open('w2');
  check('relay save: coalesced (nothing written inside the delay)', !fs.existsSync(file));
  await sleep(450);
  check('relay save: one write after the delay, both bindings in it', fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).boxes.length === 2);
  await open('w3');
  relay.close();
  check('relay save: close() writes what is pending, no temp file left', JSON.parse(fs.readFileSync(file, 'utf8')).boxes.length === 3 && !fs.readdirSync(path.dirname(file)).some((x) => x.endsWith('.tmp')));
  r2.s.close();
  check('relay: logs carry no mailbox id or token', !logs.join('\n').includes(A.mbox) && !logs.join('\n').includes(A.tok));
  check('relay: default poll slots and budgets are the scale values', CONSOLE_LIMITS.pollsGlobal >= 1024 && CONSOLE_LIMITS.queueBytes === 64 * 1048576 && CONSOLE_LIMITS.saveDelayMs === 0);
}

// ---- Daily Break: cached board, exact ranks ------------------------------------------------------------------------
{
  const day = '2026-12-25'; let t = Date.parse(`${day}T12:00:00Z`);
  const model = { dayKey: (ms) => new Date(ms).toISOString().slice(0, 10), isDay: (d) => /^\d{4}-\d{2}-\d{2}$/.test(d), scenarioFor: () => ({ id: 's', title: 'S' }), dailyNumber: () => 1, replay: (d, moves) => ({ score: { points: moves.length * 10, outUsd: 0, moves: moves.length, perfect: false, tricks: 0 } }) };
  const daily = createDailyRoutes({ now: () => t, loadModel: async () => model, log: () => {}, limits: { exactBoardMax: 5, boardStaleMs: 60_000, submitsPerMinute: 100 } });
  const submit = (sub, n) => daily.route({ method: 'POST', path: 'submit', session: { sub }, body: { day, moves: Array.from({ length: n }, (_, i) => `c${i}`) } });
  const board = (sub) => daily.route({ method: 'GET', path: 'board', session: { sub }, query: new URLSearchParams({ day }) });
  for (let i = 0; i < 10; i++) { t += 1; await submit(String(100 + i), 1 + (i % 4)); }
  const b1 = await board('100');
  check('daily board: top list sorted by points', b1.body.top[0].points === 40 && b1.body.players === 10);
  t += 1; const r = await submit('100', 12);
  check('daily board: a new best gets its exact rank at once, even on a big (cached) board', r.body.rank === 1 && r.body.players === 10, JSON.stringify(r.body));
  const b2 = await board('105');
  const exact = [...Array(10).keys()].map((i) => (i === 0 ? 120 : (1 + (i % 4)) * 10));
  const rank105 = 1 + exact.filter((p, i) => p > exact[5] || (p === exact[5] && i < 5)).length;
  check('daily board: another player\'s own rank is exact while the cached top list may lag', b2.body.you.rank === rank105, `${b2.body.you.rank} vs ${rank105}`);
  const small = createDailyRoutes({ now: () => t, loadModel: async () => model, log: () => {} });
  await small.route({ method: 'POST', path: 'submit', session: { sub: '1' }, body: { day, moves: ['a'] } });
  await small.route({ method: 'GET', path: 'board', session: { sub: '1' }, query: new URLSearchParams({ day }) });
  await small.route({ method: 'POST', path: 'submit', session: { sub: '2' }, body: { day, moves: ['a', 'b'] } });
  const sb = await small.route({ method: 'GET', path: 'board', session: { sub: '1' }, query: new URLSearchParams({ day }) });
  check('daily board: a small board is never stale (the new best is on top at once)', sb.body.top[0].points === 20 && sb.body.you.rank === 2);
  // atomic, coalesced save and flush
  const f = path.join(tmp, 'daily', 'daily.json');
  const saved = createDailyRoutes({ file: f, now: () => t, loadModel: async () => model, log: () => {}, saveDelayMs: 10_000 });
  await saved.route({ method: 'POST', path: 'submit', session: { sub: '9' }, body: { day, moves: ['a'] } });
  check('daily save: coalesced (not written yet)', !fs.existsSync(f));
  saved.flush();
  check('daily save: flush() writes it (shutdown path), no temp left', JSON.parse(fs.readFileSync(f, 'utf8')).boards[day]['9'].points === 10 && !fs.readdirSync(path.dirname(f)).some((x) => x.endsWith('.tmp')));
  // replay queue: cache misses run one at a time with a loop turn between them; a full queue answers 503 busy
  const spin = (ms) => { const until = Date.now() + ms; while (Date.now() < until) { /* a replay's synchronous CPU */ } };
  const slowModel = { ...model, replay: (d, moves) => { spin(20); return model.replay(d, moves); } };
  const q = createDailyRoutes({ now: () => t, loadModel: async () => slowModel, log: () => {}, limits: { replayQueueMax: 3, submitsPerMinute: 100 } });
  await q.ready();
  let ticks = 0; const tick = setInterval(() => { ticks++; }, 1);
  const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => q.route({ method: 'POST', path: 'submit', session: { sub: `q${i}` }, body: { day, moves: Array.from({ length: i + 1 }, (_, k) => `c${k}`) } })));
  clearInterval(tick);
  const ok = runs.filter((r) => r.status === 200).length; const busy = runs.filter((r) => r.status === 503 && r.body.error === 'busy' && r.headers?.['retry-after'] === '3').length;
  check('daily replay queue: 3 queued replays run, the rest get 503 busy with Retry-After', ok === 3 && busy === 3, JSON.stringify(runs.map((r) => r.status)));
  check('daily replay queue: the event loop turns between replays (timers fire inside the burst)', ticks >= 2, `ticks ${ticks}`);
  check('daily replay queue: drained, the refusals are counted', q.stats().replayQueued === 0 && q.stats().replayRefusedBusy === 3);
  const again = await q.route({ method: 'POST', path: 'submit', session: { sub: 'q9' }, body: { day, moves: ['c0'] } });
  check('daily replay queue: a cached run never waits in the queue', again.status === 200 && q.stats().replayQueued === 0);
}

// ---- Mini App API: configurable backstop caps ---------------------------------------------------------------------
{
  check('Mini App caps: a 1,000-person open burst (~1,000 auths, ~6,000 calls) fits the default backstops', APP_API_LIMITS.authGlobalMinute >= 1000 * 2 && APP_API_LIMITS.callsGlobalMinute >= 6000 * 5);
  const api = createMiniAppApi({ store: {}, cfg: { launchChains: [], freeTier: {}, crewTier: {} }, linker: {}, botToken: '', sessionSecret: '', limits: { authGlobalMinute: 2, authPerNetworkMinute: 100 } });
  const { s, url } = await serve((req, res) => api.handle(req, res));
  const a = []; for (let i = 0; i < 3; i++) a.push(await call(url, 'POST', '/app-api/auth', { body: { initData: 'x' } }));
  check('Mini App caps: an override (CREW_APP_AUTH_GLOBAL_MINUTE) is honoured, 429 with Retry-After', a[2].status === 429 && Number(a[2].headers.get('retry-after')) >= 1, a.map((x) => x.status).join());
  s.close(); api.close();
}

// ---- the real server.mjs, FAKE token, no network (load-test preload) ----------------------------------------------
{
  const world = await startFakeWorld();
  const dir = path.join(tmp, 'boot');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'console-relay.json.77.tmp'), 'half-written by a crash');
  const port = 19500 + Math.floor(Math.random() * 400);
  const TOKEN = 'metrics-token-for-the-scale-test-0123456789';
  const childEnv = { ...process.env };
  for (const k of Object.keys(childEnv)) if (k.startsWith('LEEWAY_') || k.startsWith('CREW_')) delete childEnv[k];
  Object.assign(childEnv, { CREW_PORT: String(port), CREW_HOST: '127.0.0.1', CREW_DATA_DIR: dir, CREW_PROFILES_DIR: path.join(dir, 'public'), CREW_BOT_TOKEN: '1234567890:AAFakeTokenForScaleTestsOnly_00000', CREW_MINIAPP_SESSION_SECRET: 'scale-test-session-secret-0123456789abcdef', CREW_CONSOLE_RELAY: '1', CREW_RPC_URL: world.rpcUrl, CREW_WATCH_RPC_BASE: world.rpcUrl, CREW_WATCH_RPC_ROBINHOOD: world.rpcUrl, CREW_METRICS_TOKEN: TOKEN, LOAD_TG_URL: world.tgUrl, LOAD_RPC_URL: world.rpcUrl });
  const preload = `file:///${path.join(HERE, 'load', 'preload.mjs').replace(/\\/g, '/').replace(/^\/+/, '')}`;
  const child = spawn(process.execPath, ['--import', preload, path.join(HERE, '..', 'server.mjs')], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { await sleep(200); try { up = (await fetch(`${base}/healthz`)).status === 200; } catch { /* starting */ } }
  check('server: boots with a fake token and answers /healthz', up, out.slice(-400));
  if (up) {
    const h = await call(base, 'GET', '/healthz');
    check('server /healthz: db ok, relay on, Mini App on, no secret in it', h.json.checks.db === true && h.json.checks.relay === true && h.json.checks.miniapp === true && !h.text.includes('AAFake') && !h.text.includes(TOKEN));
    check('server /metrics: 401 without the token', (await call(base, 'GET', '/metrics')).status === 401);
    await call(base, 'GET', '/app-api/crew/me');
    const m = await call(base, 'GET', '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } });
    check('server /metrics: 200, counts the 401 of crew/me, relay and scheduler series present', m.status === 200 && m.text.includes('route="/app-api/crew/me",method="GET",status="4xx"') && m.text.includes('crew_console_relay{what="pollsMax"} 2048') && m.text.includes('job="retention"'));
    check('server /metrics: open connections gauge and dropped-connections counter present', /crew_http_connections \d+/.test(m.text) && m.text.includes('crew_http_connections_dropped_total 0'));
    check('server: stale temp files of a crash are cleaned at start', !fs.existsSync(path.join(dir, 'console-relay.json.77.tmp')));
    check('server: no log line carries the bot token or the session secret', !out.includes('AAFakeTokenForScale') && !out.includes('scale-test-session-secret'));
  }
  child.kill();
  await new Promise((r) => { child.on('exit', r); setTimeout(r, 3000); });
  world.close();
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\ncrew scale: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
