# Claude Code plugin: design notes

Status: built on `feat/claude-plugin`. Nothing is published or submitted. Roadmap items: "Claude plugin" and "Directories" under Distribution.

## Sources

Every page was fetched on **2026-12-05**. The Claude Code and claude.com pages show no last-updated date, so the fetch date is the reference.

| # | Page | Used for |
|---|---|---|
| 1 | [Plugin manifest reference](https://code.claude.com/docs/en/plugins-reference) | `plugin.json` fields, path rules, the standard layout, `claude plugin validate`, reserved plugin names, `${CLAUDE_PLUGIN_ROOT}` |
| 2 | [Marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md) | `.claude-plugin/marketplace.json`: required `name`, `owner`, `plugins`; plugin entry `name` + `source`; relative `./` sources; reserved marketplace names |
| 3 | [Add components to a plugin](https://code.claude.com/docs/en/plugins/components.md) | skills vs commands, `.mcp.json`, tool names `mcp__plugin_<plugin>_<server>__<tool>`, hooks |
| 4 | [Skills](https://code.claude.com/docs/en/skills.md) | `SKILL.md` front matter (`name`, `description`, `when_to_use`, `disable-model-invocation`, `argument-hint`, `allowed-tools`), command names of plugin skills |
| 5 | [Publish and distribute a plugin](https://code.claude.com/docs/en/plugins/publish.md) | own GitHub marketplace, the user install commands, the route to Anthropic's directory |
| 6 | [Plugin pre-submission checklist](https://claude.com/docs/plugins/pre-submission-checklist) | the directory portal's checks |
| 7 | [Anthropic Software Directory Policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy), page dated October 27, 2026 | what the directory accepts |
| 8 | [MCP Registry quickstart](https://modelcontextprotocol.io/registry/quickstart) and [authentication](https://modelcontextprotocol.io/registry/authentication) | `server.json` schema `2025-12-11`, `mcp-publisher`, org namespaces |

Local tool: Claude Code **2.1.328** (`claude plugin validate`, `claude plugin marketplace add`, `claude plugin install`).

## What the docs require, and what we did

**Layout** [1][3]. The manifest goes in `.claude-plugin/plugin.json` under the plugin root. Everything else sits at the plugin root: `skills/<name>/SKILL.md`, `.mcp.json`, `hooks/hooks.json`. Only `name` is required, and `--strict` validation warns without `version`, `description` and `author`.

**Marketplace** [2][5]. A git repository with `.claude-plugin/marketplace.json` at its root is a marketplace, with no submission form. Relative plugin sources must start with `./` and resolve from the marketplace root, and they work when the marketplace is added from GitHub or git. We use the repository root as the marketplace and `./claude-plugin` as the plugin source, so the plugin lives next to the server it runs:

```
.claude-plugin/marketplace.json        marketplace "leeway-mcp", one plugin "leeway" -> ./claude-plugin
claude-plugin/
  .claude-plugin/plugin.json           name, displayName, version 0.9.1, author, license MIT, icon, URLs, network.hosts
  .mcp.json                            the MCP server
  icon.png                             512x512 (same file as server/mcpb/icon.png)
  README.md                            what the plugin runs, sends and stores (the directory reads it)
  skills/check-before-you-pay/SKILL.md
  skills/leeway-status/SKILL.md
  skills/leeway-policy/SKILL.md
```

The marketplace name `leeway-mcp` avoids the reserved names [2]. The plugin name `leeway` avoids the reserved words `claude`, `anthropic` and `official` [1][6].

**MCP server** [1][3]. `.mcp.json` at the plugin root uses the same shape as a project `.mcp.json`. The server shows in `/mcp` as `plugin:leeway:leeway`, and its tools are named `mcp__plugin_leeway_leeway__<tool>`. Ours:

```json
{ "command": "npx", "args": ["-y", "leeway-mcp@latest"],
  "env": { "LEEWAY_PROFILE": "readonly", "LEEWAY_EXECUTION": "off", "LEEWAY_DAILY_LIMIT_USD": "50", "LEEWAY_PER_TX_LIMIT_USD": "25" } }
```

This is the env of the README's one-click installs, and `test/claude-plugin.js` compares the two. With `LEEWAY_PROFILE=readonly`, the server lists 25 tools and no signing tool. With `LEEWAY_EXECUTION=off`, every signing path is off as well. The plugin sets both in the server's environment, which `~/.leeway-mcp/config.env` cannot override (`src/configfile.js`: env always wins, and an untrusted file can only tighten).

**Skills, not commands** [3][4]. The docs call `commands/` the older format and say new work should use skills. A plugin skill runs as `/<plugin>:<name>`, and the bare `/<name>` also works when no other command has that name. So the skill folders are named `leeway-status` and `leeway-policy`: users type `/leeway-status` or `/leeway:leeway-status`. A folder named `status` would collide with the built-in `/status`. Both of them set `disable-model-invocation: true`, so only the user starts them. `check-before-you-pay` stays model-invocable, which is the point of it: Claude loads it when a request matches its description.

**No hooks, no pre-approval.** The plugin ships no `hooks/`, sets no `hooks` key, and no skill sets `allowed-tools`. Leeway's own approvals (owner key, Telegram, CLI) are outside Claude Code entirely, so nothing in the plugin can approve a spend. The test fails if a hook, `bin/`, `allowed-tools` or a loosening env key (agent key, execution chains, allowlists, `LEEWAY_TOOLS`, `LEEWAY_CONFIG` and so on) appears.

**Install** [5]. In a session: `/plugin marketplace add Leeway-mcp/Leeway-mcp`, then `/plugin install leeway@leeway-mcp`. Since v2.1.275, `/plugin install leeway --marketplace Leeway-mcp/Leeway-mcp` does both. From a shell: `claude plugin marketplace add Leeway-mcp/Leeway-mcp` and `claude plugin install leeway@leeway-mcp`. The repository is large (site, extension, creatives), so `--sparse .claude-plugin claude-plugin` limits the clone to what the plugin needs [2]. Users get updates with `claude plugin update leeway@leeway-mcp`. Because `version` is set, a release must bump it; the test keeps it equal to `server/package.json`.

## Anthropic's directory

The route to claude.ai, Cowork and Claude Code users is the developer portal at [claude.ai/directory/manage](https://claude.ai/directory/manage). It needs a paid claude.ai plan [5]. Two findings matter before anyone submits:

1. **The policy does not generally allow crypto software.** Section 4A of the directory policy [7] lists "Software that transfers money or other financial assets", software that "executes financial transactions autonomously on behalf of users, without human-in-the-loop safeguards", and says "We do not generally allow cryptocurrency software in our directory". Section 4 lets Anthropic make exceptions in writing. The plugin as built is read-only and its skill only checks, but the server it runs can sign once the owner configures it. **Recommendation: do not submit to the directory unless Anthropic first agrees in writing.** Distribute through our own GitHub marketplace.
2. **The portal blocks unpinned launchers** [6]: "Pin every package that a launcher runs to an exact version, such as `npx <package>@1.2.3` ... not a range or `@latest`" (finding **Unpinned npx launcher**, Blocks). Even a pinned `npx` package is held for a reviewer (**Runs a pinned npx or uvx package**). Our marketplace plugin runs `leeway-mcp@latest` by design, so users always get the newest release, which includes security fixes. A directory submission would need `.mcp.json` changed to `leeway-mcp@<exact version>`, and every release would then need a new plugin version.

Other directory rules the plugin already meets [6]: a README of at least 40 words in the plugin folder, `license` in `plugin.json`, `description`/`author`/`version` set, only text files and one PNG, no file over 256 KiB, no `.npmrc`, no `package.json` or lockfile, no symlinks, and no credentials. `icon`, `documentationUrl`, `supportUrl` and `privacyPolicyUrl` are the directory listing fields; Claude Code ignores them at load time [1]. The policy also asks for three working example prompts, a test account and a support contact [7], which a submission would have to supply.

## Validation run (2026-12-05, Claude Code 2.1.328)

All runs used an isolated HOME and `CLAUDE_CONFIG_DIR` under `D:\leeway-tmp\plugin\home`; the real `~/.claude` was not touched.

- `claude plugin validate --strict ./claude-plugin`: passed, no warnings. It lists the server `leeway stdio npx ["-y","leeway-mcp@latest"]` and the skills `leeway:check-before-you-pay`, `leeway:leeway-policy` and `leeway:leeway-status`.
- `claude plugin validate --strict --profile directory ./claude-plugin`: passed. The CLI runs only a subset of the portal's checks, and it does not report the unpinned launcher that the portal blocks.
- `claude plugin validate --strict .` (the marketplace): passed.
- `claude plugin marketplace add <worktree>`, then `claude plugin install leeway@leeway-mcp`: installed and enabled, version 0.9.1. `claude mcp list` showed `plugin:leeway:leeway ... ✔ Connected` once the npx cache was warm. The first run timed out at 30 s while npx downloaded the package, and the next run connected.
- The same server code (worktree `server/src/index.js`, which is 0.9.1) with the plugin's env listed 24 tools. `my_budget`, `spending_report`, `verify_ledger`, `radar_alerts`, `list_sessions`, `list_intents`, `policy_explain` and `policy_check` all answered. `wallet_info`, `send_transaction`, `x402_pay` and `approval_status` were not listed.
- `server/test/claude-plugin.js` (in `npm test`) checks the manifests offline on every run.

## Open points

- The install commands work only once this branch is on the repository's default branch on GitHub.
- First-run latency: `npx` downloads the package on the first start. If `/mcp` shows the server as failed right after install, reconnect it from `/mcp`.
- An agent with a shell could still run `npx leeway-mcp` itself with other settings. The plugin does not change that; process isolation is covered in [docs/ISOLATION.md](../ISOLATION.md).
