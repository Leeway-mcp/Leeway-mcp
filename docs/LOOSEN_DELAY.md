# Delayed loosening (`LEEWAY_LOOSEN_DELAY`, 1.15)

Not on npm yet (Unreleased 1.15.0).

Since 1.5.2, Leeway holds a looser setting until the owner confirms it, with the owner key or in the Telegram owner chat
([AGENT_PROOF.md](AGENT_PROOF.md#what-152-adds-on-a-shared-machine)). That stops an agent that edits the config. It does
not stop someone who has your owner passphrase or your Telegram owner chat and confirms the change themselves.

With a loosen delay, a loosening you confirm is **queued**. It is in force only after the delay, and until then you can
cancel it. A tightening still applies at once.

```
LEEWAY_LOOSEN_DELAY=6h      # off (default), or <N>m, <N>h, <N>d: from 1m to 30d
```

The `trading` agent template sets `6h` ([TEMPLATES.md](TEMPLATES.md)).

## What waits

Everything a confirmed change loosens in the **limits** and **execution**:

- a higher limit (daily, per transaction, hard cap, micro allowance, velocity, grant, session and intent caps, the
  reservation TTL);
- `LEEWAY_REQUIRE_APPROVAL` turned off;
- an address taken off the denylist, a counterparty budget raised or removed, an allowlist entry added or the allowlist
  removed, a looser `LEEWAY_NEW_RECIPIENT`;
- the circuit breaker turned off or loosened, a 1.11 switch turned off;
- the trading limits loosened (a router or token added, a cap or loss limit raised), a reduce-only exit added;
- execution turned on or a chain added;
- a shorter loosen delay, or the delay turned off.

**What does not wait:**

- **Tightenings:** they apply at once, as before.
- **Owner identity changes:** another owner key, the key removed, the opt-out, another Telegram chat. They apply when
  confirmed. Delaying a key rotation would help whoever holds the old, possibly stolen, key, and a cancel would put that
  key back. A change that does both applies the identity part at once and the limits part after the delay.
- **Stops and resumes:** they are not owner-state changes.

**Shortening the delay waits the old delay.** Going from `6h` to `1h` (or `off`) is a loosening like any other: it is
held, and once confirmed it waits 6 hours. A limit raised and confirmed right after it waits for the delay change too:
until the first change is in force, the state before it (the old limit and the old delay) stays in force. With an owner
key, only the owner key confirms a shorter delay; a Telegram button does not.

## What you see

When you confirm:

```
$ leeway-mcp owner-key confirm C3AAB9BC1082437F2
owner change C3AAB9BC1082437F2 confirmed (signed with the anchored owner key) and QUEUED: the loosen delay (6h) applies,
so it is in force at 2026-12-31 01:52 UTC. Until then the settings before it stay in force; ...
To cancel it: leeway-mcp owner-state cancel C3AAB9BC1082437F2
```

- **Telegram:** the owner chat gets a card with the items, the time it applies and a **✕ Cancel this change** button.
  Server starts send the card again, at most once a day, while the change waits. A Confirm press in the chat answers
  "QUEUED, in force at ...".
- **`leeway-mcp owner-key changes`:** a `PENDING` line per queued change, with its time.
- **`leeway-mcp doctor`:** a `loosen delay` row (the delay in force, or off) and a `! pending loosening C…` row per
  queued change.
- **Server starts** print `WARNING: owner change C… confirmed ... and QUEUED`.
- **At the time:** a running server re-reads the owner state then and applies the change without a restart. It records
  `owner_loosen_applied` in the ledger once, and the owner channels get "loosening in force". A server started later
  applies it at its start.

## Cancel

```
leeway-mcp owner-state cancel <change id>
```

or the **Cancel** button in the Telegram owner chat. Neither needs the passphrase: a cancel only tightens. It writes a
`tightened` record to the stricter of the state before the change and the state now (limits and execution only), and
`owner_loosen_cancelled` in the ledger. Every Leeway version takes such a record.

The MCP client config still has the looser settings, so the next server start holds them again, as a new change: it
needs a new confirmation and waits the delay again. Put the old values back in the config to end it.

A change already in force cannot be cancelled: set the old values back and restart (a tightening applies at once).

**If you did not confirm the change:** cancel it, then change your owner passphrase (`leeway-mcp owner-key init
--rotate`), check who is in the Telegram owner chat, and see [AGENT_PROOF.md](AGENT_PROOF.md).

## How the time is set

The time a change applies is `queued + delay`:

- **`delay`** is the delay of the state accepted before the change.
- **`queued`** is the later of the confirmation record's own time and the **ledger clock** at its `owner_loosen_queued`
  entry. The confirming process writes that entry before the confirmation record. If the entry cannot be written, the
  change is not confirmed.
- The ledger clock is the running maximum of the times of the verified ledger entries. An entry dated in the past does
  not move it back, and an entry dated more than 5 minutes ahead of the reading process's clock does not move it at all,
  so a far-future entry cannot freeze every loosening.
- A confirmation written by an older Leeway has no queued entry. Its `owner_change_confirmed` entry dates it instead.
- With neither entry, the change is **undated**. It stays queued until it is cancelled, and doctor says so.
- A time is never earlier than the time of an earlier change that still waits.

The owner-state records and the chain of owner-state heads do not change: a confirmation is taken as before, so older
versions land on the same head. Only this version (and later ones) hold the state before it in force until the time.

## Limits

- **Older versions on the same state folder do not wait.** A 1.14 or older server that starts there applies a confirmed
  change at its start. Run one version per state folder ([AGENT_PROOF.md](AGENT_PROOF.md)).
- **An `owner-state reset` drops queued changes.** A reset is loud: it is in the ledger, at every start and in doctor.
  The state anchored after it is on probation and bounded by the strictest limits the ledger recorded, the delay
  included: server starts record the delay in force in the limits bound (`owner_limits_recorded`, field `ld`).
- **The Firewall proxy alone records no limits bound** (`leeway-mcp proxy` runs with the anchored settings and records
  nothing). On a ledger only the Firewall writes, a reset is bounded by the built-in defaults, without the delay.
  `doctor` warns when the delay is on and no server start recorded it: start the MCP server (`stdio`, `http` or
  `gateway`) once with your settings.
- **Anyone may cancel.** An agent that can run `leeway-mcp` can keep cancelling your confirmed loosenings, as it can keep
  pulling the stop switch. That is a nuisance, never a loss: a cancel only tightens. The ledger records who cancelled.
- **Leeway trusts the OS clock.** A process clock faked in the client env (a time library preloaded into Node) is out of
  scope: isolate the agent ([ISOLATION.md](ISOLATION.md)).
- **A config file may only lengthen the delay.** An untrusted `config.env` cannot shorten it or turn it off.

See also: [THREAT_MODEL.md](THREAT_MODEL.md) (S80), [STOP.md](STOP.md), [TRADING_LIMITS.md](TRADING_LIMITS.md).
