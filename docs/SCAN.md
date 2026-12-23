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

It takes a second or two. Exit code 1 means a plain-text key, seed phrase or other critical or high secret was found, 2 a usage error, 0 otherwise. A config or skill file that exists but could not be read (too large, no permission) is named in the report without `--verbose`, and the report says it is incomplete (JSON `summary.complete: false`).

For a repository and CI (pull request checks, SARIF for GitHub code scanning, a GitHub Action), see [Repositories and CI: `scan --repo`](#repositories-and-ci-scan---repo).

## What it never does

- **No network.** The scanner opens no socket, makes no DNS lookup and no HTTP request. `scan` runs before the rest of the server is loaded, so not even Leeway's own modules start. The test suite runs it under a guard that kills the process on any network call. It never opens a network path a config names (a UNC path `\\host\share\…` or `//host/share/…`, or a `\\?\`, `\\.\` or `\??\` path): on Windows opening one connects to that host and sends your credentials. Such a path is listed as "Path not checked (network path)" (and `scan --suggest` prints "not checked (network path)" for a gateway's upstreams file there); a server started from one is treated as another server, never as Leeway. **Links are never resolved by the OS:** a symlinked config, skill folder or skill file is followed (dotfile managers link them), but only hop by hop: every part of the path is lstat-ed from the home or project folder down and each link is read itself, never stat-ed or resolved, so a link that leads to a network path, directly or through a linked folder on the way, is not followed and is listed as "Path not checked (network path)" (the scan is then incomplete). The same holds for the `package.json` of a `node <dir>/src/index.js` server. A drive letter mapped to a network share (`Z:`) looks like a local disk to the scan and is not told apart: a link to `Z:\…` is followed (it reaches only a share you mapped yourself).
- **No writes.** It only reads, and it never changes, creates or deletes a file (also checked by the tests, file by file). The one exception is the SARIF file you name with `scan --repo --sarif <file>`.
- **No disk crawl.** It reads the known config paths in the table below and the skill folders listed there (up to 4 levels deep, 3,000 files, 1 MB per file, no `node_modules`, no symlinked folders below the top level), plus two files a config can name on this machine's own disks: the `package.json` next to a `node <dir>/src/index.js` server (to tell a Leeway source checkout), and with `--suggest` the upstreams file a `leeway-mcp gateway` entry names. It also looks whether Leeway's own agent key file `~/.leeway-mcp/agent-key.json` is there (an lstat, hop by hop like a config path; the file is never opened: [LW406](#lw406)). Nothing else.
- **No secret in the output.** Every value it detects is replaced before anything is printed, in the text and the JSON, and any run of 64 hex characters is masked too. The JSON (and SARIF) reports are redacted value by value before they are serialized, so a secret that happens to equal a piece of JSON cannot break the document.
- **No npm package.** `scan` loads Node built-ins only (the BIP-39 word list is embedded), never a dependency of leeway-mcp; the test suite checks every module it imports.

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
| `--suggest` | print the config change that puts Leeway in front, as a diff, instead of the report ([below](#suggest-the-change-scan---suggest)); never writes |
| `--profile readonly\|payments` | with `--suggest`: the profile of the suggested Leeway entry (default `readonly`) |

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
| critical | Plain-text private key / seed phrase | a 64-hex key, a base58 or WIF key, or a 64-byte keypair array under a key-like name; a BIP-39 phrase (12, 15, 18, 21 or 24 words, checksum checked) under a key-like name, or in text as a whole run of words with a word such as mnemonic, seed or recovery on its line or the line before (or 24 words) | treat it as leaked: move the funds to a new wallet, delete it from the file, put Leeway in front. `LEEWAY_AGENT_KEY` in a Leeway entry: keep the agent key in the OS keystore instead ([KEYSTORE.md](KEYSTORE.md)) |
| critical / high | Leeway lets the agent approve its own spends ([LW404](#lw404)) | a Leeway entry sets `LEEWAY_UNKEYED_OWNER=agent-can-approve` without an owner key pinned by `LEEWAY_OWNER_PUBKEY`: anything running as Leeway's OS user, the agent included, can approve and grant. Critical when signing is on and `LEEWAY_EXECUTION_CHAINS` names a chain that is not a testnet | remove the opt-out, run `leeway-mcp owner-key init` and pin the key with `LEEWAY_OWNER_PUBKEY` |
| high | Plain-text secret | a Stripe live key, a literal value under a key-like name, a 64-hex value in env or args, a seed phrase under a name that does not say so or alone on a line with nothing naming it | rotate it, delete it, load secrets from the OS keychain or an env reference |
| high | Can move money (holds a key) | the server signs with its own key: nothing Leeway sees limits it | remove it or keep it read-only, put Leeway in front |
| high | Payment tool runs without asking | a payment tool is auto-approved: the agent can pay without a prompt | remove it from the allow list |
| high | Skill reads keys and makes network calls | the pattern of a key stealer (it may be harmless) | read those lines before an agent uses the skill |
| medium | Can move money (known server) | a known payment or wallet server (Stripe, PayPal, Coinbase AgentKit, Base MCP, EVM MCP, GOAT, Solana Agent Kit, Alby, thirdweb, x402) or payment tools enabled | put Leeway in front |
| medium | No spending limit | a money server whose config sets no limit, budget or cap | set its own limit if it has one, put Leeway in front |
| medium | Named "leeway" but does not run Leeway | a server called `leeway` that runs neither the `leeway-mcp` package, the Leeway image nor a Leeway source checkout; it is analysed like any other server | find out what it is |
| medium | Skill references keys | a skill, agent or command mentions private keys, seed phrases, key stores or signing | read it |
| low | May move money | the name suggests payments or crypto, nothing more | check what its tools do |
| low | Leeway agent key in a plain file ([LW406](#lw406)) | Leeway's agent wallet key is in `~/.leeway-mcp/agent-key.json` (the file is seen, never opened), or still there after it was put in the OS keystore | `leeway-mcp key import --from-file <it> --delete-source`, then `LEEWAY_AGENT_KEY_STORE=os` ([KEYSTORE.md](KEYSTORE.md)) |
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

## Suggest the change: `scan --suggest`

```
npx -y leeway-mcp scan --suggest                      # a Leeway entry with the readonly profile
npx -y leeway-mcp scan --suggest --profile payments   # an entry that can pay x402 APIs
```

The same scan, but instead of the report it prints the change for steps 1 and 4 above as a unified diff per config file, for you to review. It never writes a file: make the change by hand, or apply it with `git apply`. Every line that is not part of a diff starts with `#`. Exit code 0 (2 on an error).

Each diff has git-style headers relative to a folder, `--- a/<path>` and `+++ b/<path>`, and the line above it names that folder: the project folder for a file inside the project, otherwise your home folder.

```
# apply in /home/you: git apply <file>
--- a/.config/Claude/claude_desktop_config.json
+++ b/.config/Claude/claude_desktop_config.json
@@ -3,10 +3,15 @@
```

To apply one, save the diff (from its `---` line to the end of its last hunk, or the "apply in" line and the diff together: `git apply` skips the comment) as a file, then in the folder the "apply in" line names run `git apply --check <file>` and, if it reports nothing, `git apply <file>`. If that folder is inside a git repository but is not its top folder, `git apply` reads the paths from the top folder: run it with `--directory=<the folder's path from the top>` or apply the change by hand.

- **What the diff does:** adds a Leeway entry (`npx -y leeway-mcp` with `LEEWAY_PROFILE=readonly` and `LEEWAY_EXECUTION=off`, the entry the README's one-click installs use; or `LEEWAY_PROFILE=payments` with signing on; both with `LEEWAY_DAILY_LIMIT_USD=50` and `LEEWAY_PER_TX_LIMIT_USD=25`) and removes each enabled server the scan says can move money (it holds a key, or it is a known payment server). A server flagged only by its name is left to you. Leeway is added once per client, and not to a client that already runs it.
- **Which files:** the `mcpServers` JSON files (Claude Desktop, Cursor, Windsurf, Cline, GitHub Copilot, Devin Desktop, a project `.mcp.json`), VS Code's `mcp.json` and Codex's `config.toml`. Comments, indentation and line endings stay as they are. For `~/.claude.json` it prints `claude mcp add` and `claude mcp remove` commands; for Zed, VS Code `settings.json` and a managed file it prints the steps as comments.
- **No secret in it:** a server whose entry holds a plain-text key, seed phrase or other secret is never part of a diff, and its lines are not shown as context (a line that is only its name or a closing brace excepted): remove it by hand and treat the secret as leaked. Every line the output would show is checked again, and a change that cannot be shown without a line that looks like a secret is left to you as a step.
- **Checked before it is printed:** each changed file is parsed again in memory and must keep every other server and setting exactly, run Leeway with the chosen profile, and stay strict JSON where it was; otherwise that file gets steps instead of a diff.
- **Before signing works** (`payments`): run `npx -y leeway-mcp owner-key init` in your own terminal and pin the printed key as `LEEWAY_OWNER_PUBKEY` in the entry's env, then `npx -y leeway-mcp init-wallet`.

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

## Repositories and CI: `scan --repo`

Most teams do not pay with agents yet, but many commit `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, Claude Code settings and skills to their repositories, and sometimes `.env` files with keys. `scan --repo <dir>` checks one repository folder for agent payment risk, for a pull request check or a CI job:

```
npx -y leeway-mcp scan --repo .                          # text report, exit 1 on a high or critical finding, 3 if incomplete
npx -y leeway-mcp scan --repo . --format sarif > leeway.sarif   # SARIF 2.1.0 for GitHub code scanning
npx -y leeway-mcp scan --repo . --sarif leeway.sarif     # text on stdout and the SARIF file
npx -y leeway-mcp scan --repo . --format json --fail-on medium
```

For GitHub there is a ready-made action that runs it and uploads the SARIF to code scanning: [actions/leeway-scan](../actions/leeway-scan/README.md).

### What it reports

- **MCP client configs committed to the repository**, at any depth (a monorepo package counts): `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.vscode/settings.json` (`mcp.servers`), `.claude/settings.json` and `settings.local.json` (`permissions.allow`), `.codex/config.toml`, `.zed/settings.json`, `.devin/mcp_config.json` and `mcp_config.local.json`, `.claude.json`, and files named `claude_desktop_config.json`, `cline_mcp_settings.json`, `mcp_config.json` or `mcp-config.json`. Any other `.json` file with a top-level `mcpServers` object (an example config, a template) is read the same way. Each server is analysed as in the machine scan: payment and wallet servers configured without Leeway in front ([LW101](#lw101), [LW102](#lw102)), no spending limit ([LW103](#lw103)), payment tools that run without asking ([LW104](#lw104)), a server only named "leeway" ([LW105](#lw105)).
- **Plain-text keys and seed phrases** in env files (`.env`, `.env.*`, `*.env`, `.envrc`, Cloudflare's `.dev.vars`), in `KEY: value` / `KEY=value` lines of YAML, TOML, INI and similar files (a compose file, a workflow), in MCP configs, next to a key word in any text or source file it reads, and in file and folder names ([LW001](#lw001) to [LW004](#lw004)). As everywhere in `scan`: kind, file, line and fingerprint, never the value; a secret in a file name is redacted wherever the name appears (the text, the JSON and the SARIF URI). `${{ secrets.X }}`, `${VAR}` and the other references are not secrets. The Hardhat / Anvil default keys and phrase are reported low, as public test keys ([LW004](#lw004)). The same value in the same file is one finding, at its highest severity there; in another file it is reported again.
- **Skills, agents and commands** in `.claude/skills`, `.claude/agents`, `.claude/commands`, `.agents/skills`, `.codex/skills`, `.cursor/skills`, `.devin/skills` and `.windsurf/skills`, at any depth ([LW201](#lw201), [LW202](#lw202)).
- **Code that pays without Leeway or a limit** ([LW301](#lw301), low, heuristic): a JavaScript, TypeScript or Python file that imports an x402 payer SDK (`x402-fetch`, `x402-axios`, `@x402/fetch`, `@x402/axios`, `x402-mcp`, the Python `x402.clients`) or an agent wallet SDK (`@coinbase/agentkit`, `@coinbase/cdp-sdk`, `solana-agent-kit`, `@goat-sdk/*`, `@privy-io/server-auth`, `@turnkey/*`, `coinbase_agentkit`, `cdp`), or builds a signer from a key (`privateKeyToAccount`, `new Wallet(`, `Keypair.fromSecretKey`, `Account.from_key`, ...) and sends a transaction, and mentions neither Leeway (`leeway-mcp`, `leeway-guard`) nor a limit (`maxValue`, `max_value`, `budget`, `spending limit`, `LIMIT_USD`, ...). Seller middleware (`x402-express`, `x402-hono`, `x402-next`) receives money and is not flagged.
- **Leeway settings that leave little in the way**, in a Leeway server entry of a committed MCP config (checked even when it sets no `LEEWAY_*` at all: Leeway's defaults apply) or in an env file that sets any `LEEWAY_*`: limits far above the defaults ([LW401](#lw401)), signing without an owner key in that config ([LW402](#lw402)), the full profile with signing on, or a `LEEWAY_TOOLS` list with `send_transaction` or `execute_swap` ([LW403](#lw403)), the owner-key opt-out `LEEWAY_UNKEYED_OWNER=agent-can-approve` without a pinned owner key ([LW404](#lw404), high; critical with a mainnet). A limit given as a reference (`${VAR}`) cannot be checked and is named in a note.
- **The owner-key opt-out in source** ([LW405](#lw405), low, heuristic): a JavaScript, TypeScript or Python file that contains `agent-can-approve`, the opt-out's value, for example a starter that sets it for the Leeway processes it starts. The `leeway-mcp new` templates set it for testnets only and get this note, nothing higher.
- **What counts as Leeway**: an entry whose first package is `leeway-mcp` (`npx -y leeway-mcp@1.4.0`), the Leeway image, the command `leeway-mcp` itself (a global install on `PATH`; a path that merely ends in `leeway-mcp` does not count), or `node` running a source checkout's `leeway-mcp/server/src/index.js` as its script. A token elsewhere on the command line proves nothing. Such an entry gets no money finding of its own, unless it also loads a known payment package or auto-approves a payment tool that is not one of Leeway's: then LW101, LW103 and LW104 apply as to any server.

### How it reads the repository

- **That folder only.** It never reads the home folder or a system path, and refuses a `--repo` that is the home folder, holds it, or is a filesystem root (use `leeway-mcp scan` without `--repo` for the machine). The test suite records every path the scan touches and plants keys in the test home folder that must never appear.
- **Read-only, offline, nothing run.** Nothing outside the repository is read: the `package.json` of a `node <dir>/src/index.js` server is read only when it is inside the repository and reached without a link (otherwise "Path not checked (outside the repository)"), and a network path is never opened ("Path not checked (network path)"). No network connection, no file written (except the one `--sarif` names), no git, no npm, no interpreter: nothing from the repository is executed. The tests run it under network and write guards, in-process and in a child process.
- **No links followed.** A symlink or a junction is skipped and listed, whatever it points to; a file with more than one hard link is not opened (it may be a link to a file outside the folder); devices and pipes are never opened. Where the OS allows (Linux, macOS) a file is opened without following links and without blocking. The opened file must be the one the scan listed (same device, file id and size, compared as exact integers) and must sit at the path that was checked: on Linux the path the kernel holds for the open file (`/proc/self/fd`), elsewhere the real path of the name, so a parent folder swapped for a link after the walk is not read through. An MCP config, skill folder or env file that is a link counts as read only when it leads to a file of the repository that the scan read; otherwise the scan is incomplete. To tell where such a link leads, the scan never asks the OS to resolve it: from the repository root down it lstats every part of the path and reads each link itself (readlink) before anything below that part is touched, so a hop to a network path, whether the link itself or a folder link on the way to its target (`.mcp.json` → `x/.mcp.json` with `x` → `\\host\share`), is never traversed; such a link is listed as not read ("a link to a network path"), and a hop out of the repository stops the walk there ("a link to a path outside the repository").
- **Only files it understands.** A file is read only if its name says it is an MCP config, an env file, a skill, a text or a source file. Archives (`.zip`, `.gz`, `.tar`, `.7z`, ...), images, binaries and databases are never opened, whatever the rest of the name says (`.env.zip` included). A text or source file with a NUL byte in its first kilobyte is skipped; an MCP config, a skill or an env file is read whatever it holds. `.git`, `node_modules`, virtual environments and build caches (`.venv`, `__pycache__`, `.next`, `.turbo`, ...) are not entered; when one is present (other than `.git`), a note names it.
- **Bounded.** MCP configs and skill files up to 64 MB, env files line by line whatever their size (only the total limit applies), other files up to 1 MB (bigger ones are listed and never opened); 20,000 files (`--max-files`), 256 MB in all, 200,000 directory entries (folders and files it would read: names it does not read count for nothing), 32 folder levels and 120 seconds (`--max-seconds`, checked between files and inside a file).
- **Root first.** The MCP client configs at the repository root (`.mcp.json`, `.cursor/mcp.json`, ...) are looked up by name and the root skill folders (`.claude/skills`, ...) are walked before any other folder is listed, and they are read before anything else. The rest is walked breadth first and read in this order: MCP configs, skills, env files, other text, source.
- **Incomplete means not passed.** A scan that stopped at a limit, or found an MCP config, a skill or an env file it could not read (over the size cap, unreadable, a hard link, a link that does not lead to a file of the repository it read), says so ("Scan incomplete", JSON `summary.complete: false`, SARIF run property `complete: false`) and exits 3 when nothing else fails. `--allow-incomplete` accepts it (exit 0). A padded repository cannot pass by pushing a file past a limit.
- **It reads the folder as it is on disk**, including files git ignores: locally that can include your own `.env`; in CI it is the checkout.

### Options

| Option | |
|---|---|
| `--repo <dir>` | the repository folder to scan |
| `--format text\|json\|sarif` | the report on stdout: text (default), JSON (`mode: "repo"`, repository-relative paths) or SARIF 2.1.0 |
| `--sarif <file>` | also write the SARIF report to this file; refused when the file exists, unless `--force`, which replaces a regular file with one hard link by writing a new file next to it and renaming it over the old name (never through a symlink, never a file that has another name) |
| `--fail-on critical\|high\|medium\|low\|none` | the severity that makes the exit code 1; default `high` with `--repo` |
| `--max-files <n>`, `--max-seconds <n>` | the file and time limits |
| `--allow-incomplete` | exit 0 instead of 3 when the scan is incomplete and nothing is at or above `--fail-on` |
| `--verbose` | also list every file read and the informational notes |

Exit code: **0** no finding at or above `--fail-on` and a complete scan, **1** at least one finding at or above `--fail-on` (whether or not the scan is complete), **2** an error (a usage error, a folder that cannot be scanned, a SARIF file that cannot be written), **3** the scan is incomplete and nothing is at or above `--fail-on` (unless `--allow-incomplete`). Informational notes never count.

### SARIF

`--format sarif` and `--sarif <file>` write SARIF 2.1.0 (validated in the tests against the OASIS schema). One result per finding of severity low or above, with:

- a stable rule id (below), the rule's help link to its section in this page and a `security-severity` for GitHub's severity labels; level `error` for critical and high, `warning` for medium, `note` for low;
- the file as a repository-relative URI with forward slashes (`uriBaseId` `%SRCROOT%`), each path segment percent-encoded, and the line; no absolute path of the machine that ran the scan;
- no snippet and no region text: a secret appears as its kind and fingerprint only. Every value (file names, messages) is redacted as raw text first and only then escaped or percent-encoded, so a secret in a file name never reaches a URI in an encoded form (the tests search the SARIF bytes for every planted secret, raw and percent-encoded);
- plain-text messages: file, server and package names come from the repository, so control and bidi characters are replaced, `[` and `]` are escaped (SARIF's link syntax) and `<` `>` become `‹` `›`; no message carries markdown;
- a `partialFingerprints` value that hashes the rule, the file and the finding's subject, so an alert keeps its identity across commits.

Informational notes (a link skipped, a file too large, a file not read, a folder of installed code skipped, a scan stopped at a limit) are tool execution notifications, not results; the run property `complete` is false for an incomplete scan. The same repository gives the same SARIF bytes.

The text report defuses what a CI log would read as a workflow command: a line break inside a name becomes `?`, a line that would start with `::` gets a space (`: :`), and `##[` becomes `# #[`. The JSON and SARIF reports write `##[` as `##[` (the same JSON value).

## Rules

Each finding has a stable id. An id never changes meaning and is never reused. The SARIF help links point here.

### LW001

**Plain-text private key.** Critical. A private key is written in plain text: 64 hex characters under a key-like name (`PRIVATE_KEY`, `SIGNER_KEY`, `DEPLOYER_KEY`, ...) or next to a key word, a base58 or WIF key, or a 64-byte keypair array. Anyone who can read the file, its git history or a fork can sign with it. Move the funds to a new wallet, delete the key (and rewrite history if it was pushed), load keys from a secret store or an environment reference, and put Leeway in front.

### LW002

**Plain-text seed phrase.** Critical. 12, 15, 18, 21 or 24 English BIP-39 words with a valid checksum, either under a key-like name (`MNEMONIC`, `SEED_PHRASE`, ...) or, in text, as a whole run of list words (up to three naming words such as "seed phrase" at its ends do not count) with a word such as mnemonic, seed, recovery, restore, backup, secret phrase or wallet on its line or the line before, or 24 words. One ordering in 16 of any 12 list words passes the checksum, so a window inside a longer list of words (tags, prose) is not reported, and a phrase with nothing naming it is reported as LW003 when it is the whole line, not at all when it sits among other text. Precision medium. Whoever reads a real phrase controls every account derived from it. Same fix as LW001.

### LW003

**Plain-text secret.** High (medium for a secret under a generic name such as `TOKEN` or `API_KEY`). A Stripe live key, a literal value under a key-like name, a 64-hex value in env or args (it may be a hash: the scan does not guess), 12 to 24 seed words under a key-like name whose checksum does not match, a valid seed phrase that is exactly the value of a name that does not say so, or a line that is exactly a valid phrase with nothing naming it. Rotate it and delete it.

### LW004

**Public test key.** Low. One of the Hardhat / Anvil / Foundry default private keys (accounts 0 to 9 of `test test ... junk`), that phrase, or the BIP-39 test vector `abandon ... about`. Anyone can sign with them: fine on a local test chain, never for real funds.

### LW101

**MCP server can move money.** High when the server holds a key, medium for a known payment or wallet server or enabled payment tools. The agent can call it directly, so Leeway's limits and approvals do not apply. Remove it, keep it read-only, or put Leeway in front.

### LW102

**MCP server may move money.** Low, heuristic: only the server's name suggests payments or crypto. Check what its tools do.

### LW103

**No spending limit.** Medium. A server that can move money has no limit, budget or cap in its config: no setting named like `*LIMIT*`, `*BUDGET*`, `*SPEND*`, `*ALLOWANCE*`, `*_CAP*`, `*PER_TX*` or `MAX_SPEND`, `MAX_AMOUNT`, `MAX_USD`, `MAX_VALUE`, `MAX_TX`, `MAX_PER*`, `MAX_DAILY*`, `MAX_PAYMENT*`, and no `--max`, `--limit`, `--budget`, `--spend` or `--cap` argument. A limit kept elsewhere (the server's own settings, the provider's dashboard) is not seen.

### LW104

**Payment tool runs without asking.** High. A payment, transfer, swap, trade or signing tool is auto-approved (`autoApprove`, `alwaysAllow`, `enabled_tools`, Claude Code `permissions.allow`): the agent can pay without a prompt. In a committed config this applies to everyone who opens the repository.

### LW105

**Named "leeway" but does not run Leeway.** Medium. A server called `leeway` runs neither the `leeway-mcp` package, the Leeway image nor a Leeway source checkout (see "What counts as Leeway" above). Find out what it is.

### LW201

**Skill reads keys and makes network calls.** High, heuristic. A skill, agent or command file mentions keys or signing and makes network calls: the pattern of a key stealer. Read the lines it names.

### LW202

**Skill references keys.** Medium, heuristic. A skill, agent or command file mentions private keys, seed phrases, key stores or signing. Many are harmless; read them.

### LW301

**Code pays without Leeway or a limit.** Low, heuristic (it matches words in one file, it does not follow the code). See "What it reports" above for the SDKs and words. Route the payments through Leeway (the `leeway-mcp` adapters, or the MCP server with `LEEWAY_PROFILE=payments`) or set a hard limit in the SDK and keep a small balance.

### LW401

**Leeway limits are very high.** Medium. A Leeway config in the repository sets `LEEWAY_PER_TX_LIMIT_USD` above 500, `LEEWAY_DAILY_LIMIT_USD` above 1,000 or `LEEWAY_HARD_CAP_USD` above 10,000, or a value that is not a number (`Infinity`). The defaults are 25, 50 and 500. Lower them and let larger spends wait for your approval.

### LW402

**Leeway signs without an owner key in this config.** Low, heuristic. A Leeway config in the repository has signing on (`LEEWAY_EXECUTION` not `off`), a profile other than `readonly`, and no usable `LEEWAY_OWNER_PUBKEY` (an Ed25519 public key as base64 SPKI, or a `${VAR}` reference set elsewhere). A `LEEWAY_OWNER_KEY_FILE` alone does not count: the scan cannot see the file, and a missing or moved key file means no owner key (the finding says it names one). A `LEEWAY_OWNER_PUBKEY` that is not such a key is reported too: Leeway refuses to start with it. When the same config sets the opt-out, [LW404](#lw404) is reported instead. Without an owner key, a program running as the same OS user as Leeway can approve requests from the CLI or by editing `approvals.json`. An owner key file in `~/.leeway-mcp` is not visible from the repository, so this may be a false alarm. Fix: `leeway-mcp owner-key init` on the owner's machine, then pin the public key with `LEEWAY_OWNER_PUBKEY`.

### LW403

**Leeway runs the full profile with signing on.** Low. The full profile (also the default when neither `LEEWAY_PROFILE` nor `LEEWAY_TOOLS` is set), or a `LEEWAY_TOOLS` list with `send_transaction` or `execute_swap`, shows the agent the signing tools for swaps and sends. Choose `LEEWAY_PROFILE=payments` or `readonly` unless the agent must swap or send.

### LW404

**Leeway lets the agent approve its own spends.** High; critical when signing is on (`LEEWAY_EXECUTION` not `off`) and `LEEWAY_EXECUTION_CHAINS` names a chain that is not a testnet (`base-sepolia`, `sepolia`, `polygon-amoy`; any other name counts, an unknown one too). Reported in the machine scan and with `--repo`, for a Leeway server entry or an env file that sets `LEEWAY_UNKEYED_OWNER=agent-can-approve` without an owner key pinned by `LEEWAY_OWNER_PUBKEY`. That opt-out brings back the pre-1.3.0 behaviour: without an owner key, anything running as Leeway's OS user, the agent included, can approve, grant and start budget sessions with the CLI, without a passphrase. A `LEEWAY_OWNER_KEY_FILE` does not count as an owner key here: if the file is missing or moved, Leeway runs without one and the opt-out applies. With a valid `LEEWAY_OWNER_PUBKEY` (or a `${VAR}` reference set elsewhere) the opt-out changes nothing and only a note is shown. Fix: remove `LEEWAY_UNKEYED_OWNER`, run `leeway-mcp owner-key init` on the owner's machine and pin the key with `LEEWAY_OWNER_PUBKEY`; keep the opt-out for throwaway testnet demos. `leeway-mcp doctor` reports the opt-out with a non-testnet chain as a problem.

### LW405

**Source sets Leeway's owner-key opt-out.** Low, heuristic (`--repo` only): a source file contains `agent-can-approve`. It may set the opt-out for the Leeway processes it starts, or merely mention it. Fine in a throwaway testnet demo that sets it for testnets only (the `leeway-mcp new` templates do); never with a mainnet or for real use. Read the line it names.

### LW406

**Leeway agent key in a plain file.** Low. Machine scan only (a repository scan cannot see your home folder). Leeway's agent wallet key is in its default plain file `~/.leeway-mcp/agent-key.json`, as `leeway-mcp init-wallet` writes it unless `LEEWAY_AGENT_KEY_STORE=os` is set. The scan only sees that the file is there (each part of the path is lstat-ed, a link to a network path is not followed) and never opens it. With `agent-key.keystore.json` next to it, the key was put in the OS keystore and the plain file stayed behind: the title says so. Anything that reads your files (backups, sync tools, an agent with file access) can copy the key and sign without Leeway. Fix: `leeway-mcp key import --from-file ~/.leeway-mcp/agent-key.json --delete-source`, then `LEEWAY_AGENT_KEY_STORE=os` in Leeway's client config env ([KEYSTORE.md](KEYSTORE.md)). The keystore is hygiene, not a boundary: an agent running as your OS user can still ask it for the key; only a separate OS user or a container keeps the key from the agent ([AGENT_PROOF.md](AGENT_PROOF.md)). A custom `LEEWAY_AGENT_KEY_FILE` path is not looked at.

### LW900

**Note.** Informational, never a SARIF result and never counted by `--fail-on`: Leeway is configured, a Leeway limit is set elsewhere (`${VAR}`), a file did not parse or was not read, an env file named by a config was not opened, a symlink, a hard-linked file or a folder of installed code was skipped, or the scan stopped at a limit. An MCP config, skill or env file that was not read, and a scan that stopped at a limit, also make the scan incomplete (exit 3 with `--repo`).

## Limits

It is a heuristic. It reads what the configs say, not what the servers do:

- It does not start servers or list their tools, so a wallet server with an unremarkable name and no key in its config is missed, and a server named "wallet" that only reads prices is flagged (low).
- A limit kept outside the config (in the server's own settings, a dashboard, the payment provider) is not seen: "no spending limit" means "none in this config".
- Keys in files the configs point to (`envFile`, a keystore, a `.env`) are not read; an `envFile` is reported as not read.
- Remote (HTTP) servers are judged by host; a payment API behind a custom host is not recognised.
- Not covered: Claude Code plugins' bundled servers, Claude Desktop extensions (`.mcpb`) and connectors added in claude.ai, the Microsoft Store build of Claude Desktop (its config sits under `%LOCALAPPDATA%\Packages\`), Cursor's and other editors' Cline copies, Codex profile files, VS Code profiles other than the default one, JetBrains IDEs, Continue, Goose, and any client not in the table.
- A secret split across lines, encoded (base64) or in a format it does not know is missed. A seed phrase is recognised by the English BIP-39 word list only.
- The skill check matches words. It flags harmless skills that talk about keys and misses a stealer that hides its words.

With `--repo`, also:

- It reads files by name. A key in a file with an unknown extension, in an archive, in git history or in a text or source file over 1 MB is missed (an MCP config, skill or env file it cannot read makes the scan incomplete instead); a 64-hex value with no key word on its line in a source or text file is not flagged (it may be a hash). A seed phrase among other words with nothing naming it is not flagged.
- [LW405](#lw405) matches the word `agent-can-approve` in a source file: it does not follow the code, so it flags a mention and misses a value built at run time.
- The code check ([LW301](#lw301)) matches words in one file. It misses a payment made through a helper in another file, a module name built at run time and code on a line over 2,000 characters, and a limit word or the word leeway anywhere in the file (a comment, a string) silences it.
- The Leeway checks see only what the committed config or env file says: limits and an owner key kept in `~/.leeway-mcp/config.env` on the machine that runs Leeway are not seen.
- Folders of installed or generated code (`node_modules`, `.venv`, `.next`, `.terraform`, ...) are never read, committed or not: a note names them.

Use it as a quick check, not as an audit.
