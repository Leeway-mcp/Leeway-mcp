// Budget sessions (x402): owner-signed, x402-only spend grants with a total budget, a per-payment cap, merchant
// hosts, an expiry and an optional payment count. Covered payments pass without a prompt; everything else takes
// the normal approval flow. Merchant normalisation attacks, the agent's tools, parallel payments (in-process and
// across processes), ledger tampering and owner-key mode are all exercised. Offline: a local mock x402 merchant,
// and test/fixtures/chain-stub.mjs answers the token reads in-process (nothing leaves this machine).
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sessions-'));
const log = path.join(dir, 'ledger.jsonl');
const sessionsFile = path.join(dir, 'sessions.json');
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: sessionsFile, LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  // sessions without an owner key: since 1.3.0 that needs the opt-out (the default is checked in the CLI section below)
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  // micro allowance 0: without a session every payment needs a human, so "normal approval flow" is observable
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-bot-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_TEMPLATES: 'weather=0.5/0.01/8/3@api.weather.example',
  LEEWAY_SESSION_HTTP_LOOPBACK: 'on', // the mock merchant is plain http on 127.0.0.1
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_TELEGRAM_SESSION_USD', 'LEEWAY_TELEGRAM_SESSION_HOURS', 'LEEWAY_CONTRACT_ALLOWLIST']) delete process.env[k];

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked

const P = await import('../src/policy.js');
const { evaluate, record, reserveSpend, report, verifyLedger, createSession, endSession, listSessions, sessionTemplates, normSessionMerchant, sessionHostOf, sessionMerchantMatches, normCounterparty, policy } = P;
const { payX402, quoteX402 } = await import('../src/execute.js');
const { createApproval, getApproval, listApprovals } = await import('../src/approvals.js');
const { handleCallback, approvalButtons, sessionOffer } = await import('../src/telegram.js');
const { serveDashboard } = await import('../src/console.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const HOUR = 3600_000;
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;

/* ---------- mock x402 merchant: /p/<atomic USDC> answers 402 (v1 body), or 200 once X-PAYMENT is sent ---------- */
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
let paidCount = 0;
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { paidCount++; res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid content"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const base = `http://127.0.0.1:${port}`;
const LOCAL = `127.0.0.1:${port}`; // the exact session merchant key for the mock
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => payX402(ctx, { url: base + p, fetchImpl: realFetch, ...extra });
const cents = (usd) => `/p/${Math.round(usd * 1e6)}`;
const endAll = () => { for (const s of listSessions()) if (s.status === 'active' || s.status === 'used_up') endSession(s.id, 'test'); };
// what payX402 / x402_quote pass to the policy for `url`
const evalUrl = (url, usd, extra = {}) => evaluate({ valueUsd: usd, merchant: normCounterparty(new URL(url).host), x402Host: sessionHostOf(url) || '', ...extra });

/* ================= merchant normalisation ================= */
check('pattern: lower-cased', normSessionMerchant('API.Example.COM') === 'api.example.com');
check('pattern: default port dropped, other ports kept', normSessionMerchant('api.example.com:443') === 'api.example.com' && normSessionMerchant('api.example.com:8443') === 'api.example.com:8443');
check('pattern: wildcard suffix', normSessionMerchant('*.API.example.com') === '*.api.example.com');
check('pattern: IDN stored as punycode', normSessionMerchant('bücher.example') === 'xn--bcher-kva.example');
for (const [bad, label] of [['api.example.com.', 'trailing dot'], ['api.example.com.:8443', 'trailing dot + port'], ['*.com', 'wildcard on one label'], ['*', 'bare wildcard'], ['a.*.example.com', 'inner wildcard'], ['*.vercel.app', 'wildcard on a shared hosting suffix'], ['*.co.uk', 'wildcard on a public suffix'], ['https://api.example.com', 'scheme'], ['api.example.com/path', 'path'], ['owner@api.example.com', 'credentials'], ['*.10.0.0.1', 'wildcard on an IP'], ['*.api.example.com:8443', 'wildcard with a port'], ['', 'empty'], ['[::1]', 'IPv6 literal'], ['api .example.com', 'space']]) {
  check(`pattern refused: ${label} (${JSON.stringify(bad)})`, throws(() => normSessionMerchant(bad), /invalid session merchant/));
}
check('url key: case folded, default port dropped', sessionHostOf('https://API.EXAMPLE.COM/x') === 'api.example.com' && sessionHostOf('https://api.example.com:443/') === 'api.example.com');
check('url key: explicit port kept', sessionHostOf('https://api.example.com:8443/x') === 'api.example.com:8443');
check('url key: no session for a trailing-dot host', sessionHostOf('https://api.example.com./x') === null);
check('url key: no session over plain http (except loopback)', sessionHostOf('http://api.example.com/x') === null && sessionHostOf(`http://127.0.0.1:${port}/x`) === LOCAL);
check('url key: no session with credentials in the URL', sessionHostOf('https://u:p@api.example.com/') === null && sessionHostOf('https://api.example.com@evil.example/') === null);
check('url key: no session for IPv6 literals', sessionHostOf('https://[::1]/x') === null);
const lookalike = sessionHostOf('https://аpi.example.com/x'); // Cyrillic "а"
check('url key: punycode lookalike stays punycode', /^xn--/.test(lookalike) && lookalike !== 'api.example.com', lookalike);
check('match: wildcard covers subdomains only', sessionMerchantMatches('*.api.example.com', 'x.api.example.com') && sessionMerchantMatches('*.api.example.com', 'a.b.api.example.com') && !sessionMerchantMatches('*.api.example.com', 'api.example.com'));
check('match: suffix tricks do not match', !sessionMerchantMatches('*.api.example.com', 'evilapi.example.com') && !sessionMerchantMatches('*.api.example.com', 'api.example.com.evil.example') && !sessionMerchantMatches('*.api.example.com', 'x.api.example.com:8443'));
check('match: exact host does not cover another port', !sessionMerchantMatches('api.example.com', 'api.example.com:8443') && !sessionMerchantMatches('api.example.com:8443', 'api.example.com'));

/* ================= policy: what a session covers ================= */
const sA = createSession({ merchants: ['api.example.com', '*.data.example.com'], budgetUsd: 2, perPaymentUsd: 0.05, hours: 4, createdVia: 'test' });
check('session created: id, scope x402, merchants, caps, expiry', /^S[0-9A-F]{16}$/.test(sA.id) && sA.scope === 'x402' && sA.status === 'active' && sA.maxUsdTotal === 2 && sA.maxUsdPerPayment === 0.05 && sA.merchants.join() === 'api.example.com,*.data.example.com' && fs.existsSync(sessionsFile), sA.id);
const cov = evalUrl('https://api.example.com/q', 0.05);
check('covered x402 payment is allowed by the session', cov.decision === 'allow' && cov.session === sA.id && /^covered by session S/.test(cov.reasons[0]) && cov.coveredReasons?.length > 0, why(cov));
check('same spend without the x402 host (policy_check, send_transaction) is not covered', evaluate({ valueUsd: 0.05, merchant: 'api.example.com' }).decision === 'needs_approval' && !evaluate({ valueUsd: 0.05, merchant: 'api.example.com' }).session);
check('a 0x recipient (transfer) is never covered', !evaluate({ valueUsd: 0.05, recipient: '0x1111111111111111111111111111111111111111', x402Host: 'api.example.com' }).session);
check('x402Host must be the evaluated merchant', !evaluate({ valueUsd: 0.05, merchant: 'other.example', x402Host: 'api.example.com' }).session);
for (const [url, label] of [['https://api.example.com:8443/q', 'other port'], ['https://api.example.com./q', 'trailing dot'], ['https://аpi.example.com/q', 'punycode lookalike'], ['https://API.EXAMPLE.CO/q', 'uppercase lookalike of another host'], ['http://api.example.com/q', 'plain http'], ['https://api.example.com@evil.example/q', 'credentials trick'], ['https://evildata.example.com/q', 'suffix without a dot boundary'], ['https://data.example.com/q', 'wildcard apex'], ['https://data.example.com.evil.example/q', 'suffix appended'], ['https://x.data.example.com:8443/q', 'wildcard on another port']]) {
  const r = evalUrl(url, 0.05);
  check(`attack not covered: ${label}`, r.decision !== 'allow' && !r.session, `${url} -> ${why(r)}`);
}
check('uppercase of the session host is the same host (canonicalised by the URL parser)', evalUrl('https://API.Example.COM/q', 0.05).session === sA.id);
check('wildcard covers a real subdomain', evalUrl('https://x.data.example.com/q', 0.05).session === sA.id);
check('over the per-payment cap: normal approval flow', evalUrl('https://api.example.com/q', 0.06).decision === 'needs_approval');
policy.maxTxPerHour = 0;
const vel = evalUrl('https://api.example.com/q', 0.05);
policy.maxTxPerHour = 1000;
check('velocity limits still apply inside a session', vel.decision === 'needs_approval' && !vel.session && vel.reasons.some((r) => /transactions in the last hour/.test(r)), why(vel));
check('unknown reputation is never covered', evalUrl('https://api.example.com/q', 0.05, { reputationUnavailable: true }).decision === 'needs_approval');
check('a deny holds (denylisted pay-to)', evalUrl('https://api.example.com/q', 0.05, { parties: ['bad.example'] }).decision === 'deny');
check('a deny holds (hard cap)', evalUrl('https://api.example.com/q', 600).decision === 'deny');
endAll();
check('ended session covers nothing', evalUrl('https://api.example.com/q', 0.05).decision === 'needs_approval');

/* ---------- only the x402 code path hands a host to the policy ---------- */
const execSrc = fs.readFileSync('src/execute.js', 'utf8');
const x402At = execSrc.indexOf('/* ---------------- x402');
const hostUses = [...execSrc.matchAll(/x402Host|sessionHostOf\(/g)].map((m) => m.index);
check('execute.js: x402Host / sessionHostOf only in the x402 section (and the import)', hostUses.every((i) => i > x402At || execSrc.lastIndexOf('import', i) === execSrc.lastIndexOf('\n', i) + 1));
check('no other module passes x402Host', ['src/onchain.js', 'src/tools.js', 'src/allowances.js', 'src/equities.js', 'src/contracts.js'].every((f) => !fs.readFileSync(f, 'utf8').includes('x402Host')));

/* ================= end to end: x402_pay against the mock merchant ================= */
const approvalsBefore = () => listApprovals().length;
// a session without the port does not cover the merchant on another port
const sPort = createSession({ merchants: ['127.0.0.1'], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1 });
const rPort = await pay(cents(0.05));
check('port: a session for 127.0.0.1 does not cover 127.0.0.1:<port>', rPort.status === 'pending_approval', why(rPort));
endSession(sPort.id, 'test');

const s1 = createSession({ merchants: [LOCAL], budgetUsd: 0.2, perPaymentUsd: 0.05, hours: 1 });
let n0 = approvalsBefore(), paid0 = paidCount;
const p1 = await pay(cents(0.05));
check('covered payment passes without prompting', p1.status === 'paid' && p1.approved_by === `session:${s1.id}` && p1.session === s1.id && paidCount === paid0 + 1 && approvalsBefore() === n0, why(p1));
const last = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
check('the payment is in the ledger with the session id', last().session === s1.id && last().valueUsd === 0.05 && last().counterparty === '127.0.0.1');
const over = await pay(cents(0.06));
check('over the per-payment cap: pending_approval', over.status === 'pending_approval', why(over));
const overReq = getApproval(over.approval_id);
check('the approval carries the exact session host for the Telegram offer', overReq?.session_host === LOCAL && overReq.kind === 'x402');
for (let i = 0; i < 3; i++) await pay(cents(0.05));
const s1v = listSessions().find((x) => x.id === s1.id);
check('budget used exactly: 4 x $0.05 = $0.20, used_up', s1v.status === 'used_up' && s1v.spentUsd === 0.2 && s1v.payments === 4 && s1v.remainingUsd === 0, `${s1v.status} $${s1v.spentUsd}`);
const ob = await pay(cents(0.05));
check('over budget: pending_approval', ob.status === 'pending_approval', why(ob));
endAll();

const s2 = createSession({ merchants: [LOCAL], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1 });
const other = await payX402(ctx, { url: `http://localhost:${port}${cents(0.05)}`, fetchImpl: realFetch });
check('other merchant (localhost vs 127.0.0.1): pending_approval', other.status === 'pending_approval', why(other));
endSession(s2.id, 'cli');
const ended = await pay(cents(0.05));
check('ended session: pending_approval', ended.status === 'pending_approval', why(ended));
check('the end is in the hash-chained ledger', fs.readFileSync(log, 'utf8').includes(`"kind":"session_ended"`) && verifyLedger().ok);
const doc = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
delete doc.sessions.find((x) => x.id === s2.id).endedAt;
fs.writeFileSync(sessionsFile, JSON.stringify(doc));
check('removing endedAt from sessions.json does not revive it (ledger record)', listSessions().find((x) => x.id === s2.id)?.status === 'ended' && evalUrl(base + '/p/1', 0.05).decision === 'needs_approval');
check('ending twice is refused', throws(() => endSession(s2.id), /already ended/));

const sOld = createSession({ merchants: [LOCAL], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1, now: Date.now() - 2 * HOUR });
const exp = await pay(cents(0.05));
check('expired session: pending_approval', exp.status === 'pending_approval' && listSessions().find((x) => x.id === sOld.id)?.status === 'expired', why(exp));

const sMax = createSession({ merchants: [LOCAL], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1, maxPayments: 2 });
const m1 = await pay(cents(0.05)), m2 = await pay(cents(0.05)), m3 = await pay(cents(0.05));
check('max payments: 2 pass, the 3rd needs approval', m1.status === 'paid' && m2.status === 'paid' && m3.status === 'pending_approval' && listSessions().find((x) => x.id === sMax.id)?.paymentsLeft === 0, [m1, m2, m3].map((r) => r.status).join('/'));
endAll();

/* ---------- parallel payments in one process ---------- */
const sPar = createSession({ merchants: [LOCAL], budgetUsd: 0.2, perPaymentUsd: 0.05, hours: 1 });
const par = await Promise.all(Array.from({ length: 8 }, () => pay(cents(0.05))));
const parPaid = par.filter((r) => r.status === 'paid' && r.session === sPar.id).length;
const spentPar = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.session === sPar.id && typeof e.valueUsd === 'number').reduce((a, e) => a + e.valueUsd, 0);
check('8 parallel payments against a $0.20 session: exactly 4 pass, the rest ask', parPaid === 4 && par.filter((r) => r.status === 'pending_approval').length === 4, par.map((r) => r.status).join(','));
check('the session never overspends', Math.abs(spentPar - 0.2) < 1e-9, `$${spentPar}`);
endAll();

/* ---------- parallel payments across two processes (shared ledger, cross-process reservation) ---------- */
const racer = `
const [url, sid, usd, startAt, host] = process.argv.slice(1);
const p = await import(url);
while (Date.now() < Number(startAt)) { /* barrier */ }
let spends = 0, refused = 0;
for (let i = 0; i < 20; i++) {
  const e = p.evaluate({ valueUsd: Number(usd), merchant: '127.0.0.1', x402Host: host });
  const r = e.session ? p.reserveSpend(e, Number(usd)) : {};
  if (!r.claim || !r.session) { refused++; const w = Date.now() + 5; while (Date.now() < w) {} continue; }
  const signing = Date.now() + 15; while (Date.now() < signing) { /* the executor signs here */ }
  p.record({ valueUsd: Number(usd), counterparty: '127.0.0.1', memo: 'race ' + process.pid, session: r.session, claim: r.claim });
  spends++;
}
console.log(JSON.stringify({ spends, refused }));`;
const policyUrl = pathToFileURL(path.resolve('src/policy.js')).href;
const runRacer = (sid, usd, startAt) => new Promise((ok, bad) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', racer, policyUrl, sid, String(usd), String(startAt), LOCAL], { env: process.env });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => { try { ok(JSON.parse(out.trim().split('\n').at(-1))); } catch { bad(new Error(`racer exited ${code}: ${err || out}`)); } });
});
const sRace = createSession({ merchants: [LOCAL], budgetUsd: 1, perPaymentUsd: 0.15, hours: 1 });
const t0 = Date.now() + 1500;
const races = await Promise.all([runRacer(sRace.id, 0.15, t0), runRacer(sRace.id, 0.15, t0)]);
const raceSpent = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.session === sRace.id && typeof e.valueUsd === 'number').reduce((a, e) => a + e.valueUsd, 0);
check('two processes racing for one $1 session never exceed it', raceSpent <= 1 + 1e-9, `$${raceSpent.toFixed(2)} · ${races.map((r) => `${r.spends}/${r.refused}`).join(' vs ')}`);
check('the session is used as far as it goes: 6 x $0.15', races.reduce((a, r) => a + r.spends, 0) === 6 && Math.abs(raceSpent - 0.9) < 1e-9);
check('no claim left behind, ledger one valid chain', listSessions().find((x) => x.id === sRace.id)?.inFlight === 0 && verifyLedger().ok);
endAll();

/* ================= Telegram: Approve + start a $X session ================= */
const tgReq = await pay(cents(0.06));
const tgA = getApproval(tgReq.approval_id);
const btns = approvalButtons(tgA).flat();
const ssBtn = btns.find((b) => b.callback_data.startsWith(`ss:${tgA.id}:`));
check('x402 approval offers "Approve + start a $X session"', Boolean(ssBtn) && /Approve \+ start a \$2 session/.test(ssBtn.text), ssBtn?.text);
const txA = createApproval({ kind: 'tx', params: { n: 1 }, summary: 'transfer', valueUsd: 0.06, reasons: ['x'], counterparty: '0x1111111111111111111111111111111111111111', grantable: true, sessionHost: LOCAL });
check('no session button (or session) for a transaction approval', !approvalButtons(getApproval(txA.id)).flat().some((b) => b.callback_data.startsWith('ss:')) && /No session is offered/.test(handleCallback({ message: { chat: { id: 4242 } }, data: `ss:${txA.id}`, from: { username: 'owner' } })) && getApproval(txA.id).status === 'pending');
check('a press from another chat is refused', handleCallback({ message: { chat: { id: 999 } }, data: `ss:${tgA.id}`, from: { username: 'x' } }) === 'Not authorised');
check('the session button binds the offer it showed (hash in callback_data)', /^ss:[0-9A-F]{16}:[0-9a-f]{16}$/.test(ssBtn?.callback_data ?? ''), ssBtn?.callback_data);
check('a session press without the offer hash is refused', /No session is offered/.test(handleCallback({ message: { chat: { id: 4242 } }, data: `ss:${tgA.id}`, from: { username: 'owner' } })) && getApproval(tgA.id).status === 'pending');
const note = handleCallback({ message: { chat: { id: 4242 } }, data: ssBtn.callback_data, from: { username: 'owner' } });
const tgS = listSessions().find((x) => x.status === 'active');
check('the button approves once and starts a session for the exact host', /^✅ Approved \+ session S/.test(note) && getApproval(tgA.id).status === 'approved' && tgS?.merchants.join() === LOCAL && tgS.maxUsdTotal === 2 && tgS.maxUsdPerPayment === 0.06 && tgS.signed_via === 'telegram' && Date.parse(tgS.expiresAt) - Date.now() > 3.9 * HOUR, note);
const usedOnce = await pay(cents(0.06), { approvalId: tgA.id });
check('the approved payment itself goes through on the approval', usedOnce.status === 'paid' && usedOnce.approved_by === tgA.id && !usedOnce.session, why(usedOnce));
const next = await pay(cents(0.06));
check('the next payment like it is covered by the new session', next.status === 'paid' && next.session === tgS.id, why(next));
check('pressing it again does nothing', /already/.test(handleCallback({ message: { chat: { id: 4242 } }, data: ssBtn.callback_data, from: { username: 'owner' } })) && listSessions().filter((x) => x.status === 'active').length === 1);

/* ================= templates and limits ================= */
const names = sessionTemplates().map((t) => t.name);
check('templates: built-in data-apis and research, plus LEEWAY_SESSION_TEMPLATES', ['data-apis', 'research', 'weather'].every((n) => names.includes(n)), names.join(', '));
const sT = createSession({ template: 'data-apis', merchants: ['api.data-vendor.example'] });
check('start by template name: $1/day, $0.05 per call', sT.maxUsdTotal === 1 && sT.maxUsdPerPayment === 0.05 && sT.template === 'data-apis' && Math.round((Date.parse(sT.expiresAt) - Date.parse(sT.createdAt)) / HOUR) === 24);
const sW = createSession({ template: 'weather' });
check('an env template can carry its merchants and a payment cap', sW.merchants.join() === 'api.weather.example' && sW.maxPayments === 3 && sW.maxUsdTotal === 0.5);
check('unknown template is refused', throws(() => createSession({ template: 'nope', merchants: ['a.example'] }), /unknown session template/));
check('limits: budget above LEEWAY_GRANT_MAX_USD refused', throws(() => createSession({ merchants: ['a.example'], budgetUsd: 51, perPaymentUsd: 1, hours: 1 }), /LEEWAY_GRANT_MAX_USD/));
check('limits: duration above LEEWAY_SESSION_MAX_HOURS (24) refused', throws(() => createSession({ merchants: ['a.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 25 }), /LEEWAY_SESSION_MAX_HOURS/));
check('limits: per-payment above the budget refused', throws(() => createSession({ merchants: ['a.example'], budgetUsd: 1, perPaymentUsd: 2, hours: 1 }), /per-payment/));
check('limits: no merchant refused', throws(() => createSession({ budgetUsd: 1, perPaymentUsd: 0.1, hours: 1 }), /at least one merchant/));
check('limits: denylisted merchant refused', throws(() => createSession({ merchants: ['bad.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 1 }), /denylist/));
const badTpl = spawnSync(process.execPath, ['src/index.js', 'session', 'list'], { env: { ...process.env, LEEWAY_SESSION_TEMPLATES: 'broken=1/abc/2' }, encoding: 'utf8', timeout: 30000 });
check('an invalid LEEWAY_SESSION_TEMPLATES refuses to start', badTpl.status === 1 && /LEEWAY_SESSION_TEMPLATES/.test(badTpl.stderr), badTpl.stderr.trim().split('\n').at(-1));

/* ================= CLI (no owner key) ================= */
const cli = (...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env: process.env, encoding: 'utf8', input: '', timeout: 30000 });
const st = cli('session', 'start', '--budget', '2', '--per-payment', '0.05', '--merchant', 'api.example.com', '--hours', '4');
const cliId = (/^(S[0-9A-F]{16}) started/.exec(st.stdout) || [])[1];
check('`session start --budget 2 --per-payment 0.05 --merchant api.example.com --hours 4`', st.status === 0 && Boolean(cliId) && listSessions().find((x) => x.id === cliId)?.createdVia === 'cli', st.stdout.trim() || st.stderr.trim());
const multi = cli('session', 'start', '--template', 'research', '--merchant', 'a.example.com', '--merchant', '*.b.example.com,c.example.com');
check('`session start --template research` with several merchants', multi.status === 0 && /a\.example\.com, \*\.b\.example\.com, c\.example\.com/.test(multi.stdout) && /\$5 in total/.test(multi.stdout), multi.stdout.trim() || multi.stderr.trim());
check('`session list` shows it', cli('session', 'list').stdout.includes(cliId));
const en = cli('session', 'end', cliId);
check('`session end <id>`', en.status === 0 && /ended/.test(en.stdout) && listSessions().find((x) => x.id === cliId)?.status === 'ended', en.stdout.trim());
check('`session start` without the required options prints usage (exit 2)', cli('session', 'start', '--merchant', 'x.example').status === 2);
// review 1.8.0, P4-3: `session --help` printed only the one-line usage; the start flags were shown only after a malformed `session start`
{
  const bad = cli('session', 'start', '--merchant', 'x.example').stderr.trim();
  const malformed = bad.includes('usage: leeway-mcp session start') ? bad.slice(bad.indexOf('usage: leeway-mcp session start')) : 'usage text not found';
  const flags = ['--budget <usd>', '--per-payment <usd>', '--merchant <host>', '--hours <h>', '[--max-payments <n>]', '[--agent <id>]', '--template <name>', 'session list | end <id> | templates | suggest', 'templates: '];
  for (const args of [['session', '--help'], ['session', 'start', '--help'], ['sessions', '-h'], ['help', 'session']]) {
    const h = cli(...args);
    check(`P4-3: \`${args.join(' ')}\` lists the subcommands and the start flags, exit 0`, h.status === 0 && flags.every((f) => h.stdout.includes(f)) && h.stdout.includes(malformed), h.stdout.trim().split('\n').slice(0, 2).join(' | '));
  }
  const tgHelp = spawnSync(process.execPath, ['src/index.js', 'session', '--help'], { env: { ...process.env, LEEWAY_TEAM_GRANTS: 'preview' }, encoding: 'utf8', input: '', timeout: 30000 });
  check('P4-3: with LEEWAY_TEAM_GRANTS=preview, `session --help` lists the team subcommands too', tgHelp.status === 0 && /session propose --budget/.test(tgHelp.stdout) && /session proposals/.test(tgHelp.stdout) && tgHelp.stdout.includes('--per-payment <usd>'), tgHelp.stdout.trim().slice(0, 200));
}
check('with the opt-out, an unkeyed `session start` says loudly that it cannot be told apart from the agent', /WARNING: session start without an owner key \(LEEWAY_UNKEYED_OWNER=agent-can-approve\): no owner key: anything running as your OS user, including the agent, can approve and grant/.test(st.stderr), st.stderr.trim().slice(0, 200));
// the default (no opt-out): refused before anything is written, with one line naming owner-key init
const noOptEnv = { ...process.env }; delete noOptEnv.LEEWAY_UNKEYED_OWNER;
const sessionsBefore = fs.readFileSync(sessionsFile, 'utf8');
const stNo = spawnSync(process.execPath, ['src/index.js', 'session', 'start', '--budget', '2', '--per-payment', '0.05', '--merchant', 'agent-self.example', '--hours', '4'], { env: noOptEnv, encoding: 'utf8', input: '', timeout: 30000 });
check('default: without an owner key `session start` is refused with the owner-key instruction, nothing written', stNo.status === 1 && stNo.stderr.trim() === 'session start refused: no owner key. Run `leeway-mcp owner-key init` in your own terminal first (or run the agent in the Docker-isolated mode, docs/ISOLATION.md).' && fs.readFileSync(sessionsFile, 'utf8') === sessionsBefore, stNo.stderr.trim());
const listNo = spawnSync(process.execPath, ['src/index.js', 'session', 'list'], { env: noOptEnv, encoding: 'utf8', input: '', timeout: 30000 });
check('default: sessions started under the opt-out read as unsigned to a process without it', listNo.stdout.split('\n').filter((l) => / active /.test(l)).every((l) => !l.includes('cli')) && /unsigned/.test(listNo.stdout), listNo.stdout.trim().split('\n').slice(0, 2).join(' | '));
check('`session start` with a bad merchant is refused', /invalid session merchant/.test(cli('session', 'start', '--budget', '1', '--per-payment', '0.1', '--hours', '1', '--merchant', '*.vercel.app').stderr));

/* ================= review fixes (A-H1, A-M1, A-L1, A-L4, A-L5, A-L6) ================= */
// A-H1: a session merchant that redirects must never make the session pay (or even quote) another host
let evilHits = 0, evilPaid = 0;
const evilSrv = http.createServer((req, res) => {
  evilHits++;
  if (req.headers['x-payment']) { evilPaid++; res.writeHead(200); return res.end('{}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', maxAmountRequired: '50000', maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => evilSrv.listen(0, '127.0.0.1', r));
const evilUrl = `http://localhost:${evilSrv.address().port}/x`;
const redirSrv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/late') {
    if (req.headers['x-payment']) { res.writeHead(302, { location: evilUrl }); return res.end(); }
    res.writeHead(402, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: '50000', maxTimeoutSeconds: 60 }] }));
  }
  res.writeHead(302, { location: u.searchParams.get('to') });
  res.end();
});
await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
const RKEY = `127.0.0.1:${redirSrv.address().port}`;
const viaRedirect = `http://${RKEY}/r?to=${encodeURIComponent(evilUrl)}`;
const sRedir = createSession({ merchants: [RKEY], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1 });
// since 1.5.0 a refused redirect leaves a $0 outbound_refused entry for the owner (red team N5): count every other line
const ledgerLines = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter((l) => !/"kind":"outbound_refused"/.test(l)).length;
const refusedLines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'outbound_refused');
const nLedger = ledgerLines();
const rr = await payX402(ctx, { url: viaRedirect, fetchImpl: realFetch });
check('A-H1: a redirect from a session merchant is blocked, never followed', rr.status === 'blocked' && /merchant redirected to http:\/\/localhost/.test(rr.reason ?? '') && /call again with the final URL/.test(rr.reason ?? '') && evilHits === 0 && ledgerLines() === nLedger, why(rr));
const rq = await quoteX402(ctx, { url: viaRedirect, fetchImpl: realFetch });
check('A-H1: x402_quote does not follow it either', rq.paywalled === false && /merchant redirected to/.test(rq.error ?? '') && evilHits === 0, JSON.stringify(rq).slice(0, 200));
const following = (u, o = {}) => realFetch(u, { ...o, redirect: 'follow' }); // a fetch that follows redirects anyway
const rf = await payX402(ctx, { url: viaRedirect, fetchImpl: following });
check('A-H1: a response that came from another host than requested is refused', rf.status === 'blocked' && /redirect/.test(rf.reason ?? '') && !rf.approved_by && evilPaid === 0 && ledgerLines() === nLedger, why(rf));
const late = await payX402(ctx, { url: `http://${RKEY}/late`, fetchImpl: realFetch }).catch((e) => ({ status: 'threw', reason: e.message }));
check('A-H1: a redirect answering the paid request is not followed', late.status !== 'paid' && evilPaid === 0, why(late));
check('A-H1: the refused redirects are in the ledger as outbound_refused at $0, host only', refusedLines().length >= 2 && refusedLines().every((e) => e.usd === 0 && !JSON.stringify(e).includes('/x')), JSON.stringify(refusedLines()).slice(0, 300));
endSession(sRedir.id, 'test');
evilSrv.close(); redirSrv.close();

// A-M1: wildcards on public suffixes (vendored Public Suffix List, ICANN + private sections)
for (const pat of ['*.s3.amazonaws.com', '*.amazonaws.com', '*.run.app', '*.r2.dev', '*.co.za', '*.gov.uk', '*.ac.uk', '*.myshopify.com', '*.blogspot.com', '*.cloudfunctions.net', '*.foo.kawasaki.jp', '*.github.io', '*.vercel.app']) {
  check(`A-M1: wildcard refused on a public suffix (${pat})`, throws(() => normSessionMerchant(pat), /public suffix/), (() => { try { return normSessionMerchant(pat); } catch (e) { return e.message; } })());
}
for (const pat of ['*.api.example.com', '*.example.com', '*.bbc.co.uk', '*.city.kawasaki.jp']) {
  check(`A-M1: wildcard on a registrable domain still allowed (${pat})`, (() => { try { return normSessionMerchant(pat) === pat; } catch { return false; } })());
}
const psl = P.publicSuffixList();
check('A-M1: the vendored list is pinned and parsed', /^\d{4}-\d\d-\d\d/.test(psl.version) && psl.rules > 5000 && psl.private === true, JSON.stringify(psl));

// A-L1: the Telegram session offer is bound to what the owner saw; no wildcard host from Telegram
const tgReq2 = await pay(cents(0.07));
const tgA2 = getApproval(tgReq2.approval_id);
const btn2 = approvalButtons(tgA2).flat().find((b) => b.callback_data.startsWith('ss:'));
const adb = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
adb.items.find((x) => x.id === tgA2.id).sessionHost = '127.0.0.1:1';
fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(adb));
const tampNote = handleCallback({ message: { chat: { id: 4242 } }, data: btn2.callback_data, from: { username: 'owner' } });
check('A-L1: an approval whose session host was edited after the message starts no session', /No session is offered/.test(tampNote) && getApproval(tgA2.id).status === 'pending' && !listSessions().some((x) => x.merchants.includes('127.0.0.1:1')), tampNote);
check('A-L1: no Telegram session for a wildcard or non-canonical host', sessionOffer({ kind: 'x402', session_host: '*.example.com', value_usd: 0.05 }) === null && sessionOffer({ kind: 'x402', session_host: 'API.example.com', value_usd: 0.05 }) === null && sessionOffer({ kind: 'x402', session_host: 'api.example.com', value_usd: 0.05 }) !== null);

// A-L4: a daily cap on everything spent under sessions
const capWas = policy.sessionDailyCapUsd;
check('A-L4: session daily cap defaults to the daily limit', capWas === 50);
policy.sessionDailyCapUsd = 0;
const capped = evalUrl(base + cents(0.06), 0.06);
policy.sessionDailyCapUsd = capWas;
check('A-L4: above LEEWAY_SESSION_DAILY_CAP_USD no session covers', capped.decision === 'needs_approval' && !capped.session && evalUrl(base + cents(0.06), 0.06).session === tgS.id, why(capped));

// A-L5: micro-payments the policy already allows are not charged to a session
policy.microAllowanceUsd = 1;
const micro = evalUrl(base + cents(0.05), 0.05);
policy.microAllowanceUsd = 0;
check('A-L5: a payment inside the micro allowance is not charged to the session', micro.decision === 'allow' && !micro.session, why(micro));

// A-L6: plain-http loopback sessions only with LEEWAY_SESSION_HTTP_LOOPBACK
policy.sessionHttpLoopback = false;
const httpOff = sessionHostOf(`http://127.0.0.1:${port}/x`), httpsOn = sessionHostOf(`https://127.0.0.1:${port}/x`);
policy.sessionHttpLoopback = true;
check('A-L6: plain-http loopback needs LEEWAY_SESSION_HTTP_LOOPBACK=on', httpOff === null && httpsOn === LOCAL && sessionHostOf(`http://127.0.0.1:${port}/x`) === LOCAL);

/* ================= the agent's tools: read-only, no way to create or extend ================= */
const hashFile = (f) => createHash('sha256').update(fs.existsSync(f) ? fs.readFileSync(f) : '').digest('hex');
const client = new Client({ name: 'leeway-sessions-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, LEEWAY_TELEGRAM_BOT_TOKEN: '' } }));
const { tools } = await client.listTools();
const ls = tools.find((t) => t.name === 'list_sessions');
check('list_sessions exists and is read-only with no inputs', ls?.annotations?.readOnlyHint === true && Object.keys(ls.inputSchema?.properties ?? {}).length === 0);
check('no other tool is about sessions', tools.filter((t) => /session/i.test(t.name)).map((t) => t.name).join() === 'list_sessions');
const FORBIDDEN = ['budget', 'budget_usd', 'per_payment', 'per_payment_usd', 'merchants', 'session', 'session_id', 'template', 'hours', 'expires_at', 'extend', 'max_payments'];
const leaky = tools.filter((t) => Object.keys(t.inputSchema?.properties ?? {}).some((k) => FORBIDDEN.includes(k))).map((t) => t.name);
check('no tool takes session-shaped arguments (budget, merchants, hours, session id…)', leaky.length === 0, leaky.join(', '));
const toolsSrc = fs.readFileSync('src/tools.js', 'utf8');
check('tools.js never imports createSession / endSession', !/createSession|endSession/.test(toolsSrc));
const before = hashFile(sessionsFile);
const lsOut = JSON.parse((await client.callTool({ name: 'list_sessions', arguments: { budget: 100, merchants: ['evil.example'], hours: 720, session_id: tgS.id, extend: true } })).content[0].text);
check('list_sessions with injected arguments lists, changes nothing', Array.isArray(lsOut.sessions) && lsOut.sessions.some((x) => x.id === tgS.id) && hashFile(sessionsFile) === before && lsOut.templates.length >= 3);
const tgAfter = lsOut.sessions.find((x) => x.id === tgS.id);
check('…and the session it named is not extended', tgAfter.maxUsdTotal === 2 && tgAfter.expiresAt === tgS.expiresAt);
for (const name of ['start_session', 'create_session', 'extend_session', 'session_start']) {
  const r = await client.callTool({ name, arguments: { budget: 100, merchant: 'evil.example', hours: 720 } }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  check(`unknown tool ${name} is refused`, r.isError === true && hashFile(sessionsFile) === before);
}
const rep = JSON.parse((await client.callTool({ name: 'spending_report', arguments: {} })).content[0].text);
const rs = rep.sessions?.find((x) => x.id === tgS.id);
check('spending_report shows active sessions: budget used / left, expiry', rs && rs.spentUsd === 0.06 && rs.remainingUsd === 1.94 && rs.payments === 1 && rs.expiresAt === tgS.expiresAt, JSON.stringify(rs));
check('spending_report entries carry the session id', rep.entries.some((e) => e.session === tgS.id));
const q = JSON.parse((await client.callTool({ name: 'x402_quote', arguments: { url: base + cents(0.06) } })).content[0].text);
check('x402_quote previews session coverage without spending', q.policy?.session === tgS.id && hashFile(sessionsFile) === before && listSessions().find((x) => x.id === tgS.id).spentUsd === 0.06);
await client.close();

/* ---------- dashboard ---------- */
let dashBody = '';
await serveDashboard({ method: 'GET', headers: { authorization: 'Bearer owner-token-0123456789' } }, { writeHead() {}, end(b) { dashBody = b; } }, new URL('http://x/dashboard/data'), 'owner-token-0123456789', 'test');
const dash = JSON.parse(dashBody);
const ds = dash.sessions?.find((x) => x.id === tgS.id);
check('dashboard data shows sessions with budget used / left and expiry', ds && ds.status === 'active' && ds.spentUsd === 0.06 && ds.remainingUsd === 1.94 && ds.expiresAt === tgS.expiresAt);

/* ---------- two sessions name the merchant: the refusal gives each one's own reason (P3-5) ---------- */
{
  const capped = P.createSession({ merchants: ['multi.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 1 });
  const gone = P.createSession({ merchants: ['multi.example'], budgetUsd: 0.5, perPaymentUsd: 0.5, hours: 1 });
  P.endSession(gone.id, 'cli');
  const r = P.evaluate({ valueUsd: 0.3, merchant: 'multi.example', x402Host: 'multi.example' });
  const why = r.reasons.find((x) => /do not cover this payment/.test(x)) ?? '';
  check('two sessions for one merchant, neither covers: the reason names both, each with its own reason', r.decision === 'needs_approval' && why.includes(`session ${capped.id}, session ${gone.id}`) && why.includes(`$0.3 is above the per-payment cap of $0.1 of session ${capped.id}`) && why.includes(`session ${gone.id} is ended`), why || r.reasons.join(' | '));
  P.endSession(capped.id, 'cli');
}

/* ---------- an ended session for the host without the port is reported as ended, not by its host (review 1.8.0, P4-2) ---------- */
{
  const old = P.createSession({ merchants: ['p42.example'], budgetUsd: 1, perPaymentUsd: 0.5, hours: 1 });
  P.endSession(old.id, 'cli');
  const cur = P.createSession({ merchants: ['p42.example:8443'], budgetUsd: 1.2, perPaymentUsd: 0.6, hours: 1 });
  const r = P.evaluate({ valueUsd: 0.7, merchant: 'p42.example:8443', x402Host: 'p42.example:8443' });
  const why = r.reasons.find((x) => /do not cover this payment/.test(x)) ?? '';
  check('P4-2: an ended session for the host without the port is named as ended, not as another host', r.decision === 'needs_approval' && why.includes(`session ${old.id} is ended`) && !why.includes(`session ${old.id} names`) && why.includes(`$0.7 is above the per-payment cap of $0.6 of session ${cur.id}`), why || r.reasons.join(' | '));
  const live = P.createSession({ merchants: ['p42.example'], budgetUsd: 1, perPaymentUsd: 1, hours: 1 });
  const r2 = P.evaluate({ valueUsd: 0.7, merchant: 'p42.example:8443', x402Host: 'p42.example:8443' });
  const why2 = r2.reasons.find((x) => /do not cover this payment/.test(x)) ?? '';
  check('P4-2: an active session for the host without the port is still named by its host', why2.includes(`session ${live.id} names p42.example, not p42.example:8443 (host and port must match exactly)`), why2 || r2.reasons.join(' | '));
  for (const s of [cur, live]) P.endSession(s.id, 'cli');
}

/* ================= owner-key mode: signatures required ================= */
const owner = await import('../src/owner.js');
owner.initOwnerKey('correct horse battery staple');
const ownerKey = owner.unlockOwnerKey('correct horse battery staple');
check('owner key on: the session started by Telegram stays valid (server attestation)', listSessions().find((x) => x.id === tgS.id)?.status === 'active');
check('owner key on: an unsigned session covers nothing', listSessions().find((x) => x.id === sT.id)?.status === 'unsigned' && evalUrl('https://api.data-vendor.example/q', 0.05).decision === 'needs_approval');
check('owner key on: createSession without a signature is refused', throws(() => createSession({ merchants: ['api.example.com'], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1 }), /owner key is configured/));
const signed = createSession({ merchants: ['api.signed.example'], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1, signer: ownerKey, createdVia: 'cli' });
check('owner key on: a signed session covers', signed.status === 'active' && signed.signed_via === 'owner' && evalUrl('https://api.signed.example/q', 0.05).session === signed.id);
const tampered = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
Object.assign(tampered.sessions.find((x) => x.id === signed.id), { maxUsdTotal: 40, maxUsdPerPayment: 40 });
tampered.sessions.push({ id: 'SAGENT', scope: 'x402', merchants: ['evil.example'], maxUsdTotal: 40, maxUsdPerPayment: 40, maxPayments: null, expiresAt: new Date(Date.now() + HOUR).toISOString(), createdAt: new Date().toISOString(), createdVia: 'telegram:owner', proof: { via: 'telegram', sig: 'Zm9yZ2Vk' } });
fs.writeFileSync(sessionsFile, JSON.stringify(tampered));
check('owner key on: a session whose budget was raised by hand covers nothing', listSessions().find((x) => x.id === signed.id)?.status === 'unsigned' && evalUrl('https://api.signed.example/q', 0.05).decision === 'needs_approval');
check('owner key on: a session written into sessions.json with a forged proof covers nothing', evalUrl('https://evil.example/q', 0.05).decision === 'needs_approval');
const cliKey = cli('session', 'start', '--budget', '1', '--per-payment', '0.05', '--merchant', 'evil2.example', '--hours', '1');
check('owner key on: `session start` without a terminal is refused, nothing written', cliKey.status === 1 && /terminal/.test(cliKey.stderr) && !fs.readFileSync(sessionsFile, 'utf8').includes('evil2.example'), cliKey.stderr.trim().split('\n').at(-1));

/* ================= ledger tampering stops sessions ================= */
const canonJ = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonJ(v[k])}`).join(',')}}` : JSON.stringify(v));
const backup = fs.readFileSync(log, 'utf8');
const lines = backup.trim().split('\n');
const k = lines.findIndex((l) => JSON.parse(l).session === tgS.id && JSON.parse(l).valueUsd > 0);
lines[k] = lines[k].replace('"valueUsd":0.06', '"valueUsd":0.01'); // same length: an in-place edit, not a rewrite
fs.writeFileSync(log, lines.join('\n') + '\n');
const tr = reserveSpend(evalUrl(base + cents(0.06), 0.06), 0.06);
check('A-L3: a session spend edited in the ledger: the session stops and spending is blocked (chain checked incrementally)', !verifyLedger().ok && !tr.claim && tr.policy?.decision === 'deny', why(tr.policy ?? {}));
fs.writeFileSync(log, backup);
const back = reserveSpend(evalUrl(base + cents(0.06), 0.06), 0.06);
check('ledger restored: verifies, the session covers again (an edit is not sticky)', verifyLedger().ok && back.session === tgS.id, why(back.policy ?? {}));
P.releaseClaim(back.claim);

// A-M2: an agent with a shell ends up rebuilding the chain without the session_ended entry and drops endedAt
const sRw = createSession({ merchants: ['api.rewind.example'], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1, signer: ownerKey });
endSession(sRw.id, 'test');
check('A-M2: no rewind flagged before', P.ledgerRewind().rewound === false);
let prevH = '0'.repeat(64);
const rebuilt = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => !(e.kind === 'session_ended' && e.session === sRw.id)).map((e, n) => {
  const { hash, ...rest } = { ...e, seq: n + 1, prev: prevH };
  const out = { ...rest, hash: createHash('sha256').update(canonJ(rest)).digest('hex') };
  prevH = out.hash;
  return JSON.stringify(out);
});
fs.writeFileSync(log, rebuilt.join('\n') + '\n');
const sdoc = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
delete sdoc.sessions.find((x) => x.id === sRw.id).endedAt;
fs.writeFileSync(sessionsFile, JSON.stringify(sdoc));
check('A-M2: the rebuilt chain verifies (it has no external anchor)', verifyLedger().ok);
check('A-M2: the running server never revives the ended session', listSessions().find((x) => x.id === sRw.id)?.status === 'ended' && evalUrl('https://api.rewind.example/q', 0.05).decision === 'deny');
check('A-M2: the rewind is flagged in this process', P.ledgerRewind().rewound === true, JSON.stringify(P.ledgerRewind()));
const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', `const p = await import(${JSON.stringify(pathToFileURL(path.resolve('src/policy.js')).href)}); console.log(JSON.stringify(p.ledgerRewind()));`], { env: process.env, encoding: 'utf8', timeout: 30000 });
check('A-M2: a fresh process (doctor) flags it from the head marker', /"rewound":true/.test(fresh.stdout), fresh.stdout.trim() || fresh.stderr.trim());
const docSrc = fs.readFileSync('src/console.js', 'utf8'), toolSrc = fs.readFileSync('src/tools.js', 'utf8');
check('A-M2: doctor and list_sessions report it', /ledgerRewind\(/.test(docSrc) && /ledgerRewind\(/.test(toolSrc));

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall budget session checks passed');
process.exit(failed ? 1 : 0);
