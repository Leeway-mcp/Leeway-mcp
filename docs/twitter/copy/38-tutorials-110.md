# 38 · Tutorials for 1.1.0: Mastra, Google ADK, policy templates (post only after 1.1.0 is on npm)

Three posts, one per tutorial, each paste-ready for X (short, no Premium needed). Post only after leeway-mcp 1.1.0 is on npm **and** the tutorials are on `main` (the links point to `main`; before the merge they are 404). Space them out (one a day), after 1.1.0's release copy (37).
Creative: none. X: text only.
Counts: X weighting, every URL counted as 23.
Handles:
- Mastra: `@mastra`, the X link in Mastra's own README (github.com/mastra-ai/mastra). Older posts and profiles name `@mastra_ai`; the README names `x.com/mastra`.
- Google ADK: `@googledevs` (verify). No X account of ADK's own was found (checked 2026-12-08: adk.dev and its GitHub repositories link none). `@googledevs` is Google for Developers; check the handle and that tagging it fits before posting, or drop the tag.
- Policy templates: no framework, no tag.
Not claimed: that the demos moved real funds (Base Sepolia, Leeway read-only with `LEEWAY_EXECUTION=off`, a demo wallet nobody holds the key for: the node refuses the approved send), that a Mastra workflow step can never pay twice (the tutorial states the limit: a step re-run without resume data can pay again), templates as compliance or legal advice, audits. No "independent".

## Mastra · 277 / 280
```
5 minutes: guard your @mastra agent with Leeway.

Over the limit: refused. Parked: a Mastra tool suspension. Resuming never approves it; after the owner approves, the tool sends it once.

Scripted model, no API key, testnet. Workflow-step limit inside.

https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/mastra.md
```

## Google ADK (TypeScript) · 275 / 280
```
5 minutes: guard your Google ADK agent (TypeScript) with Leeway. @googledevs

Over the limit: refused. Parked by Leeway: an ADK tool confirmation. Confirming never approves it: only the owner can, in Leeway.

Scripted model, no API key, testnet only.

https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/google-adk.md
```

## Policy templates · 277 / 280
```
5 minutes: start a spending policy from a template.

npx leeway-mcp policy init --template treasury-payouts

Then: an allow-list, a weekly budget per vendor, business hours in your time zone. Test the cases, replay a ledger. The file can only restrict.

https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/policy-v2-templates.md
```
