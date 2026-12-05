# Leeway Telegram bot: @LeewayProBot

The official Leeway bot. It runs Leeway Crew Pass (wallet linking, pass status, Wallet Watch alerts) and, later, the hosted agent alerts relay. One branded bot for everything users touch, so it is easy to recognise and hard to impersonate.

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

Publish the handle in three places so clones are easy to spot: the site footer and `/crew` page, the GitHub README, and the pinned post in the Telegram channel.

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

## Commands

| Command | What it does |
|---|---|
| `/crew` | explains Crew Pass and sends a one-time link to connect a wallet |
| `/status` | pass state, countdown to active, linked wallets (masked) |
| `/watch 0x… [chain]` | start watching a wallet |
| `/watches` | list watched wallets |
| `/unwatch <id>` | stop watching |
| `/wallets` | list linked wallets |
| `/unlink 0x…` | unlink a wallet |
| `/privacy` | what is stored and for how long |
| `/delete` | delete all your data, immediately |
| `/help` | how Leeway Crew works |

To change the menu later, edit the list and run the profile script (below), or use BotFather `/setcommands`.

## Steps only the owner can do (BotFather)

1. **Description picture:** in @BotFather send `/mybots` → @LeewayProBot → Edit Bot → Edit Description Picture, and upload `docs/telegram/bot/leeway-bot-description-640x360.png`.
2. **Rotate the token before going live.** The current token was shared in a chat, so treat it as exposed: `/mybots` → @LeewayProBot → API Token → Revoke current token. Put the new token **only** on the server (see Deploy). The profile, photo and commands stay as they are after a revoke.
3. **Also rotate the old posting bot** (@autoPostTG1337bot) the same way; its token was shared in a chat too.
4. Optional: `/setjoingroups` → Disable (the bot works in private chats only), `/setprivacy` → Enable.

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

- It never asks users for a seed phrase, a private key, a token transfer, a token approval or a transaction signature. The only signature it ever requests is the Crew Pass sign-in message on `leeway.icu/crew/join.html`.
- It never DMs first. Users start the conversation.
- Links it sends point only to `leeway.icu`, the chain explorers and well-known revoke tools.
- Token names and symbols in alerts are escaped (they are attacker-controlled).
- Rate limits on every command; alert volume per wallet is capped.
