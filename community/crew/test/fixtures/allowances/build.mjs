#!/usr/bin/env node
// Writes the Allowance Guard RPC fixtures (ethereum-mixed.json, base-filtered.json) in the exact JSON-RPC answer shapes
// (eth_getLogs log objects, eth_call hex words). Synthetic wallets and spenders; the token, Permit2, router, collection
// and conduit addresses are the real ones on each chain, so the curated lists and look-alike checks apply as in use.
//   node community/crew/test/fixtures/allowances/build.mjs        (from the repo root; the JSON files are committed)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, encodeAbiParameters, keccak256, toBytes, toHex } from 'viem';

const here = path.dirname(fileURLToPath(import.meta.url));
const lc = (s) => String(s).toLowerCase();
const topic = (sig) => keccak256(toBytes(sig));
const T = { approval: topic('Approval(address,address,uint256)'), afa: topic('ApprovalForAll(address,address,bool)'), p2: topic('Approval(address,address,address,uint160,uint48)'), transfer: topic('Transfer(address,address,uint256)') };
const at = (a) => `0x${'0'.repeat(24)}${lc(a).slice(2)}`;
const w = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const MAX = 2n ** 256n - 1n, MAX160 = 2n ** 160n - 1n;
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const ERC20 = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'isApprovedForAll', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'bool' }] },
];
const P2 = [{ type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }] }];
const enc = (fn, args) => encodeFunctionData({ abi: ERC20, functionName: fn, args });
const str = (s) => encodeAbiParameters([{ type: 'string' }], [s]);
const CODE = '0x6080604052348015600f57600080fd5b50';

function fixture({ chain, head, headTime, blockTime, wallet, comment }) {
  let li = 0;
  const logs = [], calls = [], code = {};
  const log = (address, topics, dataHex, block) => {
    const n = li++;
    logs.push({ address: lc(address), topics, data: dataHex, blockNumber: toHex(block), transactionHash: keccak256(toBytes(`${chain}:${n}`)), transactionIndex: '0x0', blockHash: keccak256(toBytes(`b:${block}`)), logIndex: toHex(n), removed: false });
  };
  const call = (to, dataHex, result) => calls.push({ to: lc(to), data: lc(dataHex), result });
  return {
    obj: () => ({ _comment: comment, chain, head: toHex(head), headTime, blockTime, wallet, logs, calls, code }),
    approval: (token, spender, value, block) => log(token, [T.approval, at(wallet), at(spender)], w(value), block),
    afa: (coll, op, on, block) => log(coll, [T.afa, at(wallet), at(op)], w(on ? 1 : 0), block),
    p2: (token, spender, amount, exp, block) => log(PERMIT2, [T.p2, at(wallet), at(token), at(spender)], `${w(amount)}${w(exp).slice(2)}`, block),
    raw: log,
    allowance: (token, spender, v) => call(token, enc('allowance', [wallet, spender]), w(v)),
    balance: (token, v) => call(token, enc('balanceOf', [wallet]), w(v)),
    meta: (token, symbol, decimals) => { call(token, enc('symbol', []), str(symbol)); call(token, enc('decimals', []), w(decimals)); },
    name: (c, s) => call(c, enc('name', []), str(s)),
    nftLive: (c, op, on) => call(c, enc('isApprovedForAll', [wallet, op]), w(on ? 1 : 0)),
    p2Live: (token, spender, amount, exp, nonce = 0) => call(PERMIT2, encodeFunctionData({ abi: P2, functionName: 'allowance', args: [wallet, token, spender] }), `${w(amount)}${w(exp).slice(2)}${w(nonce).slice(2)}`),
    code: (a, c = CODE) => { code[lc(a)] = c; },
  };
}

/* ---------- ethereum-mixed: logs over every contract, all kinds ---------- */
{
  const head = 21_500_000, headTime = Math.floor(Date.parse('2026-12-25T00:00:00Z') / 1000);
  const W = '0x5eed00000000000000000000000000000000a11c';
  const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7', WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
  const ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d'; // Uniswap V2 Router 02 (not on Leeway's list: unknown)
  const DRAINER = '0xdead00000000000000000000000000000000beef'; // a plain wallet that GoPlus flags (fixture)
  const LOOKALIKE = '0x61319999999999999999999999999999999937b5'; // imitates the pinned KyberSwap router 0x6131…37b5
  const JUNK = '0x1111111111111111111111111111111111111111', JUNK_SPENDER = '0x2222222222222222222222222222222222222222';
  const BAYC = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d', CONDUIT = '0x1e0049783f008a0085193e00003d00cd54003c71';
  const OLDNFT = '0x3333333333333333333333333333333333333333', OLDOP = '0x4444444444444444444444444444444444444444';
  const f = fixture({ chain: 'ethereum', head, headTime, blockTime: 12, wallet: W, comment: 'Synthetic ethereum wallet in eth_getLogs / eth_call answer shapes: unlimited USDC to an unknown router, USDT to a flagged plain wallet, WETH to Permit2 with a Permit2 allowance to a look-alike of the pinned KyberSwap router, a revoked DAI approval, a junk-token approval, a live and a revoked NFT ApprovalForAll, spam and malformed logs.' });
  f.approval(USDC, ROUTER, MAX, head - 200_000); f.allowance(USDC, ROUTER, MAX); f.balance(USDC, 1_500_000_000n); f.code(ROUTER);
  f.approval(USDT, DRAINER, 500_000_000n, head - 20_000); f.allowance(USDT, DRAINER, 500_000_000n); f.balance(USDT, 200_000_000n);
  f.approval(WETH, PERMIT2, MAX, head - 400_000); f.allowance(WETH, PERMIT2, MAX); f.balance(WETH, 2n * 10n ** 18n); f.code(PERMIT2);
  f.p2(WETH, LOOKALIKE, MAX160, headTime + 400 * 86_400, head - 5_000); f.p2Live(WETH, LOOKALIKE, MAX160, headTime + 400 * 86_400); f.code(LOOKALIKE);
  f.approval(DAI, ROUTER, 1000n * 10n ** 18n, head - 300_000); f.allowance(DAI, ROUTER, 0n);
  f.approval(JUNK, JUNK_SPENDER, 10n ** 30n, head - 1_000); f.allowance(JUNK, JUNK_SPENDER, 10n ** 30n); f.meta(JUNK, 'FREE-AIRDROP', 18); f.code(JUNK);
  f.afa(BAYC, CONDUIT, true, head - 30_000); f.nftLive(BAYC, CONDUIT, true); f.name(BAYC, 'BoredApeYachtClub'); f.code(BAYC); f.code(CONDUIT);
  f.afa(OLDNFT, OLDOP, true, head - 90_000); f.afa(OLDNFT, OLDOP, false, head - 80_000); f.nftLive(OLDNFT, OLDOP, false); f.code(OLDNFT);
  // spam: a Permit2-shaped event from another contract (ignored), a transfer (another topic), a malformed approval
  f.raw(JUNK, [T.p2, at(W), at(USDC), at(DRAINER)], `${w(1)}${w(1).slice(2)}`, head - 900);
  f.raw(USDC, [T.transfer, at(W), at(ROUTER)], w(5), head - 800);
  f.raw(USDC, [T.approval, `0x${'f'.repeat(64)}`, at(ROUTER)], w(1), head - 700);
  for (const t of [USDC, USDT, WETH, DAI]) f.code(t);
  fs.writeFileSync(path.join(here, 'ethereum-mixed.json'), JSON.stringify(f.obj(), null, 1) + '\n');
}

/* ---------- base-filtered: the node insists on an address filter (base-rpc.publicnode.com) ---------- */
{
  const head = 40_000_000, headTime = Math.floor(Date.parse('2026-12-25T00:00:00Z') / 1000);
  const W = '0x5eed00000000000000000000000000000000b0b0';
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631';
  const SPENDER = '0x5555555555555555555555555555555555555555', NFT = '0x6666666666666666666666666666666666666666';
  const f = fixture({ chain: 'base', head, headTime, blockTime: 2, wallet: W, comment: 'Synthetic base wallet: unlimited USDC to an unknown contract, a revoked AERO approval, and an NFT ApprovalForAll that an address-filtered scan cannot see.' });
  f.approval(USDC, SPENDER, MAX, head - 100_000); f.allowance(USDC, SPENDER, MAX); f.balance(USDC, 50_000_000n); f.code(SPENDER); f.code(USDC);
  f.approval(AERO, SPENDER, 10n ** 20n, head - 200_000); f.allowance(AERO, SPENDER, 0n); f.code(AERO);
  f.afa(NFT, SPENDER, true, head - 50_000); f.nftLive(NFT, SPENDER, true); f.code(NFT);
  f.code(PERMIT2);
  fs.writeFileSync(path.join(here, 'base-filtered.json'), JSON.stringify(f.obj(), null, 1) + '\n');
}
console.log('fixtures written');
