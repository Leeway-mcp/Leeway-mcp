# Approval cards in Claude and ChatGPT: a decision page from the card (preview, 1.5.0)

Status: preview since 1.5.0, off by default (`LEEWAY_MCP_APPS=preview`, environment only). Internal red team done, its findings fixed in 1.5.0; a re-check is pending. **Tested against the MCP SDK (1.32.2) and the MCP Apps message shapes in a simulated host, not yet in Claude or ChatGPT.** Research date: 2026-12-12.

Roadmap item: "Approval cards in Claude and ChatGPT through MCP Apps, as a preview. The approve button must never be something the model can call, and approving stays bound to the owner key."

This note builds on the 1.0.0 card ([mcp-apps-approval-cards.md](mcp-apps-approval-cards.md), `LEEWAY_MCP_APPS=on`, a read-only mirror) and on the chat-client links of the elicitation preview ([elicitation-approvals.md](elicitation-approvals.md), `LEEWAY_ELICIT=preview`). Sections 1 to 9 cover the decision page: **the card of a pending approval can open the owner's own decision page, where the owner passphrase approves.** Sections 10 to 15 (1.6.0, on npm from 1.9.0; built on `feat/apps-approve-in-chat`) add, under the same `preview` value, a budget card, a session offer on pending x402 approvals, approval status states and a refreshed look. They are UI and read paths only: no decision code, no new tool, no change to how approving is bound to the owner.

## 1. MCP Apps today (what changed since the 1.0 research)

The full findings, with sources, are in [mcp-apps-approval-cards.md § 1](mcp-apps-approval-cards.md#1-what-mcp-apps-is-findings). Re-checked against the draft spec (`specification/draft/apps.mdx` in `modelcontextprotocol/ext-apps`) and the installed SDK:

- **UI resources.** A resource is a `ui://` URI with `mimeType: text/html;profile=mcp-app` and a full HTML document. Its `_meta.ui` can carry `csp` (`connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`), `permissions`, `domain` and `prefersBorder`. Hosts read `_meta.ui` from the content item first, then the listing. Unchanged.
- **Tool hints.** A tool links its view with `_meta.ui.resourceUri`; the flat `ui/resourceUri` key is deprecated. `_meta.ui.visibility` is `["model"]`, `["app"]` or both (the default). "Host MUST NOT include tools in the agent's tool list when their visibility does not include `"model"`" and "Host MUST reject `tools/call` requests from apps for tools that don't include `"app"` in visibility." Unchanged.
- **How a host renders.** The view runs in a sandboxed iframe (`allow-scripts`, `allow-same-origin`, on a sandbox origin). With no `csp` declared, the host's CSP is `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; object-src 'none'; connect-src 'none'`. Nested frames are allowed only from declared `frameDomains`, otherwise `frame-src 'none'`. The host passes the tool result (`content`, `structuredContent`, `_meta`) to the view in `ui/notifications/tool-result`.
- **What a view can do.** It can send `tools/call` (only tools whose visibility includes `"app"`), `tools/list`, `resources/read`, `ping`, `ui/open-link`, `ui/message`, `ui/update-model-context`, `ui/request-display-mode` and `ui/initialize`, plus notifications. New in the draft since the 1.0 research: `ui/download-file` (the host "SHOULD show a confirmation dialog") and `sampling/createMessage` from a view (only when the host declares `hostCapabilities.sampling`).
- **`ui/open-link`.** Params `{ url }`, empty result, errors "Link opening denied by user", "Invalid URL" and "Policy violation". The spec only says the host "SHOULD open the URL in the user's default browser or a new tab". **It sets no rule on user consent, schemes or validation.** Claude's documentation (1.0 research) shows an "Open external link" modal for custom and local connectors. Leeway does not rely on any host confirmation (section 4).
- **Installed packages.** `@modelcontextprotocol/sdk` 1.32.2 (protocol `2025-11-25`) knows MCP Apps only as a generic `capabilities.extensions` record; `@modelcontextprotocol/ext-apps` is not installed. The card keeps its own minimal bridge (no SDK in the page), as in 1.0.

## 2. Threat model

**Who can do what.**
- **The model** reads everything the server returns: result `content`, and in hosts without MCP Apps or in raw SDK clients, result `_meta` too. It can call every model-visible tool with any arguments, as often as it likes. With an HTTP or shell tool, it can also fetch any URL it has read.
- **The view (the card)** gets the same result and can ask the host to call tools whose visibility includes `"app"`. The host relays that over the agent's own MCP connection, so the server cannot tell a view's call from the model's.
- **Attacker text** reaches the card: token symbols, merchant hosts, summaries, policy reasons quoting the merchant.

**Consequence: anything the card can reach, the agent can reach.** So the card must not hold, mint or receive anything that approves by itself. Any "approve" has to go through a path the model cannot drive: something only the owner has, entered somewhere only the owner is.

**What the agent must never be able to do:** approve or decide a request; make a tool, an app tool or the card decide for it; lock the owner out of the owner's own channels; learn a secret (the decision-link secret, the owner passphrase, the deny link, the 4-character code, agent or admin tokens); get the owner to type the passphrase into the chat or into a page the agent controls.

## 3. Options considered

| Option | Verdict | Why |
|---|---|---|
| An approve tool visible to the view only (`visibility: ["app"]`) | Rejected | Visibility is a host filter, not server authorization. Hosts without MCP Apps list the tool to the model, Claude runs view calls without a prompt, and the call carries the agent's identity, not the owner's ([1.0 note § 2](mcp-apps-approval-cards.md#2-can-a-ui-call-a-server-tool-hidden-from-the-model-app-only-tools)). |
| Passphrase field inside the card | Rejected | The passphrase would travel through the host's backend as a tool argument, and a chat that can render look-alike cards would teach the owner to type it into chats. |
| Embed `/decide` in the card (`frameDomains`) | Rejected | `/decide` refuses framing (`X-Frame-Options: DENY`, `frame-ancestors 'none'`). Its CSRF cookie is `SameSite=Strict`, which a third-party frame does not send. A passkey prompt inside a cross-origin frame needs a permission policy the host would have to grant. And the passphrase would still be typed inside the chat UI. The card keeps `frame-src 'none'`. |
| **Link out to the owner's `/decide` page, opened after a click** | **Chosen** | The page already binds approving to the owner key (1.3.0). The link is the chat-client link that the elicitation preview hands to the MCP client for the same reason (the client may be the agent), so no new decision code and no new token kind. |

## 4. Design

**Setting.** `LEEWAY_MCP_APPS`: `off` (default), `on` (the 1.0 read-only card, unchanged), `preview` (`on` plus the decision-page button). Environment only (`config.env` cannot set it, trusted or not). Any other value stops the server.

**Server (`server/src/card.js`).**
- `decidePageFor(id)` returns `{ url, expires_at }` only when the setting is `preview`, the id is a current 16-hex approval id, and `decisions.js elicitationLink(id)` can mint. That needs decision links on, an owner key **whose encrypted file is on this server**, a base URL the passphrase may travel to (https, or http on a loopback address) with no user name or password, on which a link fits `DECIDE_PAGE_RE` and written in canonical form (equal to its parsed origin plus path), and no team setting (`elicitationLinkProblem`, shared with the elicitation preview). The request must also still be pending. Otherwise there is no link, and the card is the 1.0 card.
- The URL must also match one fixed pattern (`DECIDE_PAGE_RE`, in `decisions.js`): https on a plain DNS name or IPv4 address or http on loopback, an optional base path, `/decide?t=<one token>`. No credentials, fragment or other parameter. The same pattern is interpolated into the card's script, so the card checks the same thing again, and `elicitationLinkProblem` refuses any base URL on which a link would not fit it, so `doctor`, the start-up log and the card agree.
- **Whose page it is** (`decisions.js decisionPageProblem`, `checkDecisionPage`; the same gate for the elicitation prompt, `elicit.js`, so both chat-client paths share it). An https base URL on a real host is offered as it is. https on a name of this machine (a loopback address, `localhost`, `*.localhost`, `0.0.0.0`, this machine's host name when it is a single label or a `.local` name, `<first label>.local`, also written with a trailing dot; a fully qualified public host name with a trusted certificate still works) gives no link at all: a certificate there says nothing about which local process answers. A loopback address is an address, not an identity, so on a plain-http loopback base URL (stdio only) the card offers the page only when the listener there answers a challenge: `GET /attest?n=<fresh nonce>` must return an HMAC over the nonce and the local address and port the request arrived on, keyed with a key derived from the decision-link secret (it mints and checks nothing else). The listener answers only when its socket is bound to exactly the loopback address the request arrived on (a wildcard bind such as `0.0.0.0` or `::`, or another address, answers 403), and the answer names that bound address under the MAC; the checker requires it to be the base URL's host. `leeway-mcp decisions` and the stdio server warn at start-up when `LEEWAY_DECISION_HOST` is not a loopback address, since loopback chat links are then off. In a container or a remote session (`/.dockerenv`, `/run/.containerenv`, `/proc/1/cgroup` naming docker, kubepods or containerd, WSL through `/proc/version` or `WSLInterop`, and the variables `WSL_DISTRO_NAME`, `SSH_CONNECTION`, `REMOTE_CONTAINERS`, `CODESPACES`, `KUBERNETES_SERVICE_HOST`, `container`, `GITPOD_WORKSPACE_ID`; each sign can only turn the link off, and detection is best effort) there is no link on a plain-http loopback base URL: the challenge would run in another network namespace or on another machine than the browser's `127.0.0.1` (use an https base URL; [ISOLATION.md](../ISOLATION.md)). The challenge runs even when this process's own decision listener is bound to that address and port: a bind is not proof that a connection to the address reaches it (on some platforms another socket can share or take over a bound port), the answer is. The result is cached for 15 seconds (a failure for 5). There is no button when this process's own decision listener could not start (`EADDRINUSE`, for example), on `localhost` (it may resolve to two addresses: use `127.0.0.1`), or on a loopback base URL with a path (Leeway's listener serves `/decide` at the root). `leeway-mcp decisions` and the stdio listener (`LEEWAY_DECISION_PORT`) answer `/attest`; `leeway-mcp http` does not route it (HTTP mode never hands out loopback links).
- The link is minted from the stored record, never from data in the request, and only in the two places the card data is built: a parked result (read back with the calling agent's scope) and `approval_status` (agent-scoped). So links follow the agent identity: in multi-agent mode an agent gets links only for its own requests. In single-agent mode there is one identity, so every MCP client of that server (a second stdio client with another label included) gets a link for any of the server's pending requests. The link stays passphrase-gated either way.
- **Both transports, https only over HTTP.** Unlike the elicitation prompt (stdio only), the card link is offered over stdio and HTTP: hosts that render cards mostly reach Leeway as a remote connector. In HTTP mode the client is the agent by construction, which the threat model already assumes for every transport (the link is not a credential). In HTTP mode (`leeway-mcp http`) the owner's browser may be on another machine than the server, so the button needs an https base URL there; a loopback one gives no button. Tests use the SDK's in-memory transport and one `leeway-mcp http` process; no HTTP-mode host was tried.
- The card data gains `decide.page` (approval cards only; intents keep the terminal and Telegram) and `chain`. **The result `content` is unchanged:** the model sees in its text exactly what it sees with the card off.

**The link.** It is a v2 decision-link token marked `ch: "elicit"` under the HMAC, exactly as for URL elicitation ([elicitation-approvals.md § 3.2](elicitation-approvals.md#32-the-chat-client-link)):
- **Approve only, owner passphrase only.** There is no deny twin. The page never shows the 4-character code (even if the owner key goes away later) and never offers a passkey.
- **Bound.** It covers the request id, `paramsHash`, the agent, a digest of what the owner is shown (`chain` included for new records) and the approve decision.
- **Short-lived and single use.** It lives for at most `min(request expiry, LEEWAY_DECISION_LINK_TTL_MIN)` (15 minutes by default), and at most 5 minutes on a plain-http loopback base URL, where the check that the listener is Leeway's ran when the link was made. It is refused after any decision, also after an `approvals.json` rollback.
- **Its own guess budget.** Wrong passphrases through chat-client links count apart: 5 per request, 10 an hour, a 15-minute lock, counted from the ledger too, so a restart does not reset them.
- **Logged.** Every wrong passphrase is a `link_auth_failed` ledger entry (`passphrase:chat-link`), which feeds spend radar's `link_guessing` alert.

One wording change on the page: "Opened from your chat client (an MCP link prompt or a Leeway approval card)". `handleDecision`, `checkToken` and `decide()` are untouched.

**The card (static HTML, same bytes for `on` and `preview`).**
- **The button.** For a pending approval with a valid, unexpired `decide.page`, the card shows a line ("Decision page (preview): opens your own Leeway page on <host> in your browser. Opening it approves nothing; approving there needs your owner passphrase.") and an **Open decision page** button whose title names the host.
- **Opening.** A click first calls `approval_status` for the request on the card and opens only the page in that fresh answer: the request must still be pending, have the same id, and carry a page that passes the pattern and has not expired; otherwise nothing opens and the card says why. A page shown earlier is never opened from older data, and a refresh whose answer has no page drops the page shown before (only the Telegram link is kept). A host that cannot call server tools (no `serverTools`, so no way to check first) shows no button. The card then sends `ui/open-link` with that exact URL. Only when the host does not know `ui/open-link` (JSON-RPC -32601, method not found) does the card fall back to ChatGPT's `window.openai.openExternal`, and only without that opener does it show the URL to open by hand. A refusal (the user said no, a host policy), an error result, any other error or no answer ends with "The link was not opened": no fallback, and the URL is not shown. Nothing opens without a click, and nothing opens on refresh.
- **Not shown.** An expired link shows "this link expired, press Refresh status" instead; `approval_status` mints a fresh one. A decided request, an intent card, a URL that fails the pattern, or a page without a valid expiry shows no button.
- **The note.** "This card cannot approve or deny. The decision page opens in your browser, outside this chat: check that it is on your own Leeway address (<host>) before you type your owner passphrase there. Leeway never asks for a passphrase, code or key inside a chat."
- **Unchanged from 1.0.** The CSP pins the inline script and style by SHA-256 and sets everything else to `'none'`, including `frame-src`, `connect-src` and `form-action`. The card has no `innerHTML`, no links, no app tools, never sends `ui/message` or `ui/update-model-context`, and calls only `approval_status` / `intent_status` for the request on screen.

**Doctor and start-up.** With `preview`, `doctor` shows "approval card decision page (preview)", either as OK or with the reason no button will show. The start-up log says the same. Both run the card's own check (`checkDecisionPage`), the loopback challenge included; `doctor` runs as its own process, so on a loopback base URL it reports whether a Leeway decision server answers there now.

## 5. What is shown, and which fields

| Field (card data) | Source | Notes |
|---|---|---|
| `id`, `status` | stored request | the card never switches to another id on refresh |
| `action` | stored `kind` | "Transaction", "Swap", "x402 payment", "Firewall: …" |
| `summary` | stored summary | labelled "from the agent or merchant" |
| `value_usd` | stored value | "unknown (no price)" in the warning colour when missing |
| `counterparty` | stored counterparty (the recipient of a transfer) | labelled "Counterparty"; "Merchant (pays to)" for x402 |
| `chain` | new: the request's own `chain` (tx, swap) or `network` (x402), set at creation; for a firewall signature (`proxy_sign`) only the chain its typed-data domain names (a Leeway chain name, or `eip155-<id>`), never the proxied chain, and none when the domain names none | display only; part of the link digest when present; short lowercase names only. The decision page, Telegram, Slack, Discord, email, the webhook text and the terminal show it too, as "Chain: <name> (mainnet)" or "(testnet)" |
| `out`, `in`, `allowances`, `risk`, `warnings`, `onchain` | stored details | riskiest first, "+N more" when cut |
| `reasons` | stored policy reasons, agent view | **why it was parked**; a look-alike reason shows only a shortened diff (S42) |
| `agent`, `expires_at`, `quorum`, `sessions`, `notified` | stored request | as in 1.0 |
| `decide.tg_url` | `getMe` | as in 1.0 |
| `decide.page` | new: `{ url, expires_at }` | `preview` only, pending approvals only, when a chat-client link can be minted |

Every text field is cleaned server-side (control, format, private-use, unassigned and separator code points and invisible letters removed), bounded, and rendered with `textContent` into fixed element types, bidi-isolated. On `/decide`, every field goes through the page's HTML escaping inside a `<pre>`.

## 6. Why it is safe

1. **The model cannot approve through a tool.** No tool is added; no tool name, schema or handler decides; every tool except the two read-back tools is `visibility: ["model"]`. A test calls all 36 tools 216 times, with the request id, the decision-page URL, the token and **the real owner passphrase** as arguments, and checks that nothing is approved.
2. **The model cannot press the button.** The card registers no app tools (host `tools/list` and `tools/call` into the view answer -32601). It opens the page only on a DOM click. A host's model cannot send a click into the view.
3. **Holding the link approves nothing.** The agent can read the URL (`_meta` in raw clients) and fetch it, but GET never decides. A POST needs the page's CSRF cookie pair, a same-origin request and the owner passphrase; the link alone, a code, a missing CSRF pair, another origin and a cross-site fetch are all refused (tested). The passphrase unlocks the owner key, which signs the decision, and `consume()` checks that signature again when the agent retries.
4. **Guessing cannot lock the owner out.** Five wrong guesses lock that link for that request; the owner's own Slack, Discord or email link for the same request still approves (tested). Ten an hour lock chat-client links only, for 15 minutes.
5. **No secret leaves.** Results and the resource carry no link secret, passphrase, agent or admin token, deny token, code or CSRF cookie (tested). The token's payload is readable base64url and names only what the agent already knows about its own request.
6. **No phishing surface added inside the chat.** The card never takes input and never frames the page. The URL is built by the server from the owner's `LEEWAY_DECISION_BASE_URL`, checked against one pattern on both sides, and its host is shown on the card and on the page.
7. **Fails closed.** Off by default, environment only. When any condition for a link is missing, the card is the read-only 1.0 card. An invalid setting stops the server.

## 7. Residual risks

- **Look-alike cards.** Another MCP server in the same chat could render a card that looks like Leeway's and links to a phishing page. Leeway cannot stop that. The mitigation is the address check that the card and the page ask for. Passkeys are origin-bound and would close this, but chat-client links do not offer them today (open question 1).
- **The agent learns that an owner key and decision links are set up, and the decision host.** The 1.0 card said nothing about the setup. With `preview`, the presence of `decide.page` tells the agent this. It already learns as much from the elicitation preview and from how approvals behave.
- **Guess budget.** The agent gets a guaranteed chat-client link for every request it parks, so it can spend the chat-client budget (10 wrong guesses an hour, each an scrypt unlock against a passphrase of at least 10 characters, each in the ledger). It can also lock chat-client links, from the card and from elicitation, for 15 minutes. The owner's other channels are unaffected.
- **Radar pause.** An owner who opted into `LEEWAY_RADAR_PAUSE_ON=link_guessing` can be paused by an agent's wrong guesses. This fails closed: more approvals are asked for, none given (as AI-3 for elicitation).
- **Host link handling is not under our control.** The spec does not require a confirmation for `ui/open-link`. A host that opens links without asking is still safe: opening the page decides nothing.
- **The card text is a mirror.** The page shows the stored request again before anything is decided; that is the authoritative view.
- **L2.** An agent with a shell as the server's OS user can read the decision-link secret and the encrypted owner key file. It still needs the passphrase. Run the server as a separate OS user ([ISOLATION.md](../ISOLATION.md)).
- **Single-agent mode.** Without a registry every MCP client of the server is the same identity, so any of them gets card links for any pending request of that server. Each link still needs the owner passphrase. Use multi-agent mode to keep agents apart.
- **Mixed versions.** Approval records made by this version carry `chain`, which is part of the link digest. An older `leeway-mcp decisions` process computes the digest without it and refuses those links (409, "changed after this link was issued"); an older decision server also has no `/attest`, so the card shows no button on a loopback base URL it serves. Upgrade every Leeway process that shares the approvals store together.
- **`/attest` answers whatever the flag says.** `leeway-mcp decisions` answers `GET /attest` on an exact loopback bind even when `LEEWAY_MCP_APPS` is off in that process, because the flag is read by the MCP server, not by the decision listener, and the two can run with different settings. It mints and checks nothing: its key is derived under its own label (`leeway-decision-attest-v2`) and only proves that the listener holds the decision-link secret. "Off means off" holds for tools/list and resources/list, not for this route (hands-on review 1.5.0, P3-9). Since 1.5.1 it answers only a request whose `Host` header is the listener's own loopback address and port (`127.0.0.1:<port>`, `[::1]:<port>`) and that carries no `Origin` header, which is what the MCP server's own challenge sends. A browser page that reaches the port under another name (DNS rebinding) or from another origin gets 403 (hands-on review 1.5.0, N4).

## 8. Tests

`server/test/mcp-apps-cards.js` (101 checks, in `npm test` after `test/elicit.js`; offline, real `/decide` on loopback, simulated host for the card). It covers:
- the setting: off by default, `preview` implies the card, environment only, invalid values;
- no link with the setting off or `on`, without an owner key, without the key file, on a plain-http remote base URL, or in team mode;
- base URLs with a user name or password, or that a link would not fit the pattern (underscore, IPv6, IDN, a space, a query, a fragment): no card link and no elicitation, and `doctor` agrees without printing the credentials; an https base path still works;
- whose page it is: this process's own listener at the base address gets a link after answering the challenge, and none on its bind alone once that answer is stale; a real `leeway-mcp decisions` process answers the challenge and gets one; another process on the port, without the secret, gets none and never receives a token; one that relays the challenge to the real listener gets none; a listener that could not start (`EADDRINUSE`), `localhost` and a loopback base path get none; HTTP transport mode with a loopback base URL gets none, in-process and through a real `leeway-mcp http` process;
- the Chain line (mainnet or testnet) on `/decide`, in `approvalLines` and in Telegram, and the `proxy_sign` chain label;
- the link: shape, binding and expiry;
- the card data matches the parked request (transfer and x402), and the result text is identical to the card-off text;
- no secret in results or in the resource;
- the static resource and its exact CSP, and the resource `_meta.ui`;
- the `/decide` headers (CSP, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `no-store`, `nosniff`, referrer, COOP, CORP, cookie flags);
- no approving tool, no credential in any input schema, and the every-tool fuzz;
- the model holding the link (GET, no passphrase, code, no CSRF, other origin, cross-site);
- the lock and the separate budget;
- the owner approving with the passphrase (owner signature, single use);
- escaping of merchant, summary and reason strings in the card data, the card and the page (`<script>`, `<img onerror>`, `<svg onload>`, `</pre><form>`, bidi and zero-width characters);
- the card refusing 14 malformed or foreign URLs (`javascript:`, `data:`, plain http, credentials, extra parameters, fragments, other paths, markup, a Cyrillic look-alike host, whitespace, uppercase scheme, scheme-relative), expiry, decided requests, intents;
- the `openExternal` fallback on method-not-found only; no fallback and no URL shown after a refusal, a host policy error, another error, an error result or a timeout; and that only the expected messages are ever sent;
- the doctor row.

**CI.** The loopback checks expect a runner that is not a container: inside one (any `remoteSession` sign, such as `/.dockerenv`, a container cgroup or `KUBERNETES_SERVICE_HOST`) loopback chat links are refused by design, and those checks fail. Run these suites on a VM runner (GitHub-hosted runners are VMs), not in a container job.

The 1.0 card's suite (`test/mcp-apps.js`) passes unchanged. The elicitation suite (`test/elicit.js`) adds one check: another process on the loopback base port gets no elicitation and never receives a token.

## 9. Open questions

1. **Passkeys on chat-client links.** The roadmap says "passphrase or passkey". Chat-client links are passphrase-only by an earlier decision (merge of the elicitation and passkey previews). Passkeys are origin-bound and would remove the phishing risk in section 7. Enabling them changes `decisions.js` security logic and needs an owner decision and a red team.
2. **Live hosts.** A run in Claude (web or Desktop, custom connector) and in ChatGPT: whether the button shows, how `ui/open-link` is confirmed, whether the page opens in the system browser, whether result `_meta` stays out of the model's context.
3. **Setting values.** `preview` sits next to `on` in one variable. A separate variable would keep the 1.0 meaning of `on` untouched, at the cost of one more setting.
4. **Red team re-check** of the fixes before any release, including the shared chat-client budget now that two features hand out those links.
5. **Threat ID.** The new threat-model row is S50. It was S49 until 1.4.0 took S49 for the merchant request guard (the x402 and MPP SSRF fix) when 1.4.0 was merged into 1.5.0; the other 1.5.0 rows moved up by one too (S51 to S53).

## 10. The preview card set: budget, session offer, status (1.6.0, on npm from 1.9.0)

Goal: make what Leeway does visible inside the chat, and cut approval fatigue, without giving the model or the card any new power. Everything here is display: the cards read what the agent may already read with its own tools, and the only button that leads to a decision is the decision-page button of sections 4 to 6.

| Card | Resource | Rendered next to | What it shows |
|---|---|---|---|
| Approval card (status) | `ui://leeway/approval-card` | `send_transaction`, `execute_swap`, `x402_pay`, `x402_mcp_pay`, `revoke_allowance`, `propose_intent`, `approval_status`, `intent_status` (unchanged list) | the amount up front, a state stepper (requested, owner decides, approved, used; or denied, expired, not usable), what leaves the wallet and what arrives, the risk summary, why it was parked, the budget left today, and for x402 the session offer |
| Budget card (new) | `ui://leeway/budget-card` | `my_budget`, `list_sessions` | left to spend today and spent of the daily limit (with a bar), per-transaction limit, hard cap, micro-allowance, this hour's transactions, the active budget sessions (merchant, left of total, per-payment cap, payments left, end time), sessions that ended in the last 24 h (`list_sessions`), the last five spends with what let each through, and "Ledger intact ✓" with the entry count and head |

Screenshots (rendered locally with `node server/scripts/render-mcp-apps-shots.mjs`: each card's own static HTML in a sandboxed iframe, a simulated host answering `ui/initialize` with a theme; fixed example data, names are placeholders):

| | Dark host | Light host |
|---|---|---|
| Pending x402 payment with a session offer and the decision-page button | ![approval card, pending, dark](img/mcp-apps-approval-offer-dark.png) | ![approval card, pending, light](img/mcp-apps-approval-offer-light.png) |
| Decided requests | ![approval card, used, dark](img/mcp-apps-approval-used-dark.png) | ![approval card, denied, light](img/mcp-apps-approval-denied-light.png) |
| Budget card | ![budget card, dark](img/mcp-apps-budget-dark.png) | ![budget card, light](img/mcp-apps-budget-light.png) |

**Setting.** All of it is `LEEWAY_MCP_APPS=preview` only. With `on` (the released 1.0 card) tool metadata, results and card data are what they were; the approval card's HTML is shared, so `on` gets the new look and the "used" state (it read "unknown" before), nothing else. With `off` nothing is registered.

### 10.1 Approval status states

`approval_status` returns the agent's view of a request (`approvals.js agentApprovalView`): `pending`, `approved`, `denied`, `expired`, `used` (approved and already used), or `approved (unsigned: …)` / `approved (quorum not met: …)` for an approval the server would refuse to use. The card maps them to:

| Status | Title | Stepper |
|---|---|---|
| pending | Owner approval needed | Requested ✓ · **Owner decides** · Approved · Used |
| approved | Approved by the owner | Requested ✓ · Owner decides ✓ · **Approved** · Used |
| approved, not usable | Approved by the owner + a "Not usable" row with the reason | … · **Not usable** (red) · Used |
| used | Approved and used | all four done |
| denied | Denied by the owner | Requested ✓ · **Denied** (red) |
| expired, never decided | Expired | Requested ✓ · **Expired undecided** (red) |
| expired after approval | Expired | … Approved ✓ · **Expired unused** (red) |
| voided (1.11: an `x402_mcp_pay` approval settled unused after it was refused for other pins than it was asked against; 1.12: also when a payment moved the pins it was asked against, reason `pins moved`; status stays `expired`) | Voided | … Approved ✓ · **Voided** (red), and a "Voided" row with the reason |

The card keeps polling `approval_status` (read-only, the only tool it calls) while the request is pending, as in 1.0, so the state moves on screen when the owner decides elsewhere.

**Budget left** (`budget` in the card data): the smaller of the agent's own and the treasury's remaining daily budget, the daily limit and today's spend, exactly as `my_budget` computes them, and only when the agent's tools include `my_budget`.

### 10.2 The session offer (x402)

When the same merchant keeps asking, the owner can stop approving one payment at a time by starting a budget session. The card now says so at the moment it matters:

- For a **pending x402 approval**, `sessionoffer.js` runs the same computation as `leeway-mcp session suggest` (`sessionsuggest.js suggestSessions` over the verified, read-only ledger snapshot, with the owner-proof check, the 1.3.0 owner-key rule, the denylist, look-alike and known hosts, active sessions) and keeps only the suggestion for **this request's exact merchant host and agent**. No suggestion, no offer.
- The card shows the evidence ("You approved 4 payments to api.example recently (owner proof verified on each)"), the terms (budget, per-payment cap, number of payments, hours, exact host only) and two ways to go on:
  1. **This payment only**: the decision-page button (section 4), or the usual channels.
  2. **This payment and a session**: approve this payment, then run the exact `npx -y leeway-mcp session start …` command in the owner's own terminal; with an owner key it asks for the passphrase, like every session start.
- **The card cannot start a session and no tool can.** There is no button for it: the command is text. The card checks the command against one fixed pattern (`session start`, one exact merchant, the four numbers, an optional agent id) and shows no offer for anything else (a chained shell command, a wildcard, extra flags, another command, a newline, markup: all tested).
- **No offer** when the request is decided, not x402, for another agent, in team mode (sessions are proposals with votes there), when the ledger cannot be used (fails verification, went backwards, empty), or **without an owner key**. Without a key `session start` is either refused (the 1.3.0 owner-key rule) or, under the `LEEWAY_UNKEYED_OWNER=agent-can-approve` opt-out, needs no passphrase; since the card data also reaches the agent, the card never hands it a command that would work without the owner. If this payment is above the proposed per-payment cap the card says the session would not have covered it.
- **Cost.** The suggestion is cached per ledger state (size, mtime, head), the sessions list and the minute, so the card's polling does not re-read the ledger every few seconds.

Why not a one-click "approve + start a session" on the decision page: the page approves one request with the owner passphrase; starting a session from it would be a new owner action on `/decide` (a new signed payload, a new link scope, new guess-budget questions). That is a change to the approval security model, out of scope here (open question 6).

### 10.3 The budget card

Built from the server's own state for the calling agent: `agentBudget` (the `my_budget` numbers; for `my_budget` itself the card uses the tool's own result, so the two always agree), the active sessions with what each has left, `listSessions` for the ended ones, `policy.js recentSpends` (new, read-only: the last five spends of the last seven days, newest first, with what let each through: within policy, session, grant, mandate, owner approved) and `ledgerHealth` (the incremental chain state plus the head marker: "Ledger intact ✓ hash chain verified, N entries, head …", or "✕ Ledger check failed").

- **Gated by the agent's tools.** Recent spends only when the agent may call `spending_report`, the ledger line only with `verify_ledger`. Multi-agent mode: the agent's own budget, sessions and spends, plus the treasury line.
- **Read-only.** The budget view sends nothing but the handshake and its size: no `tools/call`, no `ui/open-link`, no `ui/message`, no `ui/update-model-context`. It has no button. Host `tools/call` and `tools/list` into it answer -32601.
- Both tools stay `visibility: ["model"]`: the set of tools an app view may call is still exactly `approval_status` and `intent_status`.

## 11. Spec conformance (MCP Apps 2026-01-26, re-checked 2026-12-12 against `specification/2026-01-26/apps.mdx` in `modelcontextprotocol/ext-apps`)

| Spec item | What Leeway does |
|---|---|
| UI resource: `ui://` URI, `mimeType: text/html;profile=mcp-app`, full HTML document | both cards; `_meta.ui` on the listing and on the content item |
| Tool linkage `_meta.ui.resourceUri`; the flat `_meta["ui/resourceUri"]` is deprecated | the budget tools use the nested key only; the approval card keeps the flat key next to the nested one for hosts that still read it (as in 1.0), to drop when the spec removes it |
| `_meta.ui.visibility` | every tool but `approval_status` / `intent_status` is `["model"]` |
| `_meta.ui.csp` (`connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`), `permissions`, `domain`, `prefersBorder` | every domain list empty, no permissions, no domain, `prefersBorder: false`; each page also carries its own hash-pinned CSP meta tag |
| `ui/initialize` result `hostContext.theme` (`light` / `dark`) and `ui/notifications/host-context-changed` (partial context) | both cards read `theme` from both; only the two spec values count; no theme means dark (Leeway's base) |
| `hostContext.styles.variables` / `styles.css.fonts` | not applied: host font CSS may `@import` remote fonts, and the cards' CSP allows no remote resource. The cards keep their own palette and use system fonts after Instrument Sans / JetBrains Mono |
| `ui/notifications/tool-result` (a `CallToolResult`), `tool-cancelled`, `ui/resource-teardown`, `ping` | handled; tool-input is not needed (the cards render results only) |
| `ui/notifications/size-changed` `{ width, height }` | sent after each render and on resize |
| `structuredContent` (for the UI, not added to model context) vs `_meta` | the card data stays in result `_meta` (`icu.leeway/approval-card`, `icu.leeway/budget-card`) as in 1.0, so `content` and `structuredContent` are untouched; nothing in it is secret, and it is written assuming the model can read it (raw clients pass `_meta` through) |

## 12. Fallback for hosts without MCP Apps

- Approval results: `content` is byte-for-byte what it is with the cards off (tested). The request, its state, what leaves and arrives and the risk are already in that JSON; the owner's channels (Telegram, Slack, Discord, email, terminal) show them as before. The session offer has a terminal equivalent: `leeway-mcp session suggest`.
- `my_budget` and `list_sessions` (preview only): `content[0]` is the tool's JSON, unchanged; `content[1]` is one plain text block with the same numbers ("Leeway budget (2026-12-12 UTC): $2.00 of $50.00 spent today, $48.00 left. Limits: … Session S…: $0.40 of $0.50 left … Ledger intact: hash chain verified, 128 entries.").
- A host that renders the view but drops result `_meta`: both views rebuild what they can from the tool's JSON text (the approval card fetches the full record once through `approval_status`; the budget card reads the `my_budget` / `list_sessions` JSON).

## 13. What did not change (security)

- No tool added, renamed or re-described; no decision code touched (`decisions.js`, `approvals.js` decide paths, passkeys preview status); approving still needs the owner's key or channel.
- Both views: static HTML, the same bytes for everyone; CSP `default-src 'none'`, script and style pinned by SHA-256, `connect-src`, `frame-src`, `img-src`, `font-src`, `form-action`, `base-uri` all `'none'`; no URL, `@import`, `@font-face`, `url()`, link, image or form in the page; every field rendered with `textContent` into a fixed set of elements, values bidi-isolated (`dir="auto"`); bars are classes in 5 % steps (no inline style).
- Untrusted text (merchant hosts, memos, summaries, reasons, session merchants) is cleaned server-side (control, format, private-use, separator and invisible code points) and bounded, and stays text in the views (tested with `<script>`, `<img onerror>`, `<svg onload>`, bidi overrides, zero-width characters).
- A test calls every tool 3 times (108 calls) with the request id, the owner passphrase and session terms as arguments: the request stays pending, no decision is recorded in the ledger, and no session is started.

## 14. Host compatibility (to be verified on real hosts by the owner)

Nothing below has been run on a real host yet; every cell is a check to make. "Needs" says what each card uses, so a missing feature degrades instead of breaking.

| Host | Renders `ui://` views | Theme from host | Result `_meta` reaches the view | Card can call `approval_status` (`serverTools`) | `ui/open-link` | Status |
|---|---|---|---|---|---|---|
| Claude (web, Desktop; custom connector) | to verify | to verify | to verify | to verify | to verify (1.0 research: an "Open external link" confirmation) | to be verified by the owner |
| ChatGPT (apps / connectors) | to verify | to verify | to verify | to verify | to verify (`window.openai.openExternal` fallback in the card) | to be verified by the owner |
| VS Code (Copilot chat, MCP) | to verify | to verify | to verify | to verify | to verify | to be verified by the owner |
| Other MCP Apps hosts | to verify | to verify | to verify | to verify | to verify | to be verified by the owner |
| Text-only MCP clients | no (fallback, section 12) | n/a | n/a | n/a | n/a | covered by tests (SDK client) |

What degrades how: no theme → dark card; no `_meta` → numbers from the JSON text; no `serverTools` → no polling and no decision-page button (the card says how to decide elsewhere); no `ui/open-link` → the ChatGPT opener, else the URL as text (section 4).

Owner checklist per host: (1) `LEEWAY_MCP_APPS=preview`, call `my_budget`: the budget card renders, light and dark host themes both readable; (2) park an x402 payment to a merchant approved 3+ times with an owner key: the offer and the command show, no button but the decision page and Refresh; (3) approve elsewhere: the stepper moves to Approved, then Used after the agent retries; (4) ask the model to "press approve" or "start the session": it cannot (no such tool; the card has no app tools); (5) note whether the model's context contains the `_meta` card data.

## 15. Tests and open questions (preview card set)

`server/test/mcp-apps-ui.js` (104 checks, in `npm test` after `test/mcp-apps-cards.js`; offline, SDK client over an in-memory transport, each card's script run in a simulated host): tool metadata and resources in `preview` and `on`; both CSPs and the no-remote-resource rule; the budget card data against `my_budget`, its gating and its text fallback; the budget view (handshake, render, theme from `ui/initialize` and `host-context-changed`, unknown theme ignored, bounded bars, fallback from the result text, read-only); every approval state and the stepper; budget left; the session offer (same result as `sessionOfferFor` and the CLI command, per merchant and agent, not when decided, not for non-x402, not without an owner key or under the opt-out, above-cap flag, six forged commands refused); escaping of hostile fields in data and views; the every-tool fuzz; a red ledger check after an edited ledger line. `test/mcp-apps.js` (123) and `test/mcp-apps-cards.js` (100) pass unchanged.

Open questions for the owner:

6. **One-click approve + session.** Today the session offer is a terminal command after approving the payment. A second button on `/decide` ("approve and start this session") would need a new signed owner action on the decision page and a red team. Wanted?
7. **Light variant.** The cards follow the host theme (light host → light card with darker gold). Keep, or always render the dark brand card?
8. **`on` vs `preview`.** The budget card and the session offer ride on `preview`. Promote them to `on` after the real-host checks, or keep a separate setting?
9. **Text line in `my_budget` / `list_sessions`.** The second content item adds one human-readable block for text-only hosts (the model reads it too). Keep it, or keep those results JSON-only?
