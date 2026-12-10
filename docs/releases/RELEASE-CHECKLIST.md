# Release checklist: Leeway MCP 1.0.3 (owner steps, in order)

Prepared on branch `next/1.0.3`, based on `main` at the 1.0.2 release commit (`c0103b4`). A fixes-only release: the branch adds `feat/payment-schemes-hardening` (x402 scheme refusals), `feat/firewall-7702-5792` (EIP-7702 / EIP-5792 fixes in the Firewall and the AgentKit adapter, and the matching Guard checks in the repository), the two Robinhood Chain balance-read commits from `feat/rh-tokens-review` (the read fix and its test, adapted to the current 5-token registry; the 25 proposed registry entries and the review documents are **not** included), `origin/main` up to `77a74a4` (Leeway Week digest, the 5-minute tutorials), the adapters core fix from `feat/adapters-mastra-adk` (`eb15273`: a tool call id reused with other arguments is refused; the Mastra and ADK adapters themselves are not included), fixes from internal red-team reviews of the merged branches (x402 refusals recorded as `x402_unsupported`, which spend radar's `denial_burst` does not count, with the real block reason first; EIP-7702 authorizations naming two different delegates treated as unreadable, every tuple judged, `wallet_sendCalls` forwarded only as EIP-5792 2.x with a `chainId`), and the release prep. Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed. The steps follow how 1.0.2 went out.

**Before step 1, decide and apply:**
- [ ] The version stays **1.0.3**. If not: run `cd server && npm version <v> --no-git-tag-version`, apply every row of the flips table below, and rename `docs/releases/v1.0.3.md` and `docs/twitter/copy/36-release-103.md`.
- [ ] Set the release date. Replace `2026-12-XX` in `CHANGELOG.md` (the 1.0.3 heading) and in `site/index.html` (the 1.0.3 shipping-log post: `datetime="2026-12-XX"` and `[December XX, 2026]`), and set `Last updated` in `docs/ROADMAP.md`. Afterwards, `git grep -n -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` must print nothing. Set the date before the tag: the Telegram announcer takes its title from the CHANGELOG heading.
- [ ] No new features and no new previews: distributed-team grants, MPP, pluggable signers (Zodiac Roles included) and approval cards stay previews, off by default. Screening stays on by default. The Robinhood stock-token registry stays at 5 tokens until the owner says yes to the proposed entries (`feat/rh-tokens-review`).
- [ ] `CHANGELOG.md` and `docs/releases/v1.0.3.md` read correctly. `npm test`, `npm run test:boot`, the extension and community tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke pass on the prep commit (they did when prepared, apart from the known network flakes).
- [ ] Leeway Guard: this release does not change the Guard version (0.4.1 in the manifest). The repository now also holds the Guard EIP-7702 / ERC-7715 checks (`extension/lib/eip7702-core.js`, `extension/lib/delegation.js`, `background.js`, `inject.js`), listed under "Unreleased" in the Guard section of the CHANGELOG. Zips rebuilt from this branch or from `main` after it would carry those changes under the 0.4.1 number: either upload the 0.4.1 zips built before this merge, or give the next Guard build its own version (owner's call, separate from this npm release).

## Release-day flips (applied on `next/1.0.3`; re-check with `git grep` before publishing)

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
| `README.md`, `docs/*.md`, `docs/design/*.md` | "unreleased" / "next release" labels of the features in this release (here: `docs/MARKET.md`, the `auth-capture` row: "since 1.0.3"; `extension/README.md` keeps "(unreleased)" on the EIP-7702 row until the Guard store build) |
| `docs/ROADMAP.md` | the release section (here "prepared · npm publish pending": flip it to ✅ "(on npm)" after step 1), "Where we are", "Only what is on npm is called shipped: today that is …", "Last updated" |
| `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md` | they name the npm `latest` (1.0.2 today): switch them to 1.0.3 after step 1 |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, "MCP tools in vX", "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), roadmap stage cards |
| `site/developers.html`, `site/compare.html` | `[ Developers · vX ]`, "repository at vX", `repo vX` in the source cells (`check-site-claims` asserts every version they name is on npm) |
| `site/docs.html` | feature sections and their "(preview)" labels, the sidebar, tool counts if they change (unchanged in 1.0.3) |
| `site/js/main.js` | the `TOOLS` catalog, only when the tool list changes (unchanged in 1.0.3: 36; the comment names v1.0.3) |
| `docs/releases/vX.md`, `docs/twitter/copy/NN-release-X.md` | the notes and the posts (here `docs/releases/v1.0.3.md`, `docs/twitter/copy/36-release-103.md`) |
| `docs/releases/vX.png` (optional) | the picture `.github/workflows/announce.yml` attaches to the Telegram post; none is made for 1.0.3 unless the owner asks |

`node server/scripts/check-site-claims.mjs` checks the tool counts stated in `site/index.html`, `site/docs.html`, `site/developers.html` and `site/js/main.js` against `server/src/profiles.js`. It also checks the badge and developer-page versions against npm, and the Docker image wording (no "published" before `LEEWAY_IMAGE_PUBLISHED` says so). On the prep commit it fails exactly three checks, all expected before publishing: "homepage v1.0.3 is published on npm", "developers.html: v1.0.3 is published on npm" and "compare.html: v1.0.3 is published on npm".

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd <your leeway-mcp checkout>\server     # on next/1.0.3, or main after step 2
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # README, CHANGELOG, server.json, examples/policies, src/sanctions-ofac-sdn.json included
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry, which takes a few minutes. `npm view leeway-mcp version` prints `1.0.3`, `npm view leeway-mcp@1.0.3 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`, and `npx -y leeway-mcp@latest --version` prints `1.0.3`.
- [ ] `node server/scripts/check-site-claims.mjs` now passes. Before publish it fails only the three "v1.0.3 is published on npm" checks above.
- [ ] In one follow-up commit, flip `docs/ROADMAP.md` (the 1.0.3 section to ✅ "(on npm)", "today that is Leeway MCP 1.0.3", "Where we are") and set the distribution kit's version fields to 1.0.3.

## 2. Push the code to `main` (fast-forward)

```bash
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only next/1.0.3
git push origin main
```

If `--ff-only` refuses because `main` moved (burn, supply, metrics or announcer commits from the bots), merge `origin/main` into `next/1.0.3` first, rerun `npm test` there, then fast-forward.

- [ ] CI passes on `main`. `check-site-claims` passes once 1.0.3 is on npm, the boot test expects 36 tools, the checks job runs the extension tests including `wrapped.test.mjs` and `eip7702.test.mjs`, the community job runs the announcer and digest tests, and `docker.yml` builds and smoke-tests the image.

## 3. Tag `v1.0.3` (this also builds the Docker image and posts the Telegram announcement)

```bash
git tag -a v1.0.3 -m "Leeway MCP 1.0.3" <release commit on main>
git push origin v1.0.3
```

- [ ] Actions → "Publish Docker image" passes on the tag: hadolint, build, smoke test, then the amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.0.3` and `:latest` with provenance, SBOM and the build attestation. If the tag run fails for an unrelated reason, re-run it from Actions → "Publish Docker image" → **Run workflow** on `main` (`workflow_dispatch`; tick "latest" to move `:latest`).
- [ ] **GHCR package visibility:** if the package is still private, go to github.com → Leeway-mcp → Packages → `leeway-mcp` → Package settings → Change visibility → **Public**. Then `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.0.3` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.0.3 --owner Leeway-mcp` passes.
- [ ] **Only after GHCR shows the image publicly:** flip the image wording in a follow-up commit (README "Docker", `docs/ISOLATION.md`, `docs/ROADMAP.md`, the compose header, the `site/developers.html` Docker card, the `site/docs.html` isolation note, the Known limits in the 1.0.3 release notes). Then run the claims check with `LEEWAY_IMAGE_PUBLISHED=1.0.3 node server/scripts/check-site-claims.mjs`, and set the same value wherever CI runs it. Never set `LEEWAY_IMAGE_PUBLISHED` before the anonymous pull works.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` starts on the tag, waits for npm `latest` to be `1.0.3` and posts a post built from the CHANGELOG. Do a dry run by hand first: `node community/announce/announce.mjs 1.0.3` prints the title, four or five bullets and the release-notes link. Without the `TELEGRAM_BOT_TOKEN` secret the workflow prints a notice and posts nothing; in that case, post the caption from `docs/twitter/copy/36-release-103.md` by hand. Owner setup: community/announce/README.md.
- [ ] Optional: a GitHub Release for `v1.0.3` with `docs/releases/v1.0.3.md` as the body. Publishing a GitHub Release whose tag starts with `v` triggers `.github/workflows/npm-publish.yml`. That job needs `NPM_TOKEN` in the `npm` environment; without it, the job fails harmlessly, because the package is already on npm from step 1. The `.mcpb` bundle job in that workflow is what the site's "Leeway.mcpb · coming with the next release" button waits for (docs/REGISTRY.md section 3).

## 4. Deploy the site

The VPS pulls `main` on a schedule; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.0.3** and the hero counter says **36** tools. "What's new · v1.0.3" shows the x402 card first ("Refused by name, before anything is signed."), with the chip "Shipped". The shipping log's first entry is "Leeway 1.0.3: payment scheme, EIP-7702 and Robinhood Chain fixes", linking `docs/releases/v1.0.3.md` on GitHub (the link resolves only after step 2), with the 1.0.2 entry kept below it.
- [ ] https://leeway.icu/developers.html says `[ DEVELOPERS · V1.0.3 ]`, and https://leeway.icu/compare.html says "repository at v1.0.3". `site/docs.html` gains only the Tutorials link from `main`.
- [ ] https://leeway.icu/break-leeway.html shows Round 1 from the signed program (this release does not change the page).
- [ ] `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.0.3` first.

## 5. Registry and directories (after npm shows 1.0.3)

- [ ] Official MCP Registry: run `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`. Then `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"` lists version `1.0.3` (docs/REGISTRY.md section 1).
- [ ] Claude Code plugin: nothing to submit; `main` carries `claude-plugin/` at 1.0.3.

## 6. Announce

- [ ] X long post and X short post (233/280): docs/twitter/copy/36-release-103.md. Post only after `npm view leeway-mcp version` says `1.0.3`. The posts say "fixes only, no new features" and do not describe how the old behaviour could be abused; keep that wording.
- [ ] Telegram: the announcer's post from step 3, or the caption from the copy file (948/1024 characters). Pin it in t.me/leewaymcp and share it in the community chat.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 7. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] Leeway Guard: deploy the updated `site/privacy.html` (the badge check's leeway.icu request, the Limited Use statement) and upload the next Guard build after 0.3.2 is approved (see "Before step 1" for the version of a build that carries the EIP-7702 checks). Include the single purpose, the `https://leeway.icu/*` justification and the data-use boxes from docs/distribution/GUARD-STORES.md.
- [ ] Distributed-team grants: run them with a real team (three approvers on separate machines, a reverse proxy in front of the team server) before the preview label can go.
- [ ] Robinhood stock tokens: the 25 proposed registry entries (`feat/rh-tokens-review`) ship on the owner's yes, in a later release; the balance-read fix in 1.0.3 already chunks reads for a larger registry.
- [ ] The signers' live run (docs/E2E-SIGNERS.md, Zodiac Roles included), the MPP live run (docs/E2E-MPP.md), the 0.8 end-to-end run (docs/E2E-0.8.md) and Crew Pass (`release/crew`) each ship on their own call.
