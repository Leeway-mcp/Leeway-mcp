// The stop switch (docs/STOP.md): `leeway-mcp stop` / Telegram /stop writes a spend_stop entry in the hash-chained ledger,
// and every process on that ledger refuses every spend at its next decision (policy layer and execute.gate); only a
// revoke passes. Only the owner lifts it: a spend_resume entry whose proof verifies (the owner key in force, the Telegram
// owner chat; unsigned only with the LEEWAY_UNKEYED_OWNER opt-out and no key). Offline: test/fixtures/chain-stub.mjs
// answers RPC; a local mock x402 merchant; the Telegram part runs in a child with test/fixtures/tg-mock.mjs.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock merchant is on 127.0.0.1
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const SRC = (f) => pathToFileURL(path.join(SERVER, 'src', f)).href;
const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
const TG_MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-spend-stop-'));
const stateEnv = (dir) => ({
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_CONFIG: 'none',
  // HOME and the OS state folders too: nothing this suite runs may reach the real ~/.leeway-mcp
  HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'),
});
const dirA = path.join(root, 'a');
fs.mkdirSync(path.join(dirA, 'home'), { recursive: true });
const ENV = {
  ...stateEnv(dirA),
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve', // part 1: no owner key, the opt-out (part 2 tests the keyed default)
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dirA, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
};
Object.assign(process.env, ENV);
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_AGENTS') || k.startsWith('LEEWAY_TEAM')) delete process.env[k];
for (const k of ['LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_MANDATES']) delete process.env[k];

const realFetch = globalThis.fetch;
const { A } = await import('./fixtures/chain-stub.mjs');
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const { createApproval, decide, getApproval } = await import('../src/approvals.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ledgerOf = (dir) => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spends = (dir) => ledgerOf(dir).filter((e) => typeof e.valueUsd === 'number').length;
// an agent with a shell appending a well-formed, chained ledger line by hand (the same hash rule as policy.js)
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

const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchant = http.createServer((req, res) => {
  res.setHeader('Connection', 'close'); // no idle keep-alive socket for the server to reset while child processes run
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const HOST = `127.0.0.1:${merchant.address().port}`;
const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (usd) => X.payX402(ctx, { url: `http://${HOST}/p/${Math.round(usd * 1e6)}`, fetchImpl: realFetch });
const SPENDER = '0x3333333333333333333333333333333333333333';
const TOKEN = '0x4444444444444444444444444444444444444444';
const approveData = (amount) => `0x095ea7b3${SPENDER.slice(2).padStart(64, '0')}${BigInt(amount).toString(16).padStart(64, '0')}`;

try {
  /* ---------- part 1: stop, what it refuses, what passes, resume (no owner key, LEEWAY_UNKEYED_OWNER) ---------- */
  console.log('-- part 1: one process, no owner key (opt-out)');
  check('not stopped at first: spendStop() is null', P.spendStop() === null);
  const a = await pay(0.5);
  check('before the stop: a $0.50 micro-payment is paid', a.status === 'paid', a.status);

  const st = P.stopSpending({ by: 'cli', reason: 'drill:\nagent looped\u0007' });
  const s1 = P.spendStop();
  check('stopSpending writes one spend_stop entry with by, a cleaned reason and no until', s1 && s1.by === 'cli' && s1.reason === 'drill: agent looped' && s1.until === null && ledgerOf(dirA).at(-1).kind === 'spend_stop' && ledgerOf(dirA).at(-1).seq === st.seq, JSON.stringify(s1));
  const ev = P.evaluate({ valueUsd: 0.5, merchant: HOST, x402: true, x402Host: HOST });
  check('the policy decision is deny, with the stop as the first reason and the stop attached', ev.decision === 'deny' && /^spending is stopped \(cli at /.test(ev.reasons[0]) && ev.stopped?.seq === st.seq, ev.reasons[0]);
  const before = spends(dirA);
  const b = await pay(0.5);
  check('while stopped: the same payment is blocked and nothing is recorded as spent; the x402 output says "spending is stopped", not "policy denied"', b.status === 'blocked' && /^spending is stopped/.test(String(b.reason ?? '')) && b.stopped?.by === 'cli' && spends(dirA) === before, `${b.status} ${String(b.reason ?? '').slice(0, 80)}`);
  check('the refusal is in the ledger as policy_denied (spend radar sees it)', ledgerOf(dirA).some((e) => e.kind === 'policy_denied' && (e.reasons || []).some((r) => /spending is stopped/.test(r))));
  const rv = P.evaluate({ valueUsd: 0, merchant: TOKEN, action: { type: 'revoke', contract: TOKEN, method: '0x095ea7b3' } });
  check('a revoke keeps the decision it had (the stop layer lets it through)', !rv.stopped && !rv.reasons.some((r) => /spending is stopped/.test(r)), `${rv.decision} ${rv.reasons.join('; ')}`);
  const grantAction = P.evaluate({ valueUsd: 0, merchant: TOKEN, action: { type: 'contract_call', contract: TOKEN, method: '0x095ea7b3', approvals: 1 } });
  check('an approve that grants an allowance is stopped', grantAction.decision === 'deny' && grantAction.stopped, grantAction.decision);
  const revokeAsAction = P.evaluate({ valueUsd: 0, merchant: TOKEN, action: { type: 'revoke', approvals: 1 } });
  check('an action that claims to be a revoke but grants an allowance is stopped', revokeAsAction.decision === 'deny' && revokeAsAction.stopped);
  const rvp = (o) => ({ kind: 'tx', chain: 'base-sepolia', to: A.USDC_BS, value: '0', data: approveData(0), ...o });
  check('revokeShaped: approve(spender, 0) with no value, on a token Leeway knows, from the agent wallet or the Firewall', X.revokeShaped(rvp({})) && X.revokeShaped(rvp({ kind: 'proxy_tx' })) && !X.revokeShaped(rvp({ data: approveData(1) })) && !X.revokeShaped(rvp({ value: '1' })) && !X.revokeShaped(rvp({ kind: 'x402' })) && !X.revokeShaped(rvp({ data: approveData(0) + '00' })));
  check('revokeShaped: not on a contract Leeway does not know (on an ERC-721 the same calldata approves token #0)', !X.revokeShaped(rvp({ to: TOKEN })) && !X.revokeShaped(rvp({ to: undefined })));

  // execute.gate: an approval the owner gave before the stop is not used while stopped
  const params = { kind: 'x402', url: `http://${HOST}/p/7000000`, payTo: PAY_TO, amount: '7000000', network: 'base-sepolia' };
  const ap = createApproval({ kind: 'x402', params, summary: 'Pay $7', valueUsd: 7, reasons: ['owner requires approval'], counterparty: HOST, grantable: false });
  decide(ap.id, 'approve', 'cli');
  check('(setup) the approval is approved', getApproval(ap.id)?.status === 'approved', getApproval(ap.id)?.status);
  const g1 = await X.gate({ kind: 'x402', params, summary: 'Pay $7', valueUsd: 7, policy: { decision: 'needs_approval', reasons: ['owner requires approval'], counterparty: HOST }, verdict: 'OK', approvalId: ap.id, meta: { tool: 'x402' } });
  check('gate: an owner approval from before the stop does not get through, and is not used up', g1.ok === false && g1.out.stopped?.by === 'cli' && getApproval(ap.id)?.status === 'approved', `${g1.ok} ${getApproval(ap.id)?.status}`);
  const g2 = await X.gate({ kind: 'x402', params: { ...params, amount: '500000' }, summary: 'Pay $0.50', valueUsd: 0.5, policy: { decision: 'allow', reasons: [], counterparty: HOST }, verdict: 'OK', meta: { tool: 'x402' } });
  check('gate: a decision taken before the stop (allow) is refused at the gate', g2.ok === false && /spending is stopped/.test(g2.out.reason));
  // red team R1 P3-1: a revoke passes the stop without the owner only when the allowance it zeroes is not 0 already
  const g3z = await X.gate({ kind: 'tx', params: { kind: 'tx', chain: 'base-sepolia', to: A.USDC_BS, data: approveData(0), value: '0' }, summary: 'revoke', valueUsd: 0, policy: { decision: 'allow', reasons: [], counterparty: TOKEN, action: { type: 'revoke', contract: TOKEN, method: '0x095ea7b3' } }, verdict: 'OK', meta: { tool: 'tx' } });
  check('gate: while stopped, a revoke of an allowance that is already 0 goes to the owner (it would only spend gas)', g3z.ok === false && g3z.out.status === 'pending_approval' && /already 0/.test(JSON.stringify(g3z.out)), JSON.stringify(g3z.out ?? {}).slice(0, 160));
  process.env.STUB_ALLOWANCE = '1000000';
  const g3 = await X.gate({ kind: 'tx', params: { kind: 'tx', chain: 'base-sepolia', to: A.USDC_BS, data: approveData(0), value: '0' }, summary: 'revoke', valueUsd: 0, policy: { decision: 'allow', reasons: [], counterparty: TOKEN, action: { type: 'revoke', contract: TOKEN, method: '0x095ea7b3' } }, verdict: 'OK', meta: { tool: 'tx' } });
  check('gate: a revoke (approve(spender, 0)) on a known token passes the stop and is reserved like any spend', g3.ok === true && Boolean(g3.claim), JSON.stringify(g3.out ?? {}).slice(0, 160));
  if (g3.claim) P.releaseClaim(g3.claim);
  delete process.env.STUB_ALLOWANCE;
  const g4 = await X.gate({ kind: 'tx', params: { kind: 'tx', chain: 'base-sepolia', to: TOKEN, data: approveData(5), value: '0' }, summary: 'approve', valueUsd: 0, policy: { decision: 'allow', reasons: [], counterparty: TOKEN, action: { type: 'revoke' } }, verdict: 'OK', meta: { tool: 'tx' } });
  check('gate: approve(spender, 5) labelled a revoke is still refused (the calldata decides)', g4.ok === false && /spending is stopped/.test(g4.out.reason));

  const bud = P.agentBudget();
  check('my_budget: stopped, with the reason, and nothing effectively left', bud.stopped?.by === 'cli' && bud.effectiveRemainingUsd === 0 && /spending is stopped/.test(bud.stopped.note));

  // a second process on the same ledger sees the stop at its first decision (no restart, no signal)
  const env1 = { ...process.env };
  const other = node(env1, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(SRC('policy.js'))}); const r = P.evaluate({ valueUsd: 0.2, merchant: 'other.example' }); console.log(JSON.stringify({ d: r.decision, s: Boolean(r.stopped) }));`]);
  check('another process on the same ledger is stopped too', /"d":"deny","s":true/.test(other.stdout), other.stdout.trim() || other.stderr.slice(0, 200));
  const status = cli(env1, 'stop', '--status');
  check('`leeway-mcp stop --status` exits 3 and says STOPPED', status.status === 3 && /STOPPED since .* by cli/.test(status.stdout) && /reason given by cli \(their words, not Leeway's\): "drill: agent looped"/.test(status.stdout), `${status.status} ${status.stdout.trim()}`);
  const sj = cli(env1, 'stop', '--status', '--json');
  check('`stop --status --json`', sj.status === 3 && JSON.parse(sj.stdout).stopped === true && JSON.parse(sj.stdout).stop.seq === st.seq);
  // since 1.10 (hands-on review 1.10, F3) the panic button fails closed: a --for that is not a duration still stops, without
  // an end, and warns with the usage line (exit 0). In a folder of its own, so the stop above stays the one in force here
  {
    const dirF = path.join(root, 'badfor');
    fs.mkdirSync(path.join(dirF, 'home'), { recursive: true });
    const envF = { ...env1, ...stateEnv(dirF) };
    const badFor = cli(envF, 'stop', '--for', '10x');
    const stopsF = fs.existsSync(path.join(dirF, 'ledger.jsonl')) ? ledgerOf(dirF).filter((e) => e.kind === 'spend_stop') : [];
    check('`stop --for 10x` still stops (no end, until the owner resumes), warns with the usage line, exit 0', badFor.status === 0 && /STOPPED since/.test(badFor.stdout) && /is not a duration/.test(badFor.stderr) && /usage: leeway-mcp stop/.test(badFor.stderr) && stopsF.length === 1 && !stopsF[0].until, `${badFor.status} ${badFor.stderr.slice(0, 200)}`);
    check('... and the stop in the first folder is untouched', ledgerOf(dirA).filter((e) => e.kind === 'spend_stop').length === 1);
  }

  // forged resumes by hand: a bad signature, or a resume naming a stop that is not in this ledger, lift nothing
  appendByHand(dirA, { at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'spend_resume', upTo: st.seq, upToHash: st.hash, by: 'cli', proof: { via: 'owner', sig: Buffer.alloc(64, 7).toString('base64') } });
  check('a resume with a signature that does not verify lifts nothing', P.spendStop()?.seq === st.seq);
  appendByHand(dirA, { at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'spend_resume', upTo: st.seq, upToHash: 'f'.repeat(64), by: 'cli' });
  check('a resume naming another stop (hash from another ledger) lifts nothing', P.spendStop()?.seq === st.seq);

  // resume (the opt-out: owner actions need no proof here) lifts it; payments pass again
  const r1 = P.resumeSpending({ signer: null, by: 'cli' });
  check('resumeSpending (no owner key, opt-out) lifts the stop', r1.resumed === true && P.spendStop() === null && ledgerOf(dirA).at(-1).kind === 'spend_resume' && ledgerOf(dirA).at(-1).upTo === st.seq, JSON.stringify(r1).slice(0, 160));
  const c = await pay(0.5);
  check('after the resume: payments pass again', c.status === 'paid', c.status);
  check('resume when nothing is stopped: refused, nothing written', P.resumeSpending({ signer: null }).resumed === false && ledgerOf(dirA).at(-1).kind !== 'spend_resume');

  // two stops, one resume lifts both; a stop after the resume needs a new one
  const sA = P.stopSpending({ by: 'cli', reason: 'one' });
  const sB = P.stopSpending({ by: 'telegram', reason: 'two' });
  const both = P.spendStop();
  check('two stops: the latest is the one a resume must name, both counted', both.seq === sB.seq && both.count === 2 && both.since === sA.at);
  check('one resume lifts both', P.resumeSpending({ signer: null }).resumed === true && P.spendStop() === null);
  const sC = P.stopSpending({ by: 'cli', reason: 'three' });
  check('a stop written after a resume is not covered by it', P.spendStop()?.seq === sC.seq);
  P.resumeSpending({ signer: null });

  // a timed stop lifts itself
  const t0 = Date.now();
  const timed = P.stopSpending({ by: 'cli', reason: 'cool down', minutes: 30 }, t0);
  check('a timed stop holds until its time', P.spendStop(t0 + 29 * 60_000)?.until === timed.until && P.evaluate({ valueUsd: 0.2, merchant: 'x.example', now: t0 + 29 * 60_000 }).decision === 'deny');
  check('and lifts itself after it', P.spendStop(t0 + 31 * 60_000) === null && P.evaluate({ valueUsd: 0.2, merchant: 'x.example', now: t0 + 31 * 60_000 }).decision !== 'deny');
  check('a timed stop next to an untimed one: until is null (the untimed one decides)', (() => { const u = P.stopSpending({ by: 'cli' }, t0); const s = P.spendStop(t0 + 60_000); P.resumeSpending({ signer: null }, t0 + 120_000); return s.until === null && s.seq === u.seq; })());
  check('the ledger still verifies after every stop and resume', P.verifyLedger().ok === true, JSON.stringify(P.verifyLedger()).slice(0, 160));

  // doctor: a ✗ row while stopped
  P.stopSpending({ by: 'cli', reason: 'doctor row' });
  const { doctor } = await import('../src/console.js');
  const lines = [];
  try { await doctor({ out: (l) => lines.push(String(l)) }); } catch (e) { lines.push(`threw ${e.message}`); }
  const row = lines.find((l) => /stop switch/.test(l)) ?? '';
  check('doctor shows a ✗ stop switch row naming the reason and how to resume', /✗/.test(row) && /doctor row/.test(row) && /leeway-mcp resume/.test(lines.join('\n')), row.slice(0, 160) || lines.slice(-3).join(' | ').slice(0, 200));
  P.resumeSpending({ signer: null });
} finally { merchant.close(); }

/* ---------- part 2: an owner key: only the owner's signature (or the Telegram owner chat) resumes ---------- */
console.log('-- part 2: CLI with an owner key');
const dirB = path.join(root, 'b');
fs.mkdirSync(path.join(dirB, 'home'), { recursive: true });
const envB = { ...process.env, ...stateEnv(dirB) };
delete envB.LEEWAY_UNKEYED_OWNER;
const PASS = 'stop switch owner passphrase';
const init = ttyCli(envB, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
check('(setup) owner-key init', init.status === 0 && fs.existsSync(path.join(dirB, 'owner-key.json')), init.stderr.slice(-200));
const stopB = cli(envB, 'stop', '--reason', 'incident drill');
check('`leeway-mcp stop` needs no passphrase (anyone may stop)', stopB.status === 0 && /STOPPED since/.test(stopB.stdout), stopB.stderr.slice(-200));
const stopEntry = ledgerOf(dirB).find((e) => e.kind === 'spend_stop');
// 3 stopped, or 4: stopped here and a resume of that stop is in the ledger that this process does not accept (reported)
const stillStopped = () => [3, 4].includes(cli(envB, 'stop', '--status').status);
const reported = (via) => { const r = cli(envB, 'stop', '--status'); return r.status === 4 && new RegExp(`UNVERIFIED RESUME \\(${via}`).test(r.stdout) && /does not accept/.test(r.stdout); };
const piped = cli(envB, 'resume');
check('`leeway-mcp resume` from a pipe (no terminal) is refused, still stopped', piped.status === 1 && /terminal/.test(piped.stderr) && stillStopped(), piped.stderr.trim().split('\n').at(-1));
const wrong = ttyCli(envB, 'not the passphrase\n', 'resume');
check('`leeway-mcp resume` with a wrong passphrase is refused, still stopped', wrong.status === 1 && /wrong passphrase/.test(wrong.stderr) && stillStopped(), wrong.stderr.trim().split('\n').at(-1));
appendByHand(dirB, { at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'spend_resume', upTo: stopEntry.seq, upToHash: stopEntry.hash, by: 'cli' });
check('an unsigned resume appended by hand lifts nothing (an owner key is configured), and `stop --status` reports it (exit 4)', stillStopped() && reported('unsigned'));
const other = generateKeyPairSync('ed25519');
const at = new Date().toISOString();
const payload = { v: 'leeway-spend-resume-1', upTo: stopEntry.seq, upToHash: stopEntry.hash, at };
appendByHand(dirB, { at, day: at.slice(0, 10), kind: 'spend_resume', upTo: stopEntry.seq, upToHash: stopEntry.hash, by: 'cli', proof: { via: 'owner', sig: edSign(null, Buffer.from(canonical(payload)), other.privateKey).toString('base64') } });
check('a resume signed with another Ed25519 key lifts nothing, and is reported (exit 4)', stillStopped() && reported('owner'));
const ok = ttyCli(envB, `${PASS}\n`, 'resume');
check('`leeway-mcp resume` signed with the owner key lifts it', ok.status === 0 && /resumed/.test(ok.stdout) && !stillStopped(), `${ok.status} ${ok.stdout.trim()} ${ok.stderr.trim().split('\n').at(-1)}`);
const resumeEntry = ledgerOf(dirB).at(-1);
check('the resume entry carries the owner signature over the stop it names', resumeEntry.kind === 'spend_resume' && resumeEntry.proof?.via === 'owner' && resumeEntry.upTo === stopEntry.seq && resumeEntry.upToHash === stopEntry.hash);
cli(envB, 'stop', '--reason', 'second incident');
check('a new stop after the resume holds again', stillStopped());
// the owner's valid resume copied into another ledger (same owner key) lifts nothing there: it names this ledger's stop
const dirC = path.join(root, 'c');
fs.mkdirSync(path.join(dirC, 'home'), { recursive: true });
fs.copyFileSync(path.join(dirB, 'owner-key.json'), path.join(dirC, 'owner-key.json'));
const envC = { ...process.env, ...stateEnv(dirC) };
delete envC.LEEWAY_UNKEYED_OWNER;
cli(envC, 'stop', '--reason', 'other ledger');
const { hash: _h, seq: _s, prev: _p, ...copied } = resumeEntry;
appendByHand(dirC, copied);
check('a valid resume copied from another ledger lifts nothing', cli(envC, 'stop', '--status').status === 3);

/* ---------- part 3: Telegram /stop, /resume, /status from the owner chat only ---------- */
console.log('-- part 3: Telegram commands');
const dirD = path.join(root, 'd');
fs.mkdirSync(path.join(dirD, 'home'), { recursive: true });
const envD = { ...process.env, ...stateEnv(dirD), LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-stop-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: path.join(dirD, 'tg.json') };
delete envD.LEEWAY_UNKEYED_OWNER;
const tgScript = `
const T = await import(${JSON.stringify(SRC('telegram.js'))});
const P = await import(${JSON.stringify(SRC('policy.js'))});
// a date and a fresh message id on every message (red team R1 P2-2: no date is stale, one message acts once); the /resume is
// sent a few seconds after the stop it lifts (one sent before the stop does not lift it)
let mid = 1;
const msg = (text, chat = 4242, late = 0) => ({ message_id: mid++, date: Math.floor(Date.now() / 1000) + late, chat: { id: chat, type: 'private' }, from: { id: 7 }, text });
const out = {};
out.otherChat = T.handleStopCommand(msg('/stop now', 999));
out.notCommand = T.handleStopCommand(msg('hello'));
out.statusBefore = T.handleStopCommand(msg('/status'));
out.stop = T.handleStopCommand(msg('/stop@LeewayTestBot agent drained a session'));
out.stopped = P.spendStop();
out.statusDuring = T.handleStopCommand(msg('/status'));
out.resumeOtherChat = T.handleStopCommand(msg('/resume', 999));
out.stillStopped = Boolean(P.spendStop());
out.stale = T.handleStopCommand({ ...msg('/resume'), date: Math.floor(Date.now() / 1000) - 600 });
out.stillAfterStale = Boolean(P.spendStop());
out.resume = T.handleStopCommand(msg('/resume', 4242, 2));
out.after = P.spendStop();
console.log(JSON.stringify(out));`;
const tg = node(envD, ['--import', TG_MOCK, '--input-type=module', '-e', tgScript]);
let t = {};
try { t = JSON.parse(tg.stdout.trim().split('\n').at(-1)); } catch { /* checked below */ }
check('(Telegram) a message from another chat is ignored', t.otherChat === null && t.resumeOtherChat === null, tg.stderr.slice(0, 200));
check('(Telegram) plain text is not a command', t.notCommand === null);
check('(Telegram) /status before: not stopped', /not stopped/.test(t.statusBefore ?? ''));
check('(Telegram) /stop@bot <reason> from the owner chat stops, by telegram, with the reason', /STOPPED/.test(t.stop ?? '') && t.stopped?.by === 'telegram' && t.stopped?.reason === 'agent drained a session', JSON.stringify(t.stopped));
check('(Telegram) /status while stopped', /STOPPED/.test(t.statusDuring ?? ''));
check('(Telegram) a /resume sent 10 minutes ago (queued while nothing polled) is ignored', /^Ignored \/resume/.test(t.stale ?? '') && t.stillAfterStale === true, t.stale);
check('(Telegram) /resume from the owner chat lifts it (the chat attests, no owner key here)', t.stillStopped === true && /Resumed/.test(t.resume ?? '') && t.after === null, t.resume);
const lastD = ledgerOf(dirD).at(-1);
check('(Telegram) the resume entry carries the Telegram attestation', lastD.kind === 'spend_resume' && lastD.proof?.via === 'telegram' && lastD.by === 'telegram');
// the attestation is keyed by the bot token: a process with another token (or an agent that can only edit files) cannot
// make one, and does not accept this one: there the lifted stop holds again (fail-safe: the owner resumes once more)
const otherBot = node({ ...envD, LEEWAY_TELEGRAM_BOT_TOKEN: '123456:another-token' }, ['--import', TG_MOCK, '--input-type=module', '-e', `
const P = await import(${JSON.stringify(SRC('policy.js'))});
console.log(JSON.stringify({ s: P.spendStop() }));`]);
check('(Telegram) under another bot token the Telegram resume does not verify: the stop holds there', /"s":\{"since"/.test(otherBot.stdout), otherBot.stdout.trim().slice(0, 200) || otherBot.stderr.slice(0, 200));

/* ---------- part 4: the MCP spend firewall: two wallets behind one gateway stop together ---------- */
console.log('-- part 4: two wallet upstreams behind the gateway');
const dirG = path.join(root, 'g');
fs.mkdirSync(path.join(dirG, 'home'), { recursive: true });
const MOCK = path.join(HERE, 'fixtures', 'mock-wallet-upstream.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const UP_LOG = path.join(dirG, 'upstream-calls.jsonl');
const envG = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('MOCK_'))),
  ...stateEnv(dirG), LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: path.join(dirG, 'upstreams.json'), LEEWAY_IDEMPOTENCY: path.join(dirG, 'idem'),
  LEEWAY_AGENT_KEY_FILE: path.join(dirG, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
  LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  MOCK_UPSTREAM_LOG: UP_LOG,
};
const gcli = (...args) => node(envG, ['--import', PRELOAD, 'src/index.js', ...args]);
for (const [preset, name] of [['coinbase-wallet-mcp', 'cbw'], ['circle-agent-stack-mcp', 'circle']]) {
  const o = gcli('upstream', 'presets', 'apply', preset, '--name', name, '--command', process.execPath, '--arg', MOCK, '--arg', preset, '--env-from', 'MOCK_UPSTREAM_LOG');
  check(`(setup) upstream ${name} from preset ${preset}`, o.status === 0, o.stderr.slice(-200));
}
const upCalls = (tool) => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === tool).length; } catch { return 0; } };
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, path.join(SERVER, 'src', 'index.js'), 'gateway'], env: envG, stderr: 'pipe', cwd: SERVER });
transport.stderr?.on('data', () => {});
const agent = new Client({ name: 'stop-test-agent', version: '1.0.0' });
await agent.connect(transport);
const gcall = async (name, args) => { const res = await agent.callTool({ name, arguments: args }); const text = res.content?.[0]?.text ?? ''; let j = null; try { j = JSON.parse(text); } catch { /* upstream text */ } return { text, j }; };
try {
  const send = { recipient: '0x1111111111111111111111111111111111111111', amount: '3', asset: 'USDC', chain: 'base' };
  const xfer = { wallet_id: 'w1', to_address: '0x2222222222222222222222222222222222222222', amount_usdc: 2 };
  let r = await gcall('cbw__send', send);
  const r2 = await gcall('circle__circle_transfer_usdc', xfer);
  check('(gateway) before the stop: a $3 send on one wallet and a $2 transfer on the other are forwarded', r.text === 'coinbase-wallet-mcp/send ok' && r2.text === 'circle-agent-stack-mcp/circle_transfer_usdc ok', `${r.text} | ${r2.text}`);
  const st = gcli('stop', '--reason', 'gateway drill');
  check('(gateway) `leeway-mcp stop` from another terminal', st.status === 0, st.stderr.slice(-200));
  r = await gcall('cbw__send', send);
  const r3 = await gcall('circle__circle_transfer_usdc', xfer);
  check('(gateway) the running gateway refuses both wallets at once, nothing forwarded, no restart', /spending is stopped/.test(r.text) && /spending is stopped/.test(r3.text) && upCalls('send') === 1 && upCalls('circle_transfer_usdc') === 1, `${r.text.slice(0, 120)} | ${r3.text.slice(0, 120)}`);
  const rd = await gcall('cbw__get_portfolio', { query: 'all' });
  check('(gateway) reads still pass while stopped', rd.text === 'coinbase-wallet-mcp/get_portfolio ok', rd.text.slice(0, 120));
  const rs = gcli('resume');
  r = await gcall('cbw__send', send);
  check('(gateway) after the resume the same send is forwarded again', rs.status === 0 && r.text === 'coinbase-wallet-mcp/send ok' && upCalls('send') === 2, `${rs.stderr.slice(-120)} ${r.text.slice(0, 120)}`);
} finally { await agent.close().catch(() => {}); }

/* ---------- part 5: default ledger path: the stop is copied outside the state folder ---------- */
// red team: an agent with a shell cuts the ledger back to before the stop, then runs an owner-state reset (no passphrase),
// which accepts the shorter ledger. The copies outside the state folder still hold the stop.
console.log('-- part 5: a ledger cut back to before the stop, then an owner-state reset');
const dirH = path.join(root, 'h');
const homeH = path.join(dirH, 'home');
fs.mkdirSync(homeH, { recursive: true });
const envH = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), HOME: homeH, USERPROFILE: homeH, APPDATA: path.join(dirH, 'appdata'), LOCALAPPDATA: path.join(dirH, 'localappdata'), LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true' };
const runH = (code) => { const o = node(envH, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(SRC('policy.js'))}); const O = await import(${JSON.stringify(SRC('ownerstate.js'))}); const out = {}; ${code}; console.log(JSON.stringify(out));`]); try { return JSON.parse(o.stdout.trim().split('\n').at(-1)); } catch { return { error: (o.stderr || o.stdout).slice(-300) }; } };
let h = runH(`P.recordAgentEvent?.('agent_added', { agentId: 'probe' }); out.before = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' }).decision; out.stop = P.stopSpending({ by: 'cli', reason: 'incident' }); out.file = P.stateFiles.ledgerLog`);
check('(default ledger) setup: allowed before, stopped by a ledger entry', h.before === 'allow' && h.stop?.seq > 0, JSON.stringify(h).slice(0, 200));
const ledgerH = h.file;
if (ledgerH && fs.existsSync(ledgerH)) {
  const keep = fs.readFileSync(ledgerH, 'utf8').split('\n').filter(Boolean).filter((l) => JSON.parse(l).seq < h.stop.seq);
  fs.writeFileSync(ledgerH, keep.length ? keep.join('\n') + '\n' : '');
  const head = path.join(path.dirname(ledgerH), 'ledger.head.json');
  fs.rmSync(head, { force: true });
}
h = runH(`try { O.resetOwnerState?.(); out.reset = true; } catch (e) { out.reset = e.message; } out.stop = P.spendStop(); out.decision = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' }).decision`);
check('(default ledger) cut back and reset: the copy outside the state folder still holds the stop', h.stop?.fromCopy === true && h.stop?.reason === 'incident' && h.decision === 'deny', JSON.stringify(h).slice(0, 300));
h = runH(`out.r = P.resumeSpending({ signer: null, by: 'cli' }); out.stop = P.spendStop(); out.decision = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' }).decision`);
check('(default ledger) resume restores the stop in the ledger, then lifts it and clears the copies', h.r?.resumed === true && h.stop === null && h.decision === 'allow', JSON.stringify(h).slice(0, 300));
const kindsH = fs.existsSync(ledgerH) ? fs.readFileSync(ledgerH, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
check('(default ledger) the ledger shows the restored stop and the resume naming it', kindsH.some((e) => e.kind === 'spend_stop' && e.by === 'restored' && /restored from the copy/.test(e.reason)) && kindsH.at(-1)?.kind === 'spend_resume');

if (failed) { console.log(`\n${failed} stop switch check(s) failed`); process.exit(1); }
console.log('\nall stop switch checks passed');
