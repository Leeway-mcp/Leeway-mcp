// Test fixture: a Coinbase Smart Wallet v1.1 that nobody else controls, for the 0.8 on-chain limit checks.
//
// The live checks need a smart wallet that "exists" with the SpendPermissionManager as an owner. Before,
// they used a stranger's wallet on Base Sepolia, so they could break whenever its owner changed it. Now:
//   1. the address is the deterministic counterfactual address the official factory computes for
//      owners [FIXTURE_OWNER, SpendPermissionManager], nonce 0 (the same on Base and Base Sepolia; the
//      live test re-checks it against factory.getAddress, so a wrong constant fails loudly);
//   2. "deployed" is simulated with an eth_call / eth_simulateV1 state override: the ERC-1967 proxy code
//      the factory deploys, the v1.1 implementation slot and the MultiOwnable storage (owner count,
//      ownerAtIndex, isOwner). The override fully defines what the checks read, so even if someone
//      deploys this address (the factory is permissionless), the checks keep the same result.
// Nothing here signs or sends a transaction. The fixture key below is public on purpose: never fund it.
import { keccak256, toHex, encodeAbiParameters, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const SPEND_PERMISSION_MANAGER = '0xf85210B21cC50302F477BA56686d2019dC9b67Ad';
export const CSW_FACTORY = '0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842'; // Coinbase Smart Wallet factory v1.1
export const CSW_IMPLEMENTATION = '0x00000110dCdEdC9581cb5eCB8467282f2926534d'; // v1.1, factory.implementation()
// Solady LibClone ERC-1967 proxy runtime code (what factory.createAccount deploys)
export const CSW_PROXY_CODE = '0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3';
const ERC1967_IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
// MultiOwnable ERC-7201 storage: { nextOwnerIndex, removedOwnersCount, ownerAtIndex, isOwner }
const MULTI_OWNABLE = 0x97e2c6aad4ce5d562ebfaa00db6b9e0fb66ea5d8162ed5b243f51a2e03086f00n;

/** Public, deterministic test key. It owns nothing of value and must never be funded. */
export const FIXTURE_OWNER_KEY = keccak256(toHex('leeway-mcp test fixture: owner of a counterfactual Coinbase Smart Wallet. Public key material, never fund it.'));
export const FIXTURE_OWNER = privateKeyToAccount(FIXTURE_OWNER_KEY); // 0xbbdC03AFa3398DF383F17B303f74C445fDC0FcB6
/** factory.getAddress([FIXTURE_OWNER, manager], 0), identical on Base Sepolia and Base. */
export const FIXTURE_WALLET = '0xf8506F332fc6fe362824fd7F74ad75C88Fe39474';
export const FIXTURE_OWNERS = [FIXTURE_OWNER.address, SPEND_PERMISSION_MANAGER];

const word = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;
const slotHex = (n) => word(n);
const ownerBytes = (a) => encodeAbiParameters([{ type: 'address' }], [getAddress(a)]); // 32 bytes, as MultiOwnable stores it

/**
 * viem state override that makes `address` a deployed Coinbase Smart Wallet v1.1 with exactly `owners`.
 * Storage written: implementation slot, nextOwnerIndex, ownerAtIndex[i] (32-byte `bytes`, long form),
 * isOwner[owner] = true.
 */
export function deployedWalletOverride(address = FIXTURE_WALLET, owners = FIXTURE_OWNERS) {
  const stateDiff = [
    { slot: ERC1967_IMPL_SLOT, value: word(BigInt(CSW_IMPLEMENTATION)) },
    { slot: slotHex(MULTI_OWNABLE), value: word(owners.length) },
  ];
  owners.forEach((o, i) => {
    const b = ownerBytes(o);
    const at = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [BigInt(i), MULTI_OWNABLE + 2n]));
    stateDiff.push({ slot: at, value: word(32 * 2 + 1) }); // long `bytes`: length*2+1, data at keccak(slot)
    stateDiff.push({ slot: keccak256(at), value: b });
    stateDiff.push({ slot: keccak256(`${b}${(MULTI_OWNABLE + 3n).toString(16).padStart(64, '0')}`), value: word(1) });
  });
  return [{ address: getAddress(address), code: CSW_PROXY_CODE, stateDiff }];
}

/** FiatToken (USDC) keeps balances in the mapping at slot 9. */
export function usdcBalanceOverride(usdc, account, units) {
  return [{ address: getAddress(usdc), stateDiff: [{ slot: keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getAddress(account), 9n])), value: word(units) }] }];
}

/** Merges viem state override lists by address (viem refuses the same address twice). */
export function mergeOverrides(...lists) {
  const by = new Map();
  for (const o of lists.flat().filter(Boolean)) {
    const k = getAddress(o.address);
    const cur = by.get(k) || { address: k };
    if (o.code) cur.code = o.code;
    if (o.balance != null) cur.balance = o.balance;
    if (o.nonce != null) cur.nonce = o.nonce;
    if (o.stateDiff) cur.stateDiff = [...(cur.stateDiff || []).filter((d) => !o.stateDiff.some((x) => x.slot === d.slot)), ...o.stateDiff];
    by.set(k, cur);
  }
  return [...by.values()];
}
