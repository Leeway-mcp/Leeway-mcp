# 39 · Leeway 1.2.0 "Policy playground, leeway-mcp try, OpenTelemetry export, Pydantic AI and CrewAI for Python" (post only after 1.2.0 is on npm)

Creative: none yet (if one is made, `docs/releases/v1.2.0.png` is what `.github/workflows/announce.yml` attaches to the Telegram post; do not add one unless the owner asks). A `leeway-mcp try --yes` screen recording would fit X, but none is made unless the owner asks. X: text only.
Version number: replace "1.2.0" if the release ships under another number. Post 1.1.0's copy (37) first: 1.2.0 is published after 1.1.0.
Post only after: `npm view leeway-mcp version` prints `1.2.0`, and the 1.2.0 site is deployed (the playground link must open; check https://leeway.icu/playground.html before posting).
Not claimed: that the playground models the whole decision (the policy file layer only: no environment limits, ledger, approvals or simulation), that `try` moves real money or reaches a chain (offline, scaffolded merchants), OpenTelemetry on by default or any telemetry to Leeway (opt-in, the owner's own collector only), `leeway-guard` on PyPI (only after the owner publishes it), previews as shipped (`leeway-guard` 0.2.0, team grants, the signers, MPP, approval cards: off by default or not released).
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.2.0 is out.

See what a spending policy does before an agent meets it.

Policy playground
- Edit a policy file or start from one of ten templates, describe a payment, and see the decision, the reasons and what is left of each budget.
- It runs the server's own engine file in your browser. No network requests; a share link keeps the policy in the URL fragment.

Leeway in 60 seconds
- npx -y leeway-mcp try
- A scripted agent against the real policy engine, on a throwaway ledger: micro-payments pass, a bigger one waits for your approval, a denylisted merchant is refused, a prompt injection finds no tool that raises a limit.
- No wallet, no network, no config.

OpenTelemetry export (opt-in)
- Each decision as a span in your own collector, joined to the agent's trace.
- Off by default. No Leeway collector. Never keys, calldata or memo text.

Python (preview)
- leeway-guard 0.2.0: Pydantic AI and CrewAI. Not on PyPI yet.

Still 36 tools. Previews stay off by default.

Limits in code, not in the prompt.

npx -y leeway-mcp@latest
leeway.icu/playground.html
```

## X · short (no Premium) · 227 / 280 (leeway.icu link counted as 23)
```
Leeway 1.2.0 is out.

Test a spending policy in your browser with the server's own engine. See the whole loop in 60 seconds: npx -y leeway-mcp try. Decisions to your own OpenTelemetry collector, opt-in.

leeway.icu/playground.html
```

## Telegram caption · 1,008 / 1,024
```
Leeway 1.2.0 is out.

Policy playground: edit a policy file or start from one of the ten templates, describe a payment, and see the decision, the reasons and what is left of each budget. It runs the server's own engine file and makes no network requests; a share link keeps the policy in the URL fragment.

Leeway in 60 seconds: npx -y leeway-mcp try. A scripted agent against the real policy engine on a throwaway ledger: micro-payments pass, a $4 payment waits for your approval, a denylisted merchant is refused, a prompt injection finds no tool that raises a limit. No wallet, no network, no config.

OpenTelemetry export, opt-in: each decision as a span in your own collector, joined to the agent's trace. Off by default, no Leeway collector, never keys or memo text.

Python leeway-guard 0.2.0 adds Pydantic AI and CrewAI (preview, not on PyPI yet). Still 36 tools.

npx -y leeway-mcp@latest
leeway.icu/playground.html · release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.2.0.md
```

## Claims → source
| Claim | Source (branch `next/1.2.0`) |
|---|---|
| Still 36 tools; previews off by default | CHANGELOG 1.2.0 intro and Tools line; server/src/profiles.js; test/boot.js |
| Playground: edit a policy or a template, describe a payment, decision, reasons, rule trace, budgets left | CHANGELOG 1.2.0 Added "Policy playground"; site/playground.html, site/js/policy-playground.js; test/policy-playground.js |
| It runs the server's own engine file in the browser | CHANGELOG 1.2.0 Added "The same engine in the browser"; server/src/policy-core.js = site/js/policy-core.js (`npm run sync-site --check`); test/policy-playground.js (copies equal, 169 template cases and 7,943 variants give the same result) |
| No network requests; the share link keeps the policy in the URL fragment | CHANGELOG 1.2.0 Added ("connect-src 'none'", URL fragment); site/playground.html CSP; test/policy-playground.js (no request off the page's origin) |
| `npx -y leeway-mcp try`: micro-payments pass, a $4 payment waits for approval, denylisted merchant refused, prompt injection finds no tool; no wallet, network or config | CHANGELOG 1.2.0 Added "`leeway-mcp try`"; docs/TRY.md (steps 1-7, limits $2 / $10 / $0.10); server/src/try.js, trylaunch.js; test/try.js |
| OpenTelemetry: each decision as a span in your own collector, joined to the agent's trace; off by default, no Leeway collector, never keys or memo text | CHANGELOG 1.2.0 Added "OpenTelemetry export", "Trace context propagation", Security (env only); docs/OTEL.md; PRIVACY.md section 2; server/src/otel.js; test/otel.js (off by default opens no socket, no test secret in any exported byte) |
| `leeway-guard` 0.2.0: Pydantic AI and CrewAI, preview, not on PyPI yet | CHANGELOG 1.2.0 Added "`leeway-guard` 0.2.0"; python/leeway-guard/README.md ("Status: preview (0.2.0)"); docs/PYPI.md; python/leeway-guard/tests/test_pydantic_ai.py, test_crewai.py |

## Burn line (optional)
If the owner wants a burn line, re-run `community/burns/snapshot.mjs` on the day of posting (or `node community/announce/announce.mjs 1.2.0 --burns` for the Telegram post) and use those figures; do not reuse older numbers.
