# Wallet presets: one set of rules for all of an agent's wallets

Status: **preview, available from 1.9.0.** It builds on the MCP spend firewall (`leeway-mcp gateway`, [SPEND_FIREWALL.md](SPEND_FIREWALL.md)), itself a preview (built as 1.6.0, on npm from 1.9.0). The gateway and these presets had a red-team pass with four re-tests on 2026-12-21 and 22, offline against mock servers; what remains is under [Known limits in the 1.8.0 notes](releases/v1.8.0.md#known-limits). The Robinhood and Oak presets, the `execute` class and the mapping fields added in 1.9.0 had seven red-team rounds of their own on 2026-12-22 and 23 (offline, mock servers; the last verdict: ship with notes, every finding of it fixed). None of the presets below has been tried against the live server it is written for.

An agent often has more than one way to pay: a crypto wallet over MCP, a payments account, a commerce account. Each has its own limits and its own approval screen, and nothing adds them up. Leeway's gateway sits between the agent and those MCP servers. A preset is a ready mapping of one server's tools, so you put the gateway in front of it with one command. You then get:

- **one set of limits:** per payment, per day, per counterparty, your policy file and the spend radar, counted across every wallet together;
- **one approval flow:** anything over a limit, and every tool that must wait for a human, comes to you through your usual channel (terminal, Telegram, Slack, Discord, email, the decision page);
- **one ledger:** every forwarded call that can move money is in the same hash-chained ledger, tagged with its upstream, and `leeway-mcp upstream report` sums each day across all of them.

Product and company names below identify the servers these mappings are written for. Leeway has no business relationship with these companies, and nothing here is provided or reviewed by them.

## Quick start

```bash
npx -y leeway-mcp upstream presets                       # every preset, with its verification status
npx -y leeway-mcp upstream presets show paypal-mcp       # sources, dates, and how each tool is treated
npx -y leeway-mcp upstream presets apply paypal-mcp      # adds upstream "paypal", signed with your owner key, schemas pinned
npx -y leeway-mcp upstream report                        # today's spend across every wallet
npx -y leeway-mcp scan --suggest                         # finds a wallet the agent can still reach without the gateway
```

Then, in your MCP client, replace the wallet and payment servers with one entry: `npx -y leeway-mcp gateway`. The agent sees their tools as `<upstream>__<tool>` (for example `paypal__create_refund`).

`apply` takes the same options as `upstream add` (`--agents`, `--require-idempotency-key`, `--timeout-ms`, `--no-pin`, `--replace`), plus the ones below. `--replace` keeps the replaced entry's `agents`, `require_idempotency_key` and `timeout_ms` (and says so), but only when that entry is one the gateway would use. When it is not (edited without your owner key, an older copy put back, or ADOPTED, NOT CONFIRMED: used on the unsigned adoption record alone), nothing is kept from the file: `apply` shows the file's values next to your last signed record of the entry and the values it would write, and writes only when you add `--confirm-unverified`. For an entry that is ADOPTED, NOT CONFIRMED it says so: confirm the entry with `leeway-mcp upstream adopt <name>` and apply again, and its settings are kept. A change you did not make means something running as your OS user wrote the file (docs/AGENT_PROOF.md).

| Option | What it does |
|---|---|
| `--name <upstream>` | the upstream's name (default: the preset name without `-mcp`, e.g. `paypal`, `coinbase-wallet`) |
| `--via stdio\|http` | which documented connection to use, when the preset has both |
| `--command <cmd> [--arg <a>]...` | your own command instead of the documented one (a pinned package version, a local build) |
| `--url <url> [--bearer-env NAME]` | your own URL instead of the documented one (a sandbox) |
| `--env-from A,B` | variables passed from Leeway's environment to a stdio server (with `--command`, only these) |

Secrets are never written to `upstreams.json`: a stdio server gets the variables the preset (or `--env-from`) names from Leeway's own environment, an HTTP server a bearer token from the variable `bearer_env` names. `LEEWAY_*` variables are never passed.

**Pin the package version.** `npx -y @paypal/mcp` runs whatever version is current. `apply` warns when a stdio preset runs an unpinned package; pass your own, for example `--command npx --arg -y --arg @paypal/mcp@<version> --arg --tools=all --env-from PAYPAL_ACCESS_TOKEN,PAYPAL_ENVIRONMENT`. Schema pins catch a changed tool listing, not changed behaviour behind the same listing.

## How each tool is treated

| Class | What the gateway does |
|---|---|
| `read` | forwards the call as it is; nothing is recorded |
| `spend` | reads the amount, asset, payee and chain from the arguments, decides with your limits, policy file, radar, grants and approvals, then forwards and records it; a payee that is a name rather than an address waits for you (below) |
| `hold` (new in 1.8) | every call waits for you, whatever its arguments; once approved it is forwarded once and recorded at $0 |
| `deny` | never forwarded, not even offered to the agent |
| not in the mapping | every call waits for you, as for `hold` |

The presets follow these rules:

1. **`read`** only for tools that fetch something and change nothing. A write that moves no money (a draft invoice, a catalog entry) is `hold`: you can switch it to `read` in your own mapping if you want it to pass.
2. **`spend`** only where the vendor's source code or tool reference names the amount and asset fields, and only for USD stablecoins or USD (valued 1:1). Any other asset is unpriced, and the call waits for you.
3. **`hold`** for every tool that moves or commits money without saying how much in its arguments, reaches a third party (a customer, a payee), or runs an arbitrary method chosen in its arguments.
4. **`deny`** for signatures, arbitrary contract calls, and tools that change the account's own risk settings or the wallet's own spending limits.
5. **Unverified mapping:** a tool whose inputs are not documented is `hold` (or `deny`), never `spend`. A tool the vendor documents only by name and description, and which only fetches by that description, may be `read`: its input schema is pinned when you apply the preset. Each preset lists these under `unverified`, `presets show` marks them, and `apply` names the held, the refused and the read ones apart.
6. **Documented inputs:** each `spend` tool lists the input fields its sources document (`inputs` in the preset file). A field nested in an object is listed as `parent.child` (or `parent.*` for any key under it at any depth, as the Circle preset lists the HTTP `body` of `circle_x402_pay`), and the check goes to any depth: a documented field whose live schema is an object with keys of its own (`idempotencyKey: {feeRecipient, feeAmount}`) counts as declaring those keys. When the live server's schema for that tool declares any other field (a fee and its recipient, a second amount, a destination address), `apply` prints a WARNING naming them and does not pin that tool, so every call of it waits for you. Read those fields, then accept the schema with `npx leeway-mcp upstream test <name> --accept-schema`; `upstream test` keeps naming them, since Leeway forwards them unvalued and unscreened. With `apply --no-pin` nothing is pinned, so every call is checked against the documented inputs instead, nested arguments included: a call with any other argument, or with an object where a documented field takes a plain value, waits for you. A `swap` call with an address in its arguments (`toAddress`, `payTo`, or any other field but the asset fields) waits for you too, and the address is screened: a swap mapping reads no payee. That scan reads EVM hex (also without `0x`, in CAIP-10 or EIP-681, or left-padded to 32 bytes) and Solana base58, not other encodings ([SPEND_FIREWALL.md](SPEND_FIREWALL.md)); map a tool that takes a recipient with `payee`, or as `hold`.

**A payee that is a name waits for you.** On every `spend` tool of every upstream, not only in the presets: when the payee is not an EVM address (`0x` and 40 hex digits, in any case) or a Solana address (base58, 32 bytes), the call waits for you with the reason "the payee is a name; Leeway cannot screen it". The denylist, the sanctions list and the malicious-address list check addresses: an ENS name, a basename or a cb.id name can resolve to a listed address, and Leeway does not resolve names. Grants and the micro-allowance do not cover such a call. An EVM address is compared in lower case, so a listed address written in another case is still refused. A mapping can narrow the accepted form with `payee_format` (`address`, the default, `evm` or `solana`). A `decimals` argument next to a decimal amount also waits for you: the upstream may scale the amount by it, and the mapping does not.

`apply` pins the input schema of every `read`, `spend` and `execute` tool as the server lists it at that moment, inside the entry your owner key signs. If the server later changes one of those schemas, every call of that tool waits for you until you re-pin (`leeway-mcp upstream test <name> --accept-schema`). `hold` and `deny` tools need no pin. After `apply`, run `leeway-mcp upstream test <name>`: it lists the tools the server offers that the preset does not name (they wait for you) and the mapped tools it no longer offers.

## The presets

| Preset | Server | Kind | Status | Checked | spend | read | hold | deny |
|---|---|---|---|---|---|---|---|---|
| `coinbase-wallet-mcp` | Coinbase Wallet MCP (remote, OAuth) | self-custody wallet | from the vendor's tool reference | 2026-12-15 | 3 | 25 | 20 | 5 |
| `circle-agent-stack-mcp` | circle-agent-stack-mcp 0.1.3 (community package around the Circle CLI) | stablecoin payments (CLI) | read from published source | 2026-12-15 | 2 | 2 | 1 | 1 |
| `paypal-mcp` | PayPal MCP server (`@paypal/mcp`, PayPal agent toolkit) | commerce | read from published source | 2026-12-15 | 1 | 17 | 29 | 0 |
| `stripe-mcp` | Stripe MCP server (remote, `mcp.stripe.com`) | payments | from the vendor's tool reference | 2026-12-15 | 0 | 8 | 8 | 0 |
| `robinhood-trading-mcp` | Robinhood Trading MCP (remote, OAuth; brokerage agentic account) | brokerage | from the vendor's tool reference (names only) | 2026-12-22 | 0 | 66 | 33 | 4 |
| `oak-agent-kit-mcp` | Oak Agent Kit (`@oakagentkit/addon` 0.6.2; local wallet on Robinhood Chain) | self-custody wallet and DeFi | from the vendor's tool reference | 2026-12-22 | 1 | 11 | 12 | 7 |
| `ccxt-mcp` | CCXT MCP server (`ccxt-mcp` 0.1.3, many exchanges; new in 1.11.0) | crypto exchange connector | read from published source | 2026-12-25 | 0 | 19 | 6 | 7 |
| `okx-trade-mcp` | OKX Agent Trade Kit MCP server (`@okx_ai/okx-trade-mcp` 1.5.3; demo mode, market, spot and account modules; new in 1.11.0) | crypto exchange | read from published source | 2026-12-25 | 0 | 37 | 9 | 3 |
| `example-wallet-mcp`, `example-trading-mcp` | generic examples (1.6.0) | | example to adapt | | | | | |

`oak-agent-kit-mcp` also maps one tool as `execute`: `oak_execute` (below).

"Read from published source" means the tool names and their input fields were read from the server's code at the version named; "from the vendor's tool reference" means from the vendor's public documentation. Neither has been tried against the live server: that is an owner step (see "Open questions" at the end).

### `coinbase-wallet-mcp`: Coinbase Wallet MCP

Sources, checked 2026-12-15:
- https://docs.cdp.coinbase.com/agentic-wallet/mcp/welcome: the tool list, the inputs of `send` (`recipient`, `amount` as a decimal string, `asset` as a symbol or a contract address with `decimals`, `chain`), `swap` (`fromAsset`, `toAsset`, `amount`, `chain`), `predictions_deposit` (`amountUsd`), the chain names, the approval modes and Coinbase's own agent-wallet spend limit.
- https://github.com/coinbase/agents: the skill and plugin repository the docs point to.

Mapping:
- **spend:** `send` (an asset given as a contract address is valued when it is a known USD stablecoin on the call's chain, such as USDC on Base, and any other is held; a `recipient` given as an ENS name, a basename or a cb.id name, which the docs accept, waits for you; so does a send with `decimals` next to a symbol asset), `swap` (valued at the amount sold), `predictions_deposit` (no payee is read, so every deposit waits for you).
- **read:** the wallet, portfolio, history, token search, x402 service search, perps and prediction-market lists and positions, the leaderboard, the app directory, `fund` (instructions only), `help`; and, as unverified mappings (not in the tool reference with their inputs, read by their description): `get_token`, `get_price_history`, `get_open_orders`, `perps_get_open_orders`, `perps_get_trader_activity`, `perps_get_leaderboard`.
- **hold:** `probe_x402_response` (it sends one unpaid request to any URL the agent names, and a POST can have side effects), perps and prediction orders, `chain_rpc_request` (documented as read-only, but the agent picks the method), `app_request` and `web_request`, `submit_feedback`, and the unverified mappings: `top_up_from_main_wallet`, `initiate_x402_request` (the unit of `maxPayment` is not documented), `complete_x402_request`, `reconcile_x402_refund`, `perps_deposit`, `perps_withdraw`, `perps_update_isolated_margin`, `predictions_withdraw`, `predictions_redeem`, `set_wallet_label`, `claim_free_basename`.
- **deny:** `sign`, `send_calls`, `submit_signature`, `perps_update_leverage`, `perps_enable_unified_account`, `update_spend_limit` (it changes the wallet's own spending limit; documented as returning a link for you, which an agent with a browser or HTTP tool could follow: change the limit in Coinbase yourself).

Connection: the server signs in with OAuth only, and Leeway's gateway has no OAuth client, so the preset starts `npx -y mcp-remote https://wallet-mcp.coinbase.com`, which handles the sign-in and keeps the tokens under the user's home folder. **An agent that runs as the same OS user can read those tokens and reach the wallet without the gateway.** Run the gateway as another OS user ([ISOLATION.md](ISOLATION.md)). Coinbase's own limit and approval link still apply on their side; Leeway's come first. In Local Agent Wallet mode the key is in this machine's keychain, with the same caveat.

### `circle-agent-stack-mcp`: USDC payments through the Circle CLI

Sources, checked 2026-12-15:
- https://www.npmjs.com/package/circle-agent-stack-mcp: version 0.1.3, published 2026-06-04, one maintainer.
- https://github.com/kinance/circle-agent-stack-mcp: the tool source, read from the 0.1.3 package (`dist/tools/*.js`).
- https://developers.circle.com/agent-stack/circle-cli/command-reference: Circle's own CLI (`@circle-fin/cli`).

**This is a community package, not published by Circle.** Circle's own CLI offers no MCP server (its command reference, 2026-12-15). The package runs `circle` commands, and the ones it runs (`transfer create --wallet ...`) differ from Circle's current reference (`circle wallet transfer <toAddress> --amount --chain`): check it against your CLI version before use.

Mapping:
- **spend:** `circle_transfer_usdc` (`amount_usdc` in whole USDC to `to_address`), `circle_x402_pay` (valued at `max_price_usdc`, the cap the agent sets; the endpoint URL is not recorded, since a URL can carry an API key). No payee is read, so every `circle_x402_pay` call waits for you: Leeway cannot screen who the URL pays.
- **read:** `circle_wallet_list`, `circle_balance`.
- **hold:** `circle_wallet_create`.
- **deny:** `circle_policy_set`: the agent would set its own wallet's caps and allowlist.

Connection: `npx -y circle-agent-stack-mcp@0.1.3` with `CIRCLE_API_KEY` from Leeway's environment. An agent that can read that key can use the Circle CLI directly.

Caveats of this package:
- **The wrapper enforces nothing itself.** It passes the agent's arguments to the `circle` command. Any limit on these calls is Leeway's (and Circle's own, on Circle's side), not the wrapper's.
- **The asset and the chain come from the CLI defaults.** `circle_transfer_usdc` and `circle_x402_pay` take no asset or chain argument: the CLI's own defaults and configuration decide them. The preset assumes USDC, and the chain is unknown to Leeway: a policy rule that tests the chain fails closed, and an agent limited to some chains (multi-agent mode) cannot use these tools.

### `paypal-mcp`: PayPal MCP server

Sources, checked 2026-12-15:
- https://github.com/paypal/agent-toolkit/blob/main/typescript/src/shared/tools.ts: the tool names.
- https://github.com/paypal/agent-toolkit/blob/main/typescript/src/shared/parameters.ts: the input fields. `create_refund` takes `capture_id` and an optional `amount` `{ value, currency_code }`; `pay_order` takes the order `id` only.
- https://developer.paypal.com/tools/mcp-server/ (page last updated 2026-06-30): `npx -y @paypal/mcp --tools=all`, `PAYPAL_ACCESS_TOKEN`, `PAYPAL_ENVIRONMENT`, the remote servers.

The toolkit acts for a merchant account, so most money comes in. What leaves the account through it is a refund or a conceded dispute.

Mapping:
- **spend:** `create_refund`, valued from `amount.value` in `amount.currency_code` (USD counts 1:1, any other currency waits for you), with the capture as the counterparty. The capture id is not an address, so **every refund waits for you**; once approved it is forwarded once and counted against your limits at its value. A refund without an amount refunds the whole capture: the amount is not in the arguments, so it cannot be valued.
- **read:** lists and gets for invoices, recurring series, products, plans, subscriptions, shipments, orders, disputes, transactions, refunds, merchant insights, and the invoice QR code.
- **hold:** everything else: `pay_order` and `accept_dispute_claim` (money moves, the amount is not in the arguments), the bookkeeping tools `record_payment_for_invoice` and `record_refund_for_invoice`, every create, send, update, cancel and delete.
- **deny:** none.

Connection: stdio, `npx -y @paypal/mcp --tools=all`, with `PAYPAL_ACCESS_TOKEN` and `PAYPAL_ENVIRONMENT` from Leeway's environment. The toolkit defaults to `SANDBOX`; keep it there until you have tried the mapping.

### `stripe-mcp`: Stripe MCP server

Sources, checked 2026-12-15:
- https://docs.stripe.com/mcp: the tool list, agent API keys as bearer tokens, which actions Stripe itself asks a human to confirm.
- https://docs.stripe.com/treasury/agents: `send_money`, `transfer_money`, `convert_currency`, `setup_recipient` (public preview).

Mapping:
- **spend:** none. Stripe publishes no input schema for `send_money`, `transfer_money` or `convert_currency`, so they are **unverified mappings** and wait for you on every call (recorded at $0 once approved). After `apply`, `leeway-mcp upstream test stripe --json` shows what the server lists; once you have read the live schema you can map them as `spend` in your own mapping file (`upstream add stripe --url https://mcp.stripe.com --bearer-env STRIPE_AGENT_API_KEY --mapping my-stripe.json --replace`).
- **read:** `stripe_api_search`, `stripe_api_details`, the account info, analytics, the directory, the balance summary, the docs search and the implementation planner.
- **hold:** `stripe_api_read` (an unverified mapping: documented as any GET method, but with no published input schema Leeway cannot tell what its arguments can make it do; held rather than read because a wrong `read` would forward unchecked, while a wrong `hold` only asks you; map it `read` in your own mapping file once you have read the live schema), `stripe_api_write` (any write method, refunds included: the method is an argument), the Treasury money tools above, `setup_recipient` (whoever controls the payee list controls where money can go), `atlas_company_formation`, `send_stripe_feedback`.
- **deny:** none.

Connection: `https://mcp.stripe.com` with an agent API key from `STRIPE_AGENT_API_KEY`. From 2027-01-11 Stripe accepts only agent API keys or OAuth on this server (Stripe's docs). Give the key only the permissions the agent needs.

**Two confirmations.** Stripe asks a human to confirm some actions itself (refunds, `send_money`, `transfer_money`, `convert_currency`). Leeway's approval comes first and does not replace Stripe's: a held call you approve in Leeway is forwarded once, and Stripe may then ask for its own confirmation in the client. Approving in Leeway does not confirm it on Stripe's side, and a call Stripe's confirmation stops after Leeway forwarded it is still in Leeway's ledger (at $0 for a `hold` tool). Check Stripe's records for what actually ran.

### `robinhood-trading-mcp`: Robinhood Trading MCP (prototype, new in 1.9.0)

Sources, checked 2026-12-22:
- https://robinhood.com/us/en/support/articles/trading-with-your-agent/: the tool table (names, descriptions, which agent type gets each tool), the order types (market by shares or by dollars, limit, stop limit, stop market), and trade approvals: on by default for Robinhood's built-in agents, **off by default for MCP accounts (external agents)**.
- https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/ and https://robinhood.com/us/en/support/articles/agentic-trading-overview/: the endpoint `https://agent.robinhood.com/mcp/trading`, the dedicated agentic account the agent trades in (funded only by the owner), read access to every Robinhood account of the owner.
- https://robinhood.com/us/en/agentic-trading: "Robinhood does not control, supervise, monitor, recommend, or audit these AI agents."
- https://robinhood.com/us/en/careers/blog/the-day-we-let-agents-trade/: OAuth, a `ref_id` idempotency key on order writes, server-side kill switches and rate limits.

Robinhood offers no per-order or daily dollar limit of its own: the agentic account's balance is the only cap, and an external agent places orders without a per-order confirmation unless the owner turns trade approvals on. Robinhood publishes **tool names and descriptions only, no input schemas**, so every tool of this preset is an unverified mapping.

Mapping:
- **spend:** none in the preset (no published schema).
- **read:** account, portfolio, positions, quotes, market data, filings, watchlists, scans, alerts and order lists, and the order previews `review_equity_order`, `review_option_order`, `preview_crypto_order`, `review_advanced_order` (read by their description; pinned when applied).
- **hold:** every order (`place_equity_order`, `place_option_order`, `exercise_option`, `place_crypto_order`, `place_advanced_order`), every cancel and `decline_trade_approval`, and the writes that move no money (watchlists, scans, alerts, Legend charts).
- **deny:** the bank and credit card reads (`get_bank_accounts`, `get_banking_transactions`, `get_credit_card_account`, `get_credit_transactions`): the agentic account reads every Robinhood account of the owner, and a trading agent does not need that data. Map them `read` in your own mapping if you want them.
- **any other tool: refused** (`"unmapped": "deny"`, below). Robinhood went from about 10 to about 90 tools in a year; a tool it adds later is refused until you map it.

**Letting small orders through.** With the preset every order waits for you. To have dollar-based orders decided against your limits instead (under the per-trade limit: forwarded; over it, or over the daily limit: waits for you), use [examples/spend-firewall/robinhood-assumed-mapping.json](../examples/spend-firewall/robinhood-assumed-mapping.json). **It is written against an ASSUMED schema**: `dollar_amount` (USD) for a dollar-based order and `quantity` for a share or coin order. Read the live schema first (`leeway-mcp upstream test robinhood --json`) and rename the fields to match. An order that carries `quantity` waits for you (`hold_if_present`), with or without a dollar amount; sells are counted like buys.

If the live schema does not declare a field the mapping reads (say Robinhood's share field is `shares`, not `quantity`), `upstream add` prints an `ERROR` naming the field and the fields the schema does declare, exits with status 1, and does not pin that tool: every order waits for you until you rename the field in the mapping and add it again with `--replace`. The same `ERROR` names a size or amount field the live schema declares and the mapping does not read, at any depth (say `fractional_shares`, `share_count` or `crypto_amount` beside `quantity`): add it to `hold_if_present`. Since the order tools have `hold_if_present`, it also names any other field the mapping neither reads nor lists in `unread_ok`; the example lists the assumed fields that cannot change the dollar amount (`account_number`, `side`, `type`, `limit_price`, `stop_price`, `time_in_force`, `ref_id`). Read the field before you add it there. Leeway refuses an `unread_ok` entry that reads as a size or amount or that is a parent of a field the mapping reads, and a size field nested under a listed field (a `type` the live schema declares as an object with a `quantity`) is still an `ERROR`. The gateway checks both on every call, also for an entry added with `--no-pin`. The note about unread fields also names quantity-type fields (`shares`, `qty`, `notional`, `contracts`, `units`, `size`). The assumed schema also has an `account_number`, which the mapping does not read: if Robinhood lets an order name another of your accounts than the agentic one, an agent could trade there (still within Leeway's limits).

Connection: OAuth only, so the preset starts `npx -y mcp-remote https://agent.robinhood.com/mcp/trading` (the same caveat as Coinbase: the token cache is under the user's home folder; run the gateway as another OS user). Robinhood's own trade approvals and kill switch still apply on their side; Leeway's limits come first.

### `oak-agent-kit-mcp`: Oak Agent Kit (prototype, new in 1.9.0)

Sources, checked 2026-12-22:
- https://raw.githubusercontent.com/OakAgentKit/oak/main/docs/mcp-tools-reference.md: the tool list. Action tools (`swap`, `send`, `bridge`, `lend`, `pay_many`, ...) **prepare** an action and answer with an action ID; `oak_execute` signs it on the user's computer. `swap` takes `from`, `to`, `amountIn` (base units), `slippageBps` or a saved `quoteId`. `oak_auto_run` prepares and executes in one call.
- https://oakagentkit.org/docs.html: amounts as decimal base-unit strings, the optional USD daily limit, and: "An AI client that remembers "always allow" for `run_tool` lets it request every Oak tool".
- https://raw.githubusercontent.com/OakAgentKit/oak/main/llms.txt and https://raw.githubusercontent.com/OakAgentKit/oak/main/docs/security.md: field names, what the daily limit counts.
- https://github.com/OakAgentKit/oak: `@oakagentkit/addon`, Robinhood Chain (4663); the implementation source is not published.

Oak's own guards are a summary and a "yes" in the chat before `oak_execute`, and an optional daily limit that is off unless set. The "yes" is asked for by the agent itself, so a client that always allows `oak_execute` or `run_tool` leaves the daily limit as the only guard.

Mapping:
- **spend:** `swap`, valued at the amount sold: `amountIn` in 6-decimal base units of `from` (`asset_path`), the bought asset in `to` (`asset_out_path`), chain `robinhood`. USDG and USDC are valued 1:1 (USDG is new in the USD stablecoin list, also by its Robinhood Chain address `0x5fc5…d168`). A swap from any other asset (ETH, a stock token, an 18-decimal stablecoin) is not read as 6-decimal units: it waits for you with its value unknown. A swap with a `quoteId` (`null` included) waits for you (`hold_if_present`): the saved quote may name another amount. `amountIn: "all"` is refused. Two strict defaults (below): a swap into a token **by address** waits for you, and so does a `slippageBps` above 100 (1%).
- **read:** `balances`, `price`, `quote`, `positions`, `history`, `account`, `find_token`, `find_tool`, `oak_receipts`, `oak_playbook`, `earn_options`.
- **execute:** `oak_execute`, an unverified mapping: it signs only an action whose prepare call the gateway decided (below).
- **hold:** `send`, `bridge`, `pay_many` (recipient and item fields not documented), `lend`, `withdraw`, `borrow`, `repay`, `park_cash`, `collect_earnings`, `move_pool`, `oak_cleanup_allowances`, and `run_read_tool` (it runs any of hundreds of reads by name; Oak documents that it refuses actions; map it `read` yourself if you accept that).
- **deny:** `run_tool` and `oak_prepare` (the action is a name inside the arguments), `oak_plan_run` and `oak_dry_run` (several actions under one yes), `oak_auto_run` (prepares and executes with no `oak_execute` step), `oak_auto_mode` and `oak_spending_limit` (owner settings).
- **any other tool: refused** (`"unmapped": "deny"`).

**How `oak_execute` is decided.** The decision happens where the amount is: at the prepare step. Every tool that can produce an action ID is either decided (`swap`), held for you (`send`, `bridge`, ...), or refused (`run_tool`, `oak_prepare`, the plan and auto runs, any tool the preset does not name). The gateway does not take that on trust: when it forwards a prepare call it decided (under your limits, or after your approval), it reads the action ID from the answer (`actionId`) and keeps it, bound to that decision. `oak_execute` is forwarded on its own only when:
- its one argument is `actionId` (any other argument: it waits for you);
- the ID is one the gateway kept, for this upstream and this agent;
- it has not been signed through the gateway yet (each ID once);
- it was prepared less than 15 minutes ago (`ttl_sec: 900`);
- your brakes still let that decision through: the policy is decided again for the action, moving no new value (it was counted when it was prepared). A spend radar pause, the agent disabled (`agents disable`), a denylist or policy-file rule added since, a ledger that stops spending, or today's spend above the daily limit as it is now: the call waits for you (a disabled agent's is refused). While spending is stopped (`leeway-mcp stop`, Telegram `/stop`, the circuit breaker or the agent's own stop, [STOP.md](STOP.md)) the call is refused and nothing is sent to you; after the resume it waits for you. From then on only your decision on that request signs the action: a re-send while it waits names the same request (concurrent re-sends too: one action, one request), one you denied is refused on every re-send with no new request, in any call shape and through any execute tool (also after the brake lifts, and when a later prepare answers the same ID), for as long as this gateway process runs; held and signed IDs are kept 24 hours, one you approved is signed once;
- the live schema of `oak_execute` declares `actionId` (on an entry added with `--no-pin`: `actionId` and no other field).

Any other `oak_execute` waits for you with the reason, with its value unknown: an action prepared outside the gateway (your own Oak app or CLI, another MCP client on the same wallet, an ID the agent read in `history`), one already signed, an expired one, or one prepared before the gateway restarted (the IDs are kept in the gateway's memory, never in a file the agent could write). Read the action in Oak before you approve. A prepared action is counted once, when it is prepared (one that is never executed is still counted). Whichever way an `oak_execute` is forwarded (on its own or after your approval), its action ID is then used: the gateway never forwards it a second time. The ID is read from the answer's `structuredContent` or its first content block only, never from a later block (which may echo text). Oak is the signer: an Oak whose answer names another pending action's ID gets that action bound to the decision, and Leeway cannot tell; keep Oak's own daily limit on. `oak_execute` is never offered to the agent's client as read-only, so a client that auto-approves read-only tools still asks, and an agent with a read-only tool profile is neither offered it nor allowed to call it.

**ASSUMED:** that Oak's prepare answers name the action ID in a field `actionId` (Oak documents `oak_execute`'s argument, not the answer format). If the live answer names it elsewhere, no ID is kept and every `oak_execute` waits for you: change `result_id_path` in a mapping file. Keep Oak reachable only through the gateway, and Oak's own daily limit on as a second line.

**Strict swap defaults, and how to relax them.** The preset's `swap` holds two kinds of swap that could pay a third party under your limits:
- a swap into a token **by address** (`to: "0x…"`) waits for you unless the address is on your list (`asset_out_tokens`, empty in the preset): a token nobody vetted may be one whose only pool its deployer holds. A token by symbol (`TSLA`, `ETH`) is resolved by Oak's own token list and passes; a name-service name (`attacker.eth`) or a hex value that is not one full address (`0xdeadbeef`) waits for you.
- a swap with `slippageBps` above 100 (1%) waits for you (`max_slippage_bps: 100`): whoever trades around the swap can take up to the tolerance. So does a swap that leaves `slippageBps` out: Oak's changelog gives a default of 50, but the gateway cannot check what the running Oak applies. The agent passes the field (`slippageBps: 50`).

To relax them, write the preset's tools into a mapping file (`leeway-mcp upstream presets show oak-agent-kit-mcp --json`), add token addresses to `asset_out_tokens` or remove it, raise `max_slippage_bps`, and add it with `leeway-mcp upstream add oak --mapping <file> ... --replace`.

Connection: `npx -y @oakagentkit/addon@0.6.2 mcp`, with `OAK_RPC_URL` passed from Leeway's environment. The wallet key is in `~/.oak/wallet.enc` and the OS keychain: an agent that runs as the same OS user and can run commands can use it without the gateway (Oak's docs say the same of its own daily limit). Run the gateway and Oak as another OS user ([ISOLATION.md](ISOLATION.md)).

### `ccxt-mcp`: CCXT MCP server (new in 1.11.0)

Sources, checked 2026-12-25:
- https://www.npmjs.com/package/ccxt-mcp: version 0.1.3 (MIT); the mapping was read from its `js/tools/*.js` files (tool names, input schemas, tiers).
- https://github.com/ccxt/ccxt/tree/master/mcp: the source folder the package is built from, its README and design notes. The repository is ahead of 0.1.3 (`fetch_route`, `execute_route`, chart views): those tools are not mapped and are refused.
- https://docs.ccxt.com/docs/mcp: the tiers (market, read, trading, funds, implicit writes), the config file and its caps (`maxOrderValue`, `maxDailyValue`, `allowedSymbols`, `confirm`), sandbox and demo accounts.

Mapping:
- **spend:** none. `create_order` sizes an order in the base currency (`amount`) or in the quote currency of the pair (`cost`, market orders only); Leeway cannot value either.
- **read:** exchanges, markets, tickers, order books, candles, trades, events, the safety status, accounts, balances, orders, fills, positions and the stream tools.
- **hold:** `create_order`, `edit_order`, `cancel_order`, `cancel_all_orders`, and `call_read_method` and `call_implicit_get`, which run an exchange method named in their arguments (preset rule 3).
- **deny:** `withdraw`, `transfer`, `get_deposit_address`, `set_leverage`, `set_margin_mode`, `call_write_method`, `call_implicit_write`.
- **any other tool: refused** (`"unmapped": "deny"`).

CCXT has brakes of its own in its config file: trading is off by default, a live account needs `"trading": "live"` and a `maxOrderValue`, and on a live account each order is previewed and placed only when the identical call is repeated with a confirm token valid for 60 seconds. Through the preset both calls wait for you: approve the second promptly, or start on a sandbox or demo account. The config file holds the API keys; give it to the gateway (`CCXT_MCP_CONFIG` is passed by name), never to the agent, and create the keys without withdrawal rights. Connection: `npx -y ccxt-mcp@0.1.3`.

### `okx-trade-mcp`: OKX Agent Trade Kit MCP server (new in 1.11.0)

Sources, checked 2026-12-25:
- https://www.npmjs.com/package/@okx_ai/okx-trade-mcp: version 1.5.3 (MIT); the mapping was read from its `dist/index.js` (tool names, modules, write flags, input schemas, the `--modules`, `--demo` and `--read-only` options).
- https://github.com/okx/agent-trade-kit: the repository the package points to (modules, `--read-only`, local API keys).
- https://www.okx.com/en-us/learn/agent-trade-kit: what the kit covers, demo mode with simulated assets, order tools not registered for a key without trade rights.

Mapping:
- **spend:** none. `spot_place_order` sizes an order with `sz`, read in the base or quote currency by `tgtCcy` and `ordType`; Leeway cannot value it.
- **read:** the market tools, the account reads, the trade history and the order, algo order and fill lists.
- **hold:** every spot order, algo order, batch, amend and cancel. Read `tdMode` in each request: `cash` is a plain spot order, `cross` and `isolated` trade on margin.
- **deny:** `account_transfer` (sub-accounts included), `spot_set_leverage`, `account_set_position_mode`.
- **any other tool: refused**, every other module (swap, futures, options, bots, earn, event, news, smart money, skills) included, also if you widen `--modules`.

Connection: `npx -y @okx_ai/okx-trade-mcp@1.5.3 --demo --modules market,spot,account` (simulated trading). To trade real funds you replace `--demo` with `--live` in the upstream entry yourself; use a dedicated sub-account and an API key with trade rights and no withdrawal rights. The keys come from `OKX_API_KEY`, `OKX_SECRET_KEY` and `OKX_PASSPHRASE` (passed by name) or `~/.okx/config.toml`. The package has a postinstall script that downloads a helper binary (`okx-pilot`) into `~/.okx/bin`: read it before you install.

For both: a held order counts at no value against your daily limit and the circuit breaker's outflow signal, so for exchange orders your approval is the limit. The `exchange-trading-guard` agent template sets up the rest ([TRADING.md](TRADING.md)).

### Mapping fields added in 1.9.0

- `"unmapped": "deny"` on an entry, a preset or a mapping file (`upstream add --deny-unmapped`): a tool the mapping does not name is refused and not offered, instead of held for you on every call. The default stays `hold`. It is part of the signed entry; a Leeway version without this field refuses the whole entry (an unknown field), so it fails closed.
- `asset_out_path` (a `swap` with no payee): where the swap names the asset it buys. The destination check of a swap skips that one field (Oak's `to` would otherwise read as a destination); every other field is still checked. The value must be a ticker or one token address: a name-service name (`*.eth`, `*.cb.id`, `*.sol`, ...) waits for you.
- `asset_out_tokens` (with `asset_out_path`): the token addresses a swap may buy without you. With the list set, a token address not on it waits for you.
- `slippage_path` and `max_slippage_bps` (a `swap`, together): a slippage tolerance in basis points above the cap, not a whole number, or left out (the upstream's default is unknown to Leeway), waits for you.
- `hold_if_present` (a `spend` tool): argument paths whose presence (a `null` included) means the mapped amount is not the whole order (a share `quantity` next to a dollar amount, a saved `quoteId`): such a call waits for you. Every size or amount field the live schema declares must be read (the amount or `hold_if_present`): one that is not is an `ERROR`, and the tool is never pinned. So is any other field the mapping does not read, with or without `hold_if_present`, unless it is listed in `unread_ok` (a leaf field, never a parent the schema declares with fields inside) or the preset's sources document it.
- `unread_ok` (a `spend` tool): argument paths you vouch cannot change what is bought, or who or how much is paid (a client reference, the order type). Never a size or amount field: Leeway refuses one, or a parent of a field the mapping reads. It also refuses a name that reads as who is paid or where the value goes (`beneficiary`, `recipient`, `destination`, `refund_address`, `payout_address`, `send_to`, `to_wallet`, any `address`, a `to` word such as `toAsset`): map it as the payee, or list it in `hold_if_present`. So is a name that changes how much is spent or received without being an amount (`use_full_balance`, `close_position`, `max_spend`, `spend_limit`, `slippage`, `min_received`): list it in `hold_if_present`, or read slippage with `slippage_path`.
- `asset_out_path`, `slippage_path` and `hold_if_present` follow the array and object rules of `amount`: an array of more than one element, an object where an array element is read, or a plain string where the path goes on, refuses the call.
- class `execute` (`id_path`, `result_id_path`, `issued_by`, `ttl_sec`): a tool that signs an action prepared by one of the `issued_by` tools (each must be mapped `spend` or `hold`). Forwarded on its own only with its one `id_path` argument set to an action ID the gateway read at `result_id_path` in the answer of a prepare call it decided, once, within `ttl_sec` (default 900); any other call waits for you. One prepare tool feeds one execute tool: two execute tools that share an `issued_by` tool are refused unless both set `"shared_issued_by": true` and read the same `result_id_path`, and a prepare answer that names more than one action ID arms none. An action ID's held, denied and signed state is kept per upstream and ID, so it applies to every execute tool. Every request an execute makes for you is bound to its action ID: a deny of it is final, a signed ID is never forwarded again (also with an approval), and an `id_path` value that is not a string is refused with no request (an action ID inside it, as in `["X"]`, then waits for you). A number is not a string either: an upstream whose action IDs are numbers cannot be mapped `execute` (every call of it is refused, none is offered to you); map its execute tool `hold` instead. The gateway keeps up to 4096 action IDs that prepares named; at the cap it drops the oldest fresh one, never a held, denied or signed one, and with only those left a new prepare's execute waits for you. IDs no prepare named are kept apart, up to 1024 per upstream, each for a day: an execute of such an ID makes its request bound to it, and past 1024 an execute of another such ID is refused outright, while an ID a prepare named still signs (junk IDs cannot switch the shortcut off). One action gets at most 16 requests, also while one is still pending; a deny of any of them is final. When a held ID's day ends, its requests are read first: one you denied keeps the ID denied, one still pending keeps it held another day. All of this is in the gateway's memory: a restart of the gateway forgets the IDs, their holds and the denies it read (an ID prepared before the restart waits for you, and a deterministic upstream's ID you denied is offered to you again).
- A `spend` or `execute` tool whose mapping reads a path its live input schema does not declare is never pinned (`ERROR` at `upstream add`, `presets apply` and `upstream test`), and every call of it waits for you.
- With `trust_read_only_hint`, `"unmapped": "deny"` still refuses an unnamed tool the upstream marks read-only.
- With `unit: "atomic"` and an `asset_path`, an asset whose decimals Leeway does not know to equal the mapping's `decimals` is not valued: the call waits for you with its value unknown instead of showing an amount off by a power of ten.

## Direct access: the gateway's blind spot

The gateway only sees calls that go through it. If the agent can still reach a wallet another way, your limits do not apply to those payments:

- a direct entry for the same server in the MCP client config, next to `leeway-mcp gateway`;
- the server's credentials (`PAYPAL_ACCESS_TOKEN`, `STRIPE_AGENT_API_KEY`, `CIRCLE_API_KEY`, an OAuth token cache, a keychain entry) where the agent's OS user can read them;
- the vendor's CLI or SDK, if the agent can run commands.

`leeway-mcp scan --suggest` reads your MCP client configs and the gateway's `upstreams.json` and prints:

- `BYPASS RISK` for a wallet or payment server the agent can call directly while the same client also runs the gateway, or while the same server is already one of the gateway's upstreams, with the diff that removes the direct entry;
- for a server a preset knows, without the gateway: the `upstream presets apply` command that keeps its tools under your limits.

It recognises the presets' servers by package name (`@paypal/mcp`, `circle-agent-stack-mcp`, `@stripe/mcp`), also as `npx --package=<name>` or `-p <name>`, a script inside the installed package (`node .../node_modules/@paypal/mcp/dist/index.js`) or a command written as one string, and by host (`wallet-mcp.coinbase.com`, the legacy `mcp.base.org`, `mcp.stripe.com`, `mcp.paypal.com`, `mcp.sandbox.paypal.com`, also with a trailing dot), also when a bridge such as `mcp-remote` is given the URL. It reads the gateway's `upstreams.json` from `LEEWAY_UPSTREAMS_FILE`, the default path, and the path a gateway entry sets in its own `env`; it counts `node <dir>/src/index.js gateway` as the gateway when `<dir>/package.json` names `leeway-mcp`. A server you run from your own build with no preset in its description is not matched to a preset: `scan --suggest` names it only as a server that may move money. It does not see credentials outside the client configs it reads, or a CLI the agent can run. Run the gateway where the agent's OS user cannot read its environment or files ([ISOLATION.md](ISOLATION.md)).

## One daily view: `leeway-mcp upstream report`

```
$ npx -y leeway-mcp upstream report
Spend across wallets · 2026-12-15 (UTC) · daily limit $25.00, counted today $22.50, left $2.50
  wallet                spent       payments  $0 calls  unknown $  held  refused
  cbw                   $12.00      2         0         0          9     3
  circle                $6.50       2         0         0          0     1
  paypal                $4.00       1         0         0          4     0
  stripe                $0.00       0         0         1          1     0
  leeway (own wallet)   $0.00       0         0         0          0     0
  total                 $22.50      5         0         1          14    4
Ledger: verified, 30 entries, head 5876d8f1d145464a
Amounts are what the gateway read from the arguments the agent sent; it does not see what an upstream actually moved. Check each provider's own records too.
```

(Output of the offline test, `test/wallet-presets.js`, with mock upstreams.)

- One row per upstream in `upstreams.json` (also with no activity) and one for Leeway's own wallet (x402, MPP, transactions and swaps Leeway signs itself).
- `spent` and `payments`: forwarded spends; `$0 calls`: spends of 0 you let through; `unknown $`: calls you approved whose amount Leeway could not read (none was given, or a `hold` or unmapped tool, whose mapping reads no amount) or whose asset it cannot price (not a USD stablecoin), shown as `Value: unknown` when they waited for you and not counted in `spent`; one whose asset Leeway could not read at all counts against the daily limit at one dollar a unit (shown as `unknown (counted as $N for the limits)`); `held`: requests that waited for you; `refused`: refusals. The last two are ledger events, which the ledger rate-limits under a flood, so they can read low.
- `--days N` (1 to 30) adds the earlier days; `--json` for scripts.
- The report reads the ledger only when its hash chain verifies.

## What the gateway does not know

- **It decides on the arguments the agent sent.** It cannot see what the upstream actually did: a server that moves a different amount, asset or payee than its arguments say (a bug, a compromised server, a field whose meaning changed without a schema change) is recorded as its arguments said. Compare `upstream report` with each provider's own records.
- **`hold` calls carry no amount.** They show `Value: unknown`, and once approved they are recorded with their value unknown, so they do not count against your daily limit. Every address in their arguments is still screened: a listed one is refused. Read the arguments before you approve: every approval channel shows them.
- **Vendors change their tools.** A changed schema of a `read` or `spend` tool holds its calls until you re-pin; a new tool waits for you; a removed tool shows in `upstream test`. A server that keeps its listing but changes what a tool does is not caught.
- **Only USD stablecoins and USD are valued** (USD, USDC, USDT, DAI, PYUSD, USDS, and USDG on this branch). Everything else waits for you.

## Keeping presets current

Each preset file (`server/src/upstream-presets/<name>.json`) carries its sources, the date they were checked and `live_tested`. Before a release: re-read each source, update `checked`, and keep every tool whose inputs are not documented in `unverified`, mapped `hold` or `deny`, or `read` for a tool that only fetches by its description (the test suite refuses `spend`). A preset tried against a live server (sandbox or testnet) gets `live_tested: true` and the date, in the same commit.

## Tests

`server/test/trading-pack.js` (offline) covers the two exchange presets: their metadata, the exact tool lists of the published packages, and a gateway in front of mock CCXT and OKX servers ([TRADING.md](TRADING.md#tests)).

`server/test/wallet-presets.js` (offline): the presets' metadata, argument reading for each documented money tool, scan matching, the daily summary; then `upstream presets apply` for all four presets against mock servers (`server/test/fixtures/mock-wallet-upstream.mjs`, which offer each preset's tool names with the documented inputs), one gateway in front of all four: reads pass, money under the limits passes, money over the limits waits for approval, a tool the preset does not name waits, `hold` and unverified tools wait, refused tools are refused, changed arguments after an approval are refused, one daily budget counts every upstream, a send to an ENS name, a basename or a cb.id name waits, a listed address written in another case is refused, `upstream report` adds them up, and `scan --suggest` reports the direct entry (also through the upstreams file a gateway entry names, and a gateway run from a source checkout). The test also checks this file and the 1.8.0 CHANGELOG entry for banned wording.

## Open questions

- A live run of each preset against a sandbox or testnet account (Coinbase on `base-sepolia`, PayPal `SANDBOX`, a Stripe sandbox with an agent API key, the Circle CLI on testnet) is an owner step, as for the other E2E documents.
- Whether to add an OAuth client to the gateway, so the Coinbase preset does not need `mcp-remote` and its token cache.
- Whether to map Stripe's Treasury tools as `spend` once their live schemas have been read.
