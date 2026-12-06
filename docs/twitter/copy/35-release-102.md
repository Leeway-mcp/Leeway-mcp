# 35 · Leeway 1.0.2 "Team grants (preview), Guard 0.4.1" (post only after 1.0.2 is on npm)

Creative: none yet (if one is made, `docs/releases/v1.0.2.png` is what `.github/workflows/announce.yml` attaches to the Telegram post; do not add one unless the owner asks). X: text only.
Version number: replace "1.0.2" if the release ships under another number.
Not claimed: team grants tested with a live team (they are not), team grants on by default (they are a preview, off by default), a published Docker image, live-tested Privy/Turnkey/Safe/Zodiac Roles accounts, Leeway Guard 0.4.1 in the stores, audits, prices, CoinGecko. No "independent", no yield / earn / APY words, no prize amounts.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.0.2 is out.

A team grant should not need every approver in one room.

Team grants (preview, off by default)
- With LEEWAY_TEAM_GRANTS=preview on the team server, an approver proposes a grant or a budget session. The others vote from their own machines, with their own keys.
- It is created only when the team's quorum is met. Each vote is signed over the exact terms; the voting CLI recomputes them before it signs.
- Any one approver revokes it alone. The CLI says "revoked" only with a receipt signed by the server's team key. Otherwise it warns and exits 2.
- Not tested with a live team yet.

Also in 1.0.2
- Team API requests signed with version 2: method, path, host, body hash and a one-time nonce. Approvers on 1.0.1 still vote on approvals.
- Megabytes of hex input get a plain validation error, not a stack overflow.
- Leeway Guard 0.4.1 is built: inner calls of Multicall3 and Safe transactions checked one by one, and a revoke row only when the simulation confirms it.

Still 36 tools. Hardened by internal red-team rounds and a hands-on review before release.

Limits in code, not in the prompt.

npx -y leeway-mcp@latest
leeway.icu
```

## X · short (no Premium) · 238 / 280 (leeway.icu counted as 23)
```
Leeway 1.0.2 is out.

Team grants, in preview: approvers vote from their own machines, any one revokes alone, with a signed receipt. Plus signed team requests and Leeway Guard 0.4.1 built.

npx -y leeway-mcp@latest
leeway.icu
```

## Telegram caption · 908 / 1,024
```
Leeway 1.0.2 is out.

Team grants, a preview (off by default): with LEEWAY_TEAM_GRANTS=preview on the team server, an approver proposes a grant or a budget session and the others vote from their own machines with their own keys. It is created only when the team's quorum is met. Any one approver revokes it alone, and the CLI says "revoked" only with a receipt signed by the server's team key. Not tested with a live team yet.

Also: team API requests signed with version 2 (method, path, host, body hash, one-time nonce), a plain validation error instead of a stack overflow for megabytes of hex, and Leeway Guard 0.4.1 built for the stores (Multicall3 and Safe inner calls checked one by one).

Still 36 tools. Hardened by internal red-team rounds and a hands-on review before release.

npx -y leeway-mcp@latest
leeway.icu · release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.2.md
```

## Claims → source
| Claim | Source (branch `next/1.0.2`) |
|---|---|
| Team grants are a preview, off by default, turned on with `LEEWAY_TEAM_GRANTS=preview` on the team server | CHANGELOG 1.0.2 Added "Grants and budget sessions for a distributed team"; docs/TEAM.md section 7; server/src/teamgrants.js `teamGrantsEnabled` |
| An approver proposes; the others vote from their own machines with their own keys | docs/TEAM.md section 7; server/src/teamhttp.js `/team/grants` routes; test/team-grants.js |
| Created only when the quorum is met; each vote signed over the terms; the CLI recomputes them before signing | CHANGELOG 1.0.2 Added; server/src/teamgrants.js `refProblem` / `termsProblem`; test/team-grants.js ("wider scope", "client: against a server that stores wider terms") |
| Any one approver revokes alone; "revoked" only with a receipt signed by the team key, else a warning and exit 2 | CHANGELOG 1.0.2 Security "a revocation is confirmed by a signed receipt" and Fixed "documented exit codes on Windows"; test/team-grants-cli.js (stub that strips the receipt: exit 2) |
| Not tested with a live team | CHANGELOG 1.0.2 Added ("Not tested with a live team yet"); docs/releases/v1.0.2.md Known limits |
| Version 2 request signatures (method, path, host, body hash, one-time nonce); approvers on 1.0.1 still vote on approvals | CHANGELOG 1.0.2 Security "`/team` request signatures, version 2" (version 1 still accepted on the team approval routes); test/team-grants.js section 3b |
| Megabytes of hex get a validation error, not a stack overflow | CHANGELOG 1.0.2 Fixed "Megabytes of hex input no longer overflow the stack"; test/hex-bounds.js |
| Leeway Guard 0.4.1 built: inner calls of Multicall3 and Safe checked one by one; revoke row only when the simulation confirms it | CHANGELOG Leeway Guard 0.4.1 "(built, not uploaded to the stores)"; extension/test/wrapped.test.mjs |
| 36 tools | server/src/profiles.js; test/boot.js; test/team-grants.js ("tools/list: 26 / 32 / 36 … identical with LEEWAY_TEAM_GRANTS=preview and off") |
| Hardened by red-team rounds and a hands-on review | internal red-team review of the branch (CHANGELOG 1.0.2 Security, "Fixes from an internal red-team review") and a private hands-on review (2026-12-06); worded without "independent" |

## Burn line (optional)
If the owner wants the burn line again, re-run `community/burns/snapshot.mjs` on the day of posting (or `node community/announce/announce.mjs 1.0.2 --burns` for the Telegram post) and use those figures; do not reuse the 1.0.1 numbers.
