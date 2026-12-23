// A Gateway hold (x402-gateway reservation) decided after a wait for the ledger lock is booked on lapse at the time it
// was decided, whatever time zone a budget uses (hands-on review 180b, P3-E, after the reviewer's gw-tz.mjs; and 1.8.0
// P3-1, gw-midnight.mjs). Shape: a budget boundary, a payment A decided 3 s before it, the last dollar of that period
// taken by B, then A's reservation waits 5 s for the ledger lock (a child process holds it) and is decided after the
// boundary; it lapses with no recorded outcome and is booked. Before the fix a policy-file budget with a `tz` (Etc/GMT+5:
// its day starts at 05:00 UTC) got A booked on the day before: $6 against daily_usd 5. Also (P3-F): a hold opened
// through reserveSpend for a Solana counterparty keeps its case (counterpartyExact), and so does its booking.
// Offline; fake dates; scratch HOME, USERPROFILE, TEMP and APPDATA per case; LEEWAY_* set here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', 'src');
const U = (p) => pathToFileURL(path.join(SRC, p)).href;
const [, , MODE = 'main', TZ = '', B = '', HOLD = '5000'] = process.argv;
const SOL = 'So11111111111111111111111111111111111111112';

if (MODE === 'holder' || MODE === 'case') {
  await import(U('load-config.js'));
  const P = await import(U('policy.js'));
  if (MODE === 'holder') { P.withLock(() => { process.stdout.write('LOCKED\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(HOLD)); }); process.exit(0); }
  const T = (s) => Date.parse(s);
  const sec = (iso, s) => new Date(T(iso) + s * 1000).toISOString();
  const edge = `2026-12-11T${B}:00Z`;
  const out = {};
  P.record({ valueUsd: 4, counterparty: 'a.example', memo: 'D-1 spend', now: T(sec(edge, -3600)) });
  const stampA = T(sec(edge, -3));
  const priorA = P.evaluate({ valueUsd: 1, merchant: SOL, now: stampA });
  out.priorA = priorA.decision;
  P.record({ valueUsd: 1, counterparty: 'b.example', memo: 'D-1 last dollar', now: T(sec(edge, -2)) });
  out.lastDollar = P.evaluate({ valueUsd: 1, merchant: 'c.example', now: T(sec(edge, -1)) }).decision;
  const c = spawn(process.execPath, [process.argv[1], 'holder', TZ, B, HOLD], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok) => c.stdout.on('data', (d) => { if (String(d).includes('LOCKED')) ok(); }));
  const r = P.reserveSpend(priorA, 1, stampA, { reservation: { protocol: 'x402-gateway', ttlMs: 86_400_000 } });
  await new Promise((ok) => c.on('close', ok));
  out.reserved = Boolean(r.claim);
  const entries = () => P.ledgerSnapshot({ readOnly: true }).entries;
  const opened = entries().filter((e) => e.kind === 'reservation_opened').at(-1);
  out.openedAt = opened?.at; out.decidedAt = opened?.decidedAt ?? null; out.openedExact = opened?.counterpartyExact ?? null;
  out.booked = P.bookLapsedReservations();
  const bk = entries().filter((e) => typeof e.valueUsd === 'number' && /lapsed/.test(e.memo ?? '')).at(-1);
  out.bookedAt = bk?.at; out.bookedExact = bk?.counterpartyExact ?? null; out.bookedCp = bk?.counterparty ?? null;
  const sum = (from, to) => entries().filter((e) => typeof e.valueUsd === 'number' && T(e.at) >= T(from) && T(e.at) < T(to)).reduce((s, e) => s + e.valueUsd, 0);
  out.dMinus1 = sum(sec(edge, -86400), edge); out.d = sum(edge, sec(edge, 86400));
  out.verify = P.verifyLedgerFull().ok;
  console.log(JSON.stringify(out));
  process.exit(0);
}

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-hold-tz-'));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function runCase(name, tz, boundary) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const pf = path.join(h, 'policy.json');
  if (tz) fs.writeFileSync(pf, JSON.stringify({ version: 2, rules: [{ name: 'local-day', when: {}, effect: 'allow', budget: { daily_usd: 5, tz, over: 'deny' } }] }));
  const env = {
    ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_DAILY_LIMIT_USD: tz ? '100' : '5', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '200', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    ...(tz && { LEEWAY_POLICY_FILE: pf }),
  };
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'case', tz, boundary, '5000'], { env, encoding: 'utf8', timeout: 120000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1200) }; }
}

try {
  for (const [label, tz, boundary] of [['policy file daily_usd 5 in Etc/GMT+5 (local midnight 05:00 UTC)', 'Etc/GMT+5', '05:00'], ['built-in daily limit $5, UTC midnight', '', '00:00']]) {
    const o = runCase(tz ? 'tz' : 'utc', tz, boundary);
    check(`${label}: A allowed 3 s before the boundary, then the period is full`, o.priorA === 'allow' && o.lastDollar !== 'allow', JSON.stringify(o));
    check(`${label}: after a 5 s lock wait A is reserved, decided after the boundary, and the hold records that time (decidedAt)`, o.reserved === true && typeof o.decidedAt === 'string' && Date.parse(o.decidedAt) >= Date.parse(`2026-12-11T${boundary}:00Z`) && Date.parse(o.openedAt) < Date.parse(`2026-12-11T${boundary}:00Z`), JSON.stringify(o));
    check(`${label}: the lapsed hold is booked at its decision time: the day before stays at $5, the new day counts the $1`, o.booked === 1 && o.bookedAt === o.decidedAt && o.dMinus1 === 5 && o.d === 1 && o.verify === true, JSON.stringify(o));
    check(`${label}: the Solana counterparty keeps its case on the hold and on its booking (counterpartyExact, P3-F)`, o.openedExact === SOL && o.bookedExact === SOL && o.bookedCp === SOL.toLowerCase(), JSON.stringify(o));
  }
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a process may still hold a file */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
