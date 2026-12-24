// --import preload for bench/ledger-scale/run.mjs: writes the process's peak RSS (MB) to BENCH_RSS_OUT when it exits.
import fs from 'node:fs';

const out = process.env.BENCH_RSS_OUT;
if (out) process.on('exit', () => { try { fs.writeFileSync(out, String(Number((process.resourceUsage().maxRSS / 1024).toFixed(1)))); } catch { /* best effort */ } });
