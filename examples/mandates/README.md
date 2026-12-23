# Portable mandate example (preview, 1.6.0, not released)

An owner-signed portable mandate (`leeway.mandate` v1), as `leeway-mcp mandate issue --out <file>` writes it. Portable mandates are on the `next/1.6.0` branch and not on npm yet; on a server they count only with `LEEWAY_MANDATES=preview` in the MCP client config env. Format and semantics: [docs/specs/leeway-mandate-v1.md](../../docs/specs/leeway-mandate-v1.md). How they relate to intent mandates: [docs/INTENTS.md](../../docs/INTENTS.md#owner-signed-mandates-preview).

`example-mandate.json` is the first test vector of [docs/specs/vectors/mandate-v1.json](../../docs/specs/vectors/mandate-v1.json), byte for byte the same document. **It is signed with a published throwaway key** (the vectors' "owner" seed, `1111…1111`): anyone can sign with it, so a server must never trust it. Use it to see the format and to try the verifier.

## What it says

The holder of owner key `50:3D:8E:E4:…:D8:74` lets agent `research` (single-agent mode) pay up to $20 per UTC day, at most $5 per payment, to `0x1212…1212` and `api.example.com`, over the `mpp`, `onchain` and `x402` rails, on `base-sepolia`, from 2026-12-11 12:00 UTC to 2026-12-18 12:00 UTC, under the limits digest `986a0e06…` and no policy file.

## Verify it

```bash
npx leeway-mcp mandate verify examples/mandates/example-mandate.json \
    --key 503D8EE46D581C649966569AE095E27041DE83322E8E0480E5539E00D2D5D874
```

Until 2026-12-18 12:00 UTC this prints `VALID` with every check passed except `ledger` (not checked: no ledger given). After that, the `time` check fails and the verdict is `INVALID`: the mandate has expired, which is what the verifier should say. Without `--key` the verdict is at best `valid-with-warnings` and the command exits 1, because the signer was not compared with a key you trust (`--allow-unpinned` exits 0 if you compare the fingerprint some other way). A document with a duplicate JSON key is refused. The browser verifier (`site/verify.html`) gives the same result.

Change any field (raise `budget.amount`, add a payee) and the signature check fails: the agent cannot widen a mandate.

## Issue your own

With your own owner key (`leeway-mcp owner-key init`), in your own terminal:

```bash
npx leeway-mcp mandate issue --budget 20 --period day --per-payment 5 \
    --payee api.example.com --payee 0x1212121212121212121212121212121212121212 \
    --rail x402 --rail mpp --rail onchain --chain base-sepolia --expires 7d \
    --purpose "API credits for the research agent" --out my-mandate.json
npx leeway-mcp mandate list
npx leeway-mcp mandate revoke <id>
```

`issue` shows the terms before it asks for the passphrase and signs exactly that document, records it in the ledger (`mandate_issued`) before storing it, and prints the `mandate verify` command for your key. Run it with the same `LEEWAY_*` values as your MCP client's config: the mandate is bound to the limits digest the terminal computes, and `issue` warns when the server published another one (or none yet). Payees are exact (merchant hosts or 0x addresses, no wildcards); the expiry is 1 hour to 90 days. Any later change to the limits or the policy file ends its coverage (`policy_changed`).

A mandate only turns "wait for the owner" into "allow" for a payment that fits it exactly. It never waives a deny list, the hard cap, velocity limits, counterparty budgets, simulation holds, look-alike or new recipients, the policy file, a radar pause or `LEEWAY_INTENT_DAILY_CAP_USD`, and it does not cover MCP spend firewall (upstream) tool calls.
