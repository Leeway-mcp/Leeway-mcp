// Never a payee (1.12, red team D2 R2): addresses an x402 or MPP payment, or an EIP-3009 transfer authorization signed
// through the firewall, is never made out to, whatever the limits, grants, sessions, mandates or the owner say. A payment
// there is lost: nobody can spend from the address, or it is a contract Leeway itself uses that credits a plain token
// transfer to no one.
//
//   1. burn and zero addresses, on every chain: x402index.js isBurnPayTo (the zero address, the precompiles 0x01-0x11
//      and 0x100, 0x…dEaD, the exact vanity burn addresses in BURN_PAY_TO_EXACT; Solana's system program and incinerator).
//      The index facts use the same set (community/x402-index/lib.mjs keeps a checked copy).
//   2. ArbOS precompiles on the chains the repo names as Arbitrum or Arbitrum Orbit chains (data.js: arbitrum, robinhood,
//      elysium, elysium-testnet): 0x64-0x72, 0xc8 (NodeInterface) and 0xff (ArbDebug). No key signs for them and they have
//      no code that moves a token, so a token sent there is lost like one sent to 0x…0001. Per chain: on another chain the
//      same address is only in set 1 when it is (0x01-0x11, 0x100).
//   3. Leeway's own pinned infrastructure contracts, on every chain: Permit2, the x402 upto proxy (x402UptoPermit2Proxy)
//      and Circle's GatewayWallet (testnet and mainnet). A plain EIP-3009 `to` there is credited to no one.
//   4. The pinned stablecoin contracts, on every chain (not only the option's own chain): every X402_USDC pin (USDC, and
//      USDG on Robinhood Chain), USDC on Arc whether or not LEEWAY_CIRCLE=preview is on, and the curated USDC, USDT and
//      DAI of onchain.js TOKENS. A token contract is never a merchant's account.
//
// Exact addresses and fixed ranges only: no pattern, no heuristic, nothing read from the network. Set 1 matches only an
// address with 36 leading zero hex digits or an exact listed address; sets 2-4 are exact addresses. A real merchant's
// address cannot fall into any of them by chance, so this check cannot be turned against a legitimate merchant.
// Not covered (documented limit, docs/POLICY.md): other vanity burns (an address that merely looks like a burn is never
// guessed), and other chains' system contracts.
import { X402_USDC, CHAINS, pinSymbol } from './data.js';
import { GATEWAY_WALLETS, ARC_X402_USDC } from './circle.js';
import { TOKENS } from './onchain.js';
import { burnPayToName, BURN_PAY_TO_HINT } from './x402index.js';

const lc = (s) => String(s ?? '').toLowerCase();

/** Permit2 (the same address on every EVM chain). */
export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
/** The x402 upto proxy (x402UptoPermit2Proxy), the Permit2 spender of every x402 "upto" payment Leeway signs. */
export const X402_UPTO_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';

/** The chains the repo names as Arbitrum or Arbitrum Orbit chains (data.js comments): ArbOS precompiles live there. */
export const ARBOS_CHAINS = Object.freeze(['arbitrum', 'robinhood', 'elysium', 'elysium-testnet']);
const ARBOS_NAMES = Object.freeze({ 0x64: 'ArbSys', 0xc8: 'NodeInterface', 0xff: 'ArbDebug' });
/** The ArbOS precompile numbers: 0x64-0x72, 0xc8, 0xff. */
export const ARBOS_PRECOMPILES = Object.freeze([...Array.from({ length: 0x72 - 0x64 + 1 }, (_, i) => 0x64 + i), 0xc8, 0xff]);

// address (lower case) -> what it is, for a refusal. Fixed text, built here from pins: never other input
const INFRA = new Map();
const put = (address, what) => { const a = lc(address); if (/^0x[0-9a-f]{40}$/.test(a) && !INFRA.has(a)) INFRA.set(a, what); };
put(PERMIT2_ADDRESS, { kind: 'infrastructure', name: 'Permit2' });
put(X402_UPTO_PROXY, { kind: 'infrastructure', name: 'the x402 upto proxy (x402UptoPermit2Proxy)' });
for (const [chain, a] of Object.entries(GATEWAY_WALLETS)) put(a, { kind: 'infrastructure', name: `Circle's GatewayWallet${/testnet|sepolia|amoy/.test(chain) ? ' (testnet)' : ''}` });
for (const [chain, p] of Object.entries({ ...X402_USDC, ...ARC_X402_USDC })) put(p.address, { kind: 'stablecoin', name: `the ${pinSymbol(p)} token contract on ${chain}` });
for (const [chain, list] of Object.entries(TOKENS)) for (const sym of ['USDC', 'USDT', 'DAI']) if (list[sym]) put(list[sym][0], { kind: 'stablecoin', name: `the ${sym} token contract on ${chain}` });
/** The never-a-payee contracts (set 3 and 4): lower-case address -> { kind: 'infrastructure' | 'stablecoin', name }. */
export const NEVER_A_PAYEE = INFRA;

/** The ArbOS precompile number of `address` on `chain` (a Leeway chain name), or null. */
export function arbosPrecompile(chain, address) {
  if (!ARBOS_CHAINS.includes(chain)) return null;
  const h = lc(address).replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(h) || !h.startsWith('0'.repeat(36))) return null;
  const n = parseInt(h.slice(36), 16);
  return ARBOS_PRECOMPILES.includes(n) ? n : null;
}

const NOT_CREDITED_HINT = 'a token sent there with a transfer authorization is credited to no one, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';
const PRECOMPILE_HINT = 'no key signs for it and it has no code that moves a token, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';

/**
 * Why `address` is never a payee on `chain` (a Leeway chain name, or null when unknown: then only the chain-independent
 * sets apply), or null. @returns {{ kind: 'burn' | 'precompile' | 'infrastructure' | 'stablecoin', what: string, hint: string } | null}
 * `what` names the address ("the burn address 0x…dEaD", "the ArbOS precompile 0x…0064 (ArbSys) on arbitrum", "Permit2
 * (0x0000…8BA3)", "the USDC token contract on base (0x8335…2913)"); fixed text, never other input.
 */
export function neverAPayee(chain, address) {
  if (typeof address !== 'string') return null;
  const burn = burnPayToName(address);
  if (burn) return { kind: 'burn', what: burn, hint: BURN_PAY_TO_HINT };
  const a = lc(address);
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  const n = arbosPrecompile(chain, a);
  if (n != null) return { kind: 'precompile', what: `the ArbOS precompile address ${a}${ARBOS_NAMES[n] ? ` (${ARBOS_NAMES[n]})` : ''} on ${chain}`, hint: PRECOMPILE_HINT };
  const c = INFRA.get(a);
  if (c) return { kind: c.kind, what: `${c.name} (${a})`, hint: c.kind === 'stablecoin' ? `a token contract is never a merchant's account: ${NOT_CREDITED_HINT}` : `a contract Leeway uses to sign payments, not a merchant's account: ${NOT_CREDITED_HINT}` };
  return null;
}

/** The chain names neverAPayee knows precompiles for, checked against data.js CHAINS (a renamed chain fails loudly). */
for (const c of ARBOS_CHAINS) if (!Object.hasOwn(CHAINS, c)) throw new Error(`payees: ${c} is not a Leeway chain`);
