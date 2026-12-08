# 47 · Leeway policy check: a GitHub Action for policy pull requests (post after release)

**Post after release:** only once the release that contains `actions/policy-check/` (1.3.0 in the CHANGELOG, "Unreleased (1.3.0)") is tagged on GitHub and published on npm, so that `Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0` resolves. Replace "v1.3.0" if the release ships under another number.

Creative: none yet. A screenshot of the pull request comment (the "Loosens spending" list and the replay table, from `node actions/policy-check/test/dry-run.mjs` rendered in a test repository) would carry the X post; do not make one unless the owner asks.
Not claimed: that the diff proves a change safe (it compares rules one by one; another rule may cover what one stopped covering, and the replay and cases show the real effect), that it replaces review, a GitHub Marketplace listing (not published there), support for policy files outside GitHub, audits, prices. No "independent", no yield / earn / APY words.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct (not needed in this post).

## X · long (Premium)
```
Your agent's spending policy lives in a repo. Now its pull requests get reviewed like spending changes, not text changes.

Leeway policy check, a GitHub Action:
- runs policy check and your policy test cases
- compares the old and new file rule by rule, in the engine's canonical form. A reformat or a reorder is not a change
- lists what loosens spending: a budget raised, an allow-list widened, a deny rule removed
- replays a sample ledger: how many past spends would now be allowed, parked or refused
- one comment, updated on every push

A loosening fails the check until someone adds the policy-loosen-approved label.

uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0

Limits in code, not in the prompt.
leeway.icu
```

## X · short (no Premium) · 243 / 280 (leeway.icu counted as 23)
```
New: a GitHub Action for agent spending policies.

It diffs leeway.policy.json rule by rule, replays past spends, and fails a pull request that loosens a budget, an allow-list or a deny rule until a reviewer labels it.

leeway.icu
```

## Telegram · 888 / 1,024
```
Leeway policy check: a GitHub Action for teams that keep their agent's spending policy (leeway.policy.json) in a repository.

On every pull request that changes the file it:
- runs policy check and the repository's policy test cases;
- compares the old and new version rule by rule in the engine's canonical form (a reformat or a reorder is not a change);
- lists what loosens spending (a budget raised, an allow-list widened, a deny rule removed) and what tightens it;
- optionally replays a sample ledger: how many past spends would now be allowed, parked or refused.

One comment, updated on every run. A loosening fails the check until the pull request carries the policy-loosen-approved label (the name is configurable). Needs only the job's GITHUB_TOKEN.

uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0

Docs: github.com/Leeway-mcp/Leeway-mcp/tree/main/actions/policy-check
```

## Claims → source
| Claim | Source (branch `feat/policy-action`) |
|---|---|
| Runs policy check and the repository's policy test cases | actions/policy-check/src/main.mjs, src/leeway.mjs; README "Usage"; test/action.test.mjs |
| Compares rule by rule in the engine's canonical form; a reformat or reorder is not a change | actions/policy-check/src/diff.mjs (input: `policy check --json`); test/diff.test.mjs (fixtures `reorder`, `rename`) |
| Lists what loosens: budget raised, allow-list widened, deny rule removed | src/diff.mjs; test/diff.test.mjs (fixtures `budget-raise`, `allowlist-widened`, `deny-removed`, `loosen`); test/diff-soundness.test.mjs |
| Replays a sample ledger: allowed, parked, refused before and after | src/main.mjs `replayBoth` (`policy replay --json` under both versions); test/action.test.mjs (dry run) |
| One comment, updated on every run | src/github.mjs `upsertComment`; test/action.test.mjs ("one comment updated in place") |
| A loosening fails the check until the label is added; the label name is configurable | src/main.mjs verdict; action.yml `label`; test/action.test.mjs ("the label approves the loosening; the label name is configurable") |
| Needs only the job's GITHUB_TOKEN | action.yml `github-token` (default `github.token`), README "Usage" (`pull-requests: write`) |
