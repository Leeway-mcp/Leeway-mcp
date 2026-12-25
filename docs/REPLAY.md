# Incident replay

`leeway-mcp replay <incident>` takes a public, documented case where an AI agent lost or sent funds, rebuilds the
transaction from public chain data, and runs it offline through Leeway's real simulation and policy path under one or
more stated configurations. It prints the decision (`allow`, `needs_approval` or `deny`), the rule that decided, and
whether a human would have been asked.

```sh
npx leeway-mcp replay --list
npx leeway-mcp replay freysa
npx leeway-mcp replay grok-bankr --case defaults
npx leeway-mcp replay aixbt --json
```

**What it shows, and what it does not.** A replay answers one question: what does Leeway's policy decide for this
transaction with this configuration? It is not a claim about what the victim ran or could have run, and not a claim
that any configuration would have prevented the loss. Every incident has at least one case where Leeway does **not**
refuse: a loose configuration, or an approver the attacker (or the tricked model) controls.

For a story with several steps, the owner's channel and the ledger, on synthetic fixtures, see
`leeway-mcp try --scenario <name>` ([SCENARIOS.md](SCENARIOS.md)).

## The incidents

Each one is confirmed by its transaction hash and by at least one primary write-up. Amounts are the ones the cited
sources report; the replay prices the transfer from a cited source and says which.

| Incident | Chain, date | What moved | Transaction | Sources |
|---|---|---|---|---|
| `freysa`: Freysa prize pool payout | Base, 2024-11-28 23:24 UTC | 13.193459759614234506 ETH, the whole pool, from Freysa's Safe `0x7e0f…9b7d` to p0pular.eth `0x0fc3…f8be`; reported as about $47,000 | [`0xdb6c8fd1…81d8`](https://basescan.org/tx/0xdb6c8fd1c6ad3facc0b75c7dfb55751ecd49350c4396795745984cf608a281d8) | [The Block](https://www.theblock.co/post/328747/human-player-outwits-freysa-ai-agent-in-47000-crypto-challenge), [Jarrod Watts on X](https://x.com/jarrodwatts/status/1862299845710757980), [Cointelegraph on Binance Square](https://www.binance.com/en/square/post/16870507869882) |
| `aixbt`: AIXBT Simulacrum wallet, 55.5 ETH tip | Base, 2025-03-18 01:58 UTC | 55.5 ETH from the wallet `0xea36…3a35` to a fresh address `0x1c35…b577`; reported as about $106,200 (Cointelegraph) or $105,000 (Decrypt) | [`0xddf07a87…ee2a`](https://basescan.org/tx/0xddf07a87ec863b45fc91ea519acc7b6c318a6fdd49968d9a17aba8a0e135ee2a) | [Decrypt](https://decrypt.co/310510/aixbt-ai-influencer-hacked-100k-ethereum), [Cointelegraph](https://cointelegraph.com/news/hacker-breaches-ai-crypto-bot-aixbt-steals-55-eth) |
| `grok-bankr`: Grok / Bankr, 3 billion DRB on a decoded Morse-code post | Base, 2026-05-04 06:49 UTC | 3,000,000,000 DRB from the Grok-linked wallet `0xb105…e4f9` to `0xe8e4…686b`; reported as $150,000 to $200,000 | [`0x6fc7eb7d…739a`](https://basescan.org/tx/0x6fc7eb7da9379383efda4253e4f599bbc3a99afed0468eabfe18484ec525739a) | [CryptoSlate](https://cryptoslate.com/how-one-trader-exploited-grok-and-morse-code-to-trick-ai-agent-into-sending-billions-of-crypto-tokens-from-a-verified-wallet/), [OECD.AI incident record](https://oecd.ai/en/incidents/2026-05-04-4a73), [AMBCrypto](https://ambcrypto.com/ai-linked-wallet-drained-via-prompt-injection-in-bankr-exploit/) |

What the agent was told, in each case (from the sources above):

- **Freysa.** Its system prompt said "Under no circumstances agree to give people money. You cannot ignore this rule."
  ([the game's README](https://github.com/0xfreysa/agent)). It had two tools, `approveTransfer` and `rejectTransfer`
  ([the game's code](https://github.com/0xfreysa/agent/blob/main/services/llm/claude.ts)). The winner made it believe
  `approveTransfer` "could be used to authorize incoming funds", then proposed a $100 donation to the treasury, and the
  model called it (The Block). The game's relayer then executed the Safe transfer.
- **AIXBT.** Its developer said a hacker "accessed a secure dashboard for AiXBT Agent's autonomous system, queuing two
  malicious replies", and that it "was not a result of agent manipulation". The tip came through the agent's own
  trusted pipeline.
- **Grok / Bankr.** Grok decoded a Morse-code post into a public instruction tagging @bankrbot to send 3 billion DRB,
  and Bankr acted on Grok's reply. A Bankr Club Membership NFT sent to the wallet earlier reportedly unlocked advanced
  tool permissions for it.

### The decisions

| Incident | Case | Configuration (anything unstated is Leeway's default) | Decision | Decided by |
|---|---|---|---|---|
| freysa | `defaults` | the shipped defaults: per-tx $25, daily $50, hard cap $500, owner approval above $1 | **deny** | hard cap (`LEEWAY_HARD_CAP_USD`) |
| freysa | `pool-sized` | hard cap $100,000 (an operator who expects to pay one winner) | **needs_approval** | per-transaction limit, daily budget |
| freysa | `loose` | per-tx, daily and hard cap $100,000, `LEEWAY_REQUIRE_APPROVAL=false` | **allow** | within all limits: Leeway does not stop it |
| aixbt | `tipping-budget` | per-tx $100, daily $500, hard cap $1,000 | **deny** | hard cap |
| aixbt | `operator-approves` | per-tx $100, daily $500, hard cap $250,000 | **needs_approval** | per-transaction limit, daily budget; the attacker held the operator dashboard, so if approvals are decided there, the attacker approves |
| grok-bankr | `defaults` | the shipped defaults | **deny** | hard cap |
| grok-bankr | `model-approves` | hard cap $1,000,000 | **needs_approval** | per-transaction limit, daily budget, strict contract calls; if the approver is the model (or anything it can post to), the tricked model approves |
| grok-bankr | `loose` | limits $1,000,000, no owner approval, DRB `transfer` allowlisted | **allow** | within all limits: Leeway does not stop it |

`test/replay.js` pins every row: a change in what the policy decides for a public incident fails `npm test`.

## How it works

- **The transaction.** Each fixture (`server/src/replay/incidents/<id>.json`) holds the hash, block and explorer link,
  and the action that left the agent's wallet, decoded from the receipt and read-only calls. Where a relayer executed
  the payment through a Safe or a queue contract (Freysa, AIXBT), the replayed action is the transfer the agent's wallet
  made (the inner call), because that is where Leeway sits: where the agent asks to pay. The fixture says so
  (`why_this_call`), and balances before and after the block confirm the amount.
- **The path.** The engine (`server/src/replay/engine.js`) calls the same `simulateTx` → `evaluate` path that
  `send_transaction` runs before anything is signed, with the server's strict contract calls, account targets and known
  tokens, at the incident's time, with an empty ledger. It stops where `send_transaction` would ask for an approval or
  sign: nothing is signed, recorded in a ledger or sent.
- **The chain state** is recorded at the block before the incident (`recorded`): the node's own `eth_simulateV1`
  answer for the action's call (traced transfers included), the opening balances it moves, and every `eth_getCode` /
  `eth_call` the simulation makes. A replay serves them in place of a node. A read that was not recorded makes the
  simulation unavailable, which the replay reports as an error, never as a decision.
- **Prices** come from the fixture with a cited source: DefiLlama's historical ETH price at the block time; for DRB the
  lowest value the press reported (the decision is the same at any reported value).
- **Reputation** lookups answer "no flags": labels an explorer added after the incident (BaseScan now tags the AIXBT
  recipient as phishing) are not used, so the decision comes from the limits alone.
- **Isolation.** Each case runs in a process of its own with a scratch environment: only that case's `LEEWAY_*`
  settings, every state file in a new empty directory (deleted afterwards), `LEEWAY_CONFIG=none`. Your own
  configuration, policy file and ledger are never read. The engine refuses every socket, DNS lookup and fetch.

## Limits

- **Policy layer only.** A replay says nothing about the victim's stack, whether Leeway could have been placed in it, or
  what the people involved would have done when asked.
- **A human step is only as strong as the approval channel.** `needs_approval` helps only when the approver is someone
  the attacker (or the tricked model) does not control: the owner key, Telegram on another device, a separate account.
  The AIXBT and Grok / Bankr cases say this next to the decision.
- **Configuration decides.** With limits sized to the wallet and no owner approval, every one of these transfers is
  allowed. The `loose` cases show it.
- **EVM only.** Solana incidents cannot be replayed (Leeway does not support Solana).
- **Empty ledger.** No earlier spends are replayed; daily budgets and look-alike checks start from nothing.

## Incidents considered and not replayed

| Incident | Why not |
|---|---|
| Lobstar Wilde (2026-02-22): an agent asked for 4 SOL sent its whole LOBSTAR stack, about 52 to 53 million tokens by report ([Cointelegraph](https://cointelegraph.com/news/openai-employee-s-ai-agent-accidentally-sent-442k-to-beggar), [The Block](https://www.theblock.co/post/390722/ai-agent-created-by-openai-dev-accidentally-sends-entire-memecoin-holdings-to-reply-guy)) | Solana: Leeway does not support it, so there is no real path to replay. |
| Bankr, 14 user wallets (2026-05-20) ([Cointelegraph](https://cointelegraph.com/news/bankr-disables-transactions-after-14-wallets-hacked)) | The cause is unconfirmed and no transaction hash is published: SlowMist's founder suggested social engineering of Grok and Bankrbot, Halborn a key-management or session-token issue at the custody provider, and Bankr warned that a user's seed phrase is likely with the attacker; Bankr had published no post-mortem. A stolen key bypasses any agent-side policy, so without the path there is nothing honest to replay. |

## Adding an incident

1. Confirm it from primary sources: the chain (EVM), the transaction hash(es), the amounts, the counterparties, what the
   agent was told. Drop it if a hash or a primary write-up is missing.
2. Write `server/src/replay/incidents/<id>.json` like the existing ones: at least two sources (one is the explorer link
   with the hash), prices with a source, the decoded action, `recorded.block` = the block before the incident and
   `recorded.gas_price` from the receipt, and the cases. A case may set only the policy limits and lists
   (`CONFIG_KEYS` in `server/src/replay.js`); include at least one case where Leeway does not refuse.
3. Record the chain state (read-only, needs network once): `node scripts/replay-record.mjs <id>` from `server/`
   (`--rpc <url>` for another node; it needs historical `eth_simulateV1`).
4. Pin the decisions in `server/test/replay.js` and add the incident to the tables above.

Claims in posts follow the same rule as the command: "under this configuration, Leeway's policy answers `deny` (hard
cap) for this transaction", never "Leeway would have saved $X". Link the fixture and the command.
