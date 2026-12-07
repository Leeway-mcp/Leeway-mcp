// Scenario (c): the idempotency store (src/idempotency.js) at a given number of stored keys, in process.
//   record   withIdempotency() with a NEW key around a no-op call: lock, record "running" (fsync), run, record the outcome (fsync)
//   replay   withIdempotency() with a key already done: lock, read the record, return the recorded outcome
//   lookup   idempotencyLookup(): what the firewall's leeway_idempotency method reads
//   expiry_pass_ms (reported apart) one expiry pass, the budget clock covering the folder listing
// The store is pre-filled with `size` finished records written straight to the folder (the format the module writes,
// spread over scopes of at most 1,000 keys, its per-scope quota). The store's cap is MAX_RECORDS = 5,000 unexpired
// records: a 10,000-key folder is an overfull store, measured to show the cost of a large folder; a fresh scope still
// gets its RESERVED_PER_SCOPE = 50 keys there, so new keys below rotate scopes every 40 keys.
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { argsOf, emit, measure, stats } from '../lib.mjs';

const a = argsOf();
const size = a.size ?? 0;
const I = await import('../../src/idempotency.js');
const { hashParams } = await import('../../src/approvals.js');

fs.mkdirSync(I.idempotencyDir, { recursive: true });
const t0 = Date.now();
const iso = new Date(t0).toISOString();
const paramsOf = (i) => ({ chain: 'base-sepolia', to: '0x1234567890123456789012345678901234567890', value: String(i), data: '0x' });
for (let i = 0; i < size; i++) {
  const scope = I.toolScope(`prefill-${Math.floor(i / 1000)}`), key = `pre-${i}`;
  const rec = { v: 1, key, scope, tool: 'send_transaction', hash: hashParams({ tool: 'send_transaction', params: paramsOf(i) }), state: 'done', startedAt: iso, attemptAt: iso, pid: process.pid, finishedAt: iso, op: 0, outcome: { status: 'failed', reason: 'stub', result_sha256: '0'.repeat(64) } };
  fs.writeFileSync(I.recordFileForTest(scope, key), JSON.stringify(rec), { mode: 0o600 });
}

let n = 0;
const fresh = () => { const i = n++; return { key: `k-${i}`, scope: I.toolScope(`bench-${Math.floor(i / 40)}`), params: paramsOf(i) }; };
const run = async ({ key, scope, params }) => {
  const r = await I.withIdempotency({ key, scope, tool: 'send_transaction', params }, async () => ({ status: 'failed', reason: 'stub refused the broadcast' }));
  if (r?.status === 'blocked') throw new Error(`idempotency refused a key: ${r.reason}`);
  return r;
};
const done = [];
const out = { scenario: 'idempotency', size, metrics: {} };
// the first new key runs the store's first expiry pass (readdir + a stat per record, capped at 150 ms; then at most
// once a minute): reported apart, not in the samples
{ const x = fresh(); const t = performance.now(); await run(x); out.first_record_ms = Number((performance.now() - t).toFixed(3)); done.push(x); }
out.metrics.record = stats(await measure(async (x) => { await run(x); done.push(x); }, { warmup: 3, iters: a.iters ?? 200, setup: fresh }));
let j = 0;
out.metrics.replay = stats(await measure(async (x) => { const r = await run(x); if (r.idempotency?.state !== 'replayed') throw new Error('not a replay'); }, { warmup: 3, iters: a.iters ?? 200, setup: () => done[j++ % done.length] }));
let m = 0;
out.metrics.lookup = stats(await measure((x) => { if (!I.idempotencyLookup(x.scope, x.key)) throw new Error('lookup missed'); }, { warmup: 3, iters: a.iters ?? 200, setup: () => done[m++ % done.length] }));
// one expiry pass alone (folder listing, then a stat per record until the 150 ms budget is spent): the budget holds
out.expiry_pass_ms = I.scanForTest(Date.now()).ms;
out.files_in_store = fs.readdirSync(I.idempotencyDir).length;
emit(out);
