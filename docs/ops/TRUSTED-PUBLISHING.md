# npm trusted publishing (OIDC) with provenance

**Status:** built, **off** until the owner switches it on (section 2, step 3). Until then nothing changes: the owner
publishes `leeway-mcp` by hand with 2FA (`docs/releases/RELEASE-CHECKLIST.md`, steps 3 to 5), and that remains the
fallback afterwards (section 5).

Sources, read 2026-12-19: npm, [Trusted publishing for npm packages](https://docs.npmjs.com/trusted-publishers);
GitHub changelog 2025-07-31, [npm trusted publishing with OIDC is generally available](https://github.blog/changelog/2025-07-31-npm-trusted-publishing-with-oidc-is-generally-available/).

## 1. What it is and how this repository does it

With a trusted publisher, npmjs.com links the package `leeway-mcp` to one GitHub workflow file (and one environment).
That workflow publishes with a short-lived token npm issues in exchange for the job's GitHub OIDC token: there is no
`NPM_TOKEN` anywhere to leak or rotate. npm also attaches a signed SLSA provenance statement to the version (which
repository, workflow, tag and commit built it), shown on the npm page and checked by `npm audit signatures`.

Requirements from the npm docs: npm CLI **11.5.1 or later** and Node **22.14.0 or later**, `id-token: write` on the
publishing job, a GitHub-hosted runner (self-hosted runners are not supported), a public repository for provenance, and
`repository.url` in `package.json` matching the GitHub repository (`server/package.json` has
`git+https://github.com/Leeway-mcp/Leeway-mcp.git`).

`.github/workflows/npm-publish.yml`, on a pushed tag `vX.Y.Z` (or `vX.Y.Z-pre.N`):

| Job | id-token | What it does |
|---|---|---|
| `pack` | no | Tag equals `server/package.json`, both `server/server.json` versions and `VERSION` in `server/src/index.js`; is the version on npm already?; `npm ci`; `npm pack` from the tag's checkout (prepack: CHANGELOG, LICENSE, example policies, template check); the tarball must be the one `actions/leeway-scan` pins for this version (`INTEGRITY`), if the tag pins one; uploads the tarball (1 day); offline boot test; the full server test suite. |
| `publish` | **yes** | Only if the repository variable `LEEWAY_NPM_TRUSTED_PUBLISH` is `true` and npm does not have the version. Runs in the GitHub environment **`npm`** (the owner's required review). No checkout, no `npm ci`, no `npx`, no third-party action: downloads the tarball, checks its sha512 against the `pack` job's, sets up Node.js 24.24.0 (bundled npm 11.21.3), checks npm >= 11.5.1, then `npm publish ./leeway-mcp-X.Y.Z.tgz --provenance --access public` (a pre-release gets `--tag next`). |
| `sbom` | no | After a publish by this workflow: npm must serve exactly the packed tarball (`dist.integrity`) with SLSA provenance. Then a CycloneDX SBOM of the production tree is attached to the GitHub Release of the tag (also when the owner published by hand). |

The workflow also runs by hand (**Actions → Publish leeway-mcp to npm → Run workflow**, any branch): the `pack` job only.
Its job summary prints the tarball's integrity, which is what the tag has to pin in `actions/leeway-scan` (section 3).

`release.yml`'s `registry-checks` job (the MCP Registry) required a `gitHead`, which a tarball publish does not record.
It now also accepts a version without `gitHead` whose npm provenance names this repository, `.github/workflows/npm-publish.yml`,
the tag and the tag's commit, with the subject digest equal to the tarball npm serves (`scripts/npm-provenance.mjs verify`,
tested offline by `scripts/test/npm-provenance.test.mjs`, which includes a real provenance document).

**The OIDC caveat.** The official MCP Registry accepts any GitHub OIDC token of the `Leeway-mcp` account for
`io.github.Leeway-mcp/*` (docs/REGISTRY.md), so the `publish` job is a registry publisher too. That is why it is as bare
as `publish-mcp-registry`: `server/test/workflow-id-token.js` pins its exact condition, keys, environment, step list and
the only npm command lines it may run (`npm --version` and the two `npm publish` lines), and fails on anything else.

## 2. One-time owner setup

Do steps 1 to 4 right before the first release that should go out this way: npm says a new trusted publisher
configuration that has not completed a publish within 2 days expires.

**1. npmjs.com: add the trusted publisher.** Signed in as an owner of `leeway-mcp`: <https://www.npmjs.com/package/leeway-mcp>
→ **Settings** → **Trusted publishing** (Trusted Publisher) → **GitHub Actions**:

| Field | Value (case-sensitive, exact) |
|---|---|
| Organization or user | `Leeway-mcp` |
| Repository | `Leeway-mcp` |
| Workflow filename | `npm-publish.yml` (the file name only, not the path) |
| Environment name | `npm` |
| Allowed actions | tick **npm publish**. Configurations created after 2026-09-03 allow only `npm stage publish` unless you tick it. Leave **npm dist-tag** unticked. |

Save (**Set up connection**). npm does not validate these fields on save; a typo shows up only as `ENEEDAUTH` on the
first publish.

**2. GitHub: the `npm` environment.** Repository → **Settings → Environments** → `npm` (or **New environment** → `npm`):

- **Required reviewers**: tick, add `Leeway-mcp`. Leave **Prevent self-review** unticked: you push the tag and approve
  the publish yourself; with it ticked no one could approve.
- **Allow administrators to bypass configured protection rules**: untick, so even an admin publish waits for the review.
- **Wait timer**: off.
- **Deployment branches and tags** → **Selected branches and tags** → **Add deployment branch or tag rule** → Ref type
  **Tag**, pattern `v*.*.*` → **Add rule**.
- **Environment secrets**: none. If an `NPM_TOKEN` secret was ever added here or in the repository secrets, delete it and
  revoke the token on npm (avatar → **Access Tokens**).
- **Save protection rules**.

**3. Turn it on.** Repository → **Settings → Secrets and variables → Actions → Variables → New repository variable**:
name `LEEWAY_NPM_TRUSTED_PUBLISH`, value `true`. (A variable, not a secret. Any other value, or no variable, keeps the
`publish` job skipped.)

**4. Who can create release tags.** Repository → **Settings → Rules → Rulesets → New ruleset → New tag ruleset**: name
`release tags`, **Enforcement status: Active**, **Target tags → Add target → Include by pattern** `v*`, tick
**Restrict creations**, **Restrict updates**, **Restrict deletions**; **Bypass list → Add bypass → Repository admin**
(you). **Create.** A `v*` tag is what starts the publish (and the MCP Registry, Docker and bundle jobs).

**5. After the first successful trusted publish.** npmjs.com → `leeway-mcp` → **Settings → Publishing access** →
**Require two-factor authentication and disallow tokens** → **Update Package Settings**. Trusted publishing keeps working
(npm's docs recommend this setting with it), and so does your own 2FA publish by hand; long-lived tokens no longer can.
Revoke tokens you no longer need.

## 3. A release with trusted publishing

This replaces steps 3 to 5 of `docs/releases/RELEASE-CHECKLIST.md` (publish by hand, then `INTEGRITY`, then the tag);
everything before and after stays as it is.

1. The release commit (version bumps, CHANGELOG with the date) is on `main`, CI green.
2. **Actions → Publish leeway-mcp to npm → Run workflow** on `main`. When the `pack` job is done, copy the integrity from
   its summary (`sha512-…`, 88 base64 characters).
3. Pin it: `'X.Y.Z': '<that integrity>'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs`, then
   `node --test actions/leeway-scan/test/action.test.mjs`. Commit and push `main`. This commit must not touch `server/`
   (`git diff --stat HEAD~1 -- server/` prints nothing), so the tag packs the same bytes.
4. Tag that commit and push the tag: `git tag -a vX.Y.Z -m "Leeway MCP X.Y.Z" && git push origin vX.Y.Z`.
5. **Actions → Publish leeway-mcp to npm → the run.** When `pack` passes (it fails, and nothing is published, if the tag
   pins a different tarball), `publish` shows **Waiting for review** → **Review deployments** → tick `npm` → **Approve and
   deploy**. Approve within about 30 minutes: `release.yml`'s `registry-checks` waits 45 minutes for npm. If it timed
   out, re-run that run's failed jobs once npm has the version.
6. Check section 4, then continue with step 6 of the release checklist (pins after the publish).

`registry-checks` accepts the version through its provenance (no `gitHead`). `announce.yml` waits for npm `latest` as
before.

## 4. Verify the provenance

- **npm page**: <https://www.npmjs.com/package/leeway-mcp/v/X.Y.Z> shows a **Provenance** section ("Built and signed on
  GitHub Actions") linking the source commit, the workflow file `.github/workflows/npm-publish.yml` and the workflow run.
- **Registry metadata**: `npm view leeway-mcp@X.Y.Z dist.attestations` names
  `https://registry.npmjs.org/-/npm/v1/attestations/leeway-mcp@X.Y.Z` with `predicateType: https://slsa.dev/provenance/v1`.
- **The statement itself**, the same check `release.yml` runs: from a checkout of the tag,
  `GITHUB_REPOSITORY=Leeway-mcp/Leeway-mcp GITHUB_SHA=$(git rev-parse vX.Y.Z^{commit}) node scripts/npm-provenance.mjs verify X.Y.Z`
  prints that the provenance shows `npm-publish.yml` at `refs/tags/vX.Y.Z` and that commit.
- **Signatures**, as a user would: in a scratch folder, `npm init -y && npm install leeway-mcp@X.Y.Z --ignore-scripts && npm audit signatures`
  reports the package's registry signature and its attestation as verified.
- **Transparency log**: the provenance is recorded in Sigstore's Rekor log; the npm page links the entry
  (search.sigstore.dev).
- The `sbom` job's step "npm serves the packed tarball, with provenance" already compared `dist.integrity` with the
  tarball the run packed.

## 5. Fallback and rollback

**Publish by hand (2FA), as before.** `docs/releases/RELEASE-CHECKLIST.md` steps 3 to 5, unchanged: publish from a
regular clone of the release commit, pin `INTEGRITY` from npm, then tag. On that tag `npm-publish.yml` finds the version
on npm and skips `publish` (the SBOM is still attached); `registry-checks` accepts the `gitHead` as before. Use this when
GitHub Actions or npm's OIDC exchange is down, or when a pending publish was rejected.

**Stop CI publishing (immediate).** Set `LEEWAY_NPM_TRUSTED_PUBLISH` to anything but `true`, or delete it. A run already
waiting for review: **Review deployments → Reject**.

**Disconnect npm (definitive).** npmjs.com → `leeway-mcp` → **Settings → Trusted publishing** → remove the GitHub Actions
connection. The OIDC exchange then fails (`ENEEDAUTH`) even if the workflow runs. If you had chosen "disallow tokens",
your 2FA publish by hand still works.

**A bad version went out.** npm does not allow republishing a version. Move `latest` back and deprecate, by hand with
2FA: `npm dist-tag add leeway-mcp@<previous> latest`, then
`npm deprecate leeway-mcp@X.Y.Z "<reason>; use <previous> or the next patch"`, then ship a fixed patch. Unpublishing is
limited by npm's policy (generally within 72 hours and only without dependents); prefer deprecation.

**Undo the workflow change.** Revert the commits that introduced this (branch `chore/supply-chain`). The earlier
`npm-publish.yml` published on a GitHub Release with an `NPM_TOKEN` secret, which was never set.

## 6. Considered, not built

- **Staged publishing** (`npm stage publish`, npm 11.15.0+): CI uploads to a staging area and a maintainer approves with
  2FA on npmjs.com or with `npm stage approve`. It would move the approval from the GitHub environment to npm's own 2FA.
  The trusted publisher form already offers it under **Allowed actions**; switching means replacing `npm publish` in the
  `publish` job (and its allowlist line) with `npm stage publish`.
- **Signing the GitHub Release assets** (`.mcpb`, SBOM) with Sigstore for the Scorecard Signed-Releases check needs one
  more `id-token` job (another MCP Registry publisher); an owner decision (docs/MAINTAINERS.md, section 5).
