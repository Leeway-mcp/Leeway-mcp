// Security regression tests (0.7.2 audit). Everything here is something the agent can do with MCP
// tool arguments alone. Offline: a mocked simulation RPC, a local JSON-RPC stub for the USDC domain
// reads, a mocked x402 merchant, and fake clocks. Nothing is signed for a real chain.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { simulateV1Answer } from './fixtures/sim-v1.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sec-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();
Object.assign(process.env, {
  LEEWAY_AGENT_KEY: key, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'evil.example,0x6666666666666666666666666666666666666666',
  LEEWAY_COUNTERPARTY_LIMITS: 'budget.example=2', LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_APPROVAL_TTL_MIN: '15',
});
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const attempt = (p) => Promise.resolve().then(() => p).then((v) => v, (e) => ({ error: e.message }));

/* ---------- local JSON-RPC stub: USDC name/version/decimals; everything else fails (nothing is ever broadcast) ---------- */
const abiString = (s) => '0x' + '20'.padStart(64, '0') + s.length.toString(16).padStart(64, '0') + Buffer.from(s).toString('hex').padEnd(64, '0');
const broadcasts = [];
const rpcStub = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const one = (m) => {
      const sel = m.params?.[0]?.data?.slice(0, 10);
      if (m.method === 'eth_call' && sel === '0x06fdde03') return { jsonrpc: '2.0', id: m.id, result: abiString('USDC') };
      if (m.method === 'eth_call' && sel === '0x54fd4d50') return { jsonrpc: '2.0', id: m.id, result: abiString('2') };
      if (m.method === 'eth_call' && sel === '0x313ce567') return { jsonrpc: '2.0', id: m.id, result: '0x' + '6'.padStart(64, '0') };
      if (m.method === 'eth_chainId') return { jsonrpc: '2.0', id: m.id, result: '0x14a34' };
      broadcasts.push(m.method);
      return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'test stub: refused' } };
    };
    const msg = JSON.parse(b);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
  });
});
await new Promise((r) => rpcStub.listen(0, '127.0.0.1', r));
const data = await import('../src/data.js');
data.CHAINS['base-sepolia'].rpc = `http://127.0.0.1:${rpcStub.address().port}`;

const { evaluate, record, report, createGrant, listGrants, policy } = await import('../src/policy.js');
const { createApproval, decide, consume, getApproval } = await import('../src/approvals.js');
const { executeTx, payX402 } = await import('../src/execute.js');
const { simulateTx } = await import('../src/onchain.js');

/* ---------- mocked simulation context ---------- */
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const NFT = '0x7777777777777777777777777777777777777777';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const SPENDER = '0x5555555555555555555555555555555555555555'; // a contract (has code in the mock)
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const T_APPROVAL_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
const T_PERMIT2_APPROVAL = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
// what each simulated call emits, decoded from its calldata like a real token would
function logsFor(c) {
  const d = c.data.toLowerCase(), sel = d.slice(0, 10), w = (i) => '0x' + d.slice(10 + i * 64, 74 + i * 64);
  if (sel === '0x095ea7b3' && c.to === NFT) return [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from), '0x' + pad(w(0).slice(26)), w(1)], data: '0x' }];
  if (sel === '0x095ea7b3' || sel === '0x39509351') return [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from), '0x' + pad(w(0).slice(26))], data: w(1) }];
  if (sel === '0xa22cb465') return [{ address: c.to, topics: [T_APPROVAL_ALL, '0x' + pad(c.from), '0x' + pad(w(0).slice(26))], data: w(1) }];
  if (sel === '0x87517c45') return [{ address: c.to, topics: [T_PERMIT2_APPROVAL, '0x' + pad(c.from), '0x' + pad(w(0).slice(26)), '0x' + pad(w(1).slice(26))], data: w(2) + pad(w(3)) }];
  return [];
}
const sctx = {
  CHAINS: data.CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return simulateV1Answer(params, logsFor); // balances follow the logs (fixtures/sim-v1.mjs)
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_call') return params[0].data === '0x313ce567' ? '0x' + pad(6) : '0x' + Buffer.from('USDC').toString('hex').padEnd(64, '0');
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => (url.includes('coingecko.com/api/v3/simple/price') ? { ethereum: { usd: 3000 } } : url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : {}),
  tokenSecurity: async () => null,
  addressSecurity: async () => ({}),
  evaluate,
};

/* ---------- 1. token approvals need a human, whatever their USD value ---------- */
const approve = (spender, amount) => '0x095ea7b3' + pad(spender) + pad(BigInt(amount).toString(16));
const AMOUNTS = { 'finite 1,000,000 USDC': 10n ** 12n, '2^255 - 1 (just below "unlimited")': 2n ** 255n - 1n };
for (const [label, amount] of Object.entries(AMOUNTS)) {
  const sim = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: USDC, data: approve(SPENDER, amount) });
  check(`simulate: approve(contract, ${label}) needs approval, not SAFE_TO_SIGN`, sim.policy.decision === 'needs_approval' && sim.verdict !== 'SAFE_TO_SIGN' && !sim.policy.grant, `${sim.verdict} · ${sim.policy.decision}`);
}
const tx1 = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: USDC, data: approve(SPENDER, 10n ** 12n) }));
check('send_transaction: approve(contract, 1,000,000 USDC) parks as pending_approval, nothing signed', tx1.status === 'pending_approval' && !broadcasts.length, tx1.error || tx1.status);
const inc = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: USDC, data: '0x39509351' + pad(SPENDER) + pad((10n ** 12n).toString(16)) });
check('simulate: increaseAllowance needs approval', inc.policy.decision === 'needs_approval', inc.verdict);
const nft = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: NFT, data: approve(SPENDER, 42) });
check('simulate: ERC-721 approve(spender, tokenId) is seen and needs approval', nft.policy.decision === 'needs_approval' && nft.approvals.some((a) => a.type === 'nft' && a.token_id === '42'), nft.verdict);
const p2 = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: PERMIT2, data: '0x87517c45' + pad(USDC) + pad(SPENDER) + pad((10n ** 12n).toString(16)) + pad('ffffffffffff') });
check('simulate: Permit2 approve needs approval', p2.policy.decision === 'needs_approval' && p2.approvals.some((a) => a.type === 'permit2'), p2.verdict);
// a node without log tracing still sees the approve in the calldata
const blind = { ...sctx, rpc: (c, m, p) => (m === 'eth_simulateV1' ? Promise.reject(new Error('method not found')) : m === 'eth_call' && p[0].data?.startsWith('0x095ea7b3') ? Promise.resolve('0x' + pad(1)) : m === 'eth_estimateGas' ? Promise.resolve('0xc350') : sctx.rpc(c, m, p)) };
const nolog = await simulateTx(blind, { chain: 'base-sepolia', from: agent, to: USDC, data: approve(SPENDER, 10n ** 12n) });
check('simulate without eth_simulateV1: approve calldata still needs approval', nolog.policy.decision === 'needs_approval', nolog.verdict);
const revoke = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: USDC, data: approve(SPENDER, 0) });
check('a revoke (approve 0) still passes without a human', revoke.policy.decision === 'allow' && revoke.verdict === 'SAFE_TO_SIGN', revoke.verdict);
const swapStep = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: SPENDER, data: '0x', preCalls: [{ to: USDC, data: approve(SPENDER, 5_000_000) }], expectedApprovals: [{ token: USDC, spender: SPENDER, max: '5000000' }] });
check('the exact approve planned by a swap is expected (no extra approval)', !swapStep.granted_allowances && swapStep.policy.decision === 'allow', swapStep.policy.reasons.join('; '));
const swapMore = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: SPENDER, data: '0x', preCalls: [{ to: USDC, data: approve(SPENDER, 6_000_000) }], expectedApprovals: [{ token: USDC, spender: SPENDER, max: '5000000' }] });
check('a larger approve than the swap planned is not expected', swapMore.granted_allowances?.length === 1 && swapMore.policy.decision === 'needs_approval');
// a malicious route: the router call also grants an allowance to someone else
const { swapQuote } = await import('../src/onchain.js');
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', THIEF = '0x8888888888888888888888888888888888888888';
const routeCtx = (extraLogs) => ({
  ...sctx,
  getJSON: async (url) => (url.includes('/routes?') ? { code: 0, data: { routeSummary: { amountOut: '4000000000000000', amountInUsd: '0.5', amountOutUsd: '0.5', gasUsd: '0.001', route: [[{ exchange: 'uniswap-v3' }]] } } }
    : url.includes('/route/build') ? { code: 0, data: { routerAddress: ROUTER, data: '0xe21fd0e9' + '00'.repeat(32), transactionValue: '0' } } : sctx.getJSON(url)),
  rpc: async (c, m, p) => (m === 'eth_simulateV1' ? simulateV1Answer(p, (x) => (x.to === ROUTER ? extraLogs(x) : logsFor(x)))
    : m === 'eth_call' && p[0].data?.startsWith('0xdd62ed3e') ? '0x0' : sctx.rpc(c, m, p)),
});
const honest = await swapQuote(routeCtx(() => []), { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: agent });
check('swap quote: the exact approve to the router is expected', honest.plan?.[0]?.step === 'approve' && !honest.simulation?.granted_allowances && honest.verdict !== 'DO_NOT_SWAP', `${honest.verdict} · ${honest.checks.filter((x) => x.status !== 'pass').map((x) => x.check).join(',')}`);
const thief = await swapQuote(routeCtx((x) => [{ address: USDC_BASE, topics: [T_APPROVAL, '0x' + pad(x.from), '0x' + pad(THIEF)], data: '0x' + pad((10n ** 12n).toString(16)) }]), { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: agent });
check('swap quote: a route that grants another allowance is DO_NOT_SWAP', thief.verdict === 'DO_NOT_SWAP' && thief.checks.some((x) => x.check === 'allowances' && x.status === 'fail'), thief.verdict);
createGrant({ counterparty: USDC, maxUsdTotal: 5, hours: 1 });
const granted = await simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: USDC, data: approve(SPENDER, 10n ** 12n) });
check('a spend grant for the token address does not cover an approve', granted.policy.decision === 'needs_approval' && !granted.policy.grant);

/* ---------- 3. approved approvals expire ---------- */
const realNow = Date.now;
const at = (ms) => { Date.now = () => realNow() + ms; };
const MIN = 60_000;
const params = { kind: 'x402', url: 'https://late.example/x', amount: '5000000' };
const a1 = createApproval({ kind: 'x402', params, summary: 'late', valueUsd: 5, reasons: ['test'] });
decide(a1.id, 'approve', 'test');
at(16 * MIN);
const late = consume(a1.id, params);
Date.now = realNow;
check('an approval approved but unused for 16 min can no longer be used', typeof late === 'string' && /expired/.test(late), late ?? 'accepted');
check('its status reads expired', (() => { at(16 * MIN); const s = getApproval(a1.id)?.status; Date.now = realNow; return s === 'expired'; })());
const a2 = createApproval({ kind: 'x402', params, summary: 'decided late', valueUsd: 5, reasons: ['test'] });
at(14 * MIN); decide(a2.id, 'approve', 'test'); at(20 * MIN);
const inWindow = consume(a2.id, params);
Date.now = realNow;
check('an approval decided at minute 14 is usable 6 min later (use window counts from the decision)', inWindow === null, inWindow ?? 'ok');
const a3 = createApproval({ kind: 'x402', params, summary: 'pending too long', valueUsd: 5, reasons: ['test'] });
at(16 * MIN);
const tooLate = (() => { try { decide(a3.id, 'approve', 'test'); return 'decided'; } catch (e) { return e.message; } })();
Date.now = realNow;
check('a pending approval past its TTL cannot be approved', /expired/.test(tooLate), tooLate);
// grants: an unparseable expiry never counts as active
const gfile = path.join(dir, 'grants.json');
const gs = JSON.parse(fs.readFileSync(gfile, 'utf8'));
gs.grants.push({ id: 'GBAD01', counterparty: 'forever.example', maxUsdTotal: 5, expiresAt: 'never', createdAt: new Date().toISOString(), createdVia: 'test' });
fs.writeFileSync(gfile, JSON.stringify(gs));
check('a grant with an unparseable expiry is expired, never active', evaluate({ valueUsd: 3, merchant: 'forever.example' }).decision === 'needs_approval' && listGrants().find((g) => g.id === 'GBAD01')?.status !== 'active');

/* ---------- 4. parallel spends cannot overrun the daily limit ($5) ---------- */
const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchantFetch = (price, payTo = PAY_TO) => async (url, init) => {
  if (!init?.headers?.['X-PAYMENT']) return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo, maxAmountRequired: price, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'Content-Type': 'application/json' } });
  await new Promise((r) => setTimeout(r, 50));
  return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
};
// a merchant that answers "failed" after receiving the signed authorization can still settle it
const liar = async (url, init) => (init?.headers?.['X-PAYMENT'] ? new Response('{"error":"try again"}', { status: 500 }) : merchantFetch('300000')(url, init));
const lied = await attempt(payX402(sctx, { url: 'https://liar.example/x', fetchImpl: liar }));
check('x402: a payment the merchant reports as failed still counts against the limits', lied.status === 'payment_failed' && report().entries.some((e) => e.counterparty === 'liar.example' && e.valueUsd === 0.3), lied.status || lied.error);
const before = report().spentUsd;
const runs = await Promise.all(Array.from({ length: 12 }, (_, i) => attempt(payX402(sctx, { url: `https://race${i}.example/data`, fetchImpl: merchantFetch('900000') }))));
const paid = runs.filter((r) => r.status === 'paid').length;
const spent = report().spentUsd - before;
check('12 parallel $0.90 micro-payments: never more than the remaining daily budget is paid without a human', spent <= policy.dailyLimitUsd - before + 1e-9 && paid >= 1, `${paid} paid · $${spent.toFixed(2)} · ${runs.map((r) => r.status || r.error).filter((s) => s !== 'paid').slice(0, 2).join(', ')}`);

/* ---------- 5. deny list and counterparty budgets cannot be sidestepped ---------- */
const deniedPayTo = await attempt(payX402(sctx, { url: 'https://fine.example/x', fetchImpl: merchantFetch('100000', '0x6666666666666666666666666666666666666666') }));
check('x402: a denylisted pay-to address is denied whatever the merchant host', deniedPayTo.status === 'blocked', deniedPayTo.status || deniedPayTo.error);
for (const u of ['https://evil.example./x', 'https://evil.example:8443/x', 'https://EVIL.example/x']) {
  const r = await attempt(payX402(sctx, { url: u, fetchImpl: merchantFetch('100000') }));
  check(`x402: denylisted host via ${new URL(u).host} is denied`, r.status === 'blocked', r.status || r.error);
}
const overBudget = (m) => evaluate({ valueUsd: 0.9, merchant: m }).reasons.some((r) => /daily budget for budget\.example /.test(r));
check('policy: trailing dot / port / case variants of a budgeted host share its budget', (() => { record({ valueUsd: 1.5, counterparty: 'Budget.Example.' }); return ['budget.example', 'budget.example.', 'budget.example:8443', 'BUDGET.example'].every(overBudget); })());
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const tctx = { ...sctx, rpc: async (c, m, p) => (m === 'eth_simulateV1' ? [{ number: '0x10', calls: [{ status: '0x1', gasUsed: '0xc350', logs: [{ address: USDC, topics: [T_TRANSFER, '0x' + pad(agent), '0x' + pad('0x6666666666666666666666666666666666666666')], data: '0x' + pad(100000) }] }] }] : sctx.rpc(c, m, p)) };
const tdeny = await simulateTx(tctx, { chain: 'base-sepolia', from: agent, to: USDC, data: '0xa9059cbb' + pad('0x6666666666666666666666666666666666666666') + pad(100000) });
check('send_transaction: an ERC-20 transfer to a denylisted address is denied (recipient, not token contract)', tdeny.policy.decision === 'deny' && tdeny.verdict === 'DO_NOT_SIGN', `${tdeny.verdict} · ${tdeny.policy.reasons.join('; ')}`);

check('nothing was ever signed for a chain (the RPC stub saw no transaction call)', broadcasts.length === 0, broadcasts.join(','));
rpcStub.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall security checks passed');
process.exit(failed ? 1 : 0);
