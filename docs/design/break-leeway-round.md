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
- Ranking: points, then the earlier time of the hunter's first scoring report, then the handle (so the order never depends on input order).
- A disqualified handle is left out of the standings with all its points.

## 3. The leaderboard and its redaction

A scoreboard row has exactly: `rank`, `handle`, `points`, `counts` per severity, `fixed`, `pending`, `advisories`. `advisories` lists the GHSA ids of findings that are **fixed**; nothing else about a finding is ever in the file: no title, no component, no private reference, no report time, no wallet. The builder emits only these fields, `checkScoreboard` and the site claims check refuse any other field, and the points must fit the counts (between the base sum and the sum with the bonus).

A scoreboard can be marked `final` only at or after `end` and only when no report from the window is still in triage. A final scoreboard is never replaced.

The page renders the leaderboard from `site/break-leeway/round-1.json`, which `round.mjs publish` writes from the three signed files after verifying each (a file that fails stops the publication). The page script writes text only (`textContent`), fetches only that file, and computes the status label:

| Signed files | Clock | Label |
|---|---|---|
| no program, or a program without dates | any | Coming soon · dates announced at launch |
| program with dates | before `start` | Upcoming · `start` – `end` (YYYY-MM-DD) |
| program with dates | `start` ≤ now < `end` | Open · `start` – `end` |
| program with dates | now ≥ `end` | Closed · triage |
| program + winners manifest | any | Winners |

The static HTML always carries the first label; nothing in the HTML changes without a signed file. Prizes: the three slots say "Announced at launch" and the round panel says "Prizes: top 3 in $LEEWAY, amounts announced at launch" until a signed program names the prizes; then the slots must show exactly those amounts (the claims check), and the page script hides the "announced at launch" line. The claims check also refuses any USD value on the page.

## 4. Prizes and payout

The payout manifest is built from the final signed scoreboard: its first three rows (fewer if fewer hunters scored), each paid the prize of its rank from the signed program, to the wallet the hunter gave privately (`data/round-1.wallets.json`, asked for only after the final scoreboard). It refuses a missing wallet, an excluded wallet (team, treasury, payout wallet, token, burn, pool), one wallet for two winners, and a maintainer.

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

```bash
cd community
# before launch (one commit): config.json ownerPublicKey; program.json start, end (the prizes are already in the draft)
node bounty/round.mjs program build && node bounty/round.mjs sign bounty/data/round-1-program.json --owner-key-file ~/.leeway-mcp/owner-key.json
node bounty/round.mjs publish                      # the page shows the window and the prizes; put the same values in the HTML slots
#   (optional: sign with start/end null first to show the prizes; then set the dates, build and sign again: replaced once)
# during the round, after each triage decision
node bounty/round.mjs score add f-001 --advisory GHSA-xxxx-xxxx-xxxx --handle @name --severity high --reported-at 2027-01-01T00:00:00Z --status valid --final [--quality-bonus]
node bounty/round.mjs score add f-001 --update --fixed            # later, when the fix ships
node bounty/round.mjs score board && node bounty/round.mjs score sign bounty/data/round-1-scoreboard.json --owner-key-file …
node bounty/round.mjs score publish                # commit rounds/ and site/break-leeway/round-1.json
# after the end, with triage finished
node bounty/round.mjs score board --final && node bounty/round.mjs score sign bounty/data/round-1-scoreboard.json --owner-key-file …
#   ask the top 3 privately for a wallet -> bounty/data/round-1.wallets.json  { "@name": "0x…" }
node bounty/round.mjs build && node bounty/round.mjs sign bounty/data/round-1.json --owner-key-file …
node rewards/pay.mjs bounty/rounds/round-1.json    # dry run, then --send; commit the journal
node bounty/round.mjs publish                      # status: Winners
```

The date in the example is the shape of the argument, not a decision.

## 8. What CI enforces

`server/scripts/check-site-claims.mjs` (with `break-leeway-claims.mjs`) fails when:

- any file in `rounds/` named like a program, scoreboard or manifest is unsigned, signed by another key, edited, malformed, or (a scoreboard) carries a field beyond the redacted row;
- `site/break-leeway/round-N.json` differs from the signed files;
- the page shows a date that is not the window of a signed program, a date in another format, a prize that is not a signed prize (or any prize without a signed program), a spelled-out amount, points that differ from `program.json`, a USD value, a static status other than "Coming soon · dates announced at launch", or wording that announces the round as live, running, accepting reports, guaranteed, open or paid before a signed program with dates exists.

The community tests (scoring, ties, the top-3 cut, redaction, status transitions, the pay checks) run in the CI `community` job.

## 9. Owner decisions needed to launch

- [ ] `ownerPublicKey` in `community/bounty/config.json` (from `leeway-mcp owner-key show`).
- [ ] `start` and `end` in `community/bounty/program.json` (proposal: two weeks; results within 7 days after the close).
- [x] `prizes.first`, `prizes.second`, `prizes.third`: 2,600,000 / 1,600,000 / 1,050,000 $LEEWAY (decided 2026-12-06, in the draft; shown only once signed).
- [ ] The payout wallet: `treasury` in `community/rewards/config.json`, funded with the three prizes plus gas.
- [ ] `maintainers` in `community/bounty/config.json`: every handle with commit access.
- [ ] Private vulnerability reporting enabled on GitHub; security@leeway.icu restored.
- [ ] Whether Crew Pass has shipped by `start` (it decides the scope line of the signed program).
- [ ] Whether the pre-existing per-tier "How rewards work" section of the page (the standing program of `community/bounties/program.json`, all amounts unset) stays next to a contest that pays by rank.
