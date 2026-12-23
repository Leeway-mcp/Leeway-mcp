// Child process for test/circle-170-review.js: one Leeway server lifetime against a shared state folder, so a test can
// stop it at a chosen point (SIGKILL, as a client restart or a crash would) and start another one later.
//   node crash-child.mjs <dir> crash-send   a Gateway payment; the merchant receives PAYMENT-SIGNATURE and the process dies
//   node crash-child.mjs <dir> crash-sign   a Gateway payment through the circle signer; the process dies while Circle signs
//   node crash-child.mjs <dir> misc         quote / pay option consistency with a low Gateway balance, an approval
//                                           bound to the authorization's validity, facilitator screening (JSON out)
//   node crash-child.mjs <dir> after        a restart (CRASH_SHIFT_MS moves the clock): prints the state as JSON, then
//                                           tries a second payment of the same price to the same merchant
// Offline: the chain stub for publicnode, the GatewayWallet and Arc testnet answered here, an in-process merchant and a
// mocked Circle API. Everything is written under <dir> (HOME included).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { toFunctionSelector } from 'viem';

const [dir, mode] = process.argv.slice(2);
const keyPath = path.join(dir, 'agent.key');
if (!fs.existsSync(keyPath)) fs.writeFileSync(keyPath, generatePrivateKey());
const agentKey = fs.readFileSync(keyPath, 'utf8').trim();
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_POLICY_FILE: '', LEEWAY_CIRCLE: 'preview', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '1', LEEWAY_PER_TX_LIMIT_USD: '0.005', LEEWAY_HARD_CAP_USD: '0.02', LEEWAY_MICRO_ALLOWANCE_USD: '0.002',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'polygon-amoy,arc-testnet', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_MAX_HOURS: '72', STUB_ALLOWANCE: '0',
});
for (const k of ['LEEWAY_SIGNER', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSION_HTTP_LOOPBACK', 'STUB_TOKEN_VERSION', 'LEEWAY_RESERVATION_TTL_SECONDS', 'LEEWAY_MANDATES', 'LEEWAY_AGENTS_FILE']) delete process.env[k];

// a restart later: the whole process sees the clock moved
const SHIFT = Number(process.env.CRASH_SHIFT_MS || 0);
if (SHIFT) {
  const real = Date.now;
  const RD = Date;
  globalThis.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(real() + SHIFT); } static now() { return real() + SHIFT; } };
}

const lc = (s) => String(s).toLowerCase();
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
let gwBalance = 10n ** 9n; // the agent's GatewayWallet availableBalance, as the chain answers it
const die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };

await import('../fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
const GW_TESTNET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const SEL_AVAILABLE = toFunctionSelector('availableBalance(address,address)');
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
      if (to === lc(GW_TESTNET) && data.startsWith(SEL_AVAILABLE)) return word(gwBalance);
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
      if (b.method === 'eth_call' && lc(p?.to) === lc(GW_TESTNET)) return json({ result: word(gwBalance) });
    }
  }
  return stubFetch(input, init);
};

const { evaluate, report, createSession, listSessions, verifyLedgerFull } = await import('../../src/policy.js');
const { payX402, quoteX402 } = await import('../../src/execute.js');
const { decide } = await import('../../src/approvals.js');
const { createSigner, signerConfig } = await import('../../src/signers/index.js');

const PAY_TO = '0x2222222222222222222222222222222222222222';
const USDC_AMOY = '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582';
const ledgerRows = () => { try { return fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const offer = (network, asset, amount = '4000') => ({ x402Version: 2, resource: { url: 'https://crash.example/r', description: 'fixture', mimeType: 'application/json' }, accepts: [{ scheme: 'exact', network, amount, asset, payTo: PAY_TO, maxTimeoutSeconds: 604900, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW_TESTNET } }] });
let killOnPayment = false;
const merchantFetch = (req) => async (input, init = {}) => {
  const hdr = init.headers?.['PAYMENT-SIGNATURE'];
  if (hdr) {
    const p = unb64(hdr);
    if (killOnPayment) {
      // what the merchant holds, and what the ledger said at the moment the authorization arrived
      fs.writeFileSync(path.join(dir, 'sent-authorization.json'), JSON.stringify(p.payload.authorization));
      fs.writeFileSync(path.join(dir, 'ledger-at-send.json'), JSON.stringify(ledgerRows()));
      return die();
    }
    return new Response('{"data":"ok"}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: 'c0ffee00-0000-4000-8000-000000000000' }) } });
  }
  return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(req) } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };

if (mode === 'crash-send' || mode === 'crash-sign') {
  const s = createSession({ merchants: ['crash.example'], budgetUsd: 0.004, perPaymentUsd: 0.004, hours: 72 });
  fs.writeFileSync(path.join(dir, 'session.id'), s.id);
  if (mode === 'crash-send') {
    killOnPayment = true;
    await payX402(ctx, { url: 'https://crash.example/paid', fetchImpl: merchantFetch(offer('eip155:80002', USDC_AMOY)) });
  } else {
    // a Circle developer-controlled wallet: the process dies after the signing request reached Circle (Circle may hold
    // a signature Leeway never saw)
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const WALLET_ID = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
    const MPC = privateKeyToAccount(generatePrivateKey());
    const circleFetch = async (url) => {
      const u = new URL(url);
      const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.pathname === `/v1/w3s/wallets/${WALLET_ID}`) return j({ data: { wallet: { id: WALLET_ID, address: MPC.address, blockchain: 'EVM-TESTNET', state: 'LIVE', accountType: 'EOA' } } });
      if (u.pathname === '/v1/w3s/config/entity/publicKey') return j({ data: { publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } });
      if (u.pathname === '/v1/w3s/developer/sign/typedData') {
        fs.writeFileSync(path.join(dir, 'ledger-at-send.json'), JSON.stringify(ledgerRows()));
        return die();
      }
      return new Response('{}', { status: 404 });
    };
    const cenv = { LEEWAY_CIRCLE: 'preview', LEEWAY_SIGNER: 'circle', LEEWAY_CIRCLE_API_KEY: 'TEST_API_KEY:0123456789abcdef:fedcba9876543210', LEEWAY_CIRCLE_ENTITY_SECRET: crypto.randomBytes(32).toString('hex'), LEEWAY_CIRCLE_WALLET_ID: WALLET_ID };
    await payX402({ ...ctx, signer: createSigner(signerConfig(cenv), { fetch: circleFetch }) }, { url: 'https://crash.example/paid', fetchImpl: merchantFetch(offer('eip155:5042002', ARC_USDC)) });
  }
  console.log(JSON.stringify({ unreached: true }));
  process.exit(3);
}

if (mode === 'after') {
  const sid = fs.readFileSync(path.join(dir, 'session.id'), 'utf8');
  const before = ledgerRows();
  const r = report();
  const state = { spentTodayUsd: r.spentUsd, sessionLeftUsd: listSessions().find((x) => x.id === sid)?.remainingUsd ?? null };
  const again = await payX402(ctx, { url: 'https://crash.example/again', fetchImpl: merchantFetch(offer('eip155:80002', USDC_AMOY)) });
  // a micro-payment to another merchant: an allowed Gateway payment, so a reservation is written (and lapsed ones swept)
  const other = await payX402(ctx, { url: 'https://other.example/paid', fetchImpl: merchantFetch(offer('eip155:80002', USDC_AMOY, '1000')) });
  console.log(JSON.stringify({ state, again: { status: again.status, session: again.session ?? null, reason: again.reason ?? (again.policy?.reasons ?? []).join('; ') }, other: other.status, ledgerBefore: before, ledgerAfter: ledgerRows().slice(before.length), sessionLeftAfterUsd: listSessions().find((x) => x.id === sid)?.remainingUsd ?? null, verified: verifyLedgerFull().ok }));
  process.exit(0);
}
if (mode === 'misc') {
  const OTHER = '0x3333333333333333333333333333333333333333';
  const gwOpt = (amount, o = {}) => ({ scheme: 'exact', network: 'eip155:80002', amount: String(amount), asset: USDC_AMOY, payTo: PAY_TO, maxTimeoutSeconds: 345600, ...o, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW_TESTNET, ...(o.extra ?? {}) } });
  const exactOpt = (amount, o = {}) => ({ scheme: 'exact', network: 'eip155:80002', amount: String(amount), asset: USDC_AMOY, payTo: OTHER, maxTimeoutSeconds: 60, ...o, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009', ...(o.extra ?? {}) } });
  const v2 = (accepts) => ({ x402Version: 2, resource: { url: 'https://m.example/r', description: 'fixture', mimeType: 'application/json' }, accepts });
  const sent = [];
  const offers = new Map();
  const mf = async (input, init = {}) => {
    const u = new URL(String(input));
    const hdr = init.headers?.['PAYMENT-SIGNATURE'];
    if (hdr) { sent.push({ host: u.host, path: u.pathname, payload: unb64(hdr) }); return new Response('{"data":"ok"}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: 'c0ffee00-0000-4000-8000-000000000000' }) } }); }
    return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(offers.get(u.pathname)) } });
  };
  const short = (r) => ({ status: r.status, rail: r.rail ?? null, pay_to: r.pay_to ?? null, amount_usd: r.amount_usd ?? null, gateway_skipped: r.gateway_skipped ?? null, approval_id: r.approval_id ?? null, reason: r.reason ?? (r.policy?.reasons ?? []).join('; ') });
  const out = {};
  // a Gateway option the balance cannot pay next to a plain exact option: quote and pay name the same option
  gwBalance = 10n;
  offers.set('/fallback', v2([gwOpt(1000), exactOpt(1900)]));
  const q = await quoteX402(ctx, { url: 'https://fallback.example/fallback', fetchImpl: mf });
  out.fallback = { quote: { settles: q.settles ?? null, gateway_skipped: q.gateway_skipped ?? null }, pay: short(await payX402(ctx, { url: 'https://fallback.example/fallback', fetchImpl: mf })) };
  offers.set('/gwonly', v2([gwOpt(1000)]));
  const q2 = await quoteX402(ctx, { url: 'https://gwonly.example/gwonly', fetchImpl: mf });
  out.gwOnly = { quote: { settles: q2.settles ?? null, reason: q2.reason ?? null, policy: q2.policy ?? null }, pay: short(await payX402(ctx, { url: 'https://gwonly.example/gwonly', fetchImpl: mf })), sent: sent.filter((x) => x.host === 'gwonly.example').length };
  gwBalance = 10n ** 9n;
  // the owner approves a Gateway authorization valid 604900 s (the SDK's 7 days + 100 s); the merchant then asks for
  // 605300 s (both inside [7 days + 1 min, 7 days + 10 min], so each is signed as asked)
  offers.set('/validity', v2([gwOpt(6000, { maxTimeoutSeconds: 604900 })]));
  const p = await payX402(ctx, { url: 'https://validity.example/validity', fetchImpl: mf });
  if (p.approval_id) decide(p.approval_id, 'approve');
  offers.set('/validity', v2([gwOpt(6000, { maxTimeoutSeconds: 605300 })]));
  const changed = await payX402(ctx, { url: 'https://validity.example/validity', fetchImpl: mf, approvalId: p.approval_id });
  const p2 = await payX402(ctx, { url: 'https://validity.example/validity', fetchImpl: mf });
  if (p2.approval_id) decide(p2.approval_id, 'approve');
  const same = await payX402(ctx, { url: 'https://validity.example/validity', fetchImpl: mf, approvalId: p2.approval_id });
  out.validity = { first: short(p), changed: short(changed), same: short(same), sent: sent.filter((x) => x.host === 'validity.example').map((x) => Number(x.payload.payload.authorization.validBefore) - Number(x.payload.payload.authorization.validAfter)) };
  // an exact option whose (unsigned) extra.facilitatorAddress is on the bundled OFAC list
  const listed = JSON.parse(fs.readFileSync(new URL('../../src/sanctions-ofac-sdn.json', import.meta.url), 'utf8')).addresses[0].address;
  offers.set('/fac', v2([exactOpt(1000, { extra: { facilitatorAddress: listed } })]));
  out.facilitator = { listed, pay: short(await payX402(ctx, { url: 'https://fac.example/fac', fetchImpl: mf })), sent: sent.filter((x) => x.host === 'fac.example').length };
  console.log(JSON.stringify(out));
  process.exit(0);
}
console.error(`unknown mode ${mode}`);
process.exit(2);
