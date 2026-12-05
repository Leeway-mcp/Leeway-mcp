# 31 · Leeway 1.0 "Works everywhere, provable, for teams" (post only after 1.0.0 is on npm)

Creative: docs/twitter/creatives/series-10/leeway-s10-07-close-16x9.png (X) and leeway-s10-07-close-1x1.png (Telegram), the closing piece of the series-10 teaser ("Give your agents leeway, not a private key"). Alternative: the series poster `leeway-s10-00-poster-*` as the recap. Re-render from the `.html` sources if the owner renames the x402 feature (`NAMES.x402` in `s10.js`; the creatives say "x402 Endpoint Facts", the code and docs say "x402 Trust Index": pick one name before posting).
Version number: replace "1.0" if the release ships under another number.
Not claimed: on-chain limits (0.8, opt-in, end-to-end run pending), audits, live-tested Privy/Turnkey/Safe accounts, a live MPP payment, prices, CoinGecko. No "independent", no yield / earn / APY words.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram" (an X mention tags whoever owns that name on X); in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.0 is out.

Your agent already has a framework. Now Leeway's checks run inside it.

Works everywhere
- Framework adapters for the Vercel AI SDK, the OpenAI Agents SDK, LangChain and Coinbase AgentKit. Every spend runs through Leeway; a parked spend becomes your framework's own approval flow. Approving in the app never approves the spend: only the owner does.
- A Claude Code plugin in two commands: the server read-only, plus a check-before-you-pay skill.
- The Docker image on GHCR, built with provenance and an SBOM.

Provable
- Ledger export: CSV, JSON or PDF, only from a hash chain that verifies first. A tampered or truncated ledger is refused, never exported in part.
- Leeway Verified 1.0, out of preview: a signed attestation of which policy guarded a payment, issuer keys you can rotate and revoke, an open spec with test vectors, a free verifier. Not a certification.
- Recipient screening, on by default: an address on the OFAC SDN list is a hard deny on every path. No approval, grant or mandate covers it.

For teams
- The team version, out of preview: one policy for several agents and several owners. The roster lives in the ledger and changes only by the team's own quorum. Approvers vote from their own machines; the key never leaves.

Previews, off by default: approval cards inside Claude and ChatGPT (MCP Apps hosts), MPP payments through the same gate as x402, and x402 endpoint facts as an optional policy input. Facts, not ratings.

36 tools. Hardened by multiple internal red-team rounds and hands-on reviews before release.

Limits in code, not in the prompt. Give your agents leeway, not a private key.

npx -y leeway-mcp@latest
leeway.icu
```

## X · short (no Premium) · 263 / 280 (leeway.icu counted as 23)
```
Leeway 1.0 is out.

Adapters for Vercel AI SDK, OpenAI Agents SDK, LangChain and AgentKit. Ledger export for audit. Sanctions screening on by default. Leeway Verified and the team version out of preview. 36 tools.

npx -y leeway-mcp@latest
leeway.icu
```

## Reply · what's next · ≤ 280
```
Next: Leeway Crew Pass. Hold $LEEWAY, join the crew: Wallet Watch alerts for risky approvals and drainers, agent alerts in Telegram, a "Guarded by Leeway" profile. No staking, no lockups. Then a one-time Break Leeway bounty round. Coming soon via LeewayProBot on Telegram.
```

## Telegram caption (1:1 creative)
```
Leeway 1.0 is out.

Works everywhere: adapters for the Vercel AI SDK, the OpenAI Agents SDK, LangChain and Coinbase AgentKit, a Claude Code plugin, the Docker image on GHCR.
Provable: ledger export (CSV / JSON / PDF) from a hash chain that verifies first; Leeway Verified 1.0 out of preview; sanctions screening on by default.
For teams: the team version out of preview. The roster lives in the ledger and changes only by the team's own quorum.

Previews, off by default: approval cards inside Claude and ChatGPT, MPP payments, x402 endpoint facts.

36 tools. Hardened by multiple internal red-team rounds and hands-on reviews before release.

npx -y leeway-mcp@latest
leeway.icu · release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.0.md

Next: Leeway Crew Pass via @LeewayProBot, and a one-time Break Leeway bounty round. No dates.
```

## Claims → source
| Claim | Source (D:\leeway-wt-rel10, release/1.0-prep) |
|---|---|
| Adapters: Vercel AI SDK, OpenAI Agents SDK, LangChain, AgentKit; parked spend → framework approval flow; approving in the app never approves | CHANGELOG 1.0.0 "Framework adapters"; docs/ADAPTERS.md |
| Claude Code plugin, two commands, read-only, check-before-you-pay | CHANGELOG "Claude Code plugin"; claude-plugin/README.md |
| Docker image on GHCR with provenance and SBOM | CHANGELOG "Docker image publishing"; .github/workflows/docker-image.yml (post only after the v1.0.0 tag workflow has run green) |
| Ledger export CSV / JSON / PDF, verified chain first, tampered or truncated refused | CHANGELOG "Ledger export"; docs/LEDGER_EXPORT.md |
| Leeway Verified 1.0 out of preview: attestations, rotation and revocation, spec with vectors, free verifier, not a certification | CHANGELOG "Leeway Verified 1.0"; docs/VERIFIED.md; docs/specs/leeway-verified-v1.md |
| Screening on by default, OFAC SDN, hard deny on every path, no approval / grant / mandate covers it | CHANGELOG "Recipient screening"; docs/SCREENING.md |
| Team version out of preview: roster in the ledger, changed by quorum, votes from own machines | CHANGELOG "Team version out of preview"; docs/TEAM.md |
| Approval cards (MCP Apps) preview, off by default | CHANGELOG "Approval cards in MCP Apps hosts (preview)" |
| MPP preview through the same gate as x402, off by default | CHANGELOG "MPP (Machine Payments Protocol) preview"; docs/MPP.md |
| x402 endpoint facts as an optional policy input, "facts, not ratings" | CHANGELOG "x402 Trust Index (MVP)"; community/x402-index/README.md (name may change) |
| 36 tools | server/src/profiles.js; test/boot.js; `npm pack` smoke (tools/list 36) |
| Hardened by red-team rounds and hands-on reviews | D:\leeway-redteam\K, M, N, O, P, Q, R (private) and the hands-on review D:\leeway-review-10; worded without "independent" |
| Crew Pass coming soon, perks, no staking, no lockups | docs/design/crew-pass.md (main); docs/ROADMAP.md token track "⏭ coming soon" |
| Break Leeway round coming, amounts announced at launch | docs/ROADMAP.md token track; site/break-leeway.html |
