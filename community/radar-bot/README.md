# Leeway Radar bot

The hosted Telegram relay for leeway-mcp alerts, paid by burning $LEEWAY. **Coming soon:** every price in `plans.json`
is `null` and its launch switch is off (`"launched": false`), so nothing is sold. `"hostedBy"` names the one service
that sells from the file (`"crew"`: @LeewayProBot `/alerts`); this standalone bot sells only in a copy that says
`"radar-bot"`.

Full design, privacy, payment, the no-refunds policy and the owner runbook: [docs/RADAR_BOT.md](../../docs/RADAR_BOT.md).

**The hosted relay moved into Crew Pass (M4):** `@LeewayProBot` `/alerts` in `community/crew` (crew members included,
non-members pay by burn with `/alerts plans|pay|verify`). It reuses this folder's `lib.mjs` (feed secrets, signature
and body checks, rendering) and `plans.json`. This bot stays as the free, self-hosted MIT relay.

```
community/radar-bot/
  bot.mjs              Telegram commands + signed webhook endpoint (node radar-bot/bot.mjs)
  lib.mjs              plans config, feed secrets, webhook checks and message rendering
  plans.json           prices in $LEEWAY (null = launching soon), the launch switch, the one seller, payment windows
  test/radar-bot.test.mjs
community/payments/
  verify-burn.mjs      verifies a $LEEWAY burn payment on Robinhood Chain (also a read-only CLI)
  test/verify-burn.test.mjs
```

Tests (offline, with fake Telegram and a fake chain): `cd community && npm run test:payments && npm run test:radar-bot`.
