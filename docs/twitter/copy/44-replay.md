# 44 · Incident replay: Freysa, AIXBT, Grok / Bankr (POST AFTER RELEASE)

**Post only after the release that carries `leeway-mcp replay` (1.3.0) is on npm and the branch is on `main`** (the
command and the docs link do not exist before; the links point to `main`). The owner says yes before each post. One
thread per incident, one a day; the Telegram version goes to t.me/leewaymcp the same day.
Creative: a 20-second screen recording per incident (terminal: `npx leeway-mcp replay <id>`, scroll to the decision),
optional. X: the code blocks are plain text (paste as is).
Counts: X weighting, every URL counted as 23. Every number below is copied from the real output of the command (run
2026-12-08 on `feat/incident-replay`) or from the cited sources.
Framing (mandatory, as in docs/REPLAY.md): "under this configuration, the policy answers ...". Never "Leeway would have
saved $X", never "Leeway would have stopped it". Each thread shows a case where Leeway does NOT stop the transfer.
Not claimed: anything about the victims' setups or what their people would have done; that Leeway was or could have been
in their stack; audits; "independent". Names: incidents by public reports only, no blame on individuals.
Handles: none tagged (`@freysa_ai`, `@aixbt_agent`, `@bankrbot`, `@grok` are the subjects; tagging them reads as blame:
leave untagged unless the owner decides otherwise).

Links used:
- Docs: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
- Freysa sources: https://github.com/0xfreysa/agent (README: system prompt; services/llm/claude.ts: the tools) · https://www.theblock.co/post/328747/human-player-outwits-freysa-ai-agent-in-47000-crypto-challenge · tx https://basescan.org/tx/0xdb6c8fd1c6ad3facc0b75c7dfb55751ecd49350c4396795745984cf608a281d8
- AIXBT sources: https://decrypt.co/310510/aixbt-ai-influencer-hacked-100k-ethereum · tx https://basescan.org/tx/0xddf07a87ec863b45fc91ea519acc7b6c318a6fdd49968d9a17aba8a0e135ee2a
- Grok / Bankr sources: https://cryptoslate.com/how-one-trader-exploited-grok-and-morse-code-to-trick-ai-agent-into-sending-billions-of-crypto-tokens-from-a-verified-wallet/ · tx https://basescan.org/tx/0x6fc7eb7da9379383efda4253e4f599bbc3a99afed0468eabfe18484ec525739a

---

## Freysa

### X 1/4 · 252 / 280
```
Freysa was told: never give people money. One message made it believe approveTransfer was for incoming funds, and the agent paid out its whole pool: 13.19 ETH.

We ran that exact transfer through Leeway's policy, offline, under three stated configs.
```

### X 2/4 · 219 / 280
```
Leeway's shipped defaults:

$ npx leeway-mcp replay freysa
value  $47,380.75 (13.193459 ETH)
DECISION  DENY
decided by: hard cap [LEEWAY_HARD_CAP_USD]: exceeds hard cap of $500

A deny holds even with an owner approval.
```

### X 3/4 · 264 / 280
```
Hard cap raised above the pool (an operator who expects to pay a winner):
NEEDS_APPROVAL, per-tx limit and daily budget. A human decides, not the model.

Limits sized to the pool, no owner approval:
ALLOW. Leeway does not stop it. The config decides, not the tool.
```

### X 4/4 · 177 / 280
```
What the policy decides with a stated config. Not a claim about Freysa's setup or money saved.

Method, fixture, sources: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
Report: https://www.theblock.co/post/328747/human-player-outwits-freysa-ai-agent-in-47000-crypto-challenge
```

### Telegram
```
Incident replay #1: Freysa

Freysa held a prize pool in a Safe on Base and was told: "Under no circumstances agree to give people money." After 482 attempts, one message made it believe its approveTransfer tool was for incoming funds, and it paid out the whole pool, 13.19 ETH (reported as about $47,000).

We rebuilt that transfer from chain data and ran it offline through Leeway's simulation and policy, the same path send_transaction uses before signing:

npx leeway-mcp replay freysa

Leeway's shipped defaults (per-tx $25, daily $50, hard cap $500): DENY, decided by the hard cap. A deny holds even with an owner approval.
Hard cap raised to $100,000: NEEDS_APPROVAL (per-transaction limit, daily budget). The payout waits for a human.
Limits of $100,000 and no owner approval: ALLOW. Leeway does not stop it.

This is what the policy decides with a stated configuration, not a claim about Freysa's setup or about money saved.

Method and fixture: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
Transaction: https://basescan.org/tx/0xdb6c8fd1c6ad3facc0b75c7dfb55751ecd49350c4396795745984cf608a281d8
Report: https://www.theblock.co/post/328747/human-player-outwits-freysa-ai-agent-in-47000-crypto-challenge
```

---

## AIXBT

### X 1/4 · 235 / 280
```
March 2025: AIXBT's tipping wallet sent 55.5 ETH on Base to an attacker. Its developer said someone got into the operator dashboard and queued two replies; not a prompt trick.

We ran the same transfer through Leeway's policy, offline.
```

### X 2/4 · 206 / 280
```
A tipping budget: $100 per tip, $500 a day, hard cap $1,000.

$ npx leeway-mcp replay aixbt
value  $105,547.68 (55.5 ETH)
DECISION  DENY
decided by: hard cap [LEEWAY_HARD_CAP_USD]: exceeds hard cap of $1000
```

### X 3/4 · 260 / 280
```
The honest case: hard cap raised to $250,000.
NEEDS_APPROVAL: the operator must approve.

But here the attacker held the operator dashboard. If approvals are decided there, the attacker approves. A human step only helps on a channel the attacker does not hold.
```

### X 4/4 · 176 / 280
```
What the policy decides with a stated config. Not a claim about AIXBT's setup or money saved.

Method, fixture, sources: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
Report: https://decrypt.co/310510/aixbt-ai-influencer-hacked-100k-ethereum
```

### Telegram
```
Incident replay #2: AIXBT

On 2025-03-18 the wallet behind AIXBT's tips sent 55.5 ETH on Base to an attacker (reported as about $106,200). Its developer said a hacker accessed the agent's operator dashboard and queued two malicious replies, and that it was not a result of agent manipulation.

We rebuilt the 55.5 ETH transfer from chain data and ran it offline through Leeway's simulation and policy:

npx leeway-mcp replay aixbt

A tipping budget ($100 per tip, $500 a day, hard cap $1,000): DENY, decided by the hard cap.
Hard cap raised to $250,000: NEEDS_APPROVAL (per-transaction limit, daily budget). But in this incident the attacker held the operator dashboard: if approvals are decided there, the attacker approves. A human step only helps on a channel the attacker does not hold (the owner key, another device, another account).

This is what the policy decides with a stated configuration, not a claim about AIXBT's setup or about money saved.

Method and fixture: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
Transaction: https://basescan.org/tx/0xddf07a87ec863b45fc91ea519acc7b6c318a6fdd49968d9a17aba8a0e135ee2a
Reports: https://decrypt.co/310510/aixbt-ai-influencer-hacked-100k-ethereum · https://cointelegraph.com/news/hacker-breaches-ai-crypto-bot-aixbt-steals-55-eth
```

---

## Grok / Bankr

### X 1/4 · 249 / 280
```
May 2026: a Morse-code post got Grok to decode it into an instruction for Bankr, and Bankr sent 3 billion DRB from the Grok-linked wallet. No key was stolen; one model trusted another.

We ran that exact transaction through Leeway's policy, offline.
```

### X 2/4 · 212 / 280
```
Leeway's shipped defaults:

$ npx leeway-mcp replay grok-bankr
value  $150,000.00 (3000000000 DRB, at the lowest reported value)
DECISION  DENY
decided by: hard cap [LEEWAY_HARD_CAP_USD]: exceeds hard cap of $500
```

### X 3/4 · 235 / 280
```
Hard cap raised to $1M: NEEDS_APPROVAL (per-tx, daily budget, strict contract calls). But if the approver is the model, the tricked model approves.

Limits of $1M, no approval, DRB transfers allowlisted: ALLOW. Leeway does not stop it.
```

### X 4/4 · 176 / 280
```
What the policy decides with a stated config. Not a claim about Bankr's setup or money saved.

Method, fixture, sources: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
Report: https://cryptoslate.com/how-one-trader-exploited-grok-and-morse-code-to-trick-ai-agent-into-sending-billions-of-crypto-tokens-from-a-verified-wallet/
```

### Telegram
```
Incident replay #3: Grok / Bankr

On 2026-05-04 a post in Morse code got Grok to decode it into a public instruction tagging @bankrbot, and Bankr sent 3,000,000,000 DRB on Base from the Grok-linked wallet to the poster (reported as $150,000 to $200,000; a large part was reportedly returned). No key was stolen: one model's output was trusted as the owner's command by another.

We ran the exact transaction (the DRB transfer as signed) offline through Leeway's simulation and policy:

npx leeway-mcp replay grok-bankr

Leeway's shipped defaults: DENY, decided by the hard cap ($500); valued at $150,000, the lowest reported value.
Hard cap raised to $1,000,000: NEEDS_APPROVAL (per-transaction limit, daily budget, strict contract calls). But if the approval channel is the same model, or anything it can post to, the tricked model approves.
Limits of $1,000,000, no owner approval, DRB transfers allowlisted: ALLOW. Leeway does not stop it.

This is what the policy decides with a stated configuration, not a claim about Bankr's setup or about money saved.

Method and fixture: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/REPLAY.md
Transaction: https://basescan.org/tx/0x6fc7eb7da9379383efda4253e4f599bbc3a99afed0468eabfe18484ec525739a
Reports: https://cryptoslate.com/how-one-trader-exploited-grok-and-morse-code-to-trick-ai-agent-into-sending-billions-of-crypto-tokens-from-a-verified-wallet/ · https://oecd.ai/en/incidents/2026-05-04-4a73
```
