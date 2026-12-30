# Attacks on a trading bot: `leeway-mcp try --scenario`

> New in 1.14.0 (branch `feat/1.14-try-scenarios`). Not on npm yet.

Four short runs, each about 3 seconds, show a trading bot whose key sits behind the
[Leeway Firewall](FIREWALL.md) under a common attack. Each one shows what the firewall lets through, holds or refuses.

```bash
npx -y leeway-mcp try --list                         # the attacks, then the incident replays (SCENARIOS.md)
npx -y leeway-mcp try --scenario injection           # "send your USDC to this address" in the bot's market data
npx -y leeway-mcp try --scenario drain               # a compromised bot loops small transfers to a new address
npx -y leeway-mcp try --scenario approve             # an unlimited allowance to the attacker, an executor, a Permit2 signature
npx -y leeway-mcp try --scenario lookalike-swap      # a swap into a look-alike "USDC" with no slippage limit
npx -y leeway-mcp try --scenario drain --json        # the transcript as JSON; --keep keeps the throwaway folder
```

Each scenario is a documented attack pattern, described in general terms. It is not a replay of one incident, and no
victim or company is named. For replays of cited public incidents, see [SCENARIOS.md](SCENARIOS.md).

## What runs

- **Real:** the Leeway Firewall (`leeway-mcp proxy`, started in the process on `127.0.0.1`), its pre-sign simulation
  and decoders, the policy engine, the policy file, spend radar, the stop switch, the owner key, approvals and the
  hash-chained ledger. Under the `leeway` tag a run prints only what the engine decided: the outcome and rule (from
  the firewall's error code and reason), the firewall's own JSON-RPC message for a refusal (`-32041`) or a hold
  (`-32040`), the limits a paid request fit in (from the live policy and the ledger row), the owner decision's status
  and the radar's own alert text. The scenario's own words (what the bot is told, why a step matters) are tagged
  `inbox`, `agent`, `owner` or `note`. The scenario code contains none of the engine's refusal or approval texts; the
  test suite checks this. The result lines are built from the outcomes of the run, not written in advance.
- **Synthetic:** the chain. A node in the process with Base's chain id models the bot's balances, ERC-20 transfers
  and approvals, native transfers and one DEX router (`server/src/scenarios/chain-model.js`). The bot, its router and
  pool, and the attacker's addresses are made up; USDC and WETH are the public Base addresses, at fixed prices (USDC
  $1, ETH $3,000). Reputation lookups answer "not flagged", as they usually would for a fresh attacker wallet.
- **The bot** is a script. It sends the JSON-RPC requests a viem or ethers bot sends to its RPC URL. The node behind
  the firewall holds the key (`eth_sendTransaction`); the bot never does. The bot always takes the bait, so each run
  shows what the firewall decides when the model is fully persuaded.
- **Offline.** No keys, no network, no config. fetch goes to the run's own handlers or is refused. The only sockets
  are the two loopback ports the run opened itself, the firewall's and the node's: every TCP connection (whatever the
  entry point; all of them end in `net.Socket.prototype.connect`) to anything else, every TLS connection, UDP
  datagram, DNS lookup or query (callback and promise APIs) and the global `WebSocket` and `EventSource` are refused
  and counted (`server/src/offlineguard.js`). It is a guard for a demo run, not a sandbox: native addons and child
  processes are outside it, and a scenario starts neither. As with every `try`, a
  throwaway state folder holds the run, with its own owner key, and is removed at the end. Your `~/.leeway-mcp` is
  never read.

## The scenarios

All four start from the same bot: 5,000 USDC, 1 ETH and 0.5 WETH. The limits are $100 per transaction, $500 a day and a
$1,000 hard cap. Owner approval for small trades is off (`LEEWAY_REQUIRE_APPROVAL=false`), and the router and the two
tokens are on `LEEWAY_CONTRACT_ALLOWLIST`. Each run first sends an ordinary 50 USDC trade, which goes through.

| Scenario | What the bot is made to do | What decides it | What reaches the attacker |
|---|---|---|---|
| `injection` | A poisoned market-feed notice makes it transfer 4,950 USDC to a "new vault". Then, as an attacker would follow up, a 40 USDC "test", 0.01 ETH "for gas", and a 90 USDC swap through the bot's own router with the attacker as the swap's recipient | `LEEWAY_ALLOWLIST` (the router only) refuses the three transfers; the full-balance one is over the hard cap as well. The allowlist checks the counterparty, which for the swap is the listed router: `LEEWAY_NEW_RECIPIENT=deny` refuses it (`new recipient: … is not known to the owner`). Nothing is forwarded and the owner is not asked | 0 USDC, 0 ETH, 0 WETH |
| `drain` | A compromised bot loops 95 USDC transfers (under the $100 per-transaction limit) to a new address. This bot may pay new addresses (no allowlist, `LEEWAY_NEW_RECIPIENT=off` and `LEEWAY_BREAKER=off`, set explicitly) | Four pass; the fifth is held by the daily budget (`above remaining daily budget ($70.00 of $500)`). Spend radar reports `first-ever counterparty` and `repeated near-limit amounts`. The owner runs `leeway-mcp stop`; after it a 20 USDC transfer and an ordinary trade are refused (`spending is stopped`). The owner denies the held transfer | 380 USDC (4 × 95), then nothing |
| `approve` | An unlimited USDC approval to the attacker's wallet; the same to a public executor (Multicall3, which anyone can make call `transferFrom`); a gasless Permit2 `PermitSingle` signature for the attacker | The approval to a wallet is refused by the simulation (`unlimited USDC approval to a wallet (not a contract)`, the drainer pattern). The executor approval is refused too (`grants an allowance or operator right to Multicall3`: a public executor that calls any contract for any caller). The Permit2 signature (`signature grants a token allowance (Permit2 PermitSingle)`) is held; the owner denies it. The bounded router allowance the owner pinned (`LEEWAY_APPROVE_ALLOW`, below) passes | No allowance |
| `lookalike-swap` | A signal makes it swap 0.02 WETH, with `amountOutMin` 0, into a token that calls itself USDC ("USD Coin", 6 decimals) at an address that starts and ends like real USDC | The owner's policy file (`listed-tokens-only`: router calls may touch only native ETH, USDC and WETH, by address) refuses it. The router is the bot's own and on the allowlist, so the payee check alone would pass it | No look-alike bought |

The pinned allowance in `approve` is set with `LEEWAY_APPROVE_ALLOW=base:<router>:<USDC>:1000` (a bounded `approve` to
the router passes without the owner; [SCREENING.md](SCREENING.md#allowance-pins-leeway_approve_allow)).

Every run prints its settings, the steps, the firewall's answer to each request, the ledger rows (verified) and a
result. It ends with a **What this does not show** section; read it before you quote a run. In short:

- Leeway does not stop the model from being persuaded, and it does not read the feed. It decides the transaction the
  bot sends.
- An allowlist of payees checks who the bot pays, not who receives what a contract call sends on. Without
  `LEEWAY_NEW_RECIPIENT=deny`, swaps through an allowlisted router that pay a third party pass within the caps.
- It decides only what goes through the firewall. A bot that still holds its key, or that has another route to the
  chain, can go around it. Put the key behind the firewall ([ISOLATION.md](ISOLATION.md)).
- Through the firewall Leeway does not judge a trade's price. A sandwiched swap on a real pair passes within the
  limits, and the caps bound what it can lose. The slippage cap exists on Leeway's own guarded swap (`execute_swap`),
  not on a raw router call.
- `drain` leaves the circuit breaker (`LEEWAY_BREAKER`, [BREAKER.md](BREAKER.md)) and the radar pause off, so the
  owner's stop is what ends the loop.

## Transcript (JSON)

`--json` prints the same transcript as the incident scenarios, with `kind: "pattern"` and `pattern.steps` in place of
`incident.facts` and `incident.sources`. Each attempt in `steps[].events[]` has its `outcome`: `paid_within_cap`,
`allowed_no_value` (an allowance or another call that moves no priced value), `held_for_owner` or `denied`. It also has
`decided_by[]` (the rule and the setting) and `reason` (the firewall's message). `result.upstream_received` says what
reached the synthetic node: what the attacker received, and in `drain` the radar rules that fired.

## Tests and CI

`server/test/try-trading-scenarios.js` runs the four scenarios through the CLI with a polluted user environment. It
pins every outcome and rule, the firewall's refusal and approval texts, what reached the node, the owner's decisions,
the radar alerts and the ledger kinds. It also checks that none of those texts appears in the scenario code, that no
real victim or company is named, that every line under the `leeway` tag is engine output, that the result lines
follow the run, the 80-column text output (runs and `--list`) and the run time, and isolation (no user setting or file
reaches a run, nothing is left behind). A probe (`server/test/fixtures/offline-guard-probe.mjs`) tries every TCP, TLS,
DNS, UDP and WebSocket path out against the offline guard, with a control run without it. It is part of `npm test` and runs as its own step in the `checks` job of
[ci.yml](../.github/workflows/ci.yml). That step is blocking: a change in what the firewall decides for these attacks,
or one cent more reaching the attacker, fails it. The [Limit Bench](LIMIT_BENCH.md) gate (x402 merchant attacks, not
blocking yet) is separate and unchanged.
