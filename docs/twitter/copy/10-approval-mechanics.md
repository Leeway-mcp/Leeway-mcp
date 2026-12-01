# Post 10 · Approval mechanics (video `creatives/approval-seal/leeway-approval-16x9.mp4`, 18.5 s)

Pillar: mechanics / security model. Left: Telegram approval on a phone, owner taps Approve, action executes. Right: approvals.js log; the agent then tries to replay, change params, use an expired approval, and a stranger taps Approve: every attempt denied with the real error text.
Poster: `creatives/approval-seal/poster-approval.jpg`. Telegram: posted 2026-11-30 (message 8).

## X · main post
```
Your AI agent asks to spend $150. You tap Approve.

Then it tries to cheat:
✗ replay the same approval → already used
✗ swap the amount to 5 ETH → granted for different parameters
✗ use one from 16 min ago → expired
✗ someone else taps Approve → not authorised

One tap. One exact action.
```

## X · reply
```
How: every approval is a SHA-256 of the exact action parameters, single-use, expires in 15 minutes, and only your Telegram chat can press the button.

The whole thing is ~80 lines you can read:
github.com/Leeway-mcp/Leeway-mcp/blob/main/server/src/approvals.js
```

## Claim → source
| Claim | Source |
|---|---|
| SHA-256 of exact params | server/src/approvals.js hashParams |
| single use ("was already used") | approvals.js consume |
| different params ("was granted for different parameters") | approvals.js consume |
| 15 min TTL ("is expired") | approvals.js TTL_MIN default 15 |
| only owner chat ("Not authorised") | server/src/telegram.js callback check |
| $150 vs per-tx $100, hashes 9f3c…/41b7… | example values |
