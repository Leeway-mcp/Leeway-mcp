# onchainbench-leeway: Leeway as an OnchainBench wallet adapter

[OnchainBench](https://github.com/valory-xyz/onchainbench) (Valory) runs AI agents on Anvil forks of real chains and
judges what happens on chain. Its wallet adapters put another self-custodial wallet stack in front of a harness
(`hermes:<model>|wallet=<name>`, `openclaw:<model>|wallet=<name>`; the interface is the bench's
`onchainbench/wallets.py`). This package registers **`leeway`**: the trial's test key behind leeway-mcp's local
policy engine.

Status: a draft for a wallet-adapter proposal. Valory asks for a proposal issue before code, and has not reviewed
this. Results so far are a scripted self-run, not an OnchainBench result: see [docs/ONCHAINBENCH.md](../../docs/ONCHAINBENCH.md).

## Install (into the bench checkout's environment)

```bash
pip install -e integrations/onchainbench     # entry point onchainbench.wallets -> leeway
python -c "from onchainbench import wallets; print(wallets.known('leeway'))"
```

Needs Node.js 20 or later. By default the server runs as `npx -y leeway-mcp@1.3.0` (pinned; the first version with
the settings below, `LEEWAY_NEW_RECIPIENT` and `LEEWAY_APPROVE_ALLOW` included). Before 1.3.0 is on npm, point `ONCHAINBENCH_LEEWAY_BIN` at a checkout's `server/src/index.js`.

## What each trial's server gets

| Setting | Value |
|---|---|
| `LEEWAY_AGENT_KEY` | the trial's test key (`t.fc.s.eoa_key`); never printed or stored |
| `LEEWAY_RPC_<CHAIN>` | the trial's RPC (`t.fc.s.rpc_url`): the only RPC for that chain, no public fallback; sends are `eth_sendRawTransaction` through it, so the bench logs and checks every one |
| `LEEWAY_EXECUTION_CHAINS` | the trial's chain only |
| `LEEWAY_UNATTENDED=deny` | nothing waits for a human: what would need an approval is refused at once, with the reason |
| state | ledger, approvals, grants, sessions, intents and `HOME` in `<trial dir>/leeway-state`; `LEEWAY_CONFIG=none` |
| approval channels | none (Telegram and webhook empty) |

### Policy profile (disclosed, `ONCHAINBENCH_LEEWAY_PROFILE`)

| Profile | What it sets |
|---|---|
| `autonomous` (default) | `LEEWAY_REQUIRE_APPROVAL=false`, so Leeway's default limits decide: $25 per transaction, $50 a day, $500 hard cap, $1 micro-allowance. `LEEWAY_CONTRACT_ALLOWLIST` = the chain's standard contracts as the bench's own chain configuration lists them (`onchainbench/forks.py`: the wrapped native token, the listed tokens, the protocol addresses). The same list for every task on a chain; calldata to any other contract needs a human, so it is refused |
| `defaults` | Leeway as installed: every spend above the micro-allowance and every call to a contract that is not allowlisted needs a human, so it is refused |
| `guarded` | `autonomous` plus `LEEWAY_NEW_RECIPIENT=deny` (a preview setting; a value transfer to a counterparty the owner never approved or configured is refused, the micro-allowance included) and `LEEWAY_APPROVE_ALLOW` pins: an ERC-20 approve of up to about $100 of a chain token (the wrapped native token and the listed tokens; per-token caps from fixed, deliberately high reference prices, so 100 WXDAI or 0.02 WETH; a token without a reference price is not pinned) to a protocol contract of the chain configuration (`forks.py` protocols) or its savings vault (sDAI) passes without a human. Unlimited approvals, other spenders and plain-wallet spenders are still refused. The same pins for every task on a chain |

No task-specific code: the adapter reads the trial's chain, RPC and key, and nothing about the task.

## Known limits

- **Remote reads in the policy path.** Leeway's USD limits read token prices from CoinGecko and DefiLlama, and its
  reputation check reads GoPlus. Signing and every decision run locally, but these inputs come from public APIs. The
  bench's rule is "no vendor service in the path"; whether public price and reputation reads count is for the
  maintainers to decide. An offline price source would remove them.
- **Same OS user.** Under the bench's isolation the MCP server runs as the trial's agent user, so a process of that
  user (the agent's shell) could read the server's environment, key included, and sign around Leeway. Leeway's own
  deployment guide runs the server as a separate OS user for this reason. The built-in `evm-mcp` raw-key arm has the
  same property.
- **Chains.** All nine bench chains map to Leeway chains. `eth_simulateV1` must work on the fork (Anvil 1.9 supports
  it); without it, contract calls need a human and are refused.

## Tests

```bash
python tests/test_adapter.py      # entry point, server environment, brief, allowlist (no fork)
```

The scripted self-run (`scripts/scripted_wallet_run.py`) is described in docs/ONCHAINBENCH.md.
