#!/usr/bin/env node
// Ledger at scale (docs/LEDGER-SCALE.md): what months of busy agent traffic cost a Leeway install. Generates valid
// hash-chained ledgers of 10k / 100k / 1M realistic entries (gen.mjs) and measures, each in a fresh process on its own
// copy of the ledger:
//   probe            in process (probe.mjs): import, first decision (start-up verify), per-decision latency, append,
//                    verify_ledger, ledgerLive (watch / radar), background re-hash, memory
//   server_start     the real MCP server over stdio: spawn + initialize, first my_budget, first policy_check
//   cli_verify       `leeway-mcp ledger verify --json`
//   cli_watch        `leeway-mcp watch --json --no-follow --since all`
//   cli_upstream     `leeway-mcp upstream report --json`
//   cli_export       `leeway-mcp ledger export --format ndjson --out <file> --sign none`
// Offline: no network, no keys, no notification channel. Every process gets HOME / USERPROFILE / APPDATA / LOCALAPPDATA /
// TEMP / TMP inside the scratch folder (never the real ~/.leeway-mcp) and no LEEWAY_* variable from the caller.
//
//   node bench/ledger-scale/run.mjs [--sizes 10000,100000,1000000] [--server <other checkout>/server] [--scratch D:/leeway-tmp/ledger-scale/bench]
//                                   [--only probe,server_start,...] [--rotate-mb N] [--threads N] [--out results.json]
// --rotate-mb N: every run on a ledger that was rotated first (`ledger rotate`: the generated history sealed in segment 1,
//                the rotation entry in ledger.jsonl), with LEEWAY_LEDGER_ROTATE_MB=N set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { writeLedger } from './gen.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
// --server <dir>: another checkout's server folder (with node_modules), e.g. an older version for the before numbers
const SERVER_DIR = path.resolve(opt('--server', path.resolve(HERE, '..', '..')));
const INDEX = path.join(SERVER_DIR, 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'rss-preload.mjs')).href;
const sizes = opt('--sizes', '10000,100000,1000000').split(',').map(Number).filter((n) => n >= 0);
const scratch = path.resolve(opt('--scratch', path.join(os.tmpdir(), 'leeway-ledger-scale')));
const only = opt('--only', '') ? new Set(opt('--only').split(',')) : null;
const rotateMb = opt('--rotate-mb', '');
// --threads N: LEEWAY_LEDGER_VERIFY_THREADS for every run (unset: the server's default)
const threads = opt('--threads', '');
const outFile = opt('--out', path.join(scratch, 'results.json'));
const want = (k) => !only || only.has(k);
const TIMEOUT = Number(opt('--timeout-ms', 20 * 60_000));

function envFor(home, extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LEEWAY_|STUB_)/.test(k)));
  const tmp = path.join(home, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return {
    ...base, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: tmp, TMP: tmp, TMPDIR: tmp, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off',
    LEEWAY_DAILY_LIMIT_USD: '1000000', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000000', LEEWAY_MAX_MICRO_PER_HOUR: '1000000', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_DAILY_USD: '1000000',
    ...(threads !== '' ? { LEEWAY_LEDGER_VERIFY_THREADS: threads } : {}),
    ...extra,
  };
}

// a fresh state folder holding a copy of the generated ledger for `size`
function freshHome(size, label) {
  const master = path.join(scratch, 'gen', String(size));
  const log = path.join(master, 'ledger.jsonl');
  if (!fs.existsSync(path.join(master, 'done'))) {
    const t = performance.now();
    const r = writeLedger(log, { entries: size, seed: 42 });
    fs.writeFileSync(path.join(master, 'done'), JSON.stringify({ ...r, gen_ms: Math.round(performance.now() - t) }));
  }
  const home = path.join(scratch, 'run', `${size}-${label}`);
  fs.rmSync(home, { recursive: true, force: true });
  const d = path.join(home, '.leeway-mcp');
  fs.mkdirSync(d, { recursive: true });
  for (const f of ['ledger.jsonl', 'ledger.head.json']) fs.copyFileSync(path.join(master, f), path.join(d, f));
  if (rotateMb) {
    const r = spawnSync(process.execPath, [INDEX, 'ledger', 'rotate', '--json'], { env: envFor(home), cwd: SERVER_DIR, encoding: 'utf8', timeout: TIMEOUT });
    if (r.status !== 0) throw new Error(`ledger rotate failed: ${r.stderr}`);
    for (const f of fs.readdirSync(path.join(d, 'ledger.segments'))) { const t0 = new Date(Date.now() - 60_000); fs.utimesSync(path.join(d, 'ledger.segments', f), t0, t0); }
  }
  const t = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(d, 'ledger.jsonl'), t, t);
  return { home, d, meta: JSON.parse(fs.readFileSync(path.join(master, 'done'), 'utf8')) };
}

function runNode(args, env, { input } = {}) {
  const rssFile = path.join(env.TEMP, `rss-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
  const t = performance.now();
  const r = spawnSync(process.execPath, ['--import', PRELOAD, ...args], { env: { ...env, BENCH_RSS_OUT: rssFile }, cwd: SERVER_DIR, encoding: 'utf8', maxBuffer: 1 << 30, timeout: TIMEOUT, input });
  const ms = Math.round(performance.now() - t);
  let peak = null;
  try { peak = Number(fs.readFileSync(rssFile, 'utf8')); } catch { /* none */ }
  return { ms, peak_rss_mb: peak, status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
}
const tailOf = (s) => String(s).trim().split('\n').slice(-3).join(' | ').slice(0, 400);

async function serverStart(env) {
  const { Client } = await import(pathToFileURL(path.join(SERVER_DIR, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'index.js')).href);
  const { StdioClientTransport } = await import(pathToFileURL(path.join(SERVER_DIR, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'stdio.js')).href);
  const rssFile = path.join(env.TEMP, 'rss-server.txt');
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, INDEX], env: { ...env, BENCH_RSS_OUT: rssFile }, cwd: SERVER_DIR, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'ledger-scale-bench', version: '1' });
  const out = {};
  try {
    let t = performance.now();
    await client.connect(transport, { timeout: TIMEOUT });
    out.connect_ms = Math.round(performance.now() - t);
    t = performance.now();
    const b = await client.callTool({ name: 'my_budget', arguments: {} }, undefined, { timeout: TIMEOUT });
    out.first_my_budget_ms = Math.round(performance.now() - t);
    out.my_budget_error = b.isError ? String(b.content?.[0]?.text).slice(0, 200) : undefined;
    t = performance.now();
    const p = await client.callTool({ name: 'policy_check', arguments: { value_usd: 1, merchant: 'api1.merchant.example' } }, undefined, { timeout: TIMEOUT });
    out.first_policy_check_ms = Math.round(performance.now() - t);
    out.policy_check = p.isError ? `error: ${String(p.content?.[0]?.text).slice(0, 200)}` : JSON.parse(p.content[0].text).decision;
    t = performance.now();
    await client.callTool({ name: 'policy_check', arguments: { value_usd: 2, merchant: 'api3.merchant.example' } }, undefined, { timeout: TIMEOUT });
    out.second_policy_check_ms = Math.round(performance.now() - t);
    t = performance.now();
    const v = await client.callTool({ name: 'verify_ledger', arguments: {} }, undefined, { timeout: TIMEOUT });
    out.verify_ledger_tool_ms = Math.round(performance.now() - t);
    out.verify_ledger_ok = v.isError ? `error: ${String(v.content?.[0]?.text).slice(0, 200)}` : JSON.parse(v.content[0].text).ok;
  } catch (e) { out.error = `${e.message} ${tailOf(err)}`; } finally { await client.close().catch(() => {}); }
  await new Promise((r) => setTimeout(r, 500));
  try { out.peak_rss_mb = Number(fs.readFileSync(rssFile, 'utf8')); } catch { /* none */ }
  return out;
}

const results = { at: new Date().toISOString(), server: SERVER_DIR, node: process.version, cpu: os.cpus()[0]?.model?.trim(), logical_cpus: os.cpus().length, ram_gb: Number((os.totalmem() / 2 ** 30).toFixed(1)), os: `${os.type()} ${os.release()}`, rotate_mb: rotateMb || null, sizes: {} };
const save = () => { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, JSON.stringify(results, null, 2)); };
for (const size of sizes) {
  const R = (results.sizes[size] = {});
  const log = (k, v) => { R[k] = v; save(); process.stderr.write(`[${size}] ${k}: ${JSON.stringify(v).slice(0, 600)}\n`); };
  if (want('probe')) {
    const { home, meta } = freshHome(size, 'probe');
    R.ledger_mb = Number((meta.bytes / 2 ** 20).toFixed(1)); R.gen_ms = meta.gen_ms;
    const r = runNode(['--expose-gc', path.join(HERE, 'probe.mjs'), JSON.stringify({ size })], { ...envFor(home, rotateMb ? { LEEWAY_LEDGER_ROTATE_MB: rotateMb } : {}), BENCH_SERVER_DIR: SERVER_DIR });
    const line = r.stdout.split('\n').find((l) => l.startsWith('BENCH_RESULT '));
    log('probe', line ? { wall_ms: r.ms, ...JSON.parse(line.slice(13)) } : { wall_ms: r.ms, failed: true, status: r.status, signal: r.signal, error: r.error, stderr: tailOf(r.stderr) });
  }
  if (want('server_start')) { const { home } = freshHome(size, 'server'); log('server_start', await serverStart(envFor(home, rotateMb ? { LEEWAY_LEDGER_ROTATE_MB: rotateMb } : {}))); }
  const cli = (k, args) => {
    if (!want(k)) return;
    const { home } = freshHome(size, k);
    const env = envFor(home, rotateMb ? { LEEWAY_LEDGER_ROTATE_MB: rotateMb } : {});
    const r = runNode([INDEX, ...args(home)], env);
    log(k, { ms: r.ms, peak_rss_mb: r.peak_rss_mb, status: r.status, signal: r.signal, ...(r.status !== 0 && { stderr: tailOf(r.stderr), stdout: tailOf(r.stdout) }), stdout_kb: Math.round(r.stdout.length / 1024) });
  };
  cli('cli_verify', () => ['ledger', 'verify', '--json']);
  cli('cli_watch', () => ['watch', '--json', '--no-follow', '--since', 'all']);
  cli('cli_upstream', () => ['upstream', 'report', '--json']);
  cli('cli_export', (home) => ['ledger', 'export', '--format', 'ndjson', '--out', path.join(home, 'export.ndjson'), '--sign', 'none']);
  for (const d of fs.readdirSync(path.join(scratch, 'run'))) if (d.startsWith(`${size}-`)) fs.rmSync(path.join(scratch, 'run', d), { recursive: true, force: true });
}
save();
process.stderr.write(`results: ${outFile}\n`);
