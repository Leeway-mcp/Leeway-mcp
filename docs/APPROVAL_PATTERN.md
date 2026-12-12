# How many prompts should you get?

Few, and each one should be a real decision. If you approve every routine payment by hand, you learn to press "approve" without reading, and the prompt that matters looks like all the others. Leeway's recommended pattern is:

- **A budget session for the hosts your agent pays routinely.** One owner decision covers many small payments to the merchants you name, within the caps you set.
- **A human decision for everything else:** a new recipient, a payment above the session's cap, a host the session does not name, and every action a session never covers.

One approval can cover many payments within the caps you set. It never covers anything outside them, and nothing on this page turns approvals off.

## 1. Routine hosts: one session, narrow

A [budget session](../README.md#budget-sessions-x402) is the owner's pre-approval for x402 payments (and MPP payments, preview) to named merchant hosts: a total budget, a cap per payment, a maximum number of payments and an expiry. Inside it, the agent pays without a prompt. A payment it does not cover goes through your other limits as before, which park it for you unless it fits the micro-allowance (section 2).

Keep it narrow:

| Setting | Start with | Why |
|---|---|---|
| Merchants | the exact hosts you already pay (`api.weather.example`, not `*.example`) | hosts are matched exactly after canonicalisation, so a look-alike or another port never matches |
| Cap per payment | a little above the usual price | a price jump stops at you instead of draining the budget |
| Number of payments | what a day of work needs | a loop that pays the same endpoint again and again runs out |
| Expiry | hours, not weeks | a forgotten session ends on its own |
| Total | the cap per payment times the number of payments, or less | |

`npx -y leeway-mcp init` offers one (step 6 of 7, `payments` and `full` profiles) with narrow defaults: $1 in total, $0.10 per payment, 10 payments, 8 hours. By hand: `npx -y leeway-mcp session start --merchant <host> --budget <usd> --per-payment <usd> --max-payments <n> --hours <h>`. With an owner key, every session is signed with your passphrase; without one, Leeway refuses to start a session (since 1.3.0, unless the `LEEWAY_UNKEYED_OWNER=agent-can-approve` opt-out is set, which real setups should not do). Walk-through: [docs/tutorials/approve-once.md](tutorials/approve-once.md).

To find the hosts, let the ledger propose them: `npx -y leeway-mcp session suggest` reads the verified ledger and, for each merchant you approved at least three times in the last 14 days, prints the narrowest `session start` command that would have covered those payments. It starts nothing and writes nothing; check the host spelling and the amounts before you run it.

## 2. Everything else: a human

A session never covers, whatever its budget:

- anything the policy denies (a denylisted or sanctioned recipient, anything above the hard cap);
- a look-alike or new recipient, value without a price, unknown reputation, a velocity limit;
- a payment a caller holds for you (a paid tool whose price or pay-to changed);
- `send_transaction`, swaps, token allowances and contract calls;
- any host it does not name.

Those come to you on every channel you set up ([APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)): Telegram, Slack, Discord, email, the webhook, or `npx -y leeway-mcp approvals` in a terminal.

Two settings move more decisions to you, never fewer:

- **New recipients** (`LEEWAY_NEW_RECIPIENT=approve`, preview since 1.3.0): a payment to a counterparty you never dealt with is parked whatever its size, the micro-allowance included.
- **The micro-allowance** (`LEEWAY_MICRO_ALLOWANCE_USD`, default `1`): payments at or under it pass without approval. Lower it (or set `0`, as the `mcp-budget` template does) and let a session cover the routine payments instead, so every payment outside a session reaches you.

For actions a session cannot cover (a recurring transfer or swap, for example), an [intent mandate](INTENTS.md) is the same idea: the agent proposes one precise intent, you approve it once, and it covers only what it describes.

## 3. What it looks like in the templates

Each template made by `npx -y leeway-mcp new <template>` follows this pattern on Base Sepolia:

| Template | Routine payments | What still asks you |
|---|---|---|
| [`x402-agent`](tutorials/x402-agent.md) | one session for the local merchant ($0.50 in total, $0.10 per payment, 5 payments, 1 hour) covers three data payments ($0.02, $0.03, $0.05) | the $0.40 report, above the session's per-payment cap: parked, paid only after you approve it in the terminal |
| [`pydantic-ai`](tutorials/pydantic-ai.md#the-same-as-a-project-leeway-mcp-new-pydantic-ai) | a session you start with Leeway's CLI covers the small payments | a premium report, parked by Leeway and handed back as Pydantic AI's deferred tool call |
| [`mcp-budget`](tutorials/mcp-clients.md#the-same-as-a-folder-leeway-mcp-new-mcp-budget) | the session you describe in `budget.json` (`npm run check` prints the `session start` command) | every other payment: the micro-allowance is `0`, so nothing passes on its own |

In the `x402-agent` run that is four payments and two owner decisions: starting the session, and the report.

The 60-second demo shows the same at a larger count. In `leeway-mcp try` (step 7 since 1.4.0, [docs/TRY.md](TRY.md)), ten $0.25 calls to one merchant are covered by one owner decision, the session; the call before the session started and the eleventh call, after its ten payments were used, both wait for the owner.

## 4. Check it now and then

- `npx -y leeway-mcp session list` shows what each session has left, in the same words as `my_budget`, the owner console and every approval request for that merchant: `$0.40 of $0.50 left (2 of 5 payments left)`.
- `npx -y leeway-mcp session end <id>` ends one early.
- If the prompts you get are mostly the same host and the same amount, that host belongs in a session. If a session keeps running out, read the ledger before you widen it.

What a session can and cannot do, in full: [README, budget sessions](../README.md#budget-sessions-x402) and [the threat model](THREAT_MODEL.md).
