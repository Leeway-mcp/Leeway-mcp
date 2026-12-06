# Signer E2E: the live run the owner does (checklist)

The pluggable signers ([SIGNERS.md](SIGNERS.md)) are a preview until they have been run against the live Privy, Turnkey and Safe services. The harness in `server/test/signers-e2e/` does that run on **testnets only**, with accounts and funds that only the owner can create, and writes the evidence the CHANGELOG cites when the signers leave preview. Design: [design/signers-e2e.md](design/signers-e2e.md).

Nothing here has been run yet. Everything below is prepared; each step needs the owner's own accounts.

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
| `LEEWAY_E2E_SAFE_ALLOWANCE_ADDRESS`, `LEEWAY_E2E_SAFE_ALLOWANCE_CHAIN` (default `sepolia`), `LEEWAY_E2E_SAFE_ALLOWANCE_MODULE` (only off the pinned chains) | step 3 |
| `LEEWAY_E2E_SAFE_PROPOSE_ADDRESS`, `LEEWAY_E2E_SAFE_PROPOSE_CHAIN` (default `base-sepolia`), `LEEWAY_E2E_SAFE_API_KEY`, `LEEWAY_E2E_SAFE_TX_SERVICE_URL` (only for your own service) | step 4 |

### 6. Run

```bash
cd server
node test/signers-e2e/run.mjs --list                 # the scenarios and which run live
node test/signers-e2e/run.mjs --record               # the live run; add --provider privy to do one provider at a time
node test/signers-e2e/run.mjs                        # replay: now prefers the live cassettes, fault scenarios included
npm test                                             # the full suite replays them too
```

Expected: every `✓`, one `→ fixtures/live/<scenario>.json` and one `→ evidence <date>-<scenario>.json` per live scenario, transaction hashes with explorer links in the evidence, and in Safe{Wallet} one queued proposal from the harness (reject or execute it; Leeway counts it as a spend only if it executes). A `✕` names the provider's reason (the same text `send_transaction` would return); fix the account setup and rerun that provider.

### 7. Afterwards

- [ ] Review `test/signers-e2e/fixtures/live/*.json` and `test/signers-e2e/evidence/*.json`: they contain your testnet addresses, wallet ids and organization id, no secrets (header values are never stored; registered secrets are redacted). Commit them if you agree to publish those identifiers; otherwise keep them out of the repository and cite them privately.
- [ ] CHANGELOG: move the signers out of preview citing the evidence files; ROADMAP and SIGNERS.md status lines.
- [ ] Rotate or delete the harness key, the Privy authorization key and the Safe API key if you do not keep using them.

## What the live run cannot show

The fault paths (no answer, a tampered signed transaction, a nonce race, Transaction Service lag) are not produced live; they replay the live cassettes with the fault injected at the transport, which proves Leeway's handling of a real answer shape under those faults, not the provider's behaviour under load. The 0.8 on-chain limits are not part of this run (they work with the local and smart signers only).
