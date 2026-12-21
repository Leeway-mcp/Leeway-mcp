# Leeway Telegram bot: @LeewayProBot

The official Leeway bot. It runs Leeway Crew Pass: wallet linking, pass status, Wallet Watch alerts, the hosted agent alerts relay (`/alerts`, which replaces the separate Radar bot for hosted use) and "Guarded by Leeway" agent profiles (`/profile`). One branded bot for everything users touch, so it is easy to recognise and hard to impersonate.

## Identity

| Field | Value |
|---|---|
| Username | `@LeewayProBot` |
| Name | Leeway |
| Profile photo | `docs/telegram/bot/leeway-bot-avatar-640.png` (set) |
| Description picture | `docs/telegram/bot/leeway-bot-description-640x360.png` (set it in BotFather, see below) |
| Short description | set (shown on the profile and in shares) |
| Description | set (shown in an empty chat before the user presses Start) |
| Commands | set (the menu button) |

Publish the handle in three places so clones are easy to spot: the site (the footer Support column of every main page says "Official bot: @LeewayProBot", and crew.html), the GitHub README, and the pinned post in the Telegram channel (owner to do).

## Profile texts

**Short description (max 120):**
> Leeway Crew Pass: guard your wallets and AI agents. Hold $LEEWAY, join the crew. leeway.icu/crew

**Description (max 512):**
> Leeway keeps AI agents' money safe: limits in code, not in the prompt.
>
> Crew Pass extends the shield to you:
> 🛡 Wallet Watch: alerts for risky approvals, drainers and address poisoning
> 🚨 Agent alerts: unusual agent spending, straight to Telegram
> ✅ Guarded by Leeway: a verifiable profile for your agent
>
> Hold $LEEWAY, join the crew. No staking, no lockups.
>
> ⚠️ We never ask you to send or approve tokens, or sign a transaction. Only one sign-in message.
>
> leeway.icu/crew

**Owner to do right after the Crew Pass deploy (docs/OPS-DEPLOY.md, C11):** M4 (agent alerts) and M5 ("Guarded by
Leeway" profiles) ship in the same deploy, so the description above is true from then on. Re-apply the menu
(`setMyCommands`, the list below) and the description and short description (`setMyDescription` /
`setMyShortDescription`). The "drainers" line means spenders flagged by GoPlus or on the Leeway blocklist; say it that
way if the text is edited.

## Public commands (the front door)

Everyone gets these, in a private chat or in a group (commands and mentions only):
`/start` (welcome and quick-link buttons), `/burns`, `/bounty`, `/release`, `/guard`, `/faq`, `/help`. They live in
[`community/probot/`](../../community/probot/README.md) and run either alone (the bot-only service,
[docs/OPS-DEPLOY.md part 2a](../OPS-DEPLOY.md#2a-bot-only-leewayprobot-answers-without-crew-pass), which sets the menu to
these seven at start) or inside the Crew Pass service, which adds the commands below. Inside the service, groups get exactly the bot-only
behaviour, and while `launched` is false in `community/crew/config.json` the commands below answer "coming soon" (the
owner and existing members excepted), so taking the token over from the bot-only service changes nothing for users.

## Commands

| Command | What it does |
|---|---|
| `/crew` | explains Crew Pass and sends a one-time link to connect a wallet |
| `/status` | pass state, countdown to active, linked wallets (masked) |
| `/watch 0x… [chain]` | start watching a wallet |
| `/watches` | list watched wallets |
| `/unwatch <id>` | stop watching |
| `/threshold [id] <usd>` | the large-outflow alert level of one watch, or of all of them |
| `/alerts` | agent alerts: connect your leeway-mcp server (two env lines, the secret shown once); `/alerts new` replaces the feed, `/alerts revoke` deletes it; without Crew Pass: `/alerts plans`, `/alerts pay`, `/alerts verify <tx>` |
| `/profile` | "Guarded by Leeway" agent profiles: `/profile new <name> <Display Name>` with a Leeway Verified statement (pasted or a .json file), `/profile update <name>`, `/profile delete <name>` |
| `/wallets` | list linked wallets (full addresses) and wallet moves waiting for their notice period |
| `/unlink 0x…` | unlink a wallet (the full address, or the short form `0x1234…abcd`) |
| `/keep 0x…` | keep a wallet another Telegram account asked to move to itself (during the notice period) |
| `/privacy` | what is stored and for how long |
| `/delete` | delete all your data, immediately |
| `/help` | how Leeway Crew works |
| `/myid` | your numeric Telegram id (not in the menu; for `CREW_OWNER_ID`) |

The same list, in this order, is `COMMANDS` in `community/crew/bot.mjs` (a test keeps them equal). For BotFather `/setcommands`:

```
crew - Crew Pass and your one-time join link
status - your pass, countdown, linked wallets
watch - watch a wallet: /watch 0x… [chain]
watches - your watched wallets
unwatch - stop watching: /unwatch <id>
threshold - outflow alert level: /threshold [id] <usd>
alerts - agent alerts from your leeway-mcp server
profile - Guarded by Leeway agent profiles
wallets - your linked wallets
unlink - unlink a wallet: /unlink 0x…
keep - keep a wallet another account asked to move: /keep 0x…
privacy - what is stored and for how long
delete - delete all your data now
help - how Leeway Crew works
```

Owner-only (not in the menu, answered only for `CREW_OWNER_ID`): `/crewstats` (counts only), `/queue`, `/approve <name> <statement id>`, `/reject <name> [reason]`, `/takedown <name> [reason]` (agent profile moderation) and `/alerts grant <telegram id> <days>`.

To change the menu later, edit the list and run the profile script (below), or use BotFather `/setcommands`.

## Languages

The bot answers in English, Simplified Chinese (简体中文) and Korean (한국어). There is no setting to keep: every answer
is in the language of the person it answers, read from Telegram's `from.language_code` on that update (the language of
their Telegram app). `zh`, `zh-hans`, `zh-cn`, `zh-tw`, `zh-hk` and every other `zh-…` get Simplified Chinese, `ko` and
`ko-…` get Korean, anything else gets English. In a group, each answer is in the language of the member who sent the
command. `/lang` explains this and shows the welcome in each language (buttons; nothing is stored).

- **The public front door stores nothing** about anyone, the language included: it reads the code from each update.
- **Crew Pass keeps the language on the member record** (members only, NULL for English), because pass notices,
  Wallet Watch alerts and wallet-move notices answer no message. It follows the member's latest message, and a join
  link carries it until the link is deleted, so the "Wallet linked" notice of a brand-new member is in their language.
  `/privacy` and site/privacy.html#crew say so ("Your language").
- **Links:** leeway.icu links go to `/zh/` or `/ko/`; crew.html and the join link get `?lang=zh|ko` (the mini app reads
  it, [docs/i18n.md](../i18n.md#crew-pass-pages-mini-app)). Other pages are English only and are linked as they are.
- **Menus:** the bot-only service sets the public menu in all three languages at start (`setMyCommands` without a
  language, then with `language_code` `zh` and `ko`). The Crew Pass service sets its menu on every start too
  (`crewMenus` in `community/crew/bot.mjs`): private chats get `/start`, the Crew Pass commands (once launched) and the
  public ones, groups and the default scope the public ones, each in English and with `language_code` `zh` and `ko`
  (keys `menu.<command>` in `community/probot/i18n.mjs`). A failed call is logged and sent to the owner. A restart
  re-applies it, e.g. after the launch switch.
- **Never translated:** commands, addresses, transaction hashes, URLs, numbers and amounts, and the product names
  Leeway, Leeway Guard, Crew Pass, Wallet Watch, $LEEWAY, Robinhood Chain, Pons, x402, MCP.
- **Still English, on purpose:** the owner-only commands and the operator alarms (owner-facing); `/chatid` (admin
  setup); the buy feed and the channel posts (broadcast to a mixed group, there is no single reader); the chat guard's
  link notes, staff-name warnings and welcome (they speak to the whole group; its seed-phrase warning and its fake
  contract-address reply are in the sender's language); the release titles and bullets that `/release` quotes from the
  release notes; the reasons a burn or a Leeway Verified statement is refused (shared technical code, shown as written);
  the alert text a member's own leeway-mcp server sends (relayed as it is).

The texts are one flat map per language: `community/probot/i18n/en.mjs`, `zh.mjs`, `ko.mjs` (the public front door
and the chat guard) plus `crew.en.mjs`, `crew.zh.mjs`, `crew.ko.mjs` (Crew Pass, Wallet Watch, agent alerts, agent
profiles) and `privacy.mjs` (`/privacy`, line for line with `PRIVACY_LINES`). Code calls `tr(lang)('key', params)`;
errors a member can see carry `{ key, params }` (`errText`). `community/probot/test/i18n.test.mjs` checks that the three
maps have the same keys, placeholders, HTML tags, commands, URLs and product names, the wording rules of
[docs/i18n.md](../i18n.md) over every Chinese and Korean text, that "the team never DMs first" is in every language
where the English says it, and every public and Crew Pass command with `language_code` `en`, `zh-hans` and `ko`.

**To add a language:** a branch in `langOf` and `LANGS`/`LANG_NAMES` (`community/probot/i18n.mjs`), two maps
(`<lang>.mjs` with the same keys as `en.mjs`, `crew.<lang>.mjs` with the keys of `crew.en.mjs`), its `/privacy` lines in
`privacy.mjs`, its homepage in `siteLink` (only if leeway.icu has one), `LANG_OK` in `community/crew/lib/store.mjs`, its
wording rules in `server/scripts/i18n-claims.mjs`, and a native speaker's review (docs/i18n.md). Then run
`npm run test:bot-i18n` in `community/`.

**Profile texts in Chinese and Korean** (for `setMyShortDescription` / `setMyDescription` with `language_code` `zh` /
`ko`; the owner applies them with the profile script, below). Short descriptions:

> Leeway Crew Pass：守护你的钱包和 AI 智能体。持有 $LEEWAY，加入船员。leeway.icu/crew

> Leeway Crew Pass: 내 지갑과 AI 에이전트를 지킵니다. $LEEWAY를 보유하고 크루에 합류하세요. leeway.icu/crew

Descriptions:

> Leeway 守护 AI 智能体的资金：限额写在代码里，而不是提示词里。
>
> Crew Pass 把这层防护延伸到你：
> 🛡 Wallet Watch：风险授权、盗币地址和地址投毒提醒
> 🚨 智能体提醒：智能体的异常支出，直接发到 Telegram
> ✅ Guarded by Leeway：你的智能体的可验证主页
>
> 持有 $LEEWAY，加入船员。不质押，不锁仓。
>
> ⚠️ 我们绝不会要求你发送或授权代币，也不会要求你签署交易。只需签一条登录消息。
>
> leeway.icu/crew

> Leeway는 AI 에이전트의 돈을 지킵니다: 한도는 프롬프트가 아니라 코드에 있습니다.
>
> Crew Pass는 이 보호를 나에게까지 넓힙니다:
> 🛡 Wallet Watch: 위험한 승인, 드레이너, 주소 포이즈닝 알림
> 🚨 에이전트 알림: 에이전트의 이상 지출을 Telegram으로 바로
> ✅ Guarded by Leeway: 내 에이전트의 검증 가능한 프로필
>
> $LEEWAY를 보유하고 크루에 합류하세요. 스테이킹도, 락업도 없습니다.
>
> ⚠️ 토큰 전송이나 승인, 트랜잭션 서명을 절대 요구하지 않습니다. 로그인 메시지 서명 한 번뿐입니다.
>
> leeway.icu/crew

## Steps only the owner can do (BotFather)

1. **Description picture:** in @BotFather send `/mybots` → @LeewayProBot → Edit Bot → Edit Description Picture, and upload `docs/telegram/bot/leeway-bot-description-640x360.png`.
2. **Token hygiene.** Generate a fresh token for production (`/mybots` → @LeewayProBot → API Token → Revoke current token) and put it **only** on the server (see Deploy). Revoke again any time a token may have been exposed. The profile, photo and commands stay as they are after a revoke.
3. Optional: `/setjoingroups` → Disable (the bot works in private chats only), `/setprivacy` → Enable.

## Updating the profile from the command line

The profile was set with the Telegram Bot API (`setMyName`, `setMyShortDescription`, `setMyDescription`, `setMyCommands`, `setMyProfilePhoto`). To re-apply after edits, run a small script with the token in the environment only:

```
BT=<token from the server env, never pasted into chats or files> node set-profile.mjs
```

Never commit the token, never put it in a file in the repository, never paste it into chats or tickets.

## Deploy

- The Crew service reads the token from the environment variable `CREW_BOT_TOKEN` (see `community/crew/README.md`) and the handle from `CREW_BOT_USERNAME=LeewayProBot`.
- On the server the token lives in the service's env file with `chmod 600`, owned by the service user, never in the image and never in git.
- One process polls the bot at a time. Do not run the same token on two machines.

## Security rules for the bot

- It never asks users for a seed phrase, a private key, a token transfer, a token approval or a transaction signature. The only signature it ever requests is the Crew Pass sign-in message on `leeway.icu/crew/join.html`. (The agent alerts burn-to-pay path for non-members shows a burn amount and the burn address only after the user asks with `/alerts pay`; it never asks for anything to be sent anywhere else.)
- It only relays agent alerts: it cannot approve or deny anything on a member's server, and it never stores the webhook secret.
- Agent profiles are published only from a statement whose signature verifies, after the owner approves the names (`/approve`).
- It never DMs first. Users start the conversation.
- Links it sends point only to `leeway.icu`, the chain explorers and well-known revoke tools.
- Token names and symbols in alerts are escaped (they are attacker-controlled).
- Rate limits on every command; alert volume per wallet is capped.
