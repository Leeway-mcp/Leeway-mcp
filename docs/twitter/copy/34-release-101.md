# 34 · Leeway 1.0.1 "Idempotency, Guard 0.4, Zodiac Roles (preview)" (post only after 1.0.1 is on npm)

Creative: `docs/twitter/creatives/hero-10/leeway-hero10-r101-{16x9,4x5,1x1}.png` (Monolith look, "Asked twice. Runs once.", chip "1.0.1 on npm"; post only after publish). X: 16x9; Telegram: 1x1 or 4x5.
Version number: replace "1.0.1" if the release ships under another number.
Not claimed: a published Docker image (not on GHCR until the tag workflow runs and the package is public), a live Zodiac Roles modifier, live-tested Privy/Turnkey/Safe accounts, Leeway Guard 0.4 in the stores, an open Break Leeway round, audits, prices, CoinGecko. No "independent", no yield / earn / APY words, no prize amounts.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.0.1 is out.

Your agent's spend timed out. Did it go through?

Before 1.0.1, the honest answer was "maybe, check first". Now Leeway records the answer.

Idempotency keys
- send_transaction, execute_swap, x402_pay and revoke_allowance take an optional idempotency_key. The Leeway Firewall takes X-Leeway-Idempotency-Key.
- The same key with the same arguments returns the recorded outcome: the transaction hash, the failure, or the parked request with the same approval id. It never runs twice, also after a restart.
- The same key with other arguments, or a call still running, is refused and written to the ledger. A lost answer is never "nothing was sent".

The framework adapters use them
- Every signing call carries a key derived from the tool call id. After a timeout, the same tool call asks Leeway again under that key and gets its answer. A new tool call is a new spend.
- Python examples for the OpenAI Agents SDK and LangChain, over MCP.

Also in 1.0.1
- A Zodiac Roles signer, in preview: a Safe spends through one role the owners scoped, after Leeway's checks. Tested against a mocked modifier only.
- The Docker smoke-test fix. The image is not published yet: build it from the repo.
- Leeway Guard 0.4 is built: sanctions screening with the server's own code, before you sign.

Still 36 tools. Hardened by internal red-team rounds and hands-on reviews before release.

Limits in code, not in the prompt.

npx -y leeway-mcp@latest
leeway.icu
```

## X · short (no Premium) · 252 / 280 (leeway.icu counted as 23)
```
Leeway 1.0.1 is out.

Idempotency keys on every signing path: the same call asked twice runs once, also after a restart. The adapters use them. Plus Python examples and a Zodiac Roles signer in preview.

npx -y leeway-mcp@latest
leeway.icu
```

## Telegram caption
```
Leeway 1.0.1 is out.

Idempotency keys on every signing path. send_transaction, execute_swap, x402_pay and revoke_allowance take an optional idempotency_key, and the Leeway Firewall takes X-Leeway-Idempotency-Key. The same key with the same arguments returns the recorded outcome (the hash, the failure, or the parked request with the same approval id) and never runs twice, also after a restart.

The framework adapters use them: after a timeout, the same tool call asks Leeway again under its key. Python examples for the OpenAI Agents SDK and LangChain.

Previews, off by default: a Zodiac Roles signer (tested against a mocked modifier only).
Also: the Docker smoke-test fix (the image is not published yet), Leeway Guard 0.4 built for the stores.

Still 36 tools. Hardened by internal red-team rounds and hands-on reviews before release.

npx -y leeway-mcp@latest
leeway.icu · release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.1.md
```

## Claims → source
| Claim | Source (D:\leeway-wt-rel101, release/1.0.1-prep) |
|---|---|
| Four signing tools take `idempotency_key`; the Firewall takes `X-Leeway-Idempotency-Key` | CHANGELOG 1.0.1 "Idempotency keys on the signing paths"; server/src/tools.js; docs/FIREWALL.md |
| Same key + same arguments → recorded outcome (hash, failure, parked with the same approval id), across restarts | CHANGELOG 1.0.1; test/idempotency.js; hands-on review D:\leeway-review\release-101\report.md (MCP idempotency across restarts) |
| Other arguments or a running call refused and written to the ledger (`idempotency_refused`); never "nothing was sent" | CHANGELOG 1.0.1; src/idempotency.js |
| Adapters: key from the tool call id; after a timeout the same tool call asks again under the key; a new tool call is a new spend | CHANGELOG "Adapters use it"; docs/ADAPTERS.md; test/adapters.js ("timeout, then the same run: done with the transaction hash, 1 broadcast in all") |
| Python examples, OpenAI Agents SDK and LangChain, over MCP | examples/adapters/python/README.md; test/python-examples.js |
| Zodiac Roles signer, preview, mocked modifier only | CHANGELOG "Zodiac Roles signer (preview)"; docs/SIGNERS.md status; test/signers-roles.js |
| Docker smoke-test fix, image not published | CHANGELOG 1.0.1 Fixed "Docker image smoke test"; server/scripts/image-claims.mjs |
| Leeway Guard 0.4 built, screening with the server's code | CHANGELOG Leeway Guard 0.4.0 "(built, not uploaded to the stores)" |
| 36 tools | server/src/profiles.js; test/boot.js; `npm pack` smoke (tools/list 26 / 32 / 36) |
| Hardened by red-team rounds and hands-on reviews | red-team rounds S, T, U, V (private) and the hands-on review D:\leeway-review\release-101; worded without "independent" |

## Burn line (owner request, 2026-12-06)
Added to all three texts: "53,460,757 $LEEWAY burned so far: 5.35% of the supply, in 14 on-chain burns." Source: `community/burns/snapshot.mjs` read on 2026-12-06 12:39 UTC (14 burns, 53,460,757.093 LEEWAY; percent half-up to 0.01% as on the site). Re-run the snapshot before posting on a later day.
