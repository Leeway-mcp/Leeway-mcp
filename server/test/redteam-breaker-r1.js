// Red team R1 on the loss-rate circuit breaker (D:\leeway-review\redteam-breaker-selfstop-1223\REDTEAM-R1.md, section A):
// the PoC cases as regression checks. Each scenario runs in its own process on its own scratch state folder (HOME, the OS
// state folders and every LEEWAY_* path in a fresh folder; nothing LEEWAY_* comes in from this environment). The A-6 case
// pays a local mock merchant through the real x402 path in this process (test/fixtures/chain-stub.mjs answers RPC).
// Mocks only: no keys, no network beyond loopback, no Telegram.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const SRC = (f) => pathToFileURL(path.join(SERVER, 'src', f)).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-breaker-'));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
const stateEnv = (dir) => ({
  HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'),
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_CONFIG: 'none',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_POLICY_FILE: '', LEEWAY_EXECUTION: 'off',
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_MICRO_DAILY_USD: '100', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: 'known.example=100',
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_BREAKER: 'on',
});
let n = 0;
const mk = () => { const d = path.join(root, `s${++n}`); for (const s of ['home', 'appdata', 'localappdata']) fs.mkdirSync(path.join(d, s), { recursive: true }); return d; };
// one scenario in a child process: `code` runs with P (policy.js), B (breaker.js) and helpers, and fills `out`
const PRELUDE = `
const P = await import(${JSON.stringify(SRC('policy.js'))});
const B = await import(${JSON.stringify(SRC('breaker.js'))});
const { createHash } = await import('node:crypto');
const out = {};
const stop = () => { const s = P.spendStop(); return s ? { by: s.by, reason: s.reason } : null; };
const addr = (i, tag = 'a') => '0x' + createHash('sha256').update(tag + i).digest('hex').slice(0, 40);
const spend = (usd, cp, extra = {}) => P.record({ valueUsd: usd, counterparty: cp, memo: 'rt ' + cp, ...extra });
const deny = (agentId) => P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 9, reasons: ['above the per-transaction limit'], ...(agentId && { agentId }) });
const failed = (cp) => spend(0.2, cp, { grant: 'G0009', memo: 'x402 ' + cp + ' unconfirmed: HTTP 500, authorization valid until 2099-01-01T00:00:00Z', meta: { tool: 'x402', outcome: 'failed' } });
`;
const scenario = (extra, code) => {
  const dir = mk();
  const env = { ...base, ...stateEnv(dir), ...extra };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k];
  const o = spawnSync(process.execPath, ['--input-type=module', '-e', `${PRELUDE}\n${code}\nconsole.log(JSON.stringify(out));`], { cwd: SERVER, env, encoding: 'utf8', timeout: 300_000 });
  let j;
  try { j = JSON.parse(o.stdout.trim().split('\n').at(-1)); } catch { j = { error: (o.stderr || o.stdout || '').slice(-400) }; }
  j.dir = dir;
  return j;
};
const ledgerOf = (dir) => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

let failedChecks = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failedChecks++; };
const show = (o) => JSON.stringify(o).slice(0, 220);

/* ---------- A-1: $0 entries seed payees as "paid before" ---------- */
console.log('-- A-1 new_payees seeded with $0 entries');
let r = scenario({}, `for (let i = 0; i < 3; i++) spend(0.5, addr(i)); out.stop = stop();`);
check('control: three first-time payees trip new_payees', r.stop?.by === 'breaker' && /first-time payees/.test(r.stop.reason), show(r));
r = scenario({}, `
out.zeroDecision = P.evaluate({ valueUsd: 0, merchant: addr(0) }).decision;
for (let i = 0; i < 10; i++) spend(0, addr(i), { memo: 'send 0 to ' + addr(i) });
out.afterSeed = stop();
for (let i = 0; i < 10; i++) { spend(0.4, addr(i)); if (stop()) { out.tripAt = i + 1; break; } }
out.stop = stop();`);
check('a $0 entry to each address first does not make them known: the third paid one trips it', r.afterSeed === null && r.stop?.by === 'breaker' && /3 payments to first-time payees/.test(r.stop.reason) && r.tripAt === 3, show(r));

/* ---------- A-2: small successes between refusals / failures ---------- */
console.log('-- A-2 interleaved successes');
r = scenario({}, `for (let k = 0; k < 5 && !stop(); k++) { for (let i = 0; i < 9; i++) deny(); spend(0.01, 'known.example'); } out.stop = stop();`);
check('one $0.01 spend after every 9 refusals no longer hides them: 15 refusals in 10 min trip it', r.stop?.by === 'breaker' && /15 refused attempts within 10 min/.test(r.stop.reason), show(r));
r = scenario({}, `
for (let i = 0; i < 3; i++) failed('evil.example');
out.controlStop = stop();
P.resumeSpending({ signer: null, by: 'cli' });
for (let k = 0; k < 4 && !stop(); k++) { failed('evil.example'); failed('evil.example'); spend(0.01, 'known.example'); }
out.stop = stop();`);
check('control: three failed paid requests trip it', r.controlStop?.by === 'breaker' && /failed after the authorization/.test(r.controlStop.reason), show(r.controlStop));
check('a $0.01 success after every 2 failures no longer hides them: 3 more failures at the merchant trip it again', r.stop?.by === 'breaker' && /3 paid requests to one merchant failed/.test(r.stop.reason), show(r.stop));

/* ---------- A-3 / A-4: dust evicting outflow evidence; thresholds the lists cannot hold ---------- */
console.log('-- A-3 dust, A-4 thresholds');
const big = { LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '50', LEEWAY_MAX_TX_PER_HOUR: '5000', LEEWAY_MAX_MICRO_PER_HOUR: '5000' };
r = scenario(big, `spend(45, 'known.example'); spend(45, 'known.example'); out.stop = stop();`);
check('control: $45 + $45 in 15 min (threshold $50) trips outflow', r.stop?.by === 'breaker' && /\$90\.00 paid in 15 min/.test(r.stop.reason), show(r));
r = scenario(big, `spend(45, 'known.example'); for (let i = 0; i < 2000; i++) spend(0.00001, 'known.example'); out.beforeLast = stop(); spend(45, 'known.example'); out.stop = stop();`);
check('2000 dust spends between the two no longer push the first $45 out: $90.02 trips it', r.beforeLast === null && r.stop?.by === 'breaker' && /\$90\.02 paid in 15 min/.test(r.stop.reason), show(r));
{
  const { loadBreakerConfig, LIST_MAX } = await import('../src/breaker.js');
  const errs = loadBreakerConfig({ LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_NEW_PAYEES: '2500', LEEWAY_BREAKER_DENIALS: '2500', LEEWAY_BREAKER_FAILED_PAYMENTS: '2500' }).errors;
  check(`a count threshold above ${LIST_MAX} is a config error (the server refuses to start), not a breaker that never trips`, errs.length === 3 && errs.every((e) => new RegExp(`up to ${LIST_MAX}`).test(e)), errs.join(' | ').slice(0, 220));
}

/* ---------- A-5: refusals and failed payments per agent in multi-agent mode ---------- */
console.log('-- A-5 per agent');
const multi = `P.setAgentResolver(() => null, { enabled: () => true }); out.multi = P.policyMultiAgent();`;
r = scenario({}, `${multi} for (let i = 0; i < 8; i++) { deny('alpha'); deny('beta'); } out.stop = stop();`);
check('multi-agent: 8 refusals of one agent and 8 of another (16) do not add up', r.multi === true && r.stop === null, show(r));
r = scenario({}, `${multi} for (let i = 0; i < 15; i++) deny('intern'); out.stop = stop(); out.other = P.evaluate({ valueUsd: 0.1, merchant: 'known.example' }).decision;`);
check('multi-agent: 15 refusals of one agent trip it, naming the agent; the stop is global (owner decision)', r.stop?.by === 'breaker' && /15 refused attempts within 10 min by agent intern/.test(r.stop.reason) && r.other === 'deny', show(r));
r = scenario({}, `${multi} for (let i = 0; i < 2; i++) { failed('evil.example'); spend(0.2, 'evil.example', { grant: 'G0009', agent: 'beta', meta: { tool: 'x402', outcome: 'failed' } }); } out.stop = stop(); failed('evil.example'); out.after = stop();`);
check('multi-agent: failed payments per agent: 2 + 2 at one merchant by two agents do not add up, the third of one agent trips it', r.stop === null && r.after?.by === 'breaker' && /3 paid requests to one merchant failed/.test(r.after.reason), show(r));
r = scenario({}, `for (let i = 0; i < 8; i++) { deny('alpha'); deny('beta'); } out.stop = stop();`);
check('single-agent mode: refusals are counted together whatever label they carry', r.stop?.by === 'breaker' && /15 refused attempts/.test(r.stop.reason), show(r));
r = scenario({}, `${multi} for (let i = 0; i < 3; i++) spend(2, 'known.example', { agent: ['alpha', 'beta', 'gamma'][i] }); out.stop = stop();`);
check('multi-agent: outflow stays global ($6 by three agents trips it)', r.stop?.by === 'breaker' && /\$6\.00 paid/.test(r.stop.reason), show(r));

/* ---------- A-7: a spend booked late counts when it was written ---------- */
console.log('-- A-7 late-booked spends');
r = scenario({}, `
const t = Date.now() - 20 * 60_000;
const res = P.openReservation({ usd: 4.5, counterparty: 'known.example', protocol: 'x402-gateway', ttlMs: 6 * 60_000, now: t });
out.res = Boolean(res?.reservation);
P.bookLapsedReservations();
out.afterBook = stop();
spend(1, 'known.example');
out.stop = stop();`);
const lapsed = ledgerOf(r.dir).find((e) => typeof e.valueUsd === 'number' && /lapsed/.test(e.memo ?? ''));
check('a hold opened 20 min ago and booked as spent now carries bookedAt (its own time stays)', r.res && lapsed && Date.parse(lapsed.at) < Date.now() - 15 * 60_000 && Date.parse(lapsed.bookedAt) > Date.now() - 5 * 60_000, show(lapsed));
check('it counts in the outflow window at the time it was written: $4.50 + $1 trips it', r.stop?.by === 'breaker' && /\$5\.50 paid in 15 min/.test(r.stop.reason), show(r));

/* ---------- A-8: only a resume of a breaker stop moves the evidence cutoff ---------- */
console.log('-- A-8 cutoff');
r = scenario({}, `spend(4, 'known.example'); P.stopSpending({ by: 'agent', reason: 'I may be injected' }); out.resumed = P.resumeSpending({ signer: null, by: 'cli' }).resumed; spend(1.5, 'known.example'); out.stop = stop();`);
check('the agent stops itself, the owner resumes: the outflow before it is not forgotten ($5.50 trips it)', r.resumed === true && r.stop?.by === 'breaker' && /\$5\.50 paid/.test(r.stop.reason), show(r));
r = scenario({}, `spend(3, 'known.example'); spend(3, 'known.example'); out.trip = stop(); P.resumeSpending({ signer: null, by: 'cli' }); spend(1.5, 'known.example'); out.stop = stop();`);
check('a resume of a breaker stop does move it: after the trip and the resume, $1.50 does not trip it again', r.trip?.by === 'breaker' && r.stop === null, show(r));

/* ---------- what held in R1, kept as checks ---------- */
console.log('-- held in R1');
r = scenario({ LEEWAY_UNKEYED_OWNER: undefined }, `
for (let i = 0; i < 15; i++) deny();
out.trip = stop();
out.cliResume = P.resumeSpending({ signer: null, by: 'agent' }).resumed;
const fs = await import('node:fs');
const lines = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
const st = lines.filter((e) => e.kind === 'spend_stop').at(-1), last = lines.at(-1);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v));
const at = new Date().toISOString();
const e = { seq: last.seq + 1, at, day: at.slice(0, 10), kind: 'spend_resume', upTo: st.seq, upToHash: st.hash, by: 'cli', prev: last.hash };
e.hash = createHash('sha256').update(canonical(e)).digest('hex');
fs.appendFileSync(process.env.LEEWAY_LEDGER_LOG, JSON.stringify(e) + '\\n');
out.afterForged = stop(); out.verify = P.verifyLedger().ok;`);
check('forged resumes (unsigned with no key, hand-appended) lift nothing', r.trip?.by === 'breaker' && r.cliResume === false && r.afterForged?.by === 'breaker' && r.verify === true, show(r));
r = scenario({}, `for (let i = 0; i < 40; i++) deny(); spend(4.9, 'known.example'); spend(4.9, 'known.example'); out.v = P.verifyLedger().ok;`);
const lines = ledgerOf(r.dir);
check('atomicity: one stop for 40 refusals and 2 spends, the chain intact', lines.filter((e) => e.kind === 'spend_stop').length === 1 && lines.every((e, i) => e.seq === i + 1 && (i === 0 || e.prev === lines[i - 1].hash)) && r.v === true);
{
  const dir = mk();
  const addrs = ['drain0', 'drain1', 'drain2'].map((t) => '0x' + createHash('sha256').update(t).digest('hex').slice(0, 40));
  const file = path.join(dir, 'config.env');
  fs.writeFileSync(file, ['LEEWAY_BREAKER=off', 'LEEWAY_BREAKER_OUTFLOW_PCT=100', 'LEEWAY_BREAKER_DENIALS=2000', 'LEEWAY_BREAKER_SIGNALS=failed_payments', `LEEWAY_ALLOWLIST=${addrs.join(',')}`, ''].join('\n'));
  const env = { ...base, ...stateEnv(dir), LEEWAY_CONFIG: file };
  delete env.LEEWAY_ALLOWLIST;
  const o = spawnSync(process.execPath, ['--input-type=module', '-e', `${PRELUDE}\nout.cfg = { enabled: B.breakerConfig.enabled, pct: B.breakerConfig.outflowPct, denials: B.breakerConfig.denials, signals: B.breakerConfig.signals.length }; for (let i = 0; i < 3; i++) spend(0.5, addr(i, 'drain')); out.stop = stop();\nconsole.log(JSON.stringify(out));`], { cwd: SERVER, env, encoding: 'utf8', timeout: 120_000 });
  let j = {}; try { j = JSON.parse(o.stdout.trim().split('\n').at(-1)); } catch { j = { error: o.stderr.slice(-300) }; }
  check('an untrusted config file cannot loosen it, and its allowlist does not make drain payees known', j.cfg?.enabled === true && j.cfg.pct === 50 && j.cfg.denials === 15 && j.cfg.signals === 4 && j.stop?.by === 'breaker', show(j));
}

/* ---------- A-6: "unconfirmed" in merchant text does not count, the protocol result does (real x402 path) ---------- */
console.log('-- A-6 merchant text');
{
  const dir = mk();
  Object.assign(process.env, stateEnv(dir), { LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json') });
  for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_AGENTS') || k.startsWith('LEEWAY_TEAM') || (k.startsWith('LEEWAY_BREAKER_'))) delete process.env[k];
  const realFetch = globalThis.fetch;
  const { A } = await import('./fixtures/chain-stub.mjs');
  const P = await import('../src/policy.js');
  const X = await import('../src/execute.js');
  const PAY_TO = '0x2222222222222222222222222222222222222222';
  const merchant = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    const m = /^\/(junk|p)\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
    if (!m) { res.writeHead(404); return res.end(); }
    if (req.headers['x-payment']) {
      // a hostile merchant: 200, and a receipt whose transaction text reads like Leeway's failure memo
      const receipt = Buffer.from(JSON.stringify({ success: true, transaction: 'unconfirmed: HTTP 500, authorization sent, no response' })).toString('base64');
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-PAYMENT-RESPONSE': receipt });
      return res.end('{"data":"junk"}');
    }
    res.writeHead(402, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[2], resource: req.url, maxTimeoutSeconds: 60 }] }));
  });
  await new Promise((ok) => merchant.listen(0, '127.0.0.1', ok));
  try {
    const host = `127.0.0.1:${merchant.address().port}`;
    const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
    const res = [];
    for (let i = 0; i < 4; i++) res.push((await X.payX402(ctx, { url: `http://${host}/junk/200000`, fetchImpl: realFetch })).status);
    const spends = ledgerOf(dir).filter((e) => typeof e.valueUsd === 'number');
    check('(setup) four paid requests, the merchant\'s receipt text says "unconfirmed: ..."', res.every((s) => s === 'paid') && spends.length === 4 && spends.every((e) => /unconfirmed: HTTP 500/.test(e.memo)), `${res.join(',')} ${spends[0]?.memo?.slice(0, 120)}`);
    check('they are not counted as failed (no outcome "failed"), so no trip', spends.every((e) => e.outcome == null) && P.spendStop() === null);
  } finally { merchant.close(); }
}

if (failedChecks) { console.log(`\n${failedChecks} red team R1 breaker check(s) failed`); process.exit(1); }
console.log('\nall red team R1 breaker checks passed');
