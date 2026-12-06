// On-chain limits (0.8): spend caps enforced by Coinbase's SpendPermissionManager, under policy.js.
// Off by default. With the flag off no module of the MCP server imports this file: execute.js,
// console.js, telegram.js and tools.js load it lazily, and only when the flag is on.
//
//   LEEWAY_ONCHAIN_LIMITS=spend-permissions   turn it on (default: off)
//   LEEWAY_SP_ACCOUNT                         the owner's Coinbase Smart Wallet / Base Account (holds the funds)
//   LEEWAY_SP_CHAIN                           base-sepolia (default) or base
//   LEEWAY_SP_TOKEN                           USDC (the only token supported so far)
//   LEEWAY_SP_PERIOD                          seconds per allowance period (default 86400 = 1 day)
//   LEEWAY_SP_DAYS                            permission length in days, end = start + days (default 7)
//   LEEWAY_SP_RENEW_HOURS                     renewal reminder this many hours before the end (default 48)
//   LEEWAY_SP_FALLBACK                        approval (default): a spend the permission does not cover asks the owner;
//                                             block: it is refused
//   LEEWAY_SP_PERMIT_URL                      owner signing page (default https://leeway.icu/permit.html)
//   LEEWAY_SP_RPC                             RPC for permission reads (default: a public node for the chain)
//   LEEWAY_SP_FILE                            permission JSON (default ~/.leeway-mcp/spend-permission.json)
//   LEEWAY_SP_ALLOW_EOA                       1: allow the flag with LEEWAY_ACCOUNT=eoa (default: smart account mode only,
//                                             because in EOA mode pull and payment are two transactions, not one atomic batch)
//
// Model: the OWNER's Coinbase Smart Wallet (account) holds the funds and has the manager as an owner.
// The agent is only the `spender`: it can pull at most `allowance` of `token` per `period` between
// `start` and `end`, into its own address. It is never an owner of the account.
// Everything in this file is read-only or builds call data; nothing here signs or sends.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAbi, encodeFunctionData, encodeAbiParameters, decodeErrorResult, hashTypedData, keccak256, toHex, getAddress, isAddress, parseUnits, formatUnits, recoverTypedDataAddress, isAddressEqual } from 'viem';
import { isHexBytes } from './hex.js';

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
    salt: uint(salt, U256, 'salt'), extraData: isHexBytes(extraData) ? extraData : (() => { throw new Error('extraData must be 0x-hex bytes'); })(),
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
export function permissionFromPolicy({ policy, chain = 'base-sepolia', account, spender, token = 'USDC', allowance, period = UTC_DAY, days = 7, now = Date.now() / 1000, salt = 0n, start: startAt }) {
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
    // the on-chain cap is the hard backstop: never above the server's daily limit or the hard cap (per day)
    units = allowanceCap(policy, decimals, period);
  }
  const start = startAt != null ? Number(startAt) : Math.floor(Number(now) / UTC_DAY) * UTC_DAY;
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
 * Never throws for chain-state reasons; network errors propagate. `stateOverride` (viem format) previews
 * the contract with changed storage, e.g. approvedStateOverride() in tests; it is never used for real spends.
 */
export async function readStatus(client, p, { chainId, stateOverride } = {}) {
  const id = chainId ?? await client.getChainId();
  const m = { address: SPEND_PERMISSION_MANAGER, abi: MANAGER_ABI, ...(stateOverride && { stateOverride }) };
  const managerCode = await client.getCode({ address: SPEND_PERMISSION_MANAGER });
  if (!managerCode || managerCode === '0x') return { ok: false, chainId: id, reason: `SpendPermissionManager is not deployed on chain ${id}` };
  const [block, accountCode, onchainHash, approved, revoked, last] = await Promise.all([
    client.getBlock(), client.getCode({ address: p.account }),
    client.readContract({ ...m, functionName: 'getHash', args: [p] }),
    client.readContract({ ...m, functionName: 'isApproved', args: [p] }),
    client.readContract({ ...m, functionName: 'isRevoked', args: [p] }),
    client.readContract({ ...m, functionName: 'getLastUpdatedPeriod', args: [p] }),
  ]);
  // a test override may give the account code (a counterfactual fixture wallet "deployed" for eth_call)
  const codeOverride = stateOverride?.find((o) => o.code && isAddressEqual(o.address, p.account))?.code;
  const deployed = Boolean(codeOverride) || (!!accountCode && accountCode !== '0x');
  const managerIsOwner = deployed ? await client.readContract({ address: p.account, abi: SMART_WALLET_ABI, functionName: 'isOwnerAddress', args: [SPEND_PERMISSION_MANAGER], ...(stateOverride && { stateOverride }) }).catch(() => null) : null;
  const balance = p.token === NATIVE_TOKEN ? await client.getBalance({ address: p.account }) : await client.readContract({ address: p.token, abi: ERC20_ABI, functionName: 'balanceOf', args: [p.account], ...(stateOverride && { stateOverride }) }).catch(() => null);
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
  return { chain: j.chain || 'base-sepolia', signature: j.signature || null, permission: buildPermission(j.permission), next: j.next?.permission ? { permission: buildPermission(j.next.permission), signature: j.next.signature || null } : null, raw: j };
}
export const formatAmount = (units, decimals) => (decimals == null ? `${units} base units` : formatUnits(units, decimals));
export function tokenInfo(chain, token) {
  const hit = Object.entries(SP_CHAINS[chain]?.tokens || {}).find(([, [a]]) => a.toLowerCase() === token.toLowerCase());
  return hit ? { symbol: hit[0], decimals: hit[1][1] } : { symbol: token, decimals: null };
}

/* ================= 0.8: configuration, owner signature, store, reconciliation ================= */

export const FALLBACKS = ['approval', 'block'];
/**
 * Smart account mode only by default: with LEEWAY_ACCOUNT=smart the pull and the payment are one atomic
 * UserOperation. In EOA mode they are two transactions, and a payment that fails after its pull leaves
 * the USDC in the agent wallet (`pulled_unspent`). LEEWAY_SP_ALLOW_EOA=1 accepts that explicitly.
 * Returns { accountMode, allowEoa }; throws when the flag is used in EOA mode without the opt-in.
 */
// smart account mode: LEEWAY_ACCOUNT=smart, or the pluggable signer LEEWAY_SIGNER=smart (signers/config.js)
const smartMode = (env) => String(env.LEEWAY_ACCOUNT || '').trim().toLowerCase() === 'smart' || String(env.LEEWAY_SIGNER || '').trim().toLowerCase() === 'smart';
export function spAccountMode(env = process.env) {
  const accountMode = smartMode(env) ? 'smart' : 'eoa';
  const allowEoa = ['1', 'true', 'yes'].includes(String(env.LEEWAY_SP_ALLOW_EOA ?? '').trim().toLowerCase());
  if (accountMode === 'eoa' && !allowEoa) throw new Error('on-chain limits need smart account mode: set LEEWAY_ACCOUNT=smart (pull and payment in one atomic UserOperation). To use EOA mode anyway (two transactions, not atomic), set LEEWAY_SP_ALLOW_EOA=1');
  return { accountMode, allowEoa };
}

/**
 * The owner's choices, from the environment. Defaults (owner decisions for 0.8): 1-day period, 7-day
 * permission, renewal reminder 48h before the end, USDC only, smart account mode only, spends the
 * permission does not cover go to the normal owner approval flow. `requireSmart: false` skips the
 * account-mode check (only the agent's kill switch uses it: revoking must always work).
 */
export function spConfig(env = process.env, { requireSmart = true } = {}) {
  const chain = String(env.LEEWAY_SP_CHAIN || 'base-sepolia').trim().toLowerCase();
  if (!SP_CHAINS[chain]) throw new Error(`LEEWAY_SP_CHAIN="${chain}" is not supported. Use one of: ${Object.keys(SP_CHAINS).join(', ')}`);
  const token = String(env.LEEWAY_SP_TOKEN || 'USDC').trim().toUpperCase();
  if (!STABLES.has(token)) throw new Error(`LEEWAY_SP_TOKEN="${token}" is not supported yet: on-chain limits are USDC only`);
  const num = (name, def, ok) => { const v = Number(env[name] ?? def); if (!ok(v)) throw new Error(`${name}="${env[name]}" is not valid`); return v; };
  const period = num('LEEWAY_SP_PERIOD', UTC_DAY, (v) => Number.isInteger(v) && v >= 60 && v <= 366 * UTC_DAY);
  const days = num('LEEWAY_SP_DAYS', 7, (v) => v > 0 && v <= 366 && Number.isInteger(v * 24));
  const renewHours = num('LEEWAY_SP_RENEW_HOURS', 48, (v) => v >= 0 && v <= days * 24);
  const fallback = String(env.LEEWAY_SP_FALLBACK || 'approval').trim().toLowerCase();
  if (!FALLBACKS.includes(fallback)) throw new Error(`LEEWAY_SP_FALLBACK="${fallback}" is not valid. Use one of: ${FALLBACKS.join(', ')}`);
  const account = env.LEEWAY_SP_ACCOUNT ? addr(env.LEEWAY_SP_ACCOUNT, 'LEEWAY_SP_ACCOUNT') : null;
  const [tokenAddress, decimals] = SP_CHAINS[chain].tokens[token];
  const { accountMode, allowEoa } = requireSmart ? spAccountMode(env) : { accountMode: smartMode(env) ? 'smart' : 'eoa', allowEoa: true };
  return {
    chain, chainId: SP_CHAINS[chain].id, token, tokenAddress: getAddress(tokenAddress), decimals, period, days, renewHours, fallback, account, accountMode, allowEoa,
    permitUrl: env.LEEWAY_SP_PERMIT_URL || 'https://leeway.icu/permit.html', rpc: env.LEEWAY_SP_RPC || SP_CHAINS[chain].rpc, file: permissionFile(env),
  };
}

/**
 * On-chain cap per period for a policy: min(daily limit, hard cap) in USDC base units, scaled down for a period
 * shorter than a day (an hourly permission at the daily limit would let 24 times the daily limit out per day).
 */
export const allowanceCap = (policy, decimals = 6, period = UTC_DAY) => {
  const day = parseUnits(String(Math.min(Number(policy.dailyLimitUsd), Number(policy.hardCapUsd ?? Infinity))), decimals);
  return period < UTC_DAY ? (day * BigInt(period)) / BigInt(UTC_DAY) : day;
};

/**
 * Does this permission match what the owner configured? Returns a list of problems (empty = matches).
 * Checked before a signature is stored and before every spend: owner wallet, spender, token, period,
 * start (UTC midnight) and end (start + days), allowance at most min(daily limit, hard cap), no extraData.
 */
export function checkPermissionConfig(p, { cfg, spender, policy }) {
  const out = [];
  if (cfg.account && !isAddressEqual(p.account, cfg.account)) out.push(`account ${p.account} is not the configured owner wallet LEEWAY_SP_ACCOUNT=${cfg.account}`);
  if (!cfg.account) out.push('LEEWAY_SP_ACCOUNT (the owner wallet) is not set');
  if (spender && !isAddressEqual(p.spender, spender)) out.push(`spender ${p.spender} is not this agent (${spender})`);
  if (!isAddressEqual(p.token, cfg.tokenAddress)) out.push(`token ${p.token} is not ${cfg.token} on ${cfg.chain} (${cfg.tokenAddress})`);
  if (p.period !== cfg.period) out.push(`period ${p.period}s is not LEEWAY_SP_PERIOD=${cfg.period}s`);
  if (p.start % UTC_DAY !== 0) out.push(`start ${p.start} is not a UTC midnight`);
  if (p.end - p.start !== Math.round(cfg.days * UTC_DAY)) out.push(`end - start is ${(p.end - p.start) / UTC_DAY} days, not LEEWAY_SP_DAYS=${cfg.days}`);
  if (policy && p.allowance > allowanceCap(policy, cfg.decimals, p.period)) out.push(`allowance ${formatUnits(p.allowance, cfg.decimals)} ${cfg.token} is above min(daily limit, hard cap)${p.period < UTC_DAY ? ` scaled to a ${p.period}s period` : ''} = ${formatUnits(allowanceCap(policy, cfg.decimals, p.period), cfg.decimals)}`);
  if (p.extraData !== '0x') out.push('extraData must be empty (no SpendRouter yet)');
  return out;
}

/**
 * Verifies the owner's EIP-712 signature over the permission.
 *   1. ECDSA recovery (an EOA account; also how tests run offline)
 *   2. with a client: viem verifyTypedData, which checks ERC-1271 for a deployed smart wallet and
 *      ERC-6492 for one that is not deployed yet (passkey owners of a Coinbase Smart Wallet / Base Account)
 *   3. with a client: an eth_call of approveWithSignature from the spender, the manager's own verdict
 * Returns { valid, method, reason? }. Without a client only (1) can succeed: a smart-wallet signature is
 * never accepted unverified.
 */
export async function verifyPermissionSignature({ permission: p, chainId, signature, client = null }) {
  if (!isHexBytes(String(signature || ''), { min: 1 })) return { valid: false, reason: 'signature must be 0x-prefixed hex' };
  const td = typedData(p, chainId);
  if (signature.length === 132) {
    try { if (isAddressEqual(await recoverTypedDataAddress({ ...td, signature }), p.account)) return { valid: true, method: 'ecdsa' }; } catch { /* not a plain ECDSA signature */ }
  }
  if (!client) return { valid: false, reason: 'not an ECDSA signature of the account; a smart-wallet signature needs an RPC to verify (ERC-1271 / ERC-6492)' };
  let ok1271 = false;
  try { ok1271 = await client.verifyTypedData({ address: p.account, ...td, signature }); } catch (e) { return { valid: false, reason: `could not verify on chain: ${String(e.shortMessage || e.message).split('\n')[0]}` }; }
  if (!ok1271) return { valid: false, reason: 'the account does not accept this signature for this permission (wrong signer or different parameters)' };
  try {
    const { result } = await client.simulateContract({ address: SPEND_PERMISSION_MANAGER, abi: MANAGER_ABI, functionName: 'approveWithSignature', args: [p, signature], account: p.spender });
    if (result !== true) return { valid: false, reason: 'the manager would not approve it (approveWithSignature returned false: revoked?)' };
  } catch (e) { return { valid: false, reason: `the manager rejects it: ${decodeManagerError(e)?.name ?? String(e.shortMessage || e.message).split('\n')[0]}` }; }
  return { valid: true, method: 'erc1271/erc6492 + approveWithSignature dry run' };
}

/* ---------- permission store (current permission + an optional pre-signed renewal) ---------- */
const jsonText = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n';
export function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, jsonText(store));
  fs.renameSync(tmp, file);
}
/**
 * Loads the store and picks the permission in force at `now` (unix seconds): when the current one has
 * ended and a renewal was signed for later, the renewal takes over. Returns null when there is no file.
 */
export function loadStore(file, now = Date.now() / 1000) {
  if (!fs.existsSync(file)) return null;
  const s = loadPermission(file);
  if (s.next && now >= s.permission.end && now >= s.next.permission.start) return { chain: s.chain, permission: s.next.permission, signature: s.next.signature, next: null, promoted: true, raw: s.raw };
  return { chain: s.chain, permission: s.permission, signature: s.signature, next: s.next, promoted: false, raw: s.raw };
}

/**
 * Owner-only: checks a signature pasted back from the signing page (or any wallet) and stores it.
 * The permission must match the configuration and the signature must verify; otherwise nothing is written.
 */
export async function storeSignature({ file, signature, client, cfg, spender, policy }) {
  if (!fs.existsSync(file)) throw new Error(`no permission file at ${file}. Run: leeway-mcp onchain-limits init`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const chainId = SP_CHAINS[raw.chain || cfg.chain].id;
  const slots = [['permission', raw.permission], ['next', raw.next?.permission]].filter(([, x]) => x);
  let lastWhy = 'no permission in the file';
  for (const [slot, pj] of slots) {
    const p = buildPermission(pj);
    const v = await verifyPermissionSignature({ permission: p, chainId, signature, client });
    if (!v.valid) { lastWhy = v.reason; continue; }
    const problems = checkPermissionConfig(p, { cfg, spender, policy });
    if (problems.length) throw new Error(`the signature is valid, but the permission does not match the configuration: ${problems.join('; ')}`);
    const meta = { signature, signatureMethod: v.method, signatureCheckedAt: new Date().toISOString() };
    if (slot === 'permission') Object.assign(raw, meta); else Object.assign(raw.next, meta);
    writeStore(file, raw);
    return { slot, hash: permissionHash(p, chainId), method: v.method };
  }
  throw new Error(`signature rejected: ${lastWhy}`);
}

/* ---------- owner links and calls ---------- */
/** URL of the static signing page with the whole permission in the fragment (never sent to a server). */
export function permitLink(p, cfg, action = 'sign') {
  const q = new URLSearchParams({
    v: '1', action, chainId: String(cfg.chainId), account: p.account, spender: p.spender, token: p.token,
    allowance: p.allowance.toString(), period: String(p.period), start: String(p.start), end: String(p.end),
    salt: p.salt.toString(), extraData: p.extraData, symbol: cfg.token, decimals: String(cfg.decimals), hash: permissionHash(p, cfg.chainId),
  });
  return `${cfg.permitUrl}#${q.toString()}`;
}
/** What the owner sends to revoke: from a smart wallet UI (to = manager), or as the EOA owner of the wallet (to = account). */
export const ownerRevokeCalls = (p) => ({
  wallet_call: { from: p.account, to: SPEND_PERMISSION_MANAGER, value: '0x0', data: encodeFunctionData({ abi: MANAGER_ABI, functionName: 'revoke', args: [p] }) },
  eoa_owner_tx: buildOwnerRevokeCall(p),
});

/* ---------- periods, renewal, reconciliation ---------- */
/** Expiry and the renewal reminder. `due` once fewer than renewHours are left. */
export function renewalInfo(p, now, cfg) {
  const left = p.end - Math.floor(now);
  return { end: p.end, secondsLeft: Math.max(0, left), expired: left <= 0, due: left <= cfg.renewHours * 3600, notStarted: now < p.start };
}

/**
 * On-chain spend in the current period vs what the ledger recorded as pulled under this permission in
 * the same window. A positive diff means something spent through the permission outside Leeway
 * (a leaked agent key), or a pull whose payment failed (EOA mode, see execute.js).
 */
export function reconcile(status, entries, hash) {
  if (!status?.period) return null;
  const { start, end, spend } = status.period;
  const ledger = entries.filter((e) => e.funding?.permission === hash && e.funding?.pulled != null)
    .filter((e) => { const t = Date.parse(e.at) / 1000; return t >= start && t < end; })
    .reduce((a, e) => a + BigInt(e.funding.pulled), 0n);
  return { periodStart: start, periodEnd: end, onchain: BigInt(spend), ledger, diff: BigInt(spend) - ledger, ok: BigInt(spend) === ledger };
}

const when = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const dur = (s) => (s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.max(0, Math.floor(s / 60))}m`);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/**
 * One summary for the CLI, doctor, the dashboard and Telegram: plain data plus short text lines and
 * warnings. `status` may be null when the chain could not be read (`error` says why).
 */
export function summarize({ cfg, store, status, error = null, recon = null, now = Date.now() / 1000 }) {
  if (!store) return { state: 'missing', ok: false, lines: ['no permission yet: run `leeway-mcp onchain-limits init`'], warnings: ['no on-chain permission yet: USDC spends go to owner approval'] };
  const p = store.permission;
  const amt = (u) => `${formatUnits(u, cfg.decimals)} ${cfg.token}`;
  const r = renewalInfo(p, now, cfg);
  const pendingSig = Boolean(store.signature) && status && !status.approved && !status.revoked && !r.expired;
  const out = {
    state: error ? 'unknown' : status?.ok ? 'active' : r.expired ? 'expired' : status?.revoked ? 'revoked' : pendingSig ? 'signed' : !status?.approved ? 'unsigned' : 'not_ready',
    ok: Boolean(status?.ok), chain: cfg.chain, account: p.account, spender: p.spender, token: cfg.token,
    allowance: formatUnits(p.allowance, cfg.decimals), periodSeconds: p.period, start: p.start, end: p.end,
    approved: status?.approved ?? null, revoked: status?.revoked ?? null, managerIsOwner: status?.managerIsOwner ?? null, hashMatches: status?.hashMatches ?? null,
    signatureStored: Boolean(store.signature), hash: status?.hash ?? null,
    periodStart: status?.period?.start ?? null, periodEnd: status?.period?.end ?? null,
    spent: status?.period ? formatUnits(status.period.spend, cfg.decimals) : null, remaining: status?.period ? formatUnits(status.remaining, cfg.decimals) : null,
    spendable: status?.period ? formatUnits(status.spendable, cfg.decimals) : null,
    exposure: status?.exposure ? formatUnits(status.exposure.total, cfg.decimals) : null,
    expiresIn: r.secondsLeft, renewalDue: r.due && !r.expired, expired: r.expired, nextSigned: Boolean(store.next?.signature),
    reconcile: recon && { onchain: formatUnits(recon.onchain, cfg.decimals), ledger: formatUnits(recon.ledger, cfg.decimals), diff: formatUnits(recon.diff, cfg.decimals), ok: recon.ok },
    reason: error ? `could not read the chain: ${error}` : status?.ok ? null : pendingSig ? 'signed by the owner, registered on chain with the first spend' : status?.reason ?? null,
  };
  const lines = [
    `${amt(p.allowance)} per ${p.period === 86400 ? 'day' : `${p.period}s`} from ${short(p.account)} to agent ${short(p.spender)} on ${cfg.chain}`,
    status?.period ? `this period: ${amt(status.period.spend)} spent, ${amt(status.remaining)} left, resets ${when(status.period.end)} (in ${dur(status.period.end - now)})` : null,
    `expires ${when(p.end)} (${r.expired ? 'expired' : `in ${dur(r.secondsLeft)}`})${store.next?.signature ? ', renewal signed' : ''}`,
    status?.exposure ? `worst case if the agent key leaks and nobody revokes: ${amt(status.exposure.total)}` : null,
    recon ? `ledger vs chain this period: ${recon.ok ? 'match' : `MISMATCH, chain ${amt(recon.onchain)} vs ledger ${amt(recon.ledger)}`}` : null,
    out.reason ? `${status?.ok ? '' : pendingSig ? 'note: ' : 'not usable: '}${out.reason}` : null,
  ].filter(Boolean);
  const warnings = [];
  if (error) warnings.push(`on-chain permission status unknown (${error}): USDC spends go to owner approval`);
  else if (!status?.ok && !pendingSig) warnings.push(`on-chain permission not usable: ${out.reason}`);
  if (out.renewalDue && !store.next?.signature) warnings.push(`permission expires in ${dur(r.secondsLeft)}: renew with \`leeway-mcp onchain-limits renew\``);
  if (recon && !recon.ok) warnings.push(`on-chain spend this period (${amt(recon.onchain)}) differs from the ledger (${amt(recon.ledger)}): something spent outside Leeway, or a payment failed after the pull. Check the agent key; revoke if unsure`);
  return { ...out, lines, warnings };
}

/** ERC-20 transfer call (USDC payments and moving pulled funds to the x402 payer). */
export const buildTransferCall = (token, to, value) => call(getAddress(token), encodeFunctionData({ abi: parseAbi(['function transfer(address to, uint256 value) returns (bool)']), functionName: 'transfer', args: [getAddress(to), BigInt(value)] }));
/** Decodes an ERC-20 transfer(to, value) calldata, or null. */
export function decodeTransfer(data) {
  const d = String(data || '').toLowerCase();
  if (!d.startsWith('0xa9059cbb') || d.length !== 138) return null;
  return { to: getAddress('0x' + d.slice(34, 74)), value: BigInt('0x' + d.slice(74, 138)) };
}
