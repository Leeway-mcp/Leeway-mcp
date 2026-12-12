# Release checklist: Leeway MCP 1.3.0 (owner steps, in order)

Prepared on branch `next/1.3.0`, based on `next/1.2.0` (merged last at `82dcf8a`; the two rounding commits that came after it, `414842e` and `a60026f`, are cherry-picked, see below). **1.3.0 assumes 1.2.0 is published first**, and 1.2.0 assumes 1.1.0 (and 1.0.4, the fixes-only release on `fix/1.0.4`). `next/1.2.0` is merged into this branch, with `next/1.1.0`, `fix/1.0.4` and `main` in it, so their CHANGELOG sections, posts and fixes are here. Run those checklists to the end of their step 4 first (`docs/releases/RELEASE-CHECKLIST.md` on `next/1.2.0`, `next/1.1.0` and `fix/1.0.4`), then this one. A minor release with new features. The branch adds, merged one at a time:

1. `feat/passkey-approvals`: passkey (WebAuthn) approvals on decision links, preview (`LEEWAY_PASSKEY=preview`; red team AH fixed).
2. `feat/elicitation-approvals`: approvals opened from the chat client (MCP URL elicitation), preview (`LEEWAY_ELICIT=preview`; red team AI fixed).
3. `feat/paid-mcp`: paid MCP tools, `x402_mcp_pay`, preview (`LEEWAY_PAID_MCP=preview`; red team AJ fixed).
4. `feat/scan`: `leeway-mcp scan`.
5. `feat/incident-replay`: `leeway-mcp replay`, and the early commands in a fixed order.
6. `feat/adapter-eliza`: the ElizaOS adapter, preview.
7. `feat/policy-action`: the GitHub Action "Leeway policy check" (`actions/policy-check/`).
8. `feat/sign-or-dont`: the "Sign or Don't?" quiz on the site.
9. `feat/recipient-guards` (with `feat/onchainbench`): `LEEWAY_NEW_RECIPIENT` (preview), `LEEWAY_APPROVE_ALLOW`, `LEEWAY_UNATTENDED`, `LEEWAY_RPC_<CHAIN>`, policy file `recipient` condition, Gnosis, Celo and Mode, the OnchainBench adapter (red team AL fixed; merged again at `63d17a2`).
10. The internal red team AM fixes on the combined candidate (`fix/am-130` at `08b93d7`, fast-forwarded): intent mandates never cover a simulation hold (AM-1), unattended paid MCP pin holds are capped refusals (AM-2), OTel `x402_mcp_pay` outcome (AM-4), and the information items (Guard hold reasons, policy check action `recipient` text and soundness test, idempotency scrubbing, key-like host labels, paid MCP pins file, Eliza routing hints).
11. The rounding fix from `next/1.2.0`, cherry-picked: `414842e` (the allowlist applies to every amount when the micro-allowance is 0; decisions and limits use unrounded values) and `a60026f` (a call off the allowlist that moves no value is parked, not refused), resolved against the 1.3.0 new-recipient code.
12. AM-3: the new-recipient rule and the untrusted-ledger stop apply to sub-cent spends (unrounded value, and `movesValue` from the simulation), in `approve` and `deny` mode, through `send_transaction` and the Firewall.
13. `fix/agent-as-owner` (fast-forwarded at `63bf21e`): without an owner key, owner actions are refused and unsigned approvals, grants, sessions and mandates count for nothing (threat model S47, after a public field test of 1.2.x); the opt-out `LEEWAY_UNKEYED_OWNER=agent-can-approve`, environment only. Then: the test suites that build a child environment from scratch keep the `npm test` opt-out, and S47 states what it does not cover.

Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed.

**Before step 1, decide and apply:**
- [ ] 1.2.0 is on npm (`npm view leeway-mcp version` prints `1.2.0`), its `main` push, tag and site deploy are done, its plugin and `leeway-guard` pin moves are on `main`, and its release date is set. Then merge `origin/main` into `next/1.3.0` (it brings the 1.0.4, 1.1.0 and 1.2.0 dates, pins, CHANGELOG sections and follow-up commits, and any bot commits), resolve, and rerun `npm test` there.
  - The two rounding commits reach `main` with 1.2.0 as `414842e` and `a60026f`; on `next/1.3.0` they are the cherry-picks `a12180d` and `fe73db0`. Git may report conflicts in `server/src/policy.js`, `server/src/onchain.js`, `server/src/execute.js` and `server/src/firewall.js` on that merge. Keep the `next/1.3.0` side of those hunks (it already has both commits plus the 1.3.0 parameters and AM-3), then run `npm run sync-site` and `node ../extension/scripts/sync-core.mjs` and check both with `--check`.
  - The 1.0.4 CHANGELOG section (the rounding fix described for users) exists only on `fix/1.0.4` today; it reaches this branch with that merge. The 1.3.0 Security entry for AM-3 refers to it.
- [ ] The version stays **1.3.0**. If not: run `cd server && npm version <v> --no-git-tag-version`, apply every row of the flips table below, and rename `docs/releases/v1.3.0.md` and `docs/twitter/copy/48-release-130.md`.
- [ ] Set the release date. Replace `2026-12-XX` in `CHANGELOG.md` (the 1.3.0 heading) and in `site/index.html` (the 1.3.0 shipping-log post: `datetime="2026-12-XX"` and `[December XX, 2026]`), and set `Last updated` in `docs/ROADMAP.md`. Afterwards, `git grep -n -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` must print nothing. Set the date before the tag: the Telegram announcer takes its title from the CHANGELOG heading.
- [ ] **Owner decision, Leeway Guard version.** The extension's shared core changed on this branch (`extension/lib/onchain.js` synced from the server: unrounded values, `movesValue`, the dirty address argument hold, AM-3) and `extension/background.js` shows the reason of a simulation hold (AM Info 1). The manifest still says **0.4.2**, the version built for 1.1.0 and not uploaded. Decide: ship these changes as Guard 0.4.3 (bump the manifest, popup footer, "What's new", `window.__leewayGuard`, a CHANGELOG Guard section, rebuild the zips), fold them into 0.4.2 if it was never uploaded, or hold them for a later Guard release. Not bumped on this branch.
- [ ] **Owner decision, Claude Code plugin.** `claude-plugin/.claude-plugin/plugin.json` is at **1.1.0** and `claude-plugin/.mcp.json` pins `leeway-mcp@1.0.2` on this branch (the 1.1.0 and 1.2.0 pin moves arrive with the `origin/main` merge above). Move the pin to `leeway-mcp@1.3.0` and bump the plugin by a patch only after the npm publish (step 1), or keep the previous pin. Not bumped on this branch.
- [ ] **Owner decision, `leeway-guard` (Python) pin.** `LEEWAY_MCP_VERSION` is `1.1.0` on this branch. Move it to `1.3.0` after the npm publish (step 1), with the next `leeway-guard` release, or keep it.
- [ ] **Owner key (S47, a behaviour change for installs without one).** The default stays "refuse without an owner key": nothing that ships sets the opt-out. `git grep -n LEEWAY_UNKEYED_OWNER -- . ':!*.md'` lists only `server/src/owner.js` and the modules that read it, `server/src/configfile.js` (environment only), `server/src/try.js` and the bundled demos under `examples/` (their own throwaway state), `server/scripts/run-tests.mjs`, the tests, and the commented-out line in `deploy/docker/leeway.env.example`; the Dockerfile, the compose file, `server/mcpb/manifest.json`, `claude-plugin/.mcp.json` and the install snippets do not set it. On the `npm pack` tarball, from a scratch `HOME` with no owner key and no opt-out: `leeway-mcp grant uniswap 50 2` and `leeway-mcp approve <id>` refuse with the one line naming `owner-key init` and write nothing, `doctor` shows the `!` owner key row, and the startup log lists no `cli` approval channel; after `leeway-mcp owner-key init` in your own terminal, `grant` asks for the passphrase and fails with a wrong one. If you run Leeway yourself without an owner key (demos, a bot), create one before you upgrade, or approve in Telegram: grants, sessions and approvals made unsigned by an earlier version stop counting. Multi-agent and team mode follow the same rule (red team AQ-1, AQ-2): on the tarball without an owner key, `agents add` and `approvers add` refuse with the one line, and a server started with `LEEWAY_AGENTS_FILE` and `LEEWAY_AGENT_ID` refuses to start, naming `owner-key init` and the opt-out. The ledger head marker stays outside this change (S47, L3).
- [ ] Previews stay previews, off by default: `LEEWAY_NEW_RECIPIENT` (preview), passkey approvals (`LEEWAY_PASSKEY`), chat-client approvals (`LEEWAY_ELICIT`), paid MCP tools (`LEEWAY_PAID_MCP`), the ElizaOS adapter, `leeway-guard` (Python), distributed-team grants, the pluggable signers, MPP and approval cards. The OpenTelemetry export stays off unless `LEEWAY_OTEL_ENDPOINT` is set. Screening stays on by default. One behaviour change for everyone stays as documented: a contract call whose typed address argument has non-zero upper bytes waits for a human.
- [ ] `CHANGELOG.md` and `docs/releases/v1.3.0.md` read correctly. `npm test`, `npm run test:boot`, the extension, community, action and Python tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke pass on the prep commit. `extension/test/guard.test.mjs` (Playwright, not in `npm test`) passes if Guard ships.

## Release-day flips (applied on `next/1.3.0`; re-check with `git grep` before publishing)

These are all the places that change between "next release" and "released":

| Where | What flips |
|---|---|
| `server/package.json`, `server/package-lock.json` | `version` (`npm version X --no-git-tag-version`): 1.3.0 on the branch |
| `server/server.json` | `version` and `packages[0].version` (the MCP Registry; `test/claude-plugin.js` checks them): 1.3.0 |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | the version the CLI and `serverInfo` report: 1.3.0 |
| `server/mcpb/manifest.json` | `version` (checked by the `mcpb` job of `release.yml` and `test/install-links.js`): 1.3.0 |
| `claude-plugin/.claude-plugin/plugin.json`, `claude-plugin/.mcp.json` | **not** the server version: the plugin has its own version and pins an exact published server. Owner decision above; move the pin only after the npm publish (step 1; docs/MAINTAINERS.md) |
| `python/leeway-guard/src/leeway_guard/client.py` `LEEWAY_MCP_VERSION` | **not** the server version either. Owner decision above; only after the npm publish (docs/PYPI.md, "The leeway-mcp pin") |
| `extension/manifest.json` and the Guard version strings | **not** the server version: owner decision above (0.4.2 on the branch) |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | the image tag (the image workflow refuses a tag whose version differs from `ARG VERSION`): 1.3.0 |
| `examples/adapters/*/package-lock.json` | the `../../../server` entry's `version` |
| `actions/policy-check/README.md`, `docs/POLICY.md` | `uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0`: works once the `v1.3.0` tag exists (step 3) |
| `CHANGELOG.md` | the 1.3.0 heading's date; a fresh `### Unreleased` after the release |
| `README.md`, `docs/*.md` | "new in 1.3.0, npm publish pending" labels (scan, replay, the recipient guards, the previews), if any |
| `docs/ROADMAP.md` | the 1.3.0 section ("prepared · npm publish pending" → ✅ "(on npm)" after step 1), "Where we are", "Only what is on npm is called shipped: today that is …", "Last updated" |
| `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md` | they name the npm `latest`: switch them to 1.3.0 after step 1 |
| `site/index.html` | badge (`<b>vX</b> … latest release`), JSON-LD `softwareVersion`, "MCP tools in vX", "What's new · vX" (preview chips only for what the code calls a preview), the shipping-log post (date), roadmap stage cards |
| `site/developers.html`, `site/compare.html` | `[ Developers · vX ]`, "repository at vX", `repo vX` in the source cells (`check-site-claims` asserts every version they name is on npm) |
| `site/docs.html` | the 1.3.0 sections and their labels, tool counts (unchanged in 1.3.0: 36; 37 with `LEEWAY_PAID_MCP=preview`) |
| `site/js/main.js` | the `TOOLS` catalog, only when the tool list changes (unchanged in 1.3.0; `x402_mcp_pay` is preview-only) |
| `docs/releases/v1.3.0.md`, `docs/twitter/copy/48-release-130.md` | the notes and the posts; drop the "Post only after 1.3.0 is on npm" comment in the notes after step 1 |
| `docs/releases/vX.png` (optional) | the picture `.github/workflows/announce.yml` attaches to the Telegram post; none is made for 1.3.0 unless the owner asks |

`node server/scripts/check-site-claims.mjs` checks the tool counts stated in `site/index.html`, `site/docs.html`, `site/developers.html` and `site/js/main.js` against `server/src/profiles.js`, the badge and developer-page versions against npm, the Claude Desktop button, and the Docker image wording. Before the publish it is expected to fail only the "v1.3.0 is published on npm" checks (homepage, `developers.html`, `compare.html`); re-run it on the prep commit to confirm.

## 1. Publish to npm (owner's terminal, 2FA)

```bash
cd <your leeway-mcp checkout>\server     # on next/1.3.0, or main after step 2
npm whoami || npm login           # an expired login gives E404 on publish
npm pack --dry-run                # README, CHANGELOG, server.json, examples/policies, src/scan*.js, src/replay/ (incidents included), src/webauthn.js, src/paidmcp.js, src/adapters/; no bench/, no site/, no integrations/, no actions/
npm publish --access public       # prepack copies the CHANGELOG
```

- [ ] Wait for the registry. `npm view leeway-mcp version` prints `1.3.0`, `npm view leeway-mcp@1.3.0 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`, `npx -y leeway-mcp@latest --version` prints `1.3.0`, `npx -y leeway-mcp@latest scan --json` runs offline and writes nothing, and `npx -y leeway-mcp@latest replay --list` lists the three incidents, and, from a scratch `HOME` with no owner key, `npx -y leeway-mcp@latest grant uniswap 50 2` refuses with the owner-key line.
- [ ] `node server/scripts/check-site-claims.mjs` now passes.
- [ ] **From 1.4.0 on (the Leeway scan action), before tagging:** commit the published tarball's sha512 into `INTEGRITY` in `actions/leeway-scan/src/main.mjs` (`'1.4.0': '<npm view leeway-mcp@1.4.0 dist.integrity>'`, the value npm prints, `sha512-` and 88 base64 characters), then run `node --test actions/leeway-scan/test/action.test.mjs` (the default-version test is no longer a todo). Until that commit is in the tagged release, the action refuses to run its default version (it fails closed).
- [ ] In one follow-up commit, apply the "npm publish pending" flips above and set the distribution kit's version fields to 1.3.0.
- [ ] Then the pin moves the owner decided on (plugin, `leeway-guard`), as in the 1.2.0 checklist's step 1: `node server/test/claude-plugin.js` and `node server/test/python-guard.js` pass.

## 2. Push the code to `main` (fast-forward)

```bash
git fetch origin
git checkout main && git pull --ff-only
git merge --ff-only next/1.3.0
git push origin main
```

If `--ff-only` refuses because `main` moved, merge `origin/main` into `next/1.3.0` first (see the rounding note above), rerun `npm test` there, then fast-forward.

- [ ] CI passes on `main`: `check-site-claims`, the boot test (36 tools), the extension, community and action tests, the `python-guard` job, and `docker.yml` builds and smoke-tests the image.

## 3. Tag `v1.3.0` (this also builds the Docker image, attaches the Claude Desktop bundle, posts the Telegram announcement and makes the action reference resolve)

```bash
git tag -a v1.3.0 -m "Leeway MCP 1.3.0" <release commit on main>
git push origin v1.3.0
```

- [ ] Actions → "Publish Docker image" passes on the tag (hadolint, build, smoke test, amd64 + arm64 push to `ghcr.io/leeway-mcp/leeway-mcp:1.3.0` and `:latest` with provenance, SBOM and attestation). If GHCR serves the image publicly, `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.3.0` works anonymously and `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.3.0 --owner Leeway-mcp` passes; only then set `LEEWAY_IMAGE_PUBLISHED=1.3.0` for the claims check.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` waits for npm `latest` to be `1.3.0` and posts from the CHANGELOG. Dry run first: `node community/announce/announce.mjs 1.3.0`. Without the `TELEGRAM_BOT_TOKEN` secret, post the caption from `docs/twitter/copy/48-release-130.md` by hand.
- [ ] **Claude Desktop bundle:** Actions → "Release" → **Claude Desktop bundle (.mcpb)** passes (tag = `server/package.json` = `server/mcpb/manifest.json` = 1.3.0, `mcpb validate` / `pack`, the install test: defaults list the 26 `readonly` tools, `full` lists 36 with signing off), and the GitHub Release `v1.3.0` carries `leeway-mcp-1.3.0.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, marked **Latest**. Check that the stable download installs as **Leeway 1.3.0**.
- [ ] **Policy check action:** in a scratch repository, a workflow with `uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.3.0` runs on a pull request that loosens a policy file and posts its comment (`leeway-version` defaults to `latest`, now 1.3.0).

## 4. Deploy the site

The VPS pulls `main` on a schedule; to deploy at once:

```bash
ssh -i ~/.ssh/id_ed25519_hop -o IdentitiesOnly=yes hopdeploy@179.67.198.12 "cd /opt/leeway/repo && sudo git pull --ff-only"
```

- [ ] Verify https://leeway.icu/: the badge says **v1.3.0** and the hero counter says **36** tools; "What's new · v1.3.0" and the shipping log's first entry (1.3.0, linking `docs/releases/v1.3.0.md`) are there, with the 1.2.0 entry below it.
- [ ] https://leeway.icu/sign-or-dont.html loads the day's puzzle and explains it with Guard's decoder; it makes no request to another origin.
- [ ] https://leeway.icu/docs.html shows the 1.3.0 sections; https://leeway.icu/developers.html says `[ DEVELOPERS · V1.3.0 ]`, and https://leeway.icu/compare.html says "repository at v1.3.0".
- [ ] `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.3.0` first.

## 5. Registry, plugin and directories (after npm shows 1.3.0)

- [ ] Official MCP Registry: `cd server && mcp-publisher validate && mcp-publisher login github --token <PAT with read:org> && mcp-publisher publish`; the registry search lists version `1.3.0` (docs/REGISTRY.md section 1).
- [ ] **Claude Code plugin (owner decision above):** if the pin moved, check it from a clean Claude Code profile: `/plugin` lists the new plugin version, and the server starts `leeway-mcp@1.3.0` read-only.

## 6. Leeway Guard

- [ ] Owner decision above. If Guard ships with these core changes: build the zips, run `extension/test/guard.test.mjs`, and upload to the stores; otherwise nothing changes in the stores for 1.3.0 (finish any open 0.4.2 upload from the 1.1.0 checklist there).

## 7. Outside the npm package

- [ ] `integrations/onchainbench/` (`onchainbench-leeway` 0.1.0) is not published anywhere; publishing it is a separate owner call. docs/ONCHAINBENCH.md says the scripted run was not re-run after the last new-recipient change (and AM-3); re-run it before quoting numbers.
- [ ] `leeway-guard` (Python): no change in 1.3.0 beyond the optional pin move.

## 8. Announce

- [ ] X long post and X short post: docs/twitter/copy/48-release-130.md. Post only after `npm view leeway-mcp version` says `1.3.0` and the site deploy (step 4) is live. Previews are called previews; nothing claims a Guard store release, PyPI or an OnchainBench result.
- [ ] Telegram: the announcer's post from step 3, or the caption from the copy file. Pin it in t.me/leewaymcp and share it in the community chat.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 9. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md` for the next changes.
- [ ] Passkey approvals need a re-check and a real-device test before they leave preview; chat-client approvals, paid MCP tools, the ElizaOS adapter and `LEEWAY_NEW_RECIPIENT` stay previews until their own call.
- [ ] Distributed-team grants, the signers' live run (docs/E2E-SIGNERS.md), the MPP live run (docs/E2E-MPP.md) and Crew Pass (`release/crew`) each ship on their own call.
