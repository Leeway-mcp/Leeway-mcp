// On-chain limits (0.8 spike): spend caps enforced by Coinbase's SpendPermissionManager instead of
// only by policy.js. Off by default; nothing in the MCP server imports this module. It is only
// loaded by `leeway-mcp onchain-limits ...` (src/onchainLimitsCli.js) and by its tests.
//
//   LEEWAY_ONCHAIN_LIMITS=spend-permissions   turn the prototype on (default: off)
//   LEEWAY_SP_FILE                            permission JSON (default ~/.leeway-mcp/spend-permission.json)
//
// Model: the OWNER's Coinbase Smart Wallet (account) holds the funds and has the manager as an owner.
// The agent key is only the `spender`: it can pull at most `allowance` of `token` per `period`
// between `start` and `end`, into its own address. It is never an owner of the account.
// Everything here is read-only or builds call data; nothing signs or sends.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAbi, encodeFunctionData, encodeAbiParameters, decodeErrorResult, hashTypedData, keccak256, toHex, getAddress, isAddress, parseUnits, formatUnits } from 'viem';

export const MODES = ['off', 'spend-permissions'];
export function onchainLimitsMode(env = process.env) {
  const v = String(env.LEEWAY_ONCHAIN_LIMITS ?? 'off').trim().toLowerCase();
  if (!v || v === 'off' || v === 'false' || v === '0') return 'off';
  if (v === 'spend-permissions') return 'spend-permissions';
  throw new Error(`LEEWAY_ONCHAIN_LIMITS="${v}" is not supported. Use one of: ${MODES.join(', ')}`);
}

// Same address on every supported chain (CREATE2, salt 0). Verified on Base Sepolia and Base:
// code deployed, eip712Domain(), SPEND_PERMISSION_TYPEHASH, selectors present. See docs/design/0.8-onchain-limits.md.
export const SPEND_PERMISSION_MANAGER = '0xf85210B21cC50302F477BA56686d2019dC9b67Ad';
export const PUBLIC_ERC6492_VALIDATOR = '0xcfCE48B757601F3f351CB6f434CB0517aEEE293D';
export const NATIVE_TOKEN = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'; // ERC-7528
export const SPEND_PERMISSION_TYPE = 'SpendPermission(address account,address spender,address token,uint160 allowance,uint48 period,uint48 start,uint48 end,uint256 salt,bytes extraData)';
export const SPEND_PERMISSION_TYPEHASH = keccak256(toHex(SPEND_PERMISSION_TYPE)); // 0xc9fa0f02…e2e4, equals the on-chain constant

export const SP_CHAINS = {
  'base-sepolia': { id: 84532, rpc: 'https://base-sepolia-rpc.publicnode.com', tokens: { USDC: ['0x036CbD53842c5426634e7929541eC2318f3dCF7e', 6], ETH: [NATIVE_TOKEN, 18] } },
  base: { id: 8453, rpc: 'https://base-rpc.publicnode.com', tokens: { USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6], ETH: [NATIVE_TOKEN, 18] } },
};
const STABLES = new Set(['USDC']);

const STRUCT = 'struct SpendPermission { address account; address spender; address token; uint160 allowance; uint48 period; uint48 start; uint48 end; uint256 salt; bytes extraData; }';
const PERIOD = 'struct PeriodSpend { uint48 start; uint48 end; uint160 spend; }';
export const MANAGER_ABI = parseAbi([
  STRUCT, PERIOD,
  'function approve(SpendPermission spendPermission) returns (bool)',
  'function approveWithSignature(SpendPermission spendPermission, bytes signature) returns (bool)',
  'function spend(SpendPermission spendPermission, uint160 value)',
  'function revoke(SpendPermission spendPermission)',
  'function revokeAsSpender(SpendPermission spendPermission)',
  'function isApproved(SpendPermission spendPermission) view returns (bool)',
  'function isRevoked(SpendPermission spendPermission) view returns (bool)',
  'function isValid(SpendPermission spendPermission) view returns (bool)',
  'function getHash(SpendPermission spendPermission) view returns (bytes32)',
  'function getCurrentPeriod(SpendPermission spendPermission) view returns (PeriodSpend)',
  'function getLastUpdatedPeriod(SpendPermission spendPermission) view returns (PeriodSpend)',
  'function SPEND_PERMISSION_TYPEHASH() view returns (bytes32)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
  'error InvalidSender(address sender, address expected)',
  'error UnauthorizedSpendPermission()',
  'error ExceededSpendPermission(uint256 value, uint256 allowance)',
  'error BeforeSpendPermissionStart(uint48 currentTimestamp, uint48 start)',
  'error AfterSpendPermissionEnd(uint48 currentTimestamp, uint48 end)',
  'error ZeroValue()',
  'error SpendValueOverflow(uint256 value)',
  'error InvalidSignature()',
]);
// Coinbase Smart Wallet v1 / v1.1 (the owner's account)
export const SMART_WALLET_ABI = parseAbi([
  'function isOwnerAddress(address account) view returns (bool)',
  'function ownerCount() view returns (uint256)',
  'function addOwnerAddress(address owner)',
  'function execute(address target, uint256 value, bytes data) payable',
  'struct Call { address target; uint256 value; bytes data; }',
  'function executeBatch(Call[] calls) payable',
]);
const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);

const U48 = 2n ** 48n - 1n, U160 = 2n ** 160n - 1n, U256 = 2n ** 256n - 1n;

/** EIP-712 domain of the manager: name "Spend Permission Manager", version "1", per-chain chainId. */
export const domain = (chainId) => ({ name: 'Spend Permission Manager', version: '1', chainId: Number(chainId), verifyingContract: SPEND_PERMISSION_MANAGER });
export const TYPES = {
  SpendPermission: [
    { name: 'account', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'token', type: 'address' },
    { name: 'allowance', type: 'uint160' }, { name: 'period', type: 'uint48' }, { name: 'start', type: 'uint48' },
    { name: 'end', type: 'uint48' }, { name: 'salt', type: 'uint256' }, { name: 'extraData', type: 'bytes' },
  ],
};

const addr = (v, name) => { if (!isAddress(String(v ?? ''), { strict: false })) throw new Error(`${name} must be an address, got "${v}"`); return getAddress(v); };
const uint = (v, max, name) => {
  let n; try { n = BigInt(v); } catch { throw new Error(`${name} must be an integer, got "${v}"`); }
  if (n < 0n || n > max) throw new Error(`${name} out of range: ${n}`);
  return n;
};

/** Normalized, validated SpendPermission (same checks as the contract's _approve). Numbers: period/start/end as Number, allowance/salt as BigInt. */
export function buildPermission({ account, spender, token, allowance, period, start, end, salt = 0n, extraData = '0x' }) {
  const p = {
    account: addr(account, 'account'), spender: addr(spender, 'spender'), token: addr(token, 'token'),
    allowance: uint(allowance, U160, 'allowance'), period: Number(uint(period, U48, 'period')),
    start: Number(uint(start, U48, 'start')), end: Number(uint(end, U48, 'end')),
    salt: uint(salt, U256, 'salt'), extraData: /^0x([0-9a-fA-F]{2})*$/.test(extraData) ? extraData : (() => { throw new Error('extraData must be 0x-hex bytes'); })(),
  };
  if (p.allowance === 0n) throw new Error('allowance must be > 0');
  if (p.period === 0) throw new Error('period must be > 0');
  if (p.start >= p.end) throw new Error('start must be before end');
  if (p.spender === p.account) throw new Error('spender must not be the account itself');
  return p;
}

/** eth_signTypedData_v4 payload. `json: true` turns bigints into decimal strings for printing / wallets. */
export function typedData(permission, chainId, { json = false } = {}) {
  const message = json ? { ...permission, allowance: permission.allowance.toString(), salt: permission.salt.toString() } : permission;
  return {
    domain: domain(chainId),
    types: json ? { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...TYPES } : TYPES,
    primaryType: 'SpendPermission', message,
  };
}

/** The hash the manager stores approvals under (= getHash on chain). */
export const permissionHash = (permission, chainId) => hashTypedData(typedData(permission, chainId));

/**
 * Mirrors SpendPermissionManager.getCurrentPeriod. `last` is getLastUpdatedPeriod (spend 0 = none).
 * Periods are [start + n*period, min(end, start + (n+1)*period)). Throws outside [start, end).
 */
export function currentPeriod(permission, now, last = { start: 0, end: 0, spend: 0n }) {
  const t = Math.floor(Number(now));
  if (t < permission.start) throw new Error(`permission starts at ${permission.start}, now ${t}`);
  if (t >= permission.end) throw new Error(`permission ended at ${permission.end}, now ${t}`);
  if (BigInt(last.spend) !== 0n && t < Number(last.end)) return { start: Number(last.start), end: Number(last.end), spend: BigInt(last.spend) };
  const start = t - ((t - permission.start) % permission.period);
  return { start, end: Math.min(start + permission.period, permission.end), spend: 0n };
}

/** Most the spender can still pull, from `now` until `end`, if nobody revokes: the real blast radius of a leaked agent key. */
export function worstCaseExposure(permission, now, last) {
  const cur = currentPeriod(permission, now, last);
  const later = cur.end >= permission.end ? 0 : Math.ceil((permission.end - cur.end) / permission.period);
  return { currentRemaining: permission.allowance - cur.spend, laterPeriods: later, total: permission.allowance - cur.spend + permission.allowance * BigInt(later) };
}

const UTC_DAY = 86400;
/**
 * Maps policy.js limits to one permission. dailyLimitUsd -> allowance per UTC day (only exact for a
 * USD stablecoin; for ETH pass `allowance` in token units yourself). Start is aligned to UTC
 * midnight so on-chain periods coincide with the ledger's days. Per-tx, velocity, counterparty,
 * allowlist and approval rules have no on-chain equivalent here and stay in policy.js.
 */
export function permissionFromPolicy({ policy, chain = 'base-sepolia', account, spender, token = 'USDC', allowance, period = UTC_DAY, days = 30, now = Date.now() / 1000, salt = 0n }) {
  const c = SP_CHAINS[chain];
  if (!c) throw new Error(`on-chain limits are only prototyped on ${Object.keys(SP_CHAINS).join(', ')}`);
  const sym = String(token).toUpperCase();
  const [tokenAddr, decimals] = c.tokens[sym] ?? [token, null];
  let units;
  if (allowance != null) {
    if (decimals == null && typeof allowance !== 'bigint') throw new Error('unknown token: pass allowance in base units as a BigInt');
    units = typeof allowance === 'bigint' ? allowance : parseUnits(String(allowance), decimals);
  } else {
    if (!STABLES.has(sym)) throw new Error(`no allowance given: daily USD limit maps 1:1 only to a USD stablecoin, not ${sym}`);
    // the on-chain cap is the hard backstop: never above the server's daily limit or the hard cap
    const usd = Math.min(Number(policy.dailyLimitUsd), Number(policy.hardCapUsd ?? Infinity));
    units = parseUnits(String(usd), decimals);
  }
  const start = Math.floor(Number(now) / UTC_DAY) * UTC_DAY;
  return buildPermission({ account, spender, token: tokenAddr, allowance: units, period, start, end: start + Math.round(days * UTC_DAY), salt });
}

/* ---------------- call data (built, never sent) ---------------- */
const call = (to, data) => ({ to, data, value: 0n });
/** Agent: pull `value` (base units) from the owner's account to the spender. Must be sent BY the spender. */
export const buildSpendCall = (p, value) => call(SPEND_PERMISSION_MANAGER, encodeFunctionData({ abi: MANAGER_ABI, functionName: 'spend', args: [p, uint(value, U160, 'value')] }));
/** Anyone (usually the agent, batched before its first spend): register the owner's signed permission. */
export const buildApproveWithSignatureCall = (p, signature) => call(SPEND_PERMISSION_MANAGER, encodeFunctionData({ abi: MANAGER_ABI, functionName: 'approveWithSignature', args: [p, signature] }));
/** Agent kill switch: the spender gives up its own permission. */
export const buildRevokeAsSpenderCall = (p) => call(SPEND_PERMISSION_MANAGER, encodeFunctionData({ abi: MANAGER_ABI, functionName: 'revokeAsSpender', args: [p] }));
/**
 * Owner with an EOA key on their smart wallet: one transaction from that EOA to the account that adds
 * the manager as owner (if needed) and approves the permission, so no opaque hash has to be signed.
 */
export function buildOwnerSetupCall(p, { managerIsOwner }) {
  const approve = { target: SPEND_PERMISSION_MANAGER, value: 0n, data: encodeFunctionData({ abi: MANAGER_ABI, functionName: 'approve', args: [p] }) };
  const calls = managerIsOwner ? [approve] : [{ target: p.account, value: 0n, data: encodeFunctionData({ abi: SMART_WALLET_ABI, functionName: 'addOwnerAddress', args: [SPEND_PERMISSION_MANAGER] }) }, approve];
  return call(p.account, encodeFunctionData({ abi: SMART_WALLET_ABI, functionName: 'executeBatch', args: [calls] }));
}
/** Owner: revoke, sent from (or through) the account. */
export const buildOwnerRevokeCall = (p) => call(p.account, encodeFunctionData({ abi: SMART_WALLET_ABI, functionName: 'execute', args: [SPEND_PERMISSION_MANAGER, 0n, encodeFunctionData({ abi: MANAGER_ABI, functionName: 'revoke', args: [p] })] }));

/** Decodes a manager revert into its error name + args, or null. */
export function decodeManagerError(e) {
  for (let x = e; x; x = x.cause) {
    if (x.data && typeof x.data === 'object' && x.data.errorName) return { name: x.data.errorName, args: x.data.args };
    const raw = typeof x.data === 'string' ? x.data : typeof x.raw === 'string' ? x.raw : null;
    if (raw && raw.length >= 10) { try { const d = decodeErrorResult({ abi: MANAGER_ABI, data: raw }); return { name: d.errorName, args: d.args }; } catch { /* not ours */ } }
  }
  return null;
}

/* ---------------- read-only status ---------------- */
/**
 * Everything the owner and the agent need to know before a spend, from one chain read.
 * Never throws for chain-state reasons; network errors propagate.
 */
export async function readStatus(client, p, { chainId } = {}) {
  const id = chainId ?? await client.getChainId();
  const m = { address: SPEND_PERMISSION_MANAGER, abi: MANAGER_ABI };
  const managerCode = await client.getCode({ address: SPEND_PERMISSION_MANAGER });
  if (!managerCode || managerCode === '0x') return { ok: false, chainId: id, reason: `SpendPermissionManager is not deployed on chain ${id}` };
  const [block, accountCode, onchainHash, approved, revoked, last] = await Promise.all([
    client.getBlock(), client.getCode({ address: p.account }),
    client.readContract({ ...m, functionName: 'getHash', args: [p] }),
    client.readContract({ ...m, functionName: 'isApproved', args: [p] }),
    client.readContract({ ...m, functionName: 'isRevoked', args: [p] }),
    client.readContract({ ...m, functionName: 'getLastUpdatedPeriod', args: [p] }),
  ]);
  const deployed = !!accountCode && accountCode !== '0x';
  const managerIsOwner = deployed ? await client.readContract({ address: p.account, abi: SMART_WALLET_ABI, functionName: 'isOwnerAddress', args: [SPEND_PERMISSION_MANAGER] }).catch(() => null) : null;
  const balance = p.token === NATIVE_TOKEN ? await client.getBalance({ address: p.account }) : await client.readContract({ address: p.token, abi: ERC20_ABI, functionName: 'balanceOf', args: [p.account] }).catch(() => null);
  const now = Number(block.timestamp);
  let period = null, periodError = null;
  try { period = await client.readContract({ ...m, functionName: 'getCurrentPeriod', args: [p] }); } catch (e) { periodError = decodeManagerError(e)?.name ?? String(e.shortMessage || e.message).split('\n')[0]; }
  const localHash = permissionHash(p, id);
  const active = approved && !revoked && period != null;
  const remaining = period ? p.allowance - BigInt(period.spend) : 0n;
  // spendable now = what the contract allows AND what the account actually holds
  const spendable = active ? (balance != null && balance < remaining ? balance : remaining) : 0n;
  let reason = null;
  if (onchainHash !== localHash) reason = 'local EIP-712 hash differs from the manager\'s getHash: wrong chain or domain';
  else if (revoked) reason = 'permission is revoked';
  else if (!approved) reason = 'permission is not approved on chain yet (owner must sign it, then approveWithSignature, or approve from the account)';
  else if (periodError) reason = periodError === 'BeforeSpendPermissionStart' ? 'permission has not started yet' : periodError === 'AfterSpendPermissionEnd' ? 'permission has ended' : periodError;
  else if (deployed && managerIsOwner === false) reason = 'the manager is not an owner of the account: spends will revert until the owner adds it';
  else if (!deployed) reason = 'account is not deployed';
  return {
    ok: active && deployed && managerIsOwner !== false && onchainHash === localHash, reason, chainId: id, blockTimestamp: now,
    hash: localHash, hashMatches: onchainHash === localHash, approved, revoked, accountDeployed: deployed, managerIsOwner,
    period: period ? { start: Number(period.start), end: Number(period.end), spend: BigInt(period.spend) } : null,
    lastUpdatedPeriod: { start: Number(last.start), end: Number(last.end), spend: BigInt(last.spend) },
    allowance: p.allowance, remaining, accountBalance: balance, spendable,
    exposure: period ? worstCaseExposure(p, now, last) : null,
  };
}

/** Pre-flight for an agent spend: what the contract would say, without sending. */
export function checkSpend(status, value) {
  const v = BigInt(value);
  if (v <= 0n) return { ok: false, reason: 'value must be > 0' };
  if (!status.ok) return { ok: false, reason: status.reason || 'permission is not usable' };
  if (v > status.remaining) return { ok: false, reason: `exceeds the on-chain allowance left this period (${status.remaining} base units, resets at ${status.period.end})` };
  if (status.accountBalance != null && v > status.accountBalance) return { ok: false, reason: 'owner account balance is too low' };
  return { ok: true };
}

/**
 * eth_call state override that makes the manager believe `p` is approved (storage: _isApproved at
 * slot 0, _lastUpdatedPeriod at slot 2, keyed by the permission hash), optionally with an earlier
 * spend in a period and an account ETH balance. Lets the owner preview the exact on-chain behaviour
 * of a permission BEFORE signing it, and lets tests exercise the real contract without any tx.
 */
export function approvedStateOverride(p, chainId, { lastPeriod, accountBalance } = {}) {
  const h = permissionHash(p, chainId);
  const slot = (n) => keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [h, n]));
  const word = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;
  const diff = [{ slot: slot(0n), value: word(1n) }];
  // PeriodSpend packs into one slot: start (48 bits) | end (48 bits) << 48 | spend (160 bits) << 96
  if (lastPeriod) diff.push({ slot: slot(2n), value: word(BigInt(lastPeriod.start) | (BigInt(lastPeriod.end) << 48n) | (BigInt(lastPeriod.spend) << 96n)) });
  return [{ address: SPEND_PERMISSION_MANAGER, stateDiff: diff }, ...(accountBalance != null ? [{ address: p.account, balance: BigInt(accountBalance) }] : [])];
}

/** Dry-runs spend() from the spender with eth_call. Returns { ok } or { ok:false, error: <contract error name> }. */
export async function simulateSpend(client, p, value, { stateOverride } = {}) {
  try {
    await client.simulateContract({ address: SPEND_PERMISSION_MANAGER, abi: MANAGER_ABI, functionName: 'spend', args: [p, BigInt(value)], account: p.spender, ...(stateOverride && { stateOverride }) });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: decodeManagerError(e)?.name ?? String(e.shortMessage || e.message).split('\n')[0] };
  }
}

/* ---------------- permission file ---------------- */
export const permissionFile = (env = process.env) => env.LEEWAY_SP_FILE || path.join(os.homedir(), '.leeway-mcp', 'spend-permission.json');
export function serializePermission(p, extra = {}) {
  return { ...extra, permission: { ...p, allowance: p.allowance.toString(), salt: p.salt.toString() } };
}
export function loadPermission(file = permissionFile()) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { chain: j.chain || 'base-sepolia', signature: j.signature || null, permission: buildPermission(j.permission) };
}
export const formatAmount = (units, decimals) => (decimals == null ? `${units} base units` : formatUnits(units, decimals));
export function tokenInfo(chain, token) {
  const hit = Object.entries(SP_CHAINS[chain]?.tokens || {}).find(([, [a]]) => a.toLowerCase() === token.toLowerCase());
  return hit ? { symbol: hit[0], decimals: hit[1][1] } : { symbol: token, decimals: null };
}
