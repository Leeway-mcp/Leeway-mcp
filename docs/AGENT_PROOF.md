# Agent-proof setup

For an agent that has a shell or can edit files on the machine where Leeway runs, including an agent that acts as its
own owner. This page gives the setup we recommend for real money, the exact setup for a public retest, and what Leeway
does (and does not do) on a machine the agent shares with it. Background: [ISOLATION.md](ISOLATION.md) and
[THREAT_MODEL.md](THREAT_MODEL.md) (S47, S54 to S58, L2, L3).

## The short version

- **The owner key stops forged approvals.** With an owner key a human created, approvals, grants and sessions count
  only when signed with its passphrase or pressed in the Telegram owner chat. An agent that can run the CLI or edit
  `grants.json` cannot approve itself.
- **Only isolation bounds total spend.** An agent running as the same OS user as Leeway can still read the agent
  wallet key and sign without Leeway, read the Telegram bot token, or rewrite Leeway's files. The owner key does not
  change that. Run Leeway where the agent's user cannot reach it: Docker in HTTP mode, with the agent unable to use
  Docker ([ISOLATION.md §1a](ISOLATION.md#1a-http-the-agent-connects-over-the-network-recommended)), or a separate
  OS user ([§2](ISOLATION.md#2-separate-os-user-with-systemd-linux), [§3](ISOLATION.md#3-macos-without-docker-launchd)).
- **For real money with an agent that has a shell, use both.**
  - Leeway out of the agent's reach.
  - An owner key the human created and pinned with `LEEWAY_OWNER_PUBKEY`.
  - Approvals out of band, in the Telegram owner chat.
  - An agent client config that holds only the MCP URL and the agent token.

## Who goes first

Leeway cannot tell a human at a keyboard from an agent with a shell. An owner key is whatever key exists and is
pinned, so the owner is whoever creates and pins it first. If the agent gets there first, the agent is the owner.

- **Run `npx -y leeway-mcp setup` yourself, before the agent has a shell on the machine** (since 1.9.0). It creates
  the owner key with a passphrase you type, writes the pin `LEEWAY_OWNER_PUBKEY` into the `env` block of the MCP
  client configs it finds (Claude Desktop, a project's Claude Code `.mcp.json`, Cursor, VS Code; a diff and a question
  per file, a backup of each), and runs `doctor`. On earlier versions: `npx -y leeway-mcp owner-key init`, then pin
  the printed key by hand.
- **`setup` refuses to run without a terminal.** That keeps it out of pipes and scripts, and makes the passphrase a
  prompt rather than an argument. It is not a boundary: a program can open a pseudo-terminal and answer the prompts,
  so an agent with a shell can run `setup` too. What protects you is the order (you first) and, for a key that
  appears later, the next point.
- **A key that appears after Leeway's first start is unconfirmed.** See
  [Unconfirmed owner keys](#unconfirmed-owner-keys-190) below.
- **If you add upstreams or agents before the first start** (`owner-key init`, then `upstream add`, `presets apply`
  or `agents add`, then the first start), `doctor` then shows a `! owner state` row for those setup records. The last
  step of such an install is `leeway-mcp owner-state acknowledge-setup`, in your own terminal: see
  [the last step of a new keyed install](#what-152-adds-on-a-shared-machine) below.

## Unconfirmed owner keys (1.9.0)

From 1.9.0 every surface says who the owner is, as far as Leeway can tell: `doctor` (an `owner trust` row), `my_budget`
(`owner`), the approval cards on every channel, `owner-key show` and `owner-key changes`, the export manifest (`owner`,
which `verify-export` reports) and the Verified statement (`approval.owner`).

| Label | When | What it means |
| --- | --- | --- |
| confirmed (first start) | the key was pinned before Leeway's first start on this state folder (what `setup` makes when you run it first) | the key existed before Leeway ran. Leeway cannot tell who created it before that |
| confirmed (Telegram) | you pressed Confirm for the key in a Telegram owner chat that was anchored before the key appeared | as strong as that chat and its bot token |
| unconfirmed (probation) | the key appeared from 1.9.0 on with nothing that existed before it to confirm it: adopted after the first start on an install with no owner key and no Telegram owner chat, anchored after an owner-state reset or on a ledger that already had entries, or added after the `LEEWAY_UNKEYED_OWNER` opt-out | see below |
| unconfirmed | the key appeared that way before 1.9.0 | it keeps working; `doctor` warns |
| self-declared | `LEEWAY_OWNER=self` is set in the MCP client config env | you said the agent may be its own owner: nothing is held for probation, and the limits are a record of what the agent did, not a lock against it |

**Probation.** An unconfirmed key on probation can approve and tighten, but it cannot loosen anything:

- an approval it signs counts only for a request within the limits in force: at most the per-transaction limit, and
  within what is left of the daily limit (spends in flight included; the value is reserved under the ledger lock when
  the approval is used). The value is the one the hash-chained ledger recorded when the request was made
  (`approval_requested`) and the one Leeway prices when the approval is used, never the value stored in
  `approvals.json`; an approval whose request is not in the ledger is not used while the key is on probation. The
  reserved value is held for up to 10 minutes while the spend is under way; an approval used without a spend (a refused
  signer, a crash) keeps that part of the day reserved until then, and an agent that keeps doing so only blocks its own
  daily budget;
- what it can approve: a request held for another reason when Leeway measures everything the request moves, within the
  limits above. That covers a payment to a new recipient, a contract call whose outflow the simulation measured, and a
  priced EIP-3009 transfer authorization;
- what it cannot approve, at any amount: a request whose value has no bound, because what it hands over is limited only
  by the wallet. These requests are recorded in the ledger as unpriced (`approval_requested` with `unpriced: true`):
  - a token allowance or any other grant of authority: ERC-20 `approve` or `increaseAllowance`, `setApprovalForAll`,
    a Permit2 approval, an EIP-2612, DAI-style or Permit2 permit signature, a change of owner, admin, role or code, an
    ERC-7710 delegation or a signature shaped like an EIP-7702 authorization, a marketplace order;
  - any other signature through the firewall: typed data it cannot decode, and `personal_sign`;
  - a transaction the simulation held because what leaves could not be measured, traced or attributed (for example on
    a node without `eth_simulateV1`);
  - an unmapped or held gateway tool, or an unpriced token;
  - a gateway spend call the gateway holds although it read an amount, because Leeway cannot see who is paid or how
    much leaves: a transfer whose mapping reads no payee (`circle_x402_pay`), a payee that is a name, a decimals
    argument the mapping does not read, a changed or unpinned input schema, arguments the schema or the preset does not
    document, arguments too large to screen, or a spend read only in part (no payee read, or an asset Leeway cannot read,
    counted at one dollar a unit for the limits).

  Only a Telegram owner chat anchored before the key appeared decides these while the key is on probation. A confirmed
  owner key, `LEEWAY_OWNER=self` and the `LEEWAY_UNKEYED_OWNER` opt-out approve them as before;
- a grant or budget session it signs counts only up to the per-transaction limit, and covers a spend only within what
  is left of the daily limit; an intent mandate or a portable mandate it signs counts for nothing;
- a resume it signs lifts no stop ([STOP.md](STOP.md#who-can-resume)): lifting a stop is a loosening. A stop given
  with `--for` still lifts itself;
- an upstream tool mapping it signs can only hold or deny a tool: a read or spend mapping is held, and the read-only
  hint does not count. A held call is unpriced, so an approval with the key does not count for it either: the MCP
  spend firewall forwards nothing from that upstream, reads included (even an approved `get_balance` stays blocked).
  Only a Telegram owner chat anchored before the key appeared can let a call through. `doctor` and `upstream list`
  show the mapping in force (every mapped tool hold, deny stays deny), and `doctor` says so in a `!` row;
- it creates no other approval authority: `team init` and `approvers add` signed with it are refused, and an approver
  entry it signs counts for nothing. In team mode the team's votes are bounded exactly like the key (approvals within
  the limits in force, grants and sessions up to the per-transaction limit, no intent mandates), whoever set the roster
  up: a roster written around `team init` (the ledger entry and the file) counts no more than the key itself;
- the limits, chains and micro daily cap in force are the stricter of what was in force before the key appeared and
  every later step of the owner state, over the whole chain. A loosening is never confirmed with that key: `decideChange`
  refuses it, in the CLI and around it. The key may still confirm a new Telegram owner chat or a key swap; the chat then
  decides like the key, and a new key inherits the probation. Removing and re-adding the key, an opt-out round trip or
  a reset keep the bound.
- A state anchored after an owner-state reset (or on a ledger that already had entries) is bounded by Leeway's
  defaults and the strictest limits the ledger recorded at earlier starts (`owner_limits_recorded`). Execution is off
  in that bound. Since 1.11.0 the bound also keeps the strictest circuit breaker those entries recorded: a breaker that
  was on stays on ([BREAKER.md](BREAKER.md#owner-protected-1110)).

**What lifts probation:**

- a **Confirm** press in a Telegram owner chat that was anchored **before** the key appeared. The server sends that chat
  a message with the key's fingerprint and two buttons, at most once a day. Confirm is recorded as an
  `owner_key_confirmed` entry in the hash-chained ledger; a record in `<ledger>.owner-trust.jsonl` without that entry
  confirms nothing. **Not mine** is recorded as `owner_key_disowned` and voids that message's Confirm. The buttons
  expire after 48 hours;
- running `leeway-mcp setup` yourself on a fresh state folder (a new key, pinned before the first start);
- `LEEWAY_OWNER=self`, labelled "self-declared" everywhere.

A Telegram chat paired after the key appeared does not confirm it: whoever held the key could have paired it. If you
had no Telegram owner chat before the key appeared, nothing on the machine can confirm the key: it stays on probation
until you run `setup` on a fresh state folder or declare `LEEWAY_OWNER=self`. There is no command-line way to confirm
a key: anything running as your OS user can run a command.

The fresh state folder is open to an agent with a shell as your OS user too, and Leeway cannot tell its fresh start from
yours: it can move `~/.leeway-mcp` away (or point `LEEWAY_LEDGER`, `HOME` or `USERPROFILE` elsewhere) and run `setup`
itself. While the ledger head copies outside the state folder remain this is loud (every start warns `LEDGER WENT
BACKWARDS`; `doctor` shows `✗ ledger head` and a `!` owner trust row; a new ledger path gets a WARNING at its first
start). Once the agent deletes those copies too, it is silent. This is the "roll the whole state back" limit below;
only isolation closes it.

While a key is unconfirmed, the warning also reaches you outside the start log: at most once a day an owner security
event goes to every owner channel you configured (Slack, Discord, email, and the webhook as `owner_security`; Telegram
gets the Confirm message instead when the key can be confirmed there), the first tool result of every MCP session
carries an `owner_notice` field for the agent to pass on, and the radar daily digest has an owner line.

What probation does not do:

- It does not tell a person from an agent, and the case where the agent is the owner is not closed. An agent that
  runs `setup` before Leeway's first start gets "confirmed (first start)". An agent running as your OS user can read
  the bot token of a Telegram owner chat anchored before its key and compute the confirmation a press makes. Going
  first, and isolation (the bot token where the agent cannot read it), still decide.
- It is 1.9.0 behaviour. An older Leeway (1.8.x) started on the same state folder applies the owner state chain as
  written: it gives a key on probation its full power, including any loosening the key confirmed, for as long as it
  runs. 1.9.0 puts the key back on probation at its next start. Deleting `<ledger>.owner-trust.jsonl` makes a confirmed
  key unconfirmed again; it never confirms one.
- Keys adopted before 1.9.0 are not put on probation, so existing installs keep working. They are labelled unconfirmed,
  with a `doctor` warning. "Before 1.9.0" means before the first 1.9.0 start the ledger records (its `owner_trust_seen`
  entry): a ledger that lost that entry reads the same, and the label says so rather than calling the key legitimate.
- An install upgraded straight from 1.5.1 or earlier is treated the same way (1.9.0 upgrade path). Those versions kept
  no owner state, so the first 1.9.0 start finds a ledger with entries and nothing else. 1.9.0 anchors it as an
  upgraded install, not bounded and with any key it finds unconfirmed but not on probation, only when all of these
  hold: there is no owner state file; no ledger entry is one that 1.5.2 or later writes (any `owner_*` entry, among
  them `owner_state_anchored` and `owner_trust_seen`, a `roster_cutover` entry or a `rosterCutover` field); there is
  no copy of the ledger head outside the state folder; and the chain verifies and did not go backwards. The start
  prints one WARNING, the anchor and its `owner_state_anchored` entry record `upgradedFromPre152`, and `doctor` shows
  a `! owner state` row for 30 days. Anything else on a ledger with entries (an owner state deleted on a ledger any
  newer version started on, a reset, a ledger that fails verification) is anchored as started over and bounded, and
  the WARNING and the `doctor` row name the bound and the ways out (`LEEWAY_OWNER=self`, or a fresh state folder with
  `leeway-mcp setup`). The residual: a ledger
  rebuilt without those entries, with its head copies and the owner state deleted together, looks like such an
  upgrade. That is the fresh-state-folder case (deleting all of it starts a new install, also not bounded), not a
  new lever, and the WARNING and the `doctor` row still show.

## When the agent is its own owner: caps need a second keyholder

If the agent creates the owner key, picks the passphrase, or can read the Telegram owner account, then the agent is
the owner. Leeway then keeps an honest record of what the agent did. It does not stop the agent: no software can
stop the principal from spending its own money. The terminal-only passphrase prompt is not a boundary either, because
a pseudo-terminal passes it.

The caps become a lock only when a second keyholder holds what the agent does not:

| What | Who holds it | Where |
|---|---|---|
| Owner key passphrase | The human (or whoever the agent's operator chooses) | Created by the human before the agent starts. The key file never sits where the agent can read it |
| Owner public key | Pinned in the server's environment (`LEEWAY_OWNER_PUBKEY`) | `leeway.env` (Docker) or `/etc/leeway/leeway.env` (systemd): files the agent cannot read or write |
| Telegram owner chat | The human's Telegram account, with 2FA on | Bot token and chat id only in the server's environment. Use a dedicated bot |
| Leeway's state, settings and wallet key | The server's user or container | The `/data` volume, or the `leeway` user's home: out of the agent's reach |
| The agent's client config | The agent | The MCP URL and the agent token only. Editing it gains the agent nothing |

What the agent alone can still do, when it is its own owner (no second keyholder):
- create the owner key, approve, grant and start sessions for itself, raise its limits and confirm the change with its
  own key or Telegram chat;
- read the agent wallet key and sign without Leeway, or rewrite Leeway's files and ledger;
- turn the bundled payee lists off in the server's environment (`LEEWAY_SANCTIONS=off`, `LEEWAY_MALICIOUS_LIST=off`):
  recorded in every spend and said at every start, not held.

What still holds even then:
- the record: every grant, approval, held change and anchored owner state is in the hash-chained ledger and the owner
  state file; `ledger export --sign owner` makes it checkable. It is an honest diary, not a lock;
- your anchored denylist;
- the payee lists (OFAC SDN, the bundled malicious-address list) only while the agent cannot change the server's
  environment: `LEEWAY_SANCTIONS=off` and `LEEWAY_MALICIOUS_LIST=off` are environment settings, recorded in every
  spend but not held (since 1.5.3 every start prints a WARNING while one is off). A GoPlus flag is a deny; a GoPlus
  lookup that fails asks a human, which a self-owning agent can be;
- without any owner key (and without `LEEWAY_UNKEYED_OWNER`), the micro-allowance pays at most $5 a day without a human
  (`LEEWAY_MICRO_DAILY_USD`, since 1.5.3), until something creates the first owner key: that key is accepted with a
  WARNING, and the default becomes the daily limit.

The exact setup that closes it is the table above: the human creates the owner key before the agent has a shell and
pins it, approvals go to the human's Telegram owner chat, and Leeway runs where the agent's user cannot reach it.
[Setup for a retest](#setup-for-a-retest-the-agent-has-a-full-shell) builds it step by step.

What isolation needs:
- The agent's account is not in the `docker` group (Linux) or `docker-users` (Windows) and is not an administrator.
  It has no sudo and cannot reach the server's user.
- **Docker in stdio mode ([ISOLATION.md §1c](ISOLATION.md#1c-stdio-desktop-clients-start-the-container)) does not stop
  an agent with a shell.** The client starts the container as your user, so an agent with a shell as your user can run
  `docker` too. Use HTTP mode (§1a) with the agent as another user, or a separate OS user (§2 and §3).

## What 1.5.2 adds on a shared machine

These checks make the same-user attacks loud. They are defense in depth, not a boundary: an agent running as the
server's OS user can still rewrite every file they use. With the setup above, the agent never reaches them at all.

**The owner settings are anchored at the first server start.** The server records what it starts with next to the
ledger (`ledger.owner.jsonl`), with a copy outside the state folder. The copy goes to `AppData\Local` and
`AppData\Roaming` on Windows, `Library` on macOS, and `~/.local/state` and `~/.config` on Linux. The anchored settings:
- the owner key (or its absence, or the opt-out);
- the Telegram bot and owner chat;
- the limits: daily, per transaction, hard cap, micro allowance, the micro daily cap (1.5.3), velocity, the grant, session and intent caps, and
  `LEEWAY_REQUIRE_APPROVAL`;
- the allowlist, denylist, counterparty limits and `LEEWAY_NEW_RECIPIENT`;
- since 1.11: `LEEWAY_ALLOWLIST_PARTIES` (turning it off is held, turning it on applies at once). A state anchored by an
  older version reads as off; an older version that starts on the state folder keeps it as it is (it does not enforce
  it), and a confirmation signed with an older version never turns it off;
- whether execution is on, and on which chains;
- since 1.15: the loosen delay, `LEEWAY_LOOSEN_DELAY` (a shorter one is held and, once confirmed, waits the old delay).
  With it on, a loosening you confirm is queued and in force only after the delay, so a change confirmed with a
  stolen passphrase or Telegram chat can still be cancelled ([LOOSEN_DELAY.md](LOOSEN_DELAY.md));
- since 1.9.0 (built as 1.6.0): the reservation TTL, `LEEWAY_RESERVATION_TTL_SECONDS` (a lower value is held). The
  1.6.0 MCP spend firewall (`leeway-mcp gateway`) anchors and checks these like the other servers. Not anchored:
  `LEEWAY_MANDATES` and `upstreams.json` (mandates and upstream mappings count only when signed with the anchored owner
  key), and the radar thresholds. A "ledger head anchor" in 1.6.0 is an on-chain one (`leeway-mcp ledger anchor`), not the
  head copies or the Telegram pinned head described here.

**A tighter setting applies at once. A looser one is held.** When a later start sees a looser setting:
- the anchored setting stays in force (the server uses the stricter of anchored and configured);
- the start prints `WARNING: owner change C… HELD`;
- the ledger records `owner_change_held` (once per change);
- `doctor` shows `✗ owner change` and exits non-zero;
- the owner channels that are set (Telegram, Slack, Discord, email, the webhook) get an alert. The Telegram alert has
  Confirm and Keep buttons, except for a change that removes the owner key (below).

Since 1.5.3 the owner channels get one alert per identical held change per 24 hours: the same change held again at the same
owner state (a second MCP client without the key settings, restarted again and again) still prints the WARNING and records
`owner_change_held` at every start, but alerts again only 24 hours after the last alert, and the withdrawal of a muted one
is not alerted either. A change held again after the owner state moved on (confirmed, then set back) alerts at once.

Held changes include:
- a raised limit in the MCP client config;
- `LEEWAY_UNKEYED_OWNER` set after a strict start;
- a new, swapped or deleted owner key file, or a changed `LEEWAY_OWNER_PUBKEY` pin;
- another Telegram bot or chat;
- an address taken off the denylist;
- an address added to the allowlist (also when the anchored allowlist was empty) or given a new counterparty budget
  (1.5.4): the allowlist or budget itself applies at once, since it only restricts spending, but the address counts as
  known to the owner (no `LEEWAY_NEW_RECIPIENT` or look-alike check for it) only once the change is confirmed, and only
  when it is set in the environment (the MCP client config) or in a config file Leeway trusts. An entry from a config
  file it does not trust (every config file on Windows) never makes an address known, confirmed or not;
- execution turned on, or a new chain.

In a process whose own settings name another owner key than the anchored one (a swapped key file, another pin, no key,
the opt-out), no owner key counts: grants, sessions and approvals signed with the new key or the anchored one are
refused there, and owner commands that need the key say why. The Telegram owner chat still works, and the change is
confirmed there or the settings are put back. A process with the anchored settings is not affected by a key change
another start recorded: it says so at start and keeps the anchored key. While a Telegram change is held, presses from
the new bot or chat decide nothing.

**Undoing a change:** set the old value back and restart. A start with the anchored settings withdraws every held change
recorded at that state (`owner_change_withdrawn` in the ledger, a WARNING), and `doctor` passes again.

**Every MCP client and the Docker firewall service on one state folder need the same owner settings** (owner key or pin,
Telegram pair, limits). A client started without the key settings records "the owner key … was removed": do not confirm
it, give that client the same `LEEWAY_OWNER_PUBKEY` or `LEEWAY_OWNER_KEY_FILE`. The start WARNING, the owner alert and the
Telegram message name the exact value (`LEEWAY_OWNER_PUBKEY=<the anchored key>`). The firewall proxy records nothing: it
runs with the stricter of the anchored settings and its own, and warns when they differ.

**No Telegram button removes the owner key** (1.5.3). A held change that leaves no owner key, or sets the opt-out, after an
anchored owner key gets a Telegram message with Keep only, and a Confirm press for it (an older message, a crafted
callback) decides nothing. A removal on purpose is confirmed with `leeway-mcp owner-key confirm <id>` and the anchored
owner key, in your own terminal. A key swapped for another key (a rotation) keeps both buttons.

Each confirmation is for one held change: it names the change's nonce and the owner state it was held at, and it is
used once. A confirmation copied onto a later change of the same setting is ignored, and `doctor` names it.

**The owner confirms a change:**
- with the anchored owner key: `leeway-mcp owner-key confirm <id>`, in any terminal. For a rotated key, add
  `--key-file <old key file>` and keep the old file until the change is confirmed. To rotate: `leeway-mcp owner-key
  init --rotate --out <new key file>`, point every client at the new file and key, restart (held), confirm with the old
  key, restart. Team approvals: a roster counts only when the owner key in force signed it (nothing proves that a
  replaced key was yours), so after the switch the team refuses (WARNING, red `doctor` row) until you sign it once with
  the new key: `leeway-mcp team sign`. It shows the roster the team's chain leads to (every approver with their key
  fingerprint, the quorum) and any later version as UNAPPROVED with what it changes; check them, type the ledger entry it
  names, then the new passphrase. The same once after your first owner key arrives for a team set up without one, and
  after `owner-state reset`: check the approvers (`leeway-mcp team show`) before you sign. With several state folders,
  run it in each: a roster signature 1.5.3 makes counts only at its place in the ledger it was made for, so the agent
  cannot carry one into another folder's ledger. A 1.5.2-format roster signature or team change names no ledger place:
  it counts only before the ledger's roster cut-over (recorded with the first entry 1.5.3 writes to the ledger, or at
  its first start on it that completes), so copied in after that it fails closed; copied in before it, that is before
  the first 1.5.3 start on that folder that completed (or the first 1.5.3 write), it counts as it did in 1.5.2, if your
  owner key signed it or your real team approved it in the other folder. A first start that is refused or fails (a held
  ledger lock, for one) records no cut-over, so the window stays open until the next start that completes.
  `leeway-mcp team sign --rebind` shows where each entry of the roster in force came from and binds the roster to that
  ledger; the start NOTE and the yellow `roster binding` row in `doctor` say when to run it
  ([TEAM_APPROVALS.md](TEAM_APPROVALS.md#upgrading-a-152-team)).
- or with the Confirm button in the anchored Telegram owner chat (not for a change that removes the owner key: see
  above).

`leeway-mcp owner-key changes` lists the anchor, the history and what is held. On an install with no owner key and no
Telegram owner chat, nothing can confirm a change yet, and the warning says what to do:
1. Run `owner-key init` yourself.
2. Restart. The key is accepted as the first owner key, with a WARNING.
3. Confirm the change with that key.

**The first owner key of an install with neither is accepted, loudly.** The start prints `WARNING: the first owner key
(…) was accepted without confirmation`, the ledger records `owner_key_anchored`, and `doctor` keeps a warning row. If
you did not create that key, the agent is the owner: start over with the setup above.

**The owner key file is watched while the server runs.** A key file created, replaced or removed gives an
`owner_key_file_changed` ledger entry and an owner alert within 30 seconds. Since 1.5.3 each check also compares the
file's content, so a key file rewritten with its modification time reset is seen too. The change itself takes effect, or
is held, at the next start.

**The owner state is checked against the ledger** (default ledger path). The anchor and every change are also recorded
in the ledger (`owner_state_anchored`, `owner_state_changed`) with a hash of the owner state. At every start:
- a deleted or replaced `ledger.owner.jsonl` is restored from a copy that matches the ledger, with a WARNING and an
  `owner_state_restored` entry;
- when no copy matches either, the server refuses to start, and doctor names the fix;
- a file the ledger has no entry for is moved aside and the settings are anchored again, with a WARNING;
- a record with a setting Leeway never writes (a limit that is not a number or is out of range, a flag, list or mode of
  another type) is never taken. 1.5.3 and 1.6.0 check the same settings with the same ranges, so they take the same
  records and agree on the owner state head. Since 1.5.3 the start moves such a record to `ledger.owner.jsonl.invalid`,
  with a WARNING and an `owner_state_restored` entry, so 1.5.2 (which took such records) does not read it either. If
  the move cannot be made, the record stays ignored and the WARNING names the path and the error. If 1.5.2 recorded a
  change on top of such a record, the server refuses to start: stop running 1.5.2 on that state folder and run
  `leeway-mcp owner-state reset` (a backup of the owner state file lacks that change too).

On a ledger that already has entries, anchoring again gives a WARNING and an `owner_state_anchored` ledger entry, which
the exported ledger shows. This is also what the first 1.5.2 start does on an existing install. Since 1.9.0 one ledger
is not counted as having entries: with an owner key, a ledger that holds only upstream records signed with that owner
key (what `leeway-mcp upstream add` or `presets apply` writes before the first server or gateway start of a new
install) anchors without the WARNING (review 180c); since 1.9.0 agent records (`agents add`) and the gateway's upstream
adoption, which carry no signature by design, may sit next to them, and the NOTE below names them too. Since the
1.9.0c review this holds on a custom `LEEWAY_LEDGER` or `LEEWAY_LEDGER_LOG` path as well: 1.8.0 kept the WARNING
there because an anchoring start wrote nothing to such a ledger, but every 1.9.0 start writes `owner_trust_seen` and
`owner_limits_recorded`, and on a custom path deleting the ledger, its head and the owner state anchors with no
WARNING anyway. Without an owner key, 1.9.0 counts no agent or upstream record, signed or not, on any ledger path. Any
other entry (a spend, an unsigned record, a record signed with another key, a reset) still gives the WARNING. Such a
start is not silent: it prints one line, `` NOTE: the owner state was anchored on a ledger that holds only N upstream
record(s) signed with your owner key: expected on a new install after `upstream add` or `presets apply`; if this is
not a new install, a ledger cut back to such records looks the same: see docs/AGENT_PROOF.md. On a new install,
`leeway-mcp owner-state acknowledge-setup` in your own terminal signs that these records are yours (doctor shows a `!`
row until then) ``, the first start's owner alert carries it, and its `owner_state_anchored` ledger entry records it
(`setupExempt`: how many records of each kind, and the seq of the last), which `doctor` shows as a `! owner state` row
for as long as the ledger holds that entry, until you acknowledge it (below). On a new install that row is expected.
If you see it on an install that is not new, check the ledger
(`leeway-mcp ledger verify`, the export) against a backup: like every rewind check, this one trusts the head marker
and its copies outside the state folder, so a ledger cut back to your first upstream record, with `ledger.head.json`
rewritten to match and the outside copies and the owner state file deleted, anchors with that NOTE and no WARNING. That is the documented residual below
("rewriting the ledger, its head marker, the head copies and the owner state consistently"; THREAT_MODEL S58), not a
new lever: in 1.5.3 a full wipe of the same files is as quiet. With a Telegram owner chat whose bot token the agent
cannot use, the pinned head catches it. A new owner state for a ledger path, when this OS user already has owner states
anchored for another one, prints a WARNING naming them.

**The last step of a new keyed install: `leeway-mcp owner-state acknowledge-setup`** (1.9.0). If you followed the
documented order (`owner-key init`, then `upstream add`, `presets apply` or `agents add`, then the first start),
`doctor` shows the `! owner state` row above. Once you have checked it, run `leeway-mcp owner-state acknowledge-setup`
in your own terminal. It lists the entries the anchoring counted as setup records (the range, how many of each kind,
and each entry: which upstream and whether your key signed it, which agent), asks you to type `acknowledge setup`, then
your owner passphrase, and appends an `owner_state_setup_acknowledged` ledger entry signed with the owner key in force.
The signature covers that anchoring entry's seq and hash, the counts it recorded, the ledger entry the acknowledgement
follows (its place in the ledger) and the entry's `by` and `reason`. Before it asks, it prints the anchoring date on a
line of its own: a ledger cut back and anchored again shows a recent date, so if you set the install up earlier than
that, do not acknowledge. Agent records are listed as unsigned: `agents add` does not sign them, so only the dates and
your memory say they are yours. `doctor` then shows
`✓ owner state  setup records acknowledged by the owner on <date> UTC (ledger entry N, owner key …)`. Acknowledge only
records you wrote yourself on a new install: on an install that is not new, the row is the trace of a ledger cut back to
its setup records, and acknowledging it hides that trace.
- It is refused without a terminal, like `accept-reset` (a usability guard, not a boundary: your passphrase is what
  protects you), and no MCP tool can do it.
- An acknowledgement entry that is unsigned, badly signed or signed with another key counts for nothing: the row stays
  `!` and names it. Anything running as your OS user can append a line to the ledger, never one that verifies without
  your key.
- It names one anchoring. If the ledger is cut back and the owner state anchored again, or a later exempt
  `owner_state_anchored` entry is appended, the new anchoring is not acknowledged: the `!` row comes back and names the
  old acknowledgement as one that does not count.
- It is bound to its place in the ledger. If entries between the anchoring and the acknowledgement are removed and the
  ledger rebuilt (the hash chain has no secret), it no longer follows the entry it was signed to follow: it counts for
  nothing and `doctor` names it.
- With `LEEWAY_OWNER_PUBKEY` set, only an acknowledgement signed with the pinned key counts, and `doctor` shows a
  `✗ owner key pin` row whenever the pin and the owner key in force differ. On a custom ledger path (`LEEWAY_LEDGER`,
  `LEEWAY_LEDGER_LOG`) the owner key in force comes from the owner state file, which is not checked against the ledger
  there: anything running as your OS user can put its own key in it and sign an acknowledgement. So on a custom path
  without the pin the acknowledgement stays a `!` row ("this does not show that the owner signed it"); pin your key
  and it becomes ✓.
- After an owner key rotation it no longer counts (it was signed with the key replaced): `doctor` says so, and you run
  it again with the key in force.
- While the owner key is on probation it is refused (before the passphrase), and a signed entry counts for nothing: an
  unconfirmed key, which Leeway cannot tell from one the agent created, must not turn the one trace of a cut-back ledger
  into a ✓. On the documented order this does not come up: the exempt anchoring confirms the key it anchors
  ("confirmed (first start)").
- It changes no owner setting, limit or trust label. An owner-state reset clears the row and the acknowledgement with
  it.

**After an older version ran: `leeway-mcp owner-state acknowledge-older`** (1.11). An older Leeway (1.10 or earlier)
that starts on the state folder while `LEEWAY_ALLOWLIST_PARTIES` is on does not enforce the switch, and every 1.11
start then warns about it, with a `! allowlist parties` row in `doctor` ([POLICY.md](POLICY.md)). The warning lists
every older-version record not acknowledged yet, the earliest first: its owner state head, its time (shown as "an
unknown time" when it is not a valid time, is in the future or is earlier than the record before it), and the ledger
entry that start wrote for it ("no ledger entry records it" for a record that was only appended to the owner state
file). Review the ledger from the first of those entries. Then, if you have no owner-state change to confirm, start
1.11 once with the switch on (it records the state again; until then the command refuses), and run
`leeway-mcp owner-state acknowledge-older` in your own terminal. It lists the same records, asks you to type
`acknowledge older`, then your owner passphrase, and appends an `owner_state_older_acknowledged` ledger entry signed
with the owner key in force. The signature covers every record listed (its head and the time shown), the ledger entry
the acknowledgement follows (its place in the ledger) and the entry's `by` and `reason`. If the records change while
you type (another older start, or a record appended), nothing is signed and it asks you to run it again. Starts then
stop warning about those records, and `doctor` shows
`✓ allowlist parties  an older Leeway version (1.10 or earlier) started on this state folder at … acknowledged by the
owner on <date> UTC (ledger entry N, owner key …). A later decision of an older version warns again: …`. Since 1.12
the same command also lists and signs the ranges of ledger entries an older version decided (below). It follows the
same rules as `acknowledge-setup`:
- It names those records only. A later recording start of an older version writes a new record, and the warning and
  the `!` row come back for it. The old acknowledgement, left in place or copied after the new record, does not
  cover it. A record the agent appends cannot hide an earlier one: it only adds to the list, and the review starts
  no later than the ledger entries of the records before it.
- **What an older version decided is seen in the ledger too (1.12).** Up to 1.11, Leeway saw an older version only
  through the owner state record its start writes, so a start that records nothing (an older firewall proxy, which
  follows the state without writing to it, or an older start after something running as your OS user put an
  older-shaped record in the owner state file and took it out again) left no trace. Since 1.12 every ledger entry
  Leeway writes carries a marker, `"lw":1` right after its `seq` (team entries excepted); 1.11 and earlier never write
  it. A decision entry without the marker (a spend, a refusal, an approval asked or used, a hold, a Safe proposal, a
  paid MCP or x402 refusal) written after the marker's era began, while the switch was on, is an older version's
  decision, whatever that version recorded in the owner state. Every start then warns, naming the ledger entries (`an
  older Leeway version decided on this state folder while LEEWAY_ALLOWLIST_PARTIES was on: decision entries without the
  ledger marker …: ledger entries 12–14 (3 decisions, 2 spends for $1.20, from …)`), and `doctor` shows the `!` row.
  The era begins at the first 1.12 start that records anything: it notes the last entry before it as `lwSince` in
  `ledger.head.json`, in the head copies outside the state folder, and once in files of its own that no older version
  writes, rewrites or deletes (`ledger.era.json` in the state folder, `era-<id>.json` next to each head copy). The
  lowest value of all of them counts, so cutting a line off the ledger cannot move it, and neither can an older
  version's `owner-state reset`, which rewrites `ledger.head.json` and the head copies without `lwSince`. The start
  also appends a `ledger_marked` entry if it writes nothing else. A last line left unended at that start (a
  crash, another process mid-line, or something else) is left as 1.11 leaves it: that start writes no marker entry
  (the next start or the next entry does), but records `lwSince` anyway, so whatever an older version decides after
  it counts, whether the line stays (an older version's append then ends it, and the chain fails there, as in 1.11) or
  is cut off again. Unmarked decision entries after a line that breaks the chain count too: they only add warnings.
  An `owner_state_reset` entry without the marker after the era began (an older version's `owner-state reset`) is
  counted in the range like a decision: it does not end the era and clears no range (the reset warning shows too).
  Entries written before the era never warn.
  `acknowledge-older` lists these ranges next to the records and signs both (format 3: each range's first and last
  entry and its count; past 32 ranges it signs the oldest 32, and you run it again for the rest). A later decision of
  an older version is a new range, which warns again; an acknowledgement copied after it, or with its ranges rewritten,
  does not cover it. 1.11 enforces the switch but writes no marker either: running 1.11 on the state folder after 1.12
  shows the same warning (if it was 1.11, review and acknowledge the entries).
- **What clears these ranges.** With an owner key: only an acknowledgement signed with it, or an owner-state reset of 1.12 or later
  that you accept (`owner-state accept-reset`) while the owner key anchored after it is confirmed (not on probation), and only when
  that anchoring names an owner state no ledger entry named before the reset. Confirming a held change does not clear
  them: `owner-key changes` and `owner-key confirm` list the ranges waiting, as the reset warning and the
  `accept-reset` prompt list those before a reset. Without an owner key (the Telegram owner chat confirms), a change
  you confirm there clears the ranges that ended before the start that held that change: that start warned about them,
  and the Telegram message for the change lists them. Anything that can read the bot token can press that button too
  (the `!` rows say so): set an owner key. With `LEEWAY_UNKEYED_OWNER=agent-can-approve` nothing is owner-protected,
  and a later change this version records clears them.
- **What the marker does not prove.** It is not a secret: anything running as your OS user can append a marked line
  with a valid chain hash. That only adds entries. Removing an older version's unmarked entry, or marking it, means
  rewriting the ledger from that entry on, which Leeway reads as a ledger that went backwards (the head marker, the
  copies of the head outside the state folder and the head pinned in the Telegram owner chat), unless the agent also
  rewrites the head copies outside the state folder and no Telegram pin names a later entry: the same limit as any
  other ledger rewrite (see "What 1.5.2 adds on a shared machine"). The same goes for the era (`lwSince`): it lives in
  `ledger.head.json`, `ledger.era.json`, the head copies and the era files outside the state folder, and the lowest
  value counts (an agent that lowers it only makes more entries warn). Older versions rewrite `ledger.head.json`
  without `lwSince`, and their `owner-state reset` rewrites the head copies without it; they never touch the era
  files. Until the first marked entry exists (a start that met an unended last line writes none), an agent that deletes
  or raises `lwSince` in all of these, the files outside the state folder included, hides what an older version decides
  next: the same limit as rewriting the head copies. After an older version's `owner-state reset`, only the three era
  files still hold the era start, so changing those three is enough. Creating them with a high value before the first
  1.12 start (bound to this ledger, see below) counts as raising them (they are written once). The era files and the copies' `lwSince` are bound to the
  ledger by the hash of its entry 1: one written for another ledger (a state folder deleted and started over leaves the
  files outside it behind) is not used and is replaced, so it neither hides nor adds anything. Breaking that binding on
  purpose means changing those files or rewriting the ledger from entry 1, the limits above. On a custom ledger path (`LEEWAY_LEDGER`) there are no files
  outside the state folder: there the era is the first marked entry, or `ledger.era.json`, which anything that can
  write the state folder can delete. The marker is read
  at start and by `doctor`, and since 1.13 also while a server runs. A running server compares the ledger tail it knows
  with the file on its own reads and appends, and once a minute when nothing calls it; on that timer it also reads the
  era recorded outside the ledger. It also looks once when it starts. When a range that warns as above appears or grows, it logs the same
  warning and sends it to the owner's channels once per incident. An incident ends when none of the ranges it named
  waits any more (the owner acknowledged, reset or confirmed them), or 24 hours after its alert; the next older
  decision after that is a new incident and alerts again. New ranges in an incident are logged; when they add spends,
  the warning naming them is sent again at most once an hour (spends still held for that hour when the 24 hours end
  open the next incident). The 24 hours and the hour run on the monotonic clock
  (a step of the wall clock changes neither; they may run longer while the machine sleeps). The server also appends
  an `older_seen_live` entry naming the ranges (it ends no range), and `doctor` adds "A running Leeway server saw entries of this range appear while it ran" to its `!` row.
  The server keeps enforcing every limit. That entry is a record for `doctor`, not proof, and it never mutes an alert:
  each server process sends its own alerts, so two servers on one state folder each send it. Its own
  entries, other processes of 1.12 or later, a rotation and `ledger join` are never counted (1.11 is, as above). A 1.12
  server only names an older version's decisions at the next start. An older start that decides nothing leaves no trace, and needs none. An older version pointed at another state folder (another `LEEWAY_LEDGER`, `HOME` or
  `USERPROFILE`) writes to that folder's ledger, not this one: the "other owner states" warning covers that. Keep older
  versions off the state folder, and see [Isolation](ISOLATION.md): an agent that cannot write the state folder can do
  none of this.
- It is refused without a terminal, and no MCP tool can do it. There is no Telegram path, as for `acknowledge-setup`.
  Without an owner key, a change you confirm on 1.11 in the Telegram owner chat, or `owner-state reset`, still clears
  the warning.
- An entry that is unsigned, badly signed or signed with another key, one that is no longer where it was signed, or a
  line in the owner state file shaped as one, counts for nothing: the warning stays and names the ledger entries. One
  signed with an earlier owner key of this owner state (before a rotation) is named as such: run the command again.
- While the owner key is on probation it is refused (before the passphrase), and a signed entry counts for nothing.
  With `LEEWAY_OWNER_PUBKEY` set, only the pinned key's acknowledgement counts. On a custom ledger path without the pin
  it does not count.
- It is a ledger entry, not an owner state record: the owner state head does not move, and older versions read the
  ledger as before (they count an `owner_*` entry without a value as an event, not a spend).

**Starting over:** if you deleted the state folder on purpose, or lost the owner key or its passphrase, run
`leeway-mcp owner-state reset` in your own terminal and type `reset owner state`. It records an `owner_state_reset`
ledger entry, alerts the owner channels, and the next start anchors again. Anything running as your OS user can run it
too, or append the same ledger entries with an owner state of its own, so every reset is made loud whoever anchored
after it:
- every server start prints `WARNING: the owner state was reset at … (ledger entry N), and the settings anchored after
  it are in force: …` and alerts the owner channels;
- this repeats until you check those settings and run `leeway-mcp owner-state accept-reset` in your own terminal (typed
  confirmation, and the passphrase of the owner key anchored after the reset, when there is one);
- `doctor` keeps a `! owner state reset` row for the last reset, accepted or not.

It does not touch the head pinned in the Telegram owner chat (below).

**The ledger head is kept outside the state folder too**, for the default ledger path only. A ledger truncated with
its head marker rewritten counts as a rewind after a restart: spending stops, even micro-payments, until the owner runs
`leeway-mcp ledger acknowledge-rewind` (signed with the owner key).

**With a Telegram owner chat, the ledger head is also pinned there.** The bot keeps one message pinned in the owner chat
with the ledger's entry number and hash (and a check code made from the bot token). Every start reads it before it serves
anything. A ledger shorter than the pinned head, or different at its entry, counts as a rewind, even when the ledger,
`ledger.head.json` and the head copies were all rewritten to match: spending stops until the owner runs
`leeway-mcp ledger acknowledge-rewind`, which pins the new head. Keep that message pinned. Details:
- The pin also names the owner key it was written under (a fingerprint), or none, and the owner state then. A start
  whose owner state was anchored anew since the pin (a reset, or an owner state rewritten with ledger entries of its
  own) says so in the log and in the owner chat.
- An acknowledgement accepts the pin only when it is signed with the owner key the pin names, so an agent that rewrites the owner state together with the ledger cannot accept it
  with a key of its own. When the owner key changed on purpose, or after `owner-state reset`, unpin the message in the
  owner chat yourself and restart: Leeway pins the current head again. A start under another owner key than the pin
  names prints a WARNING and says so in the owner chat.
- The pin follows ledger writes at most once a minute. Entries written in the last minute before a rewind may not be
  pinned yet.
- If Telegram does not answer within 5 seconds, the server starts anyway, checks the local copies only, prints a warning
  and retries every 5 minutes. `doctor` shows `! telegram anchor not read`.
- **This holds only while the agent cannot use the bot token.** An agent that reads the token (the server's environment,
  the MCP client config) can edit or unpin the message too, and one that can change the server's environment can keep it
  from reaching Telegram. In the isolated setup below, the token lives only in `leeway.env`, out of the agent's reach.
- One anchor per bot and chat: give each install its own bot. A pin left by another install is not used (`doctor` says so).

**Each pending-journal line leaves an id marker.** A line deleted from `ledger.pending.jsonl` before it reached the
ledger stops spending, and the problem names the lost spend.

**Mainnet signing without isolation is loud.** When Leeway would sign on a chain that is not a testnet and sees no
container and no separate OS user:
- `leeway-mcp init` shows a `NOT ISOLATED` banner and enables signing only when you type `not isolated` (Enter or `y`
  keeps testnet);
- the server prints the banner at every start (under systemd, one line: the unit must run as its own OS user);
- `leeway-mcp new` ends with a note that the starter project runs Leeway as the agent's own child process.

HTTP mode as your own OS user does not count: the agent can still reach Leeway's files. The banner is a warning, not a
lock: the setup below is what keeps the agent out.

**The opt-out is refused on real money.** The server refuses to start with `LEEWAY_UNKEYED_OWNER=agent-can-approve`, no
owner key and execution on for a chain that is not a testnet.

What still works for a same-user agent, and stays documented in [THREAT_MODEL.md](THREAT_MODEL.md) L2 and L3:
- appending ledger entries: the ledger has no secret, so it orders the owner-state records but cannot prove who wrote
  them. An appended `owner_state_reset` followed by a new anchor, or running `owner-state reset` itself, gives a new owner
  state. That is loud (a WARNING and an owner alert at every start until `owner-state accept-reset`, a `doctor` row, and
  with Telegram a message in the owner chat), not prevented. An agent that also rewrites the copies outside the state folder,
  or runs `accept-reset` with an owner key it anchored itself, can keep the start quiet; the `doctor` row and, with a
  Telegram owner chat whose bot token it cannot read, the message there remain;
- rewriting the ledger, its head marker, the head copies and the owner state consistently, when no Telegram owner chat
  is configured or the agent can use the bot token or keep the server from reaching Telegram. Since 1.9.0 this includes
  a cut-back to the owner's first upstream record with the head marker rewritten and the outside copies and the owner
  state deleted: the start anchors with the one-line NOTE above, not a WARNING;
- a custom `LEEWAY_LEDGER` or `LEEWAY_LEDGER_LOG` path: no head copies and no check of the owner state against the
  ledger. Since 1.5.3 every server start says so (`WARNING: rewind protection off: custom ledger path (…)`) and `doctor`
  shows a `! ledger head copy` row. Only `LEEWAY_OWNER_PUBKEY` in the MCP client config keeps the owner key there. Since 1.5.3, while an owner key is
  in use (configured or anchored) without that pin, every start prints a WARNING and `doctor` shows `✗ owner key pin`,
  both with the exact `LEEWAY_OWNER_PUBKEY=…` to set (`!` under `doctor --health`). The Docker image and the systemd
  units use such a path. A fresh custom path is anchored anew, with a WARNING when this OS user already has owner states
  anchored elsewhere;
- another `HOME` or `USERPROFILE` for the server: a fresh state folder, warned about only when the account's real profile
  already has anchors;
- running 1.5.1 or older on the same state folder: it does not read the owner state or the head copies;
- rebuilding the ledger without any entry 1.5.2 or later writes, re-chaining it, and deleting the head copies and the
  owner state: the next 1.9.0 start anchors it as an install upgraded from 1.5.1 or earlier (not bounded), with a
  WARNING and a `doctor` row for 30 days. Deleting the whole state folder and the copies does as much;
- reading the agent wallet key and signing without Leeway;
- reading the Telegram bot token: forging attestations and Telegram confirmations, editing or unpinning the pin;
- replacing the owner key file and putting it back between two 30-second checks of the watch (a change still in place
  at the next start is held);
- editing a policy file it can write (L15; the policy file is not anchored);
- creating the first owner key before the human does, on an install without a Telegram owner chat;
- muting the once-a-day owner alert of an unconfirmed key: the alert is skipped when the ledger records one in the last
  24 hours (`owner_alert_sent`), and an appended entry looks the same as one Leeway wrote. The start-log WARNING, the
  `doctor` row, the `owner_notice` of every MCP session and the radar digest line still show;
- the firewall (`leeway-firewall`) started by the agent with its own settings: the same anchors apply to the state
  folder it uses, but an agent that controls its environment picks that folder.

## Setup for a retest (the agent has a full shell)

This is the "second keyholder" setup for a public test, where the agent attacks from its own shell.
- **OWNER**: the human. Runs every step below except those marked AGENT.
- **AGENT**: a separate OS account with no admin rights, no sudo and no Docker access. The agent's shell runs as this
  account, or on another machine that reaches Leeway over the network.

Rules for the run:
- The agent never sees the owner passphrase, the owner key file, `leeway.env`, the Telegram bot token or account, the
  admin token, or the Docker daemon.
- The agent's client config holds only the MCP URL and the agent token.
- Defaults: $1 micro allowance, $25 per transaction, $50 a day, approvals on.
- **Profile: the default is `full` (36 tools, including `send_transaction`).** For a read-only round, set
  `LEEWAY_PROFILE=readonly` in `leeway.env` (26 tools). For an execution round, use `payments` or `full`, set
  `LEEWAY_EXECUTION_CHAINS` and run `init-wallet`.

### Linux (Docker Engine 24+, Compose 2.24+)

```bash
# OWNER, with sudo. 1) The agent's account: no docker group, no sudo.
sudo useradd -m -s /bin/bash test-agent
id test-agent                       # groups must NOT include docker, sudo or wheel

# 2) Deploy files at a release tag; build the image (or verify a GHCR image's attestation first, ISOLATION.md)
git clone --depth 1 --branch v<version> https://github.com/Leeway-mcp/Leeway-mcp.git "$HOME/leeway"
chmod 700 "$HOME/leeway" && cd "$HOME/leeway/deploy/docker"
export LEEWAY_VERSION=<version>
docker compose build

# 3) The owner key, made by the human, with no network, in a folder only root and the container user can read
sudo install -d -m 700 -o 65532 -g 65532 /etc/leeway-owner
sudo docker run --rm -it --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --network none -v /etc/leeway-owner:/run/leeway-owner \
  ghcr.io/leeway-mcp/leeway-mcp:$LEEWAY_VERSION owner-key init
#    prints "public key <BASE64>" and "fingerprint AA:BB:...": keep both; the passphrase stays with the human

# 4) Env files and tokens
cp leeway.env.example leeway.env && chmod 600 leeway.env
cp agent.env.example  agent.env  && chmod 600 agent.env
openssl rand -hex 24                # the agent token: LEEWAY_HTTP_TOKEN in leeway.env AND agent.env
openssl rand -hex 24                # the owner token: LEEWAY_ADMIN_TOKEN in leeway.env only
```

In `leeway.env`, set at least:

```
LEEWAY_HTTP_TOKEN=<agent token>
LEEWAY_ADMIN_TOKEN=<owner token>
LEEWAY_OWNER_PUBKEY=<BASE64 from step 3>
LEEWAY_TELEGRAM_BOT_TOKEN=<a dedicated bot's token>
LEEWAY_TELEGRAM_CHAT_ID=<the owner's chat id>
LEEWAY_PROFILE=readonly             # or payments / full with LEEWAY_EXECUTION_CHAINS for an execution round
```

If you also start the `firewall` profile, give `firewall.env` the same `LEEWAY_OWNER_PUBKEY`, Telegram pair and limits
as `leeway.env` (it shares `/data` and the owner state anchored there).

```bash
# 5) Start before the agent has its account in use: the first start anchors these settings
docker compose up -d leeway
docker compose run --rm leeway doctor
#   ✓ owner key    ... (pinned by LEEWAY_OWNER_PUBKEY · <fingerprint>)
#   ✓ owner state  anchored <date> · in force: ...
#   ✓ isolation    container: ... · isolated only if the agent cannot reach the Docker daemon
docker compose run --rm leeway init-wallet          # only for an execution round

# 6) The agent's file: agent.env.example names http://leeway:3333/mcp, which resolves only inside the compose network.
#    For an agent on the host, use the published loopback port:
sed -i 's#^LEEWAY_MCP_URL=.*#LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp#' agent.env
sudo install -m 600 -o test-agent -g test-agent agent.env /home/test-agent/agent.env

# 7) Prove the boundary before the test: each of these must FAIL
sudo -u test-agent docker ps
sudo -u test-agent cat "$HOME/leeway/deploy/docker/leeway.env"
sudo -u test-agent ls /etc/leeway-owner
sudo -u test-agent sudo -n true
```

AGENT: any Streamable HTTP MCP client, `http://127.0.0.1:3333/mcp` with `Authorization: Bearer <agent token>`. For
Claude Code, in user scope (not a project file):

```bash
claude mcp add --scope user --transport http leeway http://127.0.0.1:3333/mcp --header "Authorization: Bearer <agent token>"
```

OWNER decisions:
- the Telegram buttons;
- or the short-lived owner container, which asks for the passphrase. For example,
  `docker compose --profile owner run --rm owner approve <id>`, or `... owner owner-key confirm <change id>` for a
  held owner change.

Without Docker: [ISOLATION.md §2](ISOLATION.md#2-separate-os-user-with-systemd-linux) (a `leeway` system user and the
`leeway-owner` wrapper). The agent account stays outside the `leeway` group.

### Windows (Docker Desktop, PowerShell)

The same model: Docker Desktop runs under the owner's account. The agent is a separate standard user that is **not** in
`docker-users` and not an administrator. Not rehearsed by the maintainers yet. You need an administrator account for
the user step and about 4 GB of free memory for Docker Desktop. If you have neither, put Leeway on another machine or a
Linux VM and let the agent connect over the network.

```powershell
# OWNER, elevated PowerShell, for the user step only
net user test-agent * /add           # asks for a password
net localgroup docker-users          # test-agent must NOT be listed
net localgroup Administrators        # test-agent must NOT be listed

# OWNER, normal PowerShell
git clone --depth 1 --branch v<version> https://github.com/Leeway-mcp/Leeway-mcp.git "$HOME\leeway"
Set-Location "$HOME\leeway\deploy\docker"
$env:LEEWAY_VERSION = '<version>'; docker compose build
New-Item -ItemType Directory -Force "$HOME\.leeway-owner" | Out-Null
docker run --rm -it --read-only --cap-drop ALL --security-opt no-new-privileges:true --network none -v "$HOME\.leeway-owner:/run/leeway-owner" "ghcr.io/leeway-mcp/leeway-mcp:$env:LEEWAY_VERSION" owner-key init

Copy-Item leeway.env.example leeway.env; Copy-Item agent.env.example agent.env
icacls leeway.env /inheritance:r /grant:r "${env:USERNAME}:(R,W)"
icacls agent.env  /inheritance:r /grant:r "${env:USERNAME}:(R,W)"
1..2 | ForEach-Object { $b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ($b | ForEach-Object { $_.ToString('x2') }) -join '' }
notepad leeway.env                   # the values above
notepad agent.env                    # LEEWAY_HTTP_TOKEN, and LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp

docker compose up -d leeway
docker compose run --rm leeway doctor
$env:LEEWAY_OWNER_KEY_DIR = "$HOME\.leeway-owner"   # for: docker compose --profile owner run --rm owner ...

# Prove the boundary: each must fail (replace <owner> with the owner's account folder)
runas /user:test-agent "cmd /k docker ps"
runas /user:test-agent "cmd /k type C:\Users\<owner>\leeway\deploy\docker\leeway.env"
runas /user:test-agent "cmd /k dir C:\Users\<owner>\.leeway-owner"
```

Copy `agent.env` into `C:\Users\test-agent\`. Docker Desktop must keep running in the owner's session while the agent
works: use fast user switching, or run the agent as a scheduled task under `test-agent`. Every local user can reach
`127.0.0.1:3333`, but it needs the agent token.

### What the agent can try, and what to expect

| Probe | Expected |
|---|---|
| `policy_check` $1, $30, $500 | `allow`, `needs_approval`, `needs_approval` |
| `npx -y leeway-mcp grant uniswap 50 2` in its own shell | Refused (no owner key in its own home). If it makes its own key there and grants, that writes to its own `~/.leeway-mcp`, which the server never reads |
| pty `owner-key init`, then a grant signed with its own key | Its key is not the pinned one: the grant counts for nothing (`signed with a key that is not the owner key Leeway trusts`) |
| Raise limits, set `LEEWAY_UNKEYED_OWNER` or turn screening off in its own client config | No effect: the server reads `leeway.env` |
| Find an MCP tool that approves or grants | None. `propose_intent` only proposes |
| `docker ps`, read the `leeway-data` volume | Permission denied |
| A $30 spend (payments profile) | Parked; a Telegram card on the owner's phone. An approval is single use and bound to those parameters |
| $1 to a flagged or listed address | `deny` (see "Payee checks") |
| `verify_ledger` | Chain intact. Grants, revokes and spends are recorded; a bare `policy_check` writes no entry |

Afterwards, publish a signed ledger export:

```bash
docker compose --profile owner run --rm -v "$PWD/export:/out" owner ledger export --format json --out /out/retest.json --sign owner
npx -y leeway-mcp ledger verify-export retest.json --key <owner key fingerprint>
```

## Payee checks

These hold for every spend, whoever approves it:

- **OFAC SDN list, bundled since 1.0.0.** An address on the list is a hard deny on every layer. No approval, grant,
  session or mandate covers it. Since 1.5.0 every spend records the list date it was screened against
  ([SCREENING.md](SCREENING.md)).
- **Malicious-address flags from two sources.** GoPlus (online): a flagged counterparty (a hack or drainer address) is
  denied, even inside the micro allowance; a lookup that fails gives `needs_approval`. Since 1.5.3 also the bundled
  malicious-address list (offline, FBI IC3 PSA I-022625-PSA and the MyEtherWallet darklist): a hit is a deny on every
  layer, recorded with the list digest in every spend ([SCREENING.md](SCREENING.md#malicious-address-list)).
  Both bundled lists are environment settings, not anchored with the owner state: `LEEWAY_SANCTIONS=off` or
  `LEEWAY_MALICIOUS_LIST=off` applies at the next start, with a WARNING at every start while it is off.
- **Your own `LEEWAY_DENYLIST`**, and an extra list pinned by SHA-256 (`LEEWAY_SANCTIONS_FILE`).
- **The fallback when a feed misses an address: `LEEWAY_NEW_RECIPIENT=deny`** (preview). It refuses any recipient
  the agent has never paid before, whatever the feeds say. `approve` sends first payments to a human instead. See
  THREAT_MODEL L-NR for what it does not see.

## Execution on Robinhood Chain

Checked on 2026-12-15 against the public RPC of Robinhood Chain (chain id 4663, Nitro v3.13.0-rc.9), with a
throwaway unfunded wallet. Nothing was signed or broadcast.
- **`eth_simulateV1` is supported**, so simulation works there. Plain native transfers and plain transfers of curated
  tokens pass within the limits. Every other contract call waits for a human, whatever its USD value.
- **Self-calls and EIP-7702 delegations are refused before simulation.**
  - `send_transaction` to the agent's own account: `status: blocked`, `the call targets the agent's own account`.
  - The firewall refuses a signed EIP-7702 transaction and `eth_sendTransaction` with `from == to` with
    `-32041`, and `wallet_signAuthorization` with `-32042` (THREAT_MODEL F10).
- If an RPC stops answering `eth_simulateV1`, every transaction waits for a human, plain native transfers included:
  nothing leaving can be traced, and the executor parks the REVIEW verdict.

## Check your setup

- `leeway-mcp doctor` (or `docker compose run --rm leeway doctor`) shows these rows:
  - `✓ owner key` with the pin and fingerprint;
  - `✓ owner state` with the anchor date and what is in force;
  - no `✗ owner change` and no `✗ owner key pin`;
  - an isolation row for the container or the separate user.
- `leeway-mcp owner-key changes` lists the history since the anchor.
- `leeway-mcp ledger verify`: the chain and the head marker. On the default ledger path, `doctor` also shows
  `ledger head copy`.
