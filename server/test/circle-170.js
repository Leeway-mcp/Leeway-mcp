// Circle Gateway nanopayments on the 1.6.0 paths (1.7.0, LEEWAY_CIRCLE=preview): the ledger reservation a Gateway
// authorization is held under, approvals bound to the Gateway rail, "outcome unknown" after anything left the process
// (the merchant request, the circle signer's request), every limit (per payment, daily, hard cap, counterparty, budget
// sessions) to the micro-dollar, version "2" domains, the Arc pins with the preview on and off, and the circle signer
// failing closed. Offline: test/fixtures/chain-stub.mjs for the publicnode RPCs, the GatewayWallet views answered here,
// an in-process merchant and a mocked Circle API.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData, toFunctionSelector } from 'viem';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-circle170-'));
const agentKey = generatePrivateKey();
const AGENT = privateKeyToAccount(agentKey).address;
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_POLICY_FILE: '', LEEWAY_CIRCLE: 'preview', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '0.05', LEEWAY_PER_TX_LIMIT_USD: '0.005', LEEWAY_HARD_CAP_USD: '0.02', LEEWAY_MICRO_ALLOWANCE_USD: '0.002',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: 'exact.example=0.000003',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'polygon-amoy,arc-testnet', LEEWAY_ACCOUNT: 'eoa',
  STUB_ALLOWANCE: '0',
});
for (const k of ['LEEWAY_SIGNER', 'LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSION_HTTP_LOOPBACK', 'STUB_TOKEN_VERSION', 'LEEWAY_RESERVATION_TTL_SECONDS', 'LEEWAY_MANDATES']) delete process.env[k];

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const lc = (s) => String(s).toLowerCase();
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const ledger = () => { try { return fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

/* ---------- chain: the stub for publicnode, plus the GatewayWallet views ---------- */
await import('./fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
const GW_TESTNET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const GW_MAINNET = '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const SEL_AVAILABLE = toFunctionSelector('availableBalance(address,address)');
const gwAbi = [{ type: 'function', name: 'availableBalance', inputs: [{ name: 'token', type: 'address' }, { name: 'depositor', type: 'address' }], outputs: [{ type: 'uint256' }] }];
const gw = { balance: 10n ** 9n };
// Arc testnet (rpc.testnet.arc.io) answered here: USDC's domain at 0x3600…0000 and the GatewayWallet views
const SEL = { name: '0x06fdde03', version: '0x54fd4d50', decimals: '0x313ce567' };
const strWord = (t) => '0x' + word(32).slice(2) + word(t.length).slice(2) + Buffer.from(t).toString('hex').padEnd(64, '0');
function arcAnswer(b) {
  const p = b.params?.[0];
  switch (b.method) {
    case 'eth_chainId': return '0x' + (5042002).toString(16);
    case 'eth_blockNumber': return '0x1000';
    case 'eth_getCode': return [lc(ARC_USDC), lc(GW_TESTNET)].includes(lc(b.params[0])) ? '0x6080604052' : '0x';
    case 'eth_call': {
      const to = lc(p.to), data = lc(p.data ?? p.input);
      if (to === lc(GW_TESTNET) && data.startsWith(SEL_AVAILABLE)) return word(gw.balance);
      if (to === lc(ARC_USDC) && data.startsWith(SEL.name)) return strWord('USDC');
      if (to === lc(ARC_USDC) && data.startsWith(SEL.version)) return strWord('2');
      if (to === lc(ARC_USDC) && data.startsWith(SEL.decimals)) return word(6);
      return word(0);
    }
    default: return null;
  }
}
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  if (url.host === 'rpc.testnet.arc.io') {
    const b = JSON.parse(init.body);
    const one = (m) => ({ jsonrpc: '2.0', id: m.id, result: arcAnswer(m) });
    return new Response(JSON.stringify(Array.isArray(b) ? b.map(one) : one(b)), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.host.endsWith('-rpc.publicnode.com') && init.body) {
    const b = JSON.parse(init.body);
    if (!Array.isArray(b)) {
      const p = b.params?.[0];
      const json = (o) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, ...o }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (b.method === 'eth_getCode' && lc(b.params[0]) === lc(GW_TESTNET)) return json({ result: '0x6080604052' });
      if (b.method === 'eth_call' && lc(p?.to) === lc(GW_TESTNET)) {
        const data = lc(p.data ?? p.input);
        if (!data.startsWith(SEL_AVAILABLE)) return json({ error: { code: 3, message: 'execution reverted' } });
        decodeFunctionData({ abi: gwAbi, data });
        return json({ result: word(gw.balance) });
      }
    }
  }
  return stubFetch(input, init);
};

const circle = await import('../src/circle.js');
const { evaluate, report, createSession, listSessions, agentBudget, policy } = await import('../src/policy.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { decide } = await import('../src/approvals.js');
const { createSigner, signerConfig } = await import('../src/signers/index.js');

/* ---------- merchant ---------- */
const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC_AMOY = '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582';
const offers = new Map();
const seen = [];
let paidMode = 'ok'; // ok | throw | http500
const merchantFetch = async (input, init = {}) => {
  const u = new URL(String(input));
  const c = decodeURIComponent(u.pathname.slice(1));
  const hdr = init.headers?.['PAYMENT-SIGNATURE'];
  if (hdr) {
    seen.push({ host: u.host, case: c, payload: unb64(hdr) });
    if (paidMode === 'throw') throw new Error('socket hang up');
    if (paidMode === 'http500') return new Response('{"error":"upstream"}', { status: 500 });
    return new Response('{"data":"ok"}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: 'c0ffee00-0000-4000-8000-000000000000', network: 'eip155:80002', payer: AGENT }) } });
  }
  const req = offers.get(c);
  if (!req) return new Response('', { status: 404 });
  return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(req) } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
let n = 0;
const at = (req) => { const c = `case-${++n}`; offers.set(c, req); return c; };
const pay = (host, c, extra = {}) => payX402({ ...ctx, ...(extra.ctx ?? {}) }, { url: `https://${host}/${c}`, fetchImpl: merchantFetch, ...(extra.approvalId && { approvalId: extra.approvalId }) });
const spentBy = (who) => report().counterparties[who]?.spentUsd ?? 0;
const v2 = (accepts) => ({ x402Version: 2, resource: { url: 'https://merchant.example/r', description: 'fixture', mimeType: 'application/json' }, accepts });
const gwOpt = (amount, { network = 'eip155:80002', asset = USDC_AMOY, payTo = PAY_TO, maxTimeoutSeconds = 345600, extra = {} } = {}) => ({ scheme: 'exact', network, amount: String(amount), asset, payTo, maxTimeoutSeconds, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW_TESTNET, ...extra } });
const exactOpt = (amount) => ({ scheme: 'exact', network: 'eip155:80002', amount: String(amount), asset: USDC_AMOY, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } });

/* ---------------- reservation: opened before signing, settled by the recorded spend ---------------- */
{
  const before = ledger().length;
  const r = await pay('res.example', at(v2([gwOpt(1000)])));
  const L = ledger().slice(before);
  const opened = L.find((e) => e.kind === 'reservation_opened');
  const spend = L.find((e) => typeof e.valueUsd === 'number' && /^x402 gateway res\.example/.test(e.memo ?? ''));
  check('a Gateway payment is paid on rail circle-gateway', r.status === 'paid' && r.rail === 'circle-gateway', why(r));
  check('…held as a ledger reservation (protocol x402-gateway, $0.001) before signing', opened?.protocol === 'x402-gateway' && opened.usd === 0.001 && opened.tool === 'x402', JSON.stringify(opened));
  check('…the spend entry settles that reservation, finally, at the exact price', spend?.reservation === opened?.reservation && spend.reservationFinal === true && spend.valueUsd === 0.001, JSON.stringify(spend));
  check('…and the reservation lives as long as a reservation may (24 hours)', opened && Date.parse(opened.until) - Date.parse(opened.at) === 86_400_000, opened?.until);
}

/* ---------------- after the authorization left the process: outcome unknown counts as spent ---------------- */
{
  paidMode = 'throw';
  const before = spentBy('lost.example');
  let threw = null;
  try { await pay('lost.example', at(v2([gwOpt(1000)]))); } catch (e) { threw = e; }
  const e = ledger().filter((x) => /^x402 gateway lost\.example/.test(x.memo ?? '')).at(-1);
  check('merchant connection lost after the paid request was sent: recorded as spent, once (recorded before sending)', threw && spentBy('lost.example') - before === 0.001 && /authorization sent, valid until \S+ \(recorded before sending\)/.test(e?.memo ?? '') && e.reservation && ledger().filter((x) => x.reservation === e.reservation && typeof x.valueUsd === 'number').length === 1, `${threw?.message} ${e?.memo}`);
  paidMode = 'http500';
  const r = await pay('lost.example', at(v2([gwOpt(1000)])));
  check('merchant answers HTTP 500 after the paid request: payment_failed, still recorded as spent', r.status === 'payment_failed' && Math.abs(spentBy('lost.example') - before - 0.002) < 1e-12 && r.rail === 'circle-gateway', why(r));
  paidMode = 'ok';
  const opens = ledger().filter((x) => x.kind === 'reservation_opened' && x.protocol === 'x402-gateway').length;
  const rels = ledger().filter((x) => x.kind === 'reservation_released').length;
  check('…neither reservation was released: both were settled by the spend', rels === 0 && opens === 3, `${opens} opened, ${rels} released`);
}

/* ---------------- limits, to the micro-dollar ---------------- */
{
  const big = await pay('limits.example', at(v2([gwOpt(6000)])));
  check('per-payment limit ($0.006 > $0.005): the owner is asked, nothing sent', big.status === 'pending_approval' && !seen.some((s) => s.host === 'limits.example'), why(big));
  const cap = await pay('limits.example', at(v2([gwOpt(30000)])));
  check('hard cap ($0.03 > $0.02): refused outright (a deny no approval lifts)', cap.status === 'blocked' && /policy denied/.test(cap.reason ?? ''), why(cap));
  const rs = [];
  for (let i = 0; i < 4; i++) rs.push(await pay('exact.example', at(v2([gwOpt(1)]))));
  check('counterparty budget $0.000003: three $0.000001 nanopayments fit exactly, the fourth asks the owner', rs.slice(0, 3).every((r) => r.status === 'paid') && rs[3].status === 'pending_approval', rs.map(why).join(' | '));
  check('…the reason reads the sub-cent amounts ("$0.000003 of $0.000003", not "$0.00")', /\$0\.000003 of \$0\.000003/.test(JSON.stringify(rs[3])), JSON.stringify(rs[3]).slice(0, 300));
  check('…and the ledger counts $0.000003 for that merchant, exactly', spentBy('exact.example') === 0.000003, String(spentBy('exact.example')));
}

/* ---------------- version "2" and malformed Gateway domains: refused in quote and pay ---------------- */
{
  for (const [label, extra, re] of [['version "2"', { version: '2' }, /version "1"/], ['no version', { version: undefined }, /version/], ['version 1 as a number', { version: 1 }, null], ['version "2" with a salt', { version: '2', salt: '0x' + '11'.repeat(32) }, /version/]]) {
    const before = seen.length;
    const c = at(v2([gwOpt(1000, { extra })]));
    const q = await quoteX402(ctx, { url: `https://ver.example/${c}`, fetchImpl: merchantFetch });
    const r = await pay('ver.example', c);
    if (re) check(`Gateway domain ${label}: quote marks it not payable, pay refuses it, nothing signed`, q.options?.[0]?.payable === false && r.status === 'blocked' && re.test(r.reason ?? '') && seen.length === before, `${JSON.stringify(q.options?.[0]).slice(0, 200)} ${why(r)}`);
    else check(`Gateway domain ${label}: read as the string "1" (USDC) and paid`, r.status === 'paid', why(r));
  }
}

/* ---------------- validBefore: at least 7 days (Gateway's minimum, live Arc testnet 2026-12-20), whatever the merchant asks ---------------- */
{
  for (const asked of [0, 60, 259199, 345600, 604800, 'x']) {
    const t0 = Math.floor(Date.now() / 1000);
    const r = await pay('valid.example', at(v2([gwOpt(1000, { maxTimeoutSeconds: asked })])));
    const a = seen.at(-1)?.payload?.payload?.authorization;
    check(`merchant asks maxTimeoutSeconds ${JSON.stringify(asked)}: the authorization is still valid at least 7 days and 1 minute`, r.status === 'paid' && Number(a?.validBefore) - t0 >= 7 * 86400 + 60, `${why(r)} ${Number(a?.validBefore) - t0}`);
  }
}

/* ---------------- Arc pins: on under the preview, absent without it ---------------- */
{
  const probe = (envOverride) => {
    const code = `const d = await import(${JSON.stringify(new URL('../src/data.js', import.meta.url).href)}); const x = await import(${JSON.stringify(new URL('../src/execute.js', import.meta.url).href)}); const c = await import(${JSON.stringify(new URL('../src/circle.js', import.meta.url).href)}); const s = await import(${JSON.stringify(new URL('../src/signers/circle.js', import.meta.url).href)}); console.log(JSON.stringify({ arc: d.CHAINS.arc ?? null, arcT: d.CHAINS['arc-testnet'] ?? null, usdcArc: d.X402_USDC.arc ?? null, usdcArcT: d.X402_USDC['arc-testnet'] ?? null, m: x.x402Chain('eip155:5042'), t: x.x402Chain('eip155:5042002'), gwArc: c.gatewayWalletOf('arc'), bc: [s.circleBlockchain('arc'), s.circleBlockchain('arc-testnet')] }));`;
    const env = { ...process.env, ...envOverride };
    for (const [k, v] of Object.entries(envOverride)) if (v === undefined) delete env[k];
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 60_000 }).trim().split('\n').at(-1));
  };
  const on = probe({ LEEWAY_CIRCLE: 'preview' });
  check('preview on: arc is chain 5042 and arc-testnet 5042002, mapped from eip155:5042 / eip155:5042002', on.arc?.id === 5042 && on.arcT?.id === 5042002 && on.m === 'arc' && on.t === 'arc-testnet' && on.arc.rpc === 'https://rpc.mainnet.arc.io' && on.arcT.rpc === 'https://rpc.testnet.arc.io', JSON.stringify(on));
  check('preview on: USDC pinned on both Arc chains at 0x3600…0000, "USDC" version "2", 6 decimals', [on.usdcArc, on.usdcArcT].every((u) => u?.address === ARC_USDC && u.name === 'USDC' && u.version === '2' && u.decimals === 6), JSON.stringify([on.usdcArc, on.usdcArcT]));
  check('preview on: the GatewayWallet pin on Arc mainnet is the mainnet address; Circle blockchains ARC and ARC-TESTNET', on.gwArc === GW_MAINNET && on.bc[0] === 'ARC' && on.bc[1] === 'ARC-TESTNET', JSON.stringify(on));
  const off = probe({ LEEWAY_CIRCLE: undefined });
  check('preview off (default): no Arc chain, no Arc USDC pin, eip155:5042 / 5042002 map to nothing', !off.arc && !off.arcT && !off.usdcArc && !off.usdcArcT && off.m == null && off.t == null, JSON.stringify(off));
  check('the circle.js pins are what the docs name (GatewayWallet testnet / mainnet, validity bounds)', circle.gatewayWalletOf('arc-testnet') === GW_TESTNET && circle.GATEWAY_MIN_VALIDITY_S === 604800 && circle.GATEWAY_MAX_VALIDITY_S === 691200 && circle.GATEWAY_NAME === 'GatewayWalletBatched' && circle.GATEWAY_VERSION === '1');
}

/* ---------------- the circle signer fails closed ---------------- */
const { publicKey: entityPub } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ENTITY_PEM = entityPub.export({ type: 'spki', format: 'pem' });
const API_KEY = 'TEST_API_KEY:0123456789abcdef:fedcba9876543210';
const WALLET_ID = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
const MPC = privateKeyToAccount(generatePrivateKey());
const OTHER_KEY = privateKeyToAccount(generatePrivateKey());
const api = { wallet: { id: WALLET_ID, address: MPC.address, blockchain: 'EVM-TESTNET', state: 'LIVE', accountType: 'EOA' }, sign: 'ok', walletStatus: 200, keyStatus: 200, posts: 0 };
const circleFetch = async (url, init = {}) => {
  const u = new URL(url);
  const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (u.pathname === `/v1/w3s/wallets/${WALLET_ID}`) return api.walletStatus === 200 ? j({ data: { wallet: api.wallet } }) : j({ code: api.walletStatus, message: 'refused' }, api.walletStatus);
  if (u.pathname === '/v1/w3s/config/entity/publicKey') return api.keyStatus === 200 ? j({ data: { publicKey: ENTITY_PEM } }) : j({ message: 'no' }, api.keyStatus);
  if (u.pathname === '/v1/w3s/developer/sign/typedData') {
    api.posts++;
    if (api.sign === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    if (api.sign === '503') return j({ code: 503, message: 'service unavailable' }, 503);
    if (api.sign === '302') return new Response('', { status: 302, headers: { location: 'https://elsewhere.example/' } });
    if (api.sign === '400') return j({ code: 156016, message: 'entity secret ciphertext invalid' }, 400);
    if (api.sign === '429') return j({ code: 429, message: 'slow down' }, 429);
    if (api.sign === 'nosig') return j({ data: {} });
    if (api.sign === 'nonhex') return j({ data: { signature: 'not-a-signature' } });
    if (api.sign === 'garbage') return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const t = JSON.parse(JSON.parse(init.body).data);
    const { EIP712Domain, ...types } = t.types;
    if (api.sign === 'otherkey') return j({ data: { signature: await OTHER_KEY.signTypedData({ domain: t.domain, types, primaryType: t.primaryType, message: t.message }) } });
    return j({ data: { signature: await MPC.signTypedData({ domain: t.domain, types, primaryType: t.primaryType, message: t.message }) } });
  }
  return j({}, 404);
};
const cenv = { LEEWAY_CIRCLE: 'preview', LEEWAY_SIGNER: 'circle', LEEWAY_CIRCLE_API_KEY: API_KEY, LEEWAY_CIRCLE_ENTITY_SECRET: crypto.randomBytes(32).toString('hex'), LEEWAY_CIRCLE_WALLET_ID: WALLET_ID };
const circleCtx = () => ({ signer: createSigner(signerConfig(cenv), { fetch: circleFetch }) });
{
  check('config: the circle signer without LEEWAY_CIRCLE=preview is a configuration error (the server refuses to start)', signerConfig({ ...cenv, LEEWAY_CIRCLE: 'off' }).errors.some((e) => /LEEWAY_CIRCLE=preview/.test(e)));
  check('config: a missing API key, entity secret or wallet id is a configuration error', ['LEEWAY_CIRCLE_API_KEY', 'LEEWAY_CIRCLE_ENTITY_SECRET', 'LEEWAY_CIRCLE_WALLET_ID'].every((k) => signerConfig({ ...cenv, [k]: '' }).errors.some((e) => e.startsWith(k))));
  const cases = [
    ['Circle answers HTTP 503 to sign/typedData', '503', 'maybe'],
    ['Circle answers HTTP 302 to sign/typedData (not followed)', '302', 'maybe'],
    ['sign/typedData gets no answer (timeout)', 'timeout', 'maybe'],
    ['Circle refuses sign/typedData (HTTP 400)', '400', 'not_sent'],
    ['Circle rate-limits sign/typedData (HTTP 429)', '429', 'not_sent'],
    ['Circle answers HTTP 200 without a signature', 'nosig', 'maybe'],
    ['Circle answers HTTP 200 with a signature that is not hex', 'nonhex', 'maybe'],
    ['Circle answers HTTP 200 with a signature by another key', 'otherkey', 'maybe'],
    ['Circle answers HTTP 200 with a body that is not JSON', 'garbage', 'maybe'],
  ];
  for (const [label, mode, expect] of cases) {
    api.sign = mode;
    const host = `sig-${mode}.example`;
    const sent = seen.length, posts = api.posts, led = ledger().length;
    const r = await pay(host, at(v2([gwOpt(1000, { network: 'eip155:5042002', asset: ARC_USDC })])), { ctx: circleCtx() });
    const L = ledger().slice(led);
    const spend = L.find((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0);
    const released = L.find((e) => e.kind === 'reservation_released');
    if (expect === 'maybe') check(`${label}: outcome unknown, the Gateway payment is recorded as spent and nothing goes to the merchant`, r.status === 'failed' && r.broadcast === 'unknown' && /^x402 gateway .*signing outcome unknown/.test(spend?.memo ?? '') && spend.valueUsd === 0.001 && !released && seen.length === sent && api.posts === posts + 1 && /\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(r.note ?? ''), `${why(r)} ${spend?.memo} ${r.note}`);
    else check(`${label}: nothing was signed, the reservation is released, nothing recorded as spent`, r.status === 'failed' && r.broadcast !== 'unknown' && !spend && released?.reason === 'failed' && seen.length === sent, `${why(r)} ${JSON.stringify(L.map((e) => e.kind ?? e.memo))}`);
  }
  // hands-on re-review 1.7.0, R170-4: a 3xx is not called a refusal
  {
    api.sign = '302';
    const r = await pay('sig-302-text.example', at(v2([gwOpt(1000, { network: 'eip155:5042002', asset: ARC_USDC })])), { ctx: circleCtx() });
    const text = JSON.stringify(r);
    check('Circle HTTP 302: the reason says Circle answered HTTP 302, redirects are not followed and the outcome is unknown (not "refused")', /Circle answered HTTP 302 \(redirects are not followed\); outcome unknown: Circle may have signed/.test(text) && !/refused the request \(HTTP 302\)/.test(text), why(r));
  }
  api.sign = 'ok';
  for (const [label, patch, re] of [['an SCA wallet', { wallet: { ...api.wallet, accountType: 'SCA' } }, /EOA wallets only/], ['a FROZEN wallet', { wallet: { ...api.wallet, state: 'FROZEN' } }, /FROZEN/], ['a wallet on BASE-SEPOLIA asked for Arc testnet', { wallet: { ...api.wallet, blockchain: 'BASE-SEPOLIA' } }, /BASE-SEPOLIA/], ['the wallet read refused (HTTP 401)', { walletStatus: 401 }, /could not read the Circle wallet/], ['the entity key read refused (HTTP 403)', { keyStatus: 403 }, /entity public key/]]) {
    const saved = { wallet: api.wallet, walletStatus: api.walletStatus, keyStatus: api.keyStatus };
    Object.assign(api, patch);
    const posts = api.posts, sent = seen.length, led = ledger().length;
    let r;
    try { r = await pay(`fc-${n}.example`, at(v2([gwOpt(1000, { network: 'eip155:5042002', asset: ARC_USDC })])), { ctx: circleCtx() }); } catch (e) { r = { status: 'threw', reason: e.message }; }
    const spend = ledger().slice(led).find((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0);
    check(`${label}: refused before any signing request, nothing spent`, r.status !== 'paid' && re.test(r.reason ?? '') && api.posts === posts && seen.length === sent && !spend, why(r));
    Object.assign(api, saved);
  }
  const ok = await pay('fc-ok.example', at(v2([gwOpt(1000, { network: 'eip155:5042002', asset: ARC_USDC })])), { ctx: circleCtx() });
  check('the same circle signer with a healthy API pays the Gateway option on Arc testnet', ok.status === 'paid' && ok.rail === 'circle-gateway' && seen.at(-1).payload.payload.authorization.from === MPC.address, why(ok));
}

/* ---------------- budget sessions count Gateway payments; the ledger stays verifiable ---------------- */
{
  const s = createSession({ merchants: ['sess170.example'], budgetUsd: 0.009, perPaymentUsd: 0.003, hours: 1 });
  const rs = [];
  for (let i = 0; i < 4; i++) rs.push(await pay('sess170.example', at(v2([gwOpt(3000)]))));
  const left = listSessions().find((x) => x.id === s.id)?.remainingUsd;
  check('a $0.009 budget session covers three $0.003 Gateway payments and is spent to exactly $0; the fourth is not covered', rs.slice(0, 3).every((r) => r.status === 'paid' && r.session === s.id) && left === 0 && rs[3].status !== 'paid', `${rs.map(why).join(' | ')} left ${left}`);
}

/* ---------------- the micro daily cap (1.5.3) counts Gateway payments, to the micro-dollar ---------------- */
{
  // the cap set to what the micro-allowance already paid today plus $0.000004: four $0.000001 Gateway payments fill it
  // exactly (compared in micro-dollars, fitsBudget), the fifth is a micro-payment over the cap and asks the owner
  const before = agentBudget().microSpentTodayUsd;
  const cap = Math.round((before + 0.000004) * 1e6) / 1e6;
  policy.microDailyUsd = cap;
  const rs = [];
  for (let i = 0; i < 5; i++) rs.push(await pay('microcap.example', at(v2([gwOpt(1)]))));
  const after = agentBudget().microSpentTodayUsd;
  policy.microDailyUsd = null;
  check('micro daily cap: four $0.000001 Gateway payments the policy let through fill it exactly, the fifth asks the owner', rs.slice(0, 4).every((r) => r.status === 'paid' && r.rail === 'circle-gateway') && rs[4].status === 'pending_approval' && /micro daily cap/.test(JSON.stringify(rs[4])), rs.map(why).join(' | '));
  check('…the Gateway payments count toward the micro spend of the day ($0.000004 more), and the reason reads the sub-cent amount', Math.round((after - before) * 1e6) === 4 && JSON.stringify(rs[4]).includes(`micro-payments today: $${((r) => (Math.abs(r * 100 - Math.round(r * 100)) < 1e-6 ? r.toFixed(2) : String(r)))(Number(after.toFixed(6)))} of the $${cap} micro daily cap`), `${before} -> ${after} ${JSON.stringify(rs[4]).slice(0, 300)}`);
}

/* ---------------- the daily limit, met exactly by Gateway payments ---------------- */
{
  // fill what is left of the $0.05 daily limit with $0.002 nanopayments (inside the micro-allowance), then one micro-dollar more
  const left = Math.round((0.05 - report().spentUsd) * 1e6);
  const fill = [];
  let rest = left;
  while (rest > 0) { const a = Math.min(2000, rest); fill.push(await pay('daily.example', at(v2([gwOpt(a)])))); rest -= a; }
  const over = await pay('daily.example', at(v2([gwOpt(1)])));
  check(`daily limit $0.05 met exactly by Gateway payments (${fill.length} more), then $0.000001 more asks the owner`, fill.every((r) => r.status === 'paid') && report().spentUsd === 0.05 && over.status === 'pending_approval' && /remaining daily budget \(\$0\.00 of \$0\.05\)/.test(JSON.stringify(over)), `${report().spentUsd} ${why(over)} ${fill.filter((r) => r.status !== 'paid').map(why).join(' | ')}`);
}

/* ---------------- a positive amount below $1e-12 never counts as $0 against a spent budget ---------------- */
{
  // the daily limit is spent ($0.05 of $0.05), exact.example's budget too ($0.000003 of $0.000003); the micro daily cap is
  // set to what the micro-allowance paid today. Dust amounts rounded to 0 micro-dollars passed each of them with no human
  const { fitsBudget } = await import('../src/policy.js');
  policy.microDailyUsd = agentBudget().microSpentTodayUsd;
  for (const v of [1e-15, 1e-13, 9e-13]) {
    const d = evaluate({ valueUsd: v, merchant: 'exact.example' });
    const rs = d.reasons.join('; ');
    check(`$${v} against a spent daily limit and counterparty budget asks the owner, naming both`, d.decision === 'needs_approval' && /remaining daily budget \(\$0\.00 of \$0\.05\)/.test(rs) && /above daily budget for exact\.example/.test(rs), why(d));
    // the micro daily cap alone (daily limit with room, a merchant without a budget): named when nothing else asks
    const daily = policy.dailyLimitUsd; policy.dailyLimitUsd = 1;
    const m = evaluate({ valueUsd: v, merchant: 'dust.example' });
    policy.dailyLimitUsd = daily;
    check(`$${v} against a spent micro daily cap asks the owner, naming it`, m.decision === 'needs_approval' && /micro daily cap/.test(m.reasons.join('; ')), why(m));
    check(`fitsBudget: $${v} does not fit a spent budget, fits one with room left, and a positive spent total is never $0`, !fitsBudget(0.05, v, 0.05) && !fitsBudget(0.000003, v, 0.000003) && fitsBudget(0.000002, v, 0.000003) && !fitsBudget(v, 0.000001, 0.000001));
  }
  policy.microDailyUsd = null;
  check('fitsBudget: $0 still fits a spent budget, and a limit is never rounded up', fitsBudget(0.05, 0, 0.05) && !fitsBudget(0, 1e-13, 1e-13));
}

/* ---------------- approvals bind the Gateway rail ---------------- */
{
  const c = at(v2([gwOpt(1000)]));
  const p = await pay('appr.example', c);
  check('over the daily limit: a Gateway payment waits for the owner', p.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(p.approval_id ?? ''), why(p));
  decide(p.approval_id, 'approve');
  // the merchant swaps the Gateway option for a plain exact one at the same price: the approval does not carry over
  offers.set(c, v2([exactOpt(1000)]));
  const swapped = await pay('appr.example', c, { approvalId: p.approval_id });
  check('the approval for the Gateway rail does not cover a plain exact option at the same price and pay-to', swapped.status === 'blocked' && !seen.some((s) => s.host === 'appr.example'), why(swapped));
  const c2 = at(v2([gwOpt(1000)]));
  const p2 = await pay('appr.example', c2);
  decide(p2.approval_id, 'approve');
  const ok = await pay('appr.example', c2, { approvalId: p2.approval_id });
  check('with the owner\'s approval for exactly this Gateway payment: paid, approved_by the approval', ok.status === 'paid' && ok.rail === 'circle-gateway' && ok.approved_by === p2.approval_id, why(ok));
  const again = await pay('appr.example', c2, { approvalId: p2.approval_id });
  check('…and the approval is single use', again.status === 'blocked', why(again));
}

{
  const { verifyLedgerFull } = await import('../src/policy.js');
  const v = verifyLedgerFull();
  check('the ledger with reservations, Gateway spends, approvals and outcome-unknown entries verifies', v.ok === true, JSON.stringify(v).slice(0, 200));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
