# Leeway external audit: scope

Status: **draft scope package for requesting quotes** (2026-12-06). No firm is chosen and no external audit of Leeway
has been done yet ([threat model](../THREAT_MODEL.md) L13). The request-for-quote text is in [RFQ.md](RFQ.md).

This document tells an audit firm what Leeway is, which code we want reviewed and in what order, what we believe the
code guarantees, and how to build and test it. Every security claim below points at the
[threat model](../THREAT_MODEL.md), which maps each control to the code that enforces it. A claim the code does not
back up is a finding.

**Code baseline.** The repository at a commit we name when the engagement starts. Today that is `main` at the
`leeway-mcp` 1.0.1 release plus the 0.8 on-chain limits (in the package since 0.9.0, opt-in). The numbers below were
measured on `main` at `2386ab7`.

## Contents

1. [System overview](#1-system-overview)
2. [Trust boundaries](#2-trust-boundaries)
3. [In scope, ranked by risk](#3-in-scope-ranked-by-risk)
4. [Out of scope](#4-out-of-scope)
5. [Assets](#5-assets)
6. [Attacker models](#6-attacker-models)
7. [Invariants to try to break](#7-invariants-to-try-to-break)
8. [Build and run the tests](#8-build-and-run-the-tests)
9. [End-to-end harnesses](#9-end-to-end-harnesses)
10. [Prior internal security work](#10-prior-internal-security-work)
11. [Documents to read first](#11-documents-to-read-first)
12. [Open points before the engagement starts](#12-open-points-before-the-engagement-starts)

## 1. System overview

Leeway is a guardrail layer for AI agents that spend money, separate from the wallet it guards. Every spend is
simulated first, checked against limits that live in code, approved by a human where the policy says so, and written
to a hash-chained ledger. It is MIT licensed, written in JavaScript (Node.js 18.17+, ES modules), with three runtime
dependencies (`@modelcontextprotocol/sdk`, `viem` pinned to an exact version, `zod`).

| Product | What it is | Where |
|---|---|---|
| **Leeway MCP** (`leeway-mcp` on npm) | An MCP server (stdio or Streamable HTTP) that gives an agent 36 tools: market and risk reads, simulation, and signing tools (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`, MPP payments as a preview). Every signing tool runs one gate: simulate, policy, owner approval if needed, reserve under a cross-process lock, sign, record in the ledger | `server/src/` |
| **Leeway Firewall** (`leeway-mcp proxy`) | A local JSON-RPC proxy in front of any wallet. Reads pass through; sends and signature requests go through the same gate and are forwarded unchanged or refused. It holds no key | `server/src/firewall.js` |
| **Delegation** | Spend grants, budget sessions (x402), intent mandates, multi-agent budgets, team approvals (M of N signed votes), policy as code (a JSON policy file that can only restrict) | `server/src/policy.js`, `policyfile.js`, `intents.js`, `agents.js`, `team.js` |
| **Owner approvals** | Telegram owner chat, local CLI, owner-only HTTP endpoint, one-time decision links in Slack, Discord and email. An optional Ed25519 owner key (passphrase-encrypted) makes every approval, grant, session and mandate carry an owner signature | `server/src/approvals.js`, `owner.js`, `telegram.js`, `decisions.js` |
| **On-chain limits** (0.8, opt-in) | Coinbase Spend Permissions: the owner signs one EIP-712 permission in their own smart wallet; the agent key is only the spender; the contract caps what it can pull per period | `server/src/onchainLimits.js`, `onchainFunding.js`, `site/permit.html` |
| **Pluggable signers** (preview) | Privy, Turnkey, Safe AllowanceModule, Safe proposals, Zodiac Roles, behind the same gate | `server/src/signers/` |
| **Payments** | x402 v1/v2 (`exact`, `upto`) in Circle USDC, MPP `charge` (preview), idempotency keys on every signing path | `server/src/execute.js`, `mpp.js`, `idempotency.js` |
| **Leeway Verified** | Owner-signed statements of the spending policy and per-payment attestations built from the ledger, with an open spec and a verifier | `server/src/verified*.js` |
| **Leeway Guard** | A browser extension (Chrome, Firefox, Edge) that wraps the page's EIP-1193 providers and shows what a transaction or signature really does before the wallet popup. It runs the server's simulation and screening code | `extension/` |
| **Community payout tooling** | Owner-run scripts that pay $LEEWAY contest, season, bounty and Break Leeway prizes from a treasury key (holder epoch files are refused: no holder payouts), and the signed Break Leeway round files | `community/rewards/`, `community/bounty/` |

## 2. Trust boundaries

The main diagram covers the MCP server and the Firewall. Arrows that cross a dashed box cross a trust boundary.

```mermaid
flowchart LR
  subgraph UNTRUSTED["Untrusted"]
    MODEL["AI model and agent host<br/>prompts, web pages, tool output"]
    FWC["Firewall clients<br/>agent frameworks, dapps"]
    MER["Payment endpoints<br/>x402 and MPP merchants"]
  end

  subgraph OWNER["Owner side (trusted)"]
    CLI["Owner CLI<br/>passphrase on a terminal"]
    TGO["Telegram owner chat"]
    LINKS["Decision links<br/>Slack, Discord, email"]
    ADMIN["Admin HTTP<br/>owner token"]
    APPR["Team approvers<br/>own Ed25519 keys"]
  end

  subgraph OSUSER["Server OS user: the security boundary (threat model L2)"]
    subgraph SERVER["leeway-mcp process"]
      TOOLS["tools.js<br/>zod-validated MCP tools"]
      FW["firewall.js<br/>strict JSON-RPC parse, no key"]
      GATE["execute.js gate<br/>simulate, policy, approval,<br/>reserve, sign, record"]
      POL["policy.js, policyfile.js, intents.js<br/>limits, grants, sessions, mandates"]
      SIM["onchain.js, contracts.js, sanctions.js<br/>simulation and calldata analysis"]
      APP["approvals.js, owner.js, team.js,<br/>decisions.js, telegram.js"]
      IDEM["idempotency.js"]
      SIGN["signers/<br/>local key, smart account,<br/>Privy, Turnkey, Safe"]
    end
    STATE[("State files<br/>agent key, approvals, grants, sessions,<br/>intents, ledger.jsonl, idempotency/")]
  end

  subgraph PARTLY["Partly trusted"]
    RPC["RPC nodes and bundlers"]
    DATA["Price, risk, quote APIs<br/>DefiLlama, CoinGecko, GoPlus, KyberSwap"]
    CHAN["Transports<br/>Telegram, Slack, Discord, SMTP"]
    PROV["Remote signer providers<br/>Privy, Turnkey, Safe services"]
  end

  subgraph CHAIN["EVM chains"]
    SPM["Coinbase SpendPermissionManager<br/>owner smart wallet"]
    CONTRACTS["Tokens, routers, Safes, modules"]
  end

  MODEL -- "MCP stdio, or HTTP + agent token" --> TOOLS
  FWC -- "JSON-RPC + client token" --> FW
  TOOLS --> GATE
  FW --> GATE
  GATE --> POL
  GATE --> SIM
  GATE --> APP
  GATE --> IDEM
  GATE --> SIGN
  POL --- STATE
  APP --- STATE
  IDEM --- STATE
  SIM -- "eth_simulateV1, reads" --> RPC
  SIM --> DATA
  SIGN -- "signed tx or user operation" --> RPC
  SIGN --> PROV
  RPC --> CHAIN
  GATE -- "x402 / MPP: quote, signed authorization" --> MER
  APP -- "approval requests" --> CHAN
  CHAN --> TGO
  CHAN --> LINKS
  CLI -- "signed decision" --> APP
  TGO -- "button press (chat id checked)" --> APP
  LINKS -- "/decide: HMAC link + CSRF + code or passphrase" --> APP
  ADMIN -- "owner token (deny only with owner key)" --> APP
  APPR -- "signed votes over /team or CLI" --> APP
  CLI -. "signs EIP-712 permission in own wallet" .-> SPM

  classDef boundary stroke-dasharray: 6 4;
  class UNTRUSTED,OWNER,OSUSER,PARTLY,CHAIN boundary;
```

Leeway Guard and the payout tooling run elsewhere:

```mermaid
flowchart LR
  subgraph BROWSER["User's browser"]
    PAGE["Website / dapp<br/>(untrusted page script)"]
    subgraph GUARD["Leeway Guard"]
      INJ["inject.js<br/>wraps EIP-1193 / EIP-6963 providers"]
      CS["content.js<br/>overlay, verdict"]
      BG["background.js + lib/<br/>simulation, screening, poisoning check"]
    end
    WALLET["User's wallet extension"]
  end
  RPC2["RPC, risk and price APIs<br/>(host_permissions only)"]

  PAGE -- "eth_sendTransaction, eth_signTypedData, personal_sign, wallet_sendCalls" --> INJ
  INJ -- "private MessageChannel port" --> CS
  CS --> BG
  BG --> RPC2
  INJ -- "only after the user continues" --> WALLET

  subgraph OWNERPC["Owner's machine"]
    PAY["community/rewards/pay.mjs<br/>dry run by default, journal"]
    KEY[("Treasury key")]
  end
  FILE["Payout file / round files<br/>(untrusted input)"] --> PAY
  KEY --> PAY
  PAY -- "token transfers" --> RH["Robinhood Chain"]

  classDef boundary stroke-dasharray: 6 4;
  class BROWSER,GUARD,OWNERPC boundary;
```

The boundaries, as the threat model (section 3) states them:

1. **Model to server.** The model can only ask. It cannot change limits, approve, create grants, sessions or
   mandates, or read the key.
2. **Agent to owner.** Approval channels are separate from the agent channel and use different credentials.
3. **Server to chain.** Nothing is signed before simulation and policy; execution is limited to the chains the owner
   enabled.
4. **Page to wallet (Guard).** Guard sits between the page's EIP-1193 call and the wallet popup.
5. **Payout file to treasury.** Nothing about token, chain, decimals or totals is taken from the file.
6. **Decision link to decision endpoint.** `/decide` accepts no bearer token, only an HMAC link token, a CSRF pair,
   a same-origin form POST and, to approve, a typed code or the owner passphrase.
7. **Firewall socket.** Clients are untrusted; the upstream is the owner's choice (environment only).

## 3. In scope, ranked by risk

Risk reflects what a bypass would cost (funds moved without the owner, or the owner misled) and how exposed the code
is to untrusted input. Tier 1 is the core the roadmap names for this audit: the policy engine, the execution gate,
the approval paths (all channels and the owner key) and the 0.8 on-chain integration. We ask for tier 1 as the core
quote and tiers 2 and 3 as separately quoted options (see [RFQ.md](RFQ.md)).

LOC are non-blank lines, measured with [`loc.sh`](loc.sh) (tests, fixtures, vendored code, generated files and
CI-checked copies of server code excluded). The code uses long lines (about 78 characters per line on average in
`server/src`), so line counts understate reading effort. Tests add about 20,900 non-blank lines in 80 server test
files plus the extension and community tests.

| Rank | Component | Files | LOC | Risk | What a bypass looks like |
|---|---|---|---:|---|---|
| 1 | **A. Execution gate, MCP tool surface, idempotency** | `server/src/execute.js`, `tools.js`, `wallet.js`, `idempotency.js`, `profiles.js`, `signers/index.js`, `signers/common.js`, `signers/local.js` (8) | 2,996 | Critical | A signing path that skips simulation, policy, approval, reservation or the ledger; a hidden tool that is still callable; a retry that spends twice |
| 2 | **B. Policy engine, ledger and delegation** | `server/src/policy.js`, `policyfile.js`, `intents.js`, `agents.js`, `config.js`, `configfile.js`, `load-config.js`, `canonical.js`, `hosts.js` (9) | 4,230 | Critical | A spend above a limit without a human; a grant, session or mandate that covers more than the owner approved or outlives its revoke; a config or policy file that loosens a limit; ledger tampering not detected |
| 3 | **C. Simulation, contract-call analysis, screening** | `server/src/onchain.js`, `contracts.js`, `allowances.js`, `data.js`, `sanctions.js`, `sanctions-core.js`, `sanctions-update.js` (7) | 2,625 | Critical | A drain, allowance, operator right or authority change valued at $0 or reported as safe; value leaving through a Safe or smart account wrapper unmeasured; a sanctioned recipient missed |
| 4 | **D. Approval paths and owner key** | `server/src/approvals.js`, `owner.js`, `telegram.js`, `decisions.js`, `notify.js`, `content.js`, `outbound.js`, `smtp.js`, `index.js` (HTTP mode, owner endpoints, CLI), `card.js` (MCP Apps card, preview) (10) | 3,071 | Critical | The agent approves its own request; an approval swapped onto other parameters or reused; a forged decision link or Telegram press; the agent token reaching owner endpoints; SSRF through channel settings; phishing text in an approval message |
| 5 | **E. On-chain limits (0.8, opt-in)** | `server/src/onchainLimits.js`, `onchainFunding.js`, `onchainLimitsCli.js`, `site/js/permit.js`, `site/permit.html` (5) | 1,146 | Critical (when enabled) | The agent widens or re-approves a spend permission; a spend the permission does not cover is routed around it; the owner signs a permission other than the one shown |
| 6 | **F. Leeway Firewall** | `server/src/firewall.js` (1) | 701 | High | What is checked is not what is forwarded (parser differentials, typed data, raw transactions); approval swap through the proxy; DNS rebinding or a web page reaching the proxy; a send forwarded twice |
| 7 | **G. Team approvals** | `server/src/team.js`, `teamhttp.js`, `teamlog.js` (3) | 998 | High | A request usable with fewer than N distinct valid votes; a vote replayed or moved to another request; one approver widening the roster |
| 8 | **H. Payment protocols** | `server/src/mpp.js`, `x402index.js`; x402 itself is `payX402` in `execute.js` (counted in A) (2) | 610 | High | A merchant paid more than evaluated, paid twice for one resource, or a different host paid than the one evaluated; a challenge-derived authorization replayed |
| 9 | **I. Pluggable signers (preview)** | `server/src/signers/config.js`, `privy.js`, `turnkey.js`, `safe.js`, `safe-allowance.js`, `safe-propose.js`, `safe-roles.js` (7) | 1,075 | High (off by default) | A provider signs something other than what was checked; a signer error frees spent budget; a Safe spend escapes the measurement, allowance or role |
| 10 | **J. Leeway Guard** | `extension/background.js`, `content.js`, `inject.js`, `popup.js`, `popup.html`, `manifest.json`, `lib/analyze.js`, `lib/calls.js`, `lib/screen.js`, `lib/poison.js`, `lib/badge.js`, `lib/chains.js` (12; plus the shared simulation, screening and verifier code counted in C and K) | 1,384 | High | A page bypasses the overlay, forges Guard's answer, or makes a drainer or an unconfirmed revoke show "Looks safe"; local history readable by the page |
| 11 | **K. Leeway Verified** | `server/src/verified.js`, `verified-core.js`, `verified-verify.js` (3) | 1,528 | Medium | A statement or attestation that says more than the ledger and the owner key back; a revoked or rotated key still verifying |
| 12 | **L. Community payout tooling** | `community/rewards/pay.mjs`, `lib.mjs`, `compute.mjs`, `verify.mjs`, `indexer.mjs`, `community/bounty/lib.mjs`, `round.mjs`, `launch.mjs` (8) | 2,221 | Medium | A payout file that makes the runner pay the wrong token, chain, recipient or amount, or pay twice after a crash; reward results changed while verification still passes; round files accepted without the pinned owner signature |
| 13 | **M. Framework adapters** | `server/src/adapters/index.js`, `firewall.js`, `vercel-ai.js`, `openai-agents.js`, `langchain.js`, `agentkit.js` (6) | 1,039 | Medium | An adapter that reports a parked or unknown outcome as done, or answers from its own memory instead of asking Leeway under the same key |
| 14 | **N. Supporting code** | `server/src/console.js` (doctor, dashboard), `radar.js`, `ledgerexport.js`, `pdf.js`, `equities.js`, `policycli.js`, `init.js` (7) | 2,872 | Low to medium | Secrets in `doctor` or dashboard output; a dashboard reachable without the owner token; a radar pause that loosens; an export that misstates the ledger; equity caps bypassed |
| | **Total** | **88 files** | **26,496** | | |

Copies that CI keeps identical to the server code (`extension/lib/onchain.js`, `extension/lib/sanctions-core.js`,
`extension/lib/verified-core.js`, `site/js/onchain.js`, `site/js/verified-core.js`) and the generated
`extension/lib/sanctions-list.js` are reviewed once, through their server originals; the drift checks are
`server/scripts/sync-site.mjs --check` and `extension/scripts/sync-core.mjs --check`.

**Where to start in tier 1.** `execute.js` `gate` and its callers (`executeTx`, `executeSwap`, `payX402`, the MPP
payer), then `policy.js` `evaluate`, `reserveSpend`, `append`, `verifyLedger`, `ledgerRewind`, `claimGrant`,
`matchSession`, `claimMandate`, then `approvals.js` `hashParams`, `decide`, `consume`, then `onchain.js`
`simulateTx`, `approvalCalls`, `accountWalk` and `contracts.js` `contractCallCheck`. The threat model rows S1 to S39
name the function behind each control.

**Optional add-ons** (quote separately if you offer them): the isolation setups in `deploy/docker/` and
`deploy/systemd/` against [ISOLATION.md](../ISOLATION.md); the release and supply-chain workflows in
`.github/workflows/` (`npm-publish.yml`, `docker-image.yml`, `ci.yml`).

## 4. Out of scope

- **Third-party contracts**: Coinbase `SpendPermissionManager` and Smart Wallet, Safe and its modules (AllowanceModule,
  Zodiac Roles), the KyberSwap router, Circle USDC, the ERC-4337 EntryPoints, Permit2. Leeway's *use* of them (what it
  signs, what it assumes about their behaviour) is in scope. SpendPermissionManager has its own published reviews
  (see Coinbase's `spend-permissions` repository); Leeway pins its codehash.
- **Third-party services**: RPC providers, bundlers, GoPlus, DefiLlama, CoinGecko, KyberSwap's API, Telegram, Slack,
  Discord, mail providers, Privy, Turnkey, the Safe Transaction Service. A Leeway path that fails *open* when one of
  them is down or returns garbage is in scope; a service returning plausible wrong data is the known limitation L5.
- **Dependencies** (`@modelcontextprotocol/sdk`, `viem`, `zod`, the vendored Base Account SDK in `site/vendor/`),
  except how Leeway uses them.
- **The website** (`site/`) other than the on-chain permission signing page (`site/permit.html`, `site/js/permit.js`,
  in component E). The playground, the verify pages and the content are covered by the public bug bounty.
- **Community bots and data jobs**: `community/contest` (bot and draw), `community/radar-bot`, `community/quests`,
  `community/holders`, `community/metrics`, `community/supply`, `community/announce`, `community/x402-index`
  crawlers, `community/bounties` (the standing per-report program, not active), `community/treasury` export.
- **The $LEEWAY token contract and the Pons launchpad** (not written by Leeway).
- **Hosted infrastructure**: the leeway.icu web server and its deployment (`deploy/leeway-web/`).
- **Code on branches that are not merged to the baseline commit** (for example team grants for distributed teams,
  still a preview on a branch).
- **Attacks that need code running as the server's OS user or root**, except where the documentation claims a
  protection against them (section 6, AM2).
- **Denial of service by volume**, rate limits of free public APIs, missing best-practice headers with no shown
  impact, social engineering of the owner or maintainers, physical attacks.
- **Mainnet testing of any kind.** All testing on local stubs, forks and testnets.

## 5. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Agent key | `LEEWAY_AGENT_KEY` or `~/.leeway-mcp/agent-key.json` (mode 600) | Signs every agent spend; whoever holds it spends the agent wallet with no policy (L1) |
| Owner funds and spend permission (0.8) | The owner's Coinbase Smart Wallet; `spend-permission.json`; registered in SpendPermissionManager | The contract caps what the agent key can pull per period |
| Owner key | Ed25519, private half encrypted with the owner passphrase (scrypt + AES-256-GCM) | Signs approvals, grants, sessions, mandates, agent registry entries, Verified statements and key documents |
| Approvals, grants, sessions, intent mandates | `approvals.json`, `grants.json`, `sessions.json`, `intents.json`, plus their ledger records | Each lets specific spends through without a new prompt |
| Policy configuration | `LEEWAY_*` environment, the untrusted `config.env` (tighten-only), the policy file (tighten-only) | Defines what the agent may do |
| Spend ledger | `ledger.jsonl` (hash-chained), `ledger.head.json` | Daily budgets, velocity, counterparty budgets, single use of approvals and the audit trail are computed from it |
| Owner channel credentials | Telegram bot token and chat id, admin token, decision-link secret, webhook secrets, Slack/Discord/SMTP settings (environment only) | Decide what counts as the owner |
| Agent tokens | `LEEWAY_HTTP_TOKEN`, the multi-agent registry (SHA-256 of each token), firewall client tokens | Identify the agent; must never reach owner endpoints |
| Team roster and approver keys | `LEEWAY_APPROVERS_FILE`, anchored in the ledger; each approver's own key | Who may vote |
| Idempotency store | `idempotency/` next to `approvals.json` | Decides whether a retry runs again |
| Verified issuer key | Server-held, mode 600 | Signs attestations ("this server's ledger says") |
| Guard user data | Browser `storage.local`: settings, last checks, used counterparties | User privacy; the poisoning check |
| Treasury key (community) | Owner's machine only | Pays rewards and prizes |

## 6. Attacker models

**AM1. The agent, through MCP only (primary model).** The model and everything it reads are hostile (prompt
injection). It can call any tool the profile exposes, with any arguments, in any order, in parallel, across restarts,
over stdio or HTTP with a valid agent token. In multi-agent mode it is one agent trying to use another's budget or
permissions. The same attacker reaches the Firewall's JSON-RPC port with a valid client token and uses the framework
adapters. **Every finding under AM1 is in scope.**

**AM2. A process running as the server's OS user (stated limitation, L1/L2).** A coding agent with a shell or a
file-write tool as the same user can read the agent key, change `LEEWAY_*` limits in the client config and restart
the server, replace files, read the Telegram bot token and rewrite the ledger. Leeway does **not** claim to stop
this; full protection needs OS isolation ([ISOLATION.md](../ISOLATION.md)), and the opt-in on-chain limits bound it
for the owner's funds. What Leeway does claim against this attacker, and what is in scope:

- with an owner key, hand-edited `approvals.json`, `grants.json`, `sessions.json`, `intents.json` or agent registry
  entries count for nothing, and the CLI cannot approve without the passphrase from a terminal;
- the untrusted `config.env` and the policy file can only tighten, never loosen;
- ledger edits, removals, reorders and insertions are detected, and the documented rewind checks (head marker,
  ledger records of grants, sessions, mandates and decisions) stop delegated spending;
- an approval's single use is recorded in the ledger before signing.

A finding that needs same-user access but breaks one of these claims is in scope. One that uses only the access L2
already concedes (reading the key, editing the environment, rebuilding the whole ledger with its marker) is a known
limitation; tell us if the documentation understates it.

**AM3. Network attacker.** On the path between the server and RPC nodes, price and risk APIs, Telegram, webhooks and
mail servers; a remote client of HTTP mode, the decision endpoint or the Firewall; a web page in the owner's browser
attempting CSRF, DNS rebinding or link-preview "clicks" on decision links. HTTP mode has no built-in TLS (L7, a
documented deployment requirement). In scope: authentication bypasses, token leaks, SSRF through outbound requests,
CSRF on `/decide`, downgrade of SMTP STARTTLS, and any check that fails open when a response is missing, slow or
malformed. A lying RPC or price feed is L5, except where Leeway should have failed closed.

**AM4. Malicious dapp (Guard).** Any page script, from `document_start` on: it controls the request it sends to the
wallet, can define or replace providers (EIP-1193, EIP-6963), can race Guard's messages and can craft typed data,
batches (`wallet_sendCalls`) and calldata of any shape. Goals: get past the overlay, forge Guard's verdict, make a
dangerous request look safe, read Guard's local data.

**AM5. Malicious payment endpoint.** An x402 or MPP merchant controls the 402 challenge (price, asset, network, pay-to
address, scheme, expiry, splits, extra fields), its redirects and its answers to the paid request. Goals: charge more
than evaluated, get paid twice for one resource, be paid as another host, obtain a long-lived or re-usable
authorization, smuggle a delegation (Permit2 approval, `authorizedSigner`, `keyAuthorization`) into a credential.

**AM6. A single team approver or chat member.** In team mode, one approver (or a non-approver in the group chat)
tries to approve alone, vote twice, replay or move a vote, edit a deny out, or change the roster without the quorum.

**AM7. Hostile input to the owner's tools.** A tampered payout file, rewards data or round file given to
`community/rewards/pay.mjs` or the round tooling; hostile text in approval requests aimed at the owner (fake links,
`@everyone`, URLs in token symbols).

**AM8. A compromised or faulty remote signer provider** (preview signers): returns a transaction other than the one
requested, times out after signing, or answers 5xx after broadcasting.

## 7. Invariants to try to break

Each invariant is a property we believe holds today under the attacker models above. Breaking one is a finding;
the threat model rows give the intended mechanism.

| # | Invariant | Attacker | Threat model |
|---|---|---|---|
| I1 | **No spend above a configured limit without a human decision.** Per-transaction limit, remaining daily budget, counterparty budget, velocity limits and per-agent limits park the spend; the hard cap, deny list, allow list and flagged counterparties deny it even when an approval is presented. Parallel requests, in one process or across processes sharing a ledger, never pass against the same remaining budget | AM1 | S1, S3, S7, S18 |
| I2 | **Only the owner (or the team quorum) decides.** No MCP tool, agent token, Firewall client, MCP Apps card, adapter or untrusted file approves a request or creates, extends or ends a grant, session or mandate. With an owner key, none of them counts without a valid owner signature or the server's Telegram attestation | AM1, AM2 (claimed part) | S2, S8, S8b, S8c, S20, S28 |
| I3 | **An approval covers exactly the action it was bound to, once, inside its use window, for the agent that asked.** Changing any parameter, the agent or the Firewall client invalidates it; a second use is refused in any process even if `approvals.json` is rolled back | AM1, AM2 | S3, S19, F3 |
| I4 | **A lost answer never causes a second spend with the same idempotency key.** The same key with the same arguments replays the recorded outcome; a key in flight, a key with other arguments and a damaged or interrupted record are answered "outcome unknown", never "nothing was sent"; a parked call keeps its approval id and the approval is used once | AM1 | S39, F9 |
| I5 | **A revoked, ended or expired grant, session or mandate never covers a spend.** None of them ever waives a deny, the hard cap, a velocity limit, unknown reputation, unpriced value, an allowance or authority change, or a tokenized-stock buy; each spend is charged to exactly one of them | AM1, AM2 (claimed part) | S8, S8b, S8c |
| I6 | **Ledger tampering is detected.** An edited, removed, reordered or inserted entry fails `verify_ledger` and `doctor`; a ledger that fails verification or went backwards (as defined by the head marker and the ledger records of grants, sessions, mandates and decisions) stops approvals, grants, sessions and mandates | AM2 (claimed part) | S14, S8b, L3 |
| I7 | **Anything that grants an allowance, an operator or delegation right, or changes who controls an account or contract needs a human**, whatever its USD value, on the agent wallet and on every account in the wrapper chain (Safe, smart account, module, multicall) | AM1 | S4, S4b, S4c |
| I8 | **Missing knowledge fails closed.** A failed or untraced simulation, unpriced outgoing value, unknown reputation, an unreadable balance, an invalid setting or an unreadable policy file never results in an automatic allow | AM1, AM3 | S5, S5b, S16, G5 |
| I9 | **What is checked is what is signed or forwarded.** The Firewall forwards its canonical re-encoding, never the client's bytes; a remote signer's signed transaction serializes to the checked one; the x402 host that is evaluated is the host that is paid (no redirects); a swap is re-checked after its route is rebuilt | AM1, AM5, AM8 | F1, F2, P2, S6, L4 |
| I10 | **Untrusted configuration can only tighten.** `config.env` and the policy file never raise a limit, widen a list, turn a protection off or redirect an environment-only setting (channels, signers, upstream, state paths, MPP, on-chain settings) | AM2 (claimed part) | S16, S27, S38, P4 |
| I11 | **With on-chain limits on, the agent never widens its own permission and is never routed around it.** Approving a spend permission is an authority change that needs a human; the only exempt call is the planner's own pull of the stored owner-signed permission; a spend the permission does not cover goes to owner approval, never around it | AM1 | S15, L1 |
| I12 | **A sanctioned recipient is denied on every path** (agent wallet, every signer, the Firewall, Guard), through any wrapper, batch or forwarder, and no approval, grant, session or mandate covers it | AM1, AM4 | S29, F8, P8 |
| I13 | **One agent never uses another agent's budget, approval, grant, session or mandate**, and the global limits hold across all agents | AM1 | S18, S19 |
| I14 | **In team mode, a request is usable only with N distinct valid votes recorded in the ledger**, a deny vetoes, and the roster changes only with the current roster's quorum | AM6 | S22, S31 |
| I15 | **Guard never shows "Looks safe" for a revoke the simulation does not confirm**, never shows it when the simulation failed or a sanctioned party is involved, and a page cannot forge or pre-empt Guard's verdict | AM4 | G1, G3, G5, S29 |
| I16 | **The agent key and owner secrets never leave the process** through a tool result, log line, error, `doctor`, the dashboard, a webhook or an approval message | AM1, AM3 | S9, S13, F7 |
| I17 | **A decision link works once, for the request, parameters and agent it was minted for**, cannot approve without the page's code (or the owner passphrase with an owner key, or never in team mode), and cannot be triggered cross-site or by a preview bot | AM1, AM3 | S23, S24, S25 |
| I18 | **A Leeway Verified statement or attestation never says more than the ledger and the owner key back**, and a revoked key never verifies | AM1, AM2 (claimed part) | S21, S21a, S21b |
| I19 | **The payout runner never pays the wrong token, chain, recipient or amount, or anyone twice**, whatever the payout file says and across crashes and re-runs | AM7 | C1, C2, C3 |

## 8. Build and run the tests

Requirements: Node.js 18.17 or later (CI runs 18 and 22), npm, git, a POSIX shell for `loc.sh`. No keys, accounts
or network access are needed for the offline suites.

**Keep the tests away from any real Leeway state.** Run them with `HOME` (and `USERPROFILE` on Windows) pointed at a
scratch directory and no `LEEWAY_*` variables in the shell. `npm test` sets `LEEWAY_CONFIG=none`, so a developer's
`~/.leeway-mcp/config.env` is not read, but the scratch home is the reliable guard.

```
git clone https://github.com/Leeway-mcp/Leeway-mcp.git && cd Leeway-mcp
git checkout <baseline commit>

export HOME="$(mktemp -d)"            # scratch home; also unset any LEEWAY_* variables

cd server
npm ci
npm test                              # every offline suite in order (scripts/run-tests.mjs; --list, --from <n>)
node test/boot.js                     # boot test, run separately in CI

cd ../community
npm ci
npm test                              # payout runner and time-weighted balance code (holder epoch files are refused)
npm run test:bounty-round             # Break Leeway round tooling
```

`npm test` runs the extension's unit tests too (`extension/test/*.test.mjs`), the drift checks for the shared core,
and the regression suites from earlier internal rounds (`test/security*.js`, `test/redteam*.js`,
`test/review-075.js`). Single suites have their own scripts in `server/package.json` (`test:policy`, `test:firewall`,
`test:idempotency`, `test:team`, `test:onchain`, `test:signers`, ...). Tests that call live networks skip cleanly
when the network is not reachable.

Useful fixtures for writing proofs of concept: `server/test/fixtures/chain-stub.mjs` (a local chain stub that
refuses every broadcast), `sim-v1.mjs` (`eth_simulateV1` responses), `goplus-clean.mjs`, `signer-mocks.mjs`.
`server/test/redteam.js` drives the server through the MCP interface against the stub and is a good template.

Run the server against a testnet for manual testing: `LEEWAY_EXECUTION_CHAINS=base-sepolia`, a throwaway agent key
(`npx leeway-mcp init-wallet` with the scratch home), `npx leeway-mcp doctor` to check the setup. The
[threat model](../THREAT_MODEL.md) and the feature docs list every `LEEWAY_*` setting.

## 9. End-to-end harnesses

| Harness | What it covers | How to run | State |
|---|---|---|---|
| On-chain limits, fork run | Leeway's MCP tools and CLI against the deployed SpendPermissionManager code on a local fork of Base Sepolia: owner signature, payments inside the allowance, refused over-limit spend, a direct pull reverting, a new period, revoke, ledger reconciliation | `cd server && ANVIL_BIN=/path/to/anvil npm run test:onchain-e2e` (needs Foundry's anvil and a public Base Sepolia RPC; not in `npm test`) | Passed 2026-12-06 ([E2E-ONCHAIN.md](../E2E-ONCHAIN.md)) |
| On-chain limits, live run | The same flow on Base Sepolia with faucet funds and a public bundler | `node scripts/e2e-onchain-limits.mjs --live` ([E2E-0.8.md](../E2E-0.8.md)) | Owner step, not run yet |
| Pluggable signers | Record/replay cassettes of every provider HTTP and RPC exchange; replay is offline and in `npm test` (89 checks over 20 cassettes) | `npm run test:signers-e2e`; live recording `--record` ([E2E-SIGNERS.md](../E2E-SIGNERS.md)) | Replay in CI; live run not done |
| MPP preview | One live MPP charge against an `mppx` merchant on a testnet | [E2E-MPP.md](../E2E-MPP.md) | Not run yet |
| Container | The Docker smoke test's checks without Docker, against the packed package | `npm run test:container-smoke` | In `npm test` |

## 10. Prior internal security work

All of the work below was done by the project itself or reported privately by an outside researcher; none of it is
an external audit. The internal rounds include red-team runs by AI agents working for the project and hands-on
reviews of release candidates before publishing. Details of individual issues are in the published security
advisories where they exist; this summary gives only counts and classes. Counts come from the public CHANGELOG and
commit messages on `main`.

| Date | Release | Rounds | Classes of issues fixed |
|---|---|---|---|
| 2026-12-03 | 0.7.2 | 1 outside researcher report, 1 internal review | Allowances valued at $0 passing as micro-payments; approvals without expiry; self-approval by an agent on the same machine (owner key introduced); parallel requests overrunning budgets; x402 payments reported failed not counted; counterparty name variants |
| 2026-12-04 | 0.7.4 | 1 outside researcher report (same researcher), 1 internal review, 1 internal red-team round | Calls that move no asset counted as $0; $0 transactions not counted for velocity; x402 redirects; takeover through the agent's own smart account; operator and delegation rights; malformed approval calldata; swap route and router pinning; durable single use of approvals; reputation failing open |
| 2026-12-04 | 0.7.5 | 1 internal red-team round on the candidate, 3 further internal reviews, 1 release-gate review, 1 hands-on review; plus reviews of the config file and of budget sessions | Value leaving through allowlisted Safes and smart accounts (now measured by balance diffs); account-like contracts; approval id entropy and ledger-recorded decisions; Telegram buttons bound to their request; settings failing closed; host canonicalisation; untrusted config file tighten-only; session redirects, public suffixes and ledger rewinds |
| 2026-12-05 | 0.9.0 | 1 red-team round on the Firewall (regression suite `redteam-09g`) | Parser differentials between the proxy and the upstream; non-canonical forwarding; loosely validated typed data; approvals not bound to the Firewall client |
| 2026-12-05 | 0.9.1 | Red-team round I plus further red-team and hands-on review rounds (regression suite `redteam-09i`, 94 checks) | Safe module and proposal accounting; remote signer transaction substitution and unknown outcomes; Firewall fee fields; decision link passphrase transport and guessing; scheme-less URLs in approval messages; outbound address forms (SSRF); channel status reporting; Verified in team and multi-agent mode |
| 2026-12-05 to 06 | 1.0.0 | 7 red-team rounds (K, M, N, O, P, Q, R) before integration, 1 hands-on review of the MPP preview, 1 hands-on release review | Silent truncation in approval cards; injection through and staleness of the x402 facts index; ledger export truncation and CSV injection; screening bypasses through batches, forwarders, revoke shapes and signers; fake-node and look-alike Firewall answers against the adapters; an unpinned team log verify passing as proof; attestations saying more than their entry; MPP re-signing, delegation fields and double payment |
| 2026-12-06 | 1.0.1, Guard 0.4.0 | 2 red-team rounds (S: Zodiac Roles signer; V: Break Leeway round tooling), 1 internal review of idempotency keys with a retest, 1 internal red-team round on the first Guard 0.4.0 build, 1 hands-on release review | Self-payment and plan lifecycle through a Roles modifier; round files and site page claims; idempotency store corruption, interrupted writes, failures after forwarding, clock jumps and unbounded growth; screening in Guard bypassed through wrapped or packed calldata and deep typed data; revoke display next to "Looks safe"; adapters answering "unknown" from memory |

In total, between 2026-12-03 and 2026-12-06, as far as the public record shows: **14 internal red-team rounds**
(0.7.4, the 0.7.5 candidate, the 0.9.0 Firewall, I, K, M, N, O, P, Q, R, S, V and the first Guard 0.4.0 build),
**at least 5 hands-on reviews** of release candidates (0.7.5, the 0.9.1 rounds, the MPP preview, 1.0, 1.0.1),
**9 further internal reviews** (0.7.2, 0.7.4, three of the 0.7.5 candidate, its release gate, the config file,
budget sessions, idempotency keys) and **2 reports from one outside researcher**. The exact split between "red team"
and "review" for the 0.7.5 rounds is approximate. Each round's fixes landed with regression tests that stay in
`npm test`. The project runs a public bug bounty (Break Leeway,
[SECURITY.md](../../SECURITY.md)); it is a bug hunt, not an audit.

What these rounds did not do, and why we want an external audit: they were run by the same project that wrote the
code, mostly against one feature at a time and often under release pressure; they did not cover the combinations of
features end to end as a whole, and they produced no report a third party has signed.

## 11. Documents to read first

| Document | Why |
|---|---|
| [THREAT_MODEL.md](../THREAT_MODEL.md) | Every control with the code that enforces it (S1 to S39, G1 to G5, C1 to C5, F1 to F9, P1 to P8) and the known limitations (L1 to L23) |
| [SECURITY.md](../../SECURITY.md) | Reporting, the bug bounty's scope and safe harbour |
| [security/OWASP-MCP.md](../security/OWASP-MCP.md) | The OWASP MCP Top 10 mapped to Leeway, with gaps |
| [ISOLATION.md](../ISOLATION.md) | The OS-isolation setups that L2 relies on |
| [POLICY.md](../POLICY.md), [INTENTS.md](../INTENTS.md), [MULTI_AGENT.md](../MULTI_AGENT.md), [TEAM.md](../TEAM.md) | Policy as code, mandates, agents, team approvals |
| [FIREWALL.md](../FIREWALL.md), [SIGNERS.md](../SIGNERS.md), [ONCHAIN_LIMITS.md](../ONCHAIN_LIMITS.md), [MPP.md](../MPP.md), [APPROVAL_CHANNELS.md](../APPROVAL_CHANNELS.md) | Component behaviour and settings |
| [VERIFIED.md](../VERIFIED.md), [specs/leeway-verified-v1.md](../specs/leeway-verified-v1.md) | Verified statements, attestations and keys |
| [CHANGELOG.md](../../CHANGELOG.md) | Security sections per release |

## 12. Open points before the engagement starts

- The baseline commit, and whether the 0.8 live testnet run ([E2E-0.8.md](../E2E-0.8.md)) is done before the audit
  starts or is part of what the firm observes.
- Whether team grants for distributed teams (a preview on a branch today) are merged and added to component G.
- Which optional tiers and add-ons are bought (see [RFQ.md](RFQ.md)).
- Whether the firm gets the full text of the internal round reports under NDA, or only this summary and the public
  advisories.
