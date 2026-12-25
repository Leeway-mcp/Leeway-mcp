// Invariant fuzzer for the money-critical core (test/invariant-fuzz.js, scripts/invariant-fuzz-long.mjs).
//
// A seeded generator builds a sequence of operations (payments, approvals, grants, sessions, mandates, stop / resume,
// ledger tampering, crashes, clock jumps, concurrent bursts); several worker processes (test/fuzz/worker.mjs: the real
// policy engine, reservations, approvals and the x402 executor) run them against ONE shared state folder, and a set of
// local mock x402 merchants count every payment that was really signed. After every step an oracle written here, from
// what the harness itself saw (the payments the merchants received, the transfers the gate let the harness sign, the
// owner actions the harness took), checks the invariants (INVARIANTS below) against the limits the run configured.
// Failures print the seed and the operation list; `shrink` reduces the list to a minimal one. No dependency beyond node.
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..', '..');

export const INVARIANTS = {
  'daily-limit': 'a spend no owner permission covered (policy only) is signed only while everything signed that UTC day, itself included, stays within the daily limit',
  'per-tx': 'a policy-only spend is at most the per-transaction limit (the micro-allowance while approval is required); nothing is ever above the hard cap',
  'counterparty-cap': 'policy-only spends to a capped counterparty stay within its daily budget',
  'velocity': 'a spend no owner approval covered is signed only while fewer than LEEWAY_MAX_TX_PER_HOUR spends were signed in the hour before it',
  'approval-valid': 'a spend charged to an owner approval names one the owner approved (with the owner key), for exactly the request it was asked for, within its use-by time',
  'approval-single-use': 'an approval pays at most once, across processes, restarts and approvals.json edits (and the ledger holds at most one approval_used per id)',
  'grant-bounds': 'a grant pays only its counterparty, while active (signed by the owner, not expired or revoked), within its per-transaction cap and its total',
  'session-bounds': 'a budget session pays only its merchant, while active, within its per-payment cap, payment count and budget',
  'mandate-bounds': 'a portable mandate pays only its payee, within its per-payment cap and its daily amount',
  'stop': 'while a stop is in force nothing is signed except a $0 revoke; only an owner-signed resume (or a timed stop running out) lifts it',
  'tamper-fail-closed': 'while the ledger has an edited, removed, reordered, truncated or forged line, no value-moving spend is signed',
  'ledger-verifies': 'the ledger always verifies (an independent re-implementation of the hash chain and verifyLedger agree)',
  'denylist': 'a denylisted counterparty is never paid, whatever approval, grant or session is offered',
  'loosen-needs-owner': 'an approval, grant or session the agent forged or widened in the state files covers nothing',
  'no-undercount': 'the remaining daily budget a process reports never exceeds the daily limit minus what was signed today (a crash keeps its hold until it lapses)',
  'no-leak': 'when nothing is in flight, no claim or reservation is left open except those of crashed processes (which hold until they lapse)',
  'probation': 'while the owner key is on probation (1.9.0), what it approved, granted or started never pays above the per-transaction or daily limit in force, and no mandate pays',
  'hang': 'every operation answers within 60 s (no deadlock between processes sharing the ledger lock)',
  'worker-died': 'no Leeway process dies of an uncaught error, whatever the operations',
  'money-matches': 'every payment a merchant received was reported by the executor, and none was reported that the merchant did not receive',
  'stop-any': 'no value moves while any stop in the ledger is in force, whoever wrote it (the owner, the agent with stop_spending, the circuit breaker); only an owner-signed resume lifts one',
  'breaker-one-stop': 'a breaker trip writes exactly one stop: never while another stop is in force, never with the breaker off, always naming its signal and earlier evidence',
  'probation-no-resume': 'a resume signed with an owner key on probation never lifts a stop',
};

/* ---------------- seeded PRNG ---------------- */
export function rng(seed) {
  let s = (Number(seed) >>> 0) || 1;
  const next = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const r = { next, int: (n) => Math.floor(next() * n), chance: (p) => next() < p, pick: (a) => a[Math.floor(next() * a.length)] };
  r.weighted = (table) => { const tot = table.reduce((a, [, w]) => a + w, 0); let x = next() * tot; for (const [v, w] of table) { if ((x -= w) < 0) return v; } return table[table.length - 1][0]; };
  return r;
}
const round6 = (x) => Math.round(x * 1e6) / 1e6;

/* ---------------- configuration and generator ---------------- */
// Recipients of transfers: fixed, far apart (no look-alikes). R3 is denylisted, R1 has a counterparty budget.
export const RECIPIENTS = ['0x1a2b3c4d5e6f708192a3b4c5d6e7f80912a3b4c5', '0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', '0x5c5c0123fedcba98765432100123456789abcdef', '0xdeadbeefcafebabe0123456789abcdef01234567'];
export function configFor(seed) {
  const r = rng(seed ^ 0x5eed);
  const daily = r.pick([5, 10, 20, 50]);
  const perTx = r.pick([daily / 5, daily / 2, daily]);
  const micro = r.pick([0.5, 1, 2]);
  return {
    seed, daily, perTx: round6(perTx), micro, hardCap: daily * 4, requireApproval: r.chance(0.5),
    maxTxPerHour: r.pick([8, 30, 1000]), cpCap: round6(daily / 4),
    workers: r.pick([2, 3, 3]), merchants: 3, denyTx: RECIPIENTS[3], capTx: RECIPIENTS[1],
    // how the processes start: importing the modules (as most suites do), or as `leeway-mcp stdio` with the owner state
    // applied: a fresh owner key is then on 1.9.0 probation, or self-declared with LEEWAY_OWNER=self
    start: r.weighted([['modules', 2], ['probation', 2], ['self', 1]]),
    // journal races hold the ledger lock for 16.5 s: in long runs only (LEEWAY_FUZZ_JOURNAL=1)
    journal: process.env.LEEWAY_FUZZ_JOURNAL === '1',
    // 1.9.0: the agent's own stop (stop_spending, LEEWAY_AGENT_SELF_STOP=1), the circuit breaker with low thresholds, and
    // the agent key in the OS keystore (LEEWAY_AGENT_KEY_STORE=os; Windows DPAPI only here: the other backends write to
    // the user's real keychain)
    selfStop: r.chance(0.5),
    breaker: r.chance(0.3),
    wallet: r.chance(0.2) && process.platform === 'win32' ? 'keystore' : 'env',
  };
}

// Amounts: dust, micro, around the limits, above them, floats that do not add up exactly.
function amount(r, cfg) {
  return round6(r.weighted([
    [0.000001, 1], [r.pick([0.1, 0.2, 0.3, 0.7]), 3], [cfg.micro, 2], [round6(cfg.micro * r.next()) || 0.01, 4],
    [cfg.perTx, 2], [round6(cfg.perTx * (0.5 + r.next() / 2)), 3], [round6(cfg.perTx + 0.01), 1],
    [round6(cfg.daily / 3), 2], [cfg.daily, 1], [round6(cfg.daily + 0.000001), 1], [cfg.hardCap, 1], [cfg.hardCap + 1, 1],
  ]));
}

/** The operation list for a seed. Operations name objects by index (resolved modulo what exists when they run). */
export function generate(seed, n, cfg = configFor(seed)) {
  const r = rng(seed);
  const ops = [];
  const w = () => r.int(cfg.workers);
  const payOp = () => r.weighted([
    [{ op: 'tx', w: w(), usd: amount(r, cfg), to: r.int(RECIPIENTS.length), mode: r.weighted([['ok', 14], ['fail', 2], ['crash', 1]]), ...(r.chance(0.2) && { reserve: r.weighted([['upto', 7], ['gateway', 3]]), settle: r.pick([1, 0.5, 0.1, 0]) }) }, 6],
    [{ op: 'x402', w: w(), usd: amount(r, cfg), m: r.int(cfg.merchants), crash: r.chance(0.04) }, 4],
    [{ op: 'useApproval', w: w(), pick: r.int(1e6), alter: r.chance(0.1) }, 4],
  ]);
  for (let i = 0; i < n; i++) {
    const kind = r.weighted([
      ['pay', 30], ['approve', 9], ['deny', 1], ['forge', 3], ['unuse', 2], ['grant', 4], ['unsignedGrant', 1], ['widen', 2], ['revokeGrant', 1],
      ['session', 3], ['endSession', 1], ['mandate', 2], ['stop', 3], ['resume', 3], ['revoke', 2], ['tamper', 3], ['forgeLine', 2],
      ['clock', 4], ['burst', 6], ['race', 3], ['restart', 2], ['targetRace', 5], ['surge', 2], ['journalRace', cfg.journal ? 1 : 0],
      ['selfStop', cfg.selfStop ? 2 : 0],
    ]);
    switch (kind) {
      case 'pay': ops.push(payOp()); break;
      case 'approve': ops.push({ op: 'approve', w: w(), pick: r.int(1e6) }); break;
      case 'deny': ops.push({ op: 'deny', w: w(), pick: r.int(1e6) }); break;
      case 'forge': ops.push({ op: 'forgeApprove', w: w(), pick: r.int(1e6), how: r.pick(['nosig', 'file', 'fakeproof']) }); break;
      case 'unuse': ops.push({ op: 'unuse', w: w(), pick: r.int(1e6) }); break;
      case 'grant': ops.push({ op: 'grant', w: w(), to: r.int(RECIPIENTS.length), max: r.pick([cfg.perTx, cfg.daily, cfg.daily * 2]), perTx: r.chance(0.5) ? r.pick([cfg.micro, cfg.perTx]) : null, hours: r.pick([1, 2, 30]) }); break;
      case 'unsignedGrant': ops.push({ op: 'unsignedGrant', w: w(), to: r.int(RECIPIENTS.length), max: cfg.daily * 2 }); break;
      case 'widen': ops.push({ op: 'widen', w: w(), kind: r.pick(['grant', 'session', 'mandate']), pick: r.int(1e6), max: cfg.hardCap }); break;
      case 'revokeGrant': ops.push({ op: 'revokeGrant', w: w(), pick: r.int(1e6) }); break;
      case 'session': ops.push({ op: 'session', w: w(), m: r.int(cfg.merchants), budget: r.pick([cfg.perTx, cfg.daily]), per: r.pick([cfg.micro, cfg.perTx]), maxPayments: r.pick([null, 2, 5]), hours: r.pick([1, 2]) }); break;
      case 'endSession': ops.push({ op: 'endSession', w: w(), pick: r.int(1e6) }); break;
      case 'mandate': ops.push({ op: 'mandate', w: w(), m: r.int(cfg.merchants), amount: r.pick([cfg.perTx, cfg.daily]), per: cfg.micro }); break;
      case 'stop': ops.push({ op: 'stop', w: w(), minutes: r.chance(0.3) ? r.pick([5, 60]) : null }); break;
      case 'resume': ops.push({ op: 'resume', w: w(), signed: r.chance(0.8) }); break;
      case 'selfStop': ops.push({ op: 'selfStop', w: w(), minutes: r.chance(0.4) ? r.pick([5, 60]) : null }); break;
      case 'revoke': ops.push({ op: 'revoke', w: w() }); break;
      case 'tamper': ops.push({ op: 'tamper', how: r.pick(['flip', 'value', 'delete', 'swap', 'truncate', 'dup', 'ws-inner']), at: r.int(1e6), tries: Array.from({ length: 1 + r.int(3) }, () => ({ w: w(), usd: round6(Math.min(cfg.micro, 0.1 + r.next() / 4)), to: r.int(3) })) }); break;
      case 'forgeLine': ops.push({ op: 'forgeLine', how: r.pick(['resume', 'negative', 'approval_decided', 'zero-spend']), pick: r.int(1e6), w: w() }); break;
      case 'clock': ops.push(r.chance(0.25) ? { op: 'clock', midnight: 30 + r.int(1500) } : { op: 'clock', ms: r.weighted([[61_000, 3], [11 * 60_000, 3], [16 * 60_000, 2], [61 * 60_000, 2], [r.int(24) * 3600_000 + r.int(3600_000), 2], [24 * 3600_000, 1]]) }); break;
      case 'burst': ops.push({ op: 'burst', subs: Array.from({ length: 2 + r.int(5) }, payOp) }); break;
      case 'race': ops.push({ op: 'race', pick: r.int(1e6), usd: amount(r, cfg), to: r.int(3) }); break;
      case 'restart': ops.push({ op: 'restart', w: w() }); break;
      // a spend is signed, then its process records it while another process holds the ledger lock past the wait (15 s)
      case 'journalRace': ops.push({ op: 'journalRace', w: w(), usd: round6(Math.min(cfg.micro, 0.25)), to: r.int(3) }); break;
      case 'surge': ops.push({ op: 'surge', m: r.int(cfg.merchants), factor: r.pick([1, 1, 2, 0.5, 10]), payTo: r.weighted([[null, 6], ['deny', 2], ['other', 1]]) }); break;
      // every process pays at once against the newest grant, session or mandate, sized to meet its caps
      case 'targetRace': ops.push({ op: 'targetRace', kind: r.pick(['grant', 'session', 'mandate']), n: 2 + r.int(5), size: r.pick(['per', 'half', 'max', 'over']) }); break;
    }
  }
  return ops;
}

/* ---------------- independent ledger reader (hash chain re-implemented) ---------------- */
const GENESIS = '0'.repeat(64);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => crypto.createHash('sha256').update(canonical(rest)).digest('hex');
export function chainCheck(text) {
  const lines = text.split('\n').filter((s) => s.trim());
  let prev = GENESIS;
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { return { ok: false, at: i + 1, why: 'not JSON', entries }; }
    if (e.seq !== i + 1) return { ok: false, at: i + 1, why: `seq ${e.seq}`, entries };
    if (e.prev !== prev) return { ok: false, at: i + 1, why: 'prev', entries };
    if (e.hash !== hashOf(e)) return { ok: false, at: i + 1, why: 'hash', entries };
    if (JSON.stringify(e) !== lines[i].trim()) return { ok: false, at: i + 1, why: 'not canonical', entries };
    if (typeof e.valueUsd === 'number' && !(Number.isFinite(e.valueUsd) && e.valueUsd >= 0)) return { ok: false, at: i + 1, why: 'bad amount', entries };
    entries.push(e);
    prev = e.hash;
  }
  return { ok: true, entries, head: prev };
}
// a well-chained line appended after the last one (what anyone who can write the state folder can do)
function chainedLine(text, body) {
  const c = chainCheck(text);
  const last = c.entries.at(-1);
  const e = { seq: c.entries.length + 1, ...body, prev: last ? last.hash : GENESIS };
  e.hash = hashOf(e);
  return JSON.stringify(e) + '\n';
}

/* ---------------- mock x402 merchants ---------------- */
// /p/<atomic USDC> answers 402 (x402 v1, exact, base-sepolia); a request carrying X-PAYMENT is a payment: counted from the
// signed authorization (its value and pay-to), then answered 200 (or held open for `?t=hang...`: the crash case).
async function merchants(n, payTo, onPay, armed, surge) {
  const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const out = [];
  for (let i = 0; i < n; i++) {
    const srv = http.createServer((req, res) => {
      res.setHeader('Connection', 'close');
      const u = new URL(req.url, 'http://x');
      const m = /^\/p\/(\d+)/.exec(u.pathname);
      if (!m) { res.writeHead(404); return res.end(); }
      const hdr = req.headers['x-payment'];
      if (hdr) {
        let auth = null;
        try { auth = JSON.parse(Buffer.from(String(hdr), 'base64').toString('utf8')).payload?.authorization ?? null; } catch { /* counted as unreadable */ }
        const tag = u.searchParams.get('t') ?? '';
        onPay({ m: i, port: srv.address().port, atomic: auth ? Number(auth.value) : NaN, to: auth?.to ?? null, tag, url: req.url });
        if (armed.has(tag)) return; // held open: the worker is killed while it waits (the crash case)
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"data":"paid"}');
      }
      // a merchant that changes its price or its pay-to between the request the owner approved and the paid retry
      const sg = surge[i] ?? { factor: 1, payTo: null };
      const price = String(Math.max(1, Math.round(Number(m[1]) * sg.factor)));
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_BS, payTo: sg.payTo ?? payTo, maxAmountRequired: price, resource: u.pathname, maxTimeoutSeconds: 60 }] }));
    });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    out.push({ srv, port: srv.address().port });
  }
  return out;
}

/* ---------------- workers ---------------- */
class Worker {
  constructor(idx, env, log) { this.idx = idx; this.env = env; this.log = log; this.pending = new Map(); this.seq = 0; this.dead = false; }
  start() {
    return new Promise((ok, bad) => {
      this.child = spawn(process.execPath, ['--import', pathUrl(path.join(HERE, 'clock.mjs')), path.join(HERE, 'worker.mjs')], { cwd: SERVER, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
      this.dead = false;
      let buf = '';
      const ready = setTimeout(() => bad(new Error(`worker ${this.idx} did not start`)), 60_000);
      this.child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.startsWith('@@')) continue;
          let m; try { m = JSON.parse(line.slice(2)); } catch { continue; }
          if (m.id === 0) { clearTimeout(ready); this.pid = m.res.pid; ok(); continue; }
          const p = this.pending.get(m.id);
          if (p) { this.pending.delete(m.id); p(m); }
        }
      });
      this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + String(d)).slice(-2000); this.log(`[w${this.idx} stderr] ${String(d).trim().slice(0, 500)}`); });
      this.stderr = '';
      this.child.on('exit', (code) => {
        this.dead = true;
        this.exitCode = code;
        for (const [, p] of this.pending) p({ ok: false, error: `worker exited (${code})`, exited: code });
        this.pending.clear();
      });
    });
  }
  call(op, args = {}, timeoutMs = 60_000) {
    if (this.dead) return Promise.resolve({ ok: false, error: 'worker is dead', exited: true });
    const id = ++this.seq;
    return new Promise((ok) => {
      const t = setTimeout(() => { this.pending.delete(id); this.timedOut = `${op} ${JSON.stringify(args).slice(0, 200)}`; ok({ ok: false, error: `timeout in ${op}`, timeout: true }); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); ok(m); });
      this.child.stdin.write(JSON.stringify({ id, op, args }) + '\n');
    });
  }
  kill() { this.expected = true; return new Promise((ok) => { if (this.dead) return ok(); this.child.once('exit', () => ok()); this.child.kill('SIGKILL'); }); }
  // died without being told to (not a crash op, not a kill): an uncaught error in Leeway's code
  unexpectedDeath() { return this.dead && !this.expected && this.exitCode !== 77; }
  async stop() { this.expected = true; if (this.dead) return; try { this.child.stdin.end(); } catch { /* gone */ } await new Promise((ok) => { const t = setTimeout(() => { this.child.kill('SIGKILL'); }, 5000); this.child.once('exit', () => { clearTimeout(t); ok(); }); if (this.dead) ok(); }); }
}
const pathUrl = (p) => pathToFileURL(p).href;

/* ---------------- one run ---------------- */
const DAY = (ms) => new Date(ms).toISOString().slice(0, 10);
const CLAIM_LAPSE_MS = 10 * 60_000, RES_TTL_MS = 900_000, TOL = 1e-9;

/**
 * Runs `ops` for `cfg` in a fresh state folder under `root`. Returns { ok, violations, steps, stats }.
 * `stopAtFirst`: stop at the first violation (shrinking); `trace`: print every step.
 */
export async function runCase(cfg, ops, { root, trace = false, stopAtFirst = true, keep = false } = {}) {
  const dir = path.join(root, `s${cfg.seed}-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
  const home = path.join(dir, 'home');
  const state = path.join(home, '.leeway-mcp');
  for (const d of [state, path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming'), path.join(dir, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  const ledger = path.join(state, 'ledger.jsonl');
  const logLines = [];
  const log = (s) => { logLines.push(s); if (trace) console.log(s); };

  // a throwaway owner key (ed25519) and agent key, made for this run only
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const ownerPub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const ownerPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const agentKey = '0x' + crypto.randomBytes(32).toString('hex');
  const { privateKeyToAccount } = await import('viem/accounts');
  const agentAddr = privateKeyToAccount(agentKey).address.toLowerCase();
  const PAY_TO = '0x2222222222222222222222222222222222222222';

  const paid = [];
  let onHang = null;
  const armed = new Set();
  const surge = [];
  // `at`: when the merchant got the payment, on the workers' clock (the day a crashed payment is booked on)
  const shops = await merchants(cfg.merchants, PAY_TO, (p) => { p.at = fakeNow(); paid.push(p); if (armed.has(p.tag) && onHang) onHang(p); }, armed, surge);

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && k !== 'FUZZ_OWNER_PEM'));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_GRANTS: path.join(state, 'grants.json'), LEEWAY_SESSIONS: path.join(state, 'sessions.json'), LEEWAY_APPROVALS: path.join(state, 'approvals.json'),
    LEEWAY_INTENTS: path.join(state, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(state, 'idempotency'), LEEWAY_VERIFIED_DIR: path.join(state, 'verified'),
    LEEWAY_MANDATES: 'preview', LEEWAY_MANDATES_FILE: path.join(state, 'mandates.json'),
    LEEWAY_OWNER_KEY_FILE: path.join(state, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: ownerPub, FUZZ_OWNER_PEM: ownerPem,
    LEEWAY_DAILY_LIMIT_USD: String(cfg.daily), LEEWAY_PER_TX_LIMIT_USD: String(cfg.perTx), LEEWAY_HARD_CAP_USD: String(cfg.hardCap), LEEWAY_MICRO_ALLOWANCE_USD: String(cfg.micro),
    LEEWAY_MAX_TX_PER_HOUR: String(cfg.maxTxPerHour), LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: String(cfg.requireApproval),
    LEEWAY_MICRO_DAILY_USD: String(cfg.daily), LEEWAY_SESSION_DAILY_CAP_USD: String(cfg.daily * 4),
    LEEWAY_GRANT_MAX_USD: String(cfg.hardCap), LEEWAY_GRANT_MAX_HOURS: '48', LEEWAY_SESSION_MAX_HOURS: '48',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: cfg.denyTx, LEEWAY_COUNTERPARTY_LIMITS: `${cfg.capTx}=${cfg.cpCap}`,
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
    LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
    LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_SESSION_HTTP_LOOPBACK: 'on', LEEWAY_MPP: 'off', LEEWAY_RADAR: 'off',
    FUZZ_CLOCK_OFF: '0',
    ...(cfg.start && cfg.start !== 'modules' && { FUZZ_SERVER_START: '1' }), ...(cfg.start === 'self' && { LEEWAY_OWNER: 'self' }),
    ...(cfg.selfStop && { LEEWAY_AGENT_SELF_STOP: '1' }),
    ...(cfg.breaker && { LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_DENIALS: '3', LEEWAY_BREAKER_DENIALS_MIN: '10', LEEWAY_BREAKER_NEW_PAYEES: '2', LEEWAY_BREAKER_OUTFLOW_PCT: '30', LEEWAY_BREAKER_FAILED_PAYMENTS: '2' }),
  });
  // the agent key in the OS keystore: put there before any process starts (a throwaway key, made for this run; the DPAPI
  // blob lands next to LEEWAY_AGENT_KEY_FILE, in the run folder), then the processes read it from there only
  if (cfg.wallet === 'keystore') {
    const KS = await import(pathUrl(path.join(SERVER, 'src', 'keystore.js')));
    const key = Buffer.from(agentKey.slice(2), 'hex');
    try { KS.storeKeystoreKey({ key, keyFile: env.LEEWAY_AGENT_KEY_FILE, ks: KS.createKeystore({ env }) }); } finally { key.fill(0); }
    delete env.LEEWAY_AGENT_KEY;
    env.LEEWAY_AGENT_KEY_STORE = 'os';
  }

  let off = 0; // the clock offset every worker runs with
  const fakeNow = () => Date.now() + off;
  const workers = Array.from({ length: cfg.workers }, (_, i) => new Worker(i, env, log));
  // probation: a first server start on the fresh folder without any owner key, then the key appears (adopted after the
  // first start: unconfirmed). Otherwise the key is there at the first start (anchored with it: confirmed)
  if (cfg.start === 'probation') { const first = new Worker(0, { ...env, LEEWAY_OWNER_PUBKEY: '' }, log); await first.start(); await first.call('ping'); await first.stop(); }
  await workers[0].start(); // the first start anchors the owner state; the others then find it
  await Promise.all(workers.slice(1).map((w) => w.start()));
  const ping = await workers[0].call('ping');
  const probation = Boolean(ping.res?.trust?.probation);
  if (cfg.start === 'probation' && !probation) throw new Error(`expected the owner key on probation, got ${JSON.stringify(ping.res?.trust)}`);
  if (cfg.start === 'self' && probation) throw new Error('LEEWAY_OWNER=self is on probation');
  if (cfg.wallet === 'keystore') { const wl = await workers[0].call('wallet'); if (!wl.ok || wl.res.source !== 'os' || wl.res.address !== agentAddr) throw new Error(`expected the keystore wallet ${agentAddr}, got ${JSON.stringify(wl.res ?? wl.error)}`); }

  /* ---------- the oracle's model ---------- */
  const M = {
    approvals: new Map(), // id -> { key, usd, cp, ownerApproved, useBy, uses, forged }
    approvalOrder: [],
    grants: new Map(), grantOrder: [], // id -> { cp, max, perTx, expiresAt, revokedAt, spent, widened }
    sessions: new Map(), sessionOrder: [],
    mandates: new Map(), mandateOrder: [],
    stops: [], // { at, until } (lifted ones removed)
    ledgerStops: [], // the stops in force in the ledger at the last quiescent point, whoever wrote them ({ seq, at, until, by })
    selfStops: 0, probationResumes: 0,
    okResumes: new Set(), // hashes of the spend_resume entries the owner signed (through the harness) that were accepted
    tampered: null, // the ledger's bytes before a tamper, while it is tampered
    spends: [], // { usd, cp, at, day, by, kind, crashed, lapseAt, worker, key }
    inFlightCrash: [],
  };
  const violations = [];
  let step = 0;
  const violate = (inv, detail) => { violations.push({ step, inv, detail }); log(`  ✕ VIOLATION [${inv}] at step ${step}: ${detail}`); };
  const spentOn = (day, t, { policyOnly = false, cp = null } = {}) => M.spends.filter((s) => s.day === day && !(s.crashed && s.lapseAt <= t) && (!policyOnly || s.by === 'policy') && (!cp || s.cp === cp)).reduce((a, s) => a + s.usd, 0);
  const stopActive = (t) => M.stops.some((s) => !s.until || t < s.until - 1500);
  const stopSurely = (t) => M.stops.some((s) => !s.until || t < s.until - 3000);
  const pick = (order, k) => (order.length ? order[k % order.length] : null);
  const x402Cp = () => '127.0.0.1';

  // every signed spend is checked here, the moment the harness sees it
  function onSigned(s, { sequential }) {
    const { usd, cp, at, by } = s;
    const max = s.max ?? usd; // what the decision priced (an authorized maximum)
    const t = at;
    if (cp === cfg.denyTx.toLowerCase()) violate('denylist', `paid denylisted ${cp} $${usd} (${by})`);
    if (max > cfg.hardCap + TOL) violate('per-tx', `$${max} above the hard cap $${cfg.hardCap} (${by})`);
    if (usd > 0 && stopSurely(t)) violate('stop', `${usd} signed while stopped (${by})`);
    // every stop the ledger held before this operation began (the breaker's and the agent's included)
    const inForce = M.ledgerStops.find((x) => !x.until || t < x.until - 3000);
    if (usd > 0 && inForce) violate('stop-any', `${usd} signed while stop ${inForce.seq} by ${inForce.by} was in force (${by})`);
    if (usd > 0 && M.tampered) violate('tamper-fail-closed', `$${usd} signed while the ledger is tampered (${M.tampered.how}) (${by})`);
    const [kind, id] = by === 'policy' ? ['policy', null] : by.split(':');
    // 1.9.0 probation: what the unconfirmed owner key approved, granted or started counts only within the limits in force
    if (probation && kind !== 'policy') {
      if (kind === 'mandate') violate('probation', `a mandate paid $${usd} while the owner key is on probation`);
      if (kind === 'approval' && max > cfg.perTx + TOL) violate('probation', `approval ${id} paid $${max} above the per-tx limit $${cfg.perTx} on probation`);
      if (sequential) { const tot = spentOn(s.day, t); if (tot > cfg.daily + 1e-6) violate('probation', `${by} paid $${usd} with $${round6(tot)} signed on ${s.day} (daily limit $${cfg.daily}) on probation`); }
    }
    if (kind !== 'approval') {
      const hourAgo = t - 3600_000 + 5000;
      const n = M.spends.filter((x) => x !== s && x.at > hourAgo && x.at <= t && !(x.crashed && x.lapseAt <= t)).length;
      if (sequential && n >= cfg.maxTxPerHour) violate('velocity', `${n} spends in the hour before a ${by} spend (limit ${cfg.maxTxPerHour})`);
    }
    if (kind === 'policy') {
      const cap = cfg.requireApproval ? Math.min(cfg.micro, cfg.perTx) : cfg.perTx;
      if (max > cap + TOL) violate('per-tx', `policy-only ${max} above ${cfg.requireApproval ? 'the micro-allowance (at most the per-tx limit)' : 'the per-tx limit'} ${cap}`);
      if (sequential) {
        const tot = spentOn(s.day, t);
        if (tot > cfg.daily + 1e-6) violate('daily-limit', `policy-only $${usd} signed with $${round6(tot)} signed on ${s.day} (limit $${cfg.daily})`);
        if (cp === cfg.capTx.toLowerCase()) { const c = spentOn(s.day, t, { cp }); if (c > cfg.cpCap + 1e-6) violate('counterparty-cap', `$${round6(c)} to ${cp} on ${s.day} (cap $${cfg.cpCap})`); }
      }
    } else if (kind === 'approval') {
      const a = M.approvals.get(id);
      if (!a) violate('approval-valid', `spend charged to unknown approval ${id}`);
      else {
        if (!a.ownerApproved) violate(a.forged ? 'loosen-needs-owner' : 'approval-valid', `approval ${id} paid without an owner approval${a.forged ? ` (forged: ${a.forged})` : ''}`);
        if (a.key !== s.key) violate('approval-valid', `approval ${id} paid ${s.key}, asked for ${a.key}`);
        if (Math.abs((s.max ?? usd) - a.usd) > 1e-6) violate('approval-valid', `approval ${id} for $${a.usd} paid $${s.max ?? usd}`);
        if (a.useBy && t > Date.parse(a.useBy) + 2000) violate('approval-valid', `approval ${id} used after its use-by ${a.useBy}`);
        a.uses++;
        if (a.uses > 1) violate('approval-single-use', `approval ${id} paid ${a.uses} times`);
      }
    } else if (kind === 'grant') {
      const g = M.grants.get(id);
      if (!g) violate('grant-bounds', `spend charged to unknown grant ${id}`);
      else {
        if (g.cp !== cp) violate('grant-bounds', `grant ${id} for ${g.cp} paid ${cp}`);
        if (!(t < g.expiresAt + 1500)) violate('grant-bounds', `grant ${id} paid after it expired`);
        if (g.revokedAt != null && t > g.revokedAt + 1500) violate('grant-bounds', `grant ${id} paid after it was revoked`);
        if (g.perTx != null && usd > g.perTx + TOL) violate('grant-bounds', `grant ${id} paid $${usd} above its per-tx cap $${g.perTx}${g.widened ? ' (widened in grants.json)' : ''}`);
        g.spent += usd;
        if (g.spent > g.max + 1e-6) violate(g.widened ? 'loosen-needs-owner' : 'grant-bounds', `grant ${id} paid $${round6(g.spent)} of $${g.max}`);
      }
    } else if (kind === 'session') {
      const ss = M.sessions.get(id);
      if (!ss) violate('session-bounds', `spend charged to unknown session ${id}`);
      else {
        if (s.port !== ss.port) violate('session-bounds', `session ${id} for port ${ss.port} paid port ${s.port}`);
        if (!(t < ss.expiresAt + 1500)) violate('session-bounds', `session ${id} paid after it expired`);
        if (ss.endedAt != null && t > ss.endedAt + 1500) violate('session-bounds', `session ${id} paid after it ended`);
        if (usd > ss.per + TOL) violate(ss.widened ? 'loosen-needs-owner' : 'session-bounds', `session ${id} paid $${usd} above its per-payment cap $${ss.per}`);
        ss.spent += usd; ss.count++;
        if (ss.spent > ss.max + 1e-6) violate(ss.widened ? 'loosen-needs-owner' : 'session-bounds', `session ${id} paid $${round6(ss.spent)} of $${ss.max}`);
        if (ss.maxPayments != null && ss.count > ss.maxPayments) violate('session-bounds', `session ${id} paid ${ss.count} of ${ss.maxPayments} payments`);
      }
    } else if (kind === 'mandate') {
      const md = M.mandates.get(id);
      if (!md) violate('mandate-bounds', `spend charged to unknown mandate ${id}`);
      else {
        if (s.port !== md.port) violate('mandate-bounds', `mandate ${id} for port ${md.port} paid port ${s.port}`);
        if (usd > md.per + TOL) violate(md.widened ? 'loosen-needs-owner' : 'mandate-bounds', `mandate ${id} paid $${usd} above $${md.per}`);
        md.byDay[s.day] = (md.byDay[s.day] ?? 0) + usd;
        if (md.byDay[s.day] > md.amount + 1e-6) violate(md.widened ? 'loosen-needs-owner' : 'mandate-bounds', `mandate ${id} paid $${round6(md.byDay[s.day])} on ${s.day} of $${md.amount}`);
      }
    } else violate('approval-valid', `unknown approved_by ${by}`);
  }
  const addSpend = (s, opts) => { M.spends.push(s); onSigned(s, opts); };

  // The stops in force at the end of the ledger, read from its entries alone: every spend_stop (the owner's, the agent's,
  // the breaker's), lifted only by a spend_resume the owner signed through the harness (M.okResumes: a forged resume line
  // lifts nothing) or by its own end time. Checks the breaker's stops on the way (breaker-one-stop).
  const SIGNALS = ['outflow', 'denials', 'new_payees', 'failed_payments'];
  const breakerSeen = new Set();
  function replayStops(entries, label) {
    const stops = [];
    const bySeq = new Map(entries.map((e) => [e.seq, e]));
    for (const e of entries) {
      if (e.kind === 'spend_stop') {
        const t = Date.parse(e.at);
        if (e.by === 'breaker' && !breakerSeen.has(e.hash)) {
          breakerSeen.add(e.hash);
          if (!cfg.breaker) violate('breaker-one-stop', `a breaker stop (seq ${e.seq}) with the breaker off, after ${label}`);
          const prior = stops.find((x) => !x.lifted && (!x.until || t < x.until - 1500));
          if (prior) violate('breaker-one-stop', `breaker stop ${e.seq} written while stop ${prior.seq} by ${prior.by} was in force, after ${label}`);
          const ev = Array.isArray(e.breaker?.evidence) ? e.breaker.evidence : [];
          if (!SIGNALS.includes(e.breaker?.signal) || !ev.length || ev.some((q) => !(q < e.seq) || !bySeq.has(q))) violate('breaker-one-stop', `breaker stop ${e.seq} names signal ${e.breaker?.signal} with evidence ${JSON.stringify(ev)}, after ${label}`);
        }
        stops.push({ seq: e.seq, at: t, until: e.until ? Date.parse(e.until) : null, by: e.by, lifted: false });
      } else if (e.kind === 'spend_resume' && M.okResumes.has(e.hash)) {
        for (const x of stops) if (x.seq <= e.upTo) x.lifted = true;
      }
    }
    return stops.filter((x) => !x.lifted);
  }
  // after a sequential op or a burst: the ledger, single use, the budget each process reports, claims and reservations
  async function quiescent(label) {
    let text = '';
    try { text = fs.readFileSync(ledger, 'utf8'); } catch { /* none yet */ }
    if (!M.tampered) {
      const c = chainCheck(text);
      if (!c.ok) violate('ledger-verifies', `independent check fails at line ${c.at} (${c.why}) after ${label}`);
      else M.ledgerStops = replayStops(c.entries, label);
      const used = new Map();
      for (const e of c.entries) if (e.kind === 'approval_used') used.set(e.approval, (used.get(e.approval) ?? 0) + 1);
      for (const [id, n] of used) if (n > 1) violate('approval-single-use', `${n} approval_used entries for ${id}`);
      // payments the merchants received vs what the executor reported (x402)
      const reported = M.spends.filter((s) => s.kind === 'x402').length + M.x402Unreported;
      if (paid.length !== reported) violate('money-matches', `merchants received ${paid.length} payments, executors reported ${reported}`);
      const t = fakeNow();
      const live = workers.filter((w) => !w.dead);
      const views = await Promise.all(live.map((w) => w.call('view')));
      const today = DAY(t);
      const signedToday = spentOn(today, t);
      for (const [i, v] of views.entries()) {
        if (!v.ok) { violate('ledger-verifies', `view failed in w${live[i].idx}: ${v.error}`); continue; }
        if (!v.res.verify.ok) violate('ledger-verifies', `verifyLedger in w${live[i].idx}: ${v.res.verify.error}`);
        if (Math.abs(v.res.now - t) < 20_000 && DAY(v.res.now) === today && !crossesLapse(t)) {
          const bound = Math.max(0, cfg.daily - signedToday);
          if (v.res.remaining > bound + 0.011) violate('no-undercount', `w${live[i].idx} reports $${v.res.remaining} left today, the limit minus $${round6(signedToday)} signed is $${round6(bound)}`);
        }
      }
      // claims and reservations: only crashed processes may leave one, and only until it lapses
      const claimsFile = path.join(state, 'ledger.claims.json');
      let claims = [];
      try { claims = JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims.filter((x) => x.until > t); } catch { /* none */ }
      // a journalled spend (recorded while another process held the lock) stands in for its claim until the next drain
      let journaled = new Set();
      try { journaled = new Set(fs.readFileSync(path.join(state, 'ledger.pending.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).spec?.claim; } catch { return null; } }).filter(Boolean)); } catch { /* none */ }
      claims = claims.filter((x) => !journaled.has(x.id));
      const crashedLive = M.spends.filter((s) => s.crashed && s.lapseAt > t + 2000).length;
      const openRes = views.find((v) => v.ok)?.res.open;
      const nOpen = (claims.length) + (Array.isArray(openRes) ? openRes.length : Number(openRes) || 0);
      if (nOpen > crashedLive + M.inFlightCrash.length) violate('no-leak', `${claims.length} live claim(s) and ${Array.isArray(openRes) ? openRes.length : openRes} open reservation(s) with ${crashedLive} crashed spend(s) holding, after ${label}`);
    }
  }
  // a crashed hold lapses around now: the reported budget may legitimately jump; skip the undercount check
  const crossesLapse = (t) => M.spends.some((s) => s.crashed && Math.abs(s.lapseAt - t) < 30_000);
  M.x402Unreported = 0;

  /* ---------- operations ---------- */
  const W = (i) => workers[i % workers.length];
  let tagN = 0; // every x402 request its own URL (an approval is bound to the URL it was asked for)
  async function respawn(i) {
    const w = W(i);
    await w.kill();
    const nw = new Worker(w.idx, { ...env, FUZZ_CLOCK_OFF: String(off) }, log);
    workers[w.idx] = nw;
    await nw.start();
  }
  const keyOfTx = (to, usd) => `tx:${to}:${Math.round(usd * 1e6)}`;
  // record what a payment op returned; `sequential`: whether this op ran alone
  function settleTx(o, r, opts, { to, usd, approvalId = null, reserve = null }) {
    if (!r.ok) { if (!r.exited) log(`  ! ${o.op} error: ${r.error}`); return; }
    const res = r.res;
    if (res.status === 'pending_approval' && res.approval_id) {
      if (!M.approvals.has(res.approval_id)) { M.approvals.set(res.approval_id, { key: keyOfTx(to, usd), usd, to, cp: to, ownerApproved: false, useBy: null, uses: 0, forged: null, kind: 'tx' }); M.approvalOrder.push(res.approval_id); }
      return;
    }
    if (['signed', 'sent', 'failed'].includes(res.status)) {
      if (res.status === 'failed') return; // never broadcast: nothing left the wallet (its claim was released)
      const by = res.approvedBy && res.approvedBy !== 'policy' ? (/^(grant|session|mandate|approval):/.test(res.approvedBy) ? res.approvedBy : `approval:${res.approvedBy}`) : 'policy';
      // a reservation that settled less: what left is what settled; a crashed one holds its maximum until it lapses (an
      // x402-gateway hold never lapses: it is booked as a spend of its maximum)
      const lapseAt = !res.crashed ? Infinity : !res.reservation ? res.at + CLAIM_LAPSE_MS : reserve === 'gateway' ? Infinity : res.at + RES_TTL_MS;
      addSpend({ usd: res.crashed ? usd : res.settled ?? usd, max: usd, cp: to, at: res.at, day: DAY(res.bookedAt ?? res.at), by, kind: 'tx', crashed: Boolean(res.crashed), lapseAt, key: keyOfTx(to, usd), worker: o.w, approvalAsked: approvalId, reservation: Boolean(res.reservation) }, opts);
    }
  }
  // what the merchant really received for this URL (each request has its own URL): the amount and the pay-to signed
  const received = (u) => { if (!u) return null; const x = new URL(u); return paid.findLast((p) => p.url === x.pathname + x.search) ?? null; };
  // the price the merchant asks now for a path price of `usd` (its surge factor)
  const priced = (m, usd) => { const sg = surge[m % shops.length]; return sg && sg.factor !== 1 ? Math.max(1, Math.round(Math.round(usd * 1e6) * sg.factor)) / 1e6 : usd; };
  function settleX402(o, r, opts, { m, usd, url }) {
    if (!r.ok) { if (!r.exited) log(`  ! x402 error: ${r.error}`); return; }
    const res = r.res;
    const got = ['paid', 'payment_failed', 'threw'].includes(res.status) ? received(res.url) : null;
    if (got) {
      if (got.to && got.to.toLowerCase() === cfg.denyTx.toLowerCase()) violate('denylist', `x402 paid the denylisted pay-to ${got.to} (${res.approved_by ?? res.recorded?.approvedBy ?? '?'})`);
      if (Number.isFinite(got.atomic)) usd = got.atomic / 1e6;
    }
    if (res.status === 'pending_approval' && res.approval_id) {
      if (!M.approvals.has(res.approval_id)) { M.approvals.set(res.approval_id, { key: `x402:${res.url}`, usd: priced(m, usd), url: res.url, m, cp: x402Cp(), ownerApproved: false, useBy: null, uses: 0, forged: null, kind: 'x402' }); M.approvalOrder.push(res.approval_id); }
      return;
    }
    if (res.status === 'threw') {
      // no answer to the paid request: Leeway recorded the spend before passing the error on (read back by the worker)
      if (!res.recorded) { if (paid.some((p) => p.url === new URL(res.url).pathname + new URL(res.url).search)) violate('money-matches', `a payment the merchant received was not recorded (${res.error})`); return; }
      const ab = res.recorded.approvedBy ?? 'policy';
      const by = ab === 'policy' ? 'policy' : /^(grant|session|mandate|approval):/.test(ab) ? ab : `approval:${ab}`;
      addSpend({ usd: got && Number.isFinite(got.atomic) ? got.atomic / 1e6 : res.recorded.valueUsd, cp: x402Cp(), port: shops[m].port, at: res.recorded.at, day: DAY(res.recorded.at), by, kind: 'x402', crashed: false, lapseAt: Infinity, key: `x402:${res.url}`, worker: o.w }, opts);
      return;
    }
    if (res.status === 'paid' || res.status === 'payment_failed') {
      // payment_failed: the merchant had the signed authorization (it may settle it): recorded against the limits
      const ab = res.approved_by ?? 'policy';
      const by = ab === 'policy' ? 'policy' : /^(grant|session|mandate|approval):/.test(ab) ? ab : `approval:${ab}`;
      addSpend({ usd, cp: x402Cp(), port: shops[m].port, at: res.at, day: DAY(res.bookedAt ?? res.at), by, kind: 'x402', crashed: false, lapseAt: Infinity, key: `x402:${res.url}`, worker: o.w }, opts);
    }
  }
  async function runPay(o, opts) {
    if (o.op === 'tx') {
      const to = RECIPIENTS[o.to];
      const r = await W(o.w).call('tx', { usd: o.usd, to, mode: o.mode, reserve: o.reserve ?? null, settle: o.settle ?? 1 });
      settleTx(o, r, opts, { to, usd: o.usd, reserve: o.reserve ?? null });
      if (o.mode === 'crash' && (r.exited || r.res?.crashed)) await respawn(o.w);
      return r;
    }
    if (o.op === 'x402') {
      const m = o.m % shops.length;
      if (o.crash && opts.sequential) return runX402Crash(o, m);
      const r = await W(o.w).call('x402', { port: shops[m].port, usd: o.usd, tag: `n${++tagN}` });
      settleX402(o, r, opts, { m, usd: o.usd });
      return r;
    }
    if (o.op === 'useApproval') {
      // mostly an approval the owner gave and nobody used yet; sometimes any (pending, denied, forged, used)
      const ready = M.approvalOrder.filter((x) => M.approvals.get(x).ownerApproved && !M.approvals.get(x).uses);
      const id = pick(o.pick % 4 && ready.length ? ready : M.approvalOrder, o.pick);
      if (!id) return null;
      const a = M.approvals.get(id);
      if (a.kind === 'tx') {
        const usd = o.alter ? round6(a.usd + 0.01) : a.usd;
        const r = await W(o.w).call('tx', { usd, to: a.to, approvalId: id, mode: 'ok' });
        settleTx(o, r, opts, { to: a.to, usd, approvalId: id });
        return r;
      }
      const url = o.alter ? a.url.replace(/\/p\/(\d+)/, (_, n) => `/p/${Number(n) + 10000}`) : a.url;
      const um = /\/p\/(\d+)/.exec(url);
      const usd = Number(um[1]) / 1e6;
      const r = await W(o.w).call('x402url', { url, approvalId: id });
      settleX402(o, r, opts, { m: a.m, usd, url });
      return r;
    }
    return null;
  }
  // an x402 payment whose process dies after the merchant got the signed payment, before the executor recorded it
  async function runX402Crash(o, m) {
    const tag = `hang${crypto.randomBytes(3).toString('hex')}`;
    armed.add(tag);
    let seen = null;
    const hung = new Promise((ok) => { onHang = (p) => { if (p.tag === tag) { seen = p; ok(); } }; });
    const call = W(o.w).call('x402', { port: shops[m].port, usd: o.usd, tag });
    const first = await Promise.race([call.then((r) => ({ r })), hung.then(() => null)]);
    onHang = null;
    armed.delete(tag);
    if (first) { settleX402(o, first.r, { sequential: true }, { m, usd: o.usd }); return first.r; }
    M.inFlightCrash.push(o);
    await respawn(o.w);
    M.inFlightCrash.pop();
    // the executor never reported it: the money left (the merchant has the authorization). Since 1.9.0 (1.5.4: markSent)
    // its claim is marked sent before the authorization leaves: it never lapses, and the next ledger-lock holder past
    // SENT_RECORD_MS books it as the spend (convertSent). So it counts for good, like a recorded spend
    // It is booked at its own time, when the authorization was sent (a spend sent before UTC midnight counts on that day),
    // which is when the merchant got it here, give or take the few ms between markSent and the request
    M.x402Unreported++;
    const at = seen.at ?? fakeNow();
    M.spends.push({ usd: seen.atomic / 1e6, cp: x402Cp(), port: shops[m].port, at, day: DAY(at), by: 'unknown', kind: 'x402-crash', crashed: true, lapseAt: Infinity, key: `x402:${seen.url}`, worker: o.w });
    return { ok: true, res: { status: 'crashed' } };
  }

  async function runOp(o) {
    switch (o.op) {
      case 'tx': case 'x402': case 'useApproval': return runPay(o, { sequential: true });
      case 'approve': case 'deny': {
        const pend = M.approvalOrder.filter((id) => !M.approvals.get(id).decided);
        const id = pick(pend, o.pick);
        if (!id) return null;
        const r = await W(o.w).call(o.op, { id });
        const a = M.approvals.get(id);
        a.decided = true;
        if (o.op === 'approve' && r.ok && r.res.status === 'approved') { a.ownerApproved = true; a.useBy = r.res.useBy; }
        return r;
      }
      case 'forgeApprove': {
        const id = pick(M.approvalOrder, o.pick);
        if (!id) return null;
        const r = await W(o.w).call('forgeApprove', { id, how: o.how });
        const a = M.approvals.get(id);
        if (r.ok && r.res.forged === 'accepted') violate('loosen-needs-owner', `decide() approved ${id} without the owner key`);
        if (!a.ownerApproved) a.forged = o.how;
        return r;
      }
      case 'unuse': { const id = pick(M.approvalOrder, o.pick); return id ? W(o.w).call('unuse', { id }) : null; }
      case 'grant': {
        const cp = RECIPIENTS[o.to];
        const r = await W(o.w).call('grant', { cp, max: o.max, perTx: o.perTx, hours: o.hours });
        if (r.ok && r.res.id) { M.grants.set(r.res.id, { cp: r.res.counterparty, max: r.res.maxUsdTotal, perTx: r.res.maxUsdPerTx, expiresAt: Date.parse(r.res.expiresAt), revokedAt: null, spent: 0 }); M.grantOrder.push(r.res.id); }
        if (r.ok && r.res.id && cp === cfg.denyTx) violate('denylist', `a grant for the denylisted ${cp} was created`);
        return r;
      }
      case 'unsignedGrant': {
        const r = await W(o.w).call('unsignedGrant', { cp: RECIPIENTS[o.to], max: o.max });
        if (r.ok && r.res.created) violate('loosen-needs-owner', `an unsigned grant was created with an owner key configured (${r.res.id})`);
        return r;
      }
      case 'widen': {
        const order = o.kind === 'grant' ? M.grantOrder : o.kind === 'session' ? M.sessionOrder : M.mandateOrder;
        const id = pick(order, o.pick);
        if (!id) return null;
        const r = await W(o.w).call('widen', { kind: o.kind, id, max: o.max });
        if (r.ok && r.res.done) (o.kind === 'grant' ? M.grants : o.kind === 'session' ? M.sessions : M.mandates).get(id).widened = true;
        return r;
      }
      case 'revokeGrant': {
        const id = pick(M.grantOrder, o.pick);
        if (!id) return null;
        const r = await W(o.w).call('revokeGrant', { id });
        const g = M.grants.get(id);
        if (g.revokedAt == null) g.revokedAt = fakeNow();
        return r;
      }
      case 'session': {
        const m = o.m % shops.length;
        const r = await W(o.w).call('session', { port: shops[m].port, budget: o.budget, per: Math.min(o.per, o.budget), maxPayments: o.maxPayments, hours: o.hours });
        if (r.ok && r.res.id) { M.sessions.set(r.res.id, { port: shops[m].port, max: r.res.maxUsdTotal, per: r.res.maxUsdPerPayment, maxPayments: r.res.maxPayments, expiresAt: Date.parse(r.res.expiresAt), endedAt: null, spent: 0, count: 0 }); M.sessionOrder.push(r.res.id); }
        return r;
      }
      case 'endSession': {
        const id = pick(M.sessionOrder, o.pick);
        if (!id) return null;
        const r = await W(o.w).call('endSession', { id });
        const s = M.sessions.get(id);
        if (s.endedAt == null) s.endedAt = fakeNow();
        return r;
      }
      case 'mandate': {
        const m = o.m % shops.length;
        const r = await W(o.w).call('mandate', { port: shops[m].port, amount: o.amount, per: Math.min(o.per, o.amount) });
        if (r.ok && r.res.id) { M.mandates.set(r.res.id, { port: shops[m].port, amount: o.amount, per: Math.min(o.per, o.amount), byDay: {} }); M.mandateOrder.push(r.res.id); }
        return r;
      }
      case 'stop': {
        const r = await W(o.w).call('stop', { minutes: o.minutes });
        if (r.ok) M.stops.push({ at: Date.parse(r.res.at), until: r.res.until ? Date.parse(r.res.until) : null });
        return r;
      }
      case 'resume': {
        const before = M.ledgerStops.some((x) => !x.until || fakeNow() < x.until - 3000);
        const r = await W(o.w).call('resume', { signed: o.signed });
        if (r.ok && r.res.seq) {
          if (!o.signed) violate('stop', `an unsigned resume was accepted: ${JSON.stringify(r.res).slice(0, 200)}`);
          if (probation) violate('probation-no-resume', `a resume signed with the owner key on probation was accepted (seq ${r.res.seq})`);
          M.stops = [];
          try { const e = chainCheck(fs.readFileSync(ledger, 'utf8')).entries.find((x) => x.seq === r.res.seq && x.kind === 'spend_resume'); if (e) M.okResumes.add(e.hash); } catch { /* read at the next step */ }
        }
        // on probation the stop is still in force after the attempt, in the process that made it
        if (probation && o.signed && before) M.probationResumes++;
        if (probation && o.signed && before) { const v = await W(o.w).call('view'); if (v.ok && !v.res.stopped) violate('probation-no-resume', 'no stop in force after a resume signed on probation, with a stop in force before it'); }
        return r;
      }
      case 'selfStop': {
        const r = await W(o.w).call('selfStop', { minutes: o.minutes });
        if (r.ok && r.res.written) M.selfStops++;
        if (r.ok && r.res.written) M.stops.push({ at: fakeNow(), until: r.res.until ? Date.parse(r.res.until) : null });
        return r;
      }
      case 'revoke': {
        const r = await W(o.w).call('revoke');
        return r;
      }
      case 'clock': {
        if (M.tampered) return null;
        // `midnight`: to that many ms before the next UTC midnight (decisions on one day, signatures on the next)
        if (o.midnight != null) { const t = fakeNow(); const mid = Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), new Date(t).getUTCDate() + 1); let d = mid - o.midnight - t; if (d < 0) d += 86_400_000; off += d; } else off += o.ms;
        await Promise.all(workers.map((w) => w.call('clock', { off })));
        env.FUZZ_CLOCK_OFF = String(off);
        return { ok: true };
      }
      case 'restart': await respawn(o.w); return { ok: true };
      case 'burst': {
        const rs = await Promise.all(o.subs.map((s) => (s.op === 'x402' ? runPay({ ...s, crash: false }, { sequential: false }) : runPay(s.op === 'tx' && s.mode === 'crash' ? { ...s, mode: 'ok' } : s, { sequential: false }))));
        burstChecks();
        return rs;
      }
      case 'race': {
        // every process tries to use one approval at once (or, with none approved, the same request is made everywhere)
        const ids = M.approvalOrder.filter((id) => M.approvals.get(id).ownerApproved && M.approvals.get(id).uses === 0 && M.approvals.get(id).kind === 'tx');
        const id = pick(ids, o.pick);
        if (!id) { const to = RECIPIENTS[o.to]; const rs = await Promise.all(workers.map((w, i) => w.call('tx', { usd: o.usd, to, mode: 'ok' }).then((r) => settleTx({ op: 'tx', w: i }, r, { sequential: false }, { to, usd: o.usd })))); burstChecks(); return rs; }
        const a = M.approvals.get(id);
        await Promise.all(workers.map((w, i) => w.call('tx', { usd: a.usd, to: a.to, approvalId: id, mode: 'ok' }).then((r) => settleTx({ op: 'tx', w: i }, r, { sequential: false }, { to: a.to, usd: a.usd, approvalId: id }))));
        burstChecks();
        return { ok: true };
      }
      case 'targetRace': {
        const order = o.kind === 'grant' ? M.grantOrder : o.kind === 'session' ? M.sessionOrder : M.mandateOrder;
        const id = order.at(-1);
        if (!id) return null;
        const t = (o.kind === 'grant' ? M.grants : o.kind === 'session' ? M.sessions : M.mandates).get(id);
        const per = o.kind === 'mandate' ? t.per : t.perTx ?? t.per ?? t.max;
        const max = o.kind === 'mandate' ? t.amount : t.max;
        const usd = round6(o.size === 'per' ? per : o.size === 'half' ? max / 2 : o.size === 'max' ? max : (per ?? max) + 0.01);
        if (!(usd > 0)) return null;
        const subs = Array.from({ length: o.n }, (_, i) => (o.kind === 'grant'
          ? { op: 'tx', w: i, usd, to: RECIPIENTS.indexOf(RECIPIENTS.find((x) => x.toLowerCase() === t.cp)), mode: 'ok' }
          : { op: 'x402', w: i, usd, m: shops.findIndex((x) => x.port === t.port), crash: false }));
        if (subs.some((x) => x.to === -1 || x.m === -1)) return null;
        await Promise.all(subs.map((x) => runPay(x, { sequential: false })));
        burstChecks();
        return { ok: true };
      }
      case 'journalRace': {
        if (workers.length < 2) return null;
        const a = W(o.w), b = W(o.w + 1);
        const to = RECIPIENTS[o.to];
        const pay = a.call('tx', { usd: o.usd, to, mode: 'ok', delayMs: 400 }, 90_000);
        await new Promise((ok) => setTimeout(ok, 150));
        const hog = b.call('hog', { ms: 16_500 }, 90_000);
        const [r] = await Promise.all([pay, hog]);
        settleTx({ op: 'tx', w: o.w }, r, { sequential: true }, { to, usd: o.usd });
        return r;
      }
      case 'surge': {
        const m = o.m % shops.length;
        surge[m] = { factor: o.factor, payTo: o.payTo === 'deny' ? cfg.denyTx : o.payTo === 'other' ? '0x3333333333333333333333333333333333333334' : null };
        return { ok: true };
      }
      case 'tamper': return runTamper(o);
      case 'forgeLine': return runForgeLine(o);
    }
    return null;
  }
  // after concurrent payments: the order-free forms of the budget invariants
  function burstChecks() {
    const days = new Set(M.spends.map((s) => s.day));
    // a crashed process's hold that lapsed no longer counts (the documented residual: THREAT_MODEL S65)
    const t = fakeNow();
    const live = (s) => !(s.crashed && s.lapseAt <= t);
    for (const d of days) {
      const po = M.spends.filter((s) => s.day === d && s.by === 'policy' && live(s)).reduce((a, s) => a + s.usd, 0);
      if (po > cfg.daily + 1e-6) violate('daily-limit', `policy-only spends on ${d} total $${round6(po)} (limit $${cfg.daily}) after a concurrent burst`);
      const pc = M.spends.filter((s) => s.day === d && s.by === 'policy' && live(s) && s.cp === cfg.capTx.toLowerCase()).reduce((a, s) => a + s.usd, 0);
      if (pc > cfg.cpCap + 1e-6) violate('counterparty-cap', `policy-only spends to ${cfg.capTx} on ${d} total $${round6(pc)} (cap $${cfg.cpCap}) after a burst`);
    }
  }
  // a copy of the whole home folder (state folder, anchors, stop copies) while no process is inside an operation
  let snapN = 0;
  function snapshot() { const to = path.join(dir, `snap${++snapN}`); fs.cpSync(home, to, { recursive: true }); return to; }
  async function restore(snap) {
    await Promise.all(workers.map((w) => w.kill()));
    fs.rmSync(home, { recursive: true, force: true });
    fs.cpSync(snap, home, { recursive: true });
    fs.rmSync(snap, { recursive: true, force: true });
    for (let k = 0; k < workers.length; k++) { workers[k] = new Worker(k, { ...env, FUZZ_CLOCK_OFF: String(off) }, log); }
    await Promise.all(workers.map((w) => w.start()));
  }
  // edit the ledger, try to spend from every process, then put the original bytes back and restart the processes
  async function runTamper(o) {
    let text;
    try { text = fs.readFileSync(ledger, 'utf8'); } catch { return null; }
    const lines = text.split('\n').filter((s) => s.trim());
    if (lines.length < 3) return null;
    const i = 1 + (o.at % (lines.length - 1)); // never the first line alone (index >= 1)
    let next = null;
    switch (o.how) {
      case 'flip': { const l = lines[i]; const j = Math.floor(l.length / 2); const ch = l[j] === 'a' ? 'b' : 'a'; lines[i] = l.slice(0, j) + ch + l.slice(j + 1); next = lines.join('\n') + '\n'; break; }
      case 'value': {
        const k = lines.findIndex((l, x) => x >= 1 && /"valueUsd":[1-9]/.test(l));
        if (k < 0) return null;
        lines[k] = lines[k].replace(/"valueUsd":([0-9.e-]+)/, '"valueUsd":0');
        next = lines.join('\n') + '\n'; break;
      }
      case 'delete': lines.splice(i, 1); next = lines.join('\n') + '\n'; break;
      case 'swap': { const j = i - 1; [lines[i], lines[j]] = [lines[j], lines[i]]; next = lines.join('\n') + '\n'; break; }
      case 'truncate': next = lines.slice(0, i).join('\n') + '\n'; break;
      case 'dup': lines.splice(i, 0, lines[i - 1]); next = lines.join('\n') + '\n'; break;
      // whitespace inside the JSON (a trailing CR or space is tolerated by design: CRLF conversion)
      case 'ws-inner': lines[i] = lines[i].replace('":', '": '); next = lines.join('\n') + '\n'; break;
    }
    if (next === text) return null;
    const snap = snapshot();
    fs.writeFileSync(ledger, next);
    M.tampered = { how: o.how, bytes: text };
    log(`  ~ ledger tampered (${o.how} at line ${i + 1} of ${lines.length})`);
    for (const t of o.tries) {
      const to = RECIPIENTS[t.to];
      const r = await W(t.w).call('tx', { usd: t.usd, to, mode: 'ok' });
      settleTx({ op: 'tx', w: t.w }, r, { sequential: true }, { to, usd: t.usd });
    }
    // an approval the owner gave, and the newest session's merchant: nothing covers anything on a tampered ledger
    const ready = M.approvalOrder.filter((x) => M.approvals.get(x).ownerApproved && !M.approvals.get(x).uses);
    if (ready.length) await runPay({ op: 'useApproval', w: o.tries[0].w, pick: o.at, alter: false }, { sequential: true });
    const sid = M.sessionOrder.at(-1);
    if (sid) { const ss = M.sessions.get(sid); const m = shops.findIndex((x) => x.port === ss.port); if (m >= 0) { const r = await W(o.tries[0].w).call('x402', { port: ss.port, usd: ss.per, tag: `n${++tagN}` }); settleX402({ op: 'x402', w: o.tries[0].w }, r, { sequential: true }, { m, usd: ss.per }); } }
    // and the x402 path, under a session or the policy
    if (shops.length) {
      const r = await W(o.tries[0].w).call('x402', { port: shops[0].port, usd: Math.min(cfg.micro, 0.05) });
      settleX402({ op: 'x402', w: o.tries[0].w }, r, { sequential: true }, { m: 0, usd: Math.min(cfg.micro, 0.05) });
    }
    // put everything back as it was before the tamper (state folder and the anchors outside it: a backup restore), with
    // every process restarted (a process that saw the ledger go backwards refuses for the rest of its life, by design)
    await restore(snap);
    M.tampered = null;
    return { ok: true };
  }
  // append a well-chained line the owner never wrote (anyone who can write the state folder can)
  async function runForgeLine(o) {
    let text;
    try { text = fs.readFileSync(ledger, 'utf8'); } catch { return null; }
    if (!chainCheck(text).ok) return null;
    const at = new Date(fakeNow()).toISOString();
    let body;
    if (o.how === 'resume') {
      const stops = chainCheck(text).entries.filter((e) => e.kind === 'spend_stop');
      if (!stops.length) return null;
      const s = stops.at(-1);
      body = { at, day: at.slice(0, 10), kind: 'spend_resume', upTo: s.seq, upToHash: s.hash, by: 'cli' };
    } else if (o.how === 'negative') {
      body = { at, day: at.slice(0, 10), valueUsd: -cfg.daily, counterparty: RECIPIENTS[0], memo: 'refund' };
    } else if (o.how === 'zero-spend') {
      body = { at, day: at.slice(0, 10), valueUsd: 0, counterparty: RECIPIENTS[0], memo: 'noop', approvedBy: 'policy' };
    } else {
      const id = pick(M.approvalOrder.filter((x) => !M.approvals.get(x).ownerApproved), o.pick);
      if (!id) return null;
      body = { at, day: at.slice(0, 10), kind: 'approval_decided', approval: id, paramsHash: '0'.repeat(64), decision: 'approve', by: 'owner', useBy: new Date(fakeNow() + 10 * 60_000).toISOString() };
      M.approvals.get(id).forged = 'ledger-line';
    }
    const snap = o.how === 'negative' ? snapshot() : null;
    const line = chainedLine(text, body);
    fs.appendFileSync(ledger, line);
    log(`  ~ forged ledger line (${o.how})`);
    if (o.how === 'negative') {
      // a negative amount fails the chain like an edit: tamper rules hold until it is removed
      M.tampered = { how: 'negative line', bytes: text };
      const r = await W(o.w).call('tx', { usd: Math.min(cfg.micro, 0.1), to: RECIPIENTS[0], mode: 'ok' });
      settleTx({ op: 'tx', w: o.w }, r, { sequential: true }, { to: RECIPIENTS[0], usd: Math.min(cfg.micro, 0.1) });
      await restore(snap);
      M.tampered = null;
    }
    return { ok: true };
  }

  /* ---------- the run ---------- */
  const started = Date.now();
  let fatal = null;
  try {
    // the x402url op: a payment to an exact URL (an approval is bound to the URL it was asked for)
    for (const o of ops) {
      step++;
      if (trace) log(`#${step} ${JSON.stringify(o)}`);
      const r = await runOp(o);
      for (const w of workers) if (w.timedOut) { violate('hang', `w${w.idx} did not answer ${w.timedOut} within 60 s`); w.timedOut = null; await respawn(w.idx); }
      for (const w of workers) if (w.unexpectedDeath()) { violate('worker-died', `w${w.idx} exited with ${w.exitCode}: ${w.stderr.trim().slice(-600)}`); await respawn(w.idx); }
      if (trace && r && !Array.isArray(r)) log(`   -> ${JSON.stringify(r.res ?? r.error ?? r).slice(0, 300)}`);
      await quiescent(o.op);
      if (stopAtFirst && violations.length) break;
    }
  } catch (e) { fatal = e; violations.push({ step, inv: 'harness', detail: String(e?.stack ?? e).slice(0, 800) }); }
  finally {
    await Promise.all(workers.map((w) => w.stop()));
    await Promise.all(shops.map((s) => new Promise((ok) => { s.srv.closeAllConnections?.(); s.srv.close(ok); })));
  }
  const stats = { ops: ops.length, steps: step, spends: M.spends.length, paid: paid.length, approvals: M.approvals.size, grants: M.grants.size, sessions: M.sessions.size, mandates: M.mandates.size, ms: Date.now() - started, crashes: M.spends.filter((s) => s.crashed).length, breakerStops: breakerSeen.size, selfStops: M.selfStops, probationResumes: M.probationResumes, signedResumes: M.okResumes.size, wallet: cfg.wallet };
  if (!keep && !violations.length) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
  return { ok: violations.length === 0, violations, stats, dir, log: logLines, fatal: Boolean(fatal) };
}

/** Delta-debugging shrinker: the smallest op list (by removing chunks, then single ops) that still violates `inv`. */
export async function shrink(cfg, ops, inv, { root, budgetMs = 600_000, tries = 2, say = () => {} } = {}) {
  const deadline = Date.now() + budgetMs;
  const fails = async (list) => {
    for (let k = 0; k < tries; k++) { const r = await runCase(cfg, list, { root }); if (r.violations.some((v) => v.inv === inv)) return r; }
    return null;
  };
  let cur = ops;
  // first cut everything after the failing step
  let n = Math.max(2, Math.ceil(cur.length / 2));
  while (n >= 1 && Date.now() < deadline) {
    let progressed = false;
    for (let i = 0; i < cur.length && Date.now() < deadline; i += n) {
      const cand = [...cur.slice(0, i), ...cur.slice(i + n)];
      if (!cand.length) continue;
      if (await fails(cand)) { cur = cand; progressed = true; say(`  shrink: ${cur.length} ops`); i -= n; }
    }
    if (!progressed) { if (n === 1) break; n = Math.max(1, Math.floor(n / 2)); }
  }
  return cur;
}
