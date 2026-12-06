# On-chain limits: end-to-end run on a Base Sepolia fork, and the live testnet runbook

Status of the 0.8 on-chain limits ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)): **e2e on fork: done · live testnet run: owner step**.
The feature stays opt-in (`LEEWAY_ONCHAIN_LIMITS=spend-permissions`, off by default) and is not called released until
the owner's live run below is done.

There are two runs:

1. **The fork run** (`npm run test:onchain-e2e`, anyone, no funds, no keys to manage): Leeway against the real
   SpendPermissionManager code on a local fork of Base Sepolia. Done; the result is below.
2. **The live run** (`node scripts/e2e-onchain-limits.mjs --live`, the owner): the same flow on Base Sepolia itself,
   with faucet funds, a public bundler and, optionally, a passkey wallet. Still to do.

## What the fork run proves, and what it does not

A fork is a copy of Base Sepolia's state at one block, run locally by [anvil](https://book.getfoundry.sh/anvil/).
The contracts in it are the deployed ones: the same bytecode at the same addresses. Transactions on it are real EVM
executions, but they never reach Base Sepolia and nobody else sees them.

**It proves**, with Leeway's own code paths (the MCP server's `send_transaction` and `onchain_limits` tools, the
`onchain-limits` CLI, the policy as shipped: full profile, strict contract calls, no contract allowlist):

- the SpendPermissionManager at `0xf85210B21cC50302F477BA56686d2019dC9b67Ad` is the address in Coinbase's README
  ([coinbase/spend-permissions](https://github.com/coinbase/spend-permissions), "Deployments"; audited by Spearbit via
  Cantina, as that README states), and its runtime code on Base Sepolia has the pinned codehash
  `0x52485746e0e69bdb943d424484c356c7d3eb97599374f38b29e87dda34c521ee` (12,610 bytes), which Sourcify verifies as an
  exact match of Coinbase's source (checked live during the run when Sourcify answers);
- the owner flow as documented works against that contract: `onchain-limits init` writes the permission,
  `typed-data` prints the EIP-712 message, a not-yet-deployed Coinbase Smart Wallet v1.1 signs it (ERC-6492), and
  `store-signature` accepts it after ERC-1271 / ERC-6492 and an `approveWithSignature` dry run;
- Leeway pays within the allowance in one atomic ERC-4337 user operation `[approveWithSignature, spend, transfer]`
  (first payment) or `[spend, transfer]`, through the real EntryPoint v0.6, the real Coinbase Smart Wallet factory and
  the real Base Sepolia USDC contract, approved by policy, and nothing stays behind in the agent wallet;
- above the allowance Leeway sends nothing and routes the payment to owner approval with the documented reason
  (`… is above the on-chain allowance left this period …`); and when the agent key bypasses Leeway and pulls directly,
  the contract reverts with `ExceededSpendPermission`;
- after the period rolls over (`evm_increaseTime`) the allowance is available again and Leeway pays;
- after the owner's revoke (the transaction `onchain-limits revoke` prints for an EOA owner) Leeway sends nothing
  (`the owner revoked the on-chain permission`), and a direct pull reverts with `UnauthorizedSpendPermission`;
- the ledger and the chain agree on what was pulled in the period (`onchain_limits` reconciliation).

**It does not prove** (a fork is not a live run):

- **the bundler.** A local stand-in (`test/onchain-e2e/bundler.mjs`) sends `EntryPoint.handleOps` from an anvil dev
  account. Real bundlers (Pimlico, Coinbase Developer Platform) also apply ERC-7562 validation rules, their own gas
  estimation and fee policies, and can refuse an operation the EntryPoint would accept;
- **live network conditions**: public RPC rate limits, latency, reorgs, real gas fees, GoPlus answering for Base
  Sepolia addresses at that moment;
- **a passkey owner and the signing page.** The owner here is a Coinbase Smart Wallet owned by a throwaway EOA, with
  the manager among its initial owners. `site/permit.html` and the Base Account SDK are covered by
  `npm run test:permit-page` offline and by the live run;
- **real faucet funds.** ETH comes from anvil dev accounts; test USDC is minted on the fork by impersonating the USDC
  contract's `masterMinter`. That is a fork-only shortcut; the token contract itself is the deployed one;
- **the time jump against Leeway's own clock.** `evm_increaseTime` moves only the chain clock. Leeway's ledger keeps
  wall-clock times, so after the jump the reconciliation line compares different windows; the run asserts the
  reconciliation before the jump only.

## Run it

Needs Node 18.17 or later, `npm ci` in `server/`, network access to a public Base Sepolia RPC with historical state
(default `https://sepolia.base.org`), and anvil from [Foundry](https://getfoundry.sh). Without anvil or without the
RPC, the harness prints `SKIP onchain-e2e: …` and exits 0 (with `--require`, it exits 1). It is not part of `npm test`.

Foundry without a system-wide install: download the release archive for your platform from
[github.com/foundry-rs/foundry/releases](https://github.com/foundry-rs/foundry/releases) (the run below used v1.10.1,
`foundry_v1.10.1_win32_amd64.zip`), unpack it into any folder and point `ANVIL_BIN` at the `anvil` binary.

```
cd server
ANVIL_BIN=/path/to/anvil npm run test:onchain-e2e          # bash
$env:ANVIL_BIN="C:\path\to\anvil.exe"; npm run test:onchain-e2e   # PowerShell
```

| Variable | Default | |
|---|---|---|
| `ANVIL_BIN` | `anvil` on PATH, then `~/.foundry/bin/anvil` | the anvil binary |
| `E2E_FORK_RPC` | `https://sepolia.base.org` | upstream Base Sepolia RPC; must serve state at the fork block |
| `E2E_FORK_BLOCK` | `68330000` | fork block; its hash (`0xf7aa4903…3ffbaa`) is checked only for the default |
| `E2E_OUT` | `<tmp>/leeway-onchain-e2e-<time>` | `report.json`, `anvil.log`, `server-stderr.log`, the run's Leeway state |

What it does, in order: starts anvil on a free local port (forking at the pinned block, chain id 84532), checks the
fork and the contract, sets the fork clock to now, generates throwaway keys in memory (never printed, never written),
funds them from anvil dev accounts, runs the owner flow with the CLI, starts the MCP server and pays through it,
advances the clock, revokes, reads the end state, writes `report.json`, and stops anvil and the server.
The Leeway processes run with `test/onchain-e2e/fork-preload.mjs`: their Base Sepolia RPC is the fork, and a
transaction or user operation can only be sent to `127.0.0.1`. Their state (ledger, approvals, permission file) and
their home directory are inside `E2E_OUT`; no `LEEWAY_*` variable of your shell is passed on. It takes about a minute.

Expected output ends with:

```
✓ fork e2e passed: every step matched on the local Base Sepolia fork
```

`report.json` has, per step: what was expected, what was observed, the transaction hash, the decoded events
(`SpendPermissionApproved`, `SpendPermissionUsed`, `SpendPermissionRevoked`, USDC `Transfer`, `UserOperationEvent`,
`AccountDeployed`) or the decoded revert, and Leeway's tool answer. It names the accounts (addresses only) and the
permission, and lists what the fork run does not cover.

## Result: fork run on 2026-12-06

Leeway 1.0.1 at commit `619feac` (branch `feat/onchain-limits-e2e`), anvil 1.10.1, fork of Base Sepolia at block
68,330,000. All 16 steps passed. The hashes exist only on that local fork (fresh keys every run, so every run has its
own); they are not on Basescan.

| Step | Expected | Observed | Tx hash (local fork) |
|---|---|---|---|
| fork | chain 84532, block 68330000, pinned hash | as expected | |
| manager | `0xf852…67Ad`, 12,610 bytes, codehash `0x5248…21ee`, Leeway's typehash | as expected; Sourcify exact_match, same codehash | |
| fund | 3 ETH transfers, configureMinter, mint 5 USDC to the owner wallet | 5/5 succeeded, owner wallet 5 USDC | `0xc9319cf3…10e8c0` (mint) |
| init | 2 USDC per day, 7 days from 00:00 UTC, owner wallet to agent smart wallet | as expected | |
| owner-signs | typed-data = permission; store-signature via ERC-6492 + dry run; state `signed` | as expected | |
| pay-1 | 0.5 USDC: `[approveWithSignature, spend, transfer]`, approved by policy | sent, SpendPermissionApproved, SpendPermissionUsed 0.5, owner → agent → merchant 0.5 | `0x52a8e44c…6741a7` |
| pay-2 | 0.7 USDC: `[spend, transfer]`, period total 1.2 | as expected, 0.8 left | `0x1c9ac62f…75fcaf7` |
| reconcile | `onchain_limits`: active, spent 1.2, ledger = chain | ledger 1.2 vs chain 1.2, match | |
| over-leeway | 1.0 USDC with 0.8 left: `pending_approval`, owner approval, nothing sent | `1 USDC is above the on-chain allowance left this period (0.8 USDC of 2 USDC, …)`, no block mined | |
| over-contract | agent key pulls 1.0 directly: reverts `ExceededSpendPermission(2200000, 2000000)` | as expected | `0x605d3d00…4d32e1` |
| advance | `evm_increaseTime` 1 day: new period, spend 0 | period start +86400, spend 1.2 → 0 | |
| pay-next-period | 0.5 USDC in the new period | sent, period total 0.5 | `0x46cb1897…5002e2` |
| owner-revoke | the printed EOA-owner transaction; SpendPermissionRevoked; `isRevoked` true | as expected | `0x86785e45…78f820` |
| after-revoke-leeway | 0.1 USDC: `pending_approval`, `the owner revoked the on-chain permission`, nothing sent | as expected | |
| after-revoke-contract | agent key pulls directly: reverts `UnauthorizedSpendPermission()` | as expected | `0xcf7bf92c…4982b7` |
| end-state | owner wallet 3.3, merchant 1.7, agent smart wallet 0 USDC; 3 SpendPermissionUsed; state `revoked` | as expected | |

## The owner's live run on Base Sepolia

This is the step that remains. It uses the existing live script, `server/scripts/e2e-onchain-limits.mjs`
([E2E-0.8.md](E2E-0.8.md) has every detail and the troubleshooting table). Base Sepolia only: the script refuses any
other chain id. Run it from `server/` of the commit you want to release, after `npm ci`.

**1. Dry run, no keys** (simulation against the live Base Sepolia contracts, nothing sent):

```
node scripts/e2e-onchain-limits.mjs          # expect: ✓ dry run passed
npm run test:onchain-e2e                     # the fork run above, expect: ✓ fork e2e passed
```

**2. Two fresh test keys** (never a key that has held real funds), kept in the shell only:

```
node -e "import('viem/accounts').then(m=>{console.log('E2E_AGENT_KEY='+m.generatePrivateKey());console.log('E2E_OWNER_KEY='+m.generatePrivateKey())})"
```

For a passkey owner (Coinbase Smart Wallet / Base Account) instead of `E2E_OWNER_KEY`: `E2E_OWNER=passkey` and
`LEEWAY_SP_ACCOUNT=<your wallet address>`, and sign on the local signing page (`--serve`), see E2E-0.8.md.

**3. What to fund** (`node scripts/e2e-onchain-limits.mjs --live` with empty wallets prints these addresses and stops):

| Address | Amount | Where |
|---|---|---|
| owner wallet | at least 1.2 test USDC (2 is comfortable) | [faucet.circle.com](https://faucet.circle.com), Base Sepolia |
| agent smart wallet | about 0.002 Base Sepolia ETH (gas), or set `LEEWAY_PAYMASTER_URL` | [CDP faucet](https://portal.cdp.coinbase.com/products/faucet) or [Base network faucets](https://docs.base.org/base-chain/tools/network-faucets) |
| owner test EOA (only with `E2E_OWNER_KEY`) | about 0.0005 Base Sepolia ETH (the revoke) | same ETH faucets |

Bundler: Pimlico's public testnet endpoint by default; a Pimlico or CDP endpoint in `LEEWAY_BUNDLER_URL` is more
reliable.

**4. The run:**

```
node scripts/e2e-onchain-limits.mjs --live
```

Expected output, in order: `bundler ok`; the permission hash; `store-signature ✓`; two `✓ pay … sent ·
spend-permission` lines with Basescan links (the first one registers the signature); `✓ routed to owner approval
(nothing sent)` for 1.00 USDC with 0.80 left; `✓ revoke sent by the owner EOA` with a Basescan link; a payment after
the revoke routed to owner approval because the permission is revoked; then the verification table read from Base
Sepolia, ending with:

```
✓ E2E verified on chain
```

`node scripts/e2e-onchain-limits.mjs --live --verify` prints the table again at any time.

**5. What to keep as evidence:** the full console output, the Basescan links of the two payments and the revoke, and
the `--verify` table. With those, the roadmap's 0.8 row can move from "live testnet run: owner step" to done. The
live run does not repeat the period rollover (that needs waiting for 00:00 UTC); the fork run covers it. Releasing
0.8 on its own remains the owner's call.
