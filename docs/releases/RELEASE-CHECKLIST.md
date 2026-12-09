# Release checklist: Leeway MCP 1.0.4 (owner steps, in order)

Prepared on branch `fix/1.0.4`, based on `main` at the 1.0.3 release (`f8dd654`). A fixes-only release: the allowlist applies to every amount when the micro-allowance is 0, a $0 or unpriced transfer is never a micro-payment (value off the allowlist is refused, a call that moves no value is parked for the owner), and policy decisions, reservations and ledger entries use unrounded USD values (spend entries also record the raw token amount). Nothing else from `next/1.1.0` or later is included. Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed. The steps follow how 1.0.4 went out.

**Before step 1, decide and apply:**
- [ ] Break Leeway Round 1 is open and covers leeway-mcp 1.0.x: decide when to publish and announce 1.0.4, and whether a private advisory accompanies it. The public texts (CHANGELOG, release notes, site post) describe the new behaviour only.
- [ ] The version stays **1.0.4**. If not: run `cd server && npm version <v> --no-git-tag-version`, apply every row of the flips table below, and rename `docs/releases/v1.0.4.md`.
- [ ] Set the release date. Replace `2026-12-XX` in `CHANGELOG.md` (the 1.0.4 heading) and in `site/index.html` (the 1.0.4 shipping-log post: `datetime="2026-12-XX"` and `[December XX, 2026]`), and set `Last updated` in `docs/ROADMAP.md`. Afterwards, `git grep -n -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` must print nothing. Set the date before the tag: the Telegram announcer takes its title from the CHANGELOG heading.
- [ ] "What's new" on the homepage still shows the 1.0.4 cards (not changed for this fixes-only release): keep it, or add a 1.0.4 card.
- [ ] No new features and no new previews. Screening stays on by default.
- [ ] `CHANGELOG.md` and `docs/releases/v1.0.4.md` read correctly. `npm test`, `npm run test:boot`, the extension and community tests and the `npm pack` smoke pass on the prep commit.
- [ ] Leeway Guard: no Guard version change. `extension/lib/onchain.js` is regenerated from the server (the unrounded value field and `amount_raw` on asset changes); the Guard UI is unchanged.

## Release-day flips (applied on `fix/1.0.4`; re-check with `git grep` before publishing)

These are all the places that change between "next release" and "released":

| Where | What flips |
|---|---|
| `server/package.json`, `server/package-lock.json` | `version` (`npm version X --no-git-tag-version`) |
| `server/server.json` | `version` and `packages[0].version` (the MCP Registry; `test/claude-plugin.js` checks them) |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | the version the CLI and `serverInfo` report |
| `server/mcpb/manifest.json`, `claude-plugin/.claude-plugin/plugin.json` | `version` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | the image tag (the image workflow refuses a tag whose version differs from `ARG VERSION`) |
| `examples/adapters/*/package-lock.json` | the `../../../server` entry's `version` |
| `CHANGELOG.md` | `### Unreleased` → `### X · title (date)` with an intro line, the release-notes link and the Tools line; a fresh `### Unreleased` after the release |
| `README.md`, `docs/*.md`, `docs/design/*.md` | "unreleased" / "next release" labels of the features in this release (none for 1.0.4: the `LEEWAY_ALLOWLIST` rows describe the new rule) |
| `docs/ROADMAP.md` | the release section (here "prepared · npm publish pending": flip it to ✅ "(on npm)" after step 1), "Where we are", "Only what is on npm is called shipped: today that is …", "Last updated" |
| `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md` | they name the npm `latest` (1.0.3 today): switch them to 1.0.4 after step 1 |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, "MCP tools in vX", "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), roadmap stage cards |
| `site/developers.html`, `site/compare.html` | `[ Developers · vX ]`, "repository at vX", `repo vX` in the source cells (`check-site-claims` asserts every version they name is on npm) |
| `site/docs.html` | feature sections and their "(preview)" labels, the sidebar, tool counts if they change (unchanged in 1.0.4) |
| `site/js/main.js` | the `TOOLS` catalog, only when the tool list changes (unchanged in 1.0.4: 36; the comment names v1.0.4) |
| `docs/releases/vX.md`, `docs/twitter/copy/NN-release-X.md` | the notes and the posts (here `docs/releases/v1.0.4.md`; no post copy is prepared for 1.0.4: the owner decides how to announce it) |
| `docs/releases/vX.png` (optional) | the picture `.github/workflows/announce.yml` attaches to the Telegram post; none is made for 1.0.4 unless the owner asks |

`node server/scripts/check-site-claims.mjs` checks the tool counts stated in `site/index.html`, `site/docs.html`, `site/developers.html` and `site/js/main.js` against `server/src/profiles.js`. It also checks the badge and developer-page versions against npm, and the Docker image wording (no "published" before `LEEWAY_IMAGE_PUBLISHED` says so). On the prep commit it fails exactly three checks, all expected before publishing: "homepage v1.0.4 is published on npm", "developers.html: v1.0.4 is published on npm" and "compare.html: v1.0.4 is published on npm".

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd <your leeway-mcp checkout>\server     # on fix/1.0.4, or main after step 2
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # README, CHANGELOG, server.json, examples/policies, src/sanctions-ofac-sdn.json included
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry, which takes a few minutes. `npm view leeway-mcp version` prints `1.0.4`, `npm view leeway-mcp@1.0.4 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`, and `npx -y leeway-mcp@latest --version` prints `1.0.4`.
- [ ] `node server/scripts/check-site-claims.mjs` now passes. Before publish it fails only the three "v1.0.4 is published on npm" checks above.
- [ ] In one follow-up commit, flip `docs/ROADMAP.md` (the 1.0.4 section to ✅ "(on npm)", "today that is Leeway MCP 1.0.4", "Where we are") and set the distribution kit's version fields to 1.0.4.

## 2. Push the code to `main` (fast-forward)

```bash
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only fix/1.0.4
git push origin main
```

If `--ff-only` refuses because `main` moved (burn, supply, metrics or announcer commits from the bots), merge `origin/main` into `fix/1.0.4` first, rerun `npm test` there, then fast-forward.

- [ ] CI passes on `main`. `check-site-claims` passes once 1.0.4 is on npm, the boot test expects 36 tools, the checks job runs the extension tests including `wrapped.test.mjs` and `eip7702.test.mjs`, the community job runs the announcer and digest tests, and `docker.yml` builds and smoke-tests the image.

## 3. Tag `v1.0.4` (this also builds the Docker image and posts the Telegram announcement)

```bash
git tag -a v1.0.4 -m "Leeway MCP 1.0.4" <release commit on main>
git push origin v1.0.4
```

- [ ] Actions → "Publish Docker image" passes on the tag: hadolint, build, smoke test, then the amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.0.4` and `:latest` with provenance, SBOM and the build attestation. If the tag run fails for an unrelated reason, re-run it from Actions → "Publish Docker image" → **Run workflow** on `main` (`workflow_dispatch`; tick "latest" to move `:latest`).
- [ ] **GHCR package visibility:** if the package is still private, go to github.com → Leeway-mcp → Packages → `leeway-mcp` → Package settings → Change visibility → **Public**. Then `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.0.4` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.0.4 --owner Leeway-mcp` passes.
- [ ] **Only after GHCR shows the image publicly:** flip the image wording in a follow-up commit (README "Docker", `docs/ISOLATION.md`, `docs/ROADMAP.md`, the compose header, the `site/developers.html` Docker card, the `site/docs.html` isolation note, the Known limits in the 1.0.4 release notes). Then run the claims check with `LEEWAY_IMAGE_PUBLISHED=1.0.4 node server/scripts/check-site-claims.mjs`, and set the same value wherever CI runs it. Never set `LEEWAY_IMAGE_PUBLISHED` before the anonymous pull works.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` starts on the tag, waits for npm `latest` to be `1.0.4` and posts a post built from the CHANGELOG. Do a dry run by hand first: `node community/announce/announce.mjs 1.0.4` prints the title, four or five bullets and the release-notes link. Without the `TELEGRAM_BOT_TOKEN` secret the workflow prints a notice and posts nothing; in that case, post a short caption by hand (none is prepared for 1.0.4). Owner setup: community/announce/README.md.
- [ ] Optional: a GitHub Release for `v1.0.4` with `docs/releases/v1.0.4.md` as the body. Publishing a GitHub Release whose tag starts with `v` triggers `.github/workflows/npm-publish.yml`. That job needs `NPM_TOKEN` in the `npm` environment; without it, the job fails harmlessly, because the package is already on npm from step 1. The `.mcpb` bundle job in that workflow is what the site's "Leeway.mcpb · coming with the next release" button waits for (docs/REGISTRY.md section 3).

## 4. Deploy the site

The VPS pulls `main` on a schedule; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.0.4** and the hero counter says **36** tools. "What's new" shows what the owner decided above (the 1.0.3 cards, unless a 1.0.4 card was added). The shipping log's first entry is "Leeway 1.0.4: allowlist and limit fixes", linking `docs/releases/v1.0.4.md` on GitHub (the link resolves only after step 2), with the 1.0.3 entry kept below it.
- [ ] https://leeway.icu/developers.html says `[ DEVELOPERS · V1.0.4 ]`, and https://leeway.icu/compare.html says "repository at v1.0.4". `site/docs.html` shows the new `LEEWAY_ALLOWLIST` wording.
- [ ] https://leeway.icu/break-leeway.html shows Round 1 from the signed program (this release does not change the page).
- [ ] `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.0.4` first.

## 5. Registry and directories (after npm shows 1.0.4)

- [ ] Official MCP Registry: run `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`. Then `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"` lists version `1.0.4` (docs/REGISTRY.md section 1).
- [ ] Claude Code plugin: nothing to submit; `main` carries `claude-plugin/` at 1.0.4.

## 6. Announce

- [ ] Posts (if the owner announces 1.0.4): write them from the CHANGELOG entry. Post only after `npm view leeway-mcp version` says `1.0.4`. Say "fixes only, no new features" and do not describe how the old behaviour could be abused.
- [ ] Telegram: the announcer's post from step 3, or a short caption by hand. Pin it in t.me/leewaymcp and share it in the community chat.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 7. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] Merge the same fix into `next/1.1.0`, `next/1.2.0` and `next/1.3.0` (separate commits are prepared on the first two; `next/1.3.0` cherry-picks it), so no later release drops it.
- [ ] Distributed-team grants: run them with a real team (three approvers on separate machines, a reverse proxy in front of the team server) before the preview label can go.
- [ ] The signers' live run (docs/E2E-SIGNERS.md, Zodiac Roles included), the MPP live run (docs/E2E-MPP.md), the 0.8 end-to-end run (docs/E2E-0.8.md) and Crew Pass (`release/crew`) each ship on their own call.
