# Approvals opened from the chat client (MCP URL elicitation, preview)

Status: preview in 1.3.0 (merged into `next/1.3.0`, npm publish pending), off by default, `LEEWAY_ELICIT=preview` (environment only). One internal red team (AI, fixed; residual risks below). With passkey approvals also on, a chat-client link never offers or takes a passkey. Research date: 2026-12-08.

**It ships as a preview only after an internal red team (AI).** The rule this design is held to is the same one as the MCP Apps card: **nothing the model or the MCP client can do approves a spend, and approving stays bound to the owner (owner key) or the team quorum.**

## 1. The idea in one paragraph

When a tool parks a spend for the owner, Leeway asks the MCP client, through a URL-mode elicitation, to open Leeway's own decision page for that one request. The owner sees the client's "open this link?" prompt, opens the page in a browser, checks the request, and approves there with the owner passphrase. The decision happens on Leeway's page, never in the model's context. The client's answer to the prompt ("accept", "decline", "cancel") is never read as a decision. The page is the existing decision-link page, with every protection it already has.

## 2. What the spec says (findings)

### 2.1 Which revision adds URL mode

- URL-mode elicitation was introduced in MCP **2025-11-25** (SEP-1036). The spec marks it as a new feature whose "design and implementation may change in future protocol revisions".
- The current stable revision is **2026-07-28**. It keeps URL mode but changes how every server-to-client request travels (section 2.4).

### 2.2 2025-11-25 shapes (what the official TypeScript SDK 1.32.2 implements)

Client capability, declared at `initialize`:

```json
{ "capabilities": { "elicitation": { "form": {}, "url": {} } } }
```

"An empty capabilities object is equivalent to declaring support for `form` mode only", and "Servers MUST NOT send elicitation requests with modes that are not supported by the client."

Request (server to client):

```json
{ "jsonrpc": "2.0", "id": 3, "method": "elicitation/create",
  "params": { "mode": "url", "elicitationId": "550e8400-e29b-41d4-a716-446655440000",
              "url": "https://mcp.example.com/ui/set_api_key", "message": "Please provide your API key to continue." } }
```

Response: `{ "action": "accept" }` (no `content` in URL mode), or `"decline"`, or `"cancel"`. The spec: "The response with `action: "accept"` indicates that the user has consented to the interaction. It does not mean that the interaction is complete."

Optional pieces: a `notifications/elicitation/complete` notification (`{ elicitationId }`, sent only to the client that started it), and a `URLElicitationRequiredError` (code `-32042`, `data.elicitations[]`) that a server may return instead of a result. A client that receives a mode it did not declare answers `-32602`.

### 2.3 Security guidance in the spec (2025-11-25 and 2026-07-28, same text)

Servers:
- "Servers MUST bind elicitation requests to the client and user identity."
- "MUST NOT include sensitive information about the end-user, including credentials, personal identifiable information, etc., in the URL".
- "MUST NOT provide a URL which is pre-authenticated to access a protected resource, as the URL could be used to impersonate the user by a malicious client."
- "SHOULD use HTTPS URLs for non-development environments."
- Phishing: "The MCP Server MUST verify the identity of the user who opens the URL before accepting information", and "MUST ensure that the mechanism to determine the user's identity is resilient to attacks where an attacker can modify the elicitation URL."
- "MCP servers MUST NOT rely on URL mode elicitation to authorize users for themselves."

Clients:
- "MUST NOT automatically pre-fetch the URL or any of its metadata", "MUST NOT open the URL without explicit consent from the user", "MUST show the full URL to the user for examination before consent", "MUST open the URL ... in a secure manner that does not enable the client or LLM to inspect the content or user inputs".
- "SHOULD highlight the domain of the URL", "SHOULD have warnings for ambiguous/suspicious URIs (i.e., containing Punycode)", "SHOULD implement rate limiting" (2025-11-25 only).

Leeway does not rely on any of the client rules. They are SHOULD/MUST for clients we do not control, and section 2.5 shows at least one client can answer elicitations from a script.

### 2.4 2026-07-28: stateless, Multi Round-Trip Requests (MRTR)

- No `initialize`; every request carries `_meta["io.modelcontextprotocol/clientCapabilities"]`, so capabilities are known per request, also over stateless HTTP.
- "Servers MUST send server-to-client requests (such as ... `elicitation/create`) using the MRTR pattern. The previous pattern of server-initiated requests is no longer supported." A `tools/call` returns an `InputRequiredResult` (`resultType: "input_required"`, `inputRequests: { "<key>": { "method": "elicitation/create", "params": {...} } }`, optional opaque `requestState`), and the client retries the call with `inputResponses` and the echoed `requestState`.
- `elicitationId`, `notifications/elicitation/complete` and the `-32042` error are removed.
- `requestState` "MUST" be treated as attacker-controlled input and integrity-protected (HMAC or AEAD) when it influences business logic; servers "SHOULD" bind it to the principal, a short expiry and the originating request; single use is the server's job.

### 2.5 Client support today (what each client declares)

| Client | URL mode | Notes |
|---|---|---|
| Claude Code | **Yes**, with conditions | Declares `elicitation: {form: {}, url: {}}` on 2026-07-28 connections, and on 2025-11-25-or-older connections to the stdio, sse, http and ws servers in the user's own MCP config **from v2.1.287**. On its other connections (claude.ai connectors) it declares bare `elicitation: {}` (form only). URL mode asks "open this link in your browser?" and hands the URL to the system URL handler (length cap about 8,000 characters). An `Elicitation` **hook** receives `mode` and `url` and can answer `accept` / `decline` / `cancel` with no dialog. Earlier versions advertised `url` in 2.1.87 and narrowed to `{}` around 2.1.108 (issue reports). |
| VS Code (GitHub Copilot) | **Yes** | 1.107 (2025-12-10) "supports the latest revision of the MCP specification, `2025-11-25`", including "URL mode elicitation". |
| Claude.ai and Claude Desktop chat (connectors) | **No** | The connector client declares no `elicitation` capability at all (anthropics/claude-ai-mcp issue #153, still open on 2026-12-04, with reports from August 2026). |
| Cursor | **Unknown, treat as no** | No documentation of URL mode; forum reports say even form elicitation shows no UI (3.10.20 on Windows, 3.17.8 on macOS). |
| ChatGPT, Windsurf, Cline, Goose, Zed, Codex, Gemini CLI, others | **Unknown** | Listed as unknown by canimcp.dev's URL-mode table (last per-entry verification 2026-07-01). |

Leeway never guesses: it sends only when the client's own declared capabilities contain an object under `elicitation.url`.

### 2.6 SDK

`server/package.json` pins `@modelcontextprotocol/sdk ^1.32.2`, which is the latest 1.x on npm (checked 2026-12-08). It speaks 2025-11-25 (`LATEST_PROTOCOL_VERSION`), and `Server.elicitInput({ mode: "url", ... })` checks `clientCapabilities.elicitation.url` and throws otherwise. **No upgrade.** The 2026-07-28 entry points (`inputRequired.elicitUrl(...)`, `serveStdio`, `createMcpHandler`) exist only in the split v2 packages (`@modelcontextprotocol/server` 2.5.0), which need Node 20 or later while Leeway supports Node 18.17. Moving to v2 is its own project (section 7).

## 3. Design

### 3.1 Flow

1. A tool that can park (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) returns `status: "pending_approval"`. The result is built exactly as today.
2. On the **stdio** server only, with `LEEWAY_ELICIT=preview`, `tools.js` hands the result to `elicit.js maybeElicit` and returns the result **unchanged and without waiting** for the client's answer (the request goes out on the wire just before the tool result, `relatedRequestId` set to the tool call).
3. `maybeElicit` sends one `elicitation/create` only if every check passes:
   - the client declared `elicitation.url`;
   - a chat-client link can be minted (`decisions.js elicitationLinkProblem`): decision links on; an owner key whose **encrypted key file is on this server**; a base URL the passphrase may travel to (https, or http on a loopback address) with no user name or password and in the link pattern; no team setting;
   - the decision page is this Leeway's (`decisions.js decisionPageProblem`, the same gate as the MCP Apps card's decision page, [mcp-apps-cards.md § 4](mcp-apps-cards.md#4-design)): on a plain-http loopback base URL the listener there must answer the `/attest` challenge keyed from the decision-link secret, and nothing is sent after this process's own decision listener failed to start, on `localhost` or on a loopback base path;
   - this request has not had a prompt from this process, and fewer than 5 prompts went out in the last 10 minutes.
4. The params are `{ mode: "url", elicitationId: <random UUID>, url: <chat-client link>, message: <fixed text> }`. The message names the request id and the decision host, says that opening the page approves nothing and that Leeway never asks for a passphrase, code or key in a chat. It carries no summary, merchant, token symbol or reason, because those can be attacker-shaped.
5. The client's answer is logged to stderr (`accept` / `decline` / `cancel` / `error`, never the URL) and otherwise ignored. The SDK waits for it at most as long as the link lives (15 minutes at most).
6. The owner opens the page, which is the existing `/decide` confirmation page, and approves with the owner passphrase. The decision goes through the existing `handleDecision` → `decide()` code: CSRF pair, same origin, re-check under the approvals lock, ledger first, single use, owner signature checked again by `consume` when the agent retries.

### 3.2 The chat-client link

It is a normal decision-link token (`v: 2`, HMAC-SHA256 under the decision-link secret, bound to the request id, `paramsHash`, agent, a digest of what the owner is shown, `d: "approve"`, issue and expiry times), plus one field, `ch: "elicit"`, which is covered by the HMAC. What changes for such a token:

- **Approve only.** `mintToken` refuses `ch` on a deny token, and `checkToken` refuses a signed token that has `ch` on a deny or an unknown `ch`. No deny link ever goes to the client.
- **Passphrase only.** The page asks for the owner passphrase. It never shows the 4-character code, also if the owner key disappears after the link was minted (then the page has no submit button and the POST is refused).
- **Its own guess budget.** Wrong passphrases through chat-client links count in a separate budget (5 per request, 10 an hour across requests, then a 15-minute lock), so an agent that holds the URL and guesses cannot lock the owner out of the Slack, Discord or email links. Each wrong one is still a `link_auth_failed` ledger entry (`by: "passphrase:chat-link"`), so spend radar's `link_guessing` alert still fires.
- **Removing `ch` breaks the HMAC,** so a chat-client token cannot be turned into a code-approvable link.
- Tokens issued for Slack, Discord and email carry no `ch` and are byte for byte what they were.

### 3.3 Why the URL must point at the owner's own decision endpoint

- **The client may be the agent.** A URL handed to an MCP client is reachable by whatever drives that client: a raw SDK agent, a Claude Code `Elicitation` hook, a log. The MCP Apps design reached the same conclusion: "anything the card can reach, the agent can reach". So the URL must not be a credential. On Leeway's own page it is not: approving needs the owner passphrase, which only the owner has and which unlocks the owner key that signs the approval.
- **Identity is checked on the page, as the spec requires.** The spec asks the server to "verify the identity of the user who opens the URL", resiliently to a modified URL. Leeway's check is the owner key: the passphrase unlocks the encrypted Ed25519 key and the server signs the decision with it; `consume` verifies that signature again. A modified URL fails the HMAC; a URL forwarded to someone else is useless without the passphrase.
- **Not pre-authenticated.** A URL to a third party (an exchange, a wallet, a payment page) or a token-less "approve" endpoint would either be a credential or would make Leeway trust whatever happened elsewhere. The chat-client link is bound to one request and grants nothing by itself: it shows what the agent already knows about its own request and accepts only the owner passphrase.
- **The owner learns one address.** The page names the configured base URL, the message names the host, and the existing channels already teach "check that this page is on your own Leeway address". There is no second, new place where the owner types the passphrase.
- **No new decision code.** The decision goes through the same `handleDecision` / `decide()` path as every link, so every past red-team fix on that path applies, and nothing new can decide.

### 3.4 What is never sent

The decision-link secret or anything derived from it other than the one approve token, the deny link, the 4-character code, the owner passphrase, the agent token, the admin token, request text an attacker could shape, the owner's configuration beyond the decision host. Tested in `test/elicit.js`.

### 3.5 Fallback when the client lacks support

Nothing changes. A client without `elicitation.url` (no capability, form-only `{}` or `{form: {}}`) gets no request, and the agent gets the same parked result as with the preview off. The existing channels (Telegram buttons, Slack / Discord / email decision links, the CLI, the admin endpoint for denies) are notified exactly as before, and `notified_via` is unchanged: the prompt is an extra, never a replacement. If the client declines, cancels, errors or never answers, the request stays pending and the owner decides through those channels.

### 3.6 Stdio only

In HTTP mode the MCP client is the agent by construction (it holds the agent bearer token), and the 2025-11-25 stateless server only sees client capabilities on the first request. `createServer` adds the elicitation hook only when `index.js` starts the stdio server (`elicit: true`); HTTP mode and the Firewall never send one.

### 3.7 Interaction with the MCP Apps card

They are independent and can both be on. The card stays a read-only mirror with no link and no token; the elicitation does not go through the card or `_meta` and the card does not learn about it. A host that renders the card and supports URL elicitation shows both: the card with the request and generic ways to decide, and the client's own link prompt. The design rule of the card ("no result carries a link") still holds: the link goes in a separate server-to-client request that hosts do not put in the model's context, and even if a client did, the link is not a credential.

### 3.8 Interaction with team mode

In team mode (any of `LEEWAY_APPROVERS`, `LEEWAY_APPROVERS_FILE`, `LEEWAY_QUORUM`) nothing is sent. A decision link can only deny there, and approvals are votes signed with each approver's own key; there is no single owner whose chat client should get a prompt. The decision endpoint also refuses to approve from any link in team mode (unchanged code), so a chat-client link minted before team mode was turned on cannot approve either.

### 3.9 Multi-agent mode

The token binds the agent that asked (`a`), as every link does, and the stdio server only sees its own agent's results. The approval can only be used by that agent, once, for those parameters.

## 4. Threat model

| Threat | What happens | Mitigation |
|---|---|---|
| **The agent forges a prompt** (prints a look-alike link in the chat, or a malicious server sends its own URL elicitation) | Clients show which server asked; Leeway's prompt names only the request id and the decision host. A forged URL to a fake page could phish the passphrase. | The owner types the passphrase only on the configured base URL, which the page names; Leeway never asks for it in a chat (said in the message and on the page). Same residual risk as a phishing email for the existing links. A passkey (preview branch) would remove it (origin-bound). |
| **The agent forges a link to Leeway** | It cannot mint a token without the decision-link secret (HMAC, constant-time compare). | Existing S23. The secret stays out of the agent's reach (L2). |
| **The agent suppresses the prompt** (a raw client that never shows it, a hook that declines, a client that drops server requests) | The owner never sees the prompt. | Nothing depends on it: every existing channel is notified as before, the request stays pending and expires. |
| **The agent replays the URL** | After a decision both links of the request are refused (409), also after `approvals.json` is rolled back (ledger `approval_decided`). | Existing single use; tested. |
| **The agent uses the URL late** | The token expires at `min(request expiry, issue + LEEWAY_DECISION_LINK_TTL_MIN)` (15 min default, 60 max; at most 5 min on a plain-http loopback base URL). | Existing expiry; tested (410). |
| **A client auto-accepts** (Claude Code `Elicitation` hook, a raw SDK client, an "always allow" setting) | `accept` means only "the user agreed to open the URL". | The answer is never read as a decision; an accepted prompt leaves the request pending (tested). |
| **A model that "clicks"**: the agent fetches the URL (it has it via its own client or a hook) | GET only renders the page. | GET never decides; the POST needs the CSRF cookie pair from that page, a same-origin form post and the owner passphrase. The agent can fetch the page and the cookie, but not the passphrase. |
| **The agent guesses the passphrase through the URL** | Each request gives 5 guesses, 10 an hour across chat-client links, then a 15-minute lock; scrypt (N=2^15) slows each guess. | Separate budget: the owner's own links keep working (tested). Each guess is in the ledger and the radar alerts (`link_guessing`). Passphrase minimum 10 characters. |
| **The agent locks the owner out** | It can lock chat-client links for 15 minutes. | Only chat-client links; Slack, Discord, email links, Telegram and the CLI are unaffected. |
| **Consent fatigue / prompt flood** (park many requests until the owner accepts out of habit) | Prompts are capped: one per request, 5 per 10 minutes. | Accepting still approves nothing; the page shows the request and needs the passphrase. |
| **Without an owner key** the page approves with a 4-character code shown on the page | An agent holding the URL could read the code and approve. | **No prompt is sent without an owner key** (and without the encrypted key file on this server). A chat-client token never accepts the code, even if minted earlier. Tested. |
| **Phishing a different user** (the spec's Alice/Bob case: an attacker gets the owner to open a link for the attacker's request) | The owner sees the attacker's request on the page. | The page shows the full request (amount, counterparty, simulation lines, agent). The approval is bound to that request and agent, signed by the owner. Same as every decision link. |
| **Passphrase in clear** (plain-http base URL on a remote host) | | No prompt is sent unless the base URL is https or a loopback address; the page also refuses the passphrase off https/loopback (existing). |
| **Another process on the loopback port** (the base URL is loopback, but something other than this Leeway listens there) | | No prompt is sent unless the listener answers the `/attest` challenge (an HMAC over a fresh nonce and the address and port it arrived on, keyed from the decision-link secret), the gate the MCP Apps card uses too (`decisions.js decisionPageProblem`). Tested in `test/elicit.js`. |
| **Prompt injection through the message** | | Fixed text; only the validated request id and the configured host are inserted. |
| **Information in the URL** | The token encodes the request id, `paramsHash`, agent id, content digest and times, base64url (readable). | No credential, no personal data, nothing the agent does not already know about its own request. The URL is not a pre-authenticated credential (spec "MUST NOT"). |
| **What the page shows the agent** (red team AI-1, fixed) | The agent can GET the page of a URL it was handed. Before the fix, the page rendered the owner-facing reasons: for a look-alike recipient, the full known counterparty and where it came from, which S42 keeps from the agent (an oracle for "which address does the owner trust?"). | A chat-client page renders the agent-facing view (`agentApprovalView`: a look-alike reason names only a shortened diff, never the known address in full or its source), so it never shows more than `approval_status` already gives the agent. For a look-alike it tells the owner to compare the full addresses in Telegram, the Slack, Discord or email message, or `leeway-mcp approvals`. Links sent to the owner's own channels keep the full owner text. Tested. |
| **Configuration tampering** (an agent edits `config.env` to turn it on) | | `LEEWAY_ELICIT` is environment only (`ENV_ONLY`), and only `preview` turns it on. |
| **HTTP clients** | The HTTP client is the agent. | Never sent in HTTP mode. |

**Residual risks found by red team AI (not fixed, by design).**

- **AI-2: budgets are per process** (guess budgets fixed in 1.4, see below; the prompt rate limits are still per process). The guess budgets and lock (decision links and chat-client links alike) and the prompt rate limits live in the memory of the process that serves `/decide` or sends the prompt. When the decision endpoint runs inside the stdio server (`LEEWAY_DECISION_PORT`) and the agent controls that server's lifecycle (its MCP client starts it), restarting it resets them, so the 10-an-hour bound becomes 10 per restart. Each guess still costs an scrypt unlock (N=2^15) against a passphrase of at least 10 characters, and every wrong one stays in the ledger (`link_auth_failed`), so the radar's `link_guessing` alert still sees them across restarts. Mitigation: run the decision endpoint as its own long-lived process (`leeway-mcp decisions`), ideally as a separate OS user the agent cannot restart ([ISOLATION.md](../ISOLATION.md)). This was already true of every decision link before this preview.
- **AI-3: the agent can trip an owner-opted radar pause** (re-checked in 1.4, see "Path out of preview" item 4). If the owner set `LEEWAY_RADAR_PAUSE_ON` to include `link_guessing`, an agent that holds a chat-client URL can post 5 wrong passphrases (about 10 an hour fit in the budget) and trigger the pause, which turns every `allow` into `needs_approval` for `LEEWAY_RADAR_PAUSE_MIN` minutes. This fails closed: it only makes the agent ask more often, and it never approves anything. It is the same as an agent with any decision link today.

**What this does not cover (L2).** An agent with a shell as the server's OS user can read the decision-link secret and the encrypted owner key file. It still needs the passphrase; a keylogger or a compromised browser on the owner's machine is out of scope, as for every channel. Run the server as a separate OS user ([ISOLATION.md](../ISOLATION.md)).

## 5. Tests (`server/test/elicit.js`, 84 checks, in `npm test`)

- Preview off: no elicitation even to a URL-capable client; no `_meta`; `tools/list` identical; the whole existing suite passes unchanged.
- Env-only setting; `on` is refused (only `preview`).
- No owner key: nothing sent; a chat-client token minted anyway shows no code and approves nothing with a code.
- Unsupported clients (no capability, `elicitation: {}`, `elicitation: {form: {}}`) and HTTP mode: nothing sent; same result.
- Preview on: exactly one `elicitation/create`, URL mode, sent inside the tool call just before its result; the URL is the base URL's `/decide` with one token, an approve token bound to the request, its `paramsHash` and agent, marked `ch: "elicit"`; it passes `checkToken`; fixed message; the tool result equals the preview-off result.
- No secret: no link secret, passphrase, agent or admin token, deny token, code.
- Client answers accept, decline, cancel, an error, a malformed answer, or never: the request stays pending, the result is unchanged, the tool call is not held up, a retry with the approval id does not run and gets no second prompt.
- The page: passphrase field only, no code, the "approved nothing" note; GET decides nothing; URL alone, URL plus code, passphrase without the CSRF pair: refused; the passphrase approves with an owner signature through `decide()`.
- Replay (GET and POST after the decision, after a rollback of `approvals.json`), expiry (410), forged `ch` (on a deny, unknown value: 400; stripped: 403).
- Separate budget: 5 wrong passphrases lock the chat-client link; ledger entries marked; the owner's own link still approves.
- Red team AI-2 (1.4): after a restart of the process that serves `/decide`, the ledger's chat-client failures still lock that request and, at 10 an hour, every chat-client link; the owner's own link still approves. AR-2: a future-dated entry is not counted, one entry weighs at most the hourly cap, overflow stays on the chat-client budget.
- Red team AI-3 re-check (1.4): with `LEEWAY_RADAR_PAUSE_ON=link_guessing`, the chat-client failures alone start the pause; it only turns `allow` into `needs_approval`, the owner's own link still approves during it, it ends on time, and no MCP tool lifts it.
- Red team AI-1: a look-alike of a configured counterparty parked through a prompt: the chat-client page shows neither the full known address nor its source, shows the shortened reason and where to compare the full addresses; the owner's own Slack/email link still shows the full owner text.
- Team mode, plain-http remote base URL, decision links off: nothing sent; in team mode a chat-client link minted earlier shows no approve button and its POST is refused. Rate limit 5 per 10 minutes.
- Over real stdio (spawned `src/index.js`): one prompt for the parked request, its token valid against the shared store, the request still pending after "accept".
- Nothing logged carries the URL, the token, the secret or the passphrase.

## 6. Settings

| Setting | Default | What it does |
|---|---|---|
| `LEEWAY_ELICIT` | (unset, off) | `preview` turns the prompts on (stdio only). Environment only. Anything else but `off` refuses start-up. |

It also needs: `LEEWAY_DECISION_BASE_URL` (https, or `http://127.0.0.1:<port>`), the decision-link secret, a decision endpoint (`leeway-mcp decisions`, or `LEEWAY_DECISION_PORT` on the stdio server), and an owner key whose encrypted file is on this server. At start-up the stdio server logs why it will send nothing when one is missing.

## Path out of preview (1.4)

The preview flag stays (`LEEWAY_ELICIT=preview`). It is lifted only when every item below is closed and tested. Status on `next/1.4.0` (2026-12-12):

| # | Blocker | Status |
|---|---|---|
| 1 | **Real-client run** in Claude Code 2.1.287+ and VS Code 1.107+ (owner, on a real device): the prompt is shown, the URL opens the owner's decision page, accepting approves nothing, the passphrase approves, and the prompt survives the tool result arriving (open question 2, fire and forget). | Open. Needs the owner's run and a dated log. |
| 2 | **AI-2, guess budgets reset on restart** of the process that serves `/decide`. | Fixed: the per-request and hourly budgets and the lock count the `link_auth_failed` entries in the ledger as well as the process's memory, chat-client and owner-link budgets apart (`test/elicit.js`, "AI-2" checks: a restart after 5 wrong passphrases still locks that request; after 10 in an hour still locks every chat-client link; the owner's own link still approves). Red team AR-2: a ledger entry dated in the future is not counted, one entry weighs at most the per-hour cap, and each budget has its own cap and overflow entries naming it (`test/elicit.js`, "AR-2" checks). |
| 3 | **AI-2, prompt rate limits are per process** (1 per request, 5 per 10 minutes): restarting the stdio server allows new prompts. | Open, accepted for now: a prompt approves nothing, and the parked request is the same one; counting prompts would need a new ledger kind (open question 4). |
| 4 | **AI-3, an agent can trip an owner-opted radar pause** (`LEEWAY_RADAR_PAUSE_ON` with `link_guessing`). | Re-checked on the 1.4 code (`test/elicit.js`, "AI-3" checks): chat-client failures alone fire `link_guessing` and start the pause; the owner is told it paused; what was `allow` becomes `needs_approval`, a deny stays a deny, the parked request stays pending, the owner's own link still approves during the pause, the pause ends after `LEEWAY_RADAR_PAUSE_MIN`, and no MCP tool lifts it. It fails closed. Recommendation: keep it documented and do not count chat-client failures apart, because someone guessing the owner's passphrase is exactly what an owner who opted into this pause wants to stop on. Owner decision still open. |
| 5 | **Independent red-team re-check** of the elicitation path on the final 1.4 code, including that the client's "accept" still approves nothing. | Open (task 4.4). |
| 6 | **doctor row** for the preview (open question 8). | Fixed: `doctor` shows "chat-client approvals (preview)" with the reason when no prompt will be sent (`test/elicit.js`). |
| 7 | **Docs**: the recommended setup in Claude Code (decision endpoint as its own process, separate OS user, owner key file on the server). | Partly: the settings and the mitigation are in this page and ISOLATION.md; a short how-to is still to write once item 1 has a log. |

Until items 1, 3 (or an accepted decision), 4 (decision) and 5 are closed, the docs present chat-client approvals as a preview, and the existing channels stay the way an owner decides.

## 7. Later: the 2026-07-28 path

Under MRTR the server cannot send `elicitation/create` on its own; it returns an `InputRequiredResult` instead of the result. For Leeway that would mean the parked call answers `input_required` with a URL elicitation and an HMAC-protected `requestState` (approval id, agent, expiry, a digest of the call), and the retried call returns the parked result (or, if the owner already decided, runs as an approved retry would). That changes the tool contract (agents see `input_required` instead of `pending_approval` first), needs SDK v2 (Node 20+), and must be checked against clients that do not retry. Out of scope for this preview; the token, page and budget work unchanged.

## 8. Open questions

1. **Red team** before any release: the elicitation path, the separate budget, the page wording, and how real clients (Claude Code 2.1.287+, VS Code 1.107+) show and open the URL.
2. **Fire and forget.** The `elicitation/create` message is written just before the tool result, inside the tool call, but the result does not wait for the answer. Claude Code documents elicitation "mid-task"; whether every client keeps a prompt open once the tool result has arrived needs a live check with Claude Code and VS Code (one report says a claude.ai connector proxy dropped the stream on an `elicitation/create` before a tool result; that client declares no URL mode anyway). Alternative: await the answer, bounded, before returning.
3. **Completion notification.** `notifications/elicitation/complete` (2025-11-25, MAY) is not sent: the decision endpoint often runs in another process. When the stdio server serves `/decide` itself it could notify; worth it?
4. **Measurement.** No new ledger kind was added (to keep the hash-chained ledger and its verifiers unchanged). Counting approvals completed through a chat-client link would need one (or a field on `approval_decided`), which touches Leeway Verified attestations.
5. **Passkeys.** With passkey approvals (`feat/passkey-approvals`, preview), the page could ask for a passkey instead of the passphrase: origin-bound, so a look-alike page cannot phish it. That would fix the biggest residual risk.
6. **Rate limit numbers** (1 per request, 5 per 10 minutes) and whether a re-prompt should be possible when the owner dismissed the first one.
7. **Threat ID.** The new threat-model row is S45: `next/1.2.0` uses S43 (OpenTelemetry export) and passkey approvals S44 (renumbered when merged into `next/1.3.0`).
8. **doctor** shows the preview since 1.4 (on, or why no prompt will be sent).

## 9. Sources

- MCP 2025-11-25, Elicitation: https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation
- MCP 2026-07-28, Elicitation: https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation
- MCP 2026-07-28, Multi Round-Trip Requests: https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
- MCP 2026-07-28, Key changes: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- SEP-1036, URL mode elicitation: https://modelcontextprotocol.io/seps/1036-url-mode-elicitation-for-secure-out-of-band-intera
- TypeScript SDK v2, supporting 2026-07-28: https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28
- npm: `@modelcontextprotocol/sdk` 1.32.2 (latest 1.x), `@modelcontextprotocol/server` 2.5.0 (engines node >= 20), checked with `npm view` on 2026-12-08
- Claude Code, MCP (elicitation modes Claude Code declares): https://code.claude.com/docs/en/mcp#respond-to-mcp-elicitation-requests
- Claude Code, hooks (`Elicitation` hook input and output): https://code.claude.com/docs/en/hooks#elicitation
- VS Code 1.107 release notes: https://code.visualstudio.com/updates/v1_107
- Claude.ai connectors and elicitation, issue #153: https://github.com/anthropics/claude-ai-mcp/issues/153
- canimcp.dev, URL mode client support: https://canimcp.dev/feature/elicitation.url/
- Cursor forum, elicitation UI not shown: https://forum.cursor.com/t/mcp-elicitation-create-hangs-agent-on-windows-in-cursor-3-10-20-but-works-on-macos/165391
- Leeway: [APPROVAL_CHANNELS.md](../APPROVAL_CHANNELS.md), [mcp-apps-approval-cards.md](mcp-apps-approval-cards.md), [THREAT_MODEL.md](../THREAT_MODEL.md) S2, S23 to S25, S28, S45
