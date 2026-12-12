# Release checklist: Leeway MCP 1.4.0 (owner steps, in order)

Prepared on branch `next/1.4.0`. `origin/main` (`087afa4`, the 1.0.4 release day) is already merged into it, so 1.0.4 and everything prepared for 1.1.0, 1.2.0 and 1.3.0 is on this branch. npm `latest` is **1.0.4**: 1.1.0, 1.2.0 and 1.3.0 were prepared but never published. The version fields say **1.4.0**; the CHANGELOG heading stays `### 1.4.0 (unreleased)` until release day.

Everything below runs on the owner's machine with the owner's accounts. Nothing here has been pushed, tagged, published or deployed.

## 0. Decide the release train (before anything else)

- [ ] **Recommended (hands-on review of 1.4.0): publish 1.4.0 only**, as the first npm release after 1.0.4. The notes are written for that: `docs/releases/v1.4.0.md` has an "If you're coming from 1.0.4" section (the 1.3.0 owner-key rule first). Then, on release day:
  - Change the 1.1.0, 1.2.0 and 1.3.0 CHANGELOG headings from `(2026-12-XX)` to `(not published on npm separately; in 1.4.0)`, and say the same at the top of `docs/releases/v1.1.0.md`, `v1.2.0.md` and `v1.3.0.md`.
  - In `site/index.html`, the shipping log: drop the three `2026-12-XX` posts for 1.1.0, 1.2.0 and 1.3.0, or keep them with "in 1.4.0" instead of a date (see the 1.4.0 post in step 2). `docs/twitter/copy/48-release-130.md` is not posted.
  - If any of 1.1.0, 1.2.0 or 1.3.0 gets published anyway: `npm deprecate leeway-mcp@<v> "use 1.4.0 or later"` once 1.4.0 is `latest`.
- [ ] **Alternative:** publish 1.1.0, 1.2.0 and 1.3.0 first, each from its own branch and checklist (`next/1.1.0`, `next/1.2.0`, `next/1.3.0`), then this one. Then drop the "If you're coming from 1.0.4" section from `docs/releases/v1.4.0.md` and keep the old headings with their real dates.

## 1. Before release day

- [ ] `git fetch origin` and check that `origin/main` is still an ancestor: `git merge-base --is-ancestor origin/main next/1.4.0 && echo ok`. If `main` moved, merge `origin/main` into `next/1.4.0`, resolve, and rerun the tests.
- [ ] `npm test` (in `server/`), `npm run test:boot`, the extension, community, action and Python tests, `node scripts/container-smoke.mjs` and the `npm pack` smoke pass on the prep commit. `node server/scripts/check-site-claims.mjs` fails only the "is published on npm" checks: `homepage v1.4.0`, `developers.html: v1.3.0`, `compare.html: v1.3.0`.
- [ ] Previews stay previews, off by default (`LEEWAY_NEW_RECIPIENT`, `LEEWAY_PASSKEY`, `LEEWAY_ELICIT`, `LEEWAY_PAID_MCP` and the `cloudflare-agent` template, the ElizaOS adapter, distributed-team grants, the pluggable signers, MPP, approval cards, `leeway-guard`). Nothing that ships sets `LEEWAY_UNKEYED_OWNER` except the testnet templates and demos with their own throwaway state: `git grep -n LEEWAY_UNKEYED_OWNER -- . ':!*.md'`.
- [ ] **Owner decision, Leeway Guard:** unchanged by 1.4.0 (see the 1.3.0 decision on the extension core); nothing to upload unless you decided otherwise.
- [ ] **Owner decision, Claude Code plugin:** on this branch the plugin is **1.1.0** (`claude-plugin/.claude-plugin/plugin.json`, never released) and `claude-plugin/.mcp.json` already pins **`leeway-mcp@1.4.0`**; its payment-tool hook now matches trade tools too. The marketplace reads `main`, so the pin must not reach `main` before 1.4.0 is on npm: keep the order below (publish, then push `main`).

### Version fields (all at 1.4.0 on the branch)

| Where | Value on the branch |
|---|---|
| `server/package.json`, `server/package-lock.json` | `1.4.0` (`npm version 1.4.0 --no-git-tag-version`) |
| `server/server.json` | `version` and `packages[0].version`: `1.4.0` |
| `server/src/index.js` `VERSION`, `server/src/tools.js` `McpServer({ version })` | `1.4.0` |
| `server/mcpb/manifest.json` | `1.4.0` |
| `server/Dockerfile` `ARG VERSION`, `deploy/docker/docker-compose.yml` (three `LEEWAY_VERSION:-` defaults) | `1.4.0` |
| `examples/adapters/*/package-lock.json`, `examples/paid-mcp/package-lock.json` | the linked `server` entry: `1.4.0` |
| `claude-plugin/.mcp.json`, `claude-plugin/README.md`, `README.md` (plugin section) | `leeway-mcp@1.4.0` |
| `site/index.html` | badge `v1.4.0`, JSON-LD `softwareVersion` `1.4.0`, "MCP tools in v1.4.0" (36), "What's new · v1.4.0" |
| **After the publish** (step 6) | the policy check action pin, `docs/POLICY.md`, `leeway-guard`'s `LEEWAY_MCP_VERSION`, `site/developers.html` and `site/compare.html` |

## 2. Release day: the date (before the publish, so the package's CHANGELOG has it)

- [ ] `CHANGELOG.md`: replace `### 1.4.0 (unreleased)` with `### 1.4.0 · Starter projects, approve once with budget sessions, scan for repositories and CI (YYYY-MM-DD)`, and delete the line "Not on npm yet: everything below is on the `next/1.4.0` branch. What is in:" (keep the list under it). Apply the release-train headings from step 0.
- [ ] `docs/ROADMAP.md`: the 1.4.0 section says "on npm", "Where we are", "Only what is on npm is called shipped: today that is …", and `Last updated`.
- [ ] `site/index.html`, shipping log: add the 1.4.0 post above the others (this HTML is ready; set the date):

```html
          <a class="post post--big" href="https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/releases/v1.4.0.md" target="_blank" rel="noopener">
            <span class="chip">Release</span>
            <div class="post__img" aria-hidden="true"><canvas class="post-art" data-art="net"></canvas></div>
            <h3>Leeway 1.4.0: starter projects, approve once with budget sessions, scan for repositories and CI</h3>
            <p class="post__text"><code>leeway-mcp new</code> writes a testnet agent with Leeway in front of its wallet: TypeScript on the Vercel AI SDK, Python on Pydantic AI, Cloudflare Agents (preview) or configs for Claude Code, Cursor and VS Code. <code>init</code> offers a budget session and <code>session suggest</code> proposes one from the payments you approved, so one decision covers many small x402 payments. <code>scan --repo</code> checks repositories in pull requests with SARIF and a GitHub Action, and <code>scan --suggest</code> prints the config change that puts Leeway in front. The first release on npm after 1.0.4: without an owner key, owner actions are refused. Still 36 tools.</p>
            <div class="post__foot"><div class="author"><i class="av">LW</i><div><b>Leeway team</b><small>Release notes ↗</small></div></div><time datetime="YYYY-MM-DD">[Month D, YYYY]</time></div>
          </a>
```

  and change the old first post from `post post--big` to `post` (drop its `post__img` line). If 1.1.0 to 1.3.0 were published separately, drop "The first release on npm after 1.0.4: … refused." from the text.
- [ ] `git grep -n -e "1.4.0 (unreleased)" -e 2026-12-XX -e "December XX" -- . ':!docs/releases/RELEASE-CHECKLIST.md'` prints nothing you did not mean to keep. Commit on `next/1.4.0`.

## 3. Publish to npm from a regular clone (not a worktree)

npm records the commit it packs from as `gitHead`, and only from a regular clone: a publish from a git worktree records none (1.0.1 to 1.0.4 have an empty `gitHead`). The registry job in `release.yml` refuses a version without one.

```bash
git clone <your checkout, or https://github.com/Leeway-mcp/Leeway-mcp> leeway-release
cd leeway-release
git checkout --detach <the release commit>      # next/1.4.0 after step 2
git status --short                              # must print nothing
git rev-parse HEAD                              # note it
cd server && npm ci
npm whoami || npm login                         # an expired login gives E404 on publish
npm pack --dry-run                              # README, CHANGELOG, server.json, templates/ (four templates and manifest.json), examples/policies, src/; no test/, bench/, site/, actions/
npm publish --access public                     # prepack copies the CHANGELOG and checks the templates
```

Never publish from `D:\leeway-wt-*` or any other git worktree.

- [ ] `npm view leeway-mcp@1.4.0 gitHead` prints the commit you noted (40 hex characters, not empty).
- [ ] `npm view leeway-mcp version` prints `1.4.0`; `npm view leeway-mcp@1.4.0 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`; `npx -y leeway-mcp@latest --version` prints `1.4.0`; `npx -y leeway-mcp@latest new` lists four templates; `npx -y leeway-mcp@latest try --yes` runs; from a scratch `HOME` with no owner key, `npx -y leeway-mcp@latest grant uniswap 50 2` refuses with the owner-key line.
- [ ] `node server/scripts/check-site-claims.mjs`: only `developers.html: v1.3.0` and `compare.html: v1.3.0` still fail (step 6 fixes them).

## 4. INTEGRITY, then push `main` right away

- [ ] Commit the tarball's integrity for the "Leeway scan" action: `'1.4.0': '<npm view leeway-mcp@1.4.0 dist.integrity>'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs` (`sha512-` and 88 base64 characters), then `node --test actions/leeway-scan/test/action.test.mjs`. Until this is in the tagged release, the action refuses its default version (it fails closed).
- [ ] **No `server/` change after the publish:** `git diff --stat <the noted commit> HEAD -- server/` prints nothing. The registry job accepts a tag commit whose `server/` folder is identical to the published `gitHead`; anything else in `server/` waits for the next version.
- [ ] Push `main` at once, so the README, the plugin pin, the tutorials' GitHub links and `python/leeway-guard` (which the `pydantic-ai` steps clone at the tag) are public:

```bash
git checkout main && git pull --ff-only
git merge --ff-only next/1.4.0     # with the INTEGRITY commit on top
git push origin main
```

  If `--ff-only` refuses because `main` moved, merge `origin/main` into `next/1.4.0` (no `server/` change), rerun the tests, then fast-forward.

## 5. Tag `v1.4.0`

```bash
git tag -a v1.4.0 -m "Leeway MCP 1.4.0" <main's commit>
git push origin v1.4.0
```

- [ ] **Official MCP Registry over GitHub OIDC.** This replaces the old step `mcp-publisher login github --token <PAT>`: no token is stored or typed. Actions → "Release": `registry-checks` (tag shape, version fields, the tag on `main`, `npm view leeway-mcp@1.4.0 gitHead` equal to the tag's commit or an ancestor with an identical `server/`), then `publish-mcp-registry` (the only job with `id-token: write`: `mcp-publisher login github-oidc`, `publish`, `logout`), then `verify-mcp-registry` (the registry lists `1.4.0`, as npm does). If `registry-checks` fails on `gitHead`, the package was published from a worktree: see docs/REGISTRY.md § 1a. Manual fallback only: docs/REGISTRY.md § 1 (browser login as Leeway-mcp; no PAT).
- [ ] **Claude Desktop bundle:** the `mcpb` job passes (tag = `server/package.json` = `server/mcpb/manifest.json` = 1.4.0), and the GitHub Release `v1.4.0` carries `leeway-mcp-1.4.0.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, marked **Latest**, with `docs/releases/v1.4.0.md` as its notes.
- [ ] **Docker image:** "Publish Docker image" passes on the tag (amd64 + arm64 to `ghcr.io/leeway-mcp/leeway-mcp:1.4.0` and `:latest`, with provenance, SBOM and attestation). The 1.4.0 review found 1.0.1, 1.0.4 and `latest` anonymously pullable (anonymous token and manifest `HEAD`, 2026-12-12), and the docs no longer say "no image is published yet". They do not claim a published image either: `server/scripts/image-claims.mjs` allows that only with `LEEWAY_IMAGE_PUBLISHED`. To flip it: run `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:1.4.0 --owner Leeway-mcp`; if it passes, set `LEEWAY_IMAGE_PUBLISHED=1.4.0` where `check-site-claims` runs, and change the "verify it yourself" sentences in README, docs/ISOLATION.md (two), docs/ROADMAP.md (four rows), docs/THREAT_MODEL.md, docs/security/OWASP-MCP.md, the compose comments and `site/developers.html` to say the image is on GHCR and its attestation verifies with that command.
- [ ] **Telegram announcement:** `.github/workflows/announce.yml` waits for npm `latest` to be `1.4.0` and posts from the CHANGELOG. Dry run: `node community/announce/announce.mjs 1.4.0`.
- [ ] `node server/scripts/check-listings.mjs` (read-only report): npm `latest` and `mcpName`, the registry version, the GitHub Release assets.

## 6. After the publish: pins and pages that need 1.4.0 on npm

Commits outside `server/`, on `main` (or on `next/1.4.0`, then fast-forwarded):

- [ ] **Policy check action:** `DEFAULT_LEEWAY_VERSION = '1.4.0'` in `actions/policy-check/src/leeway.mjs`; the locked engine: in `actions/policy-check/engine/`, set `leeway-mcp` to `1.4.0` in `package.json` and run `npm install --package-lock-only --ignore-scripts`; `default: "1.4.0"` in `actions/policy-check/action.yml`; in `actions/policy-check/README.md`, `uses: …/policy-check@v1.4.0`, `leeway-version: 1.4.0`, the inputs table and the dry-run comment; `docs/POLICY.md` (around line 485: `@v1.4.0` and `leeway-version: 1.4.0`). Then `node --test actions/policy-check/test/`. (Not moved before the publish: the engine lock is resolved from npm.)
- [ ] **`leeway-guard` (Python):** `LEEWAY_MCP_VERSION = "1.4.0"` in `python/leeway-guard/src/leeway_guard/client.py` (line 51; the publish workflow refuses a pin npm does not have), with the next `leeway-guard` release; `node server/test/python-guard.js` and the Python tests pass.
- [ ] **Developer pages:** re-check their facts against the 1.4.0 code, then `[ Developers · v1.4.0 ]` in `site/developers.html` and "repository at v1.4.0" / `repo v1.4.0` in `site/compare.html`. `node server/scripts/check-site-claims.mjs` then passes.
- [ ] `docs/distribution/LISTINGS.md`, `docs/distribution/README.md`, `docs/REGISTRY.md`: name `1.4.0` as npm `latest`.
- [ ] **Claude Code plugin:** from a clean Claude Code profile, `/plugin` installs the plugin from `main` and its server starts `leeway-mcp@1.4.0` read-only.

## 7. Deploy the site

The site runs on the VPS at `31.222.250.110` (user `leeway`); the old host `179.67.198.12` is gone. The VPS pulls `main` every 10 minutes and deploys a commit only when its CI passed, so the push of `main` in step 4 deploys the site: there is nothing to run by hand. Allow the CI run plus up to 10 minutes. If the site has not changed after that, check that CI passed on `main`.

- [ ] https://leeway.icu/: the badge says **v1.4.0**, the hero counter **36** tools, "What's new · v1.4.0" and the 1.4.0 shipping-log post are there; `curl -s https://leeway.icu/ | grep -o '"softwareVersion":"[^"]*"'` prints `1.4.0`.

## 8. Announce

- [ ] Write the X and Telegram copy for 1.4.0 (`docs/twitter/copy/`); post only after `npm view leeway-mcp version` says `1.4.0` and the site is live. Previews are called previews; nothing claims PyPI, a Guard store release or a verified Docker attestation unless step 5 confirmed it.
- [ ] Log the posts in docs/twitter/POST_LOG.md.

## 9. After the release

- [ ] Open `### Unreleased` at the top of `CHANGELOG.md`.
- [ ] Not in 1.4.0, each on its own call: the CDP live run (3.1) and what follows from it (3.2 to 3.4, 3.6); the rest of 4.4 (the owner's real-client run of chat-client approvals, an independent re-check); `leeway-guard` on PyPI (then flip with `LEEWAY_PYPI_PUBLISHED`).

## Carried to the 1.5.0 checklist (from the `next/1.5.0` integration)

Not 1.4.0 steps: they belong to the 1.5.0 release and are listed here so the 1.5.0 checklist starts with them.

- [ ] `site/docs.html`, section "Ledger export": add `ndjson` to `leeway-mcp ledger export --format csv|json|pdf` (and mention the signed manifest and `ledger verify-export`) only once 1.5.0 is on npm, or with an "available from 1.5.0" label. The site describes published versions only; `check-site-claims.mjs` has no rule yet for an unreleased ledger export format, so it is not added on `next/1.5.0`.
