# 22 · Welcome aboard: crew boarding pass for new members (Telegram welcome, pinned post, X intro)

Creatives:
- creatives/welcome/leeway-welcome-16x9.png (static 16:9, 3200x1800): ivory boarding pass on a night-sea background. Main body: "Welcome aboard.", tagline, what Leeway is, pass fields (Board with `npx -y leeway-mcp`, Cargo 25 MCP tools, License MIT, Guard Chrome · Firefox, Token $LEEWAY, Port Pons · Robinhood Chain, full contract, Burned 33.7M · 3.37%), a barcode generated from the contract address, a crew stamp. Stub: "Start here" checklist of five steps, plus web, X, Telegram and GitHub links
- creatives/welcome/leeway-welcome-1x1.png (static 1:1, 2160x2160): same pass laid out vertically for Telegram (stub under a horizontal perforation)
- creatives/welcome/leeway-welcome-4x5.png (static 4:5, 2160x2700): vertical pass with the outer chrome (logo, "Crew manifest · New member" chip, safety footer) for feeds
- v2 (burn field as of 3 Dec 2026 22:46 UTC, block 129,347,645: Burned 33.7M · 3.37%, 7 burns): creatives/welcome/leeway-welcome-16x9-v2.png, leeway-welcome-1x1-v2.png, leeway-welcome-4x5-v2.png. Post these; the files above are the 6-burn v1
- Source: creatives/welcome/welcome.js (content + barcode + stamp), welcome.css (three layouts), welcome-16x9.html / welcome-1x1.html / welcome-4x5.html. Re-render: `node shot2x.mjs welcome-<f>.html leeway-welcome-<f>.png <w> <h>`

Style family: physical object (paper boarding pass, light ivory on dark), new for the account. Every other static so far is a dark panel with a left headline and right UI.

Tone: serious, corporate, welcoming. No prices, no promises, no dates. No arrow bullets; no emoji bullets in X copy. Telegram uses a few emoji as section marks only.

Usage:
- Telegram: post the 1:1 with the caption below, then pin it. The same text works as the welcome message for new chat members (bot or manual).
- X: pin the 16:9 (or the 4:5 for a taller feed card) with the long intro; use the short one if the account has no Premium.

## Telegram · English (HTML parse mode)
```html
⛵ <b>Welcome aboard Leeway.</b>

<i>Give your agents leeway, not a private key.</i>

Leeway is open-source guardrails for AI agents that touch money. <b>Leeway MCP</b> is a Model Context Protocol server with 25 tools: every spend is simulated first, checked against limits enforced in code and sent to a human in Telegram when it matters. <b>Leeway Guard</b> is a browser extension that shows what a transaction or signature will really do before your wallet opens. MIT licensed.

<b>Start here</b>
1. Read the docs: <a href="https://leeway.icu/docs.html">leeway.icu/docs</a>
2. Try the playground: <a href="https://leeway.icu/#playground">leeway.icu/#playground</a>
3. Install Leeway Guard: <a href="https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon">Chrome</a> · <a href="https://addons.mozilla.org/en-US/firefox/addon/leeway-guard/">Firefox</a>
4. Check the burn ledger: <a href="https://leeway.icu/#burns">leeway.icu/#burns</a>
5. Follow the roadmap: <a href="https://leeway.icu/#roadmap">leeway.icu/#roadmap</a>

🛠 Run it: <code>npx -y leeway-mcp</code> (starts read-only)
🔥 $LEEWAY on <a href="https://ponsfamily.com/launchpad/0x5be29ba60b02e87e50c50b7a75b28cba204ab986">Pons</a> · Robinhood Chain. 33.7M (3.37% of supply) sent to the dead address so far.
Official contract: <code>0x5be29ba60b02e87e50c50b7a75b28cba204ab986</code>

<a href="https://leeway.icu">Website</a> · <a href="https://x.com/Leewayicu">X</a> · <a href="https://github.com/Leeway-mcp/Leeway-mcp">GitHub</a>

🛡 The team never DMs first and never asks for seed phrases or private keys. Not financial advice.
```

## Telegram · Russian (HTML parse mode)
```html
⛵ <b>Добро пожаловать на борт Leeway.</b>

<i>Give your agents leeway, not a private key.</i>

Leeway — open-source защита для ИИ-агентов, которые работают с деньгами. <b>Leeway MCP</b> — сервер Model Context Protocol с 25 инструментами: каждая трата сначала симулируется, проверяется лимитами, зашитыми в код, и при необходимости уходит на подтверждение человеку в Telegram. <b>Leeway Guard</b> — расширение для браузера, которое показывает, что на самом деле сделает транзакция или подпись, ещё до открытия кошелька. Лицензия MIT.

<b>С чего начать</b>
1. Документация: <a href="https://leeway.icu/docs.html">leeway.icu/docs</a>
2. Песочница: <a href="https://leeway.icu/#playground">leeway.icu/#playground</a>
3. Установите Leeway Guard: <a href="https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon">Chrome</a> · <a href="https://addons.mozilla.org/en-US/firefox/addon/leeway-guard/">Firefox</a>
4. Журнал сжиганий: <a href="https://leeway.icu/#burns">leeway.icu/#burns</a>
5. Дорожная карта: <a href="https://leeway.icu/#roadmap">leeway.icu/#roadmap</a>

🛠 Запуск: <code>npx -y leeway-mcp</code> (стартует в режиме только чтения)
🔥 $LEEWAY на <a href="https://ponsfamily.com/launchpad/0x5be29ba60b02e87e50c50b7a75b28cba204ab986">Pons</a> · Robinhood Chain. На dead-адрес уже отправлено 33,7 млн (3,37% предложения).
Официальный контракт: <code>0x5be29ba60b02e87e50c50b7a75b28cba204ab986</code>

<a href="https://leeway.icu">Сайт</a> · <a href="https://x.com/Leewayicu">X</a> · <a href="https://github.com/Leeway-mcp/Leeway-mcp">GitHub</a>

🛡 Команда никогда не пишет первой и никогда не просит сид-фразы или приватные ключи. Не является финансовой рекомендацией.
```

## X · long (Premium, pinned intro)
```
Welcome aboard Leeway.

Give your agents leeway, not a private key.

Leeway is open-source guardrails for AI agents that touch money. Two products, one engine:

Leeway MCP: a Model Context Protocol server for Claude, Cursor and any agent, with 25 tools. Every spend is simulated first, checked against limits enforced in code, and sent to a human in Telegram when it matters. The model never sees a private key.

Leeway Guard: a browser extension for Chrome and Firefox that shows what a transaction or signature will really do before your wallet opens.

Both are MIT licensed. Run the server with npx -y leeway-mcp; it starts read-only.

Start here:
1. Read the docs: leeway.icu/docs.html
2. Try the playground: leeway.icu/#playground
3. Install Leeway Guard: leeway.icu/#guard
4. Check the burn ledger: leeway.icu/#burns
5. Follow the roadmap: leeway.icu/#roadmap

$LEEWAY trades on Pons, Robinhood Chain. 33.7M tokens, 3.37% of supply, have been sent to the dead address, each burn verifiable on chain.
Official contract: 0x5be29ba60b02e87e50c50b7a75b28cba204ab986

Code: github.com/Leeway-mcp/Leeway-mcp
Community: t.me/leewaymcp

We never DM first and never ask for keys.
```

## X · short (no Premium) · 274 / 280 (link counted as 23)
```
Welcome aboard Leeway.

Open-source guardrails for AI agents that touch money: an MCP server with 25 tools and Leeway Guard for Chrome and Firefox. MIT.

Start here: docs, playground, Guard, burns, roadmap.
leeway.icu

Give your agents leeway, not a private key.
```

Alt text (all three images): "A cream boarding pass titled 'Welcome aboard.' with the Leeway sail mark. Fields list: board with npx -y leeway-mcp, 25 MCP tools, MIT license, Guard on Chrome and Firefox, $LEEWAY on Pons, Robinhood Chain, the contract address and 33.7M burned (3.37%). The stub lists five first steps: read the docs, try the playground, install Leeway Guard, check the burn ledger, follow the roadmap, with links to leeway.icu, @Leewayicu, t.me/leewaymcp and GitHub."

Caveats: the burn figure is as of 3 Dec 2026 22:46 UTC (snapshot head block 129,347,645; site/token/burns.json and community/burns/snapshot.mjs: 7 burns, 33,719,772.8432 LEEWAY, 3.37%); use the `-v2` images (leeway-welcome-16x9-v2.png, leeway-welcome-1x1-v2.png, leeway-welcome-4x5-v2.png), the v1 images show the old 6-burn 29.2M · 2.92% figure. Refresh the pass and copy if more burns land. "25 tools" is the README count; the npm build at 0.7.2 may differ from `main` (0.7.3 is in `main`, ROADMAP "Where we are"). Guard 0.3 is in code with the store update pending, so the copy says only "Chrome and Firefox", not a version.

## Claims → source
| Claim | Source |
|---|---|
| "Give your agents leeway, not a private key." | docs/twitter/BRAND_KIT.md (main tagline); README.md hero alt text |
| Open-source guardrails for AI agents that touch money; simulated first, limits in code, human in Telegram; model never sees a private key | README.md, intro paragraph |
| Leeway MCP: MCP server for Claude, Cursor and any agent, 25 tools | README.md, products table |
| Leeway Guard: shows what a transaction or signature will do before MetaMask or Rabby opens; "See what you sign." | README.md, products table |
| Guard on Chrome and Firefox (store links) | README.md, Leeway Guard "Install" line; site/index.html JSON-LD installUrl |
| MIT license | README.md, License section; badge |
| `npx -y leeway-mcp`, starts read-only | README.md, Install section; docs/ROADMAP.md "Where we are" |
| Docs, playground, guard, burns, roadmap URLs | README.md links (leeway.icu/docs.html); site/index.html section ids `playground`, `guard`, `burns`, `roadmap` |
| $LEEWAY on Pons (Robinhood Chain), official contract 0x5be29ba60b02e87e50c50b7a75b28cba204ab986 | README.md, License section and Roadmap phase 5; site/token/burns.json `token` |
| Chain 4663 | site/token/burns.json `chainId` |
| Supply 1,000,000,000 | site/token/burns.json `totalSupply` (1e27 wei, 18 decimals) |
| 33.7M burned, 3.37%, 7 burns, sent to 0x…dEaD (as of 3 Dec 2026 22:46 UTC, block 129,347,645) | site/token/burns.json `burned` (33,719,772.8432), `burnedBps` 337, `count` 7, `deadAddress` |
| X @Leewayicu, Telegram t.me/leewaymcp, GitHub Leeway-mcp/Leeway-mcp | README.md, Community section and badges |
| Team never DMs first, never asks for seed phrases or private keys; not financial advice | README.md, security notes and License section |
