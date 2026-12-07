#!/usr/bin/env node
// Signer E2E harness: record and replay the pluggable signers against their providers (docs/design/signers-e2e.md).
//
//   node test/signers-e2e/run.mjs                  replay (offline, part of npm test): every cassette under fixtures/;
//                                                  a live-recorded cassette under fixtures/live/ is preferred when present
//   node test/signers-e2e/run.mjs --record=mock    re-record fixtures/*.json from the mock providers that follow the
//                                                  documented APIs (test/fixtures/signer-mocks.mjs)
//   node test/signers-e2e/run.mjs --record         record against the live testnet providers named by LEEWAY_E2E_* (the
//                                                  owner's accounts, docs/E2E-SIGNERS.md); writes fixtures/live/*.json and
//                                                  evidence/*.json. Refuses mainnets. Spends testnet funds only.
//   --provider privy|turnkey|cdp|safe-allowance|safe-propose      --only <scenario id>      --list
//
// The cdp cassettes under fixtures/ are synthetic: recorded from the mock CDP API that follows CDP's documentation and
// OpenAPI spec (read 2026-12-06), not from CDP itself. Each one says so in its `source` field until the owner's live run
// writes fixtures/live/cdp-*.json.
//
// The gate, policy, reservation, ledger and execute.js run for real in every mode: only the provider HTTP and the chain
// JSON-RPC are recorded or replayed (cassette.mjs). Scenarios per provider: happy path, provider timeout, a mismatched
// signed transaction, a rejected request (policy, rate limit, expired key), a nonce race, Safe Transaction Service lag.
// The fault scenarios replay the happy-path cassette with a fault injected at the transport, so once the owner has
// recorded live cassettes they run against real provider answers too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { parseTransaction, recoverTransactionAddress, toEventSelector } from 'viem';
import { privyMock, turnkeyMock, cdpMock, chainMock, safeServiceMock, prices, lc, ZERO } from '../fixtures/signer-mocks.mjs';
import { recorder, replayer, loadCassette, sha256File } from './cassette.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, 'fixtures');
const LIVE_FIXTURES = path.join(FIXTURES, 'live');
const EVIDENCE = path.join(here, 'evidence');
const args = process.argv.slice(2);
const flag = (k) => { const i = args.findIndex((a) => a === k || a.startsWith(`${k}=`)); return i < 0 ? null : args[i].includes('=') ? args[i].slice(k.length + 1) : args[i + 1] ?? ''; };
const recordArg = args.find((a) => a === '--record' || a.startsWith('--record='));
const MODE = !recordArg ? 'replay' : recordArg === '--record' ? 'live' : recordArg.slice('--record='.length);
if (!['replay', 'mock', 'live'].includes(MODE)) { console.error('usage: run.mjs [--record[=mock]] [--provider <name>] [--only <id>] [--list]'); process.exit(2); }
const ONLY_PROVIDER = flag('--provider'), ONLY = flag('--only');

/* ---------------- process environment: every store in a temp dir, never the owner's ~/.leeway-mcp ---------------- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers-e2e-'));
// one fixed local key for the Safe delegate / proposer and the chain fallback in mock and replay mode (cassettes are
// then stable); the live run uses LEEWAY_E2E_KEY
const E2E_LOCAL_KEY = '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e';
const E2E = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('LEEWAY_E2E_')));
const agentKey = MODE === 'live' ? String(E2E.LEEWAY_E2E_KEY || '').trim() : E2E_LOCAL_KEY;
const BAD = '0xbad000000000000000000000000000000000dead';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia,sepolia,polygon-amoy', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  // one ledger for every scenario of a run: the daily budget must hold every happy path and every counted unknown outcome
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '400', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: BAD, LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
  LEEWAY_SANCTIONS: 'on', LEEWAY_SANCTIONS_FILE: '',
});
for (const k of Object.keys(process.env)) if (/^LEEWAY_(SAFE_|PRIVY_|TURNKEY_|CDP_|IDEMPOTENCY$|ONCHAIN_LIMITS|AGENTS|APPROVERS|QUORUM|POLICY_FILE|RADAR)/.test(k)) delete process.env[k];
const { createSigner, signerConfig, payerFor } = await import('../../src/signers/index.js');
const { registerSecret } = await import('../../src/signers/common.js');
const { executeTx } = await import('../../src/execute.js');
const { withIdempotency, toolScope, idempotencyDir } = await import('../../src/idempotency.js');
const policyMod = await import('../../src/policy.js');
const { contractCallCheck } = await import('../../src/contracts.js');
const data = await import('../../src/data.js');
const { CHAINS, X402_USDC } = data;
const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')).version;

/* ---------------- helpers ---------------- */
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`  ${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + BigInt(amount).toString(16).padStart(64, '0');
const claimsFile = path.join(dir, 'ledger.claims.json');
const openClaims = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims.filter((c) => c.until > Date.now()).length; } catch { return 0; } };
const spent = () => policyMod.report({}).spentUsd;
const ledgerLines = () => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const counting = (rpc) => { const calls = []; const f = async (chain, method, params) => { calls.push(method); return rpc(chain, method, params); }; f.calls = calls; return f; };
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tamperHex = (hex) => { const i = Math.floor(hex.length / 2); const c = hex[i]; return hex.slice(0, i) + (c === 'f' ? '0' : (parseInt(c, 16) + 1).toString(16)) + hex.slice(i + 1); };
const EXEC_OK = toEventSelector('ExecutionSuccess(bytes32,uint256)');
const SAFE = '0x5afe00000000000000000000000000000000cafe';
const MODULE = '0xa11a000000000000000000000000000000000a11';
const MERCHANT = '0x2222222222222222222222222222222222222222';

/* ---------------- live configuration (owner accounts; docs/E2E-SIGNERS.md) ---------------- */
const live = {
  privy: E2E.LEEWAY_E2E_PRIVY_APP_ID ? { LEEWAY_PRIVY_APP_ID: E2E.LEEWAY_E2E_PRIVY_APP_ID, LEEWAY_PRIVY_APP_SECRET: E2E.LEEWAY_E2E_PRIVY_APP_SECRET, LEEWAY_PRIVY_WALLET_ID: E2E.LEEWAY_E2E_PRIVY_WALLET_ID, LEEWAY_PRIVY_AUTHORIZATION_KEY: E2E.LEEWAY_E2E_PRIVY_AUTHORIZATION_KEY ?? '' } : null,
  cdp: E2E.LEEWAY_E2E_CDP_API_KEY_ID ? { LEEWAY_CDP_API_KEY_ID: E2E.LEEWAY_E2E_CDP_API_KEY_ID, LEEWAY_CDP_API_KEY_SECRET: E2E.LEEWAY_E2E_CDP_API_KEY_SECRET, LEEWAY_CDP_WALLET_SECRET: E2E.LEEWAY_E2E_CDP_WALLET_SECRET, LEEWAY_CDP_ACCOUNT: E2E.LEEWAY_E2E_CDP_ACCOUNT } : null,
  turnkey: E2E.LEEWAY_E2E_TURNKEY_ORGANIZATION_ID ? { LEEWAY_TURNKEY_ORGANIZATION_ID: E2E.LEEWAY_E2E_TURNKEY_ORGANIZATION_ID, LEEWAY_TURNKEY_API_PUBLIC_KEY: E2E.LEEWAY_E2E_TURNKEY_API_PUBLIC_KEY, LEEWAY_TURNKEY_API_PRIVATE_KEY: E2E.LEEWAY_E2E_TURNKEY_API_PRIVATE_KEY, LEEWAY_TURNKEY_SIGN_WITH: E2E.LEEWAY_E2E_TURNKEY_SIGN_WITH } : null,
  'safe-allowance': E2E.LEEWAY_E2E_SAFE_ALLOWANCE_ADDRESS ? { LEEWAY_SAFE_ADDRESS: E2E.LEEWAY_E2E_SAFE_ALLOWANCE_ADDRESS, LEEWAY_SAFE_CHAIN: E2E.LEEWAY_E2E_SAFE_ALLOWANCE_CHAIN || 'sepolia', ...(E2E.LEEWAY_E2E_SAFE_ALLOWANCE_MODULE && { LEEWAY_SAFE_ALLOWANCE_MODULE: E2E.LEEWAY_E2E_SAFE_ALLOWANCE_MODULE }) } : null,
  'safe-propose': E2E.LEEWAY_E2E_SAFE_PROPOSE_ADDRESS ? { LEEWAY_SAFE_ADDRESS: E2E.LEEWAY_E2E_SAFE_PROPOSE_ADDRESS, LEEWAY_SAFE_CHAIN: E2E.LEEWAY_E2E_SAFE_PROPOSE_CHAIN || 'base-sepolia', LEEWAY_SAFE_API_KEY: E2E.LEEWAY_E2E_SAFE_API_KEY ?? '', ...(E2E.LEEWAY_E2E_SAFE_TX_SERVICE_URL && { LEEWAY_SAFE_TX_SERVICE_URL: E2E.LEEWAY_E2E_SAFE_TX_SERVICE_URL }) } : null,
  recipient: String(E2E.LEEWAY_E2E_RECIPIENT || '').trim(),
  usdc: Number(E2E.LEEWAY_E2E_AMOUNT_USDC || '0.001'),
  eth: Number(E2E.LEEWAY_E2E_AMOUNT_ETH || '0.0001'),
  chain: E2E.LEEWAY_E2E_CHAIN || 'base-sepolia',
};
for (const v of [E2E.LEEWAY_E2E_PRIVY_APP_SECRET, E2E.LEEWAY_E2E_PRIVY_AUTHORIZATION_KEY, E2E.LEEWAY_E2E_TURNKEY_API_PRIVATE_KEY, E2E.LEEWAY_E2E_SAFE_API_KEY, E2E.LEEWAY_E2E_CDP_API_KEY_SECRET, E2E.LEEWAY_E2E_CDP_WALLET_SECRET, E2E.LEEWAY_E2E_KEY]) if (v) registerSecret(String(v).replace(/^wallet-auth:/, ''));
const liveRpc = E2E.LEEWAY_E2E_RPC_URL
  ? async (chain, method, params = []) => {
    const r = await fetch(E2E.LEEWAY_E2E_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    if (j.error) throw Object.assign(new Error(`RPC error: ${j.error.message}`), { code: j.error.code, data: j.error.data });
    return j.result;
  }
  : data.rpc;

/* ---------------- scenarios ---------------- */
// A scenario runs with h = { mode, chain, usdc, recipient, amountUsdc, amountEth, chainState (mock state, replay and
// mock only), rpc, fetch, deps, signer(extraEnv), ctx(signer), mockMode(name), svc (mock Safe service in mock mode) }.
const SCENARIOS = [
  /* ----- Privy ----- */
  {
    id: 'privy-happy', provider: 'privy', live: true, title: 'eth_signTransaction: Privy signs, Leeway checks and broadcasts',
    async run(h) {
      const s = h.signer();
      const from = await s.getAddress(h.chain);
      const before = spent(), raws = h.rpc.calls.filter((m) => m === 'eth_sendRawTransaction').length;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('sent and confirmed through Privy, Leeway broadcast it', r.status === 'sent' && r.signer === 'privy' && ['confirmed', 'pending'].includes(r.onchain_status) && h.rpc.calls.filter((m) => m === 'eth_sendRawTransaction').length === raws + 1, `${r.status} ${r.reason ?? ''} ${r.onchain_status ?? ''}`);
      check('the spend is recorded, no reservation left', spent() > before && openClaims() === 0, `$${spent() - before}`);
      h.evidence({ account: from, hash: r.hash, explorer: r.explorer, onchain_status: r.onchain_status, value_usd: r.value_usd });
    },
  },
  {
    id: 'privy-send-happy', provider: 'privy', live: true, env: { LEEWAY_PRIVY_BROADCAST: 'privy' }, title: 'eth_sendTransaction: Privy fills nonce and gas and broadcasts',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('sent through Privy (eth_sendTransaction), hash returned', r.status === 'sent' && /^0x[0-9a-f]{64}$/i.test(String(r.hash)) && !h.rpc.calls.includes('eth_sendRawTransaction'), `${r.status} ${r.reason ?? ''}`);
      check('the spend is recorded, no reservation left', spent() > before && openClaims() === 0);
      h.evidence({ account: await s.getAddress(h.chain), hash: r.hash, explorer: r.explorer, onchain_status: r.onchain_status, value_usd: r.value_usd });
    },
  },
  {
    id: 'privy-typed-data', provider: 'privy', live: true, title: 'eth_signTypedData_v4 (x402 payer): the signature recovers to the wallet',
    async run(h) {
      const s = h.signer();
      const payer = await payerFor(s, h.chain);
      const typed = { domain: { name: 'USDC', version: '2', chainId: CHAINS[h.chain].id, verifyingContract: h.usdc }, primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, message: { from: payer.address, to: h.recipient, value: 1n, validAfter: 0n, validBefore: 1n, nonce: '0x' + '11'.repeat(32) } };
      const sig = await payer.signTypedData(typed);
      check('a typed-data signature came back and recovers to the Privy wallet (checked by the signer before it is returned)', /^0x[0-9a-f]{130}$/i.test(sig), sig.slice(0, 20));
      h.evidence({ account: payer.address, note: 'validBefore=1: this authorization expired in 1970 and can never be settled' });
    },
  },
  {
    id: 'privy-rejected', provider: 'privy', mock: 'deny', title: 'Privy refuses (policy_violation, HTTP 400): nothing broadcast, reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent, the provider code is named, nothing spent, no claim', r.status === 'failed' && r.broadcast === 'not_sent' && /policy_violation|Policy violation/.test(r.reason) && spent() === before && openClaims() === 0 && !h.rpc.calls.includes('eth_sendRawTransaction'), r.reason?.slice(0, 100));
    },
  },
  {
    id: 'privy-ratelimited', provider: 'privy', mock: 'ratelimit', title: 'Privy rate limit (HTTP 429, no Retry-After): not sent, reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent and a rate-limit reason', r.status === 'failed' && r.broadcast === 'not_sent' && /rate-limited/.test(r.reason) && spent() === before && openClaims() === 0, r.reason?.slice(0, 100));
    },
  },
  {
    id: 'privy-timeout', provider: 'privy', replayOf: 'privy-happy', faults: { timeout: (r) => r.method === 'POST' && r.path.endsWith('/rpc') }, title: 'Privy does not answer eth_signTransaction: not sent (Leeway broadcasts itself), reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('timeout on eth_signTransaction: failed, not_sent, nothing broadcast, nothing spent', r.status === 'failed' && r.broadcast === 'not_sent' && /did not answer|timeout/.test(r.reason) && spent() === before && openClaims() === 0 && !h.rpc.calls.includes('eth_sendRawTransaction'), r.reason?.slice(0, 100));
    },
  },
  {
    id: 'privy-send-timeout', provider: 'privy', replayOf: 'privy-send-happy', env: { LEEWAY_PRIVY_BROADCAST: 'privy' }, faults: { timeout: (r) => r.method === 'POST' && r.path.endsWith('/rpc') }, title: 'Privy does not answer eth_sendTransaction: outcome unknown, the spend stays counted',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('timeout on eth_sendTransaction: failed with broadcast unknown, counted (conservative), no claim left', r.status === 'failed' && r.broadcast === 'unknown' && spent() > before && openClaims() === 0, `${r.broadcast} · ${r.reason?.slice(0, 80)}`);
    },
  },
  {
    id: 'privy-mismatch', provider: 'privy', replayOf: 'privy-happy', faults: { mutate: (x) => { if (x.response?.data?.signed_transaction) x.response.data.signed_transaction = tamperHex(x.response.data.signed_transaction); return x; } }, title: 'Privy returns a different signed transaction: refused before broadcast',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('refused: the signed bytes differ from the request (or do not parse), nothing broadcast, reservation released', r.status === 'failed' && r.broadcast === 'not_sent' && /different transaction|does not parse/.test(r.reason) && !h.rpc.calls.includes('eth_sendRawTransaction') && spent() === before && openClaims() === 0, r.reason?.slice(0, 110));
    },
  },
  {
    id: 'privy-nonce-race', provider: 'privy', setup: (st) => { st.trackNonces = true; }, title: 'two parallel spends read the same nonce: the node accepts one, the other is released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const [a, b] = await Promise.all([1, 2].map((i) => executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) })));
      const sent = [a, b].filter((r) => r.status === 'sent'), lost = [a, b].filter((r) => r.status === 'failed');
      check('one sent, one refused by the node (nonce too low) with not_sent', sent.length === 1 && lost.length === 1 && lost[0].broadcast === 'not_sent' && /nonce too low|did not accept/.test(lost[0].reason), `${a.status}/${b.status} · ${lost[0]?.reason?.slice(0, 80)}`);
      check('exactly one spend counted, no claim left', Math.abs(spent() - before - (sent[0]?.value_usd ?? 0)) < 1e-9 && openClaims() === 0, `$${spent() - before}`);
    },
  },

  /* ----- Turnkey ----- */
  {
    id: 'turnkey-happy', provider: 'turnkey', live: true, title: 'sign_transaction (stamped): Turnkey signs, Leeway checks and broadcasts',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('sent and confirmed through Turnkey, Leeway broadcast it', r.status === 'sent' && r.signer === 'turnkey' && h.rpc.calls.includes('eth_sendRawTransaction'), `${r.status} ${r.reason ?? ''}`);
      check('the spend is recorded, no reservation left', spent() > before && openClaims() === 0);
      h.evidence({ account: await s.getAddress(h.chain), hash: r.hash, explorer: r.explorer, onchain_status: r.onchain_status, value_usd: r.value_usd });
    },
  },
  {
    id: 'turnkey-typed-data', provider: 'turnkey', live: true, title: 'sign_raw_payload (PAYLOAD_ENCODING_EIP712, HASH_FUNCTION_NO_OP): r/s/v assembled, recovers to the account',
    async run(h) {
      const s = h.signer();
      const payer = await payerFor(s, h.chain);
      const typed = { domain: { name: 'USDC', version: '2', chainId: CHAINS[h.chain].id, verifyingContract: h.usdc }, primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, message: { from: payer.address, to: h.recipient, value: 1n, validAfter: 0n, validBefore: 1n, nonce: '0x' + '22'.repeat(32) } };
      const sig = await payer.signTypedData(typed);
      check('a typed-data signature came back and recovers to the Turnkey account', /^0x[0-9a-f]{130}$/i.test(sig));
      h.evidence({ account: payer.address, note: 'validBefore=1: this authorization expired in 1970 and can never be settled' });
    },
  },
  {
    id: 'turnkey-nested', provider: 'turnkey', mock: 'nested', title: 'the result nested as the reference example shows (activity.result.activity.result): read',
    async run(h) {
      const s = h.signer();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('sent: both documented result nestings are read', r.status === 'sent', `${r.status} ${r.reason ?? ''}`);
    },
  },
  {
    id: 'turnkey-rejected', provider: 'turnkey', mock: 'rejected', title: 'ACTIVITY_STATUS_REJECTED (an approver rejected it): not sent, reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent, the rejection named, nothing spent', r.status === 'failed' && r.broadcast === 'not_sent' && /rejected/.test(r.reason) && spent() === before && openClaims() === 0, r.reason?.slice(0, 100));
    },
  },
  {
    id: 'turnkey-failed', provider: 'turnkey', mock: 'failed', title: 'ACTIVITY_STATUS_FAILED (a Turnkey policy denied it): not sent, reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent, nothing spent', r.status === 'failed' && r.broadcast === 'not_sent' && /did not sign/.test(r.reason) && spent() === before && openClaims() === 0, r.reason?.slice(0, 100));
    },
  },
  {
    id: 'turnkey-invalid', provider: 'turnkey', mock: 'invalid', title: 'HTTP 400 with the gRPC error envelope: turnkeyErrorCode surfaces, not sent',
    async run(h) {
      const s = h.signer();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent and the code REQUEST_INVALID in the reason', r.status === 'failed' && r.broadcast === 'not_sent' && /REQUEST_INVALID/.test(r.reason) && openClaims() === 0, r.reason?.slice(0, 120));
    },
  },
  {
    id: 'turnkey-authenticators', provider: 'turnkey', mock: 'authenticators', title: 'ACTIVITY_STATUS_AUTHENTICATORS_NEEDED: a human in Turnkey decides later, outcome unknown, counted',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with broadcast unknown and the spend counted (the signature may exist in Turnkey later)', r.status === 'failed' && r.broadcast === 'unknown' && /needs a human/.test(r.reason) && spent() > before && openClaims() === 0, `${r.broadcast} · ${r.reason?.slice(0, 80)}`);
    },
  },
  {
    id: 'turnkey-timeout', provider: 'turnkey', replayOf: 'turnkey-happy', faults: { timeout: (r) => r.path.endsWith('/submit/sign_transaction') }, title: 'Turnkey does not answer the submit: the activity may exist, outcome unknown, counted',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('timeout on sign_transaction: failed with broadcast unknown, counted, nothing broadcast by Leeway', r.status === 'failed' && r.broadcast === 'unknown' && spent() > before && openClaims() === 0 && !h.rpc.calls.includes('eth_sendRawTransaction'), `${r.broadcast} · ${r.reason?.slice(0, 80)}`);
    },
  },
  {
    id: 'turnkey-mismatch', provider: 'turnkey', replayOf: 'turnkey-happy', faults: { mutate: (x) => { const res = x.response?.activity?.result; const t = res?.signTransactionResult ?? res?.activity?.result?.signTransactionResult; if (t?.signedTransaction) t.signedTransaction = tamperHex(t.signedTransaction); return x; } }, title: 'Turnkey returns a different signed transaction: refused before broadcast',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('refused: the signed bytes differ from the request (or do not parse), nothing broadcast, reservation released', r.status === 'failed' && r.broadcast === 'not_sent' && /different transaction|does not parse/.test(r.reason) && !h.rpc.calls.includes('eth_sendRawTransaction') && spent() === before && openClaims() === 0, r.reason?.slice(0, 110));
    },
  },

  /* ----- Coinbase Developer Platform Server Wallet v2 (preview; cassettes synthetic from the docs until the live run) ----- */
  {
    id: 'cdp-happy', provider: 'cdp', live: true, title: 'sign/transaction: CDP signs, Leeway checks and broadcasts',
    async run(h) {
      const s = h.signer();
      const before = spent(), raws = h.rpc.calls.filter((m) => m === 'eth_sendRawTransaction').length;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('sent through CDP, Leeway checked the signed bytes and broadcast them', r.status === 'sent' && r.signer === 'cdp' && h.rpc.calls.filter((m) => m === 'eth_sendRawTransaction').length === raws + 1, `${r.status} ${r.reason ?? ''}`);
      check('the spend is recorded, no reservation left', spent() > before && openClaims() === 0);
      h.evidence({ account: await s.getAddress(h.chain), hash: r.hash, explorer: r.explorer, onchain_status: r.onchain_status, value_usd: r.value_usd });
    },
  },
  {
    id: 'cdp-send-happy', provider: 'cdp', live: true, env: { LEEWAY_CDP_BROADCAST: 'cdp' }, title: 'send/transaction: CDP fills nonce and gas and broadcasts',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('sent through CDP (send/transaction), hash returned, Leeway broadcast nothing itself', r.status === 'sent' && /^0x[0-9a-f]{64}$/i.test(String(r.hash)) && !h.rpc.calls.includes('eth_sendRawTransaction'), `${r.status} ${r.reason ?? ''}`);
      check('the spend is recorded, no reservation left', spent() > before && openClaims() === 0);
      h.evidence({ account: await s.getAddress(h.chain), hash: r.hash, explorer: r.explorer, onchain_status: r.onchain_status, value_usd: r.value_usd });
    },
  },
  {
    id: 'cdp-typed-data', provider: 'cdp', live: true, title: 'sign/typed-data (x402 payer): the signature recovers to the account',
    async run(h) {
      const s = h.signer();
      const payer = await payerFor(s, h.chain);
      const typed = { domain: { name: 'USDC', version: '2', chainId: CHAINS[h.chain].id, verifyingContract: h.usdc }, primaryType: 'TransferWithAuthorization', types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, message: { from: payer.address, to: h.recipient, value: 1n, validAfter: 0n, validBefore: 1n, nonce: '0x' + '44'.repeat(32) } };
      const sig = await payer.signTypedData(typed);
      check('a typed-data signature came back and recovers to the CDP account', /^0x[0-9a-f]{130}$/i.test(sig), sig.slice(0, 20));
      h.evidence({ account: payer.address, note: 'validBefore=1: this authorization expired in 1970 and can never be settled' });
    },
  },
  {
    id: 'cdp-idempotent', provider: 'cdp', live: true, env: { LEEWAY_CDP_BROADCAST: 'cdp' }, title: 'Leeway idempotency key -> X-Idempotency-Key: a replay never sends twice, even when Leeway lost its record',
    async run(h) {
      const keys = [];
      const s = h.signer({}, { fetch: (url, init = {}) => { if (String(init.method ?? 'GET').toUpperCase() === 'POST') keys.push(init.headers?.['X-Idempotency-Key']); return h.fetch(url, init); } });
      const call = { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) };
      const keyed = (key) => withIdempotency({ key, scope: toolScope(null), tool: 'send_transaction', params: { ...call, value: '0' } }, () => executeTx(h.ctx(s), call));
      const a = await keyed('e2e-cdp-order-1');
      const b = await keyed('e2e-cdp-order-1');
      check('the same Leeway key twice: Leeway replays its record, one CDP request with a UUID v4 X-Idempotency-Key', a.status === 'sent' && b.idempotency?.state === 'replayed' && b.hash === a.hash && keys.length === 1 && UUID4.test(keys[0] ?? ''), `${a.status} ${a.reason ?? ''} · ${b.idempotency?.state} · ${keys.length}`);
      fs.rmSync(idempotencyDir, { recursive: true, force: true }); // Leeway's record is lost
      const c = await keyed('e2e-cdp-order-1');
      check('record lost: the same X-Idempotency-Key is sent again and CDP answers the first transaction hash (nothing sent twice)', c.status === 'sent' && c.hash === a.hash && keys.length === 2 && keys[1] === keys[0], `${c.status} ${c.hash?.slice(0, 14)} vs ${a.hash?.slice(0, 14)}`);
      const d = await keyed('e2e-cdp-order-2');
      check('another Leeway key: another X-Idempotency-Key and another transaction', d.status === 'sent' && keys[2] !== keys[0] && d.hash !== a.hash, `${d.status} ${d.reason ?? ''}`);
      h.evidence({ account: await s.getAddress(h.chain), hash: a.hash, replay_hash: c.hash, second_hash: d.hash, explorer: a.explorer, note: 'the same Leeway idempotency key sent twice to CDP; CDP must answer the first hash' });
    },
  },
  {
    id: 'cdp-policy-refused', provider: 'cdp', mock: 'deny', title: 'a CDP policy refuses (policy_violation): nothing signed, reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent, policy_violation named, nothing spent, no claim, nothing broadcast', r.status === 'failed' && r.broadcast === 'not_sent' && /policy_violation/.test(r.reason) && spent() === before && openClaims() === 0 && !h.rpc.calls.includes('eth_sendRawTransaction'), r.reason?.slice(0, 120));
    },
  },
  {
    id: 'cdp-ratelimited', provider: 'cdp', mock: 'ratelimit', title: 'CDP rate limit (HTTP 429 rate_limit_exceeded, no Retry-After): not sent, reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent and a rate-limit reason', r.status === 'failed' && r.broadcast === 'not_sent' && /rate-limited/.test(r.reason) && /rate_limit_exceeded/.test(r.reason) && spent() === before && openClaims() === 0, r.reason?.slice(0, 100));
    },
  },
  {
    id: 'cdp-send-5xx', provider: 'cdp', mock: 'down', env: { LEEWAY_CDP_BROADCAST: 'cdp' }, title: 'HTTP 500 on send/transaction: CDP may have sent it, outcome unknown, the spend stays counted',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with broadcast unknown, counted (conservative), no claim left', r.status === 'failed' && r.broadcast === 'unknown' && /internal_server_error/.test(r.reason) && spent() > before && openClaims() === 0, `${r.broadcast} · ${r.reason?.slice(0, 80)}`);
    },
  },
  {
    id: 'cdp-sign-5xx', provider: 'cdp', mock: 'down', title: 'HTTP 500 on sign/transaction: nothing broadcast (Leeway broadcasts itself), reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('failed with not_sent, nothing spent, nothing broadcast', r.status === 'failed' && r.broadcast === 'not_sent' && spent() === before && openClaims() === 0 && !h.rpc.calls.includes('eth_sendRawTransaction'), r.reason?.slice(0, 100));
    },
  },
  {
    id: 'cdp-wrong-network', provider: 'cdp', title: 'a chain CDP does not serve (polygon-amoy): refused locally, CDP never asked to sign',
    async run(h) {
      const before = spent();
      const posts = [];
      const s2 = h.signer({}, { fetch: (url, init = {}) => { if (String(init.method ?? 'GET').toUpperCase() === 'POST') posts.push(url); return h.fetch(url, init); } });
      const r = await executeTx(h.ctx(s2), { chain: 'polygon-amoy', to: h.recipient, valueWei: 10n ** 15n });
      check('failed with not_sent, the networks named, no signing request, nothing spent', r.status === 'failed' && r.broadcast === 'not_sent' && /does not sign on polygon-amoy/.test(r.reason) && posts.length === 0 && spent() === before && openClaims() === 0, `${r.status} ${r.reason?.slice(0, 100)}`);
    },
  },
  {
    id: 'cdp-eip7702', provider: 'cdp', mock: 'eip7702', title: 'CDP returns an EIP-7702 (type 4) transaction with an authorization list: refused before broadcast, like Privy',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('refused: type and authorization list named, nothing broadcast, reservation released', r.status === 'failed' && r.broadcast === 'not_sent' && /authorizationList/.test(r.reason) && !h.rpc.calls.includes('eth_sendRawTransaction') && spent() === before && openClaims() === 0, r.reason?.slice(0, 140));
    },
  },
  {
    id: 'cdp-timeout', provider: 'cdp', replayOf: 'cdp-happy', faults: { timeout: (r) => r.method === 'POST' && r.path.endsWith('/sign/transaction') }, title: 'CDP does not answer sign/transaction: not sent (Leeway broadcasts itself), reservation released',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('timeout on sign/transaction: failed, not_sent, nothing broadcast, nothing spent', r.status === 'failed' && r.broadcast === 'not_sent' && /did not answer|timeout/.test(r.reason) && spent() === before && openClaims() === 0 && !h.rpc.calls.includes('eth_sendRawTransaction'), r.reason?.slice(0, 100));
    },
  },
  {
    id: 'cdp-send-timeout', provider: 'cdp', replayOf: 'cdp-send-happy', env: { LEEWAY_CDP_BROADCAST: 'cdp' }, faults: { timeout: (r) => r.method === 'POST' && r.path.endsWith('/send/transaction') }, title: 'CDP does not answer send/transaction: outcome unknown, the spend stays counted',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('timeout on send/transaction: failed with broadcast unknown, counted, no claim left', r.status === 'failed' && r.broadcast === 'unknown' && spent() > before && openClaims() === 0, `${r.broadcast} · ${r.reason?.slice(0, 80)}`);
    },
  },
  {
    id: 'cdp-mismatch', provider: 'cdp', replayOf: 'cdp-happy', faults: { mutate: (x) => { if (x.response?.signedTransaction) x.response.signedTransaction = tamperHex(x.response.signedTransaction); return x; } }, title: 'CDP returns a different signed transaction: refused before broadcast',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, h.amountUsdc) });
      check('refused: the signed bytes differ from the request (or do not parse), nothing broadcast, reservation released', r.status === 'failed' && r.broadcast === 'not_sent' && /different transaction|does not parse/.test(r.reason) && !h.rpc.calls.includes('eth_sendRawTransaction') && spent() === before && openClaims() === 0, r.reason?.slice(0, 110));
    },
  },

  /* ----- Safe AllowanceModule ----- */
  {
    id: 'safe-allowance-happy', provider: 'safe-allowance', live: true, title: 'a native transfer from the Safe through executeAllowanceTransfer, sent by the delegate key',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const valueWei = h.mode === 'live' ? BigInt(Math.round(h.amountEth * 1e6)) * 10n ** 12n : 10n ** 15n;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei });
      check('sent as the module call from the delegate, the Safe measured', r.status === 'sent' && r.signer === 'safe-allowance' && lc(r.safe) === lc(h.safe) && h.rpc.calls.includes('eth_sendRawTransaction'), `${r.status} ${r.reason ?? ''}`);
      check('the spend is recorded against the recipient, no reservation left', spent() > before && openClaims() === 0 && lc(ledgerLines().at(-1)?.counterparty) === lc(h.recipient));
      h.evidence({ account: h.safe, delegate: await s.sender(h.chain), module: r.module, hash: r.hash, explorer: r.explorer, onchain_status: r.onchain_status, value_usd: r.value_usd });
    },
  },
  {
    id: 'safe-allowance-over', provider: 'safe-allowance', title: 'above the remaining allowance: refused before anything is signed',
    async run(h) {
      const s = h.signer();
      const raws = h.rpc.calls.filter((m) => m === 'eth_sendRawTransaction').length;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.usdc, data: transferData(h.recipient, u(24)) }); // the mock allowance is 20 USDC
      check('blocked with the amount left, nothing sent', r.status === 'blocked' && /above the Safe allowance/.test(r.reason) && h.rpc.calls.filter((m) => m === 'eth_sendRawTransaction').length === raws, r.reason?.slice(0, 100));
    },
  },

  /* ----- Safe proposals ----- */
  {
    id: 'safe-propose-happy', provider: 'safe-propose', live: true, title: 'a native transfer proposed to the Transaction Service, signed by the proposer key, not executed',
    async run(h) {
      const s = h.signer();
      const before = spent(), proposed = ledgerLines().filter((e) => e.kind === 'safe_proposed').length;
      const valueWei = h.mode === 'live' ? BigInt(Math.round(h.amountEth * 1e6)) * 10n ** 12n : 10n ** 15n;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei });
      check('proposed: safeTxHash, nonce, proposer; nothing broadcast, nothing spent', r.status === 'proposed' && /^0x[0-9a-f]{64}$/i.test(String(r.safe_tx_hash)) && Number.isInteger(r.nonce) && !h.rpc.calls.includes('eth_sendRawTransaction') && spent() === before && openClaims() === 0, `${r.status} ${r.reason ?? ''} · nonce ${r.nonce}`);
      check('one safe_proposed ledger entry (proposed is not spent)', ledgerLines().filter((e) => e.kind === 'safe_proposed').length === proposed + 1 && policyMod.verifyLedger().ok);
      h.evidence({ account: h.safe, proposer: r.proposer, safe_tx_hash: r.safe_tx_hash, nonce: r.nonce, queue_url: r.queue_url, value_usd: r.value_usd });
    },
  },
  {
    id: 'safe-propose-rejected', provider: 'safe-propose', svc: { proposers: [] }, title: 'the proposer key is not a delegate of the Safe: the service answers 422, nothing recorded',
    async run(h) {
      const s = h.signer();
      const proposed = ledgerLines().filter((e) => e.kind === 'safe_proposed').length;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei: 10n ** 15n });
      check('failed with the service reason, no safe_proposed entry, slot released', r.status === 'failed' && /not an owner or delegate|422/.test(r.reason) && ledgerLines().filter((e) => e.kind === 'safe_proposed').length === proposed, r.reason?.slice(0, 100));
    },
  },
  {
    id: 'safe-propose-expired-key', provider: 'safe-propose', mock: 'expired', title: 'the Safe API key (a JWT) expired: HTTP 401, nothing proposed',
    async run(h) {
      const s = h.signer();
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei: 10n ** 15n });
      check('failed with HTTP 401 named, nothing proposed', r.status === 'failed' && /401/.test(r.reason) && /token_not_valid|not valid/.test(r.reason), r.reason?.slice(0, 100));
    },
  },
  {
    id: 'safe-propose-timeout', provider: 'safe-propose', replayOf: 'safe-propose-happy', faults: { timeout: (r) => r.method === 'POST' }, title: 'the Transaction Service does not answer the proposal: not proposed, slot released, nothing recorded',
    async run(h) {
      const s = h.signer();
      const proposed = ledgerLines().filter((e) => e.kind === 'safe_proposed').length;
      const r = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei: 10n ** 15n });
      const slots = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ledger.safe-slots.json'), 'utf8')).slots.length; } catch { return 0; } })();
      check('failed, no safe_proposed entry, no slot left', r.status === 'failed' && /did not answer|timeout/.test(r.reason) && ledgerLines().filter((e) => e.kind === 'safe_proposed').length === proposed && slots === 0, r.reason?.slice(0, 100));
    },
  },
  {
    id: 'safe-propose-nonce-race', provider: 'safe-propose', title: 'three parallel proposals take three distinct nonces (the slot and nonce are reserved under the ledger lock)',
    async run(h) {
      const s = h.signer();
      const rs = await Promise.all([1, 2, 3].map(() => executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei: 10n ** 15n })));
      const nonces = rs.map((r) => Number(r.nonce)).sort((x, y) => x - y);
      check('all three proposed with distinct consecutive nonces', rs.every((r) => r.status === 'proposed') && new Set(nonces).size === 3 && nonces[2] - nonces[0] === 2, `${rs.map((r) => `${r.status}:${r.nonce}`).join(' ')} ${rs.find((r) => r.reason)?.reason ?? ''}`);
    },
  },
  {
    id: 'safe-propose-lag', provider: 'safe-propose', deps: { safeReplaceGraceMs: 0 }, title: 'the Transaction Service lags behind the chain: the chain decides, an executed proposal is never settled as replaced',
    async run(h) {
      const s = h.signer();
      const before = spent();
      const st = h.chainState;
      // proposal A executes on chain; the service still says not executed and lists nothing else at its nonce
      const a = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei: 10n ** 15n });
      check('proposal A made', a.status === 'proposed', a.reason);
      const txA = '0x' + 'a1'.repeat(32);
      st.safeNonce = BigInt(a.nonce) + 1n;
      st.blockNumber = 0x42n;
      st.logs.push({ address: h.safe, topics: [EXEC_OK], data: a.safe_tx_hash + '0'.repeat(64), blockNumber: '0x41', transactionHash: txA });
      st.receipts.set(txA, { status: '0x1', blockNumber: '0x41', gasUsed: '0x9000', logs: [{ address: h.safe, topics: [EXEC_OK], data: a.safe_tx_hash + '0'.repeat(64) }] });
      st.blocks.set('0x41', { number: '0x41', timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16), baseFeePerGas: '0x3b9aca00' });
      const s1 = await s.reconcile(h.ctx(s));
      // a replayed block time predates the replayed proposal, so the spend is then dated by the record time (policy.js)
      const dated = h.mode === 'replay' ? ['block', 'record'].includes(s1[0]?.safeTx?.dated) : s1[0]?.safeTx?.dated === 'block';
      check('A settles as executed from the chain (ExecutionSuccess in the logs), dated by the block, spend counted once', s1.length === 1 && s1[0].valueUsd > 0 && s1[0].safeTx?.hash === a.safe_tx_hash && dated && spent() > before, JSON.stringify(s1.map((e) => [e.kind, e.outcome, e.safeTx?.dated])));
      const mid = spent();
      // proposal B: the Safe's nonce moved past it while the logs cannot be read: it stays open (never replaced on no evidence)
      const b = await executeTx(h.ctx(s), { chain: h.chain, to: h.recipient, valueWei: 2n * 10n ** 15n });
      check('proposal B made at the next nonce', b.status === 'proposed' && b.nonce === a.nonce + 1, `${b.status} ${b.nonce}`);
      st.safeNonce = BigInt(b.nonce) + 1n;
      st.logsFail = true;
      const s2 = await s.reconcile(h.ctx(s));
      check('B stays open while the service lags and the logs are unreadable', s2.length === 0 && s.open().some((p) => p.safeTxHash === b.safe_tx_hash), JSON.stringify(s2.map((e) => e.outcome)));
      st.logsFail = false;
      const s3 = await s.reconcile(h.ctx(s));
      check('B is settled as replaced only once the logs are readable and show no execution for it (grace passed): never a spend', s3.length === 1 && s3[0].kind === 'safe_settled' && s3[0].outcome === 'replaced' && spent() === mid, JSON.stringify(s3.map((e) => e.outcome)));
      const again = await s.reconcile(h.ctx(s));
      check('nothing settles twice', again.length === 0 && policyMod.verifyLedger().ok);
    },
  },
];

/* ---------------- harness ---------------- */
const chainFor = (sc) => (MODE === 'live' ? (sc.provider.startsWith('safe') ? live[sc.provider]?.LEEWAY_SAFE_CHAIN : live.chain) : 'base-sepolia');
const cassetteFile = (id) => (fs.existsSync(path.join(LIVE_FIXTURES, `${id}.json`)) ? path.join(LIVE_FIXTURES, `${id}.json`) : path.join(FIXTURES, `${id}.json`));
const gitCommit = () => { try { return execSync('git rev-parse HEAD', { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };

async function runScenario(sc) {
  const base = sc.replayOf ? SCENARIOS.find((x) => x.id === sc.replayOf) : sc;
  const mode = sc.replayOf ? 'replay' : MODE;
  if (sc.replayOf && !fs.existsSync(cassetteFile(sc.replayOf))) { console.log(`- ${sc.id}: skipped (no cassette for ${sc.replayOf})`); return; }
  if (mode === 'replay' && !sc.replayOf && !fs.existsSync(cassetteFile(sc.id))) { console.log(`- ${sc.id}: skipped (no cassette; run --record=mock)`); return; }
  if (mode === 'live' && !sc.live) { console.log(`- ${sc.id}: skipped (mock-only scenario; it replays the live cassette afterwards)`); return; }
  if (mode === 'live' && !live[sc.provider]) { console.log(`- ${sc.id}: skipped (no LEEWAY_E2E_* settings for ${sc.provider})`); return; }
  const chain = chainFor(base);
  if (mode === 'live' && !CHAINS[chain]?.testnet) throw new Error(`${sc.id}: ${chain} is not a testnet; the live run refuses mainnets`);
  if (mode === 'live' && !/^0x[0-9a-fA-F]{40}$/.test(live.recipient)) throw new Error('LEEWAY_E2E_RECIPIENT (a 0x address that receives the test transfers) is required for the live run');
  console.log(`\n${sc.id} [${mode}] · ${sc.title}`);
  const usdc = X402_USDC[chain]?.address;
  const localAddr = privateKeyToAccount(agentKey).address;
  const fixture = cassetteFile(sc.replayOf ?? sc.id);
  const cassette = mode === 'replay' ? loadCassette(fixture) : null;
  const ids = cassette?.ids ?? {};
  // a live-recorded cassette names the real Safe and module: the replay's chain fallback is built around them
  const safeAddr = mode === 'live' ? live[base.provider]?.LEEWAY_SAFE_ADDRESS : ids.safe ?? SAFE;
  const moduleAddr = mode === 'live' ? null : ids.module ?? MODULE;

  // the chain: live RPC, or the mock chain (also the fallback behind a replayed cassette)
  const mock = mode === 'live' ? null : chainMock({ usdc, safe: base.provider.startsWith('safe') ? safeAddr : null, module: base.provider === 'safe-allowance' ? moduleAddr : null });
  if (mock) {
    mock.state.allowance.set(`${lc(localAddr)} ${lc(usdc)}`, { amount: u(20), spent: 0n });
    mock.state.allowance.set(`${lc(localAddr)} ${ZERO}`, { amount: 10n ** 16n, spent: 0n });
    base.setup?.(mock.state);
    sc.setup?.(mock.state);
  }
  // mock providers (mock mode only)
  const mocks = {};
  if (mode === 'mock') {
    if (base.provider === 'privy') mocks.privy = await privyMock();
    if (base.provider === 'turnkey') mocks.turnkey = await turnkeyMock();
    if (base.provider === 'cdp') mocks.cdp = await cdpMock({ onSend: (raw) => mock.rpc(chain, 'eth_sendRawTransaction', [raw]) });
    if (base.provider === 'safe-propose') mocks.svc = await safeServiceMock({ proposers: sc.svc?.proposers ?? [localAddr], owners: ['0x' + '0a'.repeat(20), '0x' + '0b'.repeat(20)], threshold: 2 });
    if (sc.mock) for (const m of Object.values(mocks)) m.st.mode = sc.mock;
  }
  // the signer environment for this mode
  let env;
  if (mode === 'live') env = { LEEWAY_SIGNER: base.provider, ...live[base.provider], ...(sc.env ?? {}) };
  else if (mode === 'mock') {
    env = { LEEWAY_SIGNER: base.provider, ...(mocks.privy?.env ?? {}), ...(mocks.turnkey?.env ?? {}), ...(mocks.cdp?.env ?? {}), ...(sc.env ?? {}) };
    if (base.provider === 'safe-allowance') Object.assign(env, { LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: chain, LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE });
    if (base.provider === 'safe-propose') Object.assign(env, { LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: chain, LEEWAY_SAFE_TX_SERVICE_URL: `${mocks.svc.url}/api`, LEEWAY_SAFE_API_KEY: mocks.svc.apiKey });
  } else {
    // replay: identifiers from the cassette, throw-away credentials (the replayer verifies nothing), loopback URLs
    const p256 = () => { const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }); return 'wallet-auth:' + privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'); };
    const tkPair = () => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return { pub: e.getPublicKey('hex', 'compressed'), priv: e.getPrivateKey('hex').padStart(64, '0') }; };
    env = { LEEWAY_SIGNER: base.provider, ...(sc.env ?? {}) };
    if (base.provider === 'privy') Object.assign(env, { LEEWAY_PRIVY_APP_ID: ids.app_id ?? 'app-replay-0001', LEEWAY_PRIVY_APP_SECRET: 'replay-app-secret-00000000000000', LEEWAY_PRIVY_WALLET_ID: ids.wallet_id ?? 'walletreplay0001', LEEWAY_PRIVY_AUTHORIZATION_KEY: ids.authorization_key === false ? '' : p256(), LEEWAY_PRIVY_API_URL: 'http://127.0.0.1:9' });
    if (base.provider === 'turnkey') { const k = tkPair(); Object.assign(env, { LEEWAY_TURNKEY_ORGANIZATION_ID: ids.organization_id ?? '4a1f3c2e-0000-4000-8000-00000000abcd', LEEWAY_TURNKEY_API_PUBLIC_KEY: k.pub, LEEWAY_TURNKEY_API_PRIVATE_KEY: k.priv, LEEWAY_TURNKEY_SIGN_WITH: ids.sign_with, LEEWAY_TURNKEY_API_URL: 'http://127.0.0.1:9' }); }
    if (base.provider === 'cdp') {
      const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
      const wallet = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
      Object.assign(env, { LEEWAY_CDP_API_KEY_ID: 'replay-cdp-key-0001', LEEWAY_CDP_API_KEY_SECRET: Buffer.concat([Buffer.from(ed.d, 'base64url'), Buffer.from(ed.x, 'base64url')]).toString('base64'), LEEWAY_CDP_WALLET_SECRET: wallet, LEEWAY_CDP_ACCOUNT: ids.account, LEEWAY_CDP_API_URL: 'http://127.0.0.1:9/platform' });
    }
    if (base.provider === 'safe-allowance') Object.assign(env, { LEEWAY_SAFE_ADDRESS: safeAddr, LEEWAY_SAFE_CHAIN: chain, LEEWAY_SAFE_ALLOWANCE_MODULE: moduleAddr });
    if (base.provider === 'safe-propose') Object.assign(env, { LEEWAY_SAFE_ADDRESS: safeAddr, LEEWAY_SAFE_CHAIN: chain, LEEWAY_SAFE_TX_SERVICE_URL: 'http://127.0.0.1:9/api', LEEWAY_SAFE_API_KEY: 'replay-safe-api-key-000000' });
  }
  const cfg = signerConfig(env);
  if (cfg.errors.length) throw new Error(`${sc.id}: signer configuration: ${cfg.errors.join('; ')}`);

  // transports: recorder around the real ones, or the replayer with the mock chain behind it
  const rec = mode === 'replay' ? null : recorder({ provider: base.provider, scenario: sc.id, mode, chain, chain_id: CHAINS[chain].id, leeway_version: VERSION, commit: gitCommit(), ...(base.provider === 'cdp' && mode === 'mock' && { source: 'synthetic from docs, not recorded live: the mock CDP API of test/fixtures/signer-mocks.mjs, built from CDP\'s API reference and OpenAPI spec read 2026-12-06 (docs/design/signers-e2e.md 1.4). Replaced by fixtures/live/ once the owner records against CDP (docs/E2E-SIGNERS.md)' }) });
  const rp = mode === 'replay' ? replayer(cassette, { fallback: mock.rpc, faults: sc.faults ?? {} }) : null;
  const fetchImpl = rp ? rp.fetch : rec.fetchWith((...a) => globalThis.fetch(...a));
  const rpc = counting(rp ? rp.rpc : rec.rpcWith(mode === 'live' ? liveRpc : mock.rpc));
  const deps = { rpc, fetch: fetchImpl, providerTimeoutMs: mode === 'live' ? undefined : 400, receipt: mode === 'live' ? {} : { timeoutMs: 2000, intervalMs: 50 }, turnkeyPollMs: mode === 'live' ? 1000 : 20, ...(base.deps ?? {}), ...(sc.deps ?? {}) };
  const getJSON = mode === 'live' ? data.getJSON : prices;
  const evidence = [];
  const h = {
    mode, chain, usdc, safe: safeAddr, recipient: mode === 'live' ? live.recipient : MERCHANT, amountUsdc: mode === 'live' ? u(live.usdc) : u(5), amountEth: live.eth,
    chainState: mock?.state, rpc, fetch: fetchImpl, deps, svc: mocks.svc ?? null,
    signer: (extra = {}, depsExtra = {}) => createSigner(Object.keys(extra).length ? signerConfig({ ...env, ...extra }) : cfg, { ...deps, ...depsExtra }),
    ctx: (signer) => ({ CHAINS, rpc, getJSON, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer }),
    evidence: (x) => evidence.push(x),
  };
  const before = failed;
  try { await sc.run(h); } catch (e) { check(`${sc.id} ran without throwing`, false, String(e?.stack ?? e).split('\n').slice(0, 2).join(' ')); }
  if (rp) {
    check('every live request had the recorded shape (method, path, fields, keys)', rp.state.mismatches.length === 0, JSON.stringify(rp.state.mismatches[0] ?? '').slice(0, 300));
    // reconcile() reads the open proposals of every earlier scenario of this run from the service: those lookups are not
    // in a cassette recorded with a different ledger, and a failed read leaves a proposal open (never settled)
    const unmatched = rp.state.unmatched.filter((x) => !/^GET \/api\/v2\/multisig-transactions\/0x/.test(x));
    check('no request without a recorded answer', unmatched.length === 0, unmatched.join(', '));
  }
  for (const m of Object.values(mocks)) { if (m.st?.problems?.length) check(`${sc.id}: the mock provider accepted every request's authentication and shape`, false, m.st.problems.join(', ')); await m.close(); }
  // record: the cassette (and, live, the evidence record the CHANGELOG can cite)
  if (rec && failed === before) {
    rec.cassette.ids = {
      ...(base.provider === 'privy' && { app_id: env.LEEWAY_PRIVY_APP_ID, wallet_id: env.LEEWAY_PRIVY_WALLET_ID, authorization_key: Boolean(env.LEEWAY_PRIVY_AUTHORIZATION_KEY) }),
      ...(base.provider === 'turnkey' && { organization_id: env.LEEWAY_TURNKEY_ORGANIZATION_ID, sign_with: env.LEEWAY_TURNKEY_SIGN_WITH }),
      ...(base.provider === 'cdp' && { account: env.LEEWAY_CDP_ACCOUNT }),
      ...(base.provider.startsWith('safe') && { safe: env.LEEWAY_SAFE_ADDRESS, module: env.LEEWAY_SAFE_ALLOWANCE_MODULE ?? null, proposer: localAddr }),
    };
    const out = rec.save(path.join(mode === 'live' ? LIVE_FIXTURES : FIXTURES, `${sc.id}.json`));
    console.log(`  → ${path.relative(here, out.file)} (${rec.cassette.http.length} provider exchanges, ${rec.cassette.rpc.length} rpc exchanges, sha256 ${out.sha256.slice(0, 16)}…)`);
    if (mode === 'live') {
      const file = path.join(EVIDENCE, `${new Date().toISOString().slice(0, 10)}-${sc.id}.json`);
      fs.mkdirSync(EVIDENCE, { recursive: true });
      const record = {
        kind: 'leeway-signers-e2e/evidence', version: 1, recorded_at: rec.cassette.recorded_at, leeway_version: VERSION, commit: rec.cassette.commit,
        provider: base.provider, scenario: sc.id, title: sc.title, chain, chain_id: CHAINS[chain].id, api: base.provider.startsWith('safe') ? new URL(cfg.safe?.txServiceUrl ?? 'https://api.safe.global').host : new URL((cfg.privy ?? cfg.turnkey ?? cfg.cdp).apiUrl).host,
        provider_exchanges: rec.cassette.http.map((x) => ({ method: x.request.method, path: new URL(x.request.url).pathname, status: x.status ?? null, ms: x.ms })),
        rpc_calls: rec.cassette.rpc.length, results: evidence, cassette: { file: path.relative(here, out.file), sha256: out.sha256 }, checks_passed: passed,
        note: 'Recorded against the live testnet provider by the owner with the harness in server/test/signers-e2e (docs/E2E-SIGNERS.md). Credentials were never written; header values are not stored.',
      };
      fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
      console.log(`  → evidence ${path.relative(here, file)}`);
    }
  }
}

/* ---------------- main ---------------- */
if (args.includes('--list')) { for (const s of SCENARIOS) console.log(`${s.id.padEnd(28)} ${s.provider.padEnd(15)} ${s.live ? 'live+replay' : s.replayOf ? `replay of ${s.replayOf}` : 'mock+replay'}  ${s.title}`); process.exit(0); }
if (MODE === 'live' && !Object.values(live).some((v) => v && typeof v === 'object')) { console.error('live record: set LEEWAY_E2E_* for at least one provider (docs/E2E-SIGNERS.md)'); process.exit(2); }
if (MODE === 'live' && !/^0x[0-9a-fA-F]{64}$/.test(agentKey)) { console.error('live record: LEEWAY_E2E_KEY (the agent / Safe delegate / proposer key, testnet only) is required'); process.exit(2); }
console.log(`signers E2E · mode ${MODE} · stores in ${dir}`);
const selected = SCENARIOS.filter((s) => (!ONLY_PROVIDER || s.provider === ONLY_PROVIDER) && (!ONLY || s.id === ONLY));
// base scenarios first (fault scenarios replay their cassettes)
for (const sc of [...selected.filter((s) => !s.replayOf), ...selected.filter((s) => s.replayOf)]) {
  try { await runScenario(sc); } catch (e) { check(`${sc.id}`, false, String(e?.message ?? e)); }
}
console.log(failed ? `\n${failed} signer E2E check(s) failed (${passed} passed)` : `\nall ${passed} signer E2E checks passed`);
process.exit(failed ? 1 : 0);
