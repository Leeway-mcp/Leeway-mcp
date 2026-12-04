# 19 · Leeway now supports Robinhood Chain (server, merged to main Dec 3)

Creatives:
- creatives/robinhood-chain/leeway-robinhood-chain.png (static 16:9, 3200x1800): real scan_token and swap_quote output for $LEEWAY on robinhood, chain badge, tool status matrix, "next: tokenized stocks under Parity Guard" research strip
- creatives/robinhood-chain/leeway-robinhood-chain-16x9.mp4 (motion 16:9, 1920x1080, 15 s, synthesized sound): split-flap departures board

Tone: corporate infrastructure, measured, specific. No arrows, no emoji bullets in X copy.
Status: the release is on main, not on npm yet (npm has 0.7.0). Say "in the repo / next release", never "npx today", until a version with chain 4663 is published.

## X · long (Premium)
```
Leeway now supports Robinhood Chain.

Chain 4663 is merged into the main branch of the Leeway MCP server and ships with the next npm release. An agent connected to Leeway can now read, assess and price activity on Robinhood Chain under the same policy engine that governs every other network we support.

What works on Robinhood Chain:

Balances and gas, with gas priced in ETH.
Token risk scans through GoPlus Security, which covers chain 4663. Where GoPlus has no data, a limited on-chain scan reads bytecode, ERC-20 metadata, owner() and proxy slots, labels itself as limited and never assigns a score.
Swap quotes routed through KyberSwap, with price impact, gas share, token risk and the policy decision in a single response.
Pre-sign simulation with eth_simulateV1 on Robinhood Chain's public RPC.
policy_check on every proposed spend.

Execution is off by default. Like every mainnet, Robinhood Chain signs nothing until the owner opts in explicitly with LEEWAY_EXECUTION_CHAINS=robinhood.

We are equally clear about the gaps. The GoPlus approval index does not cover 4663 yet, so list_allowances reads only the token and spender pairs it is given. DefiLlama has no price index for Robinhood Chain tokens. x402 payments remain on Base.

What we are researching next: the tokenized equities issued on Robinhood Chain. Our research documents 213 stock tokens deployed by a single StockFactory contract, with Chainlink price feeds published on-chain. Before any of them enter Parity Guard, the price check will account for each token's uiMultiplier, the on-chain share ratio that changes with splits and reinvested dividends. This is research, not a shipped feature.

You can scan $LEEWAY on Robinhood Chain in the playground today.

leeway.icu
github.com/Leeway-mcp/Leeway-mcp
```

## X · short (no Premium) · 274 / 280 (link counted as 23)
```
Leeway now supports Robinhood Chain (4663).

Balances, gas, GoPlus token scans, KyberSwap quotes and eth_simulateV1 pre-sign simulation, all under the policy engine. Execution stays off until the owner opts in.

On main now, in the next npm release.

leeway.icu
```

## Reply 1 (playground + real output)
```
Try it without installing anything. The playground at leeway.icu has a "LEEWAY · Robinhood" preset that runs scan_token for $LEEWAY on chain 4663.

The output in the image is unedited: risk score 22/100, "No major red flags found", 0% buy and sell tax, and both flags the scan raises, including the 60.1% held by the top 10 holders. We publish the flags on our own token too.
```

## Reply 2 (what comes next)
```
Next, in research: tokenized equities on Robinhood Chain.

Each stock token reports a uiMultiplier, the shares represented by one token, which moves with splits and reinvested dividends. Parity on these tokens has to be measured as feed ÷ (reference × uiMultiplier) − 1. Without it, AAPL would read about 0.1% rich today, and the error grows with every dividend.

Our rule stays the same: no address enters the registry without an on-chain read.
```

## Telegram (RU)
```
<b>Leeway поддерживает Robinhood Chain</b>

Сеть 4663 добавлена в основную ветку MCP-сервера Leeway и войдёт в следующий релиз в npm. Агент, подключённый к Leeway, теперь читает данные, оценивает риски и получает котировки в Robinhood Chain под контролем того же движка политик, что и во всех остальных поддерживаемых сетях.

Что работает в Robinhood Chain:

• балансы и газ (газ оплачивается в ETH);
• проверка токенов через GoPlus Security, которая покрывает сеть 4663; если у GoPlus нет данных, выполняется ограниченная ончейн-проверка: байткод, метаданные ERC-20, owner() и слоты прокси, с явной пометкой limited и без итоговой оценки;
• котировки свопов через KyberSwap: влияние на цену, доля газа, риск токена и решение политики в одном ответе;
• симуляция транзакции до подписи через eth_simulateV1 на публичном RPC сети;
• policy_check для каждой предполагаемой траты.

Исполнение по умолчанию выключено. Как и в любой основной сети, Leeway ничего не подписывает в Robinhood Chain, пока владелец явно не включит её: LEEWAY_EXECUTION_CHAINS=robinhood.

Ограничения мы называем прямо. Индекс разрешений GoPlus пока не покрывает 4663, поэтому list_allowances проверяет только переданные пары токен/спендер. У DefiLlama нет цен для токенов Robinhood Chain. Платежи x402 по-прежнему работают только в Base.

Следующий шаг, пока на стадии исследования: токенизированные акции в Robinhood Chain. Мы задокументировали 213 токенов акций, выпущенных одним контрактом StockFactory, и ценовые фиды Chainlink в сети. Прежде чем они попадут под Parity Guard, проверка паритета будет учитывать uiMultiplier каждого токена: долю акции, которая меняется при сплитах и реинвестировании дивидендов. Это исследование, а не выпущенная функция.

Проверить $LEEWAY в Robinhood Chain можно уже сейчас: пресет «LEEWAY · Robinhood» в плейграунде на сайте.

🌐 leeway.icu
```

## Caveats
- Release status: on main, not on npm (npm versions: 0.0.0-stage, 0.7.0, checked Dec 3). Update the short post and drop "next npm release" once the version with chain 4663 is published.
- The scan_token and swap_quote values in the creatives were captured live on Dec 3, 2026 (holders, quote amounts and USD values move). The creative labels them "live output · 3 Dec 2026".
- The poster and Reply 1 show $LEEWAY's own GoPlus flags (top 10 holders own 60.1%, 0% LP locked) and the motion pass shows them too. That is the honest output; remove Reply 1's last sentence if the owner prefers not to draw attention to it.
- The playground preset is in site/js/playground.js on main. Confirm leeway.icu has pulled it before posting Reply 1.
- The tokenized-stock rows (addresses, uiMultiplier values) come from research dated Dec 3. They are labelled "research, not shipped" everywhere.
- No Robinhood logo or brand marks are used. The chain is referred to by name only.

## Claims and sources (repo: leeway-mcp, main)
| Claim | Source |
|---|---|
| Robinhood Chain supported as chain `robinhood`, chain ID 4663, gas in ETH | server/src/data.js (CHAINS.robinhood: id 4663, symbol ETH); CHANGELOG.md Server · Unreleased |
| Merged to main, not on npm yet | git log (4f8fae0 Merge branch 'feat/robinhood-chain'); `npm view leeway-mcp versions` = 0.0.0-stage, 0.7.0; server/package.json 0.7.1 |
| get_balance, get_gas, scan_token, swap_quote (KyberSwap), simulate_tx (eth_simulateV1 on public RPC) | CHANGELOG.md Server · Unreleased; server/test/robinhood.js live checks |
| GoPlus covers 4663 | CHANGELOG.md; docs/research/robinhood-chain-equities.md (data-source table) |
| Limited on-chain scan: bytecode, ERC-20 metadata, totalSupply, owner(), EIP-1967 slots, `limited: true`, `risk_score: null` | CHANGELOG.md; server/test/robinhood.js (limited scan checks) |
| swap_quote returns price impact, gas share, token risk, policy decision | server/src/tools.js (swap_quote description); live output Dec 3 |
| policy_check on every spend | server/src/tools.js (policy_check: "Agents MUST call this before moving funds") |
| Execution off unless LEEWAY_EXECUTION_CHAINS=robinhood, like every mainnet | server/src/wallet.js (default 'base-sepolia', assertCanExecute message); server/test/robinhood.js; CHANGELOG.md |
| list_allowances limited: GoPlus approval index lacks 4663, reads only the pairs passed | CHANGELOG.md; server/test/robinhood.js |
| DefiLlama has no price index for Robinhood Chain tokens | CHANGELOG.md; docs/research/robinhood-chain-equities.md |
| x402 payments on Base only | server/src/tools.js (x402_pay: "pays it in USDC on Base / Base Sepolia") |
| Docs list Robinhood Chain among chains | site/docs.html (Chains line, chain enum) |
| Playground "LEEWAY · Robinhood" preset | site/js/playground.js (presets) |
| $LEEWAY scan: risk 22/100, "No major red flags found", 124 holders, supply 1000000000, top 10 hold 60.1%, 0% LP locked, 0% taxes, source GoPlus | live scan_token run against main, Dec 3 2026 (server/src/tools.js via MCP stdio client) |
| swap_quote 0.01 ETH for LEEWAY: NEEDS_APPROVAL, "owner requires approval for non-micro spends", KyberSwap via uniswap-v4-fee, $16.05 in, 1,123,748 LEEWAY out, grantScope kyberswap:robinhood:0xeeee…eeee | live swap_quote run against main, Dec 3 2026 (default policy, no wallet) |
| 213 stock tokens from one StockFactory; Chainlink feeds on-chain | docs/research/robinhood-chain-equities.md (Short answer, Contracts) |
| TSLA 0x322F…3b2d, AAPL 0xaF3D…93f9, NVDA 0xd060…9EEC, MSFT 0xe932…2e74, SPY 0x117c…4C0C; uiMultiplier 1.000000 / 1.001091 / 1.001882 / 1.001737 / 1.001718 | docs/research/robinhood-chain-equities.md (stock token table, live values Dec 3) |
| Parity = feed ÷ (reference × uiMultiplier) − 1; AAPL about 0.1% rich without it | docs/research/robinhood-chain-equities.md (Recommendation 2) |
| uiMultiplier changes with splits and reinvested dividends | docs/research/robinhood-chain-equities.md (How the tokens work) |
| No address enters the registry without an on-chain read | docs/research/robinhood-chain-equities.md (Recommendation 1: "Keep the current rule: no address enters the registry without an on-chain symbol() read") |
| Parity Guard is an existing Leeway feature | CHANGELOG.md 0.5.0 (Equity guardrails: Parity Guard per token) |
