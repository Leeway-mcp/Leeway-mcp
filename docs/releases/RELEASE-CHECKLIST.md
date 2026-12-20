# Release checklist: Leeway MCP 1.5.3 (owner steps, in order)

Prepared on branch `release/1.5.3` (release candidate `2986e3d`, then the review fixes named below), on top of `main` `4e08556` (the 1.5.2 release with its `INTEGRITY` pin `ab5e9eb`, tag `v1.5.2`, the post-publish pins `cb430e1` and the 1.5.1 `announced.json` entry). On it: the 1.5.3 fixes and additions (merge of `fix/fight-walls`, `2b8c6c6`), the session recap in approval requests (`b8f544d`), the release commit "Release 1.5.3 (unreleased)" (`231f4df`), three release-candidate fixes (`26d1935` try transcript, `25b4068` try-page browser, `2986e3d` site copy of sanctions-core and the parity test), this checklist (`da3eae7`), and the fixes from the hands-on reviews of 2026-12-17 and 2026-12-18: `14b1a16` (ledger-lock limits decided at the time the lock was taken), `a6d0932` (the micro daily cap kept on 1.5.2 confirmations; non-finite counterparty budgets refused), and the round-2 and round-3 fixes listed in step 0 (open holds counted across 00:00 UTC, owner state records with a setting Leeway never writes ignored and set aside with the same rule as 1.6.0, a set-aside that cannot be made only warns, owner-facing wording). npm `latest` is **1.5.2** (published 2026-12-16). The version fields say **1.5.3**; the dates are still placeholders (`2026-12-XX`, `(unreleased)`) and are filled in at step 2.

Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed. Ship only on the owner's explicit call, after a hands-on review (step 0).

The 1.5.2 run is recorded in `D:\leeway-review\review-152\PUBLISH-NOW-1.5.2.md`, with its notes and DONE section. This checklist follows what worked there and fixes what did not.

## 0. Before anything else

- [x] **1.5.2 is on npm and on `main`:** `npm view leeway-mcp version` prints `1.5.2` (gitHead `9d2cd37`). `origin/main` has the release, `INTEGRITY['1.5.2']` in `actions/leeway-scan/src/main.mjs` (`ab5e9eb`, which tag `v1.5.2` points at), the 1.5.2 pins (`cb430e1`) and the 1.5.1 `announced.json` entry (`4e08556`). GitHub `main` was `4e08556` on 2026-12-18, and `release/1.5.3` contains it.
- [ ] **Burn #24 is not on `main` yet.** Its numbers sit on branch `site/burn-24` (`37b87d4`, on top of `4e08556`) in `D:\leeway-release152`, and they are not pushed. It changes `site/api/supply*`, `site/token/burns.json` and `site/index.html`. Before the push in step 4, either `main` must include it or `release/1.5.3` must be merged with it. Otherwise the push will not be a fast-forward. Do one of these:
  - push `site/burn-24` to `main` first (with the owner's OK), then merge `origin/main` into `release/1.5.3`;
  - merge `site/burn-24` into `release/1.5.3`, so the release push carries it. (`git merge-tree --write-tree release/1.5.3 site/burn-24` showed no conflicts on 2026-12-18.)

  Neither merge may touch `server/`. Do it before step 2, so the dated release commit already has it.
- [ ] Run `git fetch origin`, then `git merge-base --is-ancestor origin/main release/1.5.3 && echo ok`. The metrics, supply and burn bots commit to `main` often. If `main` has moved, merge `origin/main` into `release/1.5.3` again:
  - no `server/` change;
  - keep the 1.5.3 heading above the dated 1.5.2 section in `CHANGELOG.md`;
  - keep `main`'s `actions/` pins and its site data apart from the 1.5.3 changes.

  Then rerun `check-site-claims` and the community supply and digest tests.
- [ ] **Hands-on review** of the release candidate by a reviewer agent that runs it, not only one that reads the diff.
  - Round 1 (2026-12-17, `D:\leeway-review\final-153`): fixed in `14b1a16` and `a6d0932`.
  - Round 2 (2026-12-18, `D:\leeway-review\final-153\r2\REVIEW-153-r2.md`, on `a6d0932`): NEEDS FIXES, F1 (holds across 00:00 UTC), F2 (an owner state record with limits that are not numbers), F3 (owner-facing text). Fixed on this branch after `a6d0932`: `5b727da` (open holds counted in today's totals across 00:00 UTC), `89ea1f8` (owner state records with a setting Leeway never writes ignored and set aside; limits fail closed; owner-facing wording) and the commit with these notes (CHANGELOG, v1.5.3.md, AGENT_PROOF.md, THREAT_MODEL.md, this checklist); the fix run and its logs are in `D:\leeway-review\fix153b`.
  - Round 3 (2026-12-18, `D:\leeway-review\final-153\r3\REVIEW-153-r3.md`, on `7269d2c`): NEEDS FIXES, R3-1 (a record with the reservation TTL that only 1.6.0 checked was taken by 1.5.3, and the upgrade to 1.6.0 then refused to start), R3-2 (a set-aside to `ledger.owner.jsonl.invalid` that could not be made refused the start with a raw error), R3-3 (the set-aside dropped lines that cannot be read), R3-4 (the refusal advised a backup that cannot work), R3-5 (wording). Fixed on this branch after `7269d2c`: `8068c47` (1.5.3 checks the same settings and ranges as 1.6.0, the reservation TTL included, and reads a record 1.6.0 wrote as 1.6.0 does, so both take the same records; a failed set-aside leaves the record ignored and warns with the path and the error; unreadable lines move as written; the refusal advises `owner-state reset` and names 1.5.2), `2103141` (`owner-state-invalid`: 32 checks), `0d560b7` (CHANGELOG, v1.5.3.md, AGENT_PROOF.md, THREAT_MODEL.md), `b9a6b8b` (these notes) and `7f7c8dd` (the 1.6.0-only setting not named in 1.5.3's source, for `config-hardening`). The fix run, its logs and the parity test that folds one corpus with both versions (`ownerstate-parity.js`, also `server/test/ownerstate-parity.js` on the 1.6.0 branch) are in `D:\leeway-review\fix153c`.
  - Round 4 (2026-12-19, `D:\leeway-review\final-153\r4\REVIEW-153-r4.md`, on `0a21ef9`): SHIP-READY, with P3s in the set-aside to `ledger.owner.jsonl.invalid`: R4-1 (a hard link at `.invalid` was written through, into `ledger.jsonl` too), R4-2 (tmp files left in the state folder), R4-3 (when the append and the putting back both failed, the WARNING said the opposite of what happened), R4-4 (moved lines merged into a last line without a newline); R4-5 is 1.6.0 only. Fixed on this branch after `0a21ef9`: `ee31371` (a hard link at `.invalid` is refused like a link; CHANGELOG and v1.5.3.md name hard links), `8346297` (no tmp left behind; a recording start removes `ledger.owner.jsonl.<pid>.<hex>.tmp` files a crash left once they are 5 minutes old), `0d5da1c` (a distinct WARNING when the lines are in neither file; v1.5.3.md), `ab398e2` (a newline first when `.invalid` does not end with one), `2562440` (`owner-state-invalid`: 41 checks, the nine new ones fail on `0a21ef9`) and the commit with these notes. The fix run and its logs are in `D:\leeway-review\fix153d`.
  - Round 5 (2026-12-19, `D:\leeway-review\final-153-r5\REPORT.md`, on `ae2886c`, branch `fix/roster-live-on-153`: the live roster chain check `08e28ae` and its `team-1.0` fixture `ae2886c`): SHIP 7/10, with R5-1 (one appended roster entry with a correct hash chain blocked `team sign`), R5-2 (after an owner key rotation `team sign` took the latest roster as recorded, unapproved versions included), R5-3 (the chain check ignored denies), R5-4 (the roster verdict memo could go stale on a same-count rewrite) and R5-5 (wording, docs, `team log` exit code after `team sign`, alert dedup). Fixed on that branch after `ae2886c`: `e173954` and `1a3d9ab` (a confirmed rotation keeps a roster signed with the earlier key valid for entries written before the confirmation; `team sign` defaults to the last approved roster, lists every later version as UNAPPROVED with its changes and signs another one only by its ledger entry, and takes the version after the highest; denied changes do not count; the memo keyed on the ledger cache generation and the last team entry's hash; superseded entries no longer fail `team log`; one roster alert per problem per 24 hours; the earlier-key rule and the alert dedup were removed again in round 6) and the commit with these notes. The fix run and its logs are in `D:\leeway-review\fix153r5`.
  - Round 6 (2026-12-19, `D:\leeway-review\final-153-r6\REPORT.md`, on `8c99829`): NO-SHIP 5/10, with R6-1 (P1: a roster signed with an "earlier owner key" counted, and the agent could plant that key through the opt-out -> owner key path, a strict install's first key or an owner-state reset, then confirm the hand-over itself), R6-2 (one unapproved roster entry at the version cap blocked `team sign` again), R6-3 (an unproven `approval_decided` deny line blocked honest roster changes), R6-4 (the agent could pre-write the 24-hour alert dedup file), R6-5 (offline `team log --owner-key` disagreed with the server after a rotation), R6-6 (`team sign` crashed when nothing was approved) and R6-7 (docs). Fixed on this branch after `8c99829`: `fb39ffb` (the earlier-owner-key rule removed everywhere: only the owner key in force counts, so a rotation, a first owner key or a reset needs one `team sign`, which then has no default and shows the team's chain as UNAPPROVED; owner-signed versions above the last approved one, never pushed by unapproved entries, and a replayed owner signature does not count; only verified denies count; the roster alert at every start, no dedup file; a clear refusal when nothing can be restored) and the commit with these notes. The fix run and its logs are in `D:\leeway-review\fix153r6`.
  - Round 7 (2026-12-19, `D:\leeway-review\final-153-r7\REPORT.md`, on `b6bef27`): NO-SHIP 5/10, with R7-1 (P1: an owner `team sign` signature was not bound to its ledger: one from another state folder of the same owner became this ledger's roster, silently; the genesis likewise), R7-2 (P2: version numbers could repeat after a rotation, and an old team-approved change appended again counted), R7-3 (P2: ledger text reached the owner's terminal with control and escape characters), R7-4 (P3: `team log` crashed on hostile shapes), R7-5 (P3: docs claims and `team sign` / `team init` wording; a raw entry before `team init` blocked team creation) and R7-6 (P3: the deny veto could be turned off from the MCP client env). Fixed on this branch after `b6bef27`: `23f7c80` (every roster link bound to ledger entry hashes: owner signatures name the roster entry they follow and the ledger's last entry, payload tag `leeway-roster-v2`; a team-approved change names the roster entry it changes, its request and votes come after it, before the use-by time, one change per request; 1.5.2-format roster entries count only before the first bound owner signature; `team sign` shows the full roster, its place and the earlier owner key that signed; `team init --replace`; `team veto on|off` holds the deny veto; one `printable` helper for every ledger-derived string the CLI, doctor, WARNINGs and alerts print; `team log` lists hostile shapes as invalid; `roster-chain`: 173 checks with the 1.5.2 compatibility part) `b6be62b` (CHANGELOG, v1.5.3.md, TEAM_APPROVALS.md, THREAT_MODEL.md S31, AGENT_PROOF.md, these notes), `fdbd795` (what npm 1.5.2's `team log` says about rosters 1.5.3 signs), `44158b0` (Telegram escaping keeps the zero-width space `defang` inserts; `channels` 119/119) and the commit naming them here. The fix run and its logs are in `D:\leeway-review\fix153r7`.
  - Round 8 (2026-12-20, `D:\leeway-review\final-153-r8\REPORT.md`, on `025ebc4`): NO-SHIP 6/10, with R8-1 (P1: 1.5.2-format roster entries, which name no ledger place, still counted on a ledger that had never had a 1.5.3 owner signature, so a 1.5.2-format change or first roster from another state folder of the same owner became this ledger's roster; and no way for the owner to bind an upgraded team), R8-2 (P3: `team veto on` retroactively broke a roster change the team approved under veto off; `team log verify` did not read the signed veto records), R8-3 (P3: `printable` left format, tag, variation selector, filler and other invisible characters), R8-4 (P3: `leeway-mcp approvals` printed request summaries raw; approver names took invisible characters) and R8-5 (P3: docs; `team init` did not say which approvers came from an existing approver file). Fixed on this branch after `025ebc4`: `39b5cfc` (the ledger's roster cut-over, recorded with the first entry 1.5.3 writes or at its first start on a ledger with entries, after which no 1.5.2-format roster entry counts; `team sign --rebind` with the full preview, a start NOTE and a yellow `doctor` row until it is run; a roster change judged with the deny veto setting in force where it sits; `team log verify` reads the signed veto records; `printable` extended, `--json` kept valid, Telegram keeps only defang's zero-width spaces; `approvals` and approve/deny output escaped; new approver names with invisible characters refused; `team init` names file approvers; `roster-chain` round-8 block), `8b8d2b2` (TEAM_APPROVALS.md "The deny veto" and "Upgrading a 1.5.2 team", v1.5.3.md, CHANGELOG, THREAT_MODEL.md S31, AGENT_PROOF.md), `a47c0d3` and `5d2531f` (the cut-over as a `rosterCutover` field on the first non-team entry, so a fresh ledger gets no extra entry; `roster-chain` 225/225) and the commit naming them here. The fix run and its logs are in `D:\leeway-review\fix153r8` (`run-all.txt`, `run-final.txt`).
  - Round 9 (2026-12-20, `D:\leeway-review\final-153-r9\REPORT.md`, on `50290a5`): SHIP 8/10, on condition that `npm test` is green, with R9-1 (P3: a 1.5.2-format roster entry copied in from another state folder counts before the first 1.5.3 start that completed, or the first 1.5.3 write, so a refused first start leaves that window open; the docs said "while the folder still ran npm 1.5.2 only"), R9-2 (P3, release hygiene: `test/incremental-ledger.js` failed 89/90 since `5b727da`, because its reference model still counted a hold only on the day it was asked, so `npm test` and the publish job were red; a stale test model, not an accounting change) and R9-3 (P3: after the cut-over, plain `team sign` restores the last approved roster and so brings back an approver npm 1.5.2 removed; not said in the docs). Fixed on this branch after `50290a5`: `9782d9b` (the `incremental-ledger` reference model counts open holds in today's totals, as since `5b727da`: 90/90; test only), `16d75e2` (R9-1 and R9-3 wording: TEAM_APPROVALS.md, v1.5.3.md with a Known limits entry, THREAT_MODEL.md S31, AGENT_PROOF.md, CHANGELOG) and the commit naming them here. No product code changed. The fix run and its logs are in `D:\leeway-tmp\fix153r9`.
  - A hands-on check of the branch head after the round-9 fixes is still needed: record its verdict here. Fix blockers on this branch and rerun.
- [ ] **Owner's call** to release 1.5.3.

## 1. Before release day

- [ ] **Tests on the release commit** (rerun after any change). From `server/`, run the suites of `node scripts/run-tests.mjs --list` one at a time, with `LEEWAY_CONFIG=none` and `LEEWAY_UNKEYED_OWNER=agent-can-approve`. On a small machine, run at least these:
  - `micro-daily`, `day-boundary`, `owner-state-invalid`, `allowlist-micro`, `malicious-list`, `session-recap`;
  - `agent-proof`, `agent-proof-2`, `agent-proof-3`, `owner-key`, `config-hardening`;
  - `roster-chain` (with `LEEWAY_TEST_OLDER_152=<the npm 1.5.2 package folder>` for the compatibility checks), `team-approvals`, `team-grants`, `team-grants-cli`, `team-grants-notify`, `team-1.0`, `redteam-aq`;
  - `channels`, `mcp-apps-cards`, `ledger-export`, `ledger-export-manifest`, `incremental-ledger`;
  - `execution`, `grants`, `firewall`, `claude-plugin`, `scan`;
  - the extension `parity` test and the Leeway scan action test.
- [ ] **`npm pack --dry-run`** in `server/` gives `leeway-mcp@1.5.3`.
  - The 2026-12-17 run gave about **202 files**, 1.34 MB packed and 4.31 MB unpacked. 1.5.2 had 200 files, 1.30 MB and 4.22 MB. The malicious-address list adds about 38 KB.
  - The list has no `test/`, `bench/`, `site/` or `actions/`.
  - Its integrity is a cross-check only. The value to pin is the one `npm view` prints after the publish.
- [ ] `node server/scripts/check-site-claims.mjs --base github/main` (see "GitHub main" below) fails only "homepage v1.5.3 is published on npm" until the publish. `developers.html` names v1.5.2 and `compare.html` names v1.4.0, and both are on npm.
- [ ] **Screening lists.**
  - The bundled OFAC list is the one dated **2026-12-10** (127 addresses). `doctor` warns once a list is 30 days old. Refresh it only if release day is more than two weeks later: `cd server && npm run update-sanctions`, then `node extension/scripts/sync-core.mjs` and `npm run sync-site`.
  - The new malicious-address list (703 addresses, from FBI IC3 PSA I-022625-PSA and the MyEtherWallet darklist) is static and has no refresh.
- [ ] Previews stay previews, off by default. Nothing that ships sets `LEEWAY_UNKEYED_OWNER`, except the testnet templates and demos that keep their own throwaway state: `git grep -n LEEWAY_UNKEYED_OWNER -- . ':!*.md'`.
- [ ] **Claude Code plugin:** on this branch the plugin is **1.1.3** (`claude-plugin/.claude-plugin/plugin.json`), a patch release so that `claude plugin update` picks it up. Its `claude-plugin/.mcp.json` pins **`leeway-mcp@1.5.3`**. `main` has 1.1.2 with `leeway-mcp@1.5.2`. The marketplace reads `main`, so the pin must not reach `main` before 1.5.3 is on npm. Keep the order below: publish, then push `main`.

**GitHub main.** A clone's `origin/main` can be stale. For example, a fresh clone of a local checkout sees that checkout's `main`, not GitHub's. So every `check-site-claims` run in this checklist uses the real GitHub `main` as its base:

```bash
git fetch https://github.com/Leeway-mcp/Leeway-mcp.git +main:refs/remotes/github/main
node server/scripts/check-site-claims.mjs --base github/main
```

### Version fields (all at 1.5.3 on the branch)

| Where | Value on the branch |
|---|---|
| `server/package.json`, `server/package-lock.json` | `1.5.3` |
| `server/server.json` | `version` and `packages[0].version`: `1.5.3` |
| `server/src/index.js` `VERSION` (start-up banner, `--version`, `/health`, the Firewall), `server/src/tools.js` `McpServer({ version })` | `1.5.3` |
| `server/mcpb/manifest.json` | `1.5.3` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | `1.5.3` |
| `examples/adapters/*/package-lock.json`, `examples/paid-mcp/package-lock.json` | the linked `server` entry: `1.5.3` |
| `claude-plugin/.mcp.json`, `claude-plugin/README.md`, `README.md` (plugin section) | `leeway-mcp@1.5.3`; plugin `1.1.3` |
| `actions/leeway-scan/src/main.mjs` `DEFAULT_VERSION`, `actions/leeway-scan/action.yml` `default`, its README's inputs table | `1.5.3`. Its `INTEGRITY` entry follows in step 4. Until then the action test reports the check "default leeway-version has a pinned integrity" as a todo. |
| `site/index.html` | badge `v1.5.3`, JSON-LD `softwareVersion` `1.5.3`, "MCP tools in v1.5.3" (36), "What's new · v1.5.3" with the 1.5.3 release card, the 1.5.3 shipping-log post |
| `README.md` | the session recap is marked "since 1.5.3" |
| **After the publish** (step 6) | the policy check action pin (stays `1.5.2` until then), `docs/POLICY.md`, `site/developers.html`, the "Leeway scan" README example, `docs/distribution/`, `docs/REGISTRY.md` |

`git grep -n -e "1\.5\.2" -- server/package.json server/server.json server/src/index.js server/src/tools.js server/mcpb/manifest.json server/Dockerfile deploy/docker/docker-compose.yml claude-plugin/.mcp.json` prints nothing.

The roadmap has its `### 1.5.3` section, and "Where we are" says 1.5.3. None of this is pushed until after the publish (step 4).

## 2. Release day: the date (before the publish, so the package's CHANGELOG has it)

- [ ] Replace the placeholders with the release date (written `2026-12-DD` below). Do it on `release/1.5.3`, after the step 0 merges and before the fresh clone in step 3:
  - `CHANGELOG.md`: `### 1.5.3 · Follow-ups to the 1.5.2 owner-state checks; … approval requests (unreleased)` becomes `(2026-12-DD)`;
  - `docs/releases/v1.5.3.md`: drop ` (unreleased)` from the title, because the 1.5.2 notes have no date in the title. The `<!-- Post only after 1.5.3 is on npm … -->` comment stays, as in v1.5.2.md;
  - `docs/ROADMAP.md`: `Last updated 2026-12-XX`, "published 2026-12-XX" in "Where we are", and "on 2026-12-XX" in the 1.5.3 section;
  - `site/index.html`, in the 1.5.3 shipping-log post: `<time datetime="2026-12-XX">[December XX, 2026]</time>`.
  - `site/zh/index.html` and `site/ko/index.html`, in the same post: `<time datetime="2026-12-XX">[2026 年 12 月 XX 日]</time>` and `<time datetime="2026-12-XX">[2026년 12월 XX일]</time>`.
- [ ] Commit it. That commit is the release commit, the `gitHead` npm records. Rerun the suites that read these files: `check-site-claims`, `image-claims`, `npm-label-claims`, `pypi-claims`, `check-listings` and `claude-plugin`.
- [ ] `git grep -n -e 2026-12-XX -e "December XX" -e "12 月 XX" -e "12월 XX" -e YYYY-MM-DD -e "(unreleased)" -- CHANGELOG.md docs/ROADMAP.md site/index.html site/zh/index.html site/ko/index.html docs/releases/v1.5.3.md` prints nothing.

## 3. Publish to npm from a fresh clone (not a worktree)

With npm trusted publishing switched on, steps 3 to 5 are replaced by docs/ops/TRUSTED-PUBLISHING.md section 3 (CI packs,
the owner approves the publish in the `npm` environment). The steps below stay the fallback.

npm records `gitHead` only from a regular clone, and the registry job in `release.yml` (`registry-checks`) refuses a version without one. Never publish from `D:\leeway-wt-*` or any other git worktree.

**Claude** makes the fresh clone and checks it, with a scratch HOME and TEMP. Nothing is ever pushed from this clone.

```bash
git clone --branch release/1.5.3 D:/leeway-release152 D:/leeway-release153
cd D:/leeway-release153
git status --short                              # must print nothing
git rev-parse HEAD                              # note it: the release commit ($REL)
node -p "require('./server/package.json').version"   # 1.5.3
cd server && npm pack --dry-run                 # leeway-mcp@1.5.3, about 202 files; no test/, bench/, site/, actions/
```

The publish does not need `npm ci`. `prepack` imports only Node built-ins and `src/new.js`, the package bundles no dependencies, and there is no `prepare` script.

**The owner** logs in and publishes. Use a normal, interactive Windows PowerShell window with your own profile, not Claude's shell. Record it with `Start-Transcript`, and use **no pipe**. In 1.5.2, piping npm through `Tee-Object` made it non-interactive: it could not ask for the 2FA confirmation and failed with `EOTP`. `Start-Transcript` records the session without that problem.

```powershell
New-Item -ItemType Directory -Force D:\leeway-tmp\publish-153 | Out-Null
Start-Transcript -Path D:\leeway-tmp\publish-153\publish-transcript.txt
npm login --auth-type=web          # opens the browser; confirm with your 2FA
npm whoami                         # prints your npm user
cd D:\leeway-release153
git rev-parse HEAD                 # the release commit Claude noted
git status --short                 # nothing
cd server
npm publish --access public        # approve the 2FA prompt in the browser when npm asks
Stop-Transcript
```

Do not add `| Tee-Object`, `| Out-File`, `2>&1 |` or any other pipe or redirection to `npm login` or `npm publish`. An `E404` or `ENEEDAUTH` means the login has expired: run `npm login --auth-type=web` again. When it is done, tell Claude "published".

**Claude** confirms the publish. The registry is asynchronous, so retry for a few minutes.

- [ ] `npm view leeway-mcp@1.5.3 gitHead` prints `$REL` (40 hex characters, not empty).
- [ ] `npm view leeway-mcp@1.5.3 version` prints `1.5.3`, `npm view leeway-mcp dist-tags.latest` prints `1.5.3`, and `npm view leeway-mcp@1.5.3 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`.
- [ ] `npm view leeway-mcp@1.5.3 dist.integrity`: note it as `$INT` for steps 4 and 6, and compare it with the dry run.
- [ ] From a scratch `HOME`:
  - `npx -y leeway-mcp@1.5.3 --version` prints `1.5.3`;
  - `npx -y leeway-mcp@1.5.3 sanctions status` shows both bundled lists;
  - `npx -y leeway-mcp@1.5.3 doctor` shows the malicious-address list, owner key pin and ledger head copy rows.
- [ ] `node server/scripts/check-site-claims.mjs --base github/main` passes completely. The check "homepage v1.5.3 is published on npm" can pass only now.

## 4. INTEGRITY, then push `main` (before the tag)

The `v1.5.3` tag must contain `INTEGRITY['1.5.3']`. Without it, `actions/leeway-scan@v1.5.3` refuses its own default version (it fails closed). So the pin is committed before anything is pushed or tagged.

- [ ] On `release/1.5.3`, add the entry after `'1.5.2'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs`. It is `sha512-` followed by 88 base64 characters:

  ```js
    '1.5.3': '<$INT, exactly as npm view leeway-mcp@1.5.3 dist.integrity printed it>',
  ```

  Then run `node --test actions/leeway-scan/test/action.test.mjs`. The todo "the default leeway-version has a pinned integrity" now passes. Commit: "Leeway scan action: pin the leeway-mcp 1.5.3 tarball integrity".
- [ ] **No `server/` change after the publish:** `git diff --stat $REL HEAD -- server/` prints nothing.
- [ ] **After the owner's OK:** run `git fetch origin`, then `git merge-base --is-ancestor origin/main release/1.5.3`. If `main` has moved (a bot commit, or burn #24 pushed on its own), merge `origin/main` into `release/1.5.3` first. That merge must not change `server/`, so `git diff --stat $REL HEAD -- server/` still prints nothing. Rerun `check-site-claims --base github/main`.
- [ ] Push `main` from the release worktree with a refspec, as a fast-forward: `git push origin release/1.5.3:main`. Never use `--force`. Never push from the desktop checkout, whose `main` is stale, or from the fresh clone.

## 5. Tag `v1.5.3` at the `main` head

The tag goes on the commit just pushed to `main`, which carries the `INTEGRITY` pin. It does not go on the published `gitHead`. `release.yml` accepts this because `server/` at that commit is identical to the published commit.

```bash
git diff --stat $REL release/1.5.3 -- server/     # must print nothing
MAIN=$(git rev-parse release/1.5.3)               # = origin/main after step 4
git tag -a v1.5.3 -m "Leeway MCP 1.5.3" $MAIN
git push origin v1.5.3
```

- [ ] **Official MCP Registry over GitHub OIDC:** in Actions → "Release", `registry-checks`, `publish-mcp-registry` and `verify-mcp-registry` pass, and the registry lists `1.5.3`: `curl -s "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp&version=1.5.3"`. If `registry-checks` fails on `gitHead`, the package was published from a worktree: see docs/REGISTRY.md § 1a.
- [ ] **Claude Desktop bundle:** the `mcpb` job passes. The GitHub Release `v1.5.3` is marked **Latest**, carries `leeway-mcp-1.5.3.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, and has `docs/releases/v1.5.3.md` as its notes.
- [ ] **Docker image:** "Publish Docker image" passes on the tag. The docs claim a published image only once `LEEWAY_IMAGE_PUBLISHED` is set, and that happens only after `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.5.3 --owner Leeway-mcp` passes.
- [ ] **Announce workflow:** `announce.yml` waits for npm `latest` to be `1.5.3`. For 1.5.2 the run succeeded but **posted nothing**. The `TELEGRAM_BOT_TOKEN` secret is not set, so the job prints a notice and exits green. Read the run log. Unless the owner has added the secret since, the Telegram post is manual (step 7).
- [ ] `node server/scripts/check-listings.mjs` (a read-only report).

## 6. After the publish: the pins commit

Do this only after `npm view leeway-mcp@1.5.3 version` prints `1.5.3` and the tag is pushed, because the engine lock resolves the tarball from npm. The 1.5.2 version of this commit is `cb430e1`. Start with `git fetch origin; git merge --ff-only origin/main`.

- [ ] **Policy check action, from 1.5.2 to 1.5.3:**
  - `actions/policy-check/src/leeway.mjs`: `DEFAULT_LEEWAY_VERSION = '1.5.3'`;
  - `actions/policy-check/action.yml`: `default: "1.5.3"`;
  - `actions/policy-check/README.md`: the usage example (`@v1.5.3`, `# leeway-version: 1.5.3`), the defaults table and the dry-run line;
  - `docs/POLICY.md`: `@v1.5.3`, `leeway-version: 1.5.3`.

  Regenerate `actions/policy-check/engine/` only with `node scripts/action-engine-lock.mjs --integrity $INT`, never with `npm install`. Confirm with `node scripts/action-engine-lock.mjs --check`. Then run `node --test actions/policy-check/test/diff.test.mjs actions/policy-check/test/diff-soundness.test.mjs actions/policy-check/test/action.test.mjs`, and separately `node --test actions/policy-check/test/export.test.mjs`.
- [ ] **Leeway scan action README:** move the usage example to `actions/leeway-scan@v1.5.3` with `leeway-version: 1.5.3`.
- [ ] **Developer pages:** re-check their facts against the 1.5.3 code, then set `[ Developers · v1.5.3 ]` in `site/developers.html`. `site/compare.html` keeps "repository at v1.4.0" until its facts are re-read against a newer version.
- [ ] `docs/distribution/LISTINGS.md`, `docs/distribution/README.md` and `docs/REGISTRY.md` name `1.5.3` as npm `latest`.
- [ ] **`leeway-guard` (Python):** `LEEWAY_MCP_VERSION` waits for its own next release.
- [ ] `curl -sI https://registry.npmjs.org/leeway-mcp/-/leeway-mcp-1.5.3.tgz` answers 200, and `git ls-remote --tags origin v1.5.3` lists the tag.
- [ ] `node server/scripts/check-site-claims.mjs --base github/main` passes, and `git diff --stat v1.5.3 HEAD -- server/` prints nothing. Commit "1.5.3 published: policy check and scan action examples pinned to leeway-mcp 1.5.3" and push `release/1.5.3:main` as a fast-forward. Merge `origin/main` first if it has moved.
- [ ] **Claude Code plugin:** from a clean Claude Code profile, `/plugin` installs the plugin from `main`, and its server starts `leeway-mcp@1.5.3` read-only.

## 7. Telegram post and `announced.json`

`community/announce/announced.json` lists `1.4.0` and `1.5.1`. **1.5.2 is not in it yet**, because its Announce run posted nothing.

- [ ] Dry run on `main`: `node community/announce/announce.mjs 1.5.3`. It prints the post it would send, with the v1.5.3 notes link.
- [ ] If the Announce run posted nothing (step 5), post to `@leewaymcp` by hand through @LeewayProBot, in HTML and the channel's post style, once `npm view leeway-mcp version` says `1.5.3`. Note the message id.
- [ ] Add the entry below. Add a 1.5.2 entry too if 1.5.2 has been posted by hand in the meantime. Never list a version that was not posted, because a listed version is never posted again.

  ```json
      "1.5.3": {
        "at": "<post time, ISO 8601 UTC>",
        "chat": "@leewaymcp",
        "message_id": <the message id>,
        "manual": true
      }
  ```

  If `announce.yml` did post, use `"manual": false` and the `message_id` from the run log. Then run `node community/announce/test/announce.test.mjs`, commit "Announced 1.5.3 on Telegram" and push to `main` as a fast-forward.
- [ ] **Final check:** `node server/scripts/check-site-claims.mjs --base github/main` passes completely.

## 8. Deploy the site

The VPS pulls `main` every 10 minutes and deploys a commit only when its CI has passed. So pushing `main` (steps 4, 6 and 7) deploys the site.

- [ ] https://leeway.icu/ shows the badge **v1.5.3**, the hero counter **36** tools, "What's new · v1.5.3", the 1.5.3 shipping-log post and the burn #24 numbers. `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.5.3`.

## 9. Announce on X, then after the release

- [ ] X copy for 1.5.3 (`docs/twitter/copy/`). Post only after `npm view leeway-mcp version` says `1.5.3` and the site is live. The copy must say:
  - "on an install without an owner key, micro-payments past $5 a day now ask for approval; set `LEEWAY_MICRO_DAILY_USD` before the first 1.5.3 start";
  - "upgrade every process that shares a state folder together";
  - the same threat model as 1.5.2: defense in depth against an agent on the same machine, not a boundary. Only isolation bounds total spend.
- [ ] Log the posts in docs/twitter/POST_LOG.md.
- [ ] Open `### Unreleased` at the top of `CHANGELOG.md`.
- [ ] Open items, each on its own call:
  - the notes of the 1.5.3 hands-on review (step 0);
  - the micro daily cap in Leeway Verified (`ATTESTED_KEYS`, the policy digest);
  - a per-address override for the malicious-address list;
  - still open from 1.5.1: P3-A (the journal drain should also compare a line's counterparty, amount and age with the approval it names), P3-B (cap `agentId` in the ledger cache) and P3-C (rule 11d misses a label on a wrapped Markdown list line and in a Markdown table cell);
  - a live run of the approval card in Claude or ChatGPT;
  - passkey approvals with real authenticators.
