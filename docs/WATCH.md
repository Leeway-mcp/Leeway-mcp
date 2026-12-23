# Watch: every decision, live, in your terminal

> **New in 1.9.0** (not on npm yet).

`leeway-mcp watch` shows what Leeway decides about your agent's spending as it happens: what was paid, what is waiting
for you, what was refused, and what the stop switch blocked. Next to each payment it shows what is left of today's
budget, and a status line at the bottom shows the budget bar and whether spending is stopped. It only reads: it never
writes a file and never takes the ledger lock, so you can leave it running next to a busy agent.

```bash
leeway-mcp watch                      # today's decisions (UTC day), then follows new ones; Ctrl+C to quit
leeway-mcp watch --since 2h           # from 2 hours ago (also 30m, 7d, today, all)
leeway-mcp watch --json               # one JSON line per event, for scripts
leeway-mcp watch --no-color           # plain text (also NO_COLOR=1, and whenever the output is not a terminal)
leeway-mcp watch --no-follow          # print what is there and exit
```

```
 LEEWAY · watch   ledger ~/.leeway-mcp/ledger.jsonl · from today (UTC)
 ──────────────────────────────────────────────────────────────────────────────────
 UTC       STATUS         AMOUNT  MERCHANT            BY                LEFT TODAY
 ──────────────────────────────────────────────────────────────────────────────────
 19:59:01  ● PAID          $4.00  0x1111…1111         policy            $4.00 / $8
 19:59:01  ● PAID          $3.00  0x2222…2222         policy            $1.00 / $8
 19:59:01  ◐ PARKED        $3.00  0x1111…1111         owner B6FFEEF8    $1.00 / $8
           └ above remaining daily budget ($1.00 of $8)
 19:59:05  ■ SPENDING STOPPED by cli, reason given by cli (their words, not Leeway's): "agent looks compromised"
 19:59:05  ■ STOPPED       $1.00  0x1111…1111                           $1.00 / $8
 19:59:09  ▶ RESUMED by cli
 19:59:09  ● PAID          $0.50  0x2222…2222         policy            $0.50 / $8
 [###################.] $7.50 of $8 spent today · $0.50 left   ● spending live · hash chain ✓ 11 entries
```

On a terminal the rows are coloured (paid green, parked amber, denied red, the stop as a red banner) and the status
line stays at the bottom. A terminal 102 columns or wider also gets a VIA column: the MCP upstream and tool
(`coinbase/send`), or `x402`, `mpp`, `tx`, `swap`.

## What it shows

| Status | From the ledger entry | Meaning |
|---|---|---|
| `● PAID` | a spend | Leeway let it through and recorded it. BY says what covered it: `policy` (inside the limits), `session S…`, `grant G…`, `mandate …`, `approval …` (an owner approval) |
| `◐ PARKED` | `approval_requested` | waiting for you; BY is the request id; the reason is on the line below |
| `✕ DENIED` | `policy_denied` | refused by the limits or the policy, with the reason |
| `■ STOPPED` | `policy_denied` while stopped | refused by the stop switch ([STOP.md](STOP.md)) |
| `■ SPENDING STOPPED` | `spend_stop` | someone pulled the stop switch: who, their reason (labelled as their words; an agent's as `[agent-written, not from Leeway]`; the circuit breaker's as `reason (from Leeway)`), and when it lifts itself if timed |
| `▶ RESUMED` | `spend_resume` | the owner lifted it |
| `✓ APPROVED` / `✕ REJECTED` | `approval_decided` | your decision on a parked request |
| `◆ RADAR` | `radar_pause` | spend radar paused automatic spending |

Other entries (bookkeeping such as reservations, owner-state records) are not shown.

**LEFT TODAY** on a row is what was left of the daily limit right after that entry, counting the spends the ledger
recorded that UTC day (all of them, also those before `--since`). **The status line** is the budget now: what settled
today plus what open reservations (authorized maximums such as x402 `upto`) still hold, against the daily limit that a
server on this state folder enforces (the owner state is read and applied in memory, as at a server start). In
multi-agent mode it is the shared treasury budget. Then the stop state (an amber **STOPPED HERE · UNVERIFIED RESUME**
when the ledger holds a resume of the stop that this process does not accept, for example a Telegram `/resume` it cannot
check because it has no bot token: other processes may treat spending as resumed, see [STOP.md](STOP.md#who-can-resume)), and the hash chain: `✓` with the number of
verified entries, or a red **LEDGER FAILS VERIFICATION** / **WENT BACKWARDS** banner, in which case every Leeway process
already refuses spending ([LEDGER_EXPORT.md](LEDGER_EXPORT.md#when-the-ledger-fails-verification-or-went-backwards)).

It reads the same ledger as the server: the default `~/.leeway-mcp/ledger.jsonl`, or `LEEWAY_LEDGER_LOG` /
`LEEWAY_LEDGER`, so run it with the same environment (or config file) as the server you want to see.

## `--json`

One JSON object per line, ASCII only, each with `v: 1` and a `type`:

- `start`: the ledger file, `since`, whether it follows, and the limits (`dailyUsd`, `perTxUsd`).
- `decision`: `seq`, `at`, `status` (`paid`, `parked`, `denied`, `stopped`, `stop`, `resume`, `approved`, `rejected`,
  `radar_pause`), and as the entry has them `usd`, `merchant`, `via`, `by`, `reason`, `agent`, `session`; a stop also
  `reasonBy` (who wrote the reason: it is their text, not Leeway's) and `until`, a resume `upTo` (the stop seq it lifts) and `signed` (`owner`, `telegram` or null); `paid`, `parked`,
  `denied` and `stopped` carry `budget` (`day`, `spentUsd`, `limitUsd`, `remainingUsd` after that entry). Ids are whole
  here (the table cuts them to 8 characters).
- `status`: when the stop state, the budget or the chain state changes: `stopped`, `stop` (`since`, `by`, `reason`,
  `until`, `seq`, and `unverifiedResume` with `seq`, `at`, `by`, `via`, `upTo` and `why` when it applies), `budget` (`spentUsd`, `limitUsd`, `remainingUsd`, `atRiskUsd`), `chain` (`ok`, `entries`, or
  `error`).
- `notice`: the ledger at this path was replaced or cut back, and is read again.

```bash
leeway-mcp watch --json | jq -c 'select(.type=="decision" and .status=="parked")'
```

## How it follows, and why it is safe to leave running

- It reads the ledger through the same incremental verifier the spend radar uses: each new line is chain-checked once
  when it is read, and only the bytes appended since the last read are read. A rewritten file is noticed and read again.
- New entries are picked up through `fs.watch` on the ledger's folder (debounced) and a 500 ms poll, so it also works
  where file events are unreliable (network shares, some container mounts). Windows, Linux and macOS.
- It never writes: no ledger entry, no head marker, no lock file, nothing in the state folder (the tests check every
  file's size and time before and after). It never takes the ledger lock: it reads and exits even while another process
  holds the lock. On a state folder that only has a pre-0.6 `ledger.json` it says so and reads nothing, because importing
  that file is a write.
- It is a viewer: it exits 0 also while spending is stopped or the ledger fails verification (it shows that). Scripts
  and monitors should use `leeway-mcp stop --status` (exit 0 / 3 / 4 / 5, [STOP.md](STOP.md#stop---status-exit-codes)).
- It prints no calldata, no tool arguments and no keys: an MCP call shows only its upstream, tool and amount. Text from
  the ledger (merchant names, reasons) has control, zero-width and direction characters removed before it reaches the
  terminal, so a crafted merchant name cannot move the cursor or recolour the screen. Rows are measured in terminal
  columns (wide characters count two), every cell and reason is cut to fit, and a long stop reason goes on indented
  lines of its own, so no string can make the terminal wrap a row and start a line that reads as a row of its own.

## Filming it next to the demo

Two terminals side by side, offline, no account, from `server/` in a checkout of this branch:

```bash
node scripts/demo-watch.mjs                 # left: waits for the first decision
node scripts/demo-one-budget.mjs --dir      # right: the one-budget demo, written to the folder the left pane watches
```

Both use the same folder under the OS temp directory (`--dir <path>` on both picks another). Each run of the demo clears
that folder and `demo-watch.mjs` starts a fresh view, so a retake needs no restart. In the right pane, the stop and
resume run as their own `leeway-mcp stop` / `resume` processes, exactly as you would type them.

## Tests

`server/test/watch.js` (offline): spends, a parked request, denials, a stop, a refusal while stopped and a resume fed
through the ledger; both outputs (`--json` lines and the table), `--since`, colour on a terminal and off with
`--no-color` / `NO_COLOR`, follow mode picking up entries and a stop written by other processes, hostile strings,
an edited ledger, a pre-0.6 ledger, no ledger; nothing under the scratch folder changes, and watch finishes while
another process holds the ledger lock.
