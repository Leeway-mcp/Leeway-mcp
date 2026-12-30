# Leeway scan (GitHub Action)

Finds agent payment risk in a repository and reports it in the job log and in GitHub code scanning. It runs
[`leeway-mcp scan --repo`](../../docs/SCAN.md#repositories-and-ci-scan---repo) on the checkout:

- MCP client configs committed to the repository (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, Claude Code
  settings and others) with payment or wallet servers that the agent can call without Leeway in front, no spending
  limit, or payment tools that run without asking;
- plain-text private keys and seed phrases in env files, configs and code, reported by kind, file, line and fingerprint,
  never the value;
- skills that read keys and make network calls;
- code that pays through an x402 or wallet SDK with no Leeway and no limit in sight (low, heuristic);
- Leeway settings that leave little in the way (very high limits, signing without an owner key, the full profile).

Each finding has a stable rule id (`LW001` ...) with a section in [docs/SCAN.md](../../docs/SCAN.md#rules). It is a
heuristic that reads what files say, not a security audit.

## Usage

```yaml
# .github/workflows/leeway-scan.yml
name: Leeway scan
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read          # actions/checkout
  security-events: write  # the SARIF upload to code scanning
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: Leeway-mcp/Leeway-mcp/actions/leeway-scan@v1.5.4
        with:
          leeway-version: 1.5.4      # must be an exact version, so a run is reproducible
          # fail-on: high            # critical, high (default), medium, low or none
          # path: .                  # a subfolder to scan instead of the whole checkout
```

**Required**: `persist-credentials: false` on `actions/checkout`. Without it the checkout keeps the job token in
`.git/config`; the scan never reads `.git`, but nothing else in a job that handles pull request files should be able to
find it. The action prints a warning when it sees a kept token.

Pin the action itself by commit SHA if your policy asks for it. Use the `pull_request` trigger, not
`pull_request_target`: the scan reads the pull request's files, and `pull_request_target` would run with a token that
can write to the base repository (the action does not upload SARIF there by default either).

The job fails when a finding is at or above `fail-on`, and also when the scan is **incomplete**: it stopped at a limit
(files, bytes, directory entries, depth, time), or found an MCP config, a skill or an env file it could not read (too
large, unreadable, or a link that does not lead to a file of the repository that was read). A padded pull request
cannot pass by pushing a file past a limit. Set `allow-incomplete: true` to accept an incomplete scan.

Private repositories need GitHub code scanning available (GitHub Advanced Security or GitHub Code Security) for the
upload, and the upload step also needs `actions: read` there. Without code scanning, set `upload-sarif: false` and
read the report in the log.

## Inputs

| Input | Default | |
|---|---|---|
| `path` | `.` | The folder to scan, relative to the checkout. SARIF paths stay relative to the repository root |
| `fail-on` | `high` | Fail the job when a finding is at this severity or above: `critical`, `high`, `medium`, `low`; `none` never fails |
| `leeway-version` | `1.14.0` | The exact leeway-mcp version that scans. `latest`, `next` and ranges are refused. Its tarball must match the sha512 integrity this release of the action pins for it |
| `leeway-integrity` | | For a version the action does not pin: the tarball's sha512 integrity (`npm view leeway-mcp@<version> dist.integrity`) |
| `npm-registry` | `https://registry.npmjs.org/` | Where `npm pack` fetches the tarball (an `https://` URL; a mirror is safe, the integrity is checked) |
| `allow-incomplete` | `false` | `true` accepts an incomplete scan (`result` is still `incomplete`) |
| `upload-sarif` | `auto` | `auto`: upload on `push`, `schedule`, `workflow_dispatch` and `merge_group` events and on pull requests from the same repository; never on `pull_request_target`, `workflow_run` or pull requests from forks; an upload error does not fail the job. `true`: always upload, an upload error fails the job. `false`: never |
| `category` | `leeway-scan` (`leeway-scan/<path>` for a subfolder) | The code scanning category of the upload |
| `max-files` | (20000) | Read at most this many files |
| `max-seconds` | (120) | Stop the scan after this many seconds |
| `node-version` | (runner's) | Set up this Node.js version first; 18.17 or later is needed |
| `leeway-command` | | Advanced: run this leeway-mcp CLI instead of fetching one, as a JSON array of absolute paths (`["node", "/home/runner/leeway/server/src/index.js"]`). Nothing in it is resolved against the checkout, no item may lie inside the workspace by its path or its real location (a link into it), whatever the event (an `issue_comment` or `workflow_run` job may check out a pull request), and it is refused on `pull_request` and `pull_request_target` events |
| `token` | `${{ github.token }}` | Used only by the SARIF upload step. The scan never sees it |

## Outputs

| Output | |
|---|---|
| `result` | `pass`, `fail` (findings at or above `fail-on`), `incomplete` (the scan did not cover the repository) or `error` |
| `findings` | the number of findings of severity low or above |
| `sarif-file` | the SARIF file (paths relative to the repository root) |
| `exit-code` | the exit code of `leeway-mcp scan`: 0, 1 (findings), 2 (error) or 3 (incomplete) |

## What it does and does not do

- **It installs nothing.** `npm pack leeway-mcp@<version>` fetches the tarball (`--ignore-scripts`, an explicit
  `--registry`, empty user and global npmrc, its own `HOME` and npm cache); the action checks the tarball's sha512
  against the integrity it pins for that version and refuses a mismatch; then it unpacks the regular files under
  `package/` itself (no link, no path out of the folder) and runs `src/scan-entry.js`. The scan uses Node built-ins
  only (the BIP-39 word list is embedded), so no dependency of leeway-mcp is resolved, downloaded or loaded.
- **The scan gets an allowlisted environment**: `PATH` and the few variables the OS needs to start a program, its own
  `HOME` and temp folders, and `LEEWAY_CONFIG=none`. `GITHUB_TOKEN`, `ACTIONS_*`, `NODE_AUTH_TOKEN`, the runner's
  `LEEWAY_*` and every other variable of the job are not passed (the npm install also keeps the proxy variables,
  nothing else). The `token` input goes to the upload step only.
- **It runs nothing from the repository**: no git, no npm, no interpreter on the checkout, and `leeway-command` cannot
  name a file of it. `path` must stay inside the checkout by its real location (a link or junction out of it is
  refused). The scan follows no symlink, opens no archive, reads MCP configs and skill files up to 64 MB, env files
  line by line whatever their size, and other files up to 1 MB; see
  [How it reads the repository](../../docs/SCAN.md#how-it-reads-the-repository).
- **File and server names come from the pull request.** The report is printed with workflow commands switched off
  (`::stop-commands::` with a random token), and the CLI already defuses lines that would start with `::` or hold
  `##[`. The action writes no annotations. The job summary shows counts and rule ids only, never a name from the
  repository. SARIF messages are plain text with link syntax escaped and `<` `>` replaced.
- **The SARIF holds no secret**: kind and fingerprint only (the tests search the uploaded file for every planted
  secret). A secret in a file name is redacted before the URI is percent-encoded. It has no snippet and no absolute
  path of the runner.
- The upload uses `github/codeql-action/upload-sarif`, pinned by commit.

## Tests

```
node --test actions/leeway-scan/test/action.test.mjs
```

Throwaway repositories (clean, a planted key and seed phrase, an auto-approved payment tool, a subfolder, injection
through server names, an incomplete scan, oversize configs, a path that links out of the checkout) with this checkout's
engine as the CLI, a fake CLI that records the environment it receives, input validation (`leeway-command` rules and
its refusal on pull request events and inside the workspace on any event), the fetch path with a tarball built from this checkout's scan files (integrity
match and mismatch, unpacking rules, a run with no `node_modules` anywhere above it) and checks on `action.yml`
itself. Offline: `npm pack` itself is replaced by a local tarball in these tests, and the integrity of the default
version is a pending test until that version is on npm.
