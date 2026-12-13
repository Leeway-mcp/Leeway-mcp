# Release checklist: Leeway MCP 1.5.0 (owner steps, in order)

Prepared on branch `release/1.5.0`: `next/1.5.0` (`d2c3bf5`) with `origin/main` (`2fcdee8`: the 1.4.0 publish and its CI fixes), `feat/guard-followups` (`d73783e`, merchant guard follow-ups) and `fix/passkeys-test-windows` (`26bf6cf`) merged in. npm `latest` is **1.4.0** (published 2026-12-13). The version fields say **1.5.0**; the CHANGELOG heading, the roadmap and the homepage shipping log carry the date placeholder `2026-12-XX`, filled on release day (step 2).

Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed. Ship only on the owner's explicit call, after a hands-on review (step 0).

## 0. Before anything else

- [x] **1.4.0 is on npm and on `main`:** `npm view leeway-mcp version` printed `1.4.0` on 2026-12-13, and `origin/main` has the 1.4.0 release, the `INTEGRITY` entry for `'1.4.0'` in `actions/leeway-scan/src/main.mjs` and the 1.4.0 pins (`3450340`).
- [ ] `git fetch origin`, then `git merge-base --is-ancestor origin/main release/1.5.0 && echo ok`. `origin/main` at `2fcdee8` is merged (no conflicts). If `main` moved since, merge `origin/main` into `release/1.5.0` again (keep the 1.5.0 heading on top of the dated 1.4.0 section in `CHANGELOG.md`; keep `main`'s `actions/` pins and its site pages apart from the 1.5.0 changes) and rerun the tests.
- [ ] **Hands-on review:** a hands-on reviewer runs the release head before release, as for every release. The review of `e12089d` (`D:\leeway-review\release-150\hands-on-review-e12089d.md`) found P2 and P3 items; they are fixed on the branch (`33ca1ba` to `e2c69ac`, and `3f52026`). The merchant guard follow-ups (`d73783e`) were red-teamed afterwards: SHIP WITH NOTES (two P4 notes, R1 and R2, open). Nothing reviewed the merged head yet.
- [ ] **Owner's call** to release 1.5.0.

## 1. Before release day

- [ ] Tests on the release commit (run on the prep commit; rerun after any change): `npm test` (in `server/`; on a small machine run the suites of `node scripts/run-tests.mjs --list` one at a time with `LEEWAY_CONFIG=none` and `LEEWAY_UNKEYED_OWNER=agent-can-approve`), `npm run test:boot`, the extension, community, action and Python tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke.
- [ ] `node server/scripts/check-site-claims.mjs` fails only "homepage v1.5.0 is published on npm" (checked on the prep commit: 265 checks pass, that one fails; `developers.html` and `compare.html` name v1.4.0, which is on npm). Rule 11c, "1.5.0 features (…) are marked "available from 1.5.0" until it is on npm", passes: every section of a site page that names NDJSON export, `verify-export`, the sanctions pin or a Trust Index fact carries that label.
- [ ] **OFAC list.** The bundled list is the one dated **2026-12-10** (refreshed 2026-12-12; 127 addresses, the same address set as 1.4.0's). `doctor` warns once a list is 30 days old, so refresh it if release day is more than two weeks later: `cd server && npm run update-sanctions`. The script downloads only from OFAC's export URL (`https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML`) and the Treasury GovCloud bucket it redirects to, and the SDN.XML must hash to the server's `Digest` header. Review the diff (an address that disappears was delisted, one that appears was designated), then run `node extension/scripts/sync-core.mjs` (the extension bundles a copy, `extension/lib/sanctions-list.js`; `npm test` step 3 fails until it matches) and `cd server && npm run sync-site` (the site's Guard demo bundles a copy of that, `site/js/guard/lib/sanctions-list.js`; `npm test` step 1 and `test/sign-or-dont.js` fail until it matches) and commit `server/src/sanctions-ofac-sdn.json`, `server/src/sanctions.js` (`BUNDLED_PIN`) and both copies together and update the CHANGELOG line "Bundled OFAC SDN list refreshed". Without network on that machine: download SDN.XML yourself and run `npm run update-sanctions -- --from <file>` (no Digest check then).
- [ ] **x402 Trust Index limit note.** The published index is method 2.0.0, so `pay_to_changed_days` is unknown with it. Either publish a method 2.1.0 index first (`community/x402-index/`: build, sign, deploy) and then drop the note from the CHANGELOG ("Limits: the published index stays at method 2.0.0 …"), `docs/releases/v1.5.0.md` (Known limits), `docs/X402_TRUST_INDEX.md` and `site/docs.html` (`#x402-trust-index`), or keep the note as it is (the default).
- [ ] **MCP Apps card.** Every page says the card (1.0, `on`) and its decision page (1.5.0, `preview`) are tested against the MCP SDK only and not yet run in a real client. Keep that unless you run the card in Claude or ChatGPT and record the run; then change README, `site/docs.html`, `site/index.html`, `site/developers.html`, `docs/design/mcp-apps-approval-cards.md`, `docs/design/mcp-apps-cards.md`, `docs/ISOLATION.md`, `docs/ROADMAP.md`, `docs/THREAT_MODEL.md` (S28, S50), `docs/distribution/LISTINGS.md` and `docs/releases/v1.5.0.md` together.
- [ ] Previews stay previews, off by default (`LEEWAY_MCP_APPS` (`on` and `preview`), the x402 Trust Index facts, `LEEWAY_PASSKEY`, `LEEWAY_ELICIT`, `LEEWAY_NEW_RECIPIENT`, `LEEWAY_PAID_MCP` and the `cloudflare-agent` template, the ElizaOS adapter, distributed-team grants, the pluggable signers, MPP, `leeway-guard`). Nothing that ships sets `LEEWAY_UNKEYED_OWNER` except the testnet templates and demos with their own throwaway state: `git grep -n LEEWAY_UNKEYED_OWNER -- . ':!*.md'`.
- [ ] **Owner decision, Claude Code plugin:** on this branch the plugin is **1.1.1** (`claude-plugin/.claude-plugin/plugin.json`, a patch release so `claude plugin update` picks it up) and `claude-plugin/.mcp.json` pins **`leeway-mcp@1.5.0`**. The marketplace reads `main`, so the pin must not reach `main` before 1.5.0 is on npm: keep the order below (publish, then push `main`).

### Version fields (all at 1.5.0 on the branch)

| Where | Value on the branch |
|---|---|
| `server/package.json`, `server/package-lock.json` | `1.5.0` |
| `server/server.json` | `version` and `packages[0].version`: `1.5.0` |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | `1.5.0` |
| `server/mcpb/manifest.json` | `1.5.0` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | `1.5.0` |
| `examples/adapters/*/package-lock.json`, `examples/paid-mcp/package-lock.json` | the linked `server` entry: `1.5.0` |
| `claude-plugin/.mcp.json`, `claude-plugin/README.md`, `README.md` (plugin section) | `leeway-mcp@1.5.0`; plugin `1.1.1` |
| `actions/leeway-scan/src/main.mjs` `DEFAULT_VERSION`, `actions/leeway-scan/action.yml` `default`, its README's inputs table | `1.5.0` (its `INTEGRITY` entry follows in step 4; until then the action test reports the "default leeway-version has a pinned integrity" check as a todo) |
| `site/index.html` | badge `v1.5.0`, JSON-LD `softwareVersion` `1.5.0`, "MCP tools in v1.5.0" (36), "What's new · v1.5.0" (every 1.5.0 feature marked "available from 1.5.0"), the 1.5.0 shipping-log post |
| **After the publish** (step 6) | the policy check action pin, `docs/POLICY.md`, `leeway-guard`'s `LEEWAY_MCP_VERSION`, `site/developers.html`, `site/compare.html`, the "Leeway scan" README example |

`git grep -n "1\.4\.0" -- server/package.json server/server.json server/src/index.js server/src/tools.js server/mcpb/manifest.json server/Dockerfile deploy/docker/docker-compose.yml claude-plugin/.mcp.json` prints nothing.

"Unreleased" and the branch name for the 1.5.0 work are already gone from README, `docs/` and the `server/src/` comments: `git grep -n -i -e unreleased -e "next/1\.5\.0" -- README.md docs site server/src ':!docs/releases' ':!docs/twitter' ':!docs/research'` only finds notes about other things (the Zodiac Roles v3 contracts, PyPI, Docker wording). The roadmap has its `### 1.5.0 · … ✅ (on npm)` section and "Where we are" says 1.5.0. Nothing of this is pushed until after the publish (step 4).

## 2. Release day: the date (before the publish, so the package's CHANGELOG has it)

- [ ] Replace the placeholder with the release date (`YYYY-MM-DD`, and `Month D, YYYY` for the post):
  - `CHANGELOG.md`: `### 1.5.0 · Ledger export v2 with a signed manifest, pinned screening lists, x402 Trust Index (preview) (2026-12-XX)`;
  - `docs/ROADMAP.md`: `Last updated 2026-12-XX`, "published 2026-12-XX" in "Where we are", and "on 2026-12-XX" in the 1.5.0 section;
  - `site/index.html`, the 1.5.0 shipping-log post: `<time datetime="2026-12-XX">[December XX, 2026]</time>`.
- [ ] `git grep -n -e 2026-12-XX -e "December XX" -e YYYY-MM-DD -e "1.5.0 (unreleased)" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` prints nothing you did not mean to keep (older hits under `docs/twitter/` and the community tests are not 1.5.0's). Commit on `release/1.5.0` and rerun the suites that read these files (`check-site-claims`, `image-claims`, `pypi-claims`, `check-listings`, `tutorials`, `claude-plugin`, `mcp-apps-cards`). That commit is the release commit.

## 3. Publish to npm from a regular clone (not a worktree)

npm records `gitHead` only from a regular clone; the registry job in `release.yml` refuses a version without one.

```bash
git clone <your checkout, or https://github.com/Leeway-mcp/Leeway-mcp> leeway-release
cd leeway-release
git checkout --detach <the release commit>      # release/1.5.0 after step 2
git status --short                              # must print nothing
git rev-parse HEAD                              # note it
cd server && npm ci
npm whoami || npm login                         # an expired login gives E404 on publish
npm pack --dry-run                              # README, CHANGELOG, server.json, templates/, examples/policies, src/ (sanctions-ofac-sdn.json included); no test/, bench/, site/, actions/
npm publish --access public
```

Never publish from `D:\leeway-wt-*` or any other git worktree.

- [ ] `npm view leeway-mcp@1.5.0 gitHead` prints the commit you noted (40 hex characters, not empty).
- [ ] `npm view leeway-mcp version` prints `1.5.0`; `npx -y leeway-mcp@latest --version` prints `1.5.0`; from a scratch `HOME`, `npx -y leeway-mcp@latest sanctions status` shows the OFAC list date you shipped.
- [ ] Export smoke from a scratch `HOME` (run on the branch on 2026-12-12; the export must be written outside the state folder, which is refused):

```bash
npx -y leeway-mcp@latest try --yes --keep                          # prints "State kept in <dir>"
LEEWAY_CONFIG=none LEEWAY_LEDGER_LOG=<dir>/ledger.jsonl npx -y leeway-mcp@latest ledger export --format ndjson --out <elsewhere>/t.ndjson
LEEWAY_CONFIG=none npx -y leeway-mcp@latest ledger verify-export <elsewhere>/t.ndjson --ledger <dir>/ledger.jsonl --allow-unpinned
```

  The export writes `t.ndjson.manifest.json` (UNSIGNED without a key) and the check prints `VALID-WITH-WARNINGS (UNPINNED)` with `pass rows`.
- [ ] `node server/scripts/check-site-claims.mjs` passes; rule 11c now reports "published".

## 4. INTEGRITY, then push `main` right away

- [ ] `'1.5.0': '<npm view leeway-mcp@1.5.0 dist.integrity>'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs` (`sha512-` and 88 base64 characters), then `node --test actions/leeway-scan/test/action.test.mjs`. Until this is in the tagged release the action refuses its default version (it fails closed).
- [ ] **No `server/` change after the publish:** `git diff --stat <the noted commit> HEAD -- server/` prints nothing.
- [ ] Push `main`:

```bash
git checkout main && git pull --ff-only
git merge --ff-only release/1.5.0     # with the INTEGRITY commit on top
git push origin main
```

  If `--ff-only` refuses because `main` moved, merge `origin/main` into `release/1.5.0` (no `server/` change), rerun the tests, then fast-forward.

## 5. Tag `v1.5.0`

```bash
git tag -a v1.5.0 -m "Leeway MCP 1.5.0" <main's commit>
git push origin v1.5.0
```

- [ ] **Official MCP Registry over GitHub OIDC:** Actions → "Release": `registry-checks`, `publish-mcp-registry`, `verify-mcp-registry` (the registry lists `1.5.0`). If `registry-checks` fails on `gitHead`, the package was published from a worktree: docs/REGISTRY.md § 1a.
- [ ] **Claude Desktop bundle:** the `mcpb` job passes; the GitHub Release `v1.5.0` carries `leeway-mcp-1.5.0.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, marked **Latest**, with `docs/releases/v1.5.0.md` as its notes.
- [ ] **Docker image:** "Publish Docker image" passes on the tag. The docs claim a published image only once `LEEWAY_IMAGE_PUBLISHED` is set, after `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.5.0 --owner Leeway-mcp` passes (the pages to change are listed in the 1.4.0 checklist, step 5).
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` waits for npm `latest` to be `1.5.0`. Dry run: `node community/announce/announce.mjs 1.5.0`.
- [ ] `node server/scripts/check-listings.mjs` (read-only report).

## 6. After the publish: pins and pages that need 1.5.0 on npm

- [ ] **Policy check action: move its pin from 1.4.0 to 1.5.0 (required; for 1.4.0 this step was skipped at release and done afterwards on main, 6bef179, while the default named 1.3.0, which npm never had).** Do not pin 1.5.0 before it is on npm: only after `npm view leeway-mcp@1.5.0 version` prints `1.5.0`, because the engine lock resolves the tarball from npm: `DEFAULT_LEEWAY_VERSION = '1.5.0'` in `actions/policy-check/src/leeway.mjs`; then regenerate `actions/policy-check/engine/` only with `node scripts/action-engine-lock.mjs --integrity <sha512-...>` (the value `npm view leeway-mcp@1.5.0 dist.integrity` prints) and confirm with `node scripts/action-engine-lock.mjs --check`. Never `npm install` for it: the script builds the lock from `server/package-lock.json` and carries the server's npm `overrides` (ws 8.23.0) into `engine/package.json`, without which `npm ci` in the action fails ("Missing: ws@..."); `default: "1.5.0"` in `actions/policy-check/action.yml`; `actions/policy-check/README.md` and `docs/POLICY.md` (`@v1.5.0`, `leeway-version: 1.5.0`). Then `node --test actions/policy-check/test/diff.test.mjs actions/policy-check/test/diff-soundness.test.mjs actions/policy-check/test/action.test.mjs` and, separately, `node --test actions/policy-check/test/export.test.mjs`; check that `https://registry.npmjs.org/leeway-mcp/-/leeway-mcp-1.5.0.tgz` answers 200 and that the README's `@v1.5.0` tag exists after step 5 (`git ls-remote --tags origin v1.5.0`).
- [ ] **`leeway-guard` (Python):** `LEEWAY_MCP_VERSION = "1.5.0"` in `python/leeway-guard/src/leeway_guard/client.py` with its next release; `node server/test/python-guard.js` and the Python tests pass.
- [ ] **Developer pages:** re-check their facts against the 1.5.0 code, then `[ Developers · v1.5.0 ]` in `site/developers.html` and the repository version in `site/compare.html`. `node server/scripts/check-site-claims.mjs` still passes.
- [ ] **Leeway scan action README:** the usage example to `actions/leeway-scan@v1.5.0` with `leeway-version: 1.5.0` (it shows `v1.4.0`, which keeps working).
- [ ] **Required:** `site/docs.html` loses its "1.5.0, not on npm yet" labels (`#ledger-export-v2`, the sanctions pin, `#x402-trust-index`) and the sentence "Not in the version on npm today."; once 1.5.0 is on npm, `check-site-claims` rule 11d fails until they are gone. The "available from 1.5.0" labels in `site/docs.html` and `site/index.html` (the What's new cards and the shipping-log post) can go too; rule 11c no longer needs them.
- [ ] `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md`: name `1.5.0` as npm `latest`.
- [ ] **Claude Code plugin:** from a clean Claude Code profile, `/plugin` installs the plugin from `main` and its server starts `leeway-mcp@1.5.0` read-only.

## 7. Deploy the site

The site runs on the VPS at `31.222.250.110` (user `leeway`). The VPS pulls `main` every 10 minutes and deploys a commit only when its CI passed, so pushing `main` (steps 4 and 6) deploys the site: nothing to run by hand. Allow the CI run plus up to 10 minutes; if the site has not changed after that, check that CI passed on `main`.

- [ ] https://leeway.icu/: badge **v1.5.0**, hero counter **36** tools, "What's new · v1.5.0" and the 1.5.0 shipping-log post; `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.5.0`.
- [ ] https://leeway.icu/docs.html#ledger-export-v2 and `#x402-trust-index` render.

## 8. Announce

- [ ] X and Telegram copy for 1.5.0 (`docs/twitter/copy/`); post only after `npm view leeway-mcp version` says `1.5.0` and the site is live. Say "upgrade every Leeway process that shares a ledger together". Previews are called previews; the approval card is "tested against the MCP SDK, not yet in Claude or ChatGPT"; the Trust Index is facts, not ratings; screening is not legal compliance advice.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 9. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md`.
- [ ] Still open, each on its own call: a live run of the approval card in Claude or ChatGPT; a method 2.1.0 x402 index (if not done in step 1); a test of passkey approvals with real authenticators, and their red team; the CDP live run and the real-client run of chat-client approvals, carried from 1.4.0; `leeway-guard` on PyPI (then flip with `LEEWAY_PYPI_PUBLISHED`).
