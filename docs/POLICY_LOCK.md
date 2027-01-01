# Policy locks (`leeway-mcp lock`, 1.15)

Not on npm yet (Unreleased 1.15.0).

A policy lock is a promise you sign with your owner key: **"this setting will not be loosened before this date, not even
by me."** For example, "the per-transaction limit stays at most $25 until 2027-03-01". A teammate, a merchant or a fund
can check it: it is shown in `doctor`, in `leeway-mcp lock list` and in your Leeway Verified statements.

A lock only restricts what *you* can do later. It does not lock anyone's tokens or funds, and it earns nothing.

```bash
leeway-mcp lock add LEEWAY_PER_TX_LIMIT_USD --until 2027-03-01           # the value in force now, as a ceiling
leeway-mcp lock add LEEWAY_DAILY_LIMIT_USD=40 LEEWAY_TRADE_ROUTERS --until 90d
leeway-mcp lock add all --until 2027-06-30                                # every lockable setting that is set
leeway-mcp lock extend pl_0123456789abcdef --until 2027-09-30             # only later
leeway-mcp lock list [--json]
```

`add` and `extend` sign with the owner key, in your own terminal. `add` asks you to type the date back, because a lock
cannot be undone. `list` is for everyone.

## What can be locked

| Setting | `SETTING` alone | `SETTING=<value>` |
|---|---|---|
| `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_HARD_CAP_USD`, `LEEWAY_MICRO_ALLOWANCE_USD`, `LEEWAY_MAX_TX_PER_HOUR` | cannot go above the value in force now | cannot go above `<value>` (lower than now: it tightens at once) |
| `LEEWAY_REQUIRE_APPROVAL` | stays on | `=true`: turned on now, and stays on |
| `LEEWAY_EXECUTION_CHAINS` | no chain can be added; execution off stays off | (not allowed) |
| `LEEWAY_TRADE_ROUTERS`, `LEEWAY_TRADE_TOKEN_CAPS` | no router or token can be added, no cap raised | a list of your own, as a ceiling |
| `LEEWAY_TRADE_MAX_LOSS_PCT`, `LEEWAY_TRADE_DAILY_LOSS_USD` | cannot go above the value now | cannot go above `<value>` |
| `LEEWAY_LOOSEN_DELAY` | cannot get shorter | `=<N>h` (or m, d): at least that long |
| `LEEWAY_REDUCE_EXITS` | no exit can be added (unset: none can be) | (not allowed) |

A setting that is not set (no trading routers, no loosen delay) cannot be locked alone: name a value.

`--until` takes `YYYY-MM-DD` (the start of that day, UTC), an ISO time with its zone (`2027-03-01T12:00:00Z`) or
`<N>d` from now. At most 366 days ahead; a lock can be extended later.

## What a lock does

Until its date:

- **The state in force is clamped.** Whatever the owner state says, nothing a lock holds goes past its ceiling. A
  ceiling below the value in force applies at once: a running server picks a new lock up within a minute.
- **A loosening of a locked setting is refused outright.** A server start with a looser value holds it as usual, and
  the held line says `LOCKED: lock pl_… holds LEEWAY_PER_TX_LIMIT_USD until <date>`. `owner-key confirm` refuses it,
  even with the owner key, and the Telegram card has no Confirm button. A change that stays within the ceiling is not
  refused (with `LEEWAY_PER_TX_LIMIT_USD=40` locked, a raise from $25 to $35 is held and confirmed as usual).
- **A confirmation written by hand is clamped anyway.**

After the date the lock is gone: the normal hold, confirmation and [loosen delay](LOOSEN_DELAY.md) apply.

## The record

A lock is an `owner_policy_lock` entry in the hash-chained ledger:

```
{ kind: "owner_policy_lock", policyLock: { lock: "pl_<16 hex>", op: "add" | "extend", rules, until, at, key, sig } }
signed payload (canonical JSON): { t: "leeway-policy-lock", v: 1, lock, op, rules, until, at }
```

- It is append-only: nothing removes an entry from the ledger.
- A lock counts when its signature verifies under `key` and that key is an owner key of the owner-state history (the
  owner key in force, or one you rotated away from: rotating the key does not end your locks).
- Its date is the latest `until` of its valid entries. An `extend` to an earlier date changes nothing; one with other
  rules is ignored.
- Any other lock entry (not signed by an owner key of this history, a bad signature, rules Leeway never writes, a date
  more than 366 days after signing) is ignored, and `doctor` shows it as a `!` row.

## Who can create one

Only the owner key, in a terminal, and only while it is confirmed:

- **No owner key** (a Telegram owner chat only): refused. Anyone who reads the bot token could sign a Telegram
  attestation, so a lock could be forced on you.
- **An owner key on probation** (unconfirmed): refused. A lock cannot be undone, and Leeway cannot tell you from the
  agent until the key is confirmed. The reader applies the same rule: a lock counts only when it is signed with an owner
  key that was in force confirmed (not on probation) in the owner state's history, so a lock an unconfirmed key signs
  by hand and appends to the ledger is ignored, and `doctor` lists it.

## Leeway Verified

A statement issued while a lock is in force carries it in `limits.locks`:

```json
"locks": [{ "id": "pl_0123456789abcdef", "until": "2027-03-01T00:00:00.000Z",
            "rules": { "LEEWAY_PER_TX_LIMIT_USD": 25, "LEEWAY_TRADE_ROUTERS": "sha256:…" } }]
```

and the summary line says `locked until 2027-03-01: LEEWAY_PER_TX_LIMIT_USD <= 25, ...`. A list that names addresses
(routers, token caps, exits) is shown as the SHA-256 of its text unless you issue with `--disclose lists` (not salted: someone who guesses a short list of well-known routers can confirm the guess). Older
verifiers ignore the field. See [VERIFIED.md](VERIFIED.md).

## Limits

- **An `owner-state reset` does not end a lock.** A lock stays in force after a reset, even when the owner state is
  anchored again with another owner key (or none): a lock signed with an owner key of the owner state before the reset
  still counts. Leeway reads those keys from the file the reset moved aside: first the one the reset names
  (`<owner state file>.reset-<the reset's time>`, next to the ledger), then any other `<owner state file>.reset-*` or
  `<owner state file>.unrecorded-*` file (every one, so decoy names do not hide it; a start moves the owner state aside
  as `.unrecorded-*` when the ledger records a reset nobody ran through `owner-state reset`). A file counts only up to the last owner-state head the ledger recorded
  before the reset, and only when it holds the anchor and every one of those heads. Records appended to it after that
  head add nothing, so a planted file adds no key, and only keys that were confirmed then count, as above.
- **Lock reads fail closed.** When the lock entries or the ledger's owner-state heads cannot be read (a read error, not a
  missing file), the locks the process read before stay in force, owner confirmations are refused,
  and `doctor` and the start log say why. A ledger that is there but cannot be opened (a permission error, or on Windows
  a file another program holds open) is such a read error, never an empty ledger. A running server reads them again
  every minute until it can, and says once when the read error starts and once when it ends. A server does not start
  while the ledger cannot be opened: the owner state is checked against the ledger, and a ledger it cannot read is
  never taken for one that never recorded it (nothing is moved aside or anchored).
- **Lock dates are bounded by the ledger.** A lock's dates are signed by whoever signs it, so the ledger bounds them: a
  lock entry signed at a time after the ledger clock at its entry (the latest time the ledger had recorded then) counts
  for nothing, and its date is at most 366 days after that clock. That clock is also bounded by the entries after the
  lock entry (their earliest time, plus a day), so an entry dated ahead cannot make a lock that counts for nothing today
  count later: the same ledger reads the same whenever it is read. No lock reaches more than a year past the ledger it
  is in.
- **The moved-aside file gone or unreadable.** Anything running as your OS user can delete that file after a reset, or
  take away its own read access to it. It can also make a reset itself, before which it appended lock entries signed with
  a key of its own. The keys of the locks from before such a reset can then no longer be checked, so those lock entries
  count by their own signature: yours, and any the agent wrote. Such a lock (`doctor` marks it, and names the file) is
  a ceiling only: it holds the limits in force down until its date, it never refuses a confirmation, and the locks do not
  read as unknown. So the agent can hold its own limits down for up to a year this way, never loosen one, and never
  stop your confirmations, a key rotation included.
  To end the locks an agent signed this way, run `leeway-mcp owner-state accept-reset` with the owner key in force: the
  ledger entry carries your signature over that reset, and from then on the locks of the owner states up to it whose
  keys cannot be checked count only when an owner key of the owner state in force signed them (the key in force, or one
  that was in force before it: a later key rotation keeps the accept). (Accepting a reset you accepted already, before
  this signature existed, works again once.) Restoring the file (`<owner state file>.reset-<time>`) ends them too.
  The same accept ends your own earlier locks when you reset with a new owner key and the moved-aside file is lost:
  the start warning asks you to accept the reset, and their keys can no longer be told from the agent's.
  **Without an owner key** (no key, or a Telegram owner chat only) there is nothing to sign the accept: such a lock holds
  its ceiling until its date, at most 366 days. The way out before then is an owner key: `owner-state reset`, set up the
  key, then `owner-state accept-reset` with it.
  What that leaves: an agent that makes a reset, deletes the file, and gets a key of its own anchored at the next start
  can sign the accept too, and the locks your earlier key signed then stop counting. That is loud (a reset entry, a
  warning at every start, `doctor`), and a key anchored after a reset is on probation (unless `LEEWAY_OWNER=self` is
  declared, which puts nothing on probation): its limits are bounded by Leeway's defaults and the strictest limits the
  ledger recorded, and it loosens nothing until it is confirmed. With `LEEWAY_OWNER=self` the agent is declared its own
  owner, and the lock does not hold against it (an older Leeway that reads no locks would not either).
- **The agent can refuse your confirmations for a while.** What makes the locks unknown (a ledger that cannot be read)
  refuses every owner confirmation until it is fixed, which an agent with a shell can cause. `doctor` says why.
  Rejecting a change, `owner-state cancel`, `owner-state reset` and accepting a reset still work, so you are never
  locked out of recovery. A moved-aside file that cannot be read does not refuse anything (above).
- **Off-chain.** A lock lives in your ledger and depends on the owner's state files next to it. A reset is loud (a
  ledger entry, a warning at every start, `doctor`). An on-chain anchor that needs no file is planned (below).
- **A lock binds Leeway, not your key.** Someone with your owner key and your machine could run an older Leeway that
  does not read locks (one version per state folder: [AGENT_PROOF.md](AGENT_PROOF.md)).
- **A lock entry copied to another install** of the same owner counts there too: it is your own signature.

## Planned: an on-chain anchor

A tiny contract with no admin and no early exit: `lock(bytes32 rulesHash, uint64 unlockAt)`, `extend(id, later)`,
events only. The owner key (or the owner's wallet) sends the hash of the signed lock payload. Verified statements then
name `chain:contract:id`, and a verifier checks on chain that the lock exists, has not expired and has the same hash,
without trusting your ledger. That also survives an `owner-state reset`.

See also: [THREAT_MODEL.md](THREAT_MODEL.md) (S82), [LOOSEN_DELAY.md](LOOSEN_DELAY.md), [VERIFIED.md](VERIFIED.md).
