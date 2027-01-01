# Spend radar

Limits stop an agent from spending too much. They do not tell you when the agent starts doing something it never did
before, while staying inside every limit: paying a merchant you have never seen, probing amounts just under the
per-transaction limit, retrying denied payments after a prompt injection, or working at 3 a.m. Spend radar watches the
hash-chained ledger for that and pings you.

- **Analytics**: what the agent did, by day, counterparty, chain, tool, asset and hour.
- **Anomaly alerts**: eight deterministic rules, each with a threshold you can set and the ledger entries that triggered it.
- **Delivery**: every owner channel that is configured: Telegram, Slack, Discord, email and the approval webhook, deduplicated and rate-limited, plus an optional daily digest.
- **Never blocks by default.** Only rules you list in `LEEWAY_RADAR_PAUSE_ON` change anything, and only towards asking you.

Radar runs inside the server process (`leeway-mcp` over stdio, or `leeway-mcp http`). It is on by default
(`LEEWAY_RADAR=off` turns alerts off; the read tools and the CLI keep working).

## Only a verified ledger

Every number comes from one snapshot of the ledger whose hash chain verifies, read once. If any entry was edited,
removed, reordered or inserted, radar computes nothing: `spend_report` and `radar_alerts` return `ok: false` with the
first bad entry, `leeway-mcp radar` prints `LEDGER FAILS VERIFICATION` and exits 1, the dashboard shows a red card
instead of charts, and the owner gets one high-severity `ledger_unverified` alert. A ledger that went backwards
(truncated or rebuilt, see the head marker in `doctor`) still verifies; radar computes its numbers and shows a warning.

### What the ledger records for radar (0.9)

Spends carry optional metadata, each field checked against a strict shape when written (anything else is dropped or
becomes `other`):

| Field | Meaning |
|---|---|
| `tool` | `tx`, `swap` or `x402` |
| `chain` | chain name |
| `asset` | symbol of the asset that left (an odd symbol becomes `other`) |
| `method`, `to` | 4-byte selector and contract of a contract call |
| `urlKey` | first 16 hex characters of SHA-256 over the paid URL (without fragment). The URL itself is never stored: it can carry an API key |

These entry kinds carry no `valueUsd` (their amount is `usd`), so they never count against a limit:

| Kind | Written when |
|---|---|
| `policy_denied` | an execution tool was refused by the policy (denylist, hard cap, allowlist, flagged counterparty, equity guardrails), or, from 1.14.0, by the simulation's verdict. A drainer pattern counts like a policy refusal; a call that would revert carries `verdict: "WILL_REVERT"`, has its own per-hour cap, and `denial_burst` does not count it |
| `x402_unsupported` | `x402_pay` refused an x402 option Leeway does not pay (a scheme other than `exact` / `upto`), before signing (since 1.0.3). Recorded for the ledger and its export; `denial_burst` does not count it, because the merchant chooses what its 402 offers |
| `outbound_refused` | the outbound guard refused an x402 / MPP merchant or a paid MCP server (a private, loopback, metadata or reserved address, not https, a redirect, a host name that does not resolve to a public address), since 1.5.0. Host and class (`guard`) only; 20 per class per process and hour. `leeway-mcp radar` prints a `guard` line and the dashboard a card; no rule counts it (a redirect or a name that moves is the merchant's doing) |
| `approval_requested` | an action was parked for the owner (with the approval id, its expiry and, since 1.5.0, its first three reasons) |
| `approval_decided` | the owner approved or denied a request (with the use-by time of an approval) |

`approval_used` (since 0.7.4) completes the picture. Each kind (`policy_denied`, `approval_requested`) has its own cap of
600 entries per process per hour, so a flood of parked requests cannot crowd out denials. Above the cap at most one entry
per kind per minute is written, carrying `dropped` (the events of that kind not written since the last one), and a
count left over is flushed a minute later as an entry with `aggregate: true`. Radar counts an entry as 1 + `dropped`
(an aggregate as `dropped` alone), so `denial_burst` still sees every denial, and the ledger grows by a bounded amount.
Entries written before 0.9 have no metadata: radar derives the tool and chain from their memo where it can, and shows
`unknown` otherwise.

## Analytics

`spend_report` (MCP, read-only):

```json
{ "period": "7d", "group_by": "counterparty" }
```

`period` is `1d`, `7d`, `30d` or `90d` (UTC days up to now); `group_by` is `day`, `counterparty`, `chain`, `tool`,
`asset` or `hour`. The answer always includes totals, the top 5 merchants, approvals (requested, approved, denied, used,
expired unused, pending), policy denials per counterparty, grant and budget session use, and the time-of-day pattern
(actions per UTC hour).

`leeway-mcp radar [--days 7] [--json]` prints the same for the owner, with bars per day, the hour pattern and the
alerts of the period. With an owner token, `GET /dashboard/radar` shows it as charts (inline SVG drawn by the page's
own script, no external scripts or fonts, the same nonce CSP as the console) and `GET /dashboard/radar/data` returns
the JSON. The overview dashboard links to it.

## Anomaly rules

All rules are deterministic: the same ledger, time and settings always give the same alerts. Each alert names its rule,
severity, the threshold it crossed and the ledger seq numbers of its evidence. By default rules look at the last
`LEEWAY_RADAR_LOOKBACK_HOURS` (24, up to 168); the history they compare against is the whole verified ledger.

| Rule | Fires when | Settings (default) | Severity |
|---|---|---|---|
| `first_counterparty` | the first spend ever to a counterparty | `LEEWAY_RADAR_NEW_COUNTERPARTY_MIN_USD` (0): ignore smaller first spends | info |
| `spend_spike` | a UTC day's spend is above factor × the median of the 7 days before it (days without spend count as $0; no alert without any spend in those 7 days) | `LEEWAY_RADAR_SPIKE_FACTOR` (3), `LEEWAY_RADAR_SPIKE_MIN_USD` (5) | warn |
| `denial_burst` | N policy or owner denials within a window: a sign of prompt injection or a confused agent | `LEEWAY_RADAR_DENIAL_BURST` (5), `LEEWAY_RADAR_DENIAL_WINDOW_MIN` (10) | high |
| `limit_probing` | N spends, parked requests or denials at amounts between pct% of a limit and the limit (per-transaction limit, micro-allowance, hard cap) | `LEEWAY_RADAR_NEAR_LIMIT_PCT` (90), `LEEWAY_RADAR_NEAR_LIMIT_COUNT` (3) | warn |
| `new_contract_method` | the first call (sent or parked) to a contract method (chain, contract, selector) never seen before | `LEEWAY_RADAR_NEW_METHOD_MIN_USD` (0) | warn |
| `unusual_hours` | an action inside `LEEWAY_RADAR_QUIET_HOURS_UTC` (e.g. `22-6`), or, when that is unset, at a UTC hour with no activity in the 30 days before, given enough history | `LEEWAY_RADAR_QUIET_HOURS_UTC` (unset), `LEEWAY_RADAR_UNUSUAL_HOUR_MIN_HISTORY` (20 actions) | info |
| `x402_price_change` | the same paid URL (same `urlKey`) and method (since 1.14.0 a GET and an [x402 POST](X402_POST.md) on one URL are two series; the body is not part of it) at a price that differs from the last one by pct% or more | `LEEWAY_RADAR_PRICE_CHANGE_PCT` (10) | warn |
| `approvals_expired` | N approval requests in the window ran out without being used (never decided, or approved and not used by its use-by time) | `LEEWAY_RADAR_EXPIRED_APPROVALS` (3) | info |
| `ledger_unverified` | the ledger fails verification (no other rule runs) | none | high |
| `link_guessing` | 5 wrong passphrases or codes on decision links within an hour (ledger `link_auth_failed`): someone who can open the links is guessing. After 10 in an hour, link approvals lock for 15 minutes | none | high |
| `sanctioned_address` | an action was refused because its counterparty or a recipient is on a sanctions list ([recipient screening](SCREENING.md)): one alert per refusal, naming the address and the list date. The deny already holds; the alert tells you the agent tried | none | high |
| `re_signed_nonce` | the same MPP challenge (chain and EIP-3009 nonce) was signed more than once (MPP preview, [MPP.md](MPP.md)): only one authorization can settle, each one was charged; `x402_pay` refuses a re-signing while the earlier authorization is unsettled and valid, so this names a merchant that withholds settlement past that window | none | warn |
| `reserved_at_risk` | authorized maximums piling up: N reservations open at once (x402 `upto`, MPP charges; [design/authorized-max-budget.md](design/authorized-max-budget.md)), or P% of the daily limit held by them, with one opened in the window. The limits already count them; the alert says they are not settling | `LEEWAY_RADAR_RESERVED_COUNT` (5), `LEEWAY_RADAR_RESERVED_PCT` (50) | warn |

"Actions" are spends, parked requests and policy denials: what the agent started, not owner decisions.

`radar_alerts` (MCP, read-only, optional `window_hours`) recomputes the alerts from the verified ledger and shows, for
each, whether it was delivered, plus the thresholds in force and any pause. It cannot change a setting or lift a pause.

## Delivery

Alerts go to every owner channel that is configured: the owner's Telegram chat (`LEEWAY_TELEGRAM_BOT_TOKEN` +
`LEEWAY_TELEGRAM_CHAT_ID`, a message without buttons), Slack, Discord and email (the same escaped text as approval
messages, see [APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)), and the approval webhook (`LEEWAY_APPROVAL_WEBHOOK`, body `{"type": "radar_alert", "alert": {...}}`, signed
with `X-Leeway-Signature` like approval requests when `LEEWAY_APPROVAL_WEBHOOK_SECRET` is set). Receivers should switch
on `type`. Example:

```
Leeway radar · burst of denials  [high]
6 actions denied within 10 min (threshold 5): possible prompt injection. bad.example x6.
Evidence: ledger seq 41, 42, 43, 44, 45, 46
Nothing was blocked: radar only reports.
```

- **Dedup.** An alert is sent once. A recurring one (`denial_burst`, `limit_probing`, `approvals_expired`, `spend_spike`
  for a day) is sent again only with newer evidence and after `LEEWAY_RADAR_DEDUP_MIN` (60).
- **Order.** Alerts go out highest severity first (`high`, then `warn`, then `info`).
- **Rate limit.** At most `LEEWAY_RADAR_MAX_ALERTS_PER_HOUR` (10, up to 120) per hour. `ledger_unverified`,
  `denial_burst`, `spend_spike`, `link_guessing` and `sanctioned_address` are never held back. Any other alert above the limit is queued (not marked as sent)
  and delivered on a later pass, in the same order, as the limit allows; each message says how many are still queued.
  The queue is kept in `radar.json`. Queued alerts are visible in `radar_alerts`, the CLI and the dashboard meanwhile.
- **When it runs.** After every ledger entry the server writes (coalesced) and every minute.
- **Restarts.** What was sent is kept in `radar.json` next to the ledger, read once at start so a restart does not repeat
  alerts. A running server never reads it back, so editing it cannot silence it.
- **What a message contains.** Only ledger fields that were checked when written: counterparty, amounts, chain, tool,
  asset symbol, method selector, URL key, seq numbers and rule thresholds. Never a URL, a memo, a policy reason text, a
  key, a token or a webhook address.

**Daily digest.** `LEEWAY_RADAR_DIGEST_UTC_HOUR=8` sends one compact message per day at 08:00 UTC (not counted against
the rate limit; webhook type `radar_digest`):

```
Leeway radar · daily digest · 2026-03-12
Spent $9.50 in 3 action(s) · 7-day median $4.00
Top: api.example.com $8.50 · 0x22222222…222222 $1.00
Approvals: 2 requested · 0 approved · 1 denied · 1 expired unused
Denied by policy: 1 · grants used: 0 · sessions used: 0
Alerts (24h): 2 · first_counterparty x1, spend_spike x1
Ledger: intact · 154 entries
```

## Pause on a rule (optional, tighten-only)

```
LEEWAY_RADAR_PAUSE_ON=denial_burst,limit_probing     # or "all"
LEEWAY_RADAR_PAUSE_MIN=60                            # 1 to 1440
```

When a listed rule fires, for `LEEWAY_RADAR_PAUSE_MIN` minutes every policy decision that would be `allow` becomes
`needs_approval`, with the reason `spend radar pause: rule … fired`. That includes micro-payments, spend grants and
budget sessions: during a pause, nothing moves without you. The pause is **tighten-only**:

- it never turns a `deny` or a `needs_approval` into anything else, and it never loosens a limit;
- an owner approval still works (approve the parked request as usual);
- it extends, never shortens: a second firing moves the end later, never earlier;
- it is held in the server's memory (a running server never forgets it), recorded as a `radar_pause` entry in the
  hash-chained ledger (every process reads it from there) and written to `ledger.pause.json` next to the ledger. A
  pause in any of these places counts, so editing or deleting the file can only add one, never lift one.

It ends on its own, at the time the alert names (at most `LEEWAY_RADAR_PAUSE_MIN`); deleting `ledger.pause.json` does not
end it. Meanwhile the owner approves parked requests as usual. The alert that
started the pause says so and when it ends; `doctor`, `radar_alerts`, `leeway-mcp radar` and the dashboard show it.

## Configuration file

In an untrusted `~/.leeway-mcp/config.env` (see the README) radar settings only tighten:

- thresholds where lower fires sooner (`…_MIN_USD`, `SPIKE_FACTOR`, `DENIAL_BURST`, `NEAR_LIMIT_PCT`, `NEAR_LIMIT_COUNT`,
  `UNUSUAL_HOUR_MIN_HISTORY`, `PRICE_CHANGE_PCT`, `EXPIRED_APPROVALS`, `DEDUP_MIN`) can only go down;
- `DENIAL_WINDOW_MIN`, `PAUSE_MIN`, `MAX_ALERTS_PER_HOUR` and `LOOKBACK_HOURS` can only go up;
- `LEEWAY_RADAR_PAUSE_ON` and `LEEWAY_RADAR_QUIET_HOURS_UTC` are added to the environment's (a union);
- `LEEWAY_RADAR` can only be turned on; `LEEWAY_RADAR_DIGEST_UTC_HOUR` is used when the environment leaves it unset.

An invalid radar setting (a number out of range, an unknown rule name, a malformed hour) stops the server with a message
naming it, like every other setting. `doctor` reports whether radar is on, the channels alerts really go to (a
webhook, Slack or Discord URL the sender refuses, such as plain http or a private address, is listed as refused, not as
a channel), the pause rules and any pause in force.

## Limits of the radar

- Radar sees what the ledger records. Read-only tools (`policy_check`, `x402_quote`, quotes, simulations) are not
  actions and are not recorded.
- Rules are simple on purpose: a determined agent that spreads its behaviour below every threshold is not caught by
  radar, only by the limits themselves. Tighten thresholds if your agent's normal pattern is regular.
- Two server processes on the same ledger (stdio and HTTP) each run radar and may each send an alert once.
- Anything that can write the server's files can delete `radar.json` (alerts repeat after the next restart) or the
  ledger (detected as a rewind, see the threat model, L2 and L3).
