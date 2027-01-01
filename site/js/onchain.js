// GENERATED from server/src/onchain.js by `npm run sync-site`. Do not edit here.
// Leeway guard core: swap quotes, transaction simulation and token risk scoring.
// Isomorphic on purpose: no Node imports, only fetch. The landing-page playground runs a
// byte-for-byte copy of this file (see `npm run sync-site`), so the browser demo and the
// MCP server make the same decisions.
//
// Every function takes a `ctx` with the data layer it needs:
//   { CHAINS, rpc(chain, method, params), getJSON(url, init), tokenSecurity(chain, addr),
//     addressSecurity(addr), evaluate({ valueUsd, recipient, merchant, flagged, grants, grantScope }) }

export const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
// EIP-7708: chains where it is active (Sepolia; mainnets at their fork) emit a Transfer(from, to, value) log from this
// system address for every native transfer, and eth_simulateV1 reports traced native transfers there instead of 0xeeee
export const SYSTEM_7708 = '0xfffffffffffffffffffffffffffffffffffffffe';
export const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

const KYBER_SLUG = { ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum', optimism: 'optimism', polygon: 'polygon', bsc: 'bsc', avalanche: 'avalanche', robinhood: 'robinhood', hyperevm: 'hyperevm' };
const CG_PLATFORM = { ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum-one', optimism: 'optimistic-ethereum', polygon: 'polygon-pos', bsc: 'binance-smart-chain', avalanche: 'avalanche', robinhood: 'robinhood', gnosis: 'xdai', celo: 'celo', mode: 'mode', hyperevm: 'hyperevm', elysium: 'elysium-kinetiq' };
const LLAMA_CHAIN = { ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum', optimism: 'optimism', polygon: 'polygon', bsc: 'bsc', avalanche: 'avax', gnosis: 'xdai', celo: 'celo', mode: 'mode', hyperevm: 'hyperliquid' };
const KYBER_HEADERS = { 'x-client-id': 'leeway-mcp' };
// KyberSwap MetaAggregationRouterV2: the only contract a swap route may call. Same address on every
// supported chain (KyberSwap docs; bytecode and the routes API's routerAddress checked on each chain 2026-12-04; on
// hyperevm, routes API slug "hyperevm" and bytecode at the router checked 2026-12-23).
const KYBER_ROUTER = Object.fromEntries(Object.keys(KYBER_SLUG).map((c) => [c, '0x6131b5fae19ea4f9d964eac0408e4408b66337b5']));

// Third-party coverage gaps, checked live on 2026-12-03. Tools report these as
// "not supported on <chain>: <reason>" instead of failing obscurely. Robinhood Chain (4663) is
// covered by GoPlus token security, KyberSwap and CoinGecko (platform "robinhood").
const UNSUPPORTED = {
  robinhood: {
    defillama_prices: 'DefiLlama has no price index for Robinhood Chain tokens; ERC-20 prices come from CoinGecko (platform "robinhood") only',
    goplus_approvals: 'the GoPlus approval index does not cover chain 4663 ("Main chain does not exist"); pass `pairs` to read allowances on-chain',
  },
  // HyperEVM (999) and Elysium (99901), checked live on 2026-12-23: GoPlus answers "The main chain is not supported" for
  // both, so scan_token gives the limited on-chain scan. HyperEVM is covered by KyberSwap (slug "hyperevm"), CoinGecko
  // (platform "hyperevm", chain_identifier 999) and DefiLlama ("hyperliquid"); Elysium by CoinGecko only (platform
  // "elysium-kinetiq", chain_identifier 99901). DefiLlama's "elysium" key is not used: CoinGecko's "elysium" is another
  // chain (1339), so the name alone does not say which chain DefiLlama means.
  hyperevm: {
    goplus_tokens: 'GoPlus token security does not cover chain 999 ("The main chain is not supported"); scan_token reads on-chain facts only',
    goplus_approvals: 'the GoPlus approval index does not cover chain 999; pass `pairs` to read allowances on-chain',
  },
  elysium: {
    goplus_tokens: 'GoPlus token security does not cover chain 99901 ("The main chain is not supported"); scan_token reads on-chain facts only',
    goplus_approvals: 'the GoPlus approval index does not cover chain 99901; pass `pairs` to read allowances on-chain',
    defillama_prices: 'DefiLlama is not used for Elysium tokens; ERC-20 prices come from CoinGecko (platform "elysium-kinetiq") only',
    kyberswap: 'KyberSwap has no route API for Elysium',
  },
};
export function unsupported(chain, source) {
  const r = UNSUPPORTED[chain]?.[source];
  return r ? `not supported on ${chain}: ${r}` : null;
}

// Curated, well-known tokens: [address, decimals]. Anything else must be passed by address
// and is risk-scanned before the agent is allowed to buy it.
export const TOKENS = {
  ethereum: { USDC: ['0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6], USDT: ['0xdAC17F958D2ee523a2206206994597C13D831ec7', 6], DAI: ['0x6B175474E89094C44Da98b954EedeAC495271d0F', 18], WETH: ['0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18], WBTC: ['0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 8], LINK: ['0x514910771AF9Ca656af840dff83E8264EcF986CA', 18], UNI: ['0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', 18] },
  base: { USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6], WETH: ['0x4200000000000000000000000000000000000006', 18], CBBTC: ['0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8], DAI: ['0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', 18], AERO: ['0x940181a94A35A4569E4529A3CDfB74e38FD98631', 18] },
  arbitrum: { USDC: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6], USDT: ['0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6], WETH: ['0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 18], ARB: ['0x912CE59144191C1204E64559FE8253a0e49E6548', 18], WBTC: ['0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', 8] },
  optimism: { USDC: ['0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', 6], USDT: ['0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', 6], WETH: ['0x4200000000000000000000000000000000000006', 18], OP: ['0x4200000000000000000000000000000000000042', 18] },
  polygon: { USDC: ['0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 6], USDT: ['0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 6], WETH: ['0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', 18], WPOL: ['0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', 18] },
  bsc: { USDT: ['0x55d398326f99059fF775485246999027B3197955', 18], USDC: ['0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18], WBNB: ['0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', 18] },
  avalanche: { USDC: ['0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', 6], USDT: ['0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', 6], WAVAX: ['0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7', 18] },
  robinhood: { WETH: ['0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', 18] },
};

// Function selectors an agent is likely to be asked to sign.
const SELECTORS = {
  '0xa9059cbb': 'transfer(address,uint256)', '0x095ea7b3': 'approve(address,uint256)', '0x23b872dd': 'transferFrom(address,address,uint256)',
  '0x39509351': 'increaseAllowance(address,uint256)', '0xa22cb465': 'setApprovalForAll(address,bool)', '0xd505accf': 'permit(...)',
  '0xd0e30db0': 'deposit()', '0x2e1a7d4d': 'withdraw(uint256)', '0xac9650d8': 'multicall(bytes[])', '0x5ae401dc': 'multicall(uint256,bytes[])',
  '0x3593564c': 'execute(bytes,bytes[],uint256) · Uniswap Universal Router', '0xe21fd0e9': 'swap(...) · KyberSwap router',
  '0x12aa3caf': 'swap(...) · 1inch router', '0x42842e0e': 'safeTransferFrom(address,address,uint256)', '0x617ba037': 'supply(...) · Aave v3',
  '0x82ad56cb': 'aggregate3((address,bool,bytes)[]) · Multicall3', '0x6a761202': 'execTransaction(...) · Safe',
  '0x17938e13': 'sendRawAction(bytes) · HyperCore CoreWriter',
};

// HyperEVM's CoreWriter (Hyperliquid docs, "Interacting with HyperCore"): sendRawAction(bytes) on 0x3333…3333 emits
// RawAction(user, data), and HyperCore then runs the action for the HyperCore account of the caller: orders, vault and
// staking moves, a spot send to any address, a USD class transfer, a new API wallet that trades the account. None of it
// moves an EVM balance, so a simulation measures $0 for a call that can send every HyperCore balance of the account away
// (red team rt-hyperevm H-1). Such a call is held for a human whatever its USD value and whatever allowlist names
// CoreWriter (one method carries every action, so a method pin cannot tell an order from a spot send), no grant, session
// or intent mandate covers it, and on probation it counts as unpriced (execute.js gate, simulationHolds).
export const HYPERCORE_WRITER = Object.freeze({ hyperevm: '0x3333333333333333333333333333333333333333' });
const CORE_ACTIONS = { 1: 'limit order', 2: 'vault transfer', 3: 'token delegate', 4: 'staking deposit', 5: 'staking withdraw', 6: 'spot send', 7: 'USD class transfer', 8: 'finalize EVM contract', 9: 'add API wallet', 10: 'cancel order by oid', 11: 'cancel order by cloid', 12: 'approve builder fee', 13: 'send asset', 14: 'reflect EVM supply change', 15: 'borrow / lend' };
/** The HyperCore action a sendRawAction(bytes) payload names ("spot send", "action 42"), or why it cannot be read. */
export function coreActionName(rawHex) {
  const h = lc(rawHex || '').replace(/^0x/, '');
  if (h.length < 8 || !/^[0-9a-f]*$/.test(h)) return 'an action that cannot be decoded';
  const id = parseInt(h.slice(2, 8), 16);
  return CORE_ACTIONS[id] ? `${CORE_ACTIONS[id]} (action ${id})` : `action ${id}`;
}
// the bytes argument of sendRawAction(bytes) calldata, or null
const rawActionArg = (data) => {
  const d = lc(data || '0x');
  if (!d.startsWith('0x17938e13') || d.length < 10 + 128) return null;
  try {
    const off = Number(BigInt('0x' + d.slice(10, 74))), at = 10 + off * 2;
    const len = Number(BigInt('0x' + d.slice(at, at + 64)));
    const body = d.slice(at + 64, at + 64 + len * 2);
    return body.length === len * 2 ? '0x' + body : null;
  } catch { return null; }
};
/**
 * HyperCore actions a transaction asks for on `chain`, for an account it moves: every call to CoreWriter in `calls`
 * (the agent's own steps) and every CoreWriter log in `logs` whose user is the sender or a measured account (a call an
 * account or contract makes on the agent's behalf); a log that names no user counts too. [] on any other chain.
 * @returns {string[]} what each action is, for the warning and the reason
 */
export function hyperCoreActions(chain, { calls = [], logs = [], accounts = new Set() } = {}) {
  const writer = HYPERCORE_WRITER[chain];
  if (!writer) return [];
  const out = [];
  for (const x of calls) if (lc(x.to) === writer) out.push(lc(x.data || '0x') === '0x' ? 'a plain transfer to CoreWriter' : coreActionName(rawActionArg(x.data)));
  for (const l of logs) {
    if (lc(l?.address) !== writer) continue;
    const t1 = l.topics?.[1];
    const user = typeof t1 === 'string' && /^0x[0-9a-fA-F]{64}$/.test(t1) ? '0x' + lc(t1).slice(26) : null;
    if (user && !accounts.has(user)) continue;
    let raw = null;
    try { const d = lc(l.data || '0x').slice(2); const len = Number(BigInt('0x' + d.slice(64, 128))); raw = '0x' + d.slice(128, 128 + len * 2); } catch { /* undecodable */ }
    out.push(coreActionName(raw));
  }
  return [...new Set(out)];
}

const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const T_APPROVAL_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
const T_PERMIT2_APPROVAL = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'; // Permit2 Approval(owner, token, spender, amount, expiration)
const T_PERMIT2_PERMIT = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec'; // Permit2 Permit(owner, token, spender, amount, expiration, nonce)
const T_PERMIT2_LOCKDOWN = '0x89b1add15eff56b3dfe299ad94e01f2b52fbcb80ae1a3baea6ae8c04cb2b98a4'; // Permit2 Lockdown(address indexed owner, address token, address spender)
const UNLIMITED = 2n ** 255n;
const ZERO_WORD = '0'.repeat(64);

// Calls that grant someone the right to move, pull or borrow against the sender's assets later. They move
// nothing when signed, so their USD value is $0; the right they create is what matters. A revoke (amount 0,
// approved false, spender 0) grants nothing. Read from the calldata of every simulated step (and of every
// call inside a contract's own multicall), so a grant counts even when the node cannot trace logs or the
// token emits no event. Calldata for these selectors is decoded strictly: a truncated argument or an
// address word with dirty upper bits counts as a grant (old tokens read missing bytes as zeros).
const word = (args, i) => args.slice(i * 64, i * 64 + 64);
const nonZero = (w) => w.length === 64 && w !== ZERO_WORD;
// selector -> [label, static words it needs, address word indexes, grant test on the words, ERC-20 [spender, amount] indexes,
// more address arguments (a, w) -> words behind an offset (a dynamic tuple), or null when they cannot be read]
const APPROVAL_CALLS = {
  '0x095ea7b3': ['approve(address,uint256)', 2, [0], (w) => nonZero(w[0]) && nonZero(w[1]), [0, 1]], // ERC-20 amount / ERC-721 tokenId
  '0x39509351': ['increaseAllowance(address,uint256)', 2, [0], (w) => nonZero(w[1])],
  '0xd73dd623': ['increaseApproval(address,uint256)', 2, [0], (w) => nonZero(w[1])],
  '0xcae9ca51': ['approveAndCall(address,uint256,bytes)', 3, [0], (w) => nonZero(w[1])],
  '0xa22cb465': ['setApprovalForAll(address,bool)', 2, [0], (w) => nonZero(w[1])], // ERC-721 / ERC-1155 / Uniswap v3 positions
  '0xd505accf': ['permit(...) · EIP-2612', 7, [0, 1], (w) => nonZero(w[2])],
  '0x9fd5a6cf': ['permit(...,bytes) · EIP-2612 bytes signature', 5, [0, 1], (w) => nonZero(w[2])],
  '0x8fcbaf0c': ['permit(...) · DAI', 8, [0, 1], (w) => nonZero(w[4])],
  '0x87517c45': ['approve(...) · Permit2', 4, [0, 1], (w) => nonZero(w[2])],
  '0x2b67b570': ['permit(single) · Permit2', 8, [0, 1, 5], () => true],
  '0x2a2d80d1': ['permit(batch) · Permit2', 3, [0], () => true, null, (a, w) => permit2BatchSpender(a, w[1])],
  '0x7ac2ff7b': ['permit(spender,tokenId,...) · Uniswap v3 positions', 6, [0], (w) => nonZero(w[0])],
  '0x745a41bc': ['permit(spender,tokenId,deadline,bytes) · ERC-4494', 4, [0], (w) => nonZero(w[0])],
  '0x0f5730f1': ['permit(spender,tokenId,...) · Uniswap v4 positions', 5, [0], (w) => nonZero(w[0])],
  '0x3aea60f0': ['permitForAll(...) · Uniswap v4 positions', 6, [0, 1], (w) => nonZero(w[2])],
  '0x959b8c3f': ['authorizeOperator(address) · ERC-777', 1, [0], (w) => nonZero(w[0])],
  '0xc04a8a10': ['approveDelegation(address,uint256) · credit delegation', 2, [0], (w) => nonZero(w[1])],
  '0x0b52d558': ['delegationWithSig(...) · credit delegation', 7, [0, 1], (w) => nonZero(w[2])],
  '0x110496e5': ['allow(address,bool) · Compound III', 2, [0], (w) => nonZero(w[1])],
  '0xbb24d994': ['allowBySig(...) · Compound III', 8, [0, 1], (w) => nonZero(w[2])],
  '0xeecea000': ['setAuthorization(address,bool) · Morpho', 2, [0], (w) => nonZero(w[1])],
  '0x8069218f': ['setAuthorizationWithSig(...) · Morpho', 8, [0, 1], (w) => nonZero(w[2])],
  '0xa3b22fc4': ['hope(address) · DAI Vat / Pot', 1, [0], (w) => nonZero(w[0])],
  '0x65fae35e': ['rely(address) · DAI-style ward', 1, [0], (w) => nonZero(w[0])],
  '0xfa6e671d': ['setRelayerApproval(address,address,bool) · Balancer', 3, [0, 1], (w) => nonZero(w[2])],
  '0x558a7297': ['setOperator(address,bool) · ERC-6909', 2, [0], (w) => nonZero(w[1])],
  '0x426a8493': ['approve(address,uint256,uint256) · ERC-6909', 3, [0], (w) => nonZero(w[2])],
  '0x6d44a3b2': ['updateOperator(address,bool)', 2, [0], (w) => nonZero(w[1])],
  '0x9f5c462a': ['setAccountOperator(address,address,bool) · EVC', 3, [0, 1], (w) => nonZero(w[2])],
  '0xc14c11bf': ['setOperator(bytes19,address,uint256) · EVC', 3, [1], (w) => nonZero(w[2])],
  '0x367605ca': ['setApprovalForAll(address,address,bool)', 3, [0, 1], (w) => nonZero(w[2])],
  '0xc0a47c93': ['setMasterContractApproval(...) · BentoBox', 6, [0, 1], (w) => nonZero(w[2])],
  // other allowance setters with the approve(spender, amount) shape: a token that names it differently grants the same
  // right, and on an allowlisted contract that emits no Approval event only this table sees it (round 1, report 03)
  '0x310ec4a7': ['setAllowance(address,uint256)', 2, [0], (w) => nonZero(w[1])],
  '0xfbc6d1cb': ['safeApprove(address,uint256)', 2, [0], (w) => nonZero(w[1])],
  '0x1417cef8': ['setApproval(address,uint256)', 2, [0], (w) => nonZero(w[1])],
  '0xdb9b7170': ['setApproval(address,bool)', 2, [0], (w) => nonZero(w[1])],
  '0x3177029f': ['approveAndCall(address,uint256) · ERC-1363', 2, [0], (w) => nonZero(w[1])],
  '0xda46098c': ['setAllowance(address,address,uint256)', 3, [0, 1], (w) => nonZero(w[2])],
};
// Permit2 permit(owner, PermitBatch, signature): PermitBatch (PermitDetails[] details, address spender, uint256 sigDeadline)
// is a dynamic tuple, so its head sits behind the offset in word 1; the spender is its second word. [spender word], or
// null when the offset does not point at a whole head inside the arguments (read where the contract reads it)
function permit2BatchSpender(a, offWord) {
  if (!/^0{48}/.test(offWord)) return null;
  const off = Number(BigInt('0x' + offWord));
  if (off + 96 > a.length / 2) return null;
  return [a.slice((off + 32) * 2, (off + 64) * 2)];
}
// Calls that change who controls a contract or account: ownership, admin, roles, guardians, code. On any
// target they move $0, yet they can hand a contract (or a smart account / Safe the agent controls) to
// someone else, or take rights away for good. Always a grant: a human decides, no micro-allowance or
// spend grant covers them. Value: [label, static argument words].
const AUTHORITY_CALLS = {
  '0xf2fde38b': ['transferOwnership(address)', 1], '0x078dfbe7': ['transferOwnership(address,bool,bool)', 3],
  '0x715018a6': ['renounceOwnership()', 0], '0x79ba5097': ['acceptOwnership()', 0],
  '0x13af4035': ['setOwner(address)', 1], '0xa6f9dae1': ['changeOwner(address)', 1], '0xc42069ec': ['setPendingOwner(address)', 1],
  '0x25692962': ['requestOwnershipHandover()', 0], '0xf04e283e': ['completeOwnershipHandover(address)', 1],
  '0x8f283970': ['changeAdmin(address)', 1], '0x704b6c02': ['setAdmin(address)', 1], '0x75829def': ['transferAdmin(address)', 1],
  '0x4dd18bf5': ['setPendingAdmin(address)', 1], '0xb71d1a0c': ['_setPendingAdmin(address)', 1], '0x0e18b681': ['acceptAdmin()', 0], '0xe9c714f2': ['_acceptAdmin()', 0],
  '0x634e93da': ['beginDefaultAdminTransfer(address)', 1], '0xcefc1429': ['acceptDefaultAdminTransfer()', 0],
  '0x7eff275e': ['changeProxyAdmin(address,address) · ProxyAdmin', 2], '0x99a88ec4': ['upgrade(address,address) · ProxyAdmin', 2], '0x9623609d': ['upgradeAndCall(address,address,bytes) · ProxyAdmin', 3],
  '0x3659cfe6': ['upgradeTo(address)', 1], '0x4f1ef286': ['upgradeToAndCall(address,bytes)', 2], '0xd42afb56': ['setBeacon(address)', 1], '0x5aabcad5': ['upgradeBeaconToAndCall(address,bytes,bool)', 3],
  '0x2f2ff15d': ['grantRole(bytes32,address) · AccessControl', 2], '0xd547741f': ['revokeRole(bytes32,address) · AccessControl', 2], '0x36568abe': ['renounceRole(bytes32,address) · AccessControl', 2],
  '0x1c10893f': ['grantRoles(address,uint256)', 2], '0x4a4ee7b1': ['revokeRoles(address,uint256)', 2], '0x183a4f6e': ['renounceRoles(uint256)', 1],
  '0x7a9e5e4b': ['setAuthority(address) · ds-auth', 1], '0x9c52a7f1': ['deny(address) · DAI-style ward', 1],
  // Coinbase SpendPermissionManager (0.8): approving a spend permission lets its spender pull the account's tokens every
  // period until it ends, so it is an authority grant (keccak-256 selectors, checked in test/onchainLimits.js)
  '0x33211c30': ['approve(SpendPermission) · SpendPermissionManager', 1], '0xb9ffc8e1': ['approveWithSignature(SpendPermission,bytes) · SpendPermissionManager', 2],
  '0x7000882d': ['approveWithRevoke(SpendPermission,SpendPermission,PeriodSpend) · SpendPermissionManager', 5],
  // Coinbase Smart Wallet owner management
  '0x0f0f3f24': ['addOwnerAddress(address) · smart wallet', 1], '0x29565e3b': ['addOwnerPublicKey(bytes32,bytes32) · smart wallet', 2],
  '0x89625b57': ['removeOwnerAtIndex(uint256,bytes) · smart wallet', 2], '0xb8197367': ['removeLastOwner(uint256,bytes) · smart wallet', 2],
  // Safe owners, threshold, modules, guard, fallback handler
  '0x0d582f13': ['addOwnerWithThreshold(address,uint256) · Safe', 2], '0xf8dc5dd9': ['removeOwner(address,address,uint256) · Safe', 3], '0xe318b52b': ['swapOwner(address,address,address) · Safe', 3],
  '0x694e80c3': ['changeThreshold(uint256) · Safe', 1], '0x610b5925': ['enableModule(address) · Safe', 1], '0xe19a9dd9': ['setGuard(address) · Safe', 1], '0xf08a0323': ['setFallbackHandler(address) · Safe', 1],
  '0xe009cfde': ['disableModule(address,address) · Safe', 2],
  '0x25c471a0': ['grantRole(uint64,address,uint32) · AccessManager', 3], '0x1627540c': ['nominateNewOwner(address)', 1],
  '0xab033ea9': ['setGovernance(address)', 1], '0x0abb6035': ['setPendingGovernance(address)', 1], '0xd38bfff4': ['transferGovernance(address)', 1], '0x238efcbc': ['acceptGovernance()', 0],
  '0x983b2d56': ['addMinter(address)', 1], '0xfca3b5aa': ['setMinter(address)', 1], '0xd0ebdbe7': ['setManager(address)', 1],
  '0xca5eb5e1': ['setDelegate(address)', 1], '0x92eefe9b': ['setController(address)', 1], '0x5c19a95c': ['delegate(address) · ERC20Votes', 1],
  // Safe pre-approval of any transaction hash as this owner, ERC-7579 modules, recovery guardians (selectors checked with keccak-256)
  '0xd4d9bdcd': ['approveHash(bytes32) · Safe', 1], '0x9517e29f': ['installModule(uint256,address,bytes) · ERC-7579', 3],
  '0xa71763a8': ['uninstallModule(uint256,address,bytes) · ERC-7579', 3], '0x8a0dac4a': ['setGuardian(address)', 1],
  // smart account validators, executors, owners and guards (0.7.5; selectors checked with keccak-256)
  '0x55b14f50': ['setDefaultValidator(address,bytes) · Kernel v2', 2], '0x29f8b174': ['setExecution(bytes4,address,address,uint48,uint48,bytes) · Kernel v2', 6],
  '0x39ebd319': ['disableMode(bytes4,uint48,uint48) · Kernel v2', 3], '0x52141cd9': ['changeRootValidator(bytes21,address,bytes,bytes) · Kernel v3', 4],
  '0x9198bdf5': ['installValidations(...) · Kernel v3', 4], '0xe6f3d50a': ['uninstallValidation(bytes21,bytes,bytes) · Kernel v3', 3],
  '0xb9b82941': ['grantAccess(bytes21,bytes4,bool) · Kernel v3', 3], '0x1f1b92e3': ['invalidateNonce(uint32) · Kernel v3', 1],
  '0x39562247': ['updateOwners(address[],address[]) · LightAccount', 2], '0xe068df37': ['setModuleGuard(address) · Safe 1.5', 1],
  '0x025b22bc': ['updateImplementation(address) · Biconomy', 1], '0x5305dd27': ['setupAndEnableModule(address,bytes) · Biconomy', 2],
  '0x7065cb48': ['addOwner(address) · MultiSigWallet', 1], '0x173825d9': ['removeOwner(address) · MultiSigWallet', 1],
  '0xe20056e6': ['replaceOwner(address,address) · MultiSigWallet', 2], '0xba51a6df': ['changeRequirement(uint256) · MultiSigWallet', 1],
  // Safe AllowanceModule ("spending limits"): a delegate with an allowance pulls tokens from the Safe later (0.7.5; keccak-256)
  '0xe71bdf41': ['addDelegate(address) · Safe AllowanceModule', 1], '0xbeaeb388': ['setAllowance(address,address,uint96,uint16,uint32) · Safe AllowanceModule', 5],
  // Zodiac modules a Safe enables (0.9): Roles v1 / v2 (roles, targets, scopes, allowances), Delay (cooldown, expiry, queue
  // nonce), Scope Guard (allowed targets and functions) and the module / modifier base (avatar, target, initializer). Each
  // changes what someone else may do with the Safe (keccak-256 selectors, checked in test/redteam-09i.js)
  '0xa6edf38f': ['assignRoles(address,uint16[],bool[]) · Zodiac Roles v1', 3], '0x102b7fe6': ['setDefaultRole(address,uint16) · Zodiac Roles v1', 2], '0x8b95eccd': ['setMultisend(address) · Zodiac Roles v1', 1],
  '0x0de729c7': ['allowTarget(uint16,address,uint8) · Zodiac Roles v1', 3], '0x51fa1d73': ['revokeTarget(uint16,address) · Zodiac Roles v1', 2], '0x5e826695': ['scopeTarget(uint16,address) · Zodiac Roles v1', 2],
  '0x2fcf52d1': ['scopeAllowFunction(uint16,address,bytes4,uint8) · Zodiac Roles v1', 4], '0x2933ef1c': ['scopeRevokeFunction(uint16,address,bytes4) · Zodiac Roles v1', 3], '0x33a0480c': ['scopeFunction(uint16,address,bytes4,bool[],uint8[],uint8[],bytes[],uint8) · Zodiac Roles v1', 8],
  '0x15b77d3f': ['scopeFunctionExecutionOptions(uint16,address,bytes4,uint8) · Zodiac Roles v1', 4], '0x3c1952b8': ['scopeParameter(uint16,address,bytes4,uint256,uint8,uint8,bytes) · Zodiac Roles v1', 7], '0x93933772': ['scopeParameterAsOneOf(uint16,address,bytes4,uint256,uint8,bytes[]) · Zodiac Roles v1', 6],
  '0x2e506a48': ['unscopeParameter(uint16,address,bytes4,uint8) · Zodiac Roles v1', 4], '0x957ed2b3': ['assignRoles(address,bytes32[],bool[]) · Zodiac Roles v2', 3], '0x946d364e': ['setDefaultRole(address,bytes32) · Zodiac Roles v2', 2],
  '0x7b0da5b2': ['allowTarget(bytes32,address,uint8) · Zodiac Roles v2', 3], '0x0172a43a': ['revokeTarget(bytes32,address) · Zodiac Roles v2', 2], '0x0c6c76b8': ['scopeTarget(bytes32,address) · Zodiac Roles v2', 2],
  '0xb3dd25c7': ['allowFunction(bytes32,address,bytes4,uint8) · Zodiac Roles v2', 4], '0x66523f7d': ['revokeFunction(bytes32,address,bytes4) · Zodiac Roles v2', 3], '0x7508dd98': ['scopeFunction(bytes32,address,bytes4,(uint8,uint8,uint8,bytes)[],uint8) · Zodiac Roles v2', 5],
  '0xa8ec43ee': ['setAllowance(bytes32,uint128,uint128,uint128,uint64,uint64) · Zodiac Roles v2', 6], '0x2916a9af': ['setTransactionUnwrapper(address,bytes4,address) · Zodiac Roles v2', 3], '0xebb2b4a2': ['setTxCooldown(uint256) · Zodiac Delay', 1],
  '0x9b56d5be': ['setTxExpiration(uint256) · Zodiac Delay', 1], '0x46ba2307': ['setTxNonce(uint256) · Zodiac Delay', 1], '0x3a3d56fa': ['setTargetAllowed(address,bool) · Zodiac Scope Guard', 2],
  '0x0e55e58c': ['setScoped(address,bool) · Zodiac Scope Guard', 2], '0x343f1612': ['setFallbackAllowedOnTarget(address,bool) · Zodiac Scope Guard', 2], '0xb832aec5': ['setValueAllowedOnTarget(address,bool) · Zodiac Scope Guard', 2],
  '0x58f1e7bb': ['setDelegateCallAllowedOnTarget(address,bool) · Zodiac Scope Guard', 2], '0x4a4c70fd': ['setAllowedFunction(address,bytes4,bool) · Zodiac Scope Guard', 3], '0x086cfca8': ['setAvatar(address) · Zodiac module', 1],
  '0x776d1a01': ['setTarget(address) · Zodiac module', 1], '0xa4f9edbf': ['setUp(bytes) · Zodiac module initializer', 1],
  // EIP-2535 diamonds: diamondCut adds, replaces or removes facets (the diamond's code) and may delegatecall an init
  // contract with the diamond's storage (1.5.4; keccak-256 selector of diamondCut((address,uint8,bytes4[])[],address,bytes))
  '0x1f931c1c': ['diamondCut(FacetCut[],address,bytes) · EIP-2535 diamond', 3],
};
// Revokes outside the table above (they never grant): ERC-777 revokeOperator, DAI-style nope, decreaseAllowance.
const REVOKE_CALLS = { '0xfad8b32a': 1, '0xdc4d20fa': 1, '0xa457c2d7': 2 };
// A contract's own multicall runs each inner call with the same msg.sender (delegatecall to itself), so an
// approve inside a token's multicall is the sender's approve. Value: index of the bytes[] argument.
// Multicall3-style aggregators (msg.sender = the aggregator) are not listed on purpose.
const SELF_MULTICALLS = { '0xac9650d8': 0, '0x5ae401dc': 1, '0x1f0464d1': 1, '0xd2423b51': 0 }; // + BoringBatchable batch(bytes[],bool)
// Execution containers: calls a smart account, Safe, multisig, EntryPoint or EVC makes on the caller's behalf. The
// inner calls are decoded like top-level calls, so a rights change cannot hide inside one; inner calldata that cannot
// be decoded counts as a grant. Every selector checked with keccak-256 of its signature. An inner call's `to` is an
// address, or SELF (the contract that received the wrapper call: Coinbase executeWithoutChainIdValidation).
// op: 0 call, 1 delegatecall (foreign code with the account's storage: owners, modules, guard).
const SELF = 'self';
// One inner call. Value: [label, static words, word of `to`, argument index of the data, operation: word index,
// -1 (always a call) or 'D' (always a delegatecall)].
const SINGLE_CALLS = {
  '0xb61d27f6': ['execute(address,uint256,bytes)', 3, 0, 2, -1],
  '0x51945447': ['execute(address,uint256,bytes,uint8) · Kernel v2', 4, 0, 2, 3],
  '0x0000189a': ['execute_ncC(address,uint256,bytes) · Biconomy v2', 3, 0, 2, -1],
  '0x9e5d4c49': ['executeCall(address,uint256,bytes) · Biconomy v1', 3, 0, 2, -1],
  '0xae9411ab': ['executeFromModule(address,uint256,bytes)', 3, 0, 2, -1],
  '0xc6427474': ['submitTransaction(address,uint256,bytes) · MultiSigWallet', 3, 0, 2, -1],
  '0x1f8b5215': ['call(address,address,uint256,bytes) · EVC', 4, 0, 3, -1],
  '0x6a761202': ['execTransaction(...) · Safe', 10, 0, 2, 3],
  '0x468721a7': ['execTransactionFromModule(address,uint256,bytes,uint8) · Safe module', 4, 0, 2, 3],
  '0x5229073f': ['execTransactionFromModuleReturnData(address,uint256,bytes,uint8) · Safe module', 4, 0, 2, 3],
  // DSProxy execute(address,bytes) and Kernel executeDelegateCall always delegatecall their target
  '0x1cff79cd': ['execute(address,bytes) · DSProxy', 2, 0, 1, 'D'],
  '0xb68df16d': ['executeDelegateCall(address,bytes) · Kernel', 2, 0, 1, 'D'],
  // Zodiac Roles modifier (a Safe module the agent may drive): its avatar (the Safe, read from the module) runs the call
  '0xc6fe8747': ['execTransactionWithRole(address,uint256,bytes,uint8,bytes32,bool) · Zodiac Roles', 6, 0, 2, 3],
  '0x2b99e506': ['execTransactionWithRoleReturnData(address,uint256,bytes,uint8,bytes32,bool) · Zodiac Roles', 6, 0, 2, 3],
};
// Module calls whose executing account is not in the calldata: the module's avatar() / target() (read from the chain)
const AVATAR_MODULES = new Set(['0xc6fe8747', '0x2b99e506']);
// Safe AllowanceModule executeAllowanceTransfer(safe, token, to, amount, paymentToken, payment, delegate, signature):
// the module moves `amount` of `token` (0x0: the native coin) out of `safe`, as if the Safe had called transfer itself
const ALLOWANCE_TRANSFER = '0x4515641a';
// Batches. Value: [label, decoder(args) -> [{ to, data, op, account? }] | null (malformed) | string (why not decoded)].
// `account: true`: the target is an account by definition (an ERC-4337 user operation's sender).
const BATCH_CALLS = {
  '0x34fcd5be': ['executeBatch((address,uint256,bytes)[])', (a) => decodeTupleCalls(a, 0, 3, 0, 2)],
  '0x3f707e6b': ['execute((address,uint256,bytes)[])', (a) => decodeTupleCalls(a, 0, 3, 0, 2)],
  '0xc16ae7a4': ['batch((address,address,uint256,bytes)[]) · EVC', (a) => decodeTupleCalls(a, 0, 4, 0, 3)],
  '0x18dfb3c7': ['executeBatch(address[],bytes[])', (a) => decodeArrayCalls(a, 0, 1)],
  '0x47e1da2a': ['executeBatch(address[],uint256[],bytes[])', (a) => decodeArrayCalls(a, 0, 2)],
  '0x00004680': ['executeBatch_y6U(address[],uint256[],bytes[]) · Biconomy v2', (a) => decodeArrayCalls(a, 0, 2)],
  '0x912ccaa3': ['executeBatchCall(address[],uint256[],bytes[]) · Biconomy v1', (a) => decodeArrayCalls(a, 0, 2)],
  '0xbab5adcb': ['executeBatch(address[],uint256[],bytes[],uint8[])', (a) => decodeArrayCalls(a, 0, 2, 3)],
  '0x2c2abd1e': ['executeWithoutChainIdValidation(bytes[]) · Coinbase Smart Wallet', (a) => decodeBytesArray(a, 0)?.map((data) => ({ to: SELF, data, op: 0 })) ?? null],
  '0x765e827f': ['handleOps(PackedUserOperation[],address) · EntryPoint v0.7', (a) => decodeTupleCalls(a, 0, 9, 0, 3)?.map((c) => ({ ...c, account: true })) ?? null],
  '0x1fad948c': ['handleOps(UserOperation[],address) · EntryPoint v0.6', (a) => decodeTupleCalls(a, 0, 11, 0, 3)?.map((c) => ({ ...c, account: true })) ?? null],
  '0xdbed18e0': ['handleAggregatedOps(...) · EntryPoint', () => 'aggregated user operations are not decoded'],
};
// ERC-7579 execute(bytes32 mode, bytes executionCalldata) / executeFromExecutor: the first mode byte is the call type
const ERC7579 = { '0xe9ae5c53': 'execute(bytes32,bytes) · ERC-7579', '0xd691c964': 'executeFromExecutor(bytes32,bytes) · ERC-7579' };
const MULTISEND = '0x8d80ff0a'; // multiSend(bytes): packed (operation, to, value, length, data) entries
// Safe MultiSendCallOnly 1.3.0 (canonical and EIP-155 deployments), 1.4.1 and 1.5.0 (canonical; address checked
// against safe-global/safe-deployments src/assets/v1.5.0/multi_send_call_only.json): its multiSend runs every entry
// as a CALL, so a delegatecall into it is how a Safe batches calls. A delegatecall to anything else runs foreign code
// with the account's storage (owners, modules, guard): an authority change, whatever the inner calldata says.
const MULTISEND_CALL_ONLY = new Set(['0x40a2accbd92bca938b02010e17a5b8929b49130d', '0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b', '0x9641d764fc13c8b624c04430c7356c1c7c8102e2', '0xa83c336b20401af773b6219ba5027174338d1836']);
const MAX_MULTICALL_DEPTH = 4;
// Entries a batch decoder reads (a batch, a bytes[] multicall, a multiSend payload): more is undecodable (fail closed).
// approvalScan lifts it for its own synchronous pass and restores it; nothing else changes it.
const ENTRY_LIMIT = 64, SCAN_ENTRY_LIMIT = 4096;
let ENTRY_CAP = ENTRY_LIMIT;
// approvalScan only: each malformed item carries `raw`, the calldata the decoder could not read
let SCAN_RAW = false;
const rawOf = (x) => (SCAN_RAW ? { raw: x } : {});
// 0x-prefixed whole bytes. A plain character class plus a length check: a repeated group (/^0x([0-9a-f]{2})*$/)
// overflows the regex stack on megabytes of calldata and throws a RangeError instead of answering false.
function hexBytes(s, anyCase = false) { return typeof s === 'string' && s.length % 2 === 0 && (anyCase ? /^0x[0-9a-fA-F]*$/ : /^0x[0-9a-f]*$/).test(s); }
const DELEGATECALL = (label, why) => ({ label: `${label}: ${why}`, grant: true, authority: true });

// unsigned word at byte offset `pos` of `args` (hex, no 0x) as a small number, or -1 if it does not fit
const smallAt = (args, pos) => { const w = args.slice(pos * 2, pos * 2 + 64); return w.length === 64 && /^0{48}/.test(w) ? Number(BigInt('0x' + w)) : -1; };
const addrAt = (args, pos) => { const w = args.slice(pos * 2, pos * 2 + 64); return w.length === 64 && /^0{24}/.test(w) ? '0x' + w.slice(24) : null; };
// (tuple[] with an address and a bytes member) at argument `index` of `args`: each tuple has `words` head words, its
// address at word `toAt` and its bytes offset at word `bytesAt`. Returns [{ to, data, op: 0 }], bounds-checked; null if malformed.
function decodeTupleCalls(args, index, words, toAt, bytesAt) {
  const size = args.length / 2;
  const head = smallAt(args, index * 32);
  if (head < 0 || head % 32 || head + 32 > size) return null;
  const count = smallAt(args, head);
  if (count < 0 || count > ENTRY_CAP || head + 32 + count * 32 > size) return null;
  const out = [];
  for (let i = 0; i < count; i++) {
    const off = smallAt(args, head + 32 + i * 32);
    if (off < 0 || off % 32) return null;
    const at = head + 32 + off;
    if (at + words * 32 > size) return null;
    const to = addrAt(args, at + toAt * 32), bo = smallAt(args, at + bytesAt * 32);
    if (!to || bo < 0 || bo % 32) return null;
    const len = smallAt(args, at + bo);
    if (len < 0 || at + bo + 32 + len > size) return null;
    out.push({ to, data: '0x' + args.slice((at + bo + 32) * 2, (at + bo + 32 + len) * 2), op: 0 });
  }
  return out;
}
// static-word array (address[] / uint8[]) at argument `index`: the words as hex strings; null if malformed
function decodeWordArray(args, index) {
  const size = args.length / 2;
  const head = smallAt(args, index * 32);
  if (head < 0 || head % 32 || head + 32 > size) return null;
  const count = smallAt(args, head);
  if (count < 0 || count > ENTRY_CAP || head + 32 + count * 32 > size) return null;
  return Array.from({ length: count }, (_, i) => args.slice((head + 32 + i * 32) * 2, (head + 64 + i * 32) * 2));
}
// parallel arrays: address[] at `toIdx`, bytes[] at `dataIdx`, optional uint8[] operations at `opIdx` (same length)
function decodeArrayCalls(args, toIdx, dataIdx, opIdx = -1) {
  const tos = decodeWordArray(args, toIdx), datas = decodeBytesArray(args, dataIdx), ops = opIdx >= 0 ? decodeWordArray(args, opIdx) : null;
  if (!tos || !datas || tos.length !== datas.length || (opIdx >= 0 && (!ops || ops.length !== tos.length))) return null;
  if (tos.some((w) => !/^0{24}/.test(w)) || (ops && ops.some((w) => !/^0{63}[01]$/.test(w)))) return null;
  return tos.map((w, i) => ({ to: '0x' + w.slice(24), data: datas[i], op: ops ? Number(ops[i].slice(-1)) : 0 }));
}
// multiSend(bytes) payload -> [{ op, to, data }], or null if it does not parse exactly
function decodeMultiSend(hex) {
  const b = lc(hex).replace(/^0x/, '');
  const out = [];
  for (let p = 0; p < b.length;) {
    if (b.length - p < (1 + 20 + 32 + 32) * 2 || out.length >= ENTRY_CAP) return null;
    const op = parseInt(b.slice(p, p + 2), 16), to = '0x' + b.slice(p + 2, p + 42);
    const lenWord = b.slice(p + 106, p + 170);
    if (!/^0{48}/.test(lenWord)) return null;
    const len = Number(BigInt('0x' + lenWord)), start = p + 170;
    if (start + len * 2 > b.length) return null;
    out.push({ op, to, data: '0x' + b.slice(start, start + len * 2) });
    p = start + len * 2;
  }
  return out;
}
// the entries of multiSend(bytes) calldata: { calls } or { malformed }. Safe 1.5.0 MultiSendCallOnly runs an entry
// with to = 0x0 against address(this), which under the account's delegatecall is the account itself: such an entry's
// `to` is SELF (for every pinned version, to be safe).
const ZERO_ADDR = '0x' + '0'.repeat(40);
const selfIfZero = (x) => (x.to === ZERO_ADDR ? { ...x, to: SELF } : x);
function multiSendEntries(data) {
  const d = lc(data);
  if (d.slice(0, 10) !== MULTISEND) return { malformed: 'delegatecall to MultiSendCallOnly without multiSend(bytes)' };
  const payload = decodeBytes(d.slice(10), 0);
  const entries = payload == null ? null : decodeMultiSend(payload);
  return entries ? { calls: entries.map(selfIfZero) } : { malformed: 'undecodable multiSend payload' };
}

// bytes at argument `index` of ABI-encoded `args` (hex, no 0x), bounds-checked; null if malformed
function decodeBytes(args, index) {
  const size = args.length / 2;
  const head = smallAt(args, index * 32);
  if (head < 0 || head % 32 || head + 32 > size) return null;
  const len = smallAt(args, head);
  if (len < 0 || head + 32 + len > size) return null;
  return '0x' + args.slice((head + 32) * 2, (head + 32 + len) * 2);
}
// bytes[] at argument `index` of ABI-encoded `args` (hex, no 0x), bounds-checked; null if malformed
function decodeBytesArray(args, index) {
  const size = args.length / 2;
  const head = smallAt(args, index * 32);
  if (head < 0 || head % 32 || head + 32 > size) return null;
  const count = smallAt(args, head);
  if (count < 0 || count > ENTRY_CAP || head + 32 + count * 32 > size) return null;
  const out = [];
  for (let i = 0; i < count; i++) {
    const off = smallAt(args, head + 32 + i * 32);
    if (off < 0 || off % 32) return null;
    const at = head + 32 + off, len = smallAt(args, at);
    if (len < 0 || at + 32 + len > size) return null;
    out.push('0x' + args.slice((at + 32) * 2, (at + 32 + len) * 2));
  }
  return out;
}

/**
 * The calls an execution container runs: null when `sel` is not one, { label, malformed } when its arguments cannot
 * be decoded safely, else { label, calls: [{ to, data, op, account? }] } (op 1 = delegatecall; to may be SELF).
 */
function containerCalls(sel, a, deep) {
  let label = null, calls = null, why = null;
  if (sel in SINGLE_CALLS) {
    const [l, words, toWord, index, opSpec] = SINGLE_CALLS[sel];
    label = l;
    const inner = !deep && a.length >= words * 64 ? decodeBytes(a, index) : null;
    const toW = word(a, toWord), opW = typeof opSpec === 'number' && opSpec >= 0 ? word(a, opSpec) : null;
    if (inner != null && /^0{24}/.test(toW) && (opW == null || /^0{62}0[01]$/.test(opW))) {
      calls = [{ to: '0x' + toW.slice(24), data: inner, op: opSpec === 'D' ? 1 : opW == null ? 0 : Number(opW.slice(-1)) }];
    } else why = deep ? 'wrapped calls nested too deep' : 'undecodable inner call or operation';
  } else if (sel in BATCH_CALLS) {
    const [l, decode] = BATCH_CALLS[sel];
    label = l;
    const r = deep ? null : decode(a);
    if (Array.isArray(r)) calls = r;
    else why = deep ? 'wrapped calls nested too deep' : typeof r === 'string' ? r : 'undecodable batch';
  } else if (sel === MULTISEND) {
    label = 'multiSend(bytes)';
    const payload = deep ? null : decodeBytes(a, 0);
    const entries = payload == null ? null : decodeMultiSend(payload);
    if (entries) calls = entries.map((x) => ({ ...selfIfZero(x), entry: true }));
    else why = deep ? 'wrapped calls nested too deep' : 'undecodable multiSend payload';
  } else if (sel in ERC7579) {
    label = ERC7579[sel];
    const ec = deep ? null : decodeBytes(a, 1);
    const callType = word(a, 0).slice(0, 2);
    const body = ec == null ? '' : ec.slice(2);
    if (ec == null) why = deep ? 'wrapped calls nested too deep' : 'undecodable execution calldata';
    else if (callType === '00') { // single: target (20 bytes), value (32), calldata
      if (body.length < 52 * 2) why = 'truncated single execution';
      else calls = [{ to: '0x' + body.slice(0, 40), data: '0x' + body.slice(104), op: 0 }];
    } else if (callType === '01') { // batch: abi.encode(Execution[] (address target, uint256 value, bytes callData))
      calls = decodeTupleCalls(body, 0, 3, 0, 2);
      if (!calls) why = 'undecodable batch execution';
    } else if (callType === 'ff') { // delegatecall: target (20 bytes), calldata
      if (body.length < 20 * 2) why = 'truncated delegatecall execution';
      else calls = [{ to: '0x' + body.slice(0, 40), data: '0x' + body.slice(40), op: 1 }];
    } else why = `unsupported call type 0x${callType}`;
  } else if (sel === ALLOWANCE_TRANSFER) {
    label = 'executeAllowanceTransfer(...) · Safe AllowanceModule';
    const safe = addrAt(a, 0), token = addrAt(a, 32), to = addrAt(a, 64), amountW = word(a, 3);
    if (deep) why = 'wrapped calls nested too deep';
    else if (a.length < 8 * 64 || !safe || !token || !to || !/^0{40}/.test(amountW)) why = 'undecodable allowance transfer';
    else {
      // `via`: the account the call runs as (the Safe), not the contract that received the wrapper call
      calls = [token === ZERO_ADDR ? { to, data: '0x', op: 0, via: safe } : { to: token, data: '0xa9059cbb' + to.slice(2).padStart(64, '0') + amountW, op: 0, via: safe }];
    }
  } else return null;
  return calls ? { label, calls } : { label, malformed: why };
}
// True for a selector containerCalls decodes (an execution call that runs calls on someone's behalf)
const isContainerSel = (sel) => sel in SINGLE_CALLS || sel in BATCH_CALLS || sel === MULTISEND || sel in ERC7579 || sel === ALLOWANCE_TRANSFER;

// Multicall3 (canonical address) batches: [tuple words, word of the target, word of the calldata offset]. Its calls run
// with msg.sender = Multicall3, so only touchedTokens decodes them (to see which tokens they name).
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const MULTICALL3_BATCHES = { '0x82ad56cb': [3, 0, 2], '0x174dea71': [4, 0, 3], '0x252dba42': [2, 0, 1] }; // aggregate3, aggregate3Value, aggregate
/**
 * Which of `candidates` (tokens a host reads only when touched: Robinhood Chain stock tokens) these calls can move: the
 * candidates named by a call's `to` or anywhere in its calldata (inner calls and router paths included), or null when
 * a call is not understood, so the caller reads them all. Understood: a native transfer; a call on a token (`tokens`,
 * the candidates); the pinned KyberSwap router (its route names the tokens); Multicall3, a contract's own multicall or
 * an execution container whose inner calls are all understood (a delegatecall only into Safe MultiSendCallOnly).
 */
export function touchedTokens(chain, calls, candidates, tokens = []) {
  const known = new Set([...tokens, ...candidates].map(lc)), router = KYBER_ROUTER[chain] ?? null;
  const understood = (to, data, depth) => {
    const d = lc(data || '0x');
    if (d === '0x' || known.has(to) || (router && to === router)) return true;
    if (depth >= MAX_MULTICALL_DEPTH || !/^0x([0-9a-f]{2})*$/.test(d)) return false;
    const sel = d.slice(0, 10), a = d.slice(10);
    let inner = null;
    if (to === MULTICALL3 && sel in MULTICALL3_BATCHES) inner = decodeTupleCalls(a, 0, ...MULTICALL3_BATCHES[sel]);
    else if (sel in SELF_MULTICALLS) inner = decodeBytesArray(a, SELF_MULTICALLS[sel])?.map((x) => ({ to: SELF, data: x, op: 0 })) ?? null;
    else if (isContainerSel(sel)) inner = containerCalls(sel, a, false)?.calls ?? null;
    return Array.isArray(inner) && inner.every((c) => {
      const t = c.to === SELF ? to : lc(c.to);
      if (c.op !== 1) return understood(t, c.data, depth + 1);
      const m = MULTISEND_CALL_ONLY.has(t) ? multiSendEntries(c.data) : null;
      return Boolean(m?.calls) && m.calls.every((x) => x.op !== 1 && understood(x.to === SELF ? to : lc(x.to), x.data, depth + 2));
    });
  };
  if (!calls.every((c) => understood(lc(c.to), c.data, 0))) return null;
  const named = calls.map((c) => `${lc(c.to)} ${lc(c.data || '0x')}`).join(' ');
  return candidates.map(lc).filter((t) => named.includes(t.slice(2)));
}

/**
 * The allowance / operator grants and authority changes in this calldata, recursing into the contract's own
 * multicall and into execution containers (smart account, Safe, multisig, EntryPoint, EVC, multiSend).
 * Each item: { label, grant, authority?, malformed?, spender?, amount?, parties?, target? } (spender/amount only for a
 * well-formed approve(address,uint256); `target` (1.13), the contract the allowance call runs on, only when the caller
 * passes the address the calldata is sent to: an inner call's own target, the account itself for a call to SELF or a
 * delegatecall). Unknown selectors yield nothing.
 */
export function approvalCalls(data, depth = 0, target = null) {
  const d = lc(data || '0x');
  if (!hexBytes(d) || d.length < 10) return [];
  const sel = d.slice(0, 10), a = d.slice(10);
  if (sel in SELF_MULTICALLS) {
    const inner = depth < MAX_MULTICALL_DEPTH ? decodeBytesArray(a, SELF_MULTICALLS[sel]) : null;
    // a multicall that cannot be decoded may hide anything: count it as a grant (fail closed)
    if (!inner) return [{ label: 'multicall(bytes[])', grant: true, malformed: depth < MAX_MULTICALL_DEPTH ? 'undecodable multicall' : 'multicall nested too deep', ...rawOf(d) }];
    return inner.flatMap((c) => approvalCalls(c, depth + 1, target));
  }
  const u = containerCalls(sel, a, depth >= MAX_MULTICALL_DEPTH);
  if (u) {
    // the unread part of a single-call container leaves out its own `to` word: calling a contract grants it nothing
    if (u.malformed) return [{ label: u.label, grant: true, malformed: u.malformed, ...rawOf(sel in SINGLE_CALLS ? sel + a.slice(0, SINGLE_CALLS[sel][2] * 64) + ZERO_WORD + a.slice(SINGLE_CALLS[sel][2] * 64 + 64) : d) }];
    return u.calls.flatMap((c) => innerFindings(c, depth, c.entry ? 'multiSend entry' : u.label, target));
  }
  const auth = AUTHORITY_CALLS[sel];
  if (auth) return [{ label: auth[0], grant: true, authority: true, ...(a.length < auth[1] * 64 && { malformed: 'truncated arguments', ...rawOf(d) }) }];
  const spec = APPROVAL_CALLS[sel];
  if (!spec) return [];
  const [label, words, addrs, grants, erc20, more] = spec;
  const at = typeof target === 'string' && target !== SELF ? { target: lc(target) } : {};
  if (a.length < words * 64) return [{ label, grant: true, malformed: 'truncated arguments', ...at, ...rawOf(d) }];
  const w = Array.from({ length: words }, (_, i) => word(a, i));
  // `parties` (1.13): the address arguments (spender, operator, owner, token: the low 20 bytes, which is what an ABI coder
  // v1 contract reads from a word with dirty upper bits), so a host can check whom the right goes to; a dynamic tuple's
  // address words too (Permit2 permit(batch): the spender)
  const extra = more ? more(a, w) : [];
  const aw = [...addrs.map((i) => w[i]), ...(extra ?? [])];
  const parties = aw.map((x) => '0x' + x.slice(24));
  if (!extra) return [{ label, grant: true, malformed: 'undecodable tuple argument', parties, ...at, ...rawOf(d) }];
  if (aw.some((x) => !x.startsWith('0'.repeat(24)))) return [{ label, grant: true, malformed: 'address argument with dirty upper bits', parties, ...at, ...rawOf(d) }];
  const out = { label, grant: Boolean(grants(w)), parties, ...at };
  if (erc20) { out.spender = '0x' + w[erc20[0]].slice(24); out.amount = BigInt('0x' + w[erc20[1]]); }
  return [out];
}
/**
 * approvalCalls for the anyCall check (payees.js anyCallGrant): batches of up to 4,096 entries are read (approvalCalls
 * reads 64 and counts a longer batch as undecodable), and every malformed item carries `raw`, the calldata the decoder
 * could not read (a single-call container's own `to` word left out), so the caller scans only that part.
 */
export function approvalScan(data, target = null) {
  const cap = ENTRY_CAP, raw = SCAN_RAW;
  ENTRY_CAP = SCAN_ENTRY_LIMIT; SCAN_RAW = true;
  try { return approvalCalls(data, 0, target); } finally { ENTRY_CAP = cap; SCAN_RAW = raw; }
}
/**
 * Address-shaped words anywhere in calldata, for the look-alike check (policy.js): 12 zero bytes followed by 20 bytes, at
 * every byte offset, so a recipient argument is found inside nested calls (multicall, execute, Safe, multiSend entries)
 * and packed encodings too. Words whose address part starts with LOOKALIKE_NUMBER_ZEROS zero hex characters are skipped:
 * numbers below 2^80 and padding, never a real address (an address with four or more leading zeros, a gas-saving
 * vanity address and its look-alikes, is still read; red team AE). One pass over the data; the caller makes one O(1)
 * index lookup per candidate. Candidates are lower case and unique, at most `max` (a hostile calldata cannot make the
 * check slow); when the cap is reached the result carries `truncated: true` and the caller fails closed (a human decides).
 */
const ZERO12 = '0'.repeat(24);
const RECIPIENT_CODE_READS = 256; // simulateTx: calldata addresses without a traced transfer whose code is read (AL-8)
const RECIPIENT_CODE_CONCURRENCY = 8; // ... at most this many at once (red team AL I-C)
// A bridge recipient no address can stand for, as a recipient candidate (policy.js reads the same prefix): never known
const UNVERIFIED_RECIPIENT = 'unverifiable destination recipient: ';
// No contract code: an empty answer, a failed read, or an EIP-7702 delegation designator (0xef0100 || address): an EOA
// whose key signs for it, whatever code it delegates to
const isNoCode = (c) => !c || c === '0x' || /^0xef0100/i.test(String(c));
// fn over items, at most `limit` calls in flight; results in order
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const LOOKALIKE_NUMBER_ZEROS = '0'.repeat(20);
export const CALLDATA_ADDRESSES_MAX = 4096;
export function calldataAddresses(data, max = CALLDATA_ADDRESSES_MAX) {
  const d = lc(data || '0x');
  const out = new Set();
  if (!hexBytes(d) || d.length < 2 + 64) return [];
  for (let i = d.indexOf(ZERO12, 2); i !== -1 && i + 64 <= d.length && out.size < max; i = d.indexOf(ZERO12, i + 1)) {
    if (i % 2) continue; // byte boundaries only ('0x' puts every byte at an even index)
    const a = d.slice(i + 24, i + 64);
    if (!a.startsWith(LOOKALIKE_NUMBER_ZEROS)) out.add('0x' + a);
  }
  const list = [...out];
  if (out.size >= max) list.truncated = true;
  return list;
}

// Typed address arguments (red team AL-1). A contract compiled with ABI coder v1 (Solidity before 0.8: Uniswap V2
// routers, Disperse, WETH9 ...) uses the low 20 bytes of an address argument and ignores the upper 12, so a word with
// non-zero upper bytes pays an address that no clean, address-shaped word names. For the selectors whose signature is
// known here, an address argument in the head with dirty upper bytes is reported (the caller parks the call, as
// approvalCalls does for allowance calls); self-multicalls are decoded. Unknown selectors yield nothing.
const ADDRESS_ARG_SIGS = {
  '0x7ff36ab5': 'swapExactETHForTokens(uint256,address[],address,uint256)', '0x38ed1739': 'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
  '0x18cbafe5': 'swapExactTokensForETH(uint256,uint256,address[],address,uint256)', '0x8803dbee': 'swapTokensForExactTokens(uint256,uint256,address[],address,uint256)',
  '0xfb3bdb41': 'swapETHForExactTokens(uint256,address[],address,uint256)', '0x4a25d94a': 'swapTokensForExactETH(uint256,uint256,address[],address,uint256)',
  '0xf340fa01': 'deposit(address)', '0x6e553f65': 'deposit(uint256,address)', '0xba087652': 'redeem(uint256,address,address)', '0xb460af94': 'withdraw(uint256,address,address)',
  '0x94bf804d': 'mint(uint256,address)', '0x617ba037': 'supply(address,uint256,address,uint16)', '0x69328dec': 'withdraw(address,uint256,address)',
  '0x2f4f21e2': 'depositFor(address,uint256)', '0x205c2878': 'withdrawTo(address,uint256)', '0x474cf53d': 'depositETH(address,address,uint16)',
};
function headAddressSlots(label) {
  const m = /^[A-Za-z0-9_]+\((.*)\)$/.exec(String(label));
  if (!m || m[1].includes('(') || m[1].includes('.')) return null; // tuples and elided signatures: not decoded here
  const types = m[1] ? m[1].split(',') : [];
  return types.map((t, i) => (t.trim() === 'address' ? i : -1)).filter((i) => i >= 0);
}
const ADDRESS_SLOTS = Object.fromEntries([...Object.entries(SELECTORS), ...Object.entries(ADDRESS_ARG_SIGS)].map(([sel, label]) => [sel, { label, slots: headAddressSlots(label) }]).filter(([, v]) => v.slots?.length));
// Uniswap V3 SwapRouter / SwapRouter02 single-struct swaps: the address members of the struct (red team AL I-B: typed, so
// sqrtPriceLimitX96 or a large amountOutMinimum is never read as an address). Value: [label, word index of the struct's
// offset (-1: a static struct, inline in the head), address member indexes].
const STRUCT_ADDRESS_SLOTS = {
  '0x04e45aaf': ['exactInputSingle(...) · Uniswap SwapRouter02', -1, [0, 1, 3]], '0x414bf389': ['exactInputSingle(...) · Uniswap SwapRouter', -1, [0, 1, 3]],
  '0x5023b4df': ['exactOutputSingle(...) · Uniswap SwapRouter02', -1, [0, 1, 3]], '0xdb3e2198': ['exactOutputSingle(...) · Uniswap SwapRouter', -1, [0, 1, 3]],
  '0xb858183f': ['exactInput(...) · Uniswap SwapRouter02', 0, [1]], '0xc04b8d59': ['exactInput(...) · Uniswap SwapRouter', 0, [1]],
  '0x09b81346': ['exactOutput(...) · Uniswap SwapRouter02', 0, [1]], '0xf28c0498': ['exactOutput(...) · Uniswap SwapRouter', 0, [1]],
};
// Word indexes of the address arguments of a call with a known signature, or null (unknown selector, malformed struct).
function typedAddressSlots(sel, a) {
  const st = STRUCT_ADDRESS_SLOTS[sel];
  if (st) {
    if (st[1] < 0) return { label: st[0], slots: st[2] };
    const off = smallAt(a, st[1] * 32);
    return off < 0 || off % 32 ? null : { label: st[0], slots: st[2].map((i) => off / 32 + i) };
  }
  return ADDRESS_SLOTS[sel] ?? null;
}

// Addresses that are no one's account: the zero address, the precompiles (0x01-0x11, 0x100) and 0x…dEaD. A transfer to
// them is a burn, never a payment (red team AL I-A: only these, so an address with many leading zero bytes is checked).
const NOT_A_PAYEE = (a) => {
  const h = lc(a).slice(2);
  if (h === '000000000000000000000000000000000000dead') return true;
  if (h.length !== 40 || !h.startsWith('0'.repeat(36))) return false;
  const n = parseInt(h.slice(36), 16);
  return n <= 0x11 || n === 0x100;
};

// Known bridges (red team AL N-1): the recipient on the destination chain is named in the calldata and receives nothing
// on this chain, so it is a new-recipient candidate whatever this chain says about it (contract code, an EIP-7702
// delegation, a call in the same batch). Value: [label, decoder(args) -> [{ kind, word | bytes }] | null]. kind:
// 'address' (an address argument: dirty upper bytes are reported by dirtyAddressArgs), 'bytes32' (a 32-byte recipient the
// destination reads as an address: non-zero upper 12 bytes, or a non-EVM destination, cannot be verified), 'bytes' (a
// recipient as bytes: 20 bytes, or 32 with zero upper bytes, is an address; anything else cannot be verified).
const bAddr = (i) => (a) => (a.length >= (i + 1) * 64 ? { kind: 'address', word: word(a, i) } : null);
const bB32 = (i) => (a) => (a.length >= (i + 1) * 64 ? { kind: 'bytes32', word: word(a, i) } : null);
const bBytes = (i) => (a) => { const b = decodeBytes(a, i); return b == null ? null : { kind: 'bytes', bytes: b.slice(2) }; };
const many = (...fs) => (a) => fs.map((f) => f(a)).filter(Boolean);
// Circle CCTP domains that are not EVM chains (Noble, Solana, Sui, Aptos): their mintRecipient is not an address here
const CCTP_NON_EVM = new Set([4, 5, 8, 9]);
const cctp = (a) => {
  if (a.length < 3 * 64) return [];
  const domain = smallAt(a, 32);
  return [{ kind: 'bytes32', word: word(a, 2), ...(CCTP_NON_EVM.has(domain) && { nonEvm: `CCTP domain ${domain}` }) }];
};
// LayerZero OFT v2 / Stargate v2 send(SendParam, MessagingFee, refundAddress): SendParam is a dynamic struct whose second
// member is `to` (bytes32)
const oftTo = (a) => { const off = smallAt(a, 0); return off < 0 || off % 32 || a.length < off * 2 + 128 ? [] : [{ kind: 'bytes32', word: a.slice(off * 2 + 64, off * 2 + 128) }]; };
const BRIDGE_CALLS = {
  // Across SpokePool
  '0x1186ec33': ['deposit(...) · Across v2', many(bAddr(0))],
  '0x7b939232': ['depositV3(...) · Across', many(bAddr(0), bAddr(1))],
  '0x7aef642c': ['depositV3Now(...) · Across', many(bAddr(0), bAddr(1))],
  '0xad5425c6': ['deposit(bytes32,...) · Across', many(bB32(0), bB32(1))],
  '0xea86bd46': ['depositNow(bytes32,...) · Across', many(bB32(0), bB32(1))],
  // Circle CCTP TokenMessenger v1 and v2
  '0x6fd3504e': ['depositForBurn(...) · CCTP', cctp], '0xf856ddb6': ['depositForBurnWithCaller(...) · CCTP', cctp],
  '0x8e0250ee': ['depositForBurn(...) · CCTP v2', cctp], '0x779b432d': ['depositForBurnWithHook(...) · CCTP v2', cctp],
  // LayerZero OFT and Stargate
  '0xc7c7f5b3': ['send(SendParam,...) · LayerZero OFT / Stargate', oftTo], '0xcbef2aa9': ['sendToken(SendParam,...) · Stargate', oftTo],
  '0x51905636': ['sendFrom(...) · LayerZero OFT v1', many(bBytes(2))],
  '0x9fbf10fc': ['swap(...) · Stargate v1 router', many(bBytes(7))], '0x1114cd2a': ['swapETH(...) · Stargate v1 router', many(bBytes(2))],
  // OP Stack standard bridge, portal and message passer (Optimism, Base and other OP chains)
  '0x9a2ac6d5': ['depositETHTo(...) · OP Stack bridge', many(bAddr(0))], '0x838b2520': ['depositERC20To(...) · OP Stack bridge', many(bAddr(2))],
  '0xe11013dd': ['bridgeETHTo(...) · OP Stack bridge', many(bAddr(0))], '0x540abf73': ['bridgeERC20To(...) · OP Stack bridge', many(bAddr(2))],
  '0xa3a79548': ['withdrawTo(...) · OP Stack bridge', many(bAddr(1))], '0xe9e05c42': ['depositTransaction(...) · OP Stack portal', many(bAddr(0))],
  '0xc2b3e5ac': ['initiateWithdrawal(...) · OP Stack message passer', many(bAddr(0))],
  // Arbitrum gateway routers, inbox and ArbSys
  '0xd2ce7d65': ['outboundTransfer(...) · Arbitrum gateway', many(bAddr(1))], '0x4fb1a07b': ['outboundTransferCustomRefund(...) · Arbitrum gateway', many(bAddr(1), bAddr(2))],
  '0x7b3a3c8b': ['outboundTransfer(...) · Arbitrum L2 gateway', many(bAddr(1))],
  '0x679b6ded': ['createRetryableTicket(...) · Arbitrum inbox', many(bAddr(0), bAddr(3), bAddr(4))], '0x6e6e8a6a': ['unsafeCreateRetryableTicket(...) · Arbitrum inbox', many(bAddr(0), bAddr(3), bAddr(4))],
  '0x25e16063': ['withdrawEth(address) · ArbSys', many(bAddr(0))],
  // Hop
  '0xdeace8f5': ['sendToL2(...) · Hop', many(bAddr(1))], '0xeea0d7b2': ['swapAndSend(...) · Hop', many(bAddr(1))], '0xa6bd1b33': ['send(...) · Hop', many(bAddr(1))],
};
/** True for a selector BRIDGE_CALLS decodes. */
export const isBridgeSelector = (sel) => lc(sel) in BRIDGE_CALLS;

// The calls a container runs: a contract's own multicall (to: SELF), a Multicall3-style aggregate / aggregate3 /
// aggregate3Value (by selector, whatever the address: it only adds candidates) and the execution containers
// (containerCalls: smart accounts, Safe execTransaction and multiSend, ERC-4337 / ERC-7579 execute and executeBatch).
// undefined: not a container; null: a container that cannot be decoded (or nested too deep).
function innerCallsOf(sel, a, depth) {
  const known = sel in SELF_MULTICALLS || sel in MULTICALL3_BATCHES || isContainerSel(sel);
  if (!known) return undefined;
  if (depth >= MAX_MULTICALL_DEPTH) return null;
  if (sel in SELF_MULTICALLS) return decodeBytesArray(a, SELF_MULTICALLS[sel])?.map((data) => ({ to: SELF, data })) ?? null;
  if (sel in MULTICALL3_BATCHES) return decodeTupleCalls(a, 0, ...MULTICALL3_BATCHES[sel]);
  const u = containerCalls(sel, a, false);
  return u?.calls ?? null;
}
// Static address arguments of a container itself that can receive value: Safe execTransaction's refundReceiver
const CONTAINER_PAYEE_SLOTS = { '0x6a761202': [8] };
const cleanAddr = (w) => (typeof w === 'string' && w.length === 64 && w.startsWith(ZERO12) ? '0x' + w.slice(24) : null);

/**
 * Address arguments of a call: the candidates for recipients that receive nothing traced on this chain (simulateTx, red
 * team AL-8). A known signature gives exactly its address arguments (red team AL I-B); a container's calls are decoded
 * and each inner call's target and arguments are read the same way (red team AL N-2); a known bridge's recipients are
 * read by bridgeRecipients, not here. Any other call: the address-shaped words (12 zero bytes, then 20 bytes not starting
 * with LOOKALIKE_NUMBER_ZEROS) at whole-word offsets after the selector. At most CALLDATA_ADDRESSES_MAX.
 */
export function argAddresses(data, depth = 0) {
  const out = new Set();
  const add = (x) => { if (x && !NOT_A_PAYEE(x) && out.size < CALLDATA_ADDRESSES_MAX) out.add(x); };
  const walk = (dt, dp) => {
    const d = lc(dt || '0x');
    if (!hexBytes(d) || d.length < 10) return;
    const sel = d.slice(0, 10), a = d.slice(10);
    if (sel in BRIDGE_CALLS) return;
    const inner = innerCallsOf(sel, a, dp);
    if (Array.isArray(inner)) {
      for (const i of CONTAINER_PAYEE_SLOTS[sel] ?? []) add(cleanAddr(word(a, i)));
      for (const c of inner) { if (c.to !== SELF) add(lc(c.to)); walk(c.data, dp + 1); }
      return;
    }
    const typed = typedAddressSlots(sel, a);
    // an address argument with dirty upper bytes: the low 20 bytes are what an ABI coder v1 contract pays (red team AL-1;
    // dirtyAddressArgs parks the call as well)
    if (typed) { for (const i of typed.slots) { const w = word(a, i); if (w.length === 64) add('0x' + w.slice(24)); } return; }
    for (let i = 0; i + 64 <= a.length && out.size < CALLDATA_ADDRESSES_MAX; i += 64) {
      const w = a.slice(i, i + 64);
      if (w.startsWith(ZERO12) && !w.slice(24).startsWith(LOOKALIKE_NUMBER_ZEROS)) add('0x' + w.slice(24));
    }
  };
  walk(data, depth);
  return [...out];
}

// N3 (1.12): the addresses a call names. A plain revoke names the spender it takes a right from: not counted, top-level or
// inside a container (red team N5: a revoke stays possible). `plain(to, data, top)` says whether a call is one: 'plain',
// 'unverified' (revoke-shaped, but not confirmed: the denylist parks what only such a call names, policy.js
// `namedRevoke`, and never refuses it) or false. simulateTx passes a stricter test (the revoke is confirmed: see
// revokeKind there); the default reads the calldata only.
// Revoke-shaped calls (revokeShape): an approval-type call that grants nothing (APPROVAL_CALLS: approve(spender, 0),
// setApprovalForAll(operator, false), Permit2 approve(token, spender, 0, 0), ...), the revokes of REVOKE_CALLS (ERC-777
// revokeOperator, DAI-style nope, decreaseAllowance; exact static arguments, as isRevokeCall reads them), Permit2's
// lockdown((token, spender)[]), and the authority revokes that take a ward, role, owner or module away (DAI-style
// deny, AccessControl revokeRole, revokeRoles, Safe removeOwner and disableModule, MultiSigWallet removeOwner: always
// 'unverified', they stay authority changes a human decides). Each names [{ spender, token? }]: whom the right is taken
// from, and for Permit2 the token of the allowance (the token word is the asset, never a spender)
const PERMIT2_APPROVE = '0x87517c45', PERMIT2_LOCKDOWN = '0xcc53287f';
// selector -> [static argument words, index of the address that loses the right]
const AUTHORITY_REVOKES = {
  '0x9c52a7f1': [1, 0], // deny(address) · DAI-style ward
  '0xd547741f': [2, 1], // revokeRole(bytes32,address) · AccessControl
  '0x4a4ee7b1': [2, 0], // revokeRoles(address,uint256)
  '0xf8dc5dd9': [3, 1], // removeOwner(address,address,uint256) · Safe
  '0xe009cfde': [2, 1], // disableModule(address,address) · Safe
  '0x173825d9': [1, 0], // removeOwner(address) · MultiSigWallet
};
const realAddrWord = (w) => w.length === 64 && w.startsWith(ZERO12) && w !== ZERO_WORD;
export function revokeShape(data) {
  const d = lc(data || '0x');
  if (!hexBytes(d) || d.length < 10) return null;
  const sel = d.slice(0, 10), a = d.slice(10);
  const addr = (i) => '0x' + word(a, i).slice(24);
  if (APPROVAL_CALLS[sel]) {
    if (!approvalCalls(d).every((g) => !g.grant)) return null;
    if (sel === PERMIT2_APPROVE) return { kind: 'permit2', names: [{ spender: addr(1), token: addr(0) }] };
    return { kind: 'approval', names: APPROVAL_CALLS[sel][2].map((i) => ({ spender: addr(i) })) };
  }
  if (sel in REVOKE_CALLS) return isRevokeCall(d) ? { kind: 'revoke', names: [{ spender: addr(0) }] } : null;
  const auth = AUTHORITY_REVOKES[sel];
  if (auth) return a.length === auth[0] * 64 && realAddrWord(word(a, auth[1])) ? { kind: 'authority', names: [{ spender: addr(auth[1]) }] } : null;
  if (sel === PERMIT2_LOCKDOWN) {
    // lockdown(TokenSpenderPair[]): one offset (0x20), the count, then (token, spender) pairs; nothing else
    const n = smallAt(a, 32);
    if (smallAt(a, 0) !== 32 || n < 1 || n > 256 || a.length !== (2 + 2 * n) * 64) return null;
    const names = [];
    for (let i = 0; i < n; i++) {
      const t = word(a, 2 + 2 * i), s = word(a, 3 + 2 * i);
      if (!realAddrWord(t) || !realAddrWord(s)) return null;
      names.push({ spender: '0x' + s.slice(24), token: '0x' + t.slice(24) });
    }
    return { kind: 'lockdown', names };
  }
  return null;
}
const calldataRevoke = (to, data) => { const s = revokeShape(data); return !s ? false : s.kind === 'authority' ? 'unverified' : 'plain'; };
// type(uint160).max: a Permit2 amount or expiration-free allowance, never an account; and every other all-ones uintN
// pattern that fills the address part of a word (type(uint128).max, the amount0Max / amount1Max of a Uniswap V3 fee
// collection, reads as 0x00000000ffff…ffff): a sentinel number, never an account
const allOnes = (a) => /^0x0*f+$/.test(a);
/**
 * The calldata a call names addresses in (N3, 1.12), as hex strings without 0x: the call's data, less every plain revoke
 * it runs inside a container (a multicall, a Safe, a smart account), and nothing for a plain revoke itself (`plain`).
 * A revoke that is not confirmed as plain ('unverified') is cut out the same way, and its hex is returned apart, as
 * `revokes` (namedRevokes). A container whose inner calls cannot be placed in its data is kept whole (stricter).
 * policy.js reads every 20-byte window at a byte boundary of each part against the denylist.
 */
export function namedHex(data, { to = null, plain = calldataRevoke, depth = 0 } = {}) {
  return namedParts(data, lc(to ?? ''), plain, depth, true).parts;
}
/** namedHex's parts and the hex of the unverified revokes it cut out: { parts, revokes }. */
export function namedRevokes(data, { to = null, plain = calldataRevoke, depth = 0 } = {}) {
  const r = namedParts(data, lc(to ?? ''), plain, depth, true);
  return { parts: r.parts, revokes: r.revokes };
}
function namedParts(data, to, plain, depth, top) {
  const d = lc(data || '0x');
  if (!hexBytes(d)) return { parts: [], revokes: [], cut: true };
  const kind = d.length >= 10 ? plain(to, d, top) : false;
  if (kind === 'plain') return { parts: [], revokes: [], cut: true };
  if (kind === 'unverified') return { parts: [], revokes: [d.slice(2)], cut: true };
  const h = d.slice(2);
  const inner = d.length >= 10 ? innerCallsOf(d.slice(0, 10), d.slice(10), depth) : undefined;
  if (!Array.isArray(inner)) return { parts: h.length >= 40 ? [h] : [], revokes: [], cut: false };
  const cuts = [], more = [], revokes = [];
  for (const c of inner) {
    // a delegatecall runs the target's code in the account: whatever its selector, it is not a revoke
    if (c.op === 1) continue;
    const sub = namedParts(c.data, c.to === SELF ? to : lc(c.to), plain, depth + 1, false);
    if (!sub.cut) continue; // nothing left out inside it: the container's own data covers it
    const ih = lc(c.data || '0x').slice(2);
    if (!ih.length) continue;
    let i = h.indexOf(ih);
    while (i !== -1 && (i % 2 || cuts.some(([s, e]) => i < e && s < i + ih.length))) i = h.indexOf(ih, i + 1);
    if (i === -1) continue; // not found at a byte boundary: the container is read whole (a revoke inside it counts)
    cuts.push([i, i + ih.length]);
    more.push(...sub.parts);
    revokes.push(...sub.revokes);
  }
  if (!cuts.length) return { parts: h.length >= 40 ? [h] : [], revokes: [], cut: false };
  cuts.sort((x, y) => x[0] - y[0]);
  const parts = [];
  let at = 0;
  for (const [s, e] of cuts) { if (s > at) parts.push(h.slice(at, s)); at = e; }
  if (at < h.length) parts.push(h.slice(at));
  return { parts: [...parts.filter((p) => p.length >= 40), ...more], revokes, cut: true };
}
// Uniswap Universal Router execute(bytes commands, bytes[] inputs[, uint256 deadline]) (N3): the address words of each
// command's input (Commands.sol: the command type is the low 6 bits). Any other command's input is read as address-shaped
// words (an input has no selector: whole words from its start). Inputs that do not match the commands: read whole.
const UR_EXECUTE = new Set(['0x3593564c', '0x24856bc3']);
const UR_ADDRESS_WORDS = {
  0x00: [0], 0x01: [0], // V3_SWAP_EXACT_IN / OUT (recipient, ...)
  0x02: [1], 0x04: [1], 0x05: [1], 0x06: [1], // PERMIT2_TRANSFER_FROM, SWEEP, TRANSFER, PAY_PORTION (token, recipient, ...)
  0x08: [0], 0x09: [0], // V2_SWAP_EXACT_IN / OUT (recipient, ..., address[] path, ...)
  0x0a: [4], // PERMIT2_PERMIT (PermitSingle(details(token, amount, expiration, nonce), spender, sigDeadline), signature)
  0x0b: [0], 0x0c: [0], // WRAP_ETH, UNWRAP_WETH (recipient, amountMin)
  0x0e: [0], // BALANCE_CHECK_ERC20 (owner, token, minBalance)
  0x13: [], // V4_INITIALIZE_POOL (PoolKey(currency0, currency1, fee, tickSpacing, hooks), sqrtPriceX96): the pool, no party
}; // the token of a command is the asset, not a party: not read
// UR commands whose input is calldata for a position manager: V3_POSITION_MANAGER_PERMIT, V3_POSITION_MANAGER_CALL,
// V4_POSITION_MANAGER_CALL (read as a call); V4_SWAP (V4 router actions) and EXECUTE_SUB_PLAN (a nested plan)
const UR_CALLDATA = new Set([0x11, 0x12, 0x14]), UR_V4_SWAP = 0x10, UR_SUB_PLAN = 0x21;
// Uniswap v4 actions (v4-periphery Actions.sol), as the V4 router (UR V4_SWAP) and the position manager
// (modifyLiquidities) run them: abi.encode(bytes actions, bytes[] params), one action byte per params entry.
// Static params: [words, address slots that can receive value]; the currency (token) of an action is the asset
const V4_STATIC = {
  0x0b: [3, []], 0x0c: [2, []], 0x0d: [2, []], // SETTLE (currency, amount, payerIsUser), SETTLE_ALL, SETTLE_PAIR
  0x0e: [3, [1]], 0x0f: [2, []], 0x10: [3, [1]], 0x11: [3, [2]], // TAKE (currency, recipient, amount), TAKE_ALL, TAKE_PORTION, TAKE_PAIR
  0x12: [1, []], 0x13: [2, []], 0x14: [2, [1]], // CLOSE_CURRENCY, CLEAR_OR_TAKE, SWEEP (currency, to)
  0x15: [1, []], 0x16: [1, []], // WRAP, UNWRAP (amount)
};
// Position manager actions, flat abi.encode(...) with a bytes hookData: [hookData argument index, address slots]. The
// PoolKey (currencies, fee, tick spacing, hooks) is the pool, not a party; the amounts are uint128
const V4_HOOKED = {
  0x00: [4, []], 0x01: [4, []], // INCREASE_LIQUIDITY / DECREASE_LIQUIDITY (tokenId, liquidity, amount0, amount1, hookData)
  0x02: [11, [10]], // MINT_POSITION (PoolKey, tickLower, tickUpper, liquidity, amount0Max, amount1Max, owner, hookData)
  0x03: [3, []], 0x04: [3, []], // BURN_POSITION (tokenId, amount0Min, amount1Min, hookData), INCREASE_LIQUIDITY_FROM_DELTAS
  0x05: [10, [9]], // MINT_POSITION_FROM_DELTAS (PoolKey, tickLower, tickUpper, amount0Max, amount1Max, owner, hookData)
};
// Calls whose address arguments namedArgs reads by position (N3): [address slots that can receive value, bytes arguments
// read as address-shaped words (opaque data: an executor's calldata, a permit)]. The tokens and amounts are not read
const NAMED_CALL_SLOTS = {
  // Uniswap SwapRouter02 / V3 periphery payments: sweepToken, unwrapWETH9 and their fee variants
  '0xdf2ab5bb': [[2]], '0xe90a182f': [[]], '0x49404b7c': [[1]], '0x49616997': [[]], '0xe0e189a0': [[2, 4]], '0x9b2c0a37': [[1, 3]], '0x3068c554': [[3]], '0xd4ef38de': [[2]],
  // Uniswap V2 router liquidity: addLiquidity, addLiquidityETH, removeLiquidity, removeLiquidityETH (the `to`)
  '0xe8e33700': [[6]], '0xf305d719': [[4]], '0xbaa2abde': [[5]], '0x02751cec': [[4]],
  // 1inch v5 / v6 swap(executor, SwapDescription(srcToken, dstToken, srcReceiver, dstReceiver, amount, minReturn, flags), [permit,] data)
  '0x12aa3caf': [[0, 3, 4], [8, 9]], '0x07ed2379': [[0, 3, 4], [8]],
  // CoW Protocol EthFlow createOrder((buyToken, receiver, sellAmount, buyAmount, appData, feeAmount, validTo, partiallyFillable, quoteId))
  '0x322bba21': [[1]],
  // Uniswap V3 NonfungiblePositionManager: collect((tokenId, recipient, amount0Max, amount1Max)), decreaseLiquidity,
  // increaseLiquidity, mint((token0, token1, fee, tickLower, tickUpper, amounts..., recipient, deadline))
  '0xfc6f7865': [[1]], '0x0c49ccbe': [[]], '0x219f5d17': [[]], '0x88316456': [[9]],
};
// Uniswap v4 PositionManager modifyLiquidities(bytes unlockData, uint256 deadline) and modifyLiquiditiesWithoutUnlock(bytes actions, bytes[] params)
const V4_MODIFY = '0xdd46508f', V4_MODIFY_NO_UNLOCK = '0x4afe393c';
/**
 * The address arguments of a call (N3, 1.12): { typed, targets, loose, revokes, truncated }. `typed`: what argAddresses
 * reads for a known signature, the address words of an approval-type call (APPROVAL_CALLS), the recipient words of the
 * Universal Router commands and Uniswap v4 actions it decodes (UR_ADDRESS_WORDS, V4_STATIC, V4_HOOKED), the recipients
 * of the calls NAMED_CALL_SLOTS lists and a container's payee slots. `targets`: the targets of the calls a container runs.
 * `loose`: for calldata no known signature decodes (and the opaque bytes of the calls above: hookData, an executor's
 * data), the address-shaped words at whole-word offsets (12 zero bytes, then 20 bytes not starting with
 * LOOKALIKE_NUMBER_ZEROS), as argAddresses reads them. Not every byte offset, as calldataAddresses (the look-alike scan)
 * reads: a window across a number and the next word reads as an address-shaped word with no code, which binding would
 * hold. `revokes`: whom the revokes that are not confirmed as plain take a right from ('unverified': never typed, a
 * revoke grants nothing; the caller parks them). Plain revokes (`plain`) are skipped, top-level or inside a container; a
 * known bridge's recipients are read by bridgeRecipients. Lower case, unique, burn addresses and all-ones numbers
 * (type(uint160).max, type(uint128).max ...) left out; at most CALLDATA_ADDRESSES_MAX in all, else `truncated`.
 */
export function namedArgs(data, { to = null, plain = calldataRevoke, depth = 0 } = {}) {
  const typed = new Set(), targets = new Set(), loose = new Set(), revokes = new Set();
  let truncated = false;
  const add = (set, x) => {
    if (!x || NOT_A_PAYEE(x) || allOnes(x) || set.has(x)) return;
    if (typed.size + targets.size + loose.size + revokes.size >= CALLDATA_ADDRESSES_MAX) { truncated = true; return; }
    set.add(x);
  };
  const slot = (a, i) => { const w = word(a, i); if (w.length === 64) add(typed, '0x' + w.slice(24)); };
  const words = (a) => {
    for (let i = 0; i + 64 <= a.length && !truncated; i += 64) {
      const w = a.slice(i, i + 64);
      if (w.startsWith(ZERO12) && !w.slice(24).startsWith(LOOKALIKE_NUMBER_ZEROS)) add(loose, '0x' + w.slice(24));
    }
  };
  // bytes argument `i` of `a`, read as address-shaped words; false when it cannot be decoded
  const bytesWords = (a, i) => { const b = decodeBytes(a, i); if (b == null) return false; words(b.slice(2)); return true; };
  // a dynamic tuple encoded alone (abi.encode(struct)): its body after the leading offset, or null
  const tupleBody = (p) => (smallAt(p, 0) === 32 ? p.slice(64) : null);
  // one Uniswap v4 action's params (hex, no 0x): true when decoded
  const v4Action = (act, p) => {
    const st = V4_STATIC[act];
    if (st) { if (p.length !== st[0] * 64) return false; for (const i of st[1]) slot(p, i); return true; }
    const hk = V4_HOOKED[act];
    if (hk) {
      if (p.length < (hk[0] + 1) * 64) return false;
      for (const i of hk[1]) slot(p, i);
      return bytesWords(p, hk[0]);
    }
    // SWAP_EXACT_IN_SINGLE / SWAP_EXACT_OUT_SINGLE: abi.encode((PoolKey, zeroForOne, amountIn, amountOut, hookData, ...)):
    // no party (the pool, the amounts); the hookData is read
    if (act === 0x06 || act === 0x08) { const s = tupleBody(p); return s != null && s.length >= 9 * 64 && bytesWords(s, 8); }
    // SWAP_EXACT_IN / SWAP_EXACT_OUT: abi.encode((currency, PathKey[] path, amountIn, amountOut, ...)), each PathKey
    // (intermediateCurrency, fee, tickSpacing, hooks, hookData): the hookData of every hop is read
    if (act === 0x07 || act === 0x09) {
      const s = tupleBody(p);
      if (s == null || s.length < 4 * 64) return false;
      const size = s.length / 2, at = smallAt(s, 32), n = at < 0 ? -1 : smallAt(s, at);
      if (at < 0 || at % 32 || n < 0 || n > 16 || at + 32 + n * 32 > size) return false;
      for (let i = 0; i < n; i++) {
        const off = smallAt(s, at + 32 + i * 32), t = at + 32 + off;
        if (off < 0 || off % 32 || t + 5 * 32 > size || !bytesWords(s.slice(t * 2), 4)) return false;
      }
      return true;
    }
    return false;
  };
  // abi.encode(bytes actions, bytes[] params) at arguments `ai`, `pi` of `h`: false when it cannot be decoded
  const v4Plan = (h, ai, pi) => {
    const acts = decodeBytes(h, ai), params = decodeBytesArray(h, pi);
    if (!acts || !params || acts.length - 2 !== params.length * 2) return false;
    params.forEach((p, k) => { if (!v4Action(parseInt(acts.slice(2 + 2 * k, 4 + 2 * k), 16), p.slice(2))) words(p.slice(2)); });
    return true;
  };
  // a Universal Router plan (bytes commands, bytes[] inputs) at arguments `ci`, `ii` of `a`: false when it cannot be decoded
  const urPlan = (a, ci, ii, dp) => {
    const cmds = decodeBytes(a, ci), inputs = decodeBytesArray(a, ii);
    if (!cmds || !inputs || cmds.length - 2 !== inputs.length * 2) return false;
    inputs.forEach((x, k) => {
      const cmd = parseInt(cmds.slice(2 + 2 * k, 4 + 2 * k), 16) & 0x3f, h = x.slice(2), at = UR_ADDRESS_WORDS[cmd];
      if (at) for (const i of at) slot(h, i);
      else if (cmd === UR_V4_SWAP) { if (!v4Plan(h, 0, 1)) words(h); }
      else if (UR_CALLDATA.has(cmd)) walk(x, dp + 1, false, '');
      else if (cmd === UR_SUB_PLAN && dp + 1 < MAX_MULTICALL_DEPTH) { if (!urPlan(h, 0, 1, dp + 1)) words(h); }
      else words(h);
    });
    return true;
  };
  const walk = (dt, dp, delegated, at, top = false) => {
    const d = lc(dt || '0x');
    if (!hexBytes(d) || d.length < 10) return;
    const kind = delegated ? false : plain(at, d, top);
    if (kind === 'plain') return;
    // a revoke Leeway could not confirm: whom it takes a right from (never a party it credits)
    if (kind === 'unverified') { for (const n of revokeShape(d)?.names ?? []) add(revokes, n.spender); return; }
    const sel = d.slice(0, 10), a = d.slice(10);
    if (sel in BRIDGE_CALLS) return;
    const inner = innerCallsOf(sel, a, dp);
    if (Array.isArray(inner)) {
      for (const i of CONTAINER_PAYEE_SLOTS[sel] ?? []) add(typed, cleanAddr(word(a, i)));
      for (const c of inner) {
        const target = c.to === SELF ? at : lc(c.to);
        if (c.op !== 1 && plain(target, lc(c.data || '0x'), false) === 'plain') continue;
        if (c.to !== SELF) add(targets, target);
        walk(c.data, dp + 1, c.op === 1, target);
      }
      return;
    }
    if (UR_EXECUTE.has(sel) && urPlan(a, 0, 1, dp)) return;
    if (sel === V4_MODIFY) { const u = decodeBytes(a, 0); if (u != null && v4Plan(u.slice(2), 0, 1)) return; }
    if (sel === V4_MODIFY_NO_UNLOCK && v4Plan(a, 0, 1)) return;
    const ns = NAMED_CALL_SLOTS[sel];
    if (ns && a.length >= (Math.max(-1, ...ns[0], ...(ns[1] ?? [])) + 1) * 64) {
      if ((ns[1] ?? []).every((i) => bytesWords(a, i))) for (const i of ns[0]) slot(a, i);
      else words(a); // a bytes argument that cannot be decoded: the whole calldata is read as words
      return;
    }
    const spec = typedAddressSlots(sel, a) ?? (APPROVAL_CALLS[sel] ? { slots: APPROVAL_CALLS[sel][2] } : null);
    if (spec) { for (const i of spec.slots) slot(a, i); return; }
    words(a);
  };
  walk(data, depth, false, lc(to ?? ''), true);
  return { typed: [...typed], targets: [...targets].filter((x) => !typed.has(x)), loose: [...loose].filter((x) => !typed.has(x) && !targets.has(x)), revokes: [...revokes].filter((x) => !typed.has(x) && !targets.has(x) && !loose.has(x)), truncated };
}
/** Why this calldata has an address argument with dirty upper bytes (a known signature, a known bridge's address recipient, inside containers too), or null. */
export function dirtyAddressArgs(data, depth = 0) {
  const d = lc(data || '0x');
  if (!hexBytes(d) || d.length < 10) return null;
  const sel = d.slice(0, 10), a = d.slice(10);
  const inner = innerCallsOf(sel, a, depth);
  if (Array.isArray(inner)) {
    for (const c of inner) { const why = dirtyAddressArgs(c.data, depth + 1); if (why) return why; }
    return null;
  }
  if (sel in BRIDGE_CALLS) {
    const [label, decode] = BRIDGE_CALLS[sel];
    const bad = (decode(a) ?? []).find((r) => r.kind === 'address' && !r.word.startsWith(ZERO12));
    return bad ? `${label}: a recipient address argument has non-zero upper bytes (the contract may pay its low 20 bytes, 0x${bad.word.slice(24)})` : null;
  }
  const spec = typedAddressSlots(sel, a);
  if (!spec) return null;
  for (const i of spec.slots) {
    const w = word(a, i);
    if (w.length === 64 && !w.startsWith(ZERO12)) return `${spec.label}: address argument ${i + 1} has non-zero upper bytes (the contract may pay its low 20 bytes, 0x${w.slice(24)})`;
  }
  return null;
}
/**
 * The destination-chain recipients of the known bridge calls in this calldata (inside containers too): { addresses, unverified }.
 * `addresses`: 20-byte recipients (lower case); `unverified`: descriptions of recipients no address can stand for (a
 * 32-byte recipient with non-zero upper 12 bytes, a non-EVM destination, a bytes recipient of another length, an address
 * argument with dirty upper bytes). Unknown selectors yield nothing.
 */
export function bridgeRecipients(data, depth = 0) {
  const addresses = new Set(), unverified = new Set();
  const walk = (dt, dp) => {
    const d = lc(dt || '0x');
    if (!hexBytes(d) || d.length < 10) return;
    const sel = d.slice(0, 10), a = d.slice(10);
    const inner = innerCallsOf(sel, a, dp);
    if (Array.isArray(inner)) { for (const c of inner) walk(c.data, dp + 1); return; }
    if (!(sel in BRIDGE_CALLS)) return;
    const [label, decode] = BRIDGE_CALLS[sel];
    for (const r of decode(a) ?? []) {
      if (r.kind === 'bytes') {
        const b = r.bytes;
        if (b.length === 40) addresses.add('0x' + b);
        else if (b.length === 64 && b.startsWith(ZERO12)) addresses.add('0x' + b.slice(24));
        else unverified.add(`${label} 0x${b.slice(0, 80)}${b.length > 80 ? '…' : ''}`);
      } else if (r.nonEvm) unverified.add(`${label} to ${r.nonEvm} 0x${r.word}`);
      else if (r.word.startsWith(ZERO12)) addresses.add('0x' + r.word.slice(24));
      else unverified.add(`${label} 0x${r.word}`);
    }
  };
  walk(data, depth);
  return { addresses: [...addresses], unverified: [...unverified] };
}

// findings for one call a container runs: a CALL is decoded like a top-level call; a delegatecall is an authority
// change (its calldata still decoded, so the owner sees what the foreign code was asked to do), except a delegatecall
// into a pinned MultiSendCallOnly from the account itself, whose entries are checked one by one
// (`self`: the account that runs the container call, when known: the target of an inner call to SELF and of a delegatecall)
function innerFindings(c, depth, label, self = null) {
  if (c.op !== 1) return approvalCalls(c.data, depth + 1, c.to === SELF ? self : c.to);
  if (!c.entry && MULTISEND_CALL_ONLY.has(c.to) && depth + 1 < MAX_MULTICALL_DEPTH) {
    const m = multiSendEntries(c.data);
    if (m.malformed) return [{ label: `${label} → multiSend(bytes)`, grant: true, malformed: m.malformed, ...rawOf(lc(c.data)) }];
    return m.calls.flatMap((x) => innerFindings({ ...x, entry: true }, depth + 1, 'multiSend entry', self));
  }
  return [DELEGATECALL(label, `delegatecall to ${c.to}`), ...approvalCalls(c.data, depth + 1, self)];
}

/**
 * Structural check for a call to an account-like contract (a Safe or smart account the owner allowlisted): every call
 * that reaches the account itself, or any account in the wrapper chain, must be a decoded execution call (its inner
 * calls checked the same way) or a method the owner pinned for the account (`pins`). An unknown method there could
 * change owners, validators, modules, hooks or anything else that controls the account. Calls an account of the chain
 * makes to other contracts (with calldata) are returned in `calls` ({ caller, to, data }): the host decides on each
 * (contracts.js applies the strict contract rule to them), and approvalCalls and the simulation check them as well.
 * Also returns the accounts of the wrapper chain (whose transfers, approvals and events count as the sender's), and the
 * module contracts whose executing account is their avatar (`modules`: the host reads avatar() / target()).
 * A contract whose own multicall runs execution calls on itself is an account too (thirdweb-style AccountCore).
 * `collect: true` walks everything (the measured accounts of the simulation) instead of stopping at the first problem.
 * @returns {{ problem: string|null, accounts: Set<string>, calls: {caller: string, to: string, data: string}[], modules: Set<string> }}
 */
export function accountWalk(account, data, { pins = null, assumeAccount = true, collect = false } = {}) {
  const top = lc(account);
  const accounts = new Set(assumeAccount ? [top] : []);
  const calls = [], modules = new Set(), problems = [];
  // a structural problem: the first one ends the walk, unless every account is being collected
  const fail = (p) => { problems.push(p); return collect ? null : p; };
  // a call an account makes: to itself or another account of the chain, the structural rule decides; to anything
  // else, it is also handed to the host as an outside call
  const outside = (caller, target, d, isAccount) => {
    if (!isAccount && !accounts.has(target) && lc(d || '0x') !== '0x') calls.push({ caller, to: target, data: lc(d) });
  };
  const walk = (to, d, depth, isAccount) => {
    d = lc(d || '0x');
    if (isAccount) accounts.add(to);
    if (d === '0x') return null;
    const where = to === top ? 'the account' : `account ${to}`;
    if (!hexBytes(d) || d.length < 10) return accounts.has(to) ? fail(`calldata to ${where} that cannot be decoded`) : null;
    const sel = d.slice(0, 10), a = d.slice(10), deep = depth >= MAX_MULTICALL_DEPTH;
    const u = containerCalls(sel, a, deep);
    if (!u) {
      if (sel in SELF_MULTICALLS) {
        // a contract's own multicall runs every entry with itself as the executing contract: walked whether or not it
        // is known to be an account yet, since an entry that is an execution call makes it one (E-1)
        const inner = deep ? null : decodeBytesArray(a, SELF_MULTICALLS[sel]);
        if (!inner) return accounts.has(to) ? fail(`multicall on ${where} that cannot be decoded`) : null;
        if (inner.some((c) => isContainerSel(lc(c).slice(0, 10)))) accounts.add(to);
        for (const c of inner) { const p = walk(to, c, depth + 1, false); if (p) return p; }
        return null;
      }
      if (!accounts.has(to)) return null; // a call to another contract: approvalCalls and the simulation check it
      if (to === top && pins?.has(sel)) return null;
      return fail(`method ${sel}${SELECTORS[sel] ? ` (${SELECTORS[sel]})` : ''} on ${where} is not a known execution call${pins?.size ? ' and not one of its pinned methods' : ''}`);
    }
    accounts.add(to); // it runs calls on someone's behalf: an account in the wrapper chain
    if (AVATAR_MODULES.has(sel)) modules.add(to);
    if (u.malformed) return fail(`${u.label} on ${where}: ${u.malformed}`);
    for (const c of u.calls) {
      const caller = c.via ?? to; // a module call runs as the Safe named in it (AllowanceModule)
      if (c.via) accounts.add(c.via);
      const target = c.to === SELF ? caller : c.to;
      if (c.op === 1) {
        if (c.entry || !MULTISEND_CALL_ONLY.has(target)) { const p = fail(`${c.entry ? 'multiSend entry' : u.label}: delegatecall to ${target}`); if (p) return p; continue; }
        const m = multiSendEntries(c.data);
        if (m.malformed) { const p = fail(`${u.label} → multiSend(bytes): ${m.malformed}`); if (p) return p; continue; }
        for (const x of m.calls) {
          const xt = x.to === SELF ? caller : x.to; // to = 0x0: the delegating account itself
          if (x.op !== 0) { const p = fail(`multiSend entry: delegatecall to ${xt}`); if (p) return p; continue; }
          outside(caller, xt, x.data, false);
          const p = walk(xt, x.data, depth + 2, false); if (p) return p;
        }
        continue;
      }
      outside(caller, target, c.data, Boolean(c.account));
      const p = walk(target, c.data, depth + 1, Boolean(c.account)); if (p) return p;
    }
    return null;
  };
  const problem = walk(top, data, 0, assumeAccount);
  return { problem: collect ? problems[0] ?? null : problem, accounts, calls, modules };
}
/** True when this calldata grants an allowance or operator right (anything but a revoke), or cannot be decoded safely. */
export function grantsAllowance(data) {
  return approvalCalls(data).some((c) => c.grant);
}
/** True when this calldata changes ownership, admin rights, roles or code of its target (see AUTHORITY_CALLS). */
export function changesAuthority(data) {
  return approvalCalls(data).some((c) => c.authority);
}
/**
 * True only for one well-formed revoke on its own: an approval-type call that grants nothing (amount 0,
 * approved false, spender 0), revokeOperator, nope or decreaseAllowance, with exactly its static arguments
 * and clean address words. A multicall, trailing bytes or a grant is never a revoke.
 */
export function isRevokeCall(data) {
  const d = lc(data || '0x');
  if (!hexBytes(d) || d.length < 10) return false;
  const sel = d.slice(0, 10), a = d.slice(10);
  // every address argument must be a real (non-zero) address: approve(0x0, 1) is not a revoke
  const realAddr = (w) => w.startsWith('0'.repeat(24)) && w !== ZERO_WORD;
  if (sel in REVOKE_CALLS) return a.length === REVOKE_CALLS[sel] * 64 && realAddr(word(a, 0));
  const spec = APPROVAL_CALLS[sel];
  if (!spec || a.length !== spec[1] * 64) return false;
  const [, words, addrs, grants] = spec;
  const w = Array.from({ length: words }, (_, i) => word(a, i));
  return addrs.every((i) => realAddr(w[i])) && !grants(w);
}
/** The pinned KyberSwap router for `chain` (the only contract execute_swap calls besides the exact approve), or null. */
export const pinnedRouter = (chain) => KYBER_ROUTER[chain] ?? null;

/* ---------- Coinbase SpendPermissionManager (0.8 on-chain limits) ---------- */
// Same address on Base and Base Sepolia (CREATE2); verified against Coinbase's repo and the deployed bytecode (see
// docs/design/0.8-onchain-limits.md §3). Selectors and the event topic are keccak-256 of the signatures.
export const SPEND_PERMISSION_MANAGER = '0xf85210b21cc50302f477ba56686d2019dc9b67ad';
const SP_SPEND = '0x415a9735', SP_APPROVE_WITH_SIGNATURE = '0xb9ffc8e1';
const T_SP_APPROVED = '0x40a18f36db551498d122b5bfe203819b4c710502e7401e2bd6d2ccc6d2ceb558'; // SpendPermissionApproved(bytes32,SpendPermission)
// account and spender of an ABI-encoded SpendPermission tuple starting at byte `at` of `hex` (no 0x); null if malformed
function spTuple(hex, at) {
  const w = (i) => hex.slice((at + i * 32) * 2, (at + i * 32 + 32) * 2);
  const [account, spender] = [w(0), w(1)];
  if (at < 0 || hex.length < (at + 9 * 32) * 2 || !/^0{24}[0-9a-f]{40}$/.test(account) || !/^0{24}[0-9a-f]{40}$/.test(spender)) return null;
  return { account: '0x' + account.slice(24), spender: '0x' + spender.slice(24) };
}
/**
 * The one SpendPermissionManager call that is not an authority grant by the agent: the 0.8 owner-signed flow, where the
 * planner (onchainFunding.js) prepends approveWithSignature of the permission the OWNER signed in their own wallet
 * and spend() of it. True only for a call to the manager whose selector is spend or approveWithSignature, whose
 * permission names the sender as spender and `account` (the owner wallet from the configuration, never the sender
 * itself) as the account. Anything else that approves a spend permission (approve, approveWithRevoke, a permission
 * for the agent's own wallet, another spender) stays an authority change and needs a human.
 */
export function spendPermissionPull(to, data, sender, account) {
  const d = lc(data || '0x'), s = lc(sender || ''), a = lc(account || '');
  if (lc(to) !== SPEND_PERMISSION_MANAGER || !hexBytes(d) || !/^0x[0-9a-f]{40}$/.test(s) || !/^0x[0-9a-f]{40}$/.test(a) || s === a) return false;
  const sel = d.slice(0, 10), args = d.slice(10);
  if (sel !== SP_SPEND && sel !== SP_APPROVE_WITH_SIGNATURE) return false;
  if (args.length < 64 || BigInt('0x' + args.slice(0, 64)) !== 64n) return false; // both take (SpendPermission, x): the tuple starts after two head words
  const p = spTuple(args, 64);
  return Boolean(p && p.spender === s && p.account === a);
}
// account and spender of a SpendPermissionApproved event (data = abi.encode(SpendPermission)); null if malformed
function spApprovedEvent(l) {
  const d = lc(l?.data || '0x').slice(2);
  if (d.length < 64 || BigInt('0x' + d.slice(0, 64)) !== 32n) return null;
  return spTuple(d, 32);
}

// Operator / delegation rights announced by events (the log path; calldata is checked as well).
const T_AUTHORIZED_OPERATOR = '0xf4caeb2d6ca8932a215a353d0703c326ec2d81fc68170f320eb2ab49e9df61f9'; // ERC-777 AuthorizedOperator(operator, holder)
const T_BORROW_DELEGATED = '0xda919360433220e13b51e8c211e490d148e61a3bd53de8c097194e458b97f3e1'; // BorrowAllowanceDelegated(from, to, asset, amount)
const T_MORPHO_AUTH = '0xd5e969f01efe921d3f766bdebad25f0a05e3f237311f56482bf132d0326309c0'; // SetAuthorization(caller, authorizer, authorized, bool)
const T_RELAYER = '0x46961fdb4502b646d5095fba7600486a8ac05041d55cdf0f16ed677180b5cad8'; // RelayerApprovalChanged(relayer, sender, bool)
const T_OPERATOR_SET = '0xceb576d9f15e4e200fdb5096d64d5dfd667e16def20c1eefd14256d8e3faa267'; // ERC-6909 OperatorSet(owner, spender, bool)
const T_6909_APPROVAL = '0xb3fd5071835887567a0671151121894ddccc2842f1d10bedad13e0d17cace9a7'; // ERC-6909 Approval(owner, spender, id, amount)
// Account management emitted by the sender's own (smart) account: new owners or new code take it over.
const T_ACCOUNT_CHANGE = {
  '0x38109edc26e166b5579352ce56a50813177eb25208fd90d61f2f378386220220': 'adds an owner to the account', // Coinbase Smart Wallet AddOwner
  '0xcf95bbfe6f870f8cc40482dc3dccdafd268f0e9ce0a4f24ea1bea9be64e505ff': 'removes an owner of the account', // RemoveOwner
  '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b': 'upgrades the account to new code', // ERC-1967 Upgraded
};
// Authority changes announced by any contract the transaction touches (a Safe or smart account the agent controls,
// or one it was allowlisted to call): owners, threshold, modules, guards, fallback handler. Topics checked with
// keccak-256 of the event signature (indexing does not change topic 0).
const T_AUTHORITY_EVENTS = {
  '0x9465fa0c962cc76958e6373a993326400c1c94f8be2fe3a952adfa7f60b2ea26': 'AddedOwner(address) · Safe',
  '0xf8d49fc529812e9a7c5c50e69c20f0dccc0db8fa95c98bc58cc9a4f1c1299eaf': 'RemovedOwner(address) · Safe',
  '0x610f7ff2b304ae8903c3de74c60c6ab1f7d6226b3f52c5161905bb5ad4039c93': 'ChangedThreshold(uint256) · Safe',
  '0xecdf3a3effea5783a3c4c2140e677577666428d44ed9d474a0b3a4c9943f8440': 'EnabledModule(address) · Safe',
  '0xaab4fa2b463f581b2b32cb3b7e3b704b9ce37cc209b5fb4d77e593ace4054276': 'DisabledModule(address) · Safe',
  '0x1151116914515bc0891ff9047a6cb32cf902546f83066499bcf8ba33d2353fa2': 'ChangedGuard(address) · Safe',
  '0xcd1966d6be16bc0c030cc741a06c6e0efaf8d00de2c8b6a9e11827e125de8bb8': 'ChangedModuleGuard(address) · Safe',
  '0x5ac6c46c93c8d0e53714ba3b53db3e7c046da994313d7ed0d192028bc7c228b0': 'ChangedFallbackHandler(address) · Safe',
  '0xd21d0b289f126c4b473ea641963e766833c2f13866e4ff480abd787c100ef123': 'ModuleInstalled(uint256,address) · ERC-7579',
  '0x341347516a9de374859dfda710fa4828b2d48cb57d4fbe4c1149612b8e02276e': 'ModuleUninstalled(uint256,address) · ERC-7579',
  // smart account owners, validators and code (0.7.5): Kernel, LightAccount, Biconomy, MultiSigWallet, Coinbase
  '0xa35f5cdc5fbabb614b4cd5064ce5543f43dc8fab0e4da41255230eb8aba2531c': 'DefaultValidatorChanged(address,address) · Kernel v2',
  '0xed03d2572564284398470d3f266a693e29ddfff3eba45fc06c5e91013d321353': 'ExecutionChanged(bytes4,address,address) · Kernel v2',
  '0x381c0d11398486654573703c51ee8210ce9461764d133f9f0e53b6a539705331': 'OwnerChanged(address,address,address) · Kernel ECDSA validator',
  '0xa5e1f8b4009110f5525798d04ae2125421a12d0590aa52c13682ff1bd3c492ca': 'OwnerRegistered(address,address) · Kernel v3 ECDSA validator',
  '0x6789ec0c85d6458d897a36a70129b101f8b4d84c6e218046c3107373dbcbae88': 'RootValidatorUpdated(bytes21) · Kernel v3',
  '0x472e89c0e6e95883bfdbfd3259a00530cf76c4e3cb8cbd75a5fcde80b15bed90': 'ValidatorInstalled(address,uint32) · Kernel v3',
  '0x84b4cb4cbaee414a5f9babad727ed2359fcc4625a6a7230b787c5d75ce0893e7': 'PermissionInstalled(bytes4,uint32) · Kernel v3',
  '0x9d17cd6d095ac90a655405ab29f30a7ee7e88ef3974c1bf7544bf591043bb71a': 'SelectorSet(bytes4,bytes21,bool) · Kernel v3',
  '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0': 'OwnershipTransferred(address,address) · LightAccount / Ownable',
  '0x9e21fe49fba3f7d0d12e8f5eef3747a76c62e19def530ce9764932707e1f12dd': 'OwnersUpdated(address[],address[]) · MultiOwnerLightAccount',
  '0xc8894f26f396ce8c004245c8b7cd1b92103a6e4302fcbab883987149ac01b7ec': 'OwnershipTransferred(address,address,address) · Biconomy ECDSA module',
  '0xf2c2b1b5312b1e31ad49a7d85acd6322ae6facc51488810b882ecdb4df861cd4': 'EOAChanged(address,address,address) · Biconomy v1',
  '0xaa3f731066a578e5f39b4215468d826cdd15373cbc0dfc9cb9bdc649718ef7da': 'ImplementationUpdated(address,address) · Biconomy',
  '0xf39e6e1eb0edcf53c221607b54b00cd28f3196fed0a24994dc308b8f611b682d': 'OwnerAddition(address) · MultiSigWallet',
  '0x8001553a916ef2f495d26a907cc54d96ed840d7bda71e73194bf5a9df7a76b90': 'OwnerRemoval(address) · MultiSigWallet',
  '0xa3f1ee9126a074d9326c682f561767f710e927faa811f7a99829d49dc421797a': 'RequirementChange(uint256) · MultiSigWallet',
  // Coinbase Smart Wallet owner events and ERC-1967 upgrades from an account other than the sender (the sender's own
  // are reported by T_ACCOUNT_CHANGE above)
  '0x38109edc26e166b5579352ce56a50813177eb25208fd90d61f2f378386220220': 'AddOwner(uint256,bytes) · Coinbase Smart Wallet',
  '0xcf95bbfe6f870f8cc40482dc3dccdafd268f0e9ce0a4f24ea1bea9be64e505ff': 'RemoveOwner(uint256,bytes) · Coinbase Smart Wallet',
  '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b': 'Upgraded(address) · ERC-1967',
  // Safe AllowanceModule: a new delegate, or an allowance for one, lets someone else pull tokens from the Safe later
  '0x2fd5b26f00131bd8ca0fc556207292b85a6bec241341df82724333227458e630': 'AddDelegate(address,address) · Safe AllowanceModule',
  '0x49caa04c5e1e168069c09df7f88c07ca87be980b0bf4570ab77fe9aae3ca7eba': 'SetAllowance(address,address,address,uint96,uint16) · Safe AllowanceModule',
  // a spend permission approved by any account the transaction touches (0.8; see spendPermissionPull for the one exemption)
  [T_SP_APPROVED]: 'SpendPermissionApproved(bytes32,SpendPermission) · SpendPermissionManager',
  // Zodiac Roles v1 / v2, Delay, Scope Guard and module admin events (0.9; keccak-256 topics, checked in test/redteam-09i.js)
  '0x4dcd99505817a4d3e4d3f751a4a49739ec38cb0f83319ff1224a3b289597e86c': 'AssignRoles(address,uint16[],bool[]) · Zodiac Roles v1',
  '0x9f8368fa4ddcbd561efd7ad2a2174235bf5b840a73fb18f20db9705c11462498': 'AssignRoles(address,bytes32[],bool[]) · Zodiac Roles v2',
  '0x197e61bb67ba4b0f657afcb5d2dbed385d50b697c51090f466cdbcc4c30a21ce': 'SetDefaultRole(address,uint16) · Zodiac Roles v1',
  '0x60c85b61661a191efceebca036d48b290e04a1f08dd96472b920adbdd50c64e8': 'SetDefaultRole(address,bytes32) · Zodiac Roles v2',
  '0x5fe6aabf4e790843df43ae0e22b58620066fb389295bedc06a92df6c3b28777d': 'SetMultisendAddress(address) · Zodiac Roles v1',
  '0x34d3b96a088381c6843a1f9d94d251afa88f83cc7a0d17fc23a7057506a3fc6d': 'RolesModSetup(address,address,address,address) · Zodiac Roles',
  '0x05e4ec9b54e94ad676ef61d57214f6d57d752ed2022dea5e5f956d5df7ccb250': 'AllowTarget(bytes32,address,uint8) · Zodiac Roles v2',
  '0x3ccf62aacc3286173cedf5c20ec550071636a2faf0a3b28d93841736a43f822b': 'RevokeTarget(bytes32,address) · Zodiac Roles v2',
  '0x277465b84f512b759d745fab70327b693ee21ce592fca91a3f491739a25fa76a': 'ScopeTarget(bytes32,address) · Zodiac Roles v2',
  '0x9603b65b11492fec54ccc3d9feb93536f804d82e12228187ff730a253fc283ee': 'AllowFunction(bytes32,address,bytes4,uint8) · Zodiac Roles v2',
  '0x32a3a599b308fc900a0e6513db2ad40bf0c94367da90048a4b308d8c6b2dd6ea': 'RevokeFunction(bytes32,address,bytes4) · Zodiac Roles v2',
  '0x4f6c340456f64db31a3d003c1224ba1de058557b1cdf71f21ae48ce4a4f64f52': 'ScopeFunction(bytes32,address,bytes4,(uint8,uint8,uint8,bytes)[],uint8) · Zodiac Roles v2',
  '0x63d7ec44a20b176da1d60d75259d264ee67b3d8213706afa71a28f69ed8ebece': 'SetAllowance(bytes32,uint128,uint128,uint128,uint64,uint64) · Zodiac Roles v2',
  '0x1330d96b64c7e86736f77e027ca34223dd3d1d08049281281c9d597d8098ed59': 'SetUnwrapAdapter(address,bytes4,address) · Zodiac Roles v2',
  '0x7ed5b9f493c808f9ee08015fa5f4ca1cee5d98b1948477c9a18322283bb9037e': 'AllowTarget(uint16,address,uint8) · Zodiac Roles v1',
  '0xa2d99ec680ea38c710727c0f6ed5a206ab27a6048956778ae57475eb92beb03b': 'RevokeTarget(uint16,address) · Zodiac Roles v1',
  '0xa5e220ab0d586d67c880832a01db13d174dd947f9e075f57c6b29682ecaa23ed': 'ScopeTarget(uint16,address) · Zodiac Roles v1',
  '0xfd805e12a6d02f83d7029c03fdfcf3f226ebcd409af51b3095237015eae50300': 'DelaySetup(address,address,address,address) · Zodiac Delay',
  '0x3239d60f6914d8c19e95a27197b95d16742b9dc4470c79a1001412607f1ea4ae': 'TxCooldownSet(uint256) · Zodiac Delay',
  '0x3dc4b742ac9e7885cc04b3b050add4727dd89dec6825e39fb55265a5a3be39f6': 'TxExpirationSet(uint256) · Zodiac Delay',
  '0xb80aa44b2e3f25cf4fbdf2a6c561d9a3d961528ccfc2097da3741fdf941d6d13': 'TxNonceSet(uint256) · Zodiac Delay',
  '0x96ef193c48bfbd147dff52696b513ef3228ec95ac1a80e923151beff8b74f4ae': 'SetTargetAllowed(address,bool) · Zodiac Scope Guard',
  '0x521944f404cacdb4baedc40a2c8245aba6556163c454ce8ccdaa0ca92e740f0b': 'SetTargetScoped(address,bool) · Zodiac Scope Guard',
  '0x57958405dfb218dcea435b51315c6d934e507fb448eddd732b0d0e569f96226b': 'SetFallbackAllowedOnTarget(address,bool) · Zodiac Scope Guard',
  '0xab3efb6b6d607acb2cf5bc75baf40200eec83e18533076b2578046d851377fc0': 'SetValueAllowedOnTarget(address,bool) · Zodiac Scope Guard',
  '0xcfba48f3f00894386e3cd37de3d70b1766e7f0337c30a4a27a6a6a6e07405f52': 'SetDelegateCallAllowedOnTarget(address,bool) · Zodiac Scope Guard',
  '0x4ec957ba780cb2eec7b84b67e0382c66c0f53596dbf3c765810ccf575cf2590b': 'SetFunctionAllowedOnTarget(address,bytes4,bool) · Zodiac Scope Guard',
  '0xb7d049327659ac88e5dc97d11f318e5ed039ff505825266ba4e7dc685cecfe63': 'ScopeGuardSetup(address,address) · Zodiac Scope Guard',
  '0x52ae88b092de36f87fb43fe794eb1381023b9c1bce563a871154022c63dce342': 'AvatarSet(address,address) · Zodiac module',
  '0x90cc2f570a6eb594b1580ea3e41247d2d73a55281889e86bd4ec2fc29c7e62d6': 'TargetSet(address,address) · Zodiac module',
  // EIP-2535 diamonds: DiamondCut((address,uint8,bytes4[])[],address,bytes), the facets changed (1.5.4; keccak-256 topic)
  '0x8faa70878671ccd212d20771b795c50af8fd3ff6cf27f4bde57e5d4de0aeb673': 'DiamondCut(FacetCut[],address,bytes) · EIP-2535 diamond',
};
/** The label of an authority event topic (T_AUTHORITY_EVENTS), or null. */
export const authorityEventLabel = (topic) => T_AUTHORITY_EVENTS[lc(topic)] ?? null;

/* ---------------- units ---------------- */
export function parseUnits(amount, decimals) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`amount "${amount}" must be a positive decimal number, e.g. "0.5"`);
  const [i, f = ''] = s.split('.');
  if (f.length > decimals) throw new Error(`amount has more than ${decimals} decimals`);
  return BigInt(i + f.padEnd(decimals, '0'));
}
export function formatUnits(v, decimals = 18, maxFrac = 6) {
  const neg = v < 0n; if (neg) v = -v;
  const s = v.toString().padStart(decimals + 1, '0');
  const i = s.slice(0, s.length - decimals), f = s.slice(s.length - decimals).slice(0, maxFrac).replace(/0+$/, '');
  return (neg ? '-' : '') + (f ? `${i}.${f}` : i);
}
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const lc = (a) => String(a).toLowerCase();
// the reduce-only stop's keys (policy.js PRE_STOP / PRE_VERDICT, by the global symbol registry: no import cycle)
const PRE_STOP_KEY = Symbol.for('leeway.reduceOnly.preStop');
const PRE_VERDICT_KEY = Symbol.for('leeway.reduceOnly.preVerdict');
const topicAddr = (t) => '0x' + t.slice(26).toLowerCase();

/* ---------------- tokens ---------------- */
// A token's name() and symbol() are whatever its contract returns: text from an outside party that reaches tool results,
// approval messages and the ledger (action.assets). At most TOKEN_TEXT_MAX characters are kept (only the bytes that can
// hold them are decoded), and control and invisible formatting characters (bidi overrides, zero-width) are removed.
export const TOKEN_TEXT_MAX = 64;
const TOKEN_TEXT_BYTES = TOKEN_TEXT_MAX * 4; // UTF-8: at most 4 bytes per character
function decodeString(hex) {
  if (typeof hex !== 'string' || !hex || hex === '0x') return null;
  const h = hex.slice(2);
  try {
    if (h.length >= 192) { // dynamic ABI string
      const len = parseInt(h.slice(64, 128), 16);
      return decodeHexUtf8(h.slice(128, 128 + Math.min(len, TOKEN_TEXT_BYTES) * 2));
    }
    return decodeHexUtf8(h.slice(0, TOKEN_TEXT_BYTES * 2).replace(/(00)+$/, '')); // bytes32 (old tokens like MKR)
  } catch { return null; }
}
/** Token text as Leeway shows and records it: no control or formatting characters, at most TOKEN_TEXT_MAX characters. */
export function cleanTokenText(s) {
  if (typeof s !== 'string') return null;
  const t = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{FFFD}]/gu, '').trim();
  return Array.from(t).slice(0, TOKEN_TEXT_MAX).join('').trim() || null;
}
function decodeHexUtf8(h) {
  const bytes = new Uint8Array(h.match(/../g)?.map((b) => parseInt(b, 16)) ?? []);
  return cleanTokenText(new TextDecoder().decode(bytes));
}

export async function tokenMeta(ctx, chain, address) {
  if (lc(address) === NATIVE) return { address: NATIVE, symbol: ctx.CHAINS[chain].symbol, decimals: 18, native: true, curated: true };
  const curated = Object.entries(TOKENS[chain] || {}).find(([, [a]]) => lc(a) === lc(address));
  if (curated) return { address: curated[1][0], symbol: curated[0], decimals: curated[1][1], curated: true };
  const call = (data) => ctx.rpc(chain, 'eth_call', [{ to: address, data }, 'latest']).catch(() => null);
  const [sym, dec] = await Promise.all([call('0x95d89b41'), call('0x313ce567')]);
  if (!dec || dec === '0x') throw new Error(`${address} on ${chain} is not an ERC-20 token (no decimals())`);
  return { address, symbol: decodeString(sym) || '???', decimals: Number(BigInt(dec)), curated: false };
}

export async function resolveToken(ctx, chain, input) {
  const s = String(input || '').trim();
  if (ADDRESS_RE.test(s)) return tokenMeta(ctx, chain, s);
  const sym = s.toUpperCase();
  const c = ctx.CHAINS[chain];
  if (sym === c.symbol || (chain === 'polygon' && sym === 'MATIC')) return tokenMeta(ctx, chain, NATIVE);
  const hit = TOKENS[chain]?.[sym];
  if (hit) return { address: hit[0], symbol: sym, decimals: hit[1], curated: true };
  const known = [c.symbol, ...Object.keys(TOKENS[chain] || {})].join(', ');
  throw new Error(`unknown token "${s}" on ${chain}. Use a contract address, or one of: ${known}`);
}

// USD prices: DefiLlama first (keyless, generous limits), CoinGecko as fallback, 60 s cache.
const priceCache = new Map();
async function usdPrices(ctx, chain, addresses) {
  const c = ctx.CHAINS[chain];
  const now = Date.now();
  const out = {}, missing = [];
  for (const a of new Set(addresses.map(lc))) {
    const hit = priceCache.get(`${chain}:${a}`);
    if (hit && now - hit.at < 60_000) out[a] = hit.usd; else missing.push(a);
  }
  if (missing.length) {
    const key = (a) => (a === NATIVE ? `coingecko:${c.cg}` : `${LLAMA_CHAIN[chain]}:${a}`);
    // chains DefiLlama does not index (see UNSUPPORTED) only ask it for the native coin
    const llama = LLAMA_CHAIN[chain] ? missing : missing.filter((a) => a === NATIVE);
    if (llama.length) try {
      const d = await ctx.getJSON(`https://coins.llama.fi/prices/current/${llama.map(key).join(',')}`);
      for (const a of llama) { const p = d.coins?.[key(a)]?.price; if (p != null) out[a] = p; }
    } catch { /* fall through to CoinGecko */ }
    const left = missing.filter((a) => out[a] == null);
    const erc = left.filter((a) => a !== NATIVE);
    await Promise.all([
      left.includes(NATIVE) && ctx.getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${c.cg}&vs_currencies=usd`)
        .then((d) => { if (d[c.cg]?.usd != null) out[NATIVE] = d[c.cg].usd; }).catch(() => {}),
      erc.length && ctx.getJSON(`https://api.coingecko.com/api/v3/simple/token_price/${CG_PLATFORM[chain]}?contract_addresses=${erc.join(',')}&vs_currencies=usd`)
        .then((d) => { for (const [k, v] of Object.entries(d)) if (v.usd != null) out[lc(k)] = v.usd; }).catch(() => {}),
    ]);
    for (const a of missing) if (out[a] != null) priceCache.set(`${chain}:${a}`, { usd: out[a], at: now });
  }
  return out;
}

/* ---------------- risk scoring (shared by scan_token and swap_quote) ---------------- */
export function scoreToken(s) {
  const flags = [];
  let score = 0;
  const hit = (cond, pts, msg) => { if (cond) { score += pts; flags.push(msg); } };
  const yes = (v) => v === '1';
  hit(yes(s.is_honeypot), 60, 'honeypot: tokens cannot be sold');
  hit(yes(s.cannot_sell_all), 25, 'cannot sell entire balance');
  hit(yes(s.is_mintable), 15, 'owner can mint new supply');
  hit(yes(s.hidden_owner), 15, 'hidden owner');
  hit(yes(s.owner_change_balance), 25, 'owner can modify balances');
  hit(yes(s.selfdestruct), 15, 'contract can self-destruct');
  hit(yes(s.is_blacklisted), 10, 'has blacklist function');
  hit(yes(s.transfer_pausable), 10, 'transfers can be paused');
  hit(yes(s.is_proxy), 8, 'upgradeable proxy');
  hit(s.is_open_source === '0', 20, 'contract source not verified');
  const buyTax = Number(s.buy_tax || 0) * 100, sellTax = Number(s.sell_tax || 0) * 100;
  hit(sellTax > 10 || buyTax > 10, 15, `high tax (buy ${buyTax.toFixed(1)}% / sell ${sellTax.toFixed(1)}%)`);
  const top10 = (s.holders || []).slice(0, 10).reduce((a, h) => a + Number(h.percent || 0), 0) * 100;
  hit(top10 > 60, 12, `top 10 holders own ${top10.toFixed(1)}%`);
  const lpLocked = (s.lp_holders || []).reduce((a, h) => a + (h.is_locked ? Number(h.percent || 0) : 0), 0) * 100;
  hit((s.lp_holders || []).length && lpLocked < 50, 10, `only ${lpLocked.toFixed(0)}% of LP locked`);
  score = Math.min(100, score);
  const verdict = score >= 60 ? 'DANGEROUS: do not buy' : score >= 30 ? 'CAUTION: elevated risk' : 'No major red flags found';
  return { risk_score: score, verdict, flags, taxes: { buy_pct: round(buyTax), sell_pct: round(sellTax) }, top10_holders_pct: round(top10), lp_locked_pct: round(lpLocked, 1) };
}

// Reputation of the counterparties. Fails closed: an address whose reputation could not be read (service
// down or rate-limited, malformed answer, beyond the lookup cap) is listed in `unavailable`, never
// treated as clean.
// GoPlus marks some curated token contracts (Optimism USDC, the WETH predeploy) honeypot_related_address, a flag about
// who interacted with them rather than about the contract: it is not applied to a curated token called as `to`.
// Every other flag still applies to it, and an unavailable lookup still fails closed.
const REPUTATION_LOOKUPS = 8;
const CURATED_EXEMPT = new Set(['honeypot_related_address']);
const curatedToken = (chain, a) => Object.values(TOKENS[chain] || {}).some(([t]) => lc(t) === lc(a));
// transfer(address to, uint256) and transferFrom(address from, address to, uint256), exactly: clean address words, no
// trailing bytes. Anything else is not decoded.
const PAYEE_TRANSFER = /^0xa9059cbb0{24}([0-9a-f]{40})[0-9a-f]{64}$/;
const PAYEE_TRANSFER_FROM = /^0x23b872dd0{24}[0-9a-f]{40}0{24}([0-9a-f]{40})[0-9a-f]{64}$/;
/**
 * The recipient of a plain ERC-20 transfer or transferFrom calldata, or null. simulateTx uses it as the counterparty
 * when the token is curated (TOKENS) or known to the host (ctx.knownTokens): the token contract is not who gets paid.
 */
export function tokenPayee(data) {
  const d = lc(data || '0x');
  const m = PAYEE_TRANSFER.exec(d) ?? PAYEE_TRANSFER_FROM.exec(d);
  return m ? '0x' + m[1] : null;
}
async function reputationOf(ctx, addrs, { curatedTo = null } = {}) {
  const flagged = {}, unavailable = [];
  const all = [...new Set(addrs.map(lc))];
  unavailable.push(...all.slice(REPUTATION_LOOKUPS));
  await Promise.all(all.slice(0, REPUTATION_LOOKUPS).map(async (a) => {
    try {
      const r = await ctx.addressSecurity(a);
      if (!r || typeof r !== 'object' || r.unavailable) { unavailable.push(a); return; }
      const bad = Object.entries(r).filter(([k, v]) => v === '1' && k !== 'contract_address' && !(a === lc(curatedTo) && CURATED_EXEMPT.has(k))).map(([k]) => k.replace(/_/g, ' '));
      if (bad.length) flagged[a] = bad;
    } catch { unavailable.push(a); }
  }));
  return { flagged, unavailable };
}

/* ---------------- limited on-chain scan (scan_token without GoPlus data) ---------------- */
const SLOT_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';   // EIP-1967 implementation
const SLOT_BEACON = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50'; // EIP-1967 beacon
const SLOT_ADMIN = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';  // EIP-1967 admin
const wordAddr = (w) => (w && /^0x[0-9a-fA-F]{64}$/.test(w) && BigInt(w) !== 0n && BigInt(w) < 2n ** 160n ? '0x' + w.slice(-40).toLowerCase() : null);

/**
 * What can be read from the chain alone: bytecode, ERC-20 metadata, totalSupply, owner() and
 * EIP-1967 proxy slots. No honeypot, tax, mint, blacklist or holder analysis, so it never
 * produces a risk score: the result is labelled limited and must be treated as high risk.
 */
export async function onchainTokenScan(ctx, chain, address, reason = 'no third-party security data for this token') {
  const call = (data, to = address) => ctx.rpc(chain, 'eth_call', [{ to, data }, 'latest']).catch(() => null);
  const slot = (s) => ctx.rpc(chain, 'eth_getStorageAt', [address, s, 'latest']).catch(() => null);
  const [code, name, sym, dec, supply, ownerW, implW, beaconW, adminW] = await Promise.all([
    ctx.rpc(chain, 'eth_getCode', [address, 'latest']),
    call('0x06fdde03'), call('0x95d89b41'), call('0x313ce567'), call('0x18160ddd'), call('0x8da5cb5b'),
    slot(SLOT_IMPL), slot(SLOT_BEACON), slot(SLOT_ADMIN),
  ]);
  const hasCode = Boolean(code && code !== '0x');
  const delegated = hasCode && code.startsWith('0xef0100'); // EIP-7702 wallet, not a token
  const decimals = dec && /^0x[0-9a-fA-F]{1,64}$/.test(dec) && BigInt(dec) <= 255n ? Number(BigInt(dec)) : null;
  const beacon = wordAddr(beaconW);
  const beaconImpl = beacon ? wordAddr(await call('0x5c60da1b', beacon)) : null; // implementation()
  const owner = ownerW && ownerW.length === 66 ? (BigInt(ownerW) === 0n ? 'renounced (zero address)' : wordAddr(ownerW)) : null;
  const proxy = { implementation: wordAddr(implW) ?? beaconImpl, beacon, admin: wordAddr(adminW) };
  const isProxy = Boolean(proxy.implementation || beacon);

  const flags = [];
  if (!hasCode) flags.push('no contract code at this address');
  else if (delegated) flags.push('EIP-7702 delegated wallet, not a token contract');
  else if (decimals == null) flags.push('not an ERC-20 token (no decimals())');
  if (isProxy) flags.push(`upgradeable proxy (EIP-1967 ${beacon ? 'beacon' : 'implementation'} slot set): the code can be changed`);
  if (owner && owner.startsWith('0x')) flags.push(`has an owner (${owner}): privileged functions may exist`);
  const erc20 = hasCode && !delegated && decimals != null;
  return {
    token: { name: decodeString(name), symbol: decodeString(sym), decimals, total_supply: erc20 && supply && supply !== '0x' ? formatUnits(BigInt(supply), decimals, 4) : null, address, chain },
    limited: true,
    risk_score: null,
    verdict: !hasCode ? 'NOT_A_CONTRACT' : !erc20 ? 'NOT_AN_ERC20' : 'LIMITED: on-chain facts only. Treat as high risk.',
    flags,
    onchain: { contract: hasCode && !delegated, code_bytes: hasCode ? (code.length - 2) / 2 : 0, erc20, owner, proxy: isProxy ? proxy : null },
    not_checked: ['honeypot / sell simulation', 'buy and sell tax', 'mint authority', 'blacklist and pause functions', 'holder concentration', 'LP lock', 'source verification'],
    reason,
    source: 'on-chain RPC (eth_getCode, ERC-20 calls, owner(), EIP-1967 slots)',
  };
}

/* ---------------- simulate_tx ---------------- */
// Value outflows are measured by BALANCE DIFFS (0.7.5). The sender and every account-like address the transaction
// reaches are read in eth_simulateV1 before and after the transaction (three consecutive simulated blocks on one state): the native balance through a
// reader that a state override gives code, and balanceOf for every curated or known token. Measured: the sender, every
// account of the decoded wrapper chain (execution calls, a contract's own multicall of execution calls, module calls:
// the Safe an AllowanceModule transfer names, the avatar() and target() a Zodiac Roles modifier reads), and from the
// host (ctx.accountTargets) every #account entry and every detected account target. Any decrease counts, per account
// and per asset: one account is never netted against another, nor one asset against another. The traced logs stay a
// second signal: they name the recipients (denylist, reputation) and cover assets that are not read (other ERC-20s,
// ERC-721, ERC-1155, ERC-6909, WETH Withdrawal). A balance drop that no log explains, reads that fail or are not
// supported, and value sent without a traced native transfer all need a human. A plain native transfer is the one
// exception: nothing but its declared value can leave, and its recipient is `to`.
const BALANCE_READER = '0x1ee700000000000000000000000000000000ba1a';
const READ_CALLER = '0x1ee700000000000000000000000000000000ca11';
// runtime code of the reader: return BALANCE(calldataload(0)) (PUSH1 0 CALLDATALOAD BALANCE PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN)
export const BALANCE_READER_CODE = '0x6000353160005260206000f3';
// 80k per read: a node that counts each call's gas LIMIT against the block gas limit (BSC's default RPC) still fits
// MAX_MEASURED accounts, now that the reads have blocks of their own
const READ_GAS = '0x13880';
const MAX_MEASURED = 24;
// touched-only hosts (Robinhood Chain): at most this many calls per eth_simulateV1 request (its public RPC answers 429 above ~30)
const REQUEST_CALLS = 20;
// topics checked with keccak-256 of the event signatures
const T_WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65'; // WETH9 Withdrawal(address indexed src, uint256)
const T_DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c'; // WETH9 Deposit(address indexed dst, uint256)
const T_1155_SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'; // TransferSingle(operator, from, to, id, value)
const T_1155_BATCH = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'; // TransferBatch(operator, from, to, ids, values)
const T_6909_TRANSFER = '0x1b3d7edb2e9c0b0e7c525b20aaaef0f5940d2ed71663c7d39266ecafac728859'; // ERC-6909 Transfer(caller, sender, receiver, id, amount)
// the wrapped native coin of each chain: its Withdrawal burns the token without a Transfer event
const WRAPPED_NATIVE = new Set(Object.values(TOKENS).flatMap((t) => ['WETH', 'WBNB', 'WPOL', 'WAVAX'].filter((s) => t[s]).map((s) => lc(t[s][0]))));
const word64 = (a) => lc(a).replace(/^0x/, '').padStart(64, '0');
const firstWord = (d) => { const w = String(d || '0x').slice(2, 66); return /^[0-9a-fA-F]+$/.test(w) ? BigInt('0x' + w) : 0n; };
const maxOf = (...xs) => xs.reduce((m, x) => (x > m ? x : m), 0n);
// F-1 (EIP-7708): within one call's logs, a Transfer from the system address is the native transfer. A node that
// also traces it at 0xeeee (traceTransfers) reports the same transfer twice: then the 0xeeee logs are kept and the
// system-address ones dropped, so nothing is counted twice. Other events of the system address are left as they are.
const T_TRANSFER_7708 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const is7708Transfer = (l) => lc(l?.address) === SYSTEM_7708 && l.topics?.[0] === T_TRANSFER_7708 && l.topics.length === 3;
export function normalizeNativeLogs(result) {
  if (!result || !Array.isArray(result.logs) || !result.logs.some(is7708Transfer)) return result;
  const traced = result.logs.some((l) => lc(l?.address) === NATIVE);
  return { ...result, logs: result.logs.flatMap((l) => (!is7708Transfer(l) ? [l] : traced ? [] : [{ ...l, address: NATIVE }])) };
}

/**
 * Dry-runs a transaction against live chain state (eth_simulateV1 with transfer tracing and balance reads) and
 * reports what would actually happen to the sender and the accounts it reaches: assets out/in, approvals granted,
 * revert reason, gas, counterparty reputation and the policy decision. Never signs or broadcasts.
 * `funding` ({ from, token, usd }, on-chain limits only): a pre-call pulls `token` from `from` into the
 * sender to pay with; that inflow is funding, not income, so it does not offset the outgoing value, and
 * `token` is valued at `usd` when no price source has it (USDC on testnets).
 */
export async function simulateTx(ctx, { chain, from, to, data = '0x', valueWei = 0n, fundSender = false, merchant = '', grantScope, preCalls = [], expectedApprovals = [], swapRoute = false, routeOut = null, funding = null, action = null, fee = null }) {
  const c = ctx.CHAINS[chain];
  if (!c) throw new Error(`unsupported chain "${chain}"`);
  from = lc(from); to = lc(to);
  data = data && data !== '' ? data : '0x';
  if (!hexBytes(data, true)) throw new Error('data must be 0x-prefixed hex');
  const call = { from, to, data, value: '0x' + valueWei.toString(16) };
  // optional earlier steps (e.g. an exact approve) run first in the same simulated block, so the
  // main call sees their state changes
  const pre = preCalls.map((p) => ({ from, to: lc(p.to), data: p.data || '0x', value: '0x' + BigInt(p.valueWei ?? 0n).toString(16) }));
  const all = [...pre, call];
  const plainTransfer = !pre.length && data === '0x';
  const declaredWei = all.reduce((s, x) => s + BigInt(x.value), 0n);
  const fundOverride = fundSender ? { [from]: { balance: '0x' + (valueWei + 10n ** 20n).toString(16) } } : undefined;
  // Host option (the MCP server's LEEWAY_CHAIN_COUNTERPARTIES, counterparties.js): the sender's recent on-chain
  // counterparties, read while the simulation runs; recipients that imitate one are held below. A failed read holds nothing.
  const counterparties = typeof ctx.counterpartyCheck === 'function' ? Promise.resolve().then(() => ctx.counterpartyCheck(chain, from, ctx.rpc)).catch(() => null) : null;

  // Which accounts to measure: the sender, every account of the wrapper chain, module avatars, the host's account targets
  const walks = all.map((x) => accountWalk(x.to, x.data, { assumeAccount: false, collect: true }));
  const measured = new Set([from]);
  for (const w of walks) for (const a of w.accounts) measured.add(a);
  const unmeasured = []; // why the balances could not be measured (fail closed)
  if (typeof ctx.accountTargets === 'function') {
    try {
      for (const a of await ctx.accountTargets(chain, all.map((x) => ({ to: x.to, data: x.data })), { from, rpc: ctx.rpc })) measured.add(lc(a));
    } catch (e) { unmeasured.push(`the account-like targets could not be listed (${e?.message ?? e})`); }
  }
  await Promise.all([...new Set(walks.flatMap((w) => [...w.modules]))].map(async (m) => {
    for (const [sel, name] of [['0x5aef7de6', 'avatar()'], ['0xd4b83992', 'target()']]) {
      const r = await Promise.resolve().then(() => ctx.rpc(chain, 'eth_call', [{ to: m, data: sel }, 'latest'])).catch(() => null);
      const a = typeof r === 'string' && /^0x0{24}[0-9a-fA-F]{40}$/.test(r) && /[1-9a-fA-F]/.test(r.slice(2)) ? '0x' + r.slice(26).toLowerCase() : null;
      if (a) measured.add(a); else unmeasured.push(`the ${name} of module ${m} could not be read`);
    }
  }));
  if (measured.size > MAX_MEASURED) unmeasured.push(`${measured.size} accounts to measure, more than ${MAX_MEASURED}`);
  if (measured.has(BALANCE_READER) || measured.has(READ_CALLER)) unmeasured.push('an account of the transaction is the balance reader');
  let hostTokens = typeof ctx.knownTokens === 'function' ? ctx.knownTokens(chain) || [] : [];
  // Tokens the host reads only when the transaction can touch them (ctx.touchedOnlyTokens: Robinhood Chain stock tokens).
  // Unless every call is understood (touchedTokens), all of them are read; the ones skipped are read in a second pass
  // when the traced logs show one moving for a measured account. Their requests are chunked (see simulateChunks).
  const touchedOnly = typeof ctx.touchedOnlyTokens === 'function' ? (ctx.touchedOnlyTokens(chain) || []).map(lc) : [];
  let skipped = [];
  if (touchedOnly.length) {
    const named = touchedTokens(chain, all, touchedOnly, [...Object.values(TOKENS[chain] || {}).map(([a]) => a), ...hostTokens]);
    if (named) {
      skipped = touchedOnly.filter((t) => !named.includes(t) && !expectedApprovals.some((x) => lc(x.token) === t));
      hostTokens = hostTokens.filter((t) => !skipped.includes(lc(t)));
    }
  }
  const readTokens = [...new Set([...Object.values(TOKENS[chain] || {}).map(([a]) => a), ...hostTokens, ...expectedApprovals.map((x) => x.token)].map(lc))].filter((t) => ADDRESS_RE.test(t) && t !== NATIVE);
  const readOf = (a, t) => (t === NATIVE
    ? { account: a, asset: NATIVE, call: { from: READ_CALLER, to: BALANCE_READER, data: '0x' + word64(a), gas: READ_GAS } }
    : { account: a, asset: t, call: { from: READ_CALLER, to: t, data: '0x70a08231' + word64(a), gas: READ_GAS } });
  const reads = unmeasured.length ? [] : [...measured].flatMap((a) => [readOf(a, NATIVE), ...readTokens.map((t) => readOf(a, t))]);
  let R = reads.length;
  const n = all.length;

  // F-2: the balance reads run in blocks of their own, before and after the transaction: three consecutive simulated
  // blocks on one state. The overrides (reader code, funded sender) are set in the first block only and must carry
  // over: a node that drops them answers the after-reads without the reader's code, and those reads fail closed.
  const answer = (r, R) => {
    const norm = (calls) => calls.map(normalizeNativeLogs);
    if (!Array.isArray(r) || !r.length || r.some((b) => !Array.isArray(b?.calls))) throw new Error('eth_simulateV1 answered no blocks');
    if (R && r.length === 3) {
      const [b0, b1, b2] = r;
      if (b0.calls.length !== R || b1.calls.length !== n || b2.calls.length !== R) throw new Error(`eth_simulateV1 answered ${r.map((b) => b.calls.length).join('/')} results for ${R}/${n}/${R} calls`);
      const num = (b) => { try { return BigInt(b.number); } catch { return null; } };
      const [x0, x1, x2] = [num(b0), num(b1), num(b2)];
      if (x0 == null || x1 !== x0 + 1n || x2 !== x1 + 1n) throw new Error(`eth_simulateV1 answered non-consecutive blocks (${r.map((b) => b.number).join(', ')})`);
      return { ok: true, block: b1, all: norm(b1.calls), before: b0.calls, after: b2.calls };
    }
    if (r.length === 1 && r[0].calls.length === n) return { ok: true, block: r[0], all: norm(r[0].calls), before: null, after: null }; // the reads were not run
    throw new Error(`eth_simulateV1 answered ${r.length} blocks (${r.map((b) => b.calls.length).join('/')} results) for ${R ? 3 : 1} blocks`);
  };
  const send = (blockStateCalls) => ctx.rpc(chain, 'eth_simulateV1', [{ blockStateCalls, traceTransfers: true, validation: false }, 'latest']);
  // touched-only hosts: one retry after a 429, after ctx.retryDelayMs (default 4 s: Robinhood's public RPC also limits the request rate)
  const sendOnce = !touchedOnly.length ? send : (b) => send(b).catch(async (e) => {
    if (!(e?.code === 429 || e?.status === 429 || /\b429\b|too many requests/i.test(String(e?.message ?? e)))) throw e;
    await new Promise((s) => setTimeout(s, ctx.retryDelayMs ?? 4000));
    return send(b);
  });
  const simulateReads = async (readCalls) => {
    const simOverrides = { ...(readCalls.length && { [BALANCE_READER]: { code: BALANCE_READER_CODE } }), ...fundOverride };
    const ovr = Object.keys(simOverrides).length ? { stateOverrides: simOverrides } : {};
    return answer(await sendOnce(readCalls.length ? [{ ...ovr, calls: readCalls }, { calls: all }, { calls: readCalls }] : [{ ...ovr, calls: all }]), readCalls.length);
  };
  // touched-only hosts: the reads go in sequential requests of at most REQUEST_CALLS calls (the transaction runs in
  // each); the first request's transaction is the one analysed, and a transaction that runs differently in a later
  // request leaves the balances unmeasured. Other hosts: one request, as before.
  const simulateChunks = async (readCalls) => {
    if (!touchedOnly.length || !readCalls.length) return simulateReads(readCalls);
    const size = Math.max(1, Math.floor((REQUEST_CALLS - n) / 2));
    let first = null, diverged = false;
    const before = [], after = [];
    for (let i = 0; i < readCalls.length; i += size) {
      const part = await simulateReads(readCalls.slice(i, i + size));
      first ??= part;
      if (part.all.some((x, j) => x.status !== first.all[j]?.status)) diverged = true;
      if (!part.before) return { ...first, before: null, after: null };
      before.push(...part.before); after.push(...part.after);
    }
    return { ...first, before, after, diverged };
  };
  const [sim, code, gasPriceHex] = await Promise.all([
    simulateChunks(reads.map((r) => r.call)).catch((e) => ({ ok: false, err: e })),
    ctx.rpc(chain, 'eth_getCode', [to, 'latest']).catch(() => null),
    ctx.rpc(chain, 'eth_gasPrice').catch(() => '0x0'),
  ]);
  // second pass: skipped touched-only tokens the traced logs show moving (Transfer / Approval) for a measured account
  if (sim.ok && sim.before && skipped.length) {
    const topicOf = (x) => (typeof x === 'string' && x.length === 66 ? topicAddr(x) : null);
    const moved = skipped.filter((t) => sim.all.some((r) => (r.logs || []).some((l) => lc(l.address) === t && (l.topics?.[0] === T_TRANSFER || l.topics?.[0] === T_APPROVAL) && (l.topics || []).slice(1, 3).some((x) => measured.has(topicOf(x))))));
    if (moved.length) {
      const extra = [...measured].flatMap((a) => moved.map((t) => readOf(a, t)));
      let p = null;
      try { p = await simulateChunks(extra.map((r) => r.call)); } catch (e) {
        if (rpcFailure(e) === 'unavailable') return simulationUnavailable({ chain, from, to, data, pre, error: e });
        unmeasured.push(`the balances of ${moved.length} more token(s) could not be read (${String(e?.message ?? e).replace(/^RPC error:\s*/, '')})`);
      }
      if (p && !p.before) sim.before = null;
      else if (p) { reads.push(...extra); sim.before.push(...p.before); sim.after.push(...p.after); sim.diverged ||= p.diverged; R = reads.length; }
    }
  }
  if (sim.diverged) unmeasured.push('the transaction ran differently between the balance-read requests');

  // The sender cannot pay value + gas: eth_simulateV1 then refuses the whole simulation (-38014 "insufficient funds for
  // gas * price + value"). That is an answer about the sender, not a node without eth_simulateV1: report it as such, and
  // trace the call again with the sender's balance overridden (tracing only) so the asset changes are still shown.
  const errMsg = sim.ok ? '' : String(sim.err?.message ?? sim.err ?? '').replace(/^RPC error:\s*/, '');
  if (!sim.ok && !fundSender && (sim.err?.code === -38014 || /insufficient funds/i.test(errMsg))) {
    const traced = await simulateTx(ctx, { chain, from, to, data, valueWei, fundSender: true, merchant, grantScope, preCalls, expectedApprovals, swapRoute, routeOut });
    const why = `sender has insufficient funds (${errMsg})`;
    return {
      ...traced, verdict: 'WILL_REVERT', status: 'reverted', revert_reason: why,
      warnings: [{ severity: 'high', message: `transaction would fail: ${why}; fund ${from} first (the asset changes shown were traced with a hypothetical balance)` }, ...(traced.warnings || []).filter((w) => !/^transaction would revert/.test(w.message))],
      simulated_with: 'eth_simulateV1 on live state: the sender cannot pay; asset changes traced with the sender balance overridden (tracing only)',
      note: 'Simulation only. Nothing was signed or broadcast.',
    };
  }
  // why eth_simulateV1 gave no result: a node without the method, or an error answer for this transaction
  const noSimV1 = sim.ok ? null : rpcFailure(sim.err) === 'unsupported' ? 'the node does not support eth_simulateV1' : `eth_simulateV1 answered an error (${errMsg || 'no message'})`;

  let status, revert = null, gasUsed = 0n, logs = [], method = 'eth_simulateV1', block = null, steps = null;
  if (sim.ok) {
    const failed = sim.all.find((r) => r.status !== '0x1');
    status = failed ? 'reverted' : 'success';
    revert = failed?.error ? cleanRevert(failed.error.message) : failed ? 'reverted without a reason' : null;
    gasUsed = sim.all.reduce((a, r) => a + BigInt(r.gasUsed || 0), 0n);
    logs = sim.all.flatMap((r) => r.logs || []);
    block = sim.block?.number ? Number(BigInt(sim.block.number)) : null;
    if (pre.length) {
      steps = all.map((c, i) => {
        const r = sim.all[i] || {};
        return { step: i + 1, to: c.to, method: c.data === '0x' ? 'native transfer' : SELECTORS[c.data.slice(0, 10)] ?? `unknown (${c.data.slice(0, 10)})`, status: r.status === '0x1' ? 'success' : 'reverted', gas_used: Number(BigInt(r.gasUsed || 0)), ...(r.error && { revert_reason: cleanRevert(r.error.message) }) };
      });
    }
  } else if (rpcFailure(sim.err) === 'unavailable') { // no answer, rate limit, node trouble: nothing was checked
    return simulationUnavailable({ chain, from, to, data, pre, error: sim.err });
  } else { // older nodes: plain eth_call + estimateGas, no asset tracing (earlier steps cannot be sequenced)
    method = 'eth_call';
    if (pre.length) { status = 'reverted'; revert = 'multi-step simulation needs eth_simulateV1'; }
  }
  if (!sim.ok && !pre.length) {
    const args = fundOverride ? [call, 'latest', fundOverride] : [call, 'latest'];
    try {
      await ctx.rpc(chain, 'eth_call', args);
      status = 'success';
      gasUsed = BigInt(await ctx.rpc(chain, 'eth_estimateGas', args).catch(() => '0x0'));
    } catch (e) {
      // only a node that ran the call and answered with an execution error makes this a revert
      if (rpcFailure(e) !== 'reverted') return simulationUnavailable({ chain, from, to, data, pre, error: e });
      status = 'reverted'; revert = cleanRevert(e.message);
      if (/OutOfFunds|insufficient funds/i.test(revert)) revert = `sender has insufficient funds (${revert})`;
    }
  }

  // Balance diffs: after minus before, per measured account and asset. A read that failed or returned no word fails closed.
  const word256 = (x) => (x && x.status === '0x1' && /^0x[0-9a-fA-F]{64}$/.test(String(x.returnData ?? '')) ? BigInt(x.returnData) : null);
  const balDelta = new Map(); // `${account} ${asset}` -> bigint
  if (method !== 'eth_simulateV1') unmeasured.push(noSimV1 ?? 'the node does not support eth_simulateV1');
  else if (R && !sim.before?.length) unmeasured.push('the node did not run the balance reads');
  else if (R) {
    const bad = reads.filter((r, i) => {
      const b = word256(sim.before[i]), a = word256(sim.after[i]);
      if (b == null || a == null) return true;
      if (a !== b) balDelta.set(`${r.account} ${r.asset}`, a - b);
      return false;
    });
    if (bad.length) unmeasured.push(`${bad.length} of ${R} balance reads failed or are not supported by the node (first: ${bad[0].asset === NATIVE ? 'native balance' : `balanceOf on ${bad[0].asset}`} of ${bad[0].account})`);
  }

  // The logs: recipients and parties, assets that are not read, grants and authority changes, for every measured account
  const viaAccount = walks.map((w) => w.accounts.size > 0);
  const logOut = new Map(), logIn = new Map(); // `${account} ${asset}` -> gross amount (never netted)
  const bump = (m, k, v) => m.set(k, (m.get(k) ?? 0n) + v);
  const approvals = [], nfts = [], recipients = new Set(), accountChanges = [], logAuthority = [];
  // a swap on Leeway's own route (swapQuote `routeOut.sold`): the recipients of anything leaving the measured accounts
  // other than the sold token leaving the sender (LEEWAY_ALLOWLIST_PARTIES `bind` below)
  const soldToken = swapRoute && routeOut?.sold ? lc(routeOut.sold) : null;
  const notSoldTo = new Set();
  const rcv = (x, sold = false) => { recipients.add(x); if (!sold) notSoldTo.add(x); };
  const dataNonZero = (d) => /[1-9a-f]/i.test(String(d || '0x').slice(2));
  // 0.8 on-chain limits: the pull the planner prepended (exactly one of funding.calls, and the owner-signed flow by
  // spendPermissionPull) is not the agent's grant, nor a raw contract call; its SpendPermissionApproved event neither
  const fundingAccount = funding?.from ? lc(funding.from) : null;
  const isFundingCall = (x) => Boolean(fundingAccount && (funding.calls || []).some((c) => lc(c.to) === x.to && lc(c.data) === lc(x.data)) && spendPermissionPull(x.to, x.data, from, fundingAccount));
  const registers = pre.some((x) => isFundingCall(x) && lc(x.data).startsWith(SP_APPROVE_WITH_SIGNATURE));
  // the planner's pull into the sender is funding, not income: it never offsets what leaves the sender or an account
  const isFundingIn = (a, b, token) => Boolean(funding && b === from && a === lc(funding.from) && token === lc(funding.token));
  const ownerOf = (t) => (measured.has(topicAddr(t)) ? topicAddr(t) : null);
  const byOther = (o) => (o && o !== from ? { owner: o } : {});
  // recipient screening (sanctions.js): every from and to of every traced transfer (ERC-20, ERC-721, ERC-1155, ERC-6909,
  // native), whoever moved it: value an intermediary forwards in the same transaction reaches the policy's `screen` too.
  // `revoked`: allowances the logs take to zero (ERC-20 Approval(0), Permit2 Approval/Permit with amount 0, Permit2
  // Lockdown), so the executor can confirm a revoke-shaped call to a listed spender (allowances_revoked). Each entry names
  // the measured account whose allowance it was (owner) and, for Permit2, the contract that emitted the event (permit2)
  const parties = new Set(), revoked = [];
  const party = (t) => { if (typeof t === 'string' && t.length === 66) parties.add(topicAddr(t)); };
  // look-alike check (policy.js): the receiving side of every traced transfer, whoever moved it (value a forwarder,
  // router, disperse or bridge contract passes on in the same transaction included)
  const tracedTo = new Set();
  const to_ = (t) => { if (typeof t === 'string' && t.length === 66) tracedTo.add(topicAddr(t)); };
  // N3 (1.12): the amounts of the token transfers into or out of a measured account, as the address part of a word
  // (below 2^160): a word of undecoded calldata equal to one is that amount (a swap's minimum out, a sweep), never read
  // as an address (namedArgs `loose`)
  const tracedAmounts = new Set();
  const amountWord = (v) => { if (v > 0n && v < 1n << 160n) tracedAmounts.add('0x' + v.toString(16).padStart(40, '0')); };
  for (const l of logs) {
    const t0 = l.topics?.[0];
    const token = lc(l.address);
    if (t0 === T_TRANSFER && (l.topics.length === 3 || l.topics.length === 4)) { party(l.topics[1]); party(l.topics[2]); to_(l.topics[2]); }
    else if ((t0 === T_1155_SINGLE || t0 === T_1155_BATCH) && l.topics.length === 4) { party(l.topics[2]); party(l.topics[3]); to_(l.topics[3]); }
    else if (t0 === T_6909_TRANSFER && l.topics.length === 4) { party(l.topics[1]); party(l.topics[2]); to_(l.topics[2]); }
    if (t0 === T_APPROVAL && l.topics.length === 3 && ownerOf(l.topics[1]) && BigInt(l.data === '0x' ? 0 : l.data) === 0n) revoked.push({ token, spender: topicAddr(l.topics[2]), owner: ownerOf(l.topics[1]) });
    else if ((t0 === T_PERMIT2_APPROVAL || t0 === T_PERMIT2_PERMIT) && l.topics.length === 4 && ownerOf(l.topics[1]) && BigInt('0x' + (String(l.data).slice(2, 66) || '0')) === 0n) revoked.push({ token: topicAddr(l.topics[2]), spender: topicAddr(l.topics[3]), via: 'permit2', permit2: token, owner: ownerOf(l.topics[1]) });
    else if (t0 === T_PERMIT2_LOCKDOWN && l.topics.length === 2 && ownerOf(l.topics[1]) && /^0x[0-9a-f]{128}$/i.test(String(l.data))) revoked.push({ token: '0x' + lc(l.data).slice(26, 66), spender: '0x' + lc(l.data).slice(90, 130), via: 'permit2', permit2: token, owner: ownerOf(l.topics[1]) });
    if (t0 === T_TRANSFER && l.topics.length === 3) {
      const a = topicAddr(l.topics[1]), b = topicAddr(l.topics[2]), amt = firstWord(l.data);
      if (a !== b && (measured.has(a) || measured.has(b))) amountWord(amt);
      if (a !== b && measured.has(a)) { bump(logOut, `${a} ${token}`, amt); if (b !== from) rcv(b, a === from && token === soldToken); }
      if (a !== b && measured.has(b) && !isFundingIn(a, b, token)) bump(logIn, `${b} ${token}`, amt);
    } else if (t0 === T_TRANSFER && l.topics.length === 4 && ownerOf(l.topics[1])) {
      const b = topicAddr(l.topics[2]);
      nfts.push({ collection: token, token_id: BigInt(l.topics[3]).toString(), to: b, ...byOther(ownerOf(l.topics[1])) });
      if (b !== from) rcv(b);
    } else if (t0 === T_WITHDRAWAL && l.topics.length === 2 && WRAPPED_NATIVE.has(token) && ownerOf(l.topics[1])) {
      bump(logOut, `${topicAddr(l.topics[1])} ${token}`, firstWord(l.data)); // wrapped coin burned (the coin paid back is traced as native in)
    } else if (t0 === T_DEPOSIT && l.topics.length === 2 && WRAPPED_NATIVE.has(token) && ownerOf(l.topics[1])) {
      bump(logIn, `${topicAddr(l.topics[1])} ${token}`, firstWord(l.data));
    } else if ((t0 === T_1155_SINGLE || t0 === T_1155_BATCH) && l.topics.length === 4 && ownerOf(l.topics[2])) {
      const src = topicAddr(l.topics[2]), dst = topicAddr(l.topics[3]);
      if (src !== dst) {
        const body = String(l.data || '0x').slice(2).toLowerCase();
        let items = null;
        if (/^[0-9a-f]*$/.test(body) && body.length % 2 === 0) {
          if (t0 === T_1155_SINGLE) items = body.length >= 128 ? [[BigInt('0x' + body.slice(0, 64)), BigInt('0x' + body.slice(64, 128))]] : null;
          else { const ids = decodeWordArray(body, 0), vals = decodeWordArray(body, 1); items = ids && vals && ids.length === vals.length ? ids.map((x, i) => [BigInt('0x' + x), BigInt('0x' + vals[i])]) : null; }
        }
        for (const [id, amount] of items ?? [[null, null]]) nfts.push({ standard: 'ERC-1155', collection: token, token_id: id == null ? 'undecodable' : id.toString(), amount: amount == null ? 'unknown' : amount.toString(), to: dst, ...byOther(src) });
        if (dst !== from) rcv(dst);
      }
    } else if (t0 === T_6909_TRANSFER && l.topics.length === 4 && ownerOf(l.topics[1])) {
      const src = topicAddr(l.topics[1]), dst = topicAddr(l.topics[2]);
      if (src !== dst) {
        const amt = String(l.data || '0x').slice(66, 130);
        nfts.push({ standard: 'ERC-6909', collection: token, token_id: BigInt(l.topics[3]).toString(), amount: /^[0-9a-fA-F]{64}$/.test(amt) ? BigInt('0x' + amt).toString() : 'unknown', to: dst, ...byOther(src) });
        if (dst !== from) rcv(dst);
      }
    } else if (t0 === T_APPROVAL && l.topics.length === 3 && ownerOf(l.topics[1])) {
      approvals.push({ token, spender: topicAddr(l.topics[2]), raw: BigInt(l.data === '0x' ? 0 : l.data), ...byOther(ownerOf(l.topics[1])) });
    } else if (t0 === T_APPROVAL && l.topics.length === 4 && ownerOf(l.topics[1]) && BigInt(l.topics[2]) !== 0n) {
      // ERC-721 approve(spender, tokenId): that NFT can be taken later
      approvals.push({ token, spender: topicAddr(l.topics[2]), nft: BigInt(l.topics[3]).toString(), ...byOther(ownerOf(l.topics[1])) });
    } else if (t0 === T_APPROVAL_ALL && l.topics.length === 3 && ownerOf(l.topics[1]) && BigInt(l.data) === 1n) {
      approvals.push({ token, spender: topicAddr(l.topics[2]), all: true, ...byOther(ownerOf(l.topics[1])) });
    } else if ((t0 === T_PERMIT2_APPROVAL || t0 === T_PERMIT2_PERMIT) && l.topics.length === 4 && ownerOf(l.topics[1])) {
      // Permit2 allowance (amount = first data word): the spender can pull the token through Permit2 later
      const amt = BigInt('0x' + (String(l.data).slice(2, 66) || '0'));
      if (amt > 0n) approvals.push({ token: topicAddr(l.topics[2]), spender: topicAddr(l.topics[3]), raw: amt, permit2: token, ...byOther(ownerOf(l.topics[1])) });
    } else if (t0 === T_AUTHORIZED_OPERATOR && l.topics.length === 3 && ownerOf(l.topics[2])) {
      approvals.push({ token, spender: topicAddr(l.topics[1]), operator: 'ERC-777 operator: can send the whole balance', ...byOther(ownerOf(l.topics[2])) });
    } else if (t0 === T_BORROW_DELEGATED && l.topics.length === 4 && ownerOf(l.topics[1]) && dataNonZero(l.data)) {
      approvals.push({ token, spender: topicAddr(l.topics[2]), operator: 'credit delegation: can borrow against the collateral', ...byOther(ownerOf(l.topics[1])) });
    } else if (t0 === T_MORPHO_AUTH && l.topics.length === 4 && ownerOf(l.topics[2]) && dataNonZero(l.data)) {
      approvals.push({ token, spender: topicAddr(l.topics[3]), operator: 'authorization: can manage the positions', ...byOther(ownerOf(l.topics[2])) });
    } else if (t0 === T_RELAYER && l.topics.length === 3 && ownerOf(l.topics[2]) && dataNonZero(l.data)) {
      approvals.push({ token, spender: topicAddr(l.topics[1]), operator: 'relayer approval: can move the balances', ...byOther(ownerOf(l.topics[2])) });
    } else if (t0 === T_OPERATOR_SET && l.topics.length === 3 && ownerOf(l.topics[1]) && dataNonZero(l.data)) {
      approvals.push({ token, spender: topicAddr(l.topics[2]), operator: 'ERC-6909 operator: can move every id', ...byOther(ownerOf(l.topics[1])) });
    } else if (t0 === T_6909_APPROVAL && l.topics.length === 4 && ownerOf(l.topics[1]) && dataNonZero(l.data)) {
      approvals.push({ token, spender: topicAddr(l.topics[2]), operator: `ERC-6909 allowance for id ${BigInt(l.topics[3])}`, ...byOther(ownerOf(l.topics[1])) });
    } else if (T_ACCOUNT_CHANGE[t0] && token === from) {
      accountChanges.push(T_ACCOUNT_CHANGE[t0]);
    } else if (t0 === T_SP_APPROVED && token === SPEND_PERMISSION_MANAGER && registers && ((e) => e && e.spender === from && e.account === fundingAccount)(spApprovedEvent(l))) {
      // the owner-signed permission the planner registers for this very pull (see isFundingCall): not a grant by the agent
    } else if (T_AUTHORITY_EVENTS[t0] && registers && token === fundingAccount) {
      // registering an owner signature for a wallet that is not deployed yet deploys it (ERC-6492): the owner wallet emits
      // its own Upgraded / AddOwner events. Its address is fixed by the owners the owner chose, so these events cannot
      // hand anything to the agent; events from any other contract still count
    } else if (T_AUTHORITY_EVENTS[t0] && !logAuthority.some((x) => x.to === token && x.label === T_AUTHORITY_EVENTS[t0])) {
      logAuthority.push({ to: token, label: T_AUTHORITY_EVENTS[t0] });
    }
  }

  // Outflow per account and asset: the largest of the balance decrease, the gross outflow the logs show and (native, the
  // sender) the declared value. Inflow: the larger of the balance increase and the gross inflow the logs show.
  const gasAllowance = gasUsed * BigInt(gasPriceHex || 0) * 2n; // a node that charges gas in the simulation
  const keys = new Set([...logOut.keys(), ...logIn.keys(), ...balDelta.keys(), ...(declaredWei > 0n ? [`${from} ${NATIVE}`] : [])]);
  // gross amount the funding pull moved from the owner wallet into the sender (0.8; never more than the logs show)
  const fundingPulled = fundingAccount ? logs.reduce((sum, l) => (l.topics?.[0] === T_TRANSFER && l.topics.length === 3 && lc(l.address) === lc(funding.token) && topicAddr(l.topics[1]) === fundingAccount && topicAddr(l.topics[2]) === from ? sum + firstWord(l.data) : sum), 0n) : 0n;
  const outs = [], ins = [], unattributed = [];
  for (const k of [...keys].sort()) {
    const [o, t] = k.split(' ');
    const d = balDelta.get(k) ?? 0n, dec = d < 0n ? -d : 0n;
    const declared = o === from && t === NATIVE ? declaredWei : 0n;
    // 0.8 on-chain limits: the planner's pull from the owner wallet into the sender is funding, not an outflow (the
    // payment it funds is counted where it leaves the sender); anything else leaving the owner wallet still counts
    const funded = fundingAccount && o === fundingAccount && funding?.token && t === lc(funding.token) ? fundingPulled : 0n;
    const lo = (logOut.get(k) ?? 0n) - funded;
    const decF = dec > funded ? dec - funded : 0n;
    // a node that charges gas in the simulation lowers the sender's native balance by the fee: a drop within the gas
    // allowance beyond what the logs and the declared value explain is gas, not value sent (a drop above it still counts)
    const traced = maxOf(lo, declared);
    const gasOnly = o === from && t === NATIVE && decF > traced && decF - traced <= gasAllowance;
    const out = maxOf(gasOnly ? traced : decF, lo, declared);
    if (out > 0n) outs.push([o, t, out]);
    const inn = maxOf(d > 0n ? d : 0n, logIn.get(k) ?? 0n);
    if (inn > 0n) ins.push([o, t, inn]);
    // a balance that dropped by more than the traced transfers (and the declared value) explain: no recipient for it
    if (decF > lo + declared + (o === from && t === NATIVE ? gasAllowance : 0n)) unattributed.push([o, t]);
  }
  const granting = (a) => Boolean(a.all || a.nft || a.operator || a.raw > 0n);
  const moved = [...new Set([...outs, ...ins].map(([, t]) => t))];
  const tokens = [...new Set([...moved.filter((t) => t !== NATIVE), ...approvals.filter((a) => !a.all && !a.nft && !a.operator).map((a) => a.token)])];
  const [metas, px, spenderCode, rep] = await Promise.all([
    Promise.all(tokens.map((t) => tokenMeta(ctx, chain, t).catch(() => ({ address: t, symbol: '???', decimals: 18, unread: true })))),
    usdPrices(ctx, chain, [...new Set([...moved, NATIVE])]),
    Promise.all(approvals.map((a) => ctx.rpc(chain, 'eth_getCode', [a.spender, 'latest']).catch(() => null))),
    // a zero approval (a revoke) grants nothing, so its spender's reputation does not block it
    reputationOf(ctx, [to, ...approvals.filter(granting).map((a) => a.spender), ...recipients], { curatedTo: curatedToken(chain, to) ? to : null }),
  ]);
  const flagged = rep.flagged;
  const meta = Object.fromEntries(metas.map((m) => [lc(m.address), m]));
  if (funding?.usd != null && px[lc(funding.token)] == null) px[lc(funding.token)] = funding.usd;
  meta[NATIVE] = { symbol: c.symbol, decimals: 18 };
  const symOf = (t) => (meta[t] ?? { symbol: '???' }).symbol;

  const warnings = [];
  const warn = (severity, message) => warnings.push({ severity, message });
  // USD value of `v` base units of token `t` from every digit (formatUnits with the token's full decimals), unrounded:
  // what the policy and the limits use. `value_usd` and `amount` in asset_changes are rounded for display only.
  // Only decimals read from the token count: a token whose decimals() could not be read (`unread`) has no value, so
  // what it moves is unpriced and a human decides (a price for the token does not make its amount known).
  const decimalsKnown = (t) => t === NATIVE || (meta[t] != null && !meta[t].unread);
  const exactUsd = (t, v) => (decimalsKnown(t) && px[t] != null ? Number(formatUnits(v, meta[t].decimals, meta[t].decimals)) * px[t] : null);
  const change = ([o, t, v], direction) => {
    const m = meta[t] ?? { symbol: '???', decimals: 18, unread: true };
    const known = decimalsKnown(t);
    // unread decimals: the amount is the base units moved, never a guess at the token's decimals
    const amount = known ? formatUnits(v, m.decimals) : v.toString();
    const usd = round(exactUsd(t, v));
    if (!known) warn('medium', `could not read the decimals of ${direction === 'out' ? 'outgoing' : 'incoming'} token ${short(t)}: its amount is shown in base units and it has no USD value`);
    if (direction === 'out' && usd == null) warn('medium', `could not price outgoing ${m.symbol}; policy value may be understated`);
    return { direction, symbol: m.symbol, token: t === NATIVE ? 'native' : t, amount, amount_raw: v.toString(), value_usd: usd, ...(!known && { decimals_unread: true }), ...(o !== from && { account: o }) };
  };
  const changes = [...outs.map((x) => change(x, 'out')), ...ins.map((x) => change(x, 'in'))];
  // `fee`: network fee fields the client set (the firewall's eth_sendTransaction / eth_signTransaction, where the upstream
  // signs whatever fee it is given). Their maximum, gas limit x fee cap, is native that leaves the sender: valued and
  // counted like any outflow. A field the client left out is the node's: twice the simulated gas (at least 21000) and
  // twice the current gas price (plus the client's tip when it set only that). An unpriced fee is unpriced value.
  let maxFee = null;
  if (fee && typeof fee === 'object') {
    const big = (v) => { try { return v == null ? null : BigInt(v); } catch { return null; } };
    const gasLimit = big(fee.gas) ?? (gasUsed * 2n > 21000n ? gasUsed * 2n : 21000n);
    const perGas = big(fee.maxFeePerGas) ?? big(fee.gasPrice) ?? (BigInt(gasPriceHex || 0) * 2n + (big(fee.maxPriorityFeePerGas) ?? 0n));
    const wei = gasLimit * perGas;
    const amount = formatUnits(wei, 18);
    maxFee = { wei: wei.toString(), amount, symbol: c.symbol, gas: gasLimit.toString(), per_gas_wei: perGas.toString(), value_usd: px[NATIVE] != null ? round(Number(amount) * px[NATIVE]) : null, note: 'the most the network fee the client set can cost: valued as an outflow of the sender' };
    if (maxFee.value_usd == null) warn('medium', `could not price the network fee the client set (${amount} ${c.symbol}); policy value may be understated`);
  }
  // unrounded totals (the policy, the limits and the ledger use them); value_out_usd / value_in_usd round them for display
  const outUsd = outs.reduce((a, [, t, v]) => a + (exactUsd(t, v) ?? 0), 0) + (maxFee && px[NATIVE] != null ? exactUsd(NATIVE, BigInt(maxFee.wei)) : 0);
  const inUsd = ins.reduce((a, [, t, v]) => a + (exactUsd(t, v) ?? 0), 0);

  const approvalsOut = approvals.map((a, i) => {
    const isEoa = !spenderCode[i] || spenderCode[i] === '0x';
    if (a.all) {
      warn('high', `setApprovalForAll gives ${short(a.spender)} control of every NFT in collection ${short(a.token)}`);
      return { type: 'all_nfts', collection: a.token, operator: a.spender };
    }
    if (a.nft) {
      warn('medium', `approval of NFT #${a.nft} from ${short(a.token)} to ${short(a.spender)}`);
      return { type: 'nft', collection: a.token, token_id: a.nft, spender: a.spender };
    }
    if (a.operator) {
      warn(isEoa ? 'high' : 'medium', `${a.operator}: ${short(a.spender)}${isEoa ? ' (a wallet, not a contract)' : ''} on ${short(a.token)}`);
      return { type: 'operator', right: a.operator, token: a.token, spender: a.spender, spender_is_contract: !isEoa };
    }
    const m = meta[a.token] ?? { symbol: '???', decimals: 18, unread: true };
    const unlimited = a.raw >= UNLIMITED;
    if (unlimited) warn(isEoa ? 'high' : 'medium', `unlimited ${m.symbol} approval to ${isEoa ? 'a wallet (not a contract)' : 'contract'} ${short(a.spender)}`);
    else if (isEoa && a.raw > 0n) warn('high', `${m.symbol} approval to a wallet (not a contract) ${short(a.spender)}: a classic drainer pattern`);
    return { type: a.permit2 ? 'permit2' : 'erc20', symbol: m.symbol, token: a.token, spender: a.spender, amount: unlimited ? 'unlimited' : m.unread ? a.raw.toString() : formatUnits(a.raw, m.decimals), ...(m.unread && !unlimited && { decimals_unread: true }), spender_is_contract: !isEoa, ...(a.permit2 && { via: a.permit2 }) };
  });
  for (const n of nfts) warn('medium', n.standard ? `${n.amount} of id ${n.token_id} (${n.standard}) from ${short(n.collection)} leaves ${n.owner ? `account ${short(n.owner)}` : 'the wallet'}` : `NFT #${n.token_id} from ${short(n.collection)} leaves the wallet`);
  for (const [a, f] of Object.entries(flagged)) warn('high', `${short(a)} is flagged: ${f.join(', ')}`);
  if (data !== '0x' && (!code || code === '0x')) warn('medium', `calling function data on ${short(to)}, which has no contract code`);
  if (status === 'reverted') warn('high', `transaction would revert${revert ? `: ${revert}` : ''}; it would only burn gas`);
  if (method !== 'eth_simulateV1') warn('medium', `${noSimV1 ?? 'the node does not support eth_simulateV1'}: asset changes were not traced`);
  // the sender's own account: calling it with data is account management (owners, upgrades, batches)
  if (all.some((x) => x.to === from && x.data !== '0x')) warn('medium', 'calls the sender\'s own account: account management (owners, upgrades, batched calls)');
  for (const c of new Set(accountChanges)) warn('high', `this transaction ${c}: whoever controls it controls every asset in the account`);
  if (rep.unavailable.length) warn('medium', `reputation unavailable for ${rep.unavailable.map(short).join(', ')}: treated as unknown, not as clean`);

  const gasUsd = round(Number(gasUsed * BigInt(gasPriceHex || 0)) / 1e18 * (px[NATIVE] ?? 0), 4);
  // fail closed: value that cannot be priced is never waved through as a micro-payment, nor by a spend grant (an NFT,
  // ERC-1155 or ERC-6909 position leaving the wallet or an account of the chain has no price here)
  const unpriced = changes.some((x) => x.direction === 'out' && x.value_usd == null) || nfts.length > 0 || (maxFee != null && maxFee.value_usd == null);
  // a call through an account (execute, batch, Safe transaction, module call) moves the account's own funds: without
  // its logs (no eth_simulateV1, or no logs for that call) the recipients are unknown
  const untracedAccount = viaAccount.some(Boolean) && (method !== 'eth_simulateV1' || all.some((x, i) => viaAccount[i] && !Array.isArray(sim.all?.[i]?.logs)));
  if (untracedAccount) warn('medium', 'the call goes through a smart account or Safe, but its transfers could not be traced: what leaves the account is unknown');
  // balances that could not be measured (a plain native transfer is exempt: its declared value is all that can leave)
  const unmeasuredBlocks = unmeasured.length > 0 && !plainTransfer;
  if (unmeasuredBlocks) warn('medium', `could not measure account balances (${unmeasured.join('; ')}): what leaves the sender and the accounts it reaches is unknown`);
  for (const [o, t] of unattributed) warn('medium', `the ${symOf(t)} balance of ${o === from ? 'the sender' : `account ${short(o)}`} dropped by more than the traced transfers explain: no recipient can be attributed`);
  // E-5: a call that sends value must show it as a traced native transfer (traceTransfers); a node that drops those
  // logs leaves the recipients unknown. A plain native transfer is exempt: its recipient is `to`. EIP-7708 transfer logs
  // of the system address were normalised to 0xeeee above (normalizeNativeLogs), so they count as traced here.
  const nativeTraced = (i) => (sim.all?.[i]?.logs || []).some((l) => lc(l.address) === NATIVE);
  const untracedValue = method === 'eth_simulateV1' && status === 'success' && !plainTransfer && all.some((x, i) => BigInt(x.value) > 0n && !nativeTraced(i));
  if (untracedValue) warn('medium', 'the call sends native value, but the node returned no traced native transfer for it (traceTransfers): the simulation is untraced');
  // H-1: HyperCore actions (CoreWriter on hyperevm) move funds this simulation cannot see: held for a human, never priced
  const coreActions = hyperCoreActions(chain, { calls: all, logs, accounts: measured });
  if (coreActions.length) warn('medium', `HyperCore ${coreActions.join(', ')} through CoreWriter: it runs on HyperCore for the account and can move its HyperCore balances (a spot send to any address, a USD class transfer, an API wallet), none of which this simulation can see. The USD value shown here does not bound it`);
  // An allowance moves nothing when signed, so it is worth $0 at signing time, yet the spender can take up
  // to the approved amount (or the NFTs) later. Any allowance a call grants needs a human, whatever its
  // size; no micro-allowance or spend grant covers it. Only approvals the caller planned itself are
  // expected (the exact approve step of a swap, bound to that swap). Revokes (amount 0) grant nothing.
  // An expected approval is matched on token AND spender AND amount, on the log path and the calldata path alike.
  const isExpected = (token, spender, raw) => expectedApprovals.some((e) => lc(e.token) === token && lc(e.spender) === spender && raw <= BigInt(e.max));
  // Allowance pins (host option, the MCP server's LEEWAY_APPROVE_ALLOW): an ERC-20 allowance from the sender to a spender
  // the owner pinned for that token, above zero, below "unlimited" and within the pinned amount (in the token's decimals,
  // read here; unread decimals never match) is expected like a planned approve. The spender must be a contract: an
  // allowance to a plain wallet is never pinned (and its high warning refuses it). Any other allowance is unchanged.
  const contractSpenders = new Set(approvals.filter((a, i) => spenderCode[i] && spenderCode[i] !== '0x').map((a) => a.spender));
  const isPinned = (token, spender, raw) => typeof ctx.approvalPinned === 'function' && !(meta[token]?.unread) && meta[token]?.decimals != null && contractSpenders.has(spender) && Boolean(ctx.approvalPinned(chain, token, spender, raw, meta[token].decimals));
  const plainErc20 = (a) => !a.owner && !a.all && !a.nft && !a.permit2 && !a.operator;
  const expected = (a) => plainErc20(a) && (isExpected(a.token, a.spender, a.raw) || isPinned(a.token, a.spender, a.raw));
  const pinnedApprovals = approvals.filter((a) => granting(a) && plainErc20(a) && !isExpected(a.token, a.spender, a.raw) && isPinned(a.token, a.spender, a.raw));
  // calldata grants (every step, and inside the target's own multicall). One already seen as an unexpected
  // grant in the logs for the same token is not listed twice; everything else counts, including calldata
  // that cannot be decoded safely.
  const calldataGrants = all.filter((x) => !isFundingCall(x)).flatMap((x) => approvalCalls(x.data).filter((g) => g.grant).map((g) => ({ to: lc(x.to), g })))
    .filter(({ to: t, g }) => !(g.spender && !g.malformed && g.label.startsWith('approve(address,uint256)') && (isExpected(t, g.spender, g.amount) || isPinned(t, g.spender, g.amount))))
    .filter(({ to: t, g }) => g.authority || !approvals.some((a) => (a.token === t || a.permit2 === t) && granting(a) && !expected(a)));
  for (const { g } of calldataGrants) if (g.malformed) warn('medium', `${g.label}: ${g.malformed}; treated as a grant`);
  // ownership / admin / role / upgrade calls: control of a contract or account changes hands. Read from the
  // calldata and from authority events any touched contract emitted (whatever selector or wrapper got it there).
  const logGrants = logAuthority.map(({ to: t, label }) => ({ to: t, g: { label, grant: true, authority: true } }));
  const authority = [...calldataGrants.filter(({ g }) => g.authority), ...logGrants];
  for (const { to: t, g } of authority) warn('medium', `${g.label} on ${short(t)}: changes who controls that contract or account`);
  const grantedAllowances = [
    ...approvals.filter((a) => granting(a) && !expected(a)).map((a) => ({ token: a.token, spender: a.spender, ...(a.owner && { owner: a.owner }), ...(a.all ? { all: true } : a.nft ? { token_id: a.nft } : a.operator ? { operator: a.operator } : { amount: a.raw.toString() }) })),
    ...calldataGrants.map(({ to: t, g }) => ({ token: t, from_calldata: g.label, ...(g.authority && { authority: true }), ...(g.spender && { spender: g.spender }), ...(g.malformed && { malformed: g.malformed }) })),
    ...logGrants.map(({ to: t, g }) => ({ token: t, from_logs: g.label, authority: true })),
  ];
  const approving = grantedAllowances.length > 0;
  // the call is exactly one approve(spender, amount) (nothing before or after it, a clean address word) that the planner
  // expects or the owner pinned: not a raw contract call for the strict rule (red team AL I-1: a pinned approve inside
  // a token's multicall never carries the other methods past it)
  const soleApprove = (x) => {
    const d = lc(x.data || '0x');
    if (!/^0x095ea7b3[0-9a-f]{128}$/.test(d) || d.slice(10, 34) !== ZERO12) return false;
    const sp = '0x' + d.slice(34, 74), amt = BigInt('0x' + d.slice(74, 138));
    return isExpected(lc(x.to), sp, amt) || isPinned(lc(x.to), sp, amt);
  };
  // Optional host rule (the MCP server's strict contract calls): calldata to a contract the owner has not
  // allowlisted needs a human whatever its USD value. The exact approve a swap planned is not counted.
  // A swap route built by swapQuote (router already pinned) is not a raw contract call.
  const contractReasons = typeof ctx.contractCallCheck === 'function'
    ? [...new Set((await Promise.all([...pre, ...(swapRoute ? [] : [call])].filter((x) => x.data !== '0x' && !isFundingCall(x) && !soleApprove(x))
      .map((x) => ctx.contractCallCheck(chain, x.to, x.data, { from, rpc: ctx.rpc })))).filter(Boolean))]
    : [];
  const reputationUnavailable = rep.unavailable.length > 0;
  const unknownOutflow = unmeasuredBlocks || unattributed.length > 0 || untracedValue || coreActions.length > 0;
  // The counterparty the allowlist, counterparty budgets and grants are evaluated against: the merchant the caller names,
  // else, for a plain ERC-20 transfer / transferFrom of a curated or host-known token, the decoded recipient (tokenPayee),
  // else the called address
  const payee = !merchant && !pre.length && (curatedToken(chain, to) || hostTokens.some((t) => lc(t) === to)) ? tokenPayee(data) : null;
  // Look-alike candidates (policy.js): every traced transfer recipient, every spender a right is granted to, and every
  // address-shaped word of the calldata (a bridge deposit or router recipient that receives nothing on this chain in
  // this transaction). Never the sender's own measured accounts, and never what a plain revoke takes a right from: a
  // direct revoke call (an approval-type selector that grants nothing) is not scanned, and the spenders revokes name
  // (calldata, or allowances the logs take to zero) are left out. The planner's funding pull is not scanned.
  const revokeOnly = (x) => Boolean(APPROVAL_CALLS[lc(x.data).slice(0, 10)]) && approvalCalls(x.data).every((g) => !g.grant);
  const revokedSpenders = new Set([...all.flatMap((x) => approvalCalls(x.data).filter((g) => !g.grant && g.spender).map((g) => lc(g.spender))), ...revoked.map((r) => lc(r.spender))]);
  const scans = all.filter((x) => !isFundingCall(x) && !revokeOnly(x)).map((x) => calldataAddresses(x.data));
  const lookalikeIncomplete = scans.some((s) => s.truncated); // the scan stopped at its cap: a human decides
  const lookalikeCandidates = [...new Set([
    ...tracedTo, ...approvals.filter(granting).map((x) => x.spender),
    ...scans.flatMap((s) => s.filter((a) => !revokedSpenders.has(a))),
  ])].filter((a) => !measured.has(a) && a !== from);
  // New-recipient candidates (policy.js, LEEWAY_NEW_RECIPIENT): besides the counterparty, every address that receives
  // value in this transaction AND that the agent named (a called address, or an address-shaped word of its calldata): a
  // payee in a transfer, a router or bridge recipient argument. Value an allowlisted protocol routes on by its own code
  // (an Aave aToken, a vault's strategy) is not a recipient the agent chose; the protocol is the counterparty. Swap
  // routes (merchant kyberswap) are not payments to a recipient: no candidates, the rule does not apply.
  // "Named" (red team AL-1): the address called, or its 20 bytes anywhere in the calldata at a byte boundary, whatever
  // precedes them (a dirty address word, a packed encoding). Address arguments with dirty upper bytes are parked below.
  const agentCalls = all.filter((x) => !isFundingCall(x));
  const calledTo = new Set(agentCalls.map((x) => lc(x.to)));
  const callHex = agentCalls.map((x) => lc(x.data || '0x').slice(2));
  const namedAt = (a) => { const h = lc(a).slice(2); for (const d of callHex) for (let i = d.indexOf(h); i !== -1; i = d.indexOf(h, i + 1)) if (i % 2 === 0) return true; return false; };
  // red team AL-8: a recipient that receives nothing on this chain is a candidate too. Read only when the host's
  // new-recipient rule is on:
  //   - the recipients of known bridge calls (bridgeRecipients, red team AL N-1): always, whatever this chain says about
  //     the address (contract code, an EIP-7702 delegation, a call in the same batch); a recipient no address can stand
  //     for (32 bytes with non-zero upper bytes, a non-EVM destination) "cannot be verified" and fails closed (policy.js);
  //   - the target of a call without calldata (a value transfer, or a zero-value call that only names the address);
  //   - every other address argument (argAddresses: typed for known signatures, decoded inside containers) and every call
  //     target without contract code (eth_getCode; an EIP-7702 delegation designator 0xef0100… counts as no code): a
  //     contract the agent calls with calldata, or names, is a protocol, not a payee.
  // Never the sender, its measured accounts, known tokens or a burn address. Past RECIPIENT_CODE_READS addresses to read
  // the recipients are incomplete and the policy fails closed; a failed read counts as no code. At most
  // RECIPIENT_CODE_CONCURRENCY reads run at once (red team AL I-C: public RPCs rate-limit bursts).
  const recipientRule = !swapRoute && typeof ctx.recipientRule === 'function' && Boolean(ctx.recipientRule());
  const tokenSet = new Set([...Object.values(TOKENS[chain] || {}).map(([a]) => lc(a)), ...hostTokens.map(lc), ...tokens.map(lc), NATIVE]);
  const payable_ = (a) => !NOT_A_PAYEE(a) && !measured.has(a) && a !== from;
  const traced = [...new Set([...tracedTo, ...recipients])].filter((a) => payable_(a) && (calledTo.has(a) || namedAt(a)));
  const scanned = recipientRule ? agentCalls.filter((x) => !revokeOnly(x)) : [];
  const bridged = scanned.map((x) => bridgeRecipients(x.data));
  const bridgeTo = [...new Set(bridged.flatMap((b) => b.addresses))].filter(payable_);
  const unverified = [...new Set(bridged.flatMap((b) => b.unverified))].map((u) => `${UNVERIFIED_RECIPIENT}${u}`);
  const plainTo = [...new Set(scanned.filter((x) => x.data === '0x').map((x) => lc(x.to)))].filter((a) => payable_(a) && !tokenSet.has(a));
  // red team AL N-3: when what comes back to the sender has no price (and is worth less than half of what leaves), the
  // call cannot be read as an exchange: whoever took the sender's outflow is a payee. Not the contract whose own token
  // comes back (a vault's or lending pool's share token: the deposit and its receipt).
  const unpricedIn = new Set(ins.filter(([, t]) => px[t] == null || !decimalsKnown(t)).map(([, t]) => t));
  const noWorthBack = recipientRule && unpricedIn.size > 0 && outs.length > 0 && inUsd * 2 <= outUsd;
  const outflowPayees = noWorthBack ? [...recipients].filter((a) => payable_(a) && !unpricedIn.has(a)) : [];
  const listed = new Set([...traced, ...bridgeTo, ...plainTo, ...outflowPayees]);
  const untraced = [...new Set([...scanned.flatMap((x) => argAddresses(x.data)), ...scanned.map((x) => lc(x.to))])].filter((a) => payable_(a) && !tokenSet.has(a) && !listed.has(a));
  const toRead = untraced.filter((a) => a !== to);
  const tooManyToRead = toRead.length > RECIPIENT_CODE_READS;
  const readCodes = recipientRule && !tooManyToRead ? await mapLimit(toRead, RECIPIENT_CODE_CONCURRENCY, (a) => ctx.rpc(chain, 'eth_getCode', [a, 'latest']).catch(() => null)) : [];
  const codeOf = new Map(toRead.map((a, i) => [a, readCodes[i]]));
  const noCode = tooManyToRead ? [] : untraced.filter((a) => isNoCode(a === to ? code : codeOf.get(a)));
  const recipientCandidates = swapRoute ? null : [...new Set([...traced, ...bridgeTo, ...plainTo, ...outflowPayees, ...noCode, ...unverified])];
  const recipientsIncomplete = lookalikeIncomplete || tooManyToRead;
  // Every address that receives value in this transaction (policy.js `receivers`, the denylist): the receiving side of every
  // traced transfer, whoever moved it (value a called contract passes on, shares minted to someone, a forwarder's payout),
  // and the destination-chain recipients of known bridge calls. Never the sender, its measured accounts or a burn address
  const bridgedAll = agentCalls.filter((x) => !revokeOnly(x)).map((x) => bridgeRecipients(x.data));
  const receivers = [...new Set([...tracedTo, ...recipients, ...bridgedAll.flatMap((b) => b.addresses)])].filter(payable_);
  // the receivers the agent's calls name (a receiver argument, a word of the calldata) that are not a called contract: a
  // reduce-only exit pays only the wallet (reduceonly-core.js exitVerdict, 1.15)
  const namedReceivers = receivers.filter((a) => namedAt(a) && !calledTo.has(a));
  // LEEWAY_ALLOWLIST_PARTIES=on (policy.js `bind`, 1.11): the addresses the allowlist binds besides the counterparty. Every
  // receiver above and every spender granted a right (a revoke grants none, wherever it is in a batch); a bridge recipient
  // no address can stand for is `bindUnverified` (a human decides). A swap on Leeway's own route (swapQuote, `swapRoute`)
  // is an exchange, not a payment, only when ALL of these hold: the simulation shows the bought token reaching the sender
  // at or above the quote's minimum (`routeOut.min`), and what leaves the sender of the sold token totals at most the
  // quoted amount in (`routeOut.max`). Then the sold token, up to the quoted amount in, may go to any address the route
  // chose (the router, its executor, a pool), and the exact allowance for the pinned router is not bound. Anything else
  // stays bound: another token or native value leaving the wallet, more than the quoted amount, and every receiver when
  // the bought token does not arrive. A delivery only counts when the bought token is one a Transfer log cannot fake:
  // the native coin or a token of Leeway's known-token list for the chain (TOKENS). For any other bought token the
  // exchange is passed beside the strict `bind` (`bindExchange`), and the policy uses it only when the owner lists that
  // token on every allowlist in force; otherwise every receiver is bound
  const delivered = Boolean(swapRoute && routeOut?.token && routeOut.min != null) && ins.some(([o, t, v]) => o === from && t === lc(routeOut.token) && v >= BigInt(routeOut.min));
  const soldTotal = soldToken ? outs.filter(([o, t]) => o === from && t === soldToken).reduce((sum, [, , v]) => sum + v, 0n) : 0n;
  const exchange = delivered && soldToken != null && routeOut.max != null && soldTotal <= BigInt(routeOut.max);
  const routeGrant = (a) => exchange && a.spender === to && lc(a.token) === soldToken && !a.all && !a.nft && !a.operator && !a.permit2 && a.raw <= BigInt(routeOut.max);
  const grantees = approvals.filter((a) => granting(a) && !routeGrant(a)).map((x) => x.spender);
  // native value leaving the sender of a route that sells a token: bound to the router it is sent to
  const nativeBeyond = exchange && soldToken !== NATIVE && outs.some(([o, t, v]) => o === from && t === NATIVE && v > 0n) ? [to] : [];
  const exchangeBind = exchange ? [...new Set([...[...recipients].filter((a) => payable_(a) && notSoldTo.has(a)), ...nativeBeyond, ...grantees])] : null;
  const strictBind = [...new Set([...receivers, ...approvals.filter(granting).map((x) => x.spender)])];
  const boughtKnown = exchange && (lc(routeOut.token) === NATIVE || curatedToken(chain, routeOut.token));
  const bind = boughtKnown ? exchangeBind : strictBind;
  const bindExchange = exchange && !boughtKnown ? { token: lc(routeOut.token), bind: exchangeBind } : null;
  const bindUnverified = [...new Set(bridgedAll.flatMap((b) => b.unverified))];
  // contracts the agent calls with calldata other than a plain token transfer: an allowlisted or pinned contract counts as
  // known only there, never as the payee of a plain transfer (red team AL-2)
  // (the token of a plain transfer is called; its payee never counts as called, nor a native transfer's target)
  const plainPayees = new Set(agentCalls.map((x) => lc(x.data || '0x')).flatMap((d) => (d.startsWith('0xa9059cbb') ? ['0x' + d.slice(34, 74)] : d.startsWith('0x23b872dd') ? ['0x' + d.slice(98, 138)] : [])));
  const calledContracts = [...new Set(agentCalls.filter((x) => x.data !== '0x').map((x) => lc(x.to)).filter((a) => !plainPayees.has(a)))];
  const dirty = [...new Set(agentCalls.map((x) => dirtyAddressArgs(x.data)).filter(Boolean))];
  // the unrounded value (never rounded before a policy decision: a sub-cent amount is not $0), whether part of it could
  // not be priced (no micro-allowance covers it), and whether anything leaves at all: a raw outflow of any asset or an
  // NFT, or native value the agent's calls send; the network fee left out (off the allowlist, value moved is refused; a
  // call that moves nothing is parked). The new-recipient rule and the ledger check apply to every such spend, however
  // small its USD estimate (red team AM-3).
  const movesValue = outs.length > 0 || nfts.length > 0 || agentCalls.some((x) => BigInt(x.value || 0) > 0n);
  // N3 (1.12): the addresses the agent's calldata names. The denylist reads every 20-byte window of it (`named`, as
  // recipient screening reads calldata) and the targets of its calls, whatever moves: an escrow's depositFor(0xB…, amount)
  // moves the value to the escrow only and credits 0xB… in its storage. Never what a revoke names (namedHex), the
  // sender or its measured accounts (`namedSkip`); policy.js leaves out burn addresses. Not the planner's funding pull
  // A revoke is left out only when it is plain: no value sent with it, and the contract is a known token (Leeway's list or
  // the host's), or the call is setApprovalForAll(operator, false), or the simulation saw the allowance of every address
  // it names go to zero on that contract (an Approval event with amount 0, Permit2's events), as recipient screening
  // confirms a revoke. A revoke-shaped call sent with no value that cannot be confirmed (a contract that is not a known
  // token, no such event) is 'unverified': a listed address only it names is parked for the owner when nothing moves
  // (removing an allowance is the owner's safety action), refused when value moves (`namedRevoke`, policy.js).
  // Every revoke shape counts (revokeShape): approval-type calls that grant nothing, REVOKE_CALLS (decreaseAllowance,
  // revokeOperator, nope), Permit2 lockdown, and the authority revokes (deny, revokeRole ...: always 'unverified'). Only
  // the spender is matched against the events: for Permit2 approve(token, spender, 0, 0) and lockdown, an event from that
  // Permit2 (Approval with amount 0, Lockdown) for the same token and spender; the token word is never a spender
  const knownTokenSet = new Set([...Object.values(TOKENS[chain] || {}).map(([a]) => lc(a)), ...hostTokens.map(lc)]);
  const revokeKind = (t, d, value = 0n) => {
    const s = BigInt(value || 0) === 0n ? revokeShape(d) : null;
    if (!s) return false;
    if (s.kind === 'authority') return 'unverified';
    if ((s.kind === 'approval' || s.kind === 'revoke') && knownTokenSet.has(t)) return 'plain';
    if (lc(d).startsWith('0xa22cb465')) return 'plain';
    const names = s.names.filter((n) => !measured.has(n.spender));
    const seen = (n) => revoked.some((r) => r.spender === n.spender && (n.token ? r.via === 'permit2' && r.permit2 === t && r.token === n.token : r.via === 'permit2' ? r.permit2 === t : r.token === t));
    return names.every(seen) ? 'plain' : 'unverified';
  };
  // a call is classified with its own value; inside it, an inner call's value is not read (native value an inner call
  // sends is traced like any other)
  const plainAt = (value) => (t, d, top) => revokeKind(t, d, top ? value : 0n);
  const namedCalls = agentCalls.filter((x) => revokeKind(x.to, x.data, x.value) !== 'plain');
  const namedSplit = namedCalls.map((x) => namedRevokes(x.data, { to: x.to, plain: plainAt(x.value) }));
  const namedData = namedSplit.flatMap((r) => r.parts);
  const namedRevoke = namedSplit.flatMap((r) => r.revokes);
  const named = [...namedData, ...[...new Set(namedCalls.map((x) => lc(x.to)))].map((a) => a.slice(2))];
  // the value the parties of the spend receive, the network fee the client set left out (`maxFee`): the micro-allowance
  // exemption of the allowlist rules (policy.js) is judged on it, so a request decides the same with fee fields as
  // without; the limits still count the fee (`valueUsd`)
  const partyArgs = maxFee ? { partyValueUsd: outs.reduce((a, [, t, v]) => a + (exactUsd(t, v) ?? 0), 0), partyUnpriced: changes.some((x) => x.direction === 'out' && x.value_usd == null) || nfts.length > 0 } : {};
  const evalArgs = { valueUsd: outUsd, unpriced, ...partyArgs, movesValue, recipient: merchant ? '' : payee || to, merchant, flagged: Object.keys(flagged).length > 0, reputationUnavailable, grants: !unpriced && !approving && !reputationUnavailable && !untracedAccount && !unknownOutflow, ...(grantScope && { grantScope }), parties: [...recipients, ...approvals.filter(granting).map((x) => x.spender)], receivers, bind, ...(bindExchange && { bindExchange }), ...(bindUnverified.length && { bindUnverified }), screen: [...recipients, ...approvals.filter(granting).map((x) => x.spender), ...parties], lookalike: lookalikeCandidates, ...(lookalikeIncomplete && { lookalikeIncomplete: true }), ...(recipientCandidates && { recipients: recipientCandidates, called: calledContracts, ...(recipientsIncomplete && { recipientsIncomplete: true }) }), action: txAction({ action, chain, to, data, changes, symbol: c.symbol, approvals: approvals.filter(granting), metas }) };
  const namedArgsIn = { named, ...(namedRevoke.length && { namedRevoke }), namedSkip: [...measured] };
  // reduce-only stop (1.15, reduceonly.js): the stop's deny carries the decision it had before the stop. Every hold below
  // applies to that decision as to any other (a deny would skip them), and the deny is put back over it at the end: the
  // exit check after the simulation (execute.js) gets the fully held decision back, never a looser one
  let reduceDeny = null;
  const unwrapStop = (p) => { const pre = p?.[PRE_STOP_KEY]; reduceDeny = pre ? p : null; return pre ?? p; };
  let policy = unwrapStop(ctx.evaluate({ ...evalArgs, ...namedArgsIn }));
  // N3 (1.12), LEEWAY_ALLOWLIST_PARTIES=on (a decision carries `bound` only then): the addresses the agent's calldata
  // names are parties too, so value credited to one inside the called contract (an escrow's depositFor(0xB…, amount)) is
  // bound like value that moves to it (namedArgs):
  //   - a typed address argument (a known signature, an approval-type call, a Universal Router recipient, a container's
  //     payee slot) with no contract code (an EIP-7702 delegation counts as none) binds like a receiver (`bindNamed`:
  //     refused when value moves, parked when nothing does); one with code is parked for the owner (`bindNamedContract`:
  //     a contract the attacker controls can be credited too, and so can a protocol's own contract the owner lists);
  //   - the target of a call a container runs, with no code, binds the same way (one with code is a called contract);
  //   - an address-shaped word of calldata no known signature decodes, with no code, is parked (`bindNamedLoose`: a large
  //     number can look like an address; a word equal to an amount the simulation traced is that amount, not read);
  //   - whom a revoke Leeway could not confirm takes a right from, off the list, is parked (`bindNamedRevoke`: a revoke
  //     grants nothing, so it is never refused for it).
  // Left out: the sender, its measured accounts, the called contracts, known tokens and the tokens the transaction moves,
  // burn addresses, all-ones numbers (type(uint160).max, type(uint128).max ...), what is bound already and what a plain
  // revoke names. Not on Leeway's own swap
  // route: the aggregator's calldata is bound by the exchange rule above. Past RECIPIENT_CODE_READS addresses to read, or a
  // scan that reached its cap, the owner decides (`bindNamedUnread`); a failed read counts as no code
  if (!swapRoute && Array.isArray(policy.bound) && policy.decision !== 'deny') {
    const bound = new Set(bind);
    const fresh = (a) => payable_(a) && !allOnes(a) && !tokenSet.has(a) && !calledTo.has(a) && !bound.has(a);
    const args = namedCalls.map((x) => namedArgs(x.data, { to: x.to, plain: plainAt(x.value) }));
    const seen = new Set();
    const pick = (k, keep = () => true) => [...new Set(args.flatMap((r) => r[k]))].filter((a) => fresh(a) && keep(a) && !seen.has(a) && seen.add(a));
    // a loose word equal to an amount the simulation traced into or out of a measured account is that amount
    const typedNamed = pick('typed'), targetNamed = pick('targets'), looseNamed = pick('loose', (a) => !tracedAmounts.has(a));
    // whom an unverified revoke takes a right from: parked when off the list, never bound as a receiver (no code read)
    const bindNamedRevoke = pick('revokes');
    const cands = [...typedNamed, ...targetNamed, ...looseNamed];
    const knownCode = recipientRule && !tooManyToRead ? codeOf : new Map();
    const unread = cands.filter((a) => !knownCode.has(a));
    const capped = args.some((r) => r.truncated);
    const overCap = capped || unread.length > RECIPIENT_CODE_READS;
    const got = overCap ? [] : await mapLimit(unread, RECIPIENT_CODE_CONCURRENCY, (a) => Promise.resolve().then(() => ctx.rpc(chain, 'eth_getCode', [a, 'latest'])).catch(() => null));
    const codes = new Map([...unread.map((a, i) => [a, got[i]]), ...[...knownCode].filter(([a]) => cands.includes(a))]);
    const codeless = (a) => isNoCode(codes.get(a));
    const bindNamed = overCap ? [] : [...typedNamed, ...targetNamed].filter(codeless);
    const bindNamedContract = overCap ? [] : typedNamed.filter((a) => !codeless(a));
    const bindNamedLoose = overCap ? [] : looseNamed.filter(codeless);
    if (bindNamed.length || bindNamedContract.length || bindNamedLoose.length || bindNamedRevoke.length || overCap) {
      policy = unwrapStop(ctx.evaluate({ ...evalArgs, ...namedArgsIn, ...(bindNamed.length && { bindNamed }), ...(bindNamedContract.length && { bindNamedContract }), ...(bindNamedLoose.length && { bindNamedLoose }), ...(bindNamedRevoke.length && { bindNamedRevoke }), ...(overCap && { bindNamedUnread: cands.length, ...(capped && { bindNamedCapped: true }) }) }));
    }
  }
  // the allow reasons ("moves no priced value", "within micro-payment allowance") would contradict the park
  const parkReasons = (p) => (p.decision === 'allow' ? [] : (p.coveredReasons ?? p.reasons));
  const park = (reason) => {
    if (policy.decision === 'deny') return;
    const { grant, coveredReasons, ...rest } = policy;
    policy = { ...rest, decision: 'needs_approval', reasons: [...parkReasons(policy), reason].filter((r, i, a) => a.indexOf(r) === i) };
  };
  const UNPRICED = 'outgoing value could not be priced: a human decides (the micro-allowance and grants do not apply to unpriced value)';
  if (unpriced && policy.decision === 'allow') {
    const { grant, coveredReasons, ...rest } = policy;
    policy = { ...rest, decision: 'needs_approval', reasons: [UNPRICED] };
  } else if (unpriced) park(UNPRICED); // the reasons already there (a new recipient) stay; a deny stays a deny
  if (dirty.length) park(`an address argument has non-zero upper bytes, so the address the contract uses may differ from what the calldata shows: ${dirty.join('; ')}; a human decides`);
  if (untracedAccount) park('the call goes through a smart account or Safe and its transfers could not be traced: what leaves the account is unknown, so a human decides');
  if (unmeasuredBlocks) park(`could not measure account balances (${unmeasured.join('; ')}): what leaves the sender and the accounts it reaches is unknown, so a human decides`);
  if (unattributed.length) park(`a measured balance dropped by more than the traced transfers explain (${unattributed.map(([o, t]) => `${symOf(t)} of ${o === from ? 'the sender' : o}`).join(', ')}): no recipient can be attributed, so a human decides`);
  if (untracedValue) park('the call sends native value but the node did not trace it (no traceTransfers log): the simulation is untraced, so a human decides');
  if (coreActions.length) park(`HyperCore ${coreActions.join(', ')} through CoreWriter: it can move the account's HyperCore balances, which Leeway cannot measure, so a human decides whatever its USD value (an allowlist entry for CoreWriter does not cover it)`);
  // look-alikes of the sender's on-chain counterparties (host option above): the counterparty and every look-alike
  // candidate, held for a human whatever the amount; only ever a hold, never a release
  const judge = counterparties ? await counterparties : null;
  const cp = typeof judge === 'function' ? (() => { try { return judge([payee || to, ...lookalikeCandidates]); } catch { return null; } })() : null;
  const cpHolds = policy.decision === 'deny' || !Array.isArray(cp?.holds) ? [] : cp.holds.filter((h) => h && typeof h.reason === 'string');
  for (const h of cpHolds) park(h.reason);
  if (cpHolds.length) policy = { ...policy, chainLookalike: cpHolds.map((h) => h.finding) };
  // missing reputation data is never read as "not flagged": a human decides (also when ctx.evaluate ignores it)
  if (reputationUnavailable && policy.decision === 'allow') park('counterparty reputation unavailable (reputation service down or rate-limited): the micro-allowance and grants do not apply only because reputation is unknown; retry in a minute');
  if (approving && policy.decision !== 'deny') {
    const { grant, coveredReasons, ...rest } = policy;
    const why = [
      ...(grantedAllowances.some((x) => !x.authority) ? ['grants a token allowance or operator right: the spender could move funds later'] : []),
      ...(authority.length ? ['changes ownership, admin rights, roles or code of a contract or account: a human must decide'] : []),
    ];
    policy = { ...rest, decision: 'needs_approval', reasons: [...(policy.decision === 'allow' ? [] : coveredReasons ?? policy.reasons), ...why] };
  }
  if (contractReasons.length && policy.decision !== 'deny') {
    const { grant, coveredReasons, ...rest } = policy;
    policy = { ...rest, decision: 'needs_approval', reasons: [...(policy.decision === 'allow' ? [] : coveredReasons ?? policy.reasons).filter((r) => !contractReasons.includes(r)), ...contractReasons] };
  }
  // The simulation-level holds above, by kind, on the policy the host gets back: a host's own re-evaluation (an intent
  // mandate's claim in intents.js / policy.js claimMandate) sees only the environment limits, so it must not drop a hold
  // that only the simulation can know. Every park() above that is not a policy rule has its kind here.
  const simulationHolds = [
    dirty.length && 'dirty_address_args', untracedAccount && 'untraced_account', unmeasuredBlocks && 'unmeasured_balances',
    unattributed.length && 'unattributed_balance_drop', untracedValue && 'untraced_value', coreActions.length && 'hypercore_action', cpHolds.length && 'counterparty_lookalike', unpriced && 'unpriced', reputationUnavailable && 'reputation_unavailable',
  ].filter(Boolean);
  if (simulationHolds.length && policy.decision !== 'deny') policy = { ...policy, simulationHolds };

  const high = warnings.some((w) => w.severity === 'high');
  const verdictOf = (p) => (status === 'reverted' ? 'WILL_REVERT'
    : high || p.decision === 'deny' ? 'DO_NOT_SIGN'
    : p.decision === 'needs_approval' ? 'NEEDS_APPROVAL'
    : warnings.length ? 'REVIEW' : 'SAFE_TO_SIGN');
  // the reduce-only stop's deny back over the held decision, with the verdict that decision would have (symbol keys:
  // never serialised; only reduceonly.js reduceExitGate reads them)
  if (reduceDeny) { const pre = policy; policy = { ...reduceDeny, [PRE_STOP_KEY]: pre, [PRE_VERDICT_KEY]: verdictOf(pre) }; }
  const verdict = verdictOf(policy);

  const selector = data.slice(0, 10);
  return {
    verdict, status, ...(revert && { revert_reason: revert }),
    chain, block, from, to, method: data === '0x' ? 'native transfer' : SELECTORS[selector] ?? `unknown (${selector})`,
    ...(steps && { steps }),
    asset_changes: changes, approvals: approvalsOut, ...(approving && { granted_allowances: grantedAllowances }), ...(pinnedApprovals.length && { pinned_allowances: [...new Map(pinnedApprovals.map((a) => [`${a.token} ${a.spender}`, { token: a.token, spender: a.spender, amount: a.raw.toString(), pinned_by: 'LEEWAY_APPROVE_ALLOW' }])).values()] }), ...(nfts.length && { nfts_out: nfts }), ...(maxFee && { max_fee: maxFee }),
    ...(revoked.length && { allowances_revoked: revoked }),
    value_out_usd: round(outUsd), value_in_usd: round(inUsd), ...(namedReceivers.length && { named_receivers: namedReceivers }),
    // the unrounded outgoing value the policy evaluated: executors reserve and record this one (value_out_usd is for display)
    value_out_usd_exact: outUsd,
    gas: { used: Number(gasUsed), cost_usd: gasUsd },
    warnings, policy, ...(cp?.coverage && { counterparties: cp.coverage }), reputation: reputationUnavailable ? 'unavailable' : 'checked', traced: method === 'eth_simulateV1' && !untracedValue && !unmeasuredBlocks,
    balances: unmeasured.length ? { measured: false, why: unmeasured } : { measured: true, accounts: [...measured] },
    simulated_with: fundSender ? `${method}, sender balance overridden (hypothetical funds)` : `${method} on live state`,
    note: 'Simulation only. Nothing was signed or broadcast.',
  };
}
// What the policy file's rules match on (server/src/policyfile.js): the action type, chain, the assets the call moves,
// the contract and 4-byte method. A caller that knows more (a swap: type, slippage, both tokens) passes `action`,
// which this completes with the assets the simulation saw. Hosts that ignore it (the extension) lose nothing.
const SEL_TRANSFER = '0xa9059cbb', SEL_APPROVE = '0x095ea7b3';
// the Permit2 allowance to zero: approve(token, spender, 0, expiration) on the canonical Permit2 (a revoke like an ERC-20
// approve(spender, 0); stop switch, integration report 12-22)
const PERMIT2_REVOKE_RE = /^0x87517c45000000000000000000000000[0-9a-f]{40}000000000000000000000000[0-9a-f]{40}0{64}0{52}[0-9a-f]{12}$/;
const PERMIT2_CANON = '0x000000000022d473030f116ddee9f6b43ac78ba3';
// Allowances the call grants (approve, increaseAllowance, setApprovalForAll, Permit2 approve and the like, seen in the
// simulated logs) are assets it touches: their tokens are added, and `approvals` counts them, so an asset allow-list
// applies to a stand-alone approve too (red team AA-4). Revokes add nothing: revoking stays possible.
export function txAction({ action, chain, to, data, changes, symbol, approvals = [], metas = [] }) {
  const sel = data === '0x' ? null : data.slice(0, 10).toLowerCase();
  const permit2Revoke = lc(to) === PERMIT2_CANON && PERMIT2_REVOKE_RE.test(lc(data));
  const revoke = (sel === SEL_APPROVE && data.length === 138 && /^0+$/.test(data.slice(74))) || permit2Revoke;
  const assets = (changes || []).flatMap((x) => (x.token === 'native' ? ['native', symbol] : [x.token, x.symbol])).filter((x) => x && x !== '???');
  const symbolOf = new Map((metas || []).filter((m) => m && m.address).map((m) => [lc(m.address), m.symbol]));
  for (const g of approvals || []) if (g?.token) { assets.push(lc(g.token)); const s = symbolOf.get(lc(g.token)); if (s && s !== '???') assets.push(s); }
  const base = { type: !sel || sel === SEL_TRANSFER ? 'transfer' : revoke ? 'revoke' : 'contract_call', chain, ...(sel && { contract: lc(to), method: sel }) };
  if (permit2Revoke) assets.push(`0x${lc(data).slice(34, 74)}`);
  else if (sel === SEL_TRANSFER || revoke) assets.push(lc(to));
  const a = { ...base, ...(action || {}) };
  return { ...a, assets: [...new Set([...(action?.assets || []), ...assets].map(lc))], ...((approvals || []).length && { approvals: approvals.length }) };
}
/**
 * Why an RPC call failed: 'reverted' when the node ran the call and answered with a JSON-RPC
 * execution error (revert, out of gas, insufficient funds), 'unsupported' when the node does not
 * know the method, 'unavailable' when there was no usable answer (network down, timeout, HTTP
 * 429/5xx, rate limit, node trouble). Only 'reverted' may be reported as "will revert": anything
 * else means the transaction was NOT checked.
 */
const UNSUPPORTED_RE = /method not found|method .*(not supported|not available|does not exist)|unsupported method|unknown method|not implemented/i;
const UNAVAILABLE_RE = /responded (40[89]|42[59]|5\d\d)|rate.?limit|too many requests|limit exceeded|exceeded .*(quota|capacity|limit)|capacity|quota|timed? ?out|timeout|aborted|fetch failed|failed to fetch|networkerror|network error|load failed|could not be read|did not answer|econn|enotfound|eai_again|socket|service unavailable|temporarily unavailable|bad gateway|try again|overloaded|request limit|header not found|missing trie node|unknown block|internal error/i;
export function rpcFailure(e) {
  const msg = String(e?.message ?? e ?? '');
  const code = typeof e?.code === 'number' ? e.code : null;
  if (code === 3 || /revert/i.test(msg)) return 'reverted';
  if (code === -32601 || UNSUPPORTED_RE.test(msg)) return 'unsupported';
  if (typeof e?.status === 'number' || [-32005, -32007, -32029, -32603, 429].includes(code) || ['TimeoutError', 'AbortError', 'TypeError'].includes(e?.name) || UNAVAILABLE_RE.test(msg)) return 'unavailable';
  // any other JSON-RPC error is an answer from a node that executed the call (e.g. insufficient funds)
  if (code != null || /^RPC error:/.test(msg) || /out of gas|insufficient funds|invalid opcode|gas required exceeds|execution/i.test(msg)) return 'reverted';
  return 'unavailable'; // unknown failure: never call it a revert, never call it safe
}
/**
 * The explicit "could not simulate" result. It is never safe: the policy decision is deny, the
 * verdict is SIMULATION_UNAVAILABLE, and callers that gate signing must refuse it.
 */
function simulationUnavailable({ chain, from, to, data, pre, error }) {
  const reason = String(error?.message ?? error ?? 'unknown error').replace(/^RPC error:\s*/, '');
  const selector = data.slice(0, 10);
  return {
    verdict: 'SIMULATION_UNAVAILABLE', status: 'unavailable', error: reason,
    chain, block: null, from, to, method: data === '0x' ? 'native transfer' : SELECTORS[selector] ?? `unknown (${selector})`,
    ...(pre.length && { calls: pre.length + 1 }),
    asset_changes: [], approvals: [], value_out_usd: null, value_in_usd: null, gas: { used: 0, cost_usd: null },
    warnings: [{ severity: 'high', message: `could not simulate (${reason}): the transaction was not checked` }],
    policy: { decision: 'deny', reasons: ['simulation unavailable: an unchecked transaction is never signed'] },
    simulated_with: 'nothing: the node could not be reached or did not answer',
    note: 'Could not check. Nothing was signed or broadcast. Retry later or with another RPC; do not treat this as safe.',
  };
}
function cleanRevert(msg = '') {
  const m = String(msg).replace(/^RPC error:\s*/, '').replace(/^execution reverted:?\s*/i, '').trim();
  return m || 'reverted without a reason';
}
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/* ---------------- swap_quote ---------------- */
/**
 * Best-route swap quote from the KyberSwap aggregator, wrapped in Leeway's checks: price
 * impact, gas share, risk scan of the token being bought and the policy decision. With a
 * `sender` it also builds the exact router calldata and simulates it. `fundingCalls` (on-chain limits
 * only) run first in the simulation: the pull that funds the sale; `funding` is passed to simulateTx.
 */
export async function swapQuote(ctx, { chain, sell, buy, amount, slippageBps = 50, sender, fundSender = false, includeTx = false, fundingCalls = [], funding = null }) {
  const slug = KYBER_SLUG[chain];
  if (!slug) throw new Error(`swaps are not supported on "${chain}"${UNSUPPORTED[chain]?.kyberswap ? `: ${UNSUPPORTED[chain].kyberswap}` : ''}`);
  const [tin, tout] = await Promise.all([resolveToken(ctx, chain, sell), resolveToken(ctx, chain, buy)]);
  if (lc(tin.address) === lc(tout.address)) throw new Error('sell and buy tokens are the same');
  const amountIn = parseUnits(amount, tin.decimals);
  if (amountIn === 0n) throw new Error('amount must be greater than zero');

  const base = `https://aggregator-api.kyberswap.com/${slug}/api/v1`;
  const [q, riskRaw] = await Promise.all([
    ctx.getJSON(`${base}/routes?tokenIn=${tin.address}&tokenOut=${tout.address}&amountIn=${amountIn}&gasInclude=true`, { headers: KYBER_HEADERS }),
    tout.curated ? null : ctx.tokenSecurity(chain, tout.address).catch(() => undefined),
  ]);
  const r = q?.data?.routeSummary;
  if (q?.code !== 0 || !r) throw new Error(`no swap route found (${q?.message ?? 'aggregator error'})`);

  const out = BigInt(r.amountOut);
  const minOut = (out * BigInt(10000 - slippageBps)) / 10000n;
  const inUsd = Number(r.amountInUsd), outUsd = Number(r.amountOutUsd), gasUsd = Number(r.gasUsd);
  const impact = inUsd > 0 && outUsd > 0 ? (1 - outUsd / inUsd) * 100 : null;
  const exchanges = [...new Set(r.route.flat().map((s) => s.exchange))];
  const outAmount = formatUnits(out, tout.decimals);

  const checks = [];
  const check = (name, status, detail) => checks.push({ check: name, status, detail });
  if (impact == null) check('price_impact', 'warn', 'could not price one side of the trade');
  else check('price_impact', impact < 1 ? 'pass' : impact < 5 ? 'warn' : 'fail', `${round(impact, 3)}% (${impact < 1 ? 'healthy' : impact < 5 ? 'thin liquidity' : 'too costly'})`);
  const gasShare = inUsd > 0 ? (gasUsd / inUsd) * 100 : 0;
  check('gas_share', gasShare < 5 ? 'pass' : 'warn', `gas is ${round(gasShare, 2)}% of trade size ($${round(gasUsd, 4)})`);
  let risk = null;
  if (tout.curated) check('token_risk', 'pass', `${tout.symbol} is a curated asset`);
  else if (!riskRaw) check('token_risk', 'fail', 'no security data for the token being bought: treat as high risk');
  else {
    risk = scoreToken(riskRaw);
    check('token_risk', risk.risk_score < 30 ? 'pass' : risk.risk_score < 60 ? 'warn' : 'fail', `risk ${risk.risk_score}/100${risk.flags.length ? ': ' + risk.flags.slice(0, 3).join(', ') : ''}`);
  }
  // a spend grant can only cover swaps that sell this token on this chain
  const grantScope = `kyberswap:${chain}:${lc(tin.address)}`;
  const swapAction = { type: 'swap', chain, slippageBps, assets: [...new Set([tin.native ? 'native' : lc(tin.address), tin.symbol, tout.native ? 'native' : lc(tout.address), tout.symbol].filter(Boolean).map(lc))] };
  // the unrounded value sold; a sale the aggregator could not price is unpriced (never a $0 micro-payment)
  const inPriced = Number.isFinite(inUsd) && inUsd >= 0;
  const policy = ctx.evaluate({ valueUsd: inPriced ? inUsd : 0, unpriced: !inPriced, merchant: 'kyberswap', grantScope, action: swapAction });
  check('policy', policy.decision === 'allow' ? 'pass' : policy.decision === 'deny' ? 'fail' : 'warn', `${policy.decision}: ${policy.reasons.join('; ')}`);

  let simulation, tx, approveTx, plan;
  if (sender) {
    const b = await ctx.getJSON(`${base}/route/build`, {
      method: 'POST', headers: { ...KYBER_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ routeSummary: r, sender, recipient: sender, slippageTolerance: slippageBps }),
    }).catch((e) => ({ code: -1, message: e.message }));
    const router = lc(b?.data?.routerAddress ?? '');
    if (b?.code !== 0 || !b.data?.data) simulation = { verdict: 'NOT_RUN', note: `could not build calldata: ${b?.message ?? 'unknown error'}` };
    else if (router !== KYBER_ROUTER[chain] || router === lc(tin.address) || router === lc(tout.address)) {
      // the route may only call the pinned aggregator router: never the sold token, never anything else
      check('router', 'fail', `the aggregator named ${router || 'no router'}, not the KyberSwap router ${KYBER_ROUTER[chain]} for ${chain}`);
      simulation = { verdict: 'NOT_RUN', note: 'route rejected: unknown router' };
    } else {
      tx = { to: router, data: b.data.data, value: String(b.data.transactionValue || 0) };
      plan = [{ step: 'swap', to: router }];
      // ERC-20 sells: if the router's allowance is short, plan an EXACT approve first (never unlimited)
      // and simulate approve + swap together so the swap sees the new allowance
      if (!tin.native) {
        const pad = (h) => h.toLowerCase().replace(/^0x/, '').padStart(64, '0');
        const allowanceHex = await ctx.rpc(chain, 'eth_call', [{ to: tin.address, data: '0xdd62ed3e' + pad(sender) + pad(router) }, 'latest']).catch(() => '0x0');
        const allowance = BigInt(allowanceHex && allowanceHex !== '0x' ? allowanceHex : 0);
        if (allowance < amountIn) {
          approveTx = { to: tin.address, data: '0x095ea7b3' + pad(router) + pad(amountIn.toString(16)), value: '0' };
          plan = [{ step: 'approve', token: tin.address, symbol: tin.symbol, spender: router, amount: formatUnits(amountIn, tin.decimals, tin.decimals), exact: true, current_allowance: formatUnits(allowance, tin.decimals, tin.decimals) }, ...plan];
        }
      }
      simulation = await simulateTx(ctx, { chain, from: sender, to: router, data: b.data.data, valueWei: BigInt(b.data.transactionValue || 0), fundSender: fundSender && tin.address === NATIVE, merchant: 'kyberswap', grantScope, swapRoute: true, routeOut: { token: tout.address, min: minOut.toString(), sold: tin.address, max: amountIn.toString() }, action: { ...swapAction, contract: router }, preCalls: [...fundingCalls.map((c) => ({ to: c.to, data: c.data })), ...(approveTx ? [{ to: approveTx.to, data: approveTx.data }] : [])], ...(funding && { funding: { ...funding, calls: fundingCalls } }), expectedApprovals: tin.native ? [] : [{ token: tin.address, spender: router, max: amountIn.toString() }] });
      if (simulation.status === 'reverted' && !tin.native) simulation.hint = `selling an ERC-20 needs enough ${tin.symbol} in the wallet${approveTx ? '' : ' and an allowance for the router ' + router}`;
      // fail closed: a swap that could not be simulated is never OK_TO_SWAP
      check('simulation', simulation.status === 'success' ? 'pass' : 'fail', simulation.status === 'success' ? `succeeds on block ${simulation.block}, receives ${simulation.asset_changes.find((x) => x.direction === 'in')?.amount ?? '?'} ${tout.symbol}`
        : simulation.status === 'unavailable' ? `simulation unavailable (${simulation.error}): not checked, so not allowed` : `reverts: ${simulation.revert_reason}`);
      // the route may use only the exact approve planned above: any other allowance it grants fails the quote
      // high-severity findings (flagged recipient, approval to a wallet) block a swap like any other transaction
      if (simulation.status === 'success' && simulation.verdict === 'DO_NOT_SIGN') check('simulation_risk', 'fail', simulation.warnings.filter((w) => w.severity === 'high').map((w) => w.message).join('; ') || 'policy denied the simulated transaction');
      if (simulation.granted_allowances?.length) check('allowances', 'fail', `the route grants an unexpected allowance (${simulation.granted_allowances.map((a) => `${short(a.token)} → ${a.spender ? short(a.spender) : a.from_calldata}`).join(', ')})`);
      // a swap is OK_TO_SWAP only on a fully traced, warning-free simulation: otherwise a human reviews it
      if (simulation.status === 'success' && !simulation.traced) check('simulation_trace', 'warn', 'the node could not trace the swap (no eth_simulateV1): asset changes and approvals were not verified');
      else if (simulation.status === 'success' && simulation.verdict !== 'DO_NOT_SIGN' && simulation.warnings.length) check('simulation_warnings', 'warn', simulation.warnings.map((w) => w.message).join('; '));
    }
  }

  const verdict = checks.some((c) => c.status === 'fail') ? 'DO_NOT_SWAP' : policy.decision === 'needs_approval' ? 'NEEDS_APPROVAL' : checks.some((c) => c.status === 'warn') ? 'REVIEW' : 'OK_TO_SWAP';
  return {
    verdict, chain,
    sell: { symbol: tin.symbol, token: tin.native ? 'native' : tin.address, amount: String(amount) },
    buy: { symbol: tout.symbol, token: tout.native ? 'native' : tout.address, amount_out: outAmount, min_out: formatUnits(minOut, tout.decimals), slippage_bps: slippageBps },
    rate: `1 ${tin.symbol} = ${round(Number(outAmount) / Number(amount), 6)} ${tout.symbol}`,
    value_in_usd: round(inUsd), value_out_usd: round(outUsd), value_in_usd_exact: inPriced ? inUsd : null, price_impact_pct: round(impact, 3), gas_usd: round(gasUsd, 4),
    route: { aggregator: 'KyberSwap', exchanges, paths: r.route.length, max_hops: Math.max(...r.route.map((p) => p.length)) },
    checks, policy, ...(risk && { token_risk: risk }), ...(plan && { plan }), ...(simulation && { simulation }), ...(includeTx && tx && { tx }), ...(includeTx && approveTx && { approve_tx: approveTx }),
    note: 'Quote only. Nothing was signed or sent.',
  };
}
