// GENERATED from extension/lib/payees-data.js by `npm run sync-site`. Do not edit here.
// GENERATED from server/src/payees.js by extension/scripts/sync-core.mjs. Do not edit here.
// Never a payee (1.12) and the pinned payment data, from server/src/payees.js, x402index.js, data.js, circle.js, onchain.js
// and onchainLimits.js, computed when the extension is synced: no imports, nothing read from the network. The three
// functions below are the server's own (their source text); the tables are the server's pins.
export const PERMIT2_ADDRESS = "0x000000000022d473030f116ddee9f6b43ac78ba3";
/** The x402 upto proxy (x402UptoPermit2Proxy): the Permit2 spender of an x402 "upto" payment; it pays witness.to. */
export const X402_UPTO_PROXY = "0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002";
const BURN_PAY_TO_SOLANA = ["11111111111111111111111111111111","1nc1nerator11111111111111111111111111111111"];
const BURN_PAY_TO_EXACT = ["0xdead000000000000000042069420694206942069"];
export const BURN_PAY_TO_HINT = "no one can spend from it, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this";
const NOT_CREDITED_HINT = 'a token sent there with a transfer authorization is credited to no one, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';
const lc = (s) => String(s ?? '').toLowerCase();
/** The never-a-payee contracts (payees.js NEVER_A_PAYEE): lower-case address -> { kind: 'infrastructure' | 'stablecoin', name }. */
export const NEVER_A_PAYEE = new Map([
 ["0x000000000022d473030f116ddee9f6b43ac78ba3",{"kind":"infrastructure","name":"Permit2"}],
 ["0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002",{"kind":"infrastructure","name":"the x402 upto proxy (x402UptoPermit2Proxy)"}],
 ["0x0077777d7eba4688bdef3e311b846f25870a19b9",{"kind":"infrastructure","name":"Circle's GatewayWallet (testnet)"}],
 ["0x77777777dcc4d5a8b6e418fd04d8997ef11000ee",{"kind":"infrastructure","name":"Circle's GatewayWallet"}],
 ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",{"kind":"stablecoin","name":"the USDC token contract on base"}],
 ["0x036cbd53842c5426634e7929541ec2318f3dcf7e",{"kind":"stablecoin","name":"the USDC token contract on base-sepolia"}],
 ["0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",{"kind":"stablecoin","name":"the USDC token contract on polygon"}],
 ["0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582",{"kind":"stablecoin","name":"the USDC token contract on polygon-amoy"}],
 ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",{"kind":"stablecoin","name":"the USDC token contract on ethereum"}],
 ["0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",{"kind":"stablecoin","name":"the USDC token contract on sepolia"}],
 ["0xaf88d065e77c8cc2239327c5edb3a432268e5831",{"kind":"stablecoin","name":"the USDC token contract on arbitrum"}],
 ["0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",{"kind":"stablecoin","name":"the USDC token contract on avalanche"}],
 ["0x5fc5360d0400a0fd4f2af552add042d716f1d168",{"kind":"stablecoin","name":"the USDG token contract on robinhood"}],
 ["0x3600000000000000000000000000000000000000",{"kind":"stablecoin","name":"the USDC token contract on arc-testnet"}],
 ["0xdac17f958d2ee523a2206206994597c13d831ec7",{"kind":"stablecoin","name":"the USDT token contract on ethereum"}],
 ["0x6b175474e89094c44da98b954eedeac495271d0f",{"kind":"stablecoin","name":"the DAI token contract on ethereum"}],
 ["0x50c5725949a6f0c72e6c4a641f24049a917db0cb",{"kind":"stablecoin","name":"the DAI token contract on base"}],
 ["0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",{"kind":"stablecoin","name":"the USDT token contract on arbitrum"}],
 ["0x0b2c639c533813f4aa9d7837caf62653d097ff85",{"kind":"stablecoin","name":"the USDC token contract on optimism"}],
 ["0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",{"kind":"stablecoin","name":"the USDT token contract on optimism"}],
 ["0xc2132d05d31c914a87c6611c10748aeb04b58e8f",{"kind":"stablecoin","name":"the USDT token contract on polygon"}],
 ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",{"kind":"stablecoin","name":"the USDC token contract on bsc"}],
 ["0x55d398326f99059ff775485246999027b3197955",{"kind":"stablecoin","name":"the USDT token contract on bsc"}],
 ["0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7",{"kind":"stablecoin","name":"the USDT token contract on avalanche"}]
]);
const INFRA = NEVER_A_PAYEE;
export const isBurnPayTo = (payTo) => {
  if (typeof payTo !== 'string') return false;
  if (BURN_PAY_TO_SOLANA.includes(payTo)) return true;
  if (!/^0x[0-9a-f]{40}$/i.test(payTo)) return false;
  const h = payTo.slice(2).toLowerCase();
  if (h === '000000000000000000000000000000000000dead') return true;
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return true;
  return h.startsWith('0'.repeat(36)); // 0x0 to 0xffff
};
export const burnPayToName = (payTo) => {
  if (!isBurnPayTo(payTo)) return null;
  if (payTo === BURN_PAY_TO_SOLANA[0]) return 'the Solana system program address';
  if (payTo === BURN_PAY_TO_SOLANA[1]) return 'the Solana incinerator address';
  const h = payTo.slice(2).toLowerCase();
  if (/^0{40}$/.test(h)) return 'the zero address';
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return `the burn address 0x${h}`;
  if (h.endsWith('dead')) return 'the burn address 0x000000000000000000000000000000000000dEaD';
  const n = parseInt(h.slice(36), 16);
  if (n <= 0x11 || n === 0x100) return `the precompile address 0x${h}`;
  return `the reserved low address 0x${h} (0x0 to 0xffff: precompiles and chain system addresses, such as ArbOS on Arbitrum)`;
};
export function neverAPayee(chain, address) {
  if (typeof address !== 'string') return null;
  const burn = burnPayToName(address);
  if (burn) return { kind: 'burn', what: burn, hint: BURN_PAY_TO_HINT };
  const a = lc(address);
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  const c = INFRA.get(a);
  if (c) return { kind: c.kind, what: `${c.name} (${a})`, hint: c.kind === 'stablecoin' ? `a token contract is never a merchant's account: ${NOT_CREDITED_HINT}` : `a contract Leeway uses to sign payments, not a merchant's account: ${NOT_CREDITED_HINT}` };
  return null;
}
/** The pinned payment tokens: lower-case address -> [{ chain, chainId, symbol, decimals, x402? }]. */
export const PAY_TOKENS = Object.fromEntries([
 ["0x036cbd53842c5426634e7929541ec2318f3dcf7e",[{"chain":"base-sepolia","chainId":84532,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x0b2c639c533813f4aa9d7837caf62653d097ff85",[{"chain":"optimism","chainId":10,"symbol":"USDC","decimals":6}]],
 ["0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",[{"chain":"sepolia","chainId":11155111,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x3600000000000000000000000000000000000000",[{"chain":"arc","chainId":5042,"symbol":"USDC","decimals":6,"x402":true},{"chain":"arc-testnet","chainId":5042002,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",[{"chain":"polygon","chainId":137,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582",[{"chain":"polygon-amoy","chainId":80002,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x50c5725949a6f0c72e6c4a641f24049a917db0cb",[{"chain":"base","chainId":8453,"symbol":"DAI","decimals":18}]],
 ["0x55d398326f99059ff775485246999027b3197955",[{"chain":"bsc","chainId":56,"symbol":"USDT","decimals":18}]],
 ["0x5fc5360d0400a0fd4f2af552add042d716f1d168",[{"chain":"robinhood","chainId":4663,"symbol":"USDG","decimals":6,"x402":true}]],
 ["0x6b175474e89094c44da98b954eedeac495271d0f",[{"chain":"ethereum","chainId":1,"symbol":"DAI","decimals":18}]],
 ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",[{"chain":"base","chainId":8453,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",[{"chain":"bsc","chainId":56,"symbol":"USDC","decimals":18}]],
 ["0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",[{"chain":"optimism","chainId":10,"symbol":"USDT","decimals":6}]],
 ["0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7",[{"chain":"avalanche","chainId":43114,"symbol":"USDT","decimals":6}]],
 ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",[{"chain":"ethereum","chainId":1,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0xaf88d065e77c8cc2239327c5edb3a432268e5831",[{"chain":"arbitrum","chainId":42161,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",[{"chain":"avalanche","chainId":43114,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0xc2132d05d31c914a87c6611c10748aeb04b58e8f",[{"chain":"polygon","chainId":137,"symbol":"USDT","decimals":6}]],
 ["0xdac17f958d2ee523a2206206994597c13d831ec7",[{"chain":"ethereum","chainId":1,"symbol":"USDT","decimals":6}]],
 ["0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",[{"chain":"arbitrum","chainId":42161,"symbol":"USDT","decimals":6}]]
]);
/** Circle Gateway (circle.js): the EIP-712 domain name and version of a batched USDC payment, the pinned GatewayWallet per chain. */
export const GATEWAY = { name: "GatewayWalletBatched", version: "1", wallets: Object.fromEntries([
 ["arbitrum",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":42161}],
 ["arc",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":5042}],
 ["arc-testnet",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":5042002}],
 ["avalanche",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":43114}],
 ["base",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":8453}],
 ["base-sepolia",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":84532}],
 ["ethereum",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":1}],
 ["optimism",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":10}],
 ["polygon",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":137}],
 ["polygon-amoy",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":80002}],
 ["sepolia",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":11155111}]
]) };
/** Coinbase SpendPermissionManager (onchainLimits.js): address, EIP-712 domain, the signed struct, the native-token marker. */
export const SPEND_PERMISSION = {
 manager: "0xf85210b21cc50302f477ba56686d2019dc9b67ad",
 name: "Spend Permission Manager",
 version: "1",
 type: "SpendPermission(address account,address spender,address token,uint160 allowance,uint48 period,uint48 start,uint48 end,uint256 salt,bytes extraData)",
 fields: [{"name":"account","type":"address"},{"name":"spender","type":"address"},{"name":"token","type":"address"},{"name":"allowance","type":"uint160"},{"name":"period","type":"uint48"},{"name":"start","type":"uint48"},{"name":"end","type":"uint48"},{"name":"salt","type":"uint256"},{"name":"extraData","type":"bytes"}],
 native: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
};
