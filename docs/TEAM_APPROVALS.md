# Team approvals

_Roadmap 1.0, "Team version, self-hosted first". Preview in 0.9; out of preview since 1.0.0 except where this
page says so. Deployment guide: [TEAM.md](TEAM.md)._

One owner deciding everything does not fit a team that shares a treasury. Team approvals let several approvers decide, require **M of N** approvers for the actions that matter, and keep **one signed decision per approver**. Without an approver registry nothing changes: Leeway runs in single-owner mode exactly as before.

## Setup

1. Each approver creates their own key, on a machine and terminal they control. The private key is encrypted with that approver's passphrase (scrypt + AES-256-GCM, the owner key format); the passphrase is read from a terminal only. The key never leaves the machine; the approver sends the public key to the team.

   ```bash
   npx leeway-mcp team join alice --server https://leeway.example.com   # ~/.leeway-mcp/approver-keys/alice.json; prints the public key
   ```

   (`approver-key init alice` creates the key alone, without remembering a server.)

2. On the server, the owner writes the first roster: the approvers and the quorum rules. It is signed with the owner key (owner passphrase); its hash is recorded in the ledger. Since 1.3.0 team mode needs an owner key: without one, `team init` and `approvers add` are refused and no approver's vote counts, anchored roster or not, unless the server runs with `LEEWAY_UNKEYED_OWNER=agent-can-approve` (threat model S47).

   ```bash
   npx leeway-mcp team init --quorum "default=1;over:500=2;authority=2;agent:treasury=2" \
     --approver alice=<base64> --approver bob=<base64> --approver carol=<base64>
   npx leeway-mcp team show                        # version, hash, quorum, approvers with status and key fingerprints
   ```

3. Turn it on in the server's environment (the MCP client config or the service env, never `config.env`):

   ```bash
   LEEWAY_APPROVERS_FILE=~/.leeway-mcp/approvers.json      # the roster file (or LEEWAY_APPROVERS='{"approvers":[...]}' inline, 0.9 form)
   LEEWAY_QUORUM="authority=2 via:key"                     # optional: rules added on top of the roster's (they can only raise it)
   LEEWAY_QUORUM_DENY_VETO=on                              # the default (off takes effect only once the owner confirms it: `team veto off`)
   LEEWAY_TELEGRAM_CHAT_ID=<the team's group chat id>      # optional: approve from Telegram
   ```

`doctor` shows the roster (version, hash, anchored in the ledger or not), the approvers, the rules and the veto, and fails when the registry is broken or the roster chain does not verify (see The roster).

**Upgrading from the 0.9 preview.** A 0.9 registry (`approvers add` entries, owner-signed) keeps working as before until `team init` adopts it: the entries become roster v1. Until then `doctor` warns that the roster is not anchored. After it, `approvers add` and `approvers disable` refuse: changes go through `team add | remove | quorum`, which the current approvers vote on.

## The roster

`approvers.json` is the team's roster: `{"version": N, "quorum": "<rules>", "hash": "<sha256>", "approvers": [ ... ]}`. Each approver:

| Field | |
|---|---|
| `id` | 1-32 characters: `a-z`, `0-9`, `-`, `_` |
| `name` | display name (optional) |
| `publicKey` | the approver's Ed25519 public key, base64 SPKI (`team join` / `approver-key init` prints it) |
| `telegram` | the approver's numeric Telegram user id (optional; without it the approver votes with their key only) |
| `roles` | labels such as `treasurer`, used by `@role` rules (optional) |
| `disabled`, `createdAt`, `updatedAt` | written by the CLI; `proof` is the 0.9 per-entry owner signature, no longer needed once the roster is anchored |

The **roster hash** covers the version, the quorum text and every approver's id, name, key, Telegram id, roles and status. Every roster is recorded in the hash-chained ledger (`roster_changed`: version, hash, the approvers with their public keys, the quorum, the change, who approved it) **before** the file is written. The file is only a copy: a registry that does not hash to the roster the ledger records, carries no version while the ledger records one, or carries a version while the ledger records none (an emptied ledger: a rewind) counts as **no roster**, and no vote counts until it matches. So a file edited by hand, restored from an older copy or replaced cannot add an approver, bring one back or lower the quorum (fail closed).

**The roster chain is verified live (1.5.3).** The server checks the ledger's roster entries when it loads the roster, and again whenever a roster entry is added, so before every vote and every use, with the same checks `team log` shows: the first roster must carry the owner's signature, made with the owner key in force (only that key: a key it replaced does not count, below); every later version must be approved by the roster before it with key-signed votes on that very change, and not denied (below) (the request's parameter hash binds the votes to its version, previous roster and new roster), with at least what the roster before it needs; or it must carry the owner's signature (`team sign`, below). Every link names its place in this ledger (1.5.3): the owner's signature (`team init`, `team sign`) covers the ledger entry hash of the roster entry it follows and of the ledger's last entry when it was made; a team-approved change names the ledger entry hash of the roster entry it changes, inside the parameters the votes are bound to, and its request must come after that roster entry, its votes after the request, the change before the request's use-by time, each request used once. A ledger entry hash commits to every entry before it, so a link in the 1.5.3 format counts at its one place in its one ledger: a 1.5.3 owner signature or a 1.5.3 team-approved change copied from another ledger of the same owner (another state folder), or appended again later in this one, does not count. Entries in the format of 1.5.2 and earlier name no place in any ledger: they count only before the ledger's roster cut-over (below, "Upgrading a 1.5.2 team"). Versions are labels, strictly increasing along the chain; nothing depends on them. So whoever writes a roster entry without that proof (a script calling Leeway's code, an older version, an entry copied from another ledger) cannot make it count: one roster entry that fails makes the whole team refuse. No approver's vote counts, the server prints a WARNING at every start and sends it to the owner's channels (the Telegram owner chat, webhooks) at every start while the problem lasts, approvers who try to vote are told the roster does not verify, and `doctor` shows the roster row red with the reason. Leeway's own code also refuses to record a roster entry that would fail. Without an owner key (the `LEEWAY_UNKEYED_OWNER=agent-can-approve` opt-out) the first roster cannot be checked against one and counts as recorded; every later version still needs the team's approval. The binding is to the ledger's contents: a ledger replaced as a whole by a copy of another ledger of the same owner, from its first entry, is that other ledger, team included (keep a copy of each ledger; `team log verify` on it shows a rewrite).

**Roster entries before `team init`.** A roster entry written before your `team init` (by anything running as your OS user) never blocks it: `team init` says so and stops; `leeway-mcp team init --replace --approver <id>=<key> ...` (owner key) records a first roster that supersedes those entries, built from the approvers you give only, after showing them with their key fingerprints, roles and quorum.

**`team sign`: the owner's way back.** When the chain does not verify, the owner runs `npx leeway-mcp team sign` in their own terminal. It shows why the chain fails and the **last approved roster**: the last one that verifies under the owner key in force (signed with it, or approved by the team after such a roster). Every roster version after it is listed as **UNAPPROVED**, with what it changes against the last approved roster: approvers added or removed, a key changed (old fingerprint -> new fingerprint), a Telegram id, roles, the quorum. Then it asks which roster to sign: Enter signs the last approved roster (later versions are undone); another version is signed only when you type its ledger entry (or pass `--entry <n>`). Then the owner passphrase.

When **no roster is approved by the owner key in force** (after an owner key rotation, when your first owner key arrives for a team set up without one, after an owner-state reset, or when someone else's key signed the first roster), there is no default, because the owner state cannot prove that an earlier key was yours. `team sign` says whether the first roster is unsigned (on an install with an owner key: written without one, before your key or by the agent), signed with an earlier owner key of your owner state (its fingerprint, and how it entered the owner state and when), or signed with a key your owner state never held, shows the roster the team's own chain leads to (the first roster and the versions the team approved after it with key-signed votes) as **UNAPPROVED**, with every approver, their key fingerprint and the quorum, and lists any later version with what it changes against it. Check them, then type the ledger entry of the roster you sign; Enter signs nothing. After a rotation or a first owner key this one signature is expected.

Before the passphrase `team sign` shows the roster it signs in full (every approver id, key fingerprint, Telegram id, roles, the quorum), the ledger entry it comes from and where that entry is against the team's last approved roster. The signed roster follows the last roster entry of the ledger (by its ledger entry hash) and names the ledger's last entry; its version is a label above every version that counted before it (the version after the highest one recorded when that is close to the last approved one, since older versions read the highest version as the roster in force, else the version after the last approved one). Entries nobody approved, however many and whatever their version (one at the highest version Leeway reads, 1,000,000,000, included), therefore never block it, and an owner-signed entry appended again, from this ledger or another, does not count (it does not follow the roster entry before it). The server takes a signed roster as the roster in force whatever was appended before it. Those appended entries stay in the ledger and in `team log`, marked ✕ and *superseded*: they no longer fail `team log`. Sign only when every approver is someone you added, with the key they gave you (compare the fingerprints with `leeway-mcp approver-key show <id>` on their machine); if one is not, stop the agent first ([AGENT_PROOF.md](AGENT_PROOF.md)). When no roster entry can be restored at all, `team sign` says so and points to a new ledger (`team init`) or a backup. When the chain verifies `team sign` has nothing to restore and says so; `team sign --rebind` signs the roster in force again, bound to this ledger (below, "Upgrading a 1.5.2 team"). Older versions read a signed roster like any other version when its version is the highest recorded.

**Owner key rotation, a first owner key, an owner-state reset.** Only the owner key in force counts for the roster. A roster signed with a key it replaced does not, whatever the owner state records about that key: the owner state cannot prove that a replaced key was ever the owner's (a key that arrived without the owner's confirmation, after the opt-out, on a strict install or after a reset, can be the agent's). So after `owner-key init --rotate` and its confirmation, after your first owner key arrives for a team set up without one, and after `owner-state reset`, team approvals stop (WARNING, red `doctor` row) until you run `leeway-mcp team sign` once with the key in force: it shows what it signs (above), you check the approvers and type the ledger entry. When your first owner key arrives, check the approvers (`leeway-mcp team show`, `doctor`) before you sign: an approver you did not add means something running as your OS user wrote the roster. From 1.9.0, `team sign` (and `--rebind`) is refused while the owner key in force is on probation (a key nothing that existed before it confirmed, [AGENT_PROOF.md](AGENT_PROOF.md)): confirm the key first, then sign.

### The deny veto

With the deny veto (on by default), one deny from an approver denies a request. `LEEWAY_QUORUM_DENY_VETO=off` turns it off: a denier's own approve still does not count, and a request is denied once its quorum can no longer be met by the approvers who have not denied it.

**It is held by the owner (1.5.3).** `LEEWAY_QUORUM_DENY_VETO=off` loosens the team, and it sits in the MCP client env, which an agent running as your OS user can edit. With an owner key it takes effect only after you confirm it: `leeway-mcp team veto off` in your own terminal (owner passphrase) records the setting in the ledger (`team_deny_veto`), signed with the owner key in force and bound to this ledger (it names an entry of this ledger before it, at or after the previous setting, so it cannot be copied in from another ledger or appended again after a later setting); `team veto on` takes it back, and the latest signed setting decides for new requests. Until you confirm it the veto stays on, the server prints a WARNING at every start ("LEEWAY_QUORUM_DENY_VETO=off is set ... and you have not confirmed it") and `doctor` shows a yellow `deny veto` row: if you did not set it, something running as your OS user (the agent?) did; it changes nothing until you sign `team veto off`. Without an owner key the environment decides as before. npm 1.5.2 does not know `team veto`: it reads `LEEWAY_QUORUM_DENY_VETO` alone (release notes). From 1.9.0 an owner key on probation cannot turn it off: `team veto off` is refused, and an `off` record signed with that key does not apply (`team veto on` still works).

**Denied roster changes.** A roster change counts with the deny veto **in force where it sits in the ledger**: the latest `team_deny_veto` record before it that is signed with the owner key in force and placed in this ledger (on when there is none; without an owner key, the environment). With the veto, a roster change that an active approver of the roster before it denied with a key-signed vote does not count, even if enough approvals reached the ledger as well; without it, that approver's approve does not count for the change. So a change the team approved while you had the veto off keeps counting after `team veto on`, and removing `LEEWAY_QUORUM_DENY_VETO=off` from the env changes no past change. Only a verified vote counts as a deny: an `approval_decided` deny line in the ledger proves nothing by itself (anyone who can write the ledger can append one) and is shown in `team log`, never counted. `team log` and `team log verify` read the signed `team_deny_veto` records (`--owner-key` checks their signatures; without it they count provisionally and the log exits 2) and agree with the server; `--deny-veto off` only sets the veto for changes with no record before them (a ledger of a team without an owner key that ran with the veto off).

### Upgrading a 1.5.2 team

A roster written by 1.5.2 or earlier names no ledger entry: its owner signature covers the roster only, and a team change's votes cover the previous and next roster's contents. So such an entry verifies on any ledger of the same owner, and the ledger cannot tell one written here from one copied in from another state folder.

**The roster cut-over (1.5.3).** The first entry 1.5.3 writes to a ledger carries the ledger's roster cut-over (a `rosterCutover: true` field; before a team entry, and at the first 1.5.3 start on a ledger that already has entries, a `roster_cutover` entry of its own). Roster entries in the 1.5.2 format (a first roster signed over the roster only, a team change that names no ledger entry) count only **before** the ledger's first cut-over marker, and before the first roster the owner signs in the 1.5.3 format, whichever comes first; after it they never count: such an entry fails closed (no vote counts, a WARNING at every start and to the owner's channels, a red `doctor` row, `team log` exits 1), and `team sign` restores the last approved roster. Only the first cut-over counts and only its position: one appended later, by anyone, changes nothing, and one appended to a ledger that has none only makes the rule stricter. Moving it would mean rewriting the ledger before it, which the hash chain and the copies of the ledger head outside the state folder show as a rewind (on the default ledger path). Later versions (1.6.0 on) record it the same way on a ledger that has none, so a ledger upgraded from 1.5.2 straight to a later version gets its cut-over at that version's first write or first completed start, and one that already has it keeps it.

So an honest team set up with 1.5.2 keeps working on 1.5.3: its entries were written before the cut-over, and changes 1.5.3 makes are in the new format (npm 1.5.2 can still read them). From your first 1.5.3 start on a state folder, change the roster with 1.5.3 only: a roster change npm 1.5.2 writes after it, or a 1.5.2-proposed change still pending at the upgrade and applied by 1.5.3, fails closed (propose it again with 1.5.3). If npm 1.5.2 changed the roster after the cut-over (removed an approver, for one), plain `team sign` restores the last approved roster, which brings that approver back: review the UNAPPROVED lines in its preview, which show what the 1.5.2 change did, and propose the change again with 1.5.3 (or type that version's ledger entry at the prompt to sign it instead).

**`team sign --rebind`.** While the roster in force rests on 1.5.2-format entries, the server prints a NOTE at every start and `doctor` shows a yellow `roster binding` row (not red: the team works). Run `npx leeway-mcp team sign --rebind` in your own terminal once. Before the passphrase it shows the roster in force in full (every approver, key fingerprint, Telegram id, roles, and the roster entry each one entered the chain with), the quorum, every roster entry it rests on, oldest first, with how it counted (an owner signature in the 1.5.2 format, or a change approved by request R… with the key-signed votes of whom, in which format) and the ledger's cut-over. Check that every approver is someone you added with the key they gave you, and the quorum is yours; then the owner passphrase signs the roster in force again as the next version, bound to this ledger. From then on no 1.5.2-format entry counts on it, the NOTE and the yellow row are gone, and the team works as before. `--rebind` works whenever the chain verifies (on a roster already bound it just signs it again); when the chain does not verify, plain `team sign` restores it, bound to this ledger as well.

**What stays open (residual).** A 1.5.2-format entry copied in from another state folder of yours **before** the cut-over, that is before the first 1.5.3 start on that folder that completed (or the first 1.5.3 write to its ledger), counts like one written there: 1.5.2 accepted the same, so this is no worse than 1.5.2. A first 1.5.3 start that is refused or fails (a held ledger lock, for one) records no cut-over, so the window stays open until the next start that completes. Such an entry still has to be signed by your owner key or approved by your real team in another state folder of yours; the NOTE at every start and the yellow `roster binding` row in `doctor` show that the roster in force rests on 1.5.2-format entries, and `team sign --rebind` (which shows where each entry came from) closes it. A ledger that 1.5.3 never wrote to has no cut-over. On a custom ledger path (`LEEWAY_LEDGER`, `LEEWAY_LEDGER_LOG`) there is no copy of the ledger head outside the state folder, so a ledger rewritten before its cut-over is not detected (said at every start and in `doctor`).

Parsing stays strict: an unknown field, a duplicate id, public key or Telegram user id, a key that is not Ed25519, a bad role, a bad version or an invalid quorum is an error, and a registry with any error is not used at all (no vote counts, the server refuses to start). `LEEWAY_APPROVERS` and `LEEWAY_APPROVERS_FILE` are environment-only; the file gets the config file's checks (no symlink, regular file, at most 64 KB; on POSIX owned by this user or root and not writable by group or others).

### Roster changes

```bash
npx leeway-mcp team add dave --public-key <base64> --name "Dave" --telegram 4242 --roles treasurer --as alice [--ttl 1440]
npx leeway-mcp team remove carol --as alice
npx leeway-mcp team quorum "default=2;over:500=3@treasurer;kind:roster=3" --as alice
```

Each command proposes a **request of kind `roster`**, notified to every channel like an agent's request, and casts the votes of the `--as` approvers (from another machine: `--server <url>`, see Deciding). The other approvers vote on it with `approve <id> --as <approver>`. A roster change needs **every quorum rule in force, with key-signed votes only** (a Telegram press never changes who may approve), and **at least two approvers** when the roster has two or more; a `kind:roster=N` rule raises that further, and `authority` rules apply to it too. So no single owner or approver can widen the roster, remove another approver or lower the quorum. The request lives 24 hours by default (`--ttl <minutes>`, at most 7 days), so a team spread over time zones can vote.

When its quorum is met the change is applied under the approvals lock: the roster must still be the one the change was proposed for (otherwise the change is stale and is denied: propose it again), the change must still hash to what the approvers signed, the new roster goes to the ledger, then to the file. Removing an approver sets `disabled` (the id is never reused) and the change is refused when the remaining team could not meet a rule in force. A removed approver's votes stop counting at once, also on requests they already voted on; a new approver's count at once.

## Quorum rules

The roster carries the team's rules; `LEEWAY_QUORUM` in the environment and a config file **add** rules or **raise** N on top of them (the higher N per rule wins), never lower or remove one. Rules are a `;`-separated list of `key=N` or `key=N@role`, each optionally followed by the flag ` via:key`. A request must satisfy **every** rule that matches it: N distinct approvers (holding `role`, when given) approved it. With `via:key`, only votes signed with the approver's own key count for that rule; Telegram attestations are ignored for it.

| Key | Matches |
|---|---|
| `default` | every request; always present (at least 1) |
| `over:<usd>` | the request moves more than `<usd>`; an unpriced value counts as over every threshold (a roster change is unpriced) |
| `authority` | the action changes who controls a contract or account (ownership, admin, roles, upgrades, owners, modules), and every roster change |
| `agent:<id>` | the request comes from that agent (multi-agent mode), or a grant, session or mandate for it |
| `kind:<kind>` | `tx`, `swap`, `x402`, `proxy_tx`, `proxy_sign`, ... and `grant`, `session`, `mandate`, `roster` for those requests |

Rules combine with AND, so a rule can only raise what a request needs: `default=2;over:5=1` still needs 2. The same rule twice keeps the higher N. A `via:key` rule is a rule of its own next to the same rule without the flag: `over:500=2 via:key` next to `default=1` lets one approver decide small requests from Telegram, while anything above $500 needs two approvers who sign with their keys.

**Key-signed votes only (`via:key`).** A Telegram vote is the server's attestation of a button press (threat model L19): whoever holds the bot token can produce one. Mark the rules that matter with `via:key` so they count only votes signed with the approvers' own Ed25519 keys. An approver who pressed Approve in Telegram on such a request may add the same approval with `leeway-mcp approve <id> --as <approver>` (once); the Telegram answer says when a press does not count for a `via:key` rule. A vote relabelled from `telegram` to `key` in `approvals.json` fails its signature check. An invalid rule stops the server; at run time an invalid value makes nothing reach its quorum. A rule the registered team cannot meet (`over:500=3` with two approvers) is a start-up error, and `team init`, `team quorum` and `team remove` refuse to create one.

**Config file: tighten-only.** An untrusted `config.env` can add rules (`via:key` ones included) and raise N, never lower or remove one; it can turn `LEEWAY_QUORUM_DENY_VETO` on, never off; it cannot set the registry.

## Deciding

**What each approver signs.** `{subject, id, hash, useBy, decision, approver, via}`: the subject (`approval`, `grant`, `session` or `mandate`; a roster change is an approval), its id, the hash it is bound to (the approval's parameter hash; the grant or session payload hash; the mandate's scope hash), its use-by time, approve or deny, and the approver. For approvals, `useBy` is fixed when the request is created (its expiry plus `LEEWAY_APPROVAL_USE_MIN`), so every approver signs the same window.

- **CLI, on the server**: the approver's Ed25519 signature, with their own key and passphrase:

  ```bash
  npx leeway-mcp approve 3F2A9C41D07B6E58 --as alice             # alice's passphrase
  npx leeway-mcp approve 3F2A9C41D07B6E58 --as bob --key-file /media/bob/key.json
  npx leeway-mcp deny 3F2A9C41D07B6E58 --as carol
  npx leeway-mcp intent approve M3F2A9C41D07B6E58 --as alice
  ```

- **CLI, from the approver's own machine** (`--server <url>`, `LEEWAY_TEAM_SERVER`, or the server saved by `team join`): the CLI fetches the request from the server's `/team` API, shows it, asks for the passphrase, signs the vote with the local key and posts the **signature**. The private key never leaves the machine. Every request to the API is authenticated by the approver's signature over the method, path and time (two minutes of skew), checked against the roster as it is now; there is no shared token, and a removed approver is refused at once. The server must be https, or http on a loopback address.

  ```bash
  npx leeway-mcp approvals --as alice --server https://leeway.example.com        # pending requests of every agent
  npx leeway-mcp approve 3F2A9C41D07B6E58 --as alice --server https://leeway.example.com
  npx leeway-mcp intent approve M3F2A9C41D07B6E58 --as alice                     # the saved server
  ```

- **Telegram**: in the team's group chat, each approver presses their own button. A press counts only when the Telegram user who pressed it is a registered approver (their `telegram` id); anyone else in the group is refused, and the refusal is written to the ledger. The vote is the server's attestation (keyed by the bot token) over the same payload plus that user id. The buttons stay until the request is decided; a partial vote answers "Vote recorded for alice: 1/2 approved". Team mode offers Approve and Deny only: grants and sessions need their own quorum (below), and a roster change answers that it needs key-signed votes.
- The admin HTTP endpoint can still deny, not approve.
- **Pluggable signers** ([SIGNERS.md](SIGNERS.md)): the quorum applies before any signer signs (Privy, Turnkey, a Safe through its AllowanceModule). With `LEEWAY_SIGNER=safe-propose` Leeway asks for nothing beyond the policy, also in team mode: the Safe owners sign each proposal in their Safe app, so the Safe's owners are the approvers there.
- **Slack, Discord and email** (decision links, [APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)): in team mode a link can only **deny**, never approve: it carries no approver identity or key, so it is never a vote, and a `via:key` rule treats every link action as non-key. Their messages carry only the Deny link, name the agent that asked and show the quorum line, like the Telegram message.

**Every approving path is bound to an approver.** A vote counts only as one of: an Ed25519 signature that verifies against a registered approver's key (CLI on the server, or a signed vote sent from the approver's machine), or the server's attestation of a press by a registered approver's Telegram user id. Approving with no approver identity is refused everywhere: `approve` without `--as`, the admin endpoint, the owner chat, a decision link, an owner-key signature. There is no owner override: in team mode the owner key signs the first roster, not decisions.

**Counting.** A request becomes `approved`, and usable, only when every matching rule has its N distinct approvers. The same approver twice counts once (a second vote is refused, and duplicates in a file are ignored). With the **deny veto** (default) one deny from any approver denies the request; with `LEEWAY_QUORUM_DENY_VETO=off` (and, with an owner key, `team veto off`, above) it is denied once some rule can no longer be met by the approvers who have not denied it. A deny without an approver identity (the admin endpoint, `deny` without `--as`, a link) denies too: denying only takes permission away.

**Expiry and liveness.** A request expires after `LEEWAY_APPROVAL_TTL_MIN` (roster changes: `--ttl`, 24 hours by default); the quorum has to be met within that time. A vote on an expired or already decided request, a repeated vote (the same approver again, or the same signature sent again), a vote whose signature does not verify (another request, another approver, the decision flipped), a vote from someone who is not an active approver, and an approval without an approver identity are **refused and written to the ledger** (`vote_refused`: the request, the approver or Telegram user, the reason, the channel), so the team log shows every attempt.

**When it is used**, every vote is checked again: its signature must verify against the roster as it is now (a removed approver's votes stop counting), and the ledger must hold its `approval_vote` entry with the same approver, decision and signature hash. The quorum is the one recorded in the ledger when the request was created (`approval_quorum`, with the use-by time: editing the request's value, kind, agent or authority flag in `approvals.json` cannot lower its quorum, and stretching its use-by time voids it), raised by today's rules if they ask for more. Single use, the parameter hash and the agent binding are as before.

**Paid MCP approvals refused for changed pins (1.14.0).** An `x402_mcp_pay` approval is bound to the pay-to and price pins in force when it was asked ([paid-mcp-tools.md](design/paid-mcp-tools.md#pins-price-and-pay-to-mid-session)). When the team approved it and it is then presented for exactly the terms it was asked for while those pins differ, it is refused and settled unused, as an owner's approval is: one `approval_voided` entry (reason `stale pins`), the request reads `expired` with the void, it never pays later (also when the pins return), and its parked `idempotency_key` asks the team again. The settle goes by what the ledger records and the votes prove, never by `approvals.json`:

- the request's `approval_requested` entry records these terms for this agent (another agent's approval settles nothing);
- the team's decision is its quorum of signed votes over the stored parameter hash, each with its `approval_vote` entry, against the quorum recorded when the request was created (`approval_quorum`) and checked against the roster as it is now, with no deny. The `approval_decided` entry the server writes when the quorum is met carries no signature, so it neither blocks nor allows a settle: a first one written by someone else (a deny before the team's) changes nothing;
- a request whose quorum is not met (still pending, or a vote removed or forged in `approvals.json`), one whose votes no longer carry its quorum (an approver removed since, rules raised), or a request decided before team mode is refused and left as it is.

No approver settles a request: a vote or a deny after the quorum is met is refused (`already approved`) and written to the ledger as `vote_refused`, and so is any vote on a settled request (`request expired`); `/team` shows it expired. The settle only takes permission away: the agent can settle only its own request, presented with its own terms.

## Ledger and audit

Every decision is a hash-chained ledger entry, written before it is stored:

- `roster_changed`: a roster (version, hash, the previous roster's hash, the quorum, every approver with their public key, the change, the request that carried it, who approved it; the owner's signature on the first one and on a `team sign` version, `change.rebind` on a `team sign --rebind` one)
- `roster_cutover` (1.5.3), or the field `rosterCutover: true` on the first entry 1.5.3 wrote: the ledger's roster cut-over; 1.5.2-format roster entries count only before the first one
- `team_deny_veto` (1.5.3): the owner's deny veto setting (`team veto on|off`), signed with the owner key and bound to this ledger
- `approval_quorum` (team requests): the rules the request needs and its use-by time, when it is created
- `approval_vote`: subject, target id, the bound hash, the use-by time, approver, decision, channel (`key` or `telegram`), a hash of the signature and, for key-signed votes, the **signature itself** (Telegram attestations are HMACs keyed by the bot token and are kept as a hash only)
- `approval_decided`: once, when the quorum is met (or the request is denied), as in single-owner mode, so spend radar counts it the same way (it is not signed: what makes a team approval usable, or lets a paid MCP approval be settled, is the votes)
- `approval_voided` (1.13 in team mode): a paid MCP approval the team approved, settled unused because it was refused for changed pins (above)
- `vote_refused`: a refused vote and why (rate-limited like the other radar events)
- `approver_disabled` (0.9 registries; a roster removal is a `roster_changed` entry)

```bash
npx leeway-mcp team log [--json] [--limit 200]        # on the server
npx leeway-mcp team log verify ledger.jsonl [--owner-key <base64>] [--deny-veto on|off] [--json]   # anywhere, no configuration
```

The team log reads the ledger and shows every roster, request, vote, decision and refused vote, and **verifies the votes offline**: each key-signed vote's Ed25519 signature against the public key the roster in force at the time recorded in the ledger, each roster's hash and chaining, that each roster change was approved by the roster before it with the votes its request needed (votes bound to that change, at least what the roster before it needs), and the owner signature on the first roster and on `team sign` versions when a key is given. The server runs the same roster checks live (above). Telegram votes are listed as attestations (not checkable offline). Anyone with a copy of `ledger.jsonl` can run `team log verify` without the server. Exit code 1 when any check fails; a roster version that failed but was superseded by a later owner-signed version (`team sign`) is shown ✕ and marked superseded, and does not fail the log.

Votes in a JSON file without their ledger entry count for nothing, and a deny in the ledger stands even when it is removed from the file. Rewind detection covers these entries: a ledger that went backwards stops every approval, an empty ledger without its head marker while `approvals.json` holds team requests with votes, or while the registry carries a roster version, counts as a rewind.

## Grants, sessions and mandates

In team mode their creation needs a quorum too, with `kind:grant`, `kind:session`, `kind:mandate`, the amount (`maxUsdTotal`, the session budget, the mandate's `max_total_usd`) for `over:` rules and the bound agent for `agent:` rules. **Teams create grants and sessions from the CLI only:** every vote is signed with the approver's own key (`--as`), no Telegram button, owner key or other channel creates one, and on every match only key-signed votes count (a grant or session whose votes are Telegram attestations covers nothing, even when the ledger records them):

```bash
npx leeway-mcp grant 0xabc… 40 2 --agent ops --as alice,bob              # each approver types their passphrase
npx leeway-mcp session start --budget 5 --per-payment 0.5 --merchant api.example.com --hours 4 --agent treasury --as carol --as alice
```

Each approver signs the grant or session payload and its expiry; the votes are written to the ledger before `grant_created` / `session_started`, and are checked on every match, so a vote removed from `grants.json` or `sessions.json`, or a grant written into the file with signed votes the ledger never recorded, covers nothing (`unsigned`). Intent mandates collect votes like approvals (CLI `--as`, locally or with `--server`, or the Telegram `ia` button); the mandate is approved, and `mandate_created` written, when its quorum is met. An owner-signed grant, session or mandate is refused, and an approval, grant or session made before team mode (or marked approved in a JSON file) covers nothing.

## Multi-agent mode

Approvals, grants, sessions and mandates stay bound to the agent that asked (or that they were made for): an approval that met its quorum, from any channel or machine, can be used only by that agent. `agent:<id>` rules let a treasury agent need two approvers while a research agent needs one. Approvers see every agent's pending requests.

## Limits

- The OS-user boundary of the threat model (L2) applies: a process that can write the server's files can replace the ledger and the roster together (L3). Isolate the server ([ISOLATION.md](ISOLATION.md)), back the ledger up, and compare `team log` across copies.
- A Telegram vote is as strong as the bot token and the approver's Telegram account: the server attests the press, it does not hold the approver's key. Mark the rules that matter `via:key` (or register approvers without a `telegram` id) so they are met with key-signed votes only.
- The ledger is not externally anchored (L3): someone who rebuilds a consistent ledger with forged vote entries and rewrites the head marker is not detected by the ledger alone; the votes themselves still need valid approver signatures, which `team log verify` checks against the roster's public keys. Signed ledger checkpoints are not implemented.
- For approvals, `useBy` is fixed at creation, so a request approved early is usable until its expiry plus `LEEWAY_APPROVAL_USE_MIN` (single-owner mode counts the use window from the decision).
- **Still a preview:** grants and budget sessions for a team spread over several machines: remote co-signing is a preview since 1.0.2, off by default (`LEEWAY_TEAM_GRANTS=preview`, [TEAM.md section 7](TEAM.md#7-grants-and-sessions-for-a-distributed-team-preview-off-by-default)); without it, create them where the approvers can sign together, or use intent mandates. No grant or session buttons in Telegram for teams. Per-approver decision links are not planned: a link carries no key.
