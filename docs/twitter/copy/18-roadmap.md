# 18 · What we're building next (public roadmap, Dec 3)

> **VO version (Dec 3, v2).** `creatives/roadmap/leeway-roadmap-16x9-vo.mp4` (1920x1080, 43.3 s): same creative with a premium English voice-over (Microsoft neural voice en-US-AndrewMultilingualNeural via edge-tts), music about 9 dB quieter and ducked under the voice, a new $LEEWAY burn beat before the lockup, mix at -16 LUFS. Scenes are held longer so every VO line lands on its scene. Captions for X: `leeway-roadmap-16x9-vo.srt`. No-VO cut for caption viewers: `leeway-roadmap-16x9-quiet.mp4` (same timeline, quieter music; the .srt fits it too). Script and timings: `creatives/roadmap/roadmap-vo-script.md`. Poster with the burn strip: `leeway-roadmap-v2.png` (6-burn figures); updated 7-burn poster: `leeway-roadmap-v3.png`. The VO video's burn beat still shows the earlier figures and was not re-rendered. The original 23 s mp4 and png stay unchanged.

Creative (static): creatives/roadmap/leeway-roadmap.png (16:9, 3200x1800); v2 with the $LEEWAY burn strip: creatives/roadmap/leeway-roadmap-v2.png; v3 with burn figures as of 3 Dec 2026 22:46 UTC (7 burns, 33,719,772, 3.37%): creatives/roadmap/leeway-roadmap-v3.png
Creative (motion): creatives/roadmap/leeway-roadmap-16x9.mp4 (1920x1080, 23 s, synthesized sound)
Sources: creatives/roadmap/roadmap.html, roadmap-motion.html, roadmap-audio.py
Tone: corporate infrastructure, measured, specific. No arrows, no emoji bullets in X copy.
Post after the roadmap commit (branch `docs/roadmap-q1`, 2db2624) is merged and pushed, so the ROADMAP.md link resolves.

## X · long (Premium)
What we're building next.

Leeway gives AI agents a wallet with limits. Today those limits are enforced by the Leeway server on itself. The next releases change where enforcement lives, and what the agent is allowed to touch.

Now: 0.7.2, security hardening of approval paths. A request that grants a token allowance will always need a human decision; no grant or automatic rule will cover it. Approvals will be signed by the owner, so an agent running on the same machine cannot approve its own request. Approved requests will expire if they are not used.

Next: 0.8, on-chain enforcement. We are building on Coinbase Spend Permissions rather than writing our own session-key module. The contract is audited and already deployed on Base and Base Sepolia, and we verified that deployment with read-only calls. The owner's wallet holds the funds and signs one readable EIP-712 permission: token, allowance, period, start and end. The agent key is only the spender, never an owner of that wallet. If the server or the agent key is compromised, the contract still refuses anything above the allowance for the period. The first release enforces the amount; recipient pinning follows later. All existing off-chain policy keeps running on top.

Also next: tokenized Robinhood stocks in the equities tools. The research is done. Prices will come from Chainlink reference feeds read on chain, adjusted for each token's multiplier, and Parity Guard will fail closed on a stale feed or a paused token.

Then, after 0.8: one-click installs for Cursor, VS Code and Claude Desktop, listings in the official MCP Registry and on Smithery, and a first external security audit of the policy engine, execution gate and Guard.

In parallel we are preparing activity seasons with a public leaderboard, scored only on activity anyone can verify.

Already burned: 33,719,772 $LEEWAY, 3.37% of the supply, sent to the dead address in seven burns, and more burns are planned. Live ledger: leeway.icu/#burns

The roadmap lists order, not dates. Every item is written up in the open repository.

npx -y leeway-mcp
leeway.icu
github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ROADMAP.md

## X · short (no Premium) · 278 characters with the link counted as 23
What we're building next.

Now: 0.7.2 hardens every approval path.
Next: 0.8 moves spend limits on chain with Coinbase Spend Permissions, and Robinhood stock tokens join the equities tools.
Then: one-click installs, registry listings, an external audit.

leeway.icu

## Reply 1 · why Spend Permissions
Why Spend Permissions and not our own module: the contract is already deployed on Base and Base Sepolia, it has been audited three times, and the owner signs one message they can read. The design note also compares it with ERC-7579 session keys.

## Reply 2 · Robinhood stocks
On Robinhood Chain, one factory has deployed 213 stock tokens, and Chainlink publishes reference feeds for many of them. In our live check, every token we compared was within 0.4% of the exchange price. We start with TSLA, AAPL, NVDA, SPY and MSFT.

## Reply 3 · what is already live
Already shipped: spend limits, velocity limits, a hash-chained proof ledger, scoped spend grants, Telegram approvals with a simulation summary, and an owner console. Install in one line:
npx -y leeway-mcp
Security reports go through the private channel in SECURITY.md.

## Telegram (RU)
<b>Что мы строим дальше</b>

Leeway даёт ИИ-агентам кошелёк с лимитами. Сегодня эти лимиты проверяет сам сервер Leeway. Следующие релизы меняют место, где они соблюдаются, и то, к чему агент получает доступ.

<b>Сейчас: 0.7.2, усиление защиты путей подтверждения.</b> Запрос на выдачу разрешения на токены (allowance) всегда будет требовать решения человека: его не покроет ни грант, ни автоматическое правило. Подтверждения будут подписываться владельцем, поэтому агент, работающий на той же машине, не сможет подтвердить собственный запрос. Неиспользованные подтверждения будут истекать.

<b>Далее: 0.8, лимиты на уровне блокчейна.</b> Мы строим это на Coinbase Spend Permissions, а не пишем собственный модуль сессионных ключей. Контракт прошёл аудит и уже развёрнут в Base и Base Sepolia; развёртывание мы проверили запросами только на чтение. Средства хранятся в кошельке владельца, который один раз подписывает понятное разрешение EIP-712: токен, лимит, период, начало и конец. Ключ агента выступает только получателем средств и никогда не становится владельцем кошелька. Даже если сервер или ключ агента скомпрометированы, контракт не пропустит сумму сверх лимита за период. Первый релиз ограничивает сумму; привязка к получателю появится позже. Вся текущая политика вне блокчейна продолжает работать поверх.

<b>Также далее: токенизированные акции Robinhood</b> в инструментах для акций. Исследование завершено. Цены будут браться из эталонных фидов Chainlink прямо из блокчейна с поправкой на мультипликатор токена, а Parity Guard будет блокировать сделку при устаревшем фиде или приостановленном токене.

<b>Затем, после 0.8:</b> установка в один клик для Cursor, VS Code и Claude Desktop, публикация в официальном MCP Registry и на Smithery, первый внешний аудит безопасности движка политик, шлюза исполнения и Guard.

Параллельно готовим сезоны активности с публичным рейтингом, где баллы начисляются только за действия, которые может проверить любой.

Уже сожжено 33 719 772 $LEEWAY (3,37% от общего предложения) в семи сжиганиях на адрес 0x…dEaD, и запланированы новые сжигания. Журнал в реальном времени: leeway.icu/#burns

В дорожной карте указан порядок, а не даты. Каждый пункт описан в открытом репозитории.

<code>npx -y leeway-mcp</code>
🌐 leeway.icu

## Caveats
- The ROADMAP.md link works only after `docs/roadmap-q1` is merged and pushed; until then link the repository root.
- 0.7.1 fixes are in the repository, npm still serves 0.7.0. The copy does not claim 0.7.1 on npm.
- Seasons: point values, dates and prizes in `community/quests/config.json` are placeholders; the copy names no numbers. The leaderboard row in the creatives (0xdead…0004, 4,660 pts) is demo data and labelled "sample".
- The SpendPermission `allowance 25.00` and the meter "18.40 / 25.00" in the creatives are labelled examples, not defaults of 0.8.
- In the poster, Seasons sits in the "Then" column per the brief but carries a "Building" chip, matching the roadmap (in progress).

## Facts table (claim, source)
| Claim | Source |
|---|---|
| 0.7.0 on npm, `npx -y leeway-mcp` | leeway-mcp repo: commit 63e6051 "leeway-mcp is live on npm"; docs/ROADMAP.md (2db2624) |
| 0.7.1 fixes in the repo, not yet on npm | CHANGELOG.md "0.7.1 · Fixes"; commit 2ec8d6e (homepage stays on 0.7.0 until 0.7.1 is on npm) |
| 0.7.2: allowance requests always need a human; owner-signed approvals; approved requests expire | Owner brief; docs/ROADMAP.md "Now" (2db2624). Described without exploit detail |
| Today limits are enforced by the server on itself | docs/THREAT_MODEL.md L1; spike/onchain-limits:docs/design/0.8-onchain-limits.md §1 |
| 0.8 uses Coinbase Spend Permissions, not an own session-key module | 0.8-onchain-limits.md §2 |
| Contract audited (three audits), deployed on Base and Base Sepolia, verified with read-only calls | 0.8-onchain-limits.md §2, §3 (eth_getCode on 84532 and 8453; audits row) |
| Owner signs one EIP-712 permission: token, allowance, period, start, end | 0.8-onchain-limits.md §3 type string, §6 |
| Agent key is only the spender, never an owner | 0.8-onchain-limits.md §2, §5 |
| Contract refuses over-allowance spends even if the server is compromised; `ExceededSpendPermission` | 0.8-onchain-limits.md §3 "Enforcement really happens", §4 |
| `period 86400` = 1 day | 0.8-onchain-limits.md §6 step 1 |
| Amount first, recipient pinning later (SpendRouter) | 0.8-onchain-limits.md §8, §14 q6; docs/ROADMAP.md |
| Off-chain policy keeps running on top | 0.8-onchain-limits.md §2 |
| Compared with ERC-7579 session keys | 0.8-onchain-limits.md §11 |
| 213 Robinhood stock tokens from one factory | docs/research/robinhood-chain-equities.md "Short answer" |
| Chainlink feeds, price × uiMultiplier, every checked token within ±0.4% | robinhood-chain-equities.md "Short answer", live values table |
| TSLA feed 424.1050, RHTSLA / USD, parity +0.05%; AAPL 345.5820 ×1.001091 −0.28%; NVDA 148.8400 ×1.001882 −0.38%; MSFT 467.9276 ×1.001737 −0.13%; SPY 739.1326 ×1.001718 −0.02% (rounded from −0.284, −0.382, −0.134, −0.023) | robinhood-chain-equities.md live values table (2026-12-03) |
| Start with TSLA, AAPL, NVDA, SPY, MSFT; fail closed on stale or paused; execution opt-in | robinhood-chain-equities.md "Recommendation" 1, 3, 6 |
| Robinhood Chain id 4663 | robinhood-chain-equities.md header; CHANGELOG.md Unreleased |
| One-click installs (Cursor, VS Code, Claude Desktop), MCP Registry, Smithery, external audit of policy engine, execution gate, Guard | docs/ROADMAP.md "After 0.8"; docs/THREAT_MODEL.md L13 |
| Seasons with public leaderboard, verifiable points only | docs/ROADMAP.md "Now"; leeway-wt-q community/quests/config.json (hold, telegram, survey, github points) |
| Leaderboard sample row 0xdead…0004, 4,660 pts | leeway-wt-r site/leaderboard/demo/latest.json (demo data), masking as in site/js/leaderboard.js `shortAddr` |
| Shipped: spend/velocity limits, hash-chained ledger, spend grants, Telegram approvals with simulation summary, owner console | CHANGELOG.md 0.6.0, 0.7.0 |
| Security reports via SECURITY.md private channel | SECURITY.md "Reporting a vulnerability" |
| "Give your agents leeway, not a private key." | docs/twitter/BRAND_KIT.md "Lines we use" |
| 33,719,772.8432 $LEEWAY burned in 7 transfers to 0x000000000000000000000000000000000000dEaD = 3.37% of the 1,000,000,000 supply (as of 3 Dec 2026 22:46 UTC, head block 129,347,645); "more burns planned" (no amounts, no dates) | Robinhood Chain (4663): eth_getLogs for Transfer of 0x5be2…b986 with to = 0x…dEaD (from block 129188988) and balanceOf(0x…dEaD), 2026-12-03 22:46 UTC (community/burns/snapshot.mjs, site/token/burns.json); creatives/burn/burn-data.js; "more burns planned" is the owner's statement |
