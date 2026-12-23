# Break Leeway Round 1: rules for hunters

Round 1 is a **ranked contest**. For a fixed window, hunters earn points for verified security findings against Leeway. A public leaderboard shows the standings. After the window closes and triage is finished, the **top 3 hunters by points** receive prizes in $LEEWAY from the owner.

It is a one-time promotion. It pays by rank, not per report, and it is not a holder reward: you do not need to hold, stake or buy anything to take part. $LEEWAY is never required to use Leeway.

> **Leeway is in beta testing; bugs are expected, that is the point. Small bugs count too: a Low finding still scores 5 points. Test on testnets only.**

> **Window: 2026-12-09 14:00 UTC to 2026-12-23 14:00 UTC (9:00 AM ET), from the owner-signed `community/bounty/rounds/round-1-program.json`.** Reports sent before or after the window score 0. Prizes: top 3 in $LEEWAY (1st 1,750,000 · 2nd 1,050,000 · 3rd 700,000), paid by the owner after the round; the signed program is published here at launch. The dates and prizes count once the owner has signed the round's program file ([`community/bounty/rounds/`](../community/bounty/rounds/)); [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html) shows amounts and dates only from that signed file, and CI enforces that.

> **Two programs, two folders.** This page is about **Round 1**, the ranked contest: its draft is [`community/bounty/program.json`](../community/bounty/program.json) and its owner-signed files go to [`community/bounty/rounds/`](../community/bounty/rounds/) ([`community/bounty/`](../community/bounty/README.md)). The **standing program** (per-report awards, outside any round) is a separate file: [`community/bounties/program.json`](../community/bounties/program.json), with its rules in [SECURITY.md](../SECURITY.md#bug-bounty-break-leeway) and [`community/bounties/`](../community/bounties/README.md). Note the folder names: `bounty/` (singular) is Round 1, `bounties/` (plural) is the standing program.

## Take part in 5 steps

1. **Read the scope** (section 1 below), including what is out of scope.
2. **Test locally and on testnets only**, with your own wallets and throwaway keys.
3. **Report privately** through GitHub private vulnerability reporting, one issue per report, with steps to reproduce, the impact, a proof of concept, and the public handle you want on the leaderboard.
4. **Triage:** we acknowledge within 72 hours and decide (valid or not, first or duplicate, severity) within 7 days. Your points appear on the leaderboard once the report is valid and its severity final. Only reports opened after the start (and before the end) score.
5. **After the close**, the top 3 by points give a wallet in their own private advisory thread and confirm it there. Within 14 days after the close the owner signs the final standings and the payout file, and the prizes are paid in $LEEWAY from that file.

## 1. Scope

In scope:

- the **`leeway-mcp` 1.0.x npm package** (the MCP server: policy engine, limits, approvals, owner key, grants, simulation, ledger, x402, HTTP mode, the signers in preview, Leeway Verified, the team version)
- **Leeway Firewall** (`leeway-mcp firewall`, the policy gate in front of any wallet)
- **Leeway Guard** (the browser extension)
- **Leeway Crew Pass**, once it ships. Until then it is out of scope; the signed program lists the scope that applies

Still welcome but 0 points in Round 1: bugs in the site source (`site/`) and the community bots and payout tools (`community/`), found by reading the code or trying it locally. Report them the same way.

Out of scope: leeway.icu and the server behind it (including denial of service); social engineering; third-party services (RPC providers, price and reputation APIs, bundlers, Telegram, GitHub, npm) unless Leeway fails open where it should fail closed; mainnet funds of others; known issues, that is the known limitations listed in [THREAT_MODEL.md](THREAT_MODEL.md#5-known-limitations); the $LEEWAY token contract and the Pons launchpad; losses from limits you configured yourself; attacks that need code already running as the owner's OS user; scanner output without a demonstrated impact. The longer lists are in [SECURITY.md](../SECURITY.md#scope).

## 2. How to test

- Test **only locally, on testnets, and with your own wallets**. Run your own server with throwaway keys.
- Never touch mainnet funds that are not yours, not even to prove a point.
- No testing against leeway.icu or the server behind it, no denial of service, no social engineering of the owner, the maintainers or users.

## 3. How to report

Report **privately** through GitHub private vulnerability reporting: <https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new> (the repository's Security tab, "Report a vulnerability"). If you cannot use GitHub, email security@leeway.icu with `SECURITY` in the subject: we open a private advisory for you and continue there (a top-3 wallet is asked for in that thread too).

- **One issue per report.** Several bugs, several reports; one root cause, one report.
- Include: the component and version, steps to reproduce, the impact, a proof of concept if you can, a suggested fix if you have one, and the **public handle** you want on the leaderboard (your GitHub handle).
- **Do not put a wallet in the report.** We ask for a wallet only if you finish in the top 3, in the private advisory thread of one of your own reports, and you confirm it there before the payout file is signed. A wallet sent anywhere else (email, DM, another hunter's thread) is not accepted.
- Never send a real private key or seed phrase. We never ask for one, and we never DM first.

## 4. What happens next

| Step | Target |
|---|---|
| Acknowledgement | within 72 hours |
| Triage: valid or not, duplicate or first, severity | within 7 days |
| Fix | Critical as fast as we can (aiming for 14 days), others in a following release |
| Public advisory | after the fix is on npm, at a date agreed with you |

These are targets for a small team, not guarantees. **No public disclosure** until the fix is published on npm, or 90 days after your report, whichever comes first (or a date we agree on).

## 5. Severity and points

Severity follows the ladder in [SECURITY.md](../SECURITY.md) and on the page, rated on the impact you demonstrate on a default setup of the latest release.

| Severity | Meaning | Points |
|---|---|---|
| Critical | an agent spends past its limits, or gets around owner approval, without the owner key being compromised | 100 |
| High | a deny list or simulation bypass that leads to a loss | 40 |
| Medium | a defense-in-depth gap: one layer fails, another still stops the loss | 15 |
| Low | an information leak or a UX problem with a security angle | 5 |
| Info, duplicate, out of scope | | 0 (a duplicate gets a credit line) |

- Points go to the **first valid report of each unique issue**. Order is the time the private report was opened.
- **Quality bonus: +20%** for a report with a working proof of concept and a suggested fix.
- Points are awarded only after triage has marked the report valid and the severity is final. A report that is fixed later keeps its points.
- Only reports opened inside the window score.
- **Ties** are broken by the earlier time of each tying hunter's first scoring report (the first of their reports that earned points). The leaderboard shows that time for tied rows.

The point values live in [`community/bounty/program.json`](../community/bounty/program.json) and are frozen for the round when the owner signs the program.

## 6. Prizes

The top 3 by points on the final scoreboard receive the first, second and third prize. If fewer than 3 hunters score, fewer prizes are awarded. Target: the final scoreboard and the payout file are signed within 14 days after the close (triage of the last reports comes first), and the prizes are paid right after. Prizes are paid in $LEEWAY on Robinhood Chain, as a plain token transfer from the owner's payout wallet to the wallet you give privately. You never sign anything, connect a wallet or pay anything to receive a prize.

Amounts: **1st 1,750,000 · 2nd 1,050,000 · 3rd 700,000 $LEEWAY**, decided by the owner for this one-time promotion and paid by the owner after the round. They are final once the owner signs the program (the page shows them from that signed file); the owner may sign the prizes before the dates, and nothing scores until a program with dates is signed.

The payout file names each winner's handle, rank, points and wallet, so **a top-3 handle and its wallet become public** when the file is signed. If a wallet turns out to be wrong before anything is paid, the owner voids the file and signs a corrected one that names the voided one and the reason; once any transfer is confirmed on chain, the file can no longer be voided.

## 7. The leaderboard

The leaderboard on [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html#leaderboard) shows, per hunter: rank, handle, points, the number of findings per severity, and how many are fixed or pending. **While a finding is not fixed, nothing about it is published**: no title, no component, no detail. After a fix ships, its advisory id may be linked.

The page also lists **every report of the round** ([leeway.icu/break-leeway.html#reports](https://leeway.icu/break-leeway.html#reports), file `site/break-leeway/round-1-reports.json`), so anyone can check the triage: per report its number, the time it was opened (UTC), the hunter's handle, the verdict (valid, partial, duplicate, not a bug, out of scope), the final severity, the duplicate link and the status (fixed in a release, fix in progress, not a bug, out of scope). The same disclosure rule applies: a report whose bug is still open in the latest leeway-mcp release on npm shows nothing else, no title, no summary, no component, no advisory. A one-line summary in our own words, the component, the release with the fix and the advisory link appear once the fix is published on npm (for Guard, in the browser stores), and for reports that are not a bug or are out of scope with nothing exploitable left open. Points per report appear once a signed scoreboard exists and add up to it exactly; CI checks all of this (`server/scripts/break-leeway-claims.mjs`).

The round's status on the page follows the signed files: **Coming soon · dates announced at launch** until a signed program with dates exists, then **Open · start – end** during the window (**Upcoming · start – end** before it), **Closed · triage** after it, and **Winners** once the top-3 payout file is signed.

Every update of the scoreboard is a file signed with the owner key (`community/bounty/rounds/round-1-scoreboard.json` and its `.sig`). Anyone can check it:

```bash
cd community && npm install
node bounty/round.mjs verify bounty/rounds/round-1-scoreboard.json
```

## 8. Who can take part

- A GitHub account at least **30 days old** when the window starts.
- **One account per person.** Several accounts of one person count as one hunter.
- Maintainers, anyone with commit access, their household, and anyone who worked on the reported code under contract are excluded.
- Not available where prohibited by law. You are responsible for any taxes.

## 9. Disqualification

- social engineering; denial of service; testing against leeway.icu or its server; touching mainnet funds of others
- public disclosure before the fix, or reporting through a public issue, pull request, post or chat
- **sockpuppets:** splitting one finding across several accounts, or reporting a duplicate of your own report from another account, removes every account involved from the leaderboard, with all their points
- a disqualified hunter leaves the leaderboard and **everyone below moves up a rank**. Before the final scoreboard is signed, every scoring handle goes through a disqualification review; a disqualification found after the final scoreboard but before the payout file is signed produces a new, signed final scoreboard that names the reason
- extortion, or a report that needed breaking these rules to be found

Triage decides validity, duplicates, severity and disqualification. You can ask once for a second look at a rating. The owner's decision on the final standings is final.

## 10. How the result is verified

Three files, each signed with the owner key whose public key is pinned in [`community/bounty/config.json`](../community/bounty/config.json):

1. the **program** (points, prizes, and the window), signed before the window starts; a program signed with the prizes only may be replaced once by the same program with dates, and never changed otherwise;
2. the **scoreboard**, signed at every update and marked final after the window;
3. the **payout manifest**: exactly the top 3 of the final scoreboard with the prize of each rank, paid with the repository's payout runner, dry run first. The payment transactions are public on chain.

Design and tooling: [design/break-leeway-round.md](design/break-leeway-round.md), [`community/bounty/`](../community/bounty/README.md).

---

Prizes are payment for security work in a one-time contest. They are not an investment, interest or yield, and nothing here promises future rounds or any token value.
