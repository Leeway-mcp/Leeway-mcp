# Signer E2E: the live run the owner does (checklist)

The pluggable signers ([SIGNERS.md](SIGNERS.md)) are a preview until they have been run against the live Privy, Turnkey, Safe and (for the `cdp` signer, new in 1.1.0) Coinbase Developer Platform services. The harness in `server/test/signers-e2e/` does that run on **testnets only**, with accounts and funds that only the owner can create, and writes the evidence the CHANGELOG cites when the signers leave preview. Design: [design/signers-e2e.md](design/signers-e2e.md).

Nothing here has been run yet. Everything below is prepared; each step needs the owner's own accounts.

The Zodiac Roles signer (`safe-roles`, preview) is not in the harness: its testnet run is manual, in [Zodiac Roles (`safe-roles`): manual testnet run](#zodiac-roles-safe-roles-manual-testnet-run) below, together with the refusal checks for the other signers that the harness does not run live.

## What a live run does

`node test/signers-e2e/run.mjs --record` (from `server/`) runs, for every provider you configured, the **happy paths** against the real API on a testnet: one tiny USDC transfer signed by Privy (`eth_signTransaction`, then `eth_sendTransaction`), one typed-data signature, the same for Turnkey, one native transfer from a Safe through its AllowanceModule, one Safe proposal. Every request goes through the real gate first (simulation, policy, reservation, ledger). It records what the providers answered into `test/signers-e2e/fixtures/live/*.json` (addresses and ids, never a credential or a header value) and writes `test/signers-e2e/evidence/<date>-<scenario>.json`. Afterwards the fault scenarios (timeouts, a tampered signed transaction) replay those live answers offline.

It refuses mainnets (`LEEWAY_E2E_*_CHAIN` must be a testnet), needs an explicit recipient, uses fresh temporary stores (never `~/.leeway-mcp`) and spends at most a few cents of testnet assets plus gas.

## Checklist

### 0. Machine

- [ ] Node 18.17 or later, `cd server && npm ci`.
- [ ] A fresh **testnet-only** agent key for the harness: `node -e "import('viem/accounts').then(m=>console.log(m.generatePrivateKey()))"`. It is the Safe delegate and proposer key below. Never reuse a key that holds mainnet funds.
- [ ] A recipient address for the test transfers you control (any testnet address of yours).

### 1. Privy (Base Sepolia)

- [ ] Privy dashboard: create an app; note the **app id** and **app secret**.
- [ ] Create an **authorization key** (P-256); copy the `wallet-auth:…` private key once.
- [ ] Create an Ethereum server wallet with that key as its **owner**; note the **wallet id**.
- [ ] Attach a policy that allows `eth_signTransaction`, `eth_sendTransaction` and `eth_signTypedData_v4` on chain `84532` to the USDC contract `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (example in [SIGNERS.md](SIGNERS.md#mirror-the-limits-in-a-privy-policy)). Without a policy Privy signs anything; the doctor check warns.
- [ ] Fund the wallet: Base Sepolia ETH for gas (a faucet) and a little Base Sepolia USDC (Circle's faucet).
- [ ] Check first, without signing: `LEEWAY_SIGNER=privy LEEWAY_PRIVY_APP_ID=… LEEWAY_PRIVY_APP_SECRET=… LEEWAY_PRIVY_WALLET_ID=… LEEWAY_PRIVY_AUTHORIZATION_KEY=… LEEWAY_EXECUTION_CHAINS=base-sepolia npx leeway-mcp doctor` shows `✓ signer` and the `signer check` rows (wallet read, owner and key, policies).

### 2. Turnkey (Base Sepolia)

- [ ] Turnkey dashboard: create an organization (or a sub-organization) and an **API-only user** with a P-256 API key; note the **organization id**, the API **public key** (66 hex) and **private key** (64 hex).
- [ ] Create a wallet with an Ethereum account; note its **address** (`LEEWAY_TURNKEY_SIGN_WITH`).
- [ ] Policies for that user: allow `ACTIVITY_TYPE_SIGN_TRANSACTION_V2` with `eth.tx.chain_id == 84532` and `ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2` for the USDC domain (examples in [SIGNERS.md](SIGNERS.md#mirror-the-limits-in-a-turnkey-policy)). No `consensus` on these, or the run ends with an unknown outcome.
- [ ] Fund the account: Base Sepolia ETH and USDC.
- [ ] Free plan: 1 request per second. The harness runs one spend at a time; do not run other Turnkey clients meanwhile.
- [ ] `doctor` with `LEEWAY_SIGNER=turnkey …` shows `signer check: turnkey: API user … (stamp accepted, nothing signed)`.

### 2b. Coinbase Developer Platform (Base Sepolia)

The `cdp` signer (preview, new in 1.1.0) has only been tested against a mock CDP API built from CDP's documentation; its cassettes in `fixtures/cdp-*.json` say `"source": "synthetic from docs, not recorded live"`. This step replaces them with what CDP really answers.

- [ ] CDP portal (portal.cdp.coinbase.com): create a project; under API keys create a **Secret API key** with the Ed25519 algorithm (note the **key id** and the **secret**, a base64 string of 64 bytes); create a **wallet secret** (shown once).
- [ ] Create an EVM account (in the portal, or `POST /v2/evm/accounts` with a name such as `leeway-e2e`); note its **address**.
- [ ] Create an **account policy** with `accept` rules for `signEvmTransaction` and `signEvmTypedData` limited to the Base Sepolia USDC contract `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, and for `sendEvmTransaction` with `evmNetwork` `base-sepolia` (example in [SIGNERS.md](SIGNERS.md#mirror-the-limits-in-a-cdp-policy)); attach it to the account (`PUT /v2/evm/accounts/{address}` with `accountPolicy`). Without a policy CDP signs anything; the doctor check warns.
- [ ] Fund the account: Base Sepolia ETH for gas (CDP's faucet or another) and a little Base Sepolia USDC (Circle's faucet).
- [ ] Check first, without signing: `LEEWAY_SIGNER=cdp LEEWAY_CDP_API_KEY_ID=… LEEWAY_CDP_API_KEY_SECRET=… LEEWAY_CDP_WALLET_SECRET=… LEEWAY_CDP_ACCOUNT=0x… LEEWAY_EXECUTION_CHAINS=base-sepolia npx leeway-mcp doctor` (from the checkout: `node src/index.js doctor`) shows `✓ signer cdp` and `signer check` rows: the account and its address, the network, the project and account policies with their rules. It does not test the wallet secret (only a signing request does).
- [ ] Note what the run shows for the open points in [design/signers-e2e.md](design/signers-e2e.md#14-coinbase-developer-platform-server-wallet-v2): the HTTP status of a policy refusal (manual check E3 below), that the bearer token as Leeway builds it is accepted (any request), and that the replayed `X-Idempotency-Key` returns the first transaction hash (`cdp-idempotent`).

### 3. Safe AllowanceModule (Ethereum Sepolia)

Base Sepolia has no official AllowanceModule deployment; Sepolia has v0.1.0 at `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134`.

- [ ] Safe{Wallet}: create a Safe on **Sepolia** (1-of-1 is enough for the test), fund it with Sepolia ETH.
- [ ] Settings, Spending limits: add a limit for the **harness agent key's address** (step 0), e.g. 0.01 ETH per day. This enables the module and adds the key as a delegate.
- [ ] Send the agent key a little Sepolia ETH for gas.
- [ ] `doctor` with `LEEWAY_SIGNER=safe-allowance LEEWAY_SAFE_ADDRESS=0x… LEEWAY_SAFE_CHAIN=sepolia LEEWAY_EXECUTION_CHAINS=sepolia LEEWAY_AGENT_KEY=<harness key>` shows the module enabled, the ETH allowance and the delegate's gas.

### 4. Safe proposals (Base Sepolia)

- [ ] Safe{Wallet}: a Safe on **Base Sepolia** (the hosted Transaction Service serves it as `basesep`); fund it with a little Base Sepolia ETH.
- [ ] Settings, Setup, Proposers: add the harness agent key's address as a proposer (it can propose and execute a fully signed transaction, never sign).
- [ ] developer.safe.global: create an **API key** (a JWT with an expiry you choose).
- [ ] `doctor` with `LEEWAY_SIGNER=safe-propose LEEWAY_SAFE_ADDRESS=0x… LEEWAY_SAFE_CHAIN=base-sepolia LEEWAY_SAFE_API_KEY=… LEEWAY_AGENT_KEY=<harness key>` shows the Safe on chain, the service knowing it, and the key listed as a proposer.

### 5. Environment for the run

Set only the providers you prepared; the harness skips the others. Put the values in the shell, never in `config.env` or a committed file.

| Variable | Meaning |
|---|---|
| `LEEWAY_E2E_KEY` | the harness agent key (step 0): local signer for the Safe delegate / proposer, testnet only |
| `LEEWAY_E2E_RECIPIENT` | the address the test transfers go to (required) |
| `LEEWAY_E2E_AMOUNT_USDC`, `LEEWAY_E2E_AMOUNT_ETH` | amounts per transfer (defaults `0.001` and `0.0001`) |
| `LEEWAY_E2E_CHAIN` | chain for Privy and Turnkey (default `base-sepolia`) |
| `LEEWAY_E2E_RPC_URL` | optional: your own RPC for that chain (default: the public RPC in `data.js`) |
| `LEEWAY_E2E_PRIVY_APP_ID`, `LEEWAY_E2E_PRIVY_APP_SECRET`, `LEEWAY_E2E_PRIVY_WALLET_ID`, `LEEWAY_E2E_PRIVY_AUTHORIZATION_KEY` | step 1 |
| `LEEWAY_E2E_TURNKEY_ORGANIZATION_ID`, `LEEWAY_E2E_TURNKEY_API_PUBLIC_KEY`, `LEEWAY_E2E_TURNKEY_API_PRIVATE_KEY`, `LEEWAY_E2E_TURNKEY_SIGN_WITH` | step 2 |
| `LEEWAY_E2E_CDP_API_KEY_ID`, `LEEWAY_E2E_CDP_API_KEY_SECRET`, `LEEWAY_E2E_CDP_WALLET_SECRET`, `LEEWAY_E2E_CDP_ACCOUNT` (address or name) | step 2b |
| `LEEWAY_E2E_SAFE_ALLOWANCE_ADDRESS`, `LEEWAY_E2E_SAFE_ALLOWANCE_CHAIN` (default `sepolia`), `LEEWAY_E2E_SAFE_ALLOWANCE_MODULE` (only off the pinned chains) | step 3 |
| `LEEWAY_E2E_SAFE_PROPOSE_ADDRESS`, `LEEWAY_E2E_SAFE_PROPOSE_CHAIN` (default `base-sepolia`), `LEEWAY_E2E_SAFE_API_KEY`, `LEEWAY_E2E_SAFE_TX_SERVICE_URL` (only for your own service) | step 4 |

### 6. Run

```bash
cd server
node test/signers-e2e/run.mjs --list                 # the scenarios and which run live
node test/signers-e2e/run.mjs --record               # the live run; add --provider privy to do one provider at a time
node test/signers-e2e/run.mjs --record --provider cdp   # CDP only: cdp-happy, cdp-send-happy, cdp-typed-data, cdp-idempotent
node test/signers-e2e/run.mjs                        # replay: now prefers the live cassettes, fault scenarios included
npm test                                             # the full suite replays them too
```

Expected: every `✓`, one `→ fixtures/live/<scenario>.json` and one `→ evidence <date>-<scenario>.json` per live scenario, transaction hashes with explorer links in the evidence, and in Safe{Wallet} one queued proposal from the harness (reject or execute it; Leeway counts it as a spend only if it executes). A `✕` names the provider's reason (the same text `send_transaction` would return); fix the account setup and rerun that provider.

### 7. Afterwards

- [ ] Review `test/signers-e2e/fixtures/live/*.json` and `test/signers-e2e/evidence/*.json`: they contain your testnet addresses, wallet ids and organization id, no secrets (header values are never stored; registered secrets are redacted). Commit them if you agree to publish those identifiers; otherwise keep them out of the repository and cite them privately.
- [ ] CHANGELOG: move the signers out of preview citing the evidence files; ROADMAP and SIGNERS.md status lines.
- [ ] Rotate or delete the harness key, the Privy authorization key, the CDP API key and wallet secret, and the Safe API key if you do not keep using them.
- [ ] CDP: once `fixtures/live/cdp-*.json` exist, the replay prefers them; the synthetic `fixtures/cdp-*.json` stay for the mock-only scenarios (policy refusal, 429, 5xx, wrong network, EIP-7702). If CDP's real answers differ from the documented shapes (the policy refusal's status, an error body), fix `cdp.js` and the mock, re-record with `--record=mock --provider cdp`, and list the differences in the design notes.

### 8. Nightly canary (optional, after the first live run)

`.github/workflows/testnet-canary.yml` runs the `cdp` part of this harness (`server/scripts/testnet-canary.mjs`, which starts `run.mjs --record --provider cdp`) once a night and on demand, so a change on CDP's side or in Leeway shows up as a red run. It is in the repository but does nothing until you set it up; without the credentials every run skips and says so in the job summary.

- [ ] Repository settings, Environments: create `testnet-canary`. Under deployment branches and tags allow `main` only (the schedule runs on the default branch). Required reviewers would hold every nightly run until someone approves it; leave them off unless that is what you want.
- [ ] Environment secrets (testnet-only values, never the ones of an account with mainnet funds): `LEEWAY_E2E_CDP_API_KEY_ID`, `LEEWAY_E2E_CDP_API_KEY_SECRET`, `LEEWAY_E2E_CDP_WALLET_SECRET`, `LEEWAY_E2E_KEY`. Environment variables: `LEEWAY_E2E_CDP_ACCOUNT`, `LEEWAY_E2E_RECIPIENT`.
- [ ] Keep the account funded: each run sends a few testnet transfers of 0.001 USDC or 0.0001 ETH each, plus gas. The chain (Base Sepolia) and the amounts are fixed in the script; an environment variable cannot change them. An empty account shows up as a failed run.

What it guards against: the job has no pull-request trigger and does not run in forks, so the environment's secrets reach only this job, on the schedule or a manual run by someone with write access (a re-run uses them again). The workflow token is read-only and checkout does not keep it. The script passes the harness only the canary variables, writes its output to the log with every credential value replaced by `[redacted]`, uploads nothing (cassettes and evidence stay on the runner), and puts only the date, the commit, the counts and the check names in the job summary, never a provider's answer. `server/test/testnet-canary.js` checks the workflow and the script offline. To stop it, delete the environment's secrets or disable the workflow.

## Zodiac Roles (`safe-roles`): manual testnet run

Everything runs from `server/` of the branch under test, isolated from your real setup: its own state directory, `LEEWAY_CONFIG=none`, the `full` profile, strict contract calls on, no contract allowlist.

```bash
cd server && npm ci && npm test          # must end with exit code 0 before any live run
export LEEWAY_CONFIG=none LEEWAY_EXECUTION=on
export LEEWAY_LEDGER=$HOME/.leeway-mcp/e2e-signers/ledger.json LEEWAY_APPROVALS=$HOME/.leeway-mcp/e2e-signers/approvals.json
export LEEWAY_DAILY_LIMIT_USD=20 LEEWAY_PER_TX_LIMIT_USD=5 LEEWAY_HARD_CAP_USD=50 LEEWAY_MICRO_ALLOWANCE_USD=1
```

Use a throwaway agent key for every run (`npx leeway-mcp init-wallet`, or `LEEWAY_AGENT_KEY`). Never a key that holds mainnet funds.

### A. Zodiac Roles (`safe-roles`, preview) on Base Sepolia

Roles v2 is deployed on Base Sepolia and Sepolia (zodiaceco/zodiac-modifier-roles-v2, README deployments). Design: [design/signers-zodiac.md](design/signers-zodiac.md).

#### A1. Set up the Safe and the role (Safe owners)

1. Create a Safe on **Base Sepolia** in Safe{Wallet}; fund it with Base Sepolia ETH and test USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`).
2. Open the Roles app (roles.gnosisguild.org), connect the Safe, **create a Roles modifier** for it (the app deploys a minimal proxy and enables it as a module on the Safe). Note its address: `LEEWAY_SAFE_ROLES_MODIFIER`.
3. Create a role, label `agent-payments` (`LEEWAY_SAFE_ROLE_KEY=agent-payments`; the app shows the bytes32 key too, either form works).
4. Scope it: target the USDC contract, allow `transfer(address,uint256)`; add an allowance of 10 USDC per day on the amount; allow native sends if you want to test them. No delegatecall.
5. Assign the role to the agent key (its address: `npx leeway-mcp doctor` once configured, or the `wallet_info` tool). Send the agent key 0.01 Base Sepolia ETH for gas.

#### A2. Configure Leeway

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

#### A3. The run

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

#### A4. What to look for

- Nothing ever reached the chain from a `blocked` or `pending_approval` answer (check the agent key's nonce on the explorer).
- The counterparty in the ledger is the **merchant**, not the modifier and not the token.
- A Roles refusal arrives before any signature and names the `Status`.
- `doctor` and `wallet_info` show identifiers only, never the agent key; `doctor` names the modifier's mastercopy and warns when it is not the Roles v2 contract.
- A modifier call that reverts on chain (for example the role allowance was consumed between Leeway's dry run and the send) comes back as `sent` with `onchain_status: reverted`, and it **still counts in `spending_report`**, like every reverted transaction: check the explorer before retrying, and expect the daily budget to be lower by that amount until the day rolls over.


## Manual refusal checks for the other signers

The harness records the happy paths live and replays the faults offline; these refusals are checked by hand during the same testnet session.

### B. Safe AllowanceModule (`safe-allowance`) on Sepolia

Base Sepolia has no official AllowanceModule deployment; use **Ethereum Sepolia** (v0.1.0 at `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134`). Steps are in SIGNERS.md, "Testing on Sepolia". Run: a transfer within the allowance (`sent`), one above it (`blocked`, the amount left is named), an `approve` (`blocked`, transfers only), a transfer parked by the per-transaction limit (nothing on chain), and the module disabled (`blocked`).

### C. Safe proposals (`safe-propose`) on Base Sepolia

Add the agent key as a **proposer** of a Base Sepolia Safe, create an API key at developer.safe.global, set `LEEWAY_SIGNER=safe-propose LEEWAY_SAFE_ADDRESS=… LEEWAY_SAFE_CHAIN=base-sepolia LEEWAY_SAFE_API_KEY=…`. Run: a transfer (`proposed`, visible in the Safe queue with the Leeway origin, `safe_proposed` in the ledger, no spend); execute it as the owners, then `leeway-mcp safe-proposals`: one spend entry dated by the `ExecutionSuccess` block; reject another proposal in the Safe app: settled as replaced, no spend; a denylisted recipient: `blocked`, nothing proposed.

### D. Privy and Turnkey

Create a test wallet in each dashboard with the policy examples of SIGNERS.md (Base Sepolia USDC only, 25 USDC per request). Run: a transfer within the policy (`sent`; the explorer shows the provider wallet as the sender), one the provider's policy denies (`failed`, `broadcast: not_sent`, reservation released), and an `x402_pay` against a test endpoint (the typed-data signature recovers to the wallet).

### E. Coinbase Developer Platform (`cdp`, preview)

With the account and policy of step 2b, on Base Sepolia, through `send_transaction` (and `x402_pay` against a test endpoint):

| # | Call | Expected |
|---|---|---|
| 1 | USDC `transfer(recipient, 0.001 USDC)` | `sent`, `signer: cdp`; the explorer shows the CDP account as the sender |
| 2 | the same with `LEEWAY_CDP_BROADCAST=cdp` | `sent`; Leeway did not broadcast (CDP did) |
| 3 | a transfer to a contract the CDP policy does not list (for example a second ERC-20 you hold; approve it in Leeway if asked) | `failed`, `broadcast: not_sent`, the reason names `policy_violation`; note the HTTP status CDP used (the docs do not state it) |
| 4 | a native send of 0.0001 ETH (the policy above allows only the USDC contract) | `failed`, `not_sent`, refused by the CDP policy |
| 5 | `send_transaction` on `polygon-amoy` (add it to `LEEWAY_EXECUTION_CHAINS`) | `failed`, `not_sent`, "does not sign on polygon-amoy"; nothing reaches CDP |
| 6 | the same call twice with the same `idempotency_key` | the second answer is `idempotency: replayed` with the same hash; one transaction on the explorer |
| 7 | pause the account policy in the portal, run `doctor` | `signer check` warns that the policy is paused; resume it |
| 8 | `x402_pay` against a test endpoint | the typed-data signature recovers to the CDP account |

### Reporting the manual run

For each signer: date, chain, the environment (identifiers only, never a secret), the table above with the actual answers and transaction hashes, and anything that differed from the expectation. File it under `docs/releases/` with the release that takes the signer out of preview.

## What the live run cannot show

The fault paths (no answer, a tampered signed transaction, a nonce race, Transaction Service lag) are not produced live; they replay the live cassettes with the fault injected at the transport, which proves Leeway's handling of a real answer shape under those faults, not the provider's behaviour under load. The 0.8 on-chain limits are not part of this run (they work with the local and smart signers only).
