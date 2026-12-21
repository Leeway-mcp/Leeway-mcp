# Telegram release announcer

Posts the release announcement for a `leeway-mcp` version to the Telegram channel [@leewaymcp](https://t.me/leewaymcp).
The post is built from the repository itself, so nothing is typed by hand:

- the title from the CHANGELOG heading of that version (`### 1.0.1 · Idempotency, Guard 0.4, Zodiac Roles (preview) (2026-12-06)`)
- 3-5 short bullets from the bold lead-ins of that version's `#### Added`, `#### Changed` and `#### Fixed` (first sentences only when there are not enough)
- the install line `npx -y leeway-mcp@latest`
- a link to `docs/releases/v<version>.md` on GitHub (when that file exists) and to leeway.icu
- with `--burns`, the burn line from `site/token/burns.json`: whole tokens, percent of the on-chain total supply rounded half-up to 0.01%, number of burns (the same figures as `community/burns/snapshot.mjs`)

Telegram HTML formatting, every value from the repository HTML-escaped. With an image the post is a photo with a
caption (1024 characters at most); without one it is a text message (4096 at most). If the post is too long, bullets
are dropped from the end; it is never cut mid-text.

Safety rules built in:

- **Dry run by default.** Without `--send` it prints the exact post and sends nothing.
- **npm first.** `--send` refuses unless `latest` on registry.npmjs.org is that version. An unpublished version is never announced.
- **No double posts.** `--send` refuses a version listed in `announced.json` and records the version there after posting. The GitHub workflow also leaves a marker so a re-run posts nothing; only markers uploaded by a run of `.github/workflows/announce.yml` in this repository count (not a fork's run, not another workflow's).
- **Lost answers.** If the connection breaks after the request went out (or Telegram's answer cannot be read), the post may or may not be in the channel. The announcer then exits with code 4 and says so (`OUTCOME UNKNOWN`), records the version as `maybe_sent` (or, in the workflow, uploads a `telegram-maybe-sent-v<version>` marker and fails the run), and a later `--send` refuses that version until it is given `--force`. Check the channel first. A confirmed post is never sent again, `--force` or not.
- **Main only.** The workflow announces only a commit that is on `main` (the tag must point at a commit that `main` contains).
- **Token from the environment only**: `TELEGRAM_BOT_TOKEN`, or `BT`. It is never written to a file and never printed, not even in error messages.

## One-time owner setup

1. **Bot in the channel.** In Telegram, open the channel @leewaymcp > Administrators > Add administrator, pick the bot, and leave it only **Post messages** (nothing else is needed).
2. **Environment and secret.** The workflow job runs in the GitHub environment `telegram`. On GitHub: Leeway-mcp/Leeway-mcp > Settings > Environments > `telegram` (it is created on the first run; create it by hand to set it up first):
   - under **Deployment branches and tags**, choose "Selected branches and tags" and add the tag rule `v*` (add the branch `main` too if you want to start the workflow by hand), so no other ref can use the environment;
   - under **Environment secrets**, add `TELEGRAM_BOT_TOKEN` with the bot token from @BotFather. Optional: `TELEGRAM_CHAT` to post somewhere other than `@leewaymcp` (a `@channel` name or a numeric chat id).

   Then delete any repository-level `TELEGRAM_BOT_TOKEN` (Settings > Secrets and variables > Actions), so the token is only available to jobs the environment admits. A repository secret still works, without that restriction.

Without the secret the workflow posts nothing and ends **green with a warning** ("Telegram announcement NOT posted" as a run annotation and a bold line in the job summary), so a missing token is visible without turning every hand-announced release red (1.5.2 went unannounced silently; v1.5.3 was a red run for it). A version announced by hand is listed in `community/announce/announced.json` in the tagged commit: the run skips it (green, "announced by hand" in the summary) without looking at the token. Pre-release versions are skipped as before.

## Release flow (automatic)

1. `npm publish` from `server/` as usual.
2. Push the tag: `git tag v1.0.2 && git push origin v1.0.2`.
3. `.github/workflows/announce.yml` starts on the tag, waits up to 110 minutes for npm `latest` to show the version (the owner approves a staged npm publish in that window), and posts. Pre-release versions (`1.1.0-rc.1`) are skipped.

To add a picture, commit `docs/releases/v<version>.png` (or `.jpg`) before pushing the tag: the workflow attaches it and the text becomes the caption.

To post again by hand from GitHub: Actions > Announce release on Telegram > Run workflow, type the version (it must be npm `latest`), and tick "Add the burn line" if wanted. A version an earlier run already posted is skipped (the run's artifact `telegram-announced-v<version>`, kept 90 days); to post it once more on purpose, delete that artifact first. A version whose earlier send had an unknown outcome (artifact `telegram-maybe-sent-v<version>`, a failed run with "Telegram outcome unknown") is skipped too; after checking that the post is not in the channel, run the workflow by hand with **force** ticked.

## Running it by hand

From the repository root (Node 18 or newer, no install needed):

```bash
# dry run: prints the exact post, checks npm, sends nothing
node community/announce/announce.mjs 1.0.1
node community/announce/announce.mjs 1.0.1 --burns --image path/to/card.png

# post it (PowerShell: $env:TELEGRAM_BOT_TOKEN="<token>"; bash: export TELEGRAM_BOT_TOKEN=...)
node community/announce/announce.mjs 1.0.1 --send
```

After a manual `--send`, commit the updated `community/announce/announced.json` so neither a later manual run nor the
workflow (which also reads this file) posts the same version again.

Options: `--image <file>` (.png, .jpg or .webp, 10 MB at most), `--burns`, `--chat @channel` (else env `TELEGRAM_CHAT`,
else `@leewaymcp`), `--wait <minutes>` (with `--send`: keep checking npm up to that long), `--no-record` (do not write
`announced.json`), `--force` (post a version recorded as `maybe_sent`; never a confirmed one). Exit codes: 0 done, 1 error (nothing
was sent), 2 npm `latest` is not that version, 3 already announced (or maybe sent, without `--force`), 4 outcome unknown
(the post may be in the channel). `seen <version>` is used by the workflow: it prints `seen=posted`, `seen=maybe` or
`seen=none` from this repository's announce.yml markers (needs `GH_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID`).

### Any other post

`post` replaces the old ad-hoc helper: any image and caption file, the same token rules, a dry run by default.

```bash
node community/announce/announce.mjs post card.png caption.txt          # dry run
node community/announce/announce.mjs post card.png caption.txt --send   # photo with caption (1024 max)
node community/announce/announce.mjs post - caption.txt --send          # text only (4096 max)
```

The caption is sent as plain text; add `--html` if it uses Telegram HTML tags (`<b>`, `<a href>`, `<code>`).

## Wording rules for anything posted

Never "independent". No prices or values in any currency. No yield, earn or APY wording. The burn line is a plain
on-chain fact.

## Tests

`npm run test:announce` in `community/` (offline: a fake npm registry and a fake Telegram Bot API). It also runs in CI.
