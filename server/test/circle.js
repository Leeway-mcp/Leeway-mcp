// Circle Agent Stack preview (LEEWAY_CIRCLE=preview): Arc as a known chain, Circle Gateway batched x402 ("Gateway
// Nanopayments") paid under Leeway's limits, exact sub-cent budget arithmetic, the circle signer (developer-controlled
// wallet, mocked Circle API) and the circle-nanopayments policy example. Offline: test/fixtures/chain-stub.mjs for the
// publicnode RPCs, a local answer for the Arc RPC and the GatewayWallet views, an in-process merchant, a mocked Circle API.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData, encodeAbiParameters, decodeFunctionData, toFunctionSelector, getAddress } from 'viem';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-circle-'));
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address;
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_POLICY_FILE: '', LEEWAY_CIRCLE: 'preview', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.001',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: 'cap.example=0.0003',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,polygon-amoy,arc-testnet', LEEWAY_ACCOUNT: 'eoa',
  STUB_ALLOWANCE: '0',
});
for (const k of ['LEEWAY_SIGNER', 'LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSION_HTTP_LOOPBACK', 'STUB_TOKEN_VERSION']) delete process.env[k];

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const lc = (s) => String(s).toLowerCase();
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');

/* ---------- chain: the stub for publicnode, plus the GatewayWallet views and Arc testnet answered here ---------- */
await import('./fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
const GW_TESTNET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const SEL_AVAILABLE = toFunctionSelector('availableBalance(address,address)');
const gw = { balance: 10n ** 9n, code: true, reads: 0, revert: false }; // 1,000 USDC deposited unless a test changes it
let arcReads = 0;
const gatewayAbi = [{ type: 'function', name: 'availableBalance', inputs: [{ name: 'token', type: 'address' }, { name: 'depositor', type: 'address' }], outputs: [{ type: 'uint256' }] }];
function gatewayRpc(b) {
  const p = b.params?.[0];
  if (b.method === 'eth_getCode' && lc(b.params[0]) === lc(GW_TESTNET)) return { hit: true, result: gw.code ? '0x6080604052' : '0x' };
  if (b.method === 'eth_call' && lc(p?.to) === lc(GW_TESTNET)) {
    gw.reads++;
    const data = lc(p.data ?? p.input);
    if (gw.revert || !data.startsWith(SEL_AVAILABLE)) return { hit: true, error: { code: 3, message: 'execution reverted' } };
    const { args } = decodeFunctionData({ abi: gatewayAbi, data });
    gw.lastArgs = args;
    return { hit: true, result: word(gw.balance) };
  }
  return { hit: false };
}
function arcRpc(b) {
  arcReads++;
  const p = b.params?.[0];
  switch (b.method) {
    case 'eth_chainId': return '0x' + (5042002).toString(16);
    case 'eth_blockNumber': return '0x1000';
    case 'eth_getCode': return lc(b.params[0]) === lc(ARC_USDC) ? '0x6080604052' : '0x';
    case 'eth_call': {
      const to = lc(p.to), data = lc(p.data ?? p.input);
      if (to === lc(ARC_USDC)) {
        if (data.startsWith('0x06fdde03')) return encodeAbiParameters([{ type: 'string' }], ['USDC']); // name()
        if (data.startsWith('0x54fd4d50')) return encodeAbiParameters([{ type: 'string' }], ['2']); // version()
        if (data.startsWith('0x313ce567')) return word(6); // decimals()
        if (data.startsWith('0x95d89b41')) return encodeAbiParameters([{ type: 'string' }], ['USDC']); // symbol()
      }
      return word(0);
    }
    default: throw { code: -32601, message: `arc stub: ${b.method} not implemented` };
  }
}
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const body = init.body ? JSON.parse(init.body) : null;
  if (url.host === 'rpc.testnet.arc.io') {
    const one = (b) => { const g = gatewayRpc(b); if (g.hit) return g.error ? { jsonrpc: '2.0', id: b.id, error: g.error } : { jsonrpc: '2.0', id: b.id, result: g.result }; try { return { jsonrpc: '2.0', id: b.id, result: arcRpc(b) }; } catch (e) { return { jsonrpc: '2.0', id: b.id, error: { code: e.code ?? -32000, message: e.message } }; } };
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }
  if (url.host.endsWith('-rpc.publicnode.com') && body && !Array.isArray(body)) {
    const g = gatewayRpc(body);
    if (g.hit) return json(g.error ? { jsonrpc: '2.0', id: body.id, error: g.error } : { jsonrpc: '2.0', id: body.id, result: g.result });
  }
  return stubFetch(input, init);
};

const circle = await import('../src/circle.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');
const { configErrors } = await import('../src/config.js');
const { evaluate, report, createSession, listSessions, fitsBudget } = await import('../src/policy.js');
const { payX402, quoteX402, x402Chain } = await import('../src/execute.js');
const { createSigner, signerConfig } = await import('../src/signers/index.js');
const { SECRET_KEYS, SIGNER_ENV_KEYS } = await import('../src/signers/config.js');
const { circleEntitySecretCiphertext, circleWalletServes } = await import('../src/signers/circle.js');
const { KNOWN_KEYS } = await import('../src/configfile.js');

/* ---------- mock merchant ---------- */
const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC_AMOY = '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582';
const offers = new Map();
const seen = [];
const merchantFetch = async (input, init = {}) => {
  const u = new URL(String(input));
  const c = decodeURIComponent(u.pathname.slice(1));
  const hdr = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['X-PAYMENT'];
  if (hdr) {
    const p = unb64(hdr);
    seen.push({ host: u.host, case: c, payload: p });
    return new Response('{"data":"paid content"}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x' + 'ab'.repeat(32), network: p.accepted?.network, payer: AGENT }) } });
  }
  const req = offers.get(c);
  if (!req) return new Response('', { status: 404 });
  return req.x402Version === 2 ? new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(req) } }) : new Response(JSON.stringify(req), { status: 402, headers: { 'content-type': 'application/json' } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
let n = 0;
const at = (req) => { const c = `case-${++n}`; offers.set(c, req); return c; };
const pay = (host, c) => payX402(ctx, { url: `https://${host}/${c}`, fetchImpl: merchantFetch });
const quote = (host, c) => quoteX402(ctx, { url: `https://${host}/${c}`, fetchImpl: merchantFetch });
const spentBy = (who) => report().counterparties[who]?.spentUsd ?? 0;

const v2 = (accepts) => ({ x402Version: 2, resource: { url: 'https://merchant.example/r', description: 'fixture', mimeType: 'application/json' }, accepts });
// a Gateway option as Circle's x402-batching SDK advertises it (gateway-nanopayments-sdk.md, BatchFacilitatorClient /
// GatewayEvmScheme): scheme exact, CAIP-2 network, USDC, extra { name GatewayWalletBatched, version "1", verifyingContract }
const gwOpt = (amount, { network = 'eip155:80002', asset = USDC_AMOY, payTo = PAY_TO, maxTimeoutSeconds = 604900, extra = {} } = {}) => ({ scheme: 'exact', network, amount: String(amount), asset, payTo, maxTimeoutSeconds, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW_TESTNET, ...extra } });
const exactOpt = (amount, { network = 'eip155:80002', asset = USDC_AMOY } = {}) => ({ scheme: 'exact', network, amount: String(amount), asset, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } });

/* ---------------- flag, Arc chain, pins ---------------- */
check('LEEWAY_CIRCLE=preview is on and raises no configuration error', circle.circleOn() && !configErrors.some((e) => /LEEWAY_CIRCLE/.test(e)), configErrors.join('; '));
check('an unknown LEEWAY_CIRCLE value is a configuration error, and counts as off', /invalid/.test(circle.circleFlagError({ LEEWAY_CIRCLE: 'yes' })) && !circle.circleOn({ LEEWAY_CIRCLE: 'yes' }) && circle.circleFlagError({}) === null && circle.circleFlagError({ LEEWAY_CIRCLE: 'off' }) === null);
check('Arc testnet and Arc mainnet are known chains under the preview (ids 5042002 and 5042, Circle RPC)', CHAINS['arc-testnet']?.id === 5042002 && CHAINS.arc?.id === 5042 && CHAINS['arc-testnet'].rpc === 'https://rpc.testnet.arc.io' && CHAINS['arc-testnet'].testnet === true && !CHAINS.arc.testnet);
check('USDC on Arc is pinned (0x3600…, "USDC" version "2", 6 decimals)', X402_USDC['arc-testnet']?.address === ARC_USDC && X402_USDC['arc-testnet'].version === '2' && X402_USDC['arc-testnet'].decimals === 6);
check('eip155:5042002 maps to arc-testnet', x402Chain('eip155:5042002') === 'arc-testnet', x402Chain('eip155:5042002'));
check('GatewayWallet pins: one testnet address, one mainnet address, none on chains Gateway does not serve', circle.gatewayWalletOf('arc-testnet') === GW_TESTNET && circle.gatewayWalletOf('polygon-amoy') === GW_TESTNET && circle.gatewayWalletOf('base') === '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE' && circle.gatewayWalletOf('bsc') === null && circle.gatewayWalletOf('__proto__') === null);
check('validity: the merchant\'s maxTimeoutSeconds inside [7 days + 1 min, 7 days + 10 min], else 7 days + 10 min (Gateway requires 7 days, live Arc testnet 2026-12-20)', circle.gatewayValiditySeconds({ maxTimeoutSeconds: 60 }) === 605400 && circle.gatewayValiditySeconds({ maxTimeoutSeconds: 345600 }) === 605400 && circle.gatewayValiditySeconds({ maxTimeoutSeconds: 604900 }) === 604900 && circle.gatewayValiditySeconds({ maxTimeoutSeconds: 604859 }) === 605400 && circle.gatewayValiditySeconds({ maxTimeoutSeconds: 1e9 }) === 605400 && circle.gatewayValiditySeconds({}) === 605400 && circle.gatewayValiditySeconds({ maxTimeoutSeconds: 'x' }) === 605400);
check('validity: an option\'s extra.minValiditySeconds above 7 days raises the minimum (never lowers it), capped at 8 days', circle.gatewayValiditySeconds({ maxTimeoutSeconds: 60, extra: { minValiditySeconds: 650000 } }) === 650600 && circle.gatewayValiditySeconds({ maxTimeoutSeconds: 604900, extra: { minValiditySeconds: 86400 } }) === 604900 && circle.gatewayValiditySeconds({ extra: { minValiditySeconds: 691000 } }) === 691200 && circle.GATEWAY_MAX_VALIDITY_S === 8 * 86400);
{
  // the refusal near the cap reads in seconds, never "at least 8 days … at most 8 days" (review 180d)
  const opt = (min) => ({ scheme: 'exact', network: 'eip155:5042002', amount: '1000', payTo: '0x2222222222222222222222222222222222222222', maxTimeoutSeconds: 604900, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: circle.gatewayWalletOf('arc-testnet'), minValiditySeconds: min } });
  const p = [691140, 691141, 691200].map((m) => circle.gatewayOptionProblem(opt(m), { chain: 'arc-testnet', version: 2 }));
  check('validity: minValiditySeconds 691140 is payable; 691141 and 691200 are refused in seconds against the 8-day cap (never "at least 8 days")', p[0] === null && /valid at least 691141 s; Leeway signs one valid at least a minute longer than that and at most 8 days \(691200 s\): refused/.test(p[1] ?? '') && /at least 691200 s;/.test(p[2] ?? '') && !p.some((x) => /at least 8(\.0)? days/.test(x ?? '')), JSON.stringify(p));
}
check('LEEWAY_CIRCLE and the circle signer settings are known configuration keys', KNOWN_KEYS.has('LEEWAY_CIRCLE') && ['LEEWAY_CIRCLE_API_KEY', 'LEEWAY_CIRCLE_ENTITY_SECRET', 'LEEWAY_CIRCLE_WALLET_ID'].every((k) => SIGNER_ENV_KEYS.includes(k)) && SECRET_KEYS.includes('LEEWAY_CIRCLE_ENTITY_SECRET') && SECRET_KEYS.includes('LEEWAY_CIRCLE_API_KEY'));

/* ---------------- exact budget arithmetic ---------------- */
check('fitsBudget: 0.2 + 0.1 fits 0.3 (float alone says no)', fitsBudget(0.2, 0.1, 0.3) && !(0.2 + 0.1 <= 0.3));
check('fitsBudget: 0.0002 + 0.0001 fits 0.0003, and one micro-dollar more does not', fitsBudget(0.0002, 0.0001, 0.0003) && !fitsBudget(0.0003, 0.000001, 0.0003));
check('fitsBudget: a sum of 3000 nanopayments of $0.000001 meets $0.003 exactly', (() => { let s = 0; for (let i = 0; i < 2999; i++) s += 0.000001; return fitsBudget(s, 0.000001, 0.003) && !fitsBudget(s + 0.000001, 0.000001, 0.003); })());
check('fitsBudget: a value that is not micro-exact falls back to the plain comparison (never looser)', !fitsBudget(0.1, 0.2000000001, 0.3) && fitsBudget(0.1234567, 0, 0.1234567));
{
  let wrongRefusals = 0, overspends = 0;
  for (let i = 0; i < 20000; i++) {
    const a = Math.floor(Math.random() * 5e6), b = Math.floor(Math.random() * 5e4), c = a + b + (Math.random() < 0.5 ? 0 : Math.floor(Math.random() * 3) - 1);
    const ok = fitsBudget(a / 1e6, b / 1e6, c / 1e6);
    if (a + b <= c && !ok) wrongRefusals++;
    if (a + b > c && ok) overspends++;
  }
  check('fitsBudget: 20000 random micro-dollar boundaries, no wrong refusal and no overspend', wrongRefusals === 0 && overspends === 0, `${wrongRefusals} / ${overspends}`);
}

/* ---------------- Gateway quote ---------------- */
{
  const c = at(v2([gwOpt(1000)]));
  const q = await quote('quote.example', c);
  const row = (q.options ?? q.accepts ?? []).find((o) => o.rail === 'circle-gateway');
  check('x402_quote: the Gateway option is a payable row marked rail circle-gateway', Boolean(row) && row.payable === true, JSON.stringify(q).slice(0, 400));
  check('x402_quote: settles names the Gateway rail and its 7-day validity', q.settles?.rail === 'circle-gateway' && /at least 7 days/.test(q.settles?.note ?? ''), JSON.stringify(q.settles));
}

/* ---------------- Gateway pay on Polygon Amoy ---------------- */
{
  const before = seen.length;
  const c = at(v2([gwOpt(1000)]));
  const t0 = Math.floor(Date.now() / 1000);
  const r = await pay('nano.example', c);
  const p = seen.at(-1)?.payload;
  const a = p?.payload?.authorization;
  check('Gateway $0.001 on polygon-amoy is paid, marked rail circle-gateway', r.status === 'paid' && r.rail === 'circle-gateway' && seen.length === before + 1, why(r));
  check('the header is x402 v2 Payment-Signature { x402Version 2, accepted, payload { authorization, signature } }', p?.x402Version === 2 && p.accepted?.extra?.name === 'GatewayWalletBatched' && typeof p.payload?.signature === 'string' && a?.from === AGENT);
  check('the authorization is for exactly the price, to pay_to, with a 32-byte nonce', a?.value === '1000' && lc(a.to) === lc(PAY_TO) && /^0x[0-9a-f]{64}$/.test(a.nonce));
  const life = Number(a?.validBefore) - t0;
  check('validBefore is the merchant\'s 604900 s (Circle\'s SDK value: 7 days + 100 s, inside [7 days + 1 min, 7 days + 10 min])', life >= 604900 - 5 && life <= 604900 + 5 && Number(a.validAfter) <= t0, String(life));
  const ok = a && await verifyTypedData({ address: AGENT, domain: { name: 'GatewayWalletBatched', version: '1', chainId: 80002, verifyingContract: GW_TESTNET }, types: { TransferWithAuthorization: circle.TRANSFER_WITH_AUTHORIZATION_TYPES.TransferWithAuthorization }, primaryType: 'TransferWithAuthorization', message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) }, signature: p.payload.signature });
  check('the signature recovers to the agent under the GatewayWalletBatched domain of the pinned GatewayWallet', ok === true);
  check('the GatewayWallet balance was read for the agent and the pinned USDC before signing', gw.lastArgs && lc(gw.lastArgs[0]) === lc(USDC_AMOY) && lc(gw.lastArgs[1]) === lc(AGENT));
  check('the payment is recorded at $0.001 against the merchant', spentBy('nano.example') === 0.001, String(spentBy('nano.example')));
  check('result carries authorization_valid_until', typeof r.authorization_valid_until === 'string' && Date.parse(r.authorization_valid_until) > Date.now() + 7 * 86400e3);
}
{
  const c = at(v2([gwOpt(1000, { maxTimeoutSeconds: 60 })]));
  const t0 = Math.floor(Date.now() / 1000);
  const r = await pay('nano.example', c);
  const life = Number(seen.at(-1)?.payload?.payload?.authorization?.validBefore) - t0;
  check('a merchant asking 60 s still gets 7 days + 10 minutes (Gateway refuses less)', r.status === 'paid' && life >= 605400 - 5 && life <= 605400 + 5, `${why(r)} ${life}`);
}
{
  // a seller that passes on a larger Gateway minimum gets it (plus 10 minutes); one past 8 days, or not a number, is refused
  const t0 = Math.floor(Date.now() / 1000);
  const r = await pay('nano.example', at(v2([gwOpt(1000, { maxTimeoutSeconds: 60, extra: { minValiditySeconds: 650000 } })])));
  const life = Number(seen.at(-1)?.payload?.payload?.authorization?.validBefore) - t0;
  check('extra.minValiditySeconds 650000: paid, valid 650000 s + 10 minutes', r.status === 'paid' && life >= 650600 - 5 && life <= 650600 + 5, `${why(r)} ${life}`);
  for (const [min, re] of [[8 * 86400, /at most 8 days/], [30 * 86400, /at most 8 days/], ['604800', /not a whole number/], [-1, /not a whole number/]]) {
    const before = seen.length;
    const q = await quote('nano.example', at(v2([gwOpt(1000, { extra: { minValiditySeconds: min } })])));
    const rr = await pay('nano.example', at(v2([gwOpt(1000, { extra: { minValiditySeconds: min } })])));
    check(`extra.minValiditySeconds ${JSON.stringify(min)}: quote marks it not payable, pay refuses it, nothing signed`, q.options?.[0]?.payable === false && rr.status !== 'paid' && re.test(`${rr.reason ?? ''} ${JSON.stringify(q.options?.[0] ?? {})}`) && seen.length === before, `${JSON.stringify(q.options?.[0]).slice(0, 240)} ${why(rr)}`);
  }
}

/* ---------------- sub-cent amounts recorded exactly ---------------- */
{
  let ok = true;
  for (let i = 0; i < 25; i++) { const r = await pay('tiny.example', at(v2([gwOpt(1)]))); ok &&= r.status === 'paid'; }
  for (let i = 0; i < 10; i++) { const r = await pay('tiny.example', at(v2([gwOpt(37)]))); ok &&= r.status === 'paid'; }
  check('35 nanopayments ($0.000001 x 25, $0.000037 x 10) are all paid', ok);
  check('…and counted to the micro-dollar: $0.000395', Math.round(spentBy('tiny.example') * 1e6) === 395 && Math.abs(spentBy('tiny.example') - 0.000395) < 1e-12, String(spentBy('tiny.example')));
}

/* ---------------- counterparty cap met exactly by nanopayments ---------------- */
{
  const rs = [];
  for (let i = 0; i < 4; i++) rs.push(await pay('cap.example', at(v2([gwOpt(100)]))));
  check('cap.example ($0.0003 a day): three $0.0001 payments fit exactly (0.0002 + 0.0001 is not above 0.0003)', rs.slice(0, 3).every((r) => r.status === 'paid'), rs.map(why).join(' | '));
  check('…the fourth asks the owner (counterparty budget), nothing signed for it', rs[3].status !== 'paid' && /daily budget for cap\.example/.test(JSON.stringify(rs[3])), why(rs[3]));
}

/* ---------------- budget session counting nanopayments ---------------- */
{
  const s = createSession({ merchants: ['sess.example'], budgetUsd: 0.0033, perPaymentUsd: 0.0011, hours: 1 });
  const rs = [];
  for (let i = 0; i < 4; i++) rs.push(await pay('sess.example', at(v2([gwOpt(1100)]))));
  const left = listSessions().find((x) => x.id === s.id)?.remainingUsd;
  check('a $0.0033 session covers three $0.0011 Gateway payments above the micro-allowance', rs.slice(0, 3).every((r) => r.status === 'paid' && r.session), rs.map(why).join(' | '));
  check('…the session is spent to exactly $0 and the fourth is not covered', left === 0 && rs[3].status !== 'paid', `${left} ${why(rs[3])}`);
}

/* ---------------- refusals: nothing signed ---------------- */
const refuses = async (label, req, re, host = 'refuse.example') => {
  const before = seen.length;
  const r = await pay(host, at(req));
  check(`${label}: blocked, nothing signed`, r.status === 'blocked' && re.test(r.reason ?? '') && seen.length === before, why(r));
  return r;
};
await refuses('wrong verifyingContract', v2([gwOpt(1000, { extra: { verifyingContract: '0x6666666666666666666666666666666666666666' } })]), /not the pinned GatewayWallet/);
await refuses('Gateway domain version 2 (EURC / cirBTC)', v2([gwOpt(1000, { extra: { version: '2' } })]), /version "1"/);
await refuses('a salt (version 2 token domain)', v2([gwOpt(1000, { extra: { salt: '0x' + '00'.repeat(32) } })]), /salt/);
await refuses('scheme upto under the Gateway name', v2([{ ...gwOpt(1000), scheme: 'upto' }]), /exact|upto/);
await refuses('a Gateway option of zero', v2([gwOpt(0)]), /no amount/);
await refuses('a Gateway option on a chain with no pin (Base Sepolia USDC is pinned, GatewayWallet named on bsc)', v2([gwOpt(1000, { network: 'eip155:84532', asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', extra: { verifyingContract: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE' } })]), /not the pinned GatewayWallet/);
await refuses('self transfer (pay_to is the agent)', v2([gwOpt(1000, { payTo: AGENT })]), /self_transfer/);
{
  const v1req = { x402Version: 1, accepts: [{ ...gwOpt(1000), network: 'polygon-amoy', maxAmountRequired: '1000', amount: undefined, resource: 'https://merchant.example/r' }] };
  await refuses('a Gateway option in an x402 v1 402', v1req, /v2 only/);
}
gw.balance = 999n;
const low = await refuses('Gateway balance below the price, no other option', v2([gwOpt(1000)]), /Gateway balance on polygon-amoy is 0\.000999 USDC/);
check('…marked rail circle-gateway', low.rail === 'circle-gateway');
{
  const before = seen.length;
  const r = await pay('fallback.example', at(v2([gwOpt(1000), exactOpt(1000)])));
  const p = seen.at(-1)?.payload;
  check('Gateway balance too low, the merchant also offers plain exact: exact is paid, the skip is reported', r.status === 'paid' && seen.length === before + 1 && p.accepted.extra.name === 'USDC' && /Gateway balance/.test(r.gateway_skipped ?? ''), why(r));
}
gw.balance = 10n ** 9n;
gw.code = false;
await refuses('no GatewayWallet code on the chain', v2([gwOpt(1000)]), /has no code/);
gw.code = true;
gw.revert = true;
await refuses('the balance read reverts', v2([gwOpt(1000)]), /could not be read/);
gw.revert = false;
{
  process.env.LEEWAY_CIRCLE = 'off';
  await refuses('LEEWAY_CIRCLE off at call time: a Gateway option is refused', v2([gwOpt(1000)]), /preview/);
  const r = await pay('offexact.example', at(v2([gwOpt(1000), exactOpt(1000)])));
  check('…and next to a plain exact option the exact one is paid', r.status === 'paid' && seen.at(-1).payload.accepted.extra.name === 'USDC', why(r));
  process.env.LEEWAY_CIRCLE = 'preview';
}

/* ---------------- Arc testnet ---------------- */
{
  const reads = arcReads;
  const r = await pay('arc.example', at(v2([gwOpt(500, { network: 'eip155:5042002', asset: ARC_USDC })])));
  const p = seen.at(-1)?.payload, a = p?.payload?.authorization;
  const ok = r.status === 'paid' && await verifyTypedData({ address: AGENT, domain: { name: 'GatewayWalletBatched', version: '1', chainId: 5042002, verifyingContract: GW_TESTNET }, types: { TransferWithAuthorization: circle.TRANSFER_WITH_AUTHORIZATION_TYPES.TransferWithAuthorization }, primaryType: 'TransferWithAuthorization', message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) }, signature: p.payload.signature });
  check('Gateway on Arc testnet: paid, signed for chain 5042002, the Arc RPC was read (USDC domain, GatewayWallet)', ok === true && arcReads > reads && r.network === 'arc-testnet', why(r));
  const r2 = await pay('arc.example', at(v2([exactOpt(500, { network: 'eip155:5042002', asset: ARC_USDC })])));
  const p2 = seen.at(-1)?.payload;
  const ok2 = r2.status === 'paid' && await verifyTypedData({ address: AGENT, domain: { name: 'USDC', version: '2', chainId: 5042002, verifyingContract: ARC_USDC }, types: { TransferWithAuthorization: circle.TRANSFER_WITH_AUTHORIZATION_TYPES.TransferWithAuthorization }, primaryType: 'TransferWithAuthorization', message: { ...p2.payload.authorization, value: 500n, validAfter: BigInt(p2.payload.authorization.validAfter), validBefore: BigInt(p2.payload.authorization.validBefore) }, signature: p2.payload.signature });
  check('plain x402 exact on Arc testnet: paid under the pinned Arc USDC domain', ok2 === true, why(r2));
  check('both Arc payments are on the ledger: $0.001', Math.abs(spentBy('arc.example') - 0.001) < 1e-12, String(spentBy('arc.example')));
}

/* ---------------- the circle signer (developer-controlled wallet, mocked Circle API) ---------------- */
const { publicKey: entityPub, privateKey: entityPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ENTITY_PEM = entityPub.export({ type: 'spki', format: 'pem' });
const ENTITY_SECRET = crypto.randomBytes(32).toString('hex');
const API_KEY = 'TEST_API_KEY:0123456789abcdef:fedcba9876543210';
const WALLET_ID = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
const mpcKey = generatePrivateKey();
const MPC = privateKeyToAccount(mpcKey);
const circleApi = { wallet: { id: WALLET_ID, address: MPC.address, blockchain: 'EVM-TESTNET', state: 'LIVE', custodyType: 'DEVELOPER', accountType: 'EOA', walletSetId: 'x', createDate: '2026-12-01T00:00:00Z', updateDate: '2026-12-01T00:00:00Z' }, ciphertexts: new Set(), calls: [], badSig: false, keyReads: 0 };
const circleFetch = async (url, init = {}) => {
  const u = new URL(url);
  circleApi.calls.push({ method: init.method ?? 'GET', path: u.pathname });
  if (init.headers?.Authorization !== `Bearer ${API_KEY}`) return new Response(JSON.stringify({ code: 401, message: 'Invalid credentials.' }), { status: 401 });
  if (u.pathname === `/v1/w3s/wallets/${WALLET_ID}`) return json({ data: { wallet: circleApi.wallet } });
  if (u.pathname === '/v1/w3s/config/entity/publicKey') { circleApi.keyReads++; return json({ data: { publicKey: ENTITY_PEM } }); }
  if (u.pathname === '/v1/w3s/developer/sign/typedData' && init.method === 'POST') {
    const b = JSON.parse(init.body);
    const secret = crypto.privateDecrypt({ key: entityPriv, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(b.entitySecretCiphertext, 'base64')).toString('hex');
    if (secret !== ENTITY_SECRET) return new Response(JSON.stringify({ code: 156016, message: 'entity secret ciphertext invalid' }), { status: 400 });
    if (circleApi.ciphertexts.has(b.entitySecretCiphertext)) return new Response(JSON.stringify({ code: 156017, message: 'ciphertext reused' }), { status: 400 });
    circleApi.ciphertexts.add(b.entitySecretCiphertext);
    if (b.walletId !== WALLET_ID || typeof b.data !== 'string') return new Response('{}', { status: 400 });
    const t = JSON.parse(b.data);
    circleApi.lastTyped = t;
    const { EIP712Domain, ...types } = t.types;
    const signer = circleApi.badSig ? privateKeyToAccount(generatePrivateKey()) : MPC;
    const signature = await signer.signTypedData({ domain: t.domain, types, primaryType: t.primaryType, message: t.message });
    return json({ data: { signature } });
  }
  return new Response('{}', { status: 404 });
};
const cenv = (extra = {}) => ({ LEEWAY_CIRCLE: 'preview', LEEWAY_SIGNER: 'circle', LEEWAY_CIRCLE_API_KEY: API_KEY, LEEWAY_CIRCLE_ENTITY_SECRET: ENTITY_SECRET, LEEWAY_CIRCLE_WALLET_ID: WALLET_ID, ...extra });
{
  check('config: the circle signer needs LEEWAY_CIRCLE=preview', signerConfig(cenv({ LEEWAY_CIRCLE: '' })).errors.some((e) => /preview/.test(e)));
  const bad = signerConfig(cenv({ LEEWAY_CIRCLE_API_KEY: 'nocolons', LEEWAY_CIRCLE_ENTITY_SECRET: 'abc', LEEWAY_CIRCLE_WALLET_ID: 'w1', LEEWAY_CIRCLE_API_URL: 'http://api.circle.com' }));
  check('config: malformed API key, entity secret, wallet id and a non-https URL are each refused', ['LEEWAY_CIRCLE_API_KEY', 'LEEWAY_CIRCLE_ENTITY_SECRET', 'LEEWAY_CIRCLE_WALLET_ID', 'LEEWAY_CIRCLE_API_URL'].every((k) => bad.errors.some((e) => e.startsWith(k))), bad.errors.join('; '));
  check('config: no error text echoes a credential', !JSON.stringify(bad.errors).includes('nocolons'));
  const good = signerConfig(cenv());
  check('config: a complete circle configuration is valid', good.name === 'circle' && good.errors.length === 0, good.errors.join('; '));
  const s = createSigner(good, { fetch: circleFetch });
  const d = JSON.stringify(s.describe());
  check('describe() names the wallet and never a secret', d.includes(WALLET_ID) && !d.includes(ENTITY_SECRET) && !d.includes('fedcba9876543210'));
  check('getAddress reads the wallet (EOA, LIVE)', (await s.getAddress('arc-testnet')) === MPC.address);
  const typed = { domain: circle.gatewayDomain('arc-testnet', 5042002), types: { TransferWithAuthorization: [...circle.TRANSFER_WITH_AUTHORIZATION_TYPES.TransferWithAuthorization] }, primaryType: 'TransferWithAuthorization', message: { from: MPC.address, to: PAY_TO, value: 5n, validAfter: 0n, validBefore: 10n ** 10n, nonce: '0x' + '11'.repeat(32) } };
  const sig1 = await s.signTypedData('arc-testnet', typed);
  const sig2 = await s.signTypedData('arc-testnet', typed);
  check('signTypedData: Circle signs, the signature is verified against the wallet', await verifyTypedData({ address: MPC.address, ...typed, signature: sig1 }));
  check('every request carries a fresh entity secret ciphertext (RSA-OAEP SHA-256), the key is read once', circleApi.ciphertexts.size === 2 && circleApi.keyReads === 1 && sig2 !== undefined);
  check('the typed data reached Circle as JSON with its EIP712Domain types and decimal values', circleApi.lastTyped?.domain?.name === 'GatewayWalletBatched' && Array.isArray(circleApi.lastTyped.types.EIP712Domain) && circleApi.lastTyped.message.value === '5');
  let e = null;
  try { await s.signTypedData('arc-testnet', { ...typed, domain: { ...typed.domain, chainId: 84532 } }); } catch (x) { e = x; }
  check('typed data naming another chain than the one asked is refused locally (not_sent)', e?.broadcast === 'not_sent' && /names chain 84532/.test(e.message), e?.message);
  circleApi.badSig = true; e = null;
  try { await s.signTypedData('arc-testnet', typed); } catch (x) { e = x; }
  check('a signature that does not recover to the wallet is refused, and after a 2xx counts as outcome unknown (maybe)', e?.broadcast === 'maybe' && /does not recover/.test(e.message) && /outcome unknown/.test(e.message), e?.message);
  circleApi.badSig = false; e = null;
  try { await s.sendTransaction('arc-testnet', { to: PAY_TO, valueWei: 1n }); } catch (x) { e = x; }
  check('transactions are refused locally: typed data only (not_sent)', e?.broadcast === 'not_sent' && /typed data only/.test(e.message), e?.message);
  check('circleWalletServes: EVM-TESTNET serves testnets only, a single-chain wallet its own chain only', circleWalletServes('EVM-TESTNET', 'arc-testnet') && !circleWalletServes('EVM-TESTNET', 'base') && circleWalletServes('EVM', 'base') && circleWalletServes('ARC-TESTNET', 'arc-testnet') && !circleWalletServes('BASE-SEPOLIA', 'arc-testnet') && !circleWalletServes('EVM', 'bsc'));
  const probe = await s.probe('arc-testnet');
  check('probe: reads the wallet and the entity key, signs nothing', probe.some((x) => x.status === 'ok' && /EOA, LIVE/.test(x.text)) && !probe.some((x) => x.status === 'bad'), JSON.stringify(probe));

  // the circle signer pays a Gateway nanopayment end to end (Leeway decides, Circle signs)
  const before = seen.length;
  const r = await payX402({ ...ctx, signer: s }, { url: `https://circlesigner.example/${at(v2([gwOpt(400, { network: 'eip155:5042002', asset: ARC_USDC })]))}`, fetchImpl: merchantFetch });
  const p = seen.at(-1)?.payload;
  check('x402_pay with the circle signer: Gateway on Arc testnet is paid from the Circle wallet', r.status === 'paid' && seen.length === before + 1 && p.payload.authorization.from === MPC.address && lc(gw.lastArgs[1]) === lc(MPC.address), why(r));

  for (const [label, w, re] of [['an SCA wallet', { accountType: 'SCA' }, /EOA wallets only/], ['a FROZEN wallet', { state: 'FROZEN' }, /FROZEN/], ['a wallet on BASE-SEPOLIA asked for Arc', { blockchain: 'BASE-SEPOLIA' }, /BASE-SEPOLIA/]]) {
    const saved = circleApi.wallet;
    circleApi.wallet = { ...saved, ...w };
    const s2 = createSigner(signerConfig(cenv()), { fetch: circleFetch });
    let err = null;
    try { await s2.signTypedData('arc-testnet', typed); } catch (x) { err = x; }
    check(`${label} is refused before anything is signed (not_sent)`, err?.broadcast === 'not_sent' && re.test(err.message), err?.message);
    circleApi.wallet = saved;
  }
  const pinned = createSigner(signerConfig(cenv({ LEEWAY_CIRCLE_WALLET_ADDRESS: PAY_TO })), { fetch: circleFetch });
  let err = null;
  try { await pinned.getAddress('arc-testnet'); } catch (x) { err = x; }
  check('LEEWAY_CIRCLE_WALLET_ADDRESS pin: a wallet at another address is refused', err?.broadcast === 'not_sent' && /not LEEWAY_CIRCLE_WALLET_ADDRESS/.test(err.message), err?.message);
  const keyPinned = createSigner(signerConfig(cenv({ LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY: ENTITY_PEM.replace(/\n/g, '\\n') })), { fetch: circleFetch });
  const reads = circleApi.keyReads;
  await keyPinned.signTypedData('arc-testnet', typed);
  check('LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY pin (one-line PEM): the key is not read from Circle', circleApi.keyReads === reads);
  const ct = circleEntitySecretCiphertext(ENTITY_SECRET, ENTITY_PEM);
  check('the ciphertext decrypts to the 32 raw bytes of the entity secret (not its hex text)', crypto.privateDecrypt({ key: entityPriv, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(ct, 'base64')).length === 32);
}

/* ---------------- the circle-nanopayments policy example ---------------- */
{
  const PF = await import('../src/policyfile.js');
  const { fixtureInput } = await import('../src/policycli.js');
  const ex = path.resolve(here, '..', '..', 'examples', 'policies', 'circle-nanopayments');
  const loaded = PF.loadPolicyFile(path.join(ex, 'leeway.policy.json'));
  check('circle-nanopayments: valid under the preview (Arc chain names known)', Boolean(loaded.doc) && !loaded.errors.length, [...loaded.errors].join('; '));
  const cases = PF.parseStrictJson(fs.readFileSync(path.join(ex, 'cases.json'), 'utf8')).value?.cases ?? [];
  let bad = [];
  for (const c of cases) {
    const out = PF.applyRules(loaded.doc, fixtureInput(c.input, 'check'), { base: c.base ?? 'allow', history: (c.history ?? []).map((h) => fixtureInput(h, 'history')) });
    const dec = out.decision;
    if (dec !== c.expect.decision) bad.push(`${c.name}: ${dec}`);
  }
  check(`circle-nanopayments: its ${cases.length} cases decide as expected`, cases.length >= 8 && bad.length === 0, bad.join(' | '));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
