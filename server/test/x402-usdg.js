// x402 in USDG (Global Dollar) on Robinhood Chain, eip155:4663. Offline: the 402s are the ones a merchant on Robinhood
// Chain and a paid-data API sent on 2026-12-20 (test/fixtures/x402-usdg, captured with an unpaid GET, identifying
// details replaced with neutral stand-ins), replayed by an in-process
// mock merchant that checks every signature it receives; Robinhood Chain's RPC is answered here with what the USDG
// contract returned to read-only calls (name, decimals, DOMAIN_SEPARATOR; no version()), and test/fixtures/chain-stub.mjs
// answers the other chains and blocks every other request. Nothing leaves this machine, nothing is broadcast, and the
// only key is generated here. The rules under test: USDG is paid exactly like USDC (limits, sessions, grants, the
// micro-allowance, approvals, the ledger, the denylist and sanctions on pay_to, the policy file), signed under the
// "Global Dollar" / "1" / 4663 domain; of several options, the first the merchant lists on a chain this server signs
// on is paid; mainnet stays behind LEEWAY_EXECUTION_CHAINS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData, getAddress, domainSeparator, encodeAbiParameters } from 'viem';

// isolation: every path this process can write is in its own scratch folder, whatever the caller's environment says
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402usdg-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
for (const k of ['STUB_TOKEN_VERSION', 'STUB_AUTH_USED', 'STUB_AUTH_REVERT']) delete process.env[k];
const scratch = (n) => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
Object.assign(process.env, { HOME: scratch('home'), USERPROFILE: scratch('home'), APPDATA: scratch('appdata'), LOCALAPPDATA: scratch('localappdata'), TEMP: scratch('tmp'), TMP: scratch('tmp'), TMPDIR: scratch('tmp') });
const agentKey = generatePrivateKey();
const agent = privateKeyToAccount(agentKey);
const AGENT = agent.address;
const DENIED = '0x4444444444444444444444444444444444444444';
const SANCTIONED = JSON.parse(fs.readFileSync(new URL('../src/sanctions-ofac-sdn.json', import.meta.url), 'utf8')).addresses.map((a) => (typeof a === 'string' ? a : a.address))[0];
const policyFile = path.join(dir, 'leeway.policy.json');
// policy-file rules: on the asset symbol (USDG payments to usdg-rule.example need the owner, USDC ones do not; USDC
// payments to usdc-rule.example need the owner, USDG ones do not) and on the action alone (every x402 payment to
// x402-rule.example needs the owner, whatever it settles in)
fs.writeFileSync(policyFile, JSON.stringify({ version: 2, description: 'x402-usdg test', rules: [
  { name: 'usdg-needs-owner', when: { action: 'x402', asset: ['usdg'], merchant: ['usdg-rule.example'] }, effect: 'needs_approval' },
  { name: 'usdc-needs-owner', when: { action: 'x402', asset: ['usdc'], merchant: ['usdc-rule.example'] }, effect: 'needs_approval' },
  { name: 'x402-needs-owner', when: { action: 'x402', merchant: ['x402-rule.example'] }, effect: 'needs_approval' },
] }));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '', LEEWAY_POLICY_FILE: policyFile,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.009',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: DENIED, LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base,robinhood', LEEWAY_ACCOUNT: 'eoa',
});

await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: publicnode RPCs answered locally, everything else blocked
// Robinhood Chain's public RPC, answered as the USDG contract answered on 2026-12-21: name() "Global Dollar", decimals() 6,
// DOMAIN_SEPARATOR() of {"Global Dollar", "1", 4663, USDG}; version(), eip712Domain() and any unknown function revert
// with 0x800ab12c. `usdgChain` changes what the contract reports, for the refusal checks.
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const ONCHAIN_SEPARATOR = '0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036'; // DOMAIN_SEPARATOR() read 2026-12-21
const usdgChain = { name: 'Global Dollar', decimals: 6, sepVersion: '1', emptySeparator: false };
const downHosts = new Set(); // RPC hosts answered as unreachable (fetch fails), for the read-failure checks
const rhCalls = [];
const stubFetch = globalThis.fetch;
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
function rhRpc({ method, params = [] }) {
  rhCalls.push(method);
  if (method === 'eth_chainId') return '0x1237';
  if (method === 'eth_blockNumber') return '0x1000';
  if (method === 'eth_getCode') return String(params[0]).toLowerCase() === USDG.toLowerCase() ? '0x6080604052' : '0x';
  if (method === 'eth_call') {
    const to = String(params[0]?.to ?? '').toLowerCase(), sel = String(params[0]?.data ?? params[0]?.input ?? '').slice(0, 10);
    if (to === USDG.toLowerCase()) {
      if (sel === '0x06fdde03') return encodeAbiParameters([{ type: 'string' }], [usdgChain.name]);
      if (sel === '0x95d89b41') return encodeAbiParameters([{ type: 'string' }], ['USDG']);
      if (sel === '0x313ce567') return word(usdgChain.decimals);
      if (sel === '0x3644e515' && usdgChain.emptySeparator) return '0x';
      if (sel === '0x3644e515') return domainSeparator({ domain: { name: 'Global Dollar', version: usdgChain.sepVersion, chainId: 4663, verifyingContract: USDG } });
    }
    throw { code: 3, message: 'execution reverted', data: '0x800ab12c' };
  }
  throw { code: -32601, message: `robinhood stub: ${method} not answered (nothing is sent from this test)` };
}
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  if (downHosts.has(url.host)) throw new TypeError('fetch failed (test: RPC down)');
  if (url.host !== 'rpc.mainnet.chain.robinhood.com') return stubFetch(input, init);
  const body = JSON.parse(init.body);
  const one = (b) => { try { return { jsonrpc: '2.0', id: b.id, result: rhRpc(b) }; } catch (e) { return { jsonrpc: '2.0', id: b.id, error: { code: e.code ?? -32000, message: e.message ?? String(e), ...(e.data && { data: e.data }) } }; } };
  return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), { status: 200, headers: { 'content-type': 'application/json' } });
};

const { evaluate, report, verifyLedger, createSession, listSessions, createGrant, listGrants } = await import('../src/policy.js');
const { payX402, quoteX402, x402Chain, readPaymentRequired } = await import('../src/execute.js');
const { X402_USDC, CHAINS, pinSymbol } = await import('../src/data.js');
const { x402AssetsText, X402_NETWORKS } = await import('../src/x402-networks.js');
const { execution } = await import('../src/wallet.js');
const { decide, getApprovalRecord } = await import('../src/approvals.js');
const { mppChain } = await import('../src/mpp.js');
const { canonScope } = await import('../src/intents.js');
const { paymentOf } = await import('../src/mandates.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;
const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
const setChains = (...cs) => { execution.chains.length = 0; execution.chains.push(...cs); };

/* ---------- fixtures and the mock merchant ---------- */
const fx = (n) => JSON.parse(fs.readFileSync(fileURLToPath(new URL(`./fixtures/x402-usdg/${n}.json`, import.meta.url)), 'utf8'));
const MERCHANT = fx('merchant-402'), DATA_API = fx('data-api-402');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
// the domains written out here, not taken from data.js: what the merchant (and the token contract) verify against
const DOMAINS = {
  'eip155:4663': { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: getAddress(USDG) },
  'eip155:8453': { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913') },
};
const seen = [];
// /<fixture>?amount=<atomic, every option>&pay_to=<address>&only=<network>&scheme4663=<scheme>&ver4663=<extra.version>
function offer(name, q) {
  const f = { merchant: MERCHANT, 'data-api': DATA_API }[name];
  if (!f) return null;
  const req = structuredClone(f.payment_required);
  req.accepts = req.accepts.map((o) => {
    const x = { ...o, extra: o.extra && { ...o.extra } };
    if (q.get('pay_to')) x.payTo = q.get('pay_to');
    if (q.get('amount')) x.amount = q.get('amount');
    if (x.network === 'eip155:4663') {
      if (q.get('scheme4663')) x.scheme = q.get('scheme4663');
      if (q.get('ver4663')) x.extra.version = q.get('ver4663');
      if (q.get('scheme4663') === 'upto') x.extra.facilitatorAddress = '0x3333333333333333333333333333333333333333';
    }
    return x;
  }).filter((o) => !q.get('only') || o.network === q.get('only'));
  if (q.has('x402v')) req.x402Version = JSON.parse(q.get('x402v')); // review P4-4: the version as the merchant spells it
  return req;
}
async function verifyPayment(c, hdr) {
  const p = unb64(hdr);
  const auth = p.payload.authorization;
  const net = p.accepted?.network ?? p.network; // v2: the accepted option; v1: X-PAYMENT names the network itself
  const domain = DOMAINS[net];
  const message = { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) };
  const out = { case: c, payload: p, network: net, version: p.x402Version, ok: false };
  out.ok = await verifyTypedData({ address: AGENT, domain, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature: p.payload.signature });
  // the same authorization under a neighbouring domain must not verify (version "2", or Base's chain id)
  out.otherVersion = await verifyTypedData({ address: AGENT, domain: { ...domain, version: domain.version === '1' ? '2' : '1' }, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature: p.payload.signature });
  out.otherChain = await verifyTypedData({ address: AGENT, domain: { ...domain, chainId: domain.chainId === 4663 ? 8453 : 4663 }, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature: p.payload.signature });
  // viem signing the same message under the written-out domain gives the same signature (RFC 6979: deterministic)
  out.sameAsViem = (await agent.signTypedData({ domain, types: TYPES, primaryType: 'TransferWithAuthorization', message })) === p.payload.signature;
  seen.push(out);
  return { success: out.ok, transaction: '0x' + 'cd'.repeat(32), network: net, payer: AGENT };
}
const merchantFetch = async (input, init = {}) => {
  const u = new URL(String(input));
  const c = u.pathname.slice(1);
  const hdr = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['X-PAYMENT'];
  if (hdr) {
    const receipt = await verifyPayment(c, hdr);
    seen[seen.length - 1].header = init.headers?.['PAYMENT-SIGNATURE'] ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT';
    return new Response('{"data":"paid content"}', { status: receipt.success ? 200 : 402, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(receipt), 'X-PAYMENT-RESPONSE': b64(receipt) } });
  }
  // an x402 v1 body naming Robinhood Chain in CAIP-2 form (v1 has no legacy name for it): the merchant's v1 option, moved to USDG
  if (c === 'v1-robinhood') {
    const o = { ...MERCHANT.body.accepts[0], network: 'eip155:4663', maxAmountRequired: '5000', asset: getAddress(USDG), extra: { name: 'Global Dollar', version: '1' } };
    return new Response(JSON.stringify({ ...MERCHANT.body, accepts: [o] }), { status: 402, headers: { 'content-type': 'application/json' } });
  }
  // the merchant's captured 402 as sent: the v2 header (Base USDC, USDG) and the v1 body (Base USDC only)
  if (c === 'merchant-both') return new Response(JSON.stringify(MERCHANT.body), { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': b64(offer('merchant', u.searchParams)) } });
  const req = offer(c, u.searchParams);
  if (!req) return new Response('', { status: 404 });
  return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(req) } });
};
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (host, c, q = '', extra = {}) => payX402(ctx, { url: `https://${host}/${c}${q ? `?${q}` : ''}`, fetchImpl: merchantFetch, ...extra });
const quote = (host, c, q = '') => quoteX402(ctx, { url: `https://${host}/${c}${q ? `?${q}` : ''}`, fetchImpl: merchantFetch });
const last = () => seen[seen.length - 1];
const lastEntry = () => JSON.parse(fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').pop());
const spentBy = (who) => report().counterparties[who]?.spentUsd ?? 0;

/* ================= the pin and the captured 402s ================= */
const pin = X402_USDC.robinhood;
check('USDG is pinned on robinhood: 0x5fc5…d168, "Global Dollar" version "1", 6 decimals, symbol USDG, exact only', pin?.address === USDG.toLowerCase() && pin.name === 'Global Dollar' && pin.version === '1' && pin.decimals === 6 && pinSymbol(pin) === 'USDG' && JSON.stringify(pin.schemes) === '["exact"]', JSON.stringify(pin));
check('every other pinned asset is still Circle USDC, version "2", 6 decimals', Object.entries(X402_USDC).filter(([c]) => c !== 'robinhood').every(([, p]) => pinSymbol(p) === 'USDC' && p.version === '2' && p.decimals === 6));
check('eip155:4663 maps to robinhood (chain id 4663, a mainnet); no x402 v1 name does', x402Chain('eip155:4663') === 'robinhood' && CHAINS.robinhood.id === 4663 && !CHAINS.robinhood.testnet && x402Chain('robinhood') === null && !Object.hasOwn(X402_NETWORKS, 'robinhood'));
check('the pinned domain hashes to the DOMAIN_SEPARATOR() the contract returned on 2026-12-21', domainSeparator({ domain: { name: pin.name, version: pin.version, chainId: 4663, verifyingContract: getAddress(pin.address) } }) === ONCHAIN_SEPARATOR);
check('messages name USDG on robinhood next to Circle USDC', /Circle USDC on base, .*; USDG on robinhood/.test(x402AssetsText()), x402AssetsText());
for (const [label, f] of [['merchant', MERCHANT], ['data API', DATA_API]]) {
  const res = new Response(f.body ? JSON.stringify(f.body) : '{}', { status: 402, headers: { 'PAYMENT-REQUIRED': f.payment_required_b64 } });
  const req = await readPaymentRequired(res);
  const o = req?.accepts?.find((a) => a.network === 'eip155:4663');
  check(`${label}: the captured 402 (v2 header) offers USDG on eip155:4663 under the pinned domain`, req.x402Version === 2 && o?.scheme === 'exact' && o.asset.toLowerCase() === pin.address && o.extra?.name === pin.name && o.extra?.version === pin.version, JSON.stringify(o));
}
check('merchant: the v1 body offers Base USDC only (x402 v1 has no Robinhood Chain name)', MERCHANT.body.x402Version === 1 && MERCHANT.body.accepts.length === 1 && MERCHANT.body.accepts[0].network === 'base');

/* ================= selection: the merchant's order among the chains this server signs on ================= */
// the data API lists Base USDC, Robinhood USDG, Arbitrum USDC, Polygon USDC, Solana USDC (in that order)
setChains('robinhood');
let q = await quote('www.data-api.example', 'data-api');
check('quote, only robinhood enabled: the data API is settled in USDG on robinhood although Base is listed first', q.settles?.chain === 'robinhood' && q.settles.amount_usd === 0.01 && q.policy?.decision != null, JSON.stringify(q.settles));
check('quote: Base, Arbitrum and Polygon USDC are still priced (quote never signs); Solana is not payable', q.options.filter((o) => o.payable).map((o) => o.chain).join(',') === 'base,robinhood,arbitrum,polygon' && q.options[4].payable === false);
let r = await pay('www.data-api.example', 'data-api');
check('pay, only robinhood enabled: $0.01 in USDG on robinhood, needs approval above the $0.009 micro-allowance', r.status === 'pending_approval', why(r));
const approvalId = r.approval_id;
decide(approvalId, 'approve', 'test');
r = await pay('www.data-api.example', 'data-api', '', { approvalId });
check('approved: paid in USDG on robinhood (network eip155:4663 sent to the merchant)', r.status === 'paid' && r.network === 'robinhood' && r.amount_usd === 0.01 && r.approved_by !== 'policy' && last()?.network === 'eip155:4663', why(r));
const paid = last();
check('EIP-712: the signature verifies (viem verifyTypedData) under {"Global Dollar", "1", 4663, USDG}', paid.ok === true);
check('EIP-712: and is the signature viem itself makes for that domain and message', paid.sameAsViem === true);
check('EIP-712: it does not verify under version "2" or under chain id 8453', paid.otherVersion === false && paid.otherChain === false);
const auth = paid.payload.payload.authorization;
const now = Math.floor(Date.now() / 1000);
check('authorization: from the agent, to the data API\'s pay_to, exactly 10000 units, valid at most 300 s, random nonce', auth.from === AGENT && auth.to === '0xb2291782DF6E6eF830aC5fBF203e7f81180F89b9' && auth.value === '10000' && Number(auth.validBefore) <= now + 300 && /^0x[0-9a-f]{64}$/.test(auth.nonce), JSON.stringify(auth));
check('the accepted option sent back is the USDG one, unchanged', paid.payload.accepted.asset === DATA_API.payment_required.accepts[1].asset && paid.payload.x402Version === 2 && paid.payload.accepted.extra.name === 'Global Dollar');
let e = lastEntry();
check('ledger: the spend records tool x402, chain robinhood, asset USDG, the USDG token, 10000 base units and the pay_to', e.tool === 'x402' && e.chain === 'robinhood' && e.asset === 'USDG' && e.token === USDG.toLowerCase() && e.amountRaw === '10000' && e.payTo === '0xb2291782df6e6ef830ac5fbf203e7f81180f89b9' && e.valueUsd === 0.01, JSON.stringify({ tool: e.tool, chain: e.chain, asset: e.asset, token: e.token, amountRaw: e.amountRaw, payTo: e.payTo, valueUsd: e.valueUsd }));
check('USDG on Robinhood Chain was only read: name, decimals and DOMAIN_SEPARATOR calls, no transaction', rhCalls.every((m) => ['eth_call', 'eth_chainId', 'eth_blockNumber'].includes(m)) && rhCalls.includes('eth_call'), rhCalls.join(','));

setChains('base', 'robinhood');
q = await quote('www.data-api.example', 'data-api');
check('quote, base and robinhood enabled: the merchant\'s first option (Base USDC) is settled, USDG is not preferred', q.settles?.chain === 'base', JSON.stringify(q.settles));
setChains('robinhood', 'base');
q = await quote('www.data-api.example', 'data-api');
check('the order of LEEWAY_EXECUTION_CHAINS does not rank networks: still Base, the merchant\'s first', q.settles?.chain === 'base', JSON.stringify(q.settles));
setChains('arbitrum');
q = await quote('www.data-api.example', 'data-api');
check('only arbitrum enabled: Arbitrum USDC (third in the list) is the one settled', q.settles?.chain === 'arbitrum', JSON.stringify(q.settles));
setChains('base-sepolia');
q = await quote('www.data-api.example', 'data-api');
let threw = null;
try { await pay('www.data-api.example', 'data-api'); } catch (err) { threw = err.message; }
check('no offered chain enabled: the first payable option is named and signing stops at the execution check (as before)', q.settles?.chain === 'base' && /execution on base is not enabled/.test(threw ?? ''), threw);
setChains('base-sepolia');
threw = null;
try { await pay('www.data-api.example', 'data-api', 'only=eip155:4663'); } catch (err) { threw = err.message; }
check('mainnet stays behind the opt-in: USDG on robinhood is not signed without LEEWAY_EXECUTION_CHAINS=robinhood', /execution on robinhood is not enabled/.test(threw ?? ''), threw);

/* ================= the merchant: USDG for 8623 units ================= */
setChains('robinhood');
r = await pay('www.merchant.example', 'merchant', 'pay_to=0x3c7022c492bAD845106430dB43D1A3fBFB88f3eB');
check('merchant, only robinhood enabled: the USDG option (8623 units = $0.008623) is paid inside the $0.009 micro-allowance', r.status === 'paid' && r.network === 'robinhood' && r.amount_usd === 0.008623 && r.approved_by === 'policy' && last().ok === true, why(r));
check('ledger: 8623 base units, $0.008623 (one USDG counted as $1, like USDC)', lastEntry().amountRaw === '8623' && lastEntry().valueUsd === 0.008623 && spentBy('www.merchant.example') === 0.008623);

/* ================= limits, sessions, grants, approvals ================= */
r = await pay('limits.example', 'data-api', 'only=eip155:4663&amount=1500000');
check('per-transaction limit: $1.50 in USDG parks (above the $1 per-transaction limit)', r.status === 'pending_approval' && r.reasons.some((x) => /above per-transaction limit/.test(x)), why(r));
const parked = getApprovalRecord(r.approval_id);
check('the owner is asked to pay "$1.5 USDG" on robinhood, not USDC', /^Pay \$1\.5 USDG to limits\.example/.test(parked?.summary ?? '') && /x402 exact on robinhood/.test(JSON.stringify(parked?.details ?? '')) && parked?.details?.out?.[0]?.symbol === 'USDG', parked?.summary);
r = await pay('limits.example', 'data-api', 'only=eip155:4663&amount=600000000');
check('hard cap and daily limit apply in USD: $600 in USDG is denied', r.status === 'blocked' && /policy denied/.test(r.reason), why(r));

const s = createSession({ merchants: ['session.example'], budgetUsd: 0.05, perPaymentUsd: 0.02, hours: 1, maxPayments: 3 });
const sess = () => listSessions().find((x) => x.id === s.id);
r = await pay('session.example', 'data-api', 'only=eip155:4663');
check('session: a $0.01 USDG payment to the session\'s host is covered by the session', r.status === 'paid' && r.session === s.id && r.approved_by === `session:${s.id}` && r.network === 'robinhood', why(r));
r = await pay('other.session.example', 'data-api', 'only=eip155:4663');
check('session: the same payment to another host is not covered (exact host match)', r.status === 'pending_approval', why(r));
await pay('session.example', 'data-api', 'only=eip155:4663');
await pay('session.example', 'data-api', 'only=eip155:4663');
r = await pay('session.example', 'data-api', 'only=eip155:4663');
check('session: the fourth payment parks (max 3 payments), $0.03 charged', r.status === 'pending_approval' && sess().spentUsd === 0.03, `${why(r)} · spent ${sess().spentUsd}`);
r = await pay('session.example', 'data-api', 'only=eip155:4663&amount=30000');
check('session: a payment above its per-payment cap parks', r.status === 'pending_approval', why(r));

const g = createGrant({ counterparty: 'grant.example', maxUsdTotal: 0.05, maxUsdPerTx: 0.03, hours: 1 });
const grant = () => listGrants().find((x) => x.id === g.id);
r = await pay('grant.example', 'data-api', 'only=eip155:4663&amount=20000');
check('grant: a $0.02 USDG payment is covered by the grant ($0.03 left)', r.status === 'paid' && r.approved_by === `grant:${g.id}` && grant().remainingUsd === 0.03, why(r));
r = await pay('grant.example', 'data-api', 'only=eip155:4663&amount=40000');
check('grant: above its per-spend cap parks', r.status === 'pending_approval' && grant().remainingUsd === 0.03, why(r));

/* ================= denylist, sanctions, the policy file ================= */
let before = seen.length;
r = await pay('deny.example', 'data-api', `only=eip155:4663&pay_to=${DENIED}`);
check('denylist: a pay_to on LEEWAY_DENYLIST is denied, nothing signed', r.status === 'blocked' && /policy denied/.test(r.reason) && seen.length === before, why(r));
r = await pay('sanctioned.example', 'data-api', `only=eip155:4663&pay_to=${SANCTIONED}`);
check('sanctions: a pay_to on the bundled OFAC list is refused, nothing signed', r.status === 'blocked' && /sanction|OFAC/i.test(`${r.reason} ${(r.policy?.reasons ?? []).join(' ')}`) && seen.length === before, `${why(r)} · ${(r.policy?.reasons ?? []).join('; ')}`);
r = await pay('usdg-rule.example', 'data-api', 'only=eip155:4663&amount=5000');
check('policy file: a rule on asset "usdg" matches a USDG payment ($0.005, inside the micro-allowance, still parks)', r.status === 'pending_approval' && r.reasons.some((x) => /usdg-needs-owner/.test(x)), why(r));
setChains('base');
r = await pay('usdg-rule.example', 'data-api', 'only=eip155:8453&amount=5000');
check('policy file: the same rule does not match Base USDC to the same host (paid in the micro-allowance)', r.status === 'paid' && r.network === 'base' && last().network === 'eip155:8453' && last().ok === true, why(r));
check('ledger: the Base payment still records asset USDC', lastEntry().asset === 'USDC' && lastEntry().chain === 'base');
setChains('robinhood');
// a rule scoped to asset "usdc" names the asset a payment settles in: it does not cover USDG (asset usdg). To budget all
// x402 spending a rule is scoped by action (docs/POLICY.md)
r = await pay('usdc-rule.example', 'data-api', 'only=eip155:4663&amount=5000');
check('policy file: a rule on asset "usdc" does not match a USDG payment (paid in the micro-allowance)', r.status === 'paid' && r.network === 'robinhood' && r.approved_by === 'policy' && last().ok === true, why(r));
check('ledger: that payment records asset USDG, which an asset "usdc" rule does not name', lastEntry().asset === 'USDG' && lastEntry().chain === 'robinhood');
setChains('base');
r = await pay('usdc-rule.example', 'data-api', 'only=eip155:8453&amount=5000');
check('policy file: the same "usdc" rule matches Base USDC to that host (parks)', r.status === 'pending_approval' && r.reasons.some((x) => /usdc-needs-owner/.test(x)), why(r));
r = await pay('x402-rule.example', 'data-api', 'only=eip155:8453&amount=5000');
check('policy file: a rule on action x402 alone matches a Base USDC payment (parks)', r.status === 'pending_approval' && r.reasons.some((x) => /x402-needs-owner/.test(x)), why(r));
setChains('robinhood');
r = await pay('x402-rule.example', 'data-api', 'only=eip155:4663&amount=5000');
check('policy file: the same action rule matches a USDG payment (parks)', r.status === 'pending_approval' && r.reasons.some((x) => /x402-needs-owner/.test(x)), why(r));

/* ================= refusals before anything is signed ================= */
before = seen.length;
r = await pay('upto.example', 'data-api', 'only=eip155:4663&scheme4663=upto');
check('scheme "upto" in USDG is refused (exact only), nothing signed', r.status === 'blocked' && /"upto" is not paid in USDG on robinhood/.test(r.reason) && seen.length === before, why(r));
q = await quote('upto.example', 'data-api', 'only=eip155:4663&scheme4663=upto');
check('quote agrees: the upto USDG option is not payable and says why', q.options[0].payable === false && /not paid in USDG/.test(q.options[0].problem ?? ''));
r = await pay('ver.example', 'data-api', 'only=eip155:4663&ver4663=2');
check('a merchant stating version "2" for USDG is refused (the pinned domain is version "1")', r.status === 'blocked' && /domain version "2" does not match the pinned USDG domain version "1"/.test(r.reason) && seen.length === before, why(r));
usdgChain.sepVersion = '2';
r = await pay('chain.example', 'data-api', 'only=eip155:4663');
check('the contract\'s DOMAIN_SEPARATOR not matching the pinned domain refuses the payment, nothing signed', r.status === 'blocked' && /USDG on robinhood reports domain "Global Dollar" with 6 decimals and DOMAIN_SEPARATOR/.test(r.reason) && seen.length === before, why(r));
usdgChain.sepVersion = '1';
usdgChain.name = 'Global Dollar ';
r = await pay('chain.example', 'data-api', 'only=eip155:4663');
check('the contract reporting another name refuses the payment', r.status === 'blocked' && /reports domain "Global Dollar "/.test(r.reason) && seen.length === before, why(r));
usdgChain.name = 'Global Dollar';
usdgChain.decimals = 18;
r = await pay('chain.example', 'data-api', 'only=eip155:4663');
check('the contract reporting other decimals refuses the payment', r.status === 'blocked' && /with 18 decimals/.test(r.reason) && seen.length === before, why(r));
usdgChain.decimals = 6;
const wrongAsset = { ...DATA_API.payment_required, accepts: [{ ...DATA_API.payment_required.accepts[1], asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }] };
const wa = await payX402(ctx, { url: 'https://asset.example/x', fetchImpl: async (u, i = {}) => (i.headers?.['PAYMENT-SIGNATURE'] ? new Response('{}', { status: 200 }) : new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(wrongAsset) } })) });
check('another asset on eip155:4663 (Base USDC\'s address) is not paid: no supported payment option', wa.status === 'blocked' && /no supported payment option/.test(wa.reason) && /USDG on robinhood/.test(wa.reason), why(wa));

/* ================= an x402 v1 body naming eip155:4663: refused (USDG is paid in x402 v2 only) ================= */
// the merchant (2026-12-21): on Robinhood Chain only PAYMENT-SIGNATURE (x402 v2) is taken; an X-PAYMENT (v1) payment is refused.
// A v1 body would be answered with X-PAYMENT, so its USDG option is refused before anything is signed or recorded.
before = seen.length;
const snapV1 = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8');
r = await pay('v1.example', 'v1-robinhood');
check('an x402 v1 body naming eip155:4663 is refused: USDG is paid in x402 v2 only (PAYMENT-SIGNATURE), nothing signed or recorded', r.status === 'blocked' && /USDG on robinhood is paid in x402 v2 only .*PAYMENT-SIGNATURE.*x402 v1 body.*X-PAYMENT: refused, nothing was signed/.test(r.reason) && seen.length === before && fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8') === snapV1, why(r));
q = await quote('v1.example', 'v1-robinhood');
check('quote agrees: the v1 USDG option is not payable and says why', q.options?.[0]?.payable === false && /x402 v2 only/.test(q.options[0].problem ?? ''), JSON.stringify(q.options?.[0]));
// the same 402 shape as the merchant's: a v2 header offering USDG and a v1 body offering Base USDC only: the header is read, and
// USDG is paid with PAYMENT-SIGNATURE (not X-PAYMENT)
r = await pay('both.example', 'merchant-both', 'pay_to=0x3c7022c492bAD845106430dB43D1A3fBFB88f3eB');
check('the merchant\'s shape (v2 header + v1 body): USDG is paid from the v2 header, sent as PAYMENT-SIGNATURE', r.status === 'paid' && r.network === 'robinhood' && last().version === 2 && last().header === 'PAYMENT-SIGNATURE' && last().ok === true, why(r));

/* ================= the pinned domain cannot be read: refused before policy ================= */
// nothing signed (the merchant sees no payment), nothing reserved and nothing recorded (ledger files unchanged)
const ledgerFiles = () => [process.env.LEEWAY_LEDGER, process.env.LEEWAY_LEDGER_LOG].map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''));
const RH_HOST = 'rpc.mainnet.chain.robinhood.com', BASE_HOST = new URL(CHAINS.base.rpc).host;
let snap = ledgerFiles();
before = seen.length;
downHosts.add(RH_HOST);
r = await pay('down.example', 'data-api', 'only=eip155:4663');
downHosts.delete(RH_HOST);
check('USDG, RPC down: blocked with a reason naming the unread contract, nothing signed, reserved or recorded', r.status === 'blocked' && /^the USDG contract on robinhood \(0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168\) could not be read to check its pinned domain \(.+\): refused, nothing signed$/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
usdgChain.emptySeparator = true;
r = await pay('down.example', 'data-api', 'only=eip155:4663');
usdgChain.emptySeparator = false;
check('USDG, DOMAIN_SEPARATOR() answering empty: blocked the same way, nothing signed or recorded', r.status === 'blocked' && /USDG contract on robinhood .* could not be read .*: refused, nothing signed$/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
usdgChain.sepVersion = '2';
r = await pay('down.example', 'data-api', 'only=eip155:4663');
usdgChain.sepVersion = '1';
check('USDG, a wrong DOMAIN_SEPARATOR(): blocked (a result, not a thrown error), nothing signed or recorded', r.status === 'blocked' && /not the pinned "Global Dollar" version "1"/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
setChains('base');
downHosts.add(BASE_HOST);
r = await pay('down.example', 'data-api', 'only=eip155:8453');
downHosts.delete(BASE_HOST);
check('USDC on Base, RPC down: blocked the same way, nothing signed, reserved or recorded', r.status === 'blocked' && /^the USDC contract on base \(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913\) could not be read to check its pinned domain \(.+\): refused, nothing signed$/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
setChains('robinhood');
r = await pay('up.example', 'data-api', 'only=eip155:4663&amount=5000');
check('RPC back: the same USDG payment is paid', r.status === 'paid' && r.network === 'robinhood' && seen.length === before + 1, why(r));

/* ================= a pay_to that is never a merchant (review P4-1): refused, whatever the limits allow ================= */
// $0.005, inside the $0.009 micro-allowance: before, these were paid by policy. Nothing signed, reserved or recorded
const ZERO = '0x0000000000000000000000000000000000000000';
const BASE_USDC_PIN = getAddress(X402_USDC.base.address);
for (const [net, chain, label, pt, re] of [
  ['eip155:4663', 'robinhood', 'the zero address', ZERO, /pay_to is the zero address: never paid/],
  ['eip155:4663', 'robinhood', 'the USDG contract itself', USDG, /pay_to is the USDG token contract itself: never paid/],
  ['eip155:4663', 'robinhood', 'the USDG contract itself, lower case', USDG.toLowerCase(), /pay_to is the USDG token contract itself/],
  ['eip155:4663', 'robinhood', 'the agent wallet itself', AGENT, /pay_to is the agent wallet itself: refused, nothing signed/],
  ['eip155:8453', 'base', 'the zero address', ZERO, /pay_to is the zero address/],
  ['eip155:8453', 'base', 'the Base USDC contract itself', BASE_USDC_PIN, /pay_to is the USDC token contract itself/],
  ['eip155:8453', 'base', 'the agent wallet itself', AGENT, /pay_to is the agent wallet itself/],
]) {
  setChains(chain);
  snap = ledgerFiles(); before = seen.length;
  r = await pay('p4.example', 'data-api', `only=${net}&amount=5000&pay_to=${pt}`);
  check(`P4-1 ${chain}: pay_to ${label} inside the micro-allowance is refused, nothing signed or recorded`, r.status === 'blocked' && re.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
}
setChains('robinhood');
q = await quote('p4.example', 'data-api', `only=eip155:4663&amount=5000&pay_to=${ZERO}`);
check('P4-1 quote: a zero-address pay_to is not payable, with the reason; nothing would settle', !q.settles && q.options[0]?.payable === false && /zero address/.test(q.options[0]?.problem ?? ''), JSON.stringify(q.options[0]?.problem));
const p4grant = createGrant({ counterparty: 'p4grant.example', maxUsdTotal: 0.5, maxUsdPerTx: 0.05, hours: 1 });
snap = ledgerFiles(); before = seen.length;
r = await pay('p4grant.example', 'data-api', `only=eip155:4663&amount=20000&pay_to=${USDG}`);
check('P4-1: a grant for the host does not cover a pay_to that is the USDG contract', r.status === 'blocked' && /token contract itself/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), `${why(r)} grant ${p4grant?.id}`);

/* ================= amount 0 (review P4-2): never signed, never reported paid at $0 ================= */
for (const [net, chain] of [['eip155:4663', 'robinhood'], ['eip155:8453', 'base']]) {
  setChains(chain);
  snap = ledgerFiles(); before = seen.length;
  r = await pay('p4zero.example', 'data-api', `only=${net}&amount=0`);
  check(`P4-2 ${chain}: exact amount "0" is refused, nothing signed or recorded`, r.status === 'blocked' && /amount of 0: a zero-value authorization is never signed/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
}
setChains('robinhood');
q = await quote('p4zero.example', 'data-api', 'only=eip155:4663&amount=0');
check('P4-2 quote: amount "0" is not payable, with the reason', !q.settles && q.options[0]?.payable === false && /amount of 0/.test(q.options[0]?.problem ?? ''), JSON.stringify(q.options[0]?.problem));

/* ================= amounts with leading zeros (review P4-3): refused, never signed as one form and echoed as another ================= */
for (const [net, chain, amount] of [['eip155:4663', 'robinhood', '08623'], ['eip155:4663', 'robinhood', '00'], ['eip155:4663', 'robinhood', '0'.repeat(41) + '8623'], ['eip155:8453', 'base', '05000']]) {
  setChains(chain);
  snap = ledgerFiles(); before = seen.length;
  r = await pay('p4lead.example', 'data-api', `only=${net}&amount=${amount}`);
  check(`P4-3 ${chain}: amount "${amount.length > 12 ? `${amount.slice(0, 6)}…${amount.slice(-6)}` : amount}" (leading zeros) is refused, nothing signed or recorded`, r.status === 'blocked' && /has leading zeros: Leeway signs amounts in canonical form only/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
}
setChains('robinhood');
r = await pay('p4lead.example', 'data-api', 'only=eip155:4663&amount=8623');
check('P4-3: the canonical "8623" is still paid, and `accepted` echoes it unchanged', r.status === 'paid' && last().payload.accepted.amount === '8623' && last().payload.payload.authorization.value === '8623', why(r));

/* ================= x402Version "2" as a string (review P4-4): not v2, refused, nothing falls back ================= */
for (const [v, label] of [['"2"', 'the string "2"'], ['3', '3'], ['2.5', '2.5']]) {
  snap = ledgerFiles(); before = seen.length;
  r = await pay('p4ver.example', 'data-api', `only=eip155:4663&amount=5000&x402v=${encodeURIComponent(v)}`);
  check(`P4-4: a PAYMENT-REQUIRED header with x402Version ${label}: USDG refused, nothing signed or recorded`, r.status === 'blocked' && /x402Version that is not the number 1 or 2/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
}
setChains('base');
snap = ledgerFiles(); before = seen.length;
r = await pay('p4ver.example', 'data-api', `only=eip155:8453&amount=5000&x402v=${encodeURIComponent('"2"')}`);
check('P4-4: the same header offering Base USDC is refused too (before: answered with X-PAYMENT as if v1)', r.status === 'blocked' && /not the number 1 or 2/.test(r.reason) && seen.length === before && JSON.stringify(ledgerFiles()) === JSON.stringify(snap), why(r));
setChains('robinhood');
r = await pay('p4ver.example', 'data-api', 'only=eip155:4663&amount=5000&x402v=2');
check('P4-4: the number 2 is still paid in USDG with PAYMENT-SIGNATURE', r.status === 'paid' && last().header === 'PAYMENT-SIGNATURE' && last().version === 2, why(r));

/* ================= USDG outside x402: still a contract call a human decides ================= */
// x402_pay pays USDG through its own gate; a plain transfer or approve of USDG (send_transaction, the JSON-RPC proxy)
// is not a known-token transfer: it needs a human whatever its USD value, as before USDG was pinned
const { contractCallCheck, knownToken, knownTokenList, NON_ALLOWLISTED } = await import('../src/contracts.js');
const { knownErc20 } = await import('../src/sanctions.js');
const BASE_USDC = X402_USDC.base.address;
const PAYEE = '0x3c7022c492bad845106430db43d1a3fbfb88f3eb', SPENDER = '0x5555555555555555555555555555555555555555';
const pad32 = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const transferData = '0xa9059cbb' + pad32(PAYEE) + pad32(word(1_000_000));
const revokeData = '0x095ea7b3' + pad32(SPENDER) + '0'.repeat(64);
const usdgTransfer = await contractCallCheck('robinhood', USDG, transferData);
check('send_transaction: a plain USDG transfer on robinhood needs a human (not a known token outside x402)', typeof usdgTransfer === 'string' && usdgTransfer.startsWith(NON_ALLOWLISTED) && /needs a human decision whatever its USD value/.test(usdgTransfer), usdgTransfer);
check('send_transaction: a plain Base USDC transfer is still a known-token transfer (normal limits)', (await contractCallCheck('base', BASE_USDC, transferData)) === null);
check('USDG is not a known token (contracts.js) nor a known ERC-20 (sanctions.js); the pinned USDC is', !knownToken('robinhood', USDG) && !knownTokenList('robinhood').includes(USDG.toLowerCase()) && !knownErc20(USDG) && knownToken('base', BASE_USDC) && knownTokenList('base').includes(BASE_USDC) && knownErc20(BASE_USDC));
// approve(x, 0): on the pinned USDC a plain revoke; on USDG what it is on any other contract: a revoke only when the
// chain proves it (an ERC-20, not an ERC-721, with a live allowance to that spender), else a human decides
const reads = [];
const allowanceRpc = (live) => async (_chain, method, [{ to, data }]) => {
  reads.push(to);
  if (method !== 'eth_call') throw new Error('unexpected');
  const sel = data.slice(0, 10);
  if (sel === '0x01ffc9a7') return word(0); // supportsInterface(ERC-721): no
  if (sel === '0x313ce567') return word(6);
  if (sel === '0xdd62ed3e') return word(live ? 5_000_000 : 0); // allowance(agent, spender)
  throw new Error('unexpected read');
};
check('approve(x, 0) on Base USDC is a plain revoke (a known token: no allowance read needed)', (await contractCallCheck('base', BASE_USDC, revokeData, { from: AGENT, rpc: allowanceRpc(false) })) === null && reads.length === 0, reads.join());
const noProof = await contractCallCheck('robinhood', USDG, revokeData);
check('approve(x, 0) on USDG with nothing proven (no chain read) needs a human, as on any contract', typeof noProof === 'string' && noProof.startsWith(NON_ALLOWLISTED), noProof);
check('approve(x, 0) on USDG proven on chain (a live allowance to that spender) is a revoke, as on any ERC-20', (await contractCallCheck('robinhood', USDG, revokeData, { from: AGENT, rpc: allowanceRpc(true) })) === null);
const deadRevoke = await contractCallCheck('robinhood', USDG, revokeData, { from: AGENT, rpc: allowanceRpc(false) });
check('approve(x, 0) on USDG with no allowance to revoke needs a human', typeof deadRevoke === 'string' && deadRevoke.startsWith(NON_ALLOWLISTED), deadRevoke);

/* ================= MPP, intent mandates, portable mandates ================= */
check('MPP (methods usdc / evm) does not pay on Robinhood Chain: chain id 4663 names no MPP network', mppChain(4663) === null && mppChain(8453) === 'base');
const mandate = (extra) => canonScope({ action: 'x402', chain: 'robinhood', max_total_usd: 1, max_per_tx_usd: 0.1, valid_hours: 1, max_transactions: 5, purpose: 'Robinhood data', counterparties: ['merchant.example'], ...extra });
const sc = mandate({});
check('intent mandate on robinhood: scoped to the pinned USDG, exact', JSON.stringify(sc.assets) === JSON.stringify([USDG.toLowerCase()]) && JSON.stringify(sc.schemes) === '["exact"]', JSON.stringify(sc.assets));
check('intent mandate on robinhood: assets ["USDG"] is accepted, ["USDC"] is refused', JSON.stringify(mandate({ assets: ['USDG'] }).assets) === JSON.stringify([USDG.toLowerCase()]) && /unknown asset "USDC"|pay in USDG only/.test(throws(() => mandate({ assets: ['USDC'] })) ?? ''), throws(() => mandate({ assets: ['USDC'] })));
check('intent mandate on robinhood: scheme upto is refused', /pays USDG on robinhood with exact only/.test(throws(() => mandate({ schemes: ['upto'] })) ?? ''), throws(() => mandate({ schemes: ['upto'] })));
const pm = paymentOf({ action: 'x402', scheme: 'exact', chain: 'robinhood', host: 'merchant.example', valueUsd: 0.01, asset: USDG.toLowerCase() });
const pmBase = paymentOf({ action: 'x402', scheme: 'exact', chain: 'base', host: 'merchant.example', valueUsd: 0.01, asset: X402_USDC.base.address });
check('portable mandates: a USDG payment does not settle in USDC (a "USDC" budget does not cover it; a "USD" one does)', pm.usdc === false && pmBase.usdc === true);

/* ================= scripts/e2e-usdg-live.mjs --mock: a refusal still writes evidence.json (review P4-5) ================= */
// the offline rehearsal in a child process (real fetch to its own 127.0.0.1 stand-in), with the wallet unfunded or over $1
const { spawnSync } = await import('node:child_process');
for (const [label, units, re] of [['unfunded ("fund the wallet first")', '0', /^fund 0x[0-9a-fA-F]{40} with about \$0\.10 of USDG on Robinhood Chain first; nothing was signed$/], ['holding $2 ("more than $1")', '2000000', /^this wallet holds more than \$1 of USDG: use a throwaway wallet; nothing was signed$/]]) {
  const out = path.join(dir, `e2e-mock-${units}`);
  const c = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/e2e-usdg-live.mjs', import.meta.url)), '--mock'], { env: { ...process.env, E2E_USDG_OUT: out, E2E_USDG_MOCK_BALANCE: units }, encoding: 'utf8', timeout: 60_000 });
  const ev = (() => { try { return JSON.parse(fs.readFileSync(path.join(out, 'evidence.json'), 'utf8')); } catch { return null; } })();
  check(`P4-5 e2e-usdg-live --mock, wallet ${label}: exit 2, evidence.json written with the reason and the checks`, c.status === 2 && re.test(ev?.refused ?? '') && ev.balance_before === units && ev.offer?.amount === '8623' && ev.checks.some((x) => !x.pass && /wallet holds/.test(x.name)), `exit ${c.status} · ${ev ? JSON.stringify({ refused: ev.refused, balance: ev.balance_before }) : String(c.stdout + c.stderr).slice(-300)}`);
}

check('ledger hash chain verifies', verifyLedger().ok === true);
check('nothing was broadcast and nothing left this machine (chain stub)', !rhCalls.includes('eth_sendRawTransaction'));

console.log(failed ? `\n${failed} check(s) failed` : '\nall x402 USDG checks passed');
process.exit(failed ? 1 : 0);
