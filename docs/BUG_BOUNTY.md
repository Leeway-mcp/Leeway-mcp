# Leeway bug bounty policy (standing)

This is the permanent policy for security reports about Leeway. It applies all year, next to the time-boxed **Break Leeway** rounds, and it adds rewards on top of [SECURITY.md](../SECURITY.md). Everything in SECURITY.md still applies: how to report, the response targets, the scope and the safe harbour.

In short: report privately, one issue per report, on testnets and your own wallets only. A valid report may get a reward in $LEEWAY or a public credit. Rewards are decided case by case; there is no fixed reward table.

## 1. How it fits with the Break Leeway rounds

| | Standing policy (this page) | Break Leeway rounds |
|---|---|---|
| When | All year, outside the window of a running round | A fixed window per round. Round 1: 2026-12-09 14:00 UTC to 2026-12-23 14:00 UTC |
| How a report is rewarded | Per report, at the owner's discretion: $LEEWAY or credit only | By rank: points per verified finding, prizes for the top 3 by points |
| Rules | This page and [SECURITY.md](../SECURITY.md) | The round's own rules, for Round 1 [docs/BREAK_LEEWAY.md](BREAK_LEEWAY.md), and its owner-signed program in [`community/bounty/rounds/`](../community/bounty/rounds/) |

- A report opened inside the Round 1 window is handled under the Round 1 rules only, not under this page. Before and after the window, this page applies.
- A report is rewarded at most once, under one program.
- A later round, if there is one, says in its own announcement how it relates to this page.

## 2. How to report

Use **GitHub private vulnerability reporting**: <https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new> (the repository's **Security** tab, **Report a vulnerability**). Do not use public issues, pull requests, discussions or chats. Email is not a confirmed channel right now; [SECURITY.md](../SECURITY.md#reporting-a-vulnerability) says what to do if you cannot use GitHub.

Include the component and version, steps to reproduce, the impact you can show, a proof of concept if you have one, a suggested fix if you have one, and the public handle you want to be credited under. **Do not put a wallet address in the report.** If a reward is offered, we ask for a wallet in the private advisory thread of your report, and you confirm it there. A wallet sent anywhere else (email, DM, another thread) is not accepted.

## 3. Severity levels

The same ladder as SECURITY.md and the Break Leeway page. A report is rated on the impact it demonstrates on a default setup of the latest release.

| Severity | Meaning |
|---|---|
| Critical | an agent spends past its limits, or gets around owner approval, without the owner key being compromised |
| High | a deny list or simulation bypass that leads to a loss |
| Medium | a defense-in-depth gap: one layer fails, another still stops the loss |
| Low | an information leak, or a UX problem with a security angle |
| Informational | a hardening idea or a finding without a shown security impact |

Severity is decided in triage. You can ask once for a second look at a rating.

## 4. What qualifies

A report qualifies for a reward decision when all of these hold:

- it is in scope as listed in [SECURITY.md § Scope](../SECURITY.md#scope): the `leeway-mcp` server (including Leeway Firewall), Leeway Guard, the site source and the community payout tools;
- it reproduces on the latest release (the supported versions in [SECURITY.md](../SECURITY.md#supported-versions)), or on `main` for the parts that have no release;
- it was reported privately through the channel above, before any public mention;
- it is the first valid report of that issue (see section 6);
- it was found while following the testing rules: locally, on testnets, with your own wallets and throwaway keys, never with other people's funds, wallets, servers or accounts.

## 5. What does not qualify

- social engineering or phishing of the owner, the maintainers or users; physical attacks
- denial of service or load testing against leeway.icu, its server or any hosted demo we run
- third-party services: RPC providers, price and reputation APIs, bundlers, Telegram, GitHub, npm, the browser stores, unless Leeway fails open where it should fail closed
- the $LEEWAY token contract and the Pons launchpad (Leeway did not write them)
- known limitations listed in [THREAT_MODEL.md § 5](THREAT_MODEL.md#5-known-limitations), and attacks that need code already running as the owner's OS user, or root, on the machine that runs the server
- losses from limits you configured yourself, or from mainnet chains you chose to enable
- problems only in versions that are no longer supported, or already fixed in the latest release
- output of automated scanners, missing best-practice headers or spam, without a demonstrated impact
- anything found by breaking these rules, by touching others' funds, or disclosed in public before the fix
- reports from maintainers, anyone with commit access, or anyone who worked on the reported code under contract

If you are not sure whether something qualifies, report it anyway. We would rather read a report that turns out to be out of scope than miss a real one.

## 6. Duplicates

- The **first valid report of each unique issue** is the one considered for a reward. Order is the time the private report was opened.
- A later report of the same issue gets a credit line only, no reward.
- One root cause is one issue, even if it shows up in several places. Several unrelated bugs are several reports.
- An issue we already know about (in triage, being fixed, or listed as a known limitation) counts as a duplicate.
- One person, one handle: reporting the same finding from several accounts removes every account involved from any reward.

## 7. Rewards

- **Discretionary and case by case.** The owner decides whether a valid report gets a reward, and how much, based on severity, the quality of the report (a working proof of concept and a suggested fix help) and its impact on users. No report is owed a reward, and this page sets no amounts: the per-tier amounts in [`community/bounties/program.json`](../community/bounties/program.json) are all unset.
- **What a reward can be.** A payment in $LEEWAY, or a credit only: your handle in the published advisory, the [CHANGELOG](../CHANGELOG.md) and the Hall of Fame on [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html#hall-of-fame).
- **How it is paid.** As a plain token transfer from the owner to the wallet you confirmed in your advisory thread. Awards are recorded in [`community/bounties/security-awards.json`](../community/bounties/security-awards.json). You never sign anything, connect a wallet or pay anything to receive a reward.
- Rewards are payment for security work. $LEEWAY is never required to use Leeway. Rewards are not available where prohibited by law, and you are responsible for your taxes.

## 8. Disclosure timing

Disclosure is coordinated:

- Keep the details private until the fix is published (on npm for the server, in the browser stores for Leeway Guard), or for 90 days after your report, whichever comes first, or until a date we agree on with you.
- We publish the advisory after the fix is released on npm (or in the stores), at a date agreed with you, and credit you there unless you prefer not to be named.
- While a finding is not fixed, nothing about it is published.

The response targets (acknowledgement within 72 hours, first assessment within 7 days) are in [SECURITY.md](../SECURITY.md#what-to-expect-from-us).

## 9. How we will and will not contact you

We never DM first, and we never ask for a seed phrase, a private key, a wallet password, a payment or a transaction. Anyone who does is not us. The full list of official channels is in [SECURITY.md](../SECURITY.md#how-we-will-contact-you-and-how-we-never-will).

---

Changes to this policy are made in this file, so its git history shows each one.
