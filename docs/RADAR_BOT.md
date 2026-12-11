# Leeway Radar bot (hosted, paid by burning $LEEWAY)

> **Moved into Crew Pass (M4).** The hosted relay now runs inside the Crew Pass service on the official bot
> [@LeewayProBot](telegram/BOT.md) as `/alerts` (`community/crew/lib/alerts.mjs`, `community/crew/README.md`):
> **crew members get it included**, and everyone else keeps the burn-to-pay path described below, as `/alerts plans`,
> `/alerts pay` and `/alerts verify <tx>` (same plans file, same payment codes and checks, same webhook format, limits
> and privacy rules). The webhook URL is `https://leeway.icu/api/crew/hook/<feed id>`. This standalone bot
> (`community/radar-bot`) is not deployed as a hosted service; it stays MIT so anyone can run their own relay for free.

**Status: coming soon.** The code is here and tested. Nothing is on sale: `community/radar-bot/plans.json` has no price
and its launch switch is off (`"launched": false`), so both the `/alerts` relay and this bot accept no payment and say
"launching soon". Do not burn anything for it until a price is set, the switch is on and the launch is announced on
leeway.icu and @leewaymcp.

**The launch switch.** `plans.json` has two top-level fields besides the prices:

- `"launched"`: nothing is sold while it is `false`, even with prices set. Turning it off after a launch stops new
  payment codes at once; codes already issued keep the price they were issued at and stay claimable until their window
  ends, so nobody who already burned is refused.
- `"hostedBy"`: the one service that sells from this file, `"crew"` (@LeewayProBot `/alerts`, the default) or
  `"radar-bot"` (this standalone bot, for a self-hosted copy). Each service keeps its own used-transaction record, so
  only one may sell: then one burn can never pay twice. A standalone bot started on the shipped file answers that the
  relay is sold in @LeewayProBot and takes no payment.

Both services re-read `plans.json` when it changes: flipping the switch or a price needs no restart. A file that stops
parsing after an edit closes sales (and is logged) until it is fixed; a file that does not parse at start stops the
service. In @LeewayProBot the Radar switch is separate from the Crew Pass launch switch: with Radar on and Crew Pass not
launched yet, `/alerts` (and `/privacy`, `/delete`) answer everyone and the rest of Crew Pass still says "coming soon".

**Not an investment.** A burn pays for a service. It earns nothing, gives no share of anything and says nothing about the
token's price. The bot says so next to every price.

The Radar bot is a Telegram bot that relays your leeway-mcp server's alerts to your chat. It is the first hosted
service paid in $LEEWAY, and every payment is a burn: the price goes straight to `0x…dEaD`, where it shows on the
public burn ledger like any other burn.

**You don't need it.** leeway-mcp is free and MIT-licensed, and it can already message you on Telegram with your own
bot (`LEEWAY_TELEGRAM_BOT_TOKEN`, `LEEWAY_TELEGRAM_CHAT_ID`). The hosted bot is for people who don't want to create and
run a bot of their own. The bot's code (`community/radar-bot/`) is MIT too, so anyone can run their own copy for free.

## How it works

```
your leeway-mcp server ──signed webhook──▶ Radar bot (leeway.icu VPS) ──▶ your Telegram chat
        (your keys, your ledger)              (relays text only)
```

1. `/plans` shows the plans and their prices in $LEEWAY.
2. `/pay` gives you a payment code and the exact amount to burn.
3. You burn that amount of $LEEWAY to `0x000000000000000000000000000000000000dEaD` from any wallet on Robinhood Chain.
4. `/verify <tx hash>` checks the burn on chain and starts or extends your subscription.
5. `/connect` gives you a webhook URL and a secret. Put them in your server's environment.
6. Your server posts its alerts. The bot checks the signature and sends the text to you.

Other commands: `/status` shows your subscription end, your feed and any open payment codes. `/disconnect` deletes your
feed and any queued alert text. `/start` and `/help` explain the bot.

## Payment

### What is checked (`community/payments/verify-burn.mjs`)

A payment is accepted only if all of these hold:

- The transaction receipt exists on Robinhood Chain (chain ID 4663) and its status is success. A reverted transaction
  burned nothing.
- The transaction has a `Transfer` event of the $LEEWAY token `0x5be29ba60b02e87e50c50b7a75b28cba204ab986` to
  `0x…dEaD`. Several such events in one transaction are added up. A burn of another token, or $LEEWAY sent anywhere
  else, is refused.
- The amount burned is at least the plan price.
- The transaction has at least 20 confirmations (`payment.minConfirmations`) and, where the RPC reports one, its block
  is at or below the chain's `safe` block; the receipt's block must still be the block at that height (a receipt from a
  reorganised-out block is refused). If not, try again a minute later. Nothing is used up by an early try.
- No burn in the transaction comes from `0x0` (a mint straight to `0x…dEaD` moves nothing out of a wallet).
- The block is at most 8 days old (`payment.maxTxAgeDays`), and never "too old" while the code it carries can still be
  claimed: each code carries its own claim window, so a later change of the configured maximum cannot refuse a burn
  made for a code that was issued with a longer window.
- The transaction has never been accepted before. Accepted transactions go into an append-only file
  (`used-txs.jsonl`) and are refused forever after, for everyone.
- The amount carries your payment code (see below), and the burn was mined after the code was issued and before it
  expired.
- The amount is at least the price **your code was issued at**. A code keeps its price, period and maximum periods, so
  if the owner changes a price, or takes a plan off sale, after you got your code, a burn made for that code is still
  accepted at that price until its window ends. `/pay` after a price change gives a new code with the new price.
- The log is a real ERC-20 `Transfer` (3 topics, a 32-byte amount). The payer addresses of the burn are shown in the
  reply and kept in the payment record. In v1 the payer is not required to match anything: the code is what binds the
  burn to you (below).

The same checks run from the command line, read-only:
`node community/payments/verify-burn.mjs <tx> --min 1000 --code 004217`.

### How a burn is tied to you: the payment code

`/pay` gives you a random 6-digit code. You burn **exactly** the price plus the code in the 6 decimals after the
point. For example, with code `004217` you burn the plan price followed by `.004217` $LEEWAY (price `N` → `N.004217`).

- **Unique.** No two codes that can still be claimed are the same, and a used code is not handed out again until its
  claim window has ended, so a second burn with a used code (a repeat or a wallet retry) can't be claimed by someone else.
- **Bound to time.** You must burn within 24 hours of getting the code (`payment.codeTtlHours`). You can verify for 7
  more days after that (`payment.claimGraceDays`). A burn mined before the code was issued never matches it (5 seconds
  of clock difference are allowed, no more), so an old burn on chain cannot be claimed by someone who gets the same code
  later. A code never ends in 0, so an amount a wallet rounded to fewer decimals cannot match someone else's code. After
  `/delete` the code's digits stay reserved, linked to nobody, until its claim window ends.
- **Bound to you.** A burn counts only for the Telegram user who holds the code it carries. Anyone can see your
  transaction on chain, but if they `/verify` it, it is refused: it carries your code, not theirs.
- **Used once.** The first accepted `/verify` of a transaction uses it up.
- **Several periods.** Burning a multiple of the price plus the same code buys several periods (up to the plan's
  `maxPeriodsPerPayment`). Each payment extends your subscription from its current end, so you never lose time you
  already paid for.

**Why codes and not wallet signatures?** We also considered having you prove you own a wallet with a signed message,
and then accepting burns from that wallet. That needs a signing step, a nonce flow and support for wallets that can't
sign messages, and it ties your Telegram account to a wallet address in our data. The code works from any wallet that
can send a token amount with decimals. It keeps no wallet-to-Telegram link beyond the payment record, and it is as
safe: a code is unique, single-use, limited in time, and only works for the person who was given it.
`verifyBurn({ from })` still supports the wallet check if we ever need it.

What to watch for: some wallets round amounts. Check that the amount your wallet shows before you confirm matches the
bot's amount exactly, all 6 decimals (`/alerts pay` says so too). If the code digits don't match, `/verify` refuses the
burn, and a burn can't be undone.

Payment instructions only ever come from `/alerts pay` in your own chat with the bot. A relayed message (an approval
request whose text comes from a merchant) never asks you to pay or burn anything: the bot shortens every full address in
relayed text and says so under it.

### A burn that was not accepted

The reply says why (wrong code digits, too small, outside the code's window) and what to do: keep the transaction hash
and write to the Leeway team in the community chat (https://t.me/leewaymcp). The team never DMs first and never asks for
a key or a seed phrase. The owner checks the burn read-only:

```sh
node community/payments/verify-burn.mjs <tx> --min <price in tokens> --code <the user's code>   # read-only, marks nothing used
```

and, when the burn is real and was meant for the service, gives the days by hand: `/alerts grant <telegram id> <days>`
(recorded in the payment ledger as a grant). This is a goodwill step, not a refund: the tokens stay burned.

### Prices

The options the owner can choose from (token amounts only, with the burn mechanics and the trade-offs) are in
[RADAR_BOT-PRICING.md](RADAR_BOT-PRICING.md).

- Prices are in $LEEWAY, a whole number per period, set in `community/radar-bot/plans.json`. While `priceTokens` is
  `null`, the plan says "launching soon" and no payment is accepted.
- **No USD estimate.** $LEEWAY trades on the Pons launchpad on Robinhood Chain, in one thin pool whose spot price can
  move within a block. That isn't a reliable price, so the bot shows none. We'll show one only if a price that is hard
  to manipulate (for example a TWAP oracle) appears on chain.
- **USDC: planned.** Paying in USDC is planned so that nobody needs the token to use the hosted bot. It is not built
  yet. USDC payments, when they come, will not be used to buy back $LEEWAY.

### Refunds

**There are no refunds in v1.** A burn sends tokens to an address no one controls, so we can't return them. That also
holds when:

- the amount is wrong, or burned to the wrong address;
- the code is missing, or expired before you burned;
- you burned more periods than `maxPeriodsPerPayment` allows (the extra is burned but buys nothing; the reply says how
  many periods were credited);
- you stop using the bot before your period ends;
- the service has an outage.

If the service shuts down for good, we will say so in advance on leeway.icu and @leewaymcp. The code stays MIT, so you
can run your own copy.

## Privacy

What the bot stores (in `community/radar-bot/data/` on the server, never published, never committed):

| File | Contents | Kept |
|---|---|---|
| `subscriptions.jsonl` | Append-only, hash-chained: Telegram user id, chat id, plan, tx hash, amount, payer address, period start and end | For the life of the service (it is the payment record) |
| `used-txs.jsonl` | Append-only: tx hash, amount, payer address, Telegram user id, plan | Same |
| `codes.json` | Payment codes, who holds them, and when they were issued and expire | Until the claim window ends (about 8 days) |
| `feeds.json` | Per feed: a random feed id, a random salt, your Telegram user id and chat id, and when it was created | Until `/disconnect` or the next `/connect` |
| `outbox.json` | Alert text your server sent that hasn't reached Telegram yet, plus SHA-256 hashes of received bodies (to refuse replays) | Text is deleted as soon as Telegram accepts it, and never kept longer than 7 days. Hashes are kept 7 days |
| `state.json` | The Telegram polling offset | Always |

What it **never** has: your keys, your wallet or anything that can sign or move funds, your policy, your ledger, your
server's address, and your webhook secret.

- **Alert text only.** The bot stores only text your own server chose to send it, kept at most 7 days. Spend radar
  messages are designed to carry only checked ledger fields (counterparty, amounts, chain, tool, asset symbol, method
  selector, URL key, ledger seq numbers), never a URL, memo, key or token.
- **Your webhook secret is not stored.** It is computed as HMAC-SHA256 of the bot's master key (`RADAR_BOT_FEED_KEY`,
  set in the environment only) over your feed id and a random salt. A stolen data directory without that key can't sign
  anything. (Storing only a hash of the secret wouldn't work: checking an HMAC signature needs the key itself.)
  Telegram keeps the `/connect` message in your chat history, so delete it after you copy the secret.
- **Relay only.** The bot can't approve, deny or change anything on your server. If you forward approval requests to
  it, it shows them, and you still decide on your own server.
- **Logs.** The bot logs errors and counts, never alert text, payment codes or the bot token.

## Connecting your server (integration)

leeway-mcp already has a signed webhook: `LEEWAY_APPROVAL_WEBHOOK` and `LEEWAY_APPROVAL_WEBHOOK_SECRET`, which add the
header `X-Leeway-Signature: sha256=<hex HMAC-SHA256(secret, raw body)>`. The bot accepts exactly that format, so no
server change is needed. `/connect` prints these two lines:

```
LEEWAY_APPROVAL_WEBHOOK=https://<radar bot host>/hook/<your feed id>
LEEWAY_APPROVAL_WEBHOOK_SECRET=<your secret>
```

Add them to your server's environment, or to `~/.leeway-mcp/config.env`, and restart the server.

Bodies the bot accepts. It switches on `type`:

| `type` | Sent by | Accepted when |
|---|---|---|
| `approval_requested` | leeway-mcp today, when an action is parked for you | `approval.expires_at` is in the future and less than 7 days away |
| `radar_alert` | Spend radar (in leeway-mcp since 0.9.0, `LEEWAY_RADAR=1`), body `{"type":"radar_alert","alert":{rule, severity, title, detail, seqs, at, paused_until}}` | `alert.at` is within the last 24 hours |
| `radar_digest` | Spend radar's optional daily digest | `day` is today or yesterday (UTC) |

The bot relays approval requests (a message for each payment your agent parks for you; you approve or deny it on your
own server) and, when Spend radar is on in your server (`LEEWAY_RADAR=1`), the same webhook also carries its alerts
and digest. Nothing changes on the bot's side.

Responses: `202` queued; `401` unknown feed or bad signature (the same answer for both); `402` subscription not
active; `409` exact replay; `400` or `422` bad, unknown or stale body; `413` body over 16 KB; `429` rate limited.
Your server never retries, and a slow or broken webhook never blocks it.

Things to know:

- **One webhook per server.** `LEEWAY_APPROVAL_WEBHOOK` takes one URL. If you already point it at Zapier, Make or n8n,
  choose one, or forward from your receiver to the bot with the same body and a signature made with your bot secret.
- **Replays.** The signed body carries no timestamp, so the bot refuses an exact copy of a body it has received in the
  last 7 days. Every accepted body must also be fresh (see the table), and every freshness window is shorter than 7
  days, so an old body can never be replayed.
- **Test it.** Sign a `radar_alert` with the current time in `at` and POST it with curl. A `202` means it's queued.

## Rate limits

| What | Limit |
|---|---|
| Telegram commands | 5 per minute per user, then one warning, then silence |
| `/verify` (each one reads the chain) | 6 per 10 minutes per user |
| Open payment codes | 3 per user |
| Webhook, before the signature check | 120 per minute per network (IPv4 /24, IPv6 /64), checked on the headers before the body is read; a network that sends 30 bad signatures a minute is refused (3 during a global flood of bad signatures). There is no global cap, so junk can never block other subscribers |
| Webhook connections | at most 256 open at once; a declared body over 16 KB is refused before it is read |
| Webhook, per feed | 10 per minute and 60 per hour, at most 50 undelivered messages queued |
| Body size | 16 KB |

Spend radar sends at most 10 alerts an hour by default (`LEEWAY_RADAR_MAX_ALERTS_PER_HOUR`), which fits these limits.

## Running it (owner runbook)

```
cd community && npm ci
RADAR_BOT_TOKEN=<from @BotFather> \
RADAR_BOT_FEED_KEY=$(openssl rand -hex 32) \
RADAR_BOT_PUBLIC_URL=https://radar.leeway.icu \
RADAR_BOT_OWNER_ID=<your Telegram user id> \
RADAR_BOT_TRUST_PROXY=1 \
node radar-bot/bot.mjs
```

- `RADAR_BOT_TOKEN` and `RADAR_BOT_FEED_KEY` come from the environment only. They are never logged or written to disk.
  Keep `RADAR_BOT_FEED_KEY` stable. Changing it revokes every feed: each subscriber has to run `/connect` again.
- The webhook listens on `127.0.0.1:8787` (`RADAR_BOT_HOST`, `RADAR_BOT_PORT`). Put it behind the edge Caddy with
  HTTPS, for example a site `radar.leeway.icu { reverse_proxy 127.0.0.1:8787 }`. Set `RADAR_BOT_TRUST_PROXY=1` only
  behind that proxy, so the per-network limit uses the client address.
- The hosted relay that Leeway runs is the `/alerts` command of @LeewayProBot (the Crew Pass service, deploy notes in
  [OPS-DEPLOY.md](OPS-DEPLOY.md)). This runbook is for a self-hosted copy: set `"hostedBy": "radar-bot"` in your copy of
  `plans.json` if your copy sells anything.
- Run a single process per data directory: the used-tx check is atomic within one process.
- On start, the bot verifies the hash chain of `subscriptions.jsonl` and refuses to run if it was edited. If it crashed
  after a payment was recorded as used but before the subscription was written, the bot finishes that write.
- `/grant <telegram user id> <days>` (owner only) adds days for beta testers. Grants are recorded in the ledger as
  `type: grant`.
- Back up `community/radar-bot/data/`: it holds the payment record.
- Tests (offline, with fake Telegram and a fake chain): `cd community && npm run test:payments && npm run test:radar-bot`,
  and for the `/alerts` relay `npm run test:crew-m45`.

## Owner decisions before launch

- [ ] Prices in `plans.json` (`priceTokens` per plan), and which plans to offer: options in
      [RADAR_BOT-PRICING.md](RADAR_BOT-PRICING.md). A price can be committed with `"launched": false`; the site shows it
      only once the switch is on, in the same commit as the Radar item on `site/token.html` (CI checks both).
- [ ] The go to flip `"launched": true` (the launch itself), after the Crew Pass service polls @LeewayProBot.
- [ ] `CREW_ALERTS_FEED_KEY` and `CREW_LEDGER_KEY` in the Crew Pass service's environment (generated on the server, kept
      in the owner's password manager). The standalone bot's `RADAR_BOT_FEED_KEY` is only for a self-hosted copy.
- [ ] A free tier or trial (by `/grant`, or a free plan) to check demand before charging, as the token research suggests.
- [ ] When to build USDC payments.
- [ ] Whether to add a separate `LEEWAY_RADAR_WEBHOOK` setting to leeway-mcp, so the bot doesn't use up the approval
      webhook slot.
- [ ] Announce the burns that pay for the bot: they already appear on the burn ledger like any other burn.
