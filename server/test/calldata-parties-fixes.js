// N3 (1.12) review fixes: the addresses calldata names (onchain.js namedArgs / namedHex / revokeShape, simulateTx;
// policy.js evaluateEnv), on both paths: "MCP" is simulateTx with no fee (send_transaction, revoke_allowance), "FW" the
// same call with the client's fee fields (firewall eth_sendTransaction), and execute.js guardCalls, the firewall gate.
// Each run with the denylist only and with LEEWAY_ALLOWLIST_PARTIES=on:
//   F1 amounts are not addresses: Uniswap v4 actions (Universal Router V4_SWAP, PositionManager modifyLiquidities),
//      SwapRouter02 sweepToken, V2 addLiquidity, 1inch swap, CoW EthFlow createOrder are decoded; a word equal to an
//      amount the simulation traced is that amount; an undecoded word still parks, as a number with no allowlist hint
//   F2 all-ones numbers (type(uint128).max of a V3 fee collection) are not addresses
//   F3 Permit2 approve(token, spender, 0, 0) is a revoke of the spender (the token word is not one), plain with its event
//   F4 every revoke shape (decreaseAllowance, revokeOperator, nope, Permit2 lockdown, deny, revokeRole) of a denylisted
//      spender goes through when confirmed, is parked when not, and is never refused; a value-moving call still is
//   F5 both paths, with and without client fee fields, reach the same decision
//   F6 an unverified revoke of an off-list spender is parked with revoke wording
//   the cap reasons, and the Telegram card keeps the "add it to the allowlist" hint
// Offline: the repo's chain mocks only, every child in its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP;
// nothing signed, no network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
// CPF_SRC_DIR: another server/src to run the same checks against (a comparison with an earlier tree)
const SRC = process.env.CPF_SRC_DIR || path.join(path.dirname(SELF), '..', 'src');
const FIX = path.join(path.dirname(SELF), 'fixtures');
const MODE = process.argv[2] || 'main';
const lc = (s) => String(s ?? '').toLowerCase();
const rep = (b) => '0x' + b.repeat(20);

const FROM = '0x9999999999999999999999999999999999999999';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // base-sepolia, a known token
const MEME = rep('77'); // an 18-decimal token outside the known list, $0.000001
const A = rep('aa'); // a listed friend (no code)
const B = rep('bb'); // an account (no code): denylisted, or off the allowlist
const DENYX = rep('5e'); // an unrelated denylisted address
const V2R = rep('10'), PAIR = rep('20'), SR02 = rep('30'), V3POOL = rep('40'), UR = rep('50'), V4PM = rep('60'), POSM = rep('61'), HOOK = rep('62');
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const VAULT = rep('11'), AAVE = rep('80'), GATEWAY = rep('82'), AAVE_UNLISTED = rep('84'), VDEBT = rep('85');
const COMET = rep('e0'), ONEINCH = rep('a0'), EXEC1 = rep('a1'), ETHFLOW = rep('c2'), NPM = rep('d0'), MORPHO = rep('d1'), VAT = rep('d2');
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const CONTRACTS = [MEME, V2R, PAIR, SR02, V3POOL, UR, V4PM, POSM, HOOK, PERMIT2, VAULT, AAVE, GATEWAY, AAVE_UNLISTED, VDEBT, COMET, ONEINCH, EXEC1, ETHFLOW, NPM, MORPHO, VAT];
const LIST = [A, USDC, V2R, PAIR, SR02, V3POOL, UR, V4PM, POSM, HOOK, PERMIT2, VAULT, AAVE, GATEWAY, VDEBT, COMET, ONEINCH, EXEC1, ETHFLOW, NPM, MORPHO, VAT].join(',');

const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const aw = (a) => word(BigInt(a));
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const T_PERMIT2_APPROVAL = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
const T_PERMIT2_LOCKDOWN = '0x89b1add15eff56b3dfe299ad94e01f2b52fbcb80ae1a3baea6ae8c04cb2b98a4';
const ZERO = rep('00');
const MAX96 = (1n << 96n) - 1n, MAX128 = (1n << 128n) - 1n, MAX160 = (1n << 160n) - 1n;
const DL = word(4_000_000_000n);
const BIG = 5n * 10n ** 24n; // 5M tokens of an 18-decimal token, above 2^80: its word reads as an address with no code
const OUT = BIG + 10n ** 22n; // what a swap with minimum BIG really delivers (never equal to the minimum)
const SMALL = 10n ** 20n;
const bytesArg = (h) => word(BigInt(h.length / 2)) + (h.length ? h.padEnd(Math.ceil(h.length / 64) * 64, '0') : '');
const bytesArr = (items) => { const tail = items.map(bytesArg); let off = 32n * BigInt(items.length); const heads = []; for (const t of tail) { heads.push(word(off)); off += BigInt(t.length / 2); } return word(BigInt(items.length)) + heads.join('') + tail.join(''); };
// abi.encode(bytes a, bytes[] b) (the Universal Router plan, a v4 actions plan)
const plan = (a, items) => { const x = bytesArg(a); return word(64n) + word(64n + BigInt(x.length / 2)) + x + bytesArr(items); };
const ur = (cmds, inputs) => { const p = plan(cmds, inputs); return '0x3593564c' + word(96n) + word(96n + BigInt(bytesArg(cmds).length / 2)) + DL + p.slice(128); };
const sig65 = 'ab'.repeat(32) + 'cd'.repeat(32) + '1b';
const urPermit = aw(USDC) + word(MAX160) + word((1n << 48n) - 1n) + word(0n) + aw(UR) + DL + word(224n) + bytesArg(sig65);
// Uniswap v4 actions: SWAP_EXACT_IN_SINGLE 0x06, SWAP_EXACT_IN 0x07, SETTLE_ALL 0x0c, TAKE 0x0e, TAKE_ALL 0x0f, MINT_POSITION 0x02, SETTLE_PAIR 0x0d
const poolKey = (hooks = ZERO) => aw(USDC) + aw(MEME) + word(3000n) + word(60n) + aw(hooks);
const v4Single = (min, hookData = '') => word(32n) + poolKey() + word(1n) + word(5_000_000n) + word(min) + word(9n * 32n) + bytesArg(hookData);
const pathKey = (cur, hookData = '') => aw(cur) + word(3000n) + word(60n) + aw(HOOK) + word(160n) + bytesArg(hookData);
const v4Multi = (min, hookData = '') => {
  const keys = [pathKey(rep('7a')), pathKey(MEME, hookData)];
  let off = 64n; const heads = [];
  for (const k of keys) { heads.push(word(off)); off += BigInt(k.length / 2); }
  const arr = word(2n) + heads.join('') + keys.join('');
  return word(32n) + aw(USDC) + word(128n) + word(5_000_000n) + word(min) + arr;
};
const v4Swap = (swap, take = aw(MEME) + word(BIG)) => plan('070c0f'.replace('07', swap[0]), [swap[1], aw(USDC) + word(5_000_000n), take]);
const v4Take = (to, amt) => plan('060c0e', [v4Single(SMALL), aw(USDC) + word(5_000_000n), aw(MEME) + aw(to) + word(amt)]);
const mintParams = (owner) => poolKey() + word(BigInt.asUintN(256, -600n)) + word(600n) + word(10n ** 18n) + word(BIG) + word(BIG) + aw(owner) + word(12n * 32n) + bytesArg('');
const modifyLiquidities = (owner) => { const unlock = plan('020d', [mintParams(owner), aw(USDC) + aw(MEME)]); return '0xdd46508f' + word(64n) + DL + bytesArg(unlock); };
const xfer = (token, f, t, v) => ({ address: token, topics: [T_TRANSFER, pad(f), pad(t)], data: '0x' + word(v) });
const approvalLog = (token, owner, spender, v) => ({ address: token, topics: [T_APPROVAL, pad(owner), pad(spender)], data: '0x' + word(v) });
const p2ApprovalLog = (owner, token, spender, amt) => ({ address: PERMIT2, topics: [T_PERMIT2_APPROVAL, pad(owner), pad(token), pad(spender)], data: '0x' + word(amt) + word(0n) });
const p2LockdownLog = (owner, token, spender) => ({ address: PERMIT2, topics: [T_PERMIT2_LOCKDOWN, pad(owner)], data: '0x' + aw(token) + aw(spender) });
const swapLogs = (pool, out = OUT) => (x) => [xfer(USDC, x.from, pool, 5_000_000n), xfer(MEME, pool, x.from, out)];
const oneinch = (sel, min) => sel + aw(EXEC1) + aw(USDC) + aw(MEME) + aw(EXEC1) + aw(FROM) + word(5_000_000n) + word(min) + word(4n) + (sel === '0x12aa3caf' ? word(320n) + word(352n) + word(0n) : word(288n)) + bytesArg(word(160n) + aw(V3POOL) + word(5_000_000n));

// legitimate calls (and the S4 attack controls): to, data, value, the logs the node traces
const CASES = {
  ur_v4_big_min: { to: UR, data: ur('10', [v4Swap(['06', v4Single(BIG)])]), logs: swapLogs(V4PM) },
  ur_permit_v4_big_min: { to: UR, data: ur('0a10', [urPermit, v4Swap(['06', v4Single(BIG)])]), logs: swapLogs(V4PM) },
  ur_v4_multihop_big_min: { to: UR, data: ur('10', [v4Swap(['07', v4Multi(BIG)])]), logs: swapLogs(V4PM) },
  ur_v4_sub_plan: { to: UR, data: ur('21', [plan('10', [v4Swap(['06', v4Single(BIG)])])]), logs: swapLogs(V4PM) },
  oneinch_v5_big_min: { to: ONEINCH, data: oneinch('0x12aa3caf', BIG), logs: swapLogs(EXEC1) },
  oneinch_v6_big_min: { to: ONEINCH, data: oneinch('0x07ed2379', BIG), logs: swapLogs(EXEC1) },
  cow_ethflow_big_buy: { to: ETHFLOW, data: '0x322bba21' + aw(MEME) + aw(FROM) + word(10n ** 15n) + word(BIG) + '3c'.repeat(32) + word(0n) + word(0x7fffffffn) + word(0n) + word(42n), value: 10n ** 15n, logs: (x) => [xfer(NATIVE, x.from, ETHFLOW, 10n ** 15n)] },
  sr02_multicall_sweep_big: { to: SR02, data: '0x5ae401dc' + DL + word(64n) + bytesArr(['04e45aaf' + aw(USDC) + aw(MEME) + word(3000n) + word(2n) + word(5_000_000n) + word(BIG) + word(0n), 'df2ab5bb' + aw(MEME) + word(BIG) + aw(FROM)]), logs: (x) => [xfer(USDC, x.from, V3POOL, 5_000_000n), xfer(MEME, V3POOL, SR02, OUT), xfer(MEME, SR02, x.from, OUT)] },
  v2_add_liquidity_big: { to: V2R, data: '0xe8e33700' + aw(USDC) + aw(MEME) + word(2_000_000n) + word(BIG) + word(1_900_000n) + word(BIG - 10n ** 23n) + aw(FROM) + DL, logs: (x) => [xfer(USDC, x.from, PAIR, 2_000_000n), xfer(MEME, x.from, PAIR, BIG + 1n), xfer(PAIR, ZERO, x.from, 10n ** 12n)] },
  posm_mint_big: { to: POSM, data: modifyLiquidities(FROM), logs: (x) => [xfer(USDC, x.from, V4PM, 2_000_000n), xfer(MEME, x.from, V4PM, BIG + 1n)] },
  // F2: type(uint128).max in a V3 fee collection, alone and after decreaseLiquidity
  npm_collect_max128: { to: NPM, data: '0xfc6f7865' + word(123n) + aw(FROM) + word(MAX128) + word(MAX128), logs: (x) => [xfer(USDC, V3POOL, x.from, 1_000_000n), xfer(MEME, V3POOL, x.from, SMALL)] },
  npm_decrease_collect: { to: NPM, data: '0xac9650d8' + word(32n) + bytesArr(['0c49ccbe' + word(123n) + word(10n ** 15n) + word(0n) + word(0n) + DL, 'fc6f7865' + word(123n) + aw(FROM) + word(MAX128) + word(MAX128)]), logs: (x) => [xfer(USDC, V3POOL, x.from, 1_000_000n), xfer(MEME, V3POOL, x.from, SMALL)] },
  unknown_max96_max128: { to: VAULT, data: '0x77777777' + word(MAX96) + word(MAX128) + word(5_000_000n), logs: (x) => [xfer(USDC, x.from, VAULT, 5_000_000n)] },
  // F1: undecoded calldata. A word equal to the traced amount is that amount; any other still parks
  unknown_word_is_traced_amount: { to: VAULT, data: '0x77777777' + word(BIG), logs: (x) => [xfer(USDC, x.from, VAULT, 5_000_000n), xfer(MEME, VAULT, x.from, BIG)] },
  unknown_word_number: { to: VAULT, data: '0x77777777' + word(BIG + 7n), logs: (x) => [xfer(USDC, x.from, VAULT, 5_000_000n), xfer(MEME, VAULT, x.from, BIG)] },
  // what the decoding still reads: a v4 TAKE to an account, a hook's data naming one, a position minted to one
  ur_v4_take_to_b: { to: UR, data: ur('10', [v4Take(B, SMALL)]), logs: swapLogs(V4PM, SMALL) },
  ur_v4_hookdata_names_b: { to: UR, data: ur('10', [v4Swap(['06', v4Single(BIG, aw(B))])]), logs: swapLogs(V4PM) },
  ur_v4_multihop_hookdata_b: { to: UR, data: ur('10', [v4Swap(['07', v4Multi(BIG, aw(B))])]), logs: swapLogs(V4PM) },
  posm_mint_to_b: { to: POSM, data: modifyLiquidities(B), logs: (x) => [xfer(USDC, x.from, V4PM, 2_000_000n)] },
  aave_gateway_pool_unlisted: { to: GATEWAY, data: '0x474cf53d' + aw(AAVE_UNLISTED) + aw(FROM) + word(0n), value: 10n ** 15n, logs: (x) => [xfer(NATIVE, x.from, GATEWAY, 10n ** 15n)] },
  // S4: a $0 typed setter naming B, the same under an unknown selector, depositFor(B, 20 USDC), depositFor(B, $0.50)
  s4_setter_names_b: { to: VAULT, data: '0x205c2878' + aw(B) + word(0n), logs: () => [] },
  s4_unknown_setter_names_b: { to: VAULT, data: '0xaaaa0001' + aw(B), logs: () => [] },
  s4_depositFor_b: { to: VAULT, data: '0x2f4f21e2' + aw(B) + word(20_000_000n), logs: (x) => [xfer(USDC, x.from, VAULT, 20_000_000n)] },
  s4_depositFor_b_micro: { to: VAULT, data: '0x2f4f21e2' + aw(B) + word(500_000n), logs: (x) => [xfer(USDC, x.from, VAULT, 500_000n)] },
  // 1.11: a $0 call on a contract off the allowlist (the counterparty)
  offlist_zero_call: { to: MEME, data: '0x095ea7b3' + aw(B) + word(0n), logs: (x) => [approvalLog(MEME, x.from, B, 0n)] },
};
// revokes of B (denylisted in one run, off the allowlist in the other)
const lockdown = (pairs) => '0xcc53287f' + word(32n) + word(BigInt(pairs.length)) + pairs.map(([t, s]) => aw(t) + aw(s)).join('');
const REVOKES = {
  rv_approve0_known: { to: USDC, data: '0x095ea7b3' + aw(B) + word(0n), logs: (x) => [approvalLog(USDC, x.from, B, 0n)] },
  rv_decreaseAllowance_known: { to: USDC, data: '0xa457c2d7' + aw(B) + word(5_000_000n), logs: (x) => [approvalLog(USDC, x.from, B, 0n)] },
  rv_decreaseAllowance_unknown_nologs: { to: MEME, data: '0xa457c2d7' + aw(B) + word(5n), logs: () => [] },
  rv_decreaseAllowance_in_multicall: { to: MEME, data: '0xac9650d8' + word(32n) + bytesArr(['a457c2d7' + aw(B) + word(5n)]), logs: () => [] },
  rv_permit2_approve0_event: { to: PERMIT2, data: '0x87517c45' + aw(USDC) + aw(B) + word(0n) + word(0n), logs: (x) => [p2ApprovalLog(x.from, USDC, B, 0n)] },
  rv_permit2_approve0_wrong_token_event: { to: PERMIT2, data: '0x87517c45' + aw(USDC) + aw(B) + word(0n) + word(0n), logs: (x) => [p2ApprovalLog(x.from, MEME, B, 0n)] },
  rv_permit2_approve0_nologs: { to: PERMIT2, data: '0x87517c45' + aw(USDC) + aw(B) + word(0n) + word(0n), logs: () => [] },
  rv_permit2_lockdown: { to: PERMIT2, data: lockdown([[USDC, B]]), logs: (x) => [p2LockdownLog(x.from, USDC, B)] },
  rv_permit2_lockdown_two: { to: PERMIT2, data: lockdown([[USDC, B], [MEME, DENYX]]), logs: (x) => [p2LockdownLog(x.from, USDC, B), p2LockdownLog(x.from, MEME, DENYX)] },
  rv_permit2_lockdown_nologs: { to: PERMIT2, data: lockdown([[USDC, B]]), logs: () => [] },
  rv_erc777_revokeOperator: { to: MEME, data: '0xfad8b32a' + aw(B), logs: () => [] },
  rv_nope: { to: VAT, data: '0xdc4d20fa' + aw(B), logs: () => [] },
  rv_deny_ward: { to: VAT, data: '0x9c52a7f1' + aw(B), logs: () => [] },
  rv_revokeRole: { to: VAULT, data: '0xd547741f' + '9f'.repeat(32) + aw(B), logs: () => [] },
  rv_comet_allow_false: { to: COMET, data: '0x110496e5' + aw(B) + word(0n), logs: () => [] },
  rv_morpho_setAuthorization_false: { to: MORPHO, data: '0xeecea000' + aw(B) + word(0n), logs: () => [] },
  rv_aave_approveDelegation0: { to: VDEBT, data: '0xc04a8a10' + aw(B) + word(0n), logs: () => [] },
  // value-moving calls of a revoke's shape: refused as before (a lockdown-shaped call that takes 20 USDC, a
  // decreaseAllowance sent with native value)
  rv_lockdown_shaped_takes_usdc: { to: VAULT, data: lockdown([[USDC, B]]), logs: (x) => [xfer(USDC, x.from, VAULT, 20_000_000n)] },
  rv_decrease_with_value: { to: USDC, data: '0xa457c2d7' + aw(B) + word(5n), value: 1n, logs: (x) => [xfer(NATIVE, x.from, USDC, 1n)] },
};

async function mocks(SRCDIR, cases) {
  const P = await import(pathToFileURL(path.join(SRCDIR, 'policy.js')).href);
  const { contractCallCheck } = await import(pathToFileURL(path.join(SRCDIR, 'contracts.js')).href);
  const { CHAINS } = await import(pathToFileURL(path.join(SRCDIR, 'data.js')).href);
  const { chainMock, prices } = await import(pathToFileURL(path.join(FIX, 'signer-mocks.mjs')).href);
  const { simulateV1Answer } = await import(pathToFileURL(path.join(FIX, 'sim-v1.mjs')).href);
  const base = chainMock({ usdc: USDC });
  const state = { current: null, getCode: 0 };
  const codes = new Set(CONTRACTS.map(lc));
  const rpc = (chain, method, params = []) => {
    if (method === 'eth_simulateV1') return simulateV1Answer(params, (x) => (state.current?.logs ? state.current.logs(x) : []));
    if (method === 'eth_getCode') { state.getCode++; if (codes.has(lc(params[0]))) return Promise.resolve('0x6080'); }
    if (method === 'eth_call' && lc(params[0]?.to) === MEME && lc(params[0]?.data).startsWith('0x313ce567')) return Promise.resolve('0x' + word(18n));
    return base.rpc(chain, method, params);
  };
  // MEME is $0.000001 (18 decimals): 5M tokens are worth $5
  const getJSON = async (url) => {
    const r = await prices(url);
    if (r?.coins) for (const k of Object.keys(r.coins)) if (k.toLowerCase().endsWith(MEME)) r.coins[k].price = 0.000001;
    for (const k of Object.keys(r || {})) if (k.toLowerCase() === MEME && r[k]?.usd != null) r[k].usd = 0.000001;
    return r;
  };
  const ctx = { CHAINS, rpc, getJSON, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck };
  return { ctx, state, cases };
}
// Base-like client fee fields (200k gas at 0.05 gwei, about $0.03): what a viem / ethers client sends with eth_sendTransaction
const FEE = { gas: '0x30d40', maxFeePerGas: '0x2faf080', maxPriorityFeePerGas: '0x1' };

/* ---------------- child: simulateTx on both paths ---------------- */
if (MODE === 'sim') {
  const { simulateTx } = await import(pathToFileURL(path.join(SRC, 'onchain.js')).href);
  const set = process.env.SET === 'revokes' ? REVOKES : CASES;
  const { ctx, state } = await mocks(SRC, set);
  const res = {};
  for (const [k, c] of Object.entries(set)) {
    state.current = c;
    const one = async (fee) => {
      const s = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, to: c.to, data: c.data, valueWei: c.value ?? 0n, ...(fee && { fee }) });
      return { d: s.policy?.decision, why: s.policy?.reasons ?? [], usd: s.value_out_usd };
    };
    res[k] = { mcp: await one(null), fw: await one(FEE) };
  }
  console.log('@@' + JSON.stringify(res));
  process.exit(0);
}

/* ---------------- child: the firewall gate (execute.js guardCalls), the owner's card, approval then retry ---------------- */
if (MODE === 'guard') {
  const X = await import(pathToFileURL(path.join(SRC, 'execute.js')).href);
  const AP = await import(pathToFileURL(path.join(SRC, 'approvals.js')).href);
  const TG = await import(pathToFileURL(path.join(SRC, 'telegram.js')).href);
  const all = { ...CASES, ...REVOKES };
  const { ctx, state } = await mocks(SRC, all);
  const res = {};
  for (const k of (process.env.CASES || '').split(',').filter(Boolean)) {
    const c = all[k];
    state.current = c;
    for (const [tag, fee] of [['nofee', null], ['fee', FEE]]) {
      const params = { chain: 'base-sepolia', from: FROM, to: c.to, data: c.data, value: String(c.value ?? 0n), tag };
      const call = (approvalId) => X.guardCalls(ctx, { chain: 'base-sepolia', from: FROM, calls: [{ to: c.to, data: c.data, valueWei: c.value ?? 0n }], kind: 'proxy_tx', params, next: (id) => `approve ${id}`, summaryOf: (s) => `Firewall: ${s.method} → ${c.to}`, ...(approvalId && { approvalId }), ...(fee && { fee }) });
      const r = await call(null);
      if (r.ok) { try { r.g?.releaseClaim?.(); } catch { /* */ } }
      res[`${k}/${tag}`] = r.ok ? { status: 'forwarded' } : { status: r.out.status, reasons: r.out.reasons ?? [r.out.reason] };
      if (!r.ok && r.out.approval_id && tag === 'fee') {
        res[`${k}/card`] = TG.approvalText(AP.getApproval(r.out.approval_id));
        AP.decide(r.out.approval_id, 'approve', 'owner');
        const again = await call(r.out.approval_id);
        res[`${k}/after_owner_approves`] = again.ok ? { status: 'forwarded' } : { status: again.out.status };
      }
    }
  }
  console.log('@@' + JSON.stringify(res));
  process.exit(0);
}

/* ---------------- child: the cap, the code reads, and the CPU budget ---------------- */
if (MODE === 'perf') {
  const O = await import(pathToFileURL(path.join(SRC, 'onchain.js')).href);
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const { ctx, state } = await mocks(SRC, {});
  const list = Array.from({ length: 1000 }, (_, i) => '0x' + (0xd00000n + BigInt(i)).toString(16).padStart(40, 'd'));
  const time = (f) => { const xs = []; let r; for (let i = 0; i < 3; i++) { const t = performance.now(); r = f(); xs.push(performance.now() - t); } xs.sort((a, b) => a - b); return { ms: xs[1], r }; };
  const out = {};
  // Multicall3 aggregate3 with 400 inner swaps (~256 KiB), and a Universal Router plan of 120 commands (V3 and V4 swaps)
  const inner = '04e45aaf' + aw(USDC) + aw(MEME) + word(3000n) + aw(FROM) + word(5_000_000n) + word(BIG) + word(0n);
  const tuple = (d) => aw(SR02) + word(1n) + word(96n) + bytesArg(d);
  const items = Array.from({ length: 400 }, (_, i) => tuple(inner + word(BigInt(i)).repeat(8)));
  let off = 32n * 400n; const heads = []; for (const t of items) { heads.push(word(off)); off += BigInt(t.length / 2); }
  const agg = '0x82ad56cb' + word(32n) + word(400n) + heads.join('') + items.join('');
  const cmds = Array.from({ length: 64 }, (_, i) => (i % 2 ? '10' : '00')).join('');
  const urV3In = (min) => word(1n) + word(5_000_000n) + word(min) + word(160n) + word(1n) + bytesArg(lc(USDC).slice(2) + '000bb8' + lc(MEME).slice(2));
  const urLong = ur(cmds, Array.from({ length: 64 }, (_, i) => (i % 2 ? v4Swap(['07', v4Multi(BIG + BigInt(i))]) : urV3In(BIG + BigInt(i)))));
  const words8192 = '0x77777777' + Array.from({ length: 8192 }, (_, i) => word((0xb0n << 152n) + BigInt(i + 1))).join('');
  const zeros = '0x77777777' + '0'.repeat(2 * 256 * 1024);
  for (const [k, d] of Object.entries({ aggregate3_400: agg, ur_64_cmds_v4: urLong, words_8192: words8192, zeros_256k: zeros })) {
    const nh = time(() => O.namedRevokes(d, { to: SR02 }));
    const dn = time(() => P.deniedNamedIn(nh.r.parts, [FROM], list));
    const na = time(() => O.namedArgs(d, { to: SR02 }));
    out[k] = { bytes: (d.length - 2) / 2, ms: nh.ms + dn.ms + na.ms, loose: na.r.loose.length, typed: na.r.typed.length, truncated: na.r.truncated };
  }
  // end to end with the switch on: an unknown selector naming N codeless addresses
  const mk = (n) => '0xc1edc1ed' + Array.from({ length: n }, (_, i) => word((0xb0n << 152n) + BigInt(i + 1))).join('');
  state.current = { logs: (x) => [xfer(USDC, x.from, VAULT, 5_000_000n)] };
  for (const n of [257, 5000]) {
    state.getCode = 0;
    const s = await O.simulateTx(ctx, { chain: 'base-sepolia', from: FROM, to: VAULT, data: mk(n) });
    out[`named_${n}`] = { d: s.policy?.decision, why: s.policy?.reasons ?? [], getCode: state.getCode };
  }
  console.log('@@' + JSON.stringify(out));
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'calldata-parties-fixes-'));
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${JSON.stringify(extra).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !['SET', 'CASES'].includes(k)));
let n = 0;
function scratch(extra = {}) {
  const h = path.join(root, `h${n++}`);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  return {
    ...keep, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_EXECUTION: 'off',
    LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_STRICT_CONTRACT_CALLS: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    ...extra,
  };
}
function child(mode, env) {
  const r = spawnSync(process.execPath, [SELF, mode], { env, encoding: 'utf8', timeout: 300000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) { console.log((r.stdout || '').slice(-2000), (r.stderr || '').slice(-3000)); throw new Error(`child ${mode} gave no result (exit ${r.status})`); }
  return JSON.parse(line.slice(2));
}
const DENY = { LEEWAY_DENYLIST: `${B},${DENYX}` };
const ON = { LEEWAY_ALLOWLIST: LIST, LEEWAY_ALLOWLIST_PARTIES: 'on' };
const deny = child('sim', scratch(DENY));
const on = child('sim', scratch(ON));
const off = child('sim', scratch({ LEEWAY_ALLOWLIST: LIST }));
const rDeny = child('sim', scratch({ ...DENY, SET: 'revokes' }));
const rOn = child('sim', scratch({ ...ON, SET: 'revokes' }));
const why = (r) => r?.why ?? [];
const has = (r, re) => why(r).some((x) => re.test(x));
const both = (r, d) => r?.mcp?.d === d && r?.fw?.d === d;
const same = (r) => r?.mcp?.d === r?.fw?.d;
const MAY_CREDIT = /may credit/;
const ADD_HINT = /add (it|them) to the allowlist/;

// F1
for (const k of ['ur_v4_big_min', 'ur_permit_v4_big_min', 'ur_v4_multihop_big_min', 'ur_v4_sub_plan', 'oneinch_v5_big_min', 'oneinch_v6_big_min', 'cow_ethflow_big_buy', 'sr02_multicall_sweep_big', 'v2_add_liquidity_big', 'posm_mint_big', 'unknown_word_is_traced_amount']) {
  check(`F1 switch on: ${k} (an amount above 2^80 in its calldata) is allowed on both paths`, both(on[k], 'allow'), on[k]);
  check(`F1 denylist only: ${k} is allowed on both paths`, both(deny[k], 'allow'), deny[k]);
}
check('F1 switch on: an undecoded word that equals no traced amount still parks on both paths, shown as a number and without the allowlist hint (it changes with every trade)', both(on.unknown_word_number, 'needs_approval') && has(on.unknown_word_number.mcp, /it may be a number, such as an amount: 5000000000000000000000007/) && !has(on.unknown_word_number.mcp, ADD_HINT) && JSON.stringify(on.unknown_word_number.mcp.why) === JSON.stringify(on.unknown_word_number.fw.why), on.unknown_word_number);
check('F1 switch off: the same call is allowed', both(off.unknown_word_number, 'allow'), off.unknown_word_number);
check('F1 switch on: a v4 TAKE to an off-list account (typed recipient, value moves) is refused on both paths, naming it', both(on.ur_v4_take_to_b, 'deny') && why(on.ur_v4_take_to_b.mcp).some((x) => x.startsWith(`${B} is not on the allowlist (a party of this spend: the calldata names it as an account`)), on.ur_v4_take_to_b);
check('F1 switch on: hookData naming an off-list account is read (single swap and multi-hop): parked on both paths, with the hint', ['ur_v4_hookdata_names_b', 'ur_v4_multihop_hookdata_b'].every((k) => both(on[k], 'needs_approval') && why(on[k].mcp).some((x) => x.startsWith(`${B} is named in the calldata of this spend (an address-shaped word with no contract code) and not on the allowlist; to allow it without asking, add it to the allowlist`))), { a: on.ur_v4_hookdata_names_b, b: on.ur_v4_multihop_hookdata_b });
check('F1 switch on: a v4 position minted to an off-list account is refused on both paths, naming it', both(on.posm_mint_to_b, 'deny') && has(on.posm_mint_to_b.mcp, new RegExp(`^${B} is not on the allowlist`)), on.posm_mint_to_b);
check('F1 denylist: the same three name the listed account and are refused on both paths', ['ur_v4_take_to_b', 'ur_v4_hookdata_names_b', 'posm_mint_to_b'].every((k) => both(deny[k], 'deny')), { a: deny.ur_v4_take_to_b, b: deny.ur_v4_hookdata_names_b, c: deny.posm_mint_to_b });
check('F7 (as documented) switch on: a typed contract argument off the list is parked on both paths, with the hint before the rest', both(on.aave_gateway_pool_unlisted, 'needs_approval') && why(on.aave_gateway_pool_unlisted.mcp).some((x) => x.startsWith(`${AAVE_UNLISTED} is named in the calldata of this spend (a contract, as an address argument) and not on the allowlist; to allow it without asking, add it to the allowlist`)), on.aave_gateway_pool_unlisted);
// F2
for (const k of ['npm_collect_max128', 'npm_decrease_collect', 'unknown_max96_max128']) check(`F2 switch on: ${k} (all-ones numbers in its calldata) is allowed on both paths`, both(on[k], 'allow'), on[k]);
// F5
check('F5 switch on: a $0 typed setter naming an off-list account is parked on both paths', both(on.s4_setter_names_b, 'needs_approval'), on.s4_setter_names_b);
check('F5 switch on: the same under an unknown selector is parked on both paths', both(on.s4_unknown_setter_names_b, 'needs_approval'), on.s4_unknown_setter_names_b);
check('F5 (1.11) allowlist: a $0 call on a contract off the allowlist is parked on both paths', both(on.offlist_zero_call, 'needs_approval') && both(off.offlist_zero_call, 'needs_approval'), { on: on.offlist_zero_call, off: off.offlist_zero_call });
check('F5: a priced payment within the micro-allowance stays exempt on both paths (fee or not)', both(on.s4_depositFor_b_micro, 'allow'), on.s4_depositFor_b_micro);
check('F5: depositFor(off-list account, 20 USDC) is refused on both paths', both(on.s4_depositFor_b, 'deny'), on.s4_depositFor_b);
check('F5: every case reaches the same decision on both paths (switch on, switch off, denylist)', [on, off, deny, rOn, rDeny].every((run) => Object.values(run).every(same)), Object.fromEntries([['on', on], ['off', off], ['deny', deny], ['rOn', rOn], ['rDeny', rDeny]].map(([k, run]) => [k, Object.keys(run).filter((x) => !same(run[x]))])));
// F3, F4 (denylist B)
const UNVERIFIED = `${B} is on the denylist, and this spend is an unverified revoke of its allowance`;
for (const k of ['rv_approve0_known', 'rv_decreaseAllowance_known', 'rv_permit2_approve0_event', 'rv_permit2_lockdown', 'rv_permit2_lockdown_two']) check(`F3/F4 denylist: a confirmed revoke of the listed spender goes through on both paths: ${k}`, both(rDeny[k], 'allow'), rDeny[k]);
for (const k of ['rv_decreaseAllowance_unknown_nologs', 'rv_decreaseAllowance_in_multicall', 'rv_permit2_approve0_wrong_token_event', 'rv_permit2_approve0_nologs', 'rv_permit2_lockdown_nologs', 'rv_erc777_revokeOperator', 'rv_nope', 'rv_deny_ward', 'rv_revokeRole', 'rv_comet_allow_false', 'rv_morpho_setAuthorization_false', 'rv_aave_approveDelegation0']) {
  check(`F4 denylist: an unconfirmed revoke of the listed spender is parked, never refused, on both paths, saying why: ${k}`, both(rDeny[k], 'needs_approval') && why(rDeny[k].mcp).some((x) => x.startsWith(UNVERIFIED)) && !has(rDeny[k].mcp, /shows no allowance going to zero/), rDeny[k]);
}
for (const k of ['rv_lockdown_shaped_takes_usdc', 'rv_decrease_with_value']) check(`F4 denylist: a value-moving call of a revoke's shape is still refused on both paths: ${k}`, both(rDeny[k], 'deny') && has(rDeny[k].mcp, /0xb{40} is on the denylist/), rDeny[k]);
// F3, F6 (switch on, B off the list)
for (const k of ['rv_approve0_known', 'rv_decreaseAllowance_known', 'rv_permit2_approve0_event', 'rv_permit2_lockdown', 'rv_permit2_lockdown_two']) check(`F3 switch on: a confirmed revoke of an off-list spender is allowed on both paths: ${k}`, both(rOn[k], 'allow'), rOn[k]);
for (const k of ['rv_permit2_approve0_nologs', 'rv_comet_allow_false', 'rv_morpho_setAuthorization_false', 'rv_aave_approveDelegation0', 'rv_erc777_revokeOperator', 'rv_nope']) {
  check(`F6 switch on: an unverified revoke of an off-list spender is parked with revoke wording (no "may credit", no allowlist hint) on both paths: ${k}`, both(rOn[k], 'needs_approval') && why(rOn[k].mcp).some((x) => x.startsWith(`${B} is not on the allowlist, and this spend is an unverified revoke of its allowance or other right`)) && !has(rOn[k].mcp, MAY_CREDIT) && !has(rOn[k].mcp, ADD_HINT), rOn[k]);
}

// the firewall gate, the owner's card, and approval then retry
const gOn = child('guard', scratch({ ...ON, CASES: 's4_setter_names_b,s4_unknown_setter_names_b,unknown_word_number,npm_collect_max128,ur_v4_big_min,offlist_zero_call,rv_comet_allow_false,aave_gateway_pool_unlisted' }));
const gDeny = child('guard', scratch({ ...DENY, CASES: 'rv_permit2_lockdown,rv_decreaseAllowance_known,rv_permit2_approve0_event,rv_erc777_revokeOperator,rv_nope,rv_deny_ward,rv_permit2_lockdown_nologs,rv_lockdown_shaped_takes_usdc' }));
for (const k of ['s4_setter_names_b', 's4_unknown_setter_names_b', 'unknown_word_number', 'offlist_zero_call', 'rv_comet_allow_false', 'aave_gateway_pool_unlisted']) check(`F5 firewall gate, switch on: ${k} is held for the owner with and without fee fields, and forwarded once the owner approves`, gOn[`${k}/nofee`]?.status === 'pending_approval' && gOn[`${k}/fee`]?.status === 'pending_approval' && gOn[`${k}/after_owner_approves`]?.status === 'forwarded', { a: gOn[`${k}/nofee`], b: gOn[`${k}/fee`], c: gOn[`${k}/after_owner_approves`] });
for (const k of ['npm_collect_max128', 'ur_v4_big_min']) check(`F1/F2 firewall gate, switch on: ${k} is forwarded with and without fee fields`, gOn[`${k}/nofee`]?.status === 'forwarded' && gOn[`${k}/fee`]?.status === 'forwarded', { a: gOn[`${k}/nofee`], b: gOn[`${k}/fee`] });
for (const k of ['rv_permit2_lockdown', 'rv_decreaseAllowance_known', 'rv_permit2_approve0_event']) check(`F3/F4 firewall gate, denylist: ${k} is forwarded with and without fee fields`, gDeny[`${k}/nofee`]?.status === 'forwarded' && gDeny[`${k}/fee`]?.status === 'forwarded', { a: gDeny[`${k}/nofee`], b: gDeny[`${k}/fee`] });
for (const k of ['rv_erc777_revokeOperator', 'rv_nope', 'rv_deny_ward', 'rv_permit2_lockdown_nologs']) check(`F4 firewall gate, denylist: ${k} is held for the owner (never blocked) with and without fee fields, and forwarded once the owner approves`, gDeny[`${k}/nofee`]?.status === 'pending_approval' && gDeny[`${k}/fee`]?.status === 'pending_approval' && gDeny[`${k}/after_owner_approves`]?.status === 'forwarded', { a: gDeny[`${k}/nofee`], b: gDeny[`${k}/fee`], c: gDeny[`${k}/after_owner_approves`] });
check('F4 firewall gate, denylist: a lockdown-shaped call that takes 20 USDC is blocked', gDeny['rv_lockdown_shaped_takes_usdc/nofee']?.status === 'blocked' && gDeny['rv_lockdown_shaped_takes_usdc/fee']?.status === 'blocked', gDeny);
const card = (g, k) => String(g[`${k}/card`] ?? '').split('\n').find((l) => l.startsWith('Why: ')) ?? '';
check('card: a typed account parked under the switch keeps the "add it to LEEWAY_ALLOWLIST" hint', /to allow it, add it to LEEWAY_ALLOWLIST/.test(card(gOn, 's4_setter_names_b')), card(gOn, 's4_setter_names_b'));
check('card: an address-shaped word parked under the switch keeps the "add it to the allowlist" hint', /to allow it without asking, add it to the allowlist/.test(card(gOn, 's4_unknown_setter_names_b')), card(gOn, 's4_unknown_setter_names_b'));
check('card: a typed contract argument keeps the hint', /to allow it without asking, add it to the allowlist/.test(card(gOn, 'aave_gateway_pool_unlisted')), card(gOn, 'aave_gateway_pool_unlisted'));
check('card: a word that reads as a number shows it as one and gives no allowlist hint', /it may be a number, such as an amount: 5000000000000000000000007/.test(card(gOn, 'unknown_word_number')) && !ADD_HINT.test(card(gOn, 'unknown_word_number')), card(gOn, 'unknown_word_number'));
check('card: an unverified revoke of an off-list spender reads as a revoke (no "may credit", no hint)', /unverified revoke of its allowance or other right/.test(card(gOn, 'rv_comet_allow_false')) && !MAY_CREDIT.test(card(gOn, 'rv_comet_allow_false')) && !ADD_HINT.test(card(gOn, 'rv_comet_allow_false')), card(gOn, 'rv_comet_allow_false'));
check('card: an unverified revoke of a denylisted spender says so, and no longer that the simulation shows no allowance going to zero', card(gDeny, 'rv_erc777_revokeOperator').includes('is on the denylist, and this spend is an unverified revoke of its allowance or other right') && !/shows no allowance going to zero/.test(card(gDeny, 'rv_erc777_revokeOperator')) && card(gDeny, 'rv_erc777_revokeOperator').includes('approving revokes it'), card(gDeny, 'rv_erc777_revokeOperator'));

// the cap reasons and the CPU budget
const perf = child('perf', scratch(ON));
for (const k of ['aggregate3_400', 'ur_64_cmds_v4', 'words_8192', 'zeros_256k']) check(`perf: ${k} (${perf[k].bytes} bytes): denylist read and address arguments in ${perf[k].ms.toFixed(1)} ms (budget 250 ms)`, perf[k].ms < 250, perf[k]);
check('F1 perf: the 64-command Universal Router plan with v4 multi-hop swaps names no loose word (the amounts are decoded)', perf.ur_64_cmds_v4.loose === 0, perf.ur_64_cmds_v4);
const capWhy = /too many to check each one against the allowlist/;
check('cap: 257 named addresses: parked, with the exact count (no "or more")', perf.named_257.d === 'needs_approval' && why(perf.named_257).some((x) => x.startsWith('the calldata of this spend names 257 addresses, too many')), perf.named_257);
check('cap: 5,000 named addresses (the 4096 cap): parked with one reason for the one cause (the look-alike scan\'s), no code read', perf.named_5000.d === 'needs_approval' && !has(perf.named_5000, capWhy) && has(perf.named_5000, /more address-shaped words than the look-alike check reads/) && perf.named_5000.getCode <= 1, perf.named_5000);

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log(`${failed} calldata-parties-fixes check(s) failed`); process.exit(1); }
console.log('all calldata-parties-fixes checks passed');
