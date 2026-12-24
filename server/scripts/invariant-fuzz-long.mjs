#!/usr/bin/env node
// Long mode of the invariant fuzzer (test/invariant-fuzz.js): several fuzzer processes in parallel, each on its own range
// of seeds, for a fixed wall-clock time; failures are shrunk to a minimal operation list and written as JSON (replay with
// `node test/invariant-fuzz.js --replay <file>`). Not part of npm test.
//   node scripts/invariant-fuzz-long.mjs [--minutes 60] [--parallel 4] [--ops 80] [--base 100000] [--out <dir>] [--no-shrink]
// Each fuzzer run lives in a scratch folder under LEEWAY_FUZZ_DIR (default: the system temp folder) with its own HOME,
// APPDATA, LOCALAPPDATA and TEMP; set those for this process too when running it by hand.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
if (argv.includes('--help') || argv.includes('-h')) { console.log('usage: node scripts/invariant-fuzz-long.mjs [--minutes 60] [--parallel 4] [--ops 80] [--base 100000] [--out <dir>] [--no-shrink]'); process.exit(0); }
const known = new Set(['--minutes', '--parallel', '--ops', '--base', '--out', '--no-shrink']);
const unknown = argv.filter((a, i) => a.startsWith('--') && !known.has(a) && !['--minutes', '--parallel', '--ops', '--base', '--out'].includes(argv[i - 1]));
if (unknown.length) { console.error(`unknown option ${unknown.join(' ')} (try --help)`); process.exit(2); }
const minutes = Number(arg('--minutes', 60));
const parallel = Math.max(1, Number(arg('--parallel', 4)));
const nOps = Number(arg('--ops', 80));
const base = Number(arg('--base', 100_000));
const outDir = arg('--out', path.join(process.env.LEEWAY_FUZZ_DIR || path.join(os.tmpdir(), 'leeway-fuzz'), `long-${Date.now().toString(36)}`));
const shrink = !argv.includes('--no-shrink');
fs.mkdirSync(outDir, { recursive: true });

const started = Date.now();
const lanes = Array.from({ length: parallel }, (_, i) => new Promise((ok) => {
  const out = path.join(outDir, `lane${i}.json`);
  const args = ['test/invariant-fuzz.js', '--base', String(base + i * 1_000_000), '--seeds', '1000000', '--ops', String(nOps), '--budget', String(minutes * 60_000), '--out', out, ...(shrink ? ['--shrink'] : [])];
  const child = spawn(process.execPath, args, { cwd: serverDir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(path.join(outDir, `lane${i}.log`));
  child.stdout.pipe(log); child.stderr.pipe(log);
  child.on('exit', (code) => { let r = null; try { r = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* none */ } ok({ lane: i, code, r }); });
}));
const res = await Promise.all(lanes);
const sum = (k) => res.reduce((a, x) => a + (x.r?.[k] ?? 0), 0);
const found = res.flatMap((x) => x.r?.found ?? []);
for (const [i, f] of found.entries()) fs.writeFileSync(path.join(outDir, `failure-${i + 1}-${f.inv}-seed${f.seed}.json`), JSON.stringify({ cfg: f.cfg, ops: f.minimal ?? f.ops, inv: f.inv, detail: f.detail }, null, 2));
const summary = { minutes: Math.round((Date.now() - started) / 600) / 100, parallel, ops: nOps, runs: sum('runs'), steps: sum('steps'), spends: sum('spends'), paid: sum('paid'), crashes: sum('crashes'), seen: Object.fromEntries(['breakerStops', 'selfStops', 'probationResumes', 'keystoreRuns'].map((k) => [k, res.reduce((t, x) => t + (x.r?.seen?.[k] ?? 0), 0)])), failures: found.map((f) => ({ seed: f.seed, inv: f.inv, step: f.step, detail: f.detail, minimalOps: (f.minimal ?? f.ops).length })) };
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.log(`results in ${outDir}`);
process.exit(found.length ? 1 : 0);
