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
| `LEEWAY_TRADE_MAX_LOSS_PCT` | `3` | Refuses a trade that loses more than this share of the value it sells. The loss is USD out minus USD in, at the simulation's prices, before signing. |
| `LEEWAY_TRADE_DAILY_LOSS_USD` | `10` | A cap on the total loss of the signed trades of a UTC day, counted from your last resume of a stop Leeway wrote. A trade that would go above it is refused, and Leeway pulls the stop switch by itself (a `breaker` stop with signal `trade_loss`). Only you resume ([BREAKER.md](BREAKER.md)). |

A **trade** is any call with calldata that is not a plain ERC-20 transfer of a known token. Plain transfers and native
sends are payments, and the payment limits and recipient rules decide them. Token caps and the loss limits apply only to
trades.

### What the router allowlist lets through

With `LEEWAY_TRADE_ROUTERS` set, a call passes only if it is one of these:

- a call to a listed router or pool on that chain;
- `approve`, `increaseAllowance` or a Permit2 `approve` whose spender is a listed router;
- an ERC-20 `approve` to the canonical Permit2 contract;
- a revoke: an approval of zero, `decreaseAllowance`, `setApprovalForAll(false)` or a Permit2 lockdown;
- `deposit()` or `withdraw(uint256)` on the chain's wrapped native token;
- a payment, as defined above.

The allowlist checks each top-level call. A multicall, a smart account or any other contract placed in front of a
router is itself unlisted, so it is refused, whatever it calls inside. Every allowance that the simulation sees granted
must also go to a listed router (or to Permit2 at the ERC-20 level). An allowance to anyone else is refused. So are an
operator approval, an approval for all, an authority change and a spender that cannot be read.

## When a value cannot be determined

A limit never passes a value it cannot read:

| Missing value | Result |
|---|---|
| A token in the trade has no price, with a token cap set for it | Waits for you (`needs_approval`) |
| A leg of the trade has no price, with a loss limit set | Waits for you: the loss is unknown |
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

Each signed trade with a loss records it in the ledger as `trade: {lossUsd}`. The daily cap adds those records up.

## Settings only tighten

The four settings follow the same rule as every other Leeway limit. A config file (`LEEWAY_CONFIG`) or an agent
template can set them when they are unset, and can only make them stricter when they are set:

- the router list becomes the intersection of the two lists (no overlap gives `none`);
- token caps take the lower cap for each token;
- the loss settings take the lower number.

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
- **Trades decided at the same moment:** each is checked against the day's losses before the other is recorded. The
  loss cap per trade still limits each one.
- **Owner-state anchoring:** these settings are not yet part of the anchored owner settings. A process environment that
  you do not control can loosen them, as it can any setting that is not anchored.
- **Alerts:** the daily loss stop always stops spending. Your owner channels are told about it only with
  `LEEWAY_BREAKER=on`, which the template sets.
