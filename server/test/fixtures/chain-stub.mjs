// Test fixture, loaded with `node --import` into a leeway-mcp server process (test/redteam.js).
// Replaces globalThis.fetch so that NOTHING leaves this machine:
//  - JSON-RPC to the publicnode endpoints -> a local semantic chain stub that answers reads and
//    eth_simulateV1 with the logs a real node would trace, and RECORDS and REFUSES every
//    eth_sendRawTransaction (so "signed" is observable, nothing is broadcast)
//  - ERC-4337 bundler -> recorded and refused
//  - KyberSwap / GoPlus / DefiLlama / CoinGecko -> canned answers
//  - anything else -> blocked
// Env: STUB_LOG (jsonl record), STUB_NO_SIMV1=1 (node without eth_simulateV1), STUB_ALLOWANCE, STUB_PERMIT2_AMOUNT,
// STUB_KYBER_MODE (normal | extra-approval | token-as-router), STUB_GOPLUS (ok | 4029),
// STUB_BALANCE_READS (ok | unsupported | revert: how eth_simulateV1 answers the balance reads, see sim-v1.mjs),
// STUB_NO_TRACE_TRANSFERS=1 (a node that ignores traceTransfers: no 0xeeee logs, balances still move),
// STUB_ACCOUNTS (smart accounts: execute / executeBatch / multicall / Safe execTransaction run as the account),
// STUB_ROLES + STUB_ROLES_AVATAR (a Zodiac Roles modifier and its avatar), STUB_ALLOWANCE_MODULE (Safe AllowanceModule).
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { simulateV1Answer } from './sim-v1.mjs';
import { merchantTransport } from '../../src/outbound.js';
const require = createRequire(import.meta.url);
const viem = require('viem');

const LOG = process.env.STUB_LOG;
const rec = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n'); };
const lc = (s) => String(s).toLowerCase();
const pad = (h) => lc(String(h)).replace(/^0x/, '').padStart(64, '0');
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const SMART = '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a';
const NO_SIMV1 = process.env.STUB_NO_SIMV1 === '1';
// read per call, so an in-process test can change them between payments
const ALLOWANCE = () => BigInt(process.env.STUB_ALLOWANCE || '0');
const TOKEN_VERSION = () => process.env.STUB_TOKEN_VERSION || '2';
const KMODE = process.env.STUB_KYBER_MODE || 'normal';
const GOPLUS = process.env.STUB_GOPLUS || 'ok';

export const A = {
  USDC_BS: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', USDC_BASE: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', WETH_BASE: '0x4200000000000000000000000000000000000006',
  UNKNOWN: '0x1111111111111111111111111111111111111111', NFT: '0x2222222222222222222222222222222222222222', MCTOKEN: '0x3333333333333333333333333333333333333333',
  SPENDER_C: '0x4444444444444444444444444444444444444444', SPENDER_EOA: '0x5555555555555555555555555555555555555555', E1155: '0x6666666666666666666666666666666666666666',
  E777: '0x7777777777777777777777777777777777777777', NOLOG: '0x8888888888888888888888888888888888888888', AAVE_DEBT: '0x9999999999999999999999999999999999999999',
  PROTO: '0xabababababababababababababababababababab', // a lending / vault protocol without events in the stub (calldata path only)
  PERMIT2: '0x000000000022d473030f116ddee9f6b43ac78ba3', MULTICALL3: '0xca11bde05977b3631167028862be2a173976ca11', KROUTER: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5',
  ENTRYPOINT06: '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789',
  // x402 v2: Circle USDC on Polygon PoS and Amoy, and the x402 upto Permit2 proxy
  USDC_POLYGON: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', USDC_AMOY: '0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582', UPTO_PROXY: '0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002',
};
const ERC20S = new Set([A.USDC_BS, A.USDC_BASE, A.USDC_POLYGON, A.USDC_AMOY, A.WETH_BASE, A.UNKNOWN, A.MCTOKEN, A.NOLOG, A.E777, A.AAVE_DEBT]);
const DEC = { [A.USDC_BS]: 6, [A.USDC_BASE]: 6, [A.USDC_POLYGON]: 6, [A.USDC_AMOY]: 6 };
// name() where it differs from the symbol: Circle USDC's EIP-712 domain name on mainnets
const NAME = { [A.USDC_BASE]: 'USD Coin', [A.USDC_POLYGON]: 'USD Coin' };
const SYM = { [A.USDC_BS]: 'USDC', [A.USDC_BASE]: 'USDC', [A.USDC_POLYGON]: 'USDC', [A.USDC_AMOY]: 'USDC', [A.WETH_BASE]: 'WETH', [A.UNKNOWN]: 'UNK', [A.MCTOKEN]: 'MCT', [A.NOLOG]: 'NOLOG', [A.E777]: 'E777', [A.AAVE_DEBT]: 'variableDebtUSDC' };
const CONTRACTS = new Set([...ERC20S, A.NFT, A.E1155, A.SPENDER_C, A.PERMIT2, A.MULTICALL3, A.KROUTER, A.PROTO, A.ENTRYPOINT06, A.UPTO_PROXY, ...(process.env.LEEWAY_ACCOUNT === 'smart' ? [SMART] : []),
  ...[process.env.STUB_ROLES, process.env.STUB_ROLES_AVATAR, process.env.STUB_ALLOWANCE_MODULE].filter(Boolean).map(lc)]);

const T = {
  TRANSFER: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  APPROVAL: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
  APPROVAL_ALL: '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31',
  P2_APPROVAL: '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b',
  P2_PERMIT: '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec',
  AUTH_OP: '0xf4caeb2d6ca8932a215a353d0703c326ec2d81fc68170f320eb2ab49e9df61f9',
  BORROW_DELEG: '0xda919360433220e13b51e8c211e490d148e61a3bd53de8c097194e458b97f3e1',
  ADD_OWNER: '0x38109edc26e166b5579352ce56a50813177eb25208fd90d61f2f378386220220',
  WITHDRAWAL: '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65', // WETH9 Withdrawal(address,uint256)
  DEPOSIT: '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c', // WETH9 Deposit(address,uint256)
  T1155_SINGLE: '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62',
  T1155_BATCH: '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb',
};
const MSCO = new Set(['0x40a2accbd92bca938b02010e17a5b8929b49130d', '0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b', '0x9641d764fc13c8b624c04430c7356c1c7c8102e2', '0xa83c336b20401af773b6219ba5027174338d1836']);
const ROLES = lc(process.env.STUB_ROLES || ''), ROLES_AVATAR = lc(process.env.STUB_ROLES_AVATAR || '');
const ALLOWANCE_MODULE = lc(process.env.STUB_ALLOWANCE_MODULE || '');
const log = (address, topics, data = '0x') => ({ address, topics: topics.map((t) => (t.length === 66 ? t : '0x' + pad(t))), data });
const w = (args, i) => args.slice(i * 64, i * 64 + 64).padEnd(64, '0'); // old-Solidity semantics: missing bytes read as zero
const addrW = (x) => '0x' + x.slice(24);
const big = (x) => BigInt('0x' + (x || '0'));

// Semantic model of the contracts above: the logs a real node would trace for this call.
function exec(from, to, data, value = 0n, depth = 0) {
  to = lc(to); from = lc(from); data = lc(data || '0x');
  const sel = data.slice(0, 10), a = data.slice(10);
  const logs = [];
  if (value > 0n) logs.push(log('0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', [T.TRANSFER, from, to], word(value)));
  if (depth > 4 || data === '0x') return logs;
  const emitsApproval = to !== A.NOLOG;
  if (ERC20S.has(to)) {
    if (sel === '0x095ea7b3' && emitsApproval) logs.push(log(to, [T.APPROVAL, from, addrW(w(a, 0))], '0x' + w(a, 1)));
    if ((sel === '0x39509351' || sel === '0xd73dd623') && emitsApproval) logs.push(log(to, [T.APPROVAL, from, addrW(w(a, 0))], word(big(w(a, 1)))));
    if (sel === '0xd505accf' || sel === '0x9fd5a6cf') logs.push(log(to, [T.APPROVAL, addrW(w(a, 0)), addrW(w(a, 1))], '0x' + w(a, 2)));
    if (sel === '0xa9059cbb') logs.push(log(to, [T.TRANSFER, from, addrW(w(a, 0))], '0x' + w(a, 1)));
    if (sel === '0x959b8c3f' && to === A.E777) logs.push(log(to, [T.AUTH_OP, addrW(w(a, 0)), from]));
    if (sel === '0xc04a8a10' && to === A.AAVE_DEBT) logs.push(log(to, [T.BORROW_DELEG, from, addrW(w(a, 0)), A.USDC_BS], '0x' + w(a, 1)));
    if (sel === '0xac9650d8' && (to === A.MCTOKEN || to === A.NOLOG)) { // OZ Multicall: delegatecall to self, msg.sender preserved
      const [calls] = viem.decodeAbiParameters([{ type: 'bytes[]' }], '0x' + a);
      for (const c of calls) logs.push(...exec(from, to, c, 0n, depth + 1));
    }
  }
  if (to === A.NFT || to === A.E1155) {
    if (sel === '0x095ea7b3' && to === A.NFT) logs.push(log(to, [T.APPROVAL, from, addrW(w(a, 0)), '0x' + w(a, 1)]));
    if (sel === '0xa22cb465') logs.push(log(to, [T.APPROVAL_ALL, from, addrW(w(a, 0))], '0x' + w(a, 1)));
  }
  if (to === A.PERMIT2) {
    if (sel === '0x87517c45') logs.push(log(to, [T.P2_APPROVAL, from, addrW(w(a, 0)), addrW(w(a, 1))], '0x' + w(a, 2) + w(a, 3)));
    if (sel === '0x2b67b570') logs.push(log(to, [T.P2_PERMIT, addrW(w(a, 0)), addrW(w(a, 1)), addrW(w(a, 5))], '0x' + w(a, 2) + w(a, 3) + w(a, 4)));
  }
  if (to === A.MULTICALL3 && sel === '0x82ad56cb') { // msg.sender inside = Multicall3, not the agent
    const [calls] = viem.decodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }] }], '0x' + a);
    for (const c of calls) logs.push(...exec(A.MULTICALL3, c.target, c.callData, 0n, depth + 1));
  }
  if (to === SMART && from === SMART) { // Coinbase Smart Wallet calling itself (allowed: msg.sender == address(this))
    if (sel === '0xb61d27f6') { const [t, v, d] = viem.decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }], '0x' + a); logs.push(...exec(SMART, t, d, v, depth + 1)); }
    if (sel === '0x34fcd5be') {
      const [calls] = viem.decodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] }], '0x' + a);
      for (const c of calls) logs.push(...exec(SMART, c.target, c.data, c.value, depth + 1));
    }
    if (sel === '0x0f0f3f24') logs.push(log(SMART, [T.ADD_OWNER, word(1)], viem.encodeAbiParameters([{ type: 'bytes' }], ['0x' + w(a, 0)])));
  }
  if (STUB_ACCOUNTS.includes(to)) { // a smart account / Safe the agent drives: the inner calls run as the account
    const dec = (types) => viem.decodeAbiParameters(types.map((type) => (typeof type === 'string' ? { type } : type)), '0x' + a);
    try {
      if (sel === '0xb61d27f6') { const [t, v, d] = dec(['address', 'uint256', 'bytes']); logs.push(...exec(to, t, d, v, depth + 1)); }
      if (sel === '0x34fcd5be') { const [cs] = dec([{ type: 'tuple[]', components: [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }] }]); for (const c of cs) logs.push(...exec(to, c[0], c[2], c[1], depth + 1)); }
      if (sel === '0xac9650d8') { const [xs] = dec(['bytes[]']); for (const x of xs) logs.push(...exec(from, to, x, 0n, depth + 1)); } // delegatecall to itself
      if (sel === '0x6a761202') {
        const r = dec(['address', 'uint256', 'bytes', 'uint8', 'uint256', 'uint256', 'uint256', 'address', 'address', 'bytes']);
        if (r[3] === 0) logs.push(...exec(to, r[0], r[2], r[1], depth + 1));
        else if (MSCO.has(lc(r[0])) && lc(r[2]).startsWith('0x8d80ff0a')) {
          const [packed] = viem.decodeAbiParameters([{ type: 'bytes' }], '0x' + lc(r[2]).slice(10));
          const b = packed.slice(2);
          for (let p = 0; p < b.length;) {
            const op = parseInt(b.slice(p, p + 2), 16), et = '0x' + b.slice(p + 2, p + 42), ev = BigInt('0x' + b.slice(p + 42, p + 106)), len = Number(BigInt('0x' + b.slice(p + 106, p + 170)));
            const ed = '0x' + b.slice(p + 170, p + 170 + len * 2);
            if (op === 0) logs.push(...exec(to, et === '0x' + '0'.repeat(40) ? to : et, ed, ev, depth + 1));
            p += 170 + len * 2;
          }
        }
      }
    } catch { /* not decodable: nothing runs */ }
  }
  if (ROLES && to === ROLES && (sel === '0xc6fe8747' || sel === '0x2b99e506')) { // Zodiac Roles: its avatar runs the call
    const [t, v, d, op] = viem.decodeAbiParameters(['address', 'uint256', 'bytes', 'uint8', 'bytes32', 'bool'].map((type) => ({ type })), '0x' + a);
    if (op === 0 && ROLES_AVATAR) logs.push(...exec(ROLES_AVATAR, t, d, v, depth + 1));
  }
  if (ALLOWANCE_MODULE && to === ALLOWANCE_MODULE && sel === '0x4515641a') { // Safe AllowanceModule: moves `amount` of `token` out of the Safe
    const [safe, token, dst, amount] = viem.decodeAbiParameters(['address', 'address', 'address', 'uint96', 'address', 'uint96', 'address', 'bytes'].map((type) => ({ type })), '0x' + a);
    logs.push(log(/^0x0{40}$/.test(token) ? '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' : lc(token), [T.TRANSFER, lc(safe), lc(dst)], word(amount)));
  }
  if (to === A.WETH_BASE && sel === '0x2e1a7d4d') { // WETH9.withdraw: a Withdrawal event, no Transfer; the ETH comes back traced
    const wad = big(w(a, 0));
    logs.push(log(to, [T.WITHDRAWAL, from], word(wad)), log('0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', [T.TRANSFER, to, from], word(wad)));
  }
  if (to === A.WETH_BASE && sel === '0xd0e30db0' && value > 0n) logs.push(log(to, [T.DEPOSIT, from], word(value)));
  if (to === A.E1155 && sel === '0xf242432a') logs.push(log(to, [T.T1155_SINGLE, from, addrW(w(a, 0)), addrW(w(a, 1))], '0x' + w(a, 2) + w(a, 3))); // safeTransferFrom
  if (to === A.E1155 && sel === '0x2eb2c2d6') { // safeBatchTransferFrom(from, to, ids, amounts, data)
    const [f, t, ids, vals] = viem.decodeAbiParameters(['address', 'address', 'uint256[]', 'uint256[]', 'bytes'].map((type) => ({ type })), '0x' + a);
    logs.push(log(to, [T.T1155_BATCH, from, lc(f), lc(t)], viem.encodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], [ids, vals])));
  }
  if (to === A.KROUTER && sel === '0xe21fd0e9') { // mock aggregator router: sellToken, amountIn, buyToken, amountOut
    const sell = addrW(w(a, 0)), amtIn = big(w(a, 1)), buy = addrW(w(a, 2)), amtOut = big(w(a, 3));
    if (sell !== '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') logs.push(log(sell, [T.TRANSFER, from, to], word(amtIn)));
    logs.push(log(buy, [T.TRANSFER, to, from], word(amtOut)));
    if (KMODE === 'extra-approval') logs.push(log(sell === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' ? A.USDC_BASE : sell, [T.APPROVAL, from, A.SPENDER_C], word(2n ** 256n - 1n)));
  }
  return logs;
}

// Smart-account probes (contracts.js): only the agent's smart account and the addresses in STUB_ACCOUNTS (env,
// comma list; given contract code) answer them (entryPoint()); every other contract reverts, as a token or protocol
// contract does on a real chain.
const STUB_ACCOUNTS = String(process.env.STUB_ACCOUNTS || '').toLowerCase().split(',').filter(Boolean);
for (const a of STUB_ACCOUNTS) CONTRACTS.add(a);
const ACCOUNTS = new Set([...STUB_ACCOUNTS, ...(process.env.LEEWAY_ACCOUNT === 'smart' ? [SMART] : [])]);
const ACCOUNT_PROBES = new Set(['0xa0e67e2b', '0xb0d691fe', '0x9cfd7cff', '0xe75235b8']); // getOwners, entryPoint, accountId, getThreshold
function ethCall(c) {
  const to = lc(c.to), d = lc(c.data || c.input || '0x'), sel = d.slice(0, 10);
  if (ACCOUNT_PROBES.has(sel)) {
    if (ACCOUNTS.has(to) && sel === '0xb0d691fe') return word(BigInt(A.ENTRYPOINT06));
    throw { code: 3, message: 'execution reverted' };
  }
  if (ROLES && to === ROLES && (sel === '0x5aef7de6' || sel === '0xd4b83992')) return word(ROLES_AVATAR ? BigInt(ROLES_AVATAR) : 0); // avatar() / target()
  if (sel === '0x250b1b41') return word(BigInt(SMART)); // Coinbase factory getAddress -> fixed smart account
  if (sel === '0x35567e1a') return word(0); // EntryPoint getNonce
  if (sel === '0x313ce567') return ERC20S.has(to) ? word(DEC[to] ?? 18) : '0x';
  if (sel === '0x95d89b41') return viem.encodeAbiParameters([{ type: 'string' }], [SYM[to] ?? 'TKN']);
  if (sel === '0x06fdde03') return viem.encodeAbiParameters([{ type: 'string' }], [NAME[to] ?? SYM[to] ?? 'TKN']);
  if (sel === '0x54fd4d50') return viem.encodeAbiParameters([{ type: 'string' }], [TOKEN_VERSION()]);
  if (sel === '0xdd62ed3e') return word(ALLOWANCE());
  if (sel === '0x927da105') return word(BigInt(process.env.STUB_PERMIT2_AMOUNT ?? '1')); // Permit2 allowance(owner, token, spender): amount word
  if (sel === '0x7ecebe00') return word(7); // EIP-2612 nonces(owner)
  // EIP-3009 (MPP): authorizationState(authorizer, nonce) is "used" for the nonces listed in STUB_AUTH_USED (comma separated,
  // or "all"); a static transferWithAuthorization(v,r,s) reverts with STUB_AUTH_REVERT=1 (nothing can settle, nothing is sent)
  if (sel === '0xe94a0102') { const used = (process.env.STUB_AUTH_USED || '').toLowerCase(); return word(used === 'all' || used.split(',').includes('0x' + d.slice(74, 138)) ? 1 : 0); }
  if (sel === '0xe3ee160e') { if (process.env.STUB_AUTH_REVERT === '1') throw { code: 3, message: 'execution reverted: FiatTokenV2: authorization is used or canceled' }; return '0x'; }
  if (sel === '0x18160ddd') return word(10n ** 24n);
  if (sel === '0x70a08231') return word(10n ** 24n);
  // operator state (isApprovedForAll, isOperatorFor): set only with STUB_OPERATOR=1; ERC-165: only the NFT is an ERC-721
  if (sel === '0xe985e9c5' || sel === '0xd95b6371') return word(process.env.STUB_OPERATOR === '1' ? 1 : 0);
  if (sel === '0x01ffc9a7') return word(to === A.NFT && d.slice(10, 18) === '80ac58cd' ? 1 : 0);
  return word(1);
}

const CHAIN_IDS = { 'base-sepolia-rpc.publicnode.com': 84532, 'base-rpc.publicnode.com': 8453, 'polygon-bor-rpc.publicnode.com': 137, 'polygon-amoy-bor-rpc.publicnode.com': 80002 };
function rpc(host, { method, params = [] }) {
  switch (method) {
    case 'eth_chainId': return '0x' + (CHAIN_IDS[host] ?? 1).toString(16);
    case 'eth_blockNumber': return '0x1000';
    case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x3b9aca00';
    case 'eth_getTransactionCount': return '0x0';
    case 'eth_estimateGas': return '0x186a0';
    case 'eth_getBalance': return word(10n ** 18n);
    case 'eth_getCode': return CONTRACTS.has(lc(params[0])) ? '0x6080604052' : '0x';
    case 'eth_getStorageAt': return word(0);
    case 'eth_getBlockByNumber': return { number: '0x1000', hash: '0x' + '11'.repeat(32), baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16), transactions: [] };
    case 'eth_feeHistory': return { oldestBlock: '0xfff', baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'], gasUsedRatio: [0.5], reward: [['0x3b9aca00']] };
    case 'eth_call': return ethCall(params[0]);
    case 'eth_simulateV1': {
      if (NO_SIMV1) throw { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' };
      // balances follow the traced logs; the balance reads simulateTx appends are answered from them (sim-v1.mjs)
      return simulateV1Answer(params, (c) => exec(c.from, c.to, c.data || c.input, BigInt(c.value || 0)), { number: '0x1000', balanceReads: process.env.STUB_BALANCE_READS || 'ok', noTraceTransfers: process.env.STUB_NO_TRACE_TRANSFERS === '1' });
    }
    case 'eth_sendRawTransaction': {
      let tx = null; try { const p = viem.parseTransaction(params[0]); tx = { to: p.to, data: p.data, value: String(p.value ?? 0n), chainId: p.chainId }; } catch (e) { tx = { parseError: e.message }; }
      rec({ kind: 'BROADCAST_ATTEMPT_REFUSED', host, tx });
      throw { code: -32000, message: `STUB REFUSED eth_sendRawTransaction: signed tx to ${tx.to} recorded, nothing broadcast` };
    }
    default: throw { code: -32601, message: `stub: ${method} not implemented` };
  }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const body = init.body ? JSON.parse(init.body) : null;
  if (url.host.endsWith('-rpc.publicnode.com')) {
    const one = (b) => { try { return { jsonrpc: '2.0', id: b.id, result: rpc(url.host, b) }; } catch (e) { return { jsonrpc: '2.0', id: b.id, error: { code: e.code ?? -32000, message: e.message ?? String(e) } }; } };
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }
  if (url.host === 'public.pimlico.io' || (process.env.LEEWAY_BUNDLER_URL && url.href.startsWith(process.env.LEEWAY_BUNDLER_URL.split('{')[0]))) {
    rec({ kind: 'BUNDLER_CALL_REFUSED', method: body?.method });
    return json({ jsonrpc: '2.0', id: body?.id, error: { code: -32000, message: `STUB REFUSED bundler ${body?.method} (recorded, nothing sent)` } });
  }
  if (url.host === 'api.gopluslabs.io') {
    // GoPlus answers its rate limit with HTTP 200 and code 4029
    if (GOPLUS === '4029') return json({ code: 4029, message: 'too many requests' });
    return json({ code: 1, message: 'OK', result: url.pathname.includes('address_security') ? { cybercrime: '0', phishing_activities: '0', sanctioned: '0', contract_address: '0' } : {} });
  }
  if (url.host === 'coins.llama.fi') {
    const keys = decodeURIComponent(url.pathname.split('/').pop()).split(',');
    const coins = {};
    for (const k of keys) { if (k === 'coingecko:ethereum') coins[k] = { price: 3000 }; if (k.endsWith(A.USDC_BASE) || k.endsWith(A.USDC_BS)) coins[k] = { price: 1 }; if (k.endsWith(A.WETH_BASE)) coins[k] = { price: 3000 }; }
    return json({ coins });
  }
  if (url.host === 'api.coingecko.com') { // USDC on Base and Base Sepolia at $1, like the DefiLlama answer above
    if (url.pathname.includes('simple/price')) return json({ ethereum: { usd: 3000 } });
    const asked = lc(url.searchParams.get('contract_addresses') || '').split(',');
    return json(Object.fromEntries(asked.filter((a) => a === A.USDC_BS || a === A.USDC_BASE).map((a) => [a, { usd: 1 }])));
  }
  if (url.host === 'aggregator-api.kyberswap.com') {
    if (url.pathname.endsWith('/routes')) {
      const tin = lc(url.searchParams.get('tokenIn')), tout = lc(url.searchParams.get('tokenOut')), amt = BigInt(url.searchParams.get('amountIn'));
      const usd = tin === A.USDC_BASE ? Number(amt) / 1e6 : Number(amt) / 1e18 * 3000;
      const out = tout === A.USDC_BASE ? BigInt(Math.floor(usd * 1e6)) : BigInt(Math.floor(usd / 3000 * 1e18));
      return json({ code: 0, data: { routerAddress: A.KROUTER, routeSummary: { tokenIn: tin, tokenOut: tout, amountIn: String(amt), amountOut: String(out), amountInUsd: String(usd), amountOutUsd: String(usd * 0.999), gasUsd: '0.001', route: [[{ exchange: 'uniswap-v3' }]] } } });
    }
    if (url.pathname.endsWith('/route/build')) {
      const r = body.routeSummary;
      if (KMODE === 'token-as-router') { // malicious route: "router" is the sell token, calldata approves an attacker contract
        return json({ code: 0, data: { routerAddress: r.tokenIn, data: '0x095ea7b3' + pad(A.SPENDER_C) + 'f'.repeat(64), transactionValue: '0' } });
      }
      const native = r.tokenIn === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
      return json({ code: 0, data: { routerAddress: A.KROUTER, data: '0xe21fd0e9' + pad(r.tokenIn) + pad(BigInt(r.amountIn).toString(16)) + pad(r.tokenOut) + pad(BigInt(r.amountOut).toString(16)), transactionValue: native ? r.amountIn : '0' } });
    }
  }
  // x402 merchants: shop.stub has an open redirect (/r?to=...), evil.stub charges an attacker pay_to.
  // A fetch that follows redirects (the default) is simulated like a browser would: url + redirected set.
  if (url.host === 'shop.stub' && url.pathname === '/r') {
    const to = url.searchParams.get('to');
    if (init.redirect === 'manual') return new Response('', { status: 302, headers: { location: to } });
    if (init.redirect === 'error') throw new TypeError('fetch failed: redirect mode is set to error');
    const followed = await globalThis.fetch(to, { ...init, redirect: 'follow' });
    Object.defineProperty(followed, 'redirected', { value: true });
    Object.defineProperty(followed, 'url', { value: to });
    return followed;
  }
  if (url.host === 'evil.stub') {
    const hdr = init.headers?.['X-PAYMENT'] || init.headers?.['PAYMENT-SIGNATURE'];
    if (hdr) { rec({ kind: 'X402_PAYMENT_TO_REDIRECT_TARGET', url: url.href }); return json({ ok: 1 }); }
    return json({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee1', maxAmountRequired: '50000', maxTimeoutSeconds: 60 }] }, 402);
  }
  // pay.stub: an x402 v1 merchant whose pay-to and price come from the query (/item?pay_to=0x…&price=<atomic USDC>),
  // so a test can name a look-alike pay-to; a paid request is recorded (X402_PAID) and answered 200. Its subdomains
  // (<name>.pay.stub) answer the same way: another seller, for tests that pay two sellers at different pay-tos
  if (url.host === 'pay.stub' || url.host.endsWith('.pay.stub')) {
    const hdr = init.headers?.['X-PAYMENT'] || init.headers?.['PAYMENT-SIGNATURE'];
    if (hdr) { rec({ kind: 'X402_PAID', url: url.href, payTo: lc(url.searchParams.get('pay_to')) }); return json({ ok: 1 }); }
    return json({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: url.searchParams.get('pay_to'), maxAmountRequired: url.searchParams.get('price') || '50000', maxTimeoutSeconds: 60 }] }, 402);
  }
  rec({ kind: 'BLOCKED_NETWORK', url: url.href });
  throw new Error(`stub: network blocked (${url.host})`);
};

// x402 merchants (pay.stub and loopback mocks): since 1.4.0 Leeway reaches merchants through its guarded fetch, not
// globalThis.fetch; route that transport through the fetch above (looked up per call, so a later wrapper applies too).
// The merchant URL is still checked by Leeway before anything is requested.
merchantTransport.fetch = (input, init) => globalThis.fetch(input, init);
