# Changelog

## Server

### Unreleased
- **Budget sessions for x402.** Most x402 payments are cents, and approving each one by hand costs more than the payment. A budget session is an owner-signed spend grant scoped to x402 payments: a total budget, a per-payment cap, one or more merchant hosts (`api.example.com`, `api.example.com:8443` or `*.api.example.com`), an expiry and optionally a maximum number of payments. Covered `x402_pay` calls pass without a prompt (`approved_by: "session:<id>"`); payments over the cap or the budget, to other merchants, or after the session expired or ended take the normal approval flow. Sessions never cover `send_transaction`, swaps, allowances, rights or contract calls, never override a deny and never waive a velocity limit or unknown reputation. Like grants they waive the per-transaction limit and the remaining daily budget, so their budgets come on top of the daily limit: `LEEWAY_SESSION_DAILY_CAP_USD` (default: the daily limit) caps everything spent under sessions per UTC day. Only payments that would otherwise need a human are charged to a session (not micro-payments the policy already allows). Durations are capped by `LEEWAY_SESSION_MAX_HOURS` (24)
- CLI: `leeway-mcp session start --budget 2 --per-payment 0.05 --merchant api.example.com --hours 4 [--max-payments N] [--template NAME]`, `session list`, `session end <id>`, `session templates`. With an owner key the passphrase signs the session
- Templates: `data-apis` ($1/day, $0.05 per call) and `research` ($5/day, $0.25 per call) built in, more via `LEEWAY_SESSION_TEMPLATES` (`name=budget/perPayment/hours[/maxPayments][@merchant|merchant]`; an invalid entry stops the server)
- Telegram: x402 approvals offer **Approve + start a $X session** (`LEEWAY_TELEGRAM_SESSION_USD`, default $2, per-payment cap the approved price, for `LEEWAY_TELEGRAM_SESSION_HOURS`, default 4)
- New read-only tool `list_sessions` (26 tools); `spending_report`, `x402_quote` and the owner dashboard show sessions (budget used and left, payments, expiry). Every payment under a session is recorded in the ledger with its `session` id, in-flight payments are reserved under the cross-process ledger lock, and ending a session is recorded in the ledger too. Store: `LEEWAY_SESSIONS` (`sessions.json` next to the ledger log)
- Merchant matching is strict: hosts are canonicalised by the URL parser (lower case, IDN as punycode, default port dropped) and matched exactly; lookalikes, trailing dots, other ports, credentials in the URL and plain `http://` never match (localhost only with `LEEWAY_SESSION_HTTP_LOOPBACK=on`). Wildcards on a public suffix or on a name above one are refused, using a vendored, pinned Public Suffix List with its ICANN and private sections (`server/src/public_suffix_list.dat`, refreshed with `npm run update-psl`)
- **x402 never follows redirects.** `x402_quote` and `x402_pay` make the first request with `redirect: 'manual'` and refuse a 3xx with `merchant redirected to <Location>; call again with the final URL`; the paid request uses `redirect: 'error'`; a response that was redirected or came from another host is refused. Before, a merchant could redirect to another host that then set the price and pay-to and received the signed authorization, also under a budget session
- Ended sessions stay ended in a running server (it remembers every ended session it saw), and a ledger that went backwards (truncated or rebuilt) is detected through a head marker (`ledger.head.json`, only ever moves forward): `doctor` and `list_sessions` flag it and no session covers anything. The ledger's chain is now verified incrementally as it is read, instead of in full on every session payment
- Telegram's session button carries a hash of the offer it shows; the press is refused if the stored approval no longer matches it, and Telegram never starts a session for a wildcard or non-canonical host. Session ids carry 8 random bytes
- x402: a signing error before the payment leaves the process now releases the reserved budget right away
- Tests: `test/sessions.js` (mock x402 merchant, normalisation attacks, no tool can create or extend a session, parallel payments in one process and across two, owner-key signatures, ledger tampering, redirects, public suffixes, ledger rewinds); `test/x402.js` covers redirects without sessions

### 0.7.4 · Security
Upgrade recommended for everyone, in particular in smart account mode (`LEEWAY_ACCOUNT=smart`) and with an owner key. Details will be published in a security advisory.

Reported by @anakintrading94 (thanks again):
- **Calls that move no asset are no longer free.** A call that moves nothing was valued at $0 and could pass as a micro-payment. Calls to the agent's own smart account are refused (see below); calls that change who controls a contract or account (ownership transfer, renounce or accept, admin changes, proxy upgrades on any target, AccessControl role grants, revokes and renounces, smart wallet and Safe owner management) always need owner approval, like allowances and operator rights, and no micro-allowance or spend grant covers them
- **Strict contract calls, on by default (behaviour change).** A transaction with calldata to a contract that is not on the new `LEEWAY_CONTRACT_ALLOWLIST` now needs a human decision whatever its USD value, with the reason `contract call to a non-allowlisted contract`. Still automatic, within every limit: plain native transfers, a plain ERC-20 `transfer` on a curated or verified token, a single revoke, and `execute_swap` through the pinned router. `simulate_tx` previews the same decision. `LEEWAY_STRICT_CONTRACT_CALLS=off` restores the old behaviour and is not recommended. An invalid value of either setting stops the server
- **Every executed transaction counts toward the velocity limit.** $0 transactions were not recorded, so a loop of them never reached `LEEWAY_MAX_TX_PER_HOUR` and could burn gas without limit. Every executed transaction is now reserved and recorded in the ledger, $0 included; $0 entries count toward the hourly transaction limit but use none of the daily USD budget and do not count as micro-payments

Found by an internal red-team review:
- **The agent's own account is off limits.** A transaction aimed at the agent's own smart account, its owner key, the ERC-4337 EntryPoint, the account factory or the account implementation could change who controls the account. `send_transaction` now refuses these outright, with a clear reason; the owner manages the account directly. Plain value transfers to the agent's own addresses still work. `simulate_tx` flags a call to the sender's own account, and an owner or code change by it is `DO_NOT_SIGN`
- **Operator and delegation rights count as allowances.** Beyond ERC-20/721/1155 approvals and permits, rights that let someone else move, pull or borrow against the wallet's assets (token operators, credit delegation, lending-market and vault authorizations, relayer approvals, ERC-6909 operators and allowances, NFT-position permits) now always need owner approval; no micro-allowance or spend grant covers them. Revoking them still passes
- **Stricter calldata checks.** Approval-type calldata that is truncated or malformed counts as a grant (owner approval), and calls inside a contract's own multicall are checked too, so tokens that emit no events cannot hide an approval
- **Swaps are checked more strictly.** A route may only call KyberSwap's router (pinned per chain); the exact router approve must match token, spender and amount; a swap whose simulation could not be traced or raised warnings is never `OK_TO_SWAP` and needs a human; `execute_swap` applies the quote's real verdict and checks the rebuilt route as strictly as the approved one
- **Approvals are single-use for good.** Using an approval is now recorded in the hash-chained ledger before anything is signed, and an approval with such a record is refused in any process, whatever the approvals file says. The ledger then shows these records next to spends (they never count against limits), and `approval_status` / `list_approvals` show `used` and `used_at`. A `deny` (deny list, flagged counterparty, hard cap) now holds even when an approval is presented
- **Reputation fails closed.** When GoPlus is down, rate-limited (it answers HTTP 200 with an error code) or returns a malformed answer, reputation is treated as unknown instead of clean: transactions, x402 payments and `policy_check` need a human and no grant covers them, `simulate_tx` is not `SAFE_TO_SIGN`, `check_address` returns `flagged: null` with a note, `scan_token` returns a limited on-chain scan without a score, and `list_allowances` never rates such a spender OK

Hardening:
- Numeric settings are validated at start: a limit, velocity limit, approval TTL / use window or grant cap that is not a valid number in range stops the server and every CLI command with a message naming it (`doctor` still runs and lists it), instead of silently disabling the check. Empty values count as unset
- `LEEWAY_APPROVAL_USE_MIN` defaults to 15 minutes and is capped at 60; it no longer inherits `LEEWAY_APPROVAL_TTL_MIN`. `LEEWAY_APPROVAL_TTL_MIN` is capped at 1440, `LEEWAY_GRANT_MAX_HOURS` at 720
- A failed broadcast returns `{ status: "failed", reason }` instead of a raw error (an approval used for it stays used, since the transaction may have reached the network); the `pending_approval` hint mentions the admin endpoint only when it can approve
- Threat model: new rows for the agent's own account, reputation and configuration, and a note on the system-clock dependency (L14)
- Tests: `test/security-074.js` (offline unit reproductions with failing-first checks), `test/security-074-ext.js` (the external report: exact selectors, the rights list, 25 $0 calls against the velocity limit, strict contract calls) and `test/redteam.js` (72 variations driven through the MCP interface against a local chain stub that refuses every broadcast: `test/fixtures/chain-stub.mjs`)

### 0.7.3 · Robinhood stocks, one-click installs
- Robinhood Chain stock tokens in the equity tools: TSLA, AAPL, NVDA, MSFT and SPY as `RHTSLA`, `RHAAPL`, `RHNVDA`, `RHMSFT`, `RHSPY` (issuer Robinhood). Each registry entry stores the token address, 18 decimals, the stock-token beacon, the Chainlink feed (`Robinhood <T> / USD`, 8 decimals) and its 24 h heartbeat; every one was verified on-chain (bytecode, EIP-1967 beacon slot, `name()` / `symbol()` / `decimals()`, `paused()`, feed answer and `updatedAt`). MSFT gets its first tokenized version
- Pricing: `get_equity_quote`, `parity_check` and `equity_policy_check` read the feed on-chain (`latestRoundData()`), the token's `uiMultiplier()`, `paused()` and `oraclePaused()`, and compute parity as feed / (reference × uiMultiplier) − 1 against the Yahoo / Nasdaq reference, with the usual band. Fail closed for Robinhood tokens: paused (`PAUSED`), feed older than the heartbeat or unreadable (`NO_PRICE`), beacon or feed decimals changed (`UNVERIFIED`) and no reference price (`NO_REFERENCE`) all deny. `LEEWAY_EQ_FEED_MAX_AGE_S` can tighten (never loosen) the max feed age. xStocks / Ondo behaviour is unchanged
- `equity_policy_check` with `chain: "robinhood"` reads holdings on Robinhood Chain (valued at the feed price, also shown as shares = balance × uiMultiplier), defaults to the token that has a contract on the requested chain, and returns the issuer caveats (pause, role-gated mint/burn, chain-level transaction screening that a simulation cannot see). `execute_swap` into a Robinhood token applies the same guardrails and still needs `LEEWAY_EXECUTION_CHAINS=robinhood`
- `server/scripts/robinhood-stocks.mjs` (`npm run robinhood-stocks`): rebuilds the candidate list from StockFactory's deployment events, verifies each candidate on-chain and prints a diff against the registry (ok / add / changed / fails / not_from_factory). It never edits the registry
- Tests: `test/robinhood-stocks.js` (registry integrity, stale / paused / unverified feeds fail closed, uiMultiplier parity math, missing reference, execution opt-in, the maintainer script on `test/fixtures/robinhood-stocks.json`; live read-only checks that skip on network failure), added to `npm test`
- One-click install: "Add to Cursor" deeplink, VS Code / VS Code Insiders install links and a copyable `claude mcp add leeway -- npx -y leeway-mcp` on the site (index `#install`, docs quick start) and in the README, all read-only by default (`LEEWAY_EXECUTION=off`)
- Claude Desktop MCP Bundle: `server/mcpb/manifest.json` (MCPB spec 0.3, settings form for signing, chains, limits, allowlist and Telegram, token and chat id stored as sensitive) and `server/scripts/build-mcpb.mjs` (`npm run build:mcpb`), validated and packed with the official `@anthropic-ai/mcpb@2.1.2` CLI. The npm publish workflow attaches `leeway-<version>.mcpb` to each server release
- `LEEWAY_EXECUTION` also accepts `false` / `0` / `no` as off (what an MCP Bundle boolean sends)
- `server.json`: `title`, `websiteUrl`, `LEEWAY_EXECUTION`; owner steps for the MCP Registry and Smithery in `docs/REGISTRY.md`. `check-site-claims` also fails on a `.mcpb` or release-asset link that does not exist
### 0.7.2 · Security
Upgrade recommended for everyone running 0.7.0 or 0.7.1. Details will be published in a security advisory.

Reported by a researcher. Thanks to @anakintrading94 for the report.
- **Token approvals now always need a human.** An allowance moves no value when it is signed, so it was valued at $0 and a limited ERC-20 approval to a contract could pass as a micro-payment, without approval, after which the spender could take up to the approved amount. Now any allowance or operator right the agent would grant (ERC-20 `approve` / `increaseAllowance`, ERC-721 `approve`, `setApprovalForAll`, EIP-2612 / DAI `permit`, Permit2 `approve` / `permit`) needs owner approval whatever its size, and no micro-allowance or spend grant covers it. It is detected from the simulation logs and from the calldata of every step, so a node without log tracing does not hide it. Revokes (amount 0) still pass. The exact approve step of a swap stays covered by that swap's own decision; a swap route that would grant any other allowance is refused. The simulation reports these as `granted_allowances`
- **Owner approval key.** `leeway-mcp owner-key init` creates an Ed25519 key whose private half is encrypted with an owner passphrase (scrypt + AES-256-GCM). With it, an approval or a spend grant counts only if it is signed: by the owner on the CLI (`approve`, `grant`: the passphrase is read from a terminal only, never from arguments, environment or a pipe) or by the server's attestation of a button pressed in the Telegram owner chat. Signatures cover the request id, the exact parameters and the use-by time (grants: every field that decides what they cover) and are checked when an approval is used and when a grant is matched or claimed, so editing `approvals.json` or `grants.json` has no effect. With an owner key the admin endpoint can only deny. `LEEWAY_OWNER_PUBKEY` pins the public key; `owner-key show` prints it. Without an owner key nothing changes, but `doctor` and the startup log now warn that any process running as the server's OS user can approve, and `doctor` flags state files writable by that user. An agent with a shell as the same OS user can still change the server's configuration: run the server as a separate OS user or in a container (threat model L2)
- **Approved approvals expire.** An approval that was approved but not used stayed usable indefinitely. It must now be used within `LEEWAY_APPROVAL_USE_MIN` (default: `LEEWAY_APPROVAL_TTL_MIN`, 15 minutes) of the decision; after that it reads `expired` and a new approval is needed. Approval records show `use_by`. A missing or unparseable expiry on an approval or a spend grant now counts as expired, and claiming a grant always checks its expiry against the real clock

Found in an internal audit:
- **Parallel requests could overrun the limits.** Requests evaluated at the same time all saw the same remaining budget, so many micro-payments sent in parallel could exceed the daily limit, velocity limits and counterparty budgets without approval. Every allowed spend is now re-checked and reserved right before signing under the cross-process ledger lock (`reserveSpend`), and open reservations count like ledger entries until the spend is recorded or released. Approval use is also serialised across processes
- **x402 payments the merchant reported as failed were not counted.** Once the signed authorization is sent, the merchant can settle it until it expires, whatever it answers. The spend is now recorded as soon as the authorization has been sent (memo `unconfirmed` when the response did not confirm it)
- **Deny list and budgets matched only the literal name.** A merchant host written with a trailing dot, a port or different case, an ERC-20 transfer whose recipient (not the token contract) is denylisted, and an x402 pay-to address on the deny list are now all caught. Counterparties are normalised (lower case, no trailing dot, no port) for budgets, lists, grants and the ledger, so `api.shop:8443` and `api.shop.` share `api.shop`'s budget. x402 merchant hosts that look like a 0x address are refused
- Swaps now also refuse a route whose simulation has a high-severity finding (flagged recipient, approval to a wallet), like any other transaction
- Tests: `test/security.js` (agent-only reproductions of each issue: approvals, expiry with a fake clock, parallel payments, deny-list variants; offline), `test/owner-key.js` (owner key, CLI on a pipe, hand-edited approvals and grants, Telegram attestation, admin endpoint, doctor)

Also in 0.7.2:
- Robinhood Chain (mainnet, chain id 4663, gas in ETH) as chain `robinhood`: `get_balance`, `get_gas`, `scan_token` (GoPlus covers 4663), `swap_quote` (KyberSwap), `simulate_tx` (`eth_simulateV1` works on Robinhood's public RPC `https://rpc.mainnet.chain.robinhood.com`), explorer links to Blockscout. WETH is curated. Execution stays off unless the owner opts in with `LEEWAY_EXECUTION_CHAINS=robinhood`, like every mainnet
- Honest gaps: DefiLlama has no price index for Robinhood Chain tokens (ERC-20 prices come from CoinGecko platform `robinhood` only, native ETH as before); the GoPlus approval index does not cover 4663, so `list_allowances` says `not supported on robinhood: …` and reads only the `pairs` passed
- `scan_token` without GoPlus data (any chain) now returns a limited on-chain scan instead of a bare `unknown`: bytecode present, ERC-20 metadata, totalSupply, `owner()`, EIP-1967 implementation / beacon / admin slots. It is labelled `limited: true`, never scores (`risk_score: null`) and lists what it did not check
- `equity_policy_check` says when holdings were not read because the token has no verified contract on the requested chain
- Tests: `test/robinhood.js` (offline chain config, opt-in gate, unsupported paths, limited scan; live read-only checks that skip on network failure)
### 0.7.1 · Fixes
- `x402_quote` now reads x402 v2 payment requirements from the base64 `PAYMENT-REQUIRED` header, not only the v1 JSON body. It shares one parser with `x402_pay`: a valid header wins, otherwise the body is read, and a 402 with neither returns no options and an `error` instead of a guess. Each option now carries `amount_atomic` and `payable` (whether `x402_pay` can settle it). Only USDC on Base / Base Sepolia is priced in USD; other assets are listed with `amount_usd: null` (before, every amount was divided by 1e6 whatever the asset). The policy decision is made on the cheapest priced option
- Grant reservations work across processes: `claimGrant()` checks and reserves a grant's room under the cross-process ledger lock, against the ledger and the open claims of every process (kept in `<ledger log name>.claims.json` next to the ledger log, e.g. `ledger.claims.json`). Two Leeway processes sharing one ledger (stdio + HTTP) can no longer both spend the same grant. `claimGrant()` returns a claim id; `record()` releases exactly that claim under the same lock; failed payments and swaps release theirs (`releaseClaim()`); a claim never released lapses after 10 minutes as before
- Swap grants are scoped to the sold token on one chain: counterparty `kyberswap:<chain>:<sellTokenAddress>` (native coin `0xeeee…eeee`). `swap_quote` / `execute_swap` evaluate grants with that scope (returned as `policy.grantScope`), while budgets, allow/deny lists and the ledger still use `kyberswap`. Swap approvals carry `grant_scope`, and Telegram's Approve + 1h grant on a swap creates the scoped grant. CLI: `grant kyberswap:base:<token> <usd> <hours>`
- Backward compatibility: a plain `kyberswap` grant (0.7.0, covered every swap) can no longer be created and no longer covers anything. Existing ones are listed with status `unscoped` (CLI: "pre-0.7.1 swap grant: covers nothing") until they expire, and can still be revoked; a pending 0.7.0 swap approval gets Approve once without a grant. A scope string passed as a plain merchant (e.g. through `policy_check`) matches no grant
- `list_grants` / `listGrants()`: each grant has a `scope` (`counterparty`, `swap` with chain and sell token, or `unscoped_swap`)
- Docs: policy_check example shows the real `evaluate()` fields (`counterparty`, `lastHour`, `grant`, `coveredReasons`); x402_quote, list_grants, spending_report and verify_ledger examples match the code; `LEEWAY_ALLOWLIST` is described as the restriction it is (swaps count as `kyberswap`), with example allowlists and profiles that no longer deny every swap; `get_gas` lists the testnet chains; `PORT` is documented; the admin token also guards the dashboard
- Tests: `test/x402.js` (mock merchant: v1 body, v2 header, both, malformed, non-USDC asset), `test/grant-race.js` (two processes racing for one grant), swap grant scope checks in `test/grants.js`
### Trust and supply chain (shipped in the repo on Dec 3, included in 0.7.2)
- Security and trust: `SECURITY.md` (private reporting, response targets, scope, safe harbour), `docs/THREAT_MODEL.md` (assets, trust boundaries, threats mapped to code, known limitations), Contributor Covenant 2.1, issue and PR templates, `docs/MAINTAINERS.md`
- Supply chain: GitHub Actions pinned by commit SHA, least-privilege workflow permissions, OpenSSF Scorecard workflow, Dependabot (npm + Actions), `npm-publish.yml` publishing from a GitHub Release with `--provenance` and a CycloneDX SBOM attached to the release
- Dependencies: `cross-spawn` 7.0.6 → 7.1.2 in the lockfile (GHSA-ghv9-86vm-4v8m, via the MCP SDK); `overrides` pins `ws` to 8.23.0 in `server/` and `community/` (GHSA-37g9-w4hg-h9qr; `viem` 2.57.17 pins `ws` 8.21.0 and no `viem` release fixes it yet). Leeway uses only HTTP transports, so `ws` is not loaded at runtime. The override applies to installs from this repository, not to users of the published package

### 0.7.0 · Delegation
- Spend grants: time-boxed, scoped pre-approvals ("up to $X to counterparty Y for N hours", optional per-spend cap). A matching spend that would need approval passes with the reason `covered by grant <id> ($x of $y left, expires <time>)`; grants never override a deny and never cover tokenized-stock buys. Owner-only: Telegram button or CLI `grant <counterparty> <usd> <hours> [--per-tx <usd>]`, `grants`, `revoke-grant <id>`. Limits `LEEWAY_GRANT_MAX_HOURS` (24) and `LEEWAY_GRANT_MAX_USD` (daily limit); store `LEEWAY_GRANTS` (default `grants.json` next to the ledger)
- Grant usage comes from the ledger: spends under a grant carry a `grant` field in the hash-chained log (older entries without it still verify); the executor re-checks and reserves a grant's room right before signing
- `list_grants` (read-only): active and recently expired grants with spent and remaining USD; `spending_report` lists active grants
- Telegram approvals show the simulation summary (assets out / in with USD, allowances granted, risk verdict, counterparty, policy reasons) with Approve once / Approve + 1h grant / Deny buttons. The grant is max(request value, per-tx limit) for 1 hour, capped by `LEEWAY_GRANT_MAX_USD`, and is offered for x402 payments, swaps (not tokenized stocks) and plain transfers
- Ledger performance: evaluation keeps an in-memory index and reads only the bytes appended since the last call (by any process); rewritten logs are re-read in full; `verify_ledger` still reads everything
- Owner console: `leeway-mcp doctor` prints a ✓ / ! / ✗ checklist with a one-line fix for each item. It checks Node, every policy limit (velocity and counterparty budgets too), execution chains (warns on mainnet), wallet mode and address (never key material), RPC `eth_chainId` per enabled chain, the approval channel (Telegram `getMe`, webhook, CLI), ledger file + `verifyLedger` + today's spend, the approvals store and the HTTP bind. Tokens are masked; it exits 1 when anything is ✗
- Read-only dashboard on the HTTP transport: `GET /dashboard` (self-contained page, no CDN) and `GET /dashboard/data` (JSON), both behind `LEEWAY_ADMIN_TOKEN`. Shows today's spend vs limit, counterparty budgets, last-hour velocity, 30-day history, ledger integrity, pending and recent approvals, wallet and chains, and spend grants once the policy engine provides them. Constant-time token check, `no-store`, `nosniff`, `no-referrer`, nonce CSP; 404 when no owner token is set; no write endpoints
- Approval records carry the evaluated counterparty

### 0.6.0 · Control & Proof
- Velocity limits: more than `LEEWAY_MAX_MICRO_PER_HOUR` (10) micro-payments or `LEEWAY_MAX_TX_PER_HOUR` (20) spends in a rolling hour need approval, so a looping agent cannot drain the daily budget $1 at a time
- Per-counterparty daily budgets (`LEEWAY_COUNTERPARTY_LIMITS="api.example.com=5,0xabc…=20"`): a spend above a merchant's or recipient's budget needs approval; spends are recorded per counterparty
- Proof ledger: append-only JSONL (`LEEWAY_LEDGER_LOG`, default `~/.leeway-mcp/ledger.jsonl`), each entry SHA-256 hash-chained to the previous one; history is kept across days; today's entries from an old `ledger.json` are imported once
- `verify_ledger`: recomputes the chain and reports the first broken entry
- `spending_report`: optional `days` (1-30) for per-day totals, plus per-counterparty totals, last-hour counts and the new limits
- Allowance hygiene: `list_allowances` lists the ERC-20 approvals a wallet granted (GoPlus approval index checked against live `allowance()` reads, on-chain `pairs` for testnets) with spender risk and a `REVOKE` / `REVIEW` / `OK` verdict; `revoke_allowance` sends `approve(spender, 0)` through the same simulate, policy and approval gate as `send_transaction`
- Simulation no longer flags the spender of a zero approval (a revoke grants nothing), so revoking a flagged spender is not blocked; synced to the playground and Leeway Guard

### 0.5.0
- ERC-4337 smart accounts (`LEEWAY_ACCOUNT=smart`): the agent acts from a Coinbase Smart Wallet owned by its key; approve + swap is one atomic user operation; optional paymaster; Pimlico public bundler by default on testnets
- Equity guardrails (`equity_policy_check`, enforced in `execute_swap`): market hours, Parity Guard per token, per-trade and per-ticker position caps, 1:1 tokens only

### 0.4.0
- Equity Rails (read-only): `get_equity_quote`, `parity_check`, `market_hours`; verified xStocks and Ondo tokens for TSLA, AAPL, NVDA, SPY

### 0.3.1
- `execute_swap` sells ERC-20 tokens with exact allowances; approve and swap are simulated together and covered by one approval
- Approval webhooks with HMAC-SHA256 signatures (email through Zapier, Make, n8n, Resend)

### 0.3.0
- Agent wallet with policy-gated execution (Base Sepolia by default): `wallet_info`, `send_transaction`, `execute_swap`
- `x402_pay`: USDC payments (x402 v1 and v2, EIP-3009), EIP-712 domain read from the token contract
- Human approvals bound to exact parameters: Telegram buttons, CLI, owner-only HTTP endpoint
- Streamable HTTP transport with separate agent and owner tokens

### 0.2.0
- `swap_quote`: best DEX route with impact, gas, token risk and policy checks
- `simulate_tx`: pre-sign simulation with asset changes, approvals, reverts and fail-closed pricing

### 0.1.0
- MCP server with market, wallet, risk, policy and x402 quote tools

## Leeway Guard (browser extension)

### 0.3.2
- Network errors are no longer shown as "Will fail": the shared core (`server/src/onchain.js`) now reports a revert only when the node ran the call and answered with a JSON-RPC execution error. A failed fetch, a timeout, HTTP 429/5xx or a JSON-RPC rate-limit error is "Could not check" in Guard. The same distinction applies on nodes without `eth_simulateV1` (the `eth_call` fallback). On the server, `simulate_tx` returns `SIMULATION_UNAVAILABLE` (policy `deny`), `swap_quote` fails its simulation check (`DO_NOT_SWAP`) and `send_transaction` / `execute_swap` refuse to sign: an unchecked transaction is never treated as safe
- "Could not check" results are kept in the popup's last checks and counted on their own ("Could not check: N"), not as checked
- One set of verdict names everywhere (overlay, popup, docs, store listing): Looks safe, Review carefully, Do not sign, Will fail, Could not check
- In a batch, the info line for an address you used before names it ("You have used 0x1234…abcd 3 times before")
- The popup's "What's new" line comes from a changelog keyed by the manifest version, and the footer reads the version from the manifest
- Version 0.3.2 in the manifest, popup footer and `window.__leewayGuard`

### 0.3.1
- Popup: a small, dismissible card "Help shape Leeway Guard: 2-minute survey" with a "What's new in 0.3.1" line. It is only a plain link that opens `https://leeway.icu/leaderboard.html#survey` in a new tab: no network request, no ID, nothing sent. It sits below the last checks, never over a verdict, and stays hidden once dismissed until the next extension version (the only thing stored is the dismissed version number, in `storage.local`)
- Version 0.3.1 in the manifest, popup footer and `window.__leewayGuard`

### 0.3.0
- EIP-5792 `wallet_sendCalls` is intercepted (with or without `atomicRequired`): every call is decoded and checked, the batch is simulated in order in one block (each call on its own, with a notice, on nodes without `eth_simulateV1`), the verdict is the worst of the calls, and the overlay lists each call ("Call 2 of 3: approve unlimited USDC to 0x…") with its own verdict
- NFT approvals: `setApprovalForAll(operator, true)` is "Do not sign" when the operator is a plain wallet or flagged and "Review" when it is a contract, with the collection name ("Gives 0x… control of ALL your <collection> NFTs"); `setApprovalForAll(operator, false)` is shown as a revoke; ERC-721 `approve(to, tokenId)` to a plain wallet is "Review"
- Look-alike check on signatures: permit spenders (EIP-2612, DAI-style, Permit2 `PermitSingle` / `PermitBatch` / `PermitTransferFrom`) and `to` / `recipient` / `receiver` fields in typed data; spenders are remembered when you continue a permit, NFT operators when you continue a `setApprovalForAll`
- Offline unit tests `extension/test/coverage.test.mjs` (run by `npm test` and CI); end-to-end scenarios for a batch with a drainer approve, `setApprovalForAll` to a plain wallet and a look-alike Permit2 spender

### 0.2.0
- Look-alike address check against address poisoning: counterparties you continue to (native transfers, ERC-20 `transfer` / `transferFrom` / `approve`) are remembered locally, 200 most recent; a new target with the same first 4 and last 4 hex characters as a remembered address is "Do not sign", the same last 4 only is "Review", a known address shows how often you used it
- Popup: "Remembered addresses: N · Clear"; remembered addresses never leave the device
- Offline unit tests (`extension/test/poison.test.mjs`), run by `npm test` and CI

### 0.1.3
- Popup docs link points to leeway.icu
- Firefox add-on ID `guard@leeway.icu`

### 0.1.2
- Links to docs, GitHub and Telegram in the popup

### 0.1.1
- Per-browser packages (Chrome, Edge, Firefox); DOM rendering without `innerHTML`
- `eth_sign`, `personal_sign` and Sign-In with Ethereum interception with phishing check
- Firefox fallback channel

### 0.1.0
- Transaction and Permit / Permit2 signature firewall, Scan with Leeway, popup
