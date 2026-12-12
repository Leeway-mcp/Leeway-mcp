// Security regression tests (0.7.4 internal red-team review). In-process and offline: mocked simulation
// contexts, a local JSON-RPC stub that refuses every transaction, a stubbed GoPlus endpoint and fake
// clocks. test/redteam.js drives the same issues end to end through the MCP interface.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sec074-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();
const BASE_ENV = {
  LEEWAY_AGENT_KEY: key, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ADMIN_TOKEN: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'denied.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_APPROVAL_TTL_MIN: '600', // a long request TTL: the use window must no longer inherit it
};
Object.assign(process.env, BASE_ENV);
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_APPROVAL_USE_MIN']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const attempt = (p) => Promise.resolve().then(() => p).then((v) => v, (e) => ({ error: e.message }));

/* ---------- local JSON-RPC stub: USDC metadata reads; every transaction is refused ---------- */
const abiString = (s) => '0x' + '20'.padStart(64, '0') + s.length.toString(16).padStart(64, '0') + Buffer.from(s).toString('hex').padEnd(64, '0');
const refused = [];
const rpcStub = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const one = (m) => {
      const sel = m.params?.[0]?.data?.slice(0, 10);
      const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'eth_call' && sel === '0x06fdde03') return ok(abiString('USDC'));
      if (m.method === 'eth_call' && sel === '0x54fd4d50') return ok(abiString('2'));
      if (m.method === 'eth_call' && sel === '0x313ce567') return ok('0x' + '6'.padStart(64, '0'));
      if (m.method === 'eth_chainId') return ok('0x14a34');
      if (m.method === 'eth_getStorageAt') return ok('0x' + '0'.repeat(64));
      if (m.method === 'eth_getCode') return ok('0x');
      refused.push(m.method);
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

const { evaluate, createGrant, verifyLedger, record } = await import('../src/policy.js');
const { createApproval, decide, consume, getApproval, approvalsFile } = await import('../src/approvals.js');
const { executeTx, payX402 } = await import('../src/execute.js');
const { simulateTx, swapQuote, grantsAllowance, approvalCalls } = await import('../src/onchain.js');
const owner = await import('../src/owner.js');

/* ---------- mocked simulation context (the semantic token model of test/security.js) ---------- */
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const SPENDER = '0x5555555555555555555555555555555555555555';
const THIEF = '0x8888888888888888888888888888888888888888';
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const T_ADD_OWNER = '0x38109edc26e166b5579352ce56a50813177eb25208fd90d61f2f378386220220';
const approve = (spender, amount) => '0x095ea7b3' + pad(spender) + pad(BigInt(amount).toString(16));
function logsFor(c) {
  const d = c.data.toLowerCase(), sel = d.slice(0, 10), w = (i) => '0x' + d.slice(10 + i * 64, 74 + i * 64);
  if (sel === '0x095ea7b3') return [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from), '0x' + pad(w(0).slice(26))], data: w(1) }];
  return [];
}
const sctx = {
  CHAINS: data.CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map((c) => ({ status: '0x1', gasUsed: '0xc350', logs: logsFor(c) })) }));
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_estimateGas') return '0xc350';
    if (method === 'eth_call') return params[0].data === '0x313ce567' ? '0x' + pad(6) : params[0].data?.startsWith('0xdd62ed3e') ? '0x' + pad(0) : '0x' + pad(1);
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => (url.includes('coingecko.com/api/v3/simple/price') ? { ethereum: { usd: 3000 } } : url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : {}),
  tokenSecurity: async () => null,
  addressSecurity: async () => ({ phishing_activities: '0' }),
  evaluate,
};
// a node without eth_simulateV1: the server falls back to eth_call, no logs
const blind = { ...sctx, rpc: (c, m, p) => (m === 'eth_simulateV1' ? Promise.reject(new Error('the method eth_simulateV1 does not exist')) : sctx.rpc(c, m, p)) };
const sim = (ctx, args) => simulateTx(ctx, { chain: 'base-sepolia', from: agent, ...args });

/* ---------- F1: the calldata exemption matches token, spender and amount; untraced swaps need a human ---------- */
const exp = [{ token: USDC, spender: ROUTER, max: '5000000' }];
const f1a = await sim(blind, { to: USDC, data: approve(THIEF, 2n ** 256n - 1n), expectedApprovals: exp });
check('F1 untraced: approve(other spender) on an expected token is not exempt', f1a.granted_allowances?.length === 1 && f1a.policy.decision === 'needs_approval' && f1a.verdict !== 'SAFE_TO_SIGN', `${f1a.verdict} · ${f1a.policy.decision}`);
const f1b = await sim(blind, { to: USDC, data: approve(ROUTER, 6_000_000), expectedApprovals: exp });
check('F1 untraced: approve(router, more than sold) is not exempt', f1b.granted_allowances?.length === 1, f1b.verdict);
const f1c = await sim(blind, { to: USDC, data: approve(ROUTER, 5_000_000), expectedApprovals: exp });
check('F1 untraced: approve(router, exact sold amount) stays exempt', !f1c.granted_allowances, f1c.verdict);
const routeCtx = (base, router) => ({
  ...base,
  getJSON: async (url) => (url.includes('/routes?') ? { code: 0, data: { routeSummary: { amountOut: '4000000000000000', amountInUsd: '0.5', amountOutUsd: '0.5', gasUsd: '0.001', route: [[{ exchange: 'uniswap-v3' }]] } } }
    : url.includes('/route/build') ? { code: 0, data: { routerAddress: router, data: '0xe21fd0e9' + '00'.repeat(32), transactionValue: '0' } }
    : url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 }, [`base:${USDC_BASE}`]: { price: 1 } } } : base.getJSON(url)),
  rpc: async (c, m, p) => (m === 'eth_call' && p[0].data?.startsWith('0xdd62ed3e') ? '0x' + pad((10n ** 30n).toString(16)) : base.rpc(c, m, p)),
});
const q1 = await swapQuote(routeCtx(blind, ROUTER), { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: agent });
check('F1 swap_quote on an untraced simulation is never OK_TO_SWAP', q1.verdict !== 'OK_TO_SWAP' && q1.checks.some((c) => c.check === 'simulation_trace' && c.status === 'warn'), `${q1.verdict} · ${q1.checks.filter((c) => c.status !== 'pass').map((c) => c.check).join(',')}`);
const q2 = await swapQuote(routeCtx(sctx, USDC_BASE), { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: agent });
check('F1 swap_quote: a route whose router is the sold token is DO_NOT_SWAP', q2.verdict === 'DO_NOT_SWAP' && q2.checks.some((c) => c.check === 'router' && c.status === 'fail'), q2.verdict);
const q3 = await swapQuote(routeCtx(sctx, THIEF), { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: agent });
check('F1 swap_quote: a route to any router but the pinned KyberSwap router is DO_NOT_SWAP', q3.verdict === 'DO_NOT_SWAP' && !q3.tx, q3.verdict);
const q4 = await swapQuote(routeCtx(sctx, ROUTER.toUpperCase().replace('0X', '0x')), { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: agent });
check('F1 swap_quote: the pinned router (any letter case) on a traced node still passes', q4.verdict !== 'DO_NOT_SWAP' && q4.simulation?.status === 'success', `${q4.verdict} · ${q4.checks.filter((c) => c.status !== 'pass').map((c) => `${c.check}:${c.detail}`).join('; ')}`);

/* ---------- F2: operator and delegation rights count as allowances; revokes do not ---------- */
const A1 = pad(SPENDER), T = pad(1), F = pad(0), Z = pad(0), N = (n) => pad(n);
const GRANTS = {
  'ERC-777 authorizeOperator': '0x959b8c3f' + A1,
  'Aave approveDelegation': '0xc04a8a10' + A1 + N(10 ** 6),
  'Aave delegationWithSig': '0x0b52d558' + pad(agent) + A1 + N(5) + N(9) + N(27) + Z + Z,
  'Compound III allow': '0x110496e5' + A1 + T,
  'Compound III allowBySig': '0xbb24d994' + pad(agent) + A1 + T + Z + N(9) + N(27) + Z + Z,
  'Morpho setAuthorization': '0xeecea000' + A1 + T,
  'Morpho setAuthorizationWithSig': '0x8069218f' + pad(agent) + A1 + T + Z + N(9) + N(27) + Z + Z,
  'DAI Vat hope': '0xa3b22fc4' + A1,
  'ward rely': '0x65fae35e' + A1,
  'Balancer setRelayerApproval': '0xfa6e671d' + pad(agent) + A1 + T,
  'ERC-6909 setOperator': '0x558a7297' + A1 + T,
  'ERC-6909 approve(spender,id,amount)': '0x426a8493' + A1 + N(1) + N(5),
  'Uniswap v3 positions permit': '0x7ac2ff7b' + A1 + N(7) + N(9) + N(27) + Z + Z,
  'ERC-4494 permit': '0x745a41bc' + A1 + N(7) + N(9) + pad(128) + Z,
  'Uniswap v4 positions permitForAll': '0x3aea60f0' + pad(agent) + A1 + T + N(9) + Z + pad(192) + Z,
  'USDC permit(bytes signature)': '0x9fd5a6cf' + pad(agent) + A1 + N(5) + N(9) + pad(160) + Z,
  'EVC setAccountOperator': '0x9f5c462a' + pad(agent) + A1 + T,
  'approveAndCall': '0xcae9ca51' + A1 + N(5) + pad(96) + Z,
  'setApprovalForAll (ERC-721/1155/positions)': '0xa22cb465' + A1 + T,
};
const REVOKES = {
  'ERC-777 revokeOperator': '0xfad8b32a' + A1,
  'approveDelegation(x, 0)': '0xc04a8a10' + A1 + Z,
  'allow(x, false)': '0x110496e5' + A1 + F,
  'setAuthorization(x, false)': '0xeecea000' + A1 + F,
  'DAI nope': '0xdc4d20fa' + A1,
  'setOperator(x, false)': '0x558a7297' + A1 + F,
  'setApprovalForAll(x, false)': '0xa22cb465' + A1 + F,
  'approve(x, 0)': approve(SPENDER, 0).slice(2),
};
const missed = Object.entries(GRANTS).filter(([, d]) => !grantsAllowance(d.startsWith('0x') ? d : '0x' + d)).map(([k]) => k);
check(`F2 grantsAllowance recognises ${Object.keys(GRANTS).length} operator / delegation / permit variants`, !missed.length, missed.join(', ') || 'all');
const wrong = Object.entries(REVOKES).filter(([, d]) => grantsAllowance(d.startsWith('0x') ? d : '0x' + d)).map(([k]) => k);
check('F2 revokes of those rights still pass (no grant)', !wrong.length, wrong.join(', ') || 'none flagged');
const AUTH_OP = '0xf4caeb2d6ca8932a215a353d0703c326ec2d81fc68170f320eb2ab49e9df61f9';
const opCtx = { ...sctx, rpc: (c, m, p) => (m === 'eth_simulateV1' ? Promise.resolve([{ number: '0x10', calls: [{ status: '0x1', gasUsed: '0xc350', logs: [{ address: USDC, topics: [AUTH_OP, '0x' + pad(SPENDER), '0x' + pad(agent)], data: '0x' }] }] }]) : sctx.rpc(c, m, p)) };
const f2 = await sim(opCtx, { to: USDC, data: '0x959b8c3f' + A1 });
check('F2 ERC-777 AuthorizedOperator event: needs approval, listed as an operator right', f2.policy.decision === 'needs_approval' && f2.approvals.some((a) => a.type === 'operator') && f2.verdict === 'NEEDS_APPROVAL', `${f2.verdict} · ${f2.approvals.map((a) => a.type).join(',')}`);
createGrant({ counterparty: '0x7777777777777777777777777777777777777777', maxUsdTotal: 5, hours: 1 });
const f2g = await sim(sctx, { to: '0x7777777777777777777777777777777777777777', data: '0xeecea000' + A1 + T });
check('F2 a spend grant for the contract does not cover an operator right', f2g.policy.decision === 'needs_approval' && !f2g.policy.grant, f2g.policy.reasons.join('; '));

/* ---------- F4: strict calldata decoding, the token's own multicall ---------- */
const truncated = approve(SPENDER, 0).slice(0, 74) + '01';
check('F4 an approve with a truncated amount word counts as a grant (malformed)', grantsAllowance(truncated) && approvalCalls(truncated)[0].malformed === 'truncated arguments');
const dirty = '0x095ea7b3' + 'ff'.repeat(12) + SPENDER.slice(2) + pad(5);
check('F4 an approve with dirty upper bits in the address word counts as a grant', grantsAllowance(dirty));
const mc = (sel, prefixWords, calls) => {
  const head = prefixWords.length + 1, enc = calls.map((c) => c.slice(2));
  let tail = pad(calls.length), body = '', off = calls.length * 32;
  for (const e of enc) { tail += pad(off.toString(16)); const len = e.length / 2, padded = e.padEnd(Math.ceil(len / 32) * 64, '0'); body += pad(len.toString(16)) + padded; off += 32 + padded.length / 2; }
  return sel + prefixWords.join('') + pad((head * 32).toString(16)) + tail + body;
};
check('F4 approve inside multicall(bytes[]) is seen', grantsAllowance(mc('0xac9650d8', [], [approve(SPENDER, 5)])));
check('F4 approve inside multicall(uint256 deadline, bytes[]) is seen', grantsAllowance(mc('0x5ae401dc', [pad(9)], [approve(SPENDER, 0), '0x959b8c3f' + A1])));
check('F4 nested multicall is seen', grantsAllowance(mc('0xac9650d8', [], [mc('0xac9650d8', [], [approve(SPENDER, 5)])])));
check('F4 a multicall of revokes only grants nothing', !grantsAllowance(mc('0xac9650d8', [], [approve(SPENDER, 0), '0xfad8b32a' + A1])));
check('F4 an undecodable multicall counts as a grant', grantsAllowance('0xac9650d8' + pad(32) + pad(5)));
const f4 = await sim(blind, { to: USDC, data: truncated });
check('F4 untraced truncated approve: needs approval, not SAFE_TO_SIGN', f4.policy.decision === 'needs_approval' && f4.verdict === 'NEEDS_APPROVAL', f4.verdict);

/* ---------- F3: the sender's own account ---------- */
const self = await sim(sctx, { to: agent, data: '0x0f0f3f24' + A1 });
check('F3 simulate: calldata to the sender\'s own account is never SAFE_TO_SIGN', self.verdict !== 'SAFE_TO_SIGN' && self.warnings.some((w) => /own account/.test(w.message)), self.verdict);
const ownCtx = { ...sctx, rpc: (c, m, p) => (m === 'eth_simulateV1' ? Promise.resolve([{ number: '0x10', calls: [{ status: '0x1', gasUsed: '0xc350', logs: [{ address: agent, topics: [T_ADD_OWNER, '0x' + pad(1)], data: '0x' }] }] }]) : sctx.rpc(c, m, p)) };
const added = await sim(ownCtx, { to: '0x9999999999999999999999999999999999999999', data: '0x12345678' });
check('F3 simulate: an AddOwner event from the sender\'s account is DO_NOT_SIGN', added.verdict === 'DO_NOT_SIGN', added.verdict);
const ownTx = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: agent, data: '0xb61d27f6' + A1 + Z + pad(96) + Z }));
check('F3 send_transaction: calldata to the agent\'s own address is refused outright', ownTx.status === 'blocked' && /own account/.test(ownTx.reason), ownTx.reason || ownTx.error);

/* ---------- B2: reputation fails closed ---------- */
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => (String(url).includes('gopluslabs.io') ? new Response(JSON.stringify({ code: 4029, message: 'too many requests' }), { status: 200, headers: { 'content-type': 'application/json' } }) : realFetch(url, init));
const addrErr = await attempt(data.addressSecurity('0x098B716B8Aaf21512996dC57EB0615e2383E2f96'));
check('B2 data.addressSecurity throws on GoPlus code 4029 (never returns "no data")', /unavailable/.test(addrErr?.error ?? ''), addrErr?.error ?? JSON.stringify(addrErr));
const tokErr = await attempt(data.tokenSecurity('base', USDC_BASE));
check('B2 data.tokenSecurity throws on GoPlus code 4029', /unavailable/.test(tokErr?.error ?? ''), tokErr?.error ?? JSON.stringify(tokErr));
const down = { ...sctx, addressSecurity: data.addressSecurity };
// an address no list names (the Lazarus address below is on the bundled OFAC SDN list: recipient screening denies it outright)
const UNLISTED = '0x0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const unknownRep = await sim(down, { to: UNLISTED, data: '0x', valueWei: 10n ** 13n });
check('B2 simulate with GoPlus rate-limited: not SAFE_TO_SIGN, needs approval, reputation unavailable', unknownRep.verdict !== 'SAFE_TO_SIGN' && unknownRep.policy.decision === 'needs_approval' && unknownRep.reputation === 'unavailable', `${unknownRep.verdict} · ${unknownRep.policy.decision}`);
const lazarus = await sim(down, { to: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96', data: '0x', valueWei: 10n ** 13n });
check('B2 simulate with GoPlus rate-limited: the OFAC-listed Lazarus address is still a hard deny (recipient screening works offline)', lazarus.verdict === 'DO_NOT_SIGN' && lazarus.policy.decision === 'deny' && lazarus.policy.reasons.some((r) => r.startsWith('sanctioned address (OFAC SDN')), `${lazarus.verdict} · ${lazarus.policy.decision}`);
const nullRep = await sim({ ...sctx, addressSecurity: async () => null }, { to: SPENDER, data: '0x', valueWei: 10n ** 13n });
check('B2 simulate: a reputation answer of null is unavailable, not clean', nullRep.reputation === 'unavailable' && nullRep.policy.decision === 'needs_approval', nullRep.verdict);
createGrant({ counterparty: 'grant.example', maxUsdTotal: 5, hours: 1 });
const ev = evaluate({ valueUsd: 0.5, merchant: 'grant.example', reputationUnavailable: true });
check('B2 policy: reputation unavailable asks a human, even within a grant or the micro-allowance', ev.decision === 'needs_approval' && !ev.grant, ev.reasons.join('; '));
const { createServer } = await import('../src/tools.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const [ta, tb] = InMemoryTransport.createLinkedPair();
await createServer().connect(ta);
const mcp = new Client({ name: 'sec074', version: '1' }); await mcp.connect(tb);
const tool = async (name, args) => { const r = await mcp.callTool({ name, arguments: args }); return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text); };
const chk = await tool('check_address', { address: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96' });
check('B2 check_address with GoPlus rate-limited: flagged null, reputation unavailable', chk.flagged === null && chk.reputation === 'unavailable', JSON.stringify(chk).slice(0, 120));
const pol = await tool('policy_check', { value_usd: 0.5, recipient: UNLISTED });
check('B2 policy_check with GoPlus rate-limited: needs_approval, not allow', pol.decision === 'needs_approval' && pol.reputation === 'unavailable', pol.decision);
const polListed = await tool('policy_check', { value_usd: 0.5, recipient: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96' });
check('B2 policy_check with GoPlus rate-limited: the OFAC-listed address is denied', polListed.decision === 'deny', polListed.decision);
const scan = await tool('scan_token', { address: USDC, chain: 'base-sepolia' });
check('B2 scan_token with GoPlus rate-limited: limited result, no risk score', scan.limited === true && scan.risk_score === null && scan.reputation === 'unavailable', scan.verdict);
await mcp.close();
globalThis.fetch = realFetch;

/* ---------- R1: an approval is single-use for good (ledger record), across processes and file edits ---------- */
const xparams = (n) => ({ kind: 'x402', url: `https://shop.example/${n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '5000000', network: 'base-sepolia' });
const req = (n) => createApproval({ kind: 'x402', params: xparams(n), summary: `pay #${n}`, valueUsd: 5, reasons: ['test'], counterparty: 'shop.example' });
const consumeInChild = (id, params) => {
  const code = `const { consume } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'approvals.js')).href)}); process.stdout.write(JSON.stringify(consume(${JSON.stringify(id)}, ${JSON.stringify(params)})));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env }, encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return `child failed: ${r.stderr.trim().split('\n').at(-1)}`; }
};
const restoreUnused = (id) => { const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); Object.assign(db.items.find((x) => x.id === id), { used: false, usedAt: undefined }); fs.writeFileSync(approvalsFile, JSON.stringify(db)); };
const r0 = req(0);
const decided = decide(r0.id, 'approve', 'test');
const useMin = (Date.parse(decided.use_by) - Date.now()) / 60_000;
check('hardening: the use window defaults to 15 min and no longer inherits LEEWAY_APPROVAL_TTL_MIN (600)', useMin > 14 && useMin <= 15.01, `${useMin.toFixed(2)} min`);
check('R1 first use of an approval succeeds', consume(r0.id, xparams(0)) === null);
check('R1 approval_status shows used and used_at', getApproval(r0.id).used === true && Boolean(getApproval(r0.id).used_at));
restoreUnused(r0.id);
const again = consumeInChild(r0.id, xparams(0));
check('R1 used flag set back to false + a new process: refused (no owner key)', typeof again === 'string' && /already used/.test(again), String(again));
// the same with an owner key: the signed decision is still valid, the ledger record refuses it
const ownerKeyFile = BASE_ENV.LEEWAY_OWNER_KEY_FILE;
owner.initOwnerKey('correct horse battery staple');
const ok = owner.unlockOwnerKey('correct horse battery staple');
const r1 = req(1);
decide(r1.id, 'approve', 'cli', { signer: ok });
check('R1 owner-key mode: a signed approval is usable once', consume(r1.id, xparams(1)) === null);
restoreUnused(r1.id);
const replay = [1, 2, 3].map(() => consumeInChild(r1.id, xparams(1)));
check('R1 owner-key mode: used:false + 3 new processes inside use_by: every reuse refused', replay.every((x) => typeof x === 'string' && /already used/.test(x)), replay.join(' | '));
// editing the consumption record out of the middle of the ledger breaks the hash chain: approvals stop
record({ valueUsd: 0.1, counterparty: 'after.example' });
const logFile = verifyLedger().file;
const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
const backup = lines.join('\n') + '\n';
fs.writeFileSync(logFile, lines.filter((l) => !l.includes(`"approval":"${r1.id}"`)).join('\n') + '\n');
restoreUnused(r1.id);
const edited = consumeInChild(r1.id, xparams(1));
check('R1 removing the consumption entry from the ledger: refused (chain broken)', typeof edited === 'string' && /fails verification/.test(edited), String(edited));
fs.writeFileSync(logFile, backup);
check('R1 consumption entries do not count as spends', evaluate({ valueUsd: 0 }).remainingTodayUsd === 4.9, String(evaluate({ valueUsd: 0 }).remainingTodayUsd));
void ownerKeyFile;

/* ---------- gate: a deny holds even with an approval; hints; structured broadcast failures ---------- */
const payTo = '0x2222222222222222222222222222222222222222';
const merchant = (price) => async (url, init) => (init?.headers?.['X-PAYMENT'] ? new Response('{"ok":true}', { status: 200 }) : new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC, payTo, maxAmountRequired: price, maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'Content-Type': 'application/json' } }));
const xctx = { ...sctx, addressSecurity: async () => ({ phishing_activities: '0' }) };
const parked = await attempt(payX402(xctx, { url: 'https://big.example/x', fetchImpl: merchant('3000000') }));
check('hint: without LEEWAY_ADMIN_TOKEN the next step does not mention the admin endpoint', parked.status === 'pending_approval' && !/admin endpoint/.test(parked.next), parked.next || parked.error);
const dparams = { kind: 'x402', url: 'https://denied.example/x', payTo, asset: USDC, amount: '3000000', network: 'base-sepolia' };
const dreq = createApproval({ kind: 'x402', params: dparams, summary: 'denied later', valueUsd: 3, reasons: ['test'] });
decide(dreq.id, 'approve', 'cli', { signer: ok });
const denied = await attempt(payX402(xctx, { url: 'https://denied.example/x', fetchImpl: merchant('3000000'), approvalId: dreq.id }));
check('gate: a denylisted merchant stays denied even with a valid owner approval (approval not consumed)', denied.status === 'blocked' && /policy denied/.test(denied.reason) && getApproval(dreq.id).used === false, denied.reason || denied.error);
const repDown = await attempt(payX402({ ...xctx, addressSecurity: async () => { throw new Error('GoPlus down'); } }, { url: 'https://cheap.example/x', fetchImpl: merchant('100000') }));
check('B2 x402: a micro-payment whose pay-to reputation is unavailable needs a human', repDown.status === 'pending_approval', repDown.status || repDown.error);
const sent = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: SPENDER, data: '0x', valueWei: 10n ** 11n }));
check('broadcast error: structured {status: "failed", reason}, no raw throw', sent.status === 'failed' && typeof sent.reason === 'string' && !sent.error, JSON.stringify(sent).slice(0, 140));

/* ---------- hardening: numeric settings are validated, fail closed ---------- */
const cli = (env, ...args) => spawnSync(process.execPath, [path.join(SRC, 'index.js'), ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
for (const [k, v] of [['LEEWAY_GRANT_MAX_HOURS', 'abc'], ['LEEWAY_GRANT_MAX_HOURS', '100000'], ['LEEWAY_GRANT_MAX_USD', '-1'], ['LEEWAY_APPROVAL_USE_MIN', '1e9'], ['LEEWAY_APPROVAL_USE_MIN', '61'], ['LEEWAY_APPROVAL_TTL_MIN', 'abc'], ['LEEWAY_DAILY_LIMIT_USD', 'lots']]) {
  const r = cli({ [k]: v, LEEWAY_OWNER_KEY_FILE: path.join(dir, 'none.json') }, 'grant', 'shop.example', '20', '100000');
  check(`config: ${k}=${v} refuses to start with a clear error`, r.status === 1 && r.stderr.includes(k) && /refusing to start/.test(r.stderr), r.stderr.trim().split('\n').at(-1));
}
const fine = cli({ LEEWAY_GRANT_MAX_HOURS: '', LEEWAY_APPROVAL_USE_MIN: '' }, 'help');
check('config: empty values count as unset (bundle forms)', fine.status === 0, fine.stderr.trim());

check('nothing was ever broadcast (the RPC stub refused every transaction call)', !refused.some((m) => m !== 'eth_sendRawTransaction' && /send/i.test(m)), [...new Set(refused)].join(','));
rpcStub.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall 0.7.4 security checks passed');
process.exit(failed ? 1 : 0);
