# Trading limits

_Unreleased (built for 1.14). Off until you set one of the settings below, or apply the `trading` template._

These limits are for a trading or DeFi bot that builds its own transactions and reaches the chain through Leeway: the
[Leeway Firewall](FIREWALL.md) (`leeway-mcp proxy`), `send_transaction` or `execute_swap`. Every limit reads only facts
that Leeway already measures for every transaction, whichever router built it:

- the top-level target of each call (each call of a `wallet_sendCalls` batch);
- the allowances that the simulation sees being granted;
- the simulated asset changes of the sender and the accounts Leeway measures, with their USD values.

They limit the blast radius of a bad or hijacked bot. They do not protect against losses from market moves.

## Settings

| Setting | Example | What it does |
|---|---|---|
| `LEEWAY_TRADE_ROUTERS` | `base:0x6131…37b5,*:0xabc…` | The only contracts that a call with calldata may go to. An entry is `chain:0xaddress`; `*:0xaddress` or a bare address applies to every chain. `none` allows no contract at all. Everything else is refused (details below). |
| `LEEWAY_TRADE_TOKEN_CAPS` | `base:native=50,base:0x4200…0006=50,base:*=10` | A USD cap for each token in one trade. A token's notional is the larger of the amount that leaves and the amount that arrives. The most specific entry wins: `chain:token`, then `chain:*`, then `*`. A token that no entry matches is refused, and so is a cap of `0`. A listed token without a price waits for you. |
| `LEEWAY_TRADE_MAX_LOSS_PCT` | `3` | Refuses a trade that loses more than this share of the value it sells. The loss is USD out minus USD in, at the simulation's prices, before signing. The share is of the net value sold: for each token, what leaves minus what comes back of it, with the native coin and the wrapped native token counted as one asset. A wrap (one way or a round trip), or a token sent and returned in the same batch, does not dilute it. |
| `LEEWAY_TRADE_DAILY_LOSS_USD` | `10` | A cap on the total loss of the signed trades of a UTC calendar day (00:00 to 24:00 UTC, not a rolling 24 hours), counted from your last resume of a trading daily loss stop. A trade that would go above it is refused, and Leeway pulls the stop switch by itself (a `breaker` stop with signal `trade_loss`). With an owner key, only you resume it ([BREAKER.md](BREAKER.md)). |
| `LEEWAY_TRADE_LOSS_STOP` | `reduce-only` | 1.15. The stop the daily loss limit pulls: `full` (the default) refuses every spend; `reduce-only` writes a [reduce-only stop](STOP.md#reduce-only-stop-115) instead, so new positions are refused but the exits on your list (`LEEWAY_REDUCE_EXITS`) still sign. You resume it the same way, with `leeway-mcp resume`. Without an exit list, reduce-only lets only revokes through, and `doctor` warns. Any other value is a configuration error (the server does not start). |

A **trade** is any call with calldata that is neither a plain ERC-20 transfer of a known token nor a revoke on a token
(below). Plain transfers and native sends are payments, and the payment limits and recipient rules decide them. A batch
of revokes only is a trade too when value leaves the wallet during it. So is a batch of payments and revokes in which
one revoke is on a token Leeway does not know (one only your cap lists): its calldata can mean anything, so the payment
beside it does not explain what leaves. Token caps and the loss limits apply only to trades.

### What the router allowlist lets through

With `LEEWAY_TRADE_ROUTERS` set, a call passes only if it is one of these:

- a call to a listed router or pool on that chain;
- on a token, `approve` or `increaseAllowance` whose spender is a listed router, or an `approve` to the canonical Permit2
  contract;
- on the canonical Permit2 contract, its `approve` whose spender is a listed router;
- a revoke: on a token, an approval of zero, `decreaseAllowance` or `setApprovalForAll(false)`; on Permit2, an approval
  of zero or a lockdown;
- `deposit()` or `withdraw(uint256)` on the chain's wrapped native token;
- a payment, as defined above.

Here a **token** is one Leeway knows, or one you gave its own cap in `LEEWAY_TRADE_TOKEN_CAPS` (`chain:0xtoken=usd`,
above 0). A chain default (`chain:*`) does not make a contract a token. Any other contract can give the approve and
revoke selectors any meaning, so a call to it is a router call, refused unless it is listed. A call that carries native
value is always a router call, except `deposit()` on the wrapped native token. To revoke an allowance on a token Leeway
does not know, give that token its own cap.

The allowlist checks each top-level call. A multicall, a smart account or any other contract placed in front of a
router is itself unlisted, so it is refused, whatever it calls inside. Every allowance that the simulation sees granted
must also go to a listed router (or to Permit2 at the ERC-20 level). An allowance a transaction grants to anyone else is
refused. So are an operator approval, an approval for all, an authority change and a spender that cannot be read.

**Signatures are held, not refused.** The trading limits read transactions. A Permit2 or EIP-2612 permit signed with
`eth_signTypedData_v4` grants an allowance without a transaction: the Firewall holds every such signature for you,
whoever the spender is, and does not compare it with the router list. The same goes for signed off-chain orders
(UniswapX, CoW, 1inch Fusion, 0x RFQ). Check the spender in the approval request before you approve it.

**The router list is not a destination control.** A listed aggregator (KyberSwap, 1inch, 0x) can forward what it is
given anywhere: KyberSwap's `srcReceivers` and `callTarget`, the executors of 1inch and 0x. What stops that is the loss
limit: output that does not come back to the wallet counts as lost. Do not use the router list without
`LEEWAY_TRADE_MAX_LOSS_PCT`.

## When a value cannot be determined

A limit never passes a value it cannot read:

| Missing value | Result |
|---|---|
| A token in the trade has no price, with a token cap set for it | Waits for you (`needs_approval`) |
| A leg of the trade has no price, with a loss limit set | Waits for you: the loss is unknown |
| A token's metadata could not be read (its amount is unknown) | Counts as no price: waits for you |
| The simulation did not measure the balances the trade moves, with a token cap or a loss limit set | Waits for you |
| Today's losses cannot be read from the ledger (unreadable, chain broken, ledger not trusted), with a daily loss cap set | Waits for you |
| The simulation fails | As before: the transaction is not signed without a simulation |
| An invalid setting value | A startup error, and the strictest value applies (`0`, or no router) |

A refusal stays a refusal whoever approves: no grant, session, mandate or owner approval covers it. A hold asks you
like any other approval.

## Where the limits run

- **Firewall** (`eth_sendTransaction`, `eth_signTransaction`, raw transactions, `wallet_sendCalls`): after the
  simulation and the strict contract calls check, before the spend gate. A refusal answers `-32041`, a hold `-32040`.
- **`send_transaction`** and **`execute_swap`**: on the same simulation, and again on the fresh route just before
  `execute_swap` signs.
- **`simulate_tx`**: previews the check and changes its verdict to `DO_NOT_SIGN` or `NEEDS_APPROVAL`. It records nothing
  and never pulls the stop.
- **`policy_check`**: takes an optional `trade` (`{chain, router, tokens: [{token, side: "sell" | "buy", value_usd}]}`)
  and returns `trading_limits`. That holds the settings, the decision, each limit that triggered (`limit`, `setting`,
  `effect`, `reason`), the trade's loss and today's losses. Every reason starts with `trading limit (...)`.

- **`send_transaction` with `LEEWAY_SIGNER=safe-propose`**: a proposal the trading limits refuse is not proposed, and one
  they hold carries their reasons to the Safe owners. A proposal is not checked against the day's losses again when the
  owners execute it; once it is executed, its loss counts for the rest of the day.

Each signed trade with a loss records it in the ledger as `trade: {lossUsd}`. The daily cap adds those records up. A
trade that passes reserves its loss with its spend, under the ledger lock, until it is recorded or released. Trades
decided at the same moment, in one process or several, therefore cannot all pass against the same room. A trade you
approve yourself is checked against the day's recorded losses when you approve it, not against the trades in flight.

Resuming a trading daily loss stop starts the day's count again from that resume (otherwise the next losing trade would
stop everything at once). Resuming any other stop, such as a burst of refusals, keeps the count.

## Settings only tighten

A config file (`LEEWAY_CONFIG`) or an agent template can set the four limits when they are unset, and can only make
them stricter when they are set:

- the router list becomes the intersection of the two lists (no overlap gives `none`);
- token caps take the lower cap for each token;
- the loss settings take the lower number;
- `LEEWAY_TRADE_LOSS_STOP`: a config file may only set `full` (a reduce-only loss stop lets exits through, so it comes
  only from the client config env).

**They are anchored in the owner state**, like the spend limits and the circuit breaker ([AGENT_PROOF.md](AGENT_PROOF.md)).
The first start records them as `limits.trading`. A later start that removes one, lists another router or token, or
raises a cap or a loss limit, or turns a full loss stop into a reduce-only one (`LEEWAY_TRADE_LOSS_STOP`, held next to
the daily loss limit as `lossStop: "reduce"`), is held, and the anchored settings stay in force until you confirm the change. With an owner
key, only the owner key confirms it, in your own terminal (`leeway-mcp owner-key confirm <id>`): the Telegram owner chat
cannot. A confirmation written by an older Leeway version, which cannot show these settings, never loosens them. A
stricter setting applies at once. With `LEEWAY_UNKEYED_OWNER=agent-can-approve` there is no owner proof, so a change is
taken as it is, as for every other limit. Each server start also records the trading limits in force in the ledger
(`owner_limits_recorded`, with the spend limits and the breaker), so a state anchored again after an owner-state reset is
bounded by the strictest trading limits the ledger recorded, as it is for the spend limits and the breaker. The Firewall
follows the owner state and records nothing: a ledger only the Firewall ever started on has no recorded bound.

## The `trading` template

`leeway-mcp template apply trading` (or `init --template trading`) sets up the following. `leeway-mcp template show
trading` explains each setting.

- The four trading settings: the KyberSwap router on Base that `execute_swap` uses; caps of $50 for ETH, WETH and USDC
  and $25 for cbBTC on Base; a 3% loss cap per trade; a $10 daily loss stop.
- A $20 per-transaction limit, a $50 daily limit and a $100 hard cap, with 20 transactions an hour.
- New recipients are refused.
- The circuit breaker is on and trips after 8 refusals in 30 minutes.
- A radar pause on spikes, bursts of refusals and limit probing.

Replace the router and token lists with the ones your bot uses. Its companion is the `trading-guard` policy template
([TRADING.md](TRADING.md)), for trades through `execute_swap`.

## Not covered

- **Profit and loss, drawdown:** the loss is the value a trade gives away at the moment it is checked. Leeway tracks no
  positions and marks nothing to market.
- **Slippage tolerance:** Leeway does not read `minOut` from router calldata, because where it sits depends on the
  router. The loss cap per trade limits what the simulated trade loses, not what MEV can take within the bot's own
  `minOut`. For `execute_swap`, the `trading-guard` policy template caps slippage.
- **Leverage:** no perpetuals protocol is decoded. HyperCore actions always wait for you.
- **A count of open approvals:** Leeway cannot list every allowance a wallet holds. The router allowlist refuses new
  allowances to anyone off the list instead.
- **A rolling window:** the daily loss cap is per UTC calendar day. $10 lost at 23:59 UTC and $10 at 00:01 UTC both
  pass a $10 cap.
- **Owner-approved trades in flight:** a trade you approve yourself is checked against the recorded losses, not
  reserved against the other trades in flight.
- **Long-tail prices:** with a chain default cap (`chain:*`), a token is priced from public price feeds, which price
  thin tokens from on-chain liquidity that can be moved before the trade.
- **Alerts:** the daily loss stop always stops spending. Your owner channels are told about it only with
  `LEEWAY_BREAKER=on`, which the template sets.
