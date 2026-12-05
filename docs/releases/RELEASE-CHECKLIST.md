# Release checklist: Leeway MCP 1.0.0 (owner steps, in order)

Prepared on branch `release/1.0-prep` (worktree `D:\leeway-wt-rel10`, built on `next/1.0` @ `eb9dc07`). Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, published or deployed. Modelled on how 0.9.1 went out.

**Before step 1, decide and apply:**
- [ ] The version stays **1.0.0** (if not: `cd server && npm version <v> --no-git-tag-version`, then the same version in `server/server.json` (two fields), `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer` version, `server/mcpb/manifest.json`, `claude-plugin/.claude-plugin/plugin.json`, `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` default tags, `docs/releases/v1.0.0.md` (rename), CHANGELOG heading, the site badge, JSON-LD and "What's new" block, `docs/ROADMAP.md`, `docs/distribution/*`).
- [x] The release date: 2026-12-06 is set in `CHANGELOG.md` (the 1.0.0 heading), `site/index.html` (the 1.0 shipping-log post) and `Last updated` in `docs/ROADMAP.md`.
- [x] The x402 feature name is **x402 Endpoint Facts** everywhere (owner decision, 2026-12-06; the series-10 creatives already said so). Identifiers are unchanged: `LEEWAY_X402_INDEX`, `LEEWAY_X402_INDEX_PUBKEY`, the `x402_index` policy condition, `community/x402-index/`, `site/x402-index.html`, the workflow file name.
- [ ] Screening stays on by default (`LEEWAY_SANCTIONS` default `on`); MPP stays a preview pending a live run.
- [ ] `CHANGELOG.md` and `docs/releases/v1.0.0.md` read correctly; `npm test`, `npm run test:boot`, the `npm pack` smoke and the community tests are green on the prep commit (they were when prepared).

## Release-day flips (applied on `release/1.0-prep`; re-check with `git grep` before publishing)

Every place that changes between "next release" and "released", so none is forgotten next time:

| Where | What flips |
|---|---|
| `server/package.json`, `server/package-lock.json` | `version` (`npm version X --no-git-tag-version`) |
| `server/server.json` | `version` and `packages[0].version` (the MCP Registry; `test/claude-plugin.js` checks them) |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | the version the CLI and `serverInfo` report |
| `server/mcpb/manifest.json`, `claude-plugin/.claude-plugin/plugin.json` | `version` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | the image tag |
| `CHANGELOG.md` | `### Unreleased` → `### X · title (date)`; a fresh `### Unreleased` after the release |
| `README.md` | "unreleased" / "next release" labels (plugin, team approvals, adapters, ledger export, screening, MCP Apps card), the Docker image note, the `integrations/` pin (`leeway-mcp@latest`) |
| `docs/ADAPTERS.md`, `LEDGER_EXPORT.md`, `SCREENING.md`, `MPP.md`, `TEAM_APPROVALS.md` (line 3), `docs/ISOLATION.md` | status lines |
| `docs/ROADMAP.md` | "in next release" → ✅ with the version; "Where we are"; "Last updated" |
| `docs/REGISTRY.md`, `docs/distribution/README.md`, `docs/distribution/LISTINGS.md` | version and tool counts |
| `integrations/**` (`LEEWAY_PACKAGE`, READMEs) | `leeway-mcp@latest` (no pin to an old version) |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, hero counter and "MCP tools in vX", readonly install notes, "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), roadmap stage cards |
| `site/docs.html` | meta descriptions, "All N tools", "At a glance", install notes, "N tools appears", the catalog figcaption, the profiles table, feature sections and their "(preview)" labels, the tool reference |
| `site/js/main.js` | the `TOOLS` catalog (one entry per tool in `src/profiles.js`) |
| `docs/releases/vX.md`, `docs/twitter/copy/NN-release.md` | the notes and the posts |

`node server/scripts/check-site-claims.mjs` asserts the tool counts stated in `site/index.html`, `site/docs.html` and `site/js/main.js` against `server/src/profiles.js`, and the badge version against npm.

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd D:\leeway-wt-rel10\server      # the prep worktree, or main after step 3
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # 78 files; README, CHANGELOG, server.json, examples/policies, src/sanctions-ofac-sdn.json included
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry: `npm view leeway-mcp version` prints `1.0.0` and `npm view leeway-mcp@1.0.0 mcpName` prints `io.github.Leeway-mcp/leeway-mcp` (a few minutes; `npx -y leeway-mcp@latest --version` → `1.0.0`).
- [ ] `node server/scripts/check-site-claims.mjs` now passes (before publish it fails exactly one check: `✕ homepage v1.0.0 is published on npm · npm latest 0.9.1`; that is expected).

## 2. Push the code to `main` (fast-forward)

```bash
cd C:\Users\50 cent\Desktop\leeway-mcp
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only release/1.0-prep       # release/1.0-prep contains next/1.0 (eb9dc07) + the release commit
git push origin main
```

If `--ff-only` refuses (main moved: supply-endpoint commits from the bot), merge `origin/main` into `release/1.0-prep` first, rerun `npm test` there, then fast-forward.

- [ ] CI is green on `main` (`check-site-claims` passes once 1.0.0 is on npm; the boot test expects 36 tools).

## 3. Tag `v1.0.0` (this also builds and pushes the Docker image)

```bash
git tag -a v1.0.0 -m "Leeway MCP 1.0.0" <release commit on main>
git push origin v1.0.0
```

- [ ] Actions → "Publish Docker image" runs green on the tag: hadolint, build, smoke test, then the amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.0.0` and `:latest` with provenance, SBOM and the build attestation.
- [ ] **GHCR package visibility:** github.com → Leeway-mcp → Packages → `leeway-mcp` → Package settings → Change visibility → **Public** (a first push creates the package private). Then `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.0.0` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.0.0 --owner Leeway-mcp` passes.
- [ ] Optional: a GitHub Release for `v1.0.0` with `docs/releases/v1.0.0.md` as the body. Note: publishing a GitHub Release whose tag starts with `v` triggers `.github/workflows/npm-publish.yml` (it needs `NPM_TOKEN` in the `npm` environment; without it the job fails harmlessly, the package is already on npm from step 1). The `.mcpb` bundle job in that workflow is what the site's "Leeway.mcpb · coming with the next release" button waits for (docs/REGISTRY.md section 3).

## 4. Deploy the site

The VPS pulls `main` every 10 minutes by cron; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.0.0**, the hero counter says **36** tools, "What's new · v1.0.0" shows the adapters card first, the shipping log's first entry is "Leeway 1.0: works everywhere, provable, for teams" linking `docs/releases/v1.0.0.md` on GitHub (the link resolves only after step 2).
- [ ] https://leeway.icu/docs.html: the sidebar lists `ledger_export`; sections Framework adapters, Ledger export, Recipient screening, x402 Endpoint Facts, Claude Code plugin, Team version, Leeway Verified, Previews (signers, approval cards, MPP) render; the profiles table says 26 / 32 / 36.
- [ ] `curl -sI https://leeway.icu/docs.html | head -1` is 200; the JSON-LD `softwareVersion` is `1.0.0` (`curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'`).

## 5. Registry and directories (after npm shows 1.0.0)

- [ ] Official MCP Registry: `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`, then `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"` lists version `1.0.0` (docs/REGISTRY.md section 1; docs/distribution/README.md section 1).
- [ ] Glama, mcp.so, awesome-mcp-servers PR: paste-ready texts in docs/distribution/LISTINGS.md (already say 1.0.0 and 36 tools).
- [ ] Claude Code plugin: nothing to submit; once `main` carries `claude-plugin/`, `/plugin marketplace add Leeway-mcp/Leeway-mcp` works.

## 6. Announce

- [ ] X long post, X short post, the "what's next" reply and the Telegram caption: docs/twitter/copy/31-release-10.md, with the series-10 closing creative (`docs/twitter/creatives/series-10/leeway-s10-07-close-16x9.png` for X, `-1x1.png` for Telegram; these live in the main checkout, not on this branch). Post only after `npm view leeway-mcp version` says `1.0.0` and the Docker workflow is green (the posts mention the image).
- [ ] Telegram announcements channel (t.me/leewaymcp) and the community chat; pin the release post.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 7. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] GitHub: enable private vulnerability reporting and fix the security@leeway.icu mailbox (both still open from the 0.9.1 report); answer the researcher in issue #9.
- [ ] Crew Pass (`release/crew`), the MPP live run (docs/E2E-MPP.md), the 0.8 end-to-end run (docs/E2E-0.8.md) and the Break Leeway round each ship on their own call.
