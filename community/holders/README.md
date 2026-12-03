# Leeway holders chat

A private Telegram chat for wallets that hold at least a minimum amount of $LEEWAY. Access is checked against public chain data, granted with a single-use invite link, and rechecked: holders who drop below the minimum for longer than a grace period are removed (not banned). Who is in the chat is never published.

It runs inside the existing community bot (`contest/bot.mjs`), not as a second bot.

```
community/holders/
  config.json          minimum, chat id, invite TTL, grace period (PLACEHOLDERS: the owner decides)
  lib.mjs              config, read-only balanceOf over JSON-RPC, private store, kick-without-ban, recheck
  bot-module.mjs       /holder, owner /holders, chat_member handling
  holders.mjs          owner CLI: recheck [--dry-run] | status | verify-log   (cron-able)
  test/holders.test.mjs
  data/                gitignored: holders.json (Telegram ids, wallets, invite links), events.jsonl (hash-chained)
```

Tests: `cd community && npm install && npm run test:holders` (offline: fake Telegram, fake JSON-RPC with fixture balances).

---

## Rules (publishable; values in brackets come from `config.json`)

1. **Who can join.** Anyone whose wallet holds at least **[minHoldTokens] $LEEWAY** right now (token `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`, Robinhood Chain, chain ID 4663). The balance is read from the chain when you ask, nothing else counts.
2. **How.** Send `/holder 0xYourWallet` to the Leeway bot. It gives you a short message to sign with that wallet, then you send `/holder 0xYourWallet 0xSignature`. If you already proved a wallet with a signature in `/link` (activity season), just send `/holder`.
3. **Wallet proof.** This is a message signature, not a transaction: it is free and it cannot move funds. We never ask for a seed phrase or private key. The message names your wallet, a one-time code and your Telegram id, so it cannot be reused by anyone else or for anything else. Regular wallets only.
4. **The invite.** You get a personal link in your private chat with the bot. It works **once** and expires after **[inviteTtlSeconds / 60] minutes**. Do not share it: if someone else joins with it, they are removed and the link is cancelled. At most [maxInvitesPerDay] links per person per day.
5. **One wallet, one person.** A wallet can be used by one Telegram account only (here and in the activity season).
6. **Staying in.** Balances are rechecked regularly. If yours is below the minimum, the bot tells you; if it is still below after **[graceHours] hours**, you are removed from the chat. It is not a ban: send `/holder` again once your wallet qualifies.
7. **Not eligible.** Team, treasury, pool and burn addresses, and every address in the published exclusions.
8. **Privacy.** The member list is never published. The bot stores your Telegram id, wallet and invite links privately to run the gate.
9. **Small print.** Access to a chat is not an investment return, and nothing here is a promise of any token value. The team never DMs first and never asks for a payment, a transaction or a seed phrase.

---

## Owner runbook

### Set up
1. Create a private supergroup. Add the bot as an **admin** with "Invite users via link" and "Ban users".
2. Get the chat id (`-100…`) and set `HOLDERS_CHAT_ID` in the bot's environment (or `chatId` in `config.json`). Until then `/holder` answers "not open yet".
3. Decide the values below in `config.json`, remove the PLACEHOLDER notes, restart the bot. The bot now also asks Telegram for `chat_member` updates (needed to bind each join to its link).

The bot loads the module when `holders/config.json` exists; `HOLDERS_DISABLED=1` turns it off. Optional env: `HOLDERS_CONFIG`, `HOLDERS_DATA_DIR`, `HOLDERS_RPC`.

### Recheck (cron)
```bash
cd community
HOLDERS_BOT_TOKEN=… HOLDERS_CHAT_ID=-100… node holders/holders.mjs recheck --dry-run   # what would happen
HOLDERS_BOT_TOKEN=… HOLDERS_CHAT_ID=-100… node holders/holders.mjs recheck
# crontab, every 6 hours:
# 0 */6 * * * cd /srv/leeway/community && HOLDERS_BOT_TOKEN=… HOLDERS_CHAT_ID=… node holders/holders.mjs recheck >> holders/data/recheck.log 2>&1
```
For every invited/member holder: membership via `getChatMember`, balance via `balanceOf` (read-only RPC, chain id checked). Below the minimum → `belowSince` set and a DM with the deadline. Still below after `graceHours` → `banChatMember` + `unbanChatMember(only_if_banned)` (kicked, not banned) and a DM. Excluded wallets are removed at once. A failed read never removes anyone (exit code 1 so cron mail shows it). Output is counts only. `CONTEST_BOT_TOKEN` works too (same bot).

### Audit
```bash
node holders/holders.mjs status       # counts
node holders/holders.mjs verify-log   # hash chain of data/events.jsonl
```
Events: `holder-wallet`, `holder-wallet-change`, `holder-invite`, `holder-join`, `holder-join-foreign`, `holder-left`, `holder-below`, `holder-recovered`, `holder-removed`, `holders-recheck`. In the bot, `/holders` (owner only) shows counts.

---

## Data shapes (private, never published)

`data/holders.json`:
```json
{ "users": { "<telegram id>": {
  "userId": 123, "status": "none | invited | member | left | removed",
  "wallet": { "address": "0x…", "proof": "signature | quests-signature", "verifiedAt": "…" },
  "pending": { "address": "0x…", "code": "7F3K2Q", "issuedAt": "…" },
  "invites": [{ "link": "https://t.me/+…", "linkHash": "<sha256>", "issuedAt": "…", "expiresAt": "…", "usedAt": "…", "revoked": true }],
  "lastBalance": "<wei>", "lastCheckedAt": "…", "belowSince": "…", "removedAt": "…" } } }
```
The signed message: `Leeway holders chat: I own 0xWallet · code XXXXXX · telegram <id>` (EIP-191 personal_sign, verified offline).

---

## Owner decisions

- [ ] `minHoldTokens` (PLACEHOLDER 10,000).
- [ ] `graceHours` (PLACEHOLDER 48) and the recheck schedule (suggested every 6 h).
- [ ] The private chat and its id (`HOLDERS_CHAT_ID`).
- [ ] `inviteTtlSeconds` (default 900 = 15 min, max one day) and `maxInvitesPerDay` (default 3).
- [ ] Whether to DM holders on warning and removal (`recheck.notify`, default on; only users who started the bot can be messaged).
- [ ] Chat rules and moderators (outside this code).
- [ ] Whether LP positions or other wrappers should count (today only the wallet's own `balanceOf`).
