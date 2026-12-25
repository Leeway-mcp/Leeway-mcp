# Leeway Week: the weekly owner digest

Once a week, one message in your Telegram owner chat: what your agent spent, what was held for you, what the policy refused and why, the STOPs, anything the spend radar found unusual, and whether the ledger verifies. Off by default.

```
LEEWAY_TELEGRAM_DIGEST=weekly           # off by default
LEEWAY_TELEGRAM_DIGEST_DAY=mon          # mon … sun (default mon)
LEEWAY_TELEGRAM_DIGEST_UTC_HOUR=9       # 0 … 23, UTC (default 9)
LEEWAY_MINIAPP_URL=https://t.me/<bot>/<app>   # optional: the "Open in app" button
```

It needs the Telegram owner chat you already use for approvals (`LEEWAY_TELEGRAM_BOT_TOKEN`, `LEEWAY_TELEGRAM_CHAT_ID`).

```
leeway-mcp digest preview [--json]       # print this week's digest here; nothing is sent
leeway-mcp digest send-now [--force]     # send it to the owner chat now (once a week; --force sends it again)
```

## What is in it

The week is the 7 whole UTC days before the send day. With the default Monday, that is Monday to Sunday of the week before. Every time is UTC, so daylight saving time plays no part.

- **Spent:** the total, the number of payments, the busiest day against the daily limit, the top three counterparties and the biggest payment. These are the `ledger export` totals of the same days: exact decimal sums, rounded half-up to cents. `leeway-mcp ledger export --since <first day> --until <last day>` gives the same figures.
- **Held for you:** approval requests in the week, approved, denied, expired unused, still waiting.
- **Refused by policy:** the count and the top reasons as categories (daily limit, hard cap, denylist and so on), never the reason text.
- **Sessions, STOPs:** sessions started and what was paid through them; STOPs by who stopped (you in Telegram, the agent, the circuit breaker), how many were lifted, and whether one is in force now.
- **Radar:** the spend radar's own rules over the week: first-ever merchants and counterparties, x402 price changes, spend spikes, bursts of refusals and the rest ([RADAR.md](RADAR.md)).
- **Ledger:** verified or not, the entry count and the head. If the ledger fails verification, the digest says so and shows no figures.
- The leeway-mcp version, and how to update.

## Privacy

The digest is composed on your machine, from your ledger, and sent by your own bot to your owner chat (the anchored chat that gets approval cards). Nothing goes to a Leeway service. It shows amounts, counts, counterparties in short form (an address as `0x1234…abcd`, a host cut to 40 characters, both as code so Telegram does not make them links), reason categories, and the ledger head. It never shows a URL, a memo, a request body, a full address, a key or a token.

## The "Open in app" button

Set `LEEWAY_MINIAPP_URL` to get a button that opens the Mini App on Insights:

- `https://t.me/<bot>/<app>` (a Mini App link): a URL button with `?startapp=insights`. It works in any chat.
- Any other `https` URL (the web app itself): a `web_app` button on `<url>#/insights`. Telegram allows that only in a private chat, so with a group owner chat the message goes without a button, and `doctor` says why.

Without `LEEWAY_MINIAPP_URL` there is no button. The message ends with `leeway-mcp radar --days 7` instead.

## Once a week

Each week is recorded in `digest.json` next to the ledger, by the send day (`YYYY-MM-DD`). A process claims the week under `digest.json.lock` before it sends, so several Leeway processes on one state folder send one message.

- A send that fails (Telegram down) is tried again 15 minutes later, at most 3 times.
- A send still marked "sending" after its process died is not repeated: one missing week is better than two copies.
- A process that was not running at the send time catches up within 48 hours. After that the week is skipped, never sent days late.

`digest.json` is in the state folder, which the agent's OS user can write. An agent with a shell could mark a week as sent. That only silences a summary: nothing is decided from this file.

## Settings and the config file

- `LEEWAY_TELEGRAM_DIGEST` can be turned on by an untrusted `config.env` (it only adds a message to your own chat), never off.
- `LEEWAY_TELEGRAM_DIGEST_DAY` and `LEEWAY_TELEGRAM_DIGEST_UTC_HOUR` fill in when the environment leaves them unset.
- `LEEWAY_MINIAPP_URL` is env-only, even in a trusted file: where your button points is never a writable file's call.
- An invalid value stops the server with the reason, like every other setting.

`leeway-mcp doctor` shows a **weekly digest** row: off, or the send time, the next one, the last week's outcome and whether there is a button. A failed week is a warning.
