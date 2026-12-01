# Post 11 · Token X-ray (scan_token) · motion `creatives/xray/leeway-xray-1x1.mp4` (13.5 s) + static `creatives/xray/leeway-xray-poster.png`

Pillar: mechanics / risk engine. A gold scanner beam passes over a new token, its contract shows through like an X-ray, red flags pop out with their real point weights, the gauge sweeps to 93/100, BUY BLOCKED lands on the coin.
Flags and weights are the real scoring in server/src/onchain.js (scoreToken); the token is an example.

## X · main post (video or static)
```
$NEW is up 840% today. Your agent wants in.

Leeway X-rays it first:
🔴 honeypot: tokens can't be sold (+60)
🔴 12% sell tax (+15)
🟠 owner can blacklist wallets (+10)
🟠 upgradeable proxy (+8)

Risk 93/100. Dangerous: do not buy.
Swap blocked before a cent moves.
```

## X · reply
```
scan_token checks honeypots, hidden taxes, mint and blacklist functions, proxies, holder concentration and LP lock, and returns one 0-100 score. swap_quote and execute_swap run it automatically.

No API key. Open source: github.com/Leeway-mcp/Leeway-mcp
```

## Telegram
```
<b>Before your agent buys, Leeway X-rays the token 🩻</b>

A new token is up 840% today. Your agent wants in. Leeway scans it first:

🔴 <b>Honeypot</b>: tokens can't be sold (+60)
🔴 <b>High tax</b>: 12% on every sell (+15)
🟠 <b>Blacklist function</b>: owner can block wallets (+10)
🟠 <b>Upgradeable proxy</b>: code can be swapped later (+8)

<blockquote>Risk 93/100 · DANGEROUS: do not buy · swap blocked</blockquote>

One 0–100 score, run automatically before every swap. No API key.
```
Button: "🩻 How scoring works" → https://github.com/Leeway-mcp/Leeway-mcp/blob/main/server/src/onchain.js

## Claim → source
| Claim | Source |
|---|---|
| honeypot +60, high tax +15 (>10%), blacklist +10, proxy +8 | onchain.js scoreToken |
| ≥60 → "DANGEROUS: do not buy" | onchain.js scoreToken verdict |
| checks list (honeypot, taxes, mint, blacklist, proxy, holders, LP lock) | README scan_token, onchain.js |
| swap_quote / execute_swap run token risk | README swap_quote, onchain.js token_risk check |
| no API key | README "No API keys needed" |
| $NEW, +840%, 0x7d3a…6a7b | example values |
