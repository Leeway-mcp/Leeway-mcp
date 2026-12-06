# Leeway external audit: request for quote

Status: draft, ready for the owner to send (2026-12-06). Fill in the bracketed fields before sending. No firm is
chosen. The technical scope is [SCOPE.md](SCOPE.md).

## Text to send

> **Subject:** Request for quote: security audit of Leeway (MCP server for AI-agent spending, browser extension)
>
> Hello,
>
> We would like a quote for a security audit of Leeway, an open-source (MIT) guardrail layer for AI agents that
> spend money. Leeway is an MCP server (`leeway-mcp` on npm) that simulates every spend, checks it against limits in
> code, asks a human where the policy says so, and records it in a hash-chained ledger. It also ships a JSON-RPC
> proxy that applies the same checks in front of any wallet, optional on-chain limits through Coinbase Spend
> Permissions, and a browser extension (Leeway Guard) that shows what a transaction or signature really does. The
> code is JavaScript (Node.js), about 26,500 non-blank lines in scope across 88 files, plus about 21,000 lines of
> tests. Repository: https://github.com/Leeway-mcp/Leeway-mcp. Leeway has had internal red-team rounds and
> hands-on reviews; it has never had an external audit.
>
> **Scope** (details, file lists and line counts in `docs/audit/SCOPE.md` in the repository):
>
> - Core (tier 1): the execution gate and MCP tool surface, the policy engine and ledger with delegation (spend
>   grants, budget sessions, intent mandates, multi-agent budgets, policy as code), transaction simulation and
>   contract-call analysis, every owner approval path (CLI, Telegram, owner HTTP endpoint, decision links in Slack,
>   Discord and email, the owner key), and the on-chain limits integration with Coinbase Spend Permissions. About
>   14,000 lines.
> - Option (tier 2): the JSON-RPC proxy (Leeway Firewall), team approvals, x402 and MPP payments, pluggable signers
>   (Privy, Turnkey, Safe; preview), and the Leeway Guard browser extension. About 4,800 lines.
> - Option (tier 3): Leeway Verified attestations, the community payout tooling, framework adapters and supporting
>   code. About 7,700 lines.
> - Optional add-ons: the Docker and systemd isolation setups; the release and supply-chain workflows.
>
> The scope document lists 19 invariants we believe hold (for example "no spend above a configured limit without a
> human decision", "a lost answer never causes a second spend with the same idempotency key", "ledger tampering is
> detected") and the attacker models, including the limitation we state openly: a process running as the server's
> own OS user is outside what Leeway claims to stop.
>
> **Deliverables:**
>
> 1. A written report: every finding with a severity rating, affected code, reproduction steps or a proof of
>    concept, and a recommended fix; a summary of what was reviewed and how, and of anything not covered.
> 2. A retest of our fixes, with an updated report stating the status of each finding.
> 3. Permission to publish the final report (or a public summary of it) in our repository, and to list findings and
>    fixes in our changelog.
>
> **Timeline:** we would like to start in **[start window, e.g. a month]**, after our on-chain limits testnet run.
> Please propose the effort (in person-days) for tier 1, and separately for each option, the calendar time, and the
> retest window you include.
>
> **What we provide:** a frozen commit for the engagement; the threat model (`docs/THREAT_MODEL.md`, every control
> mapped to code), the scope document and the feature docs; offline test suites that run with `npm test`, chain stubs
> and fixtures for proofs of concept, and the fork-based end-to-end harness for the on-chain limits; a summary of
> our internal security work; a named contact who answers questions within **[one working day]** during the engagement;
> and a private channel for findings (GitHub private advisories or encrypted email).
>
> Please include in your reply the information in the attached checklist.
>
> Thank you,
> **[name]**, Leeway
> security@leeway.icu

## Checklist: what to ask any firm

Use the same questions for every firm so the answers can be compared. None of them presumes a particular answer.

**Methodology**

- How do you split manual review, tooling (static analysis, fuzzing, property tests) and dynamic testing? Which
  parts of our scope would you test dynamically (against a local chain, a fork, a testnet)?
- How will you cover the invariants in SCOPE.md section 7? Will the report say, invariant by invariant, what was
  tried?
- How do you handle the same-OS-user limitation (attacker model AM2): which claims would you test, and how do you
  rate a finding that needs local access?
- What severity scale do you use (and how does it map to impact and likelihood)? Can it be mapped to the tiers in our
  SECURITY.md?
- Do you review how we use third-party contracts and services (Coinbase Spend Permissions, Safe modules, Permit2,
  x402 facilitators) even though their code is out of scope?

**Team**

- Who would work on it (names or profiles), and how many people for how long?
- What experience does the team have with Node.js and TypeScript services, EVM transaction simulation, EIP-712,
  ERC-4337, browser extensions, and MCP or other AI-agent tooling?
- Will the same people do the retest?

**Past work**

- Links to two or three public reports of comparable scope (an off-chain service that signs transactions, a wallet
  or wallet extension, payment or agent infrastructure).
- Can we speak with a past client?

**Retest policy**

- What does the retest include (number of rounds, time window after the report, new code introduced by fixes)?
- How are findings marked in the final report (fixed, partly fixed, acknowledged, not fixed)?

**Disclosure and publication**

- May we publish the full final report? If not, what may we publish (a summary, the findings list)?
- What is your process if you find a critical issue during the engagement: when do you tell us, through which
  channel?
- Do you publish findings yourselves, and on what timeline? Will you follow our SECURITY.md disclosure terms?
- How are draft reports and proofs of concept stored and shared, and who on your side can see them?

**Commercial and practical**

- Your quote for tier 1 and for each option and add-on separately, what is included, and payment terms.
- Earliest start date, calendar duration, and how a scope change during the engagement is handled.
- Do you need an NDA, and do you want the full internal round reports or only the public summary?
- Conflicts of interest: do you currently work for a project that competes with Leeway or for the third parties
  named in the scope?

**Wording we will use afterwards**

- Ask the firm to confirm in writing what we may say publicly once the report is out (for example "reviewed by
  [firm] in [month], report at [link]"), so our site and docs say exactly that and no more.
