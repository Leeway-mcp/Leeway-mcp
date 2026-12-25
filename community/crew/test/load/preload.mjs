// Load-test preload for the crew service (node --import ./test/load/preload.mjs server.mjs). Test harness only: never
// loaded in production. Two jobs:
//   1. no real network: every fetch() is answered locally. api.telegram.org goes to the fake Bot API (LOAD_TG_URL),
//      a JSON-RPC POST to any other host goes to the fake chain node (LOAD_RPC_URL), anything else gets a local 503.
//      A request to 127.0.0.1 / localhost passes through unchanged.
//   2. what the service itself cannot report before this branch: event-loop delay and memory, sampled every second and
//      written to LOAD_STATS_FILE (JSON lines), so the "before" numbers come from the same probe as the "after" ones.
import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const TG = process.env.LOAD_TG_URL || '';
const RPC = process.env.LOAD_RPC_URL || '';
const realFetch = globalThis.fetch;
const local = (u) => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);

globalThis.fetch = async function loadFetch(input, init = {}) {
  const u = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (local(u)) return realFetch(input, init);
  if (u.hostname === 'api.telegram.org' && TG) return realFetch(`${TG}${u.pathname}${u.search}`, init);
  const body = typeof init.body === 'string' ? init.body : '';
  if (RPC && String(init.method || 'GET').toUpperCase() === 'POST' && body.includes('"jsonrpc"')) return realFetch(`${RPC}/?host=${encodeURIComponent(u.hostname)}`, init);
  return new Response(JSON.stringify({ error: 'blocked by the load-test preload' }), { status: 503, headers: { 'content-type': 'application/json' } });
};

const file = process.env.LOAD_STATS_FILE;
if (file) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let cpu = process.cpuUsage(); let at = Date.now();
  const t = setInterval(() => {
    const m = process.memoryUsage();
    const c = process.cpuUsage(cpu); cpu = process.cpuUsage(); const dt = Date.now() - at; at = Date.now();
    // cpu: share of ONE core used in the last second (user + system); the production container has cpus: 0.5
    const line = { at: Date.now(), rss: m.rss, heap: m.heapUsed, ext: m.external, p50: h.percentile(50) / 1e6, p99: h.percentile(99) / 1e6, max: h.max / 1e6, mean: h.mean / 1e6, cpu: (c.user + c.system) / 1000 / dt };
    h.reset();
    try { fs.appendFileSync(file, `${JSON.stringify(line)}\n`); } catch { /* best effort */ }
  }, 1000);
  t.unref();
}
