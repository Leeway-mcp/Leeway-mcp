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
- a shorter loosen delay, or the delay turned off;
- **owner identity changes** (below): an owner key that appears or changes, the key removed, the opt-out, a Telegram
  owner chat added, changed or removed.

**What does not wait:**

- **Tightenings:** they apply at once, as before.
- **Changes that only take power away:** from the opt-out to an owner key, for example. They apply when confirmed.
- **Stops and resumes:** they are not owner-state changes.

### Owner identity changes wait too

A change of who decides waits in two steps, because the owner state records a confirmation at once:

1. **The first confirmation starts the wait.** `owner-key confirm <id>` (or the Confirm button) writes an
   `owner_loosen_queued` entry with `identity: true` to the ledger, and nothing to the owner state: the change stays
   held, and the owner key and Telegram owner chat in force stay. The entry carries a proof by the identity that starts
   it: the owner key's signature, or the Telegram owner chat's attestation where the chat may confirm the change (never
   for a removal of the owner key). A wait entry without a valid proof, which anything running as your OS user can
   append, is not a wait. The proof names the last cancel of the change's wait before it, so it starts that one wait
   only: after a cancel, a copy of the proof that started the cancelled wait is not a wait either. The Telegram owner
   chat gets a card with a Cancel button. A running server sends that card too when a wait appears in the ledger,
   whoever started it (checked every minute), and every server start sends it again while the wait runs (nothing in
   the ledger can mute it). `owner-key changes`, `doctor` and the start log say `WAITING` and when it can be
   confirmed.
2. **A confirmation after the wait applies it.** Run `owner-key confirm <id>` again (or press Confirm again) once the
   delay has passed since the first one. The change is recorded then, its limits part included: it waited already.

`owner-state cancel <id>` or the Cancel button ends a wait (an `owner_loosen_cancelled` entry); confirming again starts a
new one. A confirmation before the wait is over applies nothing.

**The ledger decides, not the confirming tool.** A confirmed identity change in the owner state counts only when the
ledger shows a wait for it that started at least the delay before its `owner_change_confirmed` entry, with no cancel in
between. A confirmation written another way (by a script that holds your passphrase, by an older version, a copied file)
is not in force for its owner identity: the owner key and Telegram owner chat before it stay the ones this version
trusts, and doctor says `owner identity` with the change. Nothing it changed loosens the limits either.

While such a change is in the owner state, every later record is read with the identity in force:

- a decision counts only when the identity in force made it (its owner key, or its Telegram owner chat);
- an `unprotected` record (the opt-out's "applied without confirmation") counts only when the identity in force is the
  opt-out, and a server does not write one otherwise: it holds the change;
- anything else (a record the agent writes by hand, a tightening) applies only where it is stricter. Its owner identity
  applies only where it is not looser than the one in force.

The limits of the state before the change stay the most that is in force, and **a cancel does not lift that**: `owner-state
cancel` records a tightening, and doctor keeps saying `owner identity` (and `owner identity floor` for limits recorded
that way). To end it, start the server with the owner settings in force (the owner key and Telegram owner chat before the
change, and your limits): the start records them back where that is a tightening. If another owner key is recorded, that
start is held instead, and only `owner-state reset` starts over. To make the change for real, start with the old
settings first, then confirm it again and let it wait.

A confirmation never takes a time later than the clock of the process that makes it, so a script cannot pass a later
time to skip the wait.

**The trade-off.** Rotating away a stolen owner key now waits the delay too, and the old key keeps working until then.
During an incident, pull the stop switch first (anyone may, at once), then rotate. With the delay off, identity changes
apply when confirmed, as before.

The team roster (approvers, quorum) is not part of the owner state and does not wait: a roster change needs the current
roster's key-signed votes or the owner key in force ([TEAM.md](TEAM.md)).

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
  Server starts send the card again while the change waits (every start while its time has not come; at most once a
  day for an undated one). A Confirm press in the chat answers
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

**If you did not confirm the change:** cancel it (or cancel its wait), then change your owner passphrase (`leeway-mcp owner-key init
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
- **A Telegram-only install: whoever holds the bot token owns the delay.** Without an owner key, the Telegram owner
  chat is the identity that confirms, and its proof is an attestation made with the bot token. Anything that can read
  the token (the agent, when the token is in its environment or files) can start a wait and confirm after it, as the
  owner would. The Cancel card goes through that same bot, so it can also delete the card or take the Cancel press by
  polling the bot. The delay then protects you only if the bot token is out of the agent's reach. Use an owner key
  (`leeway-mcp setup`, [AGENT_PROOF.md](AGENT_PROOF.md#who-goes-first)) for a delay that holds against an agent with a
  shell.
- **Anyone may cancel.** An agent that can run `leeway-mcp` can keep cancelling your confirmed loosenings, as it can keep
  pulling the stop switch. That is a nuisance, never a loss: a cancel only tightens. The ledger records who cancelled.
- **A flood of made-up wait proofs costs time.** Each proof of the shape Leeway writes is checked once per process and
  change, so the agent can append many for a held change: with 200,000 the first read of the owner state in a process
  takes some 13 s (each owner command is a process of its own, a confirmation some 17 s), later reads under 2 s. It
  never hides your wait or starts one. An `owner-state reset` drops the held change they name, so they are not read
  again.
- **Leeway trusts the OS clock.** A process clock faked in the client env (a time library preloaded into Node) is out of
  scope: isolate the agent ([ISOLATION.md](ISOLATION.md)).
- **A config file may only lengthen the delay.** An untrusted `config.env` cannot shorten it or turn it off.

See also: [THREAT_MODEL.md](THREAT_MODEL.md) (S81), [STOP.md](STOP.md), [TRADING_LIMITS.md](TRADING_LIMITS.md).
