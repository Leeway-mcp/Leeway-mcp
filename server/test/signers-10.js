// Pluggable signers, 1.0 follow-up (docs/design/signers-e2e.md): the provider API re-check of 2026-12-06 and the doctor
// `signer check`. Offline: the mock providers of test/fixtures/signer-mocks.mjs. Covers: provider error envelopes
// (Privy codes, Turnkey's gRPC envelope with turnkeyErrorCode, the Safe services' detail / nonFieldErrors / error_msg),
// HTTP 429 as a rate limit that signs nothing; Turnkey's REJECTED and AUTHENTICATORS_NEEDED statuses and the nested
// result of the reference example; the probes of every remote signer (credentials shape and connectivity, provider-side
// controls, nothing signed) and doctor printing them, never with --health.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { privyMock, turnkeyMock, chainMock, safeServiceMock, prices, lc, ZERO } from './fixtures/signer-mocks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers-10-'));
const agentKey = generatePrivateKey();
const delegate = privateKeyToAccount(agentKey).address;
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: '', LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
});
const { createSigner, signerConfig } = await import('../src/signers/index.js');
const { providerErrorText, providerRequest } = await import('../src/signers/common.js');
const { executeTx } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const USDC = X402_USDC['base-sepolia'].address;
const MERCHANT = '0x2222222222222222222222222222222222222222';
const SAFE = '0x5afe00000000000000000000000000000000cafe';
const MODULE = '0xa11a000000000000000000000000000000000a11';
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const claimsFile = path.join(dir, 'ledger.claims.json');
const openClaims = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims.filter((c) => c.until > Date.now()).length; } catch { return 0; } };
const spent = () => policyMod.report({}).spentUsd;
const chain = chainMock({ usdc: USDC, safe: SAFE, module: MODULE });
chain.state.allowance.set(`${lc(delegate)} ${ZERO}`, { amount: 10n ** 16n, spent: 0n });
const ctxFor = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer });
const deps = { rpc: chain.rpc, receipt: { timeoutMs: 2000, intervalMs: 50 }, turnkeyPollMs: 20 };
const by = (checks, re) => checks.find((c) => re.test(c.text));

/* ================= provider error envelopes (read 2026-12-06) ================= */
check('Privy: {error, code} → message and code', providerErrorText({ error: 'Policy violation', code: 'policy_violation' }) === 'Policy violation · code policy_violation');
check('Turnkey: gRPC envelope → message and turnkeyErrorCode', providerErrorText({ code: 3, message: 'Turnkey error 3: bad', details: [{ '@type': 'x', turnkeyErrorCode: 'REQUEST_INVALID' }] }) === 'Turnkey error 3: bad · code REQUEST_INVALID');
check('Safe Transaction Service: detail string and nonFieldErrors', providerErrorText({ detail: 'Not found.' }) === 'Not found.' && providerErrorText({ nonFieldErrors: ['a', 'b'] }) === 'a; b');
check('Safe Queue Service: detail array of {loc, msg, type}; rate limiter: error_msg', providerErrorText({ detail: [{ loc: ['body', 'nonce'], msg: 'field required', type: 'missing' }] }) === 'field required' && providerErrorText({ error_msg: 'limited to 5 requests per second' }) === 'limited to 5 requests per second');
check('no JSON: the raw text; unknown JSON: serialized', providerErrorText(null, 'boom') === 'boom' && providerErrorText({ x: 1 }) === '{"x":1}');
{
  const r429 = await providerRequest(async () => new Response('{"error":"slow down"}', { status: 429 }), 'https://api.example/x', { label: 'P' }).then(() => null, (e) => e);
  check('HTTP 429 → kind rate_limited, not_sent, says to retry with backoff', r429?.kind === 'rate_limited' && r429.broadcast === 'not_sent' && /retry later with backoff/.test(r429.message));
  const r503 = await providerRequest(async () => new Response('', { status: 503 }), 'https://api.example/x', { label: 'P' }).then(() => null, (e) => e);
  check('HTTP 5xx stays an unknown outcome (maybe)', r503?.kind === 'rejected' && r503.broadcast === 'maybe');
}

/* ================= Privy: 429, probe ================= */
const privy = await privyMock();
const pSigner = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env }), deps);
privy.st.mode = 'ratelimit';
let before = spent();
const limited = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('privy 429 on eth_signTransaction: failed, not_sent, reservation released, the code named', limited.status === 'failed' && limited.broadcast === 'not_sent' && /rate-limited/.test(limited.reason) && /rate_limited/.test(limited.reason) && openClaims() === 0 && spent() === before, limited.reason?.slice(0, 100));
privy.st.mode = 'ok';
let pc = await pSigner.probe('base-sepolia');
check('privy probe: wallet read with app auth, owner + authorization key ok, no policy is a warning, nothing signed', by(pc, /wallet .* is 0x.* app auth accepted, nothing signed/)?.status === 'ok' && by(pc, /has an owner and the authorization key is set/)?.status === 'ok' && by(pc, /no Privy policy/)?.status === 'warn' && privy.rpcCalls() === 1, pc.map((c) => `${c.status}:${c.text.slice(0, 40)}`).join(' | '));
const pNoKey = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_AUTHORIZATION_KEY: '' }), deps);
pc = await pNoKey.probe('base-sepolia');
check('privy probe: the wallet has an owner but no LEEWAY_PRIVY_AUTHORIZATION_KEY is set: bad, with the fix', by(pc, /has an owner, but LEEWAY_PRIVY_AUTHORIZATION_KEY is not set/)?.status === 'bad' && /wallet-auth/.test(by(pc, /has an owner, but/).fix));
const pBadSecret = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_APP_SECRET: 'wrong-secret-0123456789abcdef' }), deps);
pc = await pBadSecret.probe('base-sepolia');
check('privy probe: refused credentials are one bad line naming the app settings, the secret never echoed', pc.length === 1 && pc[0].status === 'bad' && /LEEWAY_PRIVY_APP_ID \/ LEEWAY_PRIVY_APP_SECRET were refused/.test(pc[0].fix) && !JSON.stringify(pc).includes('wrong-secret'), pc[0].text.slice(0, 80));

/* ================= Turnkey: new statuses, nested result, envelope, probe ================= */
const tk = await turnkeyMock();
const tSigner = createSigner(signerConfig({ LEEWAY_SIGNER: 'turnkey', ...tk.env }), deps);
tk.st.mode = 'nested';
const nested = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey: the result nested as in the reference example (activity.result.activity.result) is read: sent', nested.status === 'sent', `${nested.status} ${nested.reason ?? ''}`);
tk.st.mode = 'rejected';
before = spent();
const rejected = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey ACTIVITY_STATUS_REJECTED: not sent, the rejection named, reservation released', rejected.status === 'failed' && rejected.broadcast === 'not_sent' && /approver rejected/.test(rejected.reason) && spent() === before && openClaims() === 0, rejected.reason?.slice(0, 90));
tk.st.mode = 'authenticators';
const auth = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey ACTIVITY_STATUS_AUTHENTICATORS_NEEDED: unknown outcome, counted (a human in Turnkey may complete it)', auth.status === 'failed' && auth.broadcast === 'unknown' && spent() === before + 2 && openClaims() === 0, `${auth.broadcast} · ${auth.reason?.slice(0, 80)}`);
tk.st.mode = 'invalid';
const invalid = await executeTx(ctxFor(tSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('turnkey HTTP 400 with the gRPC envelope: turnkeyErrorCode in the reason, not sent', invalid.status === 'failed' && invalid.broadcast === 'not_sent' && /REQUEST_INVALID/.test(invalid.reason), invalid.reason?.slice(0, 110));
tk.st.mode = 'ok';
let tc = await tSigner.probe('base-sepolia');
check('turnkey probe: whoami (stamped, no activity) names the API user and organization, signs nothing', by(tc, /API user leeway-agent of Leeway test org \(stamp accepted, nothing signed\)/)?.status === 'ok' && tk.st.requests.at(-1).path === '/public/v1/query/whoami' && tk.submits() === 4, tc.map((c) => `${c.status}:${c.text.slice(0, 50)}`).join(' | '));
const otherOrg = createSigner(signerConfig({ LEEWAY_SIGNER: 'turnkey', ...tk.env, LEEWAY_TURNKEY_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000000' }), deps);
tc = await otherOrg.probe('base-sepolia');
check('turnkey probe: a refused whoami is one bad line (wrong organization / key pair)', tc.length === 1 && tc[0].status === 'bad' && /whoami refused/.test(tc[0].text), tc[0]?.text.slice(0, 90));

/* ================= Safe: probes ================= */
const rawBefore = chain.state.raw.length; // the spends above broadcast; no probe below may add to it
const sa = createSigner(signerConfig({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE }), deps);
let sc = await sa.probe('base-sepolia');
check('safe-allowance probe: module enabled, delegate named, native allowance and gas read from the chain', by(sc, /has AllowanceModule .* enabled; delegate/)?.status === 'ok' && by(sc, /ETH allowance 10000000000000000 base units/)?.status === 'ok' && by(sc, /holds .* wei for gas/)?.status === 'ok' && chain.state.raw.length === rawBefore, sc.map((c) => `${c.status}:${c.text.slice(0, 50)}`).join(' | '));
chain.state.moduleEnabled = false;
sc = await createSigner(signerConfig({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE }), deps).probe('base-sepolia');
chain.state.moduleEnabled = true;
check('safe-allowance probe: module not enabled is bad, with the Safe{Wallet} fix', by(sc, /not enabled on Safe/)?.status === 'bad' && /Spending limits/.test(by(sc, /not enabled on Safe/).fix));

const svc = await safeServiceMock({ proposers: [delegate], owners: ['0x' + '0a'.repeat(20), '0x' + '0b'.repeat(20)], threshold: 2 });
const spEnv = { LEEWAY_SIGNER: 'safe-propose', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_TX_SERVICE_URL: `${svc.url}/api`, LEEWAY_SAFE_API_KEY: svc.apiKey };
const sp = createSigner(signerConfig(spEnv), deps);
sc = await sp.probe('base-sepolia');
check('safe-propose probe: Safe version and nonce from the chain, the service knows the Safe (owners, threshold), the proposer is a delegate', by(sc, /Safe .* v1\.4\.1 on base-sepolia, nonce 7/)?.status === 'ok' && by(sc, /knows the Safe \(2 owners, threshold 2\), API key accepted/)?.status === 'ok' && by(sc, /is a proposer \(service delegate\)/)?.status === 'ok' && !sc.some((c) => /lags/.test(c.text)) && svc.posts() === 0, sc.map((c) => `${c.status}:${c.text.slice(0, 50)}`).join(' | '));
svc.st.safeInfo.nonce = '5';
sc = await sp.probe('base-sepolia');
check('safe-propose probe: a service nonce behind the chain is a lag warning', by(sc, /nonce \(5\) is behind the chain \(7\)/)?.status === 'warn');
svc.st.safeInfo.nonce = '7';
svc.st.proposers.clear();
sc = await sp.probe('base-sepolia');
check('safe-propose probe: a proposer key the service does not list is bad (422 ahead), with the Proposers fix', by(sc, /neither a proposer nor an owner/)?.status === 'bad' && /Proposers/.test(by(sc, /neither a proposer/).fix));
svc.st.proposers.add(lc(delegate));
svc.st.mode = 'expired';
sc = await sp.probe('base-sepolia');
check('safe-propose probe: an expired API key (401) is bad and names the JWT expiry', by(sc, /Transaction Service refused/)?.status === 'bad' && /JWTs with an expiry/.test(by(sc, /Transaction Service refused/).fix) && !JSON.stringify(sc).includes(svc.apiKey));
svc.st.mode = 'ok';
check('no probe signed, sent or proposed anything', chain.state.raw.length === rawBefore && svc.posts() === 0 && privy.st.requests.every((r) => r.method === 'GET' || r.body?.method !== 'eth_sendTransaction'));

/* ================= doctor: the signer check rows, never with --health ================= */
{
  const BASE = { ...process.env, LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_LEDGER: path.join(dir, 'doc-ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'doc-approvals.json'), LEEWAY_GRANTS: path.join(dir, 'doc-grants.json'), LEEWAY_SESSIONS: path.join(dir, 'doc-sessions.json') };
  // asynchronous: a synchronous spawn would block this process, and with it the mock providers the child talks to
  const doctor = ({ health, ...env }) => new Promise((done) => {
    const child = spawn(process.execPath, ['src/index.js', 'doctor', ...(health ? ['--health'] : [])], { env: { ...BASE, ...env } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => child.kill(), 60000);
    child.on('close', (code) => { clearTimeout(t); done({ code, out }); });
  });
  const lines = (out, re) => out.split('\n').filter((l) => re.test(l));
  const reqs = privy.st.requests.length;
  const d1 = await doctor({ LEEWAY_SIGNER: 'privy', ...privy.env });
  const rows = lines(d1.out, /signer check/);
  check('doctor: signer check rows for privy (ok wallet, warn no policy), exit 0, no credential printed', d1.code === 0 && rows.some((l) => /✓ signer check/.test(l) && /privy: wallet/.test(l)) && rows.some((l) => /! signer check/.test(l) && /no Privy policy/.test(l)) && !d1.out.includes(privy.appSecret) && !d1.out.includes(privy.authKey.slice(12, 40)), rows.map((l) => l.trim().slice(0, 70)).join(' / '));
  const noKey = await doctor({ LEEWAY_SIGNER: 'privy', ...privy.env, LEEWAY_PRIVY_AUTHORIZATION_KEY: '' });
  check('doctor: an owned wallet without the authorization key is a problem (exit 1)', noKey.code === 1 && lines(noKey.out, /✗ signer check/).some((l) => /LEEWAY_PRIVY_AUTHORIZATION_KEY is not set/.test(l)));
  const seen = privy.st.requests.length;
  const health = await doctor({ LEEWAY_SIGNER: 'privy', ...privy.env, health: true });
  check('doctor --health: no signer check and no request to the provider at all', !/signer check/.test(health.out) && privy.st.requests.length === seen && seen > reqs, lines(health.out, /signer/).map((l) => l.trim().slice(0, 60)).join(' / '));
  // the Safe signers read the chain, which doctor cannot do offline here: their probes are covered above, in process
  const d2 = await doctor({ ...spEnv });
  check('doctor: safe-propose without a local proposer key is a signer problem (no probe runs, exit 1)', d2.code === 1 && lines(d2.out, /✗ signer /).some((l) => /safe-propose: no agent wallet/.test(l)) && !/signer check/.test(d2.out), lines(d2.out, /signer/).map((l) => l.trim().slice(0, 70)).join(' / '));
}

await privy.close(); await tk.close(); await svc.close();
console.log(failed ? `\n${failed} signer 1.0-follow-up check(s) failed (${passed} passed)` : `\nall ${passed} signer 1.0-follow-up checks passed`);
process.exit(failed ? 1 : 0);
