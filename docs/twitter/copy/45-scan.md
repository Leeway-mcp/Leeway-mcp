# 45 · `leeway-mcp scan`: which of your AI tools can spend your money? (post after release)

**Post after release:** only once the leeway-mcp version that ships `scan` (1.3.0) is on npm **and** docs/SCAN.md is on `main` (before that, `npx -y leeway-mcp scan` fails and the link is a 404).
Creative: optional, a 20-second terminal recording of `npx -y leeway-mcp scan` on a demo home folder (a planted key shown masked, never a real machine). X: text only works.
Counts: X weighting, every URL counted as 23.
Handles: none.
Not claimed: that it finds every risky server or key (it is a heuristic, it reads configs, not what servers do), that it is an audit, that Leeway would have stopped any specific incident, any client or path beyond the docs/SCAN.md table. No "independent". "10 seconds" is the headline the owner chose; on the test fixtures the scan takes about a second.

## X · 278 / 280
```
Which of your AI tools can spend your money? Find out in 10 seconds, offline.

npx -y leeway-mcp scan

Wallet servers, plain-text keys and seed phrases (masked), payment servers with no limit, skills that read keys. Claude, Cursor, VS Code, Codex, more.

https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCAN.md
```

## Telegram
```
Which of your AI tools can spend your money? Find out in 10 seconds, offline.

npx -y leeway-mcp scan

It reads the MCP configs and skill folders of Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Cline, Zed and Codex on your machine and tells you:

• which MCP servers can move money (wallet and payment servers, a private key in the config, payment tools that run without asking)
• where a private key or seed phrase sits in plain text: the file and line, masked. The key itself is never printed
• which payment servers have no spending limit
• which skills mention keys, and which of those also make network calls
• where Leeway is set up, and with which profile

For every finding: what it means and how to fix it, including putting Leeway in front, so the agent asks Leeway to pay and limits plus your approval apply.

Offline and read-only: no network connection, no file changed, only the known config paths. --json for scripts and CI.

It is a heuristic: it reads what configs say, not what servers do. Use it as a quick check, not an audit.

Docs and the list of paths: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCAN.md
```
