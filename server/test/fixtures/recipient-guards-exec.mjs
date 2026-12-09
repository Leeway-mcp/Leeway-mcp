// Test fixture (run by test/recipient-guards.js in a child process, one per setting): send_transaction end to end in
// process (executeTx with a mocked chain and a stub signer, nothing leaves this machine) for the new-recipient rule
// (LEEWAY_NEW_RECIPIENT) and allowance pins (LEEWAY_APPROVE_ALLOW). Prints one JSON object { <step>: result }.
// RG_UNATTENDED_AT=<step> turns LEEWAY_UNATTENDED=deny on from that step (the gate reads it per call).
const P = await import('../../src/policy.js');
const X = await import('../../src/execute.js');
const I = await import('../../src/intents.js');
const Ap = await import('../../src/approvals.js');
const { contractCallCheck } = await import('../../src/contracts.js');
const { CHAINS } = await import('../../src/data.js');
const { chainMock, prices } = await import('./signer-mocks.mjs');
const { simulateV1Answer, NATIVE } = await import('./sim-v1.mjs');

const lc = (s) => String(s ?? '').toLowerCase();
const pad = (a) => lc(a).slice(2).padStart(64, '0');
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const A = (n) => '0x' + n.repeat(40).slice(0, 40);
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // curated on base-sepolia (6 decimals)
const FROM = '0x9999999999999999999999999999999999999999';
const KNOWN = A('a1'), REP = A('b2'), NEW1 = A('71'), NEW2 = A('72'), NEW3 = A('73'), NEW4 = A('74'), NEW5 = A('75');
const ROUTER = A('ab'), POOL = A('ac'), POOL_SHARE = A('ad'); // allowlisted router and Aave-like pool; the pool's aToken
const SPENDER = A('5a'), SPENDER2 = A('5b'), EOA_SPENDER = A('5c');
const BRIDGE = A('b4'), TKN = A('7c'), NEW6 = A('76'), NEW7 = A('77'), NEW8 = A('78'); // an allowlisted bridge; a token without a price
const T_XFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const xfer = (token, a, b, v) => ({ address: token, topics: [T_XFER, '0x' + pad(a), '0x' + pad(b)], data: '0x' + word(v) });
const approval = (token, owner, spender, v) => ({ address: token, topics: [T_APPROVAL, '0x' + pad(owner), '0x' + pad(spender)], data: '0x' + word(v) });

const base = chainMock({ usdc: USDC });
const rpc = async (c, method, params) => {
  if (method === 'eth_getCode' && [ROUTER, POOL, POOL_SHARE, SPENDER, SPENDER2, BRIDGE, TKN].includes(lc(params[0]))) return '0x6080';
  if (method === 'eth_call' && lc(params[0]?.to) === TKN) { const sel = lc(params[0].data).slice(0, 10); if (sel === '0x313ce567') return '0x' + word(18); if (sel === '0x95d89b41') return '0x' + word(0x20) + word(3) + '544b4e'.padEnd(64, '0'); }
  if (method === 'eth_simulateV1') {
    return simulateV1Answer(params, (x) => {
      const to = lc(x.to), d = lc(x.data || x.input || '0x'), v = BigInt(x.value ?? 0);
      if (to === USDC && d.startsWith('0x095ea7b3')) return [approval(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
      if (to === USDC && d.startsWith('0xa9059cbb')) return [xfer(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
      // swapExactETHForTokens(amountOutMin, path, to, deadline): ETH to the router's pool, USDC from the pool to `to`
      if (to === ROUTER) return [xfer(NATIVE, x.from, POOL, v), xfer(USDC, POOL, '0x' + d.slice(10 + 64 * 2 + 24, 10 + 64 * 3), 300_000n)];
      // supply(asset, amount, onBehalfOf, referral): the asset goes to the pool's share token (named nowhere in the
      // calldata), the share token is minted to onBehalfOf
      // withdraw(asset, amount, to): the share token is burned (to the zero address), the asset paid back to `to`
      if (to === POOL && d.startsWith('0x69328dec')) return [xfer(POOL_SHARE, x.from, '0x' + '0'.repeat(40), BigInt('0x' + d.slice(74, 138))), xfer(USDC, POOL_SHARE, '0x' + d.slice(162, 202), BigInt('0x' + d.slice(74, 138)))];
      if (to === POOL) return [xfer(USDC, x.from, POOL_SHARE, BigInt('0x' + d.slice(74, 138))), xfer(POOL_SHARE, '0x' + '0'.repeat(40), '0x' + d.slice(162, 202), BigInt('0x' + d.slice(74, 138)))];
      // deposit(depositor, recipient, token, amount, destChainId): the bridge takes the tokens here, pays `recipient` elsewhere
      if (to === BRIDGE) return v > 0n ? [xfer(NATIVE, x.from, BRIDGE, v)] : [xfer(USDC, x.from, BRIDGE, BigInt('0x' + d.slice(10 + 64 * 3, 10 + 64 * 4)))];
      if (to === TKN && d.startsWith('0xa9059cbb')) return [xfer(TKN, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
      // a token's own multicall: here it only sets an allowance (red team AL I-1)
      if (to === USDC && d.startsWith('0xac9650d8')) return [approval(USDC, x.from, SPENDER, 1_000_000n)];
      if (d === '0x' && v > 0n) return [xfer(NATIVE, x.from, to, v)];
      return [];
    });
  }
  return base.rpc(c, method, params);
};
const sent = [];
const signer = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); }, signTypedData: async () => '0x' + '11'.repeat(65) };
// TKN has no price anywhere (an airdrop, an LP share)
const getJSON = async (u, i) => { const r = await prices(u, i); const k = TKN.slice(2); if (!String(u).toLowerCase().includes(k)) return r; if (!r?.coins) return {}; for (const c of Object.keys(r.coins)) { if (c.includes(k)) delete r.coins[c]; } return r; };
const ctx = { CHAINS, rpc, getJSON, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer };

const ETH_030 = 10n ** 14n, ETH_3 = 10n ** 15n; // $0.30 and $3 at the mock's $3000
const transfer = (to, amount) => '0xa9059cbb' + pad(to) + word(amount);
const approve = (spender, amount) => '0x095ea7b3' + pad(spender) + word(amount);
const routerSwap = (to) => '0x7ff36ab5' + word(0) + word(0x80) + pad(to) + word(4102444800) + word(2) + pad(NATIVE) + pad(USDC);
const supply = (amount) => '0x617ba037' + pad(USDC) + word(amount) + pad(FROM) + word(0);
const out = { _mode: P.policy.newRecipient };
const unattendedAt = process.env.RG_UNATTENDED_AT || '';
const step = async (name, to, { data = '0x', valueWei = 0n, approvalId } = {}) => {
  if (name === unattendedAt) process.env.LEEWAY_UNATTENDED = 'deny';
  const n = sent.length;
  const r = await X.executeTx(ctx, { chain: 'base-sepolia', to, data, valueWei, ...(approvalId && { approvalId }) });
  out[name] = { status: r.status, sent: sent.length - n, approved_by: r.approved_by ?? null, approval_id: r.approval_id ?? null, reason: String(r.reason ?? ''), reasons: r.reasons ?? r.simulation?.policy?.reasons ?? r.policy?.reasons ?? [], unattended: Boolean(r.unattended), pinned: r.simulation?.pinned_allowances ?? null };
  return r;
};

P.record({ valueUsd: 5, counterparty: KNOWN, memo: 'owner approved', approval: 'ABCDEF12' });
P.record({ valueUsd: 2, counterparty: REP, memo: 'policy', now: Date.now() - 86_400_000 });
P.record({ valueUsd: 2, counterparty: REP, memo: 'policy' });

const first = await step('native_micro_new', NEW1, { valueWei: ETH_030 });
await step('native_micro_known', KNOWN, { valueWei: ETH_030 });
await step('native_micro_repeat', REP, { valueWei: ETH_030 });
await step('usdc_new', USDC, { data: transfer(NEW1, 3_000_000n) });
await step('usdc_known', USDC, { data: transfer(KNOWN, 3_000_000n) });
await step('router_to_new', ROUTER, { data: routerSwap(NEW2), valueWei: ETH_030 });
await step('router_to_self', ROUTER, { data: routerSwap(FROM), valueWei: ETH_030 });
await step('pool_supply', POOL, { data: supply(3_000_000n) });
await step('pool_withdraw_burn', POOL, { data: '0x69328dec' + pad(USDC) + word(1_000_000n) + pad(FROM) });
P.createGrant({ counterparty: NEW3, maxUsdTotal: 20, hours: 1 });
await step('grant_named', NEW3, { valueWei: ETH_3 });
const unatt = process.env.LEEWAY_UNATTENDED; delete process.env.LEEWAY_UNATTENDED; // the owner set the mandate up before the unattended run
I.decideIntent(I.proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [NEW4], max_total_usd: 40, max_per_tx_usd: 20, hours: 2, max_transactions: 3, purpose: 'pay the contractor' }).id, 'approve', 'test');
if (unatt != null) process.env.LEEWAY_UNATTENDED = unatt;
await step('mandate_named', NEW4, { valueWei: ETH_030 });
// allowance pins
await step('approve_pinned_within', USDC, { data: approve(SPENDER, 50_000_000n) });
await step('approve_pinned_at_cap', USDC, { data: approve(SPENDER, 100_000_000n) });
await step('approve_pinned_above', USDC, { data: approve(SPENDER, 100_000_001n) });
await step('approve_pinned_unlimited', USDC, { data: approve(SPENDER, 2n ** 256n - 1n) });
await step('approve_not_pinned', USDC, { data: approve(SPENDER2, 50_000_000n) });
await step('approve_pinned_eoa', USDC, { data: approve(EOA_SPENDER, 50_000_000n) });
await step('revoke_pinned', USDC, { data: approve(SPENDER, 0n) });
// the owner approves the first payment to NEW1: it is sent once, and NEW1 is known from then on
if (first.status === 'pending_approval') {
  Ap.decide(first.approval_id, 'approve', 'cli');
  await step('owner_approved_new', NEW1, { valueWei: ETH_030, approvalId: first.approval_id });
  await step('after_owner_approval', NEW1, { valueWei: ETH_030 });
}
// red team AL regressions
await step('al1_router_dirty_word', ROUTER, { data: '0x7ff36ab5' + word(0) + word(0x80) + 'ff'.repeat(12) + lc(NEW6).slice(2) + word(4102444800) + word(2) + pad(NATIVE) + pad(USDC), valueWei: ETH_030 });
const bridge = (r, amount) => '0x7b939232' + pad(FROM) + pad(r) + pad(USDC) + word(amount) + word(10);
await step('al8_bridge_new', BRIDGE, { data: bridge(NEW7, 900_000n) });
await step('al8_bridge_known', BRIDGE, { data: bridge(KNOWN, 900_000n) });
await step('al2_usdc_to_router', USDC, { data: transfer(ROUTER, 900_000n) });
await step('al2_native_to_router', ROUTER, { valueWei: ETH_030 });
await step('al2_usdc_to_pinned_spender', USDC, { data: transfer(SPENDER, 900_000n) });
const al4 = await step('al4_unpriced_new', TKN, { data: transfer(NEW8, 10n ** 18n) });
out.al4_owner_reasons = al4.approval_id ? Ap.listApprovals().find((a) => a.id === al4.approval_id)?.reasons ?? null : null;
const mc = (calls) => { const enc = calls.map((c) => { const b = c.slice(2); return word(b.length / 2) + b.padEnd(Math.ceil(b.length / 64) * 64, '0'); }); let off = 32 * calls.length; const heads = []; for (const e of enc) { heads.push(word(off)); off += e.length / 2; } return '0xac9650d8' + word(0x20) + word(calls.length) + heads.join('') + enc.join(''); };
await step('i1_pinned_approve_in_multicall', USDC, { data: mc([approve(SPENDER, 1_000_000n), '0x12345678' + word(1) + word(2)]) });
// unattended from here on when RG_UNATTENDED_AT=late (the approve mode then refuses)
await step('late', NEW5, { valueWei: ETH_030 });
await step('late_pinned', USDC, { data: approve(SPENDER, 10_000_000n) });
// what simulate_tx shows for a pinned approve (the executor's ctx adds the same pin hook)
const { simulateTx } = await import('../../src/onchain.js');
const { pinAllows } = await import('../../src/approvalpins.js');
const sim = await simulateTx({ ...ctx, approvalPinned: pinAllows }, { chain: 'base-sepolia', from: FROM, to: USDC, data: approve(SPENDER, 20_000_000n) });
out._sim_pinned = sim.pinned_allowances ?? null;
out._sim_pinned_verdict = sim.verdict;
// a plain transfer of a non-curated, allowlisted token: the token is called, never taken for a new recipient (only the payee is)
out.token_not_recipient = (await simulateTx({ ...ctx, approvalPinned: pinAllows }, { chain: 'base-sepolia', from: FROM, to: TKN, data: transfer(KNOWN, 10n ** 18n) })).policy?.newRecipients ?? null;
out._approvals = Ap.listApprovals().length;
console.log(JSON.stringify(out));
