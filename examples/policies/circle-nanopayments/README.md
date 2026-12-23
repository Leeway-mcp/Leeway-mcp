# circle-nanopayments (example, preview)

This is an example policy for an agent that buys API calls over x402 in USDC on Arc and Base. It includes Circle Gateway batched nanopayments of a fraction of a cent.

It names the Arc chains, which Leeway knows only when `LEEWAY_CIRCLE=preview` is set. Load or test it with that flag in the environment:

```
LEEWAY_CIRCLE=preview npx leeway-mcp policy test examples/policies/circle-nanopayments
```

| Rule | Effect |
|---|---|
| x402-only | transfers, swaps, contract calls, permits and other signatures are refused |
| circle-chains-only | x402 on arc, arc-testnet, base and base-sepolia only |
| listed-apis-only | only the listed hosts (replace the example ones) |
| nano-per-call | above $0.01 per call the owner decides |
| data-api-daily | $0.50 a UTC day for the data API, then the owner decides |
| daily-ceiling | $2 a UTC day in total, then refused |
| large-call | $1 or more in one payment is refused |
| mpp-asks | every MPP charge asks the owner |

Budgets are counted to the micro-dollar. The cases include a daily ceiling met exactly by sub-cent payments and one micro-dollar above it.

This is a starting point, not compliance or legal advice. For how Gateway payments are checked, signed and recorded, see `docs/integrations/CIRCLE.md`.
