# Release checklist: Leeway MCP 1.5.2 (owner steps, in order)

Prepared on branch `release/1.5.2`: `feat/agent-proof` (`4a3b0a1`: the agent-proof work on top of `main` `4aa9c23`, the 1.5.1 release with its post-publish pins), a merge of `origin/main` `d435be0` (burn #22 data, `site/` and `community/` data only), the review follow-up "Telegram polling backs off on a non-ok answer; firewall Telegram docs corrected" (N1 and N2 of the hands-on review) and the release commit. npm `latest` is **1.5.1** (published 2026-12-15). The version fields say **1.5.2**; the CHANGELOG heading, the roadmap and the homepage shipping log carry the release date **2026-12-16** (step 2 if the release slips).

Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed. Ship only on the owner's explicit call, after a hands-on review (step 0).

## 0. Before anything else

- [x] **1.5.1 is on npm and on `main`:** `npm view leeway-mcp version` printed `1.5.1` on 2026-12-15, and `origin/main` has the 1.5.1 release, the `INTEGRITY` entry for `'1.5.1'` in `actions/leeway-scan/src/main.mjs` (`b00d9e7`) and the 1.5.1 pins (`4aa9c23`).
- [ ] `git fetch origin`, then `git merge-base --is-ancestor origin/main release/1.5.2 && echo ok`. `origin/main` at `d435be0` is merged (no conflicts). The metrics, supply and burn bots commit to `main` often, so if `main` moved since, merge `origin/main` into `release/1.5.2` again (no `server/` change; keep the 1.5.2 heading on top of the dated 1.5.1 section in `CHANGELOG.md`; keep `main`'s `actions/` pins and its site data apart from the 1.5.2 changes) and rerun `check-site-claims` and the community supply and digest tests.
- [x] **Hands-on review:** `feat/agent-proof` at `4a3b0a1` was re-reviewed hands-on on 2026-12-15 (`D:\leeway-review\review-152\hands-on-review-4a3b0a1.md`): verdict **ship with notes**. N1 (`docs/ISOLATION.md` advised a separate bot for the firewall) and N2 (two pollers on one bot re-polled every 200 ms on `409`) are fixed on this branch; N3 (a client without the key settings holds the key removal again at every start) is a Known issue in the CHANGELOG and the release notes. The release commit on top changes only versions, notes, the roadmap, the site labels and this checklist.
- [x] **Owner's call** to release 1.5.2.

## 1. Before release day

- [ ] Tests on the release commit (rerun after any change): the suites of `node scripts/run-tests.mjs --list` one at a time with `LEEWAY_CONFIG=none` and `LEEWAY_UNKEYED_OWNER=agent-can-approve` (on a small machine at least `agent-proof`, `agent-proof-2`, `telegram-poll`, `owner-key`, `config-hardening`, `execution`, `bench-key`, `grants`, `firewall`, `claude-plugin`, `scan` and the Leeway scan action test), and the `npm pack` dry run.
- [ ] `node server/scripts/check-site-claims.mjs` fails only "homepage v1.5.2 is published on npm" until the publish (`developers.html` names v1.5.1 and `compare.html` v1.4.0, both on npm).
- [ ] **OFAC list.** The bundled list is the one dated **2026-12-10** (127 addresses). `doctor` warns once a list is 30 days old; refresh it only if release day is more than two weeks later (`cd server && npm run update-sanctions`, then `node extension/scripts/sync-core.mjs` and `npm run sync-site`, as in the 1.5.1 checklist).
- [ ] Previews stay previews, off by default. Nothing that ships sets `LEEWAY_UNKEYED_OWNER` except the testnet templates and demos with their own throwaway state: `git grep -n LEEWAY_UNKEYED_OWNER -- . ':!*.md'`.
- [ ] **Claude Code plugin:** on this branch the plugin is **1.1.2** (`claude-plugin/.claude-plugin/plugin.json`, a patch release so `claude plugin update` picks it up; `main` has 1.1.1 with `leeway-mcp@1.5.1`) and `claude-plugin/.mcp.json` pins **`leeway-mcp@1.5.2`**. The marketplace reads `main`, so the pin must not reach `main` before 1.5.2 is on npm: keep the order below (publish, then push `main`).

### Version fields (all at 1.5.2 on the branch)

| Where | Value on the branch |
|---|---|
| `server/package.json`, `server/package-lock.json` | `1.5.2` |
| `server/server.json` | `version` and `packages[0].version`: `1.5.2` |
| `server/src/index.js` `VERSION` (start-up banner, `--version`, `/health`, the Firewall), `server/src/tools.js` `McpServer({ version })` | `1.5.2` |
| `server/mcpb/manifest.json` | `1.5.2` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | `1.5.2` |
| `examples/adapters/*/package-lock.json`, `examples/paid-mcp/package-lock.json` | the linked `server` entry: `1.5.2` |
| `claude-plugin/.mcp.json`, `claude-plugin/README.md`, `README.md` (plugin section) | `leeway-mcp@1.5.2`; plugin `1.1.2` |
| `actions/leeway-scan/src/main.mjs` `DEFAULT_VERSION`, `actions/leeway-scan/action.yml` `default`, its README's inputs table | `1.5.2` (its `INTEGRITY` entry follows in step 4; until then the action test reports the "default leeway-version has a pinned integrity" check as a todo) |
| `site/index.html` | badge `v1.5.2`, JSON-LD `softwareVersion` `1.5.2`, "MCP tools in v1.5.2" (36), "What's new · v1.5.2" with the 1.5.2 release card, the 1.5.2 shipping-log post |
| **After the publish** (step 6) | the policy check action pin (stays `1.5.1` until then), `docs/POLICY.md`, `site/developers.html`, the "Leeway scan" README example |

`git grep -n -e "1\.5\.1" -- server/package.json server/server.json server/src/index.js server/src/tools.js server/mcpb/manifest.json server/Dockerfile deploy/docker/docker-compose.yml claude-plugin/.mcp.json` prints nothing.

"Unreleased" is gone from the CHANGELOG heading. The roadmap has its `### 1.5.2 · … ✅ (on npm)` section and "Where we are" says 1.5.2. Nothing of this is pushed until after the publish (step 4).

## 2. Release day: the date (before the publish, so the package's CHANGELOG has it)

- [x] The release commit carries the date **2026-12-16** in:
  - `CHANGELOG.md`: `### 1.5.2 · Owner settings anchored; loosening held until the owner confirms (2026-12-16)`;
  - `docs/ROADMAP.md`: `Last updated 2026-12-16`, "published 2026-12-16" in "Where we are", and "on 2026-12-16" in the 1.5.2 section;
  - `site/index.html`, the 1.5.2 shipping-log post: `<time datetime="2026-12-16">[December 16, 2026]</time>`.
- [ ] If the publish slips to another day, change those dates on `release/1.5.2` before the fresh clone (step 3), commit, and rerun the suites that read these files (`check-site-claims`, `image-claims`, `pypi-claims`, `check-listings`, `claude-plugin`). That commit is then the release commit.
- [ ] `git grep -n -e 2026-12-XX -e "December XX" -e YYYY-MM-DD -e "(unreleased)" -- CHANGELOG.md docs/ROADMAP.md site/index.html docs/releases/v1.5.2.md` prints nothing.

## 3. Publish to npm from a regular clone (not a worktree)

With npm trusted publishing switched on, steps 3 to 5 are replaced by docs/ops/TRUSTED-PUBLISHING.md section 3 (CI packs,
the owner approves the publish in the `npm` environment). The steps below stay the fallback.

npm records `gitHead` only from a regular clone; the registry job in `release.yml` refuses a version without one.

```bash
git clone --branch release/1.5.2 <your checkout> leeway-release
cd leeway-release
git status --short                              # must print nothing
git rev-parse HEAD                              # note it: the release commit
cd server && npm ci
npm whoami || npm login --auth-type=web         # an expired login gives E404 on publish
npm pack --dry-run                              # README, CHANGELOG, server.json, templates/, examples/policies, src/; no test/, bench/, site/, actions/
npm publish --access public
```

Never publish from `D:\leeway-wt-*` or any other git worktree.

- [ ] `npm view leeway-mcp@1.5.2 gitHead` prints the commit you noted (40 hex characters, not empty).
- [ ] `npm view leeway-mcp version` prints `1.5.2`; `npx -y leeway-mcp@latest --version` prints `1.5.2`; from a scratch `HOME`, `npx -y leeway-mcp@latest doctor` shows the `owner state` row.
- [ ] `node server/scripts/check-site-claims.mjs` passes.

## 4. INTEGRITY, then push `main` right away

- [ ] `'1.5.2': '<npm view leeway-mcp@1.5.2 dist.integrity>'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs` (`sha512-` and 88 base64 characters), then `node --test actions/leeway-scan/test/action.test.mjs`. Until this is in the tagged release the action refuses its default version (it fails closed).
- [ ] **No `server/` change after the publish:** `git diff --stat <the noted commit> HEAD -- server/` prints nothing.
- [ ] Push `main` from the release branch with a refspec (a fast-forward; never `--force`). If `main` moved, merge `origin/main` into `release/1.5.2` first (no `server/` change) and rerun `check-site-claims`.

## 5. Tag `v1.5.2`

```bash
git tag -a v1.5.2 -m "Leeway MCP 1.5.2" <main's commit>
git push origin v1.5.2
```

- [ ] **Official MCP Registry over GitHub OIDC:** Actions → "Release": `registry-checks`, `publish-mcp-registry`, `verify-mcp-registry` (the registry lists `1.5.2`). If `registry-checks` fails on `gitHead`, the package was published from a worktree: docs/REGISTRY.md § 1a.
- [ ] **Claude Desktop bundle:** the `mcpb` job passes; the GitHub Release `v1.5.2` carries `leeway-mcp-1.5.2.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, marked **Latest**, with `docs/releases/v1.5.2.md` as its notes.
- [ ] **Docker image:** "Publish Docker image" passes on the tag. The docs claim a published image only once `LEEWAY_IMAGE_PUBLISHED` is set, after `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.5.2 --owner Leeway-mcp` passes.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` waits for npm `latest` to be `1.5.2`. Dry run: `node community/announce/announce.mjs 1.5.2`. After the post, add the `1.5.2` entry to `community/announce/announced.json`, together with the `1.5.1` entry that is still missing, and commit it on `main`.
- [ ] `node server/scripts/check-listings.mjs` (read-only report).

## 6. After the publish: pins and pages that need 1.5.2 on npm

- [ ] **Policy check action: move its pin from 1.5.1 to 1.5.2.** Only after `npm view leeway-mcp@1.5.2 version` prints `1.5.2`, because the engine lock resolves the tarball from npm: `DEFAULT_LEEWAY_VERSION = '1.5.2'` in `actions/policy-check/src/leeway.mjs`; then regenerate `actions/policy-check/engine/` only with `node scripts/action-engine-lock.mjs --integrity <sha512-...>` and confirm with `node scripts/action-engine-lock.mjs --check` (never `npm install` for it); `default: "1.5.2"` in `actions/policy-check/action.yml`; `actions/policy-check/README.md` and `docs/POLICY.md` (`@v1.5.2`, `leeway-version: 1.5.2`). Then `node --test actions/policy-check/test/diff.test.mjs actions/policy-check/test/diff-soundness.test.mjs actions/policy-check/test/action.test.mjs` and, separately, `node --test actions/policy-check/test/export.test.mjs`.
- [ ] **`leeway-guard` (Python):** `LEEWAY_MCP_VERSION` waits for its own next release.
- [ ] **Developer pages:** re-check their facts against the 1.5.2 code, then `[ Developers · v1.5.2 ]` in `site/developers.html`; `site/compare.html` keeps "repository at v1.4.0" until its facts are re-read against a newer version. `node server/scripts/check-site-claims.mjs` still passes.
- [ ] **Leeway scan action README:** the usage example to `actions/leeway-scan@v1.5.2` with `leeway-version: 1.5.2`.
- [ ] `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md`: name `1.5.2` as npm `latest`.
- [ ] **Claude Code plugin:** from a clean Claude Code profile, `/plugin` installs the plugin from `main` and its server starts `leeway-mcp@1.5.2` read-only.

## 7. Deploy the site

The VPS pulls `main` every 10 minutes and deploys a commit only when its CI passed, so pushing `main` (steps 4 and 6) deploys the site.

- [ ] https://leeway.icu/: badge **v1.5.2**, hero counter **36** tools, "What's new · v1.5.2" and the 1.5.2 shipping-log post; `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.5.2`.

## 8. Announce

- [ ] X and Telegram copy for 1.5.2 (`docs/twitter/copy/`); post only after `npm view leeway-mcp version` says `1.5.2` and the site is live. Say "start 1.5.2 first with the settings you mean to keep" and "pin `LEEWAY_OWNER_PUBKEY` in every MCP client and the firewall". Call it defense in depth against an agent on the same machine, not a boundary: only isolation bounds total spend.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 9. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md`.
- [ ] From the hands-on review of `4a3b0a1`, each on its own call: N3, no Confirm button for a key-removal item in the Telegram card (the CLI `confirm` path only), or one alert per change id per day; a follow-mode firewall that announces but does not poll when it shares `/data` with a leeway server.
- [ ] Still open from 1.5.1: P3-A (the journal drain should also compare a line's counterparty, amount and age with the approval it names), P3-B (cap `agentId` in the ledger cache), P3-C (rule 11d misses a label on a wrapped Markdown list line and in a Markdown table cell); a live run of the approval card in Claude or ChatGPT; a method 2.1.0 x402 index; passkey approvals with real authenticators.
