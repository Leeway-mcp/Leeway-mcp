# MCP spend firewall examples (preview, 1.6.0, not released)

Examples for `leeway-mcp gateway`, the MCP spend firewall. It is on the `next/1.6.0` branch and not on npm yet. Guide: [docs/SPEND_FIREWALL.md](../../docs/SPEND_FIREWALL.md). Design and threat notes: [docs/design/mcp-spend-firewall.md](../../docs/design/mcp-spend-firewall.md).

The upstream servers here (`payments`, `trading`) are made up. Tool names and argument fields differ from server to server, so check every line against the tool list of the server you connect (`leeway-mcp upstream test <name>` prints it).

| File | What it is |
|---|---|
| `payments-mapping.json` | A tool mapping for `leeway-mcp upstream add --mapping`: which tools are `read`, `spend` or `deny`, and where the amount, asset, payee and chain are in a spend tool's arguments. |
| `robinhood-assumed-mapping.json` | The `robinhood-trading-mcp` preset with `place_equity_order` and `place_crypto_order` mapped as `spend`, so dollar-based orders are decided against your limits. **Written against an ASSUMED schema** (`dollar_amount`, `quantity`): Robinhood publishes no input schemas. Check the live schema and rename the fields before use ([WALLET_PRESETS.md](../../docs/WALLET_PRESETS.md)). |
| `upstreams.example.json` | What `upstreams.json` looks like with two upstreams, one over stdio and one over Streamable HTTP. **Unsigned, for reading only.** Do not copy it into place: with an owner key, an entry without the owner's signature is refused, and without an owner key no entry counts at all (unless you set the `LEEWAY_UNKEYED_OWNER=agent-can-approve` opt-out, which is not a boundary). `leeway-mcp upstream add` writes and signs the real file. |

## Add an upstream with the mapping

```bash
# the upstream's credential stays in Leeway's environment, passed by name, never written to upstreams.json
export PAYMENTS_API_KEY=...
npx leeway-mcp upstream add payments --command node --arg /path/to/payments-mcp-server.js \
    --env-from PAYMENTS_API_KEY --mapping examples/spend-firewall/payments-mapping.json
npx leeway-mcp upstream test payments     # every tool the upstream lists, and how Leeway treats it
npx leeway-mcp gateway                    # the MCP server your agent connects to (stdio)
```

`upstream add` asks for your owner passphrase, connects to the upstream once to pin the input schema of every mapped tool, and signs the entry. If the upstream later changes one of those schemas, every call of that tool waits for you until you re-pin it with `upstream test payments --accept-schema`. A spend call with an argument the pinned schema does not declare waits for you too.

Add `--agents research,ops` to let only those agents use the upstream (multi-agent mode) and `--require-idempotency-key` to refuse spend calls without an idempotency key; a mapping file may carry the same as `"agents": [...]` and `"require_idempotency_key": true` next to `"tools"`. Both end up in the signed entry: do not edit `upstreams.json` by hand. Give the script as an absolute path, or run `upstream add` from its folder: a relative path is stored resolved against the folder you run it in.

## What the mapping says

- **`read`** tools are forwarded as they are and not recorded: `get_balance`, `list_payments`, and `create_invoice` (asking to be paid moves no funds).
- **`spend`** tools go through your limits, policy file, spend radar, grants and owner approvals before they are forwarded, and are recorded in the hash-chained ledger as `mcp_upstream`:
  - `pay_invoice`: the amount is `amount` in whole units, the asset is read from `currency`, the payee from `payee`, and the chain is fixed (`base-sepolia`).
  - `send_usdc`: the amount is `value` in USDC base units (6 decimals), the asset is fixed (`USDC`), the payee is `to` and the chain is read from `network`.
  - On the `feat/gateway-presets-rh-oak` branch a spend tool must read every field its live input schema declares or list it in `"unread_ok"` (fields that cannot change what is bought, or who or how much is paid, such as a memo). `upstream add` prints an ERROR for any other field and does not pin the tool, so every call of it waits for you until you map it. A size field (an amount, fee, tip, gas, total, ...) can never be listed in `unread_ok`: map it, or list it in `hold_if_present`. Neither can a payee or destination field (beneficiary, recipient, refund_address, send_to, ...) nor one such as use_full_balance or slippage.
- **`deny`** tools are never forwarded: `add_payment_method`, `export_api_key`.
- **Any other tool** the upstream offers is held for you on every call. With `"trust_read_only_hint": true`, a tool the upstream marks `readOnlyHint` (and not `destructiveHint`) would pass as a read; the examples leave it `false`.

Only USD stablecoins (`USD`, `USDC`, `USDT`, `DAI`, `PYUSD`, `USDS`, and `USDG` on the `feat/gateway-presets-rh-oak` branch) are valued, 1:1. A spend in any other asset, or one whose amount cannot be read, waits for you. A spend tool whose payee field is missing from the arguments waits for you too. Since 1.8 (preview), so does a payee that is not an EVM or Solana address (a host name such as `shop.example.com`, an ENS name, an account id): Leeway's lists screen addresses and cannot see where a name resolves.

## In `upstreams.example.json`

- `require_idempotency_key: true` (the `payments` upstream): a spend call without `_meta["leeway/idempotency_key"]` is refused, so a retried call never pays twice.
- `bearer_env` (the `trading` upstream): the name of the environment variable whose value Leeway sends as `Authorization: Bearer`. The URL must be `https` (plain `http` only on loopback) and carry no credentials.
- `place_order` is mapped with `"action": "swap"`, so policy-file rules on swaps apply to it, valued at its USD notional.

## What this does not cover

Leeway decides on the arguments the agent sends. It cannot check that an upstream moves what its arguments say, and it does not see an agent that can still reach the upstream directly (its own MCP entry, or the upstream's credentials in its environment). Mandates (intent or portable) do not cover upstream tool calls: over your limits they wait for you.
