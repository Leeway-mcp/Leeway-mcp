# Public weekly metrics

Feeds [leeway.icu/metrics.html](https://leeway.icu/metrics.html). One rule: **only real numbers from public
sources, each with its source link and fetch time. Nothing is estimated.** When a source has no data or
cannot be reached, the value is `null` and `note` says why; the page shows "Not available yet".

```
cd community && npm ci
node metrics/snapshot.mjs          # writes site/metrics/latest.json, updates site/metrics/history.json
npm run test:metrics               # offline, every source mocked
```

`GITHUB_TOKEN` is optional (higher GitHub API rate limit). `--out-dir <dir>` writes somewhere else.

## Sources

| Metric | Source |
|---|---|
| Stars, forks | `api.github.com/repos/Leeway-mcp/Leeway-mcp` |
| Open issues, open pull requests | GitHub search API (`is:issue is:open`, `is:pr is:open`), because `open_issues_count` mixes both |
| Contributors | `/contributors?anon=1`, all pages |
| Commits, last 7 days | `/commits?since=<run time - 7 days>`, default branch, all pages |
| npm versions, latest, release date | `registry.npmjs.org/leeway-mcp` |
| npm downloads, last 7 days | `api.npmjs.org/downloads/point/last-week/leeway-mcp` (404 for a new package: `null` + note) |
| Firefox average daily users, weekly downloads, version | `addons.mozilla.org/api/v5/addons/addon/leeway-guard/` |
| Chrome version, users | Chrome Web Store listing page (no public API). Users only if the listing shows a count, else `null` |
| Burned, % of supply, burn count | `community/burns/snapshot.mjs` `readBurns()` over the Robinhood Chain public RPC |
| Holders | Replays every `Transfer` log of the token since its deploy block (`community/rewards/lib.mjs` `replayBalances`) and counts balances above zero. The zero address and `0x…dEaD` are not counted; contracts holding tokens (e.g. the launch pool) are |
| Site visitors | `null`: private analytics pending (the log-based traffic report is private) |

## History

`history.json` keeps numeric values only, one entry per ISO week (`2026-W49`). A second run in the
same week replaces that week's entry. Weeks where a value was unavailable simply lack that key; the
sparkline skips them rather than filling a gap.

## Automation

`.github/workflows/metrics.yml` runs every Monday 06:17 UTC and on demand, then commits the two JSON
files to `main`. It is the only job with `contents: write`. To stop it: GitHub > Actions > Weekly public
metrics > Disable workflow.
