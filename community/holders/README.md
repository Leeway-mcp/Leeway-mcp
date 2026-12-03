# Leeway holders chat

A private Telegram chat for wallets that hold at least a minimum amount of $LEEWAY. Access is checked against public chain data, granted through a personal invite link that only creates a **join request** (the bot approves the intended user alone), and rechecked: a wallet must hold the minimum **continuously** between checks, and holders below it for longer than a grace period are removed (not banned). Nobody can join without the bot's approval unless an admin adds them. Who is in the chat is never published.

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
4. **The invite.** You get a personal link in your private chat with the bot. Opening it sends a join request; the bot approves **your** account only, if the link is still valid (**[inviteTtlSeconds / 60] minutes**, one use) and your wallet still holds the minimum. A request from anyone else is declined and the link is cancelled. At most [maxInvitesPerDay] links per person per day. People added by members (not by an admin) are removed.
5. **One wallet, one person.** A wallet can be used by one Telegram account only (here and in the activity season).
6. **Staying in.** Balances are rechecked regularly, and each recheck looks at the **lowest** balance your wallet had since the previous check (from its public Transfer history), not only the balance at that moment. So one bag of tokens cannot be passed around to keep several accounts in. If yours dipped below the minimum, the bot tells you; if a recheck after **[graceHours] hours** still finds it below, you are removed from the chat. Proving another wallet does not restart the grace period. It is not a ban: send `/holder` again once your wallet qualifies.
7. **Not eligible.** Team, treasury, pool and burn addresses, and every address in the published exclusions.
8. **Privacy.** The member list is never published. The bot stores your Telegram id, wallet and invite links privately to run the gate.
9. **Small print.** Access to a chat is not an investment return, and nothing here is a promise of any token value. The team never DMs first and never asks for a payment, a transaction or a seed phrase.

---

## Owner runbook

### Set up (all steps are required; the gate is only as strong as the chat settings)
1. Create a private supergroup. Add the bot as an **admin** with "Invite users via link" and "Ban users".
2. **Turn off "Add users" for members** (Chat settings → Permissions). The bot checks `getChat().permissions.can_invite_users === false` at startup, every 10 minutes and before every recheck; while it is not off, the bot creates no invite, approves no request and `holders.mjs recheck` refuses to run (exit 1). Do not create other invite links for the chat: people joining through a link the bot did not approve are removed.
3. Get the chat id (`-100…`) and set `HOLDERS_CHAT_ID` in the bot's environment (or `chatId` in `config.json`). Until then `/holder` answers "not open yet".
4. Decide the values below in `config.json`, remove the PLACEHOLDER notes, restart the bot. The bot asks Telegram for `chat_member` and `chat_join_request` updates (needed to approve join requests and to undo unapproved joins).

How joining works: `/holder` creates a link with `creates_join_request: true` and a short expiry (Telegram does not allow a member limit on such links, so the approval is what makes it single-use). On `chat_join_request` the bot approves (`approveChatJoinRequest`) only the user the link was made for, with an unexpired and unused link, whose wallet still holds the minimum and is not excluded; everyone else gets `declineChatJoinRequest`, and a link used by someone else is revoked. On `chat_member`, a join that the bot did not approve is undone (ban + unban) unless the person was added by an admin (admin additions are your decision and are not rechecked unless that person also uses `/holder`).

The bot loads the module when `holders/config.json` exists; `HOLDERS_DISABLED=1` turns it off. Optional env: `HOLDERS_CONFIG`, `HOLDERS_DATA_DIR`, `HOLDERS_RPC`.

### Recheck (cron)
```bash
cd community
HOLDERS_BOT_TOKEN=… HOLDERS_CHAT_ID=-100… node holders/holders.mjs recheck --dry-run   # what would happen
HOLDERS_BOT_TOKEN=… HOLDERS_CHAT_ID=-100… node holders/holders.mjs recheck
# crontab, every 6 hours:
# 0 */6 * * * cd /srv/leeway/community && HOLDERS_BOT_TOKEN=… HOLDERS_CHAT_ID=… node holders/holders.mjs recheck >> holders/data/recheck.log 2>&1
```
For every invited/member holder: membership via `getChatMember`, then the **minimum balance since the previous check**: the balance at the head block via `balanceOf`, replayed backwards over the wallet's `Transfer` logs since the block of the last check (read-only RPC, chain id checked). Below the minimum → `belowSince` set and a DM with the deadline. Still below after `graceHours` → `banChatMember` + `unbanChatMember(only_if_banned)` (kicked, not banned), every unused invite link revoked, and a DM. Excluded wallets are removed at once. Only the recheck clears the grace timer, and only after a passing check; `/holder` and proving another wallet never do (the new wallet must also have held the minimum since the previous check). A failed read never removes anyone (exit code 1 so cron mail shows it). Output is counts only. `CONTEST_BOT_TOKEN` works too (same bot).

The bot and the cron recheck share `data/holders.json` through a lock file (`data/holders.lock`, exclusive create, taken over after 2 minutes or when its process is gone), so they never overwrite each other.

Limits: the check at invite and approval time is point-in-time; continuity is enforced from then on. Tokens held in an LP position or another wrapper do not count.

### Audit
```bash
node holders/holders.mjs status       # counts
node holders/holders.mjs verify-log   # hash chain of data/events.jsonl
```
Events: `holder-wallet`, `holder-wallet-change`, `holder-invite`, `holder-approve`, `holder-decline` (with a reason), `holder-join`, `holder-join-unapproved`, `holder-join-by-admin`, `holder-left`, `holder-below`, `holder-recovered`, `holder-removed`, `holders-recheck`. In the bot, `/holders` (owner only) shows counts.

---

## Data shapes (private, never published)

`data/holders.json`:
```json
{ "users": { "<telegram id>": {
  "userId": 123, "status": "none | invited | member | left | removed",
  "wallet": { "address": "0x…", "proof": "signature | quests-signature", "verifiedAt": "…" },
  "pending": { "address": "0x…", "code": "7F3K2Q", "issuedAt": "…" },
  "invites": [{ "link": "https://t.me/+…", "linkHash": "<sha256>", "issuedAt": "…", "expiresAt": "…", "usedAt": "…", "revoked": true }],
  "approvedAt": "…", "checkedBlock": 130000000, "lastBalance": "<wei>", "lastMin": "<wei>", "lastCheckedAt": "…", "belowSince": "…", "removedAt": "…" } } }
```
The signed message: `Leeway holders chat: I own 0xWallet · code XXXXXX · telegram <id>` (EIP-191 personal_sign, verified offline).

---

## Owner decisions

- [ ] `minHoldTokens` (PLACEHOLDER 10,000).
- [ ] `graceHours` (PLACEHOLDER 48) and the recheck schedule (suggested every 6 h).
- [ ] The private chat and its id (`HOLDERS_CHAT_ID`).
- [ ] `inviteTtlSeconds` (default 900 = 15 min, max one day) and `maxInvitesPerDay` (default 3).
- [ ] Whether admins may still add people by hand (they are left alone and not rechecked).
- [ ] Whether to DM holders on warning and removal (`recheck.notify`, default on; only users who started the bot can be messaged).
- [ ] Chat rules and moderators (outside this code).
- [ ] Whether LP positions or other wrappers should count (today only the wallet's own `balanceOf`).
