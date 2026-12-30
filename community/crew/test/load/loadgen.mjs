#!/usr/bin/env node
// Zero-dependency load generator for the crew service's Mini App API and Owner Console relay (node built-ins only).
// It plays N Telegram users who open the Mini App at once (a lead shares the link), then keep it open:
//
//   open burst   POST /app-api/auth (fresh initData signed with the FAKE bot token), then in parallel what the home
//                screen and the island read: crew/me, crew/alerts, daily/today, daily/board, console/pairings; then
//                crew/watches (the Crew tab)
//   keep open    crew/me every 60 s (screens/crew refreshT); a share of users submits one Daily Break run
//   paired phone (share --paired) the Owner Console link loop of site/app/screens/console/link.js: state once, then
//                outbox?wait=10&state_after=... back to back, BACKOFF [1,2,4,8,15,30] s after an error (429 included)
//   its machine  the leeway-mcp side (server/src/ownerconsole/link.js, one device): inbox?wait=20 back to back, a state
//                PUT every 30 s (an 8 KiB opaque envelope), backoff 1 s doubling to 60 s after an error
//
// Every user comes from its own /24 through the edge (X-Forwarded-For + X-Leeway-Proxy, as Caddy sends them), so
// per-network limits act as they would in production. Output: one JSON object on stdout (latency percentiles per
// route, status counts, network errors, time to a usable home screen, long-polls that came back at once).
//
// node loadgen.mjs --base http://127.0.0.1:8791 --users 200 --duration 60 --token <fake> --proxy-secret <s> [--paired 0.3]
import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : '1']] : a), []));
const BASE = new URL(args.base || 'http://127.0.0.1:8791');
const USERS = Number(args.users || 50);
const OFFSET = Number(args.offset || 0); // this worker's first user index (run.mjs --workers splits the users)
const DURATION_MS = Number(args.duration || 60) * 1000;
const SPREAD_MS = Number(args.spread || 2000); // the open burst: every user starts within this window
const PAIRED = Number(args.paired ?? 0.3);
const DAILY = Number(args.daily ?? 0.3);
const TOKEN = args.token;
const PROXY_SECRET = args['proxy-secret'] || '';
const ID0 = Number(args['id-base'] || 700_000_000);
const ORIGIN = 'https://leeway.icu';
if (!TOKEN) { console.error('--token (the FAKE bot token the service was started with) is required'); process.exit(2); }

// --edge-pool N: ordinary calls share at most N keep-alive connections, as they do behind the edge Caddy (phones speak
// HTTP/2 to Caddy; Caddy reuses a pool of upstream connections). 0 = a new connection whenever none is free (worst case).
// Long-polls always get their own connections (Caddy holds one upstream connection per waiting poll).
const EDGE_POOL = Number(args['edge-pool'] || 0);
const agent = new http.Agent({ keepAlive: true, maxSockets: EDGE_POOL > 0 ? EDGE_POOL : Infinity, keepAliveMsecs: 1000 });
const pollAgent = EDGE_POOL > 0 ? new http.Agent({ keepAlive: true, maxSockets: Infinity, keepAliveMsecs: 1000 }) : agent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (n) => randomBytes(n).toString('base64url');

/* ---------- recording ---------- */
const routes = new Map();
const SAMPLE_CAP = 200_000;
function rec(route, ms, status, extra = {}) {
  let r = routes.get(route);
  if (!r) { r = { n: 0, lat: [], status: Object.create(null), net: Object.create(null), early: 0 }; routes.set(route, r); }
  r.n++;
  if (r.lat.length < SAMPLE_CAP) r.lat.push(ms); else r.lat[Math.floor(Math.random() * r.n) % SAMPLE_CAP] = ms;
  if (status) r.status[status] = (r.status[status] || 0) + 1;
  if (extra.net) r.net[extra.net] = (r.net[extra.net] || 0) + 1;
  if (extra.early) r.early++;
}
/** at most 4000 points of a sorted list, evenly by rank (percentiles survive a merge of workers) */
const thin = (xs) => (xs.length <= 4000 ? xs.map((x) => Math.round(x * 10) / 10) : Array.from({ length: 4000 }, (_, i) => Math.round(xs[Math.floor((i * xs.length) / 4000)] * 10) / 10));
const pct = (xs, p) => { if (!xs.length) return null; const i = Math.min(xs.length - 1, Math.max(0, Math.ceil((p / 100) * xs.length) - 1)); return Math.round(xs[i] * 10) / 10; };

function request(route, { method = 'GET', path, headers = {}, body = null, timeoutMs = 15_000, record = true, poll = false }) {
  const t0 = performance.now();
  const payload = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve) => {
    const req = http.request({ host: BASE.hostname, port: BASE.port, method, path, agent: poll ? pollAgent : agent, headers: { ...(payload && { 'content-type': 'application/json', 'content-length': payload.length }), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const ms = performance.now() - t0;
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { j = null; }
        if (record) rec(route, ms, res.statusCode);
        resolve({ status: res.statusCode, body: j, ms, headers: res.headers });
      });
      res.on('error', () => { if (record) rec(route, performance.now() - t0, 0, { net: 'res_error' }); resolve({ status: 0, body: null, ms: performance.now() - t0, net: 'res_error' }); });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'CLIENT_TIMEOUT' })));
    req.on('error', (e) => { const ms = performance.now() - t0; if (record) rec(route, ms, 0, { net: e.code || 'error' }); resolve({ status: 0, body: null, ms, net: e.code || 'error' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

/* ---------- Telegram initData (signed with the fake token, exactly as Telegram signs it) ---------- */
const webAppKey = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
function initData(id) {
  const f = new Map([['auth_date', String(Math.floor(Date.now() / 1000))], ['query_id', `AA${b64u(12)}`], ['user', JSON.stringify({ id, first_name: `Load${id % 1000}`, username: `load_${id}`, language_code: 'en' })]]);
  const dcs = [...f.keys()].sort().map((k) => `${k}=${f.get(k)}`).join('\n');
  f.set('hash', createHmac('sha256', webAppKey).update(dcs).digest('hex'));
  return new URLSearchParams([...f]).toString();
}

/* ---------- console envelopes: shape-valid, opaque (the relay never opens them) ---------- */
const env = (kind, ctBytes = 256) => ({ t: 'leeway-console', v: 1, kind, from: b64u(16), to: b64u(16), n: b64u(12), epk: b64u(65), iv: b64u(12), ct: b64u(ctBytes), sig: b64u(64), seq: Date.now() % 1e9, iat: Date.now(), exp: Date.now() + 600_000 });

/* ---------- one user ---------- */
const stopAt = { t: Infinity };
const live = () => Date.now() < stopAt.t;
const ttiSamples = [];
const ttiFailed = { n: 0 };
const BACKOFF = [1000, 2000, 4000, 8000, 15000, 30000];

function edge(i) { return { 'x-forwarded-for': `10.${(i >> 8) & 255}.${i & 255}.${7 + ((i >> 16) & 31)}`, ...(PROXY_SECRET && { 'x-leeway-proxy': PROXY_SECRET }) }; }

async function signIn(i, route = 'auth') {
  for (let k = 0; k < 3; k++) {
    const r = await request(route, { method: 'POST', path: '/app-api/auth', headers: { ...edge(i), origin: ORIGIN }, body: { initData: initData(ID0 + i) } });
    if (r.status === 200 && r.body?.token) return r.body.token;
    if (r.status === 429) await sleep(Math.min(30_000, 1000 * Number(r.headers?.['retry-after'] || 1)));
    else await sleep(1000);
    if (!live()) return null;
  }
  return null;
}

async function machine(i, box) {
  const h = { ...edge(i + 500_000), authorization: `Bearer ${box.tok}` };
  let after = ''; let backoff = 1000; let lastState = 0;
  while (live()) {
    if (Date.now() - lastState > 30_000) {
      const s = await request('machine state PUT', { method: 'PUT', path: `/app-api/console/v1/m/${box.mbox}/state`, headers: h, body: { env: env('state', 8 * 1024) } });
      if (s.status === 200) lastState = Date.now();
    }
    const t0 = Date.now();
    const r = await request('machine inbox poll', { path: `/app-api/console/v1/m/${box.mbox}/inbox?wait=20${after ? `&after=${encodeURIComponent(after)}` : ''}`, headers: h, timeoutMs: 30_000, poll: true });
    if (r.status === 200) {
      if (typeof r.body?.cursor === 'string' && r.body.cursor) after = r.body.cursor;
      if (!r.body?.items?.length && Date.now() - t0 < 1000) routes.get('machine inbox poll').early++;
      backoff = 1000;
    } else { await sleep(backoff); backoff = Math.min(backoff * 2, 60_000); }
  }
}

async function phone(i, tok, box) {
  const h = { ...edge(i), origin: ORIGIN, authorization: `Bearer ${tok}` };
  const base = `/app-api/console/m/${box.mbox}`;
  let stateAt = 0; let cursor = ''; let fails = 0; let first = true;
  while (live()) {
    if (first) { const s = await request('console state', { path: `${base}/state`, headers: h }); if (s.status === 200) { stateAt = Number(s.body?.received_at) || stateAt; first = false; } else { fails++; await sleep(BACKOFF[Math.min(fails - 1, 5)]); continue; } }
    const t0 = Date.now();
    const r = await request('console outbox poll', { path: `${base}/outbox?wait=10&state_after=${stateAt}${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`, headers: h, timeoutMs: 15_000, poll: true });
    if (!live()) return;
    if (r.status === 200) {
      if (typeof r.body?.cursor === 'string' && r.body.cursor) cursor = r.body.cursor;
      if (Number(r.body?.state_at) > stateAt) { const s = await request('console state', { path: `${base}/state`, headers: h }); stateAt = Number(s.body?.received_at) || Number(r.body.state_at); }
      else if (!r.body?.items?.length && Date.now() - t0 < 1000) routes.get('console outbox poll').early++;
      fails = 0;
    } else { fails++; await sleep(BACKOFF[Math.min(fails - 1, BACKOFF.length - 1)]); }
  }
}

async function user(i, box) {
  await sleep(Math.random() * SPREAD_MS);
  const t0 = performance.now();
  const tok = await signIn(i);
  if (!tok) { ttiFailed.n++; return; }
  const h = { ...edge(i), origin: ORIGIN, authorization: `Bearer ${tok}` };
  const home = await Promise.all([
    request('crew/me', { path: '/app-api/crew/me', headers: h }),
    request('crew/alerts', { path: '/app-api/crew/alerts', headers: h }),
    request('daily/today', { path: '/app-api/daily/today', headers: h }),
    request('daily/board', { path: '/app-api/daily/board', headers: h }),
    request('console/pairings', { path: '/app-api/console/pairings', headers: h }),
  ]);
  if (home.every((r) => r.status === 200)) ttiSamples.push(performance.now() - t0); else ttiFailed.n++;
  await request('crew/watches', { path: '/app-api/crew/watches', headers: h });
  const loops = [];
  if (box) loops.push(phone(i, tok, box));
  loops.push((async () => {
    let submitted = Math.random() >= DAILY;
    while (live()) {
      await sleep(5000 + Math.random() * 55_000);
      if (!live()) return;
      if (!submitted) { submitted = true; const d = home[2].body?.day; if (d) await request('daily/submit', { method: 'POST', path: '/app-api/daily/submit', headers: h, body: { day: d, moves: movesFor(d) } }); continue; }
      await request('crew/me (refresh)', { path: '/app-api/crew/me', headers: h });
    }
  })());
  await Promise.all(loops);
}

/* ---------- Daily Break: real card ids of the day (the server replays them through the game model) ---------- */
let model = null;
try { model = await import(new URL('../../../../site/app/screens/daily/model.js', import.meta.url).href); } catch { model = null; }
const movesFor = (day) => { try { const ids = model.scenarioFor(day).cards.map((c) => c.id); return ids.slice(0, 1 + Math.floor(Math.random() * Math.min(4, ids.length))); } catch { return ['merchant']; } };

/* ---------- setup: pairings (not measured) ---------- */
async function pairAll(n) {
  const boxes = new Map();
  const ids = Array.from({ length: USERS }, (_, i) => OFFSET + i).filter((i) => (i * 2654435761 % 1000) / 1000 < n);
  let i0 = 0;
  const worker = async () => {
    while (i0 < ids.length) {
      const i = ids[i0++];
      const pair = b64u(16), mbox = b64u(16), tok = b64u(32);
      const tokenHash = (await import('node:crypto')).createHash('sha256').update(tok).digest('hex');
      const o = await request('setup', { method: 'POST', path: '/app-api/console/v1/pair/open', headers: edge(i + 500_000), body: { pair, mbox, tokenHash, exp: Date.now() + 9 * 60_000 }, record: false });
      if (o.status !== 200) continue;
      const t = await signIn(i, 'setup auth');
      if (!t) continue;
      const c = await request('setup', { method: 'POST', path: '/app-api/console/pair/claim', headers: { ...edge(i), origin: ORIGIN, authorization: `Bearer ${t}` }, body: { pair, env: env('pair-commit') }, record: false });
      if (c.status === 200) boxes.set(i, { mbox, tok });
    }
  };
  await Promise.all(Array.from({ length: 32 }, worker));
  routes.delete('setup auth');
  return boxes;
}

const elu = monitorEventLoopDelay({ resolution: 10 }); elu.enable();
const boxes = PAIRED > 0 ? await pairAll(PAIRED) : new Map();
const started = Date.now();
stopAt.t = started + DURATION_MS;
const machines = [...boxes.entries()].map(([i, b]) => machine(i, b));
await Promise.all([...Array.from({ length: USERS }, (_, k) => user(OFFSET + k, boxes.get(OFFSET + k))), ...machines]);
const wall = (Date.now() - started) / 1000;

const out = { users: USERS, paired: boxes.size, durationS: Math.round(wall), routes: {}, tti: null, totals: { requests: 0, ok: 0, s429: 0, s5xx: 0, s4xx: 0, net: 0 }, loadgenLagP99Ms: Math.round(elu.percentile(99) / 1e5) / 10 };
for (const [k, r] of routes) {
  r.lat.sort((a, b) => a - b);
  out.routes[k] = { samples: thin(r.lat), n: r.n, p50: pct(r.lat, 50), p95: pct(r.lat, 95), p99: pct(r.lat, 99), max: Math.round(r.lat.at(-1) ?? 0), status: r.status, net: r.net, ...(r.early && { earlyEmpty: r.early }) };
  out.totals.requests += r.n;
  for (const [s, c] of Object.entries(r.status)) { const n = Number(s); if (n >= 200 && n < 300) out.totals.ok += c; else if (n === 429) out.totals.s429 += c; else if (n >= 500) out.totals.s5xx += c; else if (n >= 400) out.totals.s4xx += c; }
  for (const c of Object.values(r.net)) out.totals.net += c;
}
out.totals.rps = Math.round(out.totals.requests / wall);
out.totals.errorRate = out.totals.requests ? Math.round(((out.totals.s5xx + out.totals.net) / out.totals.requests) * 10000) / 100 : 0;
out.totals.rate429 = out.totals.requests ? Math.round((out.totals.s429 / out.totals.requests) * 10000) / 100 : 0;
ttiSamples.sort((a, b) => a - b);
out.ttiSamples = thin(ttiSamples);
out.tti = { ok: ttiSamples.length, failed: ttiFailed.n, p50: pct(ttiSamples, 50), p95: pct(ttiSamples, 95), p99: pct(ttiSamples, 99) };
agent.destroy(); pollAgent.destroy();
process.stdout.write(`${JSON.stringify(out)}\n`);
