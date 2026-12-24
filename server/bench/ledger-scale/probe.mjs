// In-process probe for bench/ledger-scale/run.mjs: one fresh process per ledger, the state folder already holds the
// generated ledger (run.mjs sets HOME and every LEEWAY_* path). Prints one BENCH_RESULT line.
//   import_ms       import of src/policy.js
//   first_decision  the first evaluate(): reads, parses and chain-checks the whole ledger (a server's start-up cost)
//   decision        evaluate() afterwards, the file untouched (the per-decision cost on a busy ledger)
//   append          record() of one spend, back to back
//   after_write     evaluate() right after a write
//   verify          verifyLedgerFull() (verify_ledger, `leeway-mcp ledger verify`)
//   live            ledgerLive().entries (what `watch --since all` and the radar's first pass read)
//   reverify_bg     reverifyLedger() (background re-hash)
//   memory          heap and RSS after the first decision (GC'd), and the process's peak RSS
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const RESULT_TAG = 'BENCH_RESULT ';
const a = JSON.parse(process.argv[2] || '{}');
const gc = () => { if (global.gc) { global.gc(); global.gc(); } };
const mb = (b) => Number((b / 2 ** 20).toFixed(1));
const mem = () => { gc(); const m = process.memoryUsage(); return { rss_mb: mb(m.rss), heap_mb: mb(m.heapUsed), external_mb: mb(m.external + m.arrayBuffers) }; };
const r3 = (n) => Number(n.toFixed(3));
// wall time and this thread's CPU time (user + system): CPU time moves less when other programs load the machine
const once = async (fn) => { const c = process.cpuUsage(), t = performance.now(); const v = await fn(); const d = process.cpuUsage(c); return { ms: r3(performance.now() - t), cpu_ms: r3((d.user + d.system) / 1000), v }; };
const stats = (xs) => { const s = [...xs].sort((x, y) => x - y); const q = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]; return { n: s.length, median_ms: r3(q(50)), p95_ms: r3(q(95)), max_ms: r3(s.at(-1)) }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { size: a.size, metrics: {}, errors: {} };
const step = async (name, fn) => { try { return await fn(); } catch (e) { out.errors[name] = String(e?.message ?? e).slice(0, 300); return null; } };

out.memory_before = mem();
const imp = await once(() => import(process.env.BENCH_SERVER_DIR ? pathToFileURL(path.join(process.env.BENCH_SERVER_DIR, 'src', 'policy.js')).href : '../../src/policy.js'));
out.metrics.import_ms = imp.ms;
const P = imp.v;
let k = 0;
const req = () => ({ valueUsd: 0.5 + (k++ % 7), merchant: `api${(k % 100) * 2 + 1}.merchant.example` });
const first = await step('first_decision', () => once(() => P.evaluate(req())));
if (first) { out.metrics.first_decision_ms = first.ms; out.metrics.first_decision_cpu_ms = first.cpu_ms; out.first_decision = first.v?.decision; }
out.memory_after_start = mem();
await step('decision', async () => {
  const xs = [];
  for (let i = 0; i < (a.iters ?? 300); i++) { const t = performance.now(); P.evaluate(req()); xs.push(performance.now() - t); }
  out.metrics.decision = stats(xs);
});
await step('append', async () => {
  const xs = [];
  for (let i = 0; i < (a.appends ?? 40); i++) { const t = performance.now(); P.record({ valueUsd: 0.25, counterparty: `api${(i % 100) * 2 + 1}.merchant.example`, memo: `bench ${i}` }); xs.push(performance.now() - t); }
  out.metrics.append = stats(xs);
});
await step('after_write', async () => {
  const xs = [];
  for (let i = 0; i < 20; i++) { P.record({ valueUsd: 0.25, counterparty: 'api1.merchant.example', memo: `bench w${i}` }); const t = performance.now(); P.evaluate(req()); xs.push(performance.now() - t); }
  out.metrics.after_write = stats(xs);
});
await step('verify', async () => { const r = await once(() => P.verifyLedgerFull()); if (!r.v.ok) throw new Error(`verify failed: ${r.v.error}`); out.metrics.verify_ms = r.ms; out.metrics.verify_cpu_ms = r.cpu_ms; out.verified_entries = r.v.entries; });
out.memory_after_verify = mem();
await step('live', async () => { const r = await once(() => { const L = P.ledgerLive(); if (!L.ok) throw new Error(L.error); return L.entries.length; }); out.metrics.live_ms = r.ms; out.metrics.live_cpu_ms = r.cpu_ms; out.live_entries = r.v; });
out.memory_after_live = mem();
await sleep(2100); // settle (SETTLE_MS) so the background re-hash is the idle one
await step('reverify_bg', async () => { const r = await once(() => P.reverifyLedger()); if (r.v.ok === false) throw new Error('re-hash mismatch'); out.metrics.reverify_bg_ms = r.ms; });
if (P.ledgerScaleInfo) out.scale = P.ledgerScaleInfo();
out.peak_rss_mb = mb(process.resourceUsage().maxRSS * 1024);
process.stdout.write(`${RESULT_TAG}${JSON.stringify(out)}\n`);
process.exit(0);
