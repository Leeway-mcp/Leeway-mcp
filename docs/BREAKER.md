# Circuit breaker: Leeway pulls the stop switch by itself

> **New in 1.9.0**, built on the stop switch ([STOP.md](STOP.md)).
> Off by default (`LEEWAY_BREAKER=on` turns it on); the thresholds below are the defaults.
> **Since 1.14.0** it is owner-protected: once on, only the owner key turns it off or loosens it ([below](#owner-protected-1110)).

If money leaves faster than you expect, or the agent keeps failing or being refused, Leeway stops every spend on its
own, the same way `leeway-mcp stop` does, and tells you. Nothing resumes by itself: only you lift it.

```bash
LEEWAY_BREAKER=on        # in the MCP client config env (or leeway.env / config.env: a config file can only turn it on)
leeway-mcp doctor        # "circuit breaker  on: stops spending at >50% of the daily limit in 15 min · ..."
leeway-mcp stop --status # after a trip: STOPPED since ... by breaker ... reason (from Leeway): circuit breaker: $5.50 paid in 15 min, above $5.00 ...
leeway-mcp resume        # owner only, as for every stop
```

## What trips it

Four signals, each read from the hash-chained ledger. The first one over its threshold trips the breaker.

| Signal | Trips when | Recommended | Why this signal |
|---|---|---|---|
| `outflow` | more than `LEEWAY_BREAKER_OUTFLOW_PCT` % of the daily limit (or `LEEWAY_BREAKER_OUTFLOW_USD`, whichever is lower) is paid within `LEEWAY_BREAKER_OUTFLOW_MIN` minutes | 50 % in 15 min | The loss rate itself. The daily limit is what you allow in a whole day; half of it in a quarter hour is a burn about 48 times faster than an even day, which is what a looping or hijacked agent looks like. Counts what the agent spent without your one-by-one approval: on its own (micro-allowance) and under a grant, session or mandate. A spend you approved yourself is not counted: you saw it. |
| `failed_payments` | `LEEWAY_BREAKER_FAILED_PAYMENTS` paid requests (x402 or MPP) to one merchant whose authorization was sent but the merchant failed (HTTP error, redirect, no answer), within `LEEWAY_BREAKER_FAILED_PAYMENTS_MIN` minutes | 3 in 30 min | A merchant that takes signed authorizations and returns errors can still settle each one: money out, nothing delivered. One failure is an outage; three at one merchant is a broken or hostile merchant. Counted inside the window: successful payments in between do not reset the count. Failures at different merchants are counted apart. |
| `new_payees` | `LEEWAY_BREAKER_NEW_PAYEES` paid spends to counterparties never paid before in this ledger, that the agent chose on its own, within `LEEWAY_BREAKER_NEW_PAYEES_MIN` minutes | 3 in 60 min | The drain pattern: an injected instruction sends small amounts, each under every limit, to fresh addresses or merchants. Not counted: a counterparty an owner approval, a grant, a session or a mandate named, or one in your allowlist or counterparty budgets. Only a paid (above $0) or owner-covered spend makes a counterparty "paid before": a $0 entry never does, so the agent cannot seed fresh addresses first. |
| `denials` | `LEEWAY_BREAKER_DENIALS` refused attempts within `LEEWAY_BREAKER_DENIALS_MIN` minutes | 15 in 10 min | An agent hammering the limits (looping, or probing them after a prompt injection). Spend radar's `denial_burst` alerts at 5 in 10 minutes; the breaker blocks, so it waits for three times the evidence. Counted inside the window: paid spends in between do not reset the count. Refusals caused by a stop are not counted. A refusal by the simulation's verdict counts when it is a drainer pattern (`DO_NOT_SIGN`), never when the call would only revert (`verdict: "WILL_REVERT"`). |

`LEEWAY_BREAKER_SIGNALS` narrows which signals may trip it (default: all four), for example
`LEEWAY_BREAKER_SIGNALS=outflow,failed_payments` for an agent whose job is paying many new x402 endpoints.

Not chosen, and why:

- **A streak of reverted on-chain transactions.** The ledger does not record a reverted transaction as a spend (the
  claim is released: nothing moved). From 1.14.0 a transaction the simulation says would revert is refused and
  recorded as `policy_denied` with `verdict: "WILL_REVERT"`, and the breaker skips those entries: an empty wallet or
  a stale quote is not an attack, and a revert costs gas, not the amount. The paid-but-failed payment above is the failure that loses money.
- **Approval requests in a row.** Each one already reaches you, and nothing is spent until you approve.
- **Spend radar rules** (`spend_spike` compares a day with the 7-day median; the others are one-off notices). Radar
  reports; the breaker needs signals that are both fast and rare in normal work.

## What happens when it trips

1. Right after the spend or refusal that crossed the threshold, in the same ledger lock (or, for spends and refusals
   another process wrote, at the server's next check: when the ledger file changes, where the platform reports it, and
   every 15 seconds), Leeway writes a `spend_stop`
   entry `by: "breaker"` with the reason (`circuit breaker: <what crossed which threshold>`) and
   `breaker: { signal, evidence }` (the ledger seq numbers that counted, up to ten). It is the stop switch's own entry:
   no new mechanism, nothing new to trust, and it is copied outside the state folder like any stop.
2. Every Leeway process on that ledger refuses every spend at its next decision (MCP server, HTTP, Firewall, MCP
   gateway), exactly as after `leeway-mcp stop` (revokes still pass). The spend that crossed the threshold went
   through: the breaker reacts to the rate, the limits still cap each spend.
3. The process that wrote the stop sends one message to every owner channel (the Telegram owner chat, Slack, Discord,
   email, the approval webhook with `type: "spend_stop"`, `by: "breaker"`): the reason, the signal, the evidence
   seqs and how to resume. After it, the Telegram owner chat also gets the stop card once
   ([STOP.md](STOP.md#the-stop-card-1110)): the one-tap button to stop everything again after you resume. At most 3
   trips in any 10 minutes are told this way; the next message says how many were not.
4. `leeway-mcp stop --status`, `doctor` (the ✗ stop switch row), Telegram `/status` and `my_budget.stopped` show it
   as a stop by `breaker`, its reason labelled `reason (from Leeway)`: the breaker is Leeway, so its words are not
   labelled as someone else's (a reason the agent wrote is labelled `[agent-written, not from Leeway]`, one given with
   `leeway-mcp stop` or `/stop` as "their words"). A restart changes nothing: the stop is in the ledger.

## Resuming

Only the owner resumes, exactly as for any stop: `leeway-mcp resume` signed with the owner key, or `/resume` in the
Telegram owner chat (only on an install without an owner key: with one, the chat can stop, not resume; see
[STOP.md](STOP.md#who-can-resume)). The breaker's message says which applies. The agent cannot: an unsigned or forged resume counts for
nothing, and also does not reset the breaker. After your resume of a breaker stop, only what happens after it counts:
the evidence you already saw in its message does not trip it again, new evidence does. A resume of another stop (one
you or the agent pulled with `leeway-mcp stop` or `spend_stop`) forgets nothing: the breaker's message never showed you
that evidence, so it still counts (an agent cannot stop itself and ask you to resume to wipe its own record).

## How it works (and what it costs)

- The ledger cache in `policy.js` reads every entry once, as it is appended by this or another process. With the
  breaker on, each spend and refusal is also folded into per-minute buckets (`src/breaker.js`): an amount or a count and
  a few evidence seqs per minute, plus a list of first-time payees. Every process sees the same window, including the
  other processes' entries. Nothing is kept while it is off; a process that the owner state turns it on in (it was
  off in that process's own settings) reads the ledger again, so the windows hold what was written before.
- Buckets only age out (after 25 hours); nothing is pushed out by count, so a flood of dust spends cannot evict the
  evidence of a large one. Windows are counted in whole minutes and rounded up: a minute that overlaps the window counts,
  so a window is never shorter than its setting.
- The check runs only after this process writes a spend or a refusal, under the ledger lock it already holds, and reads
  only the buckets inside the windows. No ledger scan, no extra file read, no network call, no signing path: the only
  thing the breaker can do is write a stop.
- A spend written late (a hold that lapsed and is booked as spent afterwards, or a spend journalled while the lock was
  busy) keeps its own time and gets `bookedAt`, the time it was written. The breaker counts it at the later of the two,
  so a late booking cannot fall outside the window it belongs to.
- A failed payment is read from the entry's `outcome: "failed"`, which `execute.js` sets from the protocol result (HTTP
  status, redirect, no answer). It is never read from text: a merchant that answers 200 and puts "unconfirmed" in its
  receipt is a successful payment, not a failure.
- Nothing is written while a stop is in force, so refusals during a stop never stack up stops.

## Settings

| Setting | Default | Range | In an untrusted config file |
|---|---|---|---|
| `LEEWAY_BREAKER` | `off` | `on`, `off` | can only turn it on |
| `LEEWAY_BREAKER_SIGNALS` | all four | `outflow`, `failed_payments`, `new_payees`, `denials`, `all` | can only add signals to a list the environment set |
| `LEEWAY_BREAKER_OUTFLOW_PCT` | `50` | 1 to 100 | only lower |
| `LEEWAY_BREAKER_OUTFLOW_USD` | none | above 0 | only lower (below the daily limit) |
| `LEEWAY_BREAKER_OUTFLOW_MIN` | `15` | 1 to 1440 | only longer |
| `LEEWAY_BREAKER_FAILED_PAYMENTS` | `3` | 1 to 2000 | only lower |
| `LEEWAY_BREAKER_FAILED_PAYMENTS_MIN` | `30` | 1 to 1440 | only longer |
| `LEEWAY_BREAKER_NEW_PAYEES` | `3` | 1 to 2000 | only lower |
| `LEEWAY_BREAKER_NEW_PAYEES_MIN` | `60` | 1 to 1440 | only longer |
| `LEEWAY_BREAKER_DENIALS` | `15` | 2 to 2000 | only lower |
| `LEEWAY_BREAKER_DENIALS_MIN` | `10` | 1 to 1440 | only longer |

Since 1.14.0 an agent template may hold these settings under the same rules ([TEMPLATES.md](TEMPLATES.md#circuit-breaker-settings-1110)):
`dex-trading-guard` and `exchange-trading-guard` turn the breaker on with tighter thresholds ([TRADING.md](TRADING.md)).
The breaker counts what is spent or sold and what is refused; it is not a stop on profit and loss.

An invalid value stops the server from starting (`doctor` names it), including a count above 2,000: a threshold the
breaker could never reach would leave it silently off. The outflow share is of the global daily limit
(`LEEWAY_DAILY_LIMIT_USD`).

### Multi-agent mode

With several agents on one Leeway (multi-agent mode), refusals and failed payments are counted per agent: one agent's 15
refusals trip it, 8 refusals each by two agents do not. Otherwise one agent (or one prompt-injected tool) being refused
on purpose could stop every other agent's spending. Outflow and first-time payees stay global: money that leaves is the
owner's whatever agent spent it. A trip still stops all spending, for every agent (the stop switch has no per-agent
stop), and the reason names the agent (`... by agent intern`). In single-agent mode an agent label on an entry changes
nothing: everything is counted together. This is the default; whether to change it is an owner decision (below).

## Owner-protected (1.14.0)

The breaker's settings live in the MCP client config or `config.env`, which an agent with a shell can edit. Since 1.14.0
they are part of the owner state ([AGENT_PROOF.md](AGENT_PROOF.md)), like the spending limits:

- **Tightening is free.** Turning it on, lowering a count or amount, making a window longer or adding a signal is
  recorded at the next server start and applies at once.
- **Loosening is held.** Turning it off (`LEEWAY_BREAKER=off`, or the line deleted), raising a count or amount, making a
  window shorter or dropping a signal from `LEEWAY_BREAKER_SIGNALS` is held at the next start: the anchored breaker stays
  in force (the stricter of the anchored and the new settings), the start prints a WARNING, the ledger gets an
  `owner_change_held` entry and the owner channels are told.
- **Only the owner key confirms it.** With an owner key anchored, a held breaker loosening is confirmed with
  `leeway-mcp owner-key confirm <id>` and the owner passphrase, in your own terminal. The Telegram owner chat gets the
  held change with a Keep button and no Confirm button, as it cannot lift a stop either: the bot token sits in the MCP
  client config, which the agent may read. Without an owner key the Telegram owner chat confirms it (it is the owner
  channel there, as for `/resume`); without either, nothing can confirm it until you run `leeway-mcp owner-key init`.
  `LEEWAY_ALLOWLIST_PARTIES` is treated the same way: with an owner key only the owner key turns it off
  ([POLICY.md](POLICY.md)). The spending limits stay confirmable in the Telegram owner chat.
  To undo a change you made by mistake, set the old value back and restart: that withdraws it.
- **An owner-state reset keeps it.** After `leeway-mcp owner-state reset` (or an owner state anchored on a ledger that
  already had entries) the state anchored next is on probation, and its bound keeps the strictest breaker the ledger
  recorded (`owner_limits_recorded` entries carry it while it is on), as it keeps the strictest limits. A breaker that was
  on stays on until probation is lifted ([AGENT_PROOF.md](AGENT_PROOF.md), "What lifts probation"), whatever the new
  settings say. The reset prompt, the start WARNING and the doctor row say so.
- **`doctor` says whether it is protected.** The circuit breaker row ends with "owner-protected: on in the owner state;
  turning it off or loosening it is held until the owner key confirms it" (and names a held change), "kept on by the
  probation bound" after a reset, or why not ("not owner-protected yet" before the first start, "not owner-protected"
  with `LEEWAY_UNKEYED_OWNER=agent-can-approve` anchored, where nothing is protected). Without an owner key, where only
  the Telegram owner chat confirms a loosening, the row is a `!`: anything that can read the bot token can confirm too,
  so set an owner key. Where the terminal's own settings are looser, the row shows the breaker a server keeps in force.
  The Owner Console's settings list (the `settings` rows of the state the phone gets,
  [OWNER_CONSOLE.md](OWNER_CONSOLE.md)) shows the same, with `protected_by`: `owner_key`, `probation`, `telegram` or
  none.

How it is stored: the owner state holds the breaker as `limits.breaker` while it is on, with every threshold and the
signals (off is the default and holds nothing, so an owner state anchored by 1.9.1 or earlier reads as off). An anchor
with a breaker value Leeway never writes (a threshold out of the breaker's range or of the wrong type or missing, a
malformed signal or field name, `null`, `false`, `{"on": false}`) is set aside like any other invalid record. A later
record with one (an agent can append it as a tightening, which needs no proof) is taken, as 1.9.1 and earlier take it, on
the same owner state head, and that field is read as the breaker in force: such a value never changes the breaker, and
a held change that carries one says so in its list before you confirm. An anchored value that is not valid puts the breaker on at Leeway's defaults
(or stricter settings), never at thresholds only the running process chose. A confirmation counts for the breaker only
with its own signature (`proof.sigBreaker`, which binds the held change and says the writer showed the breaker), and
with an owner key anchored only when the owner key made it.

A field or a signal of a later version inside `limits.breaker` is not a reason to set a record aside: this version
ignores it for every decision (it compares only the thresholds and signals it knows, and a breaker whose signals are all
unknown to it watches every signal it knows), and a start of this version keeps it in what it writes.

Older versions on the same state folder fail closed:

- Leeway 1.9.1 and earlier do not know the field. They read this version's records to the same owner state head and take
  them (their other limits are what this version reads), and keep reading the breaker from their own settings, as
  before. A decision this version writes carries the v2 and v3 signatures they check.
- A record an older version writes has no breaker: this version keeps the anchored breaker (a start of an older version
  never turns it off here). A confirmation an older version writes never shows the breaker, so it never loosens it:
  confirm such a change again with this version.
- An older version you run on purpose against the state folder runs with the breaker its own settings give it: the
  protection holds in the versions that have it. Pin the version in the MCP client config
  (`npx -y leeway-mcp@<version>`).
- A server of this version on the same folder also checks the breaker over the spends and refusals other processes
  write (when the ledger file changes, every 15 seconds, and right after it starts), not only after its own: what an
  older version writes there trips it, and every process then refuses every spend. Evidence written while a stop is in
  force (a timed self-stop, for example) is checked once that stop ends.

## Limits

- **The settings an older version reads are in the agent's reach.** Since 1.14.0 the owner state holds the breaker
  (above); an agent that runs an older Leeway (1.9.1 or earlier) on the state folder gets the breaker of that version's
  own settings. A stop the breaker already wrote stays until the owner resumes, whatever the settings say later.
  Isolation ([ISOLATION.md](ISOLATION.md)) is what puts the settings and the versions out of its reach.
- **The process that trips it sends the message.** A server process (stdio, HTTP, Firewall, gateway) does. If a CLI
  command wrote the spend or refusal that tripped it, the stop holds but no message is sent; `doctor` and
  `stop --status` show it.
- **It reacts to what already happened.** The spend that crossed the threshold is paid; what was signed before the stop
  is not called back ([STOP.md](STOP.md#limits)). The per-transaction, daily and counterparty limits still bound each
  spend; the breaker bounds how fast the rest can go.
- **`failed_payments` only sees merchants that admit failure.** A merchant that answers 200 with junk is a successful
  payment to Leeway; `outflow` and the limits still bound what it can take.
- **Concurrent payments.** Payments decided at the same moment are all decided before any is recorded, so a burst of N
  parallel payments trips it after all N are signed. The daily limit (which counts open holds) still bounds the burst.
- **Windows use the server clock.** Leeway versions without the breaker ignore it, and versions without the stop switch
  ignore the stop it writes ([STOP.md](STOP.md#limits)).

## Maintainer notes

- **Never add a setting inside `limits.breaker`.** Its shape is frozen as 1.11.0 writes it: `on`, the nine thresholds
  and `signals`. Unknown fields there are carried forward by every 1.11 start, and anything running as the OS user can
  put one into a tightening record (tightening needs no owner), so a later version that gave such a field a meaning
  would read an agent-written value as one the owner set. A new breaker setting goes in an owner state field of its own
  (for example `limits.breakerVelocity`) with its own `knows` entry, which every version already inherits, compares and
  shows like any other owner state field.
- The cross-process check (`breakerCheckNow`) runs on a ledger folder watch (debounced 250 ms, where the platform has
  `fs.watch`), 1 second after start and every 15 seconds. While a stop is in force the evidence stays pending and is
  checked once no stop is.
- Post-trip owner messages (the breaker message and the stop card) are sent for at most 3 breaker trips in any 10
  minutes, decided from the ledger, so every process agrees; the next message sent says how many were not.

## Owner decisions

1. On by default, or opt-in (today: off, `LEEWAY_BREAKER=off`).
2. The default thresholds (today the recommended ones above: 50 % of the daily limit in 15 min, 3 failed paid requests
   to one merchant in 30 min, 3 first-time payees in 60 min, 15 refusals in 10 min).
3. Multi-agent counting (today: refusals and failed payments per agent, outflow and first-time payees global, a trip
   stops everyone). The alternatives: everything global (one agent can freeze the rest by being refused), or a
   per-agent stop (needs a per-agent stop switch, not built).
4. Whether a spend radar rule may also pull the stop (the roadmap sketch's `LEEWAY_RADAR_STOP_ON`). Not built: radar
   runs after the write, in server processes with radar on, while the breaker runs in the writing process under the
   ledger lock, so the very next decision anywhere is refused.

## Tests

`server/test/breaker.js` (offline, every state path, HOME and the OS state folders in a scratch folder; Telegram is a
mock): each signal trips it (outflow through `record`, failed payments through real x402 payments to a local merchant
that answers 500, first-time payees, refusals), just below each threshold does not (and a paid spend in between does
not reset a count), the next payment is blocked, a fresh process and a process with the breaker off both see the stop, the evidence
from before a resume does not trip it again, off never trips, a narrowed signal list is honoured, two processes add up
to one trip, an owner key makes the agent's and a hand-written resume count for nothing while the signed one lifts it,
the owner gets exactly one Telegram message, the settings and the config-file rules.

`server/test/redteam-breaker-r1.js` replays the red team R1 bypasses, each in a fresh process on its own scratch state:
$0 entries seeding payees, small successes between refusals and between failed payments, 2,000 dust spends between two
large ones, thresholds above 2,000, per-agent counting in multi-agent mode, "unconfirmed" in a merchant's 200 receipt
(through real x402 payments to a local merchant), a lapsed hold booked 20 minutes late, and a resume of a non-breaker
stop that must not forget the outflow before it.

`server/test/breaker-owner-guard.js` (1.11.0, offline; Telegram is a mock with a made-up token): the owner state folds
(off, a raised count, a shorter window, a dropped signal are held, tightening is taken, an invalid value is set aside in an anchor and read as the breaker in force in a later record,
records of older versions keep the breaker, a confirmation loosens it only with the breaker signature and, with an owner
key, only by the owner key); with `LEEWAY_TEST_OLDER_110` (an extracted 1.10 `server/` folder) the 1.10 fold reads every
record to the same head; end to end on a default state folder: the breaker deleted from `config.env` stays on and trips,
a raised count and a shorter window are held, tightening is recorded, a Telegram Confirm is refused and the owner key
confirms, `doctor` and the Owner Console settings list say whether it is protected; and the one-tap stop card
([STOP.md](STOP.md#the-stop-card-1110)). Also: an owner-state reset with the breaker removed keeps it on through the
probation bound (and 1.10 reads that folder to the same head), refusals another process wrote with the breaker off trip
an idle server (with `LEEWAY_TEST_OLDER_110`, the writer is the real 1.10), a trip sends the stop card once,
Telegram-only protection is a `!` row, `ledger anchor --send` runs with the owner state in force, a later version's
breaker field is ignored but never loosens it, and an invalid anchored value runs at Leeway's defaults.
