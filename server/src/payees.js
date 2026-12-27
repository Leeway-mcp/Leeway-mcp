// Never a payee (1.12, red team D2 R2): addresses an x402 or MPP payment, or an EIP-3009 transfer authorization signed
// through the firewall, is never made out to, whatever the limits, grants, sessions, mandates or the owner say. A payment
// there is lost: nobody can spend from the address, or it is a contract Leeway itself uses that credits a plain token
// transfer to no one.
//
//   1. burn and zero addresses, on every chain: x402index.js isBurnPayTo (every low address 0x0 to 0xffff: the
//      precompiles and chain system addresses such as the ArbOS precompiles on Arbitrum and Orbit chains; 0x…dEaD; the
//      exact vanity burn addresses in BURN_PAY_TO_EXACT; Solana's system program and incinerator). No key signs for a low
//      address and a contract address is a hash (CREATE / CREATE2), so no merchant account lives there. The index facts
//      use the same set (community/x402-index/lib.mjs keeps a checked copy).
//   2. Leeway's own pinned infrastructure contracts, on every chain: Permit2, the x402 upto proxy (x402UptoPermit2Proxy)
//      and Circle's GatewayWallet (testnet and mainnet). A plain EIP-3009 `to` there is credited to no one.
//   3. The pinned stablecoin contracts, on every chain (not only the option's own chain): every X402_USDC pin (USDC, and
//      USDG on Robinhood Chain), USDC on Arc whether or not LEEWAY_CIRCLE=preview is on, and the curated USDC, USDT and
//      DAI of onchain.js TOKENS. A token contract is never a merchant's account.
//
// Exact addresses and one fixed range only: no pattern, no heuristic, nothing read from the network. Set 1 matches only
// an address with 36 leading zero hex digits or an exact listed address; sets 2 and 3 are exact addresses. A real
// merchant's address cannot fall into any of them by chance, so this check cannot be turned against a legitimate
// merchant. Not covered (documented limit, docs/POLICY.md): other vanity burns (an address that merely looks like a
// burn is never guessed), and system contracts above 0xffff.
import { X402_USDC, pinSymbol } from './data.js';
import { GATEWAY_WALLETS, ARC_X402_USDC } from './circle.js';
import { TOKENS } from './onchain.js';
import { burnPayToName, BURN_PAY_TO_HINT } from './x402index.js';

const lc = (s) => String(s ?? '').toLowerCase();

/** Permit2 (the same address on every EVM chain). */
export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
/** The x402 upto proxy (x402UptoPermit2Proxy), the Permit2 spender of every x402 "upto" payment Leeway signs. */
export const X402_UPTO_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';

// address (lower case) -> what it is, for a refusal. Fixed text, built here from pins: never other input
const INFRA = new Map();
const put = (address, what) => { const a = lc(address); if (/^0x[0-9a-f]{40}$/.test(a) && !INFRA.has(a)) INFRA.set(a, what); };
put(PERMIT2_ADDRESS, { kind: 'infrastructure', name: 'Permit2' });
put(X402_UPTO_PROXY, { kind: 'infrastructure', name: 'the x402 upto proxy (x402UptoPermit2Proxy)' });
for (const [chain, a] of Object.entries(GATEWAY_WALLETS)) put(a, { kind: 'infrastructure', name: `Circle's GatewayWallet${/testnet|sepolia|amoy/.test(chain) ? ' (testnet)' : ''}` });
for (const [chain, p] of Object.entries({ ...X402_USDC, ...ARC_X402_USDC })) put(p.address, { kind: 'stablecoin', name: `the ${pinSymbol(p)} token contract on ${chain}` });
for (const [chain, list] of Object.entries(TOKENS)) for (const sym of ['USDC', 'USDT', 'DAI']) if (list[sym]) put(list[sym][0], { kind: 'stablecoin', name: `the ${sym} token contract on ${chain}` });
/** The never-a-payee contracts (sets 2 and 3): lower-case address -> { kind: 'infrastructure' | 'stablecoin', name }. */
export const NEVER_A_PAYEE = INFRA;

const NOT_CREDITED_HINT = 'a token sent there with a transfer authorization is credited to no one, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';

/**
 * Why `address` is never a payee, or null. Every set applies on every chain; `chain` (a Leeway chain name or null) is
 * kept for callers and future per-chain entries. @returns {{ kind: 'burn' | 'infrastructure' | 'stablecoin', what: string, hint: string } | null}
 * `what` names the address ("the burn address 0x…dEaD", "the reserved low address 0x…0064 (…)", "Permit2 (0x0000…8ba3)",
 * "the USDC token contract on base (0x8335…2913)"); fixed text, never other input.
 */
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
