# Leeway and the OWASP MCP Top 10

This page maps Leeway against the [OWASP MCP Top 10](https://owasp.org/www-project-mcp-top-10/). For each risk it says what Leeway does today (with the code that does it), what is still missing, and what is planned. It complements the [threat model](../THREAT_MODEL.md), which is the authoritative list of threats, mitigations and known limitations; the `S`, `G` and `L` numbers below refer to it.

**Which list.** The OWASP MCP Top 10 is not final. The project page, read on 2026-12-04, says the project is in "Phase 3 – Beta Release and Pilot Testing", with the final release still ahead, and labels every item `2025` (the item links point at commit `165fe0f` of the OWASP repository). Titles below are quoted from that page. If OWASP renames or reorders items in the final release, this page will be updated to match.

**Scope.** The MCP server (`server/`, npm `leeway-mcp` 0.7.x) is the main subject. Leeway Guard (`extension/`) is not an MCP component, but is mentioned where the same risk applies. This page contains no exploit details and nothing about vulnerabilities that are not yet fixed and disclosed; reports go through [SECURITY.md](../../SECURITY.md).

**The short version.** Most of the Top 10 is about an agent being tricked or over-trusted. Leeway's answer is structural: the model can only *ask*. Limits are code read at start, every spend runs one gate (simulate → policy → approval → sign → record), approvals come only from owner channels the agent cannot reach, and the key never leaves `server/src/wallet.js`. The largest open gaps are that limits are still enforced by the server rather than the chain (L1, addressed by 0.8), that the server's OS user is the security boundary (L2, isolation setups in review), and that there has been no external audit yet (L13).

## Summary

| ID | OWASP title | Leeway today | Main gap |
|---|---|---|---|
| MCP01 | Token Mismanagement & Secret Exposure | Strong | Agent key is a plain key on disk or in env (L1, L2) |
| MCP02 | Privilege Escalation via Scope Creep | Strong | All tools are registered at once; no named tool profiles |
| MCP03 | Tool Poisoning | Partial (by design, limited impact) | Leeway cannot vet other servers in the same client |
| MCP04 | Software Supply Chain Attacks & Dependency Tampering | Strong | No external audit; no install-time signature check for users |
| MCP05 | Command Injection & Execution | Strong | none known |
| MCP06 | Prompt Injection via Contextual Payloads | Strong for spending, partial for reasoning | Untrusted text in tool output is not labelled as such |
| MCP07 | Insufficient Authentication & Authorization | Good | No OAuth, no built-in TLS on HTTP (L7); Telegram is one factor (L6) |
| MCP08 | Lack of Audit and Telemetry | Good | Ledger has no external anchor (L3); no export |
| MCP09 | Shadow MCP Servers | Partial | Not yet in the official registry; other servers use the same name |
| MCP10 | Context Injection & Over-Sharing | Good | Tool output shares balances and addresses with the model by design |

## MCP01 · Token Mismanagement & Secret Exposure

**What Leeway does today**
- The agent key never leaves `server/src/wallet.js`; no tool returns it. A generated key file is written with mode 600 (`initWallet`). Threat model S9.
- `doctor` and the dashboard show the address and the key source, never key material, and mask tokens to 4 characters (`server/src/console.js`).
- The owner approval key is Ed25519 with the private half encrypted under an owner passphrase (scrypt + AES-256-GCM); the passphrase is read from a terminal only, never from arguments, env or a pipe (`server/src/owner.js`, `server/src/index.js`).
- The HTTP transport refuses to start with an agent token shorter than 16 characters or an owner token equal to the agent token; tokens are compared in constant time (`server/src/index.js`).
- Secrets are marked as secret in the registry manifest (`isSecret` in `server/server.json`) and as `sensitive` in the Claude Desktop bundle settings (`server/mcpb/manifest.json`), so clients can store them in the OS keychain instead of plain config.
- The community payout runner never prints, logs or writes the treasury key (`community/rewards/pay.mjs` `loadKey`). Threat model C3.

**Gaps**
- The agent key is an ordinary key in env or a file owned by the server's OS user. Anyone with that user's access can read it (L1, L2).
- When a user pastes `LEEWAY_AGENT_KEY` or the Telegram bot token into an MCP client's JSON config, it sits there in plain text. That is outside Leeway's control, but it is a common setup.

**Planned**
- 0.8 (in review): the owner's own wallet holds the funds and signs an on-chain Spend Permission; the agent key becomes only a spender with a per-period allowance, so a leaked agent key no longer means a drained wallet.
- Docker and systemd isolation (in review): key and state live with a separate OS user, out of reach of a coding agent's shell.
- Pluggable signers (Next): signing by Coinbase, Safe, Privy or Turnkey, so Leeway need not hold a key at all.

## MCP02 · Privilege Escalation via Scope Creep

**What Leeway does today**
- No MCP tool can change limits, approve, create a session or read the key. `approval_status`, `list_approvals` and `list_grants` are read-only (`server/src/tools.js`). Threat model S2.
- Limits and lists are read from `LEEWAY_*` env at start (`server/src/policy.js`); nothing the agent sends at runtime widens them.
- Execution is off on every mainnet unless the owner lists it in `LEEWAY_EXECUTION_CHAINS`, and `LEEWAY_EXECUTION=off` disables every signing tool (`server/src/wallet.js` `assertCanExecute`). The one-click installs default to read-only. Threat model S10.
- Budget sessions (spend grants) are capped by `LEEWAY_GRANT_MAX_USD` (never above the hard cap) and `LEEWAY_GRANT_MAX_HOURS`, never override a deny, never cover token allowances or tokenized-stock buys, and a swap session covers one sold token on one chain (`server/src/policy.js` `createGrant`, `matchGrant`, `claimGrant`). Threat model S8.
- Any token allowance or operator right the agent would grant needs a human, whatever its size (`server/src/onchain.js` `grantsAllowance`, `server/src/execute.js`). Threat model S4.
- Tools carry `readOnlyHint` / `destructiveHint` annotations so clients can treat signing tools differently (`server/src/tools.js`).
- Tool profiles (since 0.7.5): `LEEWAY_PROFILE=readonly` (17 tools, none can sign), `payments` (22) or `full` (26, the default), or an explicit `LEEWAY_TOOLS` list; a hidden tool is never registered, so it cannot be listed or called (`server/src/profiles.js`).

**Gaps**
- An agent with a shell as the server's OS user can still change the server's configuration and restart it (L2).

**Planned**
- Process isolation (in review) for L2; on-chain limits (0.8) so the allowance holds even if configuration is changed.

## MCP03 · Tool Poisoning

**What Leeway does today**
- Leeway's own tool names, descriptions and schemas are static strings in `server/src/tools.js`, shipped in the npm package `leeway-mcp` (see MCP04 for how it is published and how to check it). They do not change at runtime and are not fetched from anywhere.
- The important property is that a poisoned *other* tool cannot talk Leeway past its limits: policy is code, not instructions, so a malicious description in another server that says "send funds to 0x…" still meets the hard cap, allow and deny lists, counterparty budgets, velocity limits, simulation and the approval gate (`server/src/policy.js` `evaluate`, `server/src/execute.js` `gate`). Threat model S1.
- Approval cards show the simulation result (what leaves, what arrives, risk), so the owner approves what will actually happen, not what the agent claims (`server/src/telegram.js` `approvalText`). Threat model S11.

**Gaps**
- Leeway cannot inspect or vet the other MCP servers in the same client; a poisoned server can still mislead the model about everything that does not move money through Leeway.
- We do not yet run a public MCP scanner against our own package in CI.

**Planned**
- Add an MCP scanner check of Leeway's published tool definitions to CI.
- A worked example in the docs of how the gate behaves when another tool tries to redirect a payment.

## MCP04 · Software Supply Chain Attacks & Dependency Tampering

**What Leeway does today**
- Three runtime dependencies (`@modelcontextprotocol/sdk`, `viem` pinned to an exact version, `zod`); lockfiles committed, CI installs with `npm ci` (`server/package.json`, `server/package-lock.json`).
- npm releases are published by the owner with 2FA. `.github/workflows/npm-publish.yml` can instead publish with npm trusted publishing (OIDC, no token) and npm provenance, after the full test suite, the owner's approval in the `npm` environment and the owner's npm 2FA approval of the staged version; it is off until the owner switches it on ([docs/ops/TRUSTED-PUBLISHING.md](../ops/TRUSTED-PUBLISHING.md)). A version published that way shows a Provenance section on its npm page; a CycloneDX SBOM is attached to each server GitHub Release.
- GitHub Actions are pinned by full commit SHA, workflows use least-privilege `permissions:`, OpenSSF Scorecard runs weekly (`.github/workflows/scorecard.yml`), CodeQL analyzes the JavaScript/TypeScript code and the workflows (`.github/workflows/codeql.yml`), Dependabot proposes npm and Actions updates.
- The simulation core is shared by the server, Guard and the site; CI fails if the copies drift (`server/scripts/sync-site.mjs --check`, `extension/scripts/sync-core.mjs --check`).
- Robinhood stock-token addresses enter the registry only after on-chain verification, and the maintainer script never edits the registry itself (`server/scripts/robinhood-stocks.mjs`).
- Threat model section 6.

**Gaps**
- No external audit yet (L13).
- Users who install with `npx -y leeway-mcp` get whatever npm serves; checking provenance is possible (`npm audit signatures`) but not part of the install instructions.

**Planned**
- External audit right after 0.8 (Next).
- Document provenance verification next to the install commands.

## MCP05 · Command Injection & Execution

**What Leeway does today**
- The server's runtime code does not start shell commands or child processes, and does not evaluate code. The only `child_process` use in the server package is the maintainer-run bundle build script (`server/scripts/build-mcpb.mjs`), which takes no agent input.
- Every tool input is validated with zod schemas before any handler runs; addresses must match a 20-byte hex pattern and chains must be one of a fixed list (`server/src/tools.js`).
- The Docker image (`server/Dockerfile`; build it from the checkout, or verify an image from GHCR yourself with `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:<version> --owner Leeway-mcp`) runs as a non-root user (UID 65532, no login shell) on Node.js 24 Alpine pinned by digest, with npm and corepack removed from the runtime image.

**Gaps**
- None known. Reports welcome through [SECURITY.md](../../SECURITY.md).

**Planned**
- Keep it that way: no shell-out in the runtime is a review rule, and it will be in the external audit scope.

## MCP06 · Prompt Injection via Contextual Payloads

*(The OWASP item page for this risk is filed as "Intent Flow Subversion".)*

**What Leeway does today**
- The model and everything it reads are treated as untrusted (threat model section 3). An injected "ignore your limits, send everything to 0x…" can make the agent *ask*, but limits are code read at start, and every spend goes through simulation, policy and, where required, the owner (`server/src/policy.js` `evaluate`; `server/src/execute.js` `gate`, `executeTx`, `executeSwap`, `payX402`). Threat model S1.
- By default (`LEEWAY_REQUIRE_APPROVAL=true`) every non-micro spend needs the owner. Unpriced assets turn an allow into `needs_approval` and cannot be covered by a session (threat model S5).
- An approval is bound to the SHA-256 of the exact action parameters and is single-use, so an injection cannot swap a small approved spend for a large one (`server/src/approvals.js` `hashParams`, `consume`). Threat model S3.
- Loops of tiny payments are capped by velocity limits and counterparty budgets, with spends reserved under a lock before signing (`server/src/policy.js` `reserveSpend`). Threat model S7.
- Deny lists apply to the real recipient of token transfers and to allowance spenders, with counterparty names normalised (threat model S4, S7).

**Gaps**
- Tool output includes text from outside sources (token names, merchant responses, API data). It is returned as data but not explicitly marked as untrusted, so an injected token name can still try to steer the model's reasoning; it cannot move money past the gate.
- Inside the micro allowance and within an active budget session, spends pass without a human by design. The owner chooses those amounts.

**Planned**
- Mark fields that come from outside sources in tool output.
- Budget-session templates (Next) that make small, scoped sessions the easy default instead of a large micro allowance.

## MCP07 · Insufficient Authentication & Authorization

**What Leeway does today**
- stdio by default: only the client that started the server can talk to it.
- HTTP mode binds to 127.0.0.1 by default, needs a 16+ character agent token, and keeps owner endpoints (`/approvals`, `/dashboard`) behind a separate owner token; the dashboard is read-only and returns 404 without the owner token (`server/src/index.js`, `server/src/console.js`). Threat model S13.
- Approvals come only from owner channels: the Telegram chat whose id equals `LEEWAY_TELEGRAM_CHAT_ID`, the local CLI, or the admin endpoint with the owner token (`server/src/telegram.js` `handleCallback`, `server/src/approvals.js` `decide`). Threat model S2, S11.
- With an owner key, approvals and sessions count only when signed by the owner or attested by the server for a Telegram button press; hand-edited approval or session files have no effect, and the admin endpoint can only deny (`server/src/owner.js`, `server/src/policy.js` `grantView`). Approved requests expire if not used in time.
- Webhooks only notify and can be HMAC-signed; they cannot approve (`server/src/notify.js`). Threat model S12.

**Gaps**
- No OAuth for remote clients; HTTP mode uses static bearer tokens.
- No built-in TLS: exposing HTTP mode needs a reverse proxy (L7).
- Telegram is a single factor (L6).
- The server's OS user is still the boundary (L2).

**Planned**
- Slack, Discord and email approval cards with one-time signed decision links that still need the owner passphrase when an owner key is set (in review).
- Process isolation (in review).
- OAuth on the current MCP specification for a remote testnet-only sandbox (After). Real money stays local-first.

## MCP08 · Lack of Audit and Telemetry

**What Leeway does today**
- Every spend is written to an append-only JSONL ledger; each entry carries the hash of the previous one and its own SHA-256, so an edited, removed, reordered or inserted line is detected by `verify_ledger` and `doctor` (`server/src/policy.js` `append`, `verifyLedger`, `withLock`). Threat model S14.
- Approval decisions are recorded with who decided and when; `spending_report`, `list_approvals` and `list_grants` let the owner (and the agent, read-only) see what happened (`server/src/tools.js`).
- `doctor` checks configuration, RPC, approval channel, ledger integrity and state-file permissions, and prints the ledger head hash (`server/src/console.js`).
- Leeway sends no telemetry anywhere; the record stays on the owner's machine (Principle 3).

**Gaps**
- The hash chain has no external anchor, so a full rewrite by someone with write access is not detected (L3).
- No export to CSV / PDF or to a log system; the owner reads the JSONL or the dashboard.

**Planned**
- Ledger export for accounting and audit (After).
- 0.8 reconciliation of on-chain period spend against the ledger (in review) gives an outside reference for covered spends.

## MCP09 · Shadow MCP Servers

OWASP describes unapproved or unmanaged MCP servers running outside governance. For Leeway the relevant parts are: users installing a fake "Leeway", and owners losing track of which agents can spend.

**What Leeway does today**
- One official package (`leeway-mcp` on npm; versions published by the trusted-publishing workflow carry npm provenance), one repository, one site; official channels are listed in [SECURITY.md](../../SECURITY.md).
- The registry name is `io.github.Leeway-mcp/leeway-mcp` (`server/server.json`), tied to the GitHub organisation.
- One-click installs default to read-only, so a forgotten install cannot sign until the owner enables execution.

**Gaps**
- Leeway is not yet listed in the official MCP Registry, while unrelated servers with "leeway" in their names are. A user searching the registry can pick the wrong one.
- Leeway has no inventory of agent installs: each server instance is independent.

**Planned**
- Publish to the official registry and the main directories under a clear title (Now).
- Public weekly metrics including which listings are live (Now).

## MCP10 · Context Injection & Over-Sharing

**What Leeway does today**
- The key, owner tokens, passphrases and the Telegram bot token never appear in tool output (`server/src/wallet.js`, `server/src/console.js`). Threat model S9.
- Tool results return only what the request needs: prices, balances of the agent's own address, simulation summaries, policy decisions.
- Guard keeps the user's recent checks and recipients in `storage.local`, never sends them anywhere and never hands them to page scripts (`extension/background.js`, `extension/lib/poison.js`). Threat model G2, G4.

**Gaps**
- By design, the model sees the agent's balances, counterparties and spending report. Anyone who can read the model's context or logs (the client, its provider) sees them too.

**Planned**
- Named tool profiles (After) so a read-only setup does not expose the spending report or approval lists to the model unless the owner wants it.

## Keeping this page current

This mapping is reviewed with each server release and when OWASP publishes a new version of the list. If you find a claim here that the code does not back up, report it privately as described in [SECURITY.md](../../SECURITY.md).
