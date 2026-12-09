# Security policy

Leeway sits between AI agents and money, so security reports get top priority. This page explains what we support, how to report a problem privately, and what you can expect from us.

The design and its known limits are written up in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Supported versions

Leeway is in beta testing (`leeway-mcp` 1.0.x). Only the latest release of each component gets security fixes. Fixes ship as a new release, not as patches to old ones.

| Component | Where | Supported |
|---|---|---|
| Leeway MCP server | [`leeway-mcp` on npm](https://www.npmjs.com/package/leeway-mcp), [`server/`](server/) | latest release (1.0.x today) |
| Leeway Guard extension | Chrome Web Store, Firefox Add-ons, [`extension/`](extension/) | latest store version (0.4.x once 0.4.0 is in the stores; 0.3.x until then) |
| Website | [leeway.icu](https://leeway.icu), [`site/`](site/) | the live site |
| Community payout tools | [`community/`](community/) (contest draw, payout runner for contest, season and bounty prizes) | `main` |

Older versions get no fixes. Please upgrade first and check whether the problem is still there.

## Reporting a vulnerability

**Do not open a public issue, pull request or discussion for a security problem, and do not post details in the Telegram group.**

Report privately, in this order of preference:

1. **GitHub private vulnerability reporting:** go to the repository's **Security** tab and click **Report a vulnerability**, or open [this link](https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new) directly. Only the maintainers can see the report. We can work on the fix with you in a private fork and credit you in the published advisory.
2. **Email:** [security@leeway.icu](mailto:security@leeway.icu) with `SECURITY` in the subject ([support@leeway.icu](mailto:support@leeway.icu) with the same subject also reaches us). If you want to encrypt the details, say so in your first email and we will set up an encrypted channel with you.

Please include what you can:

- the affected component and version (the `leeway-mcp` version from `npm ls leeway-mcp` or the server log line `vX.Y.Z ready`, the extension version from the browser's extensions page, or the commit)
- steps to reproduce, or a proof of concept
- the impact you think it has (for example "the agent can sign above `LEEWAY_HARD_CAP_USD`")
- a suggested fix, if you have one

Use throwaway keys and testnets for your proof of concept. Never send us a real private key or seed phrase, and do not move funds that are not yours.

## What to expect from us

| Step | Target |
|---|---|
| Acknowledge your report | within 72 hours |
| First assessment (confirmed or not, severity, next steps) | within 7 days |
| Fix for a critical issue (loss of funds, key exposure, policy or approval bypass) | as fast as we can, aiming for 14 days |
| Fix for a high, medium or low issue | in a following release, aiming for 30 to 90 days depending on severity |
| Public advisory | after a fix is released, at a date agreed with you |

These are targets for a small team, not guarantees. If we are going to miss one, we will tell you. We keep you updated until the issue is closed, and we credit you in the advisory and the [CHANGELOG](CHANGELOG.md) unless you prefer to stay anonymous.

## Bug bounty: Break Leeway

Valid reports are eligible for **[Break Leeway](https://leeway.icu/break-leeway.html)**, our public bug bounty. Everything on this page still applies: report through the private channels above, and the scope and safe harbour below are the program's scope and safe harbour. The program page adds:

- **Severity tiers.** Critical: an agent spends past its limits or gets around owner approval without the owner key being compromised. High: a deny list or simulation bypass that leads to a loss. Medium: a defense-in-depth gap. Low: an information leak or a UX problem with a security angle.
- **Rules.** Test only on testnets and your own wallets; no mainnet theft; report privately; keep details private for 90 days after your report or until the fix is published (on npm, or in the browser stores for Leeway Guard), whichever comes first (or a date we agree on); one report per issue; the first valid report wins, and duplicates get credit only.
- **Two programs, one active.** [`community/bounty/`](community/bounty/README.md) holds **Round 1** (below), the ranked contest that runs now: its owner-signed program, scoreboard and payout file. [`community/bounties/`](community/bounties/README.md#break-leeway-security-bounties) holds the **standing per-report program** (amounts per tier in [`program.json`](community/bounties/program.json), all unset): it is **not active during Round 1**, and neither are holder pledges (no pledge mechanism exists, so never send tokens to anyone for a pledge).
- **Hall of Fame** of credited researchers, matching the CHANGELOG. A report is credited in public once it is fixed or disclosed; until then nothing about it is published.
- **Round 1**, a one-time ranked contest: points for verified findings reported privately during a fixed window, a public leaderboard, and $LEEWAY prizes for the top 3 by points. Rules for hunters: [docs/BREAK_LEEWAY.md](docs/BREAK_LEEWAY.md); tooling and signed files: [`community/bounty/`](community/bounty/README.md). Leeway is in beta testing, bugs are expected, small bugs count too, and testing is on testnets only. Prizes: top 3 in $LEEWAY (1st 1,750,000 · 2nd 1,050,000 · 3rd 700,000), paid by the owner after the round; it runs from 2026-12-09 14:00 UTC to 2026-12-23 14:00 UTC (owner-signed program); reports outside that window are handled exactly as this page describes.

Rewards are payment for security work, not an investment, interest or yield, and $LEEWAY is not required to use Leeway. Rewards are not available where prohibited by law.

## Scope

In scope:

- **MCP server (`server/`)**
  - making the agent sign above its limits, on a chain that is not enabled, or without the approval the policy requires
  - forging, reusing or replaying an approval or a spend grant, or getting the agent to approve its own spend
  - leaking the agent key through any tool, log, error, dashboard or `doctor` output
  - a simulation or risk result that hides a harmful effect (a drain reported as safe), or a check that fails open where it should fail closed
  - HTTP mode: the agent token reaching owner endpoints (`/approvals`, `/dashboard`), or any authentication bypass
  - editing the ledger without `verify_ledger` / `doctor` noticing (the threat model says what the hash chain can and cannot detect)
- **Leeway Guard (`extension/`)**
  - a site that bypasses the overlay, or makes a dangerous transaction or signature look safe
  - data leaving the browser beyond what the [privacy policy](PRIVACY.md) describes
  - a page script that can read the extension's local history or saved recipients
- **Website (`site/`)**: XSS or content injection on leeway.icu, the playground showing a wrong verdict for a crafted transaction, anything that could be used to phish our users from our own domain
- **Community payout tools (`community/`)**
  - a reward or contest file that makes `rewards/pay.mjs` pay the wrong token, chain, recipient or amount, or pay anyone twice
  - a way to change reward results so that `verify.mjs --recompute` still passes
  - a way to predict or steer the contest draw, or to enter it more often than the rules allow
  - the contest bot leaking entrants' Telegram ids or its token

Out of scope:

- losses from limits you configured yourself, or from mainnet chains you chose to enable
- third-party services (RPC providers, GoPlus, DefiLlama, CoinGecko, KyberSwap, bundlers, Telegram) returning wrong data or being down, unless Leeway fails open where it should fail closed
- attacks that need code already running as your OS user, or root, on the machine that runs the server (the threat model explains why; cheap hardening ideas are still welcome)
- social engineering of the owner or of the maintainers, physical attacks
- denial of service by volume (rate limits of free public APIs), spam, missing best-practice headers with no shown impact
- the $LEEWAY token contract and the Pons launchpad: Leeway did not write them
- output of automated scanners without a demonstrated impact

If you are unsure, report it anyway. We would rather read a report that turns out to be out of scope than miss a real one.

## Safe harbour

We will not take legal action against you, or ask anyone else to, for security research done in good faith under this policy. Good faith means you:

- make an effort to avoid privacy violations, data destruction, and interruption or degradation of services
- test only against your own installation, your own wallets and testnets, never against other people's funds, wallets, servers or accounts
- do not move, freeze or take funds, and do not keep any data you came across beyond what the report needs
- give us reasonable time to fix the problem before you disclose it
- do not use the issue to extort us or anyone else

If you follow this policy, we consider your research authorised, we will work with you to understand and fix the problem, and if a third party takes legal action against you over research done under this policy, we will make it known that you acted under it. This policy cannot authorise testing of systems we do not own, such as RPC providers, Telegram, GitHub or npm; follow their own policies for those.

## How we will contact you, and how we never will

Scammers impersonate crypto projects. Our rules are simple:

- **We will never ask for your seed phrase, private key or wallet password.** Not in a DM, not by email, not in a "support form", not "to verify" anything. Anyone who asks is a scammer.
- **We never DM first.** No Leeway team member will message you first on Telegram, X, Discord or anywhere else to offer help, an airdrop, a "reward claim" or a security fix. If someone does, it is not us.
- We never ask you to connect your wallet to a site to "fix", "sync", "validate" or "claim" anything. Rewards are paid as plain token transfers to your address; you never need to sign anything to receive them.
- Official channels: this repository, [leeway.icu](https://leeway.icu), [support@leeway.icu](mailto:support@leeway.icu), [security@leeway.icu](mailto:security@leeway.icu) (vulnerability reports only), Telegram [t.me/leewaymcp](https://t.me/leewaymcp) and X [@Leewayicu](https://x.com/Leewayicu). The only official $LEEWAY contract is `0x5be29ba60b02e87e50c50b7a75b28cba204ab986` on Robinhood Chain.

To report an account impersonating Leeway, email [support@leeway.icu](mailto:support@leeway.icu).

---

Leeway reduces risk; it cannot remove it. Keep the agent wallet funded only with what you are willing to let it spend.
