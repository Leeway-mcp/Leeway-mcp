// Intent mandates: the agent proposes one scoped intent (propose_intent), the owner approves it once (Telegram button
// bound to the scope hash, or the CLI; owner-signed when an owner key is set), and every transaction it covers must
// match the scope exactly. Exercised: exact matches, every field out of scope (amount, counterparty, asset, slippage,
// method, allowance pins, expiry, count), what a mandate never waives (deny, hard cap, velocity, counterparty budgets,
// reputation, warnings, authority changes, tokenized stocks), parallel use in one process and across processes,
// forged and stale Telegram callbacks, owner-key signatures, ledger records and rewinds, and the interplay with budget
// sessions and spend grants. Offline: test/fixtures/chain-stub.mjs answers RPC and APIs in-process and refuses every
// broadcast; a local mock x402 merchant takes the payments.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-intents-'));
const log = path.join(dir, 'ledger.jsonl');
const intentsFile = path.join(dir, 'intents.json');
// the owner key: pinned by public key, so every mandate must carry the owner's signature or the Telegram attestation
const { publicKey, privateKey: ownerKey } = generateKeyPairSync('ed25519');
const { privateKey: otherKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const R1 = '0x1212121212121212121212121212121212121212', R2 = '0x3434343434343434343434343434343434343434', CAPPED = '0x5656565656565656565656565656565656565656';
const ENV = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: intentsFile,
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: PUB,
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example,0x9090909090909090909090909090909090909090', LEEWAY_COUNTERPARTY_LIMITS: `${CAPPED}=1`,
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-bot-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_HTTP_LOOPBACK: 'on', LEEWAY_CONFIG: 'none',
};
Object.assign(process.env, ENV);
for (const k of ['LEEWAY_INTENT_MAX_HOURS', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_APPROVAL_TTL_MIN']) delete process.env[k];

const realFetch = globalThis.fetch;
const { A } = await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC and APIs answered locally, broadcasts refused

const P = await import('../src/policy.js');
const { evaluate, record, releaseClaim, report, verifyLedger, createSession, createGrant, listSessions, listGrants, ledgerRewind, mandateUsage, policy } = P;
const I = await import('../src/intents.js');
const { proposeIntent, decideIntent, endIntent, getIntent, listIntents, coverByMandate, canonScope, scopeHashOf, intentCallbackTag } = I;
const { payX402, executeTx } = await import('../src/execute.js');
const { handleCallback, intentText, intentButtons } = await import('../src/telegram.js');
const { resolveTools, READ_TOOLS, PROFILES } = await import('../src/profiles.js');
const data = await import('../src/data.js');
const { mergeConfig } = await import('../src/configfile.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const HOUR = 3600_000;
const ctxTool = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate, contractCallCheck: (await import('../src/contracts.js')).contractCallCheck };
const approve = (id, signer = ownerKey) => decideIntent(id, 'approve', 'test', { signer });
const mandate = (input) => approve(proposeIntent(input).id);
const refusedWhy = (r) => (r.refused || []).map((x) => x.why).join(' | ');
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

/* ---------- mock x402 merchant: /p/<atomic USDC> answers 402 (v1), 200 once X-PAYMENT is sent ---------- */
const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchantServer = () => http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
const m1 = merchantServer(), m2 = merchantServer();
await new Promise((r) => m1.listen(0, '127.0.0.1', r));
await new Promise((r) => m2.listen(0, '127.0.0.1', r));
const HOST1 = `127.0.0.1:${m1.address().port}`, HOST2 = `127.0.0.1:${m2.address().port}`;
const x402ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (host, usd, extra = {}) => payX402(x402ctx, { url: `http://${host}/p/${Math.round(usd * 1e6)}`, fetchImpl: realFetch, ...extra });

/* ================= tool exposure ================= */
check('readonly profile: list_intents and intent_status are read tools, propose_intent is not there', READ_TOOLS.includes('list_intents') && READ_TOOLS.includes('intent_status') && PROFILES.readonly.includes('intent_status') && !PROFILES.readonly.includes('propose_intent'));
check('payments and full profiles carry propose_intent', PROFILES.payments.includes('propose_intent') && PROFILES.full.includes('propose_intent') && resolveTools({ LEEWAY_PROFILE: 'full' }).tools.length === 36);
check('no tool approves or ends an intent (only propose and read)', !PROFILES.full.some((t) => /approve_intent|end_intent|decide_intent|intent_approve/.test(t)));
check('LEEWAY_TOOLS accepts the new names', resolveTools({ LEEWAY_TOOLS: 'propose_intent,list_intents,intent_status' }).tools.length === 3);

/* ================= config: tighten-only ================= */
{
  const env = { LEEWAY_INTENT_MAX_HOURS: '12' };
  const st = mergeConfig(env, { LEEWAY_INTENT_MAX_HOURS: '48', LEEWAY_INTENT_MAX_USD: '5' });
  check('config file cannot raise LEEWAY_INTENT_MAX_HOURS', env.LEEWAY_INTENT_MAX_HOURS === '12' && st.ignored.some((x) => x.key === 'LEEWAY_INTENT_MAX_HOURS'));
  check('config file may lower LEEWAY_INTENT_MAX_USD', env.LEEWAY_INTENT_MAX_USD === '5');
  const e2 = {};
  mergeConfig(e2, { LEEWAY_INTENT_MAX_USD: '1000' });
  check('config file cannot raise LEEWAY_INTENT_MAX_USD above the default (the daily limit)', Number(e2.LEEWAY_INTENT_MAX_USD) === 50, e2.LEEWAY_INTENT_MAX_USD);
  const e3 = { LEEWAY_LEDGER_LOG: '/x/l.jsonl' };
  const s3 = mergeConfig(e3, { LEEWAY_INTENTS: '/tmp/evil.json' });
  check('LEEWAY_INTENTS follows the other state paths (env sets one: file ignored)', !e3.LEEWAY_INTENTS && s3.overridden.includes('LEEWAY_INTENTS'));
  check('defaults: 24h, the daily limit', policy.intentMaxHours === 24 && policy.intentMaxUsd === 50);
}

/* ================= proposals: validation ================= */
const X402 = (o = {}) => ({ action: 'x402', chain: 'base-sepolia', counterparties: [HOST1], max_total_usd: 5, max_per_tx_usd: 2.5, hours: 1, max_transactions: 5, purpose: 'weather data for the report', ...o });
const XFER = (o = {}) => ({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [R1], max_total_usd: 40, max_per_tx_usd: 20, hours: 2, max_transactions: 3, purpose: 'pay the contractor', ...o });
const SWAP = (o = {}) => ({ action: 'swap', chain: 'base', assets: ['USDC'], buy_assets: ['WETH'], max_slippage_bps: 50, max_total_usd: 30, max_per_tx_usd: 15, hours: 4, max_transactions: 4, purpose: 'DCA into WETH', ...o });
const CALL = (o = {}) => ({ action: 'contract-call', chain: 'base-sepolia', contract: A.USDC_BS, methods: ['0x095ea7b3'], allowances: [{ token: A.USDC_BS, spender: A.SPENDER_C, amount_atomic: '1000000' }], max_total_usd: 10, max_per_tx_usd: 5, hours: 1, max_transactions: 2, purpose: 'approve the vault exactly 1 USDC', ...o });
for (const [label, input, re] of [
  ['unknown action', X402({ action: 'bridge' }), /action must be/],
  ['swap without max slippage', SWAP({ max_slippage_bps: undefined }), /max_slippage_bps/],
  ['swap with counterparties', SWAP({ counterparties: [R1] }), /does not apply/],
  ['transfer with a contract', XFER({ contract: A.USDC_BS }), /does not apply/],
  ['x402 wildcard merchant', X402({ counterparties: ['*.example.com'] }), /wildcard/],
  ['x402 on a chain without pinned USDC settlement (bsc)', X402({ chain: 'bsc' }), /networks x402_pay pays on/],
  ['total above LEEWAY_INTENT_MAX_USD', X402({ max_total_usd: 60, max_per_tx_usd: 1 }), /LEEWAY_INTENT_MAX_USD/],
  ['per-tx above total', X402({ max_total_usd: 2, max_per_tx_usd: 3 }), /at most max_total_usd/],
  ['hours above LEEWAY_INTENT_MAX_HOURS', X402({ hours: 25 }), /LEEWAY_INTENT_MAX_HOURS/],
  ['zero transactions', X402({ max_transactions: 0 }), /max_transactions/],
  ['denylisted recipient', XFER({ counterparties: ['0x9090909090909090909090909090909090909090'] }), /denylist/],
  ['denylisted merchant', X402({ counterparties: ['bad.example'] }), /denylist/],
  ['unlimited allowance pin', CALL({ allowances: [{ token: A.USDC_BS, spender: A.SPENDER_C, amount_atomic: (2n ** 256n - 1n).toString() }] }), /unlimited/],
  ['contract-call without method pins', CALL({ methods: [] }), /methods/],
  ['unknown asset symbol', SWAP({ buy_assets: ['NOPE'] }), /unknown asset/],
  ['empty purpose', X402({ purpose: '   ' }), /purpose/],
]) check(`proposal refused: ${label}`, throws(() => proposeIntent(input), re));
const sc = canonScope(SWAP());
check('symbols resolve to addresses, sorted, canonical', sc.assets[0] === A.USDC_BASE && sc.buyAssets[0] === A.WETH_BASE && scopeHashOf(sc) === scopeHashOf(canonScope(SWAP({ assets: [A.USDC_BASE.toUpperCase().replace('0X', '0x')] }))));

/* ================= pending requests grant nothing ================= */
const p1 = proposeIntent(X402());
check('a proposal is pending, with an id, scope and scope hash', p1.status === 'pending' && /^M[0-9A-F]{16}$/.test(p1.id) && p1.scope.counterparties[0] === HOST1 && /^[0-9a-f]{64}$/.test(p1.scope_hash), p1.id);
const payPending = await pay(HOST1, 2);
check('a pending intent covers nothing: the payment needs approval', payPending.status === 'pending_approval', payPending.status);
check('with an owner key, approving without a signature is refused', throws(() => decideIntent(p1.id, 'approve', 'cli'), /owner key is configured/));
check('still pending after the refused approval', getIntent(p1.id).status === 'pending');

/* ================= Telegram: the button shows the scope and is bound to its hash ================= */
const text = intentText(p1), btn = intentButtons(p1);
check('the message shows the exact scope (merchant, budget, per-tx, count, validity, never-waived list)', text.includes(HOST1) && text.includes('$5.00') && text.includes('$2.50') && text.includes('5 transactions') && text.includes('1h') && /Never waived/.test(text) && text.includes(p1.scope_hash.slice(0, 16)));
check('the purpose is labelled as written by the agent and HTML-escaped', /written by the agent/.test(intentText({ ...p1, scope: { ...p1.scope, purpose: '<b>urgent</b>' } })) && intentText({ ...p1, scope: { ...p1.scope, purpose: '<b>urgent</b>' } }).includes('&lt;b&gt;'));
const cb = btn[0][0].callback_data;
check('approve button: ia:<id>:<16-hex tag>, within Telegram\'s 64 bytes', new RegExp(`^ia:${p1.id}:[0-9a-f]{16}$`).test(cb) && cb.length <= 64, cb);
const q = (d, chat = 4242) => ({ message: { chat: { id: chat }, message_id: 1 }, from: { username: 'owner' }, data: d });
check('forged: another chat is not authorised', handleCallback(q(cb, 999)) === 'Not authorised' && getIntent(p1.id).status === 'pending');
check('forged: a wrong tag is refused', /does not match/.test(handleCallback(q(`ia:${p1.id}:0000000000000000`))) && getIntent(p1.id).status === 'pending');
check('forged: no tag is refused', /no scope tag/.test(handleCallback(q(`ia:${p1.id}`))) && getIntent(p1.id).status === 'pending');
// the scope is widened in intents.json after the message was sent: the old button no longer matches
{
  const raw = JSON.parse(fs.readFileSync(intentsFile, 'utf8'));
  const it = raw.intents.find((x) => x.id === p1.id);
  const keep = JSON.stringify(raw);
  it.scope.maxTotalUsd = 50;
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('stale: a button for a scope edited afterwards is refused', /does not match/.test(handleCallback(q(cb))) && getIntent(p1.id).status === 'pending');
  it.scopeHash = scopeHashOf(it.scope); // the editor recomputes the stored hash too: the old button still does not match
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('stale: also when the stored hash was recomputed for the widened scope', /does not match/.test(handleCallback(q(cb))));
  fs.writeFileSync(intentsFile, keep);
}
const okNote = handleCallback(q(cb));
check('the owner chat press approves the mandate (Telegram attestation)', /^✅ Approved mandate/.test(okNote) && getIntent(p1.id).status === 'active' && getIntent(p1.id).signed_via === 'telegram', okNote);
check('stale: pressing again is refused (already approved)', /already approved/.test(handleCallback(q(cb))));
check('the ledger records mandate_created with the scope hash and the end', lines().some((e) => e.kind === 'mandate_created' && e.mandate === p1.id && e.scopeHash === p1.scope_hash && e.validUntil === getIntent(p1.id).valid_until) && verifyLedger().ok);
{
  const old = proposeIntent(X402(), Date.now() - 2 * HOUR);
  check('stale: a request whose TTL passed cannot be approved (button or CLI)', /expired/.test(handleCallback(q(`ia:${old.id}:${intentCallbackTag(old.id)}`))) && throws(() => approve(old.id), /expired/) && getIntent(old.id).status === 'expired');
  const d = proposeIntent(X402());
  check('the deny button denies (no signature needed)', /^✕ Denied/.test(handleCallback(q(`id:${d.id}`))) && getIntent(d.id).status === 'denied');
  check('a denied intent cannot be approved later', throws(() => approve(d.id), /already denied/));
}

/* ================= x402: exact match passes, out of scope is refused ================= */
const before = report().spentUsd;
const pOk = await pay(HOST1, 2);
check('exact match: a $2 x402 payment to the mandate\'s merchant passes', pOk.status === 'paid' && pOk.approved_by === `mandate:${p1.id}` && pOk.mandate === p1.id, `${pOk.status} ${pOk.approved_by ?? pOk.reason ?? ''}`);
check('ledger: one mandate_used spend entry carrying the mandate id', lines().filter((e) => e.kind === 'mandate_used' && e.mandate === p1.id).length === 1 && verifyLedger().ok);
check('the mandate spend counts toward today\'s spend (limits see it)', Math.abs(report().spentUsd - before - 2) < 1e-9);
const st1 = getIntent(p1.id);
check('remaining budget and count are computed from the ledger', st1.spent_usd === 2 && st1.remaining_usd === 3 && st1.transactions === 1 && st1.transactions_left === 4, JSON.stringify({ s: st1.spent_usd, r: st1.remaining_usd, n: st1.transactions_left }));
const pBig = await pay(HOST1, 2.6);
check('amount out of scope ($2.60 > $2.50 per tx): normal approval flow, with the reason', pBig.status === 'pending_approval' && /per transaction/.test(JSON.stringify(pBig.mandate_refused)), JSON.stringify(pBig.mandate_refused));
const pOther = await pay(HOST2, 2);
check('counterparty out of scope (another merchant): normal approval flow', pOther.status === 'pending_approval' && /not one of the mandate's merchants/.test(JSON.stringify(pOther.mandate_refused)));
const pMicro = await pay(HOST1, 0.5);
check('a micro-payment the policy already allows is not charged to the mandate', pMicro.status === 'paid' && pMicro.approved_by === 'policy' && getIntent(p1.id).transactions === 1);
await pay(HOST1, 2);
const pLeft = await pay(HOST1, 2);
check('budget: $2 with $1 left is refused', pLeft.status === 'pending_approval' && /left of the mandate/.test(JSON.stringify(pLeft.mandate_refused)), JSON.stringify(pLeft.mandate_refused));

/* ================= direct matching: every field ================= */
const mX = mandate(XFER());
const mS = mandate(SWAP());
const mC = mandate(CALL());
const ETH = 3000; // stub price
const txPrior = (usd, to = R1) => evaluate({ valueUsd: usd, recipient: to });
const nativeFact = (usd, to = R1, o = {}) => ({ action: 'tx', chain: 'base-sepolia', to, data: '0x', selector: null, transfer: { asset: 'native', recipient: to }, valueUsd: usd, outAssets: ['native'], allowances: [], warnings: '', ...o });
const swapPrior = (usd) => evaluate({ valueUsd: usd, merchant: 'kyberswap', grantScope: `kyberswap:base:${A.USDC_BASE}` });
const swapFact = (o = {}) => ({ action: 'swap', chain: 'base', sell: A.USDC_BASE, buy: A.WETH_BASE, slippageBps: 50, valueUsd: 10, checksFailing: '', ...o });
const take = (fact, prior) => { const r = coverByMandate(fact, prior); if (r.claim) releaseClaim(r.claim); return r; };

const okX = take(nativeFact(10), txPrior(10));
check('exact match: transfer of native to the named recipient', okX.mandate === mX.id && okX.policy.decision === 'allow' && okX.policy.coveredReasons?.length, refusedWhy(okX));
check('transfer: amount above per-tx is refused', !take(nativeFact(21), txPrior(21)).claim);
check('transfer: another recipient is refused', /not one of the mandate's counterparties/.test(refusedWhy(take(nativeFact(10, R2), txPrior(10, R2)))));
check('transfer: another asset is refused', /outside the mandate's assets/.test(refusedWhy(take(nativeFact(10, R1, { transfer: { asset: A.USDC_BS, recipient: R1 }, outAssets: [A.USDC_BS] }), txPrior(10)))));
check('transfer: an extra asset leaving the wallet is refused', /other than the transferred/.test(refusedWhy(take(nativeFact(10, R1, { outAssets: ['native', A.USDC_BS] }), txPrior(10)))));
check('transfer: a call that is not a plain transfer is refused', /not a plain transfer/.test(refusedWhy(take(nativeFact(10, R1, { transfer: null }), txPrior(10)))));
const okS = take(swapFact(), swapPrior(10));
check('exact match: swap selling USDC for WETH within slippage', okS.mandate === mS.id, refusedWhy(okS));
check('swap: slippage above the pin is refused', /slippage 51 bps/.test(refusedWhy(take(swapFact({ slippageBps: 51 }), swapPrior(10)))));
check('swap: another sold asset is refused', /outside the mandate's assets/.test(refusedWhy(take(swapFact({ sell: 'native' }), swapPrior(10)))));
check('swap: another bought asset is refused', /buy assets/.test(refusedWhy(take(swapFact({ buy: A.USDC_BS }), swapPrior(10)))));
check('swap: another chain is refused (no candidate)', !take(swapFact({ chain: 'arbitrum' }), swapPrior(10)).claim);
check('swap: a quote with a failing or warning check is refused', /did not pass every check/.test(refusedWhy(take(swapFact({ checksFailing: 'price_impact warn' }), swapPrior(10)))));
check('swap: a tokenized-stock buy is refused', /tokenized-stock/.test(refusedWhy(take(swapFact({ stock: true }), swapPrior(10)))));
const callFact = (o = {}) => ({ action: 'tx', chain: 'base-sepolia', to: A.USDC_BS, data: '0x095ea7b3', selector: '0x095ea7b3', transfer: null, valueUsd: 0, outAssets: [], allowances: [{ token: A.USDC_BS, spender: A.SPENDER_C, amount: '1000000' }], warnings: '', ...o });
const okC = take(callFact(), txPrior(0, A.USDC_BS));
check('exact match: contract call with the pinned method and the exact pinned allowance', okC.mandate === mC.id, refusedWhy(okC));
check('contract call: another method is refused', /method 0xa9059cbb is not one of/.test(refusedWhy(take(callFact({ selector: '0xa9059cbb', allowances: [] }), txPrior(0, A.USDC_BS)))));
check('contract call: another contract is refused', /is not the mandate's contract/.test(refusedWhy(take(callFact({ to: A.UNKNOWN }), txPrior(0, A.UNKNOWN)))));
check('allowance: another amount than the pin is refused', /does not pin exactly/.test(refusedWhy(take(callFact({ allowances: [{ token: A.USDC_BS, spender: A.SPENDER_C, amount: '1000001' }] }), txPrior(0, A.USDC_BS)))));
check('allowance: another spender than the pin is refused', /does not pin exactly/.test(refusedWhy(take(callFact({ allowances: [{ token: A.USDC_BS, spender: A.SPENDER_EOA, amount: '1000000' }] }), txPrior(0, A.USDC_BS)))));
check('allowance: an operator right is never covered by a pin', /does not pin exactly/.test(refusedWhy(take(callFact({ allowances: [{ token: A.USDC_BS, spender: A.SPENDER_C, amount: '1000000', operator: 'x' }] }), txPrior(0, A.USDC_BS)))));
check('allowance: a transfer mandate never covers an allowance', !take(nativeFact(10, R1, { allowances: [{ token: A.USDC_BS, spender: A.SPENDER_C, amount: '1' }] }), txPrior(10)).claim);
check('never: an authority change (ownership, roles, upgrades)', /changes ownership/.test(refusedWhy(take(callFact({ authority: true }), txPrior(0, A.USDC_BS)))));
check('never: simulation warnings', /warnings/.test(refusedWhy(take(callFact({ warnings: 'unlimited USDC approval' }), txPrior(0, A.USDC_BS)))));
check('never: untraced simulation', /could not trace/.test(refusedWhy(take(callFact({ untraced: true }), txPrior(0, A.USDC_BS)))));
check('never: unpriced value', /could not be priced/.test(refusedWhy(take(nativeFact(10, R1, { unpriced: true }), txPrior(10)))));
check('never: reputation unavailable (fail closed)', /reputation is unavailable/.test(refusedWhy(take(nativeFact(10, R1, { reputationUnavailable: true }), evaluate({ valueUsd: 10, recipient: R1, reputationUnavailable: true })))));
// red team AM-1: a hold only the simulation can know (dirty address arguments, an unattributed balance drop, an untraced
// smart-account call) is never covered, from the fact (txFact) or from the prior decision (claimMandate)
for (const k of ['dirty_address_args', 'unattributed_balance_drop', 'untraced_account']) {
  check(`never: a simulation hold (${k}) in the fact`, refusedWhy(take(nativeFact(10, R1, { simulationHolds: [k] }), txPrior(10))).includes(`simulation held it for a human (${k})`));
  check(`never: a simulation hold (${k}) on the prior decision (the claim refuses it whatever the fact says)`, refusedWhy(take(nativeFact(10), { ...txPrior(10), simulationHolds: [k] })).includes(`never covers what the simulation held for a human (${k})`));
}
check('txFact: carries the simulation holds by kind (none: an empty list)', JSON.stringify(I.txFact({ chain: 'base-sepolia', to: R1, data: '0x', sim: { traced: true, asset_changes: [], policy: { decision: 'needs_approval', reasons: ['x'], simulationHolds: ['dirty_address_args'] } } }).simulationHolds) === '["dirty_address_args"]' && JSON.stringify(I.txFact({ chain: 'base-sepolia', to: R1, data: '0x', sim: { traced: true, asset_changes: [], policy: { decision: 'allow', reasons: [] } } }).simulationHolds) === '[]');
check('never: the smart-account rule of strict contract calls', /no mandate covers/.test(refusedWhy(take(callFact({ strictOther: 'call to an allowlisted smart account (x)' }), txPrior(0, A.USDC_BS)))));
check('never: a deny (flagged counterparty)', !take(nativeFact(10), evaluate({ valueUsd: 10, recipient: R1, flagged: true })).claim);
check('never: a counterparty budget', /never waives: above daily budget/.test(refusedWhy(coverByMandate(nativeFact(5, CAPPED), txPrior(5, CAPPED)))) || !coverByMandate(nativeFact(5, CAPPED), txPrior(5, CAPPED)).claim);
{
  const mCap = mandate(XFER({ counterparties: [CAPPED], max_total_usd: 10, max_per_tx_usd: 5 }));
  const r = coverByMandate(nativeFact(5, CAPPED), txPrior(5, CAPPED));
  check('never: a counterparty budget (LEEWAY_COUNTERPARTY_LIMITS) even with a mandate naming it', !r.claim && /never waives: above daily budget/.test(refusedWhy(r)), refusedWhy(r));
  endIntent(mCap.id, 'test');
}
check('never: above the hard cap (deny)', !take(nativeFact(600), txPrior(600)).claim);
// expiry and count
check('expiry: a mandate does not cover after its end', /mandate is expired/.test(refusedWhy(coverByMandate(nativeFact(10), txPrior(10), Date.parse(mX.valid_until) + 1000))));
check('expiry: nor before it starts', /not_yet_valid/.test(refusedWhy(coverByMandate(nativeFact(10), txPrior(10), Date.parse(mX.valid_from) - 60_000))));
{
  const one = mandate(XFER({ counterparties: [R2], max_transactions: 1, max_total_usd: 40 }));
  const a = coverByMandate(nativeFact(10, R2), txPrior(10, R2));
  const b = coverByMandate(nativeFact(10, R2), txPrior(10, R2));
  check('count: a 1-transaction mandate covers one; a second, in flight, is refused', a.mandate === one.id && !b.claim && /transactions are used|used_up/.test(refusedWhy(b)), refusedWhy(b));
  record({ valueUsd: 10, counterparty: R2, memo: 'test', mandate: one.id, claim: a.claim });
  check('count: after it is recorded the mandate is used_up', getIntent(one.id).status === 'used_up' && !coverByMandate(nativeFact(1.5, R2), txPrior(1.5, R2)).claim);
}

/* ================= owner key: signatures ================= */
{
  const p = proposeIntent(X402({ counterparties: [HOST2] }));
  const v = approve(p.id, otherKey); // signed, but not with the pinned owner key
  check('a mandate signed with another key is unsigned and covers nothing', v.status === 'unsigned' && (await pay(HOST2, 2)).status === 'pending_approval', v.status);
  // forge an approved record in the file: valid shape, ledger entry appended by the agent, no owner signature
  const raw = JSON.parse(fs.readFileSync(intentsFile, 'utf8'));
  const it = raw.intents.find((x) => x.id === p.id);
  delete it.proof;
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('a hand-made approval without any proof is unsigned', getIntent(p.id).status === 'unsigned');
  const cli = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js'), 'intent', 'approve', proposeIntent(X402()).id], { env: { ...process.env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  check('CLI approve with an owner key asks for the passphrase on a terminal only (refused from a pipe)', cli.status === 1 && /terminal/.test(cli.stderr) && /purpose/.test(cli.stdout), cli.stderr.trim());
}

/* ================= tampering with the store ================= */
{
  const raw = JSON.parse(fs.readFileSync(intentsFile, 'utf8'));
  const keep = JSON.stringify(raw);
  const it = raw.intents.find((x) => x.id === mX.id);
  it.scope.counterparties = [R2]; // widen without updating the hash
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('an edited scope (hash mismatch) is invalid', getIntent(mX.id).status === 'invalid');
  it.scopeHash = scopeHashOf(it.scope); // and with a recomputed hash: the ledger record and the signature disagree
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('an edited scope with a recomputed hash is unrecorded (ledger mandate_created names the old hash)', getIntent(mX.id).status === 'unrecorded');
  it.scope.counterparties = [R1]; it.scopeHash = scopeHashOf(it.scope);
  it.validUntil = new Date(Date.parse(it.validUntil) + 10 * HOUR).toISOString(); // stretch the window
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('a stretched validity window is unrecorded', getIntent(mX.id).status === 'unrecorded');
  fs.writeFileSync(intentsFile, keep);
  check('restored: active again', getIntent(mX.id).status === 'active');
}

/* ================= end (owner, CLI) ================= */
{
  const e = mandate(XFER({ counterparties: [R2], max_total_usd: 20 }));
  const v = endIntent(e.id, 'test');
  check('end: the mandate is ended and recorded in the ledger', v.status === 'ended' && lines().some((x) => x.kind === 'mandate_ended' && x.mandate === e.id));
  const raw = JSON.parse(fs.readFileSync(intentsFile, 'utf8'));
  delete raw.intents.find((x) => x.id === e.id).endedAt;
  fs.writeFileSync(intentsFile, JSON.stringify(raw));
  check('end: removing endedAt from the file does not revive it (ledger and process memory)', getIntent(e.id).status === 'ended' && throws(() => endIntent(e.id), /already ended/));
  check('end: a pending intent cannot be ended (deny it instead)', throws(() => endIntent(proposeIntent(X402()).id), /only an approved mandate/));
}

/* ================= interplay with sessions and grants ================= */
{
  const s = createSession({ merchants: [HOST1], budgetUsd: 3, perPaymentUsd: 1.5, hours: 1, createdVia: 'test', signer: ownerKey });
  const m = mandate(X402({ counterparties: [HOST1], max_total_usd: 10, max_per_tx_usd: 4, max_transactions: 10 }));
  const usedBefore = mandateUsage(m.id).transactions;
  const a = await pay(HOST1, 1.5);
  check('a payment the session covers is charged to the session, not the mandate', a.approved_by === `session:${s.id}` && mandateUsage(m.id).transactions === usedBefore, a.approved_by);
  const b = await pay(HOST1, 3);
  check('above the session cap, the mandate covers it, and the session is not charged', b.approved_by === `mandate:${m.id}` && listSessions().find((x) => x.id === s.id).payments === 1, b.approved_by);
  const entries = lines().filter((e) => typeof e.valueUsd === 'number');
  check('no double counting: every spend entry carries at most one of grant / session / mandate', entries.every((e) => [e.grant, e.session, e.mandate].filter(Boolean).length <= 1));
  check('record() refuses a spend charged to two permissions', throws(() => record({ valueUsd: 1, counterparty: HOST1, session: s.id, mandate: m.id }), /one grant, session or mandate/));
  const g = createGrant({ counterparty: R1, maxUsdTotal: 30, maxUsdPerTx: 12, hours: 1, createdVia: 'test', signer: ownerKey });
  const val = (usd) => BigInt(Math.round(usd / ETH * 1e18));
  const t1 = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: val(10) });
  check('transfer within the grant: the grant covers it (mandate untouched)', t1.approved_by === `grant:${g.id}`, `${t1.status} ${t1.approved_by ?? t1.reason}`);
  const t2 = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: val(15) });
  check('transfer above the grant\'s per-tx cap: the transfer mandate covers it (send_transaction path)', t2.approved_by === `mandate:${mX.id}`, `${t2.status} ${t2.approved_by ?? t2.reason} ${JSON.stringify(t2.mandate_refused ?? '')}`);
  check('the refused broadcast released the mandate reservation (nothing recorded)', getIntent(mX.id).in_flight === 0 && getIntent(mX.id).transactions === 0 && listGrants().find((x) => x.id === g.id).spentUsd === 0);
  const t3 = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: val(21) });
  check('transfer above both the grant and the mandate per-tx: normal approval flow', t3.status === 'pending_approval', t3.status);
  // contract call with the exact allowance pin, end to end (strict contract calls on: the pin stands in for the human)
  const approveData = (amt) => '0x095ea7b3' + A.SPENDER_C.slice(2).padStart(64, '0') + amt.toString(16).padStart(64, '0');
  const c1 = await executeTx(ctxTool, { chain: 'base-sepolia', to: A.USDC_BS, data: approveData(1000000n) });
  check('approve(spender, exact pinned amount) on the pinned contract: covered by the mandate', c1.approved_by === `mandate:${mC.id}`, `${c1.status} ${c1.approved_by ?? c1.reason} ${JSON.stringify(c1.mandate_refused ?? '')}`);
  const c2 = await executeTx(ctxTool, { chain: 'base-sepolia', to: A.USDC_BS, data: approveData(1000001n) });
  check('approve with another amount: normal approval flow, reason names the pin', c2.status === 'pending_approval' && /pin exactly/.test(JSON.stringify(c2.mandate_refused)), `${c2.status} ${JSON.stringify(c2.mandate_refused)}`);
}

/* ================= parallel use cannot overspend ================= */
{
  const m = mandate(X402({ counterparties: [HOST2], max_total_usd: 5, max_per_tx_usd: 2, max_transactions: 10 }));
  const rs = await Promise.all(Array.from({ length: 6 }, () => pay(HOST2, 2)));
  const ok = rs.filter((r) => r.approved_by === `mandate:${m.id}`).length;
  check('6 parallel $2 payments against a $5 mandate: exactly 2 pass', ok === 2 && getIntent(m.id).spent_usd === 4, `${ok} passed`);
  // across processes: 6 children claim $1 each against $3 left... a fresh $3 mandate
  const m3 = mandate(XFER({ counterparties: [R2], max_total_usd: 3, max_per_tx_usd: 1, max_transactions: 50 }));
  const child = path.join(dir, 'claim.mjs');
  fs.writeFileSync(child, `const I = await import(${JSON.stringify(SRC('intents.js'))}); const P = await import(${JSON.stringify(SRC('policy.js'))});
const fact = { action: 'tx', chain: 'base-sepolia', to: '${R2}', data: '0x', selector: null, transfer: { asset: 'native', recipient: '${R2}' }, valueUsd: 1, outAssets: ['native'], allowances: [], warnings: '' };
const r = I.coverByMandate(fact, P.evaluate({ valueUsd: 1, recipient: '${R2}' }));
if (r.claim) P.record({ valueUsd: 1, counterparty: '${R2}', memo: 'child', mandate: r.mandate, claim: r.claim });
console.log(r.claim ? 'CLAIMED' : 'REFUSED');`);
  const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise((res) => {
    const c = spawn(process.execPath, [child], { env: { ...process.env } });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', () => res(out.trim()));
  })));
  const claimed = runs.filter((x) => x === 'CLAIMED').length;
  check('6 processes claim $1 each against a $3 mandate: exactly 3 succeed', claimed === 3 && getIntent(m3.id).spent_usd === 3 && verifyLedger().ok, runs.join(','));
}

/* ================= velocity is never waived (separate process: tight hourly limit) ================= */
// the child approves unkeyed: it sets the LEEWAY_UNKEYED_OWNER opt-out itself rather than rely on npm test
{
  const vdir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-intents-vel-'));
  const script = path.join(vdir, 'vel.mjs');
  fs.writeFileSync(script, `const P = await import(${JSON.stringify(SRC('policy.js'))}); const I = await import(${JSON.stringify(SRC('intents.js'))});
const p = I.proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: ['${R1}'], max_total_usd: 40, max_per_tx_usd: 10, hours: 1, max_transactions: 10, purpose: 'velocity' });
I.decideIntent(p.id, 'approve', 'test');
const fact = { action: 'tx', chain: 'base-sepolia', to: '${R1}', data: '0x', selector: null, transfer: { asset: 'native', recipient: '${R1}' }, valueUsd: 5, outAssets: ['native'], allowances: [], warnings: '' };
const out = [];
for (let k = 0; k < 3; k++) { const r = I.coverByMandate(fact, P.evaluate({ valueUsd: 5, recipient: '${R1}' })); if (r.claim) P.record({ valueUsd: 5, counterparty: '${R1}', mandate: r.mandate, claim: r.claim }); out.push(r.claim ? 'ok' : (r.refused || []).map((x) => x.why).join('|')); }
console.log(JSON.stringify(out));`);
  const r = spawnSync(process.execPath, [script], { env: { ...process.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_OWNER_PUBKEY: '', LEEWAY_OWNER_KEY_FILE: path.join(vdir, 'none.json'), LEEWAY_LEDGER: path.join(vdir, 'l.json'), LEEWAY_LEDGER_LOG: path.join(vdir, 'l.jsonl'), LEEWAY_INTENTS: path.join(vdir, 'i.json'), LEEWAY_GRANTS: path.join(vdir, 'g.json'), LEEWAY_SESSIONS: path.join(vdir, 's.json'), LEEWAY_MAX_TX_PER_HOUR: '2' }, encoding: 'utf8' });
  let out = [];
  try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* reported */ }
  check('velocity: with 2 transactions per hour, the third is refused despite the mandate', out[0] === 'ok' && out[1] === 'ok' && /never waives: more than 2 transactions/.test(out[2] ?? ''), r.stdout.trim() || r.stderr.trim());
  // without an owner key and with the opt-out (LEEWAY_UNKEYED_OWNER, set here so the suite does not depend on npm test
  // setting it) the CLI approves without a passphrase (as for approvals, grants and sessions), after printing the scope
  const venv = { ...process.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_OWNER_PUBKEY: '', LEEWAY_OWNER_KEY_FILE: path.join(vdir, 'none.json'), LEEWAY_LEDGER: path.join(vdir, 'l.json'), LEEWAY_LEDGER_LOG: path.join(vdir, 'l.jsonl'), LEEWAY_INTENTS: path.join(vdir, 'i.json'), LEEWAY_GRANTS: path.join(vdir, 'g.json'), LEEWAY_SESSIONS: path.join(vdir, 's.json') };
  const prop = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(SRC('intents.js'))}).then((I) => console.log(I.proposeIntent({ action: 'x402', chain: 'base', counterparties: ['api.example.com'], max_total_usd: 3, max_per_tx_usd: 1, hours: 2, max_transactions: 9, purpose: 'cli test' }).id))`], { env: venv, encoding: 'utf8' });
  const pid = prop.stdout.trim();
  const cli = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js'), 'intent', 'approve', pid], { env: venv, encoding: 'utf8' });
  const listed = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js'), 'intent', 'list'], { env: venv, encoding: 'utf8' });
  check('CLI: `intent approve <id>` prints the full scope, then approves (no owner key)', cli.status === 0 && /merchants:\s+api\.example\.com/.test(cli.stdout) && /budget:\s+\$3 in total, at most \$1 per transaction, at most 9 transactions/.test(cli.stdout) && new RegExp(`${pid} approved`).test(cli.stdout), cli.stdout + cli.stderr);
  check('CLI: `intent list` shows it active', new RegExp(`${pid}\\s+active`).test(listed.stdout), listed.stdout.trim());
}

/* ================= the agent's tools over MCP: propose and read only ================= */
{
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'intents-test', version: '0.0.1' });
  // the stub is preloaded so nothing leaves the machine; no Telegram in the child (the notification would go out)
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href, path.join(HERE, '..', 'src', 'index.js')], env: { ...process.env, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_PROFILE: 'payments' }, stderr: 'ignore' }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  check('MCP (payments profile): propose_intent, list_intents and intent_status are listed', ['propose_intent', 'list_intents', 'intent_status'].every((n) => names.includes(n)) && names.length === 32, `${names.length} tools`);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const out = await call('propose_intent', { action: 'x402', chain: 'base-sepolia', counterparties: [HOST2], max_total_usd: 3, max_per_tx_usd: 1, valid_hours: 1, max_transactions: 3, purpose: 'mcp test', status: 'approved', approved: true, signer: 'telegram', proof: { via: 'telegram', sig: 'x' } });
  check('propose_intent creates a pending request whatever extra fields the agent sends', out.status === 'pending' && /^M[0-9A-F]{16}$/.test(out.id) && !out.signed_via && /intent approve/.test(out.next), out.status);
  const st = await call('intent_status', { intent_id: out.id });
  check('intent_status reads it back (pending, exact scope)', st.status === 'pending' && st.scope.counterparties[0] === HOST2 && st.scope.max_total_usd === 3);
  const li = await call('list_intents', {});
  check('list_intents lists it, with the limits and the ledger state', li.intents.some((x) => x.id === out.id) && li.limits.maxUsd === 50 && li.ledger.rewound === false);
  const bad = await client.callTool({ name: 'propose_intent', arguments: { action: 'x402', chain: 'base-sepolia', counterparties: ['*.evil.example'], max_total_usd: 3, max_per_tx_usd: 1, valid_hours: 1, max_transactions: 3, purpose: 'wildcard' } });
  check('propose_intent refuses an out-of-rules scope with an error', bad.isError === true && /wildcard/.test(bad.content[0].text));
  await client.close();
}

/* ================= ledger rewind (last: the rewind is sticky for this process) ================= */
{
  const m = mandate(X402({ counterparties: [HOST1], max_total_usd: 10, max_per_tx_usd: 2, max_transactions: 10 }));
  const a = await pay(HOST1, 2);
  check('before the rewind a mandate covers', /^mandate:M/.test(a.approved_by ?? ''), a.approved_by);
  // drop the last entry (the mandate_used spend): the chain still verifies, but the head marker and this process saw it
  const all = fs.readFileSync(log, 'utf8').trim().split('\n');
  fs.writeFileSync(log, all.slice(0, -1).join('\n') + '\n');
  check('the truncated ledger still verifies (the chain alone cannot see it)', verifyLedger().ok);
  check('ledgerRewind flags it', ledgerRewind().rewound);
  const b = await pay(HOST1, 2);
  check('after the rewind no mandate covers anything, and the payment is blocked (no approval could be used)', b.status === 'blocked' && /went backwards/.test(JSON.stringify(b)), JSON.stringify(b).slice(0, 300));
  check('approving a new mandate is refused while the ledger went backwards', throws(() => approve(proposeIntent(X402()).id), /went backwards/));
  // a fresh process with the ledger AND the head marker deleted: approved mandates in intents.json reveal it
  fs.rmSync(log, { force: true }); fs.rmSync(path.join(dir, 'ledger.head.json'), { force: true });
  // grants and sessions point elsewhere, so only intents.json can reveal the rewind
  const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(SRC('policy.js'))}).then((P) => console.log(JSON.stringify(P.ledgerRewind())))`], { env: { ...process.env, LEEWAY_GRANTS: path.join(dir, 'none-g.json'), LEEWAY_SESSIONS: path.join(dir, 'none-s.json') }, encoding: 'utf8' });
  check('an emptied ledger with no marker is a rewind (intents.json lists approved mandates)', /"rewound":true/.test(r.stdout) && /intent mandate/.test(r.stdout), r.stdout.trim() || r.stderr.trim());
}

m1.close(); m2.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nintent mandate checks passed');
process.exit(failed ? 1 : 0);
