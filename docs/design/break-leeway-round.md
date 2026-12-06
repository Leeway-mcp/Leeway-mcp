# Break Leeway Round 1: a one-time ranked contest

Status: design and tooling, pre-launch. Nothing is announced. Owner decisions of 2026-12-06: a ranked contest; prizes 1st 2,600,000, 2nd 1,600,000, 3rd 1,050,000 $LEEWAY (one-time promotion, no USD values anywhere), entered in the draft `community/bounty/program.json`; dates not decided (proposal: a two-week window, results within 7 days after the close). The owner public key is unset, nothing is signed, so the page still says "amounts announced at launch". The public rules are in [BREAK_LEEWAY.md](../BREAK_LEEWAY.md); this document is how the round is run and verified.

Owner direction: hunters earn points for verified findings during a fixed window, a public leaderboard shows the standings, and the top 3 by points receive $LEEWAY prizes from the owner after the round closes. A one-time promotion: no holder rewards, no staking, nothing hold-to-earn, and no per-bug payout. Private reporting, signed files, the pinned owner key and the site claims lint all stay.

## 1. Three signed files

Everything public about the round is one of three files in `community/bounty/rounds/`, each signed with the owner key (Ed25519, `leeway-mcp owner-key init`) whose public key is pinned in `community/bounty/config.json` (`ownerPublicKey`, `null` until the owner sets it). Without a pinned key every tool refuses.

| File | Kind | Says | Signed when |
|---|---|---|---|
| `round-1-program.json` | `security-round-program` | window (`start`, `end`, or both `null`), points per severity, quality bonus, prizes `first` / `second` / `third`, scope, token constants | before the window; an undated program may be replaced once by the same program with dates |
| `round-1-scoreboard.json` | `security-round-scoreboard` | the redacted standings; `seq`, `prevManifest` (chain of updates), `final` | at every update |
| `round-1.json` | `security-round` | the payout manifest: exactly the top 3 of the final scoreboard, shared payout schema | once, after the final scoreboard |

Each has a `manifest` (SHA-256 of its canonical JSON) and a sidecar `.sig` over `{ kind, id, manifest }`. Unsigned work (the draft, the findings, the wallets, every build output) lives in the gitignored `community/bounty/data/`; only `round.mjs sign` writes into `rounds/`, after re-checking the file and refusing a key other than the pinned one.

## 2. Scoring

The owner-editable draft is `community/bounty/program.json`: `points` (Critical 100, High 40, Medium 15, Low 5), `qualityBonusPct` (20), `prizes` (whole tokens, numbers or strings; normalized to strings when signed) and `start` / `end` (`null` until decided). Signing the program freezes the scoring for the round: scoreboards are computed from the signed program, never from the draft.

The prizes can be signed before the dates: `program build` accepts a draft with prizes and no window, and the page may then show the three prizes (still "Coming soon · dates announced at launch"). Such a program scores nothing and allows no scoreboard. `sign` lets it be replaced exactly once, by a program that adds `start` / `end` and keeps every other field (`programReplaceProblem`); a program with dates is never replaced.

- A finding scores when triage marked it `valid`, its severity is `final`, its severity is one of the four tiers, and it was reported inside `[start, end)`.
- Only the first report of a unique issue scores: two valid findings for one advisory are refused; the later one is entered as `duplicate` (0 points, a credit line in the Hall of Fame).
- `info`, `duplicate`, `out_of_scope`, `invalid` and `pending` score 0.
- Quality bonus: `floor(points × (100 + bonus) / 100)` when triage set `quality_bonus` (a working PoC and a suggested fix).
- A finding fixed later keeps its points (`fixed` only moves it from the pending to the fixed count).
- Ranking: points, then the earlier time of the hunter's first scoring report, then the handle (so the order never depends on input order). The tie-break time is published as `tiebreakAt` on tied rows only (`null` otherwise).
- One issue: findings that share an advisory id, plus findings linked by `sameAs` (triage's manual "same issue" link across advisory ids) or `duplicateOf`. In an issue at most one finding is valid, and it is the earliest report; `duplicateOf` points to an earlier report.
- An advisory id appears on the board only when its finding is `fixed` and `published` (the advisory is public).
- A disqualified handle is left out of the standings with all its points.

## 3. The leaderboard and its redaction

A scoreboard row has exactly: `rank`, `handle`, `points`, `counts` per severity, `fixed`, `pending`, `advisories`, `tiebreakAt`; the board adds `reason` (`null`, or the public reason of a superseding final). `advisories` lists the GHSA ids of findings that are **fixed**; nothing else about a finding is ever in the file: no title, no component, no private reference, no report time, no wallet. The builder emits only these fields, `checkScoreboard` and the site claims check refuse any other field, and the points must fit the counts (between the base sum and the sum with the bonus).

A scoreboard can be marked `final` only at or after `end`, only when no report from the window is still in triage, and only after `score review` recorded the disqualification review for the exact current triage state (any later change needs a new review). `--at` cannot be in the future. A final scoreboard is replaced only by a **superseding final** (`score board --final --supersede --reason "..."`): chained to it, with a public reason, and only while no winners manifest exists; a disqualified hunter drops out and everyone below moves up.

The page renders the leaderboard from `site/break-leeway/round-1.json`, which `round.mjs publish` writes from the three signed files after verifying each (a file that fails stops the publication); it carries the `.sig` of each file and the full winners manifest. The page script verifies every signature in the browser (WebCrypto Ed25519) against the owner key pinned in the page's `<meta name="leeway-owner-key">` (the claims check keeps it equal to `config.json`) and shows "Unverified" instead of anything that fails; the page has `Content-Security-Policy: script-src 'self'`. It writes text only (`textContent`), fetches only that file, and computes the status label:

| Signed files | Clock | Label |
|---|---|---|
| no program, or a program without dates | any | Coming soon · dates announced at launch |
| program with dates | before `start` | Upcoming · `start` – `end` (YYYY-MM-DD) |
| program with dates | `start` ≤ now < `end` | Open · `start` – `end` |
| program with dates | now ≥ `end` | Closed · triage |
| program with dates + final scoreboard with no rows | any | Closed · no valid findings |
| program + winners manifest | any | Winners |

The static HTML always carries the first label; nothing in the HTML changes without a signed file. Prizes: the three slots say "Announced at launch" and the round panel says "Prizes: top 3 in $LEEWAY, amounts announced at launch" until a signed program names the prizes; then the slots must show exactly those amounts (the claims check), and the page script hides the "announced at launch" line. The claims check also refuses any USD value on the page.

## 4. Prizes and payout

The payout manifest is built from the final signed scoreboard: its first three rows (fewer if fewer hunters scored), each paid the prize of its rank from the signed program, to the wallet the hunter gave privately. Wallet intake (`data/round-1.wallets.json`, asked for only after the final scoreboard) is `{ "@handle": { "address", "thread", "confirmed": true } }`: `thread` must be the private advisory of one of that handle's own findings, and the hunter confirms the address there before signing; a bare address, another hunter's thread, an unconfirmed entry or two entries for one handle in different case are refused. It also refuses a missing wallet, an excluded wallet (team, treasury, payout wallet, token, burn, pool), one wallet for two winners, and a maintainer. The manifest makes each winner's handle and wallet public.

**Void and reissue.** A signed manifest is frozen. While the payout journal has no confirmed transfer, `build --reissue --reason "..."` builds a replacement with `meta.voids` (the voided manifest) and `meta.voidReason`; `sign` and the CI history check accept it only then.

Payment uses the existing runner, dry run first:

```bash
node rewards/pay.mjs bounty/rounds/round-1.json
node rewards/pay.mjs bounty/rounds/round-1.json --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key --max-recipients 1
node rewards/pay.mjs bounty/rounds/round-1.json --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key
```

For `kind: "security-round"` the runner checks, before any network call and on a dry run as on `--send`: the manifest's `.sig`, the signed program and the signed final scoreboard all verify against the pinned key; the recipients are exactly the scoreboard's top 3 in rank order with the same handles and points; each amount is the prize of its rank; recipients are not excluded and not maintainers. Then the usual journal, lock, nonce discipline and on-chain scan from `meta.awardedBlock`. The signer is the treasury of `community/rewards/config.json`.

## 5. Eligibility, sybils and self-reports

- GitHub account at least 30 days old at `start`; one account per person; maintainers and anyone with commit access excluded (`config.json` `maintainers`: a finding or a winner with such a handle is refused by the tooling).
- A public handle is required for the leaderboard; there are no anonymous rows.
- **Account age and one-person-one-account are triage decisions, not tooling.** The tooling cannot tell two accounts of one person apart; the maintainers decide from the private advisory threads, and `round.mjs score disqualify @handle` removes every account involved (splitting one finding across accounts, or duplicating one's own report from another account). The reason stays in the private triage notes.
- The prize wallet is asked for privately and only from the top 3; two winners giving the same wallet is refused.

## 6. Public and private

| Public (committed, signed) | Private (gitignored `data/`, never committed) |
|---|---|
| the program: window, points, prizes, scope | the draft before it is signed |
| the scoreboard: rank, handle, points, counts, fixed / pending, GHSA ids of fixed findings | the findings: advisory references, severities per report, report times, duplicates, triage status |
| the payout manifest: the top 3 with handle, points, prize, wallet | wallets before the manifest is signed; disqualification reasons; emails |
| the payout journal (transaction hashes) | report contents until the advisory is published |

Counts per severity do tell readers that, say, a Critical exists and is pending. The owner accepted that: it is what makes a leaderboard a leaderboard, and it names no component.

## 7. Owner runbook

The owner's step-by-step kit for Windows (PowerShell, no local install, what each command prints, what to send back) is [docs/ops/ROUND1-LAUNCH.md](../ops/ROUND1-LAUNCH.md). `npm run round1:launch` (`bounty/launch.mjs`) runs the three launch commands below after checking the key file, the pin and the dates before any prompt.

```bash
cd community
# before launch (one commit): config.json ownerPublicKey; program.json start, end (the prizes are already in the draft)
node bounty/round.mjs program build && node bounty/round.mjs sign bounty/data/round-1-program.json --owner-key-file ~/.leeway-mcp/owner-key.json
node bounty/round.mjs publish                      # site/break-leeway/round-1.json, and the page slots (prizes, window, pinned key) from the signed program
#   (optional: sign with start/end null first to show the prizes; then set the dates, build and sign again: replaced once)
# during the round, after each triage decision
node bounty/round.mjs score add f-001 --advisory GHSA-xxxx-xxxx-xxxx --handle @name --severity high --reported-at 2027-01-01T00:00:00Z --status valid --final [--quality-bonus]
node bounty/round.mjs score add f-001 --update --fixed            # later, when the fix ships
node bounty/round.mjs score board && node bounty/round.mjs score sign bounty/data/round-1-scoreboard.json --owner-key-file …
node bounty/round.mjs score publish                # commit rounds/ and site/break-leeway/round-1.json
# after the end, with triage finished
node bounty/round.mjs score review                 # disqualification review of every scoring handle (typed "yes")
node bounty/round.mjs score board --final && node bounty/round.mjs score sign bounty/data/round-1-scoreboard.json --owner-key-file …
#   a disqualification found now, before any winners manifest: score disqualify @h; score review;
#   score board --final --supersede --reason "disqualified @h: <public reason>"; score sign …
#   ask each of the top 3 in their own private advisory thread for a wallet; they confirm it there ->
#   bounty/data/round-1.wallets.json  { "@name": { "address": "0x…", "thread": "GHSA-…", "confirmed": true } }
node bounty/round.mjs build && node bounty/round.mjs sign bounty/data/round-1.json --owner-key-file …   # sign prints what it signs; type "yes"
#   wrong wallet, nothing paid yet: build --reissue --reason "…" && sign … (refused once the journal has a confirmed transfer)
node rewards/pay.mjs bounty/rounds/round-1.json    # dry run, then --send; commit the journal
node bounty/round.mjs publish                      # status: Winners
```

The date in the example is the shape of the argument, not a decision.

## 8. What CI enforces

`server/scripts/break-leeway-history.mjs` (run by `check-site-claims.mjs --base <rev>`; CI passes the pull request's target branch or the previous head of a push, with full history) compares `rounds/` with the base revision: a program goes absent → present or undated → dated with nothing else changed, and a dated program never changes; a scoreboard starts at seq 1 and then moves exactly one seq forward from the base manifest (no replay, no skip), and after a final only a superseding final with a reason follows, never once a winners manifest exists; a winners manifest is frozen except a reissue naming the base manifest while no transfer is confirmed (at the base or now); nothing is deleted. So each signed scoreboard update goes out in its own push or pull request (two updates in one push are a skip of seq, and fail).


`server/scripts/check-site-claims.mjs` (with `break-leeway-claims.mjs`) fails when:

- any file in `rounds/` named like a program, scoreboard or manifest is unsigned, signed by another key, edited, malformed, or (a scoreboard) carries a field beyond the redacted row;
- `site/break-leeway/round-N.json` differs from the signed files;
- the page (its text and its attribute values: meta, OG and twitter descriptions, alt, title, aria-label) shows a date that is not the window of a signed program, a date in any other format (month names, month and year, quarters, weekdays, numeric), a prize that is not a signed prize, any prize slot other than exactly one `data-prize="first|second|third"` per rank inside the round section (any other `data-prize*` attribute fails), a prize value as a bare number outside those slots, an amount in any form ("N $LEEWAY", "$LEEWAY N", "N tokens", "5M+", spelled out), a fiat or other-currency value, points that differ from the signed program (the draft before one), a static status other than "Coming soon · dates announced at launch", live / open / running wording at all, "winners" / "awarded" without a signed winners manifest, or "paid out" / "sent" without one and a confirmed transfer;
- the page's pinned owner key differs from `config.json`, or its CSP lacks `script-src 'self'`;
- the scoreboard and winners rules of `lib.mjs` fail on a committed file (final before the end, points that do not fit the counts, tie-break times, token constants and decimals of the signed program, maintainers, excluded or repeated wallets), or the site file adds, drops or changes anything (including the payout list, which must equal the confirmed journal entries).

The community tests (scoring, ties, the top-3 cut, redaction, status transitions, the pay checks) run in the CI `community` job. The claims test and the round test follow the committed state (before the pin everything refuses; after it every committed file verifies), and the page variants run on the page's pre-launch view, so the launch commit keeps CI green (found in the 2026-12-06 rehearsal).

## 9. Owner decisions needed to launch

- [ ] `ownerPublicKey` in `community/bounty/config.json` (from `leeway-mcp owner-key show`).
- [ ] `start` and `end` in `community/bounty/program.json` (proposal: two weeks; results within 7 days after the close).
- [x] `prizes.first`, `prizes.second`, `prizes.third`: 2,600,000 / 1,600,000 / 1,050,000 $LEEWAY (decided 2026-12-06, in the draft; shown only once signed).
- [ ] The payout wallet: `treasury` in `community/rewards/config.json`, funded with the three prizes plus gas.
- [ ] `maintainers` in `community/bounty/config.json`: every handle with commit access.
- [ ] Private vulnerability reporting enabled on GitHub; security@leeway.icu restored.
- [ ] The leeway.icu auto-pull gated on green CI ([OPS-DEPLOY.md](../OPS-DEPLOY.md)), and the owner key in the page's `<meta name="leeway-owner-key">`.
- [ ] Whether Crew Pass has shipped by `start` (it decides the scope line of the signed program).
- [x] The pre-existing per-tier "How rewards work" section of the page (the standing program of `community/bounties/program.json`, all amounts unset) is removed while Round 1 runs; one line says per-report awards and pledges are not active (reasoning: [ROUND1-LAUNCH.md](../ops/ROUND1-LAUNCH.md#why-the-old-how-rewards-work-section-was-removed)). Its claims rules stay, with the slots optional.
