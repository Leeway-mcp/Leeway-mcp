## What and why

<!-- One feature or fix per PR. Link the issue (Fixes #123). Security fixes: coordinate privately first, see SECURITY.md. -->

## Tests run

<!-- Paste the commands you ran and their result. -->

- [ ] `cd server && npm run test:boot` (offline)
- [ ] `cd server && npm test` (live public APIs, no real funds)
- [ ] `cd community && LEEWAY_SKIP_LIVE=1 npm test && LEEWAY_SKIP_LIVE=1 npm run test:contest` (if `community/` changed)
- [ ] Tests added or updated, and they spend no real funds (throwaway keys, testnets or local mocks)

## Safety

- [ ] Anything that can move funds goes through `server/src/execute.js` (simulate → policy → approval → sign → ledger)
- [ ] If `server/src/onchain.js` changed: `node server/scripts/sync-site.mjs` and `node extension/scripts/sync-core.mjs` were run
- [ ] If the change affects a control in `docs/THREAT_MODEL.md`, the threat model is updated

## Docs

- [ ] Docs updated where behaviour changed (README, `site/docs.html`, tool descriptions, CHANGELOG)

## No secrets

- [ ] No private keys, seed phrases, bot tokens, API keys or `.env` files in the diff, logs or screenshots
- [ ] New dependencies (if any) are justified below and the lockfile is committed

## How I verified it
