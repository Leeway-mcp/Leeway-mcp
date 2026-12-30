# Team deployment: one Leeway, several agents, several owners

_Roadmap 1.0, "Team version, self-hosted first". One policy for several agents and several owners, on a server the team
runs itself. This guide puts together pieces documented on their own: [ISOLATION.md](ISOLATION.md) (Docker, HTTP),
[MULTI_AGENT.md](MULTI_AGENT.md) (agents and budgets), [POLICY.md](POLICY.md) (the shared policy file) and
[TEAM_APPROVALS.md](TEAM_APPROVALS.md) (the roster, quorum rules, votes, the team log)._

## The shape

```
  agent "research"  ─┐   HTTP + its own token      ┌───────────────────────────────┐
  agent "buyer"     ─┼────────────────────────────►│ leeway-mcp http  (one server)  │  one wallet / signer
  agent "trader"    ─┘                              │  agents.json   per-agent budgets│  one ledger
                                                    │  leeway.policy.json  one policy │
  alice's laptop  ── approve <id> --as alice ──────►│  approvers.json  the roster     │
  bob's laptop    ── approve <id> --as bob   ──────►│  /team API: signed votes only   │
  carol's phone   ── Telegram group button  ───────►│                                 │
                                                    └───────────────────────────────┘
```

- **One server**, isolated from the agents (Docker or a separate OS user, [ISOLATION.md](ISOLATION.md)), serving MCP
  over HTTP. Every agent authenticates with its own token and gets its own tools and budget inside the shared treasury
  limits ([MULTI_AGENT.md](MULTI_AGENT.md)).
- **One policy**: the environment limits in `leeway.env` and one `leeway.policy.json` the team reviews like code
  ([POLICY.md](POLICY.md)). Both hold for every agent; the policy file can only restrict.
- **Several owners**: the roster of approvers, with M-of-N quorum rules. Each approver holds their own Ed25519 key on
  their own machine and signs their votes there; the signed vote travels to the server over HTTPS, the key never does.
  Changing the roster (who may approve, how many are needed) is itself a decision the current roster takes.

## 1. The server

Follow [ISOLATION.md, section 1a](ISOLATION.md#1a-http-the-agent-connects-over-the-network-recommended) for the Docker
HTTP setup (`deploy/docker/docker-compose.yml`), or section 2 for systemd. Then, in `leeway.env` (environment only,
never `config.env`):

```bash
# agents (MULTI_AGENT.md): one token per agent, no shared LEEWAY_HTTP_TOKEN
LEEWAY_AGENTS_FILE=/data/.leeway-mcp/agents.json
# the shared policy (POLICY.md), reviewed like code
LEEWAY_POLICY_FILE=/data/.leeway-mcp/leeway.policy.json
# the team roster (TEAM_APPROVALS.md): written by `team init`, changed only by the team's quorum
LEEWAY_APPROVERS_FILE=/data/.leeway-mcp/approvers.json
# optional: rules added on top of the roster's quorum (they can only raise it)
LEEWAY_QUORUM="authority=2 via:key"
# optional: the team's Telegram group for button votes
LEEWAY_TELEGRAM_BOT_TOKEN=... LEEWAY_TELEGRAM_CHAT_ID=-100...
# approvers reach the /team API through your TLS proxy
LEEWAY_HTTP_HOST=0.0.0.0   # inside the container; publish 127.0.0.1:3333 and put TLS in front (see below)
```

Register the agents as in [MULTI_AGENT.md](MULTI_AGENT.md) (`docker compose --profile owner run --rm owner agents add
research --profile readonly`, and so on), each with its own token and budget.

**TLS.** Approvers vote over the `/team` routes of the HTTP server. Put a TLS reverse proxy (Caddy, nginx) in front of
`127.0.0.1:3333` and give the approvers its `https://` address. The CLI refuses to vote over plain http except to a
loopback address literal (`http://127.0.0.1:3333` or `http://[::1]:3333`, never a name such as `localhost`, which goes
through the resolver). The routes carry no bearer token: each request is authenticated by the approver's own signature, so
exposing them adds no shared secret; still, expose `/team` and `/decide` only, keep `/mcp` on the agents' network and
`/dashboard` and `/approvals` (admin token) on the host.

**Signatures.** Each request carries a version 2 approver signature (`Authorization: Leeway-Approver-2`: method, path, the
host the approver connects to, the SHA-256 of the body, a one-time nonce and the time). Since 1.14.0 a version 1 signature
(method, path and time only, sent by CLIs before 1.0.2) is refused on every route; the server logs the approver id such a
request names (not verified), once an hour per id and at most 20 lines an hour in all: past that, one line says the rest
are not logged, and the next hour starts with how many were left out. Every approver needs leeway-mcp 1.0.2 or later. Set `LEEWAY_TEAM_HOST` on the team server to the host
approvers use.

**Probes.** Every `/team` route, `GET /team/roster` included, answers `401` to an unsigned request by design. Point liveness
checks and reverse-proxy health probes at `/health`, never at a team route.

## 2. Each owner joins, on their own machine

```bash
npx leeway-mcp team join alice --server https://leeway.example.com
```

This creates alice's approver key (`~/.leeway-mcp/approver-keys/alice.json`, encrypted with a passphrase typed on her
terminal), prints her **public key** and fingerprint, and remembers the team server in `~/.leeway-mcp/team.json`, so
that `leeway-mcp approve <id> --as alice` on her machine votes there. Nothing but the public key leaves the machine.
Every owner does the same with their own id. They send their public keys to whoever sets up the server (and compare
fingerprints out of band, like SSH keys).

## 3. The first roster (once, on the server)

```bash
docker compose --profile owner run --rm owner team init \
  --quorum "default=1;over:500=2;authority=2;agent:trader=2" \
  --approver alice=<alice's public key> --approver bob=<bob's public key> --approver carol=<carol's public key>
```

`team init` writes roster v1 (`approvers.json`: version, quorum, hash, approvers), signs it with the owner key when one
is configured (owner passphrase on the terminal) and records it in the hash-chained ledger (`roster_changed`). A 0.9
registry already in the file (`approvers add` entries) is adopted. From here on the owner key signs nothing: the roster
decides. The one exception is `team sign`, the owner's way back when the server finds that the roster chain does not
verify (see [TEAM_APPROVALS.md](TEAM_APPROVALS.md#the-roster)). Since 1.3.0, without an owner key `team init` is refused and no approver counts, anchored roster or not, unless
the server runs with `LEEWAY_UNKEYED_OWNER=agent-can-approve` (threat model S47).

Names, Telegram ids and roles can be set later (or now) with `--approver` repeated; `team add` below takes `--name`,
`--telegram` and `--roles`.

Restart the server (or `docker compose up -d`) so it reads `LEEWAY_APPROVERS_FILE`. `doctor` shows the roster line:
`roster v1 … anchored in the ledger`.

## 4. Deciding

An agent's request that needs a human is sent to every configured channel with the quorum line. Each approver:

- on their machine: `leeway-mcp approvals --as alice` lists the pending requests of every agent;
  `leeway-mcp approve 3F2A9C41D07B6E58 --as alice` shows the request, asks for alice's passphrase, signs the vote with
  her key and posts the signature to the server (`--server <url>` or the saved one; `--local` forces the local store
  when the CLI runs on the server itself);
- in the team's Telegram group: their own Approve or Deny button (a press counts only for the registered approver
  whose Telegram user id pressed it);
- Slack, Discord and email links can only deny ([APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)).

The request is approved, and usable once by the agent that asked, when every matching rule has its N distinct approvers.
One deny from any approver denies it (default). Grants, budget sessions and intent mandates need their quorum too
(`kind:grant`, `kind:session`, `kind:mandate` rules); `intent approve <id> --as alice --server …` votes on a mandate from
alice's machine.

## 5. Changing the roster

Every change is a request of kind `roster` that the current roster approves, with key-signed votes only, against every
rule in force and at least two approvers when the team has two or more. No single owner or approver can add an approver,
remove one or lower the quorum.

```bash
# from any approver's machine (or on the server with --local)
leeway-mcp team add dave --public-key <dave's public key> --name "Dave" --roles treasurer --as alice --server https://leeway.example.com
#   -> "Roster change 9C41D07B6E583F2A proposed … pending: 1/2 approved. Other approvers vote with leeway-mcp approve 9C41… --as <approver>"
leeway-mcp approve 9C41D07B6E583F2A --as bob          # on bob's machine: applied -> roster v2, recorded in the ledger
leeway-mcp team remove carol --as alice                # same flow
leeway-mcp team quorum "default=2;over:500=3;kind:roster=3" --as alice
leeway-mcp team show                                   # version, hash, quorum, approvers, anchored or not
```

A roster change waits for the team: it expires after 24 hours by default (`--ttl <minutes>`, at most 7 days). When its
quorum is met it is applied under the approvals lock: the new roster goes to the ledger first (version, hash, every
approver's public key, the quorum, who voted), then to the file. A change proposed against a roster that moved on in the
meantime is denied when its quorum is met: propose it again. Removing an approver the current rules still need is
refused. The server reads the new roster at once: a removed approver's votes stop counting, a new approver's count.

## 6. Audit: who voted on what

```bash
leeway-mcp team log                      # on the server: every roster, request, vote, decision and refused vote
leeway-mcp team log verify ledger.jsonl  # anywhere, no configuration: an exported ledger, checked offline
```

Key-signed votes are written to the ledger with their Ed25519 signature and the hash and use-by time they cover; the
roster entries carry the approvers' public keys. So anyone with a copy of `ledger.jsonl` can check, without the server
and without any Leeway configuration: the hash chain, that every key vote verifies against the roster in force when it
was cast, that every roster change was approved by the roster before it (with the number of votes it needed), and the
owner signature on the first roster (`--owner-key <public key>`). Telegram votes are the server's attestations (keyed by
the bot token) and are listed as such; they cannot be checked offline.

**Pin the owner key.** A self-consistent ledger can be fabricated with any keys: its own roster, its own votes, all
verifying against each other. The only thing that binds a ledger to *your* team is the owner signature on the first
roster. So `team log verify` without `--owner-key` proves internal consistency only, says so (`UNVERIFIED GENESIS`) and
exits 2; with the wrong key it fails (exit 1); with your owner's public key (`leeway-mcp owner-key show`, compared out of
band) it reports OK (exit 0). `team log` on the server always checks against the server's own owner key. A roster started
without an owner key has no such anchor, and the log says so.

## 7. Grants and sessions for a distributed team (preview, off by default)

_Preview since 1.0.2, off by default; notifications and receipts for proposals, votes and withdrawals since 1.1.0.
Design and threat model: [design/team-grants.md](design/team-grants.md)._ Without it, a team grant
or budget session is created on one machine with every approver's key present (`grant … --as alice,bob`). With
`LEEWAY_TEAM_GRANTS=preview` in the team server's environment (environment only: a config file cannot turn it on;
approvers need no flag on their own machines for the subcommands they run against the team server), the approvers vote
on it from their own machines, like on an approval:

```bash
# alice proposes (on her machine; her key signs her approval there)
leeway-mcp grant propose 0xabc… 40 4 --agent ops --as alice --server https://leeway.example.com
leeway-mcp session propose --budget 5 --per-payment 0.5 --merchant api.example.com --hours 4 --agent ops --as alice
#   -> "G3F2A9C41D07B6E58 pending: grant: up to $40 to 0xabc… for agent ops, from … to … UTC · quorum 1/2 approved (alice)"
#      "G3F2A9C41D07B6E58: proposal recorded (receipt verified: ledger entry #808)"
#      "G3F2A9C41D07B6E58: vote recorded (receipt verified: ledger entry #809)"
#   the team's channels get "Leeway · team grant proposed" with the terms and the command to vote (below)
leeway-mcp grant proposals --as bob                       # pending proposals on the saved server
leeway-mcp grant approve G3F2A9C41D07B6E58 --as bob       # shows the terms, signs, posts: created when the quorum is met
#   -> "G3F2A9C41D07B6E58: vote recorded (receipt verified: ledger entry #810); grant_created ledger entry #811"
leeway-mcp grant withdraw G3F2A9C41D07B6E58 --as carol    # any ONE approver withdraws a pending proposal
leeway-mcp grant revoke G3F2A9C41D07B6E58 --as carol      # any ONE approver revokes a grant or ends a session
#   -> "G3F2A9C41D07B6E58 revoked: $0 of $40 was used (receipt verified: ledger entry #812, team key 3A:9C:…)"
```

- **What is fixed and signed.** The proposal fixes the whole record at once (id, start, expiry, amount, counterparty or
  merchants, caps, agent), checked like `grant` / `session start`. Each vote is the team-approvals vote over the grant's
  payload hash and expiry: exactly the vote `grant --as` casts. The voting CLI recomputes that hash from the terms it
  shows and refuses to sign a different one, or a window that does not fit its own clock. The grant's time starts at
  the proposal: voting time comes out of it.
- **Quorum.** `kind:grant` / `kind:session`, `over:` (the amount) and `agent:` rules, recorded in the ledger when the
  proposal is made (`team_grant_proposed`) and raised, never lowered, by later rules. Key-signed votes only; one deny
  ends the proposal (deny veto). A proposal expires after 24 hours (`--ttl <minutes>`) and never outlives its window.
  A roster change before the quorum is met makes it stale (denied): votes never carry over to another roster.
- **Creation and revocation in the ledger.** Every vote (`approval_vote`) before `grant_created` / `session_started`;
  a revocation is a signed deny with its own time, then `grant_revoked` or `session_ended`, so restoring `grants.json`
  does not bring a revoked grant back. Refused votes are logged (`vote_refused`) and `team log verify` checks every
  grant vote and revocation offline.
- **The same grant as any other.** It never overrides a deny, never covers tokenized-stock buys or token allowances,
  never waives a velocity limit or unknown reputation; spends under it use the signing tools' idempotency keys as
  before. No MCP tool proposes, votes or revokes: the tool list is unchanged with the preview on or off.
- **Every answer is confirmed by the server's team key.** `team join <id> --server <url>` pins the server's team key
  (it prints the fingerprint: compare it with `leeway-mcp team show` on the server, or give `--server-key <key>` to any
  of the subcommands). The server answers a proposal, a vote, a withdrawal and a revocation with a receipt signed by
  that key: the ledger entries it wrote (`team_grant_proposed` bound to the payload hash of the terms you checked; your
  `approval_vote`, bound to the hash you signed, plus `grant_created` / `session_started` when your vote met the quorum;
  `grant_revoked` / `session_ended`), your signature's hash or the hash of the body you sent, your request's nonce and
  the status. A revocation prints "revoked" and the others print "<what> recorded (receipt verified: ledger entry #N)"
  only when the receipt verifies and the answer names the receipt's id and shows terms that hash to it (the CLI prints
  that id, never one from the unsigned part of the answer); otherwise the CLI prints `WARNING: … UNCONFIRMED` with why, and exits **2**: do not
  count on the vote, proposal, withdrawal or revocation (treat a grant as still active) until the server confirms it
  (`grant proposals`, `team log` on the server). A team server running 1.0.2 signs revocations only: against it the
  other subcommands work but exit 2. A saved team server that is plain http (loopback included) is refused: give
  `--server` on the command line for one. **Limit:** a program running as your OS user can rewrite
  `~/.leeway-mcp/team.json` (server and pinned key) or a leeway-mcp install it can write to. If an agent runs as your user, install and run the approver
  CLI as a separate OS user ([ISOLATION.md](ISOLATION.md)).
- **Routes** (each request signed with the version 2 header: method, path, host, body hash, one-time nonce, time):
  `GET /team/grants`, `GET /team/grants/<id>`, `POST /team/grants`, `POST /team/grants/<id>/vote`,
  `POST /team/grants/<id>/withdraw`, `POST /team/grants/<id>/revoke`, and `GET /team/server-key` (unsigned: the
  public team key). With the preview off on the server they answer 404 like any unknown team route
  (`GET /team/server-key` too, and no team key is created).
- **Where the flag is needed.** The subcommands (`grant|session propose|approve|deny|withdraw|revoke|proposals`) that
  go to a team server (`--server <url>`, `LEEWAY_TEAM_SERVER` or the server saved by `team join`) run without the flag
  on the approver's machine: the server enforces it, and with the preview off there the CLI prints "distributed-team
  grants are off on that server" and exits 1. Without a team server they act on this machine's own store and need
  `LEEWAY_TEAM_GRANTS=preview` here: otherwise they refuse with "distributed-team grants are off on this machine
  (LEEWAY_TEAM_GRANTS=preview)" and write nothing. `leeway-mcp --help` and `grant --help` list them only with the flag
  set. A reverse proxy in front of the server must pass the `Host` header through (the signature covers it). Set `LEEWAY_TEAM_HOST` in the server's environment to the host (or `host:port`) approvers use, the one in their `team join --server` (since 1.9.1): the server then also refuses a request signed for any other host, and `doctor` shows a `! team host` row while it is unset on a listener that is not this machine.
- **Notifications.** With a channel configured on the server ([APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md):
  Telegram chat, Slack, Discord, email, webhook), the team hears when a grant or session is proposed, created (quorum
  met), withdrawn, denied, and revoked or ended, once per event: who proposed, the exact terms (amount, counterparty or
  merchants, caps, hours, agent), the votes so far against the quorum, and the command each approver runs on their own
  machine (`leeway-mcp grant approve <id> --as <you> --server <team server URL>`). A notice is never a vote: no
  Telegram button, no link, and the message says that each vote is signed with the approver's own key on their own
  machine. Text that came with the request is cleaned and defanged like the Telegram cards. A proposal flood cannot
  spam the channels: "proposed" notices at most 3 an hour per proposer and 10 an hour in all; a withdrawal or a deny
  is announced only for an announced proposal (charged to nobody); notices of created and revoked grants at most 30 an
  hour, counted apart; a dropped notice is not marked sent and is counted in the next one sent. The "only notifies"
  sentence comes right after the title, and every notice fits Discord's 2000 characters after escaping. Nothing is sent or written without the preview, or without a channel. Example (Telegram):

  ```
  Leeway · team grant proposed  G3F2A9C41D07B6E58
  This message only notifies: no button or link approves a team grant. Each vote is signed with the approver's own key on their own machine.
  Proposed by alice (roster v3)
  Grant: up to $40.00 to 0xabc… · agent ops · 4h, 2026-12-07 10:00 to 2026-12-07 14:00 UTC
  Votes so far: 0 of 2 needed · approved by none · denied by none · still needed: 2 for default
  Proposal expires: 2026-12-08 10:00 UTC
  To vote, each approver runs on their own machine: leeway-mcp grant approve G3F2A9C41D07B6E58 --as <you> --server <team server URL> (or grant deny; any one approver may grant withdraw it). Omit --server if you saved it with team join.
  ```
- **Preview limits.** No Telegram button (key-signed votes only, by design); at most 5 proposals an hour and 3
  pending per approver, 10 pending in all.

## What this does not cover

- **Grants and budget sessions for a distributed team, outside the preview.** Without `LEEWAY_TEAM_GRANTS=preview`
  they are created from the CLI with every approver's key present (`grant … --as alice,bob`), with no Telegram button in
  team mode. Create them where the approvers can sign together, use intent mandates (which collect votes like
  approvals, remotely too), or turn on the preview (section 7).
- **Per-approver links.** Slack, Discord and email links can only deny in team mode: a link carries no approver key, and
  an approver's key is on the approver's machine, not on the decision server. Approve from the CLI or Telegram.
- **The usual boundaries.** The server's OS user is the security boundary (THREAT_MODEL L2): whoever can write the
  server's files can replace the ledger and the roster together (L3). Keep the server isolated, back the ledger up, and
  compare `team log` output across copies. A Telegram vote is as strong as the bot token and the approver's Telegram
  account (L19): mark the rules that matter `via:key`.
