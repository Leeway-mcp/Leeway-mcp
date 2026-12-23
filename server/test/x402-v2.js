// x402 v2 gaps (0.7.5): the `upto` scheme, Circle USDC on Polygon PoS / Amoy (and the other pinned networks),
// CAIP-2 network ids, the batch-settlement refusal, and redirects. Offline: an in-process mock merchant (fetchImpl)
// that checks every signature it receives, and test/fixtures/chain-stub.mjs for the token reads (nothing leaves
// this machine). The rule under test: an upto payment is charged its authorised MAXIMUM everywhere (limits,
// sessions, grants, ledger), whatever the merchant later reports as settled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData, getAddress } from 'viem';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402v2-'));
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address;
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: 'limit.example=0.2',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,polygon-amoy,polygon', LEEWAY_ACCOUNT: 'eoa',
  STUB_ALLOWANCE: '0',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSION_HTTP_LOOPBACK', 'STUB_TOKEN_VERSION']) delete process.env[k];

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked
const { evaluate, report, verifyLedger, createSession, listSessions, createGrant, listGrants } = await import('../src/policy.js');
const { payX402, quoteX402, x402Chain, BATCH_REFUSAL } = await import('../src/execute.js');
const { X402_USDC, CHAINS } = await import('../src/data.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;

const USDC = { amoy: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', polygon: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', bs: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' };
const USDC_E = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'; // bridged USDC.e on Polygon: not Circle's native USDC
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const UPTO_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const FACILITATOR = '0x3333333333333333333333333333333333333333';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const EXT = { eip2612GasSponsoring: { info: { description: 'gasless Permit to Permit2', version: '1' } } };

/* ---------- mock merchant ----------
 * /<case>?max=<atomic>&settle=<atomic> answers 402 with the requirements of <case>, and verifies the signed payload
 * when PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1) comes back. Everything it saw is kept in `seen`.
 */
const offer = (c, q) => {
  const max = q.get('max') ?? '50000';
  const upto = (net = 'eip155:80002', asset = USDC.amoy, extra = {}) => ({ scheme: 'upto', network: net, amount: max, asset, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: 'USDC', version: '2', facilitatorAddress: FACILITATOR, ...extra } });
  const exact = (net, asset, extra) => ({ scheme: 'exact', network: net, amount: max, asset, payTo: PAY_TO, maxTimeoutSeconds: 60, ...(extra && { extra }) });
  const v2 = (accepts, extensions = EXT) => ({ x402Version: 2, resource: { url: c, description: c }, accepts, ...(extensions && { extensions }) });
  return {
    upto: v2([upto()]),
    'upto-noext': v2([upto()], null),
    'upto-nomax': v2([{ ...upto(), amount: undefined }]),
    'upto-zero': v2([{ ...upto(), amount: '0' }]),
    'upto-nofac': v2([upto('eip155:80002', USDC.amoy, { facilitatorAddress: undefined })]),
    'upto-polygon': v2([upto('eip155:137', USDC.polygon, { name: 'USD Coin' })]),
    'upto-v1': { x402Version: 1, accepts: [{ ...upto('polygon-amoy'), maxAmountRequired: max, amount: undefined }] },
    'exact-amoy-caip': v2([exact('eip155:80002', USDC.amoy)]),
    // review P4-4: x402Version other than the number 1 or 2; a "-hdr" case is sent in the PAYMENT-REQUIRED header
    'v2str-hdr': { ...v2([exact('eip155:80002', USDC.amoy)]), x402Version: '2' },
    'v3-hdr': { ...v2([exact('eip155:80002', USDC.amoy)]), x402Version: 3 },
    'v1str': { x402Version: '1', accepts: [{ ...exact('polygon-amoy', USDC.amoy), maxAmountRequired: max, amount: undefined }] },
    'exact-amoy-legacy': { x402Version: 1, accepts: [{ ...exact('polygon-amoy', USDC.amoy), maxAmountRequired: max, amount: undefined }] },
    'exact-polygon': v2([exact('eip155:137', USDC.polygon, { name: 'USD Coin', version: '2' })]),
    'exact-polygon-usdce': v2([exact('eip155:137', USDC_E)]),
    'exact-polygon-addr-on-amoy': v2([exact('eip155:80002', USDC.polygon)]),
    'exact-amoy-addr-on-polygon': v2([exact('eip155:137', USDC.amoy)]),
    'exact-polygon-wrong-version': v2([exact('eip155:137', USDC.polygon, { name: 'USD Coin', version: '1' })]),
    'exact-polygon-wrong-name': v2([exact('eip155:137', USDC.polygon, { name: 'USDC', version: '2' })]),
    'exact-ethereum': v2([exact('eip155:1', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')]),
    'caip-leading-zero': v2([exact('eip155:0137', USDC.polygon)]),
    'caip-upper': v2([exact('EIP155:137', USDC.polygon)]),
    'caip-space': v2([exact('eip155:137 ', USDC.polygon)]),
    'caip-unknown': v2([exact('eip155:999999', USDC.polygon)]),
    batch: v2([{ scheme: 'batch-settlement', network: 'eip155:80002', amount: max, asset: USDC.amoy, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { receiverAuthorizer: FACILITATOR, withdrawDelay: 900, minDeposit: '10000000' } }]),
    // batch offered next to a payable upto: the upto is paid, the batch option never
    'batch-and-upto': v2([{ scheme: 'batch-settlement', network: 'eip155:80002', amount: max, asset: USDC.amoy, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { receiverAuthorizer: FACILITATOR, withdrawDelay: 900 } }, upto()]),
  }[c];
};
const seen = [];
async function verifyPayment(c, hdr, q) {
  const p = unb64(hdr);
  const settle = q.get('settle');
  const out = { case: c, payload: p, ok: false };
  seen.push(out);
  if (p.accepted?.scheme === 'upto') {
    const a = p.payload.permit2Authorization;
    const chainId = Number(String(p.accepted.network).split(':')[1]);
    out.ok = await verifyTypedData({
      address: AGENT, domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 }, primaryType: 'PermitWitnessTransferFrom',
      types: { PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' }], TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }], Witness: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }] },
      message: { permitted: { token: a.permitted.token, amount: BigInt(a.permitted.amount) }, spender: a.spender, nonce: BigInt(a.nonce), deadline: BigInt(a.deadline), witness: { to: a.witness.to, facilitator: a.witness.facilitator, validAfter: BigInt(a.witness.validAfter) } },
      signature: p.payload.signature,
    });
    const info = p.extensions?.eip2612GasSponsoring?.info;
    if (info) {
      out.permitOk = await verifyTypedData({
        address: AGENT, domain: { name: p.accepted.extra.name, version: '2', chainId, verifyingContract: getAddress(p.accepted.asset) }, primaryType: 'Permit',
        types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
        message: { owner: AGENT, spender: info.spender, value: BigInt(info.amount), nonce: BigInt(info.nonce), deadline: BigInt(info.deadline) }, signature: info.signature,
      });
    }
    return { success: out.ok, transaction: '0x' + 'ab'.repeat(32), network: p.accepted.network, payer: AGENT, amount: settle ?? a.permitted.amount };
  }
  const auth = p.payload.authorization;
  const network = p.accepted?.network ?? p.network;
  const chain = x402Chain(network);
  const pin = X402_USDC[chain];
  out.ok = await verifyTypedData({
    address: AGENT, domain: { name: pin.name, version: pin.version, chainId: CHAINS[chain].id, verifyingContract: getAddress(pin.address) }, primaryType: 'TransferWithAuthorization',
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) }, signature: p.payload.signature,
  });
  return { success: out.ok, transaction: '0x' + 'cd'.repeat(32), network };
}
const merchantFetch = async (input, init = {}) => {
  const u = new URL(String(input));
  const c = u.pathname.slice(1);
  // the first request redirects elsewhere / the paid request redirects (a fetch with redirect 'error' throws)
  if (c === 'redir') return new Response('', { status: 302, headers: { location: 'https://evil.example/pay' } });
  const hdr = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['X-PAYMENT'];
  if (c === 'redir-paid' && hdr) { seen.push({ case: c, redirectedPaid: true }); if (init.redirect === 'error') throw new TypeError('fetch failed: redirect mode is set to error'); return new Response('', { status: 302, headers: { location: 'https://evil.example/' } }); }
  if (hdr) {
    const receipt = await verifyPayment(c, hdr, u.searchParams);
    return new Response('{"data":"paid content"}', { status: receipt.success ? 200 : 402, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(receipt) } });
  }
  const req = offer(c === 'redir-paid' ? 'upto' : c, u.searchParams);
  if (!req) return new Response('', { status: 404 });
  return req.x402Version === 2 || c.endsWith('-hdr') ? new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(req) } }) : new Response(JSON.stringify(req), { status: 402, headers: { 'content-type': 'application/json' } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (host, c, q = '', extra = {}) => payX402(ctx, { url: `https://${host}/${c}${q ? `?${q}` : ''}`, fetchImpl: merchantFetch, ...extra });
const quote = (host, c, q = '') => quoteX402(ctx, { url: `https://${host}/${c}${q ? `?${q}` : ''}`, fetchImpl: merchantFetch });
const last = () => seen[seen.length - 1];
const usdQ = (max, settle) => `max=${Math.round(max * 1e6)}${settle != null ? `&settle=${Math.round(settle * 1e6)}` : ''}`;
const spentBy = (who) => report().counterparties[who]?.spentUsd ?? 0;

/* ================= network ids ================= */
check('CAIP-2 ids map to the pinned chains', x402Chain('eip155:137') === 'polygon' && x402Chain('eip155:80002') === 'polygon-amoy' && x402Chain('eip155:8453') === 'base' && x402Chain('eip155:84532') === 'base-sepolia' && x402Chain('eip155:1') === 'ethereum' && x402Chain('eip155:42161') === 'arbitrum' && x402Chain('eip155:43114') === 'avalanche' && x402Chain('eip155:11155111') === 'sepolia');
check('legacy x402 v1 names still map', x402Chain('polygon') === 'polygon' && x402Chain('polygon-amoy') === 'polygon-amoy' && x402Chain('base') === 'base' && x402Chain('base-sepolia') === 'base-sepolia');
check('malformed or unknown network ids map to nothing', ['eip155:0137', 'EIP155:137', 'eip155:137 ', 'eip155:999999', 'eip155:10', 'optimism', 'bsc', '__proto__', 'constructor', '', null, 137].every((n) => x402Chain(n) === null));
check('every pinned asset is on a chain Leeway knows, with its chain id; every pinned USDC is version "2" (USDG on robinhood: test/x402-usdg.js)', Object.keys(X402_USDC).every((c) => CHAINS[c] && /^0x[0-9a-f]{40}$/.test(X402_USDC[c].address) && X402_USDC[c].decimals === 6 && (X402_USDC[c].symbol ? c === 'robinhood' && X402_USDC[c].symbol === 'USDG' : X402_USDC[c].version === '2')));
check('Polygon Amoy is a testnet chain; Polygon PoS is a mainnet', CHAINS['polygon-amoy']?.id === 80002 && CHAINS['polygon-amoy'].testnet === true && CHAINS.polygon.id === 137 && !CHAINS.polygon.testnet);

for (const c of ['caip-leading-zero', 'caip-upper', 'caip-space', 'caip-unknown']) {
  const r = await pay('net.example', c);
  check(`pay: network id ${c} is refused before signing`, r.status === 'blocked' && /no supported payment option/.test(r.reason) && seen.every((s) => s.case !== c), why(r));
}

/* ================= Polygon USDC: pinned addresses, pinned domain ================= */
let r = await pay('net.example', 'exact-amoy-caip', 'max=20000');
check('Amoy: exact USDC via eip155:80002 is paid with the pinned domain ("USDC", "2", chain 80002)', r.status === 'paid' && r.network === 'polygon-amoy' && r.amount_usd === 0.02 && last().case === 'exact-amoy-caip' && last().ok === true, why(r));
r = await pay('net.example', 'exact-amoy-legacy', 'max=20000');
check('Amoy: legacy network name "polygon-amoy" (x402 v1 body) is paid', r.status === 'paid' && r.network === 'polygon-amoy' && last().ok === true, why(r));
r = await pay('net.example', 'exact-polygon', 'max=30000');
check('Polygon PoS: exact USDC 0x3c49…3359 via eip155:137 is paid with domain "USD Coin" / "2" / 137 (execution opted in)', r.status === 'paid' && r.network === 'polygon' && last().case === 'exact-polygon' && last().ok === true, why(r));
for (const [c, label] of [['exact-polygon-usdce', 'bridged USDC.e on Polygon'], ['exact-polygon-addr-on-amoy', 'the Polygon mainnet address offered on Amoy'], ['exact-amoy-addr-on-polygon', 'the Amoy address offered on Polygon']]) {
  const before = seen.length;
  r = await pay('net.example', c);
  check(`refused: ${label} (not the pinned address for that chain)`, r.status === 'blocked' && /no supported payment option/.test(r.reason) && seen.length === before, why(r));
}
const qe = await quote('net.example', 'exact-polygon-usdce');
check('quote: an unpinned asset is listed unpriced and not payable', qe.options[0].payable === false && qe.options[0].amount_usd === null && qe.policy === null && /no supported payment option/.test(qe.reason ?? ''), JSON.stringify(qe.options[0]));
r = await pay('net.example', 'exact-polygon-wrong-version');
check('a wrong domain version (merchant says "1", pinned "2") is refused before signing', r.status === 'blocked' && /domain version "1" does not match the pinned USDC domain version "2"/.test(r.reason), why(r));
r = await pay('net.example', 'exact-polygon-wrong-name');
check('a wrong domain name on Polygon ("USDC", pinned "USD Coin") is refused', r.status === 'blocked' && /domain name "USDC" does not match/.test(r.reason), why(r));
const qv = await quote('net.example', 'exact-polygon-wrong-version');
check('quote agrees: the wrong-version option is not payable and says why', qv.options[0].payable === false && /domain version/.test(qv.options[0].problem ?? '') && qv.policy === null);
process.env.STUB_TOKEN_VERSION = '1';
let before = seen.length;
r = await pay('net.example', 'exact-amoy-caip', 'max=20000');
check('the contract on chain reporting another domain version is refused (nothing signed)', r.status === 'blocked' && /reports domain "USDC" version "1"/.test(r.reason) && seen.length === before, why(r));
delete process.env.STUB_TOKEN_VERSION;
let threw = null;
try { await pay('net.example', 'exact-ethereum', 'max=10000'); } catch (e) { threw = e.message; }
check('mainnet stays behind the opt-in: Ethereum USDC (pinned) is not signed without LEEWAY_EXECUTION_CHAINS=ethereum', /execution on ethereum is not enabled/.test(threw ?? ''), threw);
const qeth = await quote('net.example', 'exact-ethereum', 'max=10000');
check('quote still prices pinned USDC on a mainnet that is not opted in (quote never signs)', qeth.options[0].payable === true && qeth.options[0].amount_usd === 0.01 && qeth.options[0].chain === 'ethereum');

/* ================= upto: charged at the maximum ================= */
// limits: limit.example has a $0.20 daily budget. Each upto authorises $0.08 and the merchant reports $0.001 settled.
r = await pay('limit.example', 'upto', usdQ(0.08, 0.001));
const firstUpto = last();
check('upto: paid with a Permit2 witness signature the merchant verifies', r.status === 'paid' && r.scheme === 'upto' && firstUpto.ok === true, why(r));
const a = firstUpto.payload.payload.permit2Authorization;
check('upto: Permit2 authorises exactly the maximum, to pay_to, via the pinned proxy, for the named facilitator', a.permitted.amount === '80000' && getAddress(a.permitted.token) === USDC.amoy && a.spender === UPTO_PROXY && a.witness.to === PAY_TO && a.witness.facilitator === FACILITATOR && a.from === AGENT, JSON.stringify(a));
const now = Math.floor(Date.now() / 1000);
check('upto: short-lived authorization (deadline at most 5 minutes)', Number(a.deadline) <= now + 300 && Number(a.deadline) > now && Number(a.witness.validAfter) <= now);
const info = firstUpto.payload.extensions?.eip2612GasSponsoring?.info;
check('upto without a Permit2 allowance: a gasless EIP-2612 permit to Permit2 for exactly the maximum, same deadline', firstUpto.permitOk === true && info.amount === '80000' && info.spender === PERMIT2 && info.deadline === a.deadline && info.nonce === '7', JSON.stringify(info));
check('upto: charged at the maximum, the reported settled amount is information only', r.charged_usd === 0.08 && r.amount_usd === 0.08 && r.settled_reported_usd === 0.001, JSON.stringify({ charged: r.charged_usd, settled: r.settled_reported_usd }));
check('ledger: the daily budget is charged $0.08, not $0.001', spentBy('limit.example') === 0.08, `$${spentBy('limit.example')}`);
const memo = JSON.parse(fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').pop()).memo;
check('ledger: the entry records the maximum and the reported settlement as information', /x402 upto limit\.example max \$0\.08 merchant reports \$0\.001 settled \(information only/.test(memo), memo);
r = await pay('limit.example', 'upto', usdQ(0.08, 0.001));
check('limits: the second $0.08 upto fits the $0.20 merchant budget', r.status === 'paid' && spentBy('limit.example') === 0.16, why(r));
const q3 = await quote('limit.example', 'upto', usdQ(0.08, 0.001));
r = await pay('limit.example', 'upto', usdQ(0.08, 0.001));
check('limits: the third parks (0.24 > 0.20) although the merchant reported only $0.002 settled so far', r.status === 'pending_approval' && r.reasons.some((x) => /above daily budget for limit\.example/.test(x)), why(r));
check('quote and pay agree: quote decides needs_approval at the same maximum', q3.settles?.scheme === 'upto' && q3.settles.charged_usd === 0.08 && q3.options[0].amount_is === 'maximum' && q3.policy?.decision === 'needs_approval', JSON.stringify(q3.settles));
// a merchant that reports more than the maximum: ignored, still charged the maximum
r = await pay('over.example', 'upto', usdQ(0.05, 0.09));
check('a reported settlement above the maximum is ignored (charged the maximum)', r.status === 'paid' && r.charged_usd === 0.05 && r.settled_reported_usd === undefined && /above the authorised maximum/.test(r.settled_reported_note ?? '') && spentBy('over.example') === 0.05, why(r));

// sessions: $1 budget, $0.30 per payment. Each upto authorises $0.25 and settles $0.01.
const s = createSession({ merchants: ['session.example'], budgetUsd: 1, perPaymentUsd: 0.3, hours: 1 });
const sess = () => listSessions().find((x) => x.id === s.id);
r = await pay('session.example', 'upto', usdQ(0.25, 0.01));
check('session: an upto within the session is covered', r.status === 'paid' && r.session === s.id && r.approved_by === `session:${s.id}`, why(r));
check('session: charged the $0.25 maximum, not the $0.01 settled ($0.75 left)', sess().spentUsd === 0.25 && sess().remainingUsd === 0.75, JSON.stringify({ spent: sess().spentUsd, left: sess().remainingUsd }));
r = await pay('session.example', 'upto', usdQ(0.4, 0.01));
check('session: an upto whose MAXIMUM is over the per-payment cap parks (expected settlement is irrelevant)', r.status === 'pending_approval' && sess().spentUsd === 0.25, why(r));
for (let i = 0; i < 3; i++) await pay('session.example', 'upto', usdQ(0.25, 0.01));
check('session: four $0.25 maxima use the whole $1 budget although only $0.04 settled', sess().remainingUsd === 0, `left $${sess().remainingUsd}`);
r = await pay('session.example', 'upto', usdQ(0.25, 0.01));
check('session: the fifth parks', r.status === 'pending_approval', why(r));

// grants: $1 for grant.example, at most $0.50 per spend
const g = createGrant({ counterparty: 'grant.example', maxUsdTotal: 1, maxUsdPerTx: 0.5, hours: 1 });
const grant = () => listGrants().find((x) => x.id === g.id);
r = await pay('grant.example', 'upto', usdQ(0.3, 0.02));
check('grant: an upto within the grant is covered', r.status === 'paid' && r.approved_by === `grant:${g.id}`, why(r));
check('grant: charged the $0.30 maximum ($0.70 left), not the $0.02 settled', grant().remainingUsd === 0.7, `left $${grant().remainingUsd}`);
r = await pay('grant.example', 'upto', usdQ(0.6, 0.02));
check('grant: an upto whose maximum is over the grant per-spend cap parks', r.status === 'pending_approval' && grant().remainingUsd === 0.7, why(r));

/* ================= upto: caps and refusals ================= */
r = await pay('cap.example', 'upto', usdQ(30));
check('upto: a maximum over the per-payment limit ($30 > $25) parks', r.status === 'pending_approval' && r.reasons.some((x) => /above per-transaction limit of \$25/.test(x)), why(r));
before = seen.length;
r = await pay('cap.example', 'upto', usdQ(600));
check('upto: a maximum above the hard cap is refused before any policy or signing', r.status === 'blocked' && /maximum \$600 is above the hard cap of \$500/.test(r.reason) && seen.length === before, why(r));
const qc = await quote('cap.example', 'upto', usdQ(600));
check('quote agrees: the over-cap upto is not payable', qc.options[0].payable === false && /hard cap/.test(qc.options[0].problem ?? '') && qc.policy === null);
for (const [c, re, label] of [['upto-nomax', /names no maximum/, 'no maximum'], ['upto-zero', /names no maximum/, 'a zero maximum'], ['upto-nofac', /facilitatorAddress/, 'no facilitator address'], ['upto-v1', /x402 v2 only/, 'an x402 v1 402']]) {
  before = seen.length;
  r = await pay('cap.example', c);
  check(`upto refused: ${label}`, r.status === 'blocked' && re.test(r.reason) && seen.length === before, why(r));
}
before = seen.length;
r = await pay('cap.example', 'upto-noext', usdQ(0.05));
check('upto without Permit2 allowance and without eip2612GasSponsoring: refused, no standing approval is sent', r.status === 'blocked' && /does not send standing approvals/.test(r.reason) && seen.length === before, why(r));
process.env.STUB_ALLOWANCE = String(10n ** 12n);
r = await pay('allow.example', 'upto-noext', usdQ(0.05, 0.05));
check('upto with an existing Permit2 allowance: only the Permit2 witness is signed (no permit extension)', r.status === 'paid' && last().ok === true && !last().payload.extensions, why(r));
process.env.STUB_ALLOWANCE = '0';
r = await pay('poly.example', 'upto-polygon', usdQ(0.05, 0.01));
check('upto on Polygon PoS via eip155:137, EIP-2612 permit with domain "USD Coin"', r.status === 'paid' && r.network === 'polygon' && last().ok === true && last().permitOk === true && r.charged_usd === 0.05, why(r));
r = await pay('maxusd.example', 'upto', usdQ(0.5), { maxUsd: 0.2 });
check('upto: the agent max_usd is compared with the maximum', r.status === 'blocked' && /upto maximum \$0\.5 is above max_usd \$0\.2/.test(r.reason), why(r));

/* ================= batch settlement ================= */
before = seen.length;
r = await pay('batch.example', 'batch');
check('batch-settlement is refused with the reason (escrow deposit, not bounded per payment)', r.status === 'blocked' && r.reason === BATCH_REFUSAL && /escrow deposit/.test(r.reason) && seen.length === before, why(r));
const qb = await quote('batch.example', 'batch');
check('quote: batch-settlement listed, not payable, with the reason', qb.options[0].payable === false && qb.options[0].problem === BATCH_REFUSAL && qb.policy === null);
r = await pay('batch.example', 'batch-and-upto', usdQ(0.05, 0.01));
check('batch-settlement next to an upto option: the upto is paid, never the batch option', r.status === 'paid' && r.scheme === 'upto' && last().payload.accepted.scheme === 'upto', why(r));

/* ================= redirects ================= */
const qr = await quote('redir.example', 'redir');
check('quote: a redirect is still refused', qr.status === 'blocked' && /merchant redirected to https:\/\/evil\.example\/pay/.test(qr.reason), qr.reason);
before = seen.length;
r = await pay('redir.example', 'redir');
check('pay: a redirect on the first request is refused before signing', r.status === 'blocked' && /merchant redirected to/.test(r.reason) && seen.length === before, why(r));
const spentRedir = spentBy('redir.example');
r = await pay('redir.example', 'redir-paid', usdQ(0.07));
check('pay: an upto whose paid request redirects is not followed, and is recorded at the maximum', r.status === 'payment_failed' && /redirects are not followed/.test(r.reason) && r.charged_usd === 0.07 && spentBy('redir.example') === spentRedir + 0.07 && last().redirectedPaid === true, why(r));

/* ================= x402Version strictly the number 1 or 2 (USDG review P4-4) ================= */
// before, a header saying "2" (a string) was read as v1: USDC answered a v2 header with X-PAYMENT. Now nothing is signed
for (const [c, label] of [['v2str-hdr', 'a PAYMENT-REQUIRED header with x402Version "2" (a string)'], ['v3-hdr', 'a header with x402Version 3'], ['v1str', 'a v1 body with x402Version "1" (a string)']]) {
  before = seen.length;
  const sl = spentBy('ver.example');
  r = await pay('ver.example', c, 'max=20000');
  check(`P4-4: ${label}: refused, nothing signed or recorded, never answered with X-PAYMENT`, r.status === 'blocked' && /x402Version that is not the number 1 or 2/.test(r.reason) && seen.length === before && spentBy('ver.example') === sl, why(r));
}
const qver = await quote('ver.example', 'v2str-hdr', 'max=20000');
check('P4-4 quote: x402Version "2" shows as given, the option not payable, nothing settles', qver.x402_version === '2' && !qver.settles && qver.options[0]?.payable === false && /not the number 1 or 2/.test(qver.options[0]?.problem ?? ''), JSON.stringify({ v: qver.x402_version, p: qver.options[0]?.problem }));
r = await pay('ver.example', 'exact-amoy-caip', 'max=20000');
check('P4-4: the number 2 in the header is still paid with PAYMENT-SIGNATURE', r.status === 'paid' && last().case === 'exact-amoy-caip' && last().payload.x402Version === 2 && last().ok === true, why(r));

check('ledger hash chain intact after all of the above', verifyLedger().ok);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall x402 v2 checks passed');
process.exit(failed ? 1 : 0);
