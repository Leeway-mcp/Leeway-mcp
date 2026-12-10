# Release checklist: Leeway MCP 1.2.0 (owner steps, in order)

Prepared on branch `next/1.2.0`, based on `next/1.1.0` (merged last at `5da6b0a`: the lock file fix from internal review AK-1). **1.2.0 assumes 1.1.0 is published first** (and 1.1.0 assumes 1.0.4; `next/1.1.0`, with `fix/1.0.4` and `main` in it, is merged into this branch): run the 1.1.0 checklist (on `next/1.1.0`, `docs/releases/RELEASE-CHECKLIST.md` there) to the end of its step 4, then this one. A minor release with new features. The branch adds, merged one at a time:

1. `feat/policy-playground`: the policy playground (`site/playground.html`), the engine moved to the isomorphic `src/policy-core.js` and copied to the site by `npm run sync-site`, "Open in playground" links (review AF fixes).
2. `feat/try-60s`: `leeway-mcp try`, the 60-second offline demo (`src/try.js`, `src/trylaunch.js`), docs/TRY.md.
3. `feat/py-adapters2`: `python/leeway-guard` 0.2.0 with Pydantic AI and CrewAI (preview, not on PyPI), `.github/workflows/pypi.yml`, docs/PYPI.md (review AF fixes).
4. `feat/otel`: the opt-in OpenTelemetry export (`src/otel.js`), docs/OTEL.md, the `otel export` doctor row (review AG fixes).
5. `feat/try-page`: `site/try.html`, a replay of a real `leeway-mcp try` run.
6. The internal review AK fixes: the lock file (on `next/1.1.0`, merged in), the OTel path check and journalled-spend spans, the playground's self-hosted fonts, the `test/multi-agent.js` timeout.

Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed.

**Before step 1, decide and apply:**
- [ ] 1.1.0 is on npm (`npm view leeway-mcp version` prints `1.1.0`), its `main` push, tag and site deploy are done, its plugin pin move (to `leeway-mcp@1.1.0`) is on `main`, and its release date is set. Then merge `origin/main` into `next/1.2.0` (it brings 1.1.0's date, pin and follow-up commits, and any bot commits), resolve, and rerun `npm test` there.
- [ ] The version stays **1.2.0**. If not: run `cd server && npm version <v> --no-git-tag-version`, apply every row of the flips table below, and rename `docs/releases/v1.2.0.md` and `docs/twitter/copy/39-release-120.md`.
- [ ] Set the release date. Replace `2026-12-XX` in `CHANGELOG.md` (the 1.2.0 heading) and in `site/index.html` (the 1.2.0 shipping-log post: `datetime="2026-12-XX"` and `[December XX, 2026]`), and set `Last updated` in `docs/ROADMAP.md`. Afterwards, `git grep -n -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` must print nothing. Set the date before the tag: the Telegram announcer takes its title from the CHANGELOG heading.
- [ ] Previews stay previews, off by default: `leeway-guard` 0.2.0 (Python), distributed-team grants, the pluggable signers (`cdp` included), MPP and approval cards. The OpenTelemetry export stays off unless `LEEWAY_OTEL_ENDPOINT` is set. Screening stays on by default. The Robinhood stock-token registry stays at 5 tokens.
- [ ] `CHANGELOG.md` and `docs/releases/v1.2.0.md` read correctly. `npm test`, `npm run test:boot`, the extension, community and Python tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke pass on the prep commit.

## Release-day flips (applied on `next/1.2.0`; re-check with `git grep` before publishing)

These are all the places that change between "next release" and "released":

| Where | What flips |
|---|---|
| `server/package.json`, `server/package-lock.json` | `version` (`npm version X --no-git-tag-version`): 1.2.0 on the branch |
| `server/server.json` | `version` and `packages[0].version` (the MCP Registry; `test/claude-plugin.js` checks them): 1.2.0 |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | the version the CLI and `serverInfo` report: 1.2.0 |
| `server/mcpb/manifest.json` | `version` (checked by the `mcpb` job of `release.yml` and `test/install-links.js`): 1.2.0 |
| `claude-plugin/.claude-plugin/plugin.json`, `claude-plugin/.mcp.json` | **not** the server version: the plugin has its own version and pins an exact published server (`leeway-mcp@1.1.0` once 1.1.0's step 1 is merged). Move the pin to `leeway-mcp@1.2.0` and bump the plugin version by a patch only after the npm publish (step 1; docs/MAINTAINERS.md) |
| `python/leeway-guard/src/leeway_guard/client.py` `LEEWAY_MCP_VERSION` | **not** the server version either: `leeway-guard` pins an exact published server (`1.1.0` today). Move it to `1.2.0` only after the npm publish, in the plugin pin commit (step 1; docs/PYPI.md, "The leeway-mcp pin") |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | the image tag (the image workflow refuses a tag whose version differs from `ARG VERSION`): 1.2.0 |
| `examples/adapters/*/package-lock.json` (agentkit, langchain, openai-agents, vercel-ai, mastra, adk) | the `../../../server` entry's `version` |
| `CHANGELOG.md` | the 1.2.0 heading's date; a fresh `### Unreleased` after the release |
| `README.md`, `docs/*.md` | "new in 1.2.0, npm publish pending" labels: the README `try` line, the OpenTelemetry paragraph and settings row, docs/TRY.md's status box (the clone instructions become `npx -y leeway-mcp try`), docs/OTEL.md if it names the release as pending; `leeway-guard` stays "preview, not on PyPI yet" until step 7 |
| `docs/ROADMAP.md` | the 1.2.0 section ("prepared · npm publish pending" → ✅ "(on npm)" after step 1), the "Try in 60 seconds" row, "Where we are", "Only what is on npm is called shipped: today that is …", "Last updated" |
| `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md` | they name the npm `latest`: switch them to 1.2.0 after step 1 |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, "MCP tools in vX", "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), the playground and try links ("live once the 1.2.0 site is deployed" wording, if any), roadmap stage cards |
| `site/developers.html`, `site/compare.html` | `[ Developers · vX ]`, "repository at vX", `repo vX` in the source cells (`check-site-claims` asserts every version they name is on npm) |
| `site/docs.html` | the 1.2.0 sections and their labels: `leeway-mcp try` and OpenTelemetry export "new in 1.2.0, npm publish pending" (the `try` section shows clone commands until then: `test/try-page.js` refuses `npx -y leeway-mcp try` on the site before the publish, so switch them to `npx -y leeway-mcp try` and `--yes` / `--no` in the follow-up commit), the quick-start "See it first" callout, Python "preview, not on PyPI yet" (until step 7), the sidebar, tool counts if they change (unchanged in 1.2.0: 36) |
| `site/try.html` | "The command is new in 1.2.0, npm publish pending" and the clone instructions → `npx -y leeway-mcp try` |
| `site/js/main.js` | the `TOOLS` catalog, only when the tool list changes (unchanged in 1.2.0) |
| `docs/releases/v1.2.0.md`, `docs/twitter/copy/39-release-120.md` | the notes and the posts; drop the "Post only after 1.2.0 is on npm" comment in the notes after step 1 |
| `docs/releases/vX.png` (optional) | the picture `.github/workflows/announce.yml` attaches to the Telegram post; none is made for 1.2.0 unless the owner asks |

`node server/scripts/check-site-claims.mjs` checks the tool counts stated in `site/index.html`, `site/docs.html`, `site/developers.html` and `site/js/main.js` against `server/src/profiles.js`, the badge and developer-page versions against npm, the Claude Desktop button, and the Docker image wording. On the prep commit it fails exactly three checks, all expected before publishing: "homepage v1.2.0 is published on npm", "developers.html: v1.2.0 is published on npm" and "compare.html: v1.2.0 is published on npm".

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd <your leeway-mcp checkout>\server     # on next/1.2.0, or main after step 2
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # README, CHANGELOG, server.json, examples/policies, src/policy-core.js, src/otel.js, src/try.js, src/trylaunch.js included; no bench/, no site/
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry, which takes a few minutes. `npm view leeway-mcp version` prints `1.2.0`, `npm view leeway-mcp@1.2.0 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`, `npx -y leeway-mcp@latest --version` prints `1.2.0`, and `npx -y leeway-mcp@latest try --yes` runs the demo to the end in a few seconds (offline, nothing written outside its temp folder).
- [ ] `node server/scripts/check-site-claims.mjs` now passes. Before publish it fails only the three "v1.2.0 is published on npm" checks above.
- [ ] In one follow-up commit, apply the "npm publish pending" flips above (README, docs/TRY.md, `site/docs.html`, `site/try.html`, `docs/ROADMAP.md`, the notes' comment) and set the distribution kit's version fields to 1.2.0.
- [ ] In the same or a second commit, **before step 2: the pin moves.**
  - **Claude Code plugin:** `claude-plugin/.mcp.json` → `"args": ["-y", "leeway-mcp@1.2.0"]`, `claude-plugin/.claude-plugin/plugin.json` → `version` bumped by a patch (`main` already served the 1.1.0 plugin, so `claude plugin update` needs a new version), the `npx -y leeway-mcp@…` line and a changelog line in `claude-plugin/README.md`. `node server/test/claude-plugin.js` passes.
  - **`leeway-guard`:** `LEEWAY_MCP_VERSION = "1.2.0"` in `python/leeway-guard/src/leeway_guard/client.py` and the four doc lines `server/test/python-guard.js` checks (`python/leeway-guard/README.md`, `docs/ADAPTERS.md`, `examples/adapters/python/README.md`, `docs/tutorials/python.md`), and the "pins `leeway-mcp@1.1.0`" wording in `site/docs.html` and `docs/releases/v1.2.0.md`. Run `node server/test/python-guard.js` and the Python tests. The pin ships inside the wheel, so it reaches users with the PyPI release in step 7. If the owner prefers to publish `leeway-guard` 0.2.0 with the 1.1.0 pin, skip this box and move the pin with the next `leeway-guard` release instead.

## 2. Push the code to `main` (fast-forward)

```bash
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only next/1.2.0
git push origin main
```

If `--ff-only` refuses because `main` moved (1.1.0's follow-up commits, burn, supply, metrics or announcer commits from the bots), merge `origin/main` into `next/1.2.0` first, rerun `npm test` there, then fast-forward.

- [ ] CI passes on `main`: `check-site-claims` (once 1.2.0 is on npm), the boot test (36 tools), the extension and community tests, the `python-guard` job on Python 3.10 and 3.13 (Pydantic AI on 3.13), and `docker.yml` builds and smoke-tests the image.

## 3. Tag `v1.2.0` (this also builds the Docker image, attaches the Claude Desktop bundle and posts the Telegram announcement)

```bash
git tag -a v1.2.0 -m "Leeway MCP 1.2.0" <release commit on main>
git push origin v1.2.0
```

- [ ] Actions → "Publish Docker image" passes on the tag: hadolint, build, smoke test, then the amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.2.0` and `:latest` with provenance, SBOM and the build attestation. If the tag run fails for an unrelated reason, re-run it from Actions → "Publish Docker image" → **Run workflow** on `main` (`workflow_dispatch`; tick "latest" to move `:latest`).
- [ ] If GHCR shows the image publicly (the package was made public during 1.1.0): `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.2.0` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.2.0 --owner Leeway-mcp` passes; run the claims check with `LEEWAY_IMAGE_PUBLISHED=1.2.0` and set the same value wherever CI runs it. Never set `LEEWAY_IMAGE_PUBLISHED` before the anonymous pull works.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` starts on the tag, waits for npm `latest` to be `1.2.0` and posts a post built from the CHANGELOG. Do a dry run by hand first: `node community/announce/announce.mjs 1.2.0` prints the title, four or five bullets and the release-notes link. Without the `TELEGRAM_BOT_TOKEN` secret the workflow posts nothing; in that case, post the caption from `docs/twitter/copy/39-release-120.md` by hand.
- [ ] **Claude Desktop bundle:** the tag also starts Actions → "Release" → job **Claude Desktop bundle (.mcpb)**. It must pass: tag = `server/package.json` = `server/mcpb/manifest.json` = 1.2.0, `mcpb validate` / `pack`, the install test (defaults list the 26 `readonly` tools, `full` lists 36 with signing off, an invalid profile refuses), then the GitHub Release `v1.2.0` (created with `docs/releases/v1.2.0.md` as notes if you have not made one) carries `leeway-mcp-1.2.0.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, is marked **Latest**, and the job's last step downloaded https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb back byte for byte.
- [ ] **The mcpb button switch, only after the release shows the bundle:** `node server/scripts/mcpb-button.mjs --status` (expects HTTP 200 and says whether each page already links the bundle). If 1.1.0's step 3 already switched the button, the merge from `main` brought it and the stable URL now serves the 1.2.0 bundle: check that the downloaded `leeway-mcp.mcpb` installs as **Leeway 1.2.0**, and nothing else changes. If the pages still say "coming with the next release", run `node server/scripts/mcpb-button.mjs` (switches the button in `site/index.html` and `site/docs.html` and the Claude Desktop lines of the README and `site/developers.html`), then `node server/scripts/check-site-claims.mjs`, and commit the four files in a follow-up commit.

## 4. Deploy the site

The VPS pulls `main` on a schedule; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.2.0** and the hero counter says **36** tools; "What's new · v1.2.0" and the shipping log's first entry (1.2.0, linking `docs/releases/v1.2.0.md`) are there, with the 1.1.0 entry below it.
- [ ] https://leeway.icu/playground.html opens with the default template, "Try an example" shows a decision, and the browser's network panel shows no request to another origin (fonts included); the response carries `Content-Security-Policy: frame-ancestors 'none'` (Caddy).
- [ ] https://leeway.icu/try.html plays both branches (Approve and Deny at step 3) and makes no request to another origin.
- [ ] https://leeway.icu/docs.html shows the `leeway-mcp try`, OpenTelemetry export and Python sections in the sidebar; https://leeway.icu/developers.html says `[ DEVELOPERS · V1.2.0 ]`, and https://leeway.icu/compare.html says "repository at v1.2.0".
- [ ] `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.2.0` first.

## 5. Registry, plugin and directories (after npm shows 1.2.0)

- [ ] Official MCP Registry: run `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`. Then `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"` lists version `1.2.0` (docs/REGISTRY.md section 1).
- [ ] **Claude Code plugin marketplace update (owner):** the marketplace serves `main`, so the plugin with the pin moved in step 1 goes live with step 2. Check it from a clean Claude Code profile with the one-step install from `claude-plugin/README.md`: `/plugin` lists the new plugin version, and the server starts `leeway-mcp@1.2.0` read-only. If a directory lists the plugin, update its version there.

## 6. Leeway Guard

- [ ] No new Guard version in 1.2.0. If the Guard 0.4.2 store upload from the 1.1.0 checklist (its step 6) is still open, finish it there.

## 7. PyPI publish of `leeway-guard` 0.2.0 (owner, separate from npm)

The first PyPI release of the Python package is **0.2.0**. `.github/workflows/pypi.yml` publishes with Trusted Publishing, behind the GitHub environment `pypi`. Full steps: docs/PYPI.md.

- [ ] One-time setup (docs/PYPI.md): the pending publisher on PyPI (project `leeway-guard`, repository `Leeway-mcp/Leeway-mcp`, workflow `pypi.yml`, environment `pypi`), the same on TestPyPI with environment `testpypi`, and the GitHub environments `pypi` (required reviewer: you; tag rule `leeway-guard-v*`) and `testpypi`. No token is created anywhere.
- [ ] Preconditions: the pinned server is on npm (`npm view leeway-mcp@<LEEWAY_MCP_VERSION> version` prints it: `1.2.0` after step 1's pin move, or `1.1.0` if you kept it), and `next/1.2.0` is on `main` with CI green (step 2).
- [ ] Optional dry run: Actions → "Publish leeway-guard to PyPI" → Run workflow on `main` with `dev` = `1`, then `pip install -i https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ "leeway-guard==0.2.0.dev1"` in a fresh venv.
- [ ] `git tag -a leeway-guard-v0.2.0 -m "leeway-guard 0.2.0" origin/main` and `git push origin leeway-guard-v0.2.0`. The run tests, builds and waits: Review deployments → `pypi` → Approve and deploy.
- [ ] Check from a fresh virtual environment: `pip install leeway-guard==0.2.0` and `python -c "import leeway_guard as g; print(g.__version__, g.LEEWAY_MCP_VERSION)"` prints `0.2.0` and the pin (`1.2.0`, or `1.1.0` if you kept it).
- [ ] Then, in a follow-up commit: the examples' `requirements.txt` from the local path to `leeway-guard==0.2.0`, the "Until it is there" sentence in the package README, "not on PyPI yet" in docs/ADAPTERS.md, the tutorials, `site/docs.html` (the Python section's heading and install line) and the CHANGELOG, and the roadmap row "PyPI publish pending" to the published state. The package stays a preview.

## 8. Announce

- [ ] Post 1.1.0's copy first if it has not gone out. Then X long post and X short post: docs/twitter/copy/39-release-120.md. Post only after `npm view leeway-mcp version` says `1.2.0` and the site deploy (step 4) shows the playground and try pages. The posts claim neither PyPI nor the plugin marketplace before steps 5 and 7.
- [ ] Telegram: the announcer's post from step 3, or the caption from the copy file. Pin it in t.me/leewaymcp and share it in the community chat.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 9. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] Distributed-team grants, the signers' live run (docs/E2E-SIGNERS.md), the MPP live run (docs/E2E-MPP.md), the 0.8 end-to-end run (docs/E2E-0.8.md) and Crew Pass (`release/crew`) each ship on their own call.
- [ ] Robinhood stock tokens: the 25 proposed registry entries (`feat/rh-tokens-review`) ship on the owner's yes, in a later release.
- [ ] Pydantic AI and CrewAI bindings: a run with a real model (the tests use scripted models inside the real frameworks).
