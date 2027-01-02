# Release checklist: Leeway MCP 1.14.0 (owner steps, in order)

## 1.14.0, the first npm release after 1.9.1

The release branch is **`release/1.14.0`**, made from `rc/1.14.0` (`int/1.14`, the token-metadata fix and `origin/main`
merged, then the fixes of the final review). It carries the work built as 1.10.0, 1.11.0, 1.12.0 and 1.13.0, none of
which was published on npm. The publish kit is `D:\leeway-review\release-next\` (`PUBLISH-KIT.md`, `publish-1140.ps1`).
Sections 0 to 9 below are the 1.9.0 checklist. For 1.14.0 follow them from step 1 with these substitutions, except
where this section says otherwise:

| In the 1.9.0 steps | For 1.14.0 |
|---|---|
| `1.9.0`, `v1.9.0`, `INTEGRITY['1.9.0']` | `1.14.0`, `v1.14.0`, `INTEGRITY['1.14.0']` (after `'1.9.1'`) |
| `release/1.9.0-main`, worktree `D:\leeway-wt-190-main` | `release/1.14.0` |
| the fresh clone `D:\leeway-release190` | `D:\leeway-release1140` |
| `D:\leeway-tmp\publish-190`, `publish-190.ps1` | `D:\leeway-tmp\publish-1140-claude`, `publish-1140.ps1` in `D:\leeway-review\release-next\` |
| plugin 1.1.5 | plugin 1.1.7 |

What does not apply to 1.14.0: step 0 (the 1.5.4 port, the transplant reviews and the owner decisions were 1.9.0's);
`LAB_VERSION` and `MERCHANT_RELEASE` stay `1.9.0`; Leeway Guard stays 0.4.2 on main (its JSON-LD and the CHANGELOG
Guard section) until the stores serve 0.4.6.

- [ ] **Hands-on review** of the release candidate: `D:\leeway-review\wave8\int-114\FINAL-REVIEW.md`
  (SHIP-AFTER-FIXES; F2 to F10 are on `rc/1.14.0`, F1 is the release commit).
- [ ] **The release commit** "Release 1.14.0": the version fields (PUBLISH-KIT B1), the plugin 1.1.7 (`plugin.json`,
  its README pin and changelog, the root README pin), the Leeway scan action default, the CHANGELOG heading
  `### 1.14.0 · … (<DATE>)`, `docs/releases/v1.14.0.md` (no advisory ids: the advisories are published on GitHub afterwards), ROADMAP ("Last
  updated", "Where we are", the 1.14.0 section), the homepages' latest-release badge, "MCP tools in v1.14.0" and the
  Leeway MCP JSON-LD `softwareVersion` (EN, ZH, KO), the Mini App `site/app/release.json` and `SINCE_ON_NPM`, and
  `SECURITY.md`. On it, these print nothing:

  ```bash
  git grep -n -E -e "\"version\": \"1\.(9\.[01]|[5-8]\.[0-9]+)\"" -e "leeway-mcp@1\.(9\.[01]|[5-8]\.[0-9]+)" -e "LEEWAY_VERSION:-1\.9\.1" -e "VERSION( =|=) ?'?\"?1\.9\.1" -e "version: '1\.9\.1'" -e "default: \"1\.9\.1" -- server/package.json server/server.json server/mcpb/manifest.json server/Dockerfile deploy/docker/docker-compose.yml claude-plugin/.mcp.json server/src/index.js server/src/tools.js actions/leeway-scan/src/main.mjs actions/leeway-scan/action.yml
  git grep -n -e "npx -y leeway-mcp@1\.9\.1" -- README.md claude-plugin/README.md
  git grep -n -e "(unreleased)" -e "Unreleased (next)" -e "2026-12-XX" -e "GHSA-D[0-9]" -- CHANGELOG.md docs/ROADMAP.md docs/releases/v1.14.0.md
  ```

- [ ] **OFAC list:** dated 2026-12-18; `doctor` warns from 2027-01-17. A refresh changes `server/src/`, so it is its own
  reviewed commit before the release commit, never part of it.
- [ ] **Before the INTEGRITY commit (step 4):** in the worktree you commit in, `git symbolic-ref --short HEAD` prints
  `release/1.14.0` and `git rev-parse HEAD` prints the release commit. `git diff --stat $REL HEAD -- server/` prints
  nothing afterwards.

## 1.9.1, a patch release on 1.9.0

The release branch is **`release/1.9.1`** (worktree `D:\leeway-wt-rel-191`, in the repository `D:\leeway-release152`),
made from `next/1.9.1-b`, on top of the 1.9.0 release (`efe3bc6a`) and its `INTEGRITY['1.9.0']` commit (`8708a58c`).
Sections 0 to 9 below are the 1.9.0 checklist. For 1.9.1 follow them from step 1 with these substitutions, except
where this section says otherwise:

| In the 1.9.0 steps | For 1.9.1 |
|---|---|
| `1.9.0`, `v1.9.0`, `INTEGRITY['1.9.0']` | `1.9.1`, `v1.9.1`, `INTEGRITY['1.9.1']` (after `'1.9.0'`) |
| `release/1.9.0-main`, worktree `D:\leeway-wt-190-main` | `release/1.9.1`, worktree `D:\leeway-wt-rel-191` |
| the fresh clone `D:\leeway-release190` | `D:\leeway-release191` (`git clone --branch release/1.9.1 D:/leeway-release152 D:/leeway-release191`) |
| `D:\leeway-tmp\publish-190`, `publish-190.ps1` | `D:\leeway-tmp\publish-191`, the kit in `D:\leeway-review\rel-191\` |
| plugin 1.1.5 | plugin 1.1.6 |

What does not apply to 1.9.1: step 0 (the 1.5.4 port, the transplant reviews and the owner decisions were 1.9.0's);
the "available from 1.9.0" labels, `LAB_VERSION` and `MERCHANT_RELEASE` (they name the release that first carried the
lab features and stay `1.9.0`); the 1.9.0 banners, the DRAFT comment and the ROADMAP placeholders of step 2.

- [ ] **Hands-on review** of the release candidate: `D:\leeway-review\pkg11-191b\HANDSON-191.md` (SHIP WITH NOTES on
  `cea6d39b`; F1 is reworded and F6 is the release commit).
- [ ] **The release commit** "Release 1.9.1" (one commit on `release/1.9.1`): the version fields of the table "Version
  fields" below, the plugin 1.1.6 (`plugin.json`, its README pin and changelog), the CHANGELOG heading
  `### 1.9.1 · … (<DATE>)`, `docs/releases/v1.9.1.md`, ROADMAP ("Last updated", "Where we are", the 1.9.1 section) and
  the homepages' latest-release badge, "MCP tools in v1.9.1" and the Leeway MCP JSON-LD `softwareVersion` (EN, ZH, KO
  in the same commit). The What's new cards stay 1.9.0's. On it, these print nothing:

  ```bash
  git grep -n -E -e "\"version\": \"1\.(9\.0|[5-8]\.[0-9]+)\"" -e "leeway-mcp@1\.(9\.0|[5-8]\.[0-9]+)" -e "LEEWAY_VERSION:-1\.9\.0" -e "VERSION( =|=) ?'?\"?1\.9\.0" -e "version: '1\.9\.0'" -e "default: \"1\.9\.0" -- server/package.json server/server.json server/mcpb/manifest.json server/Dockerfile deploy/docker/docker-compose.yml claude-plugin/.mcp.json server/src/index.js server/src/tools.js actions/leeway-scan/src/main.mjs actions/leeway-scan/action.yml
  git grep -n -e "npx -y leeway-mcp@1\.9\.0" -- README.md claude-plugin/README.md
  git grep -n -e "(unreleased)" -e "2026-12-XX" -- CHANGELOG.md docs/ROADMAP.md docs/releases/v1.9.1.md
  ```

- [ ] **OFAC list:** dated 2026-12-18; `doctor` warns from 2027-01-17. A refresh changes `server/src/`, so it is its own
  reviewed commit before the release commit, never part of it.
- [ ] **Before the INTEGRITY commit (step 4):** in the worktree you commit in, `git symbolic-ref --short HEAD` prints
  `release/1.9.1` and `git rev-parse HEAD` prints the release commit. `git diff --stat $REL HEAD -- server/` prints
  nothing afterwards.
- [ ] **Leeway Guard:** the 1.9.1 Guard fix (GHSA-gpfr) ships only with a Guard build (`extension/manifest.json` is
  still 0.4.2); `npm publish` does not deliver it. The site's verifier copy ships with the site deploy.

## The 1.9.0 checklist

The release branch is **`release/1.9.0-main`** (worktree `D:\leeway-wt-190-main`, in the repository
`D:\leeway-release152`). It is built on the rewritten `main` history (`59b2f08d`, the identity scrub of 2026-12-23;
nothing from the old history is reachable from it) and carries:

- the 1.9 chain: the work prepared as 1.6.0, 1.7.0 and 1.8.0 (the MCP spend firewall and its wallet presets, Circle
  Gateway, portable mandates and anchors, reservations for authorized maximums, merchant statements, the MCP Apps card
  set) and 1.9.0 itself (`leeway-mcp setup`, owner trust labels, probation for an unconfirmed owner key, x402 in USDG on
  Robinhood Chain);
- the features transplanted onto it: the stop switch and `watch`, the allowance watchdog and alerts, the agent key in
  the OS keystore, `isolate`, agent self-stop (`stop_spending`), the circuit breaker, `try --gateway`, the receipts
  page. The transplant record is `D:\leeway-review\release-190\REPORT.md` (one commit per component, source branch and
  hash in each message).

**The release plan (owner, 2026-12-23): 1.5.4, then one 1.9.0.** 1.6.0, 1.7.0 and 1.8.0 are never published on their
own: their features reach npm in 1.9.0, and there is no `v1.6.0`, `v1.7.0` or `v1.8.0` tag or GitHub Release (step 5).
npm `latest` is **1.5.3** until 1.5.4 ships from `release/1.5.4-r1`. Ship 1.9.0 only on the owner's explicit call
("ship 1.9.0"), after a hands-on review of the release head.

The 1.8.0 checklist this one replaces, with the merge history and suite runs of the 1.6.0 to 1.9.0 branches, is in
`git show d175974f:docs/releases/RELEASE-CHECKLIST.md`. What worked there (fresh clone, owner publish without pipes,
`INTEGRITY` before the tag) is kept below.

## What is left before 1.9.0 can ship

1. **1.5.4 published and ported** (step 0): 1.5.4 on npm, then merged into this branch (forecast: conflicts in
   `policy.js`, `execute.js`, `ownerstate.js`, `run-tests.mjs`, `firewall.js`, `approvals.js`, `configfile.js`,
   `README.md`, plus the ROADMAP summary, the homepage, the plugin pin and the CHANGELOG head), with the sent
   reservations shipped whole (step 0).
2. **Feature freeze** (2026-12-27 in the plan), then the full suite list on the release head (step 1).
3. **Red team and hands-on review** of the release head, focused on the merge points (step 0).
4. **The release commit** (step 2): dates, banners, the DRAFT comment, the OFAC refresh if due.
5. **Publish, `INTEGRITY`, push, tag, pins, announce, deploy** (steps 3 to 9).

## 0. Before anything else

- [ ] **1.5.4 is on npm and on `main`:** `npm view leeway-mcp version` prints `1.5.4`; `origin/main` has the 1.5.4
  release, `INTEGRITY['1.5.4']` in `actions/leeway-scan/src/main.mjs` and the 1.5.4 action pins.
- [ ] **1.5.4 ported into this branch**, by content, never by merging an old-history branch. Every 1.5.4 fix must reach
  the 1.9.0 code paths too (the gateway, Circle, mandates and the stop switch do not exist in 1.5.4). Rerun the 1.5.4
  regression suites here.
- [ ] **Sent reservations ship whole.** 1.5.4 turns a reservation into a sent one right before a signed x402 or MPP
  authorization leaves the process (`markSent`, `policy.js`; called in `execute.js`), and the next ledger lock holder
  turns a sent reservation still open 10 minutes after its send into that ledger spend (`convertSent`, run by
  the ledger lock `withLock` right after `drainJournal`). 1.9.0 must ship **both**, together with 1.5.4's other reservation changes
  (`releaseClaim` never releases a sent reservation; a sent id is kept 7 days so a late `record()` is not written
  twice). `markSent` without `convertSent` leaves sent reservations open for ever; `convertSent` without `markSent`
  never sees one. Check after the port:
  - `git grep -n "export function markSent\|function convertSent\|convertSent()" -- server/src` finds both, and
    `withLock` calls `convertSent()`;
  - the 1.9.0 reservation paths (authorized maximums for x402 `upto` and MPP, Circle Gateway holds, `reserveAgain`)
    keep working next to sent reservations: `r1-unrecorded-spend` (crash-x402, crash-mpp), `reservations`,
    `reserve-x402-upto`, `circle`, `circle-170`, `grant-race` and `hold-day-boundary` pass on the merged head.
- [ ] `git fetch origin`, then `git merge-base --is-ancestor origin/main release/1.9.0-main && echo ok`. The metrics,
  supply and burn bots commit to `main` often (data files under `site/`): if `main` has moved, merge it (no `server/`
  change) and rerun `check-site-claims` (see "GitHub main" below).
- [ ] **Hands-on reviews** by a reviewer agent that runs the branch, not one that only reads the diff:
  - the transplant merge points (REPORT.md section 3): stop and probation in `consume()`, the breaker's `stopLocked`
    inside `appendEntry`, the self-stop display in `stopIn`, `key export`/`key remove` and the Telegram Revoke button
    with an owner key on probation;
  - the 1.5.4 port and the sent reservations above;
  - the release head after the release commit (step 2). Verdict "ship", or fixes first.
- [ ] **Red team** of the merged 1.9.0 head (the stop switch and breaker had theirs on their branches: R1, R2, breaker
  R1). Open from the integration report: the breaker threshold values are the owner's call (`docs/BREAKER.md`).
- [ ] **Owner decisions**, each on its own call; the defaults below are what ships:
  - Q1 `PROBATION_FOR_KEYS_ADOPTED_BEFORE_190 = false` and Q2 `CONFIRMATION_CHANNELS = ['telegram']`
    (`server/src/ownertrust.js`; `v1.9.0.md` "Owner decisions behind the defaults");
  - `stop_spending` only with `LEEWAY_AGENT_SELF_STOP=1`; the breaker off unless `LEEWAY_BREAKER=on`; allowance alerts
    off; `isolate` never by default (`doctor` suggests it); Telegram can stop but not resume on a keyed install;
  - from the 1.8.0 list: mandates do not cover gateway spends; MPP `session` and x402 `batch-settlement` stay refused;
    cards stay `preview`; anchors go to `0x…dEaD` by default; merchant statements ship as a preview; Circle ships as a
    preview, with "no dedicated red-team pass" for Circle and the upstream records unless one runs first.
- [ ] **Owner's call** to release 1.9.0.

## 1. Before release day

- [ ] **Tests on the release commit** (rerun after any change). From `server/`, the suites of
  `node scripts/run-tests.mjs --list`, one at a time under the shared lock `D:\leeway-tmp\test.lock`, with HOME,
  USERPROFILE, TEMP, TMP, TMPDIR, APPDATA and LOCALAPPDATA in scratch, every `LEEWAY_*` unset, `LEEWAY_CONFIG=none`,
  `LEEWAY_UNKEYED_OWNER=agent-can-approve` and **`LEEWAY_LIVE_TESTS=1`**: without it, a run outside CI reports the live
  checks (Base Sepolia, price feeds, the public bundler) as skipped when the network fails, and `npm test` ends with
  "N live check(s) skipped (network)". With it, every live check counts, as on GitHub Actions. After each run, `~/.leeway-mcp` and `AppData\{Local,Roaming}\leeway-mcp` of
  the OS user must not exist. `test/x402.js` runs out of memory on this laptop: run it, or the full `npm test`, in CI.
  Also `npm run test:boot`, the extension, community, action and Python tests, `node scripts/container-smoke.mjs` and the
  `npm pack` smoke. Suites to see pass by name:
  - the transplanted features: `spend-stop`, `watch`, `watch-probation`, `stop-fresh-folder`, `redteam-stop-r1`,
    `redteam-stop-r2`, `agent-self-stop`, `breaker`, `redteam-breaker-r1`, `allowances`, `allowance-alerts`,
    `keystore`, `isolate`, `redteam-isolate-r1`, `try-gateway`, `console`;
  - 1.9.0: `setup`, `owner-probation`, `owner-probation-3`, `owner-probation-4`, `owner-notice`, `owner-setup-ack`,
    `x402-usdg`, `x402-usdg-e2e`, `scripts/e2e-usdg-live.mjs --mock`;
  - 1.6.0 to 1.8.0: `wallet-presets`, `upstream-records`, `printable-180`, `hold-day-boundary`, `scan`, `scan-repo`,
    `scan-links`, `circle`, `circle-170`, `circle-170-review`, `circle-e2e-arc`, `reservations`, `reserve-x402-upto`,
    `grant-race`, `mcp-spend-firewall`, `mcp-spend-firewall-hardening`, `review-160-*`, `integration-160`,
    `examples-160`, `mandates`, `mandates-core`, `anchor`, `merchant-statements`, `early-dispatch`, `mcp-apps-cards`,
    `mcp-apps-ui`;
  - 1.5.4 (after the port): its regression suites, `r1-unrecorded-spend` included;
  - claims: `check-site-claims`, `lab-claims`, `npm-label-claims`, `i18n-claims`, `image-claims`, `pypi-claims`,
    `no-hold-points-claims`, `install-links`, `claude-plugin`, `release-workflow`, `crew-claims`, `crew-i18n`;
  - **upgrade scenarios, with the real older servers:** `older-versions`, `ownerstate-parity` and `roster-chain` with
    `LEEWAY_TEST_OLDER_152` / `LEEWAY_TEST_OLDER_153` naming installed npm 1.5.2 and 1.5.3 packages (and a 1.5.4
    package once the tests take one), `upstream-records`, `owner-probation-4` (the 1.5.1-or-earlier path) and
    `owner-probation` (with `LEEWAY_TEST_OLDER_180` naming a 1.8.0 build).
- [ ] **`npm pack --dry-run`** in `server/` gives `leeway-mcp@1.9.0`, with `src/upstream-presets/` and no `test/`,
  `bench/`, `site/` or `actions/`. Its integrity is a cross-check only: the value to pin is the one `npm view` prints
  after the publish.
- [ ] `node server/scripts/check-site-claims.mjs --base github/main` fails only "homepage v1.9.0 is published on npm".
  Rule 11e passes: every section of a site page that names a 1.6.0 to 1.8.0 feature says "available from 1.9.0"
  (`LAB_VERSION`), and the translated homepages carry "1.9.0 起可用" / "1.9.0부터 사용 가능" as often (i18n-claims).
- [x] **OFAC list.** Refreshed on 2026-12-24 to the list dated **2026-12-18** (`server/src/sanctions.js` `BUNDLED_PIN`);
  `doctor` warns once it is 30 days old (2027-01-17). **Refresh it in the release commit if release day is after about 2026-12-24**:
  `cd server && npm run update-sanctions`, review the diff, `node extension/scripts/sync-core.mjs`, `npm run sync-site`,
  commit `server/src/sanctions-ofac-sdn.json`, `server/src/sanctions.js` and both copies together, and update the
  CHANGELOG line. The malicious-address list is static.
- [ ] **New settings default to off** (owner decision): `LEEWAY_AGENT_SELF_STOP` unset (36 tools; 37 only with `=1`),
  `LEEWAY_BREAKER` off, `LEEWAY_ALLOWANCE_ALERTS` off, `LEEWAY_AGENT_KEY_STORE` empty (the key file), `isolate` never
  run by Leeway itself. Previews stay previews: the spend firewall, the presets (`live_tested: false`),
  `LEEWAY_CIRCLE`, `LEEWAY_SIGNER=circle`, `LEEWAY_MANDATES`, merchant statements, `LEEWAY_MCP_APPS=preview`, every
  1.5.x preview. Nothing that ships sets `LEEWAY_UNKEYED_OWNER` except the testnet templates and demos with throwaway
  state: `git grep -n LEEWAY_UNKEYED_OWNER -- . ':!*.md'`.
- [ ] **Mini App game re-check** (`docs/MINIAPP.md` "Version", on `main` once `site/miniapp-ship` is merged; merge
  `main` in first). Run `LEEWAY_GAME_SERVER_SRC=D:/leeway-wt-190-main/server/src node site/app/core/test/game.test.mjs`
  and look at `usdShown` (how amounts are printed in the reasons), `fitsBudget` (the per-payment and daily checks still
  park, not deny, and in which order the reasons are joined) and `consume(…, use)` (1.9.0's `execute.js` calls
  `consume(approvalId, params, bindId, use)`; the game test's `blocked: approval <id> is pending` check expects three
  arguments and fails until it is updated). `VERSION` in `site/app/core/game.js` does **not** move yet: step 6.
- [ ] **Leeway Guard.** 1.9.0 changes the shared cores the extension carries (`extension/lib/verified-core.js`: owner
  labels and the mandate type; `extension/lib/onchain.js`: the Permit2 revoke), and 1.5.4 changes Guard too (its
  `rt154-*` fixes). Decide with the owner whether a new Guard version ships with 1.9.0. If it does:
  - `extension/manifest.json` `version` one patch above the store build (0.4.2 today), `node extension/scripts/sync-core.mjs --check`,
    the extension tests, then `node extension/scripts/pack.mjs` builds `dist/leeway-guard-<v>-{chrome,edge,firefox}.zip`;
  - the JSON-LD `softwareVersion` of "Leeway Guard" on the three homepages follows the manifest (check-site-claims
    compares them), so change the manifest only in the same commit as the homepages;
  - the owner uploads the zips (`docs/distribution/GUARD-STORES.md`); "live" wording on the site and in
    `extension/README.md` changes only once a store serves that version.
- [ ] **Claude Code plugin.** `claude-plugin/.mcp.json` pins `leeway-mcp@1.9.0` and the plugin is 1.1.5, one patch
  above 1.5.4's plugin 1.1.4 (which starts `leeway-mcp@1.5.4`; release/1.5.4 is merged into this branch), so
  `claude plugin update` picks it up. If `main` has moved its plugin past 1.1.4 since, move this one patch above it.
  The marketplace reads `main`, so the pin goes live only after the publish (step 4).

**GitHub main.** A clone's `origin/main` can be stale. Every `check-site-claims` run here uses the real GitHub `main`:

```bash
git fetch https://github.com/Leeway-mcp/Leeway-mcp.git +main:refs/remotes/github/main
node server/scripts/check-site-claims.mjs --base github/main
```

### Version fields

| Where | On the branch now | In the release commit |
|---|---|---|
| `server/package.json`, `server/package-lock.json`, `server/server.json` (`version`, `packages[0].version`) | `1.9.0` | `1.9.0` |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })`, `server/mcpb/manifest.json`, `server/Dockerfile` `ARG VERSION` | `1.9.0` | `1.9.0` |
| `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | `1.9.0` | `1.9.0` |
| `examples/adapters/*/package-lock.json`, `examples/paid-mcp/package-lock.json` (the linked `leeway-mcp` entry) | `1.9.0` (`d175974f`) | `1.9.0` |
| `claude-plugin/.mcp.json`, `claude-plugin/README.md`, `README.md` (plugin section) | `leeway-mcp@1.9.0`, plugin 1.1.5 | `leeway-mcp@1.9.0`, plugin one patch above `main`'s |
| `actions/leeway-scan/src/main.mjs` `DEFAULT_VERSION`, `action.yml` `default`, its README inputs table | `1.9.0` (`d175974f`) | `1.9.0` (its `INTEGRITY` entry follows in step 4; until then the action test reports one todo) |
| `server/scripts/lab-claims.mjs` `LAB_VERSION`, `server/scripts/merchant-claims.mjs` `MERCHANT_RELEASE` | `'1.9.0'` (`e331f15a`) | `'1.9.0'`. Both are under `server/`, which must not change after the publish |
| `CHANGELOG.md` 1.9.0 heading | `(2026-12-XX, unreleased)` | `(<DATE>)` |
| `site/index.html`, `site/zh/index.html`, `site/ko/index.html` | badge `v1.9.0`, JSON-LD `1.9.0`, "MCP tools in v1.9.0" (36), "What's new · v1.9.0" with the owner-first, stop switch and allowance cards (`f70b23bf`); post date `[December XX, 2026]` / `[2026 年 12 月 XX 日]` / `[2026년 12월 XX일]` | the same, with the post date and `datetime` set |
| **After the publish** (step 6) | | the policy check action pin, `docs/POLICY.md`, `site/developers.html` (`[ Developers · v1.5.3 ]` today), the "available from 1.9.0" labels, `site/compare.html`, the scan action README example, `docs/distribution/*`, `docs/REGISTRY.md`, the Mini App `VERSION` |

On the release commit these print nothing:

```bash
git grep -n -E -e "\"version\": \"1\.[5-8]\.[0-9]+\"" -e "leeway-mcp@1\.[5-8]\.[0-9]+" -e "LEEWAY_VERSION:-1\.[5-8]\.[0-9]+" -e "VERSION( =|=) ?'?\"?1\.[5-8]\.[0-9]+" -e "version: '1\.[5-8]\.[0-9]+'" -e "default: \"1\.[5-8]" -- server/package.json server/server.json server/mcpb/manifest.json server/Dockerfile deploy/docker/docker-compose.yml claude-plugin/.mcp.json server/src/index.js server/src/tools.js actions/leeway-scan/src/main.mjs actions/leeway-scan/action.yml
git grep -n -e "npx -y leeway-mcp@1\.[5-8]\.[0-9]" -- README.md claude-plugin/README.md
```

## 2. The release commit (on `release/1.9.0-main`, after step 0)

One commit, "Release 1.9.0". It sets the date and drops the "not on npm yet" wording everywhere except the site's
"available from 1.9.0" labels (rule 11e keeps those until npm has 1.9.0; step 6 removes them):

- `CHANGELOG.md`: `### 1.9.0 · The owner is a person (<DATE>)` instead of `(2026-12-XX, unreleased)`; replace the
  paragraph "Not on npm; the release date is not set …" by one sentence on what 1.9.0 carries (1.6.0 to 1.8.0, never
  published on their own, and the stop switch and new guards). The 1.8.0, 1.7.0 and 1.6.0 headings keep "(never
  published separately; included in 1.9.0)".
- `docs/releases/v1.9.0.md`: drop the DRAFT comment (it lists the release conditions: the Q1 and Q2 defaults, a
  hands-on review, the Limit Bench rerun on the release commit); if an owner item of step 0 ran, say what it found.
- **The 1.9.0 banners**, "(not on npm yet)" removed, the rest of each banner kept ("New in 1.9.0", its default):
  `docs/STOP.md`, `docs/WATCH.md`, `docs/AGENT_SELF_STOP.md`, `docs/BREAKER.md`, `docs/ALLOWANCES.md` (two banners,
  lines 3 and 175), `docs/TRY.md` (the `try --gateway` banner), `docs/KEYSTORE.md`, `docs/ISOLATE.md`; and the status
  line of `docs/E2E-USDG.md` ("part of 1.9.0 (`next/1.9.0-owner-first`), not on npm yet" becomes "in 1.9.0").
  Check: `git grep -n -i "not on npm yet" -- docs README.md server/README.md site ':!docs/releases' ':!docs/twitter'`
  prints nothing.
- `docs/ROADMAP.md`: the three `2026-12-XX` ("Last updated", the Leeway MCP row of "Where we are", the 1.9.0 section's
  "Published on npm as `leeway-mcp@1.9.0` on …", whose "(the date is set by the release commit)" goes too). The page is
  already written as of the publish.
- The shipping-log post date and `datetime` on the three homepages.
- The OFAC refresh if release day is after about 2026-12-24 (step 1).
- [ ] Commit it. That commit is the release commit, the `gitHead` npm records. Rerun the suites that read these files:
  `check-site-claims`, `image-claims`, `npm-label-claims`, `pypi-claims`, `i18n-claims`, `lab-claims`,
  `check-listings`, `tutorials`, `claude-plugin`, `mcp-apps-cards`, `examples-160`, `try-gateway`, and the scan action
  test. If the publish slips to another day, change the dates before the fresh clone, commit, rerun: that commit is
  then the release commit.
- [ ] `git grep -n -e 2026-12-XX -e "December XX" -e "12 月 XX" -e "12월 XX" -e "[^|]YYYY-MM-DD" -e "(unreleased)" -e "DRAFT, unreleased" -- CHANGELOG.md docs/ROADMAP.md docs/releases/v1.9.0.md site/index.html site/zh/index.html site/ko/index.html`
  prints nothing (`[^|]` skips `--since 7d|YYYY-MM-DD|ISO`, the `ledger export` usage in the 1.4.0 section: CLI syntax,
  not a date placeholder).

## 3. Publish to npm from a fresh clone (not a worktree)

With npm trusted publishing switched on, steps 3 to 5 are replaced by `docs/ops/TRUSTED-PUBLISHING.md` section 3 (CI
packs, the owner approves the publish in the `npm` environment). The steps below stay the fallback.

npm records `gitHead` only from a regular clone, and `release.yml` (`registry-checks`) refuses a version without one,
or one whose `server/` folder differs from the tag's. Never publish from `D:\leeway-wt-*` or any other git worktree.

**Claude** makes the fresh clone and checks it, with a scratch HOME and TEMP. Nothing is ever pushed from this clone.

```bash
git clone --branch release/1.9.0-main D:/leeway-release152 D:/leeway-release190
cd D:/leeway-release190
git status --short                                   # must print nothing
git rev-parse HEAD                                   # note it: the release commit ($REL)
node -p "require('./server/package.json').version"   # 1.9.0
cd server && npm pack --dry-run                      # leeway-mcp@1.9.0; no test/, bench/, site/, actions/
```

`D:\leeway-release190` must not exist yet. Claude also runs `npm publish --dry-run` in the clone's `server/` with a
scratch HOME and npm cache, and checks that it ends with `+ leeway-mcp@1.9.0`. The publish needs no `npm ci`
(`prepack` imports only Node built-ins and `src/new.js`; no `prepare` script).

**The owner** logs in and publishes, in a normal, interactive Windows PowerShell window with your own profile, not
Claude's shell. Claude writes `D:\leeway-tmp\publish-190.ps1` as for 1.5.3 (`Set-Location D:\leeway-release190\server`,
the transcript, `npm login --auth-type=web`, `npm publish --access public`). **No pipe and no redirection** on
`npm login` or `npm publish` (in 1.5.2 a `Tee-Object` made npm non-interactive and the 2FA step failed with `EOTP`).

```powershell
New-Item -ItemType Directory -Force D:\leeway-tmp\publish-190 | Out-Null
Start-Transcript -Path D:\leeway-tmp\publish-190\publish-transcript.txt
npm login --auth-type=web          # opens the browser; confirm with your 2FA
npm whoami
cd D:\leeway-release190
git rev-parse HEAD                 # the release commit Claude noted
git status --short                 # nothing
cd server
npm publish --access public        # approve the 2FA prompt in the browser
Stop-Transcript
```

An `E404` or `ENEEDAUTH` means the login has expired: log in again. When it is done, tell Claude "published".

**Claude** confirms the publish (the registry is asynchronous; retry for a few minutes):

- [ ] `npm view leeway-mcp@1.9.0 gitHead` prints `$REL`; `npm view leeway-mcp@1.9.0 version` prints `1.9.0`;
  `npm view leeway-mcp dist-tags.latest` prints `1.9.0`; `npm view leeway-mcp@1.9.0 mcpName` prints
  `io.github.Leeway-mcp/leeway-mcp`.
- [ ] `npm view leeway-mcp@1.9.0 dist.integrity`: note it as `$INT` for steps 4 and 6.
- [ ] From a scratch `HOME`: `npx -y leeway-mcp@1.9.0 --version` prints `1.9.0`; `... stop --status` exits 0 ("not
  stopped"); `... upstream presets` lists the presets; `... sanctions status` shows both bundled lists; `... doctor`
  runs, with the owner trust and circuit breaker (`off`, the default) rows and no stop switch row (shown only while
  spending is stopped).
- [ ] `node server/scripts/check-site-claims.mjs --base github/main` passes completely. "homepage v1.9.0 is published on
  npm" can pass only now, and rule 11e reports "published".

## 4. INTEGRITY, then push `main` (before the tag)

The `v1.9.0` tag must contain `INTEGRITY['1.9.0']`; without it `actions/leeway-scan@v1.9.0` refuses its own default
version (it fails closed).

- [ ] **The worktree you commit in is the release branch at the release commit:** in it, `git symbolic-ref --short HEAD`
  prints `release/1.9.0-main` and `git rev-parse HEAD` prints `$REL`. A detached HEAD, or one at another commit, would
  put the `INTEGRITY` commit off the release branch (`git worktree list` shows what each worktree has checked out).
- [ ] On `release/1.9.0-main`, add the entry after `'1.5.4'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs`:
  `'1.9.0': '<$INT, exactly as npm printed it>',`. There is no `'1.6.0'`, `'1.7.0'` or `'1.8.0'` entry: those versions
  are not on npm. Run `node --test actions/leeway-scan/test/action.test.mjs`: the todo "the default leeway-version has a
  pinned integrity" now passes. Commit: "Leeway scan action: pin the leeway-mcp 1.9.0 tarball integrity".
- [ ] **No `server/` change after the publish:** `git diff --stat $REL HEAD -- server/` prints nothing.
- [ ] **After the owner's OK:** `git fetch origin`; `git merge-base --is-ancestor origin/main release/1.9.0-main`. If
  `main` has moved, merge it first (no `server/` change) and rerun `check-site-claims --base github/main`.
- [ ] Push `main` as a fast-forward with a refspec: `git push origin release/1.9.0-main:main`. Never `--force`. Never
  push from the desktop checkout or from the fresh clone.

## 5. Tag `v1.9.0` at the `main` head (and no other tag)

```bash
git diff --stat $REL release/1.9.0-main -- server/     # must print nothing
MAIN=$(git rev-parse release/1.9.0-main)               # = origin/main after step 4
git tag -a v1.9.0 -m "Leeway MCP 1.9.0" $MAIN
git push origin v1.9.0
```

- [ ] **No `v1.6.0`, `v1.7.0` or `v1.8.0` tag**, now or later: `git ls-remote --tags origin 'v1.6.*' 'v1.7.*' 'v1.8.*'`
  prints nothing. `release.yml` makes a GitHub Release for every `v*` tag with `docs/releases/<tag>.md` as its notes:
  such a tag would publish a release npm never had.
- [ ] **Official MCP Registry:** in Actions → "Release", `registry-checks`, `publish-mcp-registry` and
  `verify-mcp-registry` pass, and the registry lists `1.9.0`:
  `curl -s "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp&version=1.9.0"`.
- [ ] **Claude Desktop bundle:** the `mcpb` job passes; the GitHub Release `v1.9.0` is **Latest**, carries
  `leeway-mcp-1.9.0.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, and its notes have no DRAFT comment.
- [ ] **Docker image:** "Publish Docker image" passes on the tag. The docs claim a published image only once
  `LEEWAY_IMAGE_PUBLISHED` is set, after `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.9.0 --owner Leeway-mcp`.
- [ ] **Announce workflow:** `announce.yml` waits for npm `latest` to be `1.9.0`; without the `TELEGRAM_BOT_TOKEN`
  secret it posts nothing and exits green (read the log). The Telegram post is then manual (step 7).
- [ ] `node server/scripts/check-listings.mjs` (a read-only report).

## 6. After the publish: the pins commit and the site checks

Only after `npm view leeway-mcp@1.9.0 version` prints `1.9.0` and the tag is pushed. Start with
`git fetch origin; git merge --ff-only origin/main`.

- [ ] **Policy check action, from 1.5.4 to 1.9.0:** `actions/policy-check/src/leeway.mjs`
  `DEFAULT_LEEWAY_VERSION = '1.9.0'`; `action.yml` `default: "1.9.0"`; its README (usage example `@v1.9.0`, defaults
  table, dry-run line); `docs/POLICY.md`. Regenerate `actions/policy-check/engine/` only with
  `node scripts/action-engine-lock.mjs --integrity $INT` (never `npm install`), confirm with `--check`, then run the
  policy check action tests (`diff`, `diff-soundness`, `action`; `export` separately).
- [ ] **Leeway scan action README:** the usage example becomes `actions/leeway-scan@v1.9.0` with `leeway-version: 1.9.0`.
- [ ] **Site, the labels go** (rule 11e no longer needs them, and keeping them would call a release unreleased):
  - "available from 1.9.0" leaves `site/developers.html`, `site/verify.html`, `site/x402-index.html`, `site/docs.html`
    (the quick start callout and the Owner commands heading), the hero's "New in 1.9.0" line and the What's new
    cards and shipping-log post of `site/index.html`; "1.9.0 起可用" and "1.9.0부터 사용 가능" leave `site/zh/index.html`
    and `site/ko/index.html` in the same places, in the same commit (i18n-claims compares the counts);
  - `site/developers.html` `[ Developers · v1.9.0 ]` after re-checking its facts against the 1.9.0 code; its "In the
    lab" section keeps "preview", "facts, not ratings" and "not a certification";
  - `site/compare.html` keeps "repository at v1.4.0" until its facts are re-read against a newer version;
  - `site/receipts.html` and `site/receipts/runs.json` (the run facts and their `software` field, in the same commit):
    the Siro run's "leeway-mcp 1.5.3, the version on npm" becomes "leeway-mcp 1.5.3 from npm (the latest release on
    2026-12-22)", and the Octio run's "A development build of leeway-mcp. USDG payments are not in a published release
    yet" becomes "A development build of leeway-mcp (USDG payments ship in 1.9.0)"; then `node server/test/receipts-page.js`;
  - `node server/scripts/check-site-claims.mjs --base github/main` still passes.
- [ ] **Mini App:** `export const VERSION = '1.9.0';` in `site/app/core/game.js` once 1.9.0 is on npm and on the
  homepage, then `node site/app/core/test/game.test.mjs`, `data.test.mjs`, `tg.test.mjs` and
  `node scripts/miniapp-claims.mjs` (it fails if `VERSION` is newer than the homepage's latest release). Record the
  1.9.0 change table under "Version" in `docs/MINIAPP.md`, as for 1.5.3.
- [ ] `docs/distribution/LISTINGS.md`, `docs/distribution/README.md` and `docs/REGISTRY.md` name `1.9.0` as npm `latest`.
- [ ] **`leeway-guard` (Python):** `LEEWAY_MCP_VERSION` in `python/leeway-guard/src/leeway_guard/client.py` waits for its
  own next release.
- [ ] `curl -sI https://registry.npmjs.org/leeway-mcp/-/leeway-mcp-1.9.0.tgz` answers 200; `git ls-remote --tags origin v1.9.0` lists the tag.
- [ ] `git diff --stat v1.9.0 HEAD -- server/` prints nothing. Commit "1.9.0 published: action pins, labels, Mini App
  version" and push `release/1.9.0-main:main` as a fast-forward (merge `origin/main` first if it moved).
- [ ] **Claude Code plugin:** from a clean Claude Code profile, `/plugin` installs the plugin from `main` and its server
  starts `leeway-mcp@1.9.0` read-only.

## 7. Telegram post and `announced.json`

- [ ] Dry run on `main`: `node community/announce/announce.mjs 1.9.0` prints the post with the v1.9.0 notes link.
- [ ] If the Announce run posted nothing, post to `@leewaymcp` by hand through @LeewayProBot (HTML, the channel's post
  style) once `npm view leeway-mcp version` says `1.9.0`. Note the message id.
- [ ] Add the `1.9.0` entry to `community/announce/announced.json` (`at`, `chat`, `message_id`, `manual`), never a
  version that was not posted. Run `node community/announce/test/announce.test.mjs`, commit "Announced 1.9.0 on
  Telegram", push to `main` as a fast-forward.
- [ ] **Final check:** `node server/scripts/check-site-claims.mjs --base github/main` passes completely.

## 8. Deploy the site

The VPS (`31.222.250.110`, user `leeway`) pulls `main` every 10 minutes and deploys a commit whose CI passed, so the
pushes of steps 4, 6 and 7 deploy the site. Post-publish site checks:

- [ ] https://leeway.icu/ shows the badge **v1.9.0**, the hero counter **36** tools, "What's new · v1.9.0" with the
  owner-first, stop switch and allowance cards, no "available from 1.9.0" (after step 6), and the 1.9.0 shipping-log
  post. `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.9.0` (and the Guard version).
- [ ] https://leeway.icu/zh/ and https://leeway.icu/ko/ show the same badge, counts and cards.
- [ ] https://leeway.icu/developers.html shows `v1.9.0` and the previews without "not released"; https://leeway.icu/verify.html
  and https://leeway.icu/x402-index.html without "available from".
- [ ] https://leeway.icu/docs.html lists `LEEWAY_AGENT_SELF_STOP`, `LEEWAY_BREAKER` and `LEEWAY_ALLOWANCE_ALERTS`
  and still says 36 tools.
- [ ] https://leeway.icu/receipts.html loads and verifies its receipts from the public RPCs.
- [ ] The Mini App (`/app/`) names 1.9.0 in its footnote after step 6.

## 9. Announce on X, then after the release

- [ ] X copy for 1.9.0 (`docs/twitter/copy/`), posted only after npm says `1.9.0` and the site is live. It must say:
  - Leeway cannot tell a person from an agent with a shell; 1.9.0 makes going first one command and limits a key that
    appears later (probation), it does not prove who the owner is;
  - the new guards are off by default or opt-in (self-stop, breaker, alerts, keystore, isolate); the gateway, presets,
    Circle, mandates and cards are previews, with what was and was not red-teamed or tried live;
  - "upgrade every Leeway process that shares a ledger together";
  - the threat model: defense in depth against an agent on the same machine, not a boundary; only isolation bounds
    total spend.

  Never "audited", "independent", "safe", "rug-proof", "unhackable", "guaranteed" or "anonymous"; no price talk.
- [ ] Log the posts in `docs/twitter/POST_LOG.md`.
- [ ] Open `### Unreleased` at the top of `CHANGELOG.md`.
- [ ] Open items, each on its own call: the release after 1.9.0 (ledger scale, policy templates, fuzzing, the Limit
  Bench badge); Season 2 of Break Leeway 3 to 5 days after 1.9.0; Freerein; a gateway run with a real upstream and MCP
  host; a recorded card-set run in Claude or ChatGPT; the 1.8.0 open items (review 180c P3-5a and P3-5d, the 1.5.3 open
  items).
