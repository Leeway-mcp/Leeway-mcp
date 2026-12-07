// Scenarios (a) and (b): policy evaluation, ledger append and full ledger verification at one ledger size, in process
// (src/policy.js imported directly: no MCP transport, no network). The runner gives this process its own state folder.
//   cold          first evaluate() in a fresh process: reads, parses and chain-checks the whole ledger once
//   warm          evaluate() with the ledger cache built and the ledger file untouched for more than 2 s
//   after_write   evaluate() right after a ledger write (within policy.js SETTLE_MS = 2 s of it: the 64 KiB tail compare)
//   append        record() of one spend, back to back (each one lands within 2 s of the previous write)
//   append_idle   record() of one spend after 2 s without a write (full mode only: it waits between samples)
//   verify        verifyLedgerFull(): the MCP tool verify_ledger, every line re-hashed
//   radar_pass    the spend radar pass a server runs after every append (radar.js detectLive: the incremental index fed
//                 from the policy cache), timed right after one record()
//   radar_full    detect() over a full verified snapshot (ledgerSnapshot: every line re-read and re-hashed): what the
//                 radar read tools (spend_report, radar_alerts, the CLI, the dashboard) cost, and every pass did before
//   reverify_bg   the background re-hash of the whole ledger (policy.js reverifyLedger: async 1 MiB reads), off the
//                 request path; due once the file settles after writes, at most every 10 s, and every 10 minutes
import fs from 'node:fs';
import { argsOf, emit, mb, measure, once, rng, stats, writeLedger } from '../lib.mjs';

const a = argsOf();
const size = a.size ?? 0, seed = a.seed ?? 42;
const log = writeLedger(process.env.LEEWAY_LEDGER, { entries: size, seed, todayShare: a.todayShare ?? 0.002 });

const imp = await once(() => import('../../src/policy.js'));
const { evaluate, record, verifyLedgerFull, reverifyLedger } = imp.value;
const rand = rng(seed + 1);
const parties = Array.from({ length: 50 }, (_, i) => (i % 2 ? `api${i}.merchant.example` : `0x${(i + 1).toString(16).padStart(40, '0')}`));
const req = () => ({ valueUsd: Number((0.1 + rand() * 20).toFixed(2)), merchant: parties[Math.floor(rand() * parties.length)] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const step = (s) => { if (a.verbose) process.stderr.write(`[policy ${size}] ${s} at ${((Date.now() - T0) / 1000).toFixed(1)} s\n`); };

const cold = await once(() => evaluate(req()));
if (!['allow', 'needs_approval', 'deny'].includes(cold.value?.decision)) throw new Error(`evaluate returned no decision: ${JSON.stringify(cold.value)}`);
const v0 = verifyLedgerFull();
if (!v0.ok || v0.entries !== size) throw new Error(`generated ledger does not verify: ${JSON.stringify(v0)}`);

const out = { scenario: 'policy', size, todayShare: a.todayShare ?? 0.002, import_ms: imp.ms, metrics: {} };
out.metrics.cold = { n: 1, median_ms: cold.ms, p95_ms: cold.ms, p99_ms: cold.ms, ops_s: Number((1000 / cold.ms).toFixed(1)) };
step('cold done');
out.metrics.warm = stats(await measure(() => evaluate(req()), { warmup: a.warmup ?? 50, iters: a.iters ?? 2000 }));
if (!a.onlyEval) {
  step('warm done');
  out.metrics.verify = stats(await measure(() => { const v = verifyLedgerFull(); if (!v.ok) throw new Error('verify failed'); }, { warmup: 1, iters: a.verifyIters ?? 20 }));
  // the spend radar: a server or firewall process (radar on by default) runs a pass after every ledger append, coalesced,
  // on its event loop. radar_pass is that pass (incremental, fed from the policy cache), right after an append;
  // radar_full is the full pass over a re-read, re-hashed snapshot (the radar read tools; every pass before this change)
  const { detect, detectLive } = await import('../../src/radar.js');
  let k = 0;
  const spend = () => record({ valueUsd: 0.5, counterparty: parties[k++ % parties.length], memo: `bench ${k}` });
  out.metrics.radar_full = stats(await measure(() => detect({}), { warmup: 1, iters: a.radarIters ?? a.verifyIters ?? 20 }));
  detectLive(); // builds the radar index once, as a server's first pass does
  out.metrics.radar_pass = stats(await measure(() => detectLive(), { warmup: 2, iters: a.afterWriteIters ?? 50, setup: () => spend() }));
  out.metrics.reverify_bg = stats(await measure(async () => { const r = await reverifyLedger(); if (r.ok === false) throw new Error('re-hash mismatch'); }, { warmup: 1, iters: a.verifyIters ?? 20 }));
  step('radar done');
  step('verify done');
  out.metrics.after_write = stats(await measure(() => evaluate(req()), { iters: a.afterWriteIters ?? 50, setup: () => spend() }));
  // bytes read from the ledger by one evaluate() right after a write: a count, not a timing, so it does not depend on
  // the machine or its load (fs.readSync wrapped for 5 untimed calls)
  {
    const orig = fs.readSync;
    let bytes = 0, evalBytes = 0;
    fs.readSync = function (...x) { const n = orig.apply(this, x); bytes += n; return n; };
    try { for (let i = 0; i < 5; i++) { spend(); const b0 = bytes; evaluate(req()); evalBytes += bytes - b0; } } finally { fs.readSync = orig; }
    out.after_write_mb_read = mb(evalBytes / 5);
  }
  step('after_write done');
  out.metrics.append = stats(await measure(spend, { warmup: 2, iters: a.appendIters ?? 50 }));
  step('append done');
  if (a.idleAppendIters) out.metrics.append_idle = stats(await measure(spend, { iters: a.idleAppendIters, setup: () => sleep(2100) }));
  const v1 = verifyLedgerFull();
  if (!v1.ok) throw new Error(`ledger does not verify after the appends: ${JSON.stringify(v1)}`);
  out.final_entries = v1.entries;
}
out.ledger_file_mb = mb(fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0);
emit(out);
