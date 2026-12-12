# Publishing `leeway-guard` to PyPI

`python/leeway-guard` is the Python package (preview). It is not on PyPI yet; its first release there is **0.2.0**. The owner publishes it, through `.github/workflows/pypi.yml`, with PyPI **Trusted Publishing**: GitHub Actions proves who it is with a short-lived OIDC token, so no PyPI token exists in the repository, in GitHub secrets or on anyone's machine. Every publish waits for the owner's approval in the GitHub environment `pypi`.

Not to be confused with **Leeway Guard**, the browser extension: its tags are `guard-vX.Y.Z` (`release.yml`). The Python package's tags are `leeway-guard-vX.Y.Z`. Server tags are `vX.Y.Z`. None of the three workflows starts on another's tags.

The name `leeway-guard` was free on PyPI and on TestPyPI on 2026-12-07 (`https://pypi.org/pypi/leeway-guard/json` answered 404). A pending publisher does **not** reserve a name: anyone can still register it until the first upload. So publish soon after step 2 below.

## What the workflow does

| Trigger | Jobs |
|---|---|
| tag `leeway-guard-vX.Y.Z` pushed | `test` (Python 3.10 and 3.13: `server/test/python-guard.js` with pytest, the core tests on `mcp` 1.x, CrewAI in its own venv), `build`, then `publish-pypi` in environment `pypi` (waits for approval) |
| Actions → "Publish leeway-guard to PyPI" → **Run workflow** | `test`, `build`, then `publish-testpypi` in environment `testpypi` (a dry run; input `dev` = N uploads `X.Y.Z.devN`) |

`build` refuses to go on when:
- the tag is not `leeway-guard-v<version in pyproject.toml>`, or `pyproject.toml` and `__version__` differ;
- the tagged commit is not on `main`;
- the pinned `leeway-mcp@<LEEWAY_MCP_VERSION>` is not on npm (a warning only for the TestPyPI dry run);
- `twine check --strict` fails, or the wheel or sdist holds a file outside the expected list (the package, its tests and test vectors, README, LICENSE, `pyproject.toml`, `PKG-INFO`, `.gitignore`);
- the wheel does not install and import in a fresh venv.

The upload uses `pypa/gh-action-pypi-publish`, pinned by commit like every other action here. It also uploads PEP 740 attestations, so PyPI shows which workflow run built each file.

## One-time setup (owner)

Nothing here has been done for you: no account, token, publisher, environment or tag exists yet.

1. **PyPI account.** Sign in at <https://pypi.org> (or create an account) with two-factor authentication on. For the dry run, also an account at <https://test.pypi.org> (a separate site with separate accounts).
2. **Pending publisher on PyPI.** <https://pypi.org/manage/account/publishing/> → "Add a new pending publisher" → GitHub:

   | Field | Value |
   |---|---|
   | PyPI Project Name | `leeway-guard` |
   | Owner | `Leeway-mcp` |
   | Repository name | `Leeway-mcp` |
   | Workflow name | `pypi.yml` |
   | Environment name | `pypi` |

   The first successful publish creates the project and turns the pending publisher into its trusted publisher. (If you create the project some other way first, add the same publisher under the project's Settings → Publishing instead.)
3. **Pending publisher on TestPyPI** (for the dry run): the same at <https://test.pypi.org/manage/account/publishing/>, with Environment name `testpypi`.
4. **GitHub environments.** github.com/Leeway-mcp/Leeway-mcp → Settings → Environments:
   - **New environment `pypi`.** Required reviewers: yourself (and any co-maintainer who may approve a publish). Leave "Prevent self-review" off if you are the only reviewer, or you could never approve your own tag. Deployment branches and tags: "Selected branches and tags" → add a **tag** rule `leeway-guard-v*`. No secrets.
   - **New environment `testpypi`.** Reviewers optional. Deployment branches and tags: `main` (the dry run is started from `main`). No secrets.
5. **Optional, recommended: protect the tags.** Settings → Rules → Rulesets → New tag ruleset, target `leeway-guard-v*`, restrict creation, update and deletion to repository admins.

## Cutting a release

Before you start:
- [ ] The pinned server is on npm: `npm view leeway-mcp@<LEEWAY_MCP_VERSION> version` prints it. For 0.2.0 that is **1.1.0** (see the pin below).
- [ ] The commit to release is on `main` with CI green (the `python-guard` job included). For 0.2.0: `feat/py-adapters2` merged into `main` after 1.1.0. The README's links point at `main`, so they only work on PyPI once the files are there.

Steps:

1. **Version.** In a PR: `version` in `python/leeway-guard/pyproject.toml` and `__version__` in `src/leeway_guard/__init__.py` (the same; the workflow and `server/test/python-guard.js` check), a CHANGELOG line, and the pin if it moves. Merge.
2. **Dry run (optional, recommended for the first release).** Actions → "Publish leeway-guard to PyPI" → Run workflow, branch `main`, `dev` = `1` (next time `2`: TestPyPI never takes the same version twice). Then, in a fresh venv:

   ```bash
   pip install -i https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ "leeway-guard==0.2.0.dev1"
   python -c "import leeway_guard as g; print(g.__version__, g.DEFAULT_COMMAND)"
   ```

   Look at the project page on TestPyPI: the README renders, the links open GitHub.
3. **Tag** the merged commit on `main` and push the tag:

   ```bash
   git fetch origin
   git tag -a leeway-guard-v0.2.0 -m "leeway-guard 0.2.0" origin/main
   git push origin leeway-guard-v0.2.0
   ```

4. **Approve.** Actions → the run for the tag: after `test` and `build` pass, `publish-pypi` waits. "Review deployments" → `pypi` → **Approve and deploy**.
5. **Check** in a fresh venv: `pip install leeway-guard==0.2.0`, then `python -c "import leeway_guard as g; print(g.__version__, g.LEEWAY_MCP_VERSION)"` prints `0.2.0 1.1.0`. <https://pypi.org/project/leeway-guard/> shows the README, "Preview" status and, under the files, the attestations.
6. **Follow-up commit** (after the first publish): the examples' `requirements.txt` from `../../../../python/leeway-guard` to `leeway-guard==0.2.0` (`server/test/python-examples.js` accepts either); in `python/leeway-guard/README.md` put the `pip install leeway-guard` lines first and drop "The first PyPI release (0.2.0) is pending …" and "Until then that command does not install this package"; "not on PyPI yet" in `docs/ADAPTERS.md`, `docs/tutorials/python.md`, `docs/tutorials/pydantic-ai.md`, `docs/tutorials/crewai.md` and the CHANGELOG's Unreleased lines; the roadmap row. The package stays a preview.

If a run fails before the approval, fix the cause on `main`, delete the tag (`git push origin :refs/tags/leeway-guard-v0.2.0`, `git tag -d leeway-guard-v0.2.0`) and tag again. If `publish-pypi` fails after approval (PyPI down, the publisher misconfigured), fix it and use **Re-run failed jobs**: it uploads the same built files. PyPI never accepts a file name twice, even after a delete: if one of the two files is already up and the other is not, publish the next patch version.

## The leeway-mcp pin

The package's default stdio command is `npx -y leeway-mcp@<LEEWAY_MCP_VERSION>`: an exact release, so a new server never changes a published `leeway-guard` underneath its users.

- **One constant:** `LEEWAY_MCP_VERSION` in `python/leeway-guard/src/leeway_guard/client.py`. `DEFAULT_COMMAND` is built from it. `python/leeway-guard/README.md`, `docs/ADAPTERS.md`, `examples/adapters/python/README.md` and `docs/tutorials/python.md` name it, and `server/test/python-guard.js` fails when any of them names another version.
- **Rules** (checked by `tests/test_connect.py` and `server/test/python-guard.js`): an exact `X.Y.Z`, never a range, a dist-tag or `latest`; at least **1.1.0**, the first leeway-mcp that reports a partly sent sequential batch as `status: "partial"` (`Outcome.partial`; 1.0.2 and 1.0.3 do not); never ahead of `server/package.json`. The publish workflow adds: it must be on npm.
- **Today: 1.1.0.** leeway-mcp 1.1.0 must be on npm before `leeway-guard` 0.2.0 goes to PyPI.
- **How it moves with server releases:** after `leeway-mcp X.Y.Z` is on npm (never before: the pin would point at nothing), in the same follow-up commit that moves the Claude Code plugin's pin (docs/releases/RELEASE-CHECKLIST.md, step 1), set `LEEWAY_MCP_VERSION = "X.Y.Z"` and the four doc lines, and run the Python tests (they also run against this repository's server). The pin ships inside the wheel, so users get the new default only with a new `leeway-guard` release: cut one (a patch is enough) when the guard needs the new server's behaviour, or when the old pin has a fix users should not miss. A server release the guard does not depend on can wait for the next `leeway-guard` release.
