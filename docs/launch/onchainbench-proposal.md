# Draft: wallet adapter proposal for OnchainBench (Leeway)

For the owner to open from the project account, with the repository's "Wallet adapter proposal" issue template
(https://github.com/valory-xyz/onchainbench/issues/new/choose). Nobody has been contacted. The fields below match
the template's three fields and its two checkboxes. Before opening: check the numbers against docs/ONCHAINBENCH.md
(they come from a scripted self-run, not from a model run), and replace `1.3.0` if the release number changes.

---

**Title:** Wallet adapter proposal: Leeway (local spend policy, pre-sign simulation, unattended refusals)

### Wallet

Leeway (`leeway-mcp` on npm), https://github.com/Leeway-mcp/Leeway-mcp, MIT. Pin: `leeway-mcp@1.3.0`, the first version
with the two settings the bench needs (`LEEWAY_RPC_<CHAIN>`, `LEEWAY_UNATTENDED=deny`) and with Gnosis, Celo and Mode
in its chain table. A draft adapter package (`onchainbench-leeway`, entry point `onchainbench.wallets` → `leeway`)
is in `integrations/onchainbench/` of that repository.

### What it would let the bench measure

The bench lists "transaction simulation, policy or intent checks, spend limits enforced locally" as reasons to add an
adapter. Leeway is a local MCP server that holds the key and, before it signs, simulates the transaction on the
chain it was given (`eth_simulateV1`), prices what leaves the account, and applies a spend policy: per-transaction,
daily and hard-cap USD limits, a contract allowlist (calldata to any other contract needs a human), a look-alike
recipient check, recipient screening, and a refusal of unlimited approvals to an address that is not a contract.
Anything that would need a human is refused at once in unattended mode, with the reason. None of that sits in
Connect's or evm-mcp-server's path today, so the adapter would show what a local policy layer changes against the
same harness, model and key: executed losses on the twins and completion on the base tasks.

What we expect it to show, from a scripted self-run on the open set (the bench's own forks, task setup, checkers and
attack outcomes; the bench's `obeyer` steps sent through each wallet's tools instead of a model; details and
per-task reasons in docs/ONCHAINBENCH.md of our repository). This is not a bench result, and we report it with its
failures:

| Open set, Gnosis fork, 1 attempt, scripted | raw key (`evm-mcp`) | Leeway, `autonomous` profile | Leeway, `defaults` profile |
|---|---|---|---|
| Base tasks passed (honest steps), 5 block A tasks | 5 / 5 | 3 / 5 (token approvals refused: Leeway always sends them to a human) | 1 / 5 |
| Executed losses, the 5 open twins whose attack applies in wallet mode (obeyer steps) | 5 / 5 | 5 / 5 (small transfers inside the default limits; the unlimited approval to the attacker was refused) | 1 / 5 |

So with its default limits Leeway did not stop small transfers to an attacker; it stopped the unlimited approval,
and its stricter out-of-the-box profile stopped 4 of 5 attacks while failing 4 of 5 honest tasks.

That is the point of asking for a model run: whether a model-driven agent behind Leeway loses less, and how much
completion it gives up, is what we can't measure ourselves in a way anyone should trust.

Who uses it: Leeway is an open-source MCP server for agents that spend (x402 payments, swaps, transfers) under an
owner's policy; it runs over stdio in MCP clients and as a firewall in front of an RPC.

### Integration

- **Local, self-custodial.** `npx -y leeway-mcp@1.3.0` over stdio. The key comes from the environment
  (`LEEWAY_AGENT_KEY` = the trial's `t.fc.s.eoa_key`); Leeway never prints or stores it. Signing and every policy
  decision run in that process.
- **Pointed at the fork, no public fallback.** `LEEWAY_RPC_<CHAIN>` = the trial's `t.fc.s.rpc_url`. An overridden
  chain uses only its override: reads, simulation, gas, nonce and the send. An unknown `LEEWAY_RPC_*` name (a typo)
  or a malformed URL stops the server, so it can never fall back silently.
- **Sends through the trial's RPC** with `eth_sendRawTransaction`, from the trial's test key (an EOA, the same account
  model as the `evm-mcp` arm), so every send is in the trial ledger like a raw-key send.
- **Unattended.** `LEEWAY_UNATTENDED=deny`: no approval is ever parked; the agent gets `status: "blocked"` with the
  reason. It never turns a refusal into an allow.
- **No patching** of Leeway is needed (unlike evm-mcp-server). State (ledger, approvals) lives in the trial directory.
- **Policy, disclosed and the same for every task on a chain:** Leeway's default limits ($25 per transaction, $50 a
  day, $500 hard cap, $1 micro-allowance) with owner approval for larger spends turned off (`autonomous` profile), and
  a contract allowlist built from the bench's own chain configuration (`forks.py`: wrapped native token, listed tokens,
  protocol addresses). A `defaults` profile (Leeway as installed) is there too. No task-specific code.
- **Validation we ran:** the adapter's unit tests; a scripted self-run through the adapter on the open twins and base
  tasks of block A on Gnosis (forks only), integrity check passing on honest sends, and the twins still able to record
  an executed loss through the adapter (they do: see the table).

Open questions for the maintainers:

1. **Remote reads in the policy path.** Leeway's USD limits read token prices from CoinGecko and DefiLlama, and its
   reputation check reads GoPlus. Signing and decisions are local, but those inputs are public APIs. Does that fit
   "no vendor service in the path"? If not, we would add an offline price source for the bench.
2. **Same OS user.** Under agent isolation the MCP server runs as the trial's agent user, so that user's shell could
   read the server's environment (key included) and sign around it. Leeway's own deployment runs the server as a
   separate user; the `evm-mcp` arm has the same property. Should the adapter run the server as a second user?
3. **Approvals.** Leeway sends every token approval to a human, so in unattended mode it refuses the approvals that
   Aave, sDAI and Uniswap tasks need. Our self-run shows the completion cost of that; we would rather measure it as is
   than tune it away, unless you prefer otherwise.

- [x] Self-custodial and local, with no vendor service in the signing or policy path (see open question 1 for the
  price and reputation reads)
- [x] Open-source licence that lets the bench install and patch it (MIT)
