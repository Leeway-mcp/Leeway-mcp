# Round manifests

One signed JSON per Break Leeway round: `round-<n>.json` and `round-<n>.json.sig`, written here only by `community/bounty/round.mjs sign` after the manifest verified and was signed with the owner key pinned in `../config.json` (see `../README.md` and `docs/design/break-leeway-round.md`). An unsigned file, or one signed by another key, licenses nothing: the site claims check ignores it.

No round is committed yet. Until `round-1.json` is here, the site may only say that Round 1 is coming and that amounts and dates are announced at launch; `server/scripts/check-site-claims.mjs` checks every date on the page against the files in this folder.
