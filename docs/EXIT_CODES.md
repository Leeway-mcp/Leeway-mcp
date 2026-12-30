# Exit codes

`leeway-mcp` commands follow one rule, so a script can tell a typo from a refusal:

| Code | Means |
|---|---|
| **0** | Done. |
| **1** | Failed or refused: an owner check that did not pass (no owner key, a wrong passphrase, a key on probation, no terminal), a refusal by the policy or the owner state, a file or the ledger that could not be read or written, an invalid configuration. The message says why, and whether anything changed. |
| **2** | A usage error: an unknown command or subcommand, an argument that is missing or malformed, or an unknown option (see below). Nothing was done. The message ends with the usage of the command. |
| **3** and up | Only where a command says so below. |

`leeway-mcp <command> --help` prints what the command does, its usage, its options and its exit codes (exit 0).

**Unknown options.** Since 1.14.0 every command rejects an option it does not know before it does anything: exit 2, a
line that names the option (with the closest known one, `did you mean --per-tx?`) and the usage of the command. So
`leeway-mcp grant api.example.com 5 2 --pertx 0.5` creates no grant, where 1.9.1 created one without its
per-transaction cap, and `leeway-mcp ledger verify --bogus` verifies nothing. `--name=value` is not a form any command
reads: write `--name value`.

- **Per subcommand.** Where the subcommands of a command read different options, each takes only its own: an option of
  a sibling subcommand is unknown, and the message names the subcommand it belongs to. `grant api.example.com 5 2
  --per-payment 0.5` is refused with `did you mean --per-tx?` (`--per-payment` is a budget session option), `grant ...
  --ttl 1h` and `session start ... --ttl 5m` are refused (`--ttl` is an option of `grant propose` and `session
  propose`), and `agents rotate bot --daily 5` is refused (`--daily` belongs to `agents add`). This holds for `grant`,
  `session`, `agents`, `ledger`, `passport`, `digest`, `intent`, `key`, `mandate`, `verified`, `sanctions`,
  `owner-key`, `owner-state`, `approvers`, `passkey` and `console`. `team`, `upstream`, `merchant`, `onchain-limits`
  and `policy` still check against one set for the whole command; their subcommands say when an option does not
  apply where they did before.
- **A value option needs its value.** An option that takes a value, written last, before a word that starts with `--`,
  or with an empty value, is a usage error: `grant api.example.com 5 2 --per-tx` and `agents add bot --daily` create
  nothing (1.9.1 and the first 1.10 builds created them without the cap). A negative number is a value (`--per-tx -1`;
  the command then judges it). An option whose value is optional (`ledger anchor --tx`, `passport issue --label`,
  `passkey revoke --resign`) can still stand alone.
- **A single-value option is given once.** `grant api.example.com 10 2 --per-tx 9 --per-tx 0.5` is a usage error
  (`--per-tx given twice (9 and 0.5)`), as is the same value twice: which one was meant is not known, and up to the
  first 1.10 builds the first one won without a word. Template prompts (`template apply ... --merchants`) too. The
  options a command reads every time they are given stay repeatable: `--as` (one approver each), `session start
  --merchant`, `mandate issue --payee`, `--rail` and `--chain`, `team ... --approver`, `upstream add --agents`,
  `--env-from` and `--arg`, and `merchant ... --add-issuer`, `--revoke` and `--rotate-out`.
- **`stop` always stops.** The panic button fails closed: `stop` with an unknown option, an option without its value or
  a `--for` that is not a duration still records the stop, then prints a warning on stderr that names the problem and
  the usage line, and exits 0 like any recorded stop (a bad `--for` stops without an end, until the owner resumes).
  `--for` given more than once takes the longest (none that ends if one is not a duration), and `--reason` more than
  once records them together, each with a warning.
  `stop --status` only reads and refuses an unknown option with exit 2. [STOP.md](STOP.md)
- **stdio.** The MCP server started without a command (`leeway-mcp`, stdio) is the one exception: it ignores words it
  does not know, as before, so an MCP client config that passes extra arguments keeps starting it.

In 1.9.1 only `doctor`, `watch`, `try`, `scan`, `isolate`, `allowances`, `new` and `replay`, among others, checked
their options; the rest ignored an unknown one.

## Commands with codes of their own

| Command | Codes |
|---|---|
| `stop` | 0 stopped (recorded in the ledger), also when an option was mistyped or `--for` is not a duration: a warning on stderr names it. 1 the stop could not be written. Never 2. [STOP.md](STOP.md) |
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
`doctor` ignored an option it does not know: that changed after 1.9.0. In 1.9.1 `stop --for 2q` exited 2 without
stopping; since 1.14.0 it stops (without an end) and warns.
