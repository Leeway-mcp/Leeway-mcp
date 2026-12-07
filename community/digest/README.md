# Leeway Week digest

Builds the weekly digest from [docs/twitter/STRATEGY.md](../../docs/twitter/STRATEGY.md) ("Leeway Week"): an X thread
(3 to 5 numbered posts), a Telegram post and a claims table. Everything comes from the repository and public data,
so nothing is typed by hand. The tool **posts nothing**: a person reads the claims table, then posts.

```
node community/digest/digest.mjs [--week 2026-W50] [--json] [--offline] [--caption] [--ref main] [--out dir]
                                 [--refresh-burns] [--round round-1]
npm run test:digest            # offline tests (from community/)
```

The week is an ISO week in UTC (Monday to Sunday); the default is the current one. 2026-W50 is Leeway Week #1.
`--ref` is the branch to read (default `HEAD`; use `main`). `--out` also writes `digest.json`, `x-thread.txt`,
`telegram.html` and `claims.md`.

## Where each part comes from

| Part | Source | Rule |
|---|---|---|
| Shipped: releases | `CHANGELOG.md`, `## Server` and `## Leeway Guard` version headings | Dated headings `(YYYY-MM-DD)` inside the week; undated headings that are new in the week, dated by the commit that added them. Guard "built, not uploaded" reads "built, not in the stores yet"; "(preview)" stays in the title. Release notes link when `docs/releases/v<version>.md` exists |
| "on npm" | `registry.npmjs.org/-/package/leeway-mcp/dist-tags` (read only) | Only for the version that is npm's `latest` dist-tag. A mismatch, an unreachable registry or `--offline` leaves the claim out |
| Shipped: on main | git, first-parent revisions before the week's start and end | Commits that landed in the week, by area (server, Guard, site, community, docs; area = where most changed files are). At most 6 highlights, chosen by message rules: security first, then features, then fixes, round-robin over areas. Highlights come only from commits on main's first-parent line (never from merged contributor commits), and a commit subject is author-written, so it must be plain ASCII after NFKC (no homoglyphs or invisible characters), carry no URL, host, dotted name, e-mail or @mention, and pass the wording rules and a third-party-claim list (partner, official, airdrop, sponsor, ...). Bot commits, merges and chores never count |
| Burned | `site/token/burns.json` (written by `community/burns/snapshot.mjs`), newest snapshot | Burns with a block time in the week, and the running total up to the week's end, both through `burnSummary()` (whole tokens rounded down, percent half-up to 0.01%, count). `--refresh-burns` reads the chain live instead. No snapshot: no burn post |
| Break Leeway | `community/bounty/rounds/<round>-program.json` / `-scoreboard.json` / `.json` with their `.sig`, key from `community/bounty/config.json`; `site/break-leeway/<round>.json` | Only files whose manifest matches and whose signature verifies against the owner key, and that key must match the fingerprint pinned in `lib.mjs` (`OWNER_KEY_SHA256`, or env `LEEWAY_OWNER_KEY_SHA256` after a rotation), so config.json cannot vouch for files changed in the same commits. A key change in config.json during the week prints a `!!! WARNING` at the top. Unsigned, foreign-signed, tampered or absent: "not open yet" / "No scores yet". Status from `roundStatus()` at the week's end (or now, if earlier). Leaderboard moves against the signed scoreboard at the week's start. Handles are GitHub handles and are never written as X mentions |
| Metrics | `site/metrics/latest.json` | GitHub stars and npm weekly downloads. A `null` value stays unknown and is not posted |
| Next | `docs/ROADMAP.md`, `## Now` | Headings not marked ✅, in order, without dates |

## Output rules

- X: every post at most 280 characters as X counts them (links 23, emoji and other wide characters 2), numbered
  `i/n`. Items are dropped from the end of a post until it fits.
- Telegram: HTML parse mode, every value HTML-escaped; at most 4096 characters, or 1024 with `--caption` (a photo
  caption). Burn tx links, highlights, area counts, full release lines, roadmap items and the metrics line are dropped,
  in that order, until it fits.
- Wording from STRATEGY.md is enforced: no prices or `$` amounts, no yield / earn / APY, no staking or holder rewards,
  never "audited" or "independent". A digest that breaks a rule or a limit is refused, not printed.
- A week with a release always names it in post 1 (long statuses are cut to about 40 characters); "No release" is never printed for such a week.
- Highlight rows in the claims table are marked "AUTHOR-WRITTEN, CHECK BEFORE POSTING".
- The claims table has one row per claim, pointing to a file at a commit, a commit, the npm dist-tags read, or a tx on
  Robinhood Chain.

## The creative

`docs/twitter/creatives/leeway-week/` holds the recurring image ("Leeway Week #N", four blocks: Shipped, Burned,
Break Leeway, Next), filled from the digest's `card` object:

```
SHOT=<path to the twitter skill's shot.js> PWM=<playwright-core dir> CHROME=<chrome.exe> \
  node docs/twitter/creatives/leeway-week/render.mjs --week 2026-W50 --ref main
```

It writes `leeway-week-<week>-1x1.png` (1080x1080) and `-16x9.png` (1600x900) at device scale 2, one browser at a
time. `--data digest.json` renders from a saved digest instead.

## Workflow

`.github/workflows/leeway-week.yml` (Actions > Leeway Week digest > Run workflow; no schedule) runs the tests, builds
the digest from `main` and uploads it as the `leeway-week-digest` artifact. It cannot write to the repository and posts
nothing.
