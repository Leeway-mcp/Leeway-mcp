# Stop switch: freeze every spend at once

> **New in 1.9.0**.

If an agent starts doing something you did not expect, one command, or `/stop` in your Telegram owner chat, makes
Leeway refuse every payment and transaction the agent can make. That includes the agent wallet tools, x402 and MPP,
Leeway Firewall in front of your own wallet, and the MCP spend firewall in front of other wallet and payment servers.
Only you can lift the stop.

```bash
leeway-mcp stop --reason "agent looped on x402"     # anyone may stop: no passphrase
leeway-mcp stop --for 30m                            # a stop that lifts itself after 30 minutes
leeway-mcp stop --status                             # exit 0 / 3 / 4 / 5, see below (--json for scripts)
leeway-mcp resume                                    # owner only: asks for the owner passphrase
```

`stop` and `stop --status` work even when `config.env` is invalid (they warn about the file); every other command,
`resume` included, still refuses to run until the configuration is fixed.

`stop` also never refuses on a typo (since 1.10): a mistyped or unknown option (`stop -f`, `stop --resaon x`), an
option without its value, or a `--for` that is not a duration (`--for 30`, `--for 2q`, `--for 0m`) still records the
stop, and then prints a warning on stderr that names the problem, with the usage line. Exit 0, as for any recorded
stop. A bad `--for` stops without an end: only the owner's resume lifts it. `--for` given twice (`--for 5m --for 2h`)
takes the safer value, the longest, or no end if one of them is not a duration; `--reason` given twice records both.
Each prints a warning. `stop --status` only reads, and refuses an
unknown option with exit 2 like every other command ([EXIT_CODES.md](EXIT_CODES.md)).

The circuit breaker ([BREAKER.md](BREAKER.md), `LEEWAY_BREAKER=on`) pulls the same switch by itself when money leaves
too fast or the agent keeps failing or being refused: its stop is `by: breaker`, and only you lift it, like any other.

In the Telegram owner chat: `/stop <reason>`, `/status`, `/resume` (`/resume` only on an install without an owner key,
see [Who can resume](#who-can-resume)). Commands from any other chat are ignored. Telegram keeps messages sent while no
Leeway process was reading the chat and may deliver an update twice, so:

- a command older than two minutes is ignored, and so is one that carries no date;
- a `/resume` sent before the stop it would lift is refused (the message date is compared with the latest stop), so a
  queued `/resume` never lifts a stop written after it;
- each command is acted on once: the stop or resume entry records the Telegram chat and message id with an attestation
  under the bot token (an agent without the token cannot plant one), and a message whose exact id is already in the
  ledger is not acted on again; the chat is told so ("Already done: this /stop is ledger entry N"), never silence;
- the polling position is kept in memory only, never in a file an agent could set so high that Telegram drops every
  update (a `telegram-offset.json` from an earlier build is ignored). After a restart Telegram delivers what was not
  confirmed yet, and the rules above decide;
- `/resume@SomeOtherBot` (a command addressed to another bot in a group) is ignored.

In a group owner chat, any member can send them, as any member can press the approval buttons there.

### The stop card (1.11.0)

Send `/stopcard` in the Telegram owner chat: the bot answers with one message and one button, **⛔ Stop all spending**
(since 1.15 a second one, **🔻 Reduce-only**: see [Reduce-only stop](#reduce-only-stop-115)).
Leeway also sends it once after each circuit breaker trip ([BREAKER.md](BREAKER.md)), after the breaker's message. Pin it
to keep it at hand. A press stops every spend exactly as `/stop` does (a `spend_stop` entry by `telegram:stop-card`,
every Leeway process on the ledger, revokes still pass), and the chat is told how to lift it. The entry records the
chat, the card's message id and the Telegram user id of who pressed it.

- Only a press in the owner chat counts: the same check as `/stop` (the chat the message is in). The card works wherever
  `/stop` does, also while a changed bot or chat is held for the owner (the approval buttons are refused then): a stop
  only tightens. A press from any other chat is answered "Not authorised" and stops nothing; `/stopcard` from another
  chat gets no card.
- A press while spending is stopped writes nothing (since 1.15, except **Stop all spending** over a reduce-only stop:
  that tightens it to a full stop). The card keeps its button (it is never edited), so the same pinned
  card stops again after a resume.
- There is no resume button. Lifting the stop is what it always was ([Who can resume](#who-can-resume)): with an owner
  key, `leeway-mcp resume` and the passphrase in your own terminal; without one, `/resume` in the chat or the CLI. In a
  group owner chat any member can press it, as any member can send `/stop` (it only tightens).

### Reduce-only stop (1.15)

A full stop also blocks the trades that would close a position. During an incident, a trading bot often has to get out
of a position: sell the volatile asset back to a stablecoin, withdraw collateral, repay a loan. A **reduce-only stop**
blocks every new position but still lets the bot sign the exits the owner listed, and only when the simulation shows
value coming back to the wallet.

```bash
leeway-mcp stop --reduce-only --reason "market moved, closing out"   # anyone may: it only tightens
leeway-mcp resume --reduce-only    # owner only: from a full stop to reduce-only (asks for the owner passphrase)
leeway-mcp resume                  # owner only: lifts it, as any stop
```

In the Telegram owner chat: `/reduce <reason>`, and the stop card's second button, **🔻 Reduce-only**. `/status` and
`stop --status` say which mode is in force (`--json`: `"mode": "reduce"` or `"full"`; exit 3 in both modes).

**The exit list** is `LEEWAY_REDUCE_EXITS`, comma separated, one entry per contract and method:

```
[kind:]chain:0xcontract#0xselector[@w.w...]
```

| Kind | What it may do while reduce-only |
|---|---|
| `exit` (default) | Something priced comes back to the wallet and no base asset leaves it (a withdraw, a close). Needs `@w`, or `@none` when the method takes no receiver |
| `swap` | Every asset that leaves is not a base asset, every asset that arrives is one (sell into a stablecoin). The only kind that may send native value |
| `repay` | Assets only leave, to repay a debt. Needs `@w`: the word that names whose debt (onBehalfOf) must be the wallet |

`@w` lists calldata word indexes (0-based, after the selector) that must equal the sending wallet: a receiver, an
owner, an onBehalfOf. **Any method that takes a receiver, owner or onBehalfOf argument needs `@w` on that argument.** A
position held inside a protocol (a perp, a short, collateral that is not a wallet token) leaves no wallet balance to
measure when it is closed, so the receiver word is what keeps its value from going to someone else. An `exit` entry
therefore names its `@w` words, or says `@none`: the method takes no receiver and pays the caller (a `claim()`, a
`close(id)` that pays `msg.sender`). An `exit` entry with neither is a configuration error. Under `@none`, a call whose
calldata names an address other than the wallet is refused: a word with twelve zero bytes and then a value of at least
2^100 reads as an address (an amount, an id or a flag is below that, and an address that low takes about 2^60 tries to
find), and a protocol can credit such a receiver inside, with no transfer to trace. List that word as `@w` instead.
When a word is an address that is not a receiver (the asset of a Compound v3 `withdraw(asset, amount)`, a market), or a
large number that reads as one (a Uniswap price limit near its maximum), say so with `!`: `@none!0` does not read
word 0 as an address, `@none!0.3` neither word 0 nor 3. A list that is the stricter of two (an environment list and
a config file, or a policy lock's list) can carry both kinds: `@2.none` means word 2 is the wallet and no other word
names an address; a `!` word counts only where both lists exempt it, and `@none` changed to `@w` is a loosening.

**`@none` is a best effort, not a parser.** Calldata carries no types: an address packed into one word with other data
(a `uint96` and an address), or inside a `bytes` argument, is not seen. What binds where an exit pays is the traced
transfers (value to an address the transaction names is refused) and the `@w` words. So list `@none` only for a
method whose arguments name no address you do not control, and `@w` for any argument that is a receiver. A DEX router is a `swap`
entry, never an `exit`. Example, for an Aave pool withdraw and a router on Base:

```
LEEWAY_REDUCE_EXITS=base:0xa238dd80c259a72e81d7e4664a9801593f98d1c5#0x69328dec@2,swap:base:0x6131b5fae19ea4f9d964eac0408e4408b66337b5#0xe21fd0e9
```

Unset or `none`: no exit, so a reduce-only stop lets only revokes through, as a full stop does. **Base assets**
(`LEEWAY_REDUCE_BASE`, `chain:0xtoken` or `chain:native`, environment only): unset, the known stablecoins of each chain.

**What an exit must show** (all of these, or the action keeps the stop's deny, with the reason why it is not an exit):

- every call is on the list (contract, chain and selector), and every listed `@w` word is the wallet;
- one kind per transaction; no native value except on a `swap`;
- a simulation that measured every balance, every leg priced, no allowance or authority granted;
- `exit` and `swap`: value comes back, and the loss (USD out minus USD in) is at most `LEEWAY_TRADE_MAX_LOSS_PCT` of
  what leaves, 3% when it is unset;
- `exit` and `repay`: no value goes to an address the transaction names other than the wallet (a receiver argument the
  simulation traces a transfer to), and an `exit` where nothing leaves the wallet has a simulation that traced every
  transfer;
- `exit`: a token that is not a base asset arrives for one that leaves (a rotation: WETH for PEPE, an aToken for its
  WETH) only when `LEEWAY_TRADE_DAILY_LOSS_USD` is set. A rotation counts into that daily loss cap, and one that crosses
  it turns the reduce-only stop full. Otherwise add the arriving token to `LEEWAY_REDUCE_BASE`, or list the call as a
  `swap`;
- `repay`: nothing arrives.

An exit is then checked as any action: recipient screening, strict contract calls, the trading limits (router list,
token caps, loss per trade) and the gate. It is exempt from the daily loss cap (closing a losing position must stay
possible), but its loss is still recorded; a rotation is not exempt (above). The signers check the mode again right before they sign: an exit passes
only while the stop in force is still reduce-only and only for the exact calls the check let through. A Safe module plan,
a spend the on-chain permission funds, `execute_swap`, x402 and MPP payments and the MCP spend firewall's upstream tools
stay refused in reduce-only mode (1.15): exits go through `send_transaction` or the Leeway Firewall.

**The trading daily loss stop can be reduce-only** (`LEEWAY_TRADE_LOSS_STOP=reduce-only`, [TRADING_LIMITS.md](TRADING_LIMITS.md)):
when the day's trade losses reach `LEEWAY_TRADE_DAILY_LOSS_USD`, Leeway writes a reduce-only stop (by `breaker`, signal
`trade_loss`) instead of a full one, so the bot can still close its positions through the exits on the list. You lift it
as any stop (`leeway-mcp resume`, or `resume` from a full stop written over it). Every other circuit breaker trip is a
full stop. The default is `full`, and the `trading` template keeps it.

**Strictest wins.** A full stop over a reduce-only one (a `/stop`, the card's first button, the circuit breaker, a full
daily loss stop) makes the mode full until it is lifted. A reduce-only stop over a full one changes nothing.
`resume --reduce-only` writes the reduce-only stop first, then the resume of the stops before it, under one lock: there
is no moment without a stop. A stop the copies outside the state folder hold reads as a full stop.

**Anchored.** The exit list and the base assets are part of the owner state (`limits.reduce`). Adding or widening an
exit, or changing the base assets, in a client config is held until the owner confirms it; with an owner key, only the
owner key confirms it (not the Telegram owner chat). An untrusted `config.env` may narrow the list (env ∩ file), never
add to it. Older Leeway versions read a reduce-only stop as a full stop.

`doctor` shows a `reduce-only exits` row (how many exits are in force, their kinds and the base assets) and the stop
switch row says `REDUCE-ONLY` while one holds.

### `stop --status` exit codes

| Exit | Meaning |
|---|---|
| 0 | not stopped |
| 3 | stopped |
| 4 | stopped here, but the ledger holds a resume of that stop that this process does not accept, and says why: a Telegram attestation it cannot check (no bot token here), a Telegram resume next to an owner key (a server started before the key may still obey it), an unsigned resume (a process run with the unkeyed opt-out would accept it), or a signature that does not verify here. Other processes may treat spending as **resumed** and may be paying. If you did not resume, run `leeway-mcp stop` again |
| 5 | the ledger fails verification or went backwards (cut back or replaced: the head copies name entries it no longer has): every Leeway process refuses every spend, the stop state is unknown (`leeway-mcp ledger verify`) |

`--json` carries `stopped` (every spend is refused here), `mode` (1.15: `full`, `reduce` or null), `servers_may_pay` (some Leeway process may be paying: not stopped, or an unverified resume; read this one in a monitor), `ledger_ok` (and `ledger_error`), `stop` and `unverified_resume` (with `why`). `doctor` shows the same
states (an unverified resume is a `✗ stop switch` row), and so does `leeway-mcp watch`.

## How it works

- `stop` writes a `spend_stop` entry to the hash-chained ledger. Every Leeway process that uses that ledger reads it at
  its next decision: the stdio MCP server, the HTTP server, the Firewall, the MCP gateway and the CLI. Nothing needs a
  restart. To remove the entry, someone would have to break the hash chain, and a broken or rewound ledger already
  stops all spending. With the default ledger path, the stop in force is also copied to two files outside the state
  folder (next to the ledger head copies, `stop-*.json`): a ledger cut back to before the stop, even one an
  `owner-state reset` then accepted, still reads as stopped, and `resume` first writes the stop back into the ledger.
- While stopped, every policy decision is `deny` and names the stop (`policy_check`, `my_budget` and every adapter show
  it). `execute.gate()` checks again when a spend reaches it, so an approval you gave before the stop, a budget session,
  a grant or a mandate cannot slip through. The MCP gateway's `execute` tools (Oak's `oak_execute`, [WALLET_PRESETS.md](WALLET_PRESETS.md)) sign an action a prepare call returned; the stop is one of the brakes they read again before that signature, so an action prepared before the stop is refused while it holds, and after the resume it waits for your decision instead of being signed on its own. An approval is checked a third time where it is used, under the ledger
  lock, so a stop written between the gate's check and the approval's use still blocks the signature. The approval is
  not used up: it still works after you resume, if it has not expired by then.
- The signer checks the stop once more right before every signature: each transaction, each call of a batch sent call
  by call (each waits for the receipt of the one before), each smart-account user operation, typed data and the x402 /
  MPP payer, and every send on the on-chain limits path (a funded spend, the x402 funded pull from your wallet). A spend
  that passed the gate just before the stop landed is refused at the last step too; for a batch, the calls already
  confirmed stay on chain and the error says which. A
  revoke (below) and the agent's own kill switch on an on-chain spend permission (`revokeAsSpender`) still sign. Only a
  signature already handed to the wallet before the stop completes.
- One thing still passes the stop: a pure allowance-to-zero with no value, from the agent wallet or through Leeway
  Firewall. During an incident cutting allowances is exactly what you want. Calldata decides:
  - an ERC-20 `approve(spender, 0)` on a token Leeway knows (its token registry: USDC, WETH and the other listed
    tokens), and a Permit2 `approve(token, spender, 0, expiration)` on the canonical Permit2
    (`0x000000000022D473030F116dDEE9F6B43aC78BA3`): they pass under the bounds below;
  - `approve(spender, 0)` on a contract Leeway does not know (on an ERC-721 the same calldata approves token #0) is
    parked for your approval, never refused; once you approve it, that exact call passes the gate and the signer;
  - anything else (an approve with an amount, `increaseAllowance`, `setApprovalForAll`, Permit2 `lockdown`, a batch,
    a value) is refused while stopped.

  A revoke still goes through every other check, so it may still ask you.
- A revoke passes the stop **without you** only when it is cheap and real, so an agent cannot burn the wallet's gas on
  revokes while stopped: priced at most $1 with its fee (fee fields a client sets count), the allowance it zeroes is not
  0 already (read on chain at that moment; an unreadable allowance counts as 0), at most 10 such revokes per stop, and
  each token + spender once per stop. The slot is taken under the ledger lock and recorded there (a `stop_revoke`
  entry) before anything is signed, so parallel calls and other processes cannot pass more; a second revoke of the same
  allowance while the first is on its way goes to you. Any other revoke while stopped is parked for you (an approval
  request), never refused.
- Refused spends are written as `policy_denied` events, so spend radar sees them. What the agent gets back says
  "spending is stopped" with the stop (x402, MPP, transactions, swaps), not a bare "policy denied".
- The stop reason is the stopper's own text (an agent can stop too). Leeway shows it labelled as such everywhere
  (`reason given by cli (their words, not Leeway's): "…"`), so an instruction in it does not read as Leeway's. A
  reason the agent wrote (`stop_spending`) reads `reason: [agent-written, not from Leeway] "…"`; the circuit
  breaker's own reason is Leeway's and reads `reason (from Leeway): circuit breaker: …` (`stop --status`, `doctor`,
  `watch` and Telegram `/status` alike).
- Stop notifications from the CLI are rate-limited: at most 3 in any 10 minutes (counted from the ledger, so across
  processes). A loop of `leeway-mcp stop` cannot flood your channels and bury approval prompts; the stops themselves
  are all written.
- `doctor` shows a `✗ stop switch` row and exits 1 while stopped, and for an unverified resume (`doctor --health`, the
  container health check, only warns in both cases: a stopped server is healthy, and a failing check would restart the
  container in a loop). `my_budget` returns `stopped` and
  `effectiveRemainingUsd: 0`.

## Who can resume

A `spend_resume` entry lifts the stop it names (by ledger seq and entry hash) and every stop before it. It counts only
with a proof:

| Install | What resumes |
|---|---|
| Owner key | `leeway-mcp resume` in your own terminal, signed with the owner key in force. The Telegram owner chat can stop, not resume |
| Owner key on probation (1.9.0: unconfirmed, [AGENT_PROOF.md](AGENT_PROOF.md#who-goes-first)) | Nothing until the key is confirmed: lifting a stop is a loosening, and Leeway cannot tell whether you or the agent created the key, so `leeway-mcp resume` refuses before it asks for the passphrase (and a resume already in the ledger is reported as unverified). A stop given with `--for` still lifts itself. Confirm the key (Confirm in a Telegram owner chat anchored before it, or `setup` on a fresh state folder: the stop copies outside the state folder keep the stop), then `leeway-mcp resume` |
| No owner key, Telegram owner chat | `/resume` in the Telegram owner chat |
| No owner key, `LEEWAY_UNKEYED_OWNER=agent-can-approve` | `leeway-mcp resume` without a signature. Nothing tells it apart from the agent, as for every owner action without a key |
| No owner key, no opt-out, no Telegram | Nothing but time: use `--for`. An owner key created now is on probation (it appears after Leeway's first start with nothing to confirm it) and lifts no stop; `setup` on a fresh state folder gives a confirmed key, and the stop copies outside the state folder keep the stop until that key resumes it. `leeway-mcp stop`, `resume` and `owner-key init` say so on such an install (1.9.0), and name no Telegram chat. On a state folder no server has started on yet (a stop given before the first start), a key created now is confirmed at the next start, so `owner-key init`, one start, then `leeway-mcp resume` lifts the stop: `stop`, `resume` and `doctor` say that there instead (1.13) |

A resume with a signature that does not verify, a resume signed by another key, an unsigned resume where a proof is
needed, or a valid resume copied from another ledger counts for nothing. A stop written after a resume needs a resume of
its own. In team mode, `/resume` in the group chat is refused: resume from the CLI with the owner key.

With an owner key, Telegram is stop-only: a `/resume` in the chat is refused and a resume with a Telegram attestation
counts for nothing. This holds from the moment the owner key file exists: a server started before `owner-key init` (its
key is loaded at start) already refuses Telegram resumes, and keeps a stop until it is restarted with the key. The bot token sits in files an agent on the same machine can often read, and with it the agent could
make the chat's attestation itself; the owner key is the proof it cannot make. (Owner decision: this is the safe default.
Allowing Telegram resumes next to an owner key again would be a setting of its own.)

A process reports every resume of the stop in force that it does not accept as **unverified** (`stop --status` exit 4
with the reason, a `✗` row in `doctor`, an amber status in `watch`), and keeps the stop. The usual case: a Telegram
resume read by a process without the bot token (often your own shell), which cannot tell a real one from a forged one,
while the servers that hold the token treat spending as resumed. Also a Telegram resume read where an owner key is set,
since a server started before the key may still obey it.

Every resume is announced: each Leeway server process with an owner channel checks the ledger for resume entries every
few seconds, and once when it starts, and sends "spending RESUMED" with who wrote it, how it was proven and whether that
proof verifies there, whatever process wrote it. A resume written while no server ran is announced by the next server
to start (within 24 hours). Which resumes were announced is recorded in the ledger (`resume_announced`, under the lock),
so each is announced once. An agent that holds the bot token could also write that record; on an install with an owner
key a Telegram resume does not count anyway. If it was not you, `/stop` or `leeway-mcp stop` again.

## Limits

- **Against an agent with a shell running as your OS user, this is defense in depth, not a boundary.** Such an agent
  can always stop spending (harmless; it can also keep spending stopped, which is intended: stopping only tightens). To lift a stop it needs one of: the owner passphrase; the Telegram bot token
  (usually in the MCP client config or `leeway.env`, which it can read: with the token it can make the chat's
  attestation itself, as it can for Telegram approvals; this only works on an install without an owner key, and the
  resume is announced to you); or to cut the ledger back and also delete the stop copies
  outside the state folder and the head copies (loud while any of them remain). It could also read the wallet key and
  sign outside Leeway, as described in [AGENT_PROOF.md](AGENT_PROOF.md). Only isolation bounds all of that
  ([ISOLATION.md](ISOLATION.md)).
- **What was signed before the stop is not called back.** An x402 or Circle Gateway authorization already given (Gateway
  authorizations stay valid for days and settle in batches), an `upto` hold, an on-chain token allowance, a Safe
  proposal already made, an on-chain spend permission: the stop keeps Leeway from signing anything new, it does not undo
  these. Revoke allowances (allowed while stopped, above), `revoke_onchain_permission`, and reject pending Safe
  proposals in the Safe.
- A resume is checked against the owner key and the Telegram bot in force **now**. After an owner key rotation, a new
  bot token, or creating an owner key on an install that used Telegram resumes, an older resume no longer counts, so a
  stop it lifted holds again until you resume once more. This is on purpose: when in doubt, Leeway stays stopped.
- If `leeway-mcp stop` says the ledger is locked, something holds the ledger lock (an agent can keep a lock file fresh).
  Spending is frozen then too (no spend is reserved without the lock); find the holder (`doctor`).
- A stop's time is the clock's: a stop asked for with a later date is dated now. Two installs with separate ledgers
  that share one bot token: whichever process polls gets `/stop`, and stops its own ledger only.
- The copies outside the state folder are kept for the default ledger path only, like the head copies; a custom
  `LEEWAY_LEDGER` / `LEEWAY_LEDGER_LOG` path (a Docker volume) relies on the ledger alone.
- Leeway versions without the stop switch ignore `spend_stop` entries. Do not start an older Leeway on the same state
  folder during an incident.
- The stop covers what goes through Leeway. A wallet the agent can reach without Leeway (a key in its own environment,
  another MCP server not behind the gateway) is not stopped. `leeway-mcp scan --suggest` lists such bypasses.

## Tests

`server/test/spend-stop.js` (offline): the decision and the gate while stopped, an x402 payment refused and nothing
recorded as spent, the revoke exemption (calldata decides, not the label), an owner approval from before the stop not
used, a second process seeing the stop, `stop --status`, timed stops, forged and copied resumes, the CLI with an owner
key (no terminal, wrong passphrase, another key, the right one), the Telegram commands from the owner chat only and not
when stale, two wallet upstreams behind a running gateway stopped together, and a ledger cut back to before the stop
plus an owner-state reset (the copies outside the state folder keep it stopped). `scripts/demo-one-budget.mjs` is the
filmable version of the gateway part (`test/demo-one-budget.js`).

`server/test/breaker-owner-guard.js` (1.11.0, offline, a Telegram mock with a made-up token) covers the stop card: one
button, `/stopcard` answered only in the owner chat, a stranger's press ignored, the owner's press stopping once, a
second press writing nothing, the polling loop answering the press without editing the card, and, after a card stop,
`/resume`, an unsigned, a Telegram-attested, a piped and a wrong-passphrase resume all refused with an owner key, the
signed `leeway-mcp resume` lifting it.

`server/test/gateway-presets-stop.js` (offline): the gateway presets' `execute` tools and the stop. An `oak_execute` of
an action prepared before `leeway-mcp stop` is refused with the stop named and nothing forwarded (no request either),
a new prepare is refused by the gate, and after `resume` the refused action waits for the owner while one prepared
before the stop and not tried during it is signed once.

`server/test/redteam-stop-r1.js` (offline): the red team R1 findings as regressions. A queued `/resume` sent before a
newer stop, a re-delivered one, one without a date and `/resume@SomeOtherBot` do not lift the stop, and a re-delivered
`/stop` writes one stop; a forged Telegram resume reads as unverified in a shell without the token (exit 4, `doctor`)
and is announced; with an owner key Telegram can stop but not resume; `stop` works with an invalid `config.env` and
`resume` refuses; revokes while stopped (a $20 fee, an allowance already 0, the same revoke twice, more than 10 per
stop) go to the owner; the signer refuses payments, batches, typed data and payer signatures while stopped but signs a
revoke and `revokeAsSpender`; `stop --status` on an edited ledger exits 5; stop notifications are rate-limited and the
reason is labelled.

`server/test/redteam-stop-r2.js` (offline, `test/redteam-stop-r2/`): the red team R2 proofs of concept as regressions.
Through the real Telegram polling loop and across restarts: a planted `telegram-offset.json` and a planted message id
silence nothing, a re-delivered command is answered "already done", `@OtherBot` and undated or queued commands. A stop
written between the calls of a sequential batch, in the on-chain limits send, and `wallet.js sendCalls` while stopped.
Revoke bounds with 15 parallel calls and 12 processes. An owner key created while a server runs, a resume written while
no server ran, the notice's proof labels and size, `stop --status` after a rewind (exit 5), timed stop copies, the
`watch` label, broken agent-writable files. From the integration run: a Permit2 revoke and an `approve(spender, 0)` on an
unknown contract while stopped (bounded, or the owner), and `doctor --health` while stopped.

`server/test/spend-stop-race.js` (offline): the race between a stop and an approval's use. A second process holds the
ledger lock while the gate passes its first stop check and waits; that process writes the stop and lets go; the
approval is refused under the lock, not used, nothing is recorded as spent, and the same approval works once after the
resume. Without the check under the lock this test fails (the payment is signed).
