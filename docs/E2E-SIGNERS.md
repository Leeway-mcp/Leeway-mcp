# Pluggable signers: testnet runbook for the owner

The signers (`LEEWAY_SIGNER`, [SIGNERS.md](SIGNERS.md)) are tested offline against mock providers and an in-process chain. This runbook is the live counterpart: one real run per signer on a testnet, with test money only, so each can leave preview. Record the outcome (date, chain, transaction hashes, what refused what) in the release notes.

Everything runs from `server/` of the branch under test, isolated from your real setup: its own state directory, `LEEWAY_CONFIG=none`, the `full` profile, strict contract calls on, no contract allowlist.

```bash
cd server && npm ci && npm test          # must end with exit code 0 before any live run
export LEEWAY_CONFIG=none LEEWAY_EXECUTION=on
export LEEWAY_LEDGER=$HOME/.leeway-mcp/e2e-signers/ledger.json LEEWAY_APPROVALS=$HOME/.leeway-mcp/e2e-signers/approvals.json
export LEEWAY_DAILY_LIMIT_USD=20 LEEWAY_PER_TX_LIMIT_USD=5 LEEWAY_HARD_CAP_USD=50 LEEWAY_MICRO_ALLOWANCE_USD=1
```

Use a throwaway agent key for every run (`npx leeway-mcp init-wallet`, or `LEEWAY_AGENT_KEY`). Never a key that holds mainnet funds.

## A. Zodiac Roles (`safe-roles`, preview) on Base Sepolia

Roles v2 is deployed on Base Sepolia and Sepolia (zodiaceco/zodiac-modifier-roles-v2, README deployments). Design: [design/signers-zodiac.md](design/signers-zodiac.md).

### A1. Set up the Safe and the role (Safe owners)

1. Create a Safe on **Base Sepolia** in Safe{Wallet}; fund it with Base Sepolia ETH and test USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`).
2. Open the Roles app (roles.gnosisguild.org), connect the Safe, **create a Roles modifier** for it (the app deploys a minimal proxy and enables it as a module on the Safe). Note its address: `LEEWAY_SAFE_ROLES_MODIFIER`.
3. Create a role, label `agent-payments` (`LEEWAY_SAFE_ROLE_KEY=agent-payments`; the app shows the bytes32 key too, either form works).
4. Scope it: target the USDC contract, allow `transfer(address,uint256)`; add an allowance of 10 USDC per day on the amount; allow native sends if you want to test them. No delegatecall.
5. Assign the role to the agent key (its address: `npx leeway-mcp doctor` once configured, or the `wallet_info` tool). Send the agent key 0.01 Base Sepolia ETH for gas.

### A2. Configure Leeway

```bash
export LEEWAY_EXECUTION_CHAINS=base-sepolia
export LEEWAY_SIGNER=safe-roles
export LEEWAY_SAFE_ADDRESS=0x<your Base Sepolia Safe>
export LEEWAY_SAFE_CHAIN=base-sepolia
export LEEWAY_SAFE_ROLES_MODIFIER=0x<the modifier the Roles app deployed>
export LEEWAY_SAFE_ROLE_KEY=agent-payments
npx leeway-mcp doctor
```

Expected in `doctor`: `signer safe-roles · preview true · safe 0x… · chain base-sepolia · roles_modifier 0x… · role agent-payments · member_key local`, no error. With the MCP Inspector (`npm run inspect`) or your MCP client, `wallet_info` shows the Safe's balances and the member key's gas balance.

### A3. The run

Through `send_transaction` on `base-sepolia` (each step a tool call; note the hashes):

| # | Call | Expected |
|---|---|---|
| 1 | USDC `transfer(merchant, 2 USDC)` | `sent`; `signer: safe-roles`, `roles_modifier`, `role: agent-payments`, `sender` = the agent key; on the explorer the transaction is `execTransactionWithRole` from the agent key to the modifier, and the Safe emits the USDC `Transfer` |
| 2 | USDC `transfer(merchant, 2 USDC)` again | `sent`; `spending_report` shows $4 today, both entries with `signer: safe-roles` and the role key |
| 3 | USDC `transfer(merchant, 8 USDC)` | `pending_approval` (above the $5 per-transaction limit); nothing on chain. Approve it (`leeway-mcp approve <id>`), call again with `approval_id`: `sent` if the role allowance (10 USDC) still covers it, otherwise `blocked` with `ConditionViolation(AllowanceExceeded)` and nothing on chain |
| 4 | USDC `approve(merchant, 1)` | `blocked` or `pending_approval`: the Roles dry run refuses it (`ConditionViolation(FunctionNotAllowed)`) if the role does not allow `approve`; if it does, Leeway still asks a human (an allowance grant) |
| 5 | a call to the modifier itself (`assignRoles` calldata) | `blocked`: "targets the Zodiac Roles modifier… Account management" |
| 6 | a call to the Safe itself | `blocked`: account management |
| 7 | native send of 0.001 ETH to the merchant (if the role allows sends) | `sent` through the modifier (value inside the role call, zero on the outer transaction) |
| 8 | `execute_swap` USDC → ETH | `blocked`: swaps are not available with safe-roles |
| 9 | `x402_pay` any URL | `blocked`: x402 payments are not available with safe-roles |

Then, as a Safe owner, **revoke the role** (unassign the agent key in the Roles app) and repeat step 1: `blocked` with `NoMembership` or "not a member (module) of the Roles modifier", nothing on chain. Re-assign, and **disable the modifier on the Safe**: `blocked`, "not enabled as a module on Safe". Re-enable.

Finally `leeway-mcp ledger verify` and `leeway-mcp ledger export --format csv`: every spend entry of the run carries `signer`, `modifier` and `role`.

### A4. What to look for

- Nothing ever reached the chain from a `blocked` or `pending_approval` answer (check the agent key's nonce on the explorer).
- The counterparty in the ledger is the **merchant**, not the modifier and not the token.
- A Roles refusal arrives before any signature and names the `Status`.
- `doctor` and `wallet_info` show identifiers only, never the agent key; `doctor` names the modifier's mastercopy and warns when it is not the Roles v2 contract.
- A modifier call that reverts on chain (for example the role allowance was consumed between Leeway's dry run and the send) comes back as `sent` with `onchain_status: reverted`, and it **still counts in `spending_report`**, like every reverted transaction: check the explorer before retrying, and expect the daily budget to be lower by that amount until the day rolls over.

## B. Safe AllowanceModule (`safe-allowance`) on Sepolia

Base Sepolia has no official AllowanceModule deployment; use **Ethereum Sepolia** (v0.1.0 at `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134`). Steps are in SIGNERS.md, "Testing on Sepolia". Run: a transfer within the allowance (`sent`), one above it (`blocked`, the amount left is named), an `approve` (`blocked`, transfers only), a transfer parked by the per-transaction limit (nothing on chain), and the module disabled (`blocked`).

## C. Safe proposals (`safe-propose`) on Base Sepolia

Add the agent key as a **proposer** of a Base Sepolia Safe, create an API key at developer.safe.global, set `LEEWAY_SIGNER=safe-propose LEEWAY_SAFE_ADDRESS=… LEEWAY_SAFE_CHAIN=base-sepolia LEEWAY_SAFE_API_KEY=…`. Run: a transfer (`proposed`, visible in the Safe queue with the Leeway origin, `safe_proposed` in the ledger, no spend); execute it as the owners, then `leeway-mcp safe-proposals`: one spend entry dated by the `ExecutionSuccess` block; reject another proposal in the Safe app: settled as replaced, no spend; a denylisted recipient: `blocked`, nothing proposed.

## D. Privy and Turnkey

Create a test wallet in each dashboard with the policy examples of SIGNERS.md (Base Sepolia USDC only, 25 USDC per request). Run: a transfer within the policy (`sent`; the explorer shows the provider wallet as the sender), one the provider's policy denies (`failed`, `broadcast: not_sent`, reservation released), and an `x402_pay` against a test endpoint (the typed-data signature recovers to the wallet).

## Reporting

For each signer: date, chain, the environment (identifiers only, never a secret), the table above with the actual answers and transaction hashes, and anything that differed from the expectation. File it under `docs/releases/` with the release that takes the signer out of preview.
