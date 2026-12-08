# 37 · Leeway 1.1.0 "Policy file version 2, look-alike recipients, templates, Mastra and ADK adapters, Guard 0.4.2" (post only after 1.1.0 is on npm)

Creative: none yet (if one is made, `docs/releases/v1.1.0.png` is what `.github/workflows/announce.yml` attaches to the Telegram post; do not add one unless the owner asks). X: text only.
Version number: replace "1.1.0" if the release ships under another number. Post 1.0.3's copy (36) first: 1.1.0 is published after 1.0.3.
Not claimed: that look-alike protection catches every poisoned address (only one sharing the first and last characters with a known one), Leeway Guard 0.4.2 in the stores (built, not uploaded until the owner's store step), `leeway-guard` on PyPI (only after the owner publishes it), the Claude Code plugin 1.1.0 in the marketplace (only after the owner's marketplace update), previews as shipped (distributed-team grants with their notices and receipts, the `cdp` signer, MPP, approval cards: all off by default, none tested live), benchmark numbers as guarantees (one Windows laptop, no network latency), templates as compliance or legal advice, a published Docker image, audits, prices, CoinGecko. No "independent", no yield / earn / APY words, no prize amounts.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.1.0 is out.

A spending policy should be able to say "only these".

Policy file version 2
- Allow-lists: only these API hosts, recipients, tokens or chains. Everything else is refused.
- Rules can name the acting agent and follow local hours in a time zone.
- Weekly and monthly budgets, per counterparty or per agent.
- Version 1 files load unchanged. The file can still only restrict.

Ten policy templates
- An x402 API consumer, a DEX trader, treasury payouts, a team budget, night mode and more, each with its own test cases.
- leeway-mcp policy init --template <name>

Look-alike recipients
- A new address with the same first and last characters as a known one (approved, configured, or paid on more than one day) is held for the owner. Address poisoning counts on that copy-paste.
- On every spend path and in the Firewall. No allowance, grant or session covers it.

Framework adapters
- Mastra and Google ADK for TypeScript. A parked spend becomes the framework's own pause; resuming never approves it.
- A partly sent batch is reported as partial, never as "nothing was sent".

Faster
- A decision no longer re-reads the ledger: 249 ms to under 1 ms right after a write, at 100,000 entries on a laptop (an append: about 2 ms).

Still 36 tools. Previews stay off by default.

Limits in code, not in the prompt.

npx -y leeway-mcp@latest
leeway.icu
```

## X · short (no Premium) · 256 / 280 (leeway.icu counted as 23)
```
Leeway 1.1.0 is out.

Policies can say "only these": allow-lists of hosts, recipients, tokens and chains, per-agent rules, weekly and monthly budgets. Look-alike addresses wait for the owner. Ten templates.

npx -y leeway-mcp@latest
leeway.icu
```

## Telegram caption · 1,022 / 1,024
```
Leeway 1.1.0 is out.

Policy file version 2: allow-lists (only these API hosts, recipients, tokens or chains; everything else refused), rules for the acting agent, local hours in a time zone, weekly and monthly budgets per counterparty or agent. Version 1 files load unchanged; the file can still only restrict.

Ten policy templates with their own test cases: leeway-mcp policy init --template <name>.

Look-alike recipients: a new address that shares the first and last characters of a known one (approved, configured, or paid on more than one day) waits for the owner, also in the Firewall; no grant covers it.

Adapters: Mastra and Google ADK for TypeScript; resuming a parked spend never approves it. A partly sent batch is reported as partial.

Ledger: a decision no longer re-reads it, and its lock is never broken while its owner is alive.

Leeway Guard 0.4.2 is built, not in the stores yet. Previews stay off by default. Still 36 tools.

npx -y leeway-mcp@latest
leeway.icu · release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.1.0.md
```

## Claims → source
| Claim | Source (branch `next/1.1.0`) |
|---|---|
| Still 36 tools; previews off by default | CHANGELOG 1.1.0 intro and Tools line; server/src/profiles.js; test/boot.js; test/team-grants.js (tools/list 26 / 32 / 36 with the preview on and off) |
| Policy file version 2: allow-lists of API hosts, recipients, tokens or chains; everything else refused | CHANGELOG 1.1.0 Added "Policy file version 2"; docs/POLICY.md "Allow-lists: `in` and `not_in`"; server/src/policyfile.js; test/policy-v2.js |
| Rules for the acting agent; local hours in a time zone | CHANGELOG 1.1.0 Added (`agent`, `hours` and `tz`); docs/POLICY.md "Agents", "Time zones"; test/policy-v2.js (DST in New York and Berlin) |
| Weekly and monthly budgets per counterparty or agent | CHANGELOG 1.1.0 Added (Budgets: `weekly_usd`, `monthly_usd`, `per`); docs/POLICY.md "Effects and budgets"; test/policy-v2.js |
| Version 1 files load unchanged; the file can only restrict | CHANGELOG 1.1.0 Added ("Version 1 files load unchanged (same canonical form, same sha256)", "version 2 can only restrict"); docs/POLICY.md "Versions", "Why the file can only restrict"; test/policy-v2.js (random version 2 files never loosen the environment) |
| Ten policy templates with their own test cases; `policy init --template <name>` | CHANGELOG 1.1.0 Added "Policy templates"; examples/policies/templates/README.md; server/src/policycli.js; test/policy-templates.js |
| A new address with the same first and last characters as a known one (approved, configured, or paid on more than one day; x402 / MPP pay-tos only from 1.1.0 entries) is held for the owner, on every spend path and in the Firewall; no allowance, grant or session covers it | CHANGELOG 1.1.0 Security "Look-alike recipients (address poisoning) on the server and the Firewall" (first 4 and last 4 hex characters by default); docs/SCREENING.md; docs/design/server-lookalike.md; server/src/lookalike-core.js, policy.js; test/lookalike.js (105 checks) |
| Mastra and Google ADK for TypeScript adapters; a parked spend becomes the framework's pause, resuming never approves it | CHANGELOG 1.1.0 Added (`leeway-mcp/adapters/mastra`, `leeway-mcp/adapters/adk`); docs/ADAPTERS.md; server/src/adapters/mastra.js, adk.js; test/adapters-mastra-adk.js |
| A partly sent batch is reported as partial, never as "nothing was sent" | CHANGELOG 1.1.0 Fixed "Every signer that sends one transaction per call: a partial batch"; server/src/execute.js; test/signers-cdp.js (AC-C1 checks); python/leeway-guard/tests/test_guard.py |
| A decision no longer re-reads the ledger: 249 ms to under 1 ms right after a write (an append: about 2 ms), at 100,000 entries, on a laptop | CHANGELOG 1.1.0 Changed "Incremental ledger"; docs/BENCHMARKS.md (Windows laptop, before and after); docs/benchmarks/2026-12-07-windows-laptop-incremental.json |
| The ledger lock is never broken while its owner is alive | CHANGELOG 1.1.0 Security "The ledger lock is never broken while its owner is alive (red team AA-1)"; server/src/lockfile.js; test/policy-v2.js (lock checks) |
| Leeway Guard 0.4.2 is built, not in the stores yet | CHANGELOG Leeway Guard 0.4.2 "(built, not uploaded to the stores)"; extension/manifest.json 0.4.2; docs/distribution/GUARD-STORES.md |

## Burn line (optional)
If the owner wants a burn line, re-run `community/burns/snapshot.mjs` on the day of posting (or `node community/announce/announce.mjs 1.1.0 --burns` for the Telegram post) and use those figures; do not reuse older numbers.
