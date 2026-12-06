# Round manifests

One signed JSON per Break Leeway round: `round-<n>.json` and `round-<n>.json.sig`, built and signed with `community/bounty/round.mjs` (see `../README.md` and `docs/design/break-leeway-round.md`).

No round is committed yet. Until `round-1.json` is here, the site may only say that Round 1 is coming and that amounts and dates are announced at launch; `server/scripts/check-site-claims.mjs` checks every date on the page against the files in this folder.
