# Policy templates

Ten starting points for `leeway.policy.json` ([docs/POLICY.md](../../../docs/POLICY.md)), one folder each: the policy
(`leeway.policy.json`) and its `policy test` cases (`cases.json`). Like every policy file they can only restrict: a rule
can park or refuse an action, never allow more than the environment does.

**Templates are starting points, not compliance or legal advice.** Hosts and addresses are placeholders
(`api.example-data.com`, `0x1111…1111`), and the amounts are examples. Read a template, change it to fit, update its
cases, and replay it against your own ledger before you turn it on.

```bash
leeway-mcp policy templates                                   # list them
leeway-mcp policy init --template x402-api-consumer           # ./leeway.policy.json + ./policy-tests/x402-api-consumer/cases.json
leeway-mcp policy test policy-tests/x402-api-consumer --policy leeway.policy.json
leeway-mcp policy replay --policy leeway.policy.json --since 30d
# then, in the MCP client config env: LEEWAY_POLICY_FILE=/absolute/path/to/leeway.policy.json (restart the server)
```

`policy init` never overwrites a file: it stops if `leeway.policy.json` or the cases file already exists. From a clone
of the repository, `leeway-mcp policy test examples/policies/templates/<name>` runs a template's cases in place (the
folder's `leeway.policy.json` is picked up). Only one policy file is in force at a time; to combine two templates,
merge their `rules` lists into one file (rule names must stay unique) and merge their cases.

Two things the file cannot do, whichever template you start from: it has no "not in this list" condition, so it
cannot refuse a counterparty, token or chain for being absent from an allow-list (use `LEEWAY_ALLOWLIST`, intent
mandates, or a deny rule that lists what to refuse); and it has no condition on which agent acts (per-agent limits
live in the agent registry, [MULTI_AGENT.md](../../../docs/MULTI_AGENT.md)).

## x402-api-consumer

For an agent that pays for APIs over x402 and does nothing else.

- Refuses transfers, swaps, contract calls, permits and other signatures; revoking an allowance stays possible.
- x402 on Base or Base Sepolia only.
- Known APIs (`known-apis`, replace the hosts): $0.10 per call and $3 a day across them, then the owner decides. Any call
  above $0.50 asks; $5 or more is refused; $10 a UTC day for all x402 payments, then refused.
- x402 Endpoint Facts on every payment: an unlisted endpoint, a pay-to the index did not see, uptime below 90%, a pay-to
  first seen 7 days ago or less (Base), or flagged text asks the owner. With the index unset or down, every payment
  asks (fail closed). Set `LEEWAY_X402_INDEX` and pin `LEEWAY_X402_INDEX_PUBKEY`.
- Every MPP charge asks (preview).
- Does not: refuse a host for not being in `known-apis` (put your merchants in `LEEWAY_ALLOWLIST` or a budget session).

## dex-trader

For an agent that trades tokens on Base through the guarded swap.

- Refuses transfers, x402 payments and signatures; swaps on any chain but Base.
- Slippage above 1% refused, 0.5-1% asks; a swap that does not state its slippage is refused.
- $100 a trade and $500 a UTC day, then the owner decides; above $500 in one trade or $1,000 a day, refused.
- Tokenized stocks (xStocks, Ondo) refused: they belong in a policy with market hours.
- Contract calls outside a swap ask, stand-alone `approve`, `increaseAllowance`, `setApprovalForAll` and Permit2
  `approve` included; a contract call that moves value is refused; permits ask. The exact approve inside a swap is part
  of the swap.
- Does not: limit price impact, allow only listed tokens (the file can refuse listed tokens, not unlisted ones; an
  intent mandate's `buy_assets` can pin them), or look at the token risk scan (the swap itself does).

## robinhood-stock-trader

For an agent that trades Robinhood Chain stock tokens (TSLA, AAPL, NVDA, MSFT, SPY).

- Refuses transfers, x402 payments, permits and signatures; swaps on any chain but Robinhood Chain.
- Stock tokens (by address and ticker, the verified list in `server/src/equities.js`) only from 15:00 to 20:00 UTC on
  weekdays: inside the regular NYSE session all year (14:30-21:00 UTC in winter, 13:30-20:00 UTC in summer). A swap
  without a time is refused.
- Slippage above 0.5% refused, 0.3-0.5% asks; $100 a trade and $500 a day, then the owner decides; a stock trade above
  $500 or more than $1,000 of swaps a day is refused.
- Contract calls ask; one that moves value is refused.
- Keep in the environment: Parity Guard (`LEEWAY_EQ_PARITY_BAND_PCT`), the NYSE calendar with holidays and half days,
  the per-trade cap (`LEEWAY_EQ_MAX_TRADE_USD`) and the position cap (`LEEWAY_EQ_MAX_POSITION_USD`); execution needs
  `LEEWAY_EXECUTION_CHAINS=robinhood`.
- Does not: check Parity Guard's band, holidays, positions, or how many shares one token stands for (`uiMultiplier`):
  the file has no condition for them.

## treasury-payouts

For an agent that prepares stablecoin payouts that a person or a team approves.

- Refuses swaps, x402 payments, contract calls, permits and signatures; the native coin and common volatile tokens;
  any chain but Base and Ethereum.
- Every payout waits for the approvers (a spend grant or budget session never covers it). With team approvals
  (`LEEWAY_APPROVERS_FILE`, `LEEWAY_QUORUM`, [TEAM_APPROVALS.md](../../../docs/TEAM_APPROVALS.md)) the quorum decides.
- Known vendors (replace the addresses): above $5,000 a payout or $10,000 a day, refused even with approvals. Above
  $25,000 in one payout or $50,000 a day in all, refused.
- Payouts outside 08:00-18:00 UTC or at weekends are refused.
- Does not: refuse a recipient for not being a known vendor (`LEEWAY_ALLOWLIST`, `LEEWAY_COUNTERPARTY_LIMITS`), or set
  how many approvers a large payout needs (`LEEWAY_QUORUM`).

## subscription-payments

For an agent that pays one recurring charge in USDC on Base to a fixed vendor address.

- Refuses swaps, x402 payments, contract calls, permits and signatures; the native coin; any chain but Base.
- The vendor (replace the address): $50 a charge and $50 a UTC day, refused beyond that. All transfers together: $60 a
  day, refused beyond that.
- Pair it with `LEEWAY_ALLOWLIST=<vendor address>`, so a payment to anyone else asks the owner.
- Does not: cap a month. The file has per-transaction and per-UTC-day budgets only. For a monthly total use an intent
  mandate ([INTENTS.md](../../../docs/INTENTS.md): `max_total_usd`, `valid_hours` up to `LEEWAY_INTENT_MAX_HOURS`, at
  most 720), beyond which the owner is asked.

## read-only-research

For an agent that reads (risk scans, quotes, balances, `policy_explain`) and never spends.

- Refuses every transfer, swap, x402 payment, contract call, permit and signature, whoever approves, and anything else
  with a USD value. A zero-value revoke stays possible.
- Use it with `LEEWAY_PROFILE=readonly`, which hides the spending tools; the file is the second layer if a profile or
  tool list is widened by mistake.

## team-budget

For several agents sharing one wallet in multi-agent mode (`LEEWAY_AGENTS_FILE`).

- The team: $50 an action and $200 a UTC day, then the owner decides; above $500 a day or $250 in one action, refused.
- Pools: x402 payments $25 a day, swaps $150 a day across all agents, then the owner decides.
- Base and the testnets only; contract calls and permits ask; signatures refused.
- Does not: give one agent a different budget (the file has no agent condition: set `perTxLimitUsd`, `dailyLimitUsd`,
  `allowlist`, `chains` and tools per agent in the registry, [MULTI_AGENT.md](../../../docs/MULTI_AGENT.md)).

## night-mode

An overlay for the hours nobody is watching: 22:00-07:00 UTC and weekends. Merge its rules into another template.

- At night: contract calls, permits and signatures refused; nothing of $100 or more; every transfer or swap that moves
  value asks; x402 calls up to $0.50 each and $5 in the night hours of a UTC day, then the owner decides.
- At weekends: anything of $1 or more asks; contract calls and signatures refused.
- An action without a time counts as night and weekend (fail closed).
- Does not: follow your time zone or daylight saving time (hours are UTC: shift them yourself), or carry one budget
  across midnight (daily budgets reset at 00:00 UTC, in the middle of the night window).

## screening-strict

For owners who want unknown counterparties kept out.

- x402 only on Base, only to endpoints the x402 Endpoint Facts index lists, at the pay-to it saw, with a pay-to older than
  30 days and no flagged text. Anything the index cannot answer is refused (index unset, down, stale or unsigned), so
  set `LEEWAY_X402_INDEX` and `LEEWAY_X402_INDEX_PUBKEY`. A flaky endpoint asks. MPP refused.
- Every transfer and contract call asks a human; permits and signatures refused.
- Keep in the environment: recipient screening (`LEEWAY_SANCTIONS`, on by default; add your own list with
  `LEEWAY_SANCTIONS_FILE`, [SCREENING.md](../../../docs/SCREENING.md)) and `LEEWAY_RADAR_PAUSE_ON=sanctioned_address` to
  pause after a hit.
- Does not: screen anything itself, or test a recipient's reputation (the file has no condition for either: it makes
  every transfer ask instead). Swaps are left to the environment and the swap's token risk scan.

## testnet-only

For building and testing an agent.

- Every mainnet refused, whoever approves; an action whose chain is not stated is refused.
- On Base Sepolia, Sepolia and Polygon Amoy: $5 an action and $20 a UTC day, then the owner decides (test ETH counts at
  the USD value of ETH).
