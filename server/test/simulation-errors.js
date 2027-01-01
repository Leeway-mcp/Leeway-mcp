// Network errors are not reverts, and "could not simulate" is never safe. Offline: global fetch is
// mocked under the server's real data layer (src/data.js), so the shared core sees exactly what a
// down / rate-limited / reverting RPC produces. Three outcomes:
//   fetch failure, HTTP 429, JSON-RPC rate limit → SIMULATION_UNAVAILABLE, and the gate refuses to sign
//   JSON-RPC execution revert                     → WILL_REVERT
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-simerr-'));
Object.assign(process.env, {
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '100',
  LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '50', LEEWAY_REQUIRE_APPROVAL: 'false',
});
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_COUNTERPARTY_LIMITS']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const rpcErr = (code, message) => json({ jsonrpc: '2.0', id: 1, error: { code, message } });
const base = (m) => (m === 'eth_getCode' ? ok('0x') : m === 'eth_gasPrice' ? ok('0x3b9aca00') : m === 'eth_estimateGas' ? ok('0x5208') : m === 'eth_chainId' ? ok('0x14a34') : null);
const sent = [];
let rpcAnswer = () => ok('0x');
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('kyberswap.com') && u.includes('/routes?')) return json({ code: 0, data: { routeSummary: { amountOut: '4000000000000000', amountInUsd: '10', amountOutUsd: '10', gasUsd: '0.01', route: [[{ exchange: 'uniswap-v3' }]] } } });
  if (u.includes('kyberswap.com') && u.includes('/route/build')) return json({ code: 0, data: { routerAddress: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', data: '0xe21fd0e9' + '00'.repeat(32), transactionValue: '4000000000000000' } });
  if (!u.includes('publicnode.com')) return json({});
  const { method } = JSON.parse(init.body);
  if (/^eth_send/.test(method)) sent.push(method);
  return rpcAnswer(method);
};

const data = await import('../src/data.js');
const { evaluate } = await import('../src/policy.js');
const { simulateTx, swapQuote } = await import('../src/onchain.js');
const { executeTx } = await import('../src/execute.js');
const ctx = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate };
const FROM = '0x' + '1'.repeat(40), TO = '0x' + '2'.repeat(40);
const sim = () => simulateTx(ctx, { chain: 'base', from: FROM, to: TO, data: '0x', valueWei: 0n });

const DOWN = () => { throw new TypeError('fetch failed'); };
const R429 = () => json({ error: 'Too Many Requests' }, 429);
const LIMIT = (m) => base(m) ?? rpcErr(-32005, 'rate limit exceeded');
const REVERT = (m) => base(m) ?? (m === 'eth_simulateV1' ? ok([{ number: '0x10', calls: [{ status: '0x0', gasUsed: '0x5208', logs: [], error: { code: 3, message: 'execution reverted: nope' } }] }]) : ok('0x'));

/* ---------- simulate_tx ---------- */
for (const [label, answer] of [['fetch failure', DOWN], ['HTTP 429', R429], ['JSON-RPC rate limit (-32005)', LIMIT]]) {
  rpcAnswer = answer;
  const r = await sim();
  check(`simulate_tx, ${label} → SIMULATION_UNAVAILABLE (not WILL_REVERT), policy deny`, r.verdict === 'SIMULATION_UNAVAILABLE' && r.status === 'unavailable' && r.policy.decision === 'deny' && !r.revert_reason, `${r.verdict} · ${r.error}`);
}
rpcAnswer = REVERT;
let r = await sim();
check('simulate_tx, JSON-RPC execution revert → WILL_REVERT with the reason', r.verdict === 'WILL_REVERT' && r.revert_reason === 'nope', `${r.verdict} · ${r.revert_reason}`);
// node without eth_simulateV1: the eth_call fallback makes the same distinction
rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? rpcErr(-32601, 'Method not found') : rpcErr(3, 'execution reverted: no balance'));
r = await sim();
check('fallback eth_call revert → WILL_REVERT', r.verdict === 'WILL_REVERT' && r.revert_reason === 'no balance', r.verdict);
rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? rpcErr(-32601, 'Method not found') : json({}, 503));
r = await sim();
check('fallback eth_call answered 503 → SIMULATION_UNAVAILABLE', r.verdict === 'SIMULATION_UNAVAILABLE', `${r.verdict} · ${r.error}`);

/* ---------- swap_quote: fails closed ---------- */
for (const [label, answer] of [['fetch failure', DOWN], ['HTTP 429', R429]]) {
  rpcAnswer = (m) => (m === 'eth_simulateV1' || m === 'eth_call' ? answer(m) : base(m) ?? ok('0x'));
  const q = await swapQuote(ctx, { chain: 'base', sell: 'ETH', buy: 'USDC', amount: '0.004', sender: FROM });
  const c = q.checks.find((x) => x.check === 'simulation');
  check(`swap_quote, RPC ${label} during simulation → DO_NOT_SWAP, simulation check fails as unavailable`, q.verdict === 'DO_NOT_SWAP' && c?.status === 'fail' && /unavailable/.test(c.detail) && q.simulation.status === 'unavailable', `${q.verdict} · ${c?.detail}`);
}

/* ---------- the signing gate refuses an unchecked transaction ---------- */
for (const [label, answer] of [['fetch failure', DOWN], ['HTTP 429', R429], ['JSON-RPC rate limit', LIMIT]]) {
  rpcAnswer = answer;
  const t = await executeTx(ctx, { chain: 'base-sepolia', to: TO, data: '0x', valueWei: 0n }).catch((e) => ({ error: e.message }));
  check(`send_transaction, ${label} → blocked (SIMULATION_UNAVAILABLE), nothing signed`, t.status === 'blocked' && /SIMULATION_UNAVAILABLE/.test(t.reason) && !sent.length, t.reason || t.error);
}
rpcAnswer = REVERT;
const t = await executeTx(ctx, { chain: 'base-sepolia', to: TO, data: '0x', valueWei: 0n }).catch((e) => ({ error: e.message }));
check('send_transaction, JSON-RPC revert → blocked as WILL_REVERT', t.status === 'blocked' && t.reason === 'WILL_REVERT', t.reason || t.error);
// a refusal by the simulation's verdict is a denial in the ledger, with the simulation's reason; a revert carries
// verdict "WILL_REVERT", which the circuit breaker and spend radar's denial_burst skip (test/breaker-sim-verdicts.js)
const denials = () => fs.readFileSync(process.env.LEEWAY_LEDGER.replace(/\.json$/, '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'policy_denied');
check('send_transaction, WILL_REVERT → a policy_denied ledger entry with the revert reason', denials().some((e) => e.verdict === 'WILL_REVERT' && (e.reasons || []).some((r) => /^WILL_REVERT: transaction would revert: nope/.test(r))), JSON.stringify(denials()));

/* ---------- the Firewall: a WILL_REVERT refusal quotes the simulation, not the policy's allow reasons ---------- */
{
  const http = await import('node:http');
  const F = await import('../src/firewall.js');
  const up = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { const j = JSON.parse(b || '{}'); s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ jsonrpc: '2.0', id: j.id ?? 1, result: j.method === 'eth_chainId' ? '0x14a34' : j.method === 'eth_accounts' ? [FROM] : '0x' })); }); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const port = 45000 + Math.floor(Math.random() * 10000);
  const s = F.proxySettings({}, { upstream: `http://127.0.0.1:${up.address().port}/`, port: String(port), host: '127.0.0.1' });
  const p = await F.startProxy(s, { log: () => {} });
  const before = denials().length;
  rpcAnswer = REVERT;
  const call = (body) => new Promise((ok2, no) => { const r = http.request({ host: '127.0.0.1', port: p.port, method: 'POST', path: '/', headers: { 'content-type': 'application/json' } }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => ok2(JSON.parse(b))); }); r.on('error', no); r.end(JSON.stringify(body)); });
  const a = await call({ jsonrpc: '2.0', id: 7, method: 'eth_sendTransaction', params: [{ from: FROM, to: TO, value: '0x1', data: '0x' }] });
  const msg = String(a.error?.message ?? '');
  check('firewall eth_sendTransaction, revert → -32041 quoting the simulation\'s reason, not a policy allow reason', a.error?.code === -32041 && /^Leeway Firewall: refused \(WILL_REVERT: transaction would revert: nope/.test(msg) && !/micro-payment allowance|within/.test(msg), msg || JSON.stringify(a));
  check('firewall eth_sendTransaction, revert → one more policy_denied ledger entry', denials().length === before + 1, `${before} → ${denials().length}`);
  await p.close?.(); up.close();
}

check('nothing was ever broadcast', sent.length === 0, sent.join(','));
console.log(failed ? `\n${failed} check(s) failed` : '\nall simulation-error checks passed');
process.exit(failed ? 1 : 0);
