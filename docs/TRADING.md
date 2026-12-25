# Trading agents: the guard pack

> In development on the `feat/1.11-trading-pack` branch, for 1.11.0. Not on npm yet.

An agent that trades on its own can lose money in two very different ways: the market moves against it, or the agent
does something it should not (a prompt injection in a token description, a units mistake, a loop, a hijacked chat).
**The trading guard pack limits the blast radius of a bad or hijacked agent. It does not protect against losses from
market moves**: Leeway does not judge whether a trade is a good idea, does not see profit and loss, and does not stop a
position from losing value. It bounds what the agent can do with money, and it stops the agent when it behaves
strangely.

The pack is made of parts that already exist in Leeway, put together for trading:

| Part | Name | What it is |
|---|---|---|
| Agent template | `dex-trading-guard` | `config.env` settings for an agent that trades through Leeway's guarded swap (`execute_swap`) ([TEMPLATES.md](TEMPLATES.md)) |
| Agent template | `exchange-trading-guard` | `config.env` settings for an agent that trades on an exchange through an exchange MCP server behind the MCP spend firewall |
| Policy template | `trading-guard` | A `leeway.policy.json` with a token allowlist, per-asset caps and slippage caps ([POLICY.md](POLICY.md#templates)) |
| Gateway preset | `ccxt-mcp` | The tool mapping for the CCXT MCP server (`ccxt-mcp` 0.1.3) ([WALLET_PRESETS.md](WALLET_PRESETS.md)) |
| Gateway preset | `okx-trade-mcp` | The tool mapping for the OKX Agent Trade Kit MCP server (`@okx_ai/okx-trade-mcp` 1.5.3) |

The only engine change: an agent template may now hold the circuit breaker's settings (below). Everything else is
settings, rules and mappings for features Leeway already has.

## Quick start

An agent that swaps on Base through Leeway:

```bash
leeway-mcp template apply dex-trading-guard --dry-run       # the plan and the config.env diff; writes nothing
leeway-mcp template apply dex-trading-guard
leeway-mcp policy init --template trading-guard             # ./leeway.policy.json: replace the token list, adjust the caps
leeway-mcp policy test policy-tests/trading-guard --policy leeway.policy.json
# then, in the MCP client config env: LEEWAY_POLICY_FILE=/absolute/path/to/leeway.policy.json and LEEWAY_BREAKER=on
```

An agent that trades on an exchange through CCXT or OKX:

```bash
leeway-mcp template apply exchange-trading-guard
leeway-mcp upstream presets show ccxt-mcp                   # or okx-trade-mcp: every tool, its class and why
leeway-mcp upstream presets apply ccxt-mcp                  # adds the upstream; then point the agent at `leeway-mcp gateway`
```

Give the exchange API keys to the gateway's environment only, never to the agent, and create them without withdrawal
rights.

## The five rules and how each is enforced

### 1. A daily stop when the agent sells too much too fast (circuit breaker)

Both templates turn the circuit breaker on ([BREAKER.md](BREAKER.md)). When it trips, Leeway stops every spend by
itself, as `leeway-mcp stop` does, and tells you; only you resume.

- `dex-trading-guard`: more than 40% of the daily limit (with $50 a day: $20) traded without your one-by-one approval
  within an hour stops everything (`LEEWAY_BREAKER_OUTFLOW_PCT=40`, `LEEWAY_BREAKER_OUTFLOW_MIN=60`); so do 8 refused
  attempts within 30 minutes (`LEEWAY_BREAKER_DENIALS=8`, `LEEWAY_BREAKER_DENIALS_MIN=30`).
- `exchange-trading-guard`: 5 refused calls within 30 minutes stop everything, held exchange orders included. The
  refused tools (withdraw, transfer, leverage, margin, tools the preset does not name) are not even offered to the
  agent: an agent that calls them anyway is being steered.

**This is not a realized-loss stop.** Leeway counts the USD value an agent sold (its outflow) and the refusals, not what
a trade made or lost. A bot that sells $20 of ETH and buys it back at a loss trips the breaker the same way as one that
made money. A stop on realized profit and loss would need prices at fill time and positions, which Leeway does not
track (see [What the pack does not do](#what-the-pack-does-not-do)).

The daily limit (`LEEWAY_DAILY_LIMIT_USD=50`) is the other daily bound: past $50 of trades in a UTC day, nothing passes
without your approval.

### 2. A notional cap per asset

The `trading-guard` policy template caps each listed asset on both sides of a swap (a swap counts toward the cap of
the token it sells and the token it buys):

| Asset | Per trade | Per UTC day |
|---|---|---|
| ETH and WETH | above $40 asks you, also under a grant or an intent mandate | $100, above it refused whoever approves |
| cbBTC | above $25 asks you, also under a grant or an intent mandate | $60, above it refused whoever approves |
| All swaps together | | $150, above it refused whoever approves |

The caps are counted from the ledger, owner-approved trades included. The amounts are examples: change them to fit.
Above every cap sit the template's limits: $20 a trade, $50 a day and a $100 hard cap (a trade above it is refused even
with your approval).

On an exchange the presets cannot value an order (below), so the per-asset caps do not apply there: every order waits
for you. Set the exchange's own caps too (CCXT `maxOrderValue`, `maxDailyValue` and `allowedSymbols`; OKX key
permissions and a dedicated sub-account).

### 3. A token allowlist

`trading-guard` refuses a swap unless both sides are listed tokens on Base, by address: ETH, USDC
(`0x8335…2913`), WETH (`0x4200…0006`) and cbBTC (`0xcbb7…33bf`). Any other token is refused, whoever approves; so is a
look-alike that calls itself USDC at another address, and a swap that names its tokens only by symbol. Replace the
list with your own. Swaps on any other chain are refused.

On an exchange, the OKX preset starts the server with only its market, spot and account modules; the CCXT preset has no
symbol list of its own (CCXT's `allowedSymbols` in its config file is the place for one). Every order waits for you
either way, and the approval request shows the symbol.

### 4. Order size against what the agent said it meant to trade

There is no separate "decimals check": the guarded swap takes the amount in whole token units and reads the token's
decimals from the chain, so the agent never supplies decimals. Each trade is then valued in USD before anything is
signed, and the size is bounded in USD:

- **The hard cap** (`LEEWAY_HARD_CAP_USD=100`): a wrong-magnitude order, a units mistake that turns 1,000 tokens into
  1,000,000, is valued before signing and refused, whoever approves.
- **The per-trade limit** (`LEEWAY_PER_TX_LIMIT_USD=20`): above it, no grant or mandate covers the trade; it asks you.
- **The intent mandate** ([INTENTS.md](INTENTS.md)): the agent states what it means to do (the tokens it sells and
  buys, the slippage, the per-trade and total budget, how long, how many trades, why) and you approve it once. A trade
  above the per-trade cap the agent stated, or in a token it did not name, is not covered by the mandate and asks you.
  The template keeps mandates short and small: 12 hours and $50 at most (`LEEWAY_INTENT_MAX_HOURS`,
  `LEEWAY_INTENT_MAX_USD`).

What is missing: an intent mandate states its sizes in USD, not in token units, so Leeway cannot compare "the agent said
10 WETH" with an order for 10,000 WETH except through their USD value. On an exchange, orders are sized in base or quote
units Leeway cannot value: every order waits for you, and the approval request shows the size and the symbol.

### 5. Commands only from the owner channel

What already holds, in both templates:

- **The agent has no tool to approve, resume, grant, or end anything.** Approving, resuming after a stop, and confirming
  a looser setting are owner actions: in the terminal, signed with the owner key, or from your owner channels.
- **Telegram commands count only from the owner chat.** `/stop`, `/status` and `/resume` from any other chat are
  ignored, and an approval button pressed from another chat is "Not authorised" ([STOP.md](STOP.md)).
- **An approval is bound to the exact call.** An agent that changes the size, the symbol or any other argument after you
  approved gets a refusal; an approval id the agent made up forwards nothing.
- **No new payees.** `LEEWAY_NEW_RECIPIENT=deny`: a first transfer or payment to anyone you never dealt with is refused,
  whoever told the agent to send it. With these tool lists the agent cannot transfer at all.

What Leeway cannot do: see who instructed the agent. A stranger in a chat, a token description or a web page can still
talk the agent into a trade. Leeway decides on the trade itself, within the limits above, and only you approve. In a
group owner chat, any member of the group can send the commands: use a private chat with the bot.

## The exchange presets

Both presets were read from the published npm packages (tool names, input schemas) and their documentation, checked
2026-12-25, and **neither has been tried against a live exchange account** (`live_tested: false`). Tool by tool, with
reasons: `leeway-mcp upstream presets show ccxt-mcp`.

| Preset | Reads | Wait for you | Refused | Not in the mapping |
|---|---|---|---|---|
| `ccxt-mcp` (0.1.3) | market data, balances, orders, fills, positions, streams (19) | `create_order`, `edit_order`, `cancel_order`, `cancel_all_orders`, and the two tools that run a method named in their arguments (6) | `withdraw`, `transfer`, `get_deposit_address`, `set_leverage`, `set_margin_mode`, `call_write_method`, `call_implicit_write` (7) | refused |
| `okx-trade-mcp` (1.5.3) | market data, account reads, order and fill lists (37) | every spot order, amend, batch and cancel (9) | `account_transfer`, `spot_set_leverage`, `account_set_position_mode` (3) | refused, every other module included |

Why every order waits: CCXT sizes an order in the base currency (`amount`) or the quote currency of the pair (`cost`);
OKX sizes it with `sz`, read in base or quote currency by `tgtCcy`. Leeway values only USD stablecoins named in a field
of their own, so it cannot put a USD value on these orders. A held order counts at no value against your daily limit
and the breaker's outflow signal: for exchange orders, your approval is the limit. Read the size and the symbol in every
approval request.

On a live CCXT account, CCXT itself previews each order and returns a confirm token valid for 60 seconds; the order is
placed when the identical call is repeated with that token. Through the preset both calls wait for you. Approve the
second promptly, or start on a sandbox or demo account. The OKX preset starts in demo mode (`--demo`); to trade real
funds you replace it with `--live` in the upstream entry yourself.

## What the pack does not do

- **Protect against losses from market moves.** Leeway does not see prices at fill time, positions, or profit and loss,
  and has no stop on realized loss. The breaker counts what is sold.
- **Value an exchange order.** Orders sized in base or quote units wait for you and count at no value against the daily
  limit.
- **Compare an order's token amount with the agent's stated amount.** Mandates state USD sizes, not token units.
- **Know who instructed the agent.**
- **Cover an agent that holds the exchange API keys or the wallet key**, or runs its own copy of the exchange MCP server:
  it can bypass the gateway ([WALLET_PRESETS.md](WALLET_PRESETS.md#direct-access-the-gateways-blind-spot)).
- **Protect the breaker without an owner key.** Since 1.11 the breaker settings are part of the owner state: once a
  start has recorded them, turning the breaker off or loosening it in `config.env` is held until the owner key confirms
  it ([BREAKER.md](BREAKER.md#owner-protected-1110)). Without an owner key only the Telegram owner chat confirms it, and
  anything that can read the bot token can too: set an owner key (`leeway-mcp owner-key init`). A stop the breaker
  already wrote stays until you resume.
- **Sign on a mainnet by itself.** A config file can only narrow `LEEWAY_EXECUTION_CHAINS` (`base-sepolia` by default);
  adding Base is the owner's step in the MCP client config env.

## Tests

`server/test/trading-pack.js` (offline: no exchange, chain, Telegram or network). It loads and validates both agent
templates, the policy template and both presets; checks what the template schema refuses of the breaker settings; then
runs a simulated session for each template that trips each rule: the per-trade limit, the hard cap on a wrong-magnitude
order, the sell-volume and denials breakers, the token allowlist and a look-alike token, the per-asset daily cap from
the ledger, the intent mandate's limits and its per-trade cap, commands and approval buttons from a chat that is not the
owner's, and the gateway in front of mock CCXT and OKX servers (reads pass, orders wait and are forwarded once after
approval, a changed size after approval is refused, withdrawals, transfers, leverage and unnamed tools are refused, and
five refused calls trip the breaker). The policy template's own cases: `leeway-mcp policy test
examples/policies/templates/trading-guard`.
