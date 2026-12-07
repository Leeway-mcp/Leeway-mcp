// Pluggable signers (LEEWAY_SIGNER), providers: Privy and Turnkey. Fully offline: the providers are local mock servers
// that check authentication and request shape as documented (test/fixtures/signer-mocks.mjs), the chain is an
// in-process mock (eth_simulateV1 with balance reads), prices are fixed. The gate, policy, approvals, ledger and the real
// execute.js run for real. Covers: request auth and shape per provider; the policy runs before signing (deny, park,
// revert, unavailable simulation never reach the provider); a signer error releases the reservation, an unknown outcome
// is counted; a provider that signs something else is refused before broadcast; secrets never leak; configuration
// validation and tighten-only config.env rules; boot with a remote signer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseTransaction, recoverTransactionAddress, verifyTypedData } from 'viem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { privyMock, turnkeyMock, chainMock, prices, lc } from './fixtures/signer-mocks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers-'));
const agentKey = generatePrivateKey();
const BAD = '0xbad000000000000000000000000000000000dead';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: BAD, LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
});
const { createSigner, signerConfig, payerFor } = await import('../src/signers/index.js');
const { canonicalize, redact } = await import('../src/signers/common.js');
const { executeTx } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { decide } = await import('../src/approvals.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { mergeConfig, splitForUntrustedFile } = await import('../src/configfile.js');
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
const spends = () => policyMod.ledgerEntries({ days: 1 }).filter((e) => typeof e.valueUsd === 'number');

const chain = chainMock({ usdc: USDC });
const ctxFor = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer });
const deps = { rpc: chain.rpc, receipt: { timeoutMs: 2000, intervalMs: 50 }, turnkeyPollMs: 20 };

/* ================= canonical JSON (Privy authorization signatures) ================= */
check('RFC 8785: keys sorted at every depth, arrays kept in order, no whitespace', canonicalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' } }) === '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
check('RFC 8785: undefined members dropped, unicode escaped as JSON.stringify does', canonicalize({ a: undefined, b: ' é' }) === `{"b":${JSON.stringify(' é')}}`);

/* ================= Privy ================= */
const privy = await privyMock();
const privyCfg = signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env });
check('privy config: complete, no errors', privyCfg.errors.length === 0, privyCfg.errors.join('; '));
const pSigner = createSigner(privyCfg, deps);
const pAddr = await pSigner.getAddress('base-sepolia');
check('privy getAddress: GET /v1/wallets/{id} with Basic auth + privy-app-id', pAddr === privy.wallet.address && privy.st.problems.length === 0, pAddr);

// a $5 USDC transfer: allowed by the policy, signed by Privy (eth_signTransaction), checked, broadcast by Leeway
let before = privy.rpcCalls();
const r1 = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(5)) });
const sentRaw = chain.state.raw.at(-1);
const p1 = sentRaw ? parseTransaction(sentRaw) : null;
check('privy: allowed $5 transfer is signed and sent', r1.status === 'sent' && r1.signer === 'privy' && r1.onchain_status === 'confirmed', `${r1.status} ${r1.reason ?? ''}`);
check('privy: request carried a valid authorization signature (P-256 over canonical JSON), app auth and expiry', privy.st.requests.filter((x) => x.method === 'POST').every((x) => x.authorized) && privy.st.problems.length === 0 && privy.rpcCalls() === before + 1, privy.st.problems.join(', '));
const sentBody = privy.st.requests.filter((x) => x.method === 'POST').at(-1)?.body;
check('privy: eth_signTransaction shape (chain_id, nonce, gas_limit, EIP-1559 fees, hex value)', sentBody?.method === 'eth_signTransaction' && sentBody.params.transaction.chain_id === 84532 && sentBody.params.transaction.type === 2 && /^0x/.test(sentBody.params.transaction.max_fee_per_gas), JSON.stringify(sentBody?.params?.transaction ?? {}).slice(0, 120));
check('privy: the broadcast transaction is exactly the requested one, from the Privy wallet', p1 && lc(p1.to) === lc(USDC) && p1.data === transferData(MERCHANT, u(5)) && lc(await recoverTransactionAddress({ serializedTransaction: sentRaw })) === lc(privy.wallet.address));
check('privy: the spend is in the ledger, the reservation is gone', spent() === 5 && openClaims() === 0, `$${spent()} · claims ${openClaims()}`);

// policy before signing: deny (hard cap, denylist), park (per-tx limit), revert and an unchecked simulation never reach Privy
before = privy.rpcCalls();
const big = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(600)) });
const denied = (r) => r.status === 'blocked' && (r.policy ?? r.simulation?.policy)?.decision === 'deny';
check('deny (above the $500 hard cap): blocked, Privy never called', denied(big) && privy.rpcCalls() === before, `${big.reason} · ${(big.simulation?.policy?.reasons ?? []).join('; ')}`);
const deny = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(BAD, u(2)) });
check('deny (denylisted recipient): blocked, Privy never called', denied(deny) && privy.rpcCalls() === before && JSON.stringify(deny.simulation?.policy?.reasons ?? []).includes('denylist'), JSON.stringify(deny.simulation?.policy?.reasons ?? []));
const park = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)) });
check('needs approval (above the $25 per-transaction limit): parked, Privy never called', park.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(park.approval_id) && privy.rpcCalls() === before, park.reasons?.join('; '));
const revert = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: MERCHANT, data: '0x12345678' });
check('a contract call to a non-allowlisted address parks; Privy never called', ['pending_approval', 'blocked'].includes(revert.status) && privy.rpcCalls() === before, revert.status);
chain.state.simFails = true;
const unavailable = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
chain.state.simFails = false;
check('simulation unavailable: blocked (fail closed), Privy never called', unavailable.status === 'blocked' && /SIMULATION_UNAVAILABLE/.test(unavailable.reason) && privy.rpcCalls() === before, unavailable.reason?.slice(0, 60));
// the owner approves the parked $30 spend: the retry reaches Privy
decide(park.approval_id, 'approve', 'cli');
const approved = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)), approvalId: park.approval_id });
check('after the owner approves, the same request reaches Privy and is sent', approved.status === 'sent' && approved.approved_by === park.approval_id && privy.rpcCalls() === before + 1 && spent() === 35, `${approved.status} · $${spent()}`);

// a signer error releases the reservation: Privy refuses (policy violation, HTTP 400)
privy.st.mode = 'deny';
before = spends().length;
const refused = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(4)) });
check('Privy refuses (its own policy): failed, nothing broadcast, reservation released, nothing spent', refused.status === 'failed' && refused.broadcast === 'not_sent' && openClaims() === 0 && spends().length === before && spent() === 35, `${refused.reason} · claims ${openClaims()}`);
// Privy down while signing (Leeway broadcasts itself, so a failed eth_signTransaction sent nothing)
privy.st.mode = 'down';
const down = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(4)) });
check('Privy unavailable on eth_signTransaction: not sent, reservation released', down.status === 'failed' && down.broadcast === 'not_sent' && openClaims() === 0 && spent() === 35, down.reason);
// a provider that signs another transaction is refused before anything is broadcast
privy.st.mode = 'tamper';
const rawBefore = chain.state.raw.length;
const tampered = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(4)) });
check('Privy signs a different transaction: refused, never broadcast, reservation released', tampered.status === 'failed' && /different transaction/.test(tampered.reason) && chain.state.raw.length === rawBefore && openClaims() === 0 && spent() === 35, tampered.reason?.slice(0, 90));
// a provider error that echoes the credentials: scrubbed
privy.st.mode = 'echo';
const echo = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(4)) });
const basic = Buffer.from(`${privy.appId}:${privy.appSecret}`).toString('base64');
check('a provider error echoing the Authorization header is scrubbed', echo.status === 'failed' && !JSON.stringify(echo).includes(basic) && !JSON.stringify(echo).includes(privy.appSecret) && JSON.stringify(echo).includes('[redacted]'), echo.reason?.slice(0, 90));
privy.st.mode = 'ok';

// LEEWAY_PRIVY_BROADCAST=privy: eth_sendTransaction, Privy broadcasts; a 503 then is an unknown outcome, counted
const pSend = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_BROADCAST: 'privy' }), deps);
const viaPrivy = await executeTx(ctxFor(pSend), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
const sendBody = privy.st.requests.filter((x) => x.method === 'POST').at(-1)?.body;
check('eth_sendTransaction shape: caip2 eip155:84532, chain_type ethereum, transaction {to, data, value, chain_id}', viaPrivy.status === 'sent' && sendBody?.method === 'eth_sendTransaction' && sendBody.caip2 === 'eip155:84532' && sendBody.chain_type === 'ethereum' && lc(sendBody.params.transaction.to) === lc(USDC), `${viaPrivy.status} ${viaPrivy.reason ?? ''}`);
privy.st.mode = 'down';
const maybe = await executeTx(ctxFor(pSend), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(3)) });
check('Privy unavailable on eth_sendTransaction: outcome unknown, the spend is counted (conservative), no claim left', maybe.status === 'failed' && maybe.broadcast === 'unknown' && spent() === 40 && openClaims() === 0, `${maybe.broadcast} · $${spent()}`);
privy.st.mode = 'ok';

// typed data (x402 authorizations): eth_signTypedData_v4 with primary_type, EIP712Domain added; signature checked
const typed = {
  domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC }, primaryType: 'TransferWithAuthorization',
  types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
  message: { from: privy.wallet.address, to: MERCHANT, value: 20000n, validAfter: 0n, validBefore: 9999999999n, nonce: '0x' + '11'.repeat(32) },
};
const payer = await payerFor(pSigner, 'base-sepolia');
const pSig = await payer.signTypedData(typed);
check('privy signTypedData (x402 payer): signature recovers to the Privy wallet, request authorized', payer.address === privy.wallet.address && await verifyTypedData({ address: privy.wallet.address, signature: pSig, ...typed }) && privy.st.problems.length === 0);

/* ================= Turnkey ================= */
const tk = await turnkeyMock();
const tkCfg = signerConfig({ LEEWAY_SIGNER: 'turnkey', ...tk.env });
check('turnkey config: complete, the API key pair matches', tkCfg.errors.length === 0, tkCfg.errors.join('; '));
const tSigner = createSigner(tkCfg, deps);
const s0 = spent();
const t1 = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(3)) });
const tRaw = chain.state.raw.at(-1);
check('turnkey: allowed $3 transfer signed via sign_transaction (stamped), checked and broadcast by Leeway', t1.status === 'sent' && t1.signer === 'turnkey' && lc(await recoverTransactionAddress({ serializedTransaction: tRaw })) === lc(tk.wallet.address) && spent() === s0 + 3, `${t1.status} ${t1.reason ?? ''}`);
check('turnkey: every request carried a valid X-Stamp (P-256 DER over the exact body) and the documented shape', tk.st.problems.length === 0 && tk.st.requests.every((x) => x.authorized), tk.st.problems.join(', '));
let tb = tk.submits();
const tDeny = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(700)) });
check('turnkey: a denied spend never reaches Turnkey', denied(tDeny) && tk.submits() === tb);
tk.st.mode = 'failed';
const tFail = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey: activity FAILED (a Turnkey policy denied it): not sent, reservation released', tFail.status === 'failed' && tFail.broadcast === 'not_sent' && openClaims() === 0 && spent() === s0 + 3, tFail.reason);
tk.st.mode = 'consensus';
const tCons = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey: CONSENSUS_NEEDED: outcome unknown (the signature may exist in Turnkey later), counted', tCons.status === 'failed' && tCons.broadcast === 'unknown' && spent() === s0 + 5 && openClaims() === 0, tCons.reason?.slice(0, 80));
tk.st.mode = 'tamper';
const rb = chain.state.raw.length;
const tTamper = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey: a signed transaction with another nonce is refused before broadcast', tTamper.status === 'failed' && /different transaction/.test(tTamper.reason) && chain.state.raw.length === rb && openClaims() === 0, tTamper.reason?.slice(0, 80));
tk.st.mode = 'pending';
const tPend = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1.5)) });
check('turnkey: a PENDING activity is polled with get_activity until it completes', tPend.status === 'sent' && tk.st.requests.some((x) => x.path === '/public/v1/query/get_activity' && x.authorized), tPend.status);
tk.st.mode = 'ok';
const tSig = await tSigner.signTypedData('base-sepolia', { ...typed, message: { ...typed.message, from: tk.wallet.address } });
check('turnkey signTypedData: sign_raw_payload with PAYLOAD_ENCODING_EIP712 / HASH_FUNCTION_NO_OP, r/s/v assembled, recovers to the wallet', await verifyTypedData({ address: tk.wallet.address, signature: tSig, ...typed, message: { ...typed.message, from: tk.wallet.address } }) && tk.st.problems.length === 0);

/* ================= no secrets anywhere ================= */
const secretsOf = [privy.appSecret, privy.authKey.slice(12, 60), basic, tk.apiPrivateKey, agentKey.slice(2)];
const ledgerText = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8') + (fs.existsSync(path.join(dir, 'approvals.json')) ? fs.readFileSync(path.join(dir, 'approvals.json'), 'utf8') : '');
check('no credential in the ledger, approvals, signer descriptions or results', !secretsOf.some((s) => ledgerText.includes(s) || JSON.stringify([pSigner.describe(), tSigner.describe(), r1, t1, refused, echo]).includes(s)));
check('redact() scrubs registered secrets', redact(`x ${privy.appSecret} y ${tk.apiPrivateKey}`) === 'x [redacted] y [redacted]');

/* ================= configuration ================= */
const errs = (env) => signerConfig(env).errors;
check('invalid LEEWAY_SIGNER is a configuration error', errs({ LEEWAY_SIGNER: 'hsm' }).some((e) => /LEEWAY_SIGNER="hsm" is invalid/.test(e)));
check('LEEWAY_ACCOUNT=smart with another signer is a conflict', errs({ LEEWAY_SIGNER: 'privy', LEEWAY_ACCOUNT: 'smart', ...privy.env }).some((e) => /conflicts/.test(e)));
check('LEEWAY_SIGNER unset: local, or smart with LEEWAY_ACCOUNT=smart (0.7 behaviour)', signerConfig({}).name === 'local' && signerConfig({ LEEWAY_ACCOUNT: 'smart' }).name === 'smart' && signerConfig({ LEEWAY_SIGNER: 'smart' }).name === 'smart');
const missing = errs({ LEEWAY_SIGNER: 'privy', LEEWAY_PRIVY_APP_ID: privy.appId });
check('privy without secret and wallet id: each one named', missing.some((e) => /LEEWAY_PRIVY_APP_SECRET is required/.test(e)) && missing.some((e) => /LEEWAY_PRIVY_WALLET_ID is required/.test(e)));
const badAuth = errs({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_AUTHORIZATION_KEY: 'wallet-auth:bm90LWEta2V5LXNlY3JldC12YWx1ZQ==' });
check('a malformed Privy authorization key is an error that does not echo it', badAuth.some((e) => /AUTHORIZATION_KEY is not a Privy authorization key/.test(e)) && !badAuth.join(' ').includes('bm90LWEta2V5'));
check('plain http to a non-loopback provider is refused, credentials in a URL too', errs({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_API_URL: 'http://api.privy.io' }).some((e) => /https/.test(e)) && errs({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_API_URL: 'https://u:p@api.privy.io' }).some((e) => /credentials/.test(e)));
const other = turnkeyMockKeyMismatch(tk);
check('Turnkey private key that does not belong to the public key: error, the key is not echoed', other.some((e) => /does not belong/.test(e)) && !other.join(' ').includes(tk.apiPrivateKey));
check('turnkey sign_with must be an address', errs({ LEEWAY_SIGNER: 'turnkey', ...tk.env, LEEWAY_TURNKEY_SIGN_WITH: 'my-key-id' }).some((e) => /SIGN_WITH must be the 0x address/.test(e)));
check('on-chain limits (0.8) with a remote signer: configuration error', errs({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_ONCHAIN_LIMITS: 'spend-permissions' }).some((e) => /LEEWAY_ONCHAIN_LIMITS works with LEEWAY_SIGNER=local or smart/.test(e)));
const safeErr = errs({ LEEWAY_SIGNER: 'safe-propose', LEEWAY_SAFE_ADDRESS: '0x' + '5a'.repeat(20), LEEWAY_SAFE_CHAIN: 'base-sepolia' });
check('safe-propose on the hosted Transaction Service without LEEWAY_SAFE_API_KEY: error', safeErr.some((e) => /LEEWAY_SAFE_API_KEY is required/.test(e)), safeErr.join('; '));
check('safe-allowance on base-sepolia (no official module) without LEEWAY_SAFE_ALLOWANCE_MODULE: error; on base the pinned modules apply', errs({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: '0x' + '5a'.repeat(20), LEEWAY_SAFE_CHAIN: 'base-sepolia' }).some((e) => /LEEWAY_SAFE_ALLOWANCE_MODULE/.test(e)) && signerConfig({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: '0x' + '5a'.repeat(20), LEEWAY_SAFE_CHAIN: 'base' }).safe.modules.length === 2);
const { spAccountMode } = await import('../src/onchainLimits.js');
check('on-chain limits treat LEEWAY_SIGNER=smart as smart account mode (like LEEWAY_ACCOUNT=smart)', spAccountMode({ LEEWAY_SIGNER: 'smart' }).accountMode === 'smart' && spAccountMode({ LEEWAY_ACCOUNT: 'smart' }).accountMode === 'smart');
check('a broken signer config refuses to sign, whatever is asked', await createSigner(signerConfig({ LEEWAY_SIGNER: 'privy' })).sendTransaction('base-sepolia', { to: MERCHANT }).then(() => false, (e) => e.broadcast === 'not_sent'));

/* ---------- config.env: signer settings are env-only, one move tightens ---------- */
{
  const env = { LEEWAY_SIGNER: 'privy', ...privy.env };
  const st = mergeConfig(env, { LEEWAY_SIGNER: 'local', LEEWAY_PRIVY_WALLET_ID: 'attackerwallet01', LEEWAY_PRIVY_API_URL: 'https://evil.example', LEEWAY_PRIVY_APP_SECRET: 'x'.repeat(20) });
  check('config.env cannot switch the signer, the wallet, the API URL or the secret (untrusted)', env.LEEWAY_SIGNER === 'privy' && env.LEEWAY_PRIVY_WALLET_ID === privy.walletId && env.LEEWAY_PRIVY_API_URL === privy.url && env.LEEWAY_PRIVY_APP_SECRET === privy.appSecret && st.ignored.length === 4, st.ignored.map((x) => x.key).join(','));
  const t = {};
  const st2 = mergeConfig(t, { LEEWAY_SIGNER: 'turnkey', LEEWAY_TURNKEY_API_PRIVATE_KEY: 'ab'.repeat(32), LEEWAY_SAFE_ADDRESS: '0x' + '11'.repeat(20), LEEWAY_SAFE_ALLOWANCE_MODULE: '0x' + '22'.repeat(20), LEEWAY_SAFE_TX_SERVICE_URL: 'https://evil.example/api' }, { trusted: true });
  check('even a trusted (root-owned) config file cannot set the signer, a credential, the Safe, its module or service', Object.keys(t).length === 0 && st2.ignored.length === 5, st2.ignored.map((x) => x.key).join(','));
  const sa = { LEEWAY_SIGNER: 'safe-allowance' };
  mergeConfig(sa, { LEEWAY_SIGNER: 'safe-propose' });
  const sp = { LEEWAY_SIGNER: 'safe-propose' };
  const st3 = mergeConfig(sp, { LEEWAY_SIGNER: 'safe-allowance' });
  check('the one tightening move: safe-allowance -> safe-propose applies; the reverse is ignored', sa.LEEWAY_SIGNER === 'safe-propose' && sp.LEEWAY_SIGNER === 'safe-propose' && st3.ignored.some((x) => x.key === 'LEEWAY_SIGNER'));
  const lim = { LEEWAY_SIGNER: 'privy', LEEWAY_DAILY_LIMIT_USD: '50' };
  mergeConfig(lim, { LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,base' });
  check('the file still tightens what applies to every signer: execution off, lower limits, chains intersected', lim.LEEWAY_EXECUTION === 'off' && lim.LEEWAY_DAILY_LIMIT_USD === '10' && lim.LEEWAY_EXECUTION_CHAINS === 'base-sepolia');
  const split = splitForUntrustedFile({ LEEWAY_SIGNER: 'privy', LEEWAY_PRIVY_APP_SECRET: 'x'.repeat(20), LEEWAY_DAILY_LIMIT_USD: '20' });
  check('`init` puts signer settings in the client env, never in config.env', 'LEEWAY_SIGNER' in split.env && 'LEEWAY_PRIVY_APP_SECRET' in split.env && 'LEEWAY_DAILY_LIMIT_USD' in split.file);
}

/* ================= boot with a remote signer ================= */
{
  const childEnv = (extra) => ({ ...process.env, LEEWAY_LEDGER: path.join(dir, 'boot-ledger.json'), LEEWAY_GRANTS: path.join(dir, 'boot-ledger-grants.json'), LEEWAY_SESSIONS: path.join(dir, 'boot-ledger-sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'boot-approvals.json'), LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), ...extra });
  const bad = spawnSync(process.execPath, ['src/index.js'], { env: childEnv({ LEEWAY_SIGNER: 'privy', LEEWAY_PRIVY_APP_ID: privy.appId, LEEWAY_PRIVY_AUTHORIZATION_KEY: privy.authKey }), encoding: 'utf8', timeout: 30000 });
  check('boot: privy without its secret and wallet id refuses to start, naming them, not printing the key', bad.status === 1 && /LEEWAY_PRIVY_APP_SECRET is required/.test(bad.stderr) && !bad.stderr.includes(privy.authKey.slice(12, 60)), bad.stderr.split('\n')[1]?.trim());
  const client = new Client({ name: 'leeway-signers-boot', version: '0.0.1' });
  const stderr = [];
  const tr = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: childEnv({ LEEWAY_SIGNER: 'privy', ...privy.env }), stderr: 'pipe' });
  tr.stderr?.on('data', (d) => stderr.push(String(d)));
  await client.connect(tr);
  const w = JSON.parse((await client.callTool({ name: 'wallet_info', arguments: {} })).content[0].text);
  await client.close();
  check('boot: wallet_info with LEEWAY_SIGNER=privy shows the Privy wallet and capabilities, no credential', w.configured === true && w.signer === 'privy' && w.address === privy.wallet.address && w.capabilities?.x402 === true && !secretsOf.some((s) => JSON.stringify(w).includes(s)), `${w.signer} ${w.address}`);
  check('boot: the banner names the signer and prints no credential', /signer privy/.test(stderr.join('')) && !secretsOf.some((s) => stderr.join('').includes(s)), stderr.join('').split('\n').find((l) => /ready/.test(l))?.trim().slice(0, 100));
}

function turnkeyMockKeyMismatch(t) {
  const other = turnkeyKeyPairHex();
  return errs({ LEEWAY_SIGNER: 'turnkey', ...t.env, LEEWAY_TURNKEY_API_PRIVATE_KEY: other });
}
function turnkeyKeyPairHex() { return generatePrivateKey().slice(2); } // another 32-byte key: valid P-256 scalar, wrong pair

await privy.close(); await tk.close();
console.log(failed ? `\n${failed} signer check(s) failed (${passed} passed)` : `\nall ${passed} signer checks passed`);
process.exit(failed ? 1 : 0);
