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
      - uses: Leeway-mcp/Leeway-mcp/actions/leeway-scan@v1.4.0
        with:
          leeway-version: 1.4.0      # must be an exact version, so a run is reproducible
          # fail-on: high            # critical, high (default), medium, low or none
          # path: .                  # a subfolder to scan instead of the whole checkout
```

Pin the action itself by commit SHA if your policy asks for it. Use the `pull_request` trigger, not
`pull_request_target`: the scan reads the pull request's files, and `pull_request_target` would run with a token that
can write to the base repository.

Private repositories need GitHub code scanning available (GitHub Advanced Security or GitHub Code Security) for the
upload, and the upload step also needs `actions: read` there. Without code scanning, set `upload-sarif: false` and
read the report in the log.

## Inputs

| Input | Default | |
|---|---|---|
| `path` | `.` | The folder to scan, relative to the checkout. SARIF paths stay relative to the repository root |
| `fail-on` | `high` | Fail the job when a finding is at this severity or above: `critical`, `high`, `medium`, `low`; `none` never fails |
| `leeway-version` | `1.4.0` | The exact leeway-mcp version that scans. `latest`, `next` and ranges are refused |
| `upload-sarif` | `auto` | `auto`: upload, except on pull requests from forks (their token cannot write security events); an upload error does not fail the job. `true`: always upload, an upload error fails the job. `false`: never |
| `category` | `leeway-scan` | The code scanning category of the upload |
| `max-files` | (20000) | Read at most this many files |
| `max-seconds` | (120) | Stop the scan after this many seconds |
| `node-version` | (runner's) | Set up this Node.js version first; 18.17 or later is needed |
| `leeway-command` | | Advanced: run this leeway-mcp CLI instead of installing one (`node server/src/index.js` in a clone of leeway-mcp) |
| `token` | `${{ github.token }}` | Used only by the SARIF upload step. The scan never sees it |

## Outputs

| Output | |
|---|---|
| `result` | `pass`, `fail` (findings at or above `fail-on`) or `error` |
| `findings` | the number of findings of severity low or above |
| `sarif-file` | the SARIF file (paths relative to the repository root) |
| `exit-code` | the exit code of `leeway-mcp scan` (0, 1 or 2) |

## What it does and does not do

- **It installs leeway-mcp with `npm install --ignore-scripts --omit=dev`** at the exact version you pin, into a temp
  folder with its own `HOME` and npm cache. No install script of leeway-mcp or its dependencies runs.
- **The scan gets an allowlisted environment**: `PATH` and the few variables the OS needs to start a program, its own
  `HOME` and temp folders, and `LEEWAY_CONFIG=none`. `GITHUB_TOKEN`, `ACTIONS_*`, `NODE_AUTH_TOKEN`, the runner's
  `LEEWAY_*` and every other variable of the job are not passed (the npm install also keeps the proxy variables,
  nothing else). The `token` input goes to the upload step only.
- **It runs nothing from the repository**: no git, no npm, no interpreter on the checkout. It follows no symlink, opens
  no archive and reads no file over 1 MB (4 MB for MCP configs); see
  [How it reads the repository](../../docs/SCAN.md#how-it-reads-the-repository).
- **File and server names come from the pull request.** The report is printed with workflow commands switched off
  (`::stop-commands::` with a random token), and the CLI already defuses lines that would start with `::` or hold
  `##[`. The action writes no annotations. The job summary shows counts and rule ids only, never a name from the
  repository. SARIF messages are plain text with link syntax escaped and `<` `>` replaced.
- **The SARIF holds no secret**: kind and fingerprint only (the tests search the uploaded file for every planted
  secret). It has no snippet and no absolute path of the runner.
- The upload uses `github/codeql-action/upload-sarif`, pinned by commit.

## Tests

```
node --test actions/leeway-scan/test/action.test.mjs
```

Throwaway repositories (clean, a planted key and seed phrase, an auto-approved payment tool, a subfolder, injection
through server names) with this checkout's engine as the CLI, a fake CLI that records the environment it receives,
input validation and checks on `action.yml` itself. Offline: the npm install path is not exercised by these tests.
