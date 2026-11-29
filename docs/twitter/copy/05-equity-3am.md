# Post 05 · 3:12 AM, your agent wants Tesla (4-image carousel `creatives/equity-3am/leeway-equity-1..4.png`)

Pillar: unique capability (Equity Rails). Format: 4-image story, swipe. Upload in order 1 → 4.

## Main post (short)
```
3:12 AM. Your AI agent wants to buy $250 of Tesla.

Tokenized stocks trade 24/7. The real exchange doesn't.

Before it buys, Leeway checks:
· is the token priced like the real share?
· is the market even open?
· is this over your cap?

If the answer is wrong, it doesn't buy. 🧵→
```

## Reply
```
Equity Rails in Leeway MCP:

· Parity Guard: blocks buys when a tokenized share trades above the real stock
· NYSE hours, holidays and early closes
· per-trade and per-ticker caps, a human in Telegram above them
· only verified 1:1 xStocks and Ondo tokens: TSLA, AAPL, NVDA, SPY

Open source: github.com/Leeway-mcp/Leeway-mcp
```

## Long version (Premium)
```
3:12 AM. Your AI agent wants to buy $250 of Tesla.

Tokenized stocks trade 24/7. The exchange that sets the real price doesn't. That gap is where agents lose money.

So before it buys, Leeway runs Equity Rails:

1 · Parity Guard
Compares the on-chain token with the real share. If TSLAx trades above TSLA beyond your band, the buy is blocked. Paying a premium isn't a trade, it's a tax.

2 · Market hours
Knows the NYSE session, holidays and early closes. Flags off-hours buys, or blocks them if you allow regular hours only.

3 · Your caps
Per-trade cap, per-ticker position cap. Over the line? It waits for your tap in Telegram.

4 · Only real shares
Verified 1:1 xStocks and Ondo tokens for TSLA, AAPL, NVDA, SPY, addresses checked on-chain. Leveraged or unknown tokens are denied.

Give your agents leeway, not a private key.
```

## Claim → source
| Claim | Source |
|---|---|
| Parity band default ±0.5%, ABOVE_BAND blocks buys | server/src/equities.js parityCheck, equityGuard |
| Market hours: warn by default, fail with LEEWAY_EQ_MARKET_HOURS_ONLY | equities.js equityGuard |
| Per-trade cap $100 → needs a human; position cap $500 | equities.js (LEEWAY_EQ_MAX_TRADE_USD / _MAX_POSITION_USD defaults) |
| TSLAx/TSLAon, AAPL, NVDA, SPY registry, verified on-chain | equities.js registry comment |
| Leveraged / unknown (TSLL) denied | server/test/equities.js |
| +1.8% premium, $250 trade | example values, labelled on the images |
