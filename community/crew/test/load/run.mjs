#!/usr/bin/env node
// Crew service load test, end to end on 127.0.0.1 (test harness; nothing here reaches the internet or a real bot):
//   1. a fake Telegram Bot API and a fake chain node (fake-world.mjs);
//   2. a fresh data dir seeded with N members (a share with wallets, watches and alerts);
//   3. the real community/crew/server.mjs with a FAKE bot token, the Mini App API, Daily Break and the Owner Console
//      relay on, behind a pretend edge (CREW_TRUST_PROXY + proxy secret), every outside call caught by preload.mjs;
//   4. loadgen.mjs in its own process, one level after the other (a fresh service per level).
// It prints one table and writes the raw numbers to --out (JSON).
//
// node community/crew/test/load/run.mjs --levels 50,200,1000 --duration 60 --paired 0.3 --label before --out <file>
// Run it with HOME / TEMP / APPDATA pointed at a scratch folder (RULES: test isolation); --scratch is the data root.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeWorld } from './fake-world.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// --crew <dir>: the community/crew to load-test (default: this checkout; the REPORT's "before" ran a checkout of the base commit)
const CREW = path.resolve(process.argv.includes('--crew') ? process.argv[process.argv.indexOf('--crew') + 1] : path.resolve(HERE, '../..'));
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : '1']] : a), []));
const LEVELS = String(args.levels || '50,200,1000').split(',').map(Number);
const DURATION = Number(args.duration || 60);
const PAIRED = Number(args.paired ?? 0.3);
const LABEL = args.label || 'run';
const SCRATCH = path.resolve(args.scratch || os.tmpdir(), 'crew-load');
const OUT = args.out || path.join(SCRATCH, `${LABEL}.json`);
const FAKE_TOKEN = '1234567890:AAFakeTokenForLoadTestsOnly_0000000'; // never a real bot
const SESSION_SECRET = 'load-test-session-secret-0123456789abcdef';
const PROXY_SECRET = 'load-test-proxy-secret-0123456789';
const METRICS_TOKEN = 'load-test-metrics-token-0123456789abcdef';
const ID0 = 700_000_000;
const extraEnv = Object.fromEntries(String(args.env || '').split(',').filter(Boolean).map((kv) => kv.split('=')));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url, headers = {}) => new Promise((ok) => { const r = http.get(url, { headers }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => ok({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') })); }); r.on('error', () => ok({ status: 0, text: '' })); r.setTimeout(3000, () => r.destroy()); });

async function seed(dataDir, users) {
  const { openStore } = await import('../../lib/store.mjs');
  const { loadCrewConfig } = await import('../../lib/config.mjs');
  const cfg = loadCrewConfig(path.join(CREW, 'config.json'), {});
  const store = openStore(path.join(dataDir, 'crew.db'), { cfg });
  const ins = store.db.prepare('INSERT OR IGNORE INTO wallets(address, member_id, kind, linked_at) VALUES (?, ?, ?, ?)');
  const addr = (i, k) => `0x${(BigInt(i) * 7919n + BigInt(k) + 0x1000n).toString(16).padStart(40, '0')}`;

  for (let i = 0; i < users; i++) {
    const m = store.ensureMember(String(ID0 + i), String(ID0 + i));
    if (i % 2 === 0) {
      ins.run(addr(i, 1), m.id, 'eoa', Date.now());
      try {
        const w = store.addWatch(m.id, addr(i, 2), 'base', { largeOutflowUsd: 1000 });
        if (i % 4 === 0) for (let k = 0; k < 5; k++) store.recordAlert({ watchId: w.watchId, kind: 'outflow', chain: 'base', txHash: `0x${(i * 10 + k + 1).toString(16).padStart(64, 'a')}`, logIndex: k, summary: 'Sent 120 USDC to 0x12…34' });
      } catch (e) { if (i < 3) console.error(`[load] seed: ${e.message}`); }
    }
  }

  store.close();
}

function statsOf(file, from, to) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.at >= from && x.at <= to); } catch { /* none */ }
  if (!lines.length) return null;
  const mb = (b) => Math.round(b / 1048576);
  const p99s = lines.map((x) => x.p99).sort((a, b) => a - b);
  return { samples: lines.length, rssMaxMb: mb(Math.max(...lines.map((x) => x.rss))), heapMaxMb: mb(Math.max(...lines.map((x) => x.heap))), lagP99MedianMs: Math.round(p99s[Math.floor(p99s.length / 2)] * 10) / 10, lagP99WorstMs: Math.round(p99s.at(-1) * 10) / 10, lagMaxMs: Math.round(Math.max(...lines.map((x) => x.max))), cpuMeanCore: Math.round((lines.reduce((s, x) => s + (x.cpu || 0), 0) / lines.length) * 100) / 100, cpuMaxCore: Math.round(Math.max(...lines.map((x) => x.cpu || 0)) * 100) / 100 };
}

async function level(world, users, port) {
  const dir = path.join(SCRATCH, `${LABEL}-${users}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await seed(dir, users);
  const statsFile = path.join(dir, 'stats.jsonl');
  const env = {
    ...process.env, CREW_PORT: String(port), CREW_HOST: '127.0.0.1', CREW_DATA_DIR: dir, CREW_PROFILES_DIR: path.join(dir, 'public', 'agent'),
    CREW_BOT_TOKEN: FAKE_TOKEN, CREW_MINIAPP_SESSION_SECRET: SESSION_SECRET, CREW_CONSOLE_RELAY: '1', CREW_TRUST_PROXY: '1', CREW_PROXY_SECRET: PROXY_SECRET,
    CREW_RPC_URL: world.rpcUrl, CREW_WATCH_RPC_BASE: world.rpcUrl, CREW_WATCH_RPC_ROBINHOOD: world.rpcUrl, CREW_METRICS_TOKEN: METRICS_TOKEN,
    LOAD_TG_URL: world.tgUrl, LOAD_RPC_URL: world.rpcUrl, LOAD_STATS_FILE: statsFile, ...extraEnv,
  };
  for (const k of Object.keys(env)) if (k.startsWith('LEEWAY_')) delete env[k];
  const srv = spawn(process.execPath, ['--import', pathUrl(path.join(HERE, 'preload.mjs')), path.join(CREW, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logFile = fs.createWriteStream(path.join(dir, 'server.log'));
  srv.stdout.pipe(logFile); srv.stderr.pipe(logFile);
  let up = false; let exited = null; srv.once('exit', (code) => { exited = code; });
  for (let k = 0; k < 100 && !up && exited === null; k++) { await sleep(200); up = (await get(`http://127.0.0.1:${port}/api/crew/health`)).status === 200; }
  if (!up) { srv.kill(); throw new Error(`the crew service did not start${exited !== null ? ` (it exited with ${exited})` : ''} (see ${path.join(dir, 'server.log')})`); }
  await sleep(1500);
  const from = Date.now();
  // --workers W: the users are split over W load-generator processes (one process saturates its own event loop first)
  const W = Math.max(1, Math.min(users, Number(args.workers || 1)));
  const per = Math.ceil(users / W);
  const gens = Array.from({ length: W }, (_, w) => {
    const n = Math.min(per, users - w * per);
    const g = spawn(process.execPath, [path.join(HERE, 'loadgen.mjs'), '--base', `http://127.0.0.1:${port}`, '--users', String(n), '--offset', String(w * per), '--duration', String(DURATION), '--token', FAKE_TOKEN, '--proxy-secret', PROXY_SECRET, '--paired', String(PAIRED), '--id-base', String(ID0), '--edge-pool', String(Math.ceil(Number(args['edge-pool'] || 0) / W))], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; g.stdout.on('data', (d) => { out += d; });
    return new Promise((ok) => g.on('exit', (code) => ok(code === 0 && out ? JSON.parse(out.trim().split('\n').at(-1)) : null)));
  });
  const parts = await Promise.all(gens);
  const to = Date.now();
  const metrics = await get(`http://127.0.0.1:${port}/metrics`, { authorization: `Bearer ${METRICS_TOKEN}` });
  const health = await get(`http://127.0.0.1:${port}/healthz`);
  srv.kill('SIGTERM');
  await new Promise((ok) => { srv.on('exit', ok); setTimeout(ok, 5000); });
  const r = parts.every(Boolean) ? merge(parts) : { error: 'a load generator failed' };
  r.workers = W;
  if (metrics.status === 200) r.serverSide = serverQuantiles(metrics.text);
  r.server = statsOf(statsFile, from, to);
  r.metricsEndpoint = metrics.status;
  r.healthz = health.status;
  if (metrics.status === 200) fs.writeFileSync(path.join(dir, 'metrics.txt'), metrics.text);
  return r;
}
const pctOf = (xs, p) => { if (!xs.length) return null; const i = Math.min(xs.length - 1, Math.max(0, Math.ceil((p / 100) * xs.length) - 1)); return xs[i]; };
/** one result from the workers' results: counts added, percentiles from the merged (thinned) samples */
function merge(parts) {
  const out = { users: 0, paired: 0, durationS: Math.max(...parts.map((p) => p.durationS)), routes: {}, totals: { requests: 0, ok: 0, s429: 0, s5xx: 0, s4xx: 0, net: 0 }, loadgenLagP99Ms: Math.max(...parts.map((p) => p.loadgenLagP99Ms)) };
  const add = (a, b) => { for (const [k, v] of Object.entries(b || {})) a[k] = (a[k] || 0) + v; return a; };
  const samples = {};
  for (const p of parts) {
    out.users += p.users; out.paired += p.paired;
    for (const [k, v] of Object.entries(p.routes)) {
      const o = out.routes[k] || (out.routes[k] = { n: 0, status: {}, net: {}, earlyEmpty: 0, max: 0 });
      o.n += v.n; add(o.status, v.status); add(o.net, v.net); o.earlyEmpty += v.earlyEmpty || 0; o.max = Math.max(o.max, v.max);
      (samples[k] ||= []).push(...v.samples);
    }
    for (const k of Object.keys(out.totals)) out.totals[k] += p.totals[k] || 0;
  }
  for (const [k, xs] of Object.entries(samples)) { xs.sort((a, b) => a - b); Object.assign(out.routes[k], { p50: pctOf(xs, 50), p95: pctOf(xs, 95), p99: pctOf(xs, 99) }); }
  const t = out.totals;
  t.rps = Math.round(t.requests / out.durationS);
  t.errorRate = t.requests ? Math.round(((t.s5xx + t.net) / t.requests) * 10000) / 100 : 0;
  t.rate429 = t.requests ? Math.round((t.s429 / t.requests) * 10000) / 100 : 0;
  const tti = parts.flatMap((p) => p.ttiSamples).sort((a, b) => a - b);
  out.tti = { ok: parts.reduce((s, p) => s + p.tti.ok, 0), failed: parts.reduce((s, p) => s + p.tti.failed, 0), p50: pctOf(tti, 50), p95: pctOf(tti, 95), p99: pctOf(tti, 99) };
  return out;
}
/** the service's own view (lib/obs/ops.mjs histograms): p50/p95/p99 upper bucket bounds in ms per route (kind api) */
function serverQuantiles(text) {
  const by = {};
  for (const line of text.split('\n')) {
    const m = /^crew_http_request_duration_seconds_bucket\{route="([^"]+)",kind="api",le="([^"]+)"\} (\d+)/.exec(line);
    if (m) (by[m[1]] ||= []).push([m[2] === '+Inf' ? Infinity : Number(m[2]), Number(m[3])]);
  }
  const out = {};
  for (const [route, bs] of Object.entries(by)) {
    const n = bs.at(-1)[1]; if (!n) continue;
    const q = (p) => { const b = bs.find(([, c]) => c >= n * p); return b ? (b[0] === Infinity ? 'inf' : b[0] * 1000) : null; };
    out[route] = { n, p50: q(0.5), p95: q(0.95), p99: q(0.99) };
  }
  return out;
}
const pathUrl = (p) => `file:///${p.replace(/\\/g, '/').replace(/^\/+/, '')}`;

fs.mkdirSync(SCRATCH, { recursive: true });
const world = await startFakeWorld({ rpcDelayMs: Number(args['rpc-delay'] || 30) });
// incident drills: --rpc-mode down|hang|slow (every chain RPC), --tg-down (the Bot API answers 502)
if (args['rpc-mode']) world.state.rpcMode = args['rpc-mode'];
if (args['tg-down']) world.state.tgDown = true;
const results = [];
// a free port per level (a fixed range can collide with other services on a shared machine)
const freePort = () => new Promise((ok, no) => { const t = net.createServer(); t.once('error', no); t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => ok(p)); }); });
for (const n of LEVELS) {
  process.stderr.write(`[load] ${LABEL}: ${n} users, ${DURATION} s ...\n`);
  const r = await level(world, n, await freePort());
  results.push({ level: n, ...r });
  const t = r.totals || {};
  process.stderr.write(`[load]   ${t.requests} req, ${t.rps} rps, errors ${t.errorRate}%, 429 ${t.rate429}%, tti p95 ${r.tti?.p95} ms, rss ${r.server?.rssMaxMb} MB, lag p99 median ${r.server?.lagP99MedianMs} ms, server cpu mean/max ${r.server?.cpuMeanCore}/${r.server?.cpuMaxCore} core, loadgen lag p99 ${r.loadgenLagP99Ms} ms\n`);
}
world.close();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ label: LABEL, duration: DURATION, paired: PAIRED, at: new Date().toISOString(), node: process.version, results, fakeWorld: world.stats }, null, 1));

const row = (r, k) => { const x = r.routes?.[k]; return x ? `${x.p50}/${x.p95}/${x.p99}` : '-'; };
console.log(`\n${LABEL}  (p50/p95/p99 ms)`);
console.log('users | req | rps | err% | 429% | home ready p50/p95/p99 | auth | crew/me | daily/board | outbox poll early-empty | rss MB | lag p99 worst ms');
for (const r of results) console.log([r.level, r.totals?.requests, r.totals?.rps, r.totals?.errorRate, r.totals?.rate429, `${r.tti?.p50}/${r.tti?.p95}/${r.tti?.p99} (fail ${r.tti?.failed})`, row(r, 'auth'), row(r, 'crew/me'), row(r, 'daily/board'), `${r.routes?.['console outbox poll']?.earlyEmpty ?? 0}/${r.routes?.['console outbox poll']?.n ?? 0}`, r.server?.rssMaxMb, r.server?.lagP99WorstMs].join(' | '));
console.log(`raw: ${OUT}`);
// --assert-max-error X (CI): fail when a level had more than X % network errors / 5xx, or a user never got a home screen
if (args['assert-max-error'] !== undefined) {
  const max = Number(args['assert-max-error']);
  const bad = results.filter((x) => !x.totals || x.totals.errorRate > max || x.tti?.failed > 0 || x.healthz !== 200 || x.metricsEndpoint !== 200);
  if (bad.length) { console.error(`[load] assertion failed at ${bad.map((x) => x.level).join(', ')} users`); process.exitCode = 1; } else console.log('[load] assertions passed');
}
