// Shared helpers for the Leeway benchmark suite (bench/run.mjs and bench/scenarios/*.mjs). No dependencies beyond
// node: and the repo's own modules. Everything is offline: no scenario opens a connection to anything but loopback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

/** Deterministic PRNG (mulberry32): the same seed gives the same ledgers and request parameters on every machine. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Nearest-rank percentile of an ascending array. */
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
const r4 = (n) => Number(n.toFixed(4));

/** Summary of latency samples (milliseconds). ops_s = samples / total measured time (serial, one at a time). */
export function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return { n: s.length, median_ms: r4(pct(s, 50)), p95_ms: r4(pct(s, 95)), p99_ms: r4(pct(s, 99)), mean_ms: r4(sum / s.length), min_ms: r4(s[0]), max_ms: r4(s.at(-1)), ops_s: Number((s.length / (sum / 1000)).toFixed(1)) };
}

/**
 * Time `fn` `iters` times after `warmup` untimed calls. `setup` (optional) runs before each call, untimed, and its
 * value is passed to `fn`. Async functions are awaited. Returns the samples in milliseconds.
 */
export async function measure(fn, { warmup = 0, iters = 100, setup = null } = {}) {
  for (let i = 0; i < warmup; i++) await fn(setup ? await setup(i) : undefined);
  const out = new Array(iters);
  for (let i = 0; i < iters; i++) {
    const arg = setup ? await setup(i) : undefined;
    const t0 = performance.now();
    await fn(arg);
    out[i] = performance.now() - t0;
  }
  return out;
}

/** One timed call (cold paths). */
export async function once(fn) { const t0 = performance.now(); const v = await fn(); return { ms: r4(performance.now() - t0), value: v }; }

/** Machine and runtime facts printed with every result. */
export function machineInfo() {
  const cpus = os.cpus();
  return {
    cpu: cpus[0]?.model?.trim() ?? 'unknown', logical_cpus: cpus.length,
    ram_gb: Number((os.totalmem() / 2 ** 30).toFixed(1)), free_ram_gb_at_start: Number((os.freemem() / 2 ** 30).toFixed(1)),
    os: `${os.type()} ${os.release()} (${os.platform()}/${os.arch()})`, node: process.version,
  };
}

/** Share of CPU time spent busy across all cores over `ms` (background load: what else the machine was doing). */
export async function cpuBusy(ms = 1000) {
  const snap = () => os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, total: 0 });
  const a = snap();
  await new Promise((r) => setTimeout(r, ms));
  const b = snap();
  const total = b.total - a.total;
  return total > 0 ? Math.round(100 * (1 - (b.idle - a.idle) / total)) : null;
}

/** A scenario prints exactly one result line; the runner reads it from stdout. */
export const RESULT_TAG = 'BENCH_RESULT ';
export function emit(result) { process.stdout.write(`${RESULT_TAG}${JSON.stringify(result)}\n`); }

/** Scenario arguments: one JSON object in argv[2]. */
export const argsOf = () => { try { return JSON.parse(process.argv[2] || '{}'); } catch { return {}; } };

/**
 * The environment a scenario process runs with: the parent's environment WITHOUT any LEEWAY_* or STUB_* variable
 * (a developer's own limits never change the numbers), HOME / USERPROFILE / APPDATA / LOCALAPPDATA and every state
 * file inside `dir` (never the real ~/.leeway-mcp), no config file, no notification channel, and limits loose
 * enough that velocity and daily budgets do not change the code path half way through a run.
 */
export function benchEnv(dir, extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LEEWAY_|STUB_)/.test(k)));
  const f = (n) => path.join(dir, n);
  return {
    ...base, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: f('ledger.json'), LEEWAY_APPROVALS: f('approvals.json'), LEEWAY_GRANTS: f('grants.json'), LEEWAY_SESSIONS: f('sessions.json'),
    LEEWAY_INTENTS: f('intents.json'), LEEWAY_OWNER_KEY_FILE: f('owner-key.json'), LEEWAY_VERIFIED_DIR: f('verified'),
    LEEWAY_DAILY_LIMIT_USD: '1000000', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000000', LEEWAY_MAX_MICRO_PER_HOUR: '1000000', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '',
    LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
    ...extra,
  };
}

// The ledger's own hash rule (policy.js): canonical JSON (keys sorted, no whitespace) of every field but `hash`.
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');
const DAY_MS = 86_400_000;

/**
 * Writes a valid hash-chained ledger of `entries` lines (the format policy.js appends) next to LEEWAY_LEDGER, and its
 * head marker. Spends are spread over `days` UTC days ending yesterday, except `todayShare` of them, which land in the
 * hour before `now` (todayShare 1: the worst case, every entry in today's bucket). About one line in ten is a
 * policy_denied event (not a spend), as in a real ledger. The file's mtime is set a minute back: an old ledger, not one
 * written a moment ago (see BENCHMARKS.md, "right after a write"). Deterministic for a seed. Returns the log path.
 */
export function writeLedger(ledgerJson, { entries, seed = 1, days = 365, todayShare = 0.002, now = Date.now(), envDigest = '0'.repeat(64) } = {}) {
  const logFile = path.join(path.dirname(ledgerJson), path.basename(ledgerJson, path.extname(ledgerJson)) + '.jsonl');
  const headFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.head.json');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const rand = rng(seed);
  const parties = Array.from({ length: 50 }, (_, i) => (i % 2 ? `api${i}.merchant.example` : `0x${(i + 1).toString(16).padStart(40, '0')}`));
  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const times = [];
  for (let i = 0; i < entries; i++) {
    times.push(rand() < todayShare ? Math.max(todayStart, now - 3_600_000) + Math.floor(rand() * Math.min(3_600_000, now - todayStart)) : todayStart - 1 - Math.floor(rand() * days * DAY_MS));
  }
  times.sort((a, b) => a - b);
  const fd = fs.openSync(logFile, 'w');
  let prev = '0'.repeat(64), chunk = [];
  let last = null;
  for (let i = 0; i < entries; i++) {
    const at = new Date(times[i]).toISOString();
    const body = rand() < 0.1
      ? { kind: 'policy_denied', at, usd: Number((rand() * 900).toFixed(2)), counterparty: parties[Math.floor(rand() * parties.length)], reasons: ['exceeds hard cap of $500'] }
      : { at, day: at.slice(0, 10), valueUsd: Number((0.01 + rand() * 20).toFixed(2)), counterparty: parties[Math.floor(rand() * parties.length)], memo: `tx 0x${createHash('sha256').update(String(i)).digest('hex')} on base-sepolia`, approvedBy: 'policy', envDigest, tool: 'tx', chain: 'base-sepolia', asset: 'ETH' };
    const entry = { seq: i + 1, ...body, prev };
    entry.hash = hashOf(entry);
    prev = entry.hash; last = entry;
    chunk.push(JSON.stringify(entry));
    if (chunk.length >= 2000) { fs.writeSync(fd, chunk.join('\n') + '\n'); chunk = []; }
  }
  if (chunk.length) fs.writeSync(fd, chunk.join('\n') + '\n');
  fs.closeSync(fd);
  fs.writeFileSync(headFile, JSON.stringify(last ? { seq: last.seq, hash: last.hash, at: last.at } : { seq: 0, hash: '0'.repeat(64), at: new Date(now).toISOString() }));
  ageFile(logFile);
  return logFile;
}

/** Sets a file's mtime a minute back (a file nobody wrote in the last moments). */
export function ageFile(file, ms = 60_000) { try { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); } catch { /* absent */ } }

/** Resident set size of another process in MB (tasklist on Windows, ps elsewhere), or null. */
export async function rssOfPid(pid) {
  const { execFileSync } = await import('node:child_process');
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
      const kb = Number((out.split('","')[4] || '').replace(/[^\d]/g, ''));
      return kb ? Number((kb / 1024).toFixed(1)) : null;
    }
    const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim());
    return kb ? Number((kb / 1024).toFixed(1)) : null;
  } catch { return null; }
}

export const mb = (bytes) => Number((bytes / 2 ** 20).toFixed(1));

/**
 * The --check verdict with confirm runs (bench/run.mjs explains why): every metric whose median is above its ceiling
 * gets its scenario job run again (`rerun(job, i)` returns the scenario's result or null), up to `runs` times, stopping
 * once each breached metric of that job has a run below its ceiling. A metric fails only when the best (lowest) median
 * of the first run and every confirm run is still above the ceiling: a code regression shows in every run, machine
 * load does not. Returns { failed: [lines], confirmed: [lines for breaches that did not repeat] }.
 */
export async function confirmCeilings({ summary, ceilings, jobs, runs, rerun, say = () => {} }) {
  const byLabel = new Map();
  for (const x of summary) {
    const c = ceilings[`${x.label}|${x.metric}`];
    if (c == null || !(x.median_ms > c)) continue;
    if (!byLabel.has(x.label)) byLabel.set(x.label, []);
    byLabel.get(x.label).push({ metric: x.metric, ceiling: c, medians: [x.median_ms] });
  }
  const failed = [], confirmed = [];
  for (const [label, breaches] of byLabel) {
    const job = jobs.find((j) => j[1] === label);
    const best = (b) => Math.min(...b.medians);
    for (let i = 1; job && i <= runs && breaches.some((b) => best(b) > b.ceiling); i++) {
      say(`  ${label}: ${breaches.map((b) => `${b.metric} ${b.medians.at(-1)} ms`).join(', ')} above the ceiling: confirm run ${i}/${runs}`);
      const out = await rerun(job, i);
      for (const b of breaches) { const m = out?.metrics?.[b.metric]?.median_ms; if (typeof m === 'number') b.medians.push(m); }
    }
    for (const b of breaches) {
      const line = `${label} ${b.metric}: medians ${b.medians.join(', ')} ms, ceiling ${b.ceiling} ms`;
      (best(b) > b.ceiling ? failed : confirmed).push(line);
    }
  }
  return { failed, confirmed };
}
