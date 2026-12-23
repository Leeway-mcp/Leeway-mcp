# Break Leeway Round 1 tooling (a ranked contest)

Hunters earn points for verified findings during a fixed window; a public, redacted leaderboard shows the standings; the top 3 by points receive $LEEWAY prizes from the owner. Public rules: [docs/BREAK_LEEWAY.md](../../docs/BREAK_LEEWAY.md). Design and runbook: [docs/design/break-leeway-round.md](../../docs/design/break-leeway-round.md). Page: [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html).

Nothing here is announced until it is signed. `program.json` is the owner's draft (the prizes the owner decided, 1,750,000 / 1,050,000 / 700,000 $LEEWAY for ranks 1 to 3; dates `null` until decided), and `config.json` pins the owner public key (`null` until the owner sets it): until the key is pinned and the program is signed, every command that would publish or pay refuses and the page says "amounts announced at launch". The prizes may be signed before the dates; nothing scores until a program with dates is signed.

```
community/bounty/
  config.json      ownerPublicKey (pinned signer of every file), maintainers (never score, never paid), SLA targets
  program.json     owner draft: start, end, points per severity, quality bonus, prizes first / second / third
  lib.mjs          program, scoring, redacted scoreboard, top-3 manifest, checks shared with rewards/pay.mjs, status, site file
  round.mjs        owner CLI: status | program build | score add|disqualify|list|board|sign|publish | build | sign | verify | publish
  launch.mjs       the owner launch in one command (npm run round1:launch): checks, program build, sign, publish
  reports.mjs      the public list of every report (build): withholds each report still open in the latest npm release
  rounds/          committed, owner-signed: round-1-program.json, round-1-scoreboard.json, round-1.json (+ .sig each); none yet
  data/            gitignored: findings, wallets, and every unsigned build output
  test/round.test.mjs
site/break-leeway/round-1.json   what the page shows, written by publish from verified signed files only
site/break-leeway/round-1-reports.json   every report with its triage result, built by reports.mjs from a private source
```

Tests: `cd community && npm install && npm run test:bounty-round` (offline). The commands, in order, are in section 7 of the design document; the owner launch kit for Windows is [docs/ops/ROUND1-LAUNCH.md](../../docs/ops/ROUND1-LAUNCH.md). `publish` also writes the signed prizes, the window and the pinned key into the page slots of `site/break-leeway.html`.

What is public: the signed program, the signed scoreboard (rank, handle, points, counts per severity, fixed / pending counts, GHSA ids of fixed findings) and the signed payout manifest. The reports list (`reports.mjs build`, source `data/round-1.reports.source.json`) adds, per report: number, open time, handle, verdict, severity, duplicate link, status, and points once a signed scoreboard exists; a summary in our words, the component, the fix release and the advisory only once the fix is on npm (or the report is not a bug, or out of scope with nothing open). What never leaves `data/`: titles and details of open findings, private references, wallets before the manifest is signed.

Owner safeguards: `sign` prints what it signs and needs a typed "yes" before the passphrase; `--owner-pubkey` is accepted only by `verify`; a dated program cannot be signed once its window has started; `score board --final` needs `score review` (the disqualification review) for the current triage state, and `--at` cannot be in the future; after the final, only `--supersede --reason` (before any winners manifest). Wallets come only from each winner's own advisory thread, confirmed there (`{ "@h": { "address", "thread", "confirmed": true } }`); `build --reissue --reason` voids a signed manifest only while nothing is paid. CI (`server/scripts/break-leeway-history.mjs`) refuses any rewrite of `rounds/` against the base revision.

`rewards/pay.mjs` pays `rounds/round-1.json` like any payout file, dry run first. For this kind it also requires: the manifest, the program and the final scoreboard all signed by the pinned key; recipients exactly the scoreboard's top 3 in rank order; each amount the prize of its rank.
