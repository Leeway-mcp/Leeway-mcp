# Approval channels: Slack, Discord, email, webhook and decision links

_Every channel is off until you configure it; with nothing set, Leeway behaves exactly as before._

How many requests should reach you at all: [APPROVAL_PATTERN.md](APPROVAL_PATTERN.md) (a budget session for routine hosts, a human for new recipients and anything outside).

When the policy parks an action for a human, Leeway sends the approval request to every configured channel: Telegram (buttons), Slack, Discord, email, and the signed JSON webhook. Every channel shows the same facts as the Telegram message: the agent that asked (multi-agent mode), the request, value and counterparty, assets out and in, allowances, on-chain funding, risk, policy reasons and expiry, with the same length limits.

Slack, Discord and email cannot send a button press back to a server on your machine, so they decide through **decision links**: two short-lived URLs (Approve once, Deny) that open a confirmation page on your own Leeway decision endpoint.

## Setup

All of these settings are **environment only** (the MCP client config `env`, a systemd `EnvironmentFile`, a Docker `env_file`). `config.env` cannot set or change any of them, not even a root-owned one, because they decide where approval requests and their links go, or hold secrets. `doctor` lists them as ignored if they appear there.

### 1. Decision links (needed for Slack, Discord and email to decide)

```bash
npx leeway-mcp decision-secret init        # as the OS user that runs the server: ~/.leeway-mcp/decision-link.key, mode 600
export LEEWAY_DECISION_BASE_URL=http://127.0.0.1:3334   # a browser on this machine, or https://leeway.example.com behind TLS
npx leeway-mcp decisions                   # serves /decide on 127.0.0.1:3334
```

`leeway-mcp http` serves `/decide` too, and a stdio server serves it when `LEEWAY_DECISION_PORT` is set (`LEEWAY_DECISION_HOST`, default `127.0.0.1`). To decide from your phone, put a TLS reverse proxy in front and use an `https://` base URL. Without a base URL, messages say "run `leeway-mcp approve <id>`" instead of carrying links.

### 2. Slack

Either an incoming webhook (simplest) or a bot.

**Incoming webhook (owner steps).**
1. Go to https://api.slack.com/apps, **Create New App** > **From scratch**, name it "Leeway", pick your workspace.
2. **Incoming Webhooks** > turn on **Activate Incoming Webhooks** > **Add New Webhook to Workspace** > pick a private channel only you (and co-owners) can read > **Allow**.
3. Copy the webhook URL (`https://hooks.slack.com/services/T…/B…/…`). It is a secret: anyone with it can post to the channel.
4. `export LEEWAY_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/…`

**Bot (alternative).** In the same app: **OAuth & Permissions** > Bot Token Scopes > add `chat:write` > **Install to Workspace** > copy the `xoxb-…` token; invite the bot to the channel (`/invite @Leeway`); then set `LEEWAY_SLACK_BOT_TOKEN=xoxb-…` and `LEEWAY_SLACK_CHANNEL=<channel id, C…>`. Leeway calls `chat.postMessage` on `https://slack.com/api` (`LEEWAY_SLACK_API_URL` only for a compatible gateway).

Leeway turns off link unfurling, escapes request text, and breaks any URL inside it, so the only links in the message are the decision links.

### 3. Discord

Channel settings > **Integrations** > **Webhooks** > **New Webhook** > choose a private channel > **Copy Webhook URL**, then `export LEEWAY_DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/…`. Messages are sent with mentions disabled (`allowed_mentions: {parse: []}`) and embeds suppressed; markdown in request text is escaped.

### 4. Email

```bash
export LEEWAY_SMTP_HOST=smtp.example.com LEEWAY_SMTP_PORT=587 LEEWAY_SMTP_SECURITY=starttls
export LEEWAY_SMTP_USER=leeway@example.com LEEWAY_SMTP_PASS=…        # if your server needs a login
export LEEWAY_EMAIL_FROM=leeway@example.com LEEWAY_EMAIL_TO=you@example.com
```

Built in, no dependency. `tls` (port 465), `starttls` (enforced: a server that does not offer it is refused, so a downgrade cannot strip TLS) or `none` (a relay on this machine only; a login is never sent without TLS to a remote host). Case and surrounding spaces are ignored; any other value (`ssl`, `on`, ...) stops Leeway at start and no email is sent, never a plain connection. The subject carries no request text, and CR/LF cannot add headers.

### 5. Webhook (custom integrations)

`LEEWAY_APPROVAL_WEBHOOK=https://…` receives every approval request (and spend radar alerts and digests, and team grant notices: `type: team_grant_event`, see below) as JSON. It only notifies: it carries no decision link and no secret. With `LEEWAY_APPROVAL_WEBHOOK_SECRET` (16+ random characters) each body is signed:

```
X-Leeway-Signature:     sha256=<hex HMAC-SHA256(secret, body)>      (unchanged since 0.6)
X-Leeway-Timestamp:     <unix seconds>
X-Leeway-Event-Id:      <random id, also event_id in the body>
X-Leeway-Signature-256: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
```

Receivers should check `v1`, reject a timestamp more than 5 minutes off, and drop a repeated `event_id`; `verifyWebhook()` in `server/src/notify.js` does all three.

Run `npx leeway-mcp doctor` afterwards: it shows each channel, the decision links, the secret's permissions, and every problem with a fix line. It never prints a webhook path, token, password or the secret.

## How a decision link works

1. **The link.** Each message carries an approve and a deny link: `<base>/decide?t=<token>`. The token is HMAC-SHA256, keyed by the decision-link secret, over the request id, its exact parameters hash (`paramsHash`), the agent that asked, a digest of what you are shown (summary, value, reasons, counterparty, agent, expiry), the decision, and its issue and expiry times. Tokens are derived on the fly: nothing in `approvals.json` or in any tool output mints one, and the agent is told only which channels were notified (`notified_via`), never a link.
2. **Short-lived.** A link works until the request expires or `LEEWAY_DECISION_LINK_TTL_MIN` minutes after it was sent (default 15, at most 60), whichever comes first. A config file can only lower this. After that, decide in a terminal (`leeway-mcp approve <id>` / `deny <id>`), in Telegram, or ask the agent to request again.
3. **GET never decides.** Opening the link only renders a confirmation page with the request. Slack and Discord unfurlers, mail scanners and link prefetchers that fetch it decide nothing.
4. **The confirmation POST.** The page sets an HttpOnly, SameSite=Strict cookie with a random value and puts an HMAC of it in the form (CSRF pair). The POST is refused unless the pair matches, its `Origin` is your base URL's origin, `Sec-Fetch-Site` is not cross-site, and it is a form post. To approve, you also type:
   - **without an owner key**: since 1.3.0 a link can only deny (anything that reads the decision-link secret could mint one). With the `LEEWAY_UNKEYED_OWNER=agent-can-approve` opt-out, as before: the 4-character code shown on the page, so a scanner that "clicks" every button still does not approve;
   - **with an owner key**: your owner passphrase. The server unlocks the owner key and signs the approval with it, exactly like `leeway-mcp approve <id>` in a terminal, and checks the signature again when the agent uses the approval. The passphrase is accepted only when `LEEWAY_DECISION_BASE_URL` is https, or when it is a loopback address (`http://127.0.0.1:3334`) and the page is opened on this machine. A plain-http base URL on any other host is refused even when a reverse proxy on the same machine forwards the request (it may have received the passphrase in the clear). This needs the encrypted owner key file where the decision endpoint runs: when the server only has the public key (`LEEWAY_OWNER_PUBKEY`, the recommended Docker layout), the page says so and you approve in Telegram or the owner CLI instead.
   Five wrong codes or passphrases lock that request's links; ten in an hour, across all requests, lock link approvals for 15 minutes (per server process). Every wrong one is written to the ledger (`link_auth_failed`), and spend radar alerts after five in an hour (`link_guessing`).
   Denying needs neither: it only takes permission away.
5. **Checked again before writing.** Under the approvals lock, the stored request must still have the same parameters, agent, text and expiry, still be pending, and the ledger must not already hold a decision for it. The decision is written to the hash-chained ledger first (`approval_decided`, `by: decision-link`, with the agent), so spend radar counts it and rewind detection covers it.
6. **Single use.** After a decision, both links of that request are refused, even if `approvals.json` is put back to "pending" (the ledger entry stays).
7. **Bound to the agent.** In multi-agent mode the approval can only be used by the agent that asked, once, for those exact parameters, as with every other channel.

## Outbound requests: SSRF guard

Slack, Discord, the Slack Web API and the webhook are called through `server/src/outbound.js`:

- https only; plain http only to a loopback host, and only with `LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on` (environment only; for tests and a local relay);
- no credentials in the URL;
- the host must resolve to public addresses only: loopback, RFC 1918, CGNAT, link-local (cloud metadata), unspecified, multicast, reserved and documentation ranges, IPv6 unique-local / link-local, and IPv4-mapped (`::ffff:a.b.c.d`), IPv4-translated (`::ffff:0:a.b.c.d`), NAT64 and 6to4 forms of them are refused. If any address of a name is refused, nothing is sent;
- the checked address is the one connected to (no DNS rebinding between check and connect), redirects are never followed, the response is capped at 64 KB and each request has a total deadline of 5 s (a server that sends a byte now and then cannot hold it open).

`doctor` applies the same rules to the configured URLs and marks a URL the sender would refuse as a problem. A channel whose URL is refused is not enabled: the startup log warns (`approval channel refused`), and it is not listed in the banner, by `doctor` as a radar channel, or in `notified_via`.

Text in messages. Summaries, token symbols, hosts and warnings can carry text an attacker chose, so every URL in them is broken with a zero-width space: after a scheme (`https:​//`) and before every dot that starts a label, so `www.host/path` and `host.io/x` are not linked either. The text reads the same. The only links are the decision links the server adds. The CLI (`leeway-mcp approvals`, the `approve` prompt) and the confirmation page show the same lines as the messages: assets out and in, allowances (amount or unlimited, and any deadline), risk, the reasons and the agent that asked. Control, bidi and invisible characters in that text are shown as `\uXXXX` everywhere: in each message, in the owner console (`GET /dashboard`, which also shows a value Leeway could not read as `unknown`, never `$0.00`), and in the signed webhook's `approval.summary`, `approval.counterparty`, `approval.reasons` and `approval.details.warnings`.

Email with STARTTLS: when the server sends anything after its reply to STARTTLS and before TLS starts, the session is aborted (no plaintext reply is ever read as a reply inside TLS).

## Team approvals (quorum)

**In team mode a decision link can only deny, never approve.** Team mode here means any team setting in the environment: `LEEWAY_APPROVERS`, `LEEWAY_APPROVERS_FILE` or `LEEWAY_QUORUM` (a quorum set without a registry counts too: fail closed). A link carries no approver identity and no approver signature, so approving from it would bypass the quorum. Approvals in team mode go through votes signed with an approver's own key (`leeway-mcp approve <id> --as <approver>`) or presses of an identified approver in the Telegram group ([TEAM_APPROVALS.md](TEAM_APPROVALS.md)).

- Slack, Discord and email messages carry only the **Deny** link, show the quorum line (`Quorum: 2 approver(s) · default=2 · …`) and say how approvers approve. Every channel names the agent that asked.
- The confirmation page of an approve link (one minted before team mode was turned on, or with a leaked secret) shows no approve button, its POST is refused (403), and `decide` refuses a link approval as well, whatever approver or key comes with it.
- A link deny denies the whole request, like `deny` without `--as`, and is recorded as `approval_decided` (by `decision-link`), never as an `approval_vote`. A rule flagged `via:key` therefore treats every link action as non-key: a link is never a vote at all.
- `doctor` shows `decision links … team mode: links can only deny`.
- Chat-client prompts (preview, below) are never sent in team mode.

## Team grant notifications (preview)

_New in 1.1.0 (preview). Only with `LEEWAY_TEAM_GRANTS=preview` on the team server ([TEAM.md](TEAM.md) section 7) and at least one channel configured; otherwise nothing is sent or written._

When an approver proposes a grant or budget session, when it reaches its quorum (created), is withdrawn or denied, and when one approver revokes the grant or ends the session, every configured channel gets one notice: the Telegram chat (a plain message, no buttons), Slack, Discord, email, and the webhook (`{"type": "team_grant_event", "event": "proposed" | "approved" | "withdrawn" | "denied" | "revoked", "id", "subject", "proposed_by", "actor", "terms", "quorum", "vote_command", "suppressed", "text", …}`, signed like every other body). Each notice says:

- who proposed it, and the exact terms: amount (or budget and per-payment cap), counterparty (or merchants), per-transaction cap, number of payments, agent, hours and window;
- the votes so far against the quorum (approved by, denied by, what is still needed);
- for a proposal, the command each approver runs on their own machine: `leeway-mcp grant approve <id> --as <you> --server <team server URL>` (`session approve` for a session; `deny`, `withdraw`); for a created grant, how one approver revokes it alone;
- that it only notifies: **no button or link approves a team grant**. A team grant vote is signed with the approver's own key on their own machine, so there is no one-tap approve (and no decision link) for it on any channel, Telegram included.

Text that came with the request (counterparty, merchants, agent, reasons) is cleaned and defanged like the Telegram approval cards: bidi, zero-width and control characters removed, URLs and host names broken with a zero-width space so no client links them, cut to bounded lengths, then escaped for each channel (Discord mentions disabled). The webhook's `terms` keep the exact values for machines; its `text` is the cleaned text.

Each event is sent once per grant or session. Rate limits, shared by every process on the server through `team-grant-notices.json` next to `grants.json`: "proposed" notices at most 3 an hour per proposer and 10 an hour in all; a withdrawal or a deny is announced only for a proposal whose "proposed" notice went out (one per proposal, charged to nobody: withdrawing another approver's junk never uses up your own notices); notices of created and revoked grants at most 30 an hour, counted apart so a proposal flood cannot crowd them out. A notice over a limit is dropped, not queued (approvers list proposals with `leeway-mcp grant proposals`), is not marked sent, and the next notice sent says how many were dropped (`suppressed` in the webhook body). The "only notifies" sentence comes right after the title, and every notice fits Discord's 2000 characters after Discord's escaping (a long merchant list is trimmed to "+N more"). A failed or slow channel never changes a proposal, a vote or a revocation.

## Passkey approvals (preview)

_New in 1.3.0, preview._ Off unless `LEEWAY_PASSKEY=preview` is set in the environment; with it unset, decision links work exactly as described above. **One internal red team so far** (no P0 or P1, fixes in place); it still needs a re-check and a real-device test: do not rely on it for real funds yet. Design, threat model and limits: [design/passkey-approvals.md](design/passkey-approvals.md)._

With the preview on and a passkey enrolled, the confirmation page of an **approve** link also shows **Approve once with a passkey**. Your device asks for your PIN, fingerprint or face, signs a challenge the server derived from this request (its id, its exact parameters hash, the use-by time, the text the page shows, a 5-minute expiry and a one-time nonce), and the page posts the result. It replaces the passphrase or the typed code; the CSRF pair, the same-origin check, the attempt limits and single use stay. Denying is unchanged.

```bash
export LEEWAY_PASSKEY=preview                       # the server AND the CLI
export LEEWAY_DECISION_BASE_URL=https://leeway.example.com   # or http://localhost:3334 on this machine (not 127.0.0.1)
npx leeway-mcp decisions                            # the decision endpoint must be running
npx leeway-mcp passkey add --label phone            # in a terminal; asks for the owner passphrase if an owner key is set
#   open the printed link on the device that will hold the passkey, create it, type the code the page shows (XXXXX-XXXXX) back in
npx leeway-mcp passkey list                         # which passkeys can approve, which cannot and why
npx leeway-mcp passkey revoke <id or label>         # lost device: asks for the owner passphrase if an owner key is set (it signs the revocation); approves nothing from then on
npx leeway-mcp passkey revoke <id> --unsigned       # emergency without the passphrase: counts at once, doctor warns until you sign it
npx leeway-mcp passkey revoke --resign <id>         # signs that revocation later (owner passphrase)
```

- **Where it works.** Browsers allow passkeys only on `https://` with a domain name, or on `http://localhost`. An IP address (`http://127.0.0.1:…`) does not work; `doctor` says so. The passkey belongs to that address: change the domain and you enroll again. From a laptop you can use your phone's passkey through the browser's QR flow.
- **With an owner key** a passkey counts only if the owner key signed it at enrollment and the ledger has its `passkey_enrolled` entry. The assertion is stored as the approval's proof and checked again when the agent uses the approval, like an owner signature; revoking the passkey voids an approved request it signed that was not used yet. Since 1.5.0 that check also compares the assertion with the ledger's record of the decision (its signature counter and the challenge nonce the server issued), and a revocation is signed with the owner key: an entry with a signature that does not verify revokes nothing, and `doctor` shows it (an unsigned one, as written before 1.5.0, still revokes). The owner key file does not need to be on the server (the Docker layout with only the public key works).
- **Without an owner key** passkeys cannot approve and `passkey add` is refused (since 1.3.0): an unsigned enrollment proves nothing. Run `leeway-mcp owner-key init` first.
- **Team mode**: unchanged. A link only denies, so there is no passkey button.
- **Synced passkeys** (iCloud Keychain, Google Password Manager, most password managers) are copied to every device of that account: whoever controls the account can approve. A security key or a device-bound passkey is stronger. `passkey list` shows which is which.
- `passkey revoke` records the revocation in the ledger first; that entry is what counts. If `passkeys.json` cannot be updated right then (another process holds its lock), it prints `revoked (ledger)` with a note that the `passkeys.json` copy will be added on the next write, and exits 0.
- A refused assertion counts as a wrong attempt (`link_auth_failed`, `by: passkey`). The ledger records which passkey approved (a hash of its credential id, never the id) and its signature counter.
## Approvals opened from the chat client (preview)

_New in 1.3.0, preview, off by default. One internal red team so far (AI: no approval bypass; its residual risks are in the design note). A chat-client link never offers or takes a passkey: it approves only with the owner passphrase._ Only with `LEEWAY_ELICIT=preview` in the environment of a stdio server. Design and threat model: [design/elicitation-approvals.md](design/elicitation-approvals.md)._

When a spend parks, Leeway asks your MCP client to open your own decision page for that request, through an MCP URL-mode elicitation (MCP 2025-11-25). Your client shows its own "open this link?" prompt with the full URL; you open it in your browser, check the request and approve there **with your owner passphrase**. Nothing in the chat, the model or the client approves anything.

```bash
npx leeway-mcp owner-key init                                  # required: the page approves with your passphrase
npx leeway-mcp decision-secret init
export LEEWAY_DECISION_BASE_URL=http://127.0.0.1:3334          # https, or a loopback address on this machine
export LEEWAY_DECISION_PORT=3334                               # or run `leeway-mcp decisions`
export LEEWAY_ELICIT=preview                                   # in the MCP client config env
```

- **Which clients.** Only a client that declares `elicitation.url` gets a prompt: today Claude Code 2.1.287 or later (for servers in your own MCP config) and VS Code 1.107 or later. Claude.ai and Claude Desktop connectors declare no elicitation; Cursor documents none. Every other client, and HTTP mode, gets nothing, and every configured channel (Telegram, Slack, Discord, email, the CLI) is notified exactly as before.
- **What "accept" means.** Only that you agreed to open the URL. Declining, dismissing or ignoring the prompt changes nothing; the request stays pending until you decide on a decision surface or it expires. The agent gets the same parked result as without the preview.
- **What is sent.** One prompt per request (at most 5 per 10 minutes) with fixed text (the request id and your decision host) and a URL to `<base>/decide?t=…`. No passphrase, code, deny link, secret or token goes to the client.
- **The link is not a credential.** It is an approve-only decision link marked as a chat-client link: its page always asks for the owner passphrase, never the 4-character code; it has no deny twin; and wrong passphrases through it are counted apart from your Slack, Discord and email links (5 per request, 10 an hour, then 15 minutes locked), so an agent that sees the URL cannot lock you out of the other links. Every other rule of decision links applies: GET never decides, CSRF pair and same origin, binding to the exact request and agent, re-checked under the lock, single use, short lifetime.
- **When nothing is sent.** No owner key (or its encrypted file is not on this server), decision links off, a plain-http base URL on another host, team mode (links can only deny there), HTTP mode. The stdio start-up log says which.
- **Check the address.** The prompt names your decision host and the page names your base URL. Leeway never asks for a passphrase, code or key inside a chat.
- **Look-alike recipients.** The agent can open the URL too, so the page shows no more than the agent already reads: for a look-alike recipient, a shortened comparison only, never the full address you know or where it came from. Compare the full addresses in Telegram, the Slack, Discord or email message, or `leeway-mcp approvals`, before you approve.
- **Budgets are per process.** Guess limits and the lock reset when the process serving `/decide` restarts: run `leeway-mcp decisions` as its own process (ideally another OS user, [ISOLATION.md](ISOLATION.md)) rather than inside a stdio server the agent's client starts.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `LEEWAY_SLACK_WEBHOOK_URL` | (unset) | Slack incoming webhook |
| `LEEWAY_SLACK_BOT_TOKEN` + `LEEWAY_SLACK_CHANNEL` | (unset) | Slack bot (`chat:write`), instead of a webhook |
| `LEEWAY_SLACK_API_URL` | `https://slack.com/api` | Slack Web API base (a compatible gateway only) |
| `LEEWAY_DISCORD_WEBHOOK_URL` | (unset) | Discord channel webhook |
| `LEEWAY_SMTP_HOST` / `_PORT` / `_SECURITY` / `_USER` / `_PASS` | (unset) / 587 (465 for `tls`) / `starttls` | SMTP for approval emails |
| `LEEWAY_EMAIL_FROM` / `LEEWAY_EMAIL_TO` | (unset) | Sender and recipients (comma list) |
| `LEEWAY_APPROVAL_WEBHOOK` / `LEEWAY_APPROVAL_WEBHOOK_SECRET` | (unset) | JSON webhook and its signing secret |
| `LEEWAY_DECISION_BASE_URL` | (unset) | Where decision links point |
| `LEEWAY_DECISION_SECRET_FILE` | `~/.leeway-mcp/decision-link.key` | Secret that signs links (`decision-secret init`) |
| `LEEWAY_DECISION_PORT` / `LEEWAY_DECISION_HOST` | (unset) / `127.0.0.1` | Serve `/decide` from a stdio server |
| `LEEWAY_DECISION_LINK_TTL_MIN` | 15 (max 60) | Link lifetime; a config file can only lower it |
| `LEEWAY_WEBHOOK_ALLOW_LOOPBACK` | off | Allow loopback webhook hosts (and plain http to them) |
| `LEEWAY_PASSKEY` | (unset) | `preview` turns on passkey approvals on decision links (preview) |
| `LEEWAY_PASSKEYS` | `~/.leeway-mcp/passkeys.json` | The enrolled passkeys (public keys only) |
| `LEEWAY_ELICIT` | (unset, off) | `preview`: ask the MCP client to open the decision page of a parked spend (stdio only, owner key required; one internal red team) |

All except `LEEWAY_DECISION_LINK_TTL_MIN` are environment only.

## Limits

- **Without an owner key, links can only deny since 1.3.0.** With the `LEEWAY_UNKEYED_OWNER` opt-out, **a decision link is a bearer credential for one decision**, and the decision-link secret can mint links. Anyone who can read the Slack channel, Discord channel or mailbox, and type the code from the page, can approve that request until its link expires. Configure an owner key (links then need your passphrase to approve), keep the secret readable only by the server's OS user (threat model L2, docs/ISOLATION.md), and use https for the decision endpoint.
- A leaked Slack, Discord or SMTP credential lets someone read requests or post misleading messages, not decide.
- The confirmation page shows your configured base URL: check it before typing your passphrase.
