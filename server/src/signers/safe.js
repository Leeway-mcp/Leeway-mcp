// Safe pieces shared by the safe-allowance and safe-propose signers: chain reads (modules, allowances, nonce, version),
// the SafeTx EIP-712 hash (Safe >= 1.3.0) and the Safe Transaction Service client (REST, as @safe-global/api-kit 5.0.4
// calls it: POST {service}/v2/safes/{safe}/multisig-transactions/, GET {service}/v2/multisig-transactions/{safeTxHash}/,
// GET {service}/v2/safes/{safe}/multisig-transactions/?executed=false&nonce__gte=<n>; Authorization: Bearer <API key>).
import { encodeFunctionData, decodeFunctionResult, decodeFunctionData, parseAbi, hashTypedData, getAddress, toEventSelector } from 'viem';
import { CHAINS } from '../data.js';
import { providerRequest, signerError, registerSecret } from './common.js';

const lc = (s) => String(s ?? '').toLowerCase();
export const ZERO = '0x0000000000000000000000000000000000000000';
export const SAFE_ABI = parseAbi([
  'function isModuleEnabled(address module) view returns (bool)',
  'function nonce() view returns (uint256)',
  'function VERSION() view returns (string)',
]);
// Safe AllowanceModule v0.1.0 / v0.1.1 (safe-global/safe-modules, allowances; selectors checked against the published ABIs)
export const ALLOWANCE_ABI = parseAbi([
  'function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)',
  'function getTokenAllowance(address safe, address delegate, address token) view returns (uint256[5])',
]);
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
/** [amount, spent, resetTimeMin, lastResetMin, nonce] (the module applies a due reset before answering). */
export async function tokenAllowance(rpc, chain, module, safe, delegate, token) {
  const [amount, spent, resetTimeMin, lastResetMin, nonce] = await read(rpc, chain, module, 'getTokenAllowance', [safe, delegate, token], ALLOWANCE_ABI);
  return { amount, spent, resetTimeMin, lastResetMin, nonce };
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
  const req = (path, opts = {}) => providerRequest(d.fetch, `${txServiceUrl}${path}`, { ...opts, headers: { ...headers, ...(opts.body && { 'Content-Type': 'application/json' }) }, label: 'Safe Transaction Service' });
  return {
    async propose(safe, body) { return (await req(`/v2/safes/${getAddress(safe)}/multisig-transactions/`, { method: 'POST', body: JSON.stringify(body) })).json; },
    async transaction(hash) { return (await req(`/v2/multisig-transactions/${hash}/`)).json; },
    async pendingNonces(safe, from) {
      const r = (await req(`/v2/safes/${getAddress(safe)}/multisig-transactions/?executed=false&nonce__gte=${from}`)).json;
      return (Array.isArray(r?.results) ? r.results : []).map((t) => { try { return BigInt(t.nonce); } catch { return null; } }).filter((n) => n != null);
    },
  };
}
export { signerError };
