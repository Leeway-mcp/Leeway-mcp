# 23 · December update: the community chat is open (+ six updates)

Creative (motion, VO): creatives/update-dec/leeway-update-dec-16x9-vo.mp4 (1920x1080, 30 fps, 34.5 s, English voice-over, -16 LUFS)
Creative (motion, no VO): creatives/update-dec/leeway-update-dec-16x9-quiet.mp4 (same picture, music and sound design only)
Captions: creatives/update-dec/leeway-update-dec-16x9-vo.srt
Poster: creatives/update-dec/leeway-update-dec-poster.png (16:9, 3200x1800)
Sources: creatives/update-dec/update-motion.html, update-audio.py, update-vo.py, gen-data.mjs, update-vo-script.md
Tone: corporate infrastructure, measured, specific. No arrows, no emoji bullets in X copy.

Community chat link (from the owner, 4 Dec): https://t.me/+j7N96cmnZ24yMGQ1. Announcements channel: t.me/leewaymcp. The video shows both (chat as "Chat · t.me/+j7N96cmnZ24yMGQ1", channel as "News · t.me/leewaymcp") and the VO says "Join our Telegram community."

Burn figures as of 4 Dec 2026, 01:34 UTC (head block 129,444,961): 37,589,624.587 $LEEWAY, 3.75% of supply, 8 burns. Re-run `node community/burns/snapshot.mjs` before posting. If the numbers changed, update the copy (the video shows the numbers from that snapshot).

## X · long (Premium)
The Leeway community chat is open.

Leeway is an open-source MCP server that gives AI agents a wallet with limits, plus Leeway Guard, a browser extension that shows what you sign. Starting today, the people who build with it and hold it have a place to talk.

Chat: https://t.me/+j7N96cmnZ24yMGQ1
Channel: t.me/leewaymcp

What else shipped or is on its way:

Security. 0.7.2 is on npm. Any token allowance an agent would grant now needs owner approval, whatever its size, and no micro-payment rule or spend grant covers it. With an owner key, an approval counts only if the owner signed it. Approved requests expire if they are not used. Further hardening lands in the next release.

Robinhood stock tokens, next release. TSLA, AAPL, NVDA, MSFT and SPY on Robinhood Chain join the equity tools under Parity Guard. Prices come from Chainlink feeds read on chain and adjusted for each token's multiplier. A paused token, a stale feed or a missing reference price is a deny.

One-click installs, live on the site. Add to Cursor, install in VS Code, or one command for Claude Code. Read-only by default.

Live burn ledger. 37,589,624 $LEEWAY burned so far, 3.75% of the supply, in eight transfers to the dead address. The ledger on leeway.icu reads them from the chain.

Coming soon: activity seasons with a verifiable leaderboard, bounties paid in $LEEWAY for GitHub contributions, and a holder-gated chat. Amounts and dates come with the announcement.

Leeway Guard 0.3.2 is rolling out to the stores. A network error now reads "Could not check", never "Will fail".

npx -y leeway-mcp
leeway.icu

## X · short (no Premium) · 277 characters with each link counted as 23
The Leeway community chat is open: https://t.me/+j7N96cmnZ24yMGQ1

Also: 0.7.2 on npm, token approvals always need a human. Next release: Robinhood stock tokens under Parity Guard. One-click installs, a live burn ledger, Guard 0.3.2 rolling out to the stores.

leeway.icu

## Reply 1 · security
Running 0.7.0 or 0.7.1? Take 0.7.2. Token allowances (approve, permit, Permit2, setApprovalForAll) always go to the owner. With an owner key, approvals must be signed by the owner, and approved requests expire (15 min by default). Details follow in a security advisory.

## Reply 2 · Robinhood stocks
How Parity Guard prices a Robinhood stock token: Chainlink feed / (reference × uiMultiplier) − 1, checked against a band. PAUSED, NO_PRICE, UNVERIFIED and NO_REFERENCE all deny. Execution stays off unless the owner opts in. Ships with the next npm release.

## Reply 3 · community
Coming for the community: seasons scored only on activity anyone can verify, $LEEWAY bounties for resolving selected GitHub issues (amount fixed before work starts, paid on chain), and a holders chat checked against public chain data. Updates: t.me/leewaymcp

## Telegram (RU)
<b>Чат сообщества Leeway открыт</b>

Leeway: открытый MCP-сервер, который даёт ИИ-агентам кошелёк с лимитами, и браузерное расширение Leeway Guard, которое показывает, что вы подписываете. Теперь у тех, кто строит на Leeway и держит $LEEWAY, есть место для общения.

💬 Чат: https://t.me/+j7N96cmnZ24yMGQ1
📣 Канал: t.me/leewaymcp

<b>Что ещё нового</b>

<b>Безопасность.</b> Версия 0.7.2 уже в npm. Любое разрешение на токены (allowance), которое агент собирается выдать, теперь требует подтверждения владельца, независимо от суммы; его не покрывает ни правило микроплатежей, ни грант. С ключом владельца подтверждение засчитывается, только если оно подписано владельцем. Неиспользованные подтверждения истекают. В следующем релизе будет дополнительное усиление защиты.

<b>Акции Robinhood: в следующем релизе.</b> Токены TSLA, AAPL, NVDA, MSFT и SPY в Robinhood Chain появятся в инструментах для акций под защитой Parity Guard. Цены берутся из фидов Chainlink прямо из блокчейна с поправкой на мультипликатор токена. Приостановленный токен, устаревший фид или отсутствие эталонной цены означают отказ.

<b>Установка в один клик</b> уже на сайте: Cursor, VS Code и одна команда для Claude Code. По умолчанию только чтение.

<b>Журнал сжиганий в реальном времени.</b> Сожжено 37 589 624 $LEEWAY (3,75% предложения) в восьми переводах на адрес 0x…dEaD. Журнал на leeway.icu читает их прямо из блокчейна.

<b>Скоро:</b> сезоны активности с проверяемым рейтингом, баунти в $LEEWAY за вклад на GitHub и чат для держателей. Суммы и даты объявим отдельно.

<b>Leeway Guard 0.3.2</b> выходит в магазинах расширений. Сетевая ошибка теперь показывается как «Не удалось проверить», а не «Транзакция не пройдёт».

<code>npx -y leeway-mcp</code>
🌐 leeway.icu

## Caveats
- **Chat link:** https://t.me/+j7N96cmnZ24yMGQ1 is an invite link from the owner. If it is revoked or regenerated, the video (hero chip and lockup) and the copy must be updated.
- The short post is 277 characters with the chat link and leeway.icu counted as 23 each.
- Owner signing applies when the owner key is set up (`leeway-mcp owner-key init`). Without one, behaviour is unchanged and `doctor` warns. The copy says "with an owner key". The video card shortens this to "Approvals are signed by the owner key".
- The follow-up security release is described only as "further hardening in the next release". No version number or details.
- Robinhood stock tokens (0.7.3) are in main but not on npm (npm latest = 0.7.2, checked 4 Dec). The video and copy label them "next release".
- One-click installs are on the live site (index `#install`). The Claude Desktop `.mcpb` bundle is "coming with the next release" on the site, so it is not mentioned.
- Guard 0.3.2: "rolling out to the stores" only. No claim that it is live in the store yet. The Russian verdict names in the Telegram copy are translations, not the extension's UI strings (the UI is English).
- Community mechanics: no amounts, minimums or dates (config files hold placeholders). Bounties: "for GitHub contributions" = PRs that resolve selected issues.
- The video's terminal line `approve(spender, 25 USDC)` is labelled "EXAMPLE". "15 min" is the default (`LEEWAY_APPROVAL_USE_MIN` defaults to `LEEWAY_APPROVAL_TTL_MIN`, 15 minutes).
- The researcher is not tagged (the owner did not ask for it; CHANGELOG.md credits them by handle). Add a thank-you in Reply 1 if the owner wants one.
- The chat card in the video ("Questions · Builds · Feedback · Releases", "Message the crew…") is a stylized illustration, not a screenshot of the real chat.

## Facts table (claim, source)
| Claim | Source |
|---|---|
| Community chat open at https://t.me/+j7N96cmnZ24yMGQ1 | Owner (via coordinator, 4 Dec) |
| Channel t.me/leewaymcp | site/*.html (27 links), README |
| Leeway = open-source MCP server, wallet with limits; Leeway Guard shows what you sign | README; site/index.html hero; BRAND_KIT.md "See what you sign." |
| 0.7.2 on npm | `npm view leeway-mcp` 4 Dec 2026: latest 0.7.2 (published 2026-12-03 22:02 UTC) |
| Any allowance or operator right needs owner approval whatever its size; no micro-allowance or spend grant covers it | CHANGELOG.md 0.7.2 "Token approvals now always need a human" |
| approve / increaseAllowance / permit / Permit2 / setApprovalForAll covered | CHANGELOG.md 0.7.2 (same bullet) |
| With an owner key, approvals count only if signed by the owner (CLI or attested Telegram button) | CHANGELOG.md 0.7.2 "Owner approval key" |
| Approved requests expire; default 15 min | CHANGELOG.md 0.7.2 "Approved approvals expire" (`LEEWAY_APPROVAL_USE_MIN`, default `LEEWAY_APPROVAL_TTL_MIN` 15 min) |
| Upgrade recommended for 0.7.0 / 0.7.1; reported by a researcher; advisory to follow | CHANGELOG.md 0.7.2 header |
| Further hardening in the next release | Owner brief; CREATIVE_BACKLOG.md #2 (no details until npm) |
| RHTSLA, RHAAPL, RHNVDA, RHMSFT, RHSPY on Robinhood Chain, Chainlink `Robinhood <T> / USD` feeds | CHANGELOG.md 0.7.3 bullet 1 |
| parity = feed / (reference × uiMultiplier) − 1; PAUSED, NO_PRICE, UNVERIFIED, NO_REFERENCE deny | CHANGELOG.md 0.7.3 "Pricing" |
| Execution into Robinhood tokens needs `LEEWAY_EXECUTION_CHAINS=robinhood` | CHANGELOG.md 0.7.3 bullet 3 |
| 0.7.3 in main, not on npm ("next release") | git log main f9226ed "Leeway 0.7.3 …"; npm latest 0.7.2 |
| One-click: Add to Cursor deeplink, VS Code / Insiders links, `claude mcp add leeway -- npx -y leeway-mcp`; read-only by default | CHANGELOG.md 0.7.3 "One-click install"; site/index.html `#install` (data-install-link cursor, vscode, vscode-insiders; Claude Code command with LEEWAY_EXECUTION=off) |
| Cursor badge art | site/assets/badges/cursor-install-dark.svg (copied unchanged) |
| 37,589,624.587 $LEEWAY burned, 3.75% of 1,000,000,000, 8 burns, to 0x…dEaD on Robinhood Chain | `node community/burns/snapshot.mjs --out …` run 4 Dec 2026 (updatedAt 2026-12-04T01:34:51Z, head block 129,444,961); creatives/update-dec/update-data.js |
| Live burn ledger on leeway.icu | site/token/burns.json + site rendering (CREATIVE_BACKLOG.md #15 "live") |
| Activity seasons, verifiable leaderboard | site/leaderboard.html (Season 1, "Bot opens soon"); community/quests |
| Bounties in $LEEWAY for PRs resolving selected issues, amount fixed before work, paid on chain | community/bounties/README.md |
| Holder-gated chat, access checked against public chain data | community/holders/README.md |
| Guard 0.3.2: network errors are "Could not check", never "Will fail"; unchecked transaction never treated as safe | CHANGELOG.md Leeway Guard 0.3.2; extension/manifest.json version 0.3.2 |
| Guard 0.3.2 store review pending ("rolling out") | CREATIVE_BACKLOG.md #5; owner brief |
| Guard verdict names: Looks safe, Review carefully, Do not sign, Will fail, Could not check | CHANGELOG.md Guard 0.3.2 bullet 3 |
| "Give your agents leeway, not a private key." | BRAND_KIT.md "Lines we use" |
