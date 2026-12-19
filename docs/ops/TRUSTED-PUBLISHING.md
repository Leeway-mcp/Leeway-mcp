# npm trusted publishing (OIDC), staged, with provenance

**Status:** built, **off** until the owner switches it on (section 2, step 4). Until then nothing changes: the owner
publishes `leeway-mcp` by hand with 2FA (`docs/releases/RELEASE-CHECKLIST.md`, steps 3 to 5), and that remains the
fallback afterwards (section 5).

Sources, read 2026-12-19: npm, [Trusted publishing for npm packages](https://docs.npmjs.com/trusted-publishers) and
[Staged publishing](https://docs.npmjs.com/staged-publishing); `npm help stage` of npm 11.21.3 (the npm the workflow
uses); GitHub changelog 2025-07-31, [npm trusted publishing with OIDC is generally available](https://github.blog/changelog/2025-07-31-npm-trusted-publishing-with-oidc-is-generally-available/).

## 1. What it is, and who can publish

With a trusted publisher, npmjs.com links the package `leeway-mcp` to one GitHub workflow file (and one environment).
That workflow gets a short-lived npm token in exchange for the job's GitHub OIDC token: there is no `NPM_TOKEN` anywhere
to leak or rotate. npm attaches a signed SLSA provenance statement (which repository, workflow, tag and commit built it),
shown on the npm page and checked by `npm audit signatures`.

**Staged, not direct.** The workflow runs `npm stage publish`, not `npm publish`. A staged version is uploaded but not
available to anyone until a maintainer approves it **with npm 2FA** (npmjs.com → the package → **Staged Packages** →
**Approve**, or `npm stage approve <stage-id>`). The OIDC token can stage, never approve. So every release still needs
your npm 2FA, as with a publish by hand; CI only takes over the packing and the upload.

**Why not direct `npm publish`.** With direct publish allowed on the trusted publisher, npm 2FA leaves the path. Then a
release needs only (1) a `v*` tag and (2) an approval of the `npm` deployment in GitHub, and **one GitHub token with
`repo` scope can do both**: push the tag, then approve the pending deployment through the REST API
(`POST /repos/{owner}/{repo}/actions/runs/{run_id}/pending_deployments`). In a one-owner repository the account that
pushes the tag must be able to approve (Prevent self-review stays off), and the tag ruleset's bypass is that same
account. Any process holding the owner's GitHub credential (the git credential manager on this machine, agent crews
pushing with it) could then put a version with valid provenance on npm. Staged publishing closes that: the npm approval
needs the owner's npm 2FA, which no GitHub token carries. Keep it that way, and keep `repo`-scoped GitHub tokens away
from agents regardless.

Requirements: npm CLI **11.15.0 or later** for `npm stage publish` (trusted publishing alone needs 11.5.1), Node
**22.14.0 or later**, `id-token: write` on the job, a GitHub-hosted runner, a public repository for provenance, and
`repository.url` in `package.json` matching the repository (`server/package.json`:
`git+https://github.com/Leeway-mcp/Leeway-mcp.git`). The publish job uses Node.js 24.24.0, which bundles npm 11.21.3.

`.github/workflows/npm-publish.yml`, on a pushed tag `vX.Y.Z` (or `vX.Y.Z-pre.N`):

| Job | Permissions | What it does |
|---|---|---|
| `pack` | `contents: read` | The tag equals `server/package.json`, both `server/server.json` versions and `VERSION` in `server/src/index.js`; **the tag's commit is on `main`**; is the version on npm already?; `npm ci --ignore-scripts`; `npm pack` from the tag's checkout with Node.js 22.24.0 exactly; if the tag pins this version in `actions/leeway-scan` (`INTEGRITY`), the tarball must be that one; uploads the tarball (kept 7 days); offline boot test; the full server test suite. |
| `publish` | `id-token: write`, `contents: read`; environment **`npm`** | Only if the repository variable `LEEWAY_NPM_TRUSTED_PUBLISH` is `true` and npm does not have the version. No checkout, no `npm ci`, no `npx`; two GitHub-owned actions (download-artifact, setup-node): downloads the tarball, checks its sha512 against the `pack` job's, checks npm >= 11.15.0, then `npm stage publish ./leeway-mcp-X.Y.Z.tgz --provenance --access public` (a pre-release gets `--tag next`). |
| `verify-npm` | none | Waits up to 110 minutes for your npm approval; then npm must serve exactly the packed tarball (`dist.integrity`) with SLSA provenance, or the job fails. Still not approved after 110 minutes: a warning, not a failure (check by hand later, section 4). |
| `sbom` | `contents: read` | CycloneDX SBOM of the production tree, with the generator pinned with its whole tree in `.github/sbom-tool` (`npm ci --ignore-scripts`); uploaded as an artifact. |
| `attach-sbom` | `contents: write` | No checkout, no npm, no npx: downloads the SBOM artifact and attaches it to the tag's GitHub Release with `gh`. Runs also when you published by hand. |

A manual run (**Actions → Publish leeway-mcp to npm → Run workflow**, on `main`) runs `pack` only. Its job summary prints
the tarball's integrity, which the tag has to pin in `actions/leeway-scan` (section 3). Manual runs and tag runs are in
separate concurrency groups, so a manual run never queues against or cancels a tag run.

`release.yml`'s `registry-checks` job (the MCP Registry) waits up to 110 minutes from the tag push for npm to serve the
version, so it covers your npm approval. A version published by the workflow has no `gitHead`, so `registry-checks`
accepts it by its provenance: this repository and its numeric id, `.github/workflows/npm-publish.yml`, the tag, the
tag's commit, and a subject digest equal to the tarball npm serves (`scripts/npm-provenance.mjs verify`, tested offline
by `scripts/test/npm-provenance.test.mjs`, which includes a real provenance document).

**The OIDC caveat.** The official MCP Registry accepts any GitHub OIDC token of the `Leeway-mcp` account for
`io.github.Leeway-mcp/*` (docs/REGISTRY.md), so the `publish` job is a registry publisher too, whatever npm allows. That
is why it stays behind the `npm` environment's reviewer even with staging, and why `server/test/workflow-id-token.js`
pins its exact condition, keys, environment, step list and the only npm command lines it may run (`npm --version` and
the two `npm stage publish` lines).

## 2. One-time owner setup, in this order

Do steps 1 to 4 right before the first release that should go out this way: npm says a new trusted publisher
configuration must complete its first successful publish within 2 days or it expires (the docs do not say whether a
stage counts, so approve the first staged version promptly).

**1. GitHub: the `npm` environment, with you as reviewer.** It does not exist yet, and GitHub creates a missing
environment on first use **without any protection rule**; so this comes before the switch. Repository →
**Settings → Environments → New environment** → `npm` → **Configure environment**:

- **Required reviewers**: tick, add `Leeway-mcp`. Leave **Prevent self-review** unticked: you push the tag and approve
  the run yourself; with it ticked no one could approve.
- **Allow administrators to bypass configured protection rules**: untick (GitHub's default is ticked).
- **Wait timer**: off.
- **Deployment branches and tags** → **Selected branches and tags** → **Add deployment branch or tag rule** → Ref type
  **Tag**, pattern `v*.*.*` → **Add rule**.
- **Environment secrets**: none. If an `NPM_TOKEN` secret was ever added here or in the repository secrets, delete it and
  revoke the token on npm (avatar → **Access Tokens**).
- **Save protection rules**.

While you are there: the public API shows that the existing environments `mcp-registry` (the MCP Registry publish job,
which has `id-token`) and `ghcr` (the Docker image push, also `id-token`) have **no protection rules and admin bypass
on**, so those jobs run without review today. Give both the same settings (required reviewer `Leeway-mcp`, admin bypass
off, tag rule `v*`).

**2. npmjs.com: add the trusted publisher, stage-only.** Signed in as an owner of `leeway-mcp`:
<https://www.npmjs.com/package/leeway-mcp> → **Settings** → **Trusted publishing** → **GitHub Actions**:

| Field | Value (case-sensitive, exact) |
|---|---|
| Organization or user | `Leeway-mcp` |
| Repository | `Leeway-mcp` |
| Workflow filename | `npm-publish.yml` (the file name only, not the path) |
| Environment name | `npm` |
| Allowed actions | leave the default: **`npm stage publish` only**. Do **not** allow `npm publish` (section 1, "Why not direct") and do not allow `npm dist-tag`. |

Save. npm does not validate these fields on save; a typo shows up only as `ENEEDAUTH` on the first stage.

**3. Who can create release tags.** Repository → **Settings → Rules → Rulesets → New ruleset → New tag ruleset**: name
`release tags`, **Enforcement status: Active**, target tags matching `v*`, tick **Restrict creations**,
**Restrict updates**, **Restrict deletions**; **Bypass list → Add bypass → Repository admin** (you). **Create.** A `v*`
tag starts the npm stage, the MCP Registry, Docker and bundle jobs.

**4. Turn it on, only after checking step 1.** First open **Settings → Environments → npm** and confirm it shows
**1 required reviewer** and the deployment tag rule `v*.*.*`. Then **Settings → Secrets and variables → Actions →
Variables → New repository variable**: name `LEEWAY_NPM_TRUSTED_PUBLISH`, value `true`. (A variable, not a secret. Any
other value, or none, keeps the `publish` job skipped.)

**5. After the first successful release this way.** npmjs.com → `leeway-mcp` → **Settings → Publishing access** →
**Require two-factor authentication and disallow tokens** → **Update Package Settings** (recommended by npm's docs;
trusted publishing, staging and your own 2FA publish keep working). Revoke tokens you no longer need.

## 3. A release with trusted publishing

This replaces steps 3 to 5 of `docs/releases/RELEASE-CHECKLIST.md` (publish by hand, then `INTEGRITY`, then the tag);
everything before and after stays.

1. The release commit (version bumps, CHANGELOG with the date) is on `main`, CI green.
2. **Actions → Publish leeway-mcp to npm → Run workflow** on `main`. When the `pack` job is done, copy the integrity from
   its summary (`sha512-…`, 88 base64 characters) and note the SHASUM next to it (sha1, 40 hex characters): npm
   shows that one for a staged version in step 6.
3. Pin it: `'X.Y.Z': '<that integrity>'` in `INTEGRITY` in `actions/leeway-scan/src/main.mjs`, then
   `node --test actions/leeway-scan/test/action.test.mjs`. Commit and push `main`. This commit must not change anything
   that goes into the package: `git diff --stat HEAD~1 -- server/ CHANGELOG.md LICENSE examples/policies` prints nothing
   (prepack copies the root CHANGELOG, LICENSE and example policies into it), so the tag packs the same bytes.
4. Tag that commit and push the tag: `git tag -a vX.Y.Z -m "Leeway MCP X.Y.Z" && git push origin vX.Y.Z`.
5. **GitHub approval.** **Actions → Publish leeway-mcp to npm → the run.** When `pack` passes (it fails, and nothing is
   staged, if the commit is not on `main` or the tag pins a different tarball), `publish` shows **Waiting for review**.
   Before approving, check on the run page that the commit is the tag's commit on `main` and that `pack`'s summary shows
   the integrity you pinned. Then **Review deployments** → tick `npm` → **Approve and deploy**.
6. **npm approval (2FA).** When `publish` is green, the version is staged. npmjs.com → `leeway-mcp` → **Staged Packages**
   → check the version and its SHASUM: it must be the SHASUM from step 2 (the manual run on `main`), which the tag run's
   `pack` summary repeats. Then **Approve** (2FA). Or `npm stage list leeway-mcp`, then `npm stage approve <stage-id>`.
   To check the bytes yourself: `npm stage download <stage-id>` writes `leeway-mcp-X.Y.Z-<stage-id>.tgz`; its
   `sha1sum` must be that SHASUM. Reject any staged entry you did not expect, or whose SHASUM differs
   (`npm stage reject <stage-id>`, 2FA).
   If `publish` was re-run, npm may list two staged entries for the same version: approve one (with the right SHASUM)
   and reject the other.
7. **Time window.** `registry-checks` in `release.yml` started at the tag push and waits 110 minutes for npm. `pack`
   (the full test suite) takes part of that, so finish steps 5 and 6 within about an hour of the tag push. If it timed
   out, re-run `release.yml`'s failed jobs once npm has the version; `verify-npm` only warns in that case.
   `announce.yml` (Telegram) waits up to 110 minutes for npm `latest` as well. If it timed out, run it by hand once npm
   serves the version: **Actions → Announce release on Telegram → Run workflow** on `main` with the version.
8. Check section 4, then continue with step 6 of the release checklist (pins after the publish).

**First release this way:** the OIDC exchange with `registry-url` set, `npm stage publish` of a tarball with
`--provenance`, and the provenance shown after approval can only be confirmed by a real release. If `publish` fails with
`ENEEDAUTH` or anything else, nothing is published: fall back to the hand publish (section 5) and fix the configuration.

## 4. Verify the provenance

- **npm page**: <https://www.npmjs.com/package/leeway-mcp/v/X.Y.Z> shows a **Provenance** section ("Built and signed on
  GitHub Actions") linking the source commit, `.github/workflows/npm-publish.yml` and the workflow run.
- **Registry metadata**: `npm view leeway-mcp@X.Y.Z dist.attestations` names
  `https://registry.npmjs.org/-/npm/v1/attestations/leeway-mcp@X.Y.Z` with `predicateType: https://slsa.dev/provenance/v1`.
- **The statement itself**, the same check `release.yml` runs: from a checkout of the tag,
  `GITHUB_REPOSITORY=Leeway-mcp/Leeway-mcp GITHUB_SHA=$(git rev-parse vX.Y.Z^{commit}) node scripts/npm-provenance.mjs verify X.Y.Z`.
- **Signatures**, as a user would: in a scratch folder, `npm init -y && npm install leeway-mcp@X.Y.Z --ignore-scripts && npm audit signatures`.
- **Transparency log**: the npm page links the Sigstore (Rekor) entry.
- `verify-npm` compares `dist.integrity` with the tarball the run packed, once you approved.

## 5. Fallback and rollback

**Publish by hand (2FA), as before.** `docs/releases/RELEASE-CHECKLIST.md` steps 3 to 5, unchanged: publish from a
regular clone of the release commit, pin `INTEGRITY` from npm, then tag. On that tag `npm-publish.yml` finds the version
on npm and skips `publish` (the SBOM is still attached); `registry-checks` accepts the `gitHead` as before.

**Stop CI staging (immediate).** Set `LEEWAY_NPM_TRUSTED_PUBLISH` to anything but `true`, or delete it. A run waiting
for review: **Review deployments → Reject**. A version already staged: npmjs.com → **Staged Packages → Reject** (2FA), or
`npm stage reject <stage-id>`; nothing was ever public.

**Disconnect npm (definitive).** npmjs.com → `leeway-mcp` → **Settings → Trusted publishing** → remove the GitHub Actions
connection. Staging then fails with `ENEEDAUTH`.

**A bad version went live** (approved by mistake). npm does not allow republishing a version. Move `latest` back and
deprecate, by hand with 2FA: `npm dist-tag add leeway-mcp@<previous> latest`, then
`npm deprecate leeway-mcp@X.Y.Z "<reason>; use <previous> or the next patch"`, then ship a fixed patch. Unpublishing is
limited by npm's policy; prefer deprecation.

**Undo the workflow change.** Revert the commits of branch `chore/supply-chain`. The earlier `npm-publish.yml` published
on a GitHub Release with an `NPM_TOKEN` secret, which was never set.

## 6. Considered, not built

- **Direct `npm publish` from CI** (trusted publisher allowing `npm publish`): no npm 2FA in the path; see section 1.
- **Signing the GitHub Release assets** (`.mcpb`, SBOM) with Sigstore for the Scorecard Signed-Releases check needs one
  more `id-token` job (another MCP Registry publisher); an owner decision (docs/MAINTAINERS.md, section 5).
