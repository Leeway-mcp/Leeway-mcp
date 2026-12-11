# Radar bot pricing options (owner decision)

**Status: no price is set and the launch switch is off.** `community/radar-bot/plans.json` has `"priceTokens": null`
for every plan and `"launched": false`, so the relay (@LeewayProBot `/alerts`, `"hostedBy": "crew"`) answers
"launching soon", issues no payment code and accepts no payment. This page lays out three options so the owner
can pick one. **The owner chooses; nothing here is a commitment, and no option is live until the owner sets it and
announces it.**

Prices are expressed **only as $LEEWAY token amounts per 30 days of alerts**. This page quotes no USD figure and no
token price, and the bot shows none (docs/RADAR_BOT.md, "Prices": the only market is one thin launchpad pool whose
spot price can move within a block).

**Not an investment.** Whatever the price, a burn pays for a service. It earns nothing, gives no share of anything and
promises nothing about the token's price; the bot says so next to every price. Burned tokens leave circulation, and that
is all a burn does.

## How every payment burns (all options)

The mechanics are the same whatever the price:

1. `/pay` gives the subscriber a one-time 6-digit code and the exact amount: the plan price followed by the code in the
   6 decimals after the point (price `N` and code `004217` → burn `N.004217` $LEEWAY).
2. The subscriber sends that amount of $LEEWAY (`0x5be29ba60b02e87e50c50b7a75b28cba204ab986`, Robinhood Chain, chain
   ID 4663) to `0x000000000000000000000000000000000000dEaD`, from any wallet. Nobody holds a key to that address: the
   tokens are out of circulation for good. The team receives nothing.
3. `/verify <tx>` checks it on chain (`community/payments/verify-burn.mjs`): the receipt succeeded; it holds an ERC-20
   `Transfer` of $LEEWAY to `0x…dEaD` (other tokens and other destinations are refused); the amount is at least the
   price the code was issued at and carries the subscriber's code; the burn was mined inside the code's window; it has
   20 confirmations; and the transaction was never accepted before (an append-only `used-txs.jsonl`, for everyone,
   forever). The payer addresses are shown and recorded.
4. A multiple of the price plus the same code buys several periods (up to `maxPeriodsPerPayment`), stacked after the
   current end.
5. **Anyone can verify it:** every payment is an ordinary transfer to `0x…dEaD`. It shows in the token's transfer list
   on [Blockscout](https://robinhoodchain.blockscout.com/token/0x5be29ba60b02e87e50c50b7a75b28cba204ab986) and in the
   burn ledger on leeway.icu (`community/burns/snapshot.mjs` counts every transfer to `0x…dEaD`, these included), and
   `node community/payments/verify-burn.mjs <tx> --min <price>` re-checks a single payment read-only.

No refunds (a burn cannot be returned), no USD estimate, no buyback. Paying in USDC is planned so that nobody needs
the token to use the hosted bot; it is not built.

## The options

Total supply is 1,000,000,000 $LEEWAY; 57,385,749 had been burned in 16 burns at the last committed snapshot
(`site/token/burns.json`, 2026-12-06). "Burned per year" assumes every subscriber renews for 12 periods; it is
arithmetic on the price, not a forecast of demand.

| | Option A: low barrier | Option B: middle | Option C: few, committed users |
|---|---|---|---|
| `month` plan, `priceTokens` | **50,000** per 30 days | **250,000** per 30 days | **1,000,000** per 30 days |
| `year` plan, `priceTokens` (10 × month) | 500,000 per 365 days | 2,500,000 per 365 days | 10,000,000 per 365 days |
| Burned per year, 10 subscribers | 6,000,000 (0.6% of supply) | 30,000,000 (3%) | 120,000,000 (12%) |
| Burned per year, 100 subscribers | 60,000,000 (6%) | 300,000,000 (30%) | 1,200,000,000 (more than the supply: not reachable) |
| Amount a subscriber types | `50000.004217` | `250000.004217` | `1000000.004217` |

### Option A: 50,000 per 30 days

- **For:** the lowest barrier for people who already hold some $LEEWAY or buy a little to try the bot; most likely to
  get real subscribers and a steady stream of small public burns, which is the visible point of pay-to-burn.
- **Against:** each burn is small, so the burn ledger moves slowly; since the price is in tokens, the cost in other
  currencies follows the token's market value up or down, so the price may need a review later.

### Option B: 250,000 per 30 days

- **For:** fewer, larger burns; each payment is a visible event on the burn ledger; still within reach of an active
  holder.
- **Against:** a newcomer who holds no $LEEWAY must buy it in one thin pool first, which moves that pool for them;
  fewer people will try it, so demand is harder to read.

### Option C: 1,000,000 per 30 days

- **For:** only people who really want the hosted bot pay; the fewest subscribers to support; each payment is a large,
  public burn.
- **Against:** expensive in token terms for a convenience (leeway-mcp can already message the owner's own Telegram
  bot for free, and the bot's code is MIT); likely very few or no subscribers, so the service may burn little in total.

### Trade-offs that hold for every option

- **The cost floats.** A price in tokens means the subscriber's cost moves with the token's market value. Expect to
  review the price from time to time. A change is safe for people who already paid or already burned: a payment code
  keeps the price it was issued at (`priceWei` in `codes.json`), so a burn made before a change is honoured at its own
  price, and a plan taken off sale still honours codes issued before.
- **Thin market.** Buying the token to pay moves its only pool. Big prices make that worse for the buyer.
- **No refunds and exact amounts.** Some wallets round amounts; a wrong code digit makes the burn unclaimable. Larger
  prices mean larger mistakes.
- **It is optional by design.** The free path (your own Telegram bot, or your own copy of this bot) stays documented,
  so the price cannot be a gate on Leeway itself.
- **A trial is separate from the price.** `/grant <telegram user id> <days>` (owner only, recorded in the ledger)
  gives early testers free days without any burn, whatever option is chosen.

## How the price is set

1. Edit `community/radar-bot/plans.json` (keep `"launched": false` and `"hostedBy": "crew"` for now; whole tokens only: `priceTokens` must be a whole number from 1 to 15 digits;
   the 6 decimals below the token carry the payment code). For Option A:

   ```json
   "plans": [
     { "id": "month", "name": "Radar, 30 days", "periodDays": 30, "priceTokens": 50000, "maxPeriodsPerPayment": 12 },
     { "id": "year", "name": "Radar, 365 days", "periodDays": 365, "priceTokens": 500000, "maxPeriodsPerPayment": 2 }
   ]
   ```

   Option B: `250000` / `2500000`. Option C: `1000000` / `10000000`. A plan can stay `null` (for example, only sell
   `month` at first).
2. Keep `payment.maxTxAgeDays` at 8 or more with the default 24-hour code and 7-day claim grace: the bot refuses to
   start if a burn verified late in its claim window could be refused as too old.
3. Run the tests: `cd community && npm run test:payments && npm run test:radar-bot && npm run test:crew-m45`.
   This commit can ship on its own: with the switch off nothing is shown or sold, and CI keeps the site saying "takes no
   payment".
4. **The launch** (the owner's go, together with the announcement): set `"launched": true`, and in the same commit
   replace "not on sale yet, so it takes no payment" in the Radar item of `site/token.html` with the price(s) as
   `50,000 $LEEWAY per 30 days` (the format CI looks for), and update the status lines of `docs/RADAR_BOT.md`. CI
   (`server/scripts/check-site-claims.mjs`) fails while `plans.json` and `token.html` disagree.
5. No restart: the Crew Pass service re-reads `plans.json` when the checkout it runs from changes (after
   [OPS-DEPLOY.md](OPS-DEPLOY.md) C9 that is the auto-pulled main checkout; before it, pull the service's own checkout).
   Then announce on leeway.icu and @leewaymcp. Until the announcement, nobody should burn.

To pause sales later, set `"launched": false` (or a plan back to `null`): no new code is issued, and codes already
issued keep their price and stay claimable until their window ends.
