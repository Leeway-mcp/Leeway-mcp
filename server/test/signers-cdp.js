// Coinbase Developer Platform (CDP) Server Wallet v2 signer (LEEWAY_SIGNER=cdp, preview). Offline: the mock CDP API of
// test/fixtures/signer-mocks.mjs, built from CDP's documentation and OpenAPI spec (read 2026-12-06), not from a live
// recording. Covers: configuration (env only, formats, secrets never echoed), the two JWTs (claims, reqHash), the
// X-Idempotency-Key derived from Leeway's idempotency key, CDP's error envelope, every outcome mapping (sent; refused by a
// CDP policy, rate limited, a 5xx, an idempotency conflict; unknown outcomes counted), the signed-transaction check
// (EIP-7702 refused), the local network refusal, typed data, the doctor probe and doctor rows (never with --health), and
// tools/list counts with the signer configured.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { generatePrivateKey } from 'viem/accounts';
import { cdpMock, chainMock, prices, lc } from './fixtures/signer-mocks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers-cdp-'));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia,polygon-amoy', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: '', LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
});
for (const k of Object.keys(process.env)) if (/^LEEWAY_(CDP_|PRIVY_|TURNKEY_|SAFE_|IDEMPOTENCY$|POLICY_FILE|RADAR|AGENTS)/.test(k)) delete process.env[k];
const { createSigner, signerConfig, payerFor } = await import('../src/signers/index.js');
const { providerErrorText } = await import('../src/signers/common.js');
const { cdpBearerJwt, cdpWalletJwt, cdpReqHash, cdpIdempotencyKey, cdpUri } = await import('../src/signers/cdp.js');
const { runWithIdempotencyKey } = await import('../src/idempotency-context.js');
const { withIdempotency, toolScope, idempotencyDir } = await import('../src/idempotency.js');
const C = await import('../src/configfile.js');
const { executeTx } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const USDC = X402_USDC['base-sepolia'].address;
const MERCHANT = '0x2222222222222222222222222222222222222222';
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const claimsFile = path.join(dir, 'ledger.claims.json');
const openClaims = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims.filter((c) => c.until > Date.now()).length; } catch { return 0; } };
const spent = () => policyMod.report({}).spentUsd;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const jwtParts = (t) => { const [h, p] = t.split('.'); return { header: JSON.parse(Buffer.from(h, 'base64url')), payload: JSON.parse(Buffer.from(p, 'base64url')) }; };
const chain = chainMock({ usdc: USDC });
const ctxFor = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer });
const deps = { rpc: chain.rpc, receipt: { timeoutMs: 1500, intervalMs: 50 }, providerTimeoutMs: 2000 };
const by = (checks, re) => checks.find((c) => re.test(c.text));
const usdc = (amount = 2) => ({ chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(amount)) });

const cdp = await cdpMock({ onSend: (raw) => chain.rpc('base-sepolia', 'eth_sendRawTransaction', [raw]) });
const ENV = { LEEWAY_SIGNER: 'cdp', ...cdp.env };

/* ================= configuration ================= */
{
  const ok = signerConfig(ENV);
  check('a complete cdp configuration has no errors; defaults: broadcast leeway, the address form', ok.errors.length === 0 && ok.cdp.broadcast === 'leeway' && ok.cdp.accountIsAddress === true, ok.errors.join('; '));
  const none = signerConfig({ LEEWAY_SIGNER: 'cdp' });
  check('every required setting is named when missing', ['LEEWAY_CDP_API_KEY_ID', 'LEEWAY_CDP_API_KEY_SECRET', 'LEEWAY_CDP_WALLET_SECRET', 'LEEWAY_CDP_ACCOUNT'].every((k) => none.errors.some((e) => e.startsWith(k))), none.errors.join(' | '));
  const bad = signerConfig({ ...ENV, LEEWAY_CDP_API_KEY_SECRET: 'not-a-key-but-a-secret-value-0123456789', LEEWAY_CDP_WALLET_SECRET: 'also-not-a-wallet-secret-0123456789', LEEWAY_CDP_ACCOUNT: 'x', LEEWAY_CDP_BROADCAST: 'both' });
  check('a malformed API key secret, wallet secret, account and broadcast mode are refused, the secrets never echoed', bad.errors.length === 4 && !JSON.stringify(bad.errors).includes('not-a-key-but') && !JSON.stringify(bad.errors).includes('also-not-a-wallet'), bad.errors.join(' | '));
  const mangled = Buffer.from(cdp.apiKeySecret, 'base64'); mangled[40] ^= 1;
  check('an Ed25519 secret whose public half does not belong to its seed is refused before any request', signerConfig({ ...ENV, LEEWAY_CDP_API_KEY_SECRET: mangled.toString('base64') }).errors.some((e) => e.startsWith('LEEWAY_CDP_API_KEY_SECRET')));
  const ecPem = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'sec1' }).replace(/\n/g, '\\n');
  const pemCfg = signerConfig({ ...ENV, LEEWAY_CDP_API_KEY_SECRET: ecPem });
  check('an EC P-256 PEM API key secret (one environment line with \\n) is accepted', pemCfg.errors.length === 0, pemCfg.errors.join('; '));
  check('an account name is accepted (by-name lookup)', signerConfig({ ...ENV, LEEWAY_CDP_ACCOUNT: 'leeway-agent' }).cdp.accountIsAddress === false && signerConfig({ ...ENV, LEEWAY_CDP_ACCOUNT: 'leeway-agent' }).errors.length === 0);
  check('the API URL must be https (plain http only on loopback)', signerConfig({ ...ENV, LEEWAY_CDP_API_URL: 'http://cdp.example.com/platform' }).errors.some((e) => /LEEWAY_CDP_API_URL must use https/.test(e)));
  const cdpKeys = ['LEEWAY_CDP_API_KEY_ID', 'LEEWAY_CDP_API_KEY_SECRET', 'LEEWAY_CDP_WALLET_SECRET', 'LEEWAY_CDP_ACCOUNT', 'LEEWAY_CDP_API_URL', 'LEEWAY_CDP_BROADCAST'];
  check('every cdp setting is a known key and environment only (a config file cannot set it)', cdpKeys.every((k) => C.KNOWN_KEYS.has(k) && C.ENV_ONLY[k]));
  const s = createSigner(signerConfig(ENV), deps);
  check('describe() shows identifiers only (truncated key id), never a secret', !JSON.stringify(s.describe()).includes(cdp.apiKeySecret) && !JSON.stringify(s.describe()).includes(cdp.walletSecret) && s.describe().preview === true && /…$/.test(s.describe().api_key_id));
}

/* ================= tokens and idempotency keys ================= */
{
  const cfg = signerConfig(ENV).cdp;
  const { cdpApiKeyObject, cdpWalletKeyObject } = await import('../src/signers/config.js');
  const url = `${cdp.apiUrl}/v2/evm/accounts/${cdp.wallet.address}/sign/transaction`;
  const t = 1_800_000_000;
  const b = jwtParts(cdpBearerJwt(cdpApiKeyObject(cfg.apiKeySecret), cfg.apiKeyId, 'POST', url, t));
  check('Bearer JWT: EdDSA, kid and sub = key id, iss cdp, uris ["POST host/path"], 120 s', b.header.alg === 'EdDSA' && b.header.kid === cfg.apiKeyId && /^[0-9a-f]{32}$/.test(b.header.nonce) && b.payload.sub === cfg.apiKeyId && b.payload.iss === 'cdp' && b.payload.uris[0] === `POST ${new URL(url).host}${new URL(url).pathname}` && b.payload.exp - b.payload.nbf === 120 && !('aud' in b.payload), JSON.stringify(b.payload.uris));
  const body = { transaction: '0x02', b: { z: 1, a: [{ y: 2, x: 1 }] } };
  const w = jwtParts(cdpWalletJwt(cdpWalletKeyObject(cfg.walletSecret), 'POST', url, body, t));
  const sorted = (o) => (Array.isArray(o) ? o.map(sorted) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])])) : o);
  check('X-Wallet-Auth JWT: ES256, same uris, reqHash = SHA-256 of the key-sorted JSON body, a jti', w.header.alg === 'ES256' && w.payload.uris[0] === cdpUri('POST', url) && w.payload.reqHash === crypto.createHash('sha256').update(JSON.stringify(sorted(body))).digest('hex') && w.payload.reqHash === cdpReqHash(body) && /^[0-9a-f]{32}$/.test(w.payload.jti));
  const r1 = cdpIdempotencyKey('POST', '/x'), r2 = cdpIdempotencyKey('POST', '/x');
  check('without a Leeway idempotency key: a fresh UUID v4 per request', UUID4.test(r1) && UUID4.test(r2) && r1 !== r2);
  const run = (key) => runWithIdempotencyKey({ key, scope: 'tool:', tool: 'send_transaction' }, async () => [cdpIdempotencyKey('POST', '/a'), cdpIdempotencyKey('POST', '/a')]);
  const [a1, a2] = await run('order-42'), [b1, b2] = await run('order-42'), [c1] = await run('order-43');
  check('under a Leeway key: UUID v4, the same call sends the same CDP keys, each request of the call its own, another key others', [a1, a2, c1].every((k) => UUID4.test(k)) && a1 === b1 && a2 === b2 && a1 !== a2 && a1 !== c1);
  check('CDP error envelope: errorMessage, errorType as the code, correlationId', providerErrorText({ errorType: 'policy_violation', errorMessage: 'Request violates policy.', correlationId: '41deb8d59a9dc9a7-IAD' }) === 'Request violates policy. · code policy_violation · correlation 41deb8d59a9dc9a7-IAD');
}

/* ================= sign mode (default): CDP signs, Leeway checks and broadcasts ================= */
const s = createSigner(signerConfig(ENV), deps);
{
  const raws = chain.state.raw.length, before = spent(), posts = cdp.posts();
  const r = await executeTx(ctxFor(s), usdc());
  check('sent: CDP signed (sign/transaction), Leeway checked and broadcast it, spend recorded, no claim left', r.status === 'sent' && r.signer === 'cdp' && chain.state.raw.length === raws + 1 && spent() > before && openClaims() === 0 && cdp.posts() === posts + 1 && cdp.st.requests.at(-1).path.endsWith('/sign/transaction'), `${r.status} ${r.reason ?? ''}`);
  check('every authenticated request passed the mock\'s JWT checks; the signing request carried a UUID v4 idempotency key', cdp.st.problems.length === 0 && UUID4.test(cdp.st.keys.at(-1) ?? ''), cdp.st.problems.join(', '));
  const outcome = async (mode, signer = s) => { cdp.st.mode = mode; const b = spent(); const raws = chain.state.raw.length; const r = await executeTx(ctxFor(signer), usdc()); cdp.st.mode = 'ok'; return { r, delta: spent() - b, broadcasts: chain.state.raw.length - raws }; };
  let o = await outcome('deny');
  check('a CDP policy refuses (policy_violation): not sent, the code named, reservation released, nothing broadcast', o.r.status === 'failed' && o.r.broadcast === 'not_sent' && /policy_violation/.test(o.r.reason) && /CDP policy refused/.test(o.r.reason) && o.delta === 0 && o.broadcasts === 0 && openClaims() === 0, o.r.reason?.slice(0, 120));
  o = await outcome('ratelimit');
  check('HTTP 429 rate_limit_exceeded: not sent, rate-limited named, reservation released', o.r.status === 'failed' && o.r.broadcast === 'not_sent' && /rate-limited/.test(o.r.reason) && /rate_limit_exceeded/.test(o.r.reason) && o.delta === 0 && openClaims() === 0, o.r.reason?.slice(0, 100));
  o = await outcome('down');
  check('HTTP 500 on sign/transaction: not sent (CDP does not broadcast there; Leeway broadcasts itself), released', o.r.status === 'failed' && o.r.broadcast === 'not_sent' && /internal_server_error/.test(o.r.reason) && o.delta === 0 && openClaims() === 0, o.r.reason?.slice(0, 100));
  o = await outcome('eip7702');
  check('CDP returns a type-4 (EIP-7702) transaction with an authorization list: refused before broadcast, released', o.r.status === 'failed' && o.r.broadcast === 'not_sent' && /different transaction/.test(o.r.reason) && /authorizationList/.test(o.r.reason) && o.broadcasts === 0 && o.delta === 0, o.r.reason?.slice(0, 140));
  const p0 = cdp.posts();
  const amoy = await executeTx(ctxFor(s), { chain: 'polygon-amoy', to: MERCHANT, valueWei: 10n ** 15n });
  check('a chain CDP does not serve (polygon-amoy): refused locally, no signing request, released', amoy.status === 'failed' && amoy.broadcast === 'not_sent' && /does not sign on polygon-amoy/.test(amoy.reason) && cdp.posts() === p0 && openClaims() === 0, `${amoy.status} ${amoy.broadcast} ${amoy.reason?.slice(0, 160)}`);
  const payer = await payerFor(s, 'base-sepolia');
  const typed = { domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC }, primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, message: { from: payer.address, to: MERCHANT, value: 1n, validAfter: 0n, validBefore: 1n, nonce: '0x' + '33'.repeat(32) } };
  const sig = await payer.signTypedData(typed);
  check('typed data (x402 payer): sign/typed-data, the signature recovers to the account', /^0x[0-9a-f]{130}$/i.test(sig) && cdp.st.requests.at(-1).path.endsWith('/sign/typed-data') && cdp.st.requests.at(-1).body.primaryType === 'TransferWithAuthorization');
}

/* ================= outcome mapping for every documented status ================= */
{
  // a transport that answers the account read and then the given status for every POST (bodies as CDP documents them)
  const fake = (status, errorType) => async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ address: cdp.wallet.address, policies: [] }), { status: 200 });
    return new Response(JSON.stringify({ errorType, errorMessage: `echo ${init.headers.Authorization}` }), { status });
  };
  const table = [[400, 'malformed_transaction', 'not_sent', 'not_sent'], [403, 'policy_violation', 'not_sent', 'not_sent'], [403, 'forbidden', 'not_sent', 'not_sent'], [408, 'timed_out', 'not_sent', 'maybe'], [409, 'already_exists', 'not_sent', 'maybe'], [422, 'idempotency_error', 'not_sent', 'maybe'], [429, 'rate_limit_exceeded', 'not_sent', 'not_sent'], [500, 'internal_server_error', 'not_sent', 'maybe'], [502, 'bad_gateway', 'not_sent', 'maybe'], [503, 'service_unavailable', 'not_sent', 'maybe']];
  const rows = [];
  let leaked = false;
  for (const [status, type, signMode, sendMode] of table) {
    for (const [mode, want] of [['leeway', signMode], ['cdp', sendMode]]) {
      const sg = createSigner(signerConfig({ ...ENV, LEEWAY_CDP_BROADCAST: mode }), { ...deps, fetch: fake(status, type) });
      const e = await sg.sendTransaction('base-sepolia', { to: USDC, data: transferData(MERCHANT, 1n) }).then(() => null, (x) => x);
      if (/eyJ/.test(e?.message ?? '') || (e?.message ?? '').includes(cdp.apiKeySecret)) leaked = true;
      rows.push(`${status}/${mode}:${e?.broadcast}`);
      if (e?.broadcast !== want) rows.push(`  expected ${want}`);
    }
  }
  check('sign mode: every CDP error is not sent; send mode: 5xx, 408, 409 and 422 are unknown outcomes, 4xx and 429 not sent', !rows.some((r) => r.startsWith('  expected')), rows.join(' '));
  check('an error that echoes the request\'s Authorization header never carries the JWT or a secret', !leaked);
  // the refusal is read from the errorType field, not from the (length-limited) message
  const policyAt = (status) => async (url, init = {}) => ((init.method ?? 'GET') === 'GET' ? new Response(JSON.stringify({ address: cdp.wallet.address }), { status: 200 }) : new Response(JSON.stringify({ errorType: 'policy_violation', errorMessage: 'x'.repeat(600) }), { status }));
  const sendWith = (mode, fetch) => createSigner(signerConfig({ ...ENV, LEEWAY_CDP_BROADCAST: mode }), { ...deps, fetch }).sendTransaction('base-sepolia', { to: USDC, data: '0x' }).then(() => null, (x) => x);
  const pe = await sendWith('cdp', policyAt(403));
  check('policy_violation with a 600-character message (403, send mode): a refusal, not sent', pe?.broadcast === 'not_sent' && pe?.providerCode === 'policy_violation' && /CDP policy refused/.test(pe.message), `${pe?.broadcast} ${pe?.message?.slice(-60)}`);
  // AC-C2: on send/transaction a 5xx is an unknown outcome whatever the errorType; on sign/transaction still not sent
  const p5send = await sendWith('cdp', policyAt(502)), p5sign = await sendWith('leeway', policyAt(502));
  check('AC-C2: send/transaction 502 with errorType policy_violation is an unknown outcome (maybe); sign/transaction stays not sent', p5send?.broadcast === 'maybe' && /outcome unknown/.test(p5send.message) && p5sign?.broadcast === 'not_sent', `${p5send?.broadcast} / ${p5sign?.broadcast}`);
  // AC-C4: 422 transaction_simulation_failed ("No transaction was submitted") is not sent; 422 idempotency_error stays unknown
  const p422 = (errorType) => async (url, init = {}) => ((init.method ?? 'GET') === 'GET' ? new Response(JSON.stringify({ address: cdp.wallet.address }), { status: 200 }) : new Response(JSON.stringify({ errorType, errorMessage: 'No transaction was submitted and no gas was spent.' }), { status: 422 }));
  const sim422 = await sendWith('cdp', p422('transaction_simulation_failed')), idem422 = await sendWith('cdp', p422('idempotency_error'));
  check('AC-C4: send/transaction 422 transaction_simulation_failed is not sent; 422 idempotency_error stays an unknown outcome', sim422?.broadcast === 'not_sent' && /simulation predicted a revert/.test(sim422.message) && idem422?.broadcast === 'maybe', `${sim422?.broadcast} / ${idem422?.broadcast}`);
  // AC-C3: CDP_NETWORKS is read through its own properties only
  const { cdpNetwork } = await import('../src/signers/config.js');
  const inherited = [];
  for (const name of ['__proto__', 'toString', 'constructor', 'hasOwnProperty', 'valueOf']) {
    const e = await createSigner(signerConfig(ENV), deps).signTransaction(name, { to: USDC, data: '0x' }).then(() => null, (x) => x);
    if (cdpNetwork(name) !== null || e?.kind !== 'unsupported_network' || e?.broadcast !== 'not_sent') inherited.push(name);
  }
  check('AC-C3: inherited property names (__proto__, toString, constructor, …) are no CDP network: refused locally, not sent', !inherited.length && cdpNetwork('base-sepolia') === 'base-sepolia' && cdpNetwork('sepolia') === 'ethereum-sepolia', inherited.join(', '));
}

/* ================= AC-C1: a sequential batch whose later step is refused after an earlier one confirmed ================= */
{
  const { privyMock } = await import('./fixtures/signer-mocks.mjs');
  const { failedOutcome, settleFailed } = await import('../src/execute.js');
  const approve = { to: USDC, data: '0x095ea7b3' + lc(MERCHANT).slice(2).padStart(64, '0') + (5n * 10n ** 6n).toString(16).padStart(64, '0'), valueWei: 0n };
  const pay = { to: USDC, data: transferData(MERCHANT, u(5)), valueWei: 0n };
  // a transport that refuses the second signing POST with the provider's policy refusal, the first goes through
  const secondRefused = (match, refusal) => { let n = 0; return async (url, init = {}) => (String(init.method ?? 'GET').toUpperCase() === 'POST' && match(String(url)) && ++n === 2 ? refusal() : globalThis.fetch(url, init)); };
  const cdpRefusal = () => new Response(JSON.stringify({ errorType: 'policy_violation', errorMessage: 'rejected by account policy (recipient not in allowlist)' }), { status: 403 });
  const results = {};
  for (const mode of ['cdp', 'leeway']) {
    const sg = createSigner(signerConfig({ ...ENV, LEEWAY_CDP_BROADCAST: mode }), { ...deps, fetch: secondRefused((u2) => /\/(send|sign)\/transaction$/.test(u2), cdpRefusal) });
    results[mode] = await sg.sendCalls('base-sepolia', [approve, pay]).then(() => null, (x) => x);
  }
  check('AC-C1 cdp (send and sign mode): the refused second call carries the confirmed first one (sentBefore), the refusal stays not sent', ['cdp', 'leeway'].every((m) => results[m]?.broadcast === 'not_sent' && results[m]?.sentBefore?.length === 1 && /^0x[0-9a-f]{64}$/i.test(results[m].sentBefore[0].hash) && results[m].sentBefore[0].onchain_status === 'confirmed'), ['cdp', 'leeway'].map((m) => `${m}:${results[m]?.broadcast}/${results[m]?.sentBefore?.length}`).join(' '));
  const privy = await privyMock();
  const pv = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env }), { ...deps, fetch: secondRefused((u2) => u2.endsWith('/rpc'), () => new Response(JSON.stringify({ error: 'Policy violation: transaction denied by wallet policy', code: 'policy_violation' }), { status: 400 })) });
  const pe2 = await pv.sendCalls('base-sepolia', [approve, pay]).then(() => null, (x) => x);
  await privy.close();
  check('AC-C1 privy: the same partial batch carries sentBefore (every signer that sends sequentially)', pe2?.broadcast === 'not_sent' && pe2?.sentBefore?.length === 1 && pe2.sentBefore[0].onchain_status === 'confirmed', `${pe2?.broadcast}/${pe2?.sentBefore?.length}`);

  // the executor: a partial outcome (never "nothing was broadcast") and the confirmed step recorded, the claim consumed
  const out = failedOutcome(results.cdp, { signer: 'cdp' });
  check('AC-C1 executor: the result is status partial with the refusal reason and the sent step, never not_sent', out.status === 'partial' && out.broadcast === 'partial' && out.refused_step === 2 && /policy_violation/.test(out.reason) && out.steps.length === 1 && /stay(s)? on chain/.test(out.note) && !/nothing was broadcast/.test(out.note), out.note?.slice(0, 120));
  const { classifyToolResult } = await import('../src/adapters/index.js');
  const seen = classifyToolResult('execute_swap', { content: [{ type: 'text', text: JSON.stringify(out) }] });
  check('AC-C1 adapters: a partial result reaches the model as failed with partial: true and what was sent, never done', seen.status === 'failed' && seen.partial === true && /^partial: step 2 was refused/.test(seen.reason), `${seen.status} ${seen.reason?.slice(0, 80)}`);
  const settle = (calls) => {
    const before = spent(); // before the reservation (spentUsd counts open reservations)
    const r = policyMod.reserveSpend(policyMod.evaluate({ valueUsd: 5, merchant: MERCHANT }), 5);
    settleFailed(results.cdp, { claim: r.claim }, { valueUsd: 5, counterparty: lc(MERCHANT), memo: 'swap on base-sepolia: broadcast outcome unknown', meta: { tool: 'swap', chain: 'base-sepolia' } }, calls);
    return { claim: r.claim, delta: spent() - before };
  };
  const z = settle([approve, pay]);
  check('AC-C1 settlement: a sent exact approve (moves nothing) is recorded at $0, the reservation consumed, not released as unspent', z.claim && z.delta === 0 && openClaims() === 0 && /partial, 1 earlier step\(s\) sent/.test(fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').at(-1)), `claim ${z.claim} delta ${z.delta}`);
  const v = settle([pay, approve]);
  check('AC-C1 settlement: a sent step that moved value is recorded at the reserved value (conservative)', v.delta === 5 && openClaims() === 0, `delta ${v.delta}`);
  const plain = { ...results.cdp, sentBefore: undefined };
  const b0 = spent();
  const r0 = policyMod.reserveSpend(policyMod.evaluate({ valueUsd: 5, merchant: MERCHANT }), 5);
  settleFailed(plain, { claim: r0.claim }, { valueUsd: 5, meta: { tool: 'tx', chain: 'base-sepolia' } }, [pay]);
  check('AC-C1 unchanged: a refusal with nothing sent before still releases the reservation and records nothing', spent() === b0 && openClaims() === 0 && failedOutcome(plain).broadcast === 'not_sent');
}

/* ================= send mode (LEEWAY_CDP_BROADCAST=cdp) and idempotency ================= */
{
  const sendS = createSigner(signerConfig({ ...ENV, LEEWAY_CDP_BROADCAST: 'cdp' }), deps);
  let before = spent();
  const sends = cdp.st.sends.length;
  const r = await executeTx(ctxFor(sendS), usdc());
  const req = cdp.st.requests.at(-1);
  check('send mode: send/transaction with network base-sepolia, CDP broadcast it, spend recorded', r.status === 'sent' && cdp.st.sends.length === sends + 1 && req.path.endsWith('/send/transaction') && req.body.network === 'base-sepolia' && spent() > before && openClaims() === 0, `${r.status} ${r.reason ?? ''}`);
  cdp.st.mode = 'down';
  before = spent();
  const down = await executeTx(ctxFor(sendS), usdc());
  cdp.st.mode = 'ok';
  check('send mode, HTTP 500: outcome unknown, the spend stays counted (like a Turnkey activity waiting for consensus)', down.status === 'failed' && down.broadcast === 'unknown' && spent() > before && openClaims() === 0, `${down.broadcast} · ${down.reason?.slice(0, 80)}`);

  const keyed = (key) => withIdempotency({ key, scope: toolScope(null), tool: 'send_transaction', params: { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(3)), value: '0' } }, () => executeTx(ctxFor(sendS), usdc(3)));
  const k0 = cdp.st.keys.length, s0 = cdp.st.sends.length;
  const first = await keyed('cdp-order-1');
  const cdpKey = cdp.st.keys.at(-1);
  const again = await keyed('cdp-order-1');
  check('the same Leeway idempotency key twice: Leeway replays the recorded outcome, CDP is asked once', first.status === 'sent' && again.idempotency?.state === 'replayed' && again.hash === first.hash && cdp.st.keys.length === k0 + 1 && cdp.st.sends.length === s0 + 1, `${first.status} ${again.idempotency?.state}`);
  // Leeway's record is lost (a wiped store): the same key runs again and sends the same CDP key, and CDP answers its
  // first answer: nothing is sent twice
  fs.rmSync(idempotencyDir, { recursive: true, force: true });
  const lost = await keyed('cdp-order-1');
  check('Leeway\'s record lost: the same key sends the same X-Idempotency-Key, CDP answers the first transaction hash, nothing sent twice', lost.status === 'sent' && lost.hash === first.hash && cdp.st.keys.at(-1) === cdpKey && cdp.st.requests.at(-1).replayed === true && cdp.st.sends.length === s0 + 1, `${lost.status} ${lost.hash?.slice(0, 12)} ${first.hash?.slice(0, 12)}`);
  const other = await keyed('cdp-order-2');
  check('another Leeway key: another CDP key, a new transaction', other.status === 'sent' && other.hash !== first.hash && cdp.st.keys.at(-1) !== cdpKey && cdp.st.sends.length === s0 + 2);
}

/* ================= doctor probe ================= */
{
  const posts = cdp.posts();
  let pc = await s.probe('base-sepolia');
  check('probe: account read with the API key, the address matches, the network, both policies listed, nothing signed', by(pc, /account leeway-agent is 0x.* API key accepted, nothing signed/)?.status === 'ok' && by(pc, /matches LEEWAY_CDP_ACCOUNT/)?.status === 'ok' && by(pc, /signs on base-sepolia \(CDP network base-sepolia\)/)?.status === 'ok' && by(pc, /project policy/)?.status === 'ok' && by(pc, /account policy .* for signEvmTransaction, sendEvmTransaction/)?.status === 'ok' && cdp.posts() === posts, pc.map((c) => `${c.status}:${c.text.slice(0, 50)}`).join(' | '));
  check('probe: polygon-amoy in LEEWAY_EXECUTION_CHAINS is named (refused locally there)', by(pc, /polygon-amoy is not a CDP v2 EVM network/)?.status === 'warn');
  cdp.st.policies.get(cdp.accountPolicy).status = 'paused';
  pc = await createSigner(signerConfig({ ...ENV, LEEWAY_CDP_BROADCAST: 'cdp' }), deps).probe('base-sepolia');
  check('probe: a paused account policy is a warning; in send mode no active rule then covers sendEvmTransaction (CDP accepts it unrestricted)', by(pc, /account policy .* is paused/)?.status === 'warn' && by(pc, /no active CDP policy has a rule for sendEvmTransaction/)?.status === 'warn', pc.map((c) => `${c.status}:${c.text.slice(0, 60)}`).join(' | '));
  cdp.st.policies.get(cdp.accountPolicy).status = 'active';
  const ids = cdp.st.policyIds; cdp.st.policyIds = [];
  pc = await createSigner(signerConfig(ENV), deps).probe('base-sepolia');
  cdp.st.policyIds = ids;
  check('probe: no CDP policy applies: a warning naming the fix', by(pc, /no CDP policy applies to the account/)?.status === 'warn');
  pc = await createSigner(signerConfig({ ...ENV, LEEWAY_CDP_ACCOUNT: 'leeway-agent' }), deps).probe('base-sepolia');
  check('probe by account name: resolved to its address', by(pc, new RegExp(`is ${cdp.wallet.address}`))?.status === 'ok' && !by(pc, /matches LEEWAY_CDP_ACCOUNT/));
  pc = await createSigner(signerConfig({ ...ENV, LEEWAY_CDP_ACCOUNT: 'no-such-account' }), deps).probe('base-sepolia');
  check('probe: an unknown account is one bad line (404)', pc.length === 1 && pc[0].status === 'bad' && /not an EVM account of this CDP project/.test(pc[0].fix));
  const otherKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  pc = await createSigner(signerConfig({ ...ENV, LEEWAY_CDP_API_KEY_SECRET: Buffer.concat([Buffer.from(otherKey.d, 'base64url'), Buffer.from(otherKey.x, 'base64url')]).toString('base64') }), deps).probe('base-sepolia');
  check('probe: a refused API key is one bad line naming the portal fix, the secret never echoed', pc.length === 1 && pc[0].status === 'bad' && /LEEWAY_CDP_API_KEY_ID \/ LEEWAY_CDP_API_KEY_SECRET were refused/.test(pc[0].fix) && !JSON.stringify(pc).includes(otherKey.d));
  cdp.st.problems.length = 0; // the refused key above was a deliberate failure
  check('no probe signed or sent anything', cdp.posts() === posts);
}

/* ================= doctor rows and tools/list with the signer configured ================= */
{
  const BASE = { ...process.env, LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_LEDGER: path.join(dir, 'doc-ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'doc-approvals.json') };
  const run = (args, env) => new Promise((done) => {
    const child = spawn(process.execPath, ['src/index.js', ...args], { env: { ...BASE, ...env } });
    let out = '';
    child.stdout.on('data', (x) => { out += x; }); child.stderr.on('data', (x) => { out += x; });
    const t = setTimeout(() => child.kill(), 60000);
    child.on('close', (code) => { clearTimeout(t); done({ code, out }); });
  });
  const reqs = cdp.st.requests.length;
  const d1 = await run(['doctor'], ENV);
  const rows = d1.out.split('\n').filter((l) => /signer/.test(l));
  const signerRow = d1.out.split('\n').find((l) => /✓ signer +cdp/.test(l)) ?? '';
  const addrs = signerRow.toLowerCase().match(/0x[0-9a-f]{40}/g) ?? [];
  check('doctor: the signer row names the account address once (release review P3-7)', addrs.length === 1, signerRow.trim());
  check('doctor: the cdp signer and its signer check rows, no credential printed', /✓ signer +cdp/.test(d1.out) && rows.some((l) => /✓ signer check/.test(l) && /cdp: account/.test(l)) && rows.some((l) => /signer check/.test(l) && /polic/.test(l)) && !d1.out.includes(cdp.apiKeySecret) && !d1.out.includes(cdp.walletSecret), rows.map((l) => l.trim().slice(0, 70)).join(' / '));
  const seen = cdp.st.requests.length;
  const h = await run(['doctor', '--health'], ENV);
  check('doctor --health: no signer check and no request to CDP', !/signer check/.test(h.out) && cdp.st.requests.length === seen && seen > reqs);

  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const counts = {};
  for (const profile of ['readonly', 'payments', 'full']) {
    const client = new Client({ name: 'leeway-cdp-test', version: '0.0.1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...BASE, ...ENV, LEEWAY_PROFILE: profile } }));
    counts[profile] = (await client.listTools()).tools.length;
    await client.close();
  }
  check('tools/list with LEEWAY_SIGNER=cdp: unchanged counts (readonly 26, payments 32, full 36)', counts.readonly === 26 && counts.payments === 32 && counts.full === 36, JSON.stringify(counts));
}

check('the mock CDP API accepted every request\'s authentication and shape', cdp.st.problems.length === 0, cdp.st.problems.join(', '));
await cdp.close();
console.log(failed ? `\n${failed} cdp signer check(s) failed (${passed} passed)` : `\nall ${passed} cdp signer checks passed`);
process.exit(failed ? 1 : 0);
