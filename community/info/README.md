# Leeway bot: info commands

Three read-only commands in the community bot (`contest/bot.mjs`). Every reply is HTML-escaped and goes through the bot's normal rate limit (5 messages per minute per user, then one warning, then silence).

```
community/info/
  bot-module.mjs       /burns /roadmap /verify
  test/info.test.mjs
```

Tests: `cd community && npm run test:info` (offline: fake RPC, fake Telegram).

## Commands (publishable)

- **/burns**: how much $LEEWAY has been sent to the burn address `0x000000000000000000000000000000000000dEaD`, as a share of total supply, how many burns and when the last one was. Read from Robinhood Chain with the same code as `community/burns/snapshot.mjs` (every `Transfer` of the token to 0x…dEaD since the deploy block, plus `totalSupply()`), cached for about 5 minutes. If the chain cannot be read, the bot says so and shows the last read or the last published snapshot (`site/token/burns.json`), labelled as such. Link: https://leeway.icu/#burns
- **/roadmap**: a short Now / Next / Then from [`docs/ROADMAP.md`](../../docs/ROADMAP.md) (the `###` headings of those sections, or the first column of their tables), with links to the full roadmap. Order, not dates. Re-read whenever the file changes.
- **/verify**: how to check the token and the burns yourself: the contract address and chain id, the Blockscout token page and burn-address page, the command to re-read every burn, and where the manifests of contest draws, seasons and bounty payouts live. No promises of returns or prices.

## Owner runbook

Nothing to configure: the module is on by default (`INFO_DISABLED=1` turns it off). The bot reads `docs/ROADMAP.md` and `site/token/burns.json` from the repository checkout, so keep the bot running from a full checkout (`git pull` updates both). The RPC is the public Robinhood Chain endpoint used by `burns/snapshot.mjs`.

## Owner decisions

- [ ] Cache time for `/burns` (default 5 minutes, `cacheMs` in code options).
- [ ] Whether `/roadmap` should link a different page than https://leeway.icu/#roadmap.
