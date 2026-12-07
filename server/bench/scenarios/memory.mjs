// Scenario (g): memory of the policy engine in process (run with --expose-gc; a GC runs before each reading).
//   baseline       node itself, before Leeway is imported
//   idle           src/policy.js and src/execute.js imported, ledger of `size` entries loaded (first evaluate done)
//   after_evals    after `evals` evaluate() calls (default 10,000)
// The MCP server's own process RSS (idle and after the end-to-end calls) is reported by the e2e scenario.
import { argsOf, emit, mb, rng, writeLedger } from '../lib.mjs';

const a = argsOf();
const size = a.size ?? 10000, evals = a.evals ?? 10000;
const gc = () => { if (global.gc) { global.gc(); global.gc(); } };
const read = () => { gc(); const m = process.memoryUsage(); return { rss_mb: mb(m.rss), heap_used_mb: mb(m.heapUsed) }; };
const baseline = read();
writeLedger(process.env.LEEWAY_LEDGER, { entries: size, seed: a.seed ?? 42 });
const { evaluate } = await import('../../src/policy.js');
await import('../../src/execute.js');
const rand = rng(7);
const req = () => ({ valueUsd: Number((0.1 + rand() * 20).toFixed(2)), merchant: `api${Math.floor(rand() * 25) * 2 + 1}.merchant.example` });
evaluate(req());
const idle = read();
for (let i = 0; i < evals; i++) evaluate(req());
const after = read();
emit({ scenario: 'memory', size, evals, gc_exposed: Boolean(global.gc), baseline, idle, after_evals: after, growth_rss_mb: Number((after.rss_mb - idle.rss_mb).toFixed(1)) });
