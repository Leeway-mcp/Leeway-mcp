# Release checklist: Leeway MCP 1.1.0 (owner steps, in order)

Prepared on branch `next/1.1.0`, based on `next/1.0.3` (merged last at `50195eb`: the red team AB-2 / AB-3 ledger fixes, the AB-2 follow-up (no false rewinds from a concurrent writer, an untrusted ledger blocks with the way to recover) and a rewound ledger that stays rewound while entries are written). **1.1.0 assumes 1.0.3 is published first**: run the 1.0.3 checklist (on `next/1.0.3`, `docs/releases/RELEASE-CHECKLIST.md` there) to the end of its step 4, then this one. A minor release with new features. The branch adds, merged one at a time:

1. `feat/policy-v3` (`92de44b`, includes `feat/policy-templates`): policy file version 2 (`in` / `not_in`, `merchant`, `agent`, `hours` / `tz`, weekly and monthly budgets), ten templates with `policy templates` / `policy init`, the red team AA fixes (`src/lockfile.js` pid + heartbeat lock, bounded budget counting; AA-2 party budgets already in 1.0.3).
2. `feat/guard-042` (`822e497`): Leeway Guard 0.4.2 (Universal Router, Permit2, red team Y fixes), on top of the Guard EIP-7702 checks from 1.0.3, which 0.4.2 now carries.
3. `feat/adapters-mastra-adk` (`0718385`): Mastra and Google ADK adapters, namespaced tool call keys (its core fix `eb15273` was already in 1.0.3).
4. `feat/team-grants-notify` (`e7a02aa`): notices and receipts for team grant proposals, votes and withdrawals (preview).
5. `feat/signer-cdp` (`29bc4c2`, with the red team AC follow-ups): `LEEWAY_SIGNER=cdp` (preview), partial batches reported as `partial`.
6. `feat/python-sdk` (`cf887bc`, with the red team AC follow-ups): `python/leeway-guard` 0.1.0 (preview, not on PyPI), the CI `python-guard` job; it also reads `partial` like the JS adapters.
7. `feat/claude-plugin-refresh` (`dbcf67c`, with the red team AC follow-ups): Claude Code plugin 1.1.0, its own version from now on; `policy-from-goal` updated for policy file version 2 during the merge.
8. `feat/benchmarks` (`b176b30`): `server/bench`, `npm run bench`, the quick check in `npm test`, docs/BENCHMARKS.md, the one-sync `readLog()` fix.
9. `feat/incremental-ledger` (`ff47345`): incremental ledger verification, radar and day totals, the red team AB-1 / AB-4 / AB-5 fixes, and the AB-2 follow-up ported to the incremental code (the implementation kept over next/1.0.3's for `server/src/policy.js`; its own AB-2 / AB-3 copies resolved as already applied).
10. `feat/server-lookalike` (`2a7f17d`): look-alike recipients (address poisoning) held for the owner on every spend path and in the Firewall, `server/src/lookalike-core.js` shared with Guard, the red team AD fixes; threat model rows S42 and F11 (S40 and F10 were taken). It also brings `origin/main`'s x402 index refresh (`a56b766`, already on `main`).

Not included: the `feat/rh-tokens-review` registry additions (the Robinhood stock-token registry stays at 5 tokens until the owner says yes). Then the release prep. Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed.

**Before step 1, decide and apply:**
- [ ] 1.0.3 is on npm (`npm view leeway-mcp version` prints `1.0.3`), its `main` push, tag and site deploy are done, and its release date is set. Then merge `origin/main` into `next/1.1.0` (it brings 1.0.3's date commit and any bot commits), resolve, and rerun `npm test` there.
- [ ] The version stays **1.1.0**. If not: run `cd server && npm version <v> --no-git-tag-version`, apply every row of the flips table below, and rename `docs/releases/v1.1.0.md` and `docs/twitter/copy/37-release-110.md`.
- [ ] Set the release date. Replace `2026-12-XX` in `CHANGELOG.md` (the 1.1.0 heading) and in `site/index.html` (the 1.1.0 shipping-log post: `datetime="2026-12-XX"` and `[December XX, 2026]`), and set `Last updated` in `docs/ROADMAP.md`. The 1.0.3 heading and post carry the same placeholder until 1.0.3's own date commit is merged in (first box). Afterwards, `git grep -n -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` must print nothing. Set the date before the tag: the Telegram announcer takes its title from the CHANGELOG heading.
- [ ] Previews stay previews, off by default: distributed-team grants (now with notices and receipts), the pluggable signers (`cdp` included, tested against a mock CDP API only), MPP and approval cards. Screening stays on by default. The Robinhood stock-token registry stays at 5 tokens.
- [ ] `CHANGELOG.md` and `docs/releases/v1.1.0.md` read correctly. `npm test`, `npm run test:boot`, the extension, community and Python tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke pass on the prep commit (they did when prepared, apart from the known flakes noted in the hand-off).
- [ ] Mixed versions: Leeway processes older than 1.1.0 still break a ledger lock after 5 s. Upgrade every process that shares a ledger together (the release notes say so).

## Release-day flips (applied on `next/1.1.0`; re-check with `git grep` before publishing)

These are all the places that change between "next release" and "released":

| Where | What flips |
|---|---|
| `server/package.json`, `server/package-lock.json` | `version` (`npm version X --no-git-tag-version`) |
| `server/server.json` | `version` and `packages[0].version` (the MCP Registry; `test/claude-plugin.js` checks them) |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | the version the CLI and `serverInfo` report |
| `server/mcpb/manifest.json` | `version` (checked by the `mcpb` job of `release.yml` and `test/install-links.js`) |
| `claude-plugin/.claude-plugin/plugin.json`, `claude-plugin/.mcp.json` | **not** the server version any more: the plugin has its own version (1.1.0) and pins an exact published server (`leeway-mcp@1.0.2` today). Move the pin only after the npm publish (step 1, last box; docs/MAINTAINERS.md) |
| `python/leeway-guard/src/leeway_guard/client.py` `LEEWAY_MCP_VERSION` | **not** the server version either: the Python package pins an exact published server (`1.1.0` on this branch, set ahead because `Outcome.partial` needs it). It must be on npm before `leeway-guard` goes to PyPI (step 7); after a later server release, move it in step 1's pin commit (docs/PYPI.md, "The leeway-mcp pin") |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | the image tag (the image workflow refuses a tag whose version differs from `ARG VERSION`) |
| `examples/adapters/*/package-lock.json` (six: agentkit, langchain, openai-agents, vercel-ai, mastra, adk) | the `../../../server` entry's `version` |
| `CHANGELOG.md` | `### Unreleased` → `### X · title (date)` with an intro line, the release-notes link and the Tools line; a fresh `### Unreleased` after the release |
| `README.md`, `docs/*.md`, `docs/design/*.md` | "unreleased" / "next release" labels of the features in this release (here: the README adapters line, ADAPTERS.md, POLICY.md versions and templates, SIGNERS.md, E2E-SIGNERS.md, TEAM.md, APPROVAL_CHANNELS.md, SCREENING.md (the look-alike section opens with "_Unreleased._": drop it), the design notes for adapters, signers and team grants, the plugin README changelog: now "new in 1.1.0" / "since 1.1.0"; `extension/README.md` labels the Guard features "new in 0.4.2") |
| `docs/ROADMAP.md` | the release section (here "prepared · npm publish pending": flip it to ✅ "(on npm)" after step 1), "Where we are", "Only what is on npm is called shipped: today that is …", "Last updated" |
| `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md` | they name the npm `latest`: switch them to 1.1.0 after step 1 |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, "MCP tools in vX", "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), roadmap stage cards |
| `site/developers.html`, `site/compare.html` | `[ Developers · vX ]`, "repository at vX", `repo vX` in the source cells (`check-site-claims` asserts every version they name is on npm); developers.html also notes policy file version 2 and the new adapters as "npm publish pending": drop those words after step 1 |
| `site/docs.html` | feature sections and their "(preview)" labels (here: policy file version 2 and templates "new in 1.1.0, npm publish pending", Guard 0.4.2 in the versions note), the sidebar, tool counts if they change (unchanged in 1.1.0) |
| `site/js/main.js` | the `TOOLS` catalog, only when the tool list changes (unchanged in 1.1.0: 36; the comment names v1.1.0) |
| `docs/releases/vX.md`, `docs/twitter/copy/NN-release-X.md` | the notes and the posts (here `docs/releases/v1.1.0.md`, `docs/twitter/copy/37-release-110.md`) |
| `docs/releases/vX.png` (optional) | the picture `.github/workflows/announce.yml` attaches to the Telegram post; none is made for 1.1.0 unless the owner asks |

`node server/scripts/check-site-claims.mjs` checks the tool counts stated in `site/index.html`, `site/docs.html`, `site/developers.html` and `site/js/main.js` against `server/src/profiles.js`. It also checks the badge and developer-page versions against npm, and the Docker image wording (no "published" before `LEEWAY_IMAGE_PUBLISHED` says so). On the prep commit it fails exactly three checks, all expected before publishing: "homepage v1.1.0 is published on npm", "developers.html: v1.1.0 is published on npm" and "compare.html: v1.1.0 is published on npm".

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd <your leeway-mcp checkout>\server     # on next/1.1.0, or main after step 2
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # README, CHANGELOG, server.json, examples/policies (templates included), src/sanctions-ofac-sdn.json included; no bench/
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry, which takes a few minutes. `npm view leeway-mcp version` prints `1.1.0`, `npm view leeway-mcp@1.1.0 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`, `npx -y leeway-mcp@latest --version` prints `1.1.0`, and `npx -y leeway-mcp@latest policy templates` lists ten templates.
- [ ] `node server/scripts/check-site-claims.mjs` now passes. Before publish it fails only the three "v1.1.0 is published on npm" checks above.
- [ ] In one follow-up commit, flip `docs/ROADMAP.md` (the 1.1.0 section to ✅ "(on npm)", "today that is Leeway MCP 1.1.0", "Where we are"), drop "npm publish pending" in `site/developers.html` and `site/docs.html`, and set the distribution kit's version fields to 1.1.0.
- [ ] In the same or a second commit, **before step 2**: move the Claude plugin's pin to the published server (`claude-plugin/.mcp.json` → `"args": ["-y", "leeway-mcp@1.1.0"]`, the `npx -y leeway-mcp@…` line in `claude-plugin/README.md`, a line in its changelog). The plugin version can stay 1.1.0, since `main` has never served 1.1.0; `node server/test/claude-plugin.js` passes with a pin between 1.0.2 and 1.1.0.
- [ ] **The Python package's pin** (`LEEWAY_MCP_VERSION` in `python/leeway-guard/src/leeway_guard/client.py`): it already says `1.1.0` on the branch that carries `leeway-guard` 0.2.0, so for 1.1.0 there is nothing to move; check that `npm view leeway-mcp@1.1.0 version` prints `1.1.0` (the PyPI workflow refuses a pin npm does not have). For any later server release: move it to the published version in the same commit as the plugin pin, together with the doc lines `server/test/python-guard.js` checks, and cut a `leeway-guard` patch release if the guard needs the new server (docs/PYPI.md, "The leeway-mcp pin").

## 2. Push the code to `main` (fast-forward)

```bash
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only next/1.1.0
git push origin main
```

If `--ff-only` refuses because `main` moved (1.0.3's follow-up commits, burn, supply, metrics or announcer commits from the bots), merge `origin/main` into `next/1.1.0` first, rerun `npm test` there, then fast-forward.

- [ ] CI passes on `main`. `check-site-claims` passes once 1.1.0 is on npm, the boot test expects 36 tools, the checks job runs the extension tests including `router.test.mjs`, `permit2.test.mjs` and `eip7702.test.mjs`, the `python-guard` job passes on Python 3.10 and 3.13, the community job runs the announcer and digest tests, and `docker.yml` builds and smoke-tests the image.

## 3. Tag `v1.1.0` (this also builds the Docker image, attaches the Claude Desktop bundle and posts the Telegram announcement)

```bash
git tag -a v1.1.0 -m "Leeway MCP 1.1.0" <release commit on main>
git push origin v1.1.0
```

- [ ] Actions → "Publish Docker image" passes on the tag: hadolint, build, smoke test, then the amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.1.0` and `:latest` with provenance, SBOM and the build attestation. If the tag run fails for an unrelated reason, re-run it from Actions → "Publish Docker image" → **Run workflow** on `main` (`workflow_dispatch`; tick "latest" to move `:latest`).
- [ ] **GHCR package visibility:** if the package is still private, go to github.com → Leeway-mcp → Packages → `leeway-mcp` → Package settings → Change visibility → **Public**. Then `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.1.0` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.1.0 --owner Leeway-mcp` passes.
- [ ] **Only after GHCR shows the image publicly:** flip the image wording in a follow-up commit (README "Docker", `docs/ISOLATION.md`, `docs/ROADMAP.md`, the compose header, the `site/developers.html` Docker card, the `site/docs.html` isolation note, the Known limits in the 1.1.0 release notes). Then run the claims check with `LEEWAY_IMAGE_PUBLISHED=1.1.0 node server/scripts/check-site-claims.mjs`, and set the same value wherever CI runs it. Never set `LEEWAY_IMAGE_PUBLISHED` before the anonymous pull works.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` starts on the tag, waits for npm `latest` to be `1.1.0` and posts a post built from the CHANGELOG. Do a dry run by hand first: `node community/announce/announce.mjs 1.1.0` prints the title, four or five bullets and the release-notes link. Without the `TELEGRAM_BOT_TOKEN` secret the workflow prints a notice and posts nothing; in that case, post the caption from `docs/twitter/copy/37-release-110.md` by hand. Owner setup: community/announce/README.md.
- [ ] **Claude Desktop bundle:** the tag also starts Actions → "Release" → job **Claude Desktop bundle (.mcpb)**. It must pass: tag = `server/package.json` = `server/mcpb/manifest.json`, `mcpb validate` / `pack`, the install test (defaults list the 26 `readonly` tools, `full` lists 36 with signing off, an invalid profile refuses), then the GitHub Release `v1.1.0` (created with `docs/releases/v1.1.0.md` as notes if you have not made one) carries `leeway-mcp-1.1.0.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, is marked **Latest**, and the job's last step downloaded https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb back byte for byte. A release the job creates does not trigger `npm-publish.yml` (it uses `GITHUB_TOKEN`). If you create the release by hand instead, `npm-publish.yml` starts and fails harmlessly without `NPM_TOKEN`, because the package is already on npm from step 1.
- [ ] **Only after the release shows the bundle:** `node server/scripts/mcpb-button.mjs --status` (expects HTTP 200), then `node server/scripts/mcpb-button.mjs` (switches the button in `site/index.html` and `site/docs.html` and the Claude Desktop lines of the README and `site/developers.html`), `node server/scripts/check-site-claims.mjs`, and commit the four files in a follow-up commit. Optionally install the downloaded file in a clean Claude Desktop profile: Settings → Extensions shows **Leeway 1.1.0** with the settings form, and the tools menu lists 26 tools.

## 4. Deploy the site

The VPS pulls `main` on a schedule; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.1.0** and the hero counter says **36** tools. "What's new · v1.1.0" shows the policy file card first ("Only these hosts, recipients, tokens and chains."), chip "Shipped"; Guard 0.4.2 says "Built · not in the stores yet" and the previews card says "Preview · off by default". The shipping log's first entry is "Leeway 1.1.0: policy file version 2, look-alike recipients, templates, Mastra and ADK adapters, Guard 0.4.2", linking `docs/releases/v1.1.0.md` on GitHub, with the 1.0.3 and 1.0.2 entries below it.
- [ ] https://leeway.icu/developers.html says `[ DEVELOPERS · V1.1.0 ]`, and https://leeway.icu/compare.html says "repository at v1.1.0".
- [ ] `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.1.0` first.

## 5. Registry, plugin and directories (after npm shows 1.1.0)

- [ ] Official MCP Registry: run `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`. Then `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"` lists version `1.1.0` (docs/REGISTRY.md section 1).
- [ ] **Claude Code plugin marketplace update (owner):** the marketplace serves `main`, so plugin 1.1.0 with the pin moved in step 1 goes live with step 2. Check it from a clean Claude Code profile, not your working one, with the one-step install from `claude-plugin/README.md` (`/plugin install leeway --marketplace Leeway-mcp/Leeway-mcp`): `/plugin` lists **leeway 1.1.0** with the skills `explain-refusal` and `policy-from-goal` and the commands `/leeway-ledger` and `/leeway-guard-check`, and the server starts `leeway-mcp@1.1.0` read-only. If a directory lists the plugin, update its version there.

## 6. Leeway Guard 0.4.2 store upload (owner, separate from npm)

- [ ] Rebuild the packages from `main` after step 2: `node extension/scripts/pack.mjs` → `extension/dist/leeway-guard-0.4.2-{chrome,edge,firefox}.zip` (manifest 0.4.2). Upload only zips built after the merge: they carry the Universal Router, Permit2 and EIP-7702 checks.
- [ ] Upload per docs/distribution/GUARD-STORES.md once the pending store review allows a new upload (Chrome refuses an upload while one is in review): the "What's new in 0.4.2" notes there, the single purpose, the `https://leeway.icu/*` justification, the data-use boxes, and on Firefox the `websiteContent` data-collection entry. Deploy `site/privacy.html` first if the site does not show it yet.
- [ ] After the upload, change "built, not uploaded" to "in review" (extension/README.md, store/listing.md, docs/ROADMAP.md, the site's Guard card), and to the store version once approved.

## 7. PyPI publish of `leeway-guard` 0.2.0 (owner, separate from npm)

The first PyPI release of the Python package is **0.2.0**, from `feat/py-adapters2` (Pydantic AI and CrewAI added to 0.1.0). 0.1.0 is not uploaded by hand: `.github/workflows/pypi.yml` publishes with Trusted Publishing, behind the GitHub environment `pypi`. Full steps: docs/PYPI.md.

- [ ] One-time setup (docs/PYPI.md): the pending publisher on PyPI (project `leeway-guard`, repository `Leeway-mcp/Leeway-mcp`, workflow `pypi.yml`, environment `pypi`), the same on TestPyPI with environment `testpypi`, and the GitHub environments `pypi` (required reviewer: you; tag rule `leeway-guard-v*`) and `testpypi`. No token is created anywhere.
- [ ] Preconditions: leeway-mcp 1.1.0 is on npm (step 1; the package's pin), and `feat/py-adapters2` is merged into `main` with CI green.
- [ ] Optional dry run: Actions → "Publish leeway-guard to PyPI" → Run workflow on `main` with `dev` = `1`, then `pip install -i https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ "leeway-guard==0.2.0.dev1"` in a fresh venv.
- [ ] `git tag -a leeway-guard-v0.2.0 -m "leeway-guard 0.2.0" origin/main` and `git push origin leeway-guard-v0.2.0`. The run tests, builds and waits: Review deployments → `pypi` → Approve and deploy.
- [ ] Check from a fresh virtual environment: `pip install leeway-guard==0.2.0` and `python -c "import leeway_guard as g; print(g.__version__, g.LEEWAY_MCP_VERSION)"` prints `0.2.0 1.1.0`.
- [ ] Then, in a follow-up commit: the examples' `requirements.txt` from the local path to `leeway-guard==0.2.0`, the "Until it is there" sentence in the package README, "not on PyPI yet" in docs/ADAPTERS.md, the tutorials and the CHANGELOG, and the roadmap row "PyPI publish pending" to the published state. The package stays a preview.

## 8. Announce

- [ ] Post 1.0.3's copy first if it has not gone out. Then X long post and X short post (256/280): docs/twitter/copy/37-release-110.md. Post only after `npm view leeway-mcp version` says `1.1.0`. The posts call Guard 0.4.2 built, not in the stores, and claim neither PyPI nor the plugin marketplace before steps 5 to 7.
- [ ] Telegram: the announcer's post from step 3, or the caption from the copy file (1,022/1,024 characters). Pin it in t.me/leewaymcp and share it in the community chat.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 9. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] Distributed-team grants (notices and receipts included): run them with a real team (three approvers on separate machines, a reverse proxy in front of the team server) before the preview label can go.
- [ ] The signers' live run (docs/E2E-SIGNERS.md, Zodiac Roles and the `cdp` signer included), the MPP live run (docs/E2E-MPP.md), the 0.8 end-to-end run (docs/E2E-0.8.md) and Crew Pass (`release/crew`) each ship on their own call.
- [ ] Robinhood stock tokens: the 25 proposed registry entries (`feat/rh-tokens-review`) ship on the owner's yes, in a later release.
- [ ] Mastra and ADK adapters: a run with a real model (the tests use scripted models inside the real libraries).
