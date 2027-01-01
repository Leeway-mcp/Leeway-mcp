# Leeway policy check (GitHub Action)

For teams that keep their agent's [`leeway.policy.json`](../../docs/POLICY.md) in a repository. On a pull request
that changes a policy file, the action:

1. runs `leeway-mcp policy check` on the file before and after the change;
2. runs `leeway-mcp policy test` on the repository's case files;
3. compares the two versions rule by rule **in the canonical form the engine prints** (`policy check --json`), and
   lists what the change does to spending: rules added or removed, budgets raised or lowered, allow-lists widened or
   narrowed, effects changed, conditions that make a rule match more or fewer actions. A reformat, a reorder of rules or
   keys, a respelt host (`API.Example.com.` is `api.example.com`) or `{ "in": [...] }` written as a plain list is not a
   change;
4. optionally replays a sample or anonymised ledger under both versions (`leeway-mcp policy replay`): how many past
   spends would now be allowed, parked for approval or refused, and which ones changed;
5. posts **one** pull request comment with the summary, updated on every run, and **fails the check when the change
   loosens spending and the pull request does not carry the `policy-loosen-approved` label** (the name is an input).

The policy file can only restrict ([why](../../docs/POLICY.md#why-the-file-can-only-restrict)), so a loosening in
this sense never goes below the environment's limits: it removes restrictions the team agreed on. That is exactly
what a reviewer should approve on purpose.

## Usage

```yaml
# .github/workflows/leeway-policy.yml
name: Leeway policy
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]   # labeled: the check re-runs when the label is added
    paths: ["**/leeway.policy.json", "**/policy-tests/**", "policy/sample-ledger.jsonl"]
permissions:
  contents: read          # actions/checkout
  pull-requests: write    # the comment and the labels
concurrency:
  group: leeway-policy-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  policy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Leeway-mcp/Leeway-mcp/actions/policy-check@v1.5.4
        with:
          # leeway-version: 1.5.4                   # default: the exact release this action is tested with
          ledger: policy/sample-ledger.jsonl        # optional: replay before and after
          # label: policy-loosen-approved           # the label that approves a loosening
          # tests: policy/leeway.policy.json=policy/tests
```

Make the job a required status check in the branch protection rules, so a loosening cannot merge before someone adds
the label. Add the label only after a reviewer accepted the loosening (CODEOWNERS on the policy file helps); adding it
re-runs the check (`labeled` in the trigger) and the comment changes to "passed, the loosening is approved".

## Inputs

| Input | Default | |
|---|---|---|
| `policy-files` | `**/leeway.policy.json` | Globs of the policy files to watch, one per line. A pull request that changes one of them, its case files or its ledger is checked |
| `tests` | the `policy-tests/*/` folders next to each policy file | Case directories for `policy test`. A plain directory applies to every policy file, `policy.json=dir` to one; `dir/*` means every subdirectory |
| `require-tests` | `false` | Fail when a checked policy file has no cases |
| `ledger` | none | A sample or anonymised `ledger.jsonl` to replay under both versions (`policy.json=ledger.jsonl` for one file) |
| `replay-since` | all | Replay only spends since `YYYY-MM-DD`, an ISO time, or `30d` |
| `label` | `policy-loosen-approved` | The label that approves a loosening |
| `fail-on-loosen` | `true` | `false`: report a loosening, never fail on it |
| `comment` | `true` | Post and update the comment |
| `comment-key` | `default` | Keeps two uses of the action in one pull request in separate comments |
| `leeway-version` | `1.5.4` | The leeway-mcp that checks the files: an exact version (the default is the release this action is tested with; `latest` and `next` work but let a new npm release change your check). The default is installed with `npm ci --ignore-scripts --omit=dev` from the action's `engine/package-lock.json` (leeway-mcp and every dependency locked, with integrity) into the runner's temp folder; another version with `npm install --ignore-scripts --omit=dev` (only leeway-mcp itself pinned) |
| `leeway-command` | none | Advanced: run this CLI instead (`node server/src/index.js`, or a JSON array for paths with spaces) |
| `base-ref` | the pull request's base | The commit to compare with. With the default checkout (the merge commit) it is the merge commit's first parent, so the diff is exactly what merging changes |
| `node-version` | runner's node | Run `actions/setup-node` first. leeway-mcp needs Node 18.17 or later |
| `github-token` | `${{ github.token }}` | Needs `pull-requests: write` |

Outputs: `result` (`no-change`, `pass`, `approved`, `blocked`, `failed`), `loosens`, `tightens`, `comment-url`,
`policy-files`. The comment is also written to the job summary.

## What counts as a loosening

Every rule restricts: a matching rule parks or refuses, or carries a budget that parks or refuses above it. So for one
rule, matching **fewer** actions loosens and matching **more** tightens:

| Change | Direction |
|---|---|
| Rule removed (not an `allow` rule without a budget) | loosens |
| Rule added | tightens |
| `effect` deny → needs_approval → allow | loosens (the other way tightens) |
| Budget amount raised or removed, `over` deny → needs_approval, `per` added (each counterparty or agent its own budget) | loosens |
| Budget lowered or added, `over` made deny, `per` removed | tightens |
| Condition added, entries removed from a list, a range or time window narrowed | loosens (the rule matches fewer actions) |
| Condition removed, entries added to a list, a range or window widened | tightens |
| Entries added to a `not_in` allow-list (a recipient, a merchant, a chain) | loosens: the allow-list is wider |
| Entries removed from a `not_in` allow-list | tightens |
| Time zone of `hours` / `days` moved, budget window calendar ↔ rolling, budget `tz` | depends on the actions: shown apart, gated like a loosening |
| Rename with the same conditions, effect and budget; reorder; descriptions; `version` 1 → 2 | no effect on decisions |

Wildcards are taken into account: adding `api.example.com` next to `*.example.com` changes nothing. A budget on a `deny`
rule (or one whose `over` is not stricter than its effect) never applies, so its changes are not reported. The
comparison is per rule and conservative: another rule may already cover what one rule stopped covering. The replay
and the cases show the effect on real actions.

The action's tests check this against the engine itself: random policy pairs and random actions with history,
decided by the engine under both versions; whenever the diff reports no loosening, no action is decided more loosely,
and whenever it reports no tightening, none more strictly.

## A sample ledger

A real ledger holds memos, transaction hashes and approval ids that do not belong in a repository.
`src/anonymise.mjs` keeps only what replay reads (time, USD value, counterparty, action context, agent) and re-chains
the entries so replay reads them as an intact ledger (that chain proves nothing about the original):

```bash
node actions/policy-check/src/anonymise.mjs ~/.leeway-mcp/ledger.jsonl policy/sample-ledger.jsonl --since 2026-11-01
# --no-counterparties: stable pseudonyms instead of hosts and addresses (rules that name one then no longer match)
# --no-agents: drop the agent of each spend
```

## Try it locally

```bash
# a throwaway repository with a policy change, checked with this clone's engine; prints the comment
node actions/policy-check/test/dry-run.mjs
# your own repository: compare the working tree with main
node actions/policy-check/src/main.mjs --dry-run --base main     # installs leeway-mcp@1.14.0 (the default) into a temp folder
```

`--dry-run` takes `--base`, `--head` (a commit; default the working tree), `--policy-files`, `--tests`, `--ledger`,
`--label`, `--labels a,b` (the labels the pull request would carry) and `--out <file>`.

## Security notes

- The policy, case and ledger files of the pull request are only read as data: parsed by the engine's strict JSON
  parser, never executed. leeway-mcp is installed from npm with `--ignore-scripts`, at an exact version by default
  (`leeway-version`), and the default version with every dependency locked (`engine/package-lock.json`), so neither a
  new or compromised `latest` of leeway-mcp nor a new release of one of its dependencies is picked up by an unchanged
  workflow.
- The CLI runs with its own `HOME`, state paths and `LEEWAY_CONFIG=none`. From the runner's environment it gets only
  what a process needs to start (`PATH`, the temp folders, locale and a few Windows variables): no `github-token`
  (`INPUT_GITHUB_TOKEN`), no `GITHUB_*`, `ACTIONS_*`, `RUNNER_*` or `NODE_OPTIONS`, no `LEEWAY_*`. npm, which installs
  it, gets the same plus its own settings (`npm_config_*`, proxies, CA certificates).
- File and folder names from the pull request never start a workflow command: they are shown on one line with control
  characters replaced, error messages are encoded as GitHub decodes them, and a policy file whose name holds a control
  character is refused.
- Everything the pull request controls (paths, rule names, hosts, case names, CLI output) is escaped in the comment
  (no mentions, no HTML, nothing that breaks out of a table or code block) and logged with workflow commands switched
  off.
- A pull request from a fork gets a read-only `GITHUB_TOKEN`: the comment cannot be posted, the report is in the job
  summary and the check result still applies. Prefer `pull_request` over `pull_request_target`.
