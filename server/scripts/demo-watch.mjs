#!/usr/bin/env node
// The second pane of the filmed demo: `leeway-mcp watch` on the folder `demo-one-budget.mjs --dir` writes, with the
// demo's own limits and settings (demo-env.mjs), so every decision of the demo shows up live (docs/WATCH.md).
//
//   node scripts/demo-watch.mjs [--dir <path>] [--json] [--no-color]      # pane 1
//   node scripts/demo-one-budget.mjs --dir [<path>]                          # pane 2
//
// Without --dir both use the same folder under the OS temp directory. Start this one first: it waits for the first
// decision. Each new run of the demo clears the folder; this script sees its new run id and restarts the view on the
// fresh ledger (Leeway itself reports a ledger that went backwards, which is right for a real ledger, not for a retake).
// Read-only like `leeway-mcp watch`: it creates the folder if needed and reads; it never writes the ledger.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { demoEnv, LIVE_DIR, RUN_FILE } from './demo-env.mjs';

const argv = process.argv.slice(2);
const di = argv.indexOf('--dir');
if (di >= 0 && (argv[di + 1] == null || argv[di + 1].startsWith('--'))) { console.error('usage: node scripts/demo-watch.mjs [--dir <path>] [--json] [--no-color]'); process.exit(2); }
const unknown = argv.find((a, i) => !['--dir', '--json', '--no-color'].includes(a) && !(di >= 0 && i === di + 1));
if (unknown) { console.error(`demo-watch: unknown option ${unknown}\nusage: node scripts/demo-watch.mjs [--dir <path>] [--json] [--no-color]`); process.exit(2); }
const dir = di >= 0 ? path.resolve(argv[di + 1]) : LIVE_DIR;
fs.mkdirSync(dir, { recursive: true });

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = path.join(SERVER_DIR, 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(SERVER_DIR, 'test', 'fixtures', 'chain-stub.mjs')).href; // as the demo: no network
const pass = argv.filter((a) => a === '--json' || a === '--no-color');
const runId = () => { try { return fs.readFileSync(path.join(dir, RUN_FILE), 'utf8'); } catch { return ''; } };

let child = null, run = runId(), quitting = false;
function start() {
  if (process.stdout.isTTY && !argv.includes('--json')) process.stdout.write('\x1b[2J\x1b[H');
  child = spawn(process.execPath, ['--import', PRELOAD, INDEX, 'watch', '--since', 'all', ...pass], { cwd: SERVER_DIR, env: demoEnv(dir), stdio: 'inherit' });
  child.on('exit', (code) => { if (quitting) process.exit(0); if (code && code !== 0 && !restarting) process.exit(code); });
}
let restarting = false;
setInterval(() => {
  const r = runId();
  if (r === run) return;
  run = r; restarting = true;
  const old = child;
  // the demo clears the folder a moment after it writes the new run id: start on the fresh (absent) ledger, not the old one
  old.once('exit', () => {
    const t = Date.now();
    const wait = setInterval(() => { if (!fs.existsSync(path.join(dir, 'ledger.jsonl')) || Date.now() - t > 5000) { clearInterval(wait); restarting = false; start(); } }, 50);
  });
  old.kill();
}, 150);
const quit = () => { quitting = true; if (child && child.exitCode == null) child.kill(); else process.exit(0); };
process.on('SIGINT', quit); process.on('SIGTERM', quit);
start();
