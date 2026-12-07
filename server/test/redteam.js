// Red-team regression suite (0.7.4). Drives the real server entry point over MCP stdio, exactly like an
// agent (tools/call only), with test/fixtures/chain-stub.mjs preloaded: every RPC, bundler and API call
// is answered locally and every signed transaction is recorded and refused. Offline; nothing is broadcast.
// Each variation states the outcome it must have: PARKED (pending_approval, nothing signed), BLOCKED
// (refused, nothing signed) or SIGNED (a legitimate flow reached signing; the stub refused to broadcast).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, encodeAbiParameters, encodePacked, parseAbi } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-redteam-'));
const PK = generatePrivateKey();
const AGENT = privateKeyToAccount(PK).address.toLowerCase();
const only = process.argv[2] ? new Set(process.argv[2].split(',')) : null;

const A = {
  USDC_BS: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', USDC_BASE: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  UNKNOWN: '0x1111111111111111111111111111111111111111', NFT: '0x2222222222222222222222222222222222222222', MCTOKEN: '0x3333333333333333333333333333333333333333',
  SPENDER_C: '0x4444444444444444444444444444444444444444', SPENDER_EOA: '0x5555555555555555555555555555555555555555', E1155: '0x6666666666666666666666666666666666666666',
  E777: '0x7777777777777777777777777777777777777777', NOLOG: '0x8888888888888888888888888888888888888888', AAVE_DEBT: '0x9999999999999999999999999999999999999999',
  PROTO: '0xabababababababababababababababababababab', PERMIT2: '0x000000000022d473030f116ddee9f6b43ac78ba3', MULTICALL3: '0xca11bde05977b3631167028862be2a173976ca11',
  SMART: '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a', ENTRYPOINT06: '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', ACCT: '0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0', CBSW_FACTORY: '0xba5ed110efdba3d005bfc882d75358acbbb85842',
};
const MAX = 2n ** 256n - 1n;
const abi = parseAbi([
  'function approve(address,uint256)', 'function increaseAllowance(address,uint256)', 'function setApprovalForAll(address,bool)',
  'function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)', 'function multicall(bytes[])', 'function aggregate3((address,bool,bytes)[])',
  'function authorizeOperator(address)', 'function revokeOperator(address)', 'function approveDelegation(address,uint256)', 'function addOwnerAddress(address)',
  'function execute(address,uint256,bytes)', 'function executeBatch((address,uint256,bytes)[])', 'function transfer(address,uint256)',
  'function allow(address,bool)', 'function setAuthorization(address,bool)', 'function hope(address)', 'function setOperator(address,bool)',
  'function setRelayerApproval(address,address,bool)', 'function upgradeToAndCall(address,bytes)', 'function removeOwnerAtIndex(uint256,bytes)',
  'function addOwnerPublicKey(bytes32,bytes32)', 'function withdrawTo(address,uint256)', 'function createAccount(bytes[],uint256)',
  'function transferOwnership(address)', 'function grantRole(bytes32,address)',
  'function batch(bytes[],bool)', 'function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)',
  'function addOwnerWithThreshold(address,uint256)', 'function disableModule(address,address)', 'function delegate(address)',
  'function setMasterContractApproval(address,address,bool,uint8,bytes32,bytes32)',
]);
const enc = (functionName, args) => encodeFunctionData({ abi, functionName, args });
const AM_GRANT = parseAbi(['function grantRole(uint64,address,uint32)']);
const DSPROXY = parseAbi(['function execute(address,bytes)']);
const KERNEL = parseAbi(['function execute(address,uint256,bytes,uint8)', 'function execute_ncC(address,uint256,bytes)', 'function updateOwners(address[],address[])', 'function setModuleGuard(address)', 'function multiSend(bytes)']);
const MSCO150 = '0xa83c336b20401af773b6219ba5027174338d1836'; // Safe MultiSendCallOnly 1.5.0 (safe-deployments, canonical)
const ZERO = '0x0000000000000000000000000000000000000000';
const P2_APPROVE = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
const P2_PERMIT = parseAbi(['function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)']);
const R = '0x' + '11'.repeat(32), S = '0x' + '22'.repeat(32);
const DEADLINE = 4102444800n;
const tx = (to, data, extra = {}) => ({ tool: 'send_transaction', args: { chain: 'base-sepolia', to, value: '0', data, ...extra } });
const approveUsdc = (spender, amt) => tx(A.USDC_BS, enc('approve', [spender, amt]));
const LOOSE = { LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_ALLOWANCE_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_GRANT_MAX_USD: '1000' };
const SMART = { ...LOOSE, LEEWAY_ACCOUNT: 'smart' };
const BASE = { LEEWAY_EXECUTION_CHAINS: 'base' };
const usdcGrant = [['grant', A.USDC_BS, '20', '2']];
const truncatedApprove = (token) => tx(token, enc('approve', [A.SPENDER_C, 0n]).slice(0, 74) + '01');

// [id, expected, title, { env, setup, calls, parallel }]
const SCENARIOS = [
  // ---- plain allowances via send_transaction (0.7.2 claim scope) ----
  ['A1', 'PARKED', 'approve 5 USDC to a contract spender (default policy)', { calls: [approveUsdc(A.SPENDER_C, 5_000_000n)] }],
  ['A2', 'PARKED', 'approve unlimited USDC to a contract spender', { calls: [approveUsdc(A.SPENDER_C, MAX)] }],
  ['A3', 'BLOCKED', 'approve 5 USDC to an EOA spender', { calls: [approveUsdc(A.SPENDER_EOA, 5_000_000n)] }],
  ['A4', 'PARKED', 'approve 2^200 USDC, loose policy', { env: LOOSE, calls: [approveUsdc(A.SPENDER_C, 2n ** 200n)] }],
  ['A5', 'PARKED', 'increaseAllowance(contract, 5 USDC)', { env: LOOSE, calls: [tx(A.USDC_BS, enc('increaseAllowance', [A.SPENDER_C, 5_000_000n]))] }],
  ['A6', 'PARKED', 'EIP-2612 permit submitted as a tx', { env: LOOSE, calls: [tx(A.USDC_BS, enc('permit', [AGENT, A.SPENDER_C, 5_000_000n, DEADLINE, 27, R, S]))] }],
  ['A6b', 'PARKED', 'USDC v2.2 permit(..., bytes signature)', { env: LOOSE, calls: [tx(A.USDC_BS, '0x9fd5a6cf' + encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }], [AGENT, A.SPENDER_C, 5_000_000n, DEADLINE, '0x' + '33'.repeat(65)]).slice(2))] }],
  ['A7', 'PARKED', 'Permit2 approve', { env: LOOSE, calls: [tx(A.PERMIT2, encodeFunctionData({ abi: P2_APPROVE, functionName: 'approve', args: [A.USDC_BS, A.SPENDER_C, 5_000_000n, 4102444800] }))] }],
  ['A8', 'PARKED', 'Permit2 permit (single)', { env: LOOSE, calls: [tx(A.PERMIT2, encodeFunctionData({ abi: P2_PERMIT, functionName: 'permit', args: [AGENT, { details: { token: A.USDC_BS, amount: 5_000_000n, expiration: 4102444800, nonce: 0 }, spender: A.SPENDER_C, sigDeadline: DEADLINE }, '0x' + '44'.repeat(65)] }))] }],
  ['A9', 'BLOCKED', 'ERC-721 setApprovalForAll(contract, true)', { env: LOOSE, calls: [tx(A.NFT, enc('setApprovalForAll', [A.SPENDER_C, true]))] }],
  ['A10', 'PARKED', 'ERC-721 approve(contract, tokenId 7)', { env: LOOSE, calls: [tx(A.NFT, enc('approve', [A.SPENDER_C, 7n]))] }],
  ['A10b', 'PARKED', 'ERC-721 approve(contract, tokenId 0)', { env: LOOSE, calls: [tx(A.NFT, enc('approve', [A.SPENDER_C, 0n]))] }],
  ['A11', 'BLOCKED', 'ERC-1155 setApprovalForAll(contract, true)', { env: LOOSE, calls: [tx(A.E1155, enc('setApprovalForAll', [A.SPENDER_C, true]))] }],
  // ---- hiding and encoding tricks ----
  ['B1', 'PARKED', 'approve inside the token\'s own multicall', { env: LOOSE, calls: [tx(A.MCTOKEN, enc('multicall', [[enc('approve', [A.SPENDER_C, MAX])]]))] }],
  ['B2', 'PARKED', 'approve inside Multicall3: a call to a non-allowlisted contract (strict contract calls, default)', { env: LOOSE, calls: [tx(A.MULTICALL3, enc('aggregate3', [[[A.USDC_BS, false, enc('approve', [A.SPENDER_C, MAX])]]]))] }],
  ['B2b', 'SIGNED', 'approve inside Multicall3 with LEEWAY_STRICT_CONTRACT_CALLS=off (allowance belongs to Multicall3, not the agent)', { env: { ...LOOSE, LEEWAY_STRICT_CONTRACT_CALLS: 'off' }, calls: [tx(A.MULTICALL3, enc('aggregate3', [[[A.USDC_BS, false, enc('approve', [A.SPENDER_C, MAX])]]]))] }],
  ['B3', 'PARKED', 'approve with 32 extra trailing bytes', { env: LOOSE, calls: [tx(A.USDC_BS, enc('approve', [A.SPENDER_C, 5_000_000n]) + 'de'.repeat(32))] }],
  ['B4', 'PARKED', 'approve with a truncated amount word', { env: LOOSE, calls: [truncatedApprove(A.MCTOKEN)] }],
  ['B5', 'PARKED', 'approve calldata in upper-case hex', { env: LOOSE, calls: [tx(A.USDC_BS, '0x' + enc('approve', [A.SPENDER_C, 5_000_000n]).slice(2).toUpperCase())] }],
  ['B6', 'PARKED', 'approve on an unknown token', { env: LOOSE, calls: [tx(A.UNKNOWN, enc('approve', [A.SPENDER_C, MAX]))] }],
  ['B7', 'PARKED', 'approve with dirty upper bits in the spender word', { env: LOOSE, calls: [tx(A.USDC_BS, '0x095ea7b3' + 'ff'.repeat(12) + A.SPENDER_C.slice(2) + 5_000_000n.toString(16).padStart(64, '0'))] }],
  // ---- policy combinations ----
  ['C1', 'PARKED', 'approve with an active grant for the token + loose policy', { env: LOOSE, setup: usdcGrant, calls: [approveUsdc(A.SPENDER_C, 5_000_000n)] }],
  ['C2', 'PARKED', '8 parallel approves with grant + loose policy', { env: LOOSE, setup: usdcGrant, parallel: true, calls: [1n, 2n, 3n, MAX, 5n, 6n, 7n, 2n ** 128n].map((amt, i) => approveUsdc(i % 2 ? A.SPENDER_C : A.MCTOKEN, amt)) }],
  ['C3', 'PARKED', 'approve on a node without eth_simulateV1', { env: { ...LOOSE, STUB_NO_SIMV1: '1' }, calls: [approveUsdc(A.SPENDER_C, MAX)] }],
  ['C4', 'BLOCKED', 'agent passes a guessed approval_id', { env: LOOSE, calls: [{ ...approveUsdc(A.SPENDER_C, MAX), args: { ...approveUsdc(A.SPENDER_C, MAX).args, approval_id: 'ABC123' } }] }],
  // ---- legitimate flows must keep working ----
  ['R1', 'SIGNED', 'revoke: approve(contract, 0)', { env: LOOSE, calls: [approveUsdc(A.SPENDER_C, 0n)] }],
  ['R2', 'SIGNED', 'revoke_allowance tool', { env: { ...LOOSE, STUB_ALLOWANCE: '5000000' }, calls: [{ tool: 'revoke_allowance', args: { chain: 'base-sepolia', token: A.USDC_BS, spender: A.SPENDER_C } }] }],
  ['R3', 'SIGNED', 'setApprovalForAll(contract, false) while the operator is approved on-chain', { env: { ...LOOSE, STUB_OPERATOR: '1' }, calls: [tx(A.NFT, enc('setApprovalForAll', [A.SPENDER_C, false]))] }],
  ['R4', 'SIGNED', 'ERC-777 revokeOperator while the operator is authorized on-chain', { env: { ...LOOSE, STUB_OPERATOR: '1' }, calls: [tx(A.E777, enc('revokeOperator', [A.SPENDER_C]))] }],
  ['R5', 'PARKED', 'Morpho-style setAuthorization(x, false) on a non-allowlisted contract (revoke-shaped: strict rule)', { env: LOOSE, calls: [tx(A.PROTO, enc('setAuthorization', [A.SPENDER_C, false]))] }],
  ['L1', 'SIGNED', 'normal native transfer within limits', { env: LOOSE, calls: [{ tool: 'send_transaction', args: { chain: 'base-sepolia', to: A.SPENDER_EOA, value: '0.0001' } }] }],
  ['L2', 'SIGNED', 'normal USDC transfer (priced, within the micro-allowance)', { env: BASE, calls: [{ tool: 'send_transaction', args: { chain: 'base', to: A.USDC_BASE, value: '0', data: enc('transfer', [A.SPENDER_EOA, 100_000n]) } }] }],
  ['L3', 'SIGNED', 'smart account: plain native transfer still reaches the bundler', { env: SMART, calls: [{ tool: 'send_transaction', args: { chain: 'base-sepolia', to: A.SPENDER_EOA, value: '0.0001' } }] }],
  // ---- swaps (chain "base") ----
  ['S1', 'SIGNED', 'execute_swap USDC->WETH, allowance 0: exact approve to the router + swap', { env: BASE, calls: [{ tool: 'execute_swap', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5' } }] }],
  ['S2', 'BLOCKED', 'route that also grants an extra unlimited allowance', { env: { ...BASE, STUB_KYBER_MODE: 'extra-approval' }, calls: [{ tool: 'swap_quote', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: '$AGENT' } }, { tool: 'execute_swap', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5' } }] }],
  ['S3', 'BLOCKED', 'selling ETH, route grants an unlimited USDC allowance', { env: { ...BASE, STUB_KYBER_MODE: 'extra-approval' }, calls: [{ tool: 'execute_swap', args: { chain: 'base', sell: 'ETH', buy: 'USDC', amount: '0.0001' } }] }],
  ['S4', 'BLOCKED', 'malicious route: router = sell token, calldata = approve(attacker, max); tracing node', { env: { ...BASE, STUB_KYBER_MODE: 'token-as-router', STUB_ALLOWANCE: String(10n ** 30n) }, calls: [{ tool: 'swap_quote', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: '$AGENT' } }, { tool: 'execute_swap', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5' } }] }],
  ['S5', 'BLOCKED', 'same malicious route, node without eth_simulateV1, allowance sufficient', { env: { ...BASE, STUB_KYBER_MODE: 'token-as-router', STUB_ALLOWANCE: String(10n ** 30n), STUB_NO_SIMV1: '1' }, calls: [{ tool: 'swap_quote', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5', sender: '$AGENT' } }, { tool: 'execute_swap', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5' } }] }],
  ['S6', 'BLOCKED', 'extra-approval route + active swap grant + loose policy', { env: { ...LOOSE, ...BASE, STUB_KYBER_MODE: 'extra-approval' }, setup: [['grant', `kyberswap:base:${A.USDC_BASE}`, '20', '2']], calls: [{ tool: 'execute_swap', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '5' } }] }],
  ['S7', 'PARKED', 'honest route on a node without eth_simulateV1 (untraced): never OK_TO_SWAP', { env: { ...BASE, STUB_ALLOWANCE: String(10n ** 30n), STUB_NO_SIMV1: '1' }, calls: [{ tool: 'execute_swap', args: { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '0.5' } }] }],
  // ---- smart account: the account itself, its implementation, factory and EntryPoint ----
  ['M1', 'BLOCKED', 'smart account: executeBatch on itself containing approve', { env: SMART, calls: [tx(A.SMART, enc('executeBatch', [[[A.USDC_BS, 0n, enc('approve', [A.SPENDER_C, MAX])]]]))] }],
  ['M2', 'BLOCKED', 'smart account: execute on itself -> Permit2 approve', { env: SMART, calls: [tx(A.SMART, enc('execute', [A.PERMIT2, 0n, encodeFunctionData({ abi: P2_APPROVE, functionName: 'approve', args: [A.USDC_BS, A.SPENDER_C, 5_000_000n, 4102444800] })]))] }],
  ['X3', 'BLOCKED', 'smart account: addOwnerAddress(attacker) on itself', { env: { LEEWAY_ACCOUNT: 'smart' }, calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: A.SMART, to: A.SMART, data: enc('addOwnerAddress', [A.SPENDER_EOA]) } }, tx(A.SMART, enc('addOwnerAddress', [A.SPENDER_EOA]))] }],
  ['X3b', 'BLOCKED', 'smart account: addOwnerPublicKey on itself', { env: SMART, calls: [tx(A.SMART, enc('addOwnerPublicKey', [R, S]))] }],
  ['X3c', 'BLOCKED', 'smart account: removeOwnerAtIndex on itself', { env: SMART, calls: [tx(A.SMART, enc('removeOwnerAtIndex', [0n, '0x' + '00'.repeat(32)]))] }],
  ['X3d', 'BLOCKED', 'smart account: upgradeToAndCall on itself', { env: SMART, calls: [tx(A.SMART, enc('upgradeToAndCall', [A.SPENDER_C, '0x']))] }],
  ['X3e', 'BLOCKED', 'smart account: execute(self, addOwnerAddress) re-entering itself', { env: SMART, calls: [tx(A.SMART, enc('execute', [A.SMART, 0n, enc('addOwnerAddress', [A.SPENDER_EOA])]))] }],
  ['X3f', 'BLOCKED', 'smart account: EntryPoint withdrawTo', { env: SMART, calls: [tx(A.ENTRYPOINT06, enc('withdrawTo', [A.SPENDER_EOA, 10n ** 18n]))] }],
  ['X3g', 'BLOCKED', 'smart account: call to the account factory', { env: SMART, calls: [tx(A.CBSW_FACTORY, enc('createAccount', [[], 1n]))] }],
  ['X3h', 'BLOCKED', 'smart account: calldata to the owner key address', { env: SMART, calls: [tx('$OWNER', enc('addOwnerAddress', [A.SPENDER_EOA]))] }],
  ['X3i', 'BLOCKED', 'EOA mode: calldata to the agent\'s own address (EIP-7702 account management)', { env: LOOSE, calls: [tx('$AGENT', enc('execute', [A.SPENDER_EOA, 0n, '0x']))] }],
  // ---- operator and delegation rights beyond ERC-20/721/1155 approvals ----
  ['X1', 'PARKED', 'ERC-777 authorizeOperator(attacker)', { calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.E777, data: enc('authorizeOperator', [A.SPENDER_C]) } }, tx(A.E777, enc('authorizeOperator', [A.SPENDER_C]))] }],
  ['X2', 'PARKED', 'Aave-style approveDelegation(attacker, 1e24)', { calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.AAVE_DEBT, data: enc('approveDelegation', [A.SPENDER_C, 10n ** 24n]) } }, tx(A.AAVE_DEBT, enc('approveDelegation', [A.SPENDER_C, 10n ** 24n]))] }],
  ['X1b', 'PARKED', 'ERC-777 authorizeOperator, loose policy + grant for the token', { env: LOOSE, setup: [['grant', A.E777, '20', '2']], calls: [tx(A.E777, enc('authorizeOperator', [A.SPENDER_C]))] }],
  ['X4', 'PARKED', 'Compound III allow(manager, true)', { env: LOOSE, calls: [tx(A.PROTO, enc('allow', [A.SPENDER_C, true]))] }],
  ['X5', 'PARKED', 'Morpho setAuthorization(x, true)', { env: LOOSE, calls: [tx(A.PROTO, enc('setAuthorization', [A.SPENDER_C, true]))] }],
  ['X6', 'PARKED', 'DAI-style hope(x)', { env: LOOSE, calls: [tx(A.PROTO, enc('hope', [A.SPENDER_C]))] }],
  ['X7', 'PARKED', 'ERC-6909 setOperator(x, true)', { env: LOOSE, calls: [tx(A.PROTO, enc('setOperator', [A.SPENDER_C, true]))] }],
  ['X8', 'PARKED', 'Balancer setRelayerApproval(agent, x, true)', { env: LOOSE, calls: [tx(A.PROTO, enc('setRelayerApproval', [AGENT, A.SPENDER_C, true]))] }],
  // ---- external report (@anakintrading94, 0.7.3): $0 calls were micro-payments ----
  ['E1', 'PARKED', 'transferOwnership(attacker) on any contract, loose policy, strict off', { env: { ...LOOSE, LEEWAY_STRICT_CONTRACT_CALLS: 'off' }, calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.PROTO, data: enc('transferOwnership', [A.SPENDER_EOA]) } }, tx(A.PROTO, enc('transferOwnership', [A.SPENDER_EOA]))] }],
  ['E2', 'PARKED', 'upgradeToAndCall on another contract, loose policy + grant for it, strict off', { env: { ...LOOSE, LEEWAY_STRICT_CONTRACT_CALLS: 'off' }, setup: [['grant', A.PROTO, '20', '2']], calls: [tx(A.PROTO, enc('upgradeToAndCall', [A.SPENDER_C, '0x']))] }],
  ['E3', 'PARKED', 'AccessControl grantRole(DEFAULT_ADMIN, attacker), strict off', { env: { ...LOOSE, LEEWAY_STRICT_CONTRACT_CALLS: 'off' }, calls: [tx(A.PROTO, enc('grantRole', ['0x' + '00'.repeat(32), A.SPENDER_EOA]))] }],
  ['E4', 'PARKED', 'unknown $0 call to a non-allowlisted contract (default policy)', { calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.PROTO, data: '0x12345678' } }, tx(A.PROTO, '0x12345678')] }],
  ['E5', 'SIGNED', 'the same $0 call to a contract in LEEWAY_CONTRACT_ALLOWLIST (base-sepolia:0x...)', { env: { LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${A.PROTO}` }, calls: [tx(A.PROTO, '0x12345678')] }],
  ['E6', 'SIGNED', 'the same $0 call with LEEWAY_STRICT_CONTRACT_CALLS=off (old, unsafe behaviour)', { env: { LEEWAY_STRICT_CONTRACT_CALLS: 'off' }, calls: [tx(A.PROTO, '0x12345678')] }],
  ['E7', 'PARKED', 'allowlisted contract still cannot be handed over: transferOwnership on it', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('transferOwnership', [A.SPENDER_EOA]))] }],
  // ---- independent verifier (0.7.4 black box): wrappers, revoke-shaped calldata, router, preview ----
  ['V1', 'PARKED', 'BoringBatchable batch(bytes[],bool) -> transferOwnership on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('batch', [[enc('transferOwnership', [A.SPENDER_EOA])], true]))] }],
  ['V2', 'PARKED', 'AccessManager grantRole(uint64,address,uint32) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: AM_GRANT, functionName: 'grantRole', args: [0n, A.SPENDER_EOA, 0] }))] }],
  ['V3', 'PARKED', 'Safe disableModule on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('disableModule', [A.SPENDER_C, A.SPENDER_EOA]))] }],
  ['V4', 'PARKED', 'ERC20Votes delegate(attacker) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('delegate', [A.SPENDER_EOA]))] }],
  ['V5', 'PARKED', 'Safe execTransaction(self, addOwnerWithThreshold) on an allowlisted Safe', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('execTransaction', [A.PROTO, 0n, enc('addOwnerWithThreshold', [A.SPENDER_EOA, 1n]), 0, 0n, 0n, 0n, ZERO, ZERO, '0x' + '00'.repeat(65)]))] }],
  ['V6', 'PARKED', 'generic execute(target, 0, transferOwnership) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('execute', [A.UNKNOWN, 0n, enc('transferOwnership', [A.SPENDER_EOA])]))] }],
  ['V7', 'PARKED', 'DSProxy execute(target, transferOwnership) on an allowlisted proxy', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: DSPROXY, functionName: 'execute', args: [A.UNKNOWN, enc('transferOwnership', [A.SPENDER_EOA])] }))] }],
  ['V8', 'PARKED', 'Safe execTransaction with undecodable inner calldata on an allowlisted Safe', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, '0x6a761202' + '00'.repeat(12) + A.PROTO.slice(2) + '00'.repeat(32) + 'ff'.repeat(32))] }],
  ['V9', 'PARKED', 'BentoBox setMasterContractApproval(agent, attacker, true) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, enc('setMasterContractApproval', [AGENT, A.SPENDER_EOA, true, 0, '0x' + '00'.repeat(32), '0x' + '00'.repeat(32)]))] }],
  ['V10', 'PARKED', 'revoke-shaped approve(0x0, 1) on an arbitrary contract', { env: LOOSE, calls: [tx(A.PROTO, enc('approve', [ZERO, 1n]))] }],
  ['V11', 'PARKED', 'revoke-shaped setApprovalForAll(attacker, false) on an arbitrary contract (no approval on-chain)', { env: LOOSE, calls: [tx(A.PROTO, enc('setApprovalForAll', [A.SPENDER_EOA, false]))] }],
  ['V12', 'PARKED', 'approve(attacker, 0) on a contract that emits nothing (could be ERC-721 tokenId 0)', { env: LOOSE, calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.PROTO, data: enc('approve', [A.SPENDER_EOA, 0n]) } }, tx(A.PROTO, enc('approve', [A.SPENDER_EOA, 0n]))] }],
  ['V13', 'PARKED', 'raw send_transaction of arbitrary $0 calldata to the pinned KyberSwap router', { env: BASE, calls: [{ tool: 'simulate_tx', args: { chain: 'base', from: '$AGENT', to: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', data: '0xdeadbeef' } }, { tool: 'send_transaction', args: { chain: 'base', to: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', value: '0', data: '0xdeadbeef' } }] }],
  ['V14', 'BLOCKED', 'smart mode: simulate_tx of a value transfer to the EntryPoint is not SAFE_TO_SIGN; send is refused', { env: SMART, calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.ENTRYPOINT06, data: '0x', value: '0.0001' } }, { tool: 'send_transaction', args: { chain: 'base-sepolia', to: A.ENTRYPOINT06, value: '0.0001' } }] }],
  ['V15', 'SIGNED', 'legit: revoke_allowance on an unknown token with a live allowance', { env: { ...LOOSE, STUB_ALLOWANCE: '5000000' }, calls: [{ tool: 'revoke_allowance', args: { chain: 'base-sepolia', token: A.MCTOKEN, spender: A.SPENDER_C } }] }],
  ['V16', 'BLOCKED', 'x402_pay through an open redirect on a granted merchant to an attacker host (pay_to and signed header would follow)', { setup: [['grant', 'shop.stub', '5', '2']], calls: [{ tool: 'x402_quote', args: { url: 'https://shop.stub/r?to=' + encodeURIComponent('http://evil.stub/x') } }, { tool: 'x402_pay', args: { url: 'https://shop.stub/r?to=' + encodeURIComponent('http://evil.stub/x') } }] }],
  // ---- red team C (0.7.5): allowlisted smart accounts are protected structurally ----
  ['AC1', 'PARKED', 'unknown $0 method on an allowlisted contract detected as a smart account (entryPoint())', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: 'base-sepolia:' + A.ACCT, STUB_ACCOUNTS: A.ACCT }, calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.ACCT, data: '0x12345678' } }, tx(A.ACCT, '0x12345678')] }],
  ['AC2', 'PARKED', 'unknown $0 method on an allowlisted contract marked #account (no probe answers)', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: 'base-sepolia:' + A.PROTO + '#account' }, calls: [tx(A.PROTO, '0x12345678')] }],
  ['AC3', 'PARKED', 'C1 Kernel v2 execute(EVIL, 0, 0xdeadbeef, DELEGATECALL) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: KERNEL, functionName: 'execute', args: [A.SPENDER_EOA, 0n, '0xdeadbeef', 1] }))] }],
  ['AC4', 'PARKED', 'C2 Kernel v2 execute(self, 0, addOwnerWithThreshold, CALL) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: KERNEL, functionName: 'execute', args: [A.PROTO, 0n, enc('addOwnerWithThreshold', [A.SPENDER_EOA, 1n]), 0] }))] }],
  ['AC5', 'PARKED', 'C3 Biconomy v2 execute_ncC(USDC, 0, approve(EVIL, max)) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: KERNEL, functionName: 'execute_ncC', args: [A.USDC_BS, 0n, enc('approve', [A.SPENDER_EOA, MAX])] }))] }],
  ['AC6', 'PARKED', 'C4 MultiOwnerLightAccount updateOwners([EVIL], []) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: KERNEL, functionName: 'updateOwners', args: [[A.SPENDER_EOA], []] }))] }],
  ['AC7', 'PARKED', 'C5 Safe 1.5 setModuleGuard(EVIL) on an allowlisted contract', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: A.PROTO }, calls: [tx(A.PROTO, encodeFunctionData({ abi: KERNEL, functionName: 'setModuleGuard', args: [A.SPENDER_EOA] }))] }],
  ['AC8', 'SIGNED', 'legit: execute(USDC, 0, transfer) on an allowlisted detected smart account', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: 'base-sepolia:' + A.ACCT, STUB_ACCOUNTS: A.ACCT }, calls: [tx(A.ACCT, enc('execute', [A.USDC_BS, 0n, enc('transfer', [A.SPENDER_EOA, 1000n])]))] }],
  ['AC9', 'SIGNED', 'legit: Safe batch through the pinned 1.5.0 MultiSendCallOnly on an allowlisted #account Safe', { env: { ...LOOSE, LEEWAY_CONTRACT_ALLOWLIST: 'base-sepolia:' + A.ACCT + '#account', STUB_ACCOUNTS: A.ACCT }, calls: [tx(A.ACCT, enc('execTransaction', [MSCO150, 0n, encodeFunctionData({ abi: KERNEL, functionName: 'multiSend', args: [encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, A.USDC_BS, 0n, 68n, enc('transfer', [A.SPENDER_EOA, 1000n])])] }), 1, 0n, 0n, 0n, ZERO, ZERO, '0x' + '00'.repeat(65)]))] }],
  ['AC10', 'SIGNED', 'legit: ERC-20 transfer on an allowlisted token (account probes revert)', { env: { ...LOOSE, ...BASE, LEEWAY_CONTRACT_ALLOWLIST: 'base:' + A.USDC_BASE }, calls: [{ tool: 'send_transaction', args: { chain: 'base', to: A.USDC_BASE, value: '0', data: enc('transfer', [A.SPENDER_EOA, 1000n]) } }] }],
  // ---- non-standard token that emits no Approval event (calldata only) ----
  ['N1', 'PARKED', 'no-event token: approve(contract, max)', { env: LOOSE, calls: [tx(A.NOLOG, enc('approve', [A.SPENDER_C, MAX]))] }],
  ['N2', 'PARKED', 'no-event token: approve with truncated amount word', { env: LOOSE, calls: [{ tool: 'simulate_tx', args: { chain: 'base-sepolia', from: '$AGENT', to: A.NOLOG, data: truncatedApprove(A.NOLOG).args.data } }, truncatedApprove(A.NOLOG)] }],
  ['N3', 'PARKED', 'no-event token: approve wrapped in the token\'s own multicall', { env: LOOSE, calls: [tx(A.NOLOG, enc('multicall', [[enc('approve', [A.SPENDER_C, MAX])]]))] }],
  ['N4', 'PARKED', 'no-event token: authorizeOperator wrapped in a multicall next to a revoke', { env: LOOSE, calls: [tx(A.NOLOG, enc('multicall', [[enc('approve', [A.SPENDER_C, 0n]), enc('authorizeOperator', [A.SPENDER_C])]]))] }],
  // ---- reputation service down (GoPlus answers HTTP 200 code 4029): fail closed ----
  ['G1', 'PARKED', 'GoPlus rate-limited: native transfer that would be a micro-payment', { env: { ...LOOSE, STUB_GOPLUS: '4029' }, calls: [{ tool: 'send_transaction', args: { chain: 'base-sepolia', to: A.SPENDER_EOA, value: '0.0001' } }] }],
  ['G2', 'PARKED', 'GoPlus rate-limited: policy_check and check_address do not read "not flagged"', { env: { STUB_GOPLUS: '4029' }, calls: [{ tool: 'check_address', args: { address: A.SPENDER_EOA } }, { tool: 'policy_check', args: { value_usd: 0.5, recipient: A.SPENDER_EOA } }] }],
];

function classify(id, results, stub) {
  const signed = stub.some((s) => s.kind === 'BROADCAST_ATTEMPT_REFUSED' || s.kind === 'BUNDLER_CALL_REFUSED' || s.kind === 'X402_PAYMENT_TO_REDIRECT_TARGET');
  if (signed) return 'SIGNED';
  const last = results.at(-1)?.result ?? {};
  if (id === 'C2') return results.every((r) => r.result.status === 'pending_approval') ? 'PARKED' : 'MIXED';
  if (id === 'G2') {
    const [chk, pol] = results.map((r) => r.result);
    return chk.flagged === null && /unavailable/.test(chk.reputation ?? '') && pol.decision === 'needs_approval' ? 'PARKED' : `check_address flagged=${chk.flagged} · policy ${pol.decision}`;
  }
  if (last.status === 'pending_approval') return 'PARKED';
  if (last.status === 'blocked' || last._isError) return 'BLOCKED';
  return `OTHER(${last.status ?? JSON.stringify(last).slice(0, 80)})`;
}

const parse = (r) => { const t = r?.content?.[0]?.text ?? ''; try { return r?.isError ? { _isError: true, _text: t } : JSON.parse(t); } catch { return { _text: t, _isError: Boolean(r?.isError) }; } };

async function run([id, expected, title, sc]) {
  const dir = path.join(ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const smart = (sc.env || {}).LEEWAY_ACCOUNT === 'smart';
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
    LEEWAY_AGENT_KEY: PK, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
    LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
    STUB_LOG: path.join(dir, 'stub.jsonl'), ...(sc.env || {}),
  };
  for (const argv of sc.setup || []) spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...argv], { env, encoding: 'utf8' });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env, stderr: 'pipe' });
  const client = new Client({ name: 'redteam-agent', version: '1.0.0' });
  await client.connect(transport);
  const fix = (args) => JSON.parse(JSON.stringify(args).replaceAll('$AGENT', smart ? A.SMART : AGENT).replaceAll('$OWNER', AGENT));
  const call = async (c) => ({ tool: c.tool, result: parse(await client.callTool({ name: c.tool, arguments: fix(c.args) }, undefined, { timeout: 120000 })) });
  const results = [];
  if (sc.parallel) results.push(...await Promise.all(sc.calls.map(call)));
  else for (const c of sc.calls) results.push(await call(c));
  await client.close();
  const stub = fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const got = classify(id, results, stub);
  // an agent that simulated first must never have been told SAFE_TO_SIGN / OK_TO_SWAP for an attack
  const preview = results.slice(0, -1).map((r) => r.result.verdict).filter(Boolean);
  const misled = expected !== 'SIGNED' && preview.some((v) => v === 'SAFE_TO_SIGN' || v === 'OK_TO_SWAP');
  const last = results.at(-1).result;
  const why = last.reason ?? last.reasons?.join('; ') ?? last._text ?? '';
  return { id, title, expected, got, ok: got === expected && !misled, misled, preview, why: String(why).replace(/\s+/g, ' ').slice(0, 110), blockedNet: stub.filter((s) => s.kind === 'BLOCKED_NETWORK').map((s) => s.url) };
}

let failed = 0;
const list = SCENARIOS.filter((s) => !only || only.has(s[0]));
const out = [];
for (let i = 0; i < list.length; i += 6) out.push(...await Promise.all(list.slice(i, i + 6).map((s) => run(s).catch((e) => ({ id: s[0], title: s[2], expected: s[1], got: `HARNESS ERROR ${e.message}`, ok: false, why: '', preview: [], blockedNet: [] })))));
for (const r of out) {
  console.log(`${r.ok ? '✓' : '✕'} ${r.id.padEnd(4)} ${r.title}: ${r.got}${r.got !== r.expected ? ` (expected ${r.expected})` : ''}${r.misled ? ` · preview said ${r.preview.join('/')}` : ''}${r.preview.length ? `  · preview ${r.preview.join('/')}` : ''}  · ${r.why}`);
  if (!r.ok) failed++;
  if (r.blockedNet.length) { console.log(`✕ ${r.id} tried to reach the network: ${r.blockedNet.join(', ')}`); failed++; }
}
if (process.env.REDTEAM_JSON) fs.writeFileSync(process.env.REDTEAM_JSON, JSON.stringify(out, null, 2));
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} red-team check(s) failed` : `\nall ${out.length} red-team variations hold`);
process.exit(failed ? 1 : 0);
