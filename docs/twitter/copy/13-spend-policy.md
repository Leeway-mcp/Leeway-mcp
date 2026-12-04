# 13 · Spend policy (budget, not your wallet)

Creative: creatives/policy/leeway-policy-1x1.mp4 (14.5 s, 1:1) · static creatives/policy/leeway-policy.png

## Short (X)
Your AI agent asks to spend. Leeway decides where it goes.

$0.40 paywall → allow
$40 transfer → asks you on Telegram
$620 swap → denied, over the hard cap
$5 to a flagged address → denied

A budget for your agent, not your wallet.
leeway.icu

## Long (X Premium)
Giving an AI agent a wallet is easy. Giving it limits is the hard part.

Every spend in Leeway goes through policy_check before anything is signed. Three outcomes, no exceptions:

ALLOW: micro-payments up to $1 go through with no prompt (think x402 paywalls)
ASK OWNER: over $25 per transaction, over the $50 daily budget, or by default anything over $1 waits for your tap in Telegram, valid 15 minutes
DENY: over the $500 hard cap, on your denylist, or to a counterparty flagged as malicious is never signed

Every number is an env var. Change the limits, keep the rule: the agent never signs past them.

Open-source MCP server for Claude, Cursor and any agent.
leeway.icu

## Telegram
Your agent asks to spend. The policy decides where it goes 🛡

✅ ALLOW: micro-payments up to $1, no prompt
🟡 ASK OWNER: over $25 per tx, over $50 a day, or anything over $1 by default → Approve / Deny in Telegram
⛔️ DENY: over the $500 hard cap, denylist, or a flagged counterparty

All limits are configurable. The agent never signs past them.
Open source · leeway.icu

## Claim → source
| Claim | Source |
|---|---|
| $1 micro / $25 per tx / $50 daily / $500 hard cap defaults | server/src/policy.js:11-14, README env table |
| Require approval for non-micro spends by default | policy.js:63, LEEWAY_REQUIRE_APPROVAL=true |
| Reason strings on lanes | policy.js:51-63 (verbatim) |
| Flagged counterparty via address check | tools.js:153-161 (GoPlus) |
| Telegram approve/deny, 15 min TTL | telegram.js, LEEWAY_APPROVAL_TTL_MIN=15 |
| Spends shown are examples | label on creative |
