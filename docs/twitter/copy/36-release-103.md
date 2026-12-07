# 36 · Leeway 1.0.3 "Payment scheme, EIP-7702 and Robinhood Chain fixes" (post only after 1.0.3 is on npm)

Creative: none yet (if one is made, `docs/releases/v1.0.3.png` is what `.github/workflows/announce.yml` attaches to the Telegram post; do not add one unless the owner asks). X: text only.
Version number: replace "1.0.3" if the release ships under another number.
Not claimed: new features (there are none), Leeway Guard's EIP-7702 checks in the stores (they ship with the next Guard store build), more Robinhood stock tokens (the registry is unchanged, 5 tokens), x402 assets other than Circle USDC, a published Docker image, audits, prices, CoinGecko. No "independent", no yield / earn / APY words, no prize amounts. No exploit details: say what is refused, not how to abuse the old behaviour.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

## X · long (Premium)
```
Leeway 1.0.3 is out. Fixes only, no new features.

An agent should refuse a payment it does not understand, before it signs anything.

x402
- Leeway pays exact and upto. Every other scheme is now refused by name, before anything is signed, and the refusal is written to the ledger.
- An exact option with several payees used to pay payTo the whole amount. It is refused now.
- An upto option asking for EIP-3009 used to get a Permit2 authorization. It is refused now.

EIP-7702 and EIP-5792
- The Firewall forwards wallet_sendCalls with atomicRequired: true, so the wallet runs the bundle the firewall decided on, or refuses it.
- Delegation signatures are refused, with the delegate named.
- The AgentKit adapter refuses signAuthorization.

Framework adapters
- A reused tool call id with different arguments is refused, instead of being answered from another call's record.

Robinhood Chain
- The simulation reads only the stock tokens a transaction can touch, in requests the public RPC accepts.

Still 36 tools.

Limits in code, not in the prompt.

npx -y leeway-mcp@latest
leeway.icu
```

## X · short (no Premium) · 233 / 280 (leeway.icu counted as 23)
```
Leeway 1.0.3 is out. Fixes only.

x402 options Leeway does not pay are refused before anything is signed. The Firewall refuses EIP-7702 delegation signatures and keeps batches atomic.

npx -y leeway-mcp@latest
leeway.icu
```

## Telegram caption · 948 / 1,024
```
Leeway 1.0.3 is out. Fixes only, no new features.

x402: Leeway pays exact and upto. Every other scheme is now refused by name before anything is signed, and the refusal is written to the ledger. An exact option with several payees (it used to pay payTo the whole amount) and an upto option asking for EIP-3009 (it used to get a Permit2 authorization) are refused too.

EIP-7702 and EIP-5792: the Firewall forwards wallet_sendCalls with atomicRequired: true and refuses delegation signatures with the delegate named. The AgentKit adapter refuses signAuthorization.

Adapters: a reused tool call id with different arguments is refused, instead of being answered from another call's record.

Robinhood Chain: the simulation reads only the stock tokens a transaction can touch, in requests the public RPC accepts.

Still 36 tools.

npx -y leeway-mcp@latest
leeway.icu · release notes: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.0.3.md
```

## Claims → source
| Claim | Source (branch `next/1.0.3`) |
|---|---|
| Fixes only, no new features; still 36 tools | CHANGELOG 1.0.3 intro and Tools line; server/src/profiles.js; test/boot.js |
| Every x402 scheme but `exact` and `upto` refused by name before signing, recorded in the ledger | CHANGELOG 1.0.3 Security "Every x402 scheme but `exact` and `upto` is refused by name" and "The refusal is recorded"; server/src/execute.js; test/x402-schemes.js |
| `exact` with several payees used to pay `payTo` the whole amount; refused now | CHANGELOG 1.0.3 Fixed "x402 `exact` with several payees is refused"; test/x402-schemes.js |
| `upto` asking for EIP-3009 used to get a Permit2 authorization; refused now | CHANGELOG 1.0.3 Fixed "x402 `upto` through EIP-3009 is refused"; test/x402-schemes.js |
| Firewall forwards `wallet_sendCalls` with `atomicRequired: true` | CHANGELOG 1.0.3 Fixed "Firewall: `wallet_sendCalls` without `atomicRequired`"; server/src/firewall.js; test/eip7702-5792.js |
| Delegation signatures refused, with the delegate named | CHANGELOG 1.0.3 Security "Firewall: every EIP-7702 refusal names the delegate" and "Firewall: delegation signatures"; docs/FIREWALL.md "EIP-7702 delegations"; test/eip7702-5792.js |
| AgentKit adapter refuses `signAuthorization` | CHANGELOG 1.0.3 Fixed "AgentKit adapter: `guardWalletProvider` refuses `signAuthorization`"; server/src/adapters/agentkit.js; test/eip7702-5792.js |
| Framework adapters refuse a reused tool call id with different arguments instead of answering from another call's record | CHANGELOG 1.0.3 Security "Adapters (all frameworks, `createLeewayGuard`)"; server/src/adapters/index.js `createLeewayGuard`; test/adapters.js (guard section) |
| Robinhood Chain simulation reads only the stock tokens a transaction can touch, in requests the public RPC accepts | CHANGELOG 1.0.3 Fixed "Robinhood Chain simulation reads only the stock tokens a transaction can touch" (requests of at most 20 calls, one retry after a 429); test/robinhood-sim-reads.js |

## Burn line (optional)
If the owner wants a burn line, re-run `community/burns/snapshot.mjs` on the day of posting (or `node community/announce/announce.mjs 1.0.3 --burns` for the Telegram post) and use those figures; do not reuse older numbers.
