// The loss-rate circuit breaker (docs/BREAKER.md, src/breaker.js): with LEEWAY_BREAKER=on, a spend or a refusal that
// pushes a signal over its threshold makes Leeway write a stop by `breaker` (the stop switch, docs/STOP.md) under the same
// ledger lock, tell the owner, and refuse every later spend in every process on the ledger until the owner resumes.
// Each signal trips it; just below a threshold does not; evidence from before the owner's resume does not trip it again;
// off (the default) never trips; a narrowed signal list is honoured; a keyed install resumes only with the owner key;
// a fresh process (a restart) still sees the stop; the owner hears about it on Telegram (a mock: test/fixtures/tg-mock.mjs).
// Offline: test/fixtures/chain-stub.mjs answers RPC, a local mock x402 merchant takes the payments. Every state path, HOME
// and the OS state folders point into a scratch folder.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock merchant is on 127.0.0.1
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
const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
const TG_MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-breaker-'));
const stateEnv = (dir) => ({
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_CONFIG: 'none',
  // HOME and the OS state folders too: nothing this suite runs may reach the real ~/.leeway-mcp
  HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'),
});
const mkdir = (dir) => { fs.mkdirSync(path.join(dir, 'home'), { recursive: true }); return dir; };
const dirA = mkdir(path.join(root, 'a'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_BREAKER') || k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_AGENTS') || k.startsWith('LEEWAY_TEAM')) delete process.env[k];
for (const k of ['LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_MANDATES']) delete process.env[k];
const ENV = {
  ...stateEnv(dirA),
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve', // parts 1-4: no owner key, the opt-out (part 7 tests the keyed default)
  LEEWAY_BREAKER: 'on',
  // a $10 daily limit: the outflow signal trips above $5.00 paid within 15 minutes
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_MICRO_DAILY_USD: '100', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: 'known.example=100', LEEWAY_POLICY_FILE: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dirA, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
};
Object.assign(process.env, ENV);

const realFetch = globalThis.fetch;
const { A } = await import('./fixtures/chain-stub.mjs');
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const B = await import('../src/breaker.js');
const C = await import('../src/configfile.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ledgerOf = (dir) => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const stopsOf = (dir) => ledgerOf(dir).filter((e) => e.kind === 'spend_stop');
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const appendByHand = (dir, body) => {
  const last = ledgerOf(dir).at(-1);
  const e = { seq: last.seq + 1, ...body, prev: last.hash };
  e.hash = createHash('sha256').update(canonical(e)).digest('hex');
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(e) + '\n');
  return e;
};
const node = (env, args, input = '') => spawnSync(process.execPath, args, { cwd: SERVER, env, encoding: 'utf8', input, timeout: 60_000 });
const cli = (env, ...args) => node(env, ['src/index.js', ...args]);
const ttyCli = (env, input, ...args) => node(env, ['--import', FAKE_TTY, 'src/index.js', ...args], input);
// a child process on a ledger: `code` runs with P (policy.js) and fills `out`
const runP = (env, code, pre = []) => {
  const o = node(env, [...pre, '--input-type=module', '-e', `const P = await import(${JSON.stringify(SRC('policy.js'))}); const out = {}; ${code}; console.log(JSON.stringify(out));`]);
  try { return JSON.parse(o.stdout.trim().split('\n').at(-1)); } catch { return { error: (o.stderr || o.stdout).slice(-400) }; }
};
const envFor = (dir, extra = {}) => {
  const e = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_BREAKER'))), ...stateEnv(dir), ...extra };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete e[k];
  return e;
};

const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchant = http.createServer((req, res) => {
  res.setHeader('Connection', 'close');
  const m = /^\/(p|fail)\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) {
    // /fail: the merchant takes the signed authorization and answers an error (the money may still be settled)
    if (m[1] === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":"upstream"}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}');
  }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[2], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const HOST = `127.0.0.1:${merchant.address().port}`;
const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (usd, route = 'p') => X.payX402(ctx, { url: `http://${HOST}/${route}/${Math.round(usd * 1e6)}`, fetchImpl: realFetch });
const MIN = 60_000;
const spend = (usd, cp = 'shop.example', extra = {}) => P.record({ valueUsd: usd, counterparty: cp, memo: `test ${cp}`, ...extra });
const deny = (reasons = ['above the per-transaction limit']) => P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 9, reasons });
const resume = () => P.resumeSpending({ signer: null, by: 'cli' });

try {
  let s = null;
  check('(setup) the breaker is on in this process, off by default elsewhere', B.breakerConfig.enabled === true && B.loadBreakerConfig({}).cfg.enabled === false);
  /* ---------- part 1: failed paid requests (x402, the real payment path; first, while the daily budget is untouched) ---------- */
  console.log('-- part 1: failed payments');
  const f1 = await pay(0.2, 'fail');
  const f2 = await pay(0.2, 'fail');
  check('(setup) a merchant that answers 500 after the payment: payment_failed, recorded as an unconfirmed spend', f1.status === 'payment_failed' && f2.status === 'payment_failed' && /unconfirmed: HTTP 500/.test(ledgerOf(dirA).filter((e) => typeof e.valueUsd === 'number').at(-1).memo), `${f1.status} ${f2.status} ${JSON.stringify(f1).slice(0, 300)}`);
  check('the failures carry outcome "failed" from the protocol result (not from merchant text)', ledgerOf(dirA).filter((e) => e.outcome === 'failed' && e.tool === 'x402').length === 2);
  check('two failed paid requests do not trip it (3 needed)', P.spendStop() === null);
  // two failures at each of two other merchants (as payX402 records them): counted per merchant, they do not add up
  for (const m of ['other1.example', 'other2.example']) for (let i = 0; i < 2; i++) spend(0.2, m, { grant: 'G0009', meta: { tool: 'x402', outcome: 'failed' } }); // under a grant: not a first-time payee
  check('failures at different merchants are counted per merchant: 2 + 2 + 2 do not trip it', P.spendStop() === null);
  const ok1 = await pay(0.2);
  check('(setup) a payment that goes through', ok1.status === 'paid', ok1.status);
  check('a payment that went through does not end the count (red team R1 A-2)', P.spendStop() === null);
  await pay(0.2, 'fail');
  s = P.spendStop();
  check('the third failed paid request to the same merchant within 30 min trips it, a success between them or not', s?.by === 'breaker' && /^circuit breaker: 3 paid requests to one merchant failed after the authorization was sent, within 30 min$/.test(s.reason) && stopsOf(dirA).at(-1).breaker?.signal === 'failed_payments', s?.reason);
  const b2 = await pay(0.2);
  check('the next payment is blocked', b2.status === 'blocked', b2.status);
  resume();
  /* ---------- part 2: outflow (more than 50% of the daily limit within 15 minutes) ---------- */
  console.log('-- part 2: outflow');
  const stops0 = stopsOf(dirA).length; // part 1's
  spend(4, 'shop.example', { now: Date.now() - 20 * MIN });
  spend(3, 'shop.example', { approval: 'ABCDEF' });
  spend(2); spend(2); spend(1);
  check('below the threshold: $5.00 paid in 15 min (a $4 spend 20 min ago and a $3 spend the owner approved do not count) is not above $5.00', P.spendStop() === null && stopsOf(dirA).length === stops0);
  check('below the threshold: payments are not stopped', (() => { const d = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); return d.decision !== 'deny' && !d.stopped; })());
  const cut = ledgerOf(dirA).filter((e) => e.kind === 'spend_resume').at(-1)?.seq ?? 0; // part 1 ended with a resume
  const counted = ledgerOf(dirA).filter((e) => e.seq > cut && typeof e.valueUsd === 'number' && !e.approval && Date.parse(e.at) > Date.now() - 15 * MIN).map((e) => e.seq);
  const trigger = spend(0.5);
  s = P.spendStop();
  const stopE = stopsOf(dirA).at(-1);
  check('one more $0.50 trips it: a stop by `breaker`, written right after the spend that crossed', s?.by === 'breaker' && stopE?.seq === trigger.seq + 1, JSON.stringify(s));
  check('the reason says what crossed which threshold', /^circuit breaker: \$5\.50 paid in 15 min, above \$5\.00 \(50% of the \$10\.00 daily limit\)$/.test(s?.reason ?? ''), s?.reason);
  check('the stop entry names the signal and its evidence (only the counted spends)', stopE?.breaker?.signal === 'outflow' && JSON.stringify(stopE.breaker.evidence) === JSON.stringify([...counted, trigger.seq]), JSON.stringify(stopE?.breaker));
  check('the stop is not timed: it holds until the owner resumes', s?.until === null);
  const ev = P.evaluate({ valueUsd: 0.2, merchant: HOST, x402: true, x402Host: HOST });
  check('the next decision is deny, naming the breaker', ev.decision === 'deny' && ev.stopped?.by === 'breaker' && /^spending is stopped \(breaker at /.test(ev.reasons[0]), ev.reasons[0]);
  const nSpends = ledgerOf(dirA).filter((e) => typeof e.valueUsd === 'number').length;
  const b1 = await pay(0.2);
  check('the next x402 payment is blocked and nothing is recorded as spent', b1.status === 'blocked' && /spending is stopped/.test(JSON.stringify(b1)) && ledgerOf(dirA).filter((e) => typeof e.valueUsd === 'number').length === nSpends, b1.status);
  const st = cli(envFor(dirA, { LEEWAY_BREAKER: 'on' }), 'stop', '--status', '--json');
  let sj = {}; try { sj = JSON.parse(st.stdout); } catch { /* checked below */ }
  check('a fresh process (a restart) sees the stop: `stop --status` exits 3, by breaker', st.status === 3 && sj.stop?.by === 'breaker', `${st.status} ${st.stdout.slice(0, 160)} ${st.stderr.slice(-160)}`);
  const offView = runP(envFor(dirA), `out.d = P.evaluate({ valueUsd: 0.2, merchant: 'shop.example' }); out.s = P.spendStop();`);
  check('a process with the breaker OFF on the same ledger still refuses: the stop is a ledger entry', offView.d?.decision === 'deny' && offView.s?.by === 'breaker', JSON.stringify(offView).slice(0, 200));
  for (let i = 0; i < 12; i++) deny();
  check('refusals while stopped write no second stop', stopsOf(dirA).length === stops0 + 1);
  const { doctor } = await import('../src/console.js');
  const lines = [];
  try { await doctor({ out: (l) => lines.push(String(l)) }); } catch (e) { lines.push(`threw ${e.message}`); }
  const brow = lines.find((l) => /circuit breaker/.test(l) && !/stop switch/.test(l)) ?? '';
  const srow = lines.find((l) => /stop switch/.test(l)) ?? '';
  check('doctor: a circuit breaker row with what trips it, and the ✗ stop switch row by breaker', /on: stops spending at >50% of the daily limit in 15 min/.test(brow) && /✗/.test(srow) && /by breaker/.test(srow), `${brow.slice(0, 140)} | ${srow.slice(0, 140)}`);

  const r = resume();
  check('the owner resumes (here: no owner key, the LEEWAY_UNKEYED_OWNER opt-out)', r.resumed === true && P.spendStop() === null, JSON.stringify(r).slice(0, 160));
  spend(0.5);
  check('after the resume, evidence the owner already saw does not trip it again', P.spendStop() === null && stopsOf(dirA).length === stops0 + 1);
  for (let i = 0; i < 12; i++) deny([`spending is stopped (cli at ${new Date().toISOString().slice(0, 16)} UTC): nothing is signed`]);
  check('refusals caused by a stop are not counted as refusals', P.spendStop() === null);
  spend(2.5); spend(2.5);
  s = P.spendStop();
  check('new outflow after the resume trips it again ($5.50 since the resume)', s?.by === 'breaker' && /\$5\.50 paid/.test(s.reason), s?.reason);
  resume();

  /* ---------- part 3: refusals within the window ---------- */
  console.log('-- part 3: denials');
  for (let i = 0; i < 5; i++) deny();
  spend(0.1);
  for (let i = 0; i < 9; i++) deny();
  check('14 refusals within 10 min do not trip it (15 needed)', P.spendStop() === null);
  deny();
  s = P.spendStop();
  check('the 15th refusal within 10 min trips it, a paid spend between them or not (red team R1 A-2)', s?.by === 'breaker' && /^circuit breaker: 15 refused attempts within 10 min$/.test(s.reason) && stopsOf(dirA).at(-1).breaker?.signal === 'denials', s?.reason);
  resume();

  /* ---------- part 4: payments to first-time payees ---------- */
  console.log('-- part 4: new payees');
  spend(0.1, 'fresh1.example'); spend(0.1, 'fresh2.example');
  spend(0.1, 'known.example'); // the owner's counterparty budgets name it
  spend(0.1, 'granted.example', { grant: 'G0001' }); // a grant the owner signed names it
  spend(0.1, 'approved.example', { approval: 'ABCDE1' }); // the owner approved it
  spend(0.1, 'fresh1.example'); // paid before
  spend(0, 'fresh3.example'); // a $0 entry: never makes a payee "paid before" (red team R1 A-1)
  check('two first-time payees, plus ones the owner configured, granted or approved, a repeat and a $0 entry, do not trip it (3 needed)', P.spendStop() === null);
  spend(0.1, 'fresh3.example');
  s = P.spendStop();
  check('the third first-time payee the agent chose on its own trips it (the $0 entry before it did not make it known)', s?.by === 'breaker' && /^circuit breaker: 3 payments to first-time payees within 60 min/.test(s.reason) && stopsOf(dirA).at(-1).breaker?.signal === 'new_payees', s?.reason);
  resume();

  check('the ledger verifies after every breaker stop and resume', P.verifyLedger().ok === true, JSON.stringify(P.verifyLedger()).slice(0, 160));
} finally { merchant.close(); }

/* ---------- part 5: off (the default) never trips ---------- */
console.log('-- part 5: LEEWAY_BREAKER off');
const dirO = mkdir(path.join(root, 'o'));
const off = runP(envFor(dirO, { LEEWAY_BREAKER: undefined }), `
for (let i = 0; i < 6; i++) P.record({ valueUsd: 2, counterparty: 'shop.example' });
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.1, counterparty: 'new' + i + '.example' });
for (let i = 0; i < 15; i++) P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 9, reasons: ['over'] });
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.1, counterparty: 'pay.example', memo: 'x402 pay.example unconfirmed: HTTP 500, authorization valid until 1' });
out.s = P.spendStop(); out.d = P.evaluate({ valueUsd: 0.2, merchant: 'shop.example' }).decision;`);
check('off: $12.40 in minutes, 5 first-time payees, 15 refusals and 4 failed payments write no stop', off.s === null && !stopsOf(dirO).length && off.d !== 'deny', JSON.stringify(off).slice(0, 200));
const offAgain = runP(envFor(dirO, { LEEWAY_BREAKER: 'off' }), `P.record({ valueUsd: 2, counterparty: 'shop.example' }); out.s = P.spendStop();`);
check('LEEWAY_BREAKER=off: the same', offAgain.s === null && !stopsOf(dirO).length);
const turnedOn = runP(envFor(dirO, { LEEWAY_BREAKER: 'on' }), `P.record({ valueUsd: 0.01, counterparty: 'shop.example' }); out.s = P.spendStop();`);
check('turned on later: the next spend trips it on the evidence already in the ledger (the windows are rebuilt from it)', turnedOn.s?.by === 'breaker' && /^circuit breaker: \$/.test(turnedOn.s.reason), JSON.stringify(turnedOn).slice(0, 200));

/* ---------- part 6: a narrowed signal list ---------- */
console.log('-- part 6: LEEWAY_BREAKER_SIGNALS');
const dirN = mkdir(path.join(root, 'n'));
const narrow = runP(envFor(dirN, { LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_SIGNALS: 'denials', LEEWAY_BREAKER_DENIALS: '4' }), `
for (let i = 0; i < 4; i++) P.record({ valueUsd: 2, counterparty: 'n' + i + '.example' });
out.afterSpends = P.spendStop();
for (let i = 0; i < 4; i++) { P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 9, reasons: ['over'] }); if (i === 1) P.record({ valueUsd: 0, counterparty: 'shop.example' }); }
out.afterDenials = P.spendStop();`);
check('signals=denials: $8 in minutes to 4 first-time payees does not trip it', narrow.afterSpends === null, JSON.stringify(narrow).slice(0, 200));
check('signals=denials, LEEWAY_BREAKER_DENIALS=4: 4 refusals in a row do (a $0 entry between them does not end the run)', narrow.afterDenials?.by === 'breaker' && /4 refused attempts/.test(narrow.afterDenials.reason), JSON.stringify(narrow.afterDenials));

/* ---------- part 7: across processes, with an owner key: only the owner resumes ---------- */
console.log('-- part 7: two processes, owner key');
const dirK = mkdir(path.join(root, 'k'));
const envK = envFor(dirK, { LEEWAY_BREAKER: 'on', LEEWAY_UNKEYED_OWNER: undefined });
const PASS = 'breaker owner passphrase';
const init = ttyCli(envK, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
check('(setup) owner-key init', init.status === 0 && fs.existsSync(path.join(dirK, 'owner-key.json')), init.stderr.slice(-200));
const pA = runP(envK, `out.e = P.record({ valueUsd: 3, counterparty: 'shop.example' }).seq; out.s = P.spendStop();`);
check('process A pays $3: below the threshold', pA.s === null && Number.isInteger(pA.e), JSON.stringify(pA).slice(0, 200));
const pB = runP(envK, `out.e = P.record({ valueUsd: 3, counterparty: 'shop.example' }).seq; out.s = P.spendStop();`);
const kStop = stopsOf(dirK).at(-1);
check('process B pays $3: its write trips it, counting A\'s spend too ($6.00 in the window)', pB.s?.by === 'breaker' && /\$6\.00 paid/.test(pB.s.reason) && JSON.stringify(kStop?.breaker?.evidence) === JSON.stringify([pA.e, pB.e]), JSON.stringify(pB).slice(0, 240));
const pC = runP(envK, `out.d = P.evaluate({ valueUsd: 0.2, merchant: 'shop.example' }); out.r = P.resumeSpending({ signer: null, by: 'agent' }); out.s = P.spendStop();`);
check('process C (the agent\'s): refused, and its unsigned resume is refused (an owner key is configured)', pC.d?.decision === 'deny' && pC.d?.stopped?.by === 'breaker' && pC.r?.resumed === false && pC.s?.by === 'breaker', JSON.stringify(pC).slice(0, 240));
appendByHand(dirK, { at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'spend_resume', upTo: kStop.seq, upToHash: kStop.hash, by: 'cli' });
// exit 3: stopped; 4: stopped, and the ledger holds a resume of that stop this process does not accept (the stop switch
// red team R1 P2-1 / R2-5: the unsigned resume appended below is reported, never obeyed)
const stopStatus = () => cli(envK, 'stop', '--status').status;
const stillStopped = () => [3, 4].includes(stopStatus());
check('an unsigned resume appended by hand lifts nothing (stop --status: exit 4, an unverified resume)', stopStatus() === 4);
const piped = cli(envK, 'resume');
check('`leeway-mcp resume` without a terminal is refused', piped.status === 1 && stillStopped(), piped.stderr.trim().split('\n').at(-1));
const wrong = ttyCli(envK, 'not the passphrase\n', 'resume');
check('`leeway-mcp resume` with a wrong passphrase is refused', wrong.status === 1 && stillStopped(), wrong.stderr.trim().split('\n').at(-1));
const okR = ttyCli(envK, `${PASS}\n`, 'resume');
check('`leeway-mcp resume` signed with the owner key lifts it', okR.status === 0 && /resumed/.test(okR.stdout) && !stillStopped(), `${okR.status} ${okR.stdout.trim()} ${okR.stderr.trim().split('\n').at(-1)}`);
const pD = runP(envK, `P.record({ valueUsd: 0.5, counterparty: 'shop.example' }); out.s = P.spendStop();`);
check('after the owner\'s resume, the evidence before it does not trip it again (the forged resume did not reset it, the signed one did)', pD.s === null, JSON.stringify(pD).slice(0, 200));

/* ---------- part 8: the owner is told (Telegram owner chat, mock) ---------- */
console.log('-- part 8: owner message');
const dirT = mkdir(path.join(root, 't'));
const tgState = path.join(dirT, 'tg.json');
const envT = envFor(dirT, { LEEWAY_BREAKER: 'on', LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-breaker-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: tgState });
const tg = runP(envT, `
const A = await import(${JSON.stringify(SRC('breakeralert.js'))});
out.started = A.startBreakerAlerts();
for (let i = 0; i < 3; i++) P.record({ valueUsd: 2, counterparty: 'shop.example' });
for (let i = 0; i < 3; i++) P.recordEvent('policy_denied', { counterparty: 'shop.example', usd: 2, reasons: ['spending is stopped (breaker at x)'] });
// at least the 800 ms in which nothing more may be sent (one message, one card), then until both are there (10 s cap)
const fsT = await import('node:fs'); const sentT = () => { try { return JSON.parse(fsT.readFileSync(process.env.TG_MOCK_STATE, 'utf8')).calls ?? []; } catch { return []; } };
const cardT = (c) => (c.body?.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.callback_data === 'sa:all');
const t0T = Date.now();
for (;;) { const e = Date.now() - t0T; out.waitedMs = e; const c = sentT().filter((x) => x.method === 'sendMessage'); if (e >= 800 && ((c.some(cardT) && c.some((x) => !cardT(x))) || e >= 10000)) break; await new Promise((ok) => setTimeout(ok, 50)); }
out.s = P.spendStop();`, ['--import', TG_MOCK]);
let calls = [];
try { calls = JSON.parse(fs.readFileSync(tgState, 'utf8')).calls ?? []; } catch { /* checked below */ }
// 1.11: the breaker's message, then the stop card once (its one-tap button: docs/STOP.md#the-stop-card-1110)
const isCard = (c) => (c.body?.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.callback_data === 'sa:all');
const msgs = calls.filter((c) => c.method === 'sendMessage' && !isCard(c));
const cards = calls.filter((c) => c.method === 'sendMessage' && isCard(c));
check('(Telegram) the process that tripped sends one message to the owner chat, then the stop card once', tg.started === true && tg.s?.by === 'breaker' && msgs.length === 1 && String(msgs[0]?.body?.chat_id) === '4242' && cards.length === 1 && calls.indexOf(cards[0]) > calls.indexOf(msgs[0]), `${JSON.stringify(tg).slice(0, 160)} · ${msgs.length} message(s), ${cards.length} card(s)`);
const text = String(msgs[0]?.body?.text ?? '');
check('(Telegram) it says spending is stopped, why, the evidence and how to resume', /circuit breaker: spending STOPPED/.test(text) && /\$6\.00 paid in 15 min/.test(text) && /Signal: outflow/.test(text) && /evidence: ledger seq/.test(text) && /leeway-mcp resume/.test(text) && /\/resume/.test(text), text.slice(0, 200));
const tgOff = runP(envFor(dirT, { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-breaker-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: tgState }), `const A = await import(${JSON.stringify(SRC('breakeralert.js'))}); out.started = A.startBreakerAlerts();`, ['--import', TG_MOCK]);
check('(Telegram) with the breaker off nothing is started', tgOff.started === false);

/* ---------- part 9: settings ---------- */
console.log('-- part 9: settings');
const bad = (env) => B.loadBreakerConfig(env).errors.length > 0;
check('invalid settings are errors (the server refuses to start)', bad({ LEEWAY_BREAKER_DENIALS: String(B.LIST_MAX + 1) }) && bad({ LEEWAY_BREAKER_NEW_PAYEES: '10000' }) && bad({ LEEWAY_BREAKER: 'maybe' }) && bad({ LEEWAY_BREAKER_OUTFLOW_PCT: '0' }) && bad({ LEEWAY_BREAKER_OUTFLOW_PCT: '101' }) && bad({ LEEWAY_BREAKER_DENIALS: '2.5' }) && bad({ LEEWAY_BREAKER_DENIALS: '1' }) && bad({ LEEWAY_BREAKER_OUTFLOW_MIN: '1441' }) && bad({ LEEWAY_BREAKER_SIGNALS: 'outflow,bogus' }) && bad({ LEEWAY_BREAKER_OUTFLOW_USD: '-1' }));
const cfg = B.loadBreakerConfig({ LEEWAY_BREAKER: 'on', LEEWAY_BREAKER_OUTFLOW_PCT: '25', LEEWAY_BREAKER_OUTFLOW_USD: '3', LEEWAY_BREAKER_SIGNALS: 'outflow failed_payments' });
check('valid settings are read', !cfg.errors.length && cfg.cfg.enabled && cfg.cfg.outflowPct === 25 && cfg.cfg.outflowUsd === 3 && JSON.stringify(cfg.cfg.signals) === '["outflow","failed_payments"]', JSON.stringify(cfg));
const st0 = B.newBreakerState();
const t0 = Date.now();
B.breakerFold(st0, { seq: 1, at: new Date(t0).toISOString(), valueUsd: 3.5, counterparty: 'a.example' });
check('LEEWAY_BREAKER_OUTFLOW_USD below the share of the daily limit decides', B.breakerTrip(st0, { now: t0, cfg: cfg.cfg, dailyLimitUsd: 100 })?.text === '$3.50 paid in 15 min, above $3.00 (LEEWAY_BREAKER_OUTFLOW_USD)');
const st1 = B.newBreakerState();
for (let i = 1; i < 6000; i++) B.breakerFold(st1, { seq: i, at: new Date(t0).toISOString(), valueUsd: 0.000001, counterparty: 'a.example' });
check('the windows are per-minute buckets: 6000 spends in one minute are one bucket (a check never walks the ledger)', st1.outflow.size === 1 && st1.outflow.values().next().value.seqs.length <= 10);
const merge = (envIn, values) => { const env = { ...envIn }; const st = C.mergeConfig(env, values); return { env, st }; };
let m = merge({ LEEWAY_BREAKER: 'on' }, { LEEWAY_BREAKER: 'off' });
check('an untrusted config file cannot turn the breaker off', m.env.LEEWAY_BREAKER === 'on' && m.st.ignored.some((x) => x.key === 'LEEWAY_BREAKER'));
m = merge({}, { LEEWAY_BREAKER: 'on' });
check('an untrusted config file can turn it on', m.env.LEEWAY_BREAKER === 'on');
m = merge({}, { LEEWAY_BREAKER_OUTFLOW_PCT: '80', LEEWAY_BREAKER_DENIALS: '5', LEEWAY_BREAKER_OUTFLOW_MIN: '5', LEEWAY_BREAKER_NEW_PAYEES_MIN: '120' });
check('an untrusted file may only lower counts and amounts and lengthen windows', m.env.LEEWAY_BREAKER_OUTFLOW_PCT !== '80' && m.env.LEEWAY_BREAKER_DENIALS === '5' && m.env.LEEWAY_BREAKER_OUTFLOW_MIN !== '5' && m.env.LEEWAY_BREAKER_NEW_PAYEES_MIN === '120', JSON.stringify(m.env));
m = merge({}, { LEEWAY_BREAKER_SIGNALS: 'outflow' });
check('an untrusted file cannot narrow the signals (unset is all of them)', m.env.LEEWAY_BREAKER_SIGNALS === undefined && m.st.ignored.some((x) => x.key === 'LEEWAY_BREAKER_SIGNALS'));
m = merge({ LEEWAY_BREAKER_SIGNALS: 'denials' }, { LEEWAY_BREAKER_SIGNALS: 'outflow' });
check('it can add signals to a list the environment set', m.env.LEEWAY_BREAKER_SIGNALS === 'denials,outflow', m.env.LEEWAY_BREAKER_SIGNALS);
check('every breaker setting is a known key', B.BREAKER_KEYS.every((k) => C.KNOWN_KEYS.has(k)));
// configfile.js keeps its own copy of each default (the reference an untrusted file is compared with): it must be
// breaker.js's. With 10 against the real 15 (red team R1 A-2 moved denials to 15), a file saying 11 to 15 was pinned to 10.
const dflt = B.loadBreakerConfig({ LEEWAY_BREAKER: 'on' }).cfg;
const numKeys = Object.keys(dflt).filter((k) => typeof dflt[k] === 'number');
const envName = (k) => `LEEWAY_BREAKER_${k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
// the reference equals the default exactly: one step stricter applies, one step looser is refused (windows: longer is stricter)
const refOff = numKeys.filter((k) => {
  const n = envName(k), d = dflt[k], longer = k.endsWith('Min');
  const strict = merge({}, { [n]: String(longer ? d + 1 : d - 1) }), loose = merge({}, { [n]: String(longer ? d - 1 : d + 1) });
  return strict.env[n] !== String(longer ? d + 1 : d - 1) || (loose.env[n] ?? String(d)) !== String(d) || !loose.st.ignored.some((x) => x.key === n && x.why.includes(` ${d}:`));
});
check(`configfile.js compares an untrusted file with breaker.js's own default, for every number (${numKeys.length})`, numKeys.length === 8 && numKeys.every((k) => B.BREAKER_KEYS.includes(envName(k))) && refOff.length === 0, refOff.map(envName).join(', '));
m = merge({}, { LEEWAY_BREAKER_DENIALS: '12' });
check('a file may lower denials below the default 15 (12 applies)', m.env.LEEWAY_BREAKER_DENIALS === '12' && !m.st.ignored.length, JSON.stringify(m));
m = merge({}, { LEEWAY_BREAKER_DENIALS: '40' });
check('a file cannot raise denials above 15: it pins the default and says so', m.env.LEEWAY_BREAKER_DENIALS === '15' && m.st.ignored.some((x) => x.key === 'LEEWAY_BREAKER_DENIALS' && /above the default 15/.test(x.why)), JSON.stringify(m.st.ignored));

if (failed) { console.log(`\n${failed} circuit breaker check(s) failed`); process.exit(1); }
console.log('\nall circuit breaker checks passed');
