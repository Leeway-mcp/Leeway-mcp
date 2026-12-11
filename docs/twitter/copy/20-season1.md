# 20 · Season 1 teaser + "Rewards follow time held"

> **Superseded 2026-12-05 (owner decision): there are no holder rewards.** Section B ("Rewards follow time held") and every `leeway.icu/rewards.html` link must not be posted; that URL is now a short notice. Holding $LEEWAY will only unlock Leeway Crew Pass (access, not payouts). The season teaser (section A) still counts holding as a points source: owner to confirm before posting.

Creatives:
- `creatives/season1/leeway-season1-teaser-final.png` (3200x1800, from `season1-teaser.html`, 1600x900 CSS @2x)
- `creatives/season1/leeway-time-held-1x1.png` (2160x2160, from `time-held.html`, 1080x1080 CSS @2x)

> **Updated 2026-12-08 (owner rule: no holder payouts, no staking, no yield, no "hold to earn").** Holding $LEEWAY is no longer a Season 1 points source and no longer a condition to rank; section A below is rewritten to the three remaining sources. **Section B ("Rewards follow time held") must not be posted**: it promotes holder rewards, which the rule rules out. The `time-held` creative is retired with it.

Status: draft. Season 1 dates, prizes and point values are not decided. Do not add any of them to this copy before the owner announces them. The leaderboard page is on branch `feat/leaderboard-ui` and is not on main yet, so no leaderboard link is used.

---

## A. Season 1 teaser (static 16:9)

### X long (Premium)
```
Season 1 is coming. Points will be earned for proof of activity, not for noise.

Leeway is opening its first community activity season. Every point comes from an action that anyone can check, and the top ranks win $LEEWAY.

There are three sources of points:

Membership in our Telegram channel, t.me/leewaymcp. Checked by the community bot.

The community survey. Completed in the bot.

GitHub contributions to Leeway-mcp/Leeway-mcp. Stars, issues confirmed by a maintainer and merged pull requests, from an account linked with a one-time proof code.

Nothing else counts. Holding or buying $LEEWAY does not count, and neither do likes, reposts, referrals or volume. Installs of Leeway Guard are not tracked either: the extension sends nothing to any server, so there is nothing to count.

When the season closes, the results are published with a SHA-256 manifest. The code is open source, so anyone can re-run the computation and compare.

Dates, prizes and point values will be announced at launch.

Follow @Leewayicu and t.me/leewaymcp for the announcement.
```

### X short (261/280)
```
Season 1 is coming: proof of activity.

Points come only from actions anyone can check: GitHub contributions, Telegram channel membership and the community survey. Holding does not count.

Results are sealed with a SHA-256 manifest. Prizes are announced at launch.
```

### Reply 1 (to the teaser)
```
Why no points for likes, reposts or referrals? None of them can be verified honestly. Every Season 1 point traces to the GitHub repo, the Telegram channel or the survey in the bot.
```

### Reply 2
```
Leeway Guard installs are not part of Season 1. The extension sends nothing to any server, so there is nothing to track, and that is deliberate. The bot will never ask for your seed phrase or private key.
```

### Telegram (RU)
```
<b>Season 1: доказанная активность</b>

Скоро стартует первый сезон активности сообщества Leeway. Каждый балл даётся только за действие, которое может проверить любой. Верхние места получают $LEEWAY.

<b>Четыре источника баллов</b>
• Владение $LEEWAY: учитывается баланс во времени по публичным данным Robinhood Chain. Долгое удержание весит больше покупки в последний момент.
• Участие в канале @leewaymcp: проверяет бот сообщества.
• Опрос сообщества: проходится в боте.
• Вклад в GitHub (Leeway-mcp/Leeway-mcp): звезда, issues, подтверждённые мейнтейнером, и принятые pull request'ы. Аккаунт привязывается одноразовым кодом.

Больше ничего не учитывается: ни лайки, ни репосты, ни рефералы, ни объём торгов. Установки Leeway Guard тоже не отслеживаются: расширение ничего не отправляет на серверы.

После закрытия сезона результаты публикуются с манифестом SHA-256. Код открыт, пересчитать итог может любой.

Даты, призы и количество баллов объявим на старте сезона.

Команда никогда не пишет первой и не просит seed-фразу, приватный ключ или оплату.
```

---

## B. Rewards follow time held (static 1:1)

### X long (Premium)
```
Rewards follow time held.

$LEEWAY holder rewards are not based on a single snapshot. Each epoch is measured by a wallet's time-weighted average balance: the balance multiplied by the seconds it was held, divided by the length of the epoch.

An illustration with two wallets:

Wallet A holds 20,000 tokens for the whole epoch. Its time-weighted balance is 20,000.

Wallet B buys 60,000 tokens when 3% of the epoch is left. Its time-weighted balance is 1,800.

B holds three times more at the end, yet A receives about 92% of their combined share.

Selling mid-epoch keeps credit for the time the tokens were held. There is nothing to stake, no wallet connection and nothing to sign.

The computation uses only public Robinhood Chain data and open-source code. Each epoch's results file carries a SHA-256 manifest that includes the previous epoch's manifest, so published history cannot be quietly rewritten.

leeway.icu/rewards.html
```

### X short (253/280, link counted as 23)
```
Rewards follow time held.

$LEEWAY holder rewards use a time-weighted average balance, not a snapshot. A wallet that holds all epoch outweighs one that buys three times more at the last minute.

Open code. SHA-256 manifest chain.
leeway.icu/rewards.html
```

### Reply 1
```
The formula: TWAB = sum of (balance × seconds held) ÷ epoch length. Holding for half the epoch counts as half. Buying one second before the end counts for almost nothing.
```

### Reply 2
```
Who is excluded: the Pons curve and pool, team and treasury wallets, burn and zero addresses. Each wallet is also capped so no single holder takes the pool. Every exclusion is listed with its reason in the published file.
```

### Telegram (RU)
```
<b>Награды следуют за временем владения</b>

Награды держателям $LEEWAY считаются не по одному снимку баланса. В каждой эпохе учитывается средневзвешенный по времени баланс кошелька: баланс, умноженный на секунды владения, делённый на длительность эпохи.

<b>Иллюстрация</b>
• Кошелёк A держит 20 000 токенов всю эпоху. Его средневзвешенный баланс: 20 000.
• Кошелёк B покупает 60 000 токенов, когда до конца эпохи остаётся 3%. Его средневзвешенный баланс: 1 800.

У B в конце в три раза больше токенов, но A получает около 92% их общей доли.

Продажа в середине эпохи сохраняет зачёт за время владения. Ничего не нужно стейкать, подключать кошелёк или подписывать.

Расчёт использует только публичные данные Robinhood Chain и открытый код. Файл результатов каждой эпохи содержит манифест SHA-256, включающий манифест предыдущей эпохи, поэтому опубликованную историю нельзя незаметно переписать.

leeway.icu/rewards.html
```

---

## Claims → source

| Claim | Source |
|---|---|
| Season 1 is a community activity season; top ranks win $LEEWAY | `feat/leaderboard-ui:site/leaderboard.html` (hero: "Season 1 · Earn points. Climb the board… The top ranks win $LEEWAY.") |
| Three point sources: Telegram channel, survey, GitHub; holding does not count | site/leaderboard.html "Three sources, all verifiable"; `community/quests/config.json` `points`; `quests/lib.mjs` refuses `points.hold` and `minHoldTokens` |
| Telegram membership in @leewaymcp checked by the community bot | leaderboard.html card 02; `quests/season.mjs` `checkTelegram` (getChatMember at close); `config.json` `channel` |
| Survey completed in the community bot | leaderboard.html card 03 and "How to join" (/survey); `quests/bot-module.mjs` `/survey` |
| GitHub: star, maintainer-confirmed issues, merged PRs on Leeway-mcp/Leeway-mcp | leaderboard.html card 04; `quests/season.mjs` (stargazers, `confirmedLabels`, merged PRs); `config.json` `github.repo` |
| GitHub account linked with a one-time proof code | `quests/bot-module.mjs` line 3 ("proven with a one-time code in its bio or a public gist") |
| Nothing else counts: no likes, reposts, referrals, volume | leaderboard.html ("Nothing else counts…") |
| Guard installs not tracked; extension sends nothing to any server | leaderboard.html (same paragraph); commit c74a526 message, PRIVACY.md on that branch |
| Results sealed with SHA-256 manifest, open-source code, anyone can recompute | leaderboard.html "Verify it yourself"; `quests/season.mjs` `withManifest`, `verify` |
| Dates, prizes, point values not decided ("Announced at launch") | leaderboard.html cards show "Announced at launch"/"TBA"; `quests/config.json` marks them PLACEHOLDER |
| Team never DMs first, never asks for seed phrase / payment | leaderboard.html and rewards.html small print |
| Holder rewards use time-weighted average balance (TWAB), formula | `community/rewards/README.md` §2 |
| Half the epoch = half; buying 1 s before end ≈ nothing; selling keeps credit | `community/rewards/README.md` §2 |
| Illustration A 20,000 all epoch vs B 60,000 for last 3% = 1,800; ~92% / ~8% | `site/rewards.html` (main) diagram, labelled "Illustration" (20000/21800 = 91.7%) |
| No staking, no wallet connection, nothing to sign | `site/rewards.html` hero |
| Exclusions (Pons curve/pool, team/treasury, burn/zero) and per-wallet cap; reasons published | `site/rewards.html` "Who is excluded"; README §3, §4 |
| SHA-256 manifest includes the previous epoch's manifest (hash chain) | README §6; rewards.html "Verify it yourself" |
| Robinhood Chain, Pons | README header; rewards.html |

## Caveats
- "No purchase required" is now true for the season: `minHoldTokens` was removed (the loader refuses it) and the anti-sybil floor is `minGithubPoints`. Add the line only after the owner confirms the season rules.
- Not claimed: how the wallet is linked. `quests/config.json` sets `wallet.proof: "signature"`, but leaderboard.html says the bot never asks for a signature. These two need to be reconciled before launch copy goes out. Both sources agree the bot never asks for a seed phrase or private key.
- The 20,000 / 60,000 figures are the site's own illustration, not real balances or amounts. Keep the "Illustration" label.
