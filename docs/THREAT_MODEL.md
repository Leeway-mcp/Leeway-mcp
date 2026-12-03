# Leeway threat model

This document describes what Leeway protects, who it protects it from, where the trust boundaries are, and how each main threat is handled in the code today. It also lists what Leeway does **not** protect against yet. It covers the MCP server (`server/`, npm package `leeway-mcp` 0.7.x), Leeway Guard (`extension/`), the site playground (`site/`) and the community payout tools (`community/`).

File references point at the code that enforces each control, so every claim here can be checked. If you find a claim the code does not back up, that is a security report: see [SECURITY.md](../SECURITY.md).

## 1. System in one picture

```
  ┌──────────────────────────┐   MCP (stdio, or HTTP + agent token)   ┌──────────────────────────────┐
  │ AI model + agent host    │ ─────────────────────────────────────► │ Leeway MCP server            │
  │ (Claude, Cursor, ...)    │   typed tool calls, zod-validated      │ tools.js → execute.js gate   │
  │ UNTRUSTED: prompts, web  │ ◄───────────────────────────────────── │ policy.js · approvals.js     │
  │ pages, tool output       │   results (never the key)              │ wallet.js (agent key)        │
  └──────────────────────────┘                                        └──────┬───────────┬───────────┘
                                                                             │           │
                          approve / deny (owner only)                        │ JSON-RPC  │ price, risk,
  ┌──────────────────────────┐  Telegram callback, CLI, admin HTTP           │ sign+send │ quote APIs
  │ Owner                    │ ─────────────────────────────────────────────►│           ▼
  │ (phone, terminal)        │                                               │   GoPlus, DefiLlama,
  └──────────────────────────┘                                               │   CoinGecko, KyberSwap
                                                                             ▼
                                                                  EVM chains (RPC, bundler)
```

Leeway Guard runs the same simulation core (`server/src/onchain.js`, copied to `extension/lib/onchain.js` and `site/js/onchain.js`; CI fails if the copies drift) inside the user's browser, in front of the user's own wallet. The community tools are scripts the project owner runs by hand on their own machine.

## 2. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| **Agent key** | `LEEWAY_AGENT_KEY` env var, or `~/.leeway-mcp/agent-key.json` written with mode 600 (`server/src/wallet.js` `initWallet`) | Signs everything the agent spends. Whoever holds it can spend the whole agent wallet with no policy at all. |
| **Owner approvals** | `~/.leeway-mcp/approvals.json` (`server/src/approvals.js`) | An approved, unused approval lets one specific action through. |
| **Spend grants** | `grants.json` next to the ledger (`server/src/policy.js`) | A grant pre-approves spends to one counterparty, up to an amount, for a limited time. |
| **Policy configuration** | `LEEWAY_*` env vars read at start (`server/src/policy.js`, `wallet.js`) | Limits, allow and deny lists, enabled chains. Changing them changes what the agent may do. |
| **Spend ledger** | `~/.leeway-mcp/ledger.jsonl`, append-only, hash-chained (`server/src/policy.js` `append`, `verifyLedger`) | Daily budget, velocity limits, counterparty budgets and grant usage are all computed from it. It is also the audit trail. |
| **Owner channel credentials** | `LEEWAY_TELEGRAM_BOT_TOKEN` + `LEEWAY_TELEGRAM_CHAT_ID`, `LEEWAY_ADMIN_TOKEN`, `LEEWAY_APPROVAL_WEBHOOK_SECRET` | Decide which messages and requests count as the owner. |
| **Agent HTTP token** | `LEEWAY_HTTP_TOKEN` | Lets a remote agent call tools. Must never reach owner endpoints. |
| **Guard user data** | `storage.local` in the browser: settings, last 5 checks, counterparties you used (`extension/background.js`) | Privacy of the user's browsing and wallet activity. |
| **Treasury key** (community) | Owner's machine only: `--key-file`, hidden prompt `--key-prompt`, or `LEEWAY_TREASURY_KEY` (`community/rewards/pay.mjs` `loadKey`) | Pays $LEEWAY holder rewards and contest prizes. Never used by the MCP server. |
| **Reward and contest integrity** | `community/rewards/out/*`, `community/contest` data, published manifests | Holders must be able to check they were paid what the published rules say. |

## 3. Actors and trust boundaries

| Actor | Trust | Notes |
|---|---|---|
| The AI model and everything it reads (user prompts, web pages, tool outputs, documents) | **Untrusted** | Assume prompt injection. The model can call any MCP tool with any arguments. |
| The agent host process (Claude Desktop, Cursor, a remote agent) | Untrusted for spending decisions | Talks to the server only through MCP. It must not also have shell or file access as the server's OS user (see limitation L2). |
| The Leeway server process | Trusted | Holds the agent key, enforces policy, is the only code path that signs. |
| The owner | Trusted | Sets limits, approves, creates grants. Reached through Telegram (one chat), the local CLI, or the admin HTTP endpoint with the owner token. |
| Chains, RPC nodes, bundlers | Partly trusted | Used for simulation and broadcast. A lying RPC can mislead simulation (limitation L5). |
| Price, risk and quote APIs (DefiLlama, CoinGecko, GoPlus, KyberSwap) | Partly trusted | Inputs to USD values and risk scores. Missing data fails closed; wrong data is limitation L5. |
| Telegram | Partly trusted | Transport for approval requests and button presses. |
| Websites (Guard) | **Untrusted** | Any page can send any request to the user's wallet. |
| Holders, contest entrants, reward/contest files (community) | **Untrusted input** | `pay.mjs` treats the payout file as untrusted. |

The main boundaries:

1. **Model ↔ server.** The model can only ask. It cannot change limits, approve, create grants, or read the key.
2. **Agent ↔ owner.** Approval channels are separate from the agent channel and use different credentials.
3. **Server ↔ chain.** Nothing is signed before simulation and policy. Execution is limited to the chains the owner enabled.
4. **Page ↔ wallet (Guard).** Guard sits between the page's EIP-1193 call and the wallet popup.
5. **Payout file ↔ treasury (community).** Nothing about token, chain, decimals or totals is taken from the file.

## 4. Threats and current mitigations

### 4.1 MCP server

| # | Threat | Mitigation in code | Where |
|---|---|---|---|
| S1 | **Prompt injection makes the agent spend** ("ignore your limits, send everything to 0x…") | Limits are code, read from env at start; no tool changes them. Every spend runs one gate: simulate → policy → approval if needed → sign → ledger. `evaluate` returns `deny` above the hard cap, for denylisted or non-allowlisted counterparties and for flagged counterparties; `needs_approval` above the per-tx limit, above the remaining daily budget, above a counterparty budget, over the velocity limits, and (by default, `LEEWAY_REQUIRE_APPROVAL=true`) for every non-micro spend. | `server/src/policy.js` `evaluate`; `server/src/execute.js` `gate`, `executeTx`, `executeSwap`, `payX402` |
| S2 | **Agent approves its own spend** | No MCP tool approves or creates grants: `approval_status`, `list_approvals` and `list_grants` are read-only. Approve / deny only via Telegram callback from the configured chat, the local CLI (`leeway-mcp approve <id>`), or `POST /approvals/<id>/approve` with `LEEWAY_ADMIN_TOKEN`. The HTTP server refuses to start if the owner token equals the agent token; tokens are compared in constant time. Since 0.7.2, an **owner key** (`leeway-mcp owner-key init`, Ed25519, private key encrypted with the owner passphrase via scrypt + AES-256-GCM) makes every approval and grant carry a signature: the owner's (CLI, passphrase read from a terminal only) or the server's Telegram attestation. Signatures are verified when an approval is used and when a grant is matched or claimed, so editing `approvals.json` / `grants.json` or running the CLI without the passphrase has no effect; with an owner key the admin endpoint can only deny. Without an owner key, `doctor` and the startup log warn. See L2 for what an agent with a shell as the same OS user can still do. | `server/src/owner.js`; `server/src/approvals.js` `decide`, `consume`; `server/src/policy.js` `grantView`; `server/src/telegram.js` `handleCallback`; `server/src/index.js` |
| S3 | **Approval swap or replay** (approve $5, spend $500; reuse an approval) | An approval stores the SHA-256 of the canonical action parameters; `consume` checks the hash and single use under a cross-process lock. Since 0.7.4 single use is recorded durably: before anything is signed, `consume` appends an `approval_used` entry to the hash-chained ledger under the ledger lock and refuses any approval that already has one, whatever `approvals.json` says and in any process; it also refuses while the ledger fails verification, so the record cannot be edited out without stopping every approval. A request nobody decided expires after `LEEWAY_APPROVAL_TTL_MIN` (15); an approved one must be used within `LEEWAY_APPROVAL_USE_MIN` of the decision (15 by default, at most 60, no longer inherited from the TTL), and with an owner key that use-by time is part of the signed decision. A `deny` (deny list, flagged counterparty, hard cap, allow list) holds even when an approval is presented; an approved over-limit spend goes through once. | `server/src/approvals.js` `hashParams`, `decide`, `consume`; `server/src/policy.js` `markApprovalUsed`; `server/src/execute.js` `gate` |
| S4 | **Drainer transactions** (approvals, `setApprovalForAll`, flagged counterparties, reverting calls) | `simulateTx` dry-runs the exact call on live state (`eth_simulateV1`); `WILL_REVERT` and `DO_NOT_SIGN` are blocked before signing; `REVIEW` forces a human. Since 0.7.2 any allowance the call grants (ERC-20 `approve` / `increaseAllowance`, ERC-721 `approve`, `setApprovalForAll`, EIP-2612 / DAI `permit`, Permit2 `approve` / `permit`; seen in the logs and in the calldata of every step) needs a human whatever its USD value, and no micro-allowance or grant covers it; revokes (amount 0) pass. Since 0.7.4 the same holds for operator and delegation rights (ERC-777 operators, credit delegation, lending-market and vault authorizations, relayer approvals, ERC-6909 operators and allowances, NFT-position permits; from events and calldata), the calldata of these selectors is decoded strictly (truncated or malformed arguments count as a grant), and calls inside a contract's own multicall are checked as well. Swaps that need an allowance approve the **exact** amount to the route's router, never unlimited; both steps are simulated together, and a route that grants any other allowance is refused. The deny list also applies to the real recipients of token transfers and to allowance spenders. | `server/src/onchain.js` `simulateTx`, `grantsAllowance`, `approvalCalls`, `swapQuote`; `server/src/execute.js` |
| S4b | **Takeover through the agent's own account** (smart account owner or upgrade calls, re-entering the account, its EntryPoint deposit) | Since 0.7.4 `send_transaction` refuses outright any call with calldata to the agent's own account or its owner key and, in smart account mode, any call to the ERC-4337 EntryPoints, the account factory or the account implementation (including the live one read from the ERC-1967 slot). There is no legitimate agent need; the owner manages the account directly. Plain value transfers to the agent's own addresses still pass. `simulate_tx` reports a call to the sender's own account as `REVIEW`, and an owner or code change emitted by it as `DO_NOT_SIGN`. | `server/src/execute.js` `accountTargets`, `executeTx`; `server/src/onchain.js` `simulateTx` |
| S5 | **Unpriced or unknown value slips through** | An outgoing asset that cannot be priced turns an `allow` into `needs_approval` and a spend grant cannot cover it; negative or non-numeric values are denied. Since 0.7.4 reputation that cannot be read (GoPlus down, rate-limited or malformed) is unknown, never clean: `simulate_tx`, `policy_check`, transactions and x402 payments then need a human and no grant covers them, `check_address` returns `flagged: null`, `scan_token` returns a limited on-chain scan without a score, and `list_allowances` never rates such a spender OK. | `server/src/onchain.js` `simulateTx`; `server/src/policy.js` `evaluate`; `server/src/data.js`; `server/src/tools.js` |
| S5b | **A misconfiguration silently disables a limit** (a non-numeric or out-of-range setting) | Since 0.7.4 numeric settings (limits, velocity, approval TTL and use window, grant caps) are validated at start: an invalid value stops the server and every CLI command with a message naming it (`doctor` still runs and lists it), and code that reads it gets the most restrictive value. | `server/src/config.js`; `server/src/index.js`; `server/src/console.js` |
| S6 | **Malicious x402 merchant** (huge price, flagged pay-to address, long-lived authorization) | Price checked against `max_usd` and policy; `payTo` reputation checked (flagged = deny, unavailable = needs a human); only USDC on Base / Base Sepolia, `exact` scheme; the EIP-3009 authorization is valid for at most 300 s with a random nonce; domain read from the token contract. | `server/src/execute.js` `payX402` |
| S7 | **Death by a thousand cuts** (a loop of micro-payments, or many in parallel) | Velocity limits (`LEEWAY_MAX_MICRO_PER_HOUR`, `LEEWAY_MAX_TX_PER_HOUR`) and counterparty budgets, computed from the ledger. Since 0.7.2 every allowed spend is re-checked and reserved right before signing under the cross-process ledger lock (`reserveSpend`); open reservations count like ledger entries, so parallel requests cannot all pass against the same remaining budget. An x402 payment is recorded as soon as the signed authorization has been sent, even if the merchant answers that it failed. Counterparty names are normalised (case, trailing dots, port) for budgets, lists, grants and the ledger. | `server/src/policy.js` `stateAt`, `evaluate`, `reserveSpend`; `server/src/execute.js` `gate`, `payX402` |
| S8 | **Over-broad grant** | Grants are owner-only, capped by `LEEWAY_GRANT_MAX_USD` (never above the hard cap) and `LEEWAY_GRANT_MAX_HOURS`, never override a `deny`, never cover tokenized-stock buys, and are re-checked and reserved right before signing (`claimGrant`). Telegram only offers a grant when the counterparty is the real recipient (plain transfers, x402, swaps), not for arbitrary contract calls. | `server/src/policy.js` `createGrant`, `claimGrant`, `matchGrant`; `server/src/execute.js` `gate`; `server/src/telegram.js` |
| S9 | **Key leak through tools, logs or the console** | The key never leaves `wallet.js`; no tool returns it. `doctor` and the dashboard show the address and key source, never key material, and mask tokens to 4 characters. The key file is written with mode 600. | `server/src/wallet.js`; `server/src/console.js` |
| S10 | **Mainnet by accident** | Execution is on Base Sepolia only unless `LEEWAY_EXECUTION_CHAINS` lists more; `LEEWAY_EXECUTION=off` disables every signing tool; `doctor` warns when a mainnet chain is enabled. | `server/src/wallet.js` `assertCanExecute`; `server/src/console.js` |
| S11 | **Spoofed Telegram approval** | Callbacks are only accepted when `message.chat.id` equals `LEEWAY_TELEGRAM_CHAT_ID`; the decision is recorded with the Telegram user. Approval messages show the simulation summary, so the owner approves what will actually happen. | `server/src/telegram.js` `handleCallback`, `approvalText` |
| S12 | **Webhook tampering or spoofing** | Optional HMAC-SHA256 signature (`X-Leeway-Signature`) over the body; `doctor` warns on unsigned or non-https webhooks. A webhook only notifies: it cannot approve. | `server/src/notify.js`; `server/src/console.js` |
| S13 | **HTTP mode exposure** | Binds to 127.0.0.1 by default; agent token must be 16+ characters; owner endpoints need the separate owner token; the dashboard is read-only, returns 404 without an owner token, sends `no-store`, `nosniff`, `no-referrer` and a nonce CSP, and moves the token out of the URL into `sessionStorage`. | `server/src/index.js`; `server/src/console.js` |
| S14 | **Ledger tampering to reset the daily budget** | Every entry carries `prev` (hash of the previous entry) and its own SHA-256 over canonical JSON; `verify_ledger` and `doctor` detect edited, removed, reordered or inserted lines. Writes take a lock file. | `server/src/policy.js` `append`, `verifyLedger`, `withLock` |

### 4.2 Leeway Guard (browser extension)

| # | Threat | Mitigation in code | Where |
|---|---|---|---|
| G1 | **A dApp asks the user to sign a drainer** | Every EIP-1193 provider on the page (`window.ethereum` and EIP-6963 announcements) is wrapped in place at `document_start`; `eth_sendTransaction`, `eth_signTypedData_v3/v4`, `personal_sign`, `eth_sign` and `wallet_sendCalls` are checked before the wallet opens; Permit / Permit2 and SIWE are decoded; the verdict is shown and the user decides. | `extension/inject.js`; `extension/background.js`; `extension/lib/analyze.js`, `calls.js` |
| G2 | **Address poisoning** (look-alike recipient) | Recipients are compared with counterparties the user actually used before; that list stays in `storage.local` and is never sent anywhere or handed to content scripts. | `extension/lib/poison.js`; `extension/background.js` |
| G3 | **The page forges Guard's answer** | Page and extension talk over a private `MessageChannel` port transferred before page scripts run; the `postMessage` fallback carries a random per-page token. | `extension/inject.js` |
| G4 | **Data leaving the browser** | Only the request being checked goes to the RPC and risk / price APIs listed in `host_permissions`; no account, no telemetry; extension pages run with `script-src 'self'`. | `extension/manifest.json`; [PRIVACY.md](../PRIVACY.md) |
| G5 | **Simulation fails** | A failed simulation is shown as "Could not check" / `DO_NOT_SIGN` with the reason; nothing is silently passed as safe. | `extension/background.js`; `extension/content.js` |

### 4.3 Community payout tools

| # | Threat | Mitigation in code | Where |
|---|---|---|---|
| C1 | **A tampered payout file** (wrong token or chain, an extra recipient, inflated amounts) | The file is untrusted: token, chainId and decimals must equal hard-coded `EXPECTED` constants; every recipient must be a valid checksummed address and not the treasury, zero, dEaD, the token or any configured exclusion; the total must equal the configured epoch pool (rewards) or `prizeWei × winners` (contest) and stay under `--max-total`; `--send` requires `--expect-manifest` equal to the manifest the owner got from `verify --recompute` / the draw verify; the file is re-hashed right before sending; the owner must type the first 8 characters of the manifest. | `community/rewards/pay.mjs` `staticChecks`, `runPay` |
| C2 | **Paying someone twice** (crash, lost journal, re-run with a moved file) | Journal at a fixed path per kind and id; a journal with a different manifest is refused; before sending, `Transfer(from = treasury)` logs since the epoch end / draw block are scanned and exact matches count as paid, mismatches stop the run; each tx is signed and journaled **before** broadcast and a lost pending tx is re-sent with the same nonce, so at most one can be mined. | `community/rewards/pay.mjs` |
| C3 | **Treasury key exposure** | Key from a file (warns if group or world readable), a hidden prompt, or env; never printed, logged or written; on chain the signer must equal `config.treasury`; chainId and the token's `decimals()` are re-checked live. | `community/rewards/pay.mjs` `loadKey`, `runPay` |
| C4 | **Manipulated reward results** | Rewards are computed only from public `Transfer` logs, block timestamps and `eth_getCode`; output is byte-identical for anyone who re-runs it; each epoch file has a SHA-256 manifest chained to the previous epoch; `verify.mjs --recompute` re-derives everything from the chain. TWAB makes buying right before a snapshot worth almost nothing. | `community/rewards/compute.mjs`, `verify.mjs`, `lib.mjs` |
| C5 | **Rigged contest draw** | The entry list is committed (hash published) before a **future** draw block is chosen; the seed is `SHA-256(commitHash ‖ blockhash(drawBlock))`; the shuffle is specified so anyone can re-implement it; `draw.mjs verify` recomputes everything from public files and the RPC. Entry rules (channel membership re-check, one entry per account and wallet, rate limit) are enforced by the bot; the bot keeps Telegram ids local and an append-only hash-chained event log. | `community/contest/draw.mjs`, `bot.mjs`, `lib.mjs` |

## 5. Known limitations

These are real gaps today. We list them so nobody relies on a guarantee Leeway does not give.

**L1. Limits are enforced by the server, not on chain (until 0.8).** The agent key is a normal key. Anyone who gets it, or who controls the server process, can spend the whole agent wallet without any policy. Smart account mode (`LEEWAY_ACCOUNT=smart`) gives atomic batches, but its owner is still the same unrestricted key. On-chain scoped session keys (spend caps, allowed targets, expiry enforced by the smart account) are planned for 0.8, see [docs/ROADMAP.md](ROADMAP.md). Until then: fund the agent wallet only with what you are willing to lose.

**L2. The server's OS user is the security boundary.** The key file, `approvals.json`, `grants.json`, the ledger and the server's configuration are ordinary files and environment owned by the user that runs the server. Since 0.7.2 an owner key closes the direct self-approval routes for an agent that also has a shell or file-write tool as that user (a coding agent with Bash, for example): approvals and grants need the owner's signature (passphrase typed in a terminal) or the Telegram owner chat, and hand-edited approval or grant records are ignored. It does **not** make the same OS user safe: such an agent could still read the agent key, change `LEEWAY_*` limits or the pinned public key in the server's config and restart it, replace the key file before a restart, read the Telegram bot token (and so forge a Telegram attestation), or rewrite the ledger (L3). Without an owner key, the CLI and the approvals file are trusted as before and `doctor` warns. Full protection needs OS-level isolation: run the server as a separate OS user, in a container, or on another machine in HTTP mode, and do not give the agent shell access to it. On-chain limits (0.8) remove this class, because the chain, not a file, enforces them.

**L3. The ledger detects edits, not a full rewrite.** The hash chain catches a changed, removed, reordered or inserted entry. It has no external anchor, so someone with write access who deletes the file, truncates its last entries or rebuilds the whole chain from scratch is not detected by `verify_ledger`; that would reset the daily budget and, since the ledger also holds the single-use record of approvals (0.7.4), could make a recently used approval look unused while it is still inside its use-by window (at most 60 minutes). Back up the ledger and compare the head hash (`doctor` prints it) if you need stronger assurance.

**L4. Swap approvals bind the intent, not the exact calldata.** An approval for a swap is bound to chain, sell token, buy token, amount and slippage. The route is rebuilt and re-checked right before sending so it is fresh; `min_out` from the slippage bound still protects the trade, and the rebuilt route must pass the same checks again or nothing is sent. Plain transactions and x402 payments are bound to their exact parameters. Since 0.7.4 the router is pinned to KyberSwap's router address per chain (a route naming any other contract is refused), the exact approve is matched on token, spender and amount, and a swap whose simulation could not be traced or raised warnings is never `OK_TO_SWAP`: it needs a human.

**L5. External data is trusted for values and risk.** USD values come from DefiLlama / CoinGecko and on-chain reads, risk from GoPlus, quotes from KyberSwap, simulation from the configured RPC. Missing data fails closed (`needs_approval`; since 0.7.4 this includes reputation the service could not provide), but wrong data from a compromised or manipulated source could misprice a spend or hide a risk. A malicious RPC could also fake simulation results. Use RPCs you trust for mainnet.

**L6. Telegram is a single factor.** Whoever controls the owner's Telegram account (or, in a group chat, any member of the configured chat) can press Approve. Use a private chat with the bot, protect the Telegram account with a password and 2FA, and keep `LEEWAY_PER_TX_LIMIT_USD` and `LEEWAY_HARD_CAP_USD` low. A leaked bot token cannot approve by itself (callbacks come from Telegram), but it lets an attacker read approval requests, steal updates (so approvals stop arriving) and send misleading messages from the bot. Rotate it with @BotFather if leaked.

**L7. HTTP mode has no built-in TLS.** It binds to 127.0.0.1 by default. If you expose it, put a TLS reverse proxy in front; otherwise tokens travel in clear. `doctor` warns when the bind address is reachable from the network.

**L8. Approval ids are short.** Ids are 6 hex characters, unique among recent approvals. This is fine because an id alone grants nothing: deciding still needs an owner channel. Do not share approval ids in places the agent can write to and the owner reads as instructions.

**L9. Guard cannot see every path to a wallet.** It wraps injected EIP-1193 providers in the top frame (`all_frames: false`). It does not see WalletConnect or mobile wallets, requests made from inside the wallet's own UI, dApps embedded in iframes, or providers that are frozen before it loads. If Guard is not connected within 2.5 s the request goes to the wallet unchanged (the wallet still asks you). Guard is a second opinion, not a replacement for reading the wallet prompt.

**L10. Public RPC state pruning (community rewards).** The public Robinhood Chain RPC serves logs and headers for any block but `eth_getCode` / `eth_call` only for about the last 5,000 to 10,000 blocks (roughly 10 minutes). If the epoch end block is already pruned, `compute.mjs` classifies contracts at the confirmed head instead and records the block it used in `meta.codeCheck`; `verify.mjs` checks that record but cannot fully re-check it without an archive node. A contract deployed between the end block and the check would be classified as a contract and excluded. Run compute right after the epoch ends, or pass an archive `--rpc`. Details: [community/rewards/README.md](../community/rewards/README.md).

**L11. The contest draw trusts the chain's block producer.** Robinhood Chain is an L2 with a single sequencer. The commit-before-block scheme stops the project from choosing winners after seeing the block hash, but a sequencer that colluded with an entrant could in theory try to influence the hash of the draw block. The cost and visibility of that attack is high relative to the prizes; it is still a trust assumption.

**L12. The payout runner trusts its RPC for history.** The double-pay check scans treasury `Transfer` logs from the RPC. An RPC that hides logs could make a recipient look unpaid; the local journal still prevents a repeat on the same machine. Use a reliable RPC and keep the `rewards/payouts/` journal.

**L14. Time comes from the system clock.** Approval TTL and use-by windows, grant expiry, the daily budget (UTC day) and the velocity windows all read the clock of the machine running the server. Whoever can change that clock (an administrator, or a process with that privilege) can stretch or shorten those windows: keep an approval inside its use-by window, reopen an expired grant, or start a new budget day early. Single use of an approval does not depend on the clock (ledger record, S3). Keep the server's clock synchronised (NTP) and do not give the agent the privilege to set it.

**L13. No external audit yet.** The policy engine, execution gate and Guard have been reviewed internally and by independent agents, not by an external auditor. An external audit is on the roadmap (0.9).

## 6. Supply chain

- The server has three runtime dependencies (`@modelcontextprotocol/sdk`, `viem` pinned to an exact version, `zod`); lockfiles are committed and CI installs with `npm ci`.
- GitHub Actions are pinned by full commit SHA; Dependabot proposes weekly updates for npm (server, community) and Actions; OpenSSF Scorecard runs weekly (`.github/workflows/scorecard.yml`).
- From the release after 0.7.0, npm releases are published from GitHub Actions with `npm publish --provenance` after the full test suite passes, and a CycloneDX SBOM is attached to each GitHub Release (`.github/workflows/npm-publish.yml`). The process is described in [docs/MAINTAINERS.md](MAINTAINERS.md).

## 7. Reporting

Found a way around any control above, or a threat this document misses? Please report it privately as described in [SECURITY.md](../SECURITY.md).
