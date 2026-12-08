# Signed round files

Break Leeway Round 1 (a ranked contest) publishes three files here, each with a `.sig` from the owner key pinned in `../config.json`, and each written only by `community/bounty/round.mjs sign`:

- `round-1-program.json`: the window (or `null` while the dates are open: the prizes may be signed first, and that program is replaced once by the same one with dates), the points per severity and the three prizes
- `round-1-scoreboard.json`: the redacted standings (rank, handle, points, counts; never a title, a component or a detail)
- `round-1.json`: the payout manifest, exactly the top 3 of the final scoreboard

Round 1 is committed and signed: `round-1-program.json` (window 2026-12-09 14:00 UTC to 2026-12-23 14:00 UTC). An unsigned file, or one signed by another key, licenses nothing and fails `server/scripts/check-site-claims.mjs`. See `../README.md` and `docs/design/break-leeway-round.md`.
