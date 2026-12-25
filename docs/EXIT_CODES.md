# Exit codes

`leeway-mcp` commands follow one rule, so a script can tell a typo from a refusal:

| Code | Means |
|---|---|
| **0** | Done. |
| **1** | Failed or refused: an owner check that did not pass (no owner key, a wrong passphrase, a key on probation, no terminal), a refusal by the policy or the owner state, a file or the ledger that could not be read or written, an invalid configuration. The message says why, and whether anything changed. |
| **2** | A usage error: an unknown command or subcommand, an argument that is missing or malformed, or an unknown option for a command that checks its options (see below). Nothing was done. The message ends with the usage of the command. |
| **3** and up | Only where a command says so below. |

`leeway-mcp <command> --help` prints what the command does, its usage, its options and its exit codes (exit 0).

**Unknown options.** Not every command checks its options yet. `doctor`, `watch`, `try`, `scan`, `isolate`,
`allowances`, `new` and `replay`, among others, do: an option they do not know is a usage error (2). Other commands,
such as `ledger verify`, `ledger export`, `stop --status`, `approvals` and `resume`, ignore an option they do not know
and run without it, as in 1.9.0 (`leeway-mcp ledger verify --bogus` verifies the ledger and exits 0), so check the
spelling of an option in a script. 1.10 is planned to make every command reject an unknown option.

## Commands with codes of their own

| Command | Codes |
|---|---|
| `stop --status` | 0 not stopped, 3 stopped, 4 stopped here but the ledger holds a resume this process does not accept, 5 the ledger fails verification or went backwards (every spend refused). [STOP.md](STOP.md) |
| `doctor` | 0 no problem (✗), 1 at least one problem, 2 a usage error (an unknown option; nothing is checked). |
| `setup` | 0 done: the owner key is pinned in a client config and the closing doctor found no problem. 1 not done: no terminal, no owner key pinned, a doctor problem, or setup stopped before it wrote anything. |
| `allowances` | 0 nothing to revoke, 3 a row says REVOKE, 2 an allowance could not be read live **or** a usage error (no verdict either way), 1 a failure (no agent wallet). [ALLOWANCES.md](ALLOWANCES.md) |
| `sanctions check` | 0 not listed, 3 LISTED, 2 an extra list was skipped under `LEEWAY_SANCTIONS_ON_ERROR=open` (or a usage error). [SCREENING.md](SCREENING.md) |
| `scan` | 0 no finding at or above `--fail-on`, 1 a finding, 2 an error (a usage error, a folder that cannot be scanned), 3 the scan is incomplete and nothing is at or above `--fail-on`. [SCAN.md](SCAN.md) |
| `policy test` | 0 every case passes, 1 a case does not, 2 the policy or a case is invalid (or a usage error). [POLICY.md](POLICY.md) |
| `verified verify` | 0 valid, 1 invalid, 2 a usage error. [VERIFIED.md](VERIFIED.md) |
| `grant` / `session` team votes (preview) | 2 also when the team server did not confirm a revocation or a vote with a signed receipt. [TEAM.md](TEAM.md) |
| `isolate` | 1 when it cannot run here (no Docker, no systemd, node inside the home folder): nothing changed unless the message says so. [ISOLATE.md](ISOLATE.md) |

`scan` and `policy test` give 1 for the answer the check exists to give (a finding, a failing case), and `allowances`
gives 3 for it; for these three, 2 covers every way of reaching no verdict, a usage error included. Up to 1.9.0 some usage errors exited 1 (`stop
--for 2q`, `allowances --chain nope`, `agents bogus`, an unknown command) and some `isolate` refusals exited 2, and
`doctor` ignored an option it does not know: that changed after 1.9.0.
