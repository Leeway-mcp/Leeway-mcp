# Policy templates

Ten starting points for `leeway.policy.json` ([docs/POLICY.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/POLICY.md)), one folder each: the policy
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

Six templates are version 2 files (`"version": 2`, [POLICY.md, "Versions"](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/POLICY.md#versions)):
x402-api-consumer, dex-trader, treasury-payouts, subscription-payments, team-budget and night-mode. They use what version
1 could not state: allow-lists (`{ "not_in": [...] }`: refuse anything not on the list), the x402 `merchant` host, the
acting `agent`, monthly budgets and local time zones (`tz`). A server before version 2 refuses them rather than
reading them in part. The other four are unchanged version 1 files.

## x402-api-consumer

For an agent that pays for APIs over x402 and does nothing else. Version 2.

- Refuses transfers, swaps, contract calls, permits and other signatures; revoking an allowance stays possible.
- x402 on Base or Base Sepolia only.
- Only the listed merchants (`listed-apis-only`, replace the hosts): any other host is refused, whoever approves. The
  list is by host (`merchant`), canonical (case, IDN and a trailing dot do not matter), and `*.example-weather.com`
  covers its subdomains, not `example-weather.com` itself or lookalikes.
- The data APIs (`known-apis`): $0.10 per call and $3 a day across them, then the owner decides. Any call above $0.50
  asks (the listed search API has no budget of its own); $5 or more is refused; $10 a UTC day for all x402 payments,
  then refused.
- x402 Endpoint Facts on every payment: an unlisted endpoint, a pay-to the index did not see, uptime below 90%, a pay-to
  first seen 7 days ago or less (Base), or flagged text asks the owner. With the index unset or down, every payment
  asks (fail closed). Set `LEEWAY_X402_INDEX` and pin `LEEWAY_X402_INDEX_PUBKEY`.
- Every MPP charge asks (preview).

## dex-trader

For an agent that trades tokens on Base through the guarded swap. Version 2.

- Refuses transfers, x402 payments and signatures; swaps on any chain but Base.
- Only listed tokens (`listed-tokens-only`, replace the list): both sides of a swap must be ETH, USDC, WETH or cbBTC on
  Base, by address. Any other token is refused, tokenized stocks included, and so is a lookalike that calls itself USDC
  at another address. A swap that names its tokens only by symbol is refused (fail closed): the guarded swap always
  records the addresses.
- Slippage above 1% refused, 0.5-1% asks; a swap that does not state its slippage is refused.
- $100 a trade and $500 a UTC day, then the owner decides; above $500 in one trade or $1,000 a day, refused.
- Contract calls outside a swap ask, stand-alone `approve`, `increaseAllowance`, `setApprovalForAll` and Permit2
  `approve` included; a contract call that moves value is refused; permits ask. The exact approve inside a swap is part
  of the swap.
- Does not: limit price impact, or look at the token risk scan (the swap itself does).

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

For an agent that prepares stablecoin payouts that a person or a team approves. Version 2.

- Refuses swaps, x402 payments, contract calls, permits and signatures; the native coin and common volatile tokens;
  any chain but Base and Ethereum.
- Only the listed recipients (`listed-recipients-only`, replace the addresses: two vendors and a payroll account): a
  payout to any other address is refused, whoever approves, and so is a transfer that pays a listed recipient and
  someone else (every party must be listed). A transfer that names no recipient is refused (fail closed).
- Every payout waits for the approvers (a spend grant or budget session never covers it). With team approvals
  (`LEEWAY_APPROVERS_FILE`, `LEEWAY_QUORUM`, [TEAM_APPROVALS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/TEAM_APPROVALS.md)) the quorum decides.
- Each vendor on its own budget (`"per": "counterparty"`): above $5,000 a payout or $10,000 a day to that vendor,
  refused even with approvals. Above $25,000 in one payout or $50,000 a day in all, refused.
- Payouts outside 08:00-18:00 UTC or at weekends are refused.
- Does not: set how many approvers a large payout needs (`LEEWAY_QUORUM`).

## subscription-payments

For an agent that pays one recurring charge in USDC on Base to a fixed vendor address. Version 2.

- Refuses swaps, x402 payments, contract calls, permits and signatures; the native coin; any chain but Base.
- The vendor (replace the address): $50 a charge and $50 a calendar month (UTC), refused beyond that: a second charge
  on the 31st is refused, the charge on the 1st of the next month passes. All transfers together: $60 a day and $120 a
  calendar month, refused beyond that.
- Pair it with `LEEWAY_ALLOWLIST=<vendor address>`, so a payment to anyone else asks the owner (or add a
  `"counterparty": { "not_in": [...] }` deny rule to refuse it).

## read-only-research

For an agent that reads (risk scans, quotes, balances, `policy_explain`) and never spends.

- Refuses every transfer, swap, x402 payment, contract call, permit and signature, whoever approves, and anything else
  with a USD value. A zero-value revoke stays possible.
- Use it with `LEEWAY_PROFILE=readonly`, which hides the spending tools; the file is the second layer if a profile or
  tool list is widened by mistake.

## team-budget

For several agents sharing one wallet in multi-agent mode (`LEEWAY_AGENTS_FILE`). Version 2.

- The team: $50 an action and $200 a UTC day, then the owner decides; above $500 a day or $250 in one action, refused.
- Each agent: $100 a UTC day of its own (`"per": "agent"`), then the owner decides.
- Who does what (replace the ids with your registry's): only `buyer` pays APIs, only `trader` swaps, `research` never
  spends anything with a USD value. An action whose agent is unknown is refused by these rules (fail closed).
- Pools: x402 payments $25 a day, swaps $80 a day across all agents, then the owner decides.
- Base and the testnets only; contract calls and permits ask; signatures refused.
- In single-agent mode the acting agent is `_single`, so x402 and swaps are refused there: this template is for
  multi-agent mode. The registry's per-agent limits, tools and allow-lists still apply on top
  ([MULTI_AGENT.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/MULTI_AGENT.md)).

## night-mode

An overlay for the hours nobody is watching: 22:00-07:00 and weekends in the owner's time zone. Merge its rules into
another template. Version 2.

- The zone is `Europe/London` (`"tz"`; set yours, any IANA name). Daylight saving time is followed: in summer the
  night starts at 21:00 UTC, in winter at 22:00 UTC. On the night the clocks go forward the skipped hour never happens;
  when they go back the repeated hour counts twice.
- At night: contract calls, permits and signatures refused; nothing of $100 or more; every transfer or swap that moves
  value asks; x402 calls up to $0.50 each and $5 in the night hours of each London calendar day, then the owner decides. The
  count restarts at midnight, so one night (22:00-07:00) can use up to $10 without the owner: $5 before midnight and
  $5 after. Halve `daily_usd` if $5 must hold for the whole night.
- At weekends (London time): anything of $1 or more asks; contract calls and signatures refused.
- An action without a time counts as night and weekend (fail closed).
- Does not: carry one budget across midnight (the night budget resets at 00:00 London time, in the middle of the night
  window).

## screening-strict

For owners who want unknown counterparties kept out.

- x402 only on Base, only to endpoints the x402 Endpoint Facts index lists, at the pay-to it saw, with a pay-to older than
  30 days and no flagged text. Anything the index cannot answer is refused (index unset, down, stale or unsigned), so
  set `LEEWAY_X402_INDEX` and `LEEWAY_X402_INDEX_PUBKEY`. A flaky endpoint asks. MPP refused.
- Every transfer and contract call asks a human; permits and signatures refused.
- Keep in the environment: recipient screening (`LEEWAY_SANCTIONS`, on by default; add your own list with
  `LEEWAY_SANCTIONS_FILE`, [SCREENING.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCREENING.md)) and `LEEWAY_RADAR_PAUSE_ON=sanctioned_address` to
  pause after a hit.
- Does not: screen anything itself, or test a recipient's reputation (the file has no condition for either: it makes
  every transfer ask instead). Swaps are left to the environment and the swap's token risk scan.

## testnet-only

For building and testing an agent.

- Every mainnet refused, whoever approves; an action whose chain is not stated is refused.
- On Base Sepolia, Sepolia and Polygon Amoy: $5 an action and $20 a UTC day, then the owner decides (test ETH counts at
  the USD value of ETH).
