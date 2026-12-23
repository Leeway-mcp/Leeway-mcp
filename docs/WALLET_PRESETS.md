# Wallet presets: one set of rules for all of an agent's wallets

Status: **preview, available from 1.9.0.** It builds on the MCP spend firewall (`leeway-mcp gateway`, [SPEND_FIREWALL.md](SPEND_FIREWALL.md)), itself a preview (built as 1.6.0, on npm from 1.9.0). The gateway and these presets had a red-team pass with four re-tests on 2026-12-21 and 22, offline against mock servers; what remains is under [Known limits in the 1.8.0 notes](releases/v1.8.0.md#known-limits). None of the presets below has been tried against the live server it is written for.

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

`apply` pins the input schema of every `read` and `spend` tool as the server lists it at that moment, inside the entry your owner key signs. If the server later changes one of those schemas, every call of that tool waits for you until you re-pin (`leeway-mcp upstream test <name> --accept-schema`). `hold` and `deny` tools need no pin. After `apply`, run `leeway-mcp upstream test <name>`: it lists the tools the server offers that the preset does not name (they wait for you) and the mapped tools it no longer offers.

## The presets

| Preset | Server | Kind | Status | Checked | spend | read | hold | deny |
|---|---|---|---|---|---|---|---|---|
| `coinbase-wallet-mcp` | Coinbase Wallet MCP (remote, OAuth) | self-custody wallet | from the vendor's tool reference | 2026-12-15 | 3 | 25 | 20 | 5 |
| `circle-agent-stack-mcp` | circle-agent-stack-mcp 0.1.3 (community package around the Circle CLI) | stablecoin payments (CLI) | read from published source | 2026-12-15 | 2 | 2 | 1 | 1 |
| `paypal-mcp` | PayPal MCP server (`@paypal/mcp`, PayPal agent toolkit) | commerce | read from published source | 2026-12-15 | 1 | 17 | 29 | 0 |
| `stripe-mcp` | Stripe MCP server (remote, `mcp.stripe.com`) | payments | from the vendor's tool reference | 2026-12-15 | 0 | 8 | 8 | 0 |
| `example-wallet-mcp`, `example-trading-mcp` | generic examples (1.6.0) | | example to adapt | | | | | |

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
- **Only USD stablecoins and USD are valued.** Everything else waits for you.

## Keeping presets current

Each preset file (`server/src/upstream-presets/<name>.json`) carries its sources, the date they were checked and `live_tested`. Before a release: re-read each source, update `checked`, and keep every tool whose inputs are not documented in `unverified`, mapped `hold` or `deny`, or `read` for a tool that only fetches by its description (the test suite refuses `spend`). A preset tried against a live server (sandbox or testnet) gets `live_tested: true` and the date, in the same commit.

## Tests

`server/test/wallet-presets.js` (offline): the presets' metadata, argument reading for each documented money tool, scan matching, the daily summary; then `upstream presets apply` for all four presets against mock servers (`server/test/fixtures/mock-wallet-upstream.mjs`, which offer each preset's tool names with the documented inputs), one gateway in front of all four: reads pass, money under the limits passes, money over the limits waits for approval, a tool the preset does not name waits, `hold` and unverified tools wait, refused tools are refused, changed arguments after an approval are refused, one daily budget counts every upstream, a send to an ENS name, a basename or a cb.id name waits, a listed address written in another case is refused, `upstream report` adds them up, and `scan --suggest` reports the direct entry (also through the upstreams file a gateway entry names, and a gateway run from a source checkout). The test also checks this file and the 1.8.0 CHANGELOG entry for banned wording.

## Open questions

- A live run of each preset against a sandbox or testnet account (Coinbase on `base-sepolia`, PayPal `SANDBOX`, a Stripe sandbox with an agent API key, the Circle CLI on testnet) is an owner step, as for the other E2E documents.
- Whether to add an OAuth client to the gateway, so the Coinbase preset does not need `mcp-remote` and its token cache.
- Whether to map Stripe's Treasury tools as `spend` once their live schemas have been read.
