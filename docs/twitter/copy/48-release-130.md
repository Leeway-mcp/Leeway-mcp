# 48 · Leeway 1.3.0 "leeway-mcp scan, incident replay, new-recipient guards, the policy check action" (post only after 1.3.0 is on npm)

Creative: none yet (if one is made, `docs/releases/v1.3.0.png` is what `.github/workflows/announce.yml` attaches to the Telegram post; do not add one unless the owner asks). A `npx -y leeway-mcp scan` screen recording on a fixture home (never a real one: it shows file paths) would fit X, but none is made unless the owner asks. X: text only.
Version number: replace "1.3.0" if the release ships under another number. Post 1.1.0's copy (37) and 1.2.0's (39) first: 1.3.0 is published after them.
Post only after: `npm view leeway-mcp version` prints `1.3.0` (`npx -y leeway-mcp@latest scan --help` and `replay --list` work), and for the Sign or Don't line, the 1.3.0 site is deployed (check https://leeway.icu/sign-or-dont.html before posting).
Not claimed: that `scan` finds every risky tool (it reads the documented config locations, and payment-ness is partly heuristic), that replay shows money Leeway "would have saved" (it shows what the policy decides under a stated configuration; every incident has a case Leeway does not refuse), that the new-recipient rule is on by default or out of preview (opt-in preview; a recipient of another bridge or contract that has code on this chain, or that the calldata does not carry as an address argument, is not seen), that the previews are released features (passkeys, chat-client approvals, paid MCP tools, ElizaOS stay previews, off by default), any external audit (the red teams are internal).
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.3.0 is out.

Before you give an agent a wallet, see who can already spend.

npx -y leeway-mcp scan
- Which of your AI tools can pay or sign: MCP servers and skills of Claude, Cursor, VS Code, Windsurf, Cline, Zed, Codex.
- Plain-text keys and seed phrases (never printed), payment tools with no limit or no prompt.
- Offline, read-only.

npx -y leeway-mcp replay freysa
- Three public agent losses (Freysa, AIXBT, Grok/Bankr) re-run offline through Leeway's real policy path.
- The decision and the rule that decided, under stated configurations. Including the ones where Leeway does not refuse.

New recipients (opt-in preview)
- LEEWAY_NEW_RECIPIENT=deny: a first payment to an address you never dealt with is refused, whatever the amount.

Policy files in pull requests
- A GitHub Action that says whether a change loosens spending, and blocks it until someone approves.

Still 36 tools. Previews stay off by default.

Limits in code, not in the prompt.

npx -y leeway-mcp@latest
```

## X · short (no Premium) · 233 / 280
```
Leeway 1.3.0 is out.

npx -y leeway-mcp scan: which of your AI tools can already spend your money. Offline, read-only.

npx -y leeway-mcp replay: public agent losses re-run through Leeway's real policy path.

npx -y leeway-mcp@latest
```

## Telegram caption · 980 / 1,024
```
Leeway 1.3.0 is out.

npx -y leeway-mcp scan: which of your AI tools can pay or sign (MCP servers and skills of Claude, Cursor, VS Code, Windsurf, Cline, Zed, Codex), plain-text keys and seed phrases (never printed), payment tools with no limit or no prompt. Offline and read-only.

npx -y leeway-mcp replay: Freysa, AIXBT and Grok/Bankr re-run offline through Leeway's real simulation and policy path. The decision and the rule that decided, under stated configurations, including the cases where Leeway does not refuse.

New recipients (opt-in preview): LEEWAY_NEW_RECIPIENT=deny refuses a first payment to an address you never dealt with, whatever the amount.

A GitHub Action reviews policy file pull requests and flags changes that loosen spending.

Previews, off by default: passkey approvals, approvals from the chat client, paid MCP tools, ElizaOS. Still 36 tools.

npx -y leeway-mcp@latest
Release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.3.0.md
```

## Claims → source
| Claim | Source (branch `next/1.3.0`) |
|---|---|
| Still 36 tools; previews off by default (37 with the paid MCP preview) | CHANGELOG 1.3.0 Tools line; server/src/profiles.js `catalogue()`; test/paid-mcp.js ("flag off: 36 tools"); test/boot.js |
| `scan`: MCP servers and skills of Claude, Cursor, VS Code, Windsurf, Cline, Zed, Codex; keys and seed phrases never printed; no-limit and no-prompt payment tools; offline, read-only | CHANGELOG 1.3.0 Added "`leeway-mcp scan`"; docs/SCAN.md; server/src/scan.js, scan-core.js, scan-entry.js; test/scan.js (no secret in output, no network, no write) |
| `replay`: Freysa, AIXBT, Grok/Bankr; real simulation and policy path; stated configurations; cases where Leeway does not refuse | CHANGELOG 1.3.0 Added "`leeway-mcp replay`"; docs/REPLAY.md; server/src/replay/incidents/*.json; test/replay.js |
| `LEEWAY_NEW_RECIPIENT=deny` refuses a first payment to an address never dealt with, whatever the amount; opt-in preview | CHANGELOG 1.3.0 Added; docs/SCREENING.md "New recipients (first payments)"; server/src/policy.js; test/recipient-guards.js |
| GitHub Action flags loosening policy changes and blocks them until approved (label) | CHANGELOG 1.3.0 Added "GitHub Action"; actions/policy-check/README.md; actions/policy-check/test/ |
| Previews: passkeys, chat-client approvals, paid MCP tools, ElizaOS | CHANGELOG 1.3.0 "Previews, off by default"; docs/APPROVAL_CHANNELS.md; docs/design/paid-mcp-tools.md; docs/ADAPTERS.md |

## Burn line (optional)
If the owner wants a burn line, re-run `community/burns/snapshot.mjs` on the day of posting (or `node community/announce/announce.mjs 1.3.0 --burns` for the Telegram post) and use those figures; do not reuse older numbers.
