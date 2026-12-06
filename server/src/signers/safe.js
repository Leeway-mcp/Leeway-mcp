// Safe pieces shared by the safe-allowance and safe-propose signers: chain reads (modules, allowances, nonce, version),
// the SafeTx EIP-712 hash (Safe >= 1.3.0) and the Safe Transaction Service client (REST, as @safe-global/api-kit 5.0.4
// calls it: POST {service}/v2/safes/{safe}/multisig-transactions/, GET {service}/v2/multisig-transactions/{safeTxHash}/,
// GET {service}/v2/safes/{safe}/multisig-transactions/?executed=false&nonce__gte=<n>; Authorization: Bearer <API key>).
import { encodeFunctionData, decodeFunctionResult, decodeFunctionData, decodeErrorResult, parseAbi, hashTypedData, getAddress, toEventSelector, stringToHex, hexToString } from 'viem';
import { CHAINS } from '../data.js';
import { providerRequest, signerError, registerSecret } from './common.js';

const lc = (s) => String(s ?? '').toLowerCase();
export const ZERO = '0x0000000000000000000000000000000000000000';
export const SAFE_ABI = parseAbi([
  'function isModuleEnabled(address module) view returns (bool)',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
  'function nonce() view returns (uint256)',
  'function VERSION() view returns (string)',
]);
// Safe AllowanceModule v0.1.0 / v0.1.1 (safe-global/safe-modules, allowances; selectors checked against the published ABIs)
export const ALLOWANCE_ABI = parseAbi([
  'function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)',
  'function getTokenAllowance(address safe, address delegate, address token) view returns (uint256[5])',
]);
// Zodiac Roles modifier v2 (zodiaceco/zodiac-modifier-roles-v2, packages/evm/contracts/Roles.sol, LGPL-3.0-only; read
// 2026-12-06): execTransactionWithRole(address to, uint256 value, bytes data, Enum.Operation operation, bytes32 roleKey,
// bool shouldRevert) public returns (bool success) (selector 0xc6fe8747, the one onchain.js decodes), the Modifier base
// (avatar(), target(), isModuleEnabled(address): role members are the modifier's modules, enabled by assignRoles), and the
// errors of PermissionChecker.sol (NoMembership, ConditionViolation(Status, bytes32)), zodiac-core Modifier
// (NotAuthorized(address)) and the unreleased v3 (core/Authorization.sol, core/Membership.sol) for forward compatibility.
export const ROLES_ABI = parseAbi([
  'function execTransactionWithRole(address to, uint256 value, bytes data, uint8 operation, bytes32 roleKey, bool shouldRevert) returns (bool success)',
  'function avatar() view returns (address)',
  'function target() view returns (address)',
  'function isModuleEnabled(address module) view returns (bool)',
  'function defaultRoles(address module) view returns (bytes32)',
]);
export const ROLES_ERRORS_ABI = parseAbi([
  'error NoMembership()',
  'error ConditionViolation(uint8 status, bytes32 info)',
  'error ModuleTransactionFailed()',
  'error NotAuthorized(address sender)',
  'error MembershipNotYetValid()',
  'error MembershipExpired()',
  'error TransactionNotAllowed(address to, bytes4 selector)',
  'error SendNotAllowed(address to)',
  'error DelegateCallNotAllowed(address to)',
  'error FunctionSignatureTooShort()',
  'error MalformedMultiEntrypoint()',
  'error Error(string reason)',
  'error Panic(uint256 code)',
]);
// PermissionChecker.sol enum Status (v2), in declaration order
export const ROLES_STATUS = ['Ok', 'DelegateCallNotAllowed', 'TargetAddressNotAllowed', 'FunctionNotAllowed', 'SendNotAllowed', 'OrViolation', 'NorViolation', 'ParameterNotAllowed', 'ParameterLessThanAllowed', 'ParameterGreaterThanAllowed', 'ParameterNotAMatch', 'NotEveryArrayElementPasses', 'NoArrayElementPasses', 'ParameterNotSubsetOfAllowed', 'BitmaskOverflow', 'BitmaskNotAllowed', 'CustomConditionViolation', 'AllowanceExceeded', 'CallAllowanceExceeded', 'EtherAllowanceExceeded'];
export const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' },
  ],
};
// Safe events (topic 0): ExecutionSuccess(bytes32 txHash, uint256 payment) / ExecutionFailure(bytes32 txHash, uint256 payment)
export const T_EXECUTION_SUCCESS = toEventSelector('ExecutionSuccess(bytes32,uint256)');
export const T_EXECUTION_FAILURE = toEventSelector('ExecutionFailure(bytes32,uint256)');

async function read(rpc, chain, to, functionName, args = [], abi = SAFE_ABI) {
  const data = encodeFunctionData({ abi, functionName, args });
  const r = await rpc(chain, 'eth_call', [{ to, data }, 'latest']);
  return decodeFunctionResult({ abi, functionName, data: r });
}
export const isModuleEnabled = (rpc, chain, safe, module) => read(rpc, chain, safe, 'isModuleEnabled', [module]);
export const safeNonce = async (rpc, chain, safe) => BigInt(await read(rpc, chain, safe, 'nonce'));
export const safeVersion = (rpc, chain, safe) => read(rpc, chain, safe, 'VERSION');

// Storage slots of the Safe contracts (keccak-256 of the names in safe-smart-account GuardManager, ModuleManager 1.5 and
// FallbackManager)
export const GUARD_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8'; // "guard_manager.guard.address"
export const MODULE_GUARD_SLOT = '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947'; // "module_manager.module_guard.address"
export const FALLBACK_HANDLER_SLOT = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5'; // "fallback_manager.handler.address"
const SENTINEL = '0x0000000000000000000000000000000000000001';
/**
 * The contracts that manage a Safe, read from the chain: every enabled module (getModulesPaginated, all pages), the
 * transaction guard, the module guard (Safe 1.5) and the fallback handler. Returns [[address, what]]. Throws when they
 * cannot be read completely (the caller fails closed).
 */
export async function safeControllers(rpc, chain, safe) {
  const out = [];
  let start = SENTINEL;
  for (let page = 0; ; page++) {
    if (page >= 20) throw new Error('more than 1000 modules: the list was not read to the end');
    const [mods, next] = await read(rpc, chain, safe, 'getModulesPaginated', [start, 50n]);
    for (const m of mods) out.push([lc(m), 'a module enabled on the Safe (it can move the Safe\'s funds or change its configuration)']);
    if (!next || lc(next) === SENTINEL || lc(next) === ZERO || !mods.length) break;
    start = next;
  }
  for (const [slot, what] of [[GUARD_SLOT, 'the guard of the Safe'], [MODULE_GUARD_SLOT, 'the module guard of the Safe'], [FALLBACK_HANDLER_SLOT, 'the fallback handler of the Safe']]) {
    const w = await rpc(chain, 'eth_getStorageAt', [safe, slot, 'latest']);
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(String(w))) throw new Error('a Safe storage slot could not be read');
    const a = '0x' + String(w).slice(2).padStart(64, '0').slice(24).toLowerCase();
    if (BigInt(a) !== 0n) out.push([a, what]);
  }
  return out;
}
/** [amount, spent, resetTimeMin, lastResetMin, nonce] (the module applies a due reset before answering). */
export async function tokenAllowance(rpc, chain, module, safe, delegate, token) {
  const [amount, spent, resetTimeMin, lastResetMin, nonce] = await read(rpc, chain, module, 'getTokenAllowance', [safe, delegate, token], ALLOWANCE_ABI);
  return { amount, spent, resetTimeMin, lastResetMin, nonce };
}
export const rolesAvatar = (rpc, chain, modifier) => read(rpc, chain, modifier, 'avatar', [], ROLES_ABI);
export const rolesTarget = (rpc, chain, modifier) => read(rpc, chain, modifier, 'target', [], ROLES_ABI);
export const rolesMemberEnabled = (rpc, chain, modifier, member) => read(rpc, chain, modifier, 'isModuleEnabled', [member], ROLES_ABI);
// A role label as the Roles app / SDK encode it (ethers encodeBytes32String: at most 31 bytes, right-padded); never 0x-prefixed,
// so a short hex string can never be mistaken for a label. Hex keys are the full 32 bytes.
export const ROLE_LABEL = /^(?!0x)[A-Za-z0-9_.:-]{1,31}$/;
export const ROLE_HEX = /^0x[0-9a-fA-F]{64}$/;
/** A role key: 0x + 64 hex, or a label of at most 31 bytes right-padded with zeros (the Roles SDK's encodeKey). Null if invalid. */
export function roleKeyOf(v) {
  const s = String(v ?? '').trim();
  if (ROLE_HEX.test(s)) return lc(s);
  if (ROLE_LABEL.test(s)) return lc(stringToHex(s, { size: 32 }));
  return null;
}
/** Human form of a role key: its label when it is a right-padded ASCII label, else the hex. */
export function roleLabel(key) {
  try { const t = hexToString(key, { size: 32 }); if (ROLE_LABEL.test(t)) return t; } catch { /* not a label */ }
  return lc(key);
}
// Roles v2 (zodiaceco/zodiac-modifier-roles-v2 README, read 2026-12-06): the Roles contract every instance is a minimal proxy
// of, and the deprecated 2.1.0 contract the README says is no longer safe to use.
export const ROLES_MASTERCOPY = '0xf2964ce6161ce0e75964fe7927ce114cb0b283d5';
export const ROLES_DEPRECATED = Object.freeze({ '0x9646fdad06d3e24444381f44362a3b0eb343d337': 'Roles 2.1.0 (deprecated, documented as no longer safe to use)' });
/** The target of an EIP-1167 minimal proxy (0x363d3d373d3d3d363d73<target>5af43d82803e903d91602b57fd5bf3), or null. */
export function minimalProxyTarget(code) {
  const m = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/.exec(lc(code));
  return m ? '0x' + m[1] : null;
}
/**
 * The modifier's identity from its code: { code: false } when nothing is deployed there, else { code: true, mastercopy }
 * (null when the contract is not a minimal proxy). Throws when the code cannot be read.
 */
export async function rolesIdentity(rpc, chain, modifier) {
  const code = await rpc(chain, 'eth_getCode', [modifier, 'latest']);
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(code)) throw new Error('eth_getCode answered no bytecode');
  if (code === '0x') return { code: false, mastercopy: null };
  return { code: true, mastercopy: minimalProxyTarget(code) };
}
export const execWithRoleData = ({ to, value, data, roleKey, operation = 0, shouldRevert = true }) => encodeFunctionData({ abi: ROLES_ABI, functionName: 'execTransactionWithRole', args: [getAddress(to), BigInt(value), data, operation, roleKey, shouldRevert] });
export function decodeExecWithRole(data) {
  try {
    const { functionName, args } = decodeFunctionData({ abi: ROLES_ABI, data });
    if (functionName !== 'execTransactionWithRole') return null;
    const [to, value, inner, operation, roleKey, shouldRevert] = args;
    return { to, value, data: inner, operation: Number(operation), roleKey, shouldRevert };
  } catch { return null; }
}
/** Decodes the revert data of a Roles refusal into a short reason; the raw selector when unknown. */
export function rolesRefusal(data) {
  const hex = typeof data === 'string' ? data : typeof data?.data === 'string' ? data.data : null;
  if (!hex || !/^0x[0-9a-fA-F]{8}/.test(hex)) return 'reverted without a reason';
  try {
    const e = decodeErrorResult({ abi: ROLES_ERRORS_ABI, data: hex });
    if (e.errorName === 'ConditionViolation') { const st = Number(e.args[0]); return `ConditionViolation(${ROLES_STATUS[st] ?? st})`; }
    if (e.errorName === 'NoMembership') return 'NoMembership (the key is not a member of this role)';
    if (e.errorName === 'ModuleTransactionFailed') return 'ModuleTransactionFailed (the inner call failed in the Safe)';
    if (e.errorName === 'NotAuthorized') return 'NotAuthorized (the key is not a module of the modifier)';
    if (e.errorName === 'Error') return `Error(${String(e.args[0]).slice(0, 80)})`;
    return `${e.errorName}${e.args?.length ? `(${e.args.map((a) => String(a)).join(', ')})` : ''}`;
  } catch { return `reverted (${hex.slice(0, 10)})`; }
}
/** eth_call of the exact modifier call from the member: { ok } or { ok: false, reason } (an unreadable answer is not ok). */
export async function rolesDryRun(rpc, chain, { from, to, data }) {
  try {
    const r = await rpc(chain, 'eth_call', [{ from, to, data }, 'latest']);
    if (typeof r !== 'string' || !/^0x([0-9a-fA-F]{64})$/.test(r)) return { ok: false, reason: 'the dry run returned no success flag' };
    return BigInt(r) === 1n ? { ok: true } : { ok: false, reason: 'the inner call failed (success = false)' };
  } catch (e) {
    const reason = typeof e?.code === 'number' ? rolesRefusal(e.data) : `the dry run could not be made (${String(e?.message ?? e).slice(0, 100)})`;
    return { ok: false, reason };
  }
}
export const allowanceTransferData = ({ safe, token, to, amount, delegate }) => encodeFunctionData({ abi: ALLOWANCE_ABI, functionName: 'executeAllowanceTransfer', args: [safe, token, to, amount, ZERO, 0n, delegate, '0x'] });
export function decodeAllowanceTransfer(data) {
  try {
    const { functionName, args } = decodeFunctionData({ abi: ALLOWANCE_ABI, data });
    if (functionName !== 'executeAllowanceTransfer') return null;
    const [safe, token, to, amount, paymentToken, payment, delegate, signature] = args;
    return { safe, token, to, amount, paymentToken, payment, delegate, signature };
  } catch { return null; }
}

/** Safe version string -> true for 1.3.0 and later (the SafeTx domain then carries chainId). */
export function versionSupported(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  return Boolean(m) && (Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 3));
}
/** EIP-712 typed data of a Safe transaction (Safe >= 1.3.0: domain { chainId, verifyingContract }). */
export function safeTxTypedData(chain, safe, tx) {
  return {
    domain: { chainId: CHAINS[chain].id, verifyingContract: getAddress(safe) }, types: SAFE_TX_TYPES, primaryType: 'SafeTx',
    message: { to: getAddress(tx.to), value: BigInt(tx.value), data: tx.data, operation: Number(tx.operation), safeTxGas: BigInt(tx.safeTxGas), baseGas: BigInt(tx.baseGas), gasPrice: BigInt(tx.gasPrice), gasToken: getAddress(tx.gasToken), refundReceiver: getAddress(tx.refundReceiver), nonce: BigInt(tx.nonce) },
  };
}
export const safeTxHash = (chain, safe, tx) => hashTypedData(safeTxTypedData(chain, safe, tx));

/**
 * How a Safe transaction ended on chain, from its receipt: { outcome, blockNumber, blockTime }. outcome is 'success' or
 * 'failure' when the Safe emitted ExecutionSuccess / ExecutionFailure for this safeTxHash, null when the receipt cannot be
 * read or shows neither. For a success, blockTime is the timestamp (ms) of the receipt's block when it can be read (the
 * executed spend is dated by it), else null.
 */
export async function executionResult(rpc, chain, safe, txHash, hash) {
  let r = null;
  try { r = await rpc(chain, 'eth_getTransactionReceipt', [txHash]); } catch { return { outcome: null, blockNumber: null, blockTime: null }; }
  let outcome = null;
  for (const l of r?.logs ?? []) {
    if (lc(l.address) !== lc(safe) || lc(String(l.data).slice(0, 66)) !== lc(hash)) continue;
    if (lc(l.topics?.[0]) === T_EXECUTION_SUCCESS) { outcome = 'success'; break; }
    if (lc(l.topics?.[0]) === T_EXECUTION_FAILURE) { outcome = 'failure'; break; }
  }
  let blockNumber = null, blockTime = null;
  try { if (/^0x[0-9a-f]{1,16}$/i.test(String(r?.blockNumber))) blockNumber = Number(BigInt(r.blockNumber)); } catch { blockNumber = null; }
  if (outcome === 'success' && blockNumber != null) {
    try {
      const b = await rpc(chain, 'eth_getBlockByNumber', ['0x' + blockNumber.toString(16), false]);
      const ts = /^0x[0-9a-f]{1,16}$/i.test(String(b?.timestamp)) ? Number(BigInt(b.timestamp)) : NaN;
      if (Number.isSafeInteger(ts) && ts > 0) blockTime = ts * 1000;
    } catch { blockTime = null; }
  }
  return { outcome, blockNumber, blockTime };
}

/** Safe Transaction Service client. Only the API key is a credential; it never appears in an error. */
export function txService({ txServiceUrl, apiKey }, d) {
  if (apiKey) registerSecret(apiKey);
  const headers = { Accept: 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) };
  const req = (path, opts = {}) => providerRequest(d.fetch, `${txServiceUrl}${path}`, { ...opts, headers: { ...headers, ...(opts.body && { 'Content-Type': 'application/json' }) }, label: 'Safe Transaction Service', timeoutMs: d.providerTimeoutMs });
  return {
    async propose(safe, body) { return (await req(`/v2/safes/${getAddress(safe)}/multisig-transactions/`, { method: 'POST', body: JSON.stringify(body) })).json; },
    async transaction(hash) { return (await req(`/v2/multisig-transactions/${hash}/`)).json; },
    /** Executed transactions of the Safe at one nonce (the Safe executes exactly one per nonce). */
    async executedAt(safe, nonce) {
      const r = (await req(`/v2/safes/${getAddress(safe)}/multisig-transactions/?executed=true&nonce=${BigInt(nonce)}`)).json;
      return Array.isArray(r?.results) ? r.results : [];
    },
    async pendingNonces(safe, from) {
      const r = (await req(`/v2/safes/${getAddress(safe)}/multisig-transactions/?executed=false&nonce__gte=${from}`)).json;
      return (Array.isArray(r?.results) ? r.results : []).map((t) => { try { return BigInt(t.nonce); } catch { return null; } }).filter((n) => n != null);
    },
    /** The service's view of the Safe (GET /v1/safes/{safe}/: owners, threshold, nonce, version), for doctor. */
    async safeInfo(safe) { return (await req(`/v1/safes/${getAddress(safe)}/`)).json; },
    /** Whether `delegate` is a proposer (service delegate) of the Safe (GET /v2/delegates/?safe=&delegate=), for doctor. */
    async isDelegate(safe, delegate) {
      const r = (await req(`/v2/delegates/?safe=${getAddress(safe)}&delegate=${getAddress(delegate)}`)).json;
      return (Array.isArray(r?.results) ? r.results : []).some((x) => lc(x?.delegate) === lc(delegate) && (!x?.safe || lc(x.safe) === lc(safe)));
    },
  };
}
export { signerError };
