# @LeewayProBot: the public commands

The front door of the official Leeway bot: what anyone gets when they press Start, in a private chat or in a group.
Read-only: it stores nothing about users and needs no account. It runs in two ways:

- **Bot only** (`probot/bot.mjs`): just these commands, on Telegram long polling, without the Crew Pass service. This is
  how the bot comes online now. Runbook: [docs/OPS-DEPLOY.md, part 2a](../../docs/OPS-DEPLOY.md#2a-bot-only-leewayprobot-answers-without-crew-pass).
- **Inside the Crew Pass service** (`crew/server.mjs` passes them to `crew/bot.mjs`): the same `/start`, keyboard and
  commands next to `/crew`, `/watch` and the rest, so nothing changes for users when Crew Pass takes the token over.

```
community/probot/
  lib.mjs        links, the safety line, formatting, the cache helper, the /start keyboard
  sources.mjs    burns (chain), release (npm + GitHub, CHANGELOG fallback), Guard (store versions), the signed bounty round,
                 the Crew Pass launch switch; each cached and allowed to fail
  commands.mjs   the replies: { text, buttons }
  bot.mjs        the bot-only runner: long polling, groups, rate limits, buttons, heartbeat; CLI
  test/probot.test.mjs
```

Tests: `cd community && npm run test:probot` (offline: fake Bot API, fake chain RPC, fake npm and GitHub). They cover
every command's reply, the keyboards and buttons, groups, rate limits, the never-first rule, failures of each source,
token-free logs, the polling offset and health, and the same commands inside the Crew Pass bot.

## Commands

| Command | Reply | Source |
|---|---|---|
| `/start` | welcome, what Leeway is, the safety line; buttons 🌐 Website · 📚 Docs · 🐛 Break Leeway (bounty) · 🔥 Burns · ⛵ Crew Pass · 💬 Community chat · 🐦 X | `/start burns` (and bounty, release, guard, faq, help) opens that command: deep links `t.me/LeewayProBot?start=burns` |
| `/burns` | total burned, % of total supply, number of burns, the latest burn with its Blockscout proof link | Robinhood Chain via `burns/snapshot.mjs readBurns` (the info module's reader), 5-minute cache; down: the last read, else `site/token/burns.json`, labelled; nothing: "couldn't read right now" |
| `/bounty` | the newest Break Leeway round: open / upcoming / closed, time left, prizes, points, scope, how to report privately | `community/bounty/rounds/round-N-program.json` verified against the owner key pinned in `bounty/config.json`; a file that does not verify is not quoted. Reports are never read or shown |
| `/release` | npm's latest leeway-mcp, its date and title, three "what's new" lines, `npx -y leeway-mcp@latest` | `registry.npmjs.org/leeway-mcp/latest`; "what's new" from the GitHub release `v<version>` if one exists, else `docs/releases/v<version>.md` ("## Highlights" bullets), else the `CHANGELOG.md` entry, each from the checkout or, when the checkout is older than the release, from `main` on GitHub; 15-minute cache; npm down: the last answer, labelled |
| `/guard` | what Leeway Guard is, Chrome and Firefox links, store versions; when the repo is ahead of the stores it says so | `site/metrics/latest.json` (written by the metrics bot) and `extension/manifest.json` |
| `/faq` | 7 short answers: what Leeway is, audits (none by a firm: internal red teams and the public bounty), keys, hardware wallets, bugs, the token's uses (access, burns, bounty; no holder rewards, no staking), where to follow | text |
| `/help` | the list | text |

The ⛵ Crew Pass button answers with a "coming soon" popup while `"launched"` in `community/crew/config.json` is false (read
each time it changes); once launched it links the Crew Pass page (inside the Crew Pass service: the `/crew` reply with the
join link). In bot-only mode the Crew Pass commands of the full bot (`/crew`, `/watch`, …) answer "coming soon".

## Rules

- No prices, no "buy", no promise of returns. The token is described by its uses only (the test scans every reply).
- Never first: the only `sendMessage` call answers an update, in that update's chat (in groups, as a reply). No
  broadcasts, no DMs, no greeting when added to a group.
- Never asks for a seed phrase, a key or a payment; `/start` and `/faq` say that admins never DM first. A private message
  that looks like a seed phrase or a private key gets a warning to delete it; its text is never logged.
- Groups: commands (`/burns`, `/burns@LeewayProBot`; a command for another bot is ignored) and mentions only; unknown
  commands and chatter get silence; messages older than 15 minutes (a backlog after a restart) are not answered.
- Limits: 6 commands or button presses a minute per user (private chats get one "too many" warning, groups nothing);
  10 replies a minute per group; the same command or button in the same group once per 30 seconds; 600 replies a minute
  in all.
- Links only to leeway.icu, the GitHub repository, npm, the two extension stores, Blockscout and the official Telegram and
  X accounts. The community chat link must equal `data-community-chat` in `site/index.html` (a test compares them).
- The token is read from `PROBOT_TOKEN` only, refused when it belongs to another bot (getMe) or equals another Leeway bot
  token in the environment, and redacted from every log line. Logs never contain message texts or user ids.

## Running it

```sh
PROBOT_TOKEN=<from the server env only> node probot/bot.mjs     # long polling
PROBOT_HEARTBEAT=/tmp/probot.alive node probot/bot.mjs --health   # exit 0 when it polled in the last 3 minutes
```

| Env | Default | |
|---|---|---|
| `PROBOT_TOKEN` | (required) | the @LeewayProBot token |
| `PROBOT_USERNAME` | `LeewayProBot` | getMe must match |
| `PROBOT_DATA_DIR` | memory only | keeps `state.json` (the polling offset) |
| `PROBOT_HEARTBEAT` | none | file touched after each poll, for `--health` |
| `PROBOT_SET_MENU` | on | `0` keeps the current command menu (otherwise setMyCommands with the seven commands at start) |
| `PROBOT_RPC_URL` | the public Robinhood Chain RPC | for `/burns` |

Outbound HTTPS: `api.telegram.org`, `rpc.mainnet.chain.robinhood.com`, `registry.npmjs.org`, `api.github.com`, `raw.githubusercontent.com`. The
container (`deploy/leeway-probot/`) runs read-only, without capabilities, on no shared network and with no port.

## Owner decisions

- [ ] Whether the bot joins the community chat (BotFather `/setjoingroups`; keep `/setprivacy` on).
- [ ] The BotFather description texts (docs/telegram/BOT.md) still describe Crew Pass perks; they can stay for the soft
      launch or be shortened to the public commands until Crew Pass is live.
