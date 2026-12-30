# Templates: sane limits for your kind of agent

> In development on the `feat/next-policy-templates` branch. Not on npm yet.

A new install starts with Leeway's defaults ($50 a day, $25 per transaction, a $500 hard cap, every tool visible). A
template replaces them with limits that fit one kind of agent, in one command, and says why each setting is there.

```bash
leeway-mcp template list                                    # the templates (read-only is suggested for a first install)
leeway-mcp template show shopping-agent                     # every setting and why, the questions it asks, what it does not cover
leeway-mcp template apply shopping-agent --dry-run          # the plan and the config.env diff; writes nothing
leeway-mcp template apply shopping-agent --merchants shop.example.com
leeway-mcp init --template read-only                        # the same, on a new install, then `setup` for the owner key
```

A template writes `~/.leeway-mcp/config.env` (or the file `LEEWAY_CONFIG` names) and nothing else: not your MCP client
config, not the owner key, not a policy file. Like every setting in that file, its values can only make Leeway stricter.

These are not the policy-file templates of `leeway-mcp policy templates` ([POLICY.md](POLICY.md)): those are rules for
`LEEWAY_POLICY_FILE`. A template here can name one as a companion, and you set it up yourself.

## The templates

| Template | For | In short |
|---|---|---|
| `read-only` | An agent that only reads (prices, scans, quotes, simulations) | Profile `readonly`, signing off, every limit $0. **Suggested for a first install.** |
| `research-agent` | An agent that buys data from paid APIs over x402 | Profile `payments`; calls up to $0.05 pass, $1 a day of those; every call above $0.05 asks (above $0.50 it is also over the per-call limit); $3 a day; above $2 refused |
| `shopping-agent` | An agent that buys from a few merchants you name | Profile `payments`; asks for the merchant allowlist; every purchase asks; $20 per purchase, $40 a day; above $100 refused; first payments to new recipients parked |
| `trading-bot` | An agent that trades through the guarded swap | A tool list with `execute_swap` and no transfers or x402; trades up to $1 pass (Leeway's default micro-allowance), every trade above $1 asks (above $20 it is also over the per-trade limit); $50 a day; above $200 refused; 12 trades an hour; radar pause; companions for slippage caps and a gateway preset |
| `dex-trading-guard` (1.11) | A trading agent that swaps on its own, usually under an intent mandate | The `trading-bot` tool list; $20 a trade, $50 a day, above $100 refused; mandates of 12 hours and $50 at most; new recipients refused; the circuit breaker on (40% of the daily limit sold in an hour, or 8 refusals in 30 minutes, stops everything); companion: the `trading-guard` policy template ([TRADING.md](TRADING.md)) |
| `trading` (unreleased) | A trading or DeFi bot that builds its own transactions and sends them through the Firewall | Calls only to listed routers; a USD cap per token per trade; a trade that loses more than 3% of what it sells is refused; a $10 daily loss stop; $20 a trade, $50 a day, above $100 refused; new recipients refused; the circuit breaker on ([TRADING_LIMITS.md](TRADING_LIMITS.md)); a confirmed loosening waits 6 hours, so you can cancel one confirmed with a stolen passphrase ([LOOSEN_DELAY.md](LOOSEN_DELAY.md)) |
| `exchange-trading-guard` (1.11) | A trading agent on an exchange, behind the MCP spend firewall | Leeway signs nothing; every exchange order waits for you; withdrawals, transfers and leverage refused; the circuit breaker on (5 refusals in 30 minutes stop everything); companions: the `ccxt-mcp` and `okx-trade-mcp` gateway presets ([TRADING.md](TRADING.md)) |
| `devops-agent` | An agent that pays cloud and API usage, and may loop | Profile `payments`; asks for a daily budget per provider; charges up to $0.25 pass, every charge above $0.25 asks (above $10 it is also over the per-charge limit); $25 a day; above $50 refused; velocity limits; radar pause |

`leeway-mcp template show <name>` prints each setting with its reason. The files are in `server/src/agent-templates/`.

**In every template, each spend above the micro-allowance asks you.** No template turns off Leeway's approval rule
(`LEEWAY_REQUIRE_APPROVAL`, on by default): a config file can only turn it on. A spend up to the micro-allowance
passes on its own (within the micro daily cap and the velocity limits); every spend above it asks you, unless a grant,
budget session or intent mandate you started covers it. The per-transaction and daily limits never let a spend through
on their own: they bound what the micro-allowance pays and what a grant, session or mandate can cover, and a spend
above them says so in its reasons. Letting spends up to the per-transaction limit pass without asking is the owner's
choice, in the MCP client config env (see "What no template does").

### read-only

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_PROFILE` | `readonly` | Hides every tool that can spend or sign |
| `LEEWAY_EXECUTION` | `off` | Nothing can sign, even with a tool list widened by mistake |
| `LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_PER_TX_LIMIT_USD` | `0` | If a profile is widened later, any spend is over the limits |
| `LEEWAY_HARD_CAP_USD` | `0` | Any spend above $0 is refused outright, even with an approval |
| `LEEWAY_MICRO_ALLOWANCE_USD` | `0` | No micro-payment passes, and the allow-lists have no micro exception |

Companion: the `read-only-research` policy template (refuses every spend by rule, whoever approves).

### research-agent

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_PROFILE` | `payments` | `x402_pay` and the status tools; no `send_transaction`, `execute_swap` or `revoke_allowance` |
| `LEEWAY_MICRO_ALLOWANCE_USD` | `0.05` | A call up to 5 cents is paid without asking; above it, you approve |
| `LEEWAY_MICRO_DAILY_USD` | `1` | At most $1 a UTC day of those |
| `LEEWAY_PER_TX_LIMIT_USD` | `0.5` | Above 50 cents a call is over the per-transaction limit; every call above the 5-cent micro-allowance asks you anyway (a grant or budget session you start can cover it) |
| `LEEWAY_DAILY_LIMIT_USD` | `3` | $3 a UTC day; the grant, session and mandate caps follow it |
| `LEEWAY_HARD_CAP_USD` | `2` | Above $2 refused outright: a research call never costs that much |
| `LEEWAY_GRANT_MAX_HOURS`, `LEEWAY_SESSION_MAX_HOURS` | `8` | A grant or budget session lasts a working day at most |

Companion (optional): the `x402-api-consumer` policy template (only the API hosts you list, with per-call budgets).

### shopping-agent

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_PROFILE` | `payments` | Pays merchants; no token transfers or swaps |
| `LEEWAY_ALLOWLIST` | asked (`--merchants`) | A payment that moves value to anyone else is refused, whoever approves |
| `LEEWAY_MICRO_ALLOWANCE_USD` | `0` | Every purchase asks (or a budget session you started covers it), and the allowlist has no micro exception |
| `LEEWAY_PER_TX_LIMIT_USD` | `20` | Above $20 asks |
| `LEEWAY_DAILY_LIMIT_USD` | `40` | $40 a UTC day |
| `LEEWAY_HARD_CAP_USD` | `100` | Above $100 refused outright |
| `LEEWAY_NEW_RECIPIENT` | `approve` | A first payment to a pay-to or merchant you never dealt with is parked; no session or grant covers it |
| `LEEWAY_MAX_TX_PER_HOUR` | `10` | A checkout loop surfaces to you |
| `LEEWAY_SESSION_MAX_HOURS`, `LEEWAY_GRANT_MAX_HOURS` | `12` | Half a day at most |

The merchant allowlist in an untrusted config file narrows who may be paid, but it does not make a merchant "known" to
the new-recipient check ([SCREENING.md](SCREENING.md#new-recipients-first-payments)): the first payment to each listed
merchant is parked once, and paid ones are known from then on. That stays so after any confirmation: only the MCP
client config env (or a trusted, root-owned file on Linux or macOS) can make a counterparty known. On an install
Leeway has already started on, setting the allowlist where there was none (or adding a budget for a new counterparty)
restricts spending from the next start, and Leeway also holds the change for you (1.9.0), because it adds
counterparties the owner state did not have; `doctor` lists it until you confirm it. With no owner key and no Telegram
owner chat anchored, or with the owner key on probation, nothing can confirm it: it stays held while `config.env` has
those entries, and the allowlist still applies. The plan row says which case you are in.

### trading-bot

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_TOOLS` | the read-only tools, `execute_swap`, `revoke_allowance`, `propose_intent`, wallet and approval status | No `send_transaction` and no `x402_pay`: only the guarded swap moves money |
| `LEEWAY_PER_TX_LIMIT_USD` | `20` | Above $20 a trade is over the per-transaction limit. Every trade above the $1 micro-allowance asks you anyway; an intent mandate or grant you give can cover it |
| `LEEWAY_DAILY_LIMIT_USD` | `50` | The daily budget: past $50 of trades in a UTC day not even a $1 trade passes on its own, and a grant or mandate covers no more than this limit allows |
| `LEEWAY_HARD_CAP_USD` | `200` | Above $200 refused outright |
| `LEEWAY_MAX_TX_PER_HOUR` | `12` | A runaway loop surfaces to you |
| `LEEWAY_NEW_RECIPIENT` | `approve` | No new payees without your approval, if the tool list is ever widened; the guarded swap names no recipient |
| `LEEWAY_RADAR_PAUSE_ON` | `spend_spike,denial_burst,limit_probing` | A spike, a burst of refusals or limit probing pauses every trade that would pass ([RADAR.md](RADAR.md)) |
| `LEEWAY_RADAR_PAUSE_MIN` | `120` | For two hours |

Companions:

- **Slippage caps**: the `dex-trader` policy template (`leeway-mcp policy init --template dex-trader`, then
  `LEEWAY_POLICY_FILE` in the MCP client config env). It refuses slippage above 1%, asks between 0.5% and 1%, refuses a
  swap that does not state its slippage and allows only listed tokens on Base. Leeway enforces slippage only through a
  policy file; without it, the guarded swap's default is 0.5% and the agent may ask for up to 3%.
- **Gateway preset**: `example-trading-mcp` (`leeway-mcp upstream presets show example-trading-mcp`), for a bot that also
  trades through another MCP server: the MCP spend firewall puts orders under the same limits
  ([SPEND_FIREWALL.md](SPEND_FIREWALL.md)).

Not covered: a stop on profit and loss. Leeway counts what is spent or sold, not what a position is worth.

### dex-trading-guard

New in 1.11.0. It limits the blast radius of a bad or hijacked agent: it does not protect against losses from market
moves ([TRADING.md](TRADING.md)).

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_TOOLS` | the `trading-bot` list | No `send_transaction` and no `x402_pay`: only the guarded swap moves money |
| `LEEWAY_PER_TX_LIMIT_USD` | `20` | Above $20 a trade no mandate or grant covers it: it asks you |
| `LEEWAY_DAILY_LIMIT_USD` | `50` | $50 a UTC day; the breaker's outflow share is a share of it |
| `LEEWAY_HARD_CAP_USD` | `100` | A trade above $100 is refused, even with your approval: a wrong-magnitude order stops here |
| `LEEWAY_MAX_TX_PER_HOUR` | `12` | A runaway loop surfaces to you |
| `LEEWAY_INTENT_MAX_HOURS`, `LEEWAY_INTENT_MAX_USD` | `12`, `50` | An intent mandate lasts half a day and covers $50 at most |
| `LEEWAY_NEW_RECIPIENT` | `deny` | A first transfer or payment to a new address is refused, whoever asks; holds if the tool list is widened |
| `LEEWAY_RADAR_PAUSE_ON`, `LEEWAY_RADAR_PAUSE_MIN` | `spend_spike,denial_burst,limit_probing`, `120` | A spike, a burst of refusals or limit probing pauses every trade that would pass, for two hours |
| `LEEWAY_BREAKER` | `on` | The circuit breaker stops every spend by itself when a signal crosses its threshold; only you resume ([BREAKER.md](BREAKER.md)) |
| `LEEWAY_BREAKER_OUTFLOW_PCT`, `LEEWAY_BREAKER_OUTFLOW_MIN` | `40`, `60` | More than $20 (40% of $50) traded without your one-by-one approval within an hour stops everything |
| `LEEWAY_BREAKER_DENIALS`, `LEEWAY_BREAKER_DENIALS_MIN` | `8`, `30` | 8 refused attempts in 30 minutes stop everything: the agent is looping or being steered |

Companion: the `trading-guard` policy template (the token allowlist by address, a notional cap per asset per trade and
per UTC day, a ceiling for all swaps, slippage caps).

Not covered: a stop on realized profit and loss (the breaker counts what is sold, not what a trade made or lost); a
check of the order size in token units against the agent's stated intent (sizes are bounded in USD); who instructed
the agent; signing on a mainnet. The breaker is owner-protected once a start has recorded it: turning it off or
loosening it is held until the owner key confirms it ([BREAKER.md](BREAKER.md#owner-protected-1110)), so set an owner key.

### trading

Unreleased. For a trading or DeFi bot that builds its own transactions and reaches the chain through Leeway Firewall
(`leeway-mcp proxy`) or `send_transaction`. It uses the trading limits ([TRADING_LIMITS.md](TRADING_LIMITS.md)), which
read each trade's simulation. Like the other trading templates, it limits the blast radius of a bad or hijacked bot. It
does not protect against losses from market moves.

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_HARD_CAP_USD` | `20`, `50`, `100` | Above $20 a trade asks you; $50 a UTC day; above $100 refused |
| `LEEWAY_MAX_TX_PER_HOUR` | `20` | A runaway loop surfaces to you |
| `LEEWAY_NEW_RECIPIENT` | `deny` | A first transfer or payment to a new address is refused |
| `LEEWAY_TRADE_ROUTERS` | `base:0x6131…37b5` (the KyberSwap router on Base) | The only contract a trade may call; replace it with your routers and pools. An aggregator can forward funds anywhere: the loss cap is what stops that |
| `LEEWAY_TRADE_TOKEN_CAPS` | ETH, WETH, USDC $50; cbBTC $25; on Base | A cap per token per trade; any other token is refused; replace it with your list |
| `LEEWAY_TRADE_MAX_LOSS_PCT` | `3` | A trade that gets back less than 97% of the value it sells is refused |
| `LEEWAY_TRADE_DAILY_LOSS_USD` | `10` | After $10 of losing trades in a UTC calendar day, Leeway refuses the next one and stops all spending; with an owner key, only you resume |
| `LEEWAY_BREAKER`, `LEEWAY_BREAKER_DENIALS`, `LEEWAY_BREAKER_DENIALS_MIN` | `on`, `8`, `30` | 8 refused attempts in 30 minutes stop everything; you are told about a stop on your owner channels |
| `LEEWAY_RADAR_PAUSE_ON` | `spend_spike,denial_burst,limit_probing` | A spike, a burst of refusals or limit probing pauses every trade that would pass |

Companion: the `trading-guard` policy template, for trades through `execute_swap`.

The four trading settings are anchored in the owner state: loosening them is held until the owner key confirms it.

Not covered: profit and loss or drawdown; the slippage tolerance in router calldata; leverage; signed permits and
off-chain orders, which wait for you rather than being refused; a rolling window (the daily loss cap is per UTC calendar
day). The approval rule and strict
contract calls stay on, so a trade above the micro-allowance asks you unless you loosen them in the client or proxy env.

### exchange-trading-guard

New in 1.11.0. For an agent that trades on an exchange through an exchange MCP server behind `leeway-mcp gateway`
([SPEND_FIREWALL.md](SPEND_FIREWALL.md)). It limits the blast radius of a bad or hijacked agent: it does not protect
against losses from market moves.

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_TOOLS` | the `trading-bot` list | The gateway forwards an order only for an agent whose tool list can move money; with execution off, Leeway's own `execute_swap` signs nothing |
| `LEEWAY_EXECUTION` | `off` | Leeway signs nothing on chain |
| `LEEWAY_MICRO_ALLOWANCE_USD` | `0` | No spend passes without a human |
| `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_HARD_CAP_USD` | `20`, `50`, `100` | For an order tool you remap to be valued in USD; held orders count at no value |
| `LEEWAY_NEW_RECIPIENT` | `deny` | Holds if a mapping is widened to transfers later |
| `LEEWAY_RADAR_PAUSE_ON` | `denial_burst,limit_probing` | A burst of refused calls pauses everything that would pass |
| `LEEWAY_BREAKER`, `LEEWAY_BREAKER_DENIALS`, `LEEWAY_BREAKER_DENIALS_MIN` | `on`, `5`, `30` | 5 refused calls in 30 minutes stop everything, held exchange orders included: the refused tools are not even offered, so an agent calling them is being steered |

Companions: the `ccxt-mcp` and `okx-trade-mcp` gateway presets ([WALLET_PRESETS.md](WALLET_PRESETS.md)): every order
waits for you, withdrawals, transfers and leverage are refused, any tool they do not name is refused.

Not covered: profit and loss and market moves; the USD size of an exchange order (base or quote units Leeway cannot
value: read the size and the symbol in every approval request); an agent that holds the exchange API keys; the
exchange's own limits (set them there too); who instructed the agent.

### devops-agent

| Setting | Value | Why |
|---|---|---|
| `LEEWAY_PROFILE` | `payments` | Pays providers; no token transfers or swaps |
| `LEEWAY_COUNTERPARTY_LIMITS` | asked (`--providers host=USD,...`, optional) | Each provider gets a daily budget; a payment above what is left of it asks |
| `LEEWAY_MICRO_ALLOWANCE_USD` | `0.25` | A charge up to 25 cents passes |
| `LEEWAY_MICRO_DAILY_USD` | `2` | At most $2 a UTC day of those |
| `LEEWAY_PER_TX_LIMIT_USD` | `10` | Above $10 a charge is over the per-transaction limit; every charge above the 25-cent micro-allowance asks you anyway (a budget session or grant can cover it) |
| `LEEWAY_DAILY_LIMIT_USD` | `25` | $25 a UTC day |
| `LEEWAY_HARD_CAP_USD` | `50` | Above $50 refused outright |
| `LEEWAY_MAX_TX_PER_HOUR`, `LEEWAY_MAX_MICRO_PER_HOUR` | `10`, `6` | A retry loop surfaces to you |
| `LEEWAY_NEW_RECIPIENT` | `approve` | A first payment to a provider you never dealt with is parked |
| `LEEWAY_RADAR_PAUSE_ON` | `spend_spike,denial_burst` | A job hammering a paid endpoint pauses everything that would pass |
| `LEEWAY_GRANT_MAX_HOURS`, `LEEWAY_SESSION_MAX_HOURS` | `8` | A working day at most |

Companion (optional): the `x402-api-consumer` policy template.

### What no template does

- **Turn off the approval rule.** `LEEWAY_REQUIRE_APPROVAL` stays on: every spend above the micro-allowance asks you
  unless a grant, budget session or intent mandate covers it. A config file can only turn it on. If you want spends up
  to the per-transaction limit to pass without asking, set `LEEWAY_REQUIRE_APPROVAL=false` in the MCP client config env
  yourself; once Leeway has started, that change is held until you confirm it with your owner key.
- **Add a chain.** A config file can only narrow `LEEWAY_EXECUTION_CHAINS` (`base-sepolia` by default). To sign on Base
  or another mainnet, add the chain to the MCP client config env yourself. Once Leeway has started, that change is held
  until you confirm it with your owner key.
- **Raise a limit above Leeway's default.** Every template value is at or below the default, so it applies from an
  untrusted config file (see below). A bot that needs more than $50 a day needs the owner to set that in the client
  config env, and the owner state holds the change until it is confirmed.
- **Set an env-only setting** (the policy file path, approval channels, the owner key, signers, RPCs). Those stay the
  owner's, in the MCP client config env.

### Circuit breaker settings (1.11.0)

A template may hold the circuit breaker's settings ([BREAKER.md](BREAKER.md)), with the same rule as a config file:
`LEEWAY_BREAKER` only `on`; the counts and the outflow share or amount only lower than the default
(`LEEWAY_BREAKER_OUTFLOW_PCT`, `LEEWAY_BREAKER_OUTFLOW_USD`, `LEEWAY_BREAKER_DENIALS`, `LEEWAY_BREAKER_NEW_PAYEES`,
`LEEWAY_BREAKER_FAILED_PAYMENTS`); the windows only longer (`LEEWAY_BREAKER_OUTFLOW_MIN`, `LEEWAY_BREAKER_DENIALS_MIN`,
`LEEWAY_BREAKER_NEW_PAYEES_MIN`, `LEEWAY_BREAKER_FAILED_PAYMENTS_MIN`); and inside the breaker's own ranges. A template
that would not apply unchanged, or that the breaker would refuse at start, does not validate. `LEEWAY_BREAKER_SIGNALS`
is not a template setting: unset, every signal counts. `--loosen` never applies to the breaker: a looser breaker in
`config.env` (written by hand, or left by a stricter template you replace) is held by the owner state until the owner
key confirms it ([BREAKER.md](BREAKER.md#owner-protected-1110)).

## How `apply` decides

For each setting, `apply` compares three things: the environment Leeway starts with (the MCP client config env), the
current `config.env` and Leeway's defaults. Then:

| Row says | Meaning |
|---|---|
| `tighter` | The template is stricter than what is in effect now: written |
| `same` | No change in effect (written, so the file says it; "no effect now" when the client env is already stricter) |
| `kept` | Your install is already stricter: the current value stays. A template never loosens anything by default |
| `loosen` | Only with `--loosen`: written looser, and held at the next start until you confirm it (below) |
| `refused` | `--loosen` was asked for a setting Leeway does not hold for confirmation, with no owner state to hold it, or with the owner key on probation |
| `overridden` | Written, but NOT in force: the environment sets a wider tool list or allowlist (for a trusted file, any wider setting), and a config file cannot narrow it. Change it in the MCP client config env |

The terminal you run `apply` in usually does not have the MCP client config env, so `apply` also reads the Leeway
entries of the MCP client configs `setup` knows about (read only) and prints a `WARNING` for each setting an entry's env
keeps wider than the template, for example `LEEWAY_PROFILE=full` next to the trading bot's tool list. A config file can
lower a limit set there, but it cannot narrow a tool list or an allowlist set there.

Lists are merged the strict way: the radar pause rules and the denylist are added to the file's, per-counterparty
budgets keep the lower value per name. An allowlist or a tool list replaces the current one only when it is a subset.
Before anything is written, `apply` checks the whole file before and after: if any setting (a derived cap included)
would come out looser without `--loosen`, it writes nothing.

`apply` shows the rows and the diff of `config.env`, then asks `Write this to …? [y/n]`. Without a terminal it needs
`--yes`, which it accepts only for a plan that loosens nothing. The current file is kept as
`config.env.leeway-backup-<time>` (the new file is written from its settings, so comments in the old one are only in
the backup). `--dry-run` prints the plan and writes nothing (it does not ask the template's
questions; pass the answer flags to see them in the plan). `--json` prints the plan as JSON.

An unknown template name, an unknown option, a missing required answer or a config file with errors stops `apply`
before it writes anything. Only the templates shipped with Leeway can be applied: there is no path argument.

## Loosening: the same owner change as a manual edit

A template never loosens anything unless you pass `--loosen`. Then:

1. Only settings that Leeway's owner state anchors can be loosened: the limits and caps, `LEEWAY_REQUIRE_APPROVAL`, the
   lists, `LEEWAY_NEW_RECIPIENT`, `LEEWAY_ALLOWLIST_PARTIES` (1.11) and execution ([AGENT_PROOF.md](AGENT_PROOF.md)). The tool profile is never loosened
   by a template: the owner state does not anchor it, so nothing would hold the change for you.
2. The owner state must be anchored (Leeway has started on this state folder) with an owner key or a Telegram owner chat
   that can confirm a change. Before the first start, nothing would hold it, so `--loosen` is refused. While the owner
   key is on probation (1.9.0: unconfirmed, [AGENT_PROOF.md](AGENT_PROOF.md)), `owner-key confirm` cannot confirm a
   loosening, so `--loosen` is refused too, unless a Telegram owner chat anchored before that key can confirm it (then
   the plan says to confirm there).
3. You type `loosen`, at a terminal. `--yes` never loosens.
4. The looser value is written to `config.env`. At the next start, Leeway keeps the anchored stricter value in force,
   says `WARNING: owner change … HELD` and records it, exactly as for a limit you raise by hand. It applies only after
   you confirm it: `leeway-mcp owner-key changes`, then `leeway-mcp owner-key confirm <id>` with your owner passphrase
   (or the button in the Telegram owner chat).

So the template command is not a way around the owner: the hold is Leeway's own, at server start, whatever wrote the
file.

## What a template file holds

```json
{
  "schema": "leeway-agent-template/v1",
  "name": "research-agent",
  "title": "one line",
  "for": "who the template is for",
  "settings": { "LEEWAY_HARD_CAP_USD": { "value": "2", "why": "why the template sets it" } },
  "prompts": [{ "key": "LEEWAY_ALLOWLIST", "flag": "merchants", "kind": "counterparties", "question": "…", "why": "…", "required": true }],
  "companions": [{ "kind": "policy-template", "name": "x402-api-consumer", "why": "…" }],
  "not_covered": ["what it does not do"]
}
```

Each template is checked when it loads, and by `test/agent-templates.js`:

- every setting is one a template may hold (limits, caps, the profile or tool list, protections that can only be turned
  on, `LEEWAY_ALLOWLIST_PARTIES=on` in a strict template, execution off, the allowlist, denylist, counterparty budgets, `LEEWAY_NEW_RECIPIENT`, radar pause rules), each with
  a reason;
- merged into a default environment with the config file's own rule, every value is applied unchanged: a value Leeway
  would ignore from a config file (a limit above its default, a chain added, execution turned on, an env-only setting)
  makes the template invalid;
- the per-transaction limit is not above the daily limit or the hard cap, and the micro-allowance not above the
  per-transaction limit;
- prompts set the allowlist (`counterparties`) or the counterparty budgets (`budgets`); companions name a shipped policy
  template or gateway preset.

The test also starts the MCP server on each applied template and checks that the engine enforces it: the tools it lists,
and `policy_explain` decisions at and above each cap.

