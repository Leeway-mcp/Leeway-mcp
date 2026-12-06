# On-chain limits (Leeway 0.8, opt-in)

Without this feature, Leeway's limits are enforced by the Leeway server on itself. If the machine, the
process or the agent key is compromised, the attacker signs directly and the limits are gone
([threat model L1](THREAT_MODEL.md)).

With on-chain limits, **your funds stay in your own wallet** and the most important limit, "at most X USDC
per day", is enforced by a contract on chain: Coinbase's audited
[`SpendPermissionManager`](https://github.com/coinbase/spend-permissions)
(`0xf85210B21cC50302F477BA56686d2019dC9b67Ad` on Base and Base Sepolia). The agent key is only the
*spender* of a permission you sign once a week. Every off-chain rule (policy, simulation, approvals,
grants, deny lists, velocity) still runs first; the contract is the backstop under it.

Status: opt-in, in the `leeway-mcp` package since 0.9.0 (and in 1.0.0; the 0.8 line was never released on its own). Off by default:
`LEEWAY_ONCHAIN_LIMITS=spend-permissions` turns it on.
Flag off means exactly the behaviour without 0.8 (same 36 tools).

## What you get, what you do not

| | |
|---|---|
| Enforced on chain | At most `allowance` USDC per period (default: min(daily limit, hard cap) per UTC day), only between `start` and `end` (default 7 days), only USDC, only to the agent, never after you revoke |
| Still off-chain | Per-transaction limit, velocity limits, counterparty budgets, allow and deny lists, approvals, grants, equity guardrails |
| Residual risk | If the agent key or the server is compromised, the attacker can still pull **what is left this period, then the full allowance of each later period until the end or until you revoke**. `onchain-limits status` prints this "worst case". With the defaults: at most 7 × your daily limit |
| Supported | USDC on Base Sepolia and Base. Owner wallet: Coinbase Smart Wallet / Base Account (passkey). Agent: smart account mode (`LEEWAY_ACCOUNT=smart`); EOA mode only with `LEEWAY_SP_ALLOW_EOA=1`. Amount only: the recipient is not enforced on chain yet (that needs Coinbase's SpendRouter, not deployed) |

## How a spend is paid

For a USDC payment on the permission's chain, after all the normal checks:

1. **Covered** (the permission is signed, in force, not revoked, and has enough left this period; your
   wallet holds enough; the contract's own dry run of the pull passes): the agent pulls exactly the amount
   with `SpendPermissionManager.spend` and pays it **in the same batch**:
   - smart account mode (`LEEWAY_ACCOUNT=smart`, recommended): one atomic UserOperation
     `[approveWithSignature (first time only), spend, payment]`. If anything fails, nothing happens.
   - EOA mode (only with `LEEWAY_SP_ALLOW_EOA=1`, see Setup): the same calls as transactions in order.
     Not atomic: if the payment fails after the pull confirmed, the USDC waits in the agent wallet (the
     result says `pulled_unspent`, and the reconciliation shows it).
   - x402: the merchant settles a signed authorization separately, so the pull is sent and confirmed
     first, then the authorization (valid at most 5 minutes) is signed for exactly that amount.
   - swaps selling USDC: `[spend, exact approve, swap]`, simulated together.
2. **Not covered** (above what is left, revoked, expired, not signed yet, RPC down, or the contract would
   refuse): the spend goes to the **normal owner approval flow** (Telegram, CLI, webhook). The message says
   why. If you approve, the agent pays from **its own wallet balance**, exactly as without on-chain limits.
   You can also pay the merchant yourself and deny. The agent never asks for, signs or widens a permission.
   `LEEWAY_SP_FALLBACK=block` refuses such spends instead.

Anything that is not a USDC payment on that chain (ETH transfers, other tokens, other chains) is unchanged.

### The same policy as every other spend (0.7.4 / 0.7.5)

A funded spend is not a shortcut around the policy. It passes the same gate as any other spend: the
simulation must succeed (a simulation that cannot run blocks it), strict contract calls, the refusal of
calls to the agent's own account, the allowance and authority checks, approvals bound to the exact request,
velocity limits and the hash-chained ledger. On top of that:

- **Approving a spend permission is an authority grant.** `approve`, `approveWithSignature` and
  `approveWithRevoke` on the SpendPermissionManager (in the calldata of any call, inside wrappers too) and
  the `SpendPermissionApproved` event need a human, even if you put the manager on
  `LEEWAY_CONTRACT_ALLOWLIST`. The agent cannot use `send_transaction` to give anyone (itself included) a
  permission.
- **The one exception is the flow you signed.** Leeway's own planner prepends exactly two kinds of call:
  `approveWithSignature` of the permission **you** signed in your wallet (stored by `store-signature`,
  checked against your configuration before every use) and `spend` of it, to the manager, with the agent as
  spender and your `LEEWAY_SP_ACCOUNT` as the account. Only those calls skip the strict contract-call and
  authority checks. If your wallet is not deployed yet, registering the signature deploys it (ERC-6492);
  the events your own wallet emits while it is created do not count as a grant either.
- **Allowance cap.** The stored permission may not exceed min(daily limit, hard cap) per day; for a
  `LEEWAY_SP_PERIOD` shorter than a day the cap is scaled down (an hourly permission gets 1/24 of it).
- **Settings come from the client config env.** The on-chain limit keys name your wallet, the chain, the
  RPC and the signing page, so an untrusted `~/.leeway-mcp/config.env` cannot set them (`doctor` lists them
  as ignored). The file may only make things stricter: `LEEWAY_SP_FALLBACK=block` or a lower
  `LEEWAY_SP_DAYS` (a stored permission that no longer matches is not used: spends go to you).
- **Tools and profiles.** With the flag on, `onchain_limits` (read-only) is visible in every profile and
  `revoke_onchain_permission` (it signs a transaction) only in `payments` and `full`, never in `readonly`.
  Naming them in `LEEWAY_TOOLS` with the flag off stops the server.

## Setup

1. Use (or create) a Coinbase Smart Wallet / Base Account. It holds the funds. On Base Sepolia, get test
   USDC from the Circle faucet.
2. Configure the server (same place as your other `LEEWAY_*` settings):

   ```
   LEEWAY_ONCHAIN_LIMITS=spend-permissions
   LEEWAY_ACCOUNT=smart                # required: pull + payment in one atomic UserOperation
   LEEWAY_SP_ACCOUNT=0xYourSmartWallet
   # optional, these are the defaults:
   LEEWAY_SP_CHAIN=base-sepolia        # or base
   LEEWAY_SP_PERIOD=86400              # 1 day
   LEEWAY_SP_DAYS=7                    # end = start + 7 days
   LEEWAY_SP_RENEW_HOURS=48            # renewal reminder
   LEEWAY_SP_FALLBACK=approval         # or block
   LEEWAY_SP_PERMIT_URL=https://leeway.icu/permit.html
   LEEWAY_SP_RPC=                      # default: a public node
   LEEWAY_SP_FILE=~/.leeway-mcp/spend-permission.json
   LEEWAY_SP_ALLOW_EOA=                # 1 = allow LEEWAY_ACCOUNT=eoa (two transactions, not atomic)
   ```

   Put these in the MCP client config env, not in `~/.leeway-mcp/config.env` (an untrusted config file
   ignores them, see above).

   With the flag on and `LEEWAY_ACCOUNT=eoa` (or unset), the on-chain limits refuse to run (`doctor` says
   why, spends fail closed) unless you set `LEEWAY_SP_ALLOW_EOA=1`. The agent's kill switch
   (`revoke-as-spender`, `revoke_onchain_permission`) works in either mode, as long as execution is enabled
   for the permission's chain.

   The allowance is `min(LEEWAY_DAILY_LIMIT_USD, LEEWAY_HARD_CAP_USD)` USDC per day (scaled down for a
   period shorter than a day). Start is today 00:00 UTC, so on-chain days are the ledger's days.
3. Create the permission and sign it:

   ```
   leeway-mcp onchain-limits init
   ```

   It prints a link to the signing page with the whole permission in the URL fragment (the part after
   `#`, which never reaches a server). Open it **on your own device**, check the numbers, connect your
   wallet (browser wallets via EIP-6963, or "Base Account / Coinbase Smart Wallet (passkey)", which loads
   the Base Account SDK 2.6.0 from leeway.icu itself, `site/vendor/`, with an integrity hash; no CDN), and sign. The page shows the
   signature and the command to run:

   ```
   leeway-mcp onchain-limits store-signature 0x…
   ```

   Leeway checks the signature (ERC-1271 / ERC-6492 for smart wallets, plus a dry run of
   `approveWithSignature`) and that the permission matches your configuration, then stores it. It is
   registered on chain in the same batch as the first payment it covers, so the agent pays that gas.

   No browser? `leeway-mcp onchain-limits typed-data` prints the EIP-712 message for any wallet that
   signs `eth_signTypedData_v4`.
4. Check: `leeway-mcp onchain-limits status`, `leeway-mcp doctor`, the dashboard, or `/limits` in the
   Telegram owner chat.

## Every week: renew

Leeway reminds you (doctor, dashboard, Telegram) `LEEWAY_SP_RENEW_HOURS` before the end.

```
leeway-mcp onchain-limits renew          # next term, starts exactly when the current one ends
# open the printed link, sign, then:
leeway-mcp onchain-limits store-signature 0x…
```

The renewal starts when the current permission ends, so two permissions are never in force at the same
time (they would add up). Leeway switches to it automatically. If you let it lapse, USDC spends go to
owner approval until you sign a new one (`onchain-limits init --force`).

## Revoke

From **your** wallet (the agent cannot undo it):

```
leeway-mcp onchain-limits revoke
```

prints a link to the signing page in revoke mode (your wallet sends `revoke(permission)`), the raw call for
any smart-wallet UI, and the transaction for an EOA owner. A revoke is permanent for that permission.

The agent can also stop itself: the MCP tool `revoke_onchain_permission` or
`leeway-mcp onchain-limits revoke-as-spender --yes` (calls `revokeAsSpender`, moves no funds). It needs no
approval (it only takes authority away), sends nothing when the permission is already revoked, and is
recorded in the ledger as a $0 transaction.

## Reconciliation

`status`, `doctor`, the dashboard and Telegram compare the contract's spend in the current period with the
pulls recorded in the ledger. A difference means something pulled through the permission outside Leeway
(for example a leaked agent key), or an EOA-mode payment failed after its pull. If you did not expect it,
revoke.

## Migrating from 0.7 smart mode

In 0.7 smart mode (`LEEWAY_ACCOUNT=smart`) your funds sit in a Coinbase Smart Wallet **owned by the agent
key**. Leeway does not move funds for you. To switch:

1. Keep `LEEWAY_ACCOUNT=smart`: the existing agent smart wallet becomes the spender. It is the best
   spender, because pull and payment are one atomic UserOperation.
2. Use your own Coinbase Smart Wallet / Base Account as the owner wallet (`LEEWAY_SP_ACCOUNT`).
3. Before turning the flag on, move the funds you want the agent to be able to spend from the agent smart
   wallet to your own wallet. The agent can do this for you through `send_transaction` (a USDC `transfer`
   to your wallet), which goes through the normal policy and approval flow. Leave a little ETH in the agent
   wallet for gas (or set `LEEWAY_PAYMASTER_URL`). With the flag on, a USDC transfer back to your own
   wallet is never funded by the permission.
4. Turn the flag on, `onchain-limits init`, sign, `store-signature`, `status`.
5. From now on the agent wallet only holds gas and whatever was pulled for a payment in flight.

EOA mode works too (the agent EOA is the spender) if you set `LEEWAY_SP_ALLOW_EOA=1`, but pull and payment are then two transactions, not atomic.

## Commands

| Command | What it does |
|---|---|
| `onchain-limits init [--account 0x…] [--force]` | Writes the permission from your policy limits and prints the signing link |
| `onchain-limits renew` | Permission for the next term, stored as the renewal |
| `onchain-limits link [--revoke] [--next]` | Prints the signing (or revoke) link again |
| `onchain-limits typed-data [--next]` | The EIP-712 message for any wallet |
| `onchain-limits store-signature <sig>` | Verifies and stores your signature |
| `onchain-limits status [--json]` | State, period, spent, left, reset, expiry, worst case, ledger match |
| `onchain-limits spend-calldata <amount>` | The pull the agent would send, plus a dry run (nothing is sent) |
| `onchain-limits revoke` | Owner revoke: link and calls (nothing is sent) |
| `onchain-limits revoke-as-spender --yes` | Agent kill switch: sends `revokeAsSpender` |

MCP tools, only with the flag on: `onchain_limits` (status, read-only; every profile),
`revoke_onchain_permission` (kill switch; `payments` and `full` profiles only).

## Checking it yourself

- **The contract.** `node scripts/verify-spend-permission-manager.mjs [--recompile]` (in `server/`) reads the
  deployed SpendPermissionManager on Base and Base Sepolia and compares it byte for byte with the verified
  source (Sourcify, the official repo at the deploy commit, optionally your own solc-js build).
- **The whole flow on a local fork.** `npm run test:onchain-e2e` (in `server/`, needs anvil from Foundry): Leeway against the
  deployed SpendPermissionManager code on a Base Sepolia fork, from the owner's signature to a refused over-limit spend,
  a new period and a revoke, with a JSON report of every transaction. What it proves and what it does not:
  [E2E-ONCHAIN.md](E2E-ONCHAIN.md).
- **The whole flow on Base Sepolia.** [E2E-0.8.md](E2E-0.8.md): a dry run without keys, then a real run with
  test funds (sign, two covered payments, one over the allowance, revoke, a verification table from the chain).
- **The signing page's SDK file.** `node scripts/vendor-base-account.mjs` downloads `@base-org/account@2.6.0`
  from npm, checks the tarball's npm integrity and the file's SRI hash, and rewrites `site/vendor/`;
  `--check` (part of `npm test`) checks the committed file offline.

Design notes and verified contract facts: [design/0.8-onchain-limits.md](design/0.8-onchain-limits.md).
