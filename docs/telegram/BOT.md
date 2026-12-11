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
