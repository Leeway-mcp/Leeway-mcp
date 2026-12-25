// Circle Agent Stack integration (preview, LEEWAY_CIRCLE=preview). Leeway is the control layer in front of the agent's
// wallet: it decides (policy, budgets, budget sessions, grants, approvals, the ledger) before anything is signed. Circle
// runs the rails: USDC, Arc, Gateway batched settlement ("Nanopayments") and, optionally, the wallet that signs (a
// developer-controlled wallet, signers/circle.js). Nothing in this module calls Circle; it holds the pinned constants and
// the pure checks execute.js applies to a Gateway x402 option.
//
// Every constant below names the page it was read from (developers.circle.com and docs.arc.io, read 2026-12-13; copies of
// the pages are kept with the owner's research notes, not in this repository). Anything the documentation leaves open is
// listed in docs/integrations/CIRCLE.md, "Open questions", and is refused here rather than guessed.
//
// What this module does NOT import: data.js imports it (the Arc chains and pins are added to CHAINS / X402_USDC only
// under the preview), so it must stay free of data.js and everything that imports data.js.

/* ---------------- flag ---------------- */
// LEEWAY_CIRCLE: off (default) | preview. Read at call time like LEEWAY_MPP (so a test can toggle it), validated once at
// start by data.js (configErrors): any other value is a configuration error and counts as off. A config file can only
// set it to off (configfile.js): the preview is enabled from the MCP client's environment.
export const CIRCLE_VALUES = Object.freeze(['off', 'preview']);
export const circleRaw = (env = process.env) => String(env.LEEWAY_CIRCLE ?? '').trim().toLowerCase();
export const circleOn = (env = process.env) => circleRaw(env) === 'preview';
export const circleFlagError = (env = process.env) => {
  const raw = circleRaw(env);
  return raw && !CIRCLE_VALUES.includes(raw) ? `LEEWAY_CIRCLE="${String(env.LEEWAY_CIRCLE).slice(0, 40)}" is invalid: expected off or preview` : null;
};
// What data.js built its chain tables with (CHAINS and X402_USDC hold the Arc chains and pins only under the preview):
// null until data.js is imported, then whether the preview was on at that moment. load-config.js checks it after the
// config file was applied: tables built before the file turned the preview off would still know Arc (configuration error).
export const arcTables = { builtWith: null };
export const CIRCLE_DISABLED = 'Circle Gateway batched payments are a preview: set LEEWAY_CIRCLE=preview in the MCP client config env to pay them; nothing was signed';

/* ---------------- Arc ---------------- */
// Chain ids, public RPC and explorers: https://docs.arc.io/arc/references/rpc-endpoints.md ("Network parameters":
// Chain ID (Mainnet) 5042, Chain ID (Testnet) 5042002; primary Circle endpoints rpc.mainnet.arc.io / rpc.testnet.arc.io,
// public, no API key). Gas is paid in USDC (native balance, 18 decimals: https://docs.arc.io/llms.txt, "EVM
// differences"); Leeway values it at the USDC price.
// Added to CHAINS (data.js) only under the preview, so a policy file can name "arc" or "arc-testnet" only then. Execution
// is opt-in like every chain (LEEWAY_EXECUTION_CHAINS; the default stays base-sepolia).
export const ARC_CHAINS = Object.freeze({
  'arc-testnet': Object.freeze({ id: 5042002, rpc: 'https://rpc.testnet.arc.io', symbol: 'USDC', cg: 'usd-coin', testnet: true, explorer: 'https://explorer.testnet.arc.io' }),
  arc: Object.freeze({ id: 5042, rpc: 'https://rpc.mainnet.arc.io', symbol: 'USDC', cg: 'usd-coin', explorer: 'https://explorer.arc.io' }),
});
// USDC on Arc, the optional ERC-20 interface over the native balance (6 decimals): https://docs.arc.io/arc/references/
// contract-addresses.md ("USDC", mainnet and testnet: 0x3600000000000000000000000000000000000000, "Uses 6 decimals").
// The EIP-712 domain (name "USDC", version "2") is what Circle's facilitator advertises for Arc in /supported
// (https://developers.circle.com/openapi/facilitator-service.yaml, GetSupported example, eip155:5042002: extra.name
// "USDC", extra.version "2"). It was not read from the chain here: like every pin, execute.js reads name(), version()
// and decimals() from the contract before signing and refuses on any difference, so a wrong pin signs nothing.
const ARC_USDC = '0x3600000000000000000000000000000000000000';
export const ARC_X402_USDC = Object.freeze({
  'arc-testnet': Object.freeze({ address: ARC_USDC, name: 'USDC', version: '2', decimals: 6 }),
  arc: Object.freeze({ address: ARC_USDC, name: 'USDC', version: '2', decimals: 6 }),
});

/* ---------------- Gateway batched x402 ("Gateway Nanopayments") ---------------- */
// How a Gateway option is recognised, and what is signed:
//   https://developers.circle.com/sdks/gateway-nanopayments-sdk.md, "Constants": CIRCLE_BATCHING_NAME 'GatewayWalletBatched'
//   (EIP-712 domain name), CIRCLE_BATCHING_VERSION '1', CIRCLE_BATCHING_SCHEME 'exact' (x402 scheme); "CompositeEvmScheme":
//   an option is a Gateway option when extra.name === "GatewayWalletBatched"; "BatchEvmScheme errors": networks in CAIP-2
//   form, extra.verifyingContract required; "Gateway API error codes": amount_mismatch (the signed value must equal the
//   required amount: the scheme authorizes exactly what settles), authorization_validity_too_short (below the minimum),
//   self_transfer, unsupported_scheme (only exact).
//   https://developers.circle.com/gateway-nanopayments/howtos/eip-3009-signing.md: domain { name "GatewayWalletBatched",
//   version "1", chainId = the EVM chain id, verifyingContract = the GatewayWallet contract }, type TransferWithAuthorization
//   (EIP-3009 fields), value in USDC base units (6 decimals), validBefore at least the minimum ahead, a random 32-byte nonce, the
//   payload sent as x402 v2 Payment-Signature { x402Version: 2, payload: { authorization, signature }, resource, accepted }.
//   Version "2" domains (with a salt) are for EURC and cirBTC: refused here (USDC only).
//   https://developers.circle.com/gateway-nanopayments.md, note: "Gateway Nanopayments and x402 batch settlement require
//   EOA signatures and do not support ERC-1271."
export const GATEWAY_NAME = 'GatewayWalletBatched';
export const GATEWAY_VERSION = '1';
export const GATEWAY_SCHEME = 'exact';
// Validity. eip-3009-signing.md said "at least 3 days in the future"; the live run on Arc testnet of 2026-12-20
// (docs/E2E-CIRCLE.md) found Gateway requires 7 days: /v1/x402/supported for eip155:5042002 advertises
// extra.minValiditySeconds 604800, and settle refused 4-day authorizations with authorization_validity_too_short. The
// SDK's GatewayEvmScheme sets maxTimeoutSeconds to 604900 ("7 days plus a small buffer", gateway-nanopayments-sdk.md).
// The minimum Leeway signs for is the larger of 7 days and the option's own extra.minValiditySeconds (a seller passes on
// Gateway's figure), with at least a minute of slack: the merchant's maxTimeoutSeconds when it lies in [minimum + 1 min,
// minimum + 10 min] (the SDK's 604900), else minimum + 10 min. An option that asks for more than 8 days is refused:
// a signed authorization stays settleable for its whole validity, so a seller's figure cannot stretch it.
export const GATEWAY_MIN_VALIDITY_S = 7 * 24 * 3600;
export const GATEWAY_VALIDITY_MARGIN_S = 600;
export const GATEWAY_VALIDITY_SLACK_S = 60;
export const GATEWAY_MAX_VALIDITY_S = 8 * 24 * 3600;
// GatewayWallet, the EIP-712 verifyingContract and the contract that holds the deposited balance:
// https://developers.circle.com/gateway/references/contract-addresses.md ("Testnet contract addresses" and "Mainnet
// contract addresses", GatewayWallet: the same address on every EVM testnet, another on every EVM mainnet). Pinned per
// Leeway chain; the option's extra.verifyingContract must equal the pin. Chains Gateway supports for USDC nanopayments:
// https://developers.circle.com/gateway/references/supported-blockchains.md ("Gateway supports USDC nanopayments on all
// blockchains except Solana"); listed here are those Leeway also knows (bsc, gnosis, celo, mode, robinhood and elysium are not
// Gateway chains; hyperevm is not pinned here).
const GW_TESTNET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const GW_MAINNET = '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE';
export const GATEWAY_WALLETS = Object.freeze({
  'arc-testnet': GW_TESTNET, 'base-sepolia': GW_TESTNET, sepolia: GW_TESTNET, 'polygon-amoy': GW_TESTNET,
  arc: GW_MAINNET, base: GW_MAINNET, ethereum: GW_MAINNET, arbitrum: GW_MAINNET, optimism: GW_MAINNET, polygon: GW_MAINNET, avalanche: GW_MAINNET,
});
/** The pinned GatewayWallet of a Leeway chain, or null (own properties only). */
export const gatewayWalletOf = (chain) => (typeof chain === 'string' && Object.hasOwn(GATEWAY_WALLETS, chain) ? GATEWAY_WALLETS[chain] : null);
// GatewayWallet views (https://developers.circle.com/gateway/references/contract-interfaces-and-events.md,
// "availableBalance": "the balance that is available to the depositor, subject to deposits being observed by Circle in
// a finalized block and excepting in-flight transfers"). Read before signing: a balance below the price is refused (the
// seller's settle would fail with insufficient_balance). The on-chain figure does not see payments Gateway has locked but
// not yet settled, so it is an upper bound of what is really available, never a reason to allow more than the limits do.
export const GATEWAY_WALLET_ABI = Object.freeze([
  { type: 'function', name: 'availableBalance', stateMutability: 'view', inputs: [{ name: 'token', type: 'address' }, { name: 'depositor', type: 'address' }], outputs: [{ type: 'uint256' }] },
]);
export const TRANSFER_WITH_AUTHORIZATION_TYPES = Object.freeze({
  TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }],
});

const lc = (s) => String(s ?? '').toLowerCase();
const ASCII = (s, n) => { const t = String(s ?? '').replace(/[^\x20-\x7e]/g, '?'); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** True for an x402 option that asks for Circle Gateway batched settlement (extra.name "GatewayWalletBatched"). */
export const isGatewayOption = (o) => Boolean(o && typeof o === 'object' && o.extra && typeof o.extra === 'object' && o.extra.name === GATEWAY_NAME);

/**
 * Why a Gateway option cannot be paid, or null. `chain` is the Leeway chain of its network (null when unknown), `version`
 * the x402 version of the 402. Pure: the chain reads (GatewayWallet code, available balance) are execute.js's.
 */
export function gatewayOptionProblem(o, { chain, version }) {
  if (!circleOn()) return CIRCLE_DISABLED;
  if (o.scheme !== GATEWAY_SCHEME) return `a Gateway option must use scheme "exact" (the only scheme Gateway settles): refused`;
  if (version !== 2) return 'Gateway batched payments are x402 v2 only (PAYMENT-REQUIRED header); this 402 is x402 v1';
  const pin = gatewayWalletOf(chain);
  if (!pin) return `Circle Gateway is not pinned for ${chain ?? 'this network'} in Leeway (USDC nanopayments on: ${Object.keys(GATEWAY_WALLETS).join(', ')})`;
  if (String(o.extra.version ?? '') !== GATEWAY_VERSION) return `Gateway domain version "${ASCII(o.extra.version, 16)}" is not supported: Leeway signs USDC authorizations (version "1") only; EURC and cirBTC (version "2") are refused`;
  if (o.extra.salt != null) return 'a Gateway option with extra.salt (a version 2 token domain) is not supported: USDC only';
  if (lc(o.extra.verifyingContract) !== lc(pin)) return `extra.verifyingContract ${ASCII(o.extra.verifyingContract, 50)} is not the pinned GatewayWallet on ${chain} (${pin}): refused`;
  if (o.extra.assetTransferMethod != null) return `a Gateway option with assetTransferMethod "${ASCII(o.extra.assetTransferMethod, 32)}" is not supported (Gateway signs EIP-3009 under its own domain)`;
  if (o.extra.paymentFlow != null && o.extra.paymentFlow !== 'authorization') return `extra.paymentFlow "${ASCII(o.extra.paymentFlow, 32)}" is not supported for a Gateway option`;
  if (o.extra.splits != null && !(Array.isArray(o.extra.splits) && o.extra.splits.length === 0)) return 'a Gateway option with extra.splits (several payees) is not supported: one pay_to per payment';
  const min = o.extra.minValiditySeconds;
  if (min != null && !(Number.isSafeInteger(min) && min >= 0)) return `extra.minValiditySeconds ${ASCII(JSON.stringify(min), 32)} is not a whole number of seconds: refused`;
  const required = gatewayRequiredValidity(o);
  if (required + GATEWAY_VALIDITY_SLACK_S > GATEWAY_MAX_VALIDITY_S) return `the Gateway option asks for an authorization valid at least ${required} s; Leeway signs one valid at least a minute longer than that and at most ${GATEWAY_MAX_VALIDITY_S / 86400} days (${GATEWAY_MAX_VALIDITY_S} s): refused`; // in seconds: 691141 s would round to "8 days" (review 180d)
  return null;
}

/** The validity Gateway requires for this option, in seconds: 7 days, or the option's extra.minValiditySeconds if larger. */
export function gatewayRequiredValidity(o) {
  const min = o?.extra?.minValiditySeconds;
  return Math.max(GATEWAY_MIN_VALIDITY_S, Number.isSafeInteger(min) && min > 0 ? min : 0);
}

/**
 * Seconds the Gateway authorization stays valid (see GATEWAY_MIN_VALIDITY_S): the merchant's maxTimeoutSeconds when it
 * gives at least a minute over the required minimum and at most ten, else the minimum + 10 minutes; never more than
 * GATEWAY_MAX_VALIDITY_S (gatewayOptionProblem refuses an option that would need more).
 */
export function gatewayValiditySeconds(o) {
  const required = gatewayRequiredValidity(o);
  const hi = Math.min(GATEWAY_MAX_VALIDITY_S, required + GATEWAY_VALIDITY_MARGIN_S);
  const asked = Math.floor(Number(o?.maxTimeoutSeconds));
  return Number.isFinite(asked) && asked >= required + GATEWAY_VALIDITY_SLACK_S ? Math.min(asked, hi) : hi;
}

/** The EIP-712 domain a Gateway USDC authorization is signed under (never the merchant's verifyingContract: the pin). */
export const gatewayDomain = (chain, chainId) => ({ name: GATEWAY_NAME, version: GATEWAY_VERSION, chainId, verifyingContract: gatewayWalletOf(chain) });
