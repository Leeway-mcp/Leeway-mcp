# Robinhood Chain stock tokens: research for the equities tools

Status: implemented for TSLA, AAPL, NVDA, MSFT and SPY (see "Implemented" at the end; unreleased). Every on-chain fact below was read on 2026-12-03 from
Robinhood Chain mainnet (chain id 4663, `0x1237`) via the public RPC `https://rpc.mainnet.chain.robinhood.com`
with `eth_getCode`, `name()`, `symbol()`, `decimals()`, `totalSupply()` and storage reads.

## Short answer

- **Yes, Robinhood stock tokens exist on mainnet.** 213 tokens have been deployed by one factory
  (`StockFactory`, below) between 2026-05-27 and 2026-11-16. They are named `<Company> • Robinhood Token`
  and use the plain ticker as `symbol()` (TSLA, AAPL, NVDA, SPY ...), all with **18 decimals**.
- **Discovery is on-chain:** every token is announced by a deployment event of the factory. The public
  RPC answers `eth_getLogs` over ranges of up to 10,000,000 blocks, so the whole history takes about 13 calls.
- **They are ordinary transferable ERC-20s at the contract level:** an `eth_call` of `transfer()` from
  real holders (EOAs and contracts) to a fresh address succeeds. Restrictions sit elsewhere (chain-level
  transaction screening, a pause flag and role-gated mint/burn), see below.
- **Prices:** Chainlink publishes per-token feeds on Robinhood Chain (`Robinhood <TICKER> / USD`, 8
  decimals, 24 h heartbeat, 0.5 % deviation). The feed price is **share price x `uiMultiplier()`**, so it
  can be compared with the real exchange price after one multiplication. Live comparison on 2026-12-03:
  every checked token was within ±0.4 % of Yahoo Finance.
- **Liquidity exists:** KyberSwap routes on Robinhood Chain reach the stock tokens (0.01 ETH -> TSLA quoted
  at 0.089 % price impact through `brownfi-v3` / `fermi-prop`; about $424.22 per TSLA against $423.89 on
  Yahoo).

## Contracts (verified on-chain)

| What | Address | Read on-chain |
|---|---|---|
| StockFactory (EIP-1967 proxy) | `0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046` | 163-byte proxy; implementation slot -> `0xee351e53bce6aaf106428358838197c91e36ee0e`; emitted 213 deployment events |
| Stock token beacon | `0xe10b6f6b275de231345c20d14ab812db62151b00` | stored in the EIP-1967 beacon slot of every token checked; `implementation()` -> `0xb35490d6f9163de4f80d88dc75c3516eb64c5ae2` (11,614 bytes) |
| Deployer of TSLA (sender of the factory call) | `0x5516b3451d4d6c9f63353fe7bc9537477ecce000` | tx `0xc4c1c585493272cb137f1039546033e9200c249e82579f77eed26041929e80a8`, block 34767 |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | `symbol()` WETH, 18 decimals, EIP-1967 proxy, `deposit()` succeeds in `eth_call` |

Stock tokens (each a 283-byte beacon proxy pointing at the beacon above, `decimals()` = 18, `paused()` = false):

| Symbol | Token | `name()` | Chainlink feed (`description()`) |
|---|---|---|---|
| TSLA | `0x322F0929c4625eD5bAd873c95208D54E1c003b2d` | Tesla • Robinhood Token | `0x4A1166a659A55625345e9515b32adECea5547C38` (RHTSLA / USD) |
| AAPL | `0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9` | Apple • Robinhood Token | `0x6B22A786bAa607d76728168703a39Ea9C99f2cD0` (Robinhood AAPL / USD) |
| NVDA | `0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC` | NVIDIA • Robinhood Token | `0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15` (RHNVDA / USD) |
| MSFT | `0xe93237C50D904957Cf27E7B1133b510C669c2e74` | Microsoft • Robinhood Token | `0x45C3C877C15E6BA2EBB19eA114Ea508d14C1Af2E` (RHMSFT / USD) |
| SPY | `0x117cc2133c37B721F49dE2A7a74833232B3B4C0C` | SPDR S&P 500 ETF Trust • Robinhood Token | `0x319724394D3A0e3669269846abE664Cd621f9f6A` (RHSPY / USD) |
| AMZN | `0x12f190a9F9d7D37a250758b26824B97CE941bF54` | Amazon • Robinhood Token | feed listed by Chainlink: `0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C` (not read) |
| GOOGL | `0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3` | Alphabet Class A • Robinhood Token | listed: `0xF6f373a037c30F0e5010d854385cA89185AE638b` (not read) |
| META | `0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35` | Meta Platforms • Robinhood Token | listed: `0x7C38C00C30BEe9378381E7B6135d7283356D71b1` (not read) |
| MSTR | `0xec262a75e413fAfD0dF80480274532C79D42da09` | Strategy Inc. • Robinhood Token | listed: `0x396118bdFB181e6240E74D243F266B061c0edc3D` (not read) |
| QCOM | `0x0f17206447090e464C277571124dD2688E48AEA9` | Qualcomm • Robinhood Token | no feed in the Chainlink directory |

The token address for TSLA, AAPL, NVDA, SPY and QCOM was also matched against the factory's deployment
events (same address, same symbol). Feeds marked "not read" come from Chainlink's feed directory and were
not called on-chain; read them before use.

Live values on 2026-12-03 ~19:50 UTC (feed price vs Yahoo Finance `regularMarketPrice`):

| Symbol | Feed | `uiMultiplier()` | Yahoo | Feed vs Yahoo | Feed vs Yahoo x multiplier |
|---|---|---|---|---|---|
| TSLA | 424.1050 | 1.000000 | 423.893 | +0.050 % | +0.050 % |
| AAPL | 345.5820 (updated 14:50 UTC) | 1.001091 | 346.19 | -0.176 % | -0.284 % |
| NVDA | 148.8400 | 1.001882 | 149.13 | -0.194 % | -0.382 % |
| MSFT | 467.9276 | 1.001737 | 467.745 | +0.039 % | -0.134 % |
| SPY | 739.1326 | 1.001718 | 738.035 | +0.149 % | -0.023 % |

The gaps are within the feed's 0.5 % deviation threshold; AAPL's feed had not updated for five hours. The
multiplier-adjusted column is the correct one per Robinhood's docs; a heartbeat of 24 h means staleness
must be checked (`updatedAt`) before trusting a feed during the session.

## How the tokens work

- **Contract:** `Stock.sol` behind an OpenZeppelin-style beacon proxy (all tokens share one implementation,
  upgradeable by whoever controls the beacon). Inherits role-based access control, an oracle pause and
  `ERC20ScaledUIUpgradeable` (ERC-8056 "scaled UI amount"). Storage namespace `erc7201:robinhood.storage.Stock`
  holds a `uid` (readable: `uid()` on TSLA = `0x...cfece3244ea34bb29414dd9488b32d9f`, the same value as the
  indexed topic of its deployment event) and a `paused` flag.
- **Multiplier (corporate actions):** `uiMultiplier()` (1e18-scaled) is shares per token. It changes on
  splits and with reinvested dividends (AAPL 1.001091, QCOM 1.005087 today). `newUIMultiplier()` and
  `effectiveAt()` expose a pending change. Raw `balanceOf` does not change; `balanceOfUI` applies the
  multiplier. Consequence for Leeway: one raw token is worth `price x uiMultiplier`, not `price`.
- **Pause:** `paused()` blocks token operations (`IsPaused()` revert). `oraclePaused()` is an advisory flag
  set around corporate actions while the feed holds its last price; Robinhood says it is not enforced on-chain.
- **Transferability:** permissionless ERC-20 transfers at the contract level (verified by `eth_call` from
  four real TSLA holders, including the Uniswap v4 PoolManager `0x8366a39cc670b4001a1121b8f6a443a643e40951`,
  to a fresh address). Mint and burn are role-gated (Robinhood issues and redeems). Beosin reports a
  chain-level filter (`ArbFilteredTransactionsManager` at `0x...0074`) that screens transactions against a
  hashed restricted-address list; that layer is invisible to `eth_call`, so a simulated transfer can pass
  and the real one still be dropped for a sanctioned sender.
- **Metadata can change:** tokens emit `MetaDataUpdated(name, symbol)`. Two examples read on-chain:
  `0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373` was deployed as `PEACH_DEFI_1` and now reads
  `ANT` / "Anthropic, PBC Class A Common Stock • Robinhood Token"; `0xc93a8c440CEa26D7445dF01729f193b27965099f`
  was deployed as "Roundhill Weekly T-Bill ETF" and now carries the suffix. Always read the current
  `symbol()`; never trust the deployment event's strings alone.
- **Private companies are on the list** (ANT, SPCX "Space Exploration Technologies Corp."). They have no
  public exchange price, so Parity Guard cannot run for them.

## Discovering the full list

1. `eth_getLogs` on `0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046` from block 0 in 10,000,000-block windows.
   The factory emits three topics: `0xbc7cd75a…` (EIP-1967 `Upgraded`, 2x), `0xc7f505b2…` (`Initialized`,
   1x) and the deployment event `0xd9b0c6a1c0de228715ad0fa09f3259686ee84f8cc675e03ef7e47a9cdafa76d6`
   (213x): `topics[1]` = the stock `uid`, data = `(address token, string name, string symbol)`.
2. For each token: `symbol()`, `decimals()`, `paused()`, `uiMultiplier()`, and check that the EIP-1967 beacon
   slot equals `0xe10b6f6b275de231345c20d14ab812db62151b00` (guards against look-alike tokens not from the factory).
3. Feeds: Chainlink's directory JSON `https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json`
   (63 feeds; equity feeds named `Robinhood <T> / USD`, plus some `(24/7)` variants and crypto feeds). Robinhood
   asks integrators to take feed addresses from Chainlink rather than hardcode them, and only a subset of
   tokens have feeds.
4. Robinhood's REST API (`https://api.robinhood.com/rhj/assets`, `/rhj/prices/{symbol}`,
   `/rhj/corporate-actions`) lists assets, multipliers and bid/ask, but it is **geo-blocked** ("blocked due to
   originating from a jurisdiction restricted by US sanctions" from our test location), so Leeway should not
   depend on it.

## Data-source coverage for chain 4663 (checked 2026-12-03)

| Source | Robinhood Chain | Note |
|---|---|---|
| Public RPC | yes | `eth_simulateV1` supported; rate-limits bursts (HTTP 429 "Too Many Requests") |
| GoPlus token security | yes | `/token_security/4663` returns data (LEEWAY, TSLA) |
| GoPlus approval index | no | "Main chain does not exist!" |
| KyberSwap aggregator | yes | slug `robinhood`, state active |
| CoinGecko | platform `robinhood` exists | LEEWAY and WETH have no CoinGecko token price |
| DefiLlama prices | no | no price key for Robinhood Chain tokens (DefiLlama tracks the chain's TVL only) |
| Blockscout API | behind a Cloudflare challenge | not usable server-side |

## Recommendation for a later release

1. **Registry entries, generated, not hand-written.** Add a small script (`server/scripts/robinhood-stocks.mjs`)
   that runs the discovery above and writes `TOKENIZED` entries with `chains: { robinhood: <address> }` and
   issuer `Robinhood`, only for tokens whose beacon slot matches, `paused()` is false, the ticker resolves on
   Yahoo/Nasdaq (drops private companies like ANT and SPCX) and a Chainlink feed exists. Keep the current rule:
   no address enters the registry without an on-chain `symbol()` read. Start with TSLA, AAPL, NVDA and SPY
   (the four tickers Leeway already covers) plus MSFT.
2. **Price source: the Chainlink feed, read on-chain**, not DefiLlama/CoinGecko (neither prices these tokens).
   Add a `feed` field per entry and read `latestRoundData()` + `decimals()` over the Robinhood RPC.
   Parity for Robinhood tokens = `feed / (reference x uiMultiplier) - 1`. Without the multiplier, AAPL would
   look 0.1 % richer than it is today and the error grows with every dividend.
3. **Staleness and pauses:** mark a token `NO_PRICE` when `updatedAt` is older than the heartbeat (24 h) or
   older than ~15 min during the regular session, and `PAUSED` when `oraclePaused()` or `paused()` is true.
   `equity_policy_check` should fail closed on both.
4. **DEX price as a second opinion:** for buys, compare the KyberSwap quote (what the agent would actually
   pay) with the reference too, since the feed is the issuer's mark, not the executable price.
5. **Holdings:** `equityGuard` reads `balanceOf`; for Robinhood tokens multiply by `uiMultiplier()` (or read
   `balanceOfUI`) before valuing a position.
6. **Execution:** keep `robinhood` out of the default `LEEWAY_EXECUTION_CHAINS`. Note in the docs that the
   chain-level screening can drop a transaction that simulated fine.

## Implemented (unreleased, branch `feat/robinhood-equities`)

- **Registry** (`server/src/equities.js`, `ROBINHOOD_STOCKS`): TSLA, AAPL, NVDA, MSFT, SPY as `RHTSLA` … `RHSPY`, issuer
  Robinhood, appended to `TOKENIZED` after xStocks / Ondo (so the default token of a ticker does not change; MSFT has only the
  Robinhood token). Each entry: token address, 18 decimals, beacon `0xe10b…1b00`, feed address, 8 feed decimals, 86400 s heartbeat
  (from Chainlink's directory). Re-verified on-chain on 2026-12-03 ~21:00 UTC: beacon slot, `symbol()`, `name()`, `decimals()`,
  `paused()` = false, `oraclePaused()` = false, feed `description()`, `decimals()` and `latestRoundData()`. AMZN, GOOGL, META, MSTR
  were not added in this round (the script below verifies them; see the diff it printed).
- **Pricing**: `readRobinhoodToken()` reads the beacon slot, `uiMultiplier()`, `paused()`, `oraclePaused()`, feed `decimals()` and
  `latestRoundData()` over the public RPC (sequential per token, one retry on HTTP 429). `robinhoodPrice()` is pure and fails closed:
  `UNVERIFIED` (beacon or feed decimals differ from the registry), `PAUSED` (`paused()` or `oraclePaused()`), `NO_PRICE` (answer ≤ 0,
  `updatedAt` older than the heartbeat or in the future, unreadable). Max age = heartbeat; `LEEWAY_EQ_FEED_MAX_AGE_S` can only tighten
  it. The research suggestion of ~15 min during the session was not adopted: the feeds update on 0.5 % deviation, so a quiet feed is
  hours old during the session (AAPL: 6.5 h on 2026-12-03) while still correct.
- **Parity** = feed / (reference × uiMultiplier) − 1, reference from the existing Yahoo → Nasdaq path, band `LEEWAY_EQ_PARITY_BAND_PCT`.
  In `equity_policy_check` / `execute_swap`, PAUSED, UNVERIFIED, NO_PRICE and NO_REFERENCE are a `fail` (deny) for Robinhood tokens;
  for xStocks / Ondo a missing price is still a `warn` (needs approval), unchanged.
- **Holdings**: `balanceOf` × feed price (the feed already includes the multiplier), reported with `shares_equivalent` = balance ×
  uiMultiplier.
- **Execution**: unchanged opt-in. `execute_swap` finds the token through `findTokenized('robinhood', address)` and applies the guardrails;
  `robinhood` stays out of the default `LEEWAY_EXECUTION_CHAINS`.
- **Maintainer script** `server/scripts/robinhood-stocks.mjs` (`npm run robinhood-stocks`): factory events → candidates → on-chain
  verification (code, beacon, name / symbol / decimals, paused, feed answer and `updatedAt`, reference price, name sanity warning) →
  diff (`ok`, `add`, `changed`, `fails`, `not_from_factory`, `conflict`). Prints registry lines for review, never writes.
  First live run (2026-12-03, after the US close): 213 deployments, 32 verified (those whose deployment symbol has a feed), the 5
  registry entries `ok`, 27 proposed `add` (CLSK, IONQ, ASML, RGTI, RKLB, MSTR, TSM, GME, BABA, EWY, NBIS, USO, AMD, SLV, CRCL, META,
  CRWV, GOOGL, PLTR, INTC, QQQ, AMZN, ORCL, MU, SNDK, COIN, SPCX). Correction to the section above: SPCX now resolves on Yahoo as
  "Space Exploration Technologies Corp." with a feed parity of +0.1 %, so it is no longer a private-company case; ANT still is.
- **Live parity on 2026-12-03 ~21:30 UTC** (after the close, so the reference is the last regular-session price): TSLA −0.169 %,
  AAPL −0.474 % (feed 6.5 h old), NVDA −0.113 %, MSFT +0.001 %, SPY −0.190 %; all `WITHIN_BAND`.
- **Tests**: `server/test/robinhood-stocks.js` (offline on `test/fixtures/robinhood-stocks.json`, plus live read-only checks that skip
  on network failure).

## Sources

- Robinhood Chain docs, oracles and price feeds: https://docs.robinhood.com/chain/oracles-and-price-feeds
- Robinhood Chain docs, Stock Token APIs: https://docs.robinhood.com/chain/stock-token-apis/
- Chainlink feed directory (Robinhood mainnet): https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json
- Chainlink changelog, Data Feeds on Robinhood Chain mainnet: https://dev.chain.link/changelog/data-feeds-expands-to-robinhood-chain-mainnet
- Quicknode guide, reading stock token data: https://www.quicknode.com/guides/robinhood/read-stock-tokens-data-onchain
- Beosin, Stock.sol code analysis: https://beosin.com/resources/robinhood-chain-stock-token-practice-code-analysis-on-token-contract-and-blockchain-protocol
- SQD, tokenized stocks on Robinhood Chain: https://sqd.dev/learn/robinhood-tokenized-stocks/
- Envio, indexing tokenized assets on Robinhood Chain: https://docs.envio.dev/blog/index-robinhood-chain-data
- GoPlus supported chains: https://api.gopluslabs.io/api/v1/supported_chains
- KyberSwap supported chains: https://common-service.kyberswap.com/api/v1/aggregator/supported-chains
- CoinGecko asset platforms: https://api.coingecko.com/api/v3/asset_platforms
