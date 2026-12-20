# Pack-first release: pin the tarball before it is published

**Status:** optional. The classic flow in `RELEASE-CHECKLIST.md` (npm publish from `server/`, then the `INTEGRITY` pin,
then the tag) keeps working unchanged. Pack-first is switched on per repository by the owner (section 3).

## 1. Why

Today the `actions/leeway-scan` `INTEGRITY` entry for a version is copied from npm **after** the publish
(`npm view leeway-mcp@X.Y.Z dist.integrity`) and committed before the tag. The pin then says "whatever npm served on
that day", and the commit that was packed is not the commit that is tagged.

Pack-first turns it around:

1. `npm pack` once, from a clean clone of the release commit;
2. pin **that file's** sha512 in `actions/leeway-scan/src/main.mjs`, commit, tag;
3. `npm publish <that file>`: npm uploads exactly those bytes, so `dist.integrity` equals the pin;
4. check that npm serves the pinned bytes.

The tagged commit then names the exact bytes on npm, the pin comes from a file the owner packed and could inspect, and a
different upload (a mistake, or a publish from another machine) fails the check instead of being pinned.

## 2. The steps (owner's machine, the owner's npm login and 2FA)

The `actions/` change does not touch `server/`, so the release commit's `server/` is what gets tagged.

```bash
git clone --branch release/X.Y.Z <your checkout> leeway-release      # a regular clone, not a worktree
cd leeway-release
git status --short                                                    # prints nothing
(cd server && npm ci)

# 1. pack (prepack runs: CHANGELOG, LICENSE, example policies, the template check)
node scripts/release-pack.mjs pack                                    # -> ../leeway-release-pack/leeway-mcp-X.Y.Z.tgz (+ .release.json)
tar tzf ../leeway-release-pack/leeway-mcp-X.Y.Z.tgz | less            # optional: look at what will ship

# 2. pin, test, commit, tag (locally: nothing is pushed yet)
node scripts/release-pack.mjs pin ../leeway-release-pack/leeway-mcp-X.Y.Z.tgz.release.json
node --test actions/leeway-scan/test/action.test.mjs                  # the "default version has a pin" test is no longer a todo
git commit -m "Leeway scan action: pin the leeway-mcp X.Y.Z tarball integrity" -- actions/leeway-scan/src/main.mjs
git tag -a vX.Y.Z -m "Leeway MCP X.Y.Z"

# 3. the gate before the upload: tarball, pin in HEAD, HEAD's server/ and the tag agree
node scripts/release-pack.mjs check ../leeway-release-pack/leeway-mcp-X.Y.Z.tgz.release.json

# 4. publish exactly that file
npm whoami || npm login --auth-type=web
npm publish ../leeway-release-pack/leeway-mcp-X.Y.Z.tgz --access public

# 5. npm serves the pinned bytes, and they are this commit's server/
node scripts/release-pack.mjs verify-published X.Y.Z

# 6. push main (fast-forward) and the tag, as in the checklist
```

Push the tag **after** the publish: `release.yml` waits at most 110 minutes for npm and `announce.yml` 30 minutes.

`check` refuses when the tree is dirty, the tarball no longer hashes to its record, `server/` changed since the pack,
HEAD's pin differs, or HEAD does not carry `vX.Y.Z`. Nothing in the script publishes or pushes.

## 3. The switch: repository variable `LEEWAY_PACK_FIRST`

`npm publish <tarball>` sends the `package.json` inside the tarball, which has no `gitHead` (npm adds it only when it
packs a git checkout during `npm publish`). The `registry-checks` job of `release.yml` requires a `gitHead` today, so:

- **Off** (the variable missing or anything but `true`, the default): unchanged. A version without `gitHead` fails
  `registry-checks` and nothing goes to the MCP Registry. Use the classic flow.
- **On** (Settings > Secrets and variables > Actions > Variables > `LEEWAY_PACK_FIRST` = `true`): a version without
  `gitHead` passes only through `node scripts/release-pack.mjs verify-published X.Y.Z` on the tag's checkout: npm's
  tarball must hash to the tag's `INTEGRITY['X.Y.Z']`, and its files must be the tag's packed `server/` file for file.
  A version **with** a `gitHead` is checked as before, so a classic publish still works with the switch on.

Turn it on before the first pack-first tag; it is a variable, not a secret.

## 4. Details

- **Line endings.** `.gitattributes` fixes LF only for `*.js`, `*.mjs`, `*.sh`, `*.yml` and a few others. On a Windows
  clone with `core.autocrlf=true`, `README.md`, `CHANGELOG.md`, `package.json`, `server.json` and the template `.json`
  and `.md` files are packed with CRLF; the Linux job packs them with LF. `verify-published` compares text files with
  CRLF read as LF (binary files byte for byte). A `*.md text eol=lf` and `*.json text eol=lf` rule would make the
  package the same from every OS; that is an owner call (it rewrites those files in Windows working trees).
- **What still runs at pack time:** `prepack` (`copy-changelog.mjs`, `check-templates.mjs`). `npm publish <tarball>`
  runs no lifecycle script of the package.
- **`gitHead` on npm:** a pack-first version shows no `gitHead` in `npm view`. The tag and the pinned integrity are the
  link to the source instead.
- **Policy check action.** Its engine lock needs leeway-mcp's integrity (`scripts/action-engine-lock.mjs --integrity`).
  With pack-first it is known before the publish, so that pin could move into the tagged commit too; the checklist still
  does it after the publish, because the `policy-check-pinned-engine` job and the marketplace read `main`.

## 5. npm trusted publishing (OIDC) with provenance

**Built** (`.github/workflows/npm-publish.yml`, off until the owner switches it on): see
[docs/ops/TRUSTED-PUBLISHING.md](../ops/TRUSTED-PUBLISHING.md). It follows the plan below: a pack job without
`id-token`, a bare publish job with `id-token` in the `npm` environment, and `registry-checks` accepting the version by
its npm provenance (no `gitHead`). The CI pack is pinned before the tag from a manual run of that workflow. The
analysis below is kept as the record of the decision.

**What it is.** npm trusted publishers: the package is linked on npmjs.com to one GitHub workflow file (and optionally
an environment); that workflow publishes with a short-lived OIDC token instead of an `NPM_TOKEN`, and npm attaches a
provenance statement (which repository, workflow, commit built it). Requires a recent npm CLI and `id-token: write` on
the publishing job.

**For:** no long-lived npm token anywhere; provenance on npmjs.com ("Built and signed on GitHub Actions"); the tarball is
built by CI from the tag, so `gitHead`/commit questions disappear; it composes with pack-first (a pack job uploads the
tarball as an artifact, a separate publish job with `id-token` publishes that artifact and nothing else, like
`publish-mcp-registry` today).

**Against / to weigh:**

- The owner's 2FA in their own terminal is no longer the last step; the protection moves to GitHub: who can push tags,
  the `npm` environment's required reviewer, branch and tag protection rules.
- `id-token: write` in this repository is already sensitive: the MCP Registry accepts **any** OIDC token of this account
  for `io.github.Leeway-mcp/*` (`docs/REGISTRY.md`, `server/test/workflow-id-token.js`). A publish job with `id-token`
  must be as bare as `publish-mcp-registry` (no checkout, no `npm ci`, no third-party action) and be added to that
  test's allowlist with its exact step list.
- `npm-publish.yml` runs the full live suite and `npm ci`; those must move to a job without `id-token`.
- Rollback: unlinking the trusted publisher on npmjs.com returns to manual publishing.

**If chosen:** pack job (no id-token) -> artifact `leeway-mcp-X.Y.Z.tgz` + its sha512 as a job output -> publish job
(`id-token: write`, environment `npm` with a required reviewer, downloads the artifact, checks the sha512, `npm publish
<tgz> --provenance --access public`) -> the existing `registry-checks`.
