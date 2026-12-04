# $LEEWAY supply endpoints

Public, chain-only supply figures for CoinGecko, CoinMarketCap and anyone else who wants to check them.

| URL | Content |
|---|---|
| `https://leeway.icu/api/supply/total.txt` | total supply, whole tokens with all 18 decimals, plain text |
| `https://leeway.icu/api/supply/circulating.txt` | circulating supply, same format |
| `https://leeway.icu/api/supply/total.json`, `circulating.json` | the same number as a bare JSON value (CoinGecko asks for JSON) |
| `https://leeway.icu/api/supply.json` | full detail: method, block, block time, every balance read |

## Method

Every value is read from the token contract `0x5be29ba60b02e87e50c50b7a75b28cba204ab986` over the public
Robinhood Chain RPC (chain id 4663), all at **one pinned block**:

```
onchainTotal = totalSupply()
burned       = balanceOf(0x…dEaD) + balanceOf(0x0)
total        = onchainTotal − burned            # CoinGecko "Total Supply" = on-chain supply − burned
excluded     = Σ balanceOf(a), a in excluded.json
circulating  = total − excluded
```

`excluded.json` lists non-circulating holders (locked, vesting, team, treasury). Each entry needs `address`,
`label`, `reason` and a public `source` link; the script refuses anything else. It starts empty, and only the
owner adds entries, so no wallet's role is ever guessed. Liquidity pools count as circulating.

The burn ledger (each burn transaction) is `site/token/burns.json` from `community/burns/snapshot.mjs`.

```
cd community && npm ci
node supply/snapshot.mjs      # writes site/api/supply/* and site/api/supply.json
npm run test:supply           # offline, RPC mocked
```

`.github/workflows/supply.yml` refreshes the files daily and commits only when total or circulating changes.
