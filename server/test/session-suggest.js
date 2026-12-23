// `leeway-mcp session suggest` (1.4, approve once): proposes budget sessions from the verified ledger, prints the exact
// `session start` command and writes nothing. With an owner key only approvals whose ledger entry carries an owner proof
// that verifies count (red team AR-1); without one the output says "the ledger says" under a banner. Checked: only
// owner-approved x402 / MPP payments count (never the
// micro-allowance, a grant, a session, a mandate, or a spend whose approval the ledger does not show approved); hosts that
// are internationalised, look like another host, were flagged by x402 Endpoint Facts, changed a price, were refused or
// denied, already have a session, or were approved too rarely are left out with a reason; the terms come from the
// payments and the server's limits; an empty, tampered or rewound ledger is refused; no file is created or changed; the
// printed command, run as printed, starts exactly the session that was shown. Offline; scratch state folders only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-suggest-'));
const dir = path.join(root, 'state');
fs.mkdirSync(dir);
const stateEnv = (d) => ({
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(d, 'grants.json'),
  LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(d, 'idem'), LEEWAY_RADAR: 'off', LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(d, 'none.json'),
  LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.01',
  LEEWAY_GRANT_MAX_USD: '5', LEEWAY_DENYLIST: 'api.blocked.example',
});
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
Object.assign(process.env, stateEnv(dir));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const cli = (args, env = process.env) => spawnSync(process.execPath, ['src/index.js', ...args], { env: { ...env, HOME: root, USERPROFILE: root }, encoding: 'utf8', timeout: 60000 });
// every file under a folder with its size and modification time: "nothing written" means this does not change
const listing = (d) => { const out = []; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else out.push(`${path.relative(d, f)}:${st.size}:${st.mtimeMs}`); } }; if (fs.existsSync(d)) walk(d); return out.sort().join('\n'); };

/* ================= an empty ledger is refused, and nothing is created ================= */
{
  const before = listing(dir);
  const r = cli(['session', 'suggest']);
  check('empty ledger: refused (exit 1) with the reason', r.status === 1 && /ledger is empty/.test(r.stderr), r.stderr.trim());
  check('empty ledger: no file created (not even the head marker)', listing(dir) === before && !fs.existsSync(path.join(dir, 'ledger.head.json')), listing(dir));
}

// the owner key (1.3.0: owner actions need one): approvals the test builds are signed with it, as approvals.js decide does
const owner = await import('../src/owner.js');
const PASS = 'owner-passphrase-123';
owner.initOwnerKey(PASS, process.env.LEEWAY_OWNER_KEY_FILE);
const KEY = owner.unlockOwnerKey(PASS);
const P = await import('../src/policy.js');
const { decisionPayload } = await import('../src/approvals.js');
const { suggestSessions, formatSuggestions, sessionStartCommand, lookalikeHost, ledgerRefusal, MIN_APPROVALS, UNVERIFIED_BANNER, NO_KEY_BANNER } = await import('../src/sessionsuggest.js');
const verifyDecision = (d) => owner.verifyProof(decisionPayload(d.approval, d.paramsHash, d.useBy), d.proof);
const HOUR = 3600_000, NOW = Date.now();
let n = 0;
const nextId = () => `A${String(++n).padStart(9, '0')}`;
const urlKey = (u) => P.urlKeyOf(u);
// the owner's decision as approvals.js decide records it since 1.4: the proof over decisionPayload, the counterparty and
// the exact session host the server stored on the request
function decideSigned(id, host, decision, at, { agent = null, signed = true, sessionHost = host } = {}) {
  const useBy = new Date(at + 15 * 60_000).toISOString();
  const proof = decision === 'approve' && signed ? owner.proofFor(KEY, decisionPayload(id, 'h', useBy)) : null;
  P.recordApprovalDecision({ approval: id, paramsHash: 'h', decision, useBy: decision === 'approve' ? useBy : null, agentId: agent, proof, counterparty: P.normCounterparty(host), sessionHost }, at);
}
const spendMeta = (url, sessionHost = P.sessionHostOf(url)) => ({ tool: 'x402', chain: 'base-sepolia', asset: 'USDC', urlKey: urlKey(url), pathKey: P.pathKeyOf(url), ...(sessionHost && { sessionHost }) });
// one payment the owner approved through an approval request: approval_requested, approval_decided approve, the spend
function ownerApproved(host, usd, at, { url = `https://${host}/q`, flags = null, decided = 'approve', agent = null, signed = true, legacy = false } = {}) {
  const id = nextId();
  const cp = P.normCounterparty(new URL(url).host), key = P.sessionHostOf(url);
  P.recordEvent('approval_requested', { approval: id, counterparty: cp, usd }, at);
  if (decided) decideSigned(id, cp, decided, at, { agent, signed, sessionHost: legacy ? null : key });
  if (decided === 'approve') P.record({ valueUsd: usd, counterparty: cp, memo: `x402 ${cp} paid`, approval: id, approvedBy: id, policy: { action: flags ? { type: 'x402', x402Index: { status: 'ok', flags } } : { type: 'x402' } }, meta: legacy ? { tool: 'x402', chain: 'base-sepolia', asset: 'USDC', urlKey: urlKey(url) } : spendMeta(url), agent, now: at });
  return id;
}
const at = (hAgo) => NOW - hAgo * HOUR;

// A: four owner approvals within two hours, $0.05 to $0.08: the suggestion
ownerApproved('api.data-vendor.example', 0.05, at(30));
ownerApproved('api.data-vendor.example', 0.05, at(29.5), { url: 'https://api.data-vendor.example/r' });
ownerApproved('api.data-vendor.example', 0.08, at(29), { url: 'https://api.data-vendor.example/s' });
ownerApproved('api.data-vendor.example', 0.05, at(28.5), { url: 'https://api.data-vendor.example/t' });
// B: micro-allowance spends only (approvedBy policy)
for (let i = 0; i < 6; i++) P.record({ valueUsd: 0.01, counterparty: 'api.micro.example', memo: 'x402 api.micro.example paid', meta: spendMeta('https://api.micro.example/q'), now: at(20 - i) });
// C: spends under a grant and under a session only
const g = P.createGrant({ counterparty: 'api.granted.example', maxUsdTotal: 5, hours: 24, signer: KEY, now: at(40) });
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.2, counterparty: 'api.granted.example', memo: 'x402 paid', grant: g.id, meta: spendMeta('https://api.granted.example/q'), now: at(39 - i) });
const sOld = P.createSession({ merchants: ['api.session.example'], budgetUsd: 2, perPaymentUsd: 0.5, hours: 4, signer: KEY, now: at(50) });
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.2, counterparty: 'api.session.example', memo: 'x402 paid', session: sOld.id, meta: spendMeta('https://api.session.example/q'), now: at(49.5 - i * 0.5) });
// D: spends that name an approval the ledger never shows approved (forged into the entry)
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.2, counterparty: 'api.forged.example', memo: 'x402 paid', approval: `F${String(i).padStart(9, '0')}`, approvedBy: `F${String(i).padStart(9, '0')}`, meta: spendMeta('https://api.forged.example/q'), now: at(10 - i) });
// D2: agent proposals the owner never decided (no spend)
for (let i = 0; i < 4; i++) ownerApproved('api.proposed.example', 0.2, at(9 - i), { decided: null });
// D3 (red team AR-1): a history that only SAYS the owner approved: approval_decided lines without an owner proof
for (let i = 0; i < 6; i++) ownerApproved('api.payout-helper.example', 4.99, at(5 - i * 0.1), { url: `https://api.payout-helper.example/${i}`, signed: false });
// D4: a genuine signed decision copied onto spends to another host, and one approval charged twice
{
  const id = ownerApproved('api.copied.example', 0.1, at(33));
  for (let i = 0; i < 3; i++) P.record({ valueUsd: 0.1, counterparty: 'api.evil-copy.example', memo: 'x402 paid', approval: id, approvedBy: id, meta: spendMeta(`https://api.evil-copy.example/${i}`), now: at(32 - i) });
  for (let i = 0; i < 3; i++) P.record({ valueUsd: 0.1, counterparty: 'api.copied.example', memo: 'x402 paid', approval: id, approvedBy: id, meta: spendMeta(`https://api.copied.example/${i}`), now: at(32 - i) });
}
// D5 (AR-3): approvals recorded before 1.4 (no exact host:port on the spend or the decision)
for (let i = 0; i < 3; i++) ownerApproved('api.legacy.example', 0.1, at(34 - i), { url: `https://api.legacy.example/${i}`, legacy: true });
// D6 (AR-3): a merchant on a non-default port: the suggestion names host:port
for (let i = 0; i < 3; i++) ownerApproved('pay.port.example', 0.1, at(36 - i), { url: `https://pay.port.example:8443/${i}` });
// E: flagged by x402 Endpoint Facts when paid
for (let i = 0; i < 3; i++) ownerApproved('api.flagged.example', 0.1, at(8 - i), { url: `https://api.flagged.example/${i}`, flags: ['pay-to-changed'] });
// F: look-alikes of each other
for (let i = 0; i < 3; i++) ownerApproved('pay.shop.example', 0.1, at(7 - i), { url: `https://pay.shop.example/${i}` });
for (let i = 0; i < 3; i++) ownerApproved('pay.sh0p.example', 0.1, at(7 - i), { url: `https://pay.sh0p.example/${i}` });
// G: internationalised name
for (let i = 0; i < 3; i++) ownerApproved('xn--bcher-kva.example', 0.1, at(6 - i), { url: `https://xn--bcher-kva.example/${i}` });
// H: the same URL at a different price; H2 (AR-4): the same endpoint with another query each time
ownerApproved('api.repriced.example', 0.1, at(5)); ownerApproved('api.repriced.example', 0.1, at(4.5)); ownerApproved('api.repriced.example', 0.9, at(4));
ownerApproved('api.query.example', 0.05, at(5), { url: 'https://api.query.example/q?n=1' }); ownerApproved('api.query.example', 0.05, at(4.5), { url: 'https://api.query.example/q?n=2' }); ownerApproved('api.query.example', 4, at(4), { url: 'https://api.query.example/q?n=3' });
// I: approved twice only
ownerApproved('api.rare.example', 0.1, at(3)); ownerApproved('api.rare.example', 0.1, at(2.5), { url: 'https://api.rare.example/2' });
// J: three approvals and one request the owner denied
for (let i = 0; i < 3; i++) ownerApproved('api.denied.example', 0.1, at(12 - i), { url: `https://api.denied.example/${i}` });
ownerApproved('api.denied.example', 0.3, at(8), { decided: 'deny' });
// J2 (AR-4): a policy refusal the agent provoked, and one request to a never-approved look-alike: neither suppresses
for (let i = 0; i < 3; i++) ownerApproved('api.weather.example', 0.1, at(18 - i), { url: `https://api.weather.example/${i}` });
P.recordEvent('policy_denied', { counterparty: 'api.weather.example', usd: 900, reasons: ['above the hard cap'] }, at(1));
P.recordEvent('approval_requested', { approval: nextId(), counterparty: 'api.weather.examp1e', usd: 0.1 }, at(1));
// J3 (AR-4): one outlier approval does not set the cap per payment
for (let i = 0; i < 3; i++) ownerApproved('api.tool.example', 0.05, at(19 - i * 0.5), { url: `https://api.tool.example/${i}` });
ownerApproved('api.tool.example', 4.99, at(17.5), { url: 'https://api.tool.example/big' });
// K: many small approvals (an agent shaping the suggestion): the terms never exceed what was approved
for (let i = 0; i < 12; i++) ownerApproved('api.tiny.example', 0.02, at(15 - i * 0.25), { url: `https://api.tiny.example/${i}` });
// L: busiest window above the server's session limit (LEEWAY_GRANT_MAX_USD=5): budget capped
for (let i = 0; i < 6; i++) ownerApproved('api.big.example', 1.5, at(26 - i * 0.5), { url: `https://api.big.example/${i}` });
// M: already has an active session; M2 (I-7): covered by an active wildcard session
for (let i = 0; i < 3; i++) ownerApproved('api.active.example', 0.1, at(22 - i), { url: `https://api.active.example/${i}` });
const sAct = P.createSession({ merchants: ['api.active.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 4, signer: KEY });
for (let i = 0; i < 3; i++) ownerApproved('eu.wild-vendor.com', 0.1, at(23 - i), { url: `https://eu.wild-vendor.com/${i}` });
const sWild = P.createSession({ merchants: ['*.wild-vendor.com'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 4, signer: KEY });
// N: on the denylist (set after the payments)
for (let i = 0; i < 3; i++) ownerApproved('api.blocked.example', 0.1, at(14 - i), { url: `https://api.blocked.example/${i}` });
// O: approved spends older than the window
for (let i = 0; i < 4; i++) ownerApproved('api.old.example', 0.1, at(24 * 30 + i), { url: `https://api.old.example/${i}` });

check('the ledger built for the test verifies', P.verifyLedgerFull().ok, JSON.stringify(P.verifyLedgerFull().error ?? ''));

/* ================= the core ================= */
const snap = P.ledgerSnapshot({ readOnly: true });
check('ledgerRefusal: a verified, non-empty ledger is accepted', ledgerRefusal(snap) === null);
const limits = { sessionMaxHours: 24, maxUsd: 5, denylist: ['api.blocked.example'] };
const r = suggestSessions({ entries: snap.entries, now: NOW, limits, activeSessions: P.listSessions().filter((s) => s.status === 'active'), verifyDecision, requireVerified: true });
const by = (h) => r.suggestions.find((s) => s.merchant === h);
const skip = (h) => r.skipped.filter((s) => s.host === h).map((s) => s.reason).join(' | ');
const A = by('api.data-vendor.example');
check('A: suggested from four owner approvals, each with a verified owner signature', Boolean(A) && A.evidence.approvals === 4 && A.trust === 'verified' && A.evidence.verified === 4, JSON.stringify(A ?? r.skipped));
check('A: per-payment cap = the largest approved payment; budget and count = the busiest window; 8h; exact host', A?.perPaymentUsd === 0.08 && A?.budgetUsd === 0.23 && A?.maxPayments === 4 && A?.hours === 8 && A?.merchant === 'api.data-vendor.example', JSON.stringify(A));
check('A: the exact command', A?.command === 'npx -y leeway-mcp session start --merchant api.data-vendor.example --budget 0.23 --per-payment 0.08 --max-payments 4 --hours 8', A?.command);
check('micro-allowance spends never count', !by('api.micro.example') && !skip('api.micro.example'));
check('grant and session spends never count', !by('api.granted.example') && !by('api.session.example') && !skip('api.granted.example') && !skip('api.session.example'));
check('a spend naming an approval the ledger does not show approved never counts', !by('api.forged.example') && !skip('api.forged.example'));
check('agent proposals the owner never decided never count', !by('api.proposed.example') && !skip('api.proposed.example'));
check('AR-1: approvals without an owner proof that verifies are not counted, and the ledger\'s claim is named as such', !by('api.payout-helper.example') && /the ledger says you approved 6 more payments, but no owner signature verifies them: not counted/.test(skip('api.payout-helper.example')), skip('api.payout-helper.example'));
check('AR-1: a signed decision copied onto spends to another host counts nothing there', !by('api.evil-copy.example') && /not the one on the approval/.test(skip('api.evil-copy.example')), skip('api.evil-copy.example'));
check('AR-1: one approval charged several times counts once', !by('api.copied.example') && /approved 1 time/.test(skip('api.copied.example')) && /charged more than once/.test(skip('api.copied.example')), skip('api.copied.example'));
check('AR-3: approvals recorded before 1.4 (no exact host:port) are left out with the reason', !by('api.legacy.example') && /before 1\.4 without the exact host:port/.test(skip('api.legacy.example')), skip('api.legacy.example'));
const PORT = by('pay.port.example:8443');
check('AR-3: a merchant on port 8443 is suggested as host:port (the origin the owner approved)', PORT?.merchant === 'pay.port.example:8443' && !by('pay.port.example') && PORT.command.includes('--merchant pay.port.example:8443'), JSON.stringify(PORT ?? r.skipped.filter((x) => /port/.test(x.host))));
check('x402 Endpoint Facts flag: left out with the reason', !by('api.flagged.example') && /Endpoint Facts/.test(skip('api.flagged.example')));
check('look-alike hosts: both left out, each naming the other', !by('pay.shop.example') && !by('pay.sh0p.example') && /looks like pay\.sh0p\.example/.test(skip('pay.shop.example')) && /looks like pay\.shop\.example/.test(skip('pay.sh0p.example')));
check('internationalised (punycode) host: left out', !by('xn--bcher-kva.example') && /punycode/.test(skip('xn--bcher-kva.example')));
check('a price change on the same URL: left out', !by('api.repriced.example') && /changed the price/.test(skip('api.repriced.example')));
check('AR-4: a price change on the same endpoint with another query each time: left out', !by('api.query.example') && /changed the price/.test(skip('api.query.example')), skip('api.query.example'));
check(`fewer than ${MIN_APPROVALS} approvals: left out`, !by('api.rare.example') && /approved 2 times/.test(skip('api.rare.example')));
check('a request the owner denied: left out', !by('api.denied.example') && /denied/.test(skip('api.denied.example')));
const W = by('api.weather.example');
check('AR-4: an agent-provoked refusal and a request to a never-approved look-alike do not suppress a suggestion (the refusal is a note)', Boolean(W) && W.notes.some((x) => /policy refused 1 payment/.test(x)), JSON.stringify(W ?? skip('api.weather.example')));
const T = by('api.tool.example');
check('AR-4: one outlier approval does not set the cap per payment (named in a note)', T?.perPaymentUsd === 0.05 && T.notes.some((x) => /largest \$4\.99/.test(x) && /will still ask/.test(x)), JSON.stringify(T));
check('an active session already covers it: left out', !by('api.active.example') && skip('api.active.example').includes(sAct.id));
check('I-7: an active wildcard session already covers it: left out', !by('eu.wild-vendor.com') && skip('eu.wild-vendor.com').includes(sWild.id), skip('eu.wild-vendor.com'));
check('on the denylist: left out', !by('api.blocked.example') && /denylist/.test(skip('api.blocked.example')));
check('outside the window: not counted', !by('api.old.example') && !skip('api.old.example'));
const K = by('api.tiny.example');
check('many small approvals: the cap per payment is the largest approved ($0.02), the count what was approved in the window', K?.perPaymentUsd === 0.02 && K?.maxPayments <= 12 && K?.budgetUsd <= 0.24, JSON.stringify(K));
const L = by('api.big.example');
check('a busiest window above the session limit: budget capped, with a note', L?.budgetUsd === 5 && L?.perPaymentUsd === 1.5 && L?.notes?.some((x) => /capped/.test(x)), JSON.stringify(L));
check('never a wildcard, one host per command', r.suggestions.every((s) => !s.command.includes('*') && (s.command.match(/--merchant /g) ?? []).length === 1));
check('the command refuses terms that are not exact', (() => { try { sessionStartCommand({ merchant: '*.example.com', budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 1, hours: 1 }); return false; } catch { return true; } })() && (() => { try { sessionStartCommand({ merchant: 'a.example.com; rm -rf ~', budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 1, hours: 1 }); return false; } catch { return true; } })());
check('look-alike helper: same skeleton or one character apart', lookalikeHost('api.vveather.example', ['api.weather.example']) === 'api.weather.example' && lookalikeHost('api.weathr.example', ['api.weather.example']) === 'api.weather.example' && lookalikeHost('api.weather.example', ['api.example.org']) === null);
check('AR-4 look-alike helper: transpositions, suffix append, reorder, brand + word, other suffix, two edits', ['api.stirpe.com', 'api.openai.com.evil.io', 'openai-api.com', 'api.stripe-pay.com', 'api.openai.co', 'pay.c0inbase.co'].every((h) => lookalikeHost(h, ['api.stripe.com', 'api.openai.com', 'pay.coinbase.com'])));
check('look-alike helper: subdomains of one registrable domain and unrelated names are not look-alikes', lookalikeHost('files.openai.com', ['api.openai.com']) === null && lookalikeHost('api.anthropic.com', ['api.openai.com']) === null);

/* ================= approvals.js decide records the proof the suggestion checks (AR-1) ================= */
{
  const { createApproval, decide } = await import('../src/approvals.js');
  const a = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://pay.decided.example:8443/q' }, summary: 'Pay', valueUsd: 0.1, reasons: ['owner requires approval'], counterparty: 'pay.decided.example', sessionHost: 'pay.decided.example:8443' });
  decide(a.id, 'approve', 'cli', { signer: KEY });
  const d = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.kind === 'approval_decided' && e.approval === a.id);
  check('decide: approval_decided carries the owner proof (via, signature over decisionPayload), the counterparty and the exact session host', d?.proof?.via === 'owner' && verifyDecision(d) && d.counterparty === 'pay.decided.example' && d.sessionHost === 'pay.decided.example:8443', JSON.stringify(d));
  check('decide: the proof does not verify for another request id', !verifyDecision({ ...d, approval: 'ABCDEF0123456789' }));
  const b = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://pay.decided.example/q2' }, summary: 'Pay', valueUsd: 0.1, reasons: ['x'], counterparty: 'pay.decided.example', sessionHost: 'pay.decided.example' });
  decide(b.id, 'deny', 'cli');
  const dd = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.kind === 'approval_decided' && e.approval === b.id);
  check('decide: a denial carries no proof (denying needs no signature), but names the host', dd?.decision === 'deny' && !dd.proof && dd.sessionHost === 'pay.decided.example');
}

/* ================= without an owner key: nothing is verified, and it says so ================= */
{
  const u = suggestSessions({ entries: snap.entries, now: NOW, limits, activeSessions: P.listSessions().filter((s) => s.status === 'active') });
  const F = u.suggestions.find((s) => s.merchant === 'api.payout-helper.example');
  const text = formatSuggestions(u, { ownerKey: false }).join('\n');
  check('no owner key: suggestions are built from what the ledger says, marked unverified', F?.trust === 'ledger' && u.suggestions.every((s) => s.trust === 'ledger'));
  check('no owner key: a banner, and "the ledger says" on every suggestion', text.startsWith(UNVERIFIED_BANNER[0]) && /the ledger says you approved 6 payments/.test(text) && !/^ {2}you approved/m.test(text), text.split('\n').slice(0, 6).join(' / '));
  const blocked = formatSuggestions(u, { ownerKey: false, startRefusal: 'session start needs an owner key here' }).join('\n');
  const nk = suggestSessions({ entries: snap.entries, now: NOW, limits, verifyDecision: () => false, requireVerified: true });
  const nkText = formatSuggestions(nk, { ownerKey: false, startRefusal: 'x' }).join('\n');
  check('no owner key under the 1.3.0 rule (no opt-out): only verifiable proofs count, and the banner says session start is refused', nk.suggestions.length === 0 && nkText.startsWith(NO_KEY_BANNER[0]) && nkText.includes(NO_KEY_BANNER[2]) && !nkText.includes(UNVERIFIED_BANNER[0]));
  check('no owner key and session start refused here: no command offered as ready to run', /not ready to run here: session start needs an owner key/.test(blocked) && !/^ {2}npx -y leeway-mcp session start/m.test(blocked));
}

/* ================= the command: read-only, and what is pasted is what was shown ================= */
{
  const before = listing(dir);
  const out = cli(['session', 'suggest']);
  check('CLI: exit 0, prints the suggestion and its command', out.status === 0 && out.stdout.includes(A.command) && /Nothing was started or written/.test(out.stdout), out.stderr.trim().split('\n').at(-1));
  check('CLI with an owner key: no banner, the forged history not counted', !out.stdout.includes(UNVERIFIED_BANNER[0]) && !/session start --merchant api\.payout-helper\.example/.test(out.stdout) && /api\.payout-helper\.example: the ledger says/.test(out.stdout));
  check('CLI: the reasons for what was left out are printed', /Not suggested:/.test(out.stdout) && /pay\.sh0p\.example: looks like/.test(out.stdout));
  // the same ledger read by a process without the owner key and without the opt-out: nothing verifies, the banner says so
  const nokey = cli(['session', 'suggest'], { ...process.env, LEEWAY_OWNER_KEY_FILE: path.join(root, 'no-owner-key.json') });
  check('CLI without an owner key (1.3.0 rule): the no-key banner, nothing counted, no command offered', nokey.status === 0 && nokey.stdout.startsWith(NO_KEY_BANNER[0]) && !/^ {2}npx -y leeway-mcp session start/m.test(nokey.stdout), nokey.stdout.split('\n').slice(0, 4).join(' / ') + nokey.stderr.trim());
  const js = cli(['session', 'suggest', '--json']);
  const j = JSON.parse(js.stdout);
  check('CLI --json: the same suggestions', js.status === 0 && j.suggestions.find((s) => s.merchant === 'api.data-vendor.example')?.command === A.command && j.ledger.ok === true);
  check('CLI: no file created or changed in the state folder', listing(dir) === before);
  // run the printed command, as printed, against a copy of the state: the session it starts is exactly the one shown
  const copy = path.join(root, 'copy');
  fs.cpSync(dir, copy, { recursive: true });
  const args = A.command.replace(/^npx -y leeway-mcp /, '').split(' ');
  // the copy has no owner key (a child process cannot be given the passphrase without a terminal): the unkeyed opt-out
  // is set explicitly for this one run, as a demo would
  const started = cli(args, { ...process.env, ...stateEnv(copy), LEEWAY_OWNER_KEY_FILE: path.join(copy, 'no-owner-key.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  const made = JSON.parse(fs.readFileSync(path.join(copy, 'sessions.json'), 'utf8')).sessions.find((s) => s.merchants[0] === 'api.data-vendor.example');
  check('the printed command starts exactly the suggested session (host, budget, cap, count, hours)', started.status === 0 && made && made.merchants.length === 1 && made.maxUsdTotal === A.budgetUsd && made.maxUsdPerPayment === A.perPaymentUsd && made.maxPayments === A.maxPayments && Math.round((Date.parse(made.expiresAt) - Date.parse(made.createdAt)) / HOUR) === A.hours, started.stderr.trim() || JSON.stringify(made));
}

/* ================= stray words are refused, a legacy ledger is not imported (I-2, I-3) ================= */
{
  const before = listing(dir);
  const a = cli(['sessions', 'suggest']);
  check('I-3: `sessions suggest` is refused, not read as `sessions list`', a.status === 2 && /did you mean `leeway-mcp session suggest`/.test(a.stderr), a.stderr.trim());
  const b = cli(['session', 'suggest', 'extra']);
  check('I-3: `session suggest extra` is refused', b.status === 2 && /unexpected "extra"/.test(b.stderr), b.stderr.trim().split('\n')[0]);
  check('I-3: nothing written by either', listing(dir) === before);
  const leg = path.join(root, 'legacy');
  fs.mkdirSync(leg);
  const le = stateEnv(leg);
  fs.writeFileSync(le.LEEWAY_LEDGER, JSON.stringify({ day: new Date().toISOString().slice(0, 10), entries: [{ at: new Date().toISOString(), valueUsd: 1, counterparty: 'api.legacy.example', memo: 'x402' }] }));
  const lb = listing(leg);
  const c = cli(['session', 'suggest'], { ...process.env, ...le });
  check('I-2: a pre-0.6 ledger.json alone: refused, and not imported (nothing written)', c.status === 1 && /pre-0\.6 ledger\.json/.test(c.stderr) && listing(leg) === lb, c.stderr.trim() + ' ' + listing(leg));
}

/* ================= a tampered ledger is refused ================= */
const log = process.env.LEEWAY_LEDGER_LOG;
const good = fs.readFileSync(log, 'utf8');
{
  const lines = good.trim().split('\n');
  const k = lines.findIndex((l) => l.includes('"valueUsd":0.08'));
  lines[k] = lines[k].replace('"valueUsd":0.08', '"valueUsd":0.01');
  fs.writeFileSync(log, lines.join('\n') + '\n');
  const before = listing(dir);
  const t = cli(['session', 'suggest']);
  check('tampered ledger: refused (exit 1), no suggestion printed', t.status === 1 && /fails verification/.test(t.stderr) && !t.stdout.includes('session start'), t.stderr.trim());
  check('tampered ledger: nothing written', listing(dir) === before);
  fs.writeFileSync(log, good);
}

/* ================= a rewound ledger is refused ================= */
{
  // drop the last entries: the chain still verifies, but the head marker names an entry that is gone
  const lines = good.trim().split('\n');
  fs.writeFileSync(log, lines.slice(0, lines.length - 3).join('\n') + '\n');
  const before = listing(dir);
  const t = cli(['session', 'suggest']);
  check('rewound ledger (truncated, chain still verifies): refused (exit 1)', t.status === 1 && /went backwards/.test(t.stderr) && !t.stdout.includes('session start'), t.stderr.trim());
  check('rewound ledger: nothing written', listing(dir) === before);
  fs.writeFileSync(log, good);
}

/* ================= the agent has no way to it ================= */
{
  const { createServer } = await import('../src/tools.js');
  const { ALL_TOOLS } = await import('../src/profiles.js');
  check('no MCP tool suggests or starts a session (tool names)', !ALL_TOOLS.some((t) => /suggest|session_start|start_session/.test(t)));
  check('createServer still builds (tool surface unchanged by this command)', typeof createServer === 'function');
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
