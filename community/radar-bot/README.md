# Leeway Radar bot

The hosted Telegram relay for leeway-mcp alerts, paid by burning $LEEWAY. **Coming soon:** every price in `plans.json`
is `null`, so the bot answers "launching soon" and accepts no payment.

Full design, privacy, payment, the no-refunds policy and the owner runbook: [docs/RADAR_BOT.md](../../docs/RADAR_BOT.md).

```
community/radar-bot/
  bot.mjs              Telegram commands + signed webhook endpoint (node radar-bot/bot.mjs)
  lib.mjs              plans config, feed secrets, webhook checks and message rendering
  plans.json           prices in $LEEWAY (null = launching soon), payment windows
  test/radar-bot.test.mjs
community/payments/
  verify-burn.mjs      verifies a $LEEWAY burn payment on Robinhood Chain (also a read-only CLI)
  test/verify-burn.test.mjs
```

Tests (offline, with fake Telegram and a fake chain): `cd community && npm run test:payments && npm run test:radar-bot`.
