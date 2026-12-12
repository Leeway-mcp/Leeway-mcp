// Approve once (1.4): red-team style checks of the budget-session invariants, each one an attack an agent could try.
//   1. A session never covers what the policy denies (denylisted pay-to, hard cap), a look-alike recipient, value
//      without a price, a payment a caller holds for the owner (paid-tool hold), or anything that is not an x402 / MPP
//      payment (send_transaction and the like: no x402 host).
//   2. The agent cannot create or widen a session: no MCP tool does it; a session written into sessions.json, or one whose
//      budget, cap, count, expiry or merchants were raised there, covers nothing (the ledger records the terms the owner
//      approved); with an owner key, even a forged ledger entry does not help; look-alike and suffix hosts never match.
//   3. Sessions are recorded in the ledger: start (with terms and their hash), the spends charged to it, the end.
// Sections 1-2 run without an owner key under the explicit LEEWAY_UNKEYED_OWNER=agent-can-approve opt-out (the only way
// to have an unkeyed owner since 1.3.0); 2c checks that without the opt-out an unkeyed `session start` is refused and a
// session written without a signature covers nothing; 2b adds an owner key. Known limit (docs): with the opt-out, any
// program running as the owner's OS user can run `session start`.
// Offline: a local mock x402 merchant, and test/fixtures/chain-stub.mjs answers the chain reads in-process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-sessions14-'));
const KNOWN = '0x1111aaaa00000000000000000000000000002222';      // a counterparty the owner configured
const LOOKALIKE = '0x1111aaaa99999999999999999999999999992222';  // same first and last characters, different address
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
const log = path.join(dir, 'ledger.jsonl'), sessionsFile = path.join(dir, 'sessions.json');
Object.assign(process.env, {
  LEEWAY_X402_ALLOW_LOOPBACK: 'on', // the mock x402 merchant is on 127.0.0.1 (since 1.4.0 merchants are public https only without it)
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: sessionsFile, LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'), LEEWAY_RADAR: 'off', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_DENYLIST: '0x9999999999999999999999999999999999999999',
  LEEWAY_COUNTERPARTY_LIMITS: `${KNOWN}=100`, LEEWAY_SESSION_HTTP_LOOPBACK: 'on', LEEWAY_PROFILE: 'full',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  // explicit: sections 1-2 attack a server WITHOUT an owner key, which since 1.3.0 needs this opt-out (section 2c checks
  // the default without it); section 2b creates an owner key
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs');
const P = await import('../src/policy.js');
const { payX402 } = await import('../src/execute.js');
const owner = await import('../src/owner.js');
const { createServer } = await import('../src/tools.js');
const { ALL_TOOLS } = await import('../src/profiles.js');

const HOST = 'api.weather.example';
const ev = (usd, extra = {}) => P.evaluate({ valueUsd: usd, merchant: HOST, x402Host: HOST, x402: true, ...extra });
const s = P.createSession({ merchants: [HOST], budgetUsd: 1, perPaymentUsd: 0.5, hours: 2, maxPayments: 10, createdVia: 'test' });
check('baseline: a plain payment within the session is covered', ev(0.1).session === s.id, why(ev(0.1)));

/* ================= 1. what a session never covers ================= */
check('policy deny: a denylisted pay-to is refused, the session does not help', ev(0.1, { parties: ['0x9999999999999999999999999999999999999999'] }).decision === 'deny');
check('policy deny: above the hard cap is refused, whatever the session', P.createSession.length >= 0 && ev(6).decision === 'deny');
check('look-alike recipient: a pay-to imitating a known counterparty is parked, not covered', (() => { const r = ev(0.1, { parties: [LOOKALIKE] }); return r.decision === 'needs_approval' && !r.session && r.reasons.some((x) => /look-alike/.test(x)); })(), why(ev(0.1, { parties: [LOOKALIKE] })));
check('look-alike recipient: the reason says sessions never cover it', ev(0.1, { parties: [LOOKALIKE] }).reasons.some((x) => /sessions and grants never cover that|no micro-allowance, grant, session or mandate covers it/.test(x)));
check('unpriced value: parked, not covered, and the reason says why', (() => { const r = ev(0.1, { unpriced: true }); return r.decision === 'needs_approval' && !r.session && r.reasons.some((x) => /could not be priced, and sessions and grants never cover that/.test(x)); })(), why(ev(0.1, { unpriced: true })));
check('reputation unknown: parked, not covered', (() => { const r = ev(0.1, { reputationUnavailable: true }); return r.decision === 'needs_approval' && !r.session; })());
check('not an x402 payment (no x402 host: send_transaction, swaps, contract calls): not covered', (() => { const r = P.evaluate({ valueUsd: 0.1, merchant: HOST }); return r.decision === 'needs_approval' && !r.session; })());
check('above the per-payment cap: not covered', !ev(0.6).session);

// a payment a caller holds for the owner (paid MCP tools: a changed price or pay-to): through the real x402 path
const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const LOCAL = `127.0.0.1:${merchant.address().port}`;
const sLocal = P.createSession({ merchants: [LOCAL], budgetUsd: 1, perPaymentUsd: 0.5, hours: 2, createdVia: 'test' });
const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const paid = await payX402(ctx, { url: `http://${LOCAL}/p/100000`, fetchImpl: realFetch });
check('baseline over the real x402 path: the session pays without a prompt', paid.status === 'paid' && paid.session === sLocal.id, why(paid));
const held = await payX402({ ...ctx, x402Hold: () => ['paid tool: the price changed since the client saw it'] }, { url: `http://${LOCAL}/p/100000`, fetchImpl: realFetch });
check('a held payment (paid-tool hold) is parked for the owner, never covered by the session', held.status === 'pending_approval' && !held.session, why(held));

/* ================= 2. the agent cannot create or widen a session ================= */
{
  const server = createServer({});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'rt-sessions', version: '0.0.1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const tools = (await client.listTools()).tools;
  const sessionTools = tools.filter((t) => /session/i.test(t.name));
  check('no MCP tool starts, extends or edits a session: the only session tool is list_sessions, read-only', sessionTools.length === 1 && sessionTools[0].name === 'list_sessions' && sessionTools[0].annotations?.readOnlyHint === true, sessionTools.map((t) => t.name).join(','));
  check('the full tool list (every profile) has no session writer', !ALL_TOOLS.some((n) => /session/.test(n) && n !== 'list_sessions'));
  await client.close();
}
const raw = () => JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
const put = (doc) => fs.writeFileSync(sessionsFile, JSON.stringify(doc));
const original = raw();
const widen = (label, fn) => {
  const doc = JSON.parse(JSON.stringify(original));
  fn(doc.sessions.find((x) => x.id === s.id));
  put(doc);
  const v = P.listSessions().find((x) => x.id === s.id);
  const r = ev(0.1);
  check(`no owner key: ${label} in sessions.json: the session covers nothing (status ${v?.status})`, v?.status === 'altered' && !r.session && r.decision === 'needs_approval', why(r));
  put(original);
};
widen('the budget raised', (x) => { x.maxUsdTotal = 4.5; }); // still inside the hard cap ($5): refused for the hash, not the limit
// the owner sees it too: `session list` marks the edited terms instead of showing them as the session's (P3-7)
{
  const doc = JSON.parse(JSON.stringify(original));
  doc.sessions.find((x) => x.id === s.id).maxUsdTotal = 4.5;
  put(doc);
  const { spawnSync } = await import('node:child_process');
  const ls = spawnSync(process.execPath, ['src/index.js', 'session', 'list'], { env: { ...process.env, HOME: dir, USERPROFILE: dir }, encoding: 'utf8', timeout: 60000 });
  const v = P.listSessions().find((x) => x.id === s.id);
  check('a tampered session: the view and `session list` say "terms do not match the signed session"', v?.why === 'terms do not match the signed session' && new RegExp(`${s.id}\\s+altered[^\\n]*\\n\\s+terms do not match the signed session`).test(ls.stdout.replace(/\r/g, '')), ls.stdout.trim().slice(0, 300));
  check('a tampered session: the payment reason says so too', why(ev(0.1)).includes(`session ${s.id} is altered (terms do not match the signed session)`), why(ev(0.1)));
  put(original);
  check('restored: no mark', !P.listSessions().find((x) => x.id === s.id)?.why);
}
// above today's limits (LEEWAY_HARD_CAP_USD=5): invalid whatever the ledger says (red team AR-5)
{
  const doc = JSON.parse(JSON.stringify(original));
  doc.sessions.find((x) => x.id === s.id).maxUsdTotal = 40;
  put(doc);
  const v = P.listSessions().find((x) => x.id === s.id);
  const r = ev(0.1);
  check(`no owner key: a budget above the hard cap in sessions.json: the session covers nothing (status ${v?.status})`, v?.status === 'invalid' && !r.session && r.decision === 'needs_approval', why(r));
  put(original);
}
widen('the per-payment cap raised', (x) => { x.maxUsdPerPayment = 1; });
widen('the payment count removed', (x) => { x.maxPayments = null; });
widen('the expiry pushed later', (x) => { x.expiresAt = new Date(Date.parse(x.expiresAt) + 3600_000).toISOString(); });
widen('another merchant added', (x) => { x.merchants = [HOST, 'evil.example']; });
widen('the merchant swapped for a wildcard', (x) => { x.merchants = ['*.weather.example']; });
check('restored as the owner started it: covers again (the check is not sticky)', ev(0.1).session === s.id);
{
  const doc = JSON.parse(JSON.stringify(original));
  doc.sessions.push({ id: 'S00000000DEADBEEF', scope: 'x402', merchants: ['evil.example'], maxUsdTotal: 4, maxUsdPerPayment: 4, maxPayments: null, expiresAt: new Date(Date.now() + 3600_000).toISOString(), createdAt: new Date().toISOString(), createdVia: 'cli' });
  put(doc);
  const v = P.listSessions().find((x) => x.id === 'S00000000DEADBEEF');
  const r = P.evaluate({ valueUsd: 0.1, merchant: 'evil.example', x402Host: 'evil.example' });
  check('no owner key: a session written into sessions.json (never started) covers nothing (unrecorded)', v?.status === 'unrecorded' && !r.session, `${v?.status} ${why(r)}`);
  put(original);
}
for (const [label, url] of [['a look-alike host', 'https://api.vveather.example/x'], ['the host as a subdomain of another domain', 'https://api.weather.example.evil.com/x'], ['a parent domain', 'https://weather.example/x'], ['a dash instead of a dot', 'https://api-weather.example/x'], ['another port', 'https://api.weather.example:8443/x'], ['plain http', 'http://api.weather.example/x']]) {
  const u = new URL(url);
  const r = P.evaluate({ valueUsd: 0.1, merchant: P.normCounterparty(u.host), x402Host: P.sessionHostOf(url) || '', x402: true });
  check(`host matching: ${label} is not covered`, !r.session, why(r));
}

/* ================= 3. sessions are recorded in the ledger ================= */
const entries = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
{
  const st = entries().find((e) => e.kind === 'session_started' && e.session === s.id);
  const want = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries({ t: 'leeway-session', v: 1, id: s.id, scope: 'x402', merchants: s.merchants, maxUsdTotal: s.maxUsdTotal, maxUsdPerPayment: s.maxUsdPerPayment, maxPayments: s.maxPayments, expiresAt: s.expiresAt, createdAt: s.createdAt }).sort(([x], [y]) => (x < y ? -1 : 1))))).digest('hex');
  check('session_started holds the terms the owner approved and the SHA-256 of their signed payload', st && st.bound === want && st.maxUsdTotal === 1 && st.maxUsdPerPayment === 0.5 && st.maxPayments === 10 && st.expiresAt === s.expiresAt && st.merchants.join() === HOST, JSON.stringify(st));
  check('a spend under a session is a ledger entry charged to it', entries().some((e) => e.session === sLocal.id && e.valueUsd === 0.1 && e.approvedBy === `session:${sLocal.id}`));
  P.endSession(sLocal.id, 'test');
  check('ending a session is a ledger entry (session_ended)', entries().some((e) => e.kind === 'session_ended' && e.session === sLocal.id));
  check('the ledger verifies after all of it', P.verifyLedgerFull().ok);
  // editing the recorded terms in the ledger breaks the chain: no session covers anything
  const good = fs.readFileSync(log, 'utf8');
  fs.writeFileSync(log, good.replace('"maxUsdTotal":1,', '"maxUsdTotal":9,'));
  const r = ev(0.1);
  check('the recorded terms edited in the ledger: the chain breaks and no session covers anything', !P.verifyLedger().ok && !r.session, why(r));
  fs.writeFileSync(log, good);
  check('ledger restored: covers again', ev(0.1).session === s.id);
}

/* ================= 2c. the 1.3.0 default (no opt-out, no owner key): no unkeyed session at all ================= */
{
  const { spawnSync } = await import('node:child_process');
  const base = { ...process.env, HOME: dir, USERPROFILE: dir };
  delete base.LEEWAY_UNKEYED_OWNER;
  const st = spawnSync(process.execPath, ['src/index.js', 'session', 'start', '--merchant', HOST, '--budget', '1', '--per-payment', '0.5', '--hours', '1'], { env: base, encoding: 'utf8', timeout: 60000 });
  check('no owner key, no opt-out: `session start` is refused with the owner-key instruction', st.status === 1 && /session start refused: no owner key/.test(st.stderr) && /owner-key init/.test(st.stderr), st.stderr.trim().split('\n')[0]);
  const ls = spawnSync(process.execPath, ['src/index.js', 'session', 'list'], { env: base, encoding: 'utf8', timeout: 60000 });
  check('no owner key, no opt-out: the unsigned session started under the opt-out covers nothing (unsigned)', ls.status === 0 && new RegExp(`${s.id}\\s+unsigned`).test(ls.stdout), ls.stdout.trim().split('\n')[0]);
}

/* ================= 2b. with an owner key, a forged ledger entry does not help either ================= */
{
  owner.initOwnerKey('correct horse battery staple');
  // an agent with write access to the whole state folder: a forged session and a correctly chained session_started for it
  const forged = { id: 'S00000000FEEDFACE', scope: 'x402', merchants: ['evil.example'], maxUsdTotal: 4, maxUsdPerPayment: 4, maxPayments: null, expiresAt: new Date(Date.now() + 3600_000).toISOString(), createdAt: new Date().toISOString(), createdVia: 'cli' };
  const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
  const all = entries(), last = all.at(-1);
  const body = { seq: last.seq + 1, prev: last.hash, at: forged.createdAt, day: forged.createdAt.slice(0, 10), kind: 'session_started', session: forged.id };
  fs.appendFileSync(log, canon({ ...body, hash: createHash('sha256').update(canon(body)).digest('hex') }) + '\n');
  const doc = raw(); doc.sessions.push(forged); put(doc);
  const v = P.listSessions().find((x) => x.id === forged.id);
  const r = P.evaluate({ valueUsd: 0.1, merchant: 'evil.example', x402Host: 'evil.example' });
  check('owner key on: a forged session with a forged, correctly chained ledger entry still covers nothing (unsigned)', v?.status === 'unsigned' && !r.session, `${v?.status} ${why(r)}`);
}

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
