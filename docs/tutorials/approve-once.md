# Approve once: a budget session instead of a prompt per payment

You'll have: one owner decision that covers many small x402 payments to the merchants you name, inside a total, a cap per payment, a number of payments and an expiry; the agent and you can see what is left at any time; and `session suggest` to propose the next session from the payments you approved.

A session is the owner's pre-approval for **x402 and MPP payments only**. It never covers what the policy denies (a denylisted or sanctioned recipient, anything above the hard cap), a look-alike or new recipient, value without a price, unknown reputation, a velocity limit, a payment a caller holds for you (a paid tool whose price or pay-to changed), `send_transaction`, swaps, allowances or contract calls, or any host it does not name exactly. Those still come to you.

Since 1.3.0 owner actions need an owner key: without one, Leeway refuses `session start` (and `init` does not offer to start a session), because nothing would tell your command apart from one your agent ran. Create the key yourself, in your own terminal, before an agent gets a shell on the machine:

```bash
npx -y leeway-mcp owner-key init
```

Every session is then signed with your passphrase. Everything below runs offline on a scratch state folder. `server/test/tutorials.js` runs the marked blocks and checks the outputs.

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

The defaults are narrow on purpose: $1 in total, $0.10 per payment, 10 payments, 8 hours (never more than your daily budget, the hard cap, `LEEWAY_GRANT_MAX_USD` or `LEEWAY_SESSION_MAX_HOURS`). The budget is checked against the limits you just entered: without `LEEWAY_GRANT_MAX_USD`, the grant limit is your new daily budget. The wizard shows how each host is stored (lower case, an internationalised name as punycode), says why a host is refused (a `*.` wildcard over a public suffix such as `*.co.uk`, for example) and asks again, default no, before it keeps a punycode name, a `*.` wildcard, an IP address or a local name such as `localhost`. At the end it shows the summary and asks `Start this session now?`; your owner passphrase signs the session. Without an owner key it does not offer to start one: it prints `npx -y leeway-mcp owner-key init` and the `session start` command for you to run, in that order. It starts nothing either when it does not run on a terminal: then it prints the `session start` command.

## 2. Start a session by hand

The same thing without the wizard. With an owner key it asks for your passphrase. This walkthrough has no owner key (a scratch folder, a testnet wallet nobody holds the key for), so it sets `LEEWAY_UNKEYED_OWNER=agent-can-approve`, the explicit opt-out from the owner-key rule, and every owner action says so. **For real use, never set it:** run `owner-key init` instead.

```bash tutorial-run
export LEEWAY_UNKEYED_OWNER=agent-can-approve
npx -y leeway-mcp session start --merchant api.weather.example --budget 0.5 --per-payment 0.1 --max-payments 5 --hours 8
```

```text tutorial-expect
[leeway-mcp] WARNING: session start without an owner key (LEEWAY_UNKEYED_OWNER=agent-can-approve): no owner key: anything running as your OS user, including the agent, can approve and grant. …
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

The same words appear wherever you or the agent look: `my_budget` (`sessions[].left`, only the sessions that agent may pay under), `list_sessions`, the owner console, and every approval request for that merchant (Telegram, Slack, Discord, email, the decision page, the MCP Apps card). On a request it reads `Not covered by your session for this merchant (see Why): S…: $0.40 of $0.50 left (2 of 5 payments left), max $0.10 per payment, ends … UTC`: the request is there because the session did not cover it. A session that ended or expired shows `S… [ended]: covers nothing more ($0.10 of $0.50 used in 1 payment)`. A covered payment's reason starts with `covered by session S… (before this payment: $0.40 of $0.50 left (2 of 5 payments left); …)`.

## 4. Let the ledger propose the next one

`session suggest` reads the verified ledger and proposes, for each x402 merchant you approved at least three times in the last 14 days, the narrowest session that would have covered those payments: the cap per payment is your largest approved payment that is not an outlier (more than three times the median; outliers are named in a note and will still ask you), the budget and count are the most you approved in any 8-hour window. It prints the exact command and writes nothing.

The ledger's hash chain shows that no line was changed, not who wrote it: any program running as your OS user can append lines that read as your approvals. So, with an owner key, only approvals whose ledger entry carries your signature (or the Telegram owner-chat attestation) that verifies are counted; other lines are listed as "the ledger says you approved N more payments, but no owner signature verifies them: not counted". Without an owner key the output starts with a banner: under the owner-key rule only Telegram owner-chat approvals can be checked, and no command is offered as ready to run (`session start` would be refused); with the `LEEWAY_UNKEYED_OWNER` opt-out nothing can be checked, and every suggestion says "the ledger says you approved …".

```bash tutorial-run
npx -y leeway-mcp session suggest
```

```text tutorial-expect
No owner key: nothing below is verified. The ledger is hash-chained, not signed: any program running as your OS user
Budget session suggestions from the ledger (owner-approved x402 payments, … counted).
No session to suggest.
Nothing was started or written. These are hints, not protections: check each host spelling and amount, then run the command yourself in a terminal (with an owner key it asks for your passphrase).
```

Here there is no owner key (the opt-out is set) and the ledger holds no approved payments yet. With an owner key and some signed approvals, each suggestion looks like this:

```text
api.data-vendor.example
  you approved 4 payments (owner proof verified on each) between 2026-12-09 11:56 and 2026-12-09 13:26 UTC, $0.05 to $0.08 each, $0.23 in total
  busiest 8h: 4 payments, $0.23
  proposed: $0.23 in total, at most $0.08 per payment, at most 4 payments, for 8h, exact host api.data-vendor.example only
  npx -y leeway-mcp session start --merchant api.data-vendor.example --budget 0.23 --per-payment 0.08 --max-payments 4 --hours 8
```

Only payments you approved one by one count: never the micro-allowance, a grant, a session, an intent mandate, or a spend whose approval the ledger does not show approved. Each approval counts once, and only for the host the server stored on it when you decided, port included (a merchant on `:8443` is suggested as `host:8443`); payments recorded before 1.4 carry no port and are left out, with the reason. A host is left out, with the reason, when it is a punycode name, looks like another host you approved or a session names (same spelling with confusable characters, a transposition, the same name under another suffix, a name inside a longer one), was flagged by x402 Endpoint Facts, changed the price of the same endpoint (whatever the query string), had a request denied, is on the denylist, or already has an active session (a `*.` session included). A payment the policy refused is a note, not a reason to leave the host out. An empty ledger, one that fails verification and one that went backwards are refused (exit 1). `--days`, `--hours` and `--json` change the window, the session length and the output.

## What protects you, and what does not

- No MCP tool starts, extends or edits a session; only `list_sessions` reads them. Sessions start from the CLI, the wizard or the Telegram "Approve + start a session" button.
- Known limits without an owner key. By default (1.3.0) there is no unkeyed session at all: `session start` is refused, `init` does not offer one, and a session without a valid signature covers nothing (status `unsigned`). With the `LEEWAY_UNKEYED_OWNER=agent-can-approve` opt-out, any program that runs as your OS user can run `leeway-mcp session start`, and a program that can rewrite both the ledger and `sessions.json` could forge a session; the opt-out is read from the environment only, and an agent that can edit your MCP client config and restart the server can set it too. With an owner key, a session must carry your signature, so neither works. Create one (`leeway-mcp owner-key init`) and run the server as a separate OS user ([ISOLATION.md](../ISOLATION.md)).
- `session suggest` gives hints, not protections. It repeats what you approved; if an agent made many small requests that you approved, the suggestion is built from them, and its look-alike and price checks are heuristics that miss things. Without an owner key it repeats what the ledger says, which any program running as your OS user can write. Read the evidence lines and check the host spelling before running the command.
- Run `session start` with the same state settings (`LEEWAY_LEDGER`, `LEEWAY_SESSIONS`) as your server, or the session lands in another folder.

Reference: [README, budget sessions](../../README.md), [THREAT_MODEL.md](../THREAT_MODEL.md).
