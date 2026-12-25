# Design note: grants and budget sessions for a distributed team (preview)

_Status: preview since 1.0.2, off by default (`LEEWAY_TEAM_GRANTS=preview`); notifications and receipts for proposals,
votes and withdrawals since 1.1.0. Roadmap: "1.0 follow-ups", Team version,
"Still a preview: grants and sessions for a distributed team". Builds on [TEAM.md](../TEAM.md) and
[TEAM_APPROVALS.md](../TEAM_APPROVALS.md)._

## Problem

In team mode a spend grant or budget session needs the team's quorum, but today every vote is cast by `--as` on the
machine that runs `leeway-mcp grant` (each approver's key and passphrase present there). Approvals, roster changes and
intent mandates already collect votes signed on each approver's own machine through the `/team` API; grants and
sessions do not. Revoking a team grant is owner-only (`revoke-grant`) and leaves no ledger entry.

## What is built

- **Proposal.** Any active approver proposes a grant or session (`leeway-mcp grant propose …` / `session propose …`,
  locally or with `--server`; `POST /team/grants`). The server validates the terms exactly like `grant` / `session
  start` (caps, max hours, denylist, recipient screening, agent binding) and **fixes the whole record at once**: id,
  `createdAt`, `expiresAt` and every term. The window starts at the proposal: voting time comes out of the grant's life.
- **What is signed.** The existing vote format (`votePayload`, teamlog.js): `{subject: grant|session, id, hash,
  useBy, decision, approver}`, where `hash` is the SHA-256 of the grant / session payload (the same payload the owner
  signs outside team mode) and `useBy` is the grant's expiry. A vote cast through a proposal is therefore exactly the
  vote `grant --as` casts today, and the stored grant is checked on every match by the existing code (`teamQuorum`).
- **Quorum.** The rules `requirementFor({kind: grant|session, valueUsd: amount, agentId})` gives today, recorded in the
  ledger when the proposal is made (`team_grant_proposed`: subject, id, bound hash, use-by, need, roster version and
  hash) and raised by later rules, never lowered. Key-signed votes only: no Telegram button, link, owner key or admin
  endpoint creates a team grant. With the deny veto (default) one deny ends the proposal.
- **Creation.** When the quorum is met, the grant is stored with its votes: each vote's `approval_vote` entry first,
  then `grant_created` / `session_started`, then `grants.json` / `sessions.json`, as `grant --as` does. The terms are
  checked again against today's limits; a grant id is created once (a second store of the same id is refused).
- **Revocation.** Any one active approver revokes a grant or ends a session alone (`leeway-mcp grant revoke <id>
  --as carol`, `POST /team/grants/<id>/revoke`): it only takes permission away. The revocation is a signed `deny` in
  the same vote format, bound to the grant's payload hash, with `useBy` set to the moment of revocation (so it is never
  the same signature as a deny cast while voting). It is written to the ledger (`approval_vote` deny, then
  `grant_revoked` or `session_ended`), so restoring `grants.json` does not bring the grant back. The server answers
  with a **receipt**: those two ledger entries (sequence number, hash, kind), the approver's signature hash and the
  request's nonce, signed with the server's **team key** (Ed25519, created on first use next to `grants.json`, shown
  by `leeway-mcp team show`). The approver's CLI pinned that key at `team join --server` and prints "revoked" only when
  the receipt verifies; otherwise it prints a warning that the revocation is unconfirmed and exits 2.
- **Receipts for every answer.** Proposals, votes and withdrawals are answered with a receipt in the same format,
  signed with the same team key: the action (`propose`, `vote`, `withdraw`, `revoke`), the host, the request (the
  approver, the hash of their signature or, for a proposal, the SHA-256 of the body sent, and the nonce), the
  proposal's status after the request, and the ledger entries behind the answer: `team_grant_proposed` bound to the
  payload hash of the terms the proposer checked; the approver's `approval_vote` bound to the hash they signed, plus
  `grant_created` / `session_started` when that vote met the quorum. The CLI prints "<what> recorded (receipt verified:
  ledger entry #N)" only when the receipt verifies for that action, request and status; otherwise a warning that it is
  unconfirmed, and exit 2 (set through `process.exitCode`, never `process.exit()` after network work). A 1.0.2 server
  signs revocations only (its receipts carry no `action`, still accepted for a revocation).
- **Notifications.** When a proposal is made, reaches its quorum (the grant or session is created), is withdrawn or
  denied, and when a grant is revoked or a session ended, the server notifies the approval channels it already has
  (`notify.js notifyOwner`: the Telegram chat, Slack, Discord, email, the signed webhook as `type: team_grant_event`),
  once per event: who proposed, the exact terms, the votes so far against the quorum, and the command each approver
  runs on their own machine. No button and no link: the message says that a team grant vote is signed with each
  approver's own key on their own machine. Request-carried text (counterparty, merchants, agent, reasons) is cleaned
  like the Telegram cards (bidi, zero-width and control characters removed, URLs and host names broken with a
  zero-width space) and cut to bounded lengths. Rate limits shared by every process on the server (a state file next to
  the proposals): "proposed" notices at most 3 an hour per proposer and 10 an hour in all; a withdrawal or a deny is
  announced only for an announced proposal (one each, charged to nobody, so an approver who withdraws another's junk
  never uses up their own notices); created / revoked at most 30 an hour, counted apart so a proposal flood cannot
  crowd them out; a notice over a limit is dropped (not queued, not marked sent) and counted in the next one sent. The
  "only notifies" sentence comes right after the title; the message is budgeted to Discord's 2000 characters after
  Discord's escaping (the merchant list is trimmed first). Sent after the store lock is released and never awaited by the decision: a failed channel
  changes nothing. Off unless the preview is on and a channel is configured (nothing is built, sent or written).
- **Withdrawal.** Any one active approver withdraws a pending proposal (`grant withdraw <id> --as bob`, `POST
  /team/grants/<id>/withdraw`): a signed deny in the same vote format that ends it, whatever
  `LEEWAY_QUORUM_DENY_VETO` says. A flood of proposals is cleared without a quorum.
- **Request signatures (version 2).** Every `/team/grants` request is signed over method, path, the host the CLI
  connected to, the SHA-256 of the body, a one-time nonce and the time (`Authorization: Leeway-Approver-2`). The
  server checks the host against its `Host` header (a reverse proxy must pass it through), remembers every nonce for
  the replay window and refuses it a second time. Since 1.10 the team approval routes (roster, approvals, intents)
  take version 2 only too: the version 1 header (method, path, time) of CLIs before 1.0.2 is refused on every route.
- **Unchanged.** A team grant is an ordinary grant once stored: it only turns `needs_approval` into `allow`, never a
  deny; it never covers tokenized-stock buys or token allowances, never waives a velocity limit or unknown reputation;
  spends under it go through the same claim / record path and the idempotency keys of the signing tools (a replayed key
  never charges the grant twice). No MCP tool proposes, votes on or revokes anything: tools/list is unchanged.
- **Flag.** `LEEWAY_TEAM_GRANTS=preview`, environment only (a config file cannot turn it on), set on the team server.
  Off there: no new route or ledger kind is reachable; the `/team/grants` paths and `GET /team/server-key` answer like
  any unknown team route (404, no team key is created). The approver CLI's `--server` subcommands need no flag on the
  approver's machine (the server enforces it); without a team server the subcommands need the flag on that machine and
  otherwise refuse and write nothing.

## Threat model

| Threat | Mitigation | Test |
|---|---|---|
| **An agent on an approver's machine** (same OS user as the approver's CLI) | The approver key is encrypted and unlocked only by a passphrase typed on a TTY; every `/team/grants` request needs the approver's version 2 signature (method, path, host, body hash, nonce, time), so an agent's MCP bearer token reaches nothing, and a header it captures cannot be replayed, sent to another server or reused with another body. An agent that steals one unlocked key is one approver: it casts one vote (the same approver counts once, a vote cannot name another approver), cannot meet an M ≥ 2 quorum alone, and can only *revoke* alone (a denial of service, declared, never a spend). Proposals are rate-limited per approver (5 an hour, 3 pending at a time) and capped (10 pending in all); any one approver withdraws a pending proposal, also with the deny veto off. No MCP tool reaches any of it. | one key cannot create a quorum-2 grant; bearer token 401; version 1 header refused on the grant routes; replayed nonce, other body, other host refused; 3 pending per proposer, 10 in all; withdrawal with the veto off; tool list unchanged with the flag on |
| **A stand-in team server on the approver's machine** (a program running as the approver's OS user points the CLI at its own server, to swallow a revocation, a vote, a proposal or a withdrawal and answer "revoked" / "approved") | A saved team server (`team join`, `LEEWAY_TEAM_SERVER`) that is plain http is refused, loopback included: only `--server` on the command line may name one. A request the CLI signed for the stand-in is refused by the real server (the host is signed). The CLI prints "revoked" or "recorded" only with a receipt signed by the team key it pinned at `team join`, for that action, that request (signature or body hash, nonce) and the status the answer shows, and only an answer that names the receipt's id and shows terms hashing to the receipt's (it prints that id, never one from the unsigned answer); without one it warns that the answer is unconfirmed (exit 2). A genuine receipt replayed for another request, another action or another approver, or edited on the way, does not verify. **Not covered:** a program running as the same OS user can also rewrite the saved server *and* the pinned key in `~/.leeway-mcp/team.json`, or the leeway-mcp install itself when it is writable by that user (a global npm install in the user's prefix, an `npx` cache). Against that, install and run the approver CLI as a separate OS user the agent cannot write to ([ISOLATION.md](../ISOLATION.md)), and confirm a revocation that matters on the server (`leeway-mcp grants`, `team log`). | stand-in without a receipt or with its own key: unconfirmed, grant still active; relayed request 401; saved plain-http server refused (CLI); `team join` pins the key; votes, proposals and withdrawals: stripped, wrong key, no pin, edited, replayed, status mismatch and cross-action receipts unconfirmed, the CLI exits 2 |
| **Notifications as a spam, phishing or approval path** (a flood of proposals fills the team's channels; a proposal's counterparty or merchant carries a link or markup; someone answers a notice as if it were a vote) | A notice is never a decision: no button, no link, and the message says each vote is signed on the approver's machine (the vote routes need a key-signed vote, as before). Request-carried text is cleaned and defanged like the Telegram cards, then escaped per channel (Discord mentions disabled). Each event once; "proposed" notices at most 3 an hour per proposer and 10 in all, a withdrawal or deny only for an announced proposal (charged to nobody), created / revoked notices counted apart (30 an hour), on top of the proposal limits; a dropped notice is not marked sent and is counted in the next one; the warning comes first and the message fits Discord's limit after escaping. Off unless the preview is on and a channel is configured. | each event once on every channel; defanged text on every channel; per-proposer and overall limits, decision notices still sent; withdrawing another approver's proposals does not silence your own; a dropped notice can still be sent; Discord fits with long merchant lists; flag off and no channel: nothing sent or written |
| **Replayed votes** | A vote binds subject, id, payload hash and expiry: it fails on any other proposal or on a re-proposal of the same terms (new id, new window). The same signature twice, or the same approver twice, is refused and written to the ledger (`vote_refused`). A revocation binds its own time and is accepted once (its signature hash is in the ledger): it cannot be replayed onto another grant or again. | replay, cross-proposal, re-proposal, revocation replay |
| **Roster change mid-vote** | A proposal is pinned to the roster hash it was made under. A vote after any roster change is refused and the proposal is denied as stale (propose again): votes never carry over between rosters. Once stored, a team grant follows the team rules already in force: a removed approver's vote stops counting at once, so the grant can drop to `unsigned`. | stale on roster change; grant unsigned after a voter's removal |
| **A revoked (removed) approver voting** | Votes and API requests are checked against the roster as it is now: a removed approver is refused (`not an active approver`, logged) and their API requests get 401. | removed approver's vote refused, 401 |
| **Clock skew** | The window is absolute and signed (`expiresAt` is part of the hash); the server's clock decides expiry (L14), at proposal, vote and every match. The `/team` API already refuses requests more than two minutes off. The voting CLI refuses to sign a window that is already over by its own clock or that ends later than its stated duration from now (plus five minutes), so a server clock set ahead cannot stretch a grant. A revocation may have been signed any time before (it only takes permission away, and is accepted once), but not more than two minutes ahead of the server's clock. | expired proposal refused; client window check with a shifted clock; revocation from the future refused, one signed an hour earlier accepted once |
| **A grant proposed with wider scope than voted** | The signature covers the payload hash of the exact record. The voting CLI recomputes that hash from the terms it shows and refuses when the server's reference differs; the proposer's CLI normalises its terms as the record does (counterparty and merchants: punycode, no default port) before posting, refuses a host that is not valid before anything is posted, and checks that the stored record is the one it asked for. The server re-hashes the stored record on every vote and compares it with the hash in the ledger (`team_grant_proposed`), and on every match the stored grant must hash to what the votes signed: widening `grants.json` or the proposal file leaves the grant `unsigned` (covers nothing). | edited proposal denied; edited grant unsigned; client refuses a mismatched reference and a widened proposal |

## Limits (preview)

- A notice does not name the team server's URL (`--server <team server URL>`): the approvers use the one they joined
  with, so a message cannot point them at another server. A notice dropped by a rate limit is not queued;
  approvers list everything with `leeway-mcp grant proposals --as <id>`. Votes that do not reach the quorum send no
  notice.
- A receipt proves what the team server wrote, not that the CLI on the approver's machine is the genuine one (see the
  stand-in row). Pin the team key over a channel you trust: `team join --server` fetches it from the server (compare
  the fingerprint with the owner's `team show`) or takes it from `--server-key`.
- No Telegram buttons for grants (key-signed votes only, by design).
- The server's OS user remains the boundary (THREAT_MODEL L2, L3, L19): whoever can write the ledger and the files
  together can forge state; votes still need approver signatures, which `team log verify` checks offline.
