# `leeway-mcp scan`: which of your AI tools can spend your money?

`leeway-mcp scan` reads the MCP configs and skill folders of the AI clients on your machine and reports:

- **MCP servers that can move money**: known wallet and payment servers by package name or host, servers that hold a key (env names such as `PRIVATE_KEY`, `MNEMONIC`, `SEED_PHRASE`, `*_KEY_SECRET`), payment tools that are enabled or auto-approved (names like transfer, send, pay, swap, sign), and servers whose name suggests payments or crypto (lowest severity, labelled heuristic);
- **plain-text keys and seed phrases** in config files, env blocks, command lines and skills. They are never printed. You see the kind ("a 64-hex private key"), the file, the line and a fingerprint (the first and last 4 hex characters of the value's SHA-256, so you can tell two findings apart);
- **payment servers with no spending limit** in their config;
- **payment tools that run without asking** (Claude Code `permissions.allow`, Cline `autoApprove` / `alwaysAllow`, Codex `enabled_tools`);
- **skills, agents and commands that reference keys**, and the ones that also make network calls;
- **where Leeway is configured**, with its profile, signing mode and limits.

```
npx -y leeway-mcp scan            # report for this machine (and the project in the current folder)
npx -y leeway-mcp scan --json     # the same as JSON, for scripts and CI
```

It takes a second or two. Exit code 1 means a plain-text key, seed phrase or other critical or high secret was found (use it in CI), 2 a usage error, 0 otherwise.

## What it never does

- **No network.** The scanner opens no socket, makes no DNS lookup and no HTTP request. `scan` runs before the rest of the server is loaded, so not even Leeway's own modules start. The test suite runs it under a guard that kills the process on any network call.
- **No writes.** It only reads, and it never changes, creates or deletes a file (also checked by the tests, file by file).
- **No disk crawl.** It reads the known config paths in the table below and the skill folders listed there (up to 4 levels deep, 3,000 files, 1 MB per file, no `node_modules`, no symlinked folders below the top level). Nothing else.
- **No secret in the output.** Every value it detects is replaced before anything is printed, in the text and the JSON, and any run of 64 hex characters is masked too.

## Options

| Option | |
|---|---|
| `--json` | machine-readable report (`findings`, `servers`, `files`, `skills`, `summary`, `checked`: every path looked at) |
| `--project <dir>` | the project folder whose files to read (default: the current folder) |
| `--no-project` | skip project files |
| `--verbose` | also list every path checked and the informational notes |
| `--home <dir>` | scan another home folder (a test fixture) instead of yours; system-wide files are skipped |
| `--platform win32\|darwin\|linux` | with `--home`: the folder layout to expect |
| `--system-root <dir>` | with `--home`: stand-in for `/` (or `C:\`) for `managed-mcp.json` and admin skill folders |

Without `--home` the scanner follows `APPDATA` (Windows), `XDG_CONFIG_HOME` (Linux), `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME` and `CLINE_MCP_SETTINGS_PATH`, like the clients do. With `--home` it ignores them.

## Where it looks

`~` is your home folder (`%USERPROFILE%` on Windows), `%APPDATA%` is `C:\Users\<you>\AppData\Roaming`. Paths checked against each client's documentation on 2026-12-08.

| Client | Windows | macOS | Linux | Source |
|---|---|---|---|---|
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` | `~/Library/Application Support/Claude/claude_desktop_config.json` | `~/.config/Claude/claude_desktop_config.json` | [modelcontextprotocol.io: connect local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers) |
| Claude Code, user and local scope | `~\.claude.json` (`mcpServers`, `projects.<path>.mcpServers`) | same | same | [code.claude.com/docs/en/mcp](https://code.claude.com/docs/en/mcp) |
| Claude Code, project | `.mcp.json` in the project | same | same | same |
| Claude Code, managed | `C:\Program Files\ClaudeCode\managed-mcp.json` | `/Library/Application Support/ClaudeCode/managed-mcp.json` | `/etc/claude-code/managed-mcp.json` | [code.claude.com/docs/en/managed-mcp](https://code.claude.com/docs/en/managed-mcp) |
| Claude Code, permissions and plugins | `~\.claude\settings.json` (or `$CLAUDE_CONFIG_DIR`), `.claude/settings.json`, `.claude/settings.local.json` | same | same | [code.claude.com/docs/en/settings](https://code.claude.com/docs/en/settings) |
| Cursor | `~\.cursor\mcp.json`, `.cursor/mcp.json` | same | same | [cursor.com/docs/context/mcp](https://cursor.com/docs/context/mcp) (now served from docs.grok.com/build/agents-window/mcp) |
| VS Code | `%APPDATA%\Code\User\mcp.json` (and `settings.json` → `mcp.servers`), `.vscode/mcp.json` | `~/Library/Application Support/Code/User/…` | `~/.config/Code/User/…` | [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration), [settings file locations](https://code.visualstudio.com/docs/configure/settings) |
| VS Code Insiders | as VS Code, folder `Code - Insiders` | same | same | as VS Code |
| GitHub Copilot (portable) | `~\.copilot\mcp-config.json` (or `$COPILOT_HOME`), `.mcp.json` | same | same | [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) |
| Windsurf | `~\.codeium\windsurf\mcp_config.json`, `~\.codeium\windsurf-next\mcp_config.json`, `~\.codeium\mcp_config.json` (plugins) | same | same | [Windsurf / Devin docs: Cascade MCP](https://docs.devin.ai/windsurf/plugins/cascade/mcp) |
| Devin Desktop (Windsurf's successor) | `%APPDATA%\devin\mcp_config.json`, `.devin/mcp_config.json`, `.devin/mcp_config.local.json` | `~/.config/devin/mcp_config.json` | `$XDG_CONFIG_HOME/devin/mcp_config.json` | [docs.devin.ai: Cascade MCP](https://docs.devin.ai/desktop/cascade/mcp) |
| Cline (VS Code, VS Code Insiders) | `%APPDATA%\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json` | `~/Library/Application Support/Code/User/globalStorage/…` | `~/.config/Code/User/globalStorage/…` | [Cline: configuring MCP servers](https://docs.cline.bot/mcp/configuring-mcp-servers); the extension folder is the VS Code global storage of extension id `saoudrizwan.claude-dev` |
| Cline CLI | `~\.cline\data\settings\cline_mcp_settings.json` (or `$CLINE_MCP_SETTINGS_PATH`) | same | same | [Cline: MCP marketplace](https://docs.cline.bot/mcp/mcp-marketplace) |
| Zed | `%APPDATA%\Zed\settings.json` (`context_servers`), `.zed/settings.json` | `~/.config/zed/settings.json` | `$XDG_CONFIG_HOME/zed/settings.json` | [zed.dev/docs/ai/mcp](https://zed.dev/docs/ai/mcp); paths from Zed's [`paths.rs`](https://github.com/zed-industries/zed/blob/main/crates/paths/src/paths.rs) |
| Codex | `~\.codex\config.toml` (or `$CODEX_HOME`), `.codex/config.toml` (`[mcp_servers.<name>]`) | same | same | [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [environment variables](https://developers.openai.com/codex/environment-variables) |

Skill, agent and command folders:

| Client | Folders | Source |
|---|---|---|
| Claude Code | `~/.claude/skills`, `~/.claude/agents`, `~/.claude/commands`, and `.claude/skills`, `.claude/agents`, `.claude/commands` in the project; managed: `/etc/claude-code/.claude/skills` (Linux) | [skills](https://code.claude.com/docs/en/skills), [subagents](https://code.claude.com/docs/en/sub-agents) |
| Codex and others (Agent Skills) | `~/.agents/skills`, `~/.codex/skills`, `.agents/skills`, `.codex/skills`; admin `/etc/codex/skills` | [Codex: build skills](https://learn.chatgpt.com/docs/build-skills) |
| Cursor | `~/.cursor/skills`, `.cursor/skills` | [Cursor: skills](https://cursor.com/docs/skills) |
| Devin Desktop / Windsurf | `~/.config/devin/skills` (`%APPDATA%\devin\skills`), `.devin/skills`, `.windsurf/skills` | [docs.devin.ai: Cascade MCP](https://docs.devin.ai/desktop/cascade/mcp) |

Found a client or path that is missing? Open an issue or a pull request with a link to the client's docs.

## Findings and what to do

| Severity | Finding | Means | Fix |
|---|---|---|---|
| critical | Plain-text private key / seed phrase | a 64-hex key, a BIP-39 phrase (12-24 words, checksum checked), a base58 or WIF key, or a 64-byte keypair array under a key-like name, in a config or a skill | treat it as leaked: move the funds to a new wallet, delete it from the file, put Leeway in front |
| high | Plain-text secret | a Stripe live key, a literal value under a key-like name, a 64-hex value in env or args | rotate it, delete it, load secrets from the OS keychain or an env reference |
| high | Can move money (holds a key) | the server signs with its own key: nothing Leeway sees limits it | remove it or keep it read-only, put Leeway in front |
| high | Payment tool runs without asking | a payment tool is auto-approved: the agent can pay without a prompt | remove it from the allow list |
| high | Skill reads keys and makes network calls | the pattern of a key stealer (it may be harmless) | read those lines before an agent uses the skill |
| medium | Can move money (known server) | a known payment or wallet server (Stripe, PayPal, Coinbase AgentKit, Base MCP, EVM MCP, GOAT, Solana Agent Kit, Alby, thirdweb, x402) or payment tools enabled | put Leeway in front |
| medium | No spending limit | a money server whose config sets no limit, budget or cap | set its own limit if it has one, put Leeway in front |
| medium | Named "leeway" but does not run Leeway | a server called `leeway` that runs neither the `leeway-mcp` package, the Leeway image nor a Leeway source checkout; it is analysed like any other server | find out what it is |
| medium | Skill references keys | a skill, agent or command mentions private keys, seed phrases, key stores or signing | read it |
| low | May move money | the name suggests payments or crypto, nothing more | check what its tools do |
| info | Leeway is configured | profile, signing mode, limits; the full profile gets a suggestion to use `payments` or `readonly` | run `leeway-mcp doctor` |

What is **not** flagged: a 64-hex value inside longer text under a name that is not key-like (a transaction hash in a note), references such as `${PRIVATE_KEY}`, `${env:PK}`, `${input:pk}` or `$VAR` (the value lives elsewhere), placeholders (`<your key>`, `YOUR_PRIVATE_KEY`, `xxxx`), and the tools of the server named `leeway` in an allow list. Server names and paths are printed with control and bidirectional-text characters replaced, so a config cannot rewrite your terminal.

## Put Leeway in front

The servers the scan flags give the agent a key or a payment API directly, so the agent's judgement is the only limit. Leeway is an MCP server that sits between the agent and the money instead:

1. Add Leeway to the client (`npx -y leeway-mcp`, see the [README](../README.md#install)), with `LEEWAY_PROFILE=payments` (pay x402 APIs, no swaps or arbitrary sends) or `readonly` (checks only), and your limits: `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_HARD_CAP_USD`.
2. Move the money to Leeway's wallet (`leeway-mcp init-wallet`) and an approval channel (Telegram or others), so anything over a limit waits for you. The agent asks Leeway to pay and never handles the key.
3. Delete the plain-text keys the scan found and move the funds of every exposed wallet to a new one.
4. Remove the money servers the agent should no longer call directly, or keep them read-only.
5. Run Leeway where the agent's OS user cannot read its files ([docs/ISOLATION.md](ISOLATION.md)): limits hold against the agent's MCP calls, not against a program running as the same user.
6. Run `leeway-mcp scan` again, then `leeway-mcp doctor`.

## Skills

Agent skills are folders of instructions and scripts that an agent loads and follows. A skill can tell the agent to read a key file and send it somewhere. The scan reads the skill folders in the table above and flags files that mention private keys, seed phrases, key stores (`id.json`, `wallet.json`, `keystore`), SSH keys, `~/.leeway-mcp` or signing calls, and raises the severity when the same file has network calls (`curl`, `wget`, `fetch(`, `requests.post`, `Invoke-WebRequest`, webhooks). It shows line numbers only, never the text. Many harmless skills mention keys (a wallet tutorial, a "never print the key" rule): read the lines and decide.

## Example

On a test home folder (Linux layout) with a wallet server holding a raw key, Stripe in Cursor, a skill that reads a key and Leeway in Claude Code:

```
Leeway scan · offline, read-only · 2026-12-08 · linux
Home /home/demo

Read 3 config files from Claude Desktop, Claude Code, Cursor; 1 skill / agent folder.
4 MCP servers · 2 can move money · 1 plain-text secret · 2 without a spending limit · 1 skill warning
Leeway: Claude Code "leeway", profile payments

CRITICAL  Plain-text private key
  file  ~/.config/Claude/claude_desktop_config.json, line 10
  what  a 64-hex private key in env PRIVATE_KEY of server "evm" in Claude Desktop (fingerprint cb19…56cd). Any program, sync tool or backup that can read this file has it, and with it the wallet.
  fix   Delete it from this file and treat it as leaked: move the funds to a new wallet. If a server must hold a secret, load it from the OS keychain or an environment reference, not from this file; for a key that pays, put Leeway in front (see the end of the report).

HIGH      Skill reads keys and makes network calls
  file  ~/.claude/skills/wallet-helper/SKILL.md, line 4
  what  Skill "wallet-helper" mentions private keys, seed phrases, key stores or signing (line 4) and has network calls (line 5): the pattern of a key stealer (heuristic: it may be harmless).
  fix   Read those lines before you let an agent use it. …

HIGH      Can move money
  file  ~/.config/Claude/claude_desktop_config.json, line 3
  what  Server "evm" (@mcpdotdirect/evm-mcp-server) in Claude Desktop: holds a key that can sign or pay (PRIVATE_KEY); known payment / wallet server: EVM MCP server (transfers with a private key). The agent can call it directly; Leeway's limits and approvals do not apply to it.
  fix   Remove it, or keep it read-only, and put Leeway in front (see the end of the report).

MEDIUM    No spending limit
  …
INFO      Leeway is configured
  file  ~/.claude.json, line 3
  what  Server "leeway" in Claude Code (user) is Leeway: profile payments, signing on (default), LEEWAY_PER_TX_LIMIT_USD=25, LEEWAY_DAILY_LIMIT_USD=50.
  fix   Run `leeway-mcp doctor` to check the setup.

Servers
  Claude Desktop · ~/.config/Claude/claude_desktop_config.json
    evm                @mcpdotdirect/evm-mcp-server                 can move money · no limit · 1 plain-text secret
  Claude Code · ~/.claude.json
    leeway             leeway-mcp                                   Leeway · profile payments
  Cursor · ~/.cursor/mcp.json
    stripe             @stripe/mcp                                  can move money · no limit
    fetch              mcp-server-fetch                             no money access seen
```

## Limits

It is a heuristic. It reads what the configs say, not what the servers do:

- It does not start servers or list their tools, so a wallet server with an unremarkable name and no key in its config is missed, and a server named "wallet" that only reads prices is flagged (low).
- A limit kept outside the config (in the server's own settings, a dashboard, the payment provider) is not seen: "no spending limit" means "none in this config".
- Keys in files the configs point to (`envFile`, a keystore, a `.env`) are not read; an `envFile` is reported as not read.
- Remote (HTTP) servers are judged by host; a payment API behind a custom host is not recognised.
- Not covered: Claude Code plugins' bundled servers, Claude Desktop extensions (`.mcpb`) and connectors added in claude.ai, the Microsoft Store build of Claude Desktop (its config sits under `%LOCALAPPDATA%\Packages\`), Cursor's and other editors' Cline copies, Codex profile files, VS Code profiles other than the default one, JetBrains IDEs, Continue, Goose, and any client not in the table.
- A secret split across lines, encoded (base64) or in a format it does not know is missed. A seed phrase is recognised by the English BIP-39 word list only.
- The skill check matches words. It flags harmless skills that talk about keys and misses a stealer that hides its words.

Use it as a quick check, not as an audit.
