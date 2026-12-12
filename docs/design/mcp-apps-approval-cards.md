# Approval cards in MCP Apps (preview)

Status: built on `feat/mcp-apps`, off by default (`LEEWAY_MCP_APPS=on`, environment only). Research date: 2026-12-05. Tested against the MCP SDK only (offline, in a simulated host); not yet run in a real client such as Claude or ChatGPT.

Update (unreleased preview): `LEEWAY_MCP_APPS=preview` adds an "Open decision page" button to the card of a pending approval. It uses the chat-client link of the elicitation preview, which approves only with the owner passphrase. Section 3 below still describes `on`. Also tested against the MCP SDK only, not yet run in a real client. See [mcp-apps-cards.md](mcp-apps-cards.md).

Roadmap rule this design is held to: **the approve button must never be something the model can call, and approving stays bound to the owner (owner key or team quorum).**

## 1. What MCP Apps is (findings)

MCP Apps is the first official MCP extension (SEP-1865, extension id `io.modelcontextprotocol/ui`). Stable spec: `2026-01-26`; a draft keeps evolving in the same repository.

**UI resources.** A server declares a resource whose URI starts with `ui://` and whose `mimeType` is `text/html;profile=mcp-app`. The content is a full HTML document (`text` or base64 `blob`). The resource `_meta.ui` can carry:
- `csp`, with `connectDomains`, `resourceDomains`, `frameDomains` and `baseUriDomains`. Empty or omitted lists mean the host's most restrictive policy.
- `permissions` (camera, microphone, geolocation, clipboardWrite), `domain` (a dedicated sandbox origin in the host's own format) and `prefersBorder`.

**Linking a tool to a UI.** This is done on the tool definition, not on the result: `_meta.ui.resourceUri: "ui://..."`. The flat `_meta["ui/resourceUri"]` key is deprecated but still emitted by the official SDK (`registerAppTool` sets both). The same `_meta.ui` has `visibility: Array<"model" | "app">`, which defaults to `["model", "app"]`:
- "Host MUST NOT include tools in the agent's tool list when their visibility does not include `"model"`".
- "Host MUST reject `tools/call` requests from apps for tools that don't include `"app"` in visibility".
- "Cross-server tool calls are always blocked for app-only tools".
- "If host does not support MCP Apps, tool behaves as standard tool (text-only fallback)".

**Results.** The view receives the whole `CallToolResult` (`content`, `structuredContent`, `_meta`) in `ui/notifications/tool-result`. The spec's guidance is that `content` is the text for the model and text-only hosts, `structuredContent` is the data for the UI, and `_meta` holds metadata "not intended for model context". ChatGPT's reference says result `_meta` is "Delivered only to the component. Hidden from the model." Claude, for app tools, reads `structuredContent` only when there is no text `content`.

**Negotiation.** Clients advertise `capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes`, which includes `text/html;profile=mcp-app`. Servers "SHOULD check client capabilities before registering UI-enabled tools" and "SHOULD provide text-only fallback behavior". Leeway's HTTP mode is stateless (a new server per request, `initialize` only on the first one), so it cannot see the client's capabilities on later calls. Leeway therefore relies on the guaranteed fallback instead: unknown `_meta` is ignored and `content` is unchanged.

**Host to view protocol.** It is JSON-RPC 2.0 over `postMessage`.

View to host requests:
- `ui/initialize` (with `appInfo`, `appCapabilities` and `protocolVersion`), followed by the `ui/notifications/initialized` notification
- `tools/call` and `resources/read` (standard MCP, proxied by the host to the server)
- `ui/open-link`
- `ui/message`, which adds a message to the conversation
- `ui/update-model-context`
- `ui/request-display-mode`
- `ping`

View to host notifications: `ui/notifications/size-changed` and `notifications/message`.

Host to view notifications: `ui/notifications/tool-input`, `tool-input-partial`, `tool-result`, `tool-cancelled` and `host-context-changed`.

Host to view request: `ui/resource-teardown`. "The Host MUST NOT send any request or notification to the View before it receives an `initialized` notification."

**Security model.**
- "All View content MUST be rendered in sandboxed iframes with restricted permissions."
- Web hosts use a sandbox proxy on a different origin.
- "Host MUST construct CSP headers based on declared domains". With nothing declared, the host's CSP is `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'`.
- The host "MAY forward any message from the View" that is not a `ui/` method to the server, and "MAY decide to block some messages or subject them to further user approval".

The spec's own threat list includes "View attempts unauthorized tool execution" and "View performs phishing or social engineering".

**Hosts today.** The official extension support matrix lists MCP Apps support for:
- Claude (web and Desktop), with interactive connectors also on iOS and Android
- ChatGPT (ships MCP Apps compatibility since February 2026: `_meta.ui.resourceUri` is the standard key, and `openai/outputTemplate` is a compatibility alias)
- VS Code GitHub Copilot (Insiders from 26 January 2026; the launch post announced Stable for the following week)
- Microsoft 365 Copilot, Goose, Cursor, Kiro Crew and Glean
- Postman and MCPJam (developer tools), with partial support in MCP Inspector

It lists no support in Claude Code, OpenCode, Hermes Agent or OpenClaw: they get text.

**Host details that matter here.**
- *Claude: open-link.* `ui/open-link` shows an "Open external link" confirmation modal with the destination. Only a directory connector can allowlist destinations, and only `https` origins or custom schemes. Custom and local connectors always show the modal.
- *Claude: local servers.* A local stdio server has no URL, so it cannot set `ui.domain`.
- *Claude: app tools.* These are tools a view registers so that Claude can call into it. They need a remote connector, and Claude asks the user before running one.
- *Claude: view calls skip the prompt.* "When your view calls your own server's tools with `app.callServerTool`, the user doesn't see the prompt."
- *ChatGPT: visibility.* The legacy `openai/visibility: private` and `openai/widgetAccessible` keys are superseded by `_meta.ui.visibility`.
- *ChatGPT: links and approval-gated tools.* `window.openai.openExternal` opens vetted links. Arguments of approval-gated tools reach the widget only after the user approves.

## 2. Can a UI call a server tool hidden from the model ("app-only tools")?

Yes. The spec defines `visibility: ["app"]`, and ChatGPT's reference documents it as the successor of `openai/visibility: private`. A conforming host leaves such a tool out of the model's tool list and still relays `tools/call` for it from the view. For approving, this was evaluated and **rejected**:

1. **The server cannot tell who called.** A `tools/call` from a view and one from the model arrive over the same MCP connection, with the same agent credentials (in HTTP mode, the agent's bearer token). Visibility is a host-side presentation filter, not an authorization check on the server. The spec frames it as hiding "implementation details from the model".
2. **Hosts without MCP Apps list it like any tool.** Claude Code, OpenCode, custom agents and raw SDK clients see `tools/list` unfiltered, and the model can call an "app-only" approve tool directly. HTTP clients are the agent itself.
3. **No user prompt.** In Claude, view-initiated server tool calls skip the tool approval prompt. An approve tool callable by any script in the view would then depend on the view never running attacker-controlled code, while the view renders attacker-chosen text (token symbols, merchant hosts, summaries).
4. **Approving must stay bound to the owner.** An MCP tool call carries the agent's identity, not the owner's. Binding it to the owner would mean typing the owner passphrase or an approver key into a chat iframe, where it would travel through the host's backend as a tool argument. That is exactly the habit Leeway must not teach.

Conclusion: no tool approves, denies or decides. The card may only *read*, and only through tools that were already model-visible and read-only.

## 3. Why the card carries no decision link

Decision links (`decisions.js`) are HMAC tokens minted from a secret the agent must not read. "No tool returns one." Without an owner key, an approve link plus the 4-character code shown on its page is enough to approve, and an agent with an HTTP tool could do both. The view gets its data from the tool result or from tools it calls through the host, and both are the agent's own channel. **Anything the card can reach, the agent can reach.** A link token in a result (even in `_meta`, even only for hosts that announce MCP Apps) would hand the agent a self-approval.

With an owner key a leaked approve link still needs the passphrase. But a link reachable by the agent gives it a passphrase-guessing budget (5 per request, 10 an hour) and a way to lock the owner's link approvals for 15 minutes. A token-less "approve with passphrase" page reachable from the card has the same problem, and it also invites passphrase phishing by a chat that can print look-alike links. Both were rejected for this preview. A passphrase page could be reconsidered later, behind its own guess budget and an environment-only opt-in, after a red team.

## 4. Design

**Resource.** `ui://leeway/approval-card`, `text/html;profile=mcp-app` (`server/src/card.js`).
- *Static.* One document, the same bytes for every request and every configuration. It holds no data, no secret and no URL; hosts can hash, cache and review it.
- *CSP in the page.* A `<meta>` CSP: `default-src 'none'`, `script-src` and `style-src` pinned to the SHA-256 of the card's own inline code and nothing else, and `connect-src`, `img-src`, `font-src`, `frame-src`, `child-src`, `worker-src`, `object-src`, `base-uri` and `form-action` set to `'none'`. No `unsafe-inline`, no `unsafe-eval`, no remote host, no external script, stylesheet or font. This applies on top of the host's own CSP.
- *Resource `_meta.ui`.* Every CSP domain list is empty, no permissions are asked for, there is no `domain`, and `prefersBorder` is false (the card draws its own border).
- *Rendering.* Every field goes in with `textContent` into fixed element types, each value and list entry bidi-isolated (`dir="auto"`, `unicode-bidi: isolate`). There are no links, no `innerHTML` and no inline handlers. Server-side, every control, format, private-use, unassigned and separator code point is removed, plus invisible letters and marks (tags, variation selectors, Hangul fillers, the braille blank and the like); fields are bounded like the notifications, and the request text and reasons are labelled as coming from the agent or merchant.
- *Nothing cut silently.* The stored request keeps the totals of what its bounded lists cut, with the riskiest allowances (unlimited, every NFT, a wallet spender) and high-severity warnings first; the card, the CLI and the decision page say "+N more". An unpriced request shows "Amount: unknown (no price)" in the warning colour. An intent card shows every scope field, as Telegram does: allowance pins ("none" for a contract call without), x402 schemes with the upto note, the scope hash.

**Tools.** With `LEEWAY_MCP_APPS=on`:
- *Linked to the card.* `send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance` and `propose_intent` (the tools that park), plus `approval_status` and `intent_status`, link the card with `_meta.ui.resourceUri` and the legacy flat key. Requests the Leeway Firewall parks (`proxy_*` approvals) show up through `approval_status`.
- *Model-only.* Every tool except the two read-back tools gets `_meta.ui.visibility: ["model"]`, so a host must refuse it from any view, even a compromised one. That includes read-only tools: `x402_quote` makes the server fetch a URL, and others scan or list, so a view must not reach them either.
- *Readable by the card.* `approval_status` and `intent_status` are explicitly `["model", "app"]`, because the card refreshes with them.
- *Nothing added.* No tool is added and none changes its name, description, schema or annotations.

**Results.**
- *Text unchanged.* `content` is exactly what it was, so text-only hosts and the model see no change.
- *Card data in `_meta`.* The card data rides in result `_meta["icu.leeway/approval-card"]`. For a parked request it is read back from the store, scoped to the calling agent, and nothing in it is secret.
- *What the card shows.* Action, summary, amount, assets out and in, counterparty, allowances, funding, risk, warnings, the policy reasons, the agent, expiry, quorum, and the channels notified.
- *How the owner decides.* `_meta` reaches every client, so the card data carries nothing about the setup (owner key, team mode, channels, decision links). The only field is `decide.tg_url`, set only for a private owner chat outside team mode; the card shows the same generic ways to decide for everyone and, with a link, names the official bot.
  - Telegram: an "Open Telegram" button to `https://t.me/<bot>` when `tg_url` is set. The username comes from `getMe`, called only with the card on (one retry); the button opens the chat where the Approve and Deny buttons already are, bound to the owner chat.
  - The decision links already sent to Slack, Discord or email (generic text).
  - The terminal command: `leeway-mcp approve <id>` (or `intent approve` for a mandate), with a note that team approvers add `--as <approver>`.
- *Requests that park nothing.* These get a status-only card ("No owner decision pending").

**The card's bridge.** This is a minimal JSON-RPC client written inline, without the SDK, so no external script is needed.
- *Messages.* It accepts messages from its parent window only. It sends `ui/initialize` with `protocolVersion 2026-01-26` and no `tools` capability.
- *No app tools.* It answers every host request except `ping` and `ui/resource-teardown` with -32601. The card exposes no app tools, so the model cannot call into it.
- *Refresh.* It calls `tools/call` only for `approval_status` or `intent_status`, with the id of the request on screen. Refreshes come at 5, 10, 15 and then 30 s while the request is pending, only when the host proxies server tools, and stop at the decision or a minute after expiry. Manual Refresh is always available. A refresh answer about another request is ignored.
- *Links.* It opens only `https://t.me/<bot>`, only after a click, through `ui/open-link`, falling back to ChatGPT's `openExternal`. Otherwise it shows the URL to copy.
- *No writes to the conversation.* It never sends `ui/message` or `ui/update-model-context`.
- *Fallback.* For a host that drops result `_meta`, the card reads the id from the result text and fetches the record once with `approval_status` or `intent_status`.

## 5. Threat model

| Threat | Mitigation |
|---|---|
| The model approves its own request through the card | No tool approves or decides. The card exposes no app tools: host `tools/list` and `tools/call` into the view get -32601. Its only server calls are the read-only status tools. |
| A view (compromised, or rendering attacker text) calls a spending tool | Every non-read-only tool is `visibility: ["model"]`, so the host must refuse it from a view. The card has no `innerHTML`, no links and no inline handlers, and its CSP pins its own code by hash. |
| "App-only" tool used as an approval path | Not used (section 2): the server cannot tell the caller, hosts without MCP Apps expose it, and Claude skips the prompt for view calls. |
| Decision link or secret leaks to the agent through the card | No result or card carries a link, a token or anything that mints one. The page is static. Tests assert no `/decide`, secret, agent token or admin token in results. |
| Phishing: the card asks for a passphrase or links to a fake page; a look-alike card from another server | The card never takes input. The only URL it opens is `https://t.me/<bot>`, built by the server from `getMe`, and checked again in the card. The card names the official bot and says that Leeway never asks for a passphrase, code or key inside a chat. |
| Attacker-controlled fields (token symbols, merchant hosts, summaries, reasons) spoof or inject | Server: control, zero-width and bidi-override characters removed, fields bounded. Card: text only, fixed element types. Tests render attacker payloads in a fake DOM that throws on `innerHTML`. The card was also checked by hand in Chrome under its CSP, in a sandboxed iframe host. |
| The card shows one request while the owner decides another | The card never switches ids on refresh. Every decision surface (Telegram, the decision page, the CLI) shows the stored request again before deciding. |
| Prompt injection into the model through the card | The card never writes to the conversation or model context. The result text is unchanged, and the card data sits in `_meta`, which hosts keep out of model context. |
| Configuration tampering (an agent edits `config.env` to turn the card on or off) | `LEEWAY_MCP_APPS` is environment-only. Off is the default, and with it off nothing changes (tested byte for byte on tools/list). |
| Data exposure to the host or other clients | The card shows what the agent already gets from `approval_status`. No owner key, no passphrase and no link pass through the host, and the card data says nothing about the setup beyond the bot address. |
| A view used as a proxy (fetch, scan, list) | Only `approval_status` and `intent_status` are callable from a view; every other tool is model-only. |
| A risky entry hidden by a cut, or an unpriced amount hidden | The riskiest entries are kept first, every cut is counted ("+N more"), and an unpriced request says so. Intent cards show every scope field (a test fails if a new one is not rendered). |

**Known limits.**
- *Card text is a mirror.* The authoritative view is the decision surface.
- *Host-injected scripts.* Hosts that inject their own inline scripts into the view would see them blocked by the card's CSP. The card relies only on the standard `postMessage` bridge.
- *Local servers in Claude.* These always show Claude's link modal and cannot use app tools; the card needs neither.

## 6. Sources

- MCP Apps spec, stable 2026-01-26: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- Draft spec: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- SEP-1865: https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp
- ext-apps repository, SDK and `registerAppTool` (`src/server/index.ts`) and spec types (`src/spec.types.ts`): https://github.com/modelcontextprotocol/ext-apps
- Extension support matrix: https://modelcontextprotocol.io/extensions/client-matrix (source: `docs/extensions/client-matrix.mdx` in modelcontextprotocol/modelcontextprotocol)
- MCP Apps launch post (2026-01-26): https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/
- Claude: getting started, `ui.domain`: https://claude.com/docs/connectors/building/mcp-apps/getting-started
- Claude: external links: https://claude.com/docs/connectors/building/mcp-apps/external-links
- Claude: app tools, including approval prompts and view calls: https://claude.com/docs/connectors/building/mcp-apps/app-tools
- Claude: troubleshooting (local servers, `ui.domain`): https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
- Claude: interactive connectors (help center): https://support.claude.com/en/articles/13454812-use-interactive-connectors-in-claude
- ChatGPT: MCP Apps in ChatGPT: https://developers.openai.com/apps-sdk/mcp-apps-in-chatgpt
- ChatGPT: Apps SDK reference (`_meta.ui.visibility`, `openai/*` compatibility keys, result `_meta`): https://developers.openai.com/apps-sdk/reference
- VS Code MCP Apps support (2026-01-26): https://code.visualstudio.com/blogs/2026/01/26/mcp-apps-support
