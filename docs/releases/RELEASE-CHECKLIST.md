# Release checklist: Leeway MCP 1.0.1 (owner steps, in order)

Prepared on branch `release/1.0.1-prep` (worktree `D:\leeway-wt-rel101`, built on `next/1.0.1` @ `ce2497a`, which already contains `origin/main` @ `318dd86` with the 1.0.0 release). Two commits on top: the hands-on review fixes and the release prep. Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed. Modelled on how 1.0.0 went out.

**Before step 1, decide and apply:**
- [ ] The version stays **1.0.1** (if not: `cd server && npm version <v> --no-git-tag-version`, then every row of the flips table below, and rename `docs/releases/v1.0.1.md`).
- [ ] The release date: replace `2026-12-XX` in `CHANGELOG.md` (the 1.0.1 heading) and in `site/index.html` (the 1.0.1 shipping-log post: `datetime="2026-12-XX"` and `[December XX, 2026]`); set `Last updated` in `docs/ROADMAP.md`. `git grep -n -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` must print nothing afterwards.
- [ ] Screening stays on by default; MPP, pluggable signers (Zodiac Roles included) and approval cards stay previews.
- [ ] `CHANGELOG.md` and `docs/releases/v1.0.1.md` read correctly; `npm test`, `npm run test:boot`, the extension and community tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke are green on the prep commit (they were when prepared).
- [ ] Leeway Guard: the store package is now **0.4.1**, not 0.4.0 (0.4.0 is never uploaded). 0.4.1 is built on branch `feat/guard-041` (inner calls of Multicall3 and Safe transactions, "Revoke: sets allowance to 0", "no profile found"); after merging it, rebuild `extension/dist/leeway-guard-0.4.1-{chrome,edge,firefox}.zip` from `main` with `node extension/scripts/pack.mjs`. Zips built before that merge, including the 0.4.0 ones from `D:\leeway-wt-rel101`, are not uploaded.

## Release-day flips (applied on `release/1.0.1-prep`; re-check with `git grep` before publishing)

Every place that changes between "next release" and "released", so none is forgotten next time:

| Where | What flips |
|---|---|
| `server/package.json`, `server/package-lock.json` | `version` (`npm version X --no-git-tag-version`) |
| `server/server.json` | `version` and `packages[0].version` (the MCP Registry; `test/claude-plugin.js` checks them) |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | the version the CLI and `serverInfo` report |
| `server/mcpb/manifest.json`, `claude-plugin/.claude-plugin/plugin.json` | `version` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | the image tag (the image workflow refuses a tag whose version differs from `ARG VERSION`) |
| `examples/adapters/*/package-lock.json` | the `../../../server` entry's `version` |
| `CHANGELOG.md` | `### Unreleased` → `### X · title (date)`; a fresh `### Unreleased` after the release |
| `README.md`, `docs/*.md`, `docs/design/*.md` | "unreleased" / "next release" / "in the repository, not yet in the npm package" labels of the features in this release (here: idempotency keys, the adapters' re-ask, the Python examples, `safe-roles` in `SIGNERS.md`, `docs/design/adapters.md`) |
| `docs/ROADMAP.md` | the release section (✅ with the version), "Where we are", "Only what is on npm is called shipped: today that is …", "Last updated" |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, "MCP tools in vX", "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), roadmap stage cards |
| `site/developers.html`, `site/compare.html` | `[ Developers · vX ]`, "repository at vX", `repo vX` in the source cells (`check-site-claims` asserts every version they name is on npm), the signers line |
| `site/docs.html` | feature sections and their "(preview)" labels, the sidebar, tool counts if they change |
| `site/js/main.js` | the `TOOLS` catalog, only when the tool list changes (unchanged in 1.0.1: 36) |
| `docs/releases/vX.md`, `docs/twitter/copy/NN-release-X.md` | the notes and the posts |

`node server/scripts/check-site-claims.mjs` asserts the tool counts stated in `site/index.html`, `site/docs.html`, `site/developers.html` and `site/js/main.js` against `server/src/profiles.js`, the badge and developer-page versions against npm, and the Docker image wording (no "published" before `LEEWAY_IMAGE_PUBLISHED` says so).

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd D:\leeway-wt-rel101\server     # the prep worktree, or main after step 2
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # README, CHANGELOG, server.json, examples/policies, src/sanctions-ofac-sdn.json included
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry: `npm view leeway-mcp version` prints `1.0.1` and `npm view leeway-mcp@1.0.1 mcpName` prints `io.github.Leeway-mcp/leeway-mcp` (a few minutes; `npx -y leeway-mcp@latest --version` → `1.0.1`).
- [ ] `node server/scripts/check-site-claims.mjs` now passes. Before publish it fails only the "v1.0.1 is published on npm" checks (the homepage badge, and the same line for `developers.html` and `compare.html`); that is expected.

## 2. Push the code to `main` (fast-forward)

```bash
cd C:\Users\50 cent\Desktop\leeway-mcp
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only release/1.0.1-prep     # next/1.0.1 (ce2497a) + the review fixes + the release commit
git push origin main
```

If `--ff-only` refuses (main moved: burn or supply commits from the bot), merge `origin/main` into `release/1.0.1-prep` first, rerun `npm test` there, then fast-forward.

- [ ] CI is green on `main` (`check-site-claims` passes once 1.0.1 is on npm; the boot test expects 36 tools; `docker.yml` builds and smoke-tests the image).

## 3. Tag `v1.0.1` (this also builds and pushes the Docker image)

```bash
git tag -a v1.0.1 -m "Leeway MCP 1.0.1" <release commit on main>
git push origin v1.0.1
```

- [ ] Actions → "Publish Docker image" runs green on the tag: hadolint, build, smoke test (the step that failed on `v1.0.0`, fixed in this release), then the amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.0.1` and `:latest` with provenance, SBOM and the build attestation. If the tag run fails for an unrelated reason, re-run it from Actions → "Publish Docker image" → **Run workflow** on `main` (`workflow_dispatch`; tick "latest" to move `:latest`). One-time setup if not done: the `ghcr` environment (docs/MAINTAINERS.md section 2b).
- [ ] **GHCR package visibility:** github.com → Leeway-mcp → Packages → `leeway-mcp` → Package settings → Change visibility → **Public** (a first push creates the package private). Then `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.0.1` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.0.1 --owner Leeway-mcp` passes.
- [ ] **Only after GHCR shows the image publicly:** flip the image wording (README "Docker", `docs/ISOLATION.md`, `docs/ROADMAP.md`, the compose header, the `site/developers.html` Docker card, the `site/docs.html` isolation note, the `site/index.html` What's new Docker card) in a follow-up commit, and run the claims check with `LEEWAY_IMAGE_PUBLISHED=1.0.1 node server/scripts/check-site-claims.mjs` (and set the same value wherever CI runs it). Never set `LEEWAY_IMAGE_PUBLISHED` before the anonymous pull works.
- [ ] Optional: a GitHub Release for `v1.0.1` with `docs/releases/v1.0.1.md` as the body. Publishing a GitHub Release whose tag starts with `v` triggers `.github/workflows/npm-publish.yml` (it needs `NPM_TOKEN` in the `npm` environment; without it the job fails harmlessly, the package is already on npm from step 1). The `.mcpb` bundle job in that workflow is what the site's "Leeway.mcpb · coming with the next release" button waits for (docs/REGISTRY.md section 3).

## 4. Deploy the site

The VPS pulls `main` every 10 minutes by cron; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.0.1**, the hero counter says **36** tools, "What's new · v1.0.1" shows the idempotency card first, the shipping log's first entry is "Leeway 1.0.1: idempotency keys, Guard 0.4, Zodiac Roles (preview)" linking `docs/releases/v1.0.1.md` on GitHub (the link resolves only after step 2), with the 1.0 entry kept below it.
- [ ] https://leeway.icu/docs.html: the sidebar lists Idempotency keys and Zodiac Roles signer and both sections render; https://leeway.icu/developers.html says `[ DEVELOPERS · V1.0.1 ]` and the `safe-roles` preview line; https://leeway.icu/compare.html says "repository at v1.0.1".
- [ ] https://leeway.icu/break-leeway.html: Round 1 says "Coming soon", and the browser console shows no 404 for `round-1.json`.
- [ ] `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.0.1` first.

## 5. Registry and directories (after npm shows 1.0.1)

- [ ] Official MCP Registry: `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`, then `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"` lists version `1.0.1` (docs/REGISTRY.md section 1).
- [ ] Claude Code plugin: nothing to submit; `main` carries `claude-plugin/` at 1.0.1.

## 6. Announce

- [ ] X long post, X short post and the Telegram caption: docs/twitter/copy/34-release-101.md. Post only after `npm view leeway-mcp version` says `1.0.1`. The posts do not claim a published Docker image; keep it that way until step 3's GHCR check passes.
- [ ] Telegram announcements channel (t.me/leewaymcp) and the community chat; pin the release post.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 7. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] Leeway Guard 0.4.1: deploy the updated `site/privacy.html` (the badge check's leeway.icu request, the Limited Use statement), rebuild the packages (above) and upload after 0.3.2 is approved, with the single purpose, the `https://leeway.icu/*` justification and the data-use boxes from docs/distribution/GUARD-STORES.md.
- [ ] The signers' live run (docs/E2E-SIGNERS.md, Zodiac Roles included), the MPP live run (docs/E2E-MPP.md), the 0.8 end-to-end run (docs/E2E-0.8.md), Crew Pass (`release/crew`) and Break Leeway Round 1 (owner key, dates, signature) each ship on their own call.
- [ ] security@leeway.icu: confirm the mailbox receives mail (GitHub private vulnerability reporting is enabled).
