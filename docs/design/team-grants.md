# Design note: grants and budget sessions for a distributed team (preview)

_Status: preview in code, off by default (`LEEWAY_TEAM_GRANTS=preview`). Roadmap: "1.0 follow-ups", Team version,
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
  `grant_revoked` or `session_ended`), so restoring `grants.json` does not bring the grant back.
- **Unchanged.** A team grant is an ordinary grant once stored: it only turns `needs_approval` into `allow`, never a
  deny; it never covers tokenized-stock buys or token allowances, never waives a velocity limit or unknown reputation;
  spends under it go through the same claim / record path and the idempotency keys of the signing tools (a replayed key
  never charges the grant twice). No MCP tool proposes, votes on or revokes anything: tools/list is unchanged.
- **Flag.** `LEEWAY_TEAM_GRANTS=preview`, environment only (a config file cannot turn it on). Off: no new route, CLI
  subcommand or ledger kind is reachable; the `/team/grants` paths answer like any unknown team route.

## Threat model

| Threat | Mitigation | Test |
|---|---|---|
| **An agent on an approver's machine** (same OS user as the approver's CLI) | The approver key is encrypted and unlocked only by a passphrase typed on a TTY; every `/team` request needs the approver's signature over method, path and time, so an agent's MCP bearer token reaches nothing. An agent that steals one unlocked key is one approver: it casts one vote (the same approver counts once, a vote cannot name another approver), cannot meet an M ≥ 2 quorum alone, and can only *revoke* alone (a denial of service, declared, never a spend). Proposals are rate-limited per approver (5 an hour) and capped (10 pending). No MCP tool reaches any of it. | one key cannot create a quorum-2 grant; bearer token 401; tool list unchanged with the flag on |
| **Replayed votes** | A vote binds subject, id, payload hash and expiry: it fails on any other proposal or on a re-proposal of the same terms (new id, new window). The same signature twice, or the same approver twice, is refused and written to the ledger (`vote_refused`). A revocation binds its own time (±2 minutes of the server clock) and cannot be replayed onto another grant or later. | replay, cross-proposal, re-proposal, revocation replay |
| **Roster change mid-vote** | A proposal is pinned to the roster hash it was made under. A vote after any roster change is refused and the proposal is denied as stale (propose again): votes never carry over between rosters. Once stored, a team grant follows the team rules already in force: a removed approver's vote stops counting at once, so the grant can drop to `unsigned`. | stale on roster change; grant unsigned after a voter's removal |
| **A revoked (removed) approver voting** | Votes and API requests are checked against the roster as it is now: a removed approver is refused (`not an active approver`, logged) and their API requests get 401. | removed approver's vote refused, 401 |
| **Clock skew** | The window is absolute and signed (`expiresAt` is part of the hash); the server's clock decides expiry (L14), at proposal, vote and every match. The `/team` API already refuses requests more than two minutes off. The voting CLI refuses to sign a window that is already over by its own clock or that ends later than its stated duration from now (plus five minutes), so a server clock set ahead cannot stretch a grant. A revocation's time must be within two minutes of the server's. | expired proposal refused; client window check with a shifted clock; stale revocation refused |
| **A grant proposed with wider scope than voted** | The signature covers the payload hash of the exact record. The voting CLI recomputes that hash from the terms it shows and refuses when the server's reference differs; the proposer's CLI also checks that the stored record is the one it asked for. The server re-hashes the stored record on every vote and compares it with the hash in the ledger (`team_grant_proposed`), and on every match the stored grant must hash to what the votes signed: widening `grants.json` or the proposal file leaves the grant `unsigned` (covers nothing). | edited proposal denied; edited grant unsigned; client refuses a mismatched reference and a widened proposal |

## Limits (preview)

- No notification is sent for a proposal: approvers list pending proposals with `leeway-mcp grant proposals --as <id>`.
- No Telegram buttons for grants (key-signed votes only, by design).
- The server's OS user remains the boundary (THREAT_MODEL L2, L3, L19): whoever can write the ledger and the files
  together can forge state; votes still need approver signatures, which `team log verify` checks offline.
