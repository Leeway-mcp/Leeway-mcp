# Team approvals (preview)

_Unreleased. First piece of roadmap 1.0, "Team version, self-hosted first"._

One owner deciding everything does not fit a team that shares a treasury. Team approvals let several approvers decide, require **M of N** approvers for the actions that matter, and keep **one signed decision per approver**. Without an approver registry nothing changes: Leeway runs in single-owner mode exactly as before.

## Setup

1. Each approver creates their own key, on a machine and terminal they control. The private key is encrypted with that approver's passphrase (scrypt + AES-256-GCM, the owner key format); the passphrase is read from a terminal only.

   ```bash
   npx leeway-mcp approver-key init alice          # ~/.leeway-mcp/approver-keys/alice.json, prints the public key
   ```

2. The owner registers each approver. With an owner key, each entry is signed with it (owner passphrase).

   ```bash
   npx leeway-mcp approvers add alice --public-key <base64> --name "Alice" --telegram 123456789 --roles treasurer
   npx leeway-mcp approvers add bob   --public-key <base64> --telegram 987654321 --roles treasurer
   npx leeway-mcp approvers add carol --public-key <base64>
   npx leeway-mcp approvers list                   # statuses, key fingerprints, the quorum rules in force
   ```

3. Turn it on in the server's environment (the MCP client config or the service env, never `config.env`):

   ```bash
   LEEWAY_APPROVERS_FILE=~/.leeway-mcp/approvers.json      # or LEEWAY_APPROVERS='{"approvers":[...]}' inline
   LEEWAY_QUORUM="default=1;over:500=2;authority=2;agent:treasury=2"
   LEEWAY_QUORUM_DENY_VETO=on                              # the default
   LEEWAY_TELEGRAM_CHAT_ID=<the team's group chat id>      # optional: approve from Telegram
   ```

`doctor` shows the approvers, the rules and the veto, and fails when the registry is broken.

## The registry

`{"approvers": [ ... ]}`, each entry:

| Field | |
|---|---|
| `id` | 1-32 characters: `a-z`, `0-9`, `-`, `_` |
| `name` | display name (optional) |
| `publicKey` | the approver's Ed25519 public key, base64 SPKI (`approver-key init` prints it) |
| `telegram` | the approver's numeric Telegram user id (optional; without it the approver votes from the CLI only) |
| `roles` | labels such as `treasurer`, used by `@role` rules (optional) |
| `disabled`, `createdAt`, `updatedAt`, `proof` | written by the CLI |

Parsing is strict: an unknown field, a duplicate id, public key or Telegram user id, a key that is not Ed25519 or a bad role is an error, and a registry with any error is not used at all (no vote counts, the server refuses to start). `LEEWAY_APPROVERS` and `LEEWAY_APPROVERS_FILE` are environment-only; the file gets the config file's checks (no symlink, regular file, at most 64 KB; on POSIX owned by this user or root and not writable by group or others). With an owner key, an entry without a valid owner signature counts as no approver. `approvers disable <id>` is written to the hash-chained ledger (`approver_disabled`): restoring an older copy of the file does not bring the approver back, and votes they cast stop counting at once.

## Quorum rules

`LEEWAY_QUORUM` is a `;`-separated list of `key=N` or `key=N@role`, each optionally followed by the flag ` via:key`. A request must satisfy **every** rule that matches it: N distinct approvers (holding `role`, when given) approved it. With `via:key`, only votes signed with the approver's own key (CLI `--as`) count for that rule; Telegram attestations are ignored for it.

| Key | Matches |
|---|---|
| `default` | every request; always present (at least 1) |
| `over:<usd>` | the request moves more than `<usd>`; an unpriced value counts as over every threshold |
| `authority` | the action changes who controls a contract or account (ownership, admin, roles, upgrades, owners, modules) |
| `agent:<id>` | the request comes from that agent (multi-agent mode), or a grant, session or mandate for it |
| `kind:<kind>` | `tx`, `swap`, `x402`, `proxy_tx`, `proxy_sign`, ... and `grant`, `session`, `mandate` for those creations |

Rules combine with AND, so a rule can only raise what a request needs: `default=2;over:5=1` still needs 2. The same rule twice keeps the higher N. A `via:key` rule is a rule of its own next to the same rule without the flag: `LEEWAY_QUORUM="default=1;over:500=2 via:key"` lets one approver decide small requests from Telegram, while anything above $500 needs two approvers who sign with their keys.

**Key-signed votes only (`via:key`).** A Telegram vote is the server's attestation of a button press (threat model L19): whoever holds the bot token can produce one. Mark the rules that matter with `via:key` so they count only votes signed with the approvers' own Ed25519 keys. An approver who pressed Approve in Telegram on such a request may add the same approval with `leeway-mcp approve <id> --as <approver>` (once); the Telegram answer says when a press does not count for a `via:key` rule. A vote relabelled from `telegram` to `key` in `approvals.json` fails its signature check. An invalid rule stops the server; at run time an invalid value makes nothing reach its quorum. A rule the registered team cannot meet (`over:500=3` with two approvers) is a start-up error.

**Config file: tighten-only.** An untrusted `config.env` can add rules (`via:key` ones included) and raise N (the higher N per rule wins), never lower or remove one; it can turn `LEEWAY_QUORUM_DENY_VETO` on, never off; it cannot set the registry.

## Deciding

**What each approver signs.** `{subject, id, hash, useBy, decision, approver, via}`: the subject (`approval`, `grant`, `session` or `mandate`), its id, the hash it is bound to (the approval's parameter hash; the grant or session payload hash; the mandate's scope hash), its use-by time, approve or deny, and the approver. For approvals, `useBy` is fixed when the request is created (its expiry plus `LEEWAY_APPROVAL_USE_MIN`), so every approver signs the same window.

- **CLI**: the approver's Ed25519 signature, with their own key and passphrase:

  ```bash
  npx leeway-mcp approve 3F2A9C41D07B6E58 --as alice             # alice's passphrase
  npx leeway-mcp approve 3F2A9C41D07B6E58 --as bob --key-file /media/bob/key.json
  npx leeway-mcp deny 3F2A9C41D07B6E58 --as carol
  npx leeway-mcp intent approve M3F2A9C41D07B6E58 --as alice
  ```

- **Telegram**: in the team's group chat, each approver presses their own button. A press counts only when the Telegram user who pressed it is a registered approver (their `telegram` id); anyone else in the group is refused. The vote is the server's attestation (keyed by the bot token) over the same payload plus that user id. The buttons stay until the request is decided; a partial vote answers "Vote recorded for alice: 1/2 approved". Team mode offers Approve and Deny only: grants and sessions need their own quorum (below).
- The admin HTTP endpoint can still deny, not approve.
- **Pluggable signers** ([SIGNERS.md](SIGNERS.md)): the quorum applies before any signer signs (Privy, Turnkey, a Safe through its AllowanceModule). With `LEEWAY_SIGNER=safe-propose` Leeway asks for nothing beyond the policy, also in team mode: the Safe owners sign each proposal in their Safe app, so the Safe's owners are the approvers there.
- **Slack, Discord and email** (decision links, [APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)): in team mode a link can only **deny**, never approve: it carries no approver identity, so it is never a vote, and a `via:key` rule treats every link action as non-key. Their messages carry only the Deny link, name the agent that asked and show the quorum line, like the Telegram message.

**Counting.** A request becomes `approved`, and usable, only when every matching rule has its N distinct approvers. The same approver twice counts once (a second vote is refused, and duplicates in a file are ignored). With the **deny veto** (default) one deny from any approver denies the request; with `LEEWAY_QUORUM_DENY_VETO=off` it is denied once some rule can no longer be met by the approvers who have not denied it. A deny without an approver identity (the admin endpoint, `deny` without `--as`) denies too: denying only takes permission away.

**When it is used**, every vote is checked again: its signature must verify against the registry as it is now (a disabled approver's votes stop counting), and the ledger must hold its `approval_vote` entry with the same approver, decision and signature hash. The quorum is the one recorded in the ledger when the request was created (`approval_quorum`, with the use-by time: editing the request's value, kind, agent or authority flag in `approvals.json` cannot lower its quorum, and stretching its use-by time voids it), raised by today's rules if they ask for more. Single use, the parameter hash and the agent binding are as before.

## Ledger

Every decision is a hash-chained ledger entry, written before it is stored:

- `approval_quorum` (team requests): the rules the request needs and its use-by time, when it is created
- `approval_vote`: subject, target id, bound hash, approver, decision, channel (`key` or `telegram`) and a hash of the signature (never the signature itself)
- `approval_decided`: once, when the quorum is met (or the request is denied), as in single-owner mode, so spend radar counts it the same way
- `approver_disabled`

Votes in a JSON file without their ledger entry count for nothing, and a deny in the ledger stands even when it is removed from the file. Rewind detection covers these entries: a ledger that went backwards stops every approval, and an empty ledger without its head marker while `approvals.json` holds team requests with votes counts as a rewind.

## Grants, sessions and mandates

In team mode their creation needs a quorum too, with `kind:grant`, `kind:session`, `kind:mandate`, the amount (`maxUsdTotal`, the session budget, the mandate's `max_total_usd`) for `over:` rules and the bound agent for `agent:` rules. **Teams create grants and sessions from the CLI only:** every vote is signed with the approver's own key (`--as`), no Telegram button, owner key or other channel creates one, and on every match only key-signed votes count (a grant or session whose votes are Telegram attestations covers nothing, even when the ledger records them):

```bash
npx leeway-mcp grant 0xabc… 40 2 --agent ops --as alice,bob              # each approver types their passphrase
npx leeway-mcp session start --budget 5 --per-payment 0.5 --merchant api.example.com --hours 4 --agent treasury --as carol --as alice
```

Each approver signs the grant or session payload and its expiry; the votes are written to the ledger before `grant_created` / `session_started`, and are checked on every match, so a vote removed from `grants.json` or `sessions.json`, or a grant written into the file with signed votes the ledger never recorded, covers nothing (`unsigned`). Intent mandates collect votes like approvals (CLI `--as` or the Telegram `ia` button); the mandate is approved, and `mandate_created` written, when its quorum is met. **No owner override.** In team mode the owner key no longer signs decisions: it signs the approver registry. Approving without an approver identity is refused everywhere (`approve` without `--as`, the admin endpoint, a press in the chat by someone who is not an approver), an owner-signed grant, session or mandate is refused, and an approval, grant or session made before team mode (or marked approved in a JSON file) covers nothing. Register the owner as an approver to let them vote.

## Multi-agent mode

Approvals, grants, sessions and mandates stay bound to the agent that asked (or that they were made for): an approval that met its quorum can be used only by that agent. `agent:<id>` rules let a treasury agent need two approvers while a research agent needs one.

## Limits

- The OS-user boundary of the threat model (L2) applies: without an owner key, a process that can write the registry file can add an approver. Keep the registry inline in `LEEWAY_APPROVERS`, set an owner key, or run the server as a separate user.
- A Telegram vote is as strong as the bot token and the approver's Telegram account: the server attests the press, it does not hold the approver's key. Mark the rules that matter `via:key` (or register approvers without a `telegram` id) so they are met with key-signed CLI votes only.
- The ledger is not externally anchored (L3): someone who rebuilds a consistent ledger with forged vote entries and rewrites the head marker is not detected by the ledger alone; the votes themselves still need valid approver signatures.
- For approvals, `useBy` is fixed at creation, so a request approved early is usable until its expiry plus `LEEWAY_APPROVAL_USE_MIN` (single-owner mode counts the use window from the decision).
- Not yet: grant and session buttons in Telegram for teams, approvals over the HTTP dashboard per approver, signed ledger checkpoints.
