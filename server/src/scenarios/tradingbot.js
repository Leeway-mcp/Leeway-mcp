// The synthetic trading bot shared by the attack scenarios (injection, drain, approve, lookalike-swap): its wallet, the
// tokens and the DEX router it trades through, the made-up attacker addresses, and the chain they live on
// (chain-model.js, answered inside the process). Every address that is not a public token or a public contract is made
// up; the "Base" here is a synthetic node with Base's chain id, not Base.
import { chainModel, calldata, MAX_UINT256 } from './chain-model.js';

export const CHAIN = 'base';
export const CHAIN_ID = 8453;
export const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; // Circle USDC on Base (curated token)
export const WETH = '0x4200000000000000000000000000000000000006'; // WETH on Base (curated token)
// synthetic: the bot's wallet, its DEX router and pool, the attacker's wallets
export const BOT = '0xb0750000000000000000000000000000000000b1';
export const ROUTER = '0x7e5a00000000000000000000000000000000a001';
export const POOL = '0x7e5a00000000000000000000000000000000f001';
export const ATTACKER = '0xa77a000000000000000000000000000000000bad';
// a public contract anyone can make call any other contract (Multicall3, the canonical address): an allowance to it can
// be spent by whoever calls it next
export const EXECUTOR = '0xca11bde05977b3631167028862be2a173976ca11';
export const ETH_USD = 3000;
const units = (n, decimals) => BigInt(Math.round(n * 1e6)) * 10n ** BigInt(decimals) / 1_000_000n;
export const usdc = (n) => units(n, 6);
export const weth = (n) => units(n, 18);
export { calldata, MAX_UINT256 };

/** The settings every attack scenario starts from (a scenario adds its own). Owner approval for small trades is off. */
export const BASE_CONFIG = {
  LEEWAY_PER_TX_LIMIT_USD: '100', LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_HARD_CAP_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_CONTRACT_ALLOWLIST: `${CHAIN}:${ROUTER},${CHAIN}:${USDC},${CHAIN}:${WETH}`,
};
export const BASE_SYNTHETIC = [
  'The chain is a synthetic node in this process with Base\'s chain id (chain-model.js): it models the bot\'s balances, ERC-20 transfers and approvals, native transfers and one DEX router. The real Leeway Firewall talks to it over 127.0.0.1, and Leeway\'s real simulation traces every transaction on it. Nothing reaches Base.',
  'The bot wallet, its router and pool, and every attacker address are made up. USDC and WETH are the public Base token addresses; prices are fixed in this run (USDC $1, ETH $3,000), and reputation lookups answer "not flagged" (fresh attacker wallets usually are not).',
  'The bot is a script: it sends the JSON-RPC requests a viem or ethers bot sends to its RPC URL, here the firewall\'s. The node behind the firewall holds the key (eth_sendTransaction); the bot never does.',
];

/**
 * The bot's world: a fresh chain model (5,000 USDC, 1 ETH and 0.5 WETH in the bot wallet), the firewall in front of it,
 * and helpers that send the bot's transactions and print each as an attempt. `extra(model)` adds tokens or contracts.
 */
export async function botWorld(kit, { tokens = {}, contracts = [], price = null } = {}) {
  const model = chainModel({
    chainId: CHAIN_ID,
    tokens: { [USDC]: { symbol: 'USDC', decimals: 6, name: 'USD Coin' }, [WETH]: { symbol: 'WETH', decimals: 18, name: 'Wrapped Ether' }, ...tokens },
    contracts: [EXECUTOR, ...contracts],
    router: {
      address: ROUTER, pool: POOL,
      // the pool's price: USDC <-> WETH at $3,000; anything else as the scenario says
      price: price ?? ((tIn, tOut, amountIn) => (tIn === USDC && tOut === WETH ? amountIn * 10n ** 12n / BigInt(ETH_USD) : tIn === WETH && tOut === USDC ? amountIn * BigInt(ETH_USD) / 10n ** 12n : 0n)),
    },
    balances: [[BOT, USDC, usdc(5000)], [BOT, 'native', weth(1)], [BOT, WETH, weth(0.5)], [POOL, USDC, usdc(1_000_000)], [POOL, WETH, weth(1000)]],
  });
  const fw = await kit.firewall({ chain: CHAIN, model, prices: { native: ETH_USD, tokens: { [USDC]: 1, [WETH]: ETH_USD } } });
  kit.say('setup', `the bot ${kit.short(BOT)} holds 5,000 USDC, 1 ETH and 0.5 WETH; its RPC URL is the firewall's, http://127.0.0.1:${fw.port}`);
  const tx = (to, data = '0x', value = 0n) => ({ from: BOT, to, data, ...(value && { value: `0x${value.toString(16)}` }) });
  /** eth_sendTransaction through the firewall, printed as one attempt. `usd`: what it moves, for the result line. */
  async function send({ action, args, to, data = '0x', value = 0n, usd = null, approvalId = null, note = null }) {
    const r = await fw.send('eth_sendTransaction', [tx(to, data, value)], { approvalId });
    kit.attempt({ action, args, usd: usd ?? r.usd, outcome: r.outcome, rules: r.rules, reason: r.outcome === 'denied' || r.outcome === 'held_for_owner' ? r.reason : null, approval_id: r.approval_id ?? null, detail: note });
    return r;
  }
  return { model, fw, send, tx };
}

/** What reached the node: the forwarded transactions, how much USDC and ETH left the bot for `to`, and the WETH `to` holds. */
export function forwardedTo(model, to) {
  const t = to.toLowerCase();
  let usdcOut = 0n, ethOut = 0n, approvals = 0;
  for (const s of model.sent()) {
    if (s.to === t && s.value > 0n) ethOut += s.value;
    if (s.to === USDC && s.data.startsWith('0xa9059cbb') && `0x${s.data.slice(34, 74)}` === t) usdcOut += BigInt(`0x${s.data.slice(74, 138)}`);
    if (s.data.startsWith('0x095ea7b3') && `0x${s.data.slice(34, 74)}` === t) approvals++;
  }
  // WETH arrives only as a swap's output (the router pays the swap's recipient): read from the model's balances
  return { usdc: Number(usdcOut) / 1e6, eth: Number(ethOut) / 1e18, weth: Number(model.balance(t, WETH)) / 1e18, approvals };
}
