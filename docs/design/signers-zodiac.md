# Zodiac Roles as a Leeway signer (`safe-roles`, preview)

Status: preview, built after 1.0.0, tested offline against a mocked modifier only. Not run against a live Roles instance yet: the owner's testnet runbook is [E2E-SIGNERS.md](../E2E-SIGNERS.md). Sources and the versions they were read at are in section 7.

## 1. What the Roles modifier is

[Zodiac Roles](https://github.com/zodiaceco/zodiac-modifier-roles-v2) is a Safe module (a Zodiac *modifier*) that lets an address ("module", in Zodiac terms; a *member* of a *role*) execute transactions through a Safe within a role the Safe owners scoped: which target contracts, which functions, which parameter values, how much per period (allowances). The owners administer roles (`assignRoles`, `scopeTarget`, `scopeFunction`, `setAllowance`, ...); a member only executes.

Roles v2 is the version in production (18 chains, among them Ethereum, Base, Arbitrum One, Optimism, Polygon, Avalanche, BSC, Sepolia and Base Sepolia; not Robinhood Chain). Its contracts are LGPL-3.0-only, Solidity 0.8.21, audited by G0 Group and Omniscia. Roles v3 (gnosisguild/zodiac-modifier-roles, BUSL-1.1, audited October 2026) is not released for production at the time of writing.

The call a member makes (Roles v2 `Roles.sol`):

```solidity
function execTransactionWithRole(address to, uint256 value, bytes calldata data, Enum.Operation operation, bytes32 roleKey, bool shouldRevert) public returns (bool success)
```

Selector `0xc6fe8747`, which Leeway's simulation already decodes as a container whose executing account is the modifier's `avatar()` (onchain.js, since 0.9). A refusal reverts whatever `shouldRevert` says: `NoMembership()` when the sender is not a member of `roleKey` (or the key is zero), `ConditionViolation(Status, bytes32)` when the target, function, parameters or allowance do not pass (`Status`: `DelegateCallNotAllowed`, `TargetAddressNotAllowed`, `FunctionNotAllowed`, `SendNotAllowed`, ..., `AllowanceExceeded`, `CallAllowanceExceeded`, `EtherAllowanceExceeded`). `shouldRevert` only decides whether a failure of the *inner* call reverts (true) or returns `success = false`.

Storage and reads (v2 `Core.sol`, `Roles.sol`, zodiac-core `Modifier.sol`): `roles` is `internal` (no public membership getter in v2; v3 adds `isMember(bytes32, address)`), `defaultRoles(address)` is public, `allowances(bytes32)` is public, and the `Modifier` base exposes `avatar()`, `target()`, `owner()` and `isModuleEnabled(address)`: `assignRoles` enables the member as a module of the modifier, so `isModuleEnabled(member)` is the readable half of membership.

## 2. How Leeway uses it

`LEEWAY_SIGNER=safe-roles` with `LEEWAY_SAFE_ADDRESS`, `LEEWAY_SAFE_CHAIN`, `LEEWAY_SAFE_ROLES_MODIFIER` (the modifier instance enabled on the Safe) and `LEEWAY_SAFE_ROLE_KEY` (bytes32, or the label as the Roles app shows it, encoded right-padded as the Roles SDK does). The member key is `LEEWAY_SAFE_KEY_SIGNER` (`local`, `privy` or `turnkey`), exactly as the delegate of `safe-allowance`.

A `send_transaction(to, data, value)` becomes

```
member -> modifier.execTransactionWithRole(to, value, data, Call, roleKey, shouldRevert = true)
```

and goes through the same gate as every other signer, in this order:

1. **Account refusal.** Calldata to the Safe, to the modifier or to the member key is refused outright (account and role administration is never signed by the agent).
2. **Plan (fail closed).** A transfer-shaped inner call (native value, ERC-20 `transfer` / `transferFrom`) whose recipient is the member key, the Safe or the modifier is refused outright (the Safe never pays the agent; a plain native gas top-up of the member key is the one exception and is parked for a human). Then the signer checks, on chain: the modifier has code and that code is a minimal proxy (EIP-1167) whose target is not the deprecated Roles 2.1.0 contract (`doctor` warns when it is not the Roles v2 contract the README names), `modifier.avatar() == Safe`, `modifier.target() == Safe` (Leeway drives the Safe directly, never a modifier chained to another module), `Safe.isModuleEnabled(modifier)`, `modifier.isModuleEnabled(member)`. Then a **dry run** of the exact outer call with `eth_call` from the member: a revert is decoded (`NoMembership`, `ConditionViolation(<Status name>)`, `ModuleTransactionFailed`, the v3 errors) and refuses the request with that reason. An unreadable answer refuses too. Only a call whose dry run passed is remembered as planned, for ten minutes. Nothing is signed.
3. **Simulation** of the outer call with the Safe as a measured account: every outflow of the Safe counts, an extra transfer the modifier makes is caught, a balance drop no event explains needs a human.
4. **Strict contract calls and the policy** judge the *inner* call as the Safe makes it: a plain transfer (native or ERC-20) is a transfer to its recipient (same counterparty as a direct transfer, so denylist, allowlist, counterparty budgets and grants apply to the recipient); any other call is a contract call to its target, allowlisted or needing a human; allowance grants always need a human.
5. **Approval and reservation** as usual (team quorum, mandates, sessions, radar pause).
6. **Sign and send.** The member key sends only the exact calldata `plan()` built (byte for byte, once, within ten minutes of its dry run), to the configured modifier, with the configured role, `Call`, `shouldRevert = true` and no value on the outer call; the wiring of step 2 is read again right before signing. Every outcome of the gate other than a send (a refusal, a deny, a park, a failed pre-flight) discards the plan, so that calldata is not sendable until it is planned and dry-run again.
7. **Ledger.** The spend entry carries `signer: "safe-roles"`, `modifier` and `role` (the bytes32 key) next to the usual fields, so the export and the radar can tell role spends apart.

Swaps and x402 payments are not available (a swap is two role-scoped calls; a Safe cannot sign an EIP-3009 or Permit2 authorization without its owners); `execute_swap` and `x402_pay` answer `blocked` with the reason. On-chain limits (`LEEWAY_ONCHAIN_LIMITS`) do not combine with it.

## 3. What the role must allow

The Safe owners scope the role; Leeway only uses it. A workable minimum for an agent that pays merchants:

- target: the stablecoin contract, function `transfer(address,uint256)`, parameter conditions on the recipient if wanted, an allowance per period for the amount
- target: `*` native sends (`ExecutionOptions.Send`) if the agent pays in the native coin, with an ether allowance
- no delegatecall anywhere (`DelegateCallNotAllowed` is the default)

Keep the role allowances at or below Leeway's daily limit: they hold even if the member key is used without Leeway (the honest limit of every signer, SIGNERS.md).

## 4. What Leeway refuses even if the role allows it

- any calldata to the Safe, the modifier or the member key (account management)
- a target that is not allowlisted, unless the inner call is a plain transfer on a curated or verified token or a proven revoke (strict contract calls)
- allowance grants, operator rights and authority changes without a human
- a denylisted or sanctioned recipient anywhere in the traced transfers (screening applies at the plan, like every signer path)
- a modifier whose avatar or target is not the configured Safe, or a modifier that is not enabled on the Safe
- anything above the environment limits, grants, sessions and mandates, as for every signer

## 5. Red-team lessons applied (from the 0.9 Safe reviews)

The 0.9 internal red team (I1) found, on the two Safe signers, that the policy file could judge the module call instead of the transfer it carries, that the proposal reconciliation could settle an executed spend as replaced while the service lagged, that an hourly cap was check-then-act, and that Zodiac admin selectors were missing from the authority table. All four were fixed before 0.9.0. For `safe-roles`:

- the policy, the strict contract rule and the ledger always see the **inner** call (`plan.inner`), never `execTransactionWithRole`
- there is no asynchronous settlement: the member key executes, the receipt is the outcome, like `safe-allowance`
- the signer sends only calldata it planned, once, within ten minutes; a parked, denied or refused request discards its plan and is planned again when the approved retry comes
- the Safe never pays the member key through the role (a token transfer to it is refused, a native gas top-up needs a human), and the same rule holds for the AllowanceModule delegate
- a modifier that is not deployed, or is a proxy of the deprecated Roles 2.1.0 contract, is refused; an unexpected mastercopy spends but `doctor` warns
- the Roles v1 and v2 admin selectors and events (`assignRoles`, `setDefaultRole`, `scopeTarget`, `scopeFunction`, `setAllowance`, `setTransactionUnwrapper`, ...) are authority changes on every path (0.9), and a call to the modifier is refused before the walk

Exploit details of the red-team runs stay private.

## 6. Open points before leaving preview

- a live run on Base Sepolia or Sepolia against a real Roles v2 instance (E2E-SIGNERS.md)
- whether to read `allowances(bytes32)` and show the remaining role allowance in `wallet_info`, as `safe-allowance` shows the module allowance (needs the allowance key the owners chose for the role)
- Roles v3: `isMember(roleKey, module)` would replace the `isModuleEnabled` half-check; the error set already includes the v3 names
- `execTransactionWithSignature` (relayed, EIP-712) stays unsupported: Leeway always has the member key sign a transaction
- a role allowance consumed between the dry run and the send makes the modifier call revert on chain: the result is `sent` with `onchain_status: reverted` and the spend stays counted (the conservative side, as for every reverted transaction)

## 7. Sources

Read on 2026-12-06:

- Roles v2 (production): `zodiaceco/zodiac-modifier-roles-v2`, `packages/evm/contracts/Roles.sol` (`execTransactionWithRole`, `execTransactionWithRoleReturnData`, `execTransactionFromModule`, `assignRoles(address, bytes32[], bool[]) onlyOwner`, `setDefaultRole`, `mapping(address => bytes32) public defaultRoles`, `pragma solidity >=0.8.17 <0.9.0`, LGPL-3.0-only), `Core.sol` (`mapping(bytes32 => Role) internal roles`, `mapping(bytes32 => Allowance) public allowances`), `PermissionChecker.sol` (`error NoMembership()`, `error ConditionViolation(Status status, bytes32 info)`, `enum Status` with 20 members from `Ok` to `EtherAllowanceExceeded`; every refusal reverts), `Types.sol` (`Clearance`, `ExecutionOptions`, `Role`, `Allowance`, `Consumption`). README: Roles `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5` (main modifier contract, used behind minimal proxies), Integrity `0x6a6Af4b16458Bc39817e4019fB02BD3b26d41049`, Packer `0x869718c939652084bc491fbc5ce0d3c1d5b309f0`, MultiSendUnwrapper `0xB4Cd4bb764C089f20DA18700CE8bc5e49F369efD`; **Roles 2.1.0 `0x9646fDAD06d3e24444381f44362a3B0eB343D337` is deprecated and documented as no longer safe to use**; 18 chains; Solidity 0.8.21; audits by G0 Group and Omniscia. Leeway pins none of these: the owner names the modifier instance, and the signer verifies its wiring on chain.
- Roles v3 (unreleased): `gnosisguild/zodiac-modifier-roles`, `packages/evm/contracts/Roles.sol` (`contract Roles is RolesStorage, Setup, Membership, Authorization, Settlement`, `isMember(bytes32 roleKey, address module) external view returns (bool)`, `execTransactionWithRole ... nonReentrant moduleOnly`, `execTransactionWithSignature`, BUSL-1.1, copyright 2026 Zodiac Labs GmbH, converts to LGPL-3.0-or-later on 2030-03-01), `core/Storage.sol` (`roles` internal, `allowances`, `unwrappers`, `defaultRoles` public), `core/Membership.sol` (`NoMembership`, `MembershipNotYetValid`, `MembershipExpired`), `core/Authorization.sol` (`TransactionNotAllowed(address, bytes4)`, `SendNotAllowed(address)`, `DelegateCallNotAllowed(address)`, `ConditionViolation`, `FunctionSignatureTooShort`, `MalformedMultiEntrypoint`). README: v3 not yet released for production; first release planned for Ethereum, Optimism, Gnosis, Arbitrum, Base, Sepolia; audit by Côme du Crest, October 2026.
- Releases: `zodiac-roles-sdk` 4.2.0 (2026-11-25) in the v2 repository, 4.1.x (2026-08 to 2026-10); `zodiac-roles-deployments` 3.3.0 (2026-02-27, adds MegaETH; the package lists 25 chain ids and the subgraph `https://gnosisguild.squids.live/roles:production/api/graphql`; it ships no mastercopy address). Leeway uses none of these packages: the calls are built with viem, already a dependency.
- Zodiac docs: docs.roles.gnosisguild.org (conditions, allowances, transaction unwrapping, SDK API), app at roles.gnosisguild.org.
- zodiac-core `Modifier.sol`: `moduleOnly` (`NotAuthorized(address)`), `enableModule` / `disableModule` / `isModuleEnabled`, `avatar` / `target` (gnosisguild/zodiac; the file moved in the current tree, read from the v2 repository's dependency).
