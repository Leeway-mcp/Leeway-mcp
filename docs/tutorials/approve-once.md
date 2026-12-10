# Approve once: a budget session instead of a prompt per payment

You'll have: one owner decision that covers many small x402 payments to the merchants you name, inside a total, a cap per payment, a number of payments and an expiry; the agent and you can see what is left at any time; and `session suggest` to propose the next session from the payments you approved.

A session is the owner's pre-approval for **x402 and MPP payments only**. It never covers what the policy denies (a denylisted or sanctioned recipient, anything above the hard cap), a look-alike or new recipient, value without a price, unknown reputation, a velocity limit, a payment a caller holds for you (a paid tool whose price or pay-to changed), `send_transaction`, swaps, allowances or contract calls, or any host it does not name exactly. Those still come to you.

Everything below runs offline on a scratch state folder. `server/test/tutorials.js` runs the marked blocks and checks the outputs.

## 1. The setup wizard offers one

`npx -y leeway-mcp init` (in your own terminal) asks, for the `payments` and `full` profiles, step 6 of 7:

```text
6/7 Approve once: a budget session for the x402 merchants your agent pays (recommended).
Set up a budget session? [y/n] (y):
Merchant hosts, comma-separated (exact host names, e.g. api.example.com): api.weather.example
Session budget, in total (1):
Cap per payment (0.1):
Maximum number of payments (10):
Expires after how many hours (8):
```

The defaults are narrow on purpose: $1 in total, $0.10 per payment, 10 payments, 8 hours (never more than your daily budget, the hard cap, `LEEWAY_GRANT_MAX_USD` or `LEEWAY_SESSION_MAX_HOURS`). The wizard shows how each host is stored (lower case, an internationalised name as punycode) and asks again, default no, before it keeps a punycode name or a `*.` wildcard. At the end it shows the summary and asks `Start this session now?`. With an owner key it asks for your passphrase, which signs the session. It starts nothing when it does not run on a terminal: then it prints the `session start` command for you to run.

## 2. Start a session by hand

The same thing without the wizard:

```bash tutorial-run
npx -y leeway-mcp session start --merchant api.weather.example --budget 0.5 --per-payment 0.1 --max-payments 5 --hours 8
```

```text tutorial-expect
… started: x402 payments to api.weather.example, up to $0.5 in total, max $0.1 per payment, at most 5 payments, until … UTC
```

The start is written to the hash-chained ledger (`session_started`) with the terms you approved and the SHA-256 of their signed form. A session whose budget, cap, count, expiry or merchants are changed in `sessions.json` afterwards covers nothing (status `altered`), and so does one written into `sessions.json` without that ledger entry (`unrecorded`).

## 3. See what is left

```bash tutorial-run
npx -y leeway-mcp session list
```

```text tutorial-expect
… active … api.weather.example $0.50 of $0.50 left (5 of 5 payments left) (max $0.1/payment) expires … UTC
```

The same words appear wherever you or the agent look: `my_budget` (`sessions[].left`), `list_sessions`, the owner console, and every approval request for that merchant (Telegram, Slack, Discord, email, the decision page, the MCP Apps card), for example `Session for this merchant: S…: $0.40 of $0.50 left (2 of 5 payments left), max $0.10 per payment, ends … UTC`. A covered payment's reason starts with `covered by session S… (before this payment: $0.40 of $0.50 left (2 of 5 payments left); …)`.

## 4. Let the ledger propose the next one

`session suggest` reads the verified ledger and proposes, for each x402 merchant you approved at least three times in the last 14 days, the narrowest session that would have covered those payments: the cap per payment is your largest approved payment, the budget and count are the most you approved in any 8-hour window. It prints the exact command and writes nothing.

```bash tutorial-run
npx -y leeway-mcp session suggest
```

```text tutorial-expect
Budget session suggestions from the verified ledger (owner-approved x402 payments, … counted).
No session to suggest.
Nothing was started or written. Check each host spelling, then run the command yourself in a terminal (with an owner key it asks for your passphrase).
```

Here the ledger holds no approved payments yet. With some, each suggestion looks like this:

```text
api.data-vendor.example
  you approved 4 payments between 2026-12-09 11:56 and 2026-12-09 13:26 UTC, $0.05 to $0.08 each, $0.23 in total
  busiest 8h: 4 payments, $0.23
  proposed: $0.23 in total, at most $0.08 per payment, at most 4 payments, for 8h, exact host api.data-vendor.example only
  npx -y leeway-mcp session start --merchant api.data-vendor.example --budget 0.23 --per-payment 0.08 --max-payments 4 --hours 8
```

Only payments you approved one by one count: never the micro-allowance, a grant, a session, an intent mandate, or a spend whose approval the ledger does not show approved. A host is left out, with the reason, when it is a punycode name, looks like another host in the ledger, was flagged by x402 Endpoint Facts, changed the price of the same URL, had a payment refused or a request denied, is on the denylist, or already has an active session. An empty ledger, one that fails verification and one that went backwards are refused (exit 1). `--days`, `--hours` and `--json` change the window, the session length and the output.

## What protects you, and what does not

- No MCP tool starts, extends or edits a session; only `list_sessions` reads them. Sessions start from the CLI, the wizard or the Telegram "Approve + start a session" button.
- Without an owner key, any program that runs as your OS user can run `leeway-mcp session start`, and a program that can rewrite both the ledger and `sessions.json` could forge a session. With an owner key, a session must carry your signature, so neither works. Create one (`leeway-mcp owner-key init`) and run the server as a separate OS user ([ISOLATION.md](../ISOLATION.md)).
- `session suggest` repeats what you approved; if an agent made many small requests that you approved, the suggestion is built from them. Read the evidence lines before running the command.
- Run `session start` with the same state settings (`LEEWAY_LEDGER`, `LEEWAY_SESSIONS`) as your server, or the session lands in another folder.

Reference: [README, budget sessions](../../README.md), [THREAT_MODEL.md](../THREAT_MODEL.md).
