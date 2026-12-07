# Claude Code plugin: design notes

Status: 1.0 shipped on `main` (plugin version 1.0.2); 1.1.0 (this refresh) is on `feat/claude-plugin-refresh`. Nothing is submitted to Anthropic's directory. Roadmap items: "Claude plugin" and "Directories" under Distribution.

## Sources

Pages 1-5 and 9 were read again on **2026-12-07** for the 1.1.0 refresh; 6-8 were read on 2026-12-05. The Claude Code and claude.com pages show no last-updated date, so the fetch date is the reference.

| # | Page | Used for |
|---|---|---|
| 1 | [Plugin manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference.md) (the old `plugins-reference` URL serves the same page) | `plugin.json` fields, path rules, the standard layout, `claude plugin validate`, reserved plugin names, `${CLAUDE_PLUGIN_ROOT}`, the hooks file shape |
| 2 | [Marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md) | `.claude-plugin/marketplace.json`: required `name`, `owner`, `plugins`; plugin entry `name` + `source`; relative `./` sources; reserved marketplace names |
| 3 | [Add components to a plugin](https://code.claude.com/docs/en/plugins/components.md) | skills vs commands, `.mcp.json`, tool names `mcp__plugin_<plugin>_<server>__<tool>`, hooks |
| 4 | [Skills](https://code.claude.com/docs/en/skills.md) | `SKILL.md` front matter (`name`, `description`, `when_to_use`, `disable-model-invocation`, `argument-hint`, `allowed-tools`, `disallowed-tools`, `context`, `hooks`, `paths` and others), the 1,536-character listing limit, `$ARGUMENTS`, the `` !`command` `` shell injection, command names of plugin skills, `commands/` merged into skills |
| 5 | [Publish and distribute a plugin](https://code.claude.com/docs/en/plugins/publish.md) | own GitHub marketplace, the user install commands, the route to Anthropic's directory |
| 6 | [Plugin pre-submission checklist](https://claude.com/docs/plugins/pre-submission-checklist) | the directory portal's checks |
| 7 | [Anthropic Software Directory Policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy), page dated October 27, 2026 | what the directory accepts |
| 9 | [Hooks reference](https://code.claude.com/docs/en/hooks.md) | PreToolUse matcher syntax (a JavaScript regex for anything beyond plain names and `\|`), `systemMessage` (a warning shown to the user), leaving out `permissionDecision` keeps the normal permission flow, exit code 2 blocks, shell form and exec form, `timeout` |
| 8 | [MCP Registry quickstart](https://modelcontextprotocol.io/registry/quickstart) and [authentication](https://modelcontextprotocol.io/registry/authentication) | `server.json` schema `2025-12-11`, `mcp-publisher`, org namespaces |

Local tool: Claude Code **2.1.328** (`claude plugin validate`, `claude plugin marketplace add`, `claude plugin install`).

## What the docs require, and what we did

**Layout** [1][3]. The manifest goes in `.claude-plugin/plugin.json` under the plugin root. Everything else sits at the plugin root: `skills/<name>/SKILL.md`, `.mcp.json`, `hooks/hooks.json`. Only `name` is required, and `--strict` validation warns without `version`, `description` and `author`.

**Marketplace** [2][5]. A git repository with `.claude-plugin/marketplace.json` at its root is a marketplace, with no submission form. Relative plugin sources must start with `./` and resolve from the marketplace root, and they work when the marketplace is added from GitHub or git. We use the repository root as the marketplace and `./claude-plugin` as the plugin source, so the plugin lives next to the server it runs:

```
.claude-plugin/marketplace.json        marketplace "leeway-mcp", one plugin "leeway" -> ./claude-plugin
claude-plugin/
  .claude-plugin/plugin.json           name, displayName, version 1.1.0, author, license MIT, icon, URLs, network.hosts
  .mcp.json                            the MCP server
  hooks/hooks.json                     one warn-only PreToolUse hook (1.1.0)
  icon.png                             512x512 (same file as server/mcpb/icon.png)
  README.md                            what the plugin runs, sends and stores (the directory reads it), changelog
  skills/check-before-you-pay/SKILL.md model-invoked
  skills/explain-refusal/SKILL.md      model-invoked (1.1.0)
  skills/policy-from-goal/SKILL.md     model-invoked (1.1.0)
  skills/leeway-status/SKILL.md        user-typed
  skills/leeway-policy/SKILL.md        user-typed
  skills/leeway-ledger/SKILL.md        user-typed (1.1.0)
  skills/leeway-guard-check/SKILL.md   user-typed (1.1.0)
```

The marketplace name `leeway-mcp` avoids the reserved names [2]. That list grew by 2026-12-07 (`life-sciences`, `knowledge-work-plugins`, `claude-for-legal`, `healthcare`, `claude-plugin-test`, JavaScript object member names, other spellings of a reserved name, and the `<owner>-<repo>` download folder of a registered GitHub marketplace, here `Leeway-mcp-Leeway-mcp`); the test carries it. The plugin name `leeway` avoids the names that pass as Anthropic's own (the `claude-`, `anthropic-`, `anthropics-` and `cc-plugin-` prefixes, `claude-code`, `claude-mods`, `official` beside `claude`) [1][6].

**MCP server** [1][3]. `.mcp.json` at the plugin root uses the same shape as a project `.mcp.json`. The server shows in `/mcp` as `plugin:leeway:leeway`, and its tools are named `mcp__plugin_leeway_leeway__<tool>`. Ours:

```json
{ "command": "npx", "args": ["-y", "leeway-mcp@1.0.2"],
  "env": { "LEEWAY_PROFILE": "readonly", "LEEWAY_EXECUTION": "off", "LEEWAY_DAILY_LIMIT_USD": "50", "LEEWAY_PER_TX_LIMIT_USD": "25" } }
```

This is the env of the README's one-click installs, and `test/claude-plugin.js` compares the two. With `LEEWAY_PROFILE=readonly`, the server lists 26 tools and no signing tool. With `LEEWAY_EXECUTION=off`, every signing path is off as well. The plugin sets both in the server's environment, which `~/.leeway-mcp/config.env` cannot override (`src/configfile.js`: env always wins, and an untrusted file can only tighten).

**Skills, not commands** [3][4]. The docs (2026-12-07) still call `commands/` the older format, say custom commands have been merged into skills, and say new work should use skills. So the 1.1.0 commands `/leeway-ledger` and `/leeway-guard-check` are skills with `disable-model-invocation: true`, like `/leeway-status` and `/leeway-policy`. A plugin skill runs as `/<plugin>:<name>`, and the bare `/<name>` also works when no other command has that name. So the skill folders are named `leeway-status` and `leeway-policy`: users type `/leeway-status` or `/leeway:leeway-status`. A folder named `status` would collide with the built-in `/status`. The four commands set `disable-model-invocation: true`, so only the user starts them. `check-before-you-pay`, `explain-refusal` and `policy-from-goal` stay model-invocable, which is the point of them: Claude loads one when a request or a tool result matches its description. No skill uses `` !`command` `` (it runs a shell command when the skill loads), `context: fork`, `hooks` or `allowed-tools`, and every `description` plus `when_to_use` stays under the 1,536-character listing limit [4]. The test checks all of it.

**What 1.1.0 adds, and what it does not.** Everything new reads; nothing can approve or spend.

- `explain-refusal` maps each reason a Leeway tool returns (hard cap, denylist, screening, allowlist, policy-file rule, per-transaction and daily limits, velocity, owner rule, unavailable reputation, radar pause, rewound ledger, simulation verdicts) to what it means and what the owner can do: approve or deny that one request in Telegram, a decision link or `leeway-mcp approve|deny <id>`; a grant or budget session the owner creates; or the setting that decided, named without recommending a value. It says which refusals no approval overrides, and lists the ways past a decision it must never suggest (splitting, another recipient, route, chain or wallet, waiting out the daily reset). It uses `approval_status` only if the profile lists it (`readonly` does not).
- `policy-from-goal` writes a draft `leeway.policy.json` and fixture cases. Its condition table is the engine's `WHEN_KEYS`, chain names and action types (the test compares them), its worked example passes `parsePolicy` with no warnings, and its cases pass through the same fixture path as `leeway-mcp policy test`. It says what a policy file cannot express: there is no negation, so "only these hosts" is `LEEWAY_ALLOWLIST` (exact entries; `policy.js` compares with `includes`) with `LEEWAY_MICRO_ALLOWANCE_USD=0`, in the client config. The owner runs `policy check`, `policy test` and `policy replay` and applies the file; the skill never sets `LEEWAY_POLICY_FILE` or edits a config.
- `/leeway-ledger` runs `verify_ledger` first, then `spend_report` (by day and by counterparty), one capped `ledger_export` (JSON, spends only, 100 rows, no paging past the 6-a-minute limit) and `spending_report`. It prints no key material, tokens, signatures or raw export.
- `/leeway-guard-check` sends pasted calldata through `simulate_tx`, `check_address`, `scan_token` and `policy_explain`. No MCP tool simulates an EIP-712 signature, so for typed data Claude classifies it the way `classifyTypedData` in `src/firewall.js` does (Permit2 by its canonical address or domain name, EIP-2612 and DAI permits, EIP-3009, marketplace orders, otherwise unknown) and says that part is its own reading; the address, token and policy checks are Leeway's. The answer opens by saying it is informational: nothing was signed or approved.

**One hook, warn-only** [1][9]. 1.0 had no hooks. 1.1.0 adds `hooks/hooks.json` with one PreToolUse entry. Its matcher, a JavaScript regex, catches payment-like tool names on every MCP server except this plugin's own (pay, payment, paid, tip, checkout, purchase, buy, place or create order, x402, transfer, swap, withdraw, deposit, bridge, mint, send + transaction/raw transaction/calls/user operation/token/funds and similar, sign alone or + transaction/typed data/message/permit/authorization, approve (not pull requests, merges or reviews), permit, increase allowance, and `execute` as a whole tool name; snake, kebab, camel or upper case). That covers the raw wallet RPC and signing verbs (`eth_sendTransaction`, `eth_sendRawTransaction`, `eth_signTransaction`, `eth_signTypedData_v4`, `personal_sign`, `wallet_sendCalls`, `signMessage`). It skips only `mcp__plugin_leeway_leeway__*`: since red team AC-K2 a server the user named `leeway` is warned on too, because the plugin cannot tell whether it is a Leeway server with the owner's limits, and the message says so. Read tools are skipped: a name that starts with a read verb (list, get, read, search, fetch, query, describe, retrieve, show, find, view, check, quote, estimate, simulate, preview) unless it ends in pay or paid (`get_paid`, `preview_and_pay` warn), and a two-word `<thing>_quote|status|history|estimate` name (`swap_quote`, `payment_status`); `pay_with_quote` and `payStatusThenPay` still warn. `sign_in`, `sign_up`, `execute_sql` and `approve_pull_request` stay quiet. Its command is shell form and only `echo`es a fixed `{"systemMessage": ...}` in ASCII with no quotes or variables, so `sh`, Git Bash and PowerShell print the same JSON (checked in sh and Windows PowerShell 5.1). The docs say `systemMessage` is shown to the user, and that a PreToolUse hook that exits 0 without a `permissionDecision` leaves the call to the normal permission flow [9]. It sets no `permissionDecision`, never exits 2, has no `onFailure: "block"` and a 5-second timeout, so it can neither approve nor block. A blocking hook would be one more thing for users to fight, and an allowing one would pre-approve tools, which this plugin never does. The test runs the matcher over 49 names it must warn on (the red team PoC list included) and 34 it must not (this plugin's own tools, `send_message`, `approve_pull_request`, `send_payload`, `list_payments`, `get_swap_quote`, `payment_status`, `execute_sql`, `sign_in`, `eth_call` and others).

**No pre-approval.** No skill sets `allowed-tools`, and the plugin sets no permission rules. Leeway's own approvals (owner key, Telegram, CLI) are outside Claude Code entirely, so nothing in the plugin can approve a spend. The test fails if `bin/`, `commands/`, `agents/`, `monitors/`, `allowed-tools`, a second hook or a hook output other than `systemMessage`, or a loosening env key (agent key, execution chains, allowlists, `LEEWAY_TOOLS`, `LEEWAY_CONFIG` and so on) appears. It also reads every skill sentence by sentence: a sentence that mentions a way past a decision (split, raise, bypass, another wallet, `LEEWAY_EXECUTION=on` and so on) must also say not to, and a sentence about approving must put the approval with the owner.

**Install** [5]. In a session: `/plugin marketplace add Leeway-mcp/Leeway-mcp`, then `/plugin install leeway@leeway-mcp`. Since v2.1.275, `/plugin install leeway --marketplace Leeway-mcp/Leeway-mcp` does both. From a shell: `claude plugin marketplace add Leeway-mcp/Leeway-mcp` and `claude plugin install leeway@leeway-mcp`, or since v2.1.292 `claude plugin install leeway --marketplace Leeway-mcp/Leeway-mcp` [5]. The repository is large (site, extension, creatives), so `--sparse .claude-plugin claude-plugin` limits the clone to what the plugin needs [2]. Users get updates with `claude plugin update leeway@leeway-mcp`; auto-update is off by default for a third-party marketplace [5]. Because `version` is set, users see a change only when it is bumped [1][5]. Until 1.0.2 the test kept it equal to `server/package.json`. From 1.1.0 the plugin has its own version (plain semver, changelog in `claude-plugin/README.md`), because the plugin changes without a server release, and the server it starts is a pinned release (see the directory section, point 2). The marketplace entry sets no `version` (plugin.json would win, and validate warns) [2].

## Anthropic's directory

The route to claude.ai, Cowork and Claude Code users is the developer portal at [claude.ai/directory/manage](https://claude.ai/directory/manage). It needs a paid claude.ai plan [5]. Two findings matter before anyone submits:

1. **The policy does not generally allow crypto software.** Section 4A of the directory policy [7] lists "Software that transfers money or other financial assets", software that "executes financial transactions autonomously on behalf of users, without human-in-the-loop safeguards", and says "We do not generally allow cryptocurrency software in our directory". Section 4 lets Anthropic make exceptions in writing. The plugin as built is read-only and its skill only checks, but the server it runs can sign once the owner configures it. **Recommendation: do not submit to the directory unless Anthropic first agrees in writing.** Distribute through our own GitHub marketplace.
2. **The portal blocks unpinned launchers** [6]: "Pin every package that a launcher runs to an exact version, such as `npx <package>@1.2.3` ... not a range or `@latest`" (finding **Unpinned npx launcher**, Blocks). Even a pinned `npx` package is held for a reviewer (**Runs a pinned npx or uvx package**). Up to 1.0.2 our marketplace plugin ran `leeway-mcp@latest`. Since 1.1.0 (red team AC-K3) `.mcp.json` pins an exact released version, `leeway-mcp@1.0.2`, so users run what the plugin was checked against, and a bad future npm version does not reach them unasked. The cost: security fixes arrive with the next plugin version, so every server release is followed by a plugin release that moves the pin (docs/MAINTAINERS.md, release step 5; only after the npm publish, because the marketplace serves `main`). The test requires an exact version between a documented minimum (1.0.2) and `server/package.json`. A pinned launcher is still held for a reviewer in the directory portal.

Other directory rules the plugin already meets [6]: a README of at least 40 words in the plugin folder, `license` in `plugin.json`, `description`/`author`/`version` set, only text files and one PNG, no file over 256 KiB, no `.npmrc`, no `package.json` or lockfile, no symlinks, and no credentials. `icon`, `documentationUrl`, `supportUrl` and `privacyPolicyUrl` are the directory listing fields; Claude Code ignores them at load time [1]. The policy also asks for three working example prompts, a test account and a support contact [7], which a submission would have to supply.

## Validation run (2026-12-05, Claude Code 2.1.328)

All runs used an isolated HOME and `CLAUDE_CONFIG_DIR` under `D:\leeway-tmp\plugin\home`; the real `~/.claude` was not touched.

- `claude plugin validate --strict ./claude-plugin`: passed, no warnings. It lists the server `leeway stdio npx ["-y","leeway-mcp@latest"]` and the skills `leeway:check-before-you-pay`, `leeway:leeway-policy` and `leeway:leeway-status`.
- `claude plugin validate --strict --profile directory ./claude-plugin`: passed. The CLI runs only a subset of the portal's checks, and it does not report the unpinned launcher that the portal blocks.
- `claude plugin validate --strict .` (the marketplace): passed.
- `claude plugin marketplace add <worktree>`, then `claude plugin install leeway@leeway-mcp`: installed and enabled, version 0.9.1. `claude mcp list` showed `plugin:leeway:leeway ... ✔ Connected` once the npx cache was warm. The first run timed out at 30 s while npx downloaded the package, and the next run connected.
- The same server code (worktree `server/src/index.js`, which is 0.9.1) with the plugin's env listed 24 tools. `my_budget`, `spending_report`, `verify_ledger`, `radar_alerts`, `list_sessions`, `list_intents`, `policy_explain` and `policy_check` all answered. `wallet_info`, `send_transaction`, `x402_pay` and `approval_status` were not listed.
- `server/test/claude-plugin.js` (in `npm test`) checks the manifests offline on every run.

## Validation run (2026-12-07, Claude Code 2.1.328, plugin 1.1.0)

With `HOME`, `USERPROFILE` and `CLAUDE_CONFIG_DIR` under `D:\leeway-tmp\plugin2`; nothing was installed.

- `claude plugin validate --strict ./claude-plugin`: passed. It lists the hook (`PreToolUse` with the matcher and the echo command), the server, and the skills `leeway:check-before-you-pay`, `leeway:explain-refusal`, `leeway:leeway-guard-check`, `leeway:leeway-ledger`, `leeway:leeway-policy`, `leeway:leeway-status` and `leeway:policy-from-goal`. Its directory subset found nothing to report.
- `claude plugin validate --strict .` (the marketplace): passed.
- Not run: `claude plugin install` and a live session. How the hook's `systemMessage` shows and how the skills behave in a session still need a hands-on check before release.

## Open points

- The install commands work only once this branch is on the repository's default branch on GitHub.
- First-run latency: `npx` downloads the package on the first start. If `/mcp` shows the server as failed right after install, reconnect it from `/mcp`.
- An agent with a shell could still run `npx leeway-mcp` itself with other settings. The plugin does not change that; process isolation is covered in [docs/ISOLATION.md](../ISOLATION.md).
