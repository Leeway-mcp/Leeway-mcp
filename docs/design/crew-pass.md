# Leeway Crew Pass: design

Status: design approved by the owner on 4 December 2026 (section 14). M1 to M5 are built on `release/crew` branches and are in review; nothing is deployed yet (section 13).

## 1. The idea in one line

> **Hold $LEEWAY, join the crew. The crew gets the full shield.**

Leeway keeps the money of AI agents safe: limits in code, not in the prompt. Crew Pass extends that protection from agents to the people around them. Anyone who holds $LEEWAY is part of the crew, and the crew gets stronger protection for their own wallets and agents.

Nothing is locked, staked or sent anywhere. Tokens stay in the holder's wallet. One free message signature proves the wallet is yours. Sell below the threshold and the pass ends after a grace period. That is the whole mechanic.

## 2. Why this is the right utility

| Requirement | How Crew Pass meets it |
|---|---|
| Explained in five seconds | "Hold, and you are crew. Crew is better protected." |
| Fits the product story | Every perk is protection or proof, which is what Leeway is |
| No yield, no staking, no promises | Holding unlocks access to tools. No payouts, no lockups, no claims about token value |
| Open source stays free | The MCP server and Guard stay free and never need the token. Perks are hosted services we run, never code we lock |
| Cheap to run | Chain reads, a Telegram bot and static pages. No AI inference, no out-of-pocket rewards |
| Bridges two audiences | Developers who come for the free MCP meet the crew; crypto holders who come for the token get real protection and discover the product |
| Grows the product | Every public "Guarded by Leeway" agent profile is a link back to us in someone else's repository |

## 3. Free vs Crew

| | Free, for everyone | Crew Pass |
|---|---|---|
| Leeway MCP server, Guard extension, Firewall, all open-source code | ✅ forever | ✅ |
| **Wallet Watch** (Telegram alerts for risky activity on your wallets) | 1 wallet, 1 chain | up to 10 wallets, all supported chains |
| **Agent alerts** (Spend radar alerts and daily digest relayed to Telegram) | run your own relay (MIT) | hosted relay included |
| **"Guarded by Leeway" agent profile** at `leeway.icu/agent/<name>` | — | publish up to 3 profiles |
| **Early access** to hosted previews and new Watch chains | — | ✅ |

Perks may change during the beta. The page says so. Crew chat and crew polls are deliberately left out of the first version (see the backlog in section 16).

## 4. User journey

1. The user opens `leeway.icu/crew` or sends `/crew` to the official Leeway bot.
2. The bot answers with a one-time link to `leeway.icu/crew/join?c=<code>`. The code is single-use, valid for 10 minutes and bound to that Telegram account.
3. On the page the user connects a wallet (browser wallet or WalletConnect) and signs one plain-text message. No transaction, no gas.
4. The server checks the signature and the wallet's holding history, links the wallet to the Telegram account and the bot confirms: "You're crew."
5. In the bot: `/watch 0x…` to add wallets, `/alerts` to connect an agent, `/profile` to publish an agent profile, `/status` to see the pass.

A wallet can back one crew member only. A member can link several wallets; their balances add up toward the threshold.

## 5. Eligibility: how holding is measured

**Rule.** The pass is active while the linked wallets together hold at least **T $LEEWAY** (threshold, set by the owner), measured as the **lowest combined balance over the last 72 hours**.

**Why the lowest balance over a window.** If we only checked the balance at the moment of linking, one bag of tokens could be passed from wallet to wallet to activate many passes. Measuring the minimum over a trailing window from public Transfer logs makes that useless: tokens must actually stay put. The holders chat already works this way (`community/holders`, "lowest balance since the previous check") and the rewards engine already indexes Transfer logs (`community/rewards/indexer.mjs`); Crew Pass reuses both.

**New holders.** Someone who buys today becomes crew after 72 hours of holding. The page shows a countdown. This is a feature: access follows holding, not flipping.

**Re-checks.** Every hour the service recomputes each member's minimum. If it drops below T, the bot warns the member and starts a **48-hour grace period**. Still below after the grace period: the pass pauses (perks stop, watched wallets beyond the free tier are paused, not deleted). Back above T for 72 hours: the pass resumes automatically.

**Not eligible.** Team, treasury, pool and burn addresses and every address on the published exclusions list (the same list the supply endpoint uses). Contract wallets are supported only if they implement ERC-1271 on Robinhood Chain; pools and exchange addresses cannot sign, so they cannot be linked.

## 6. Wallet linking: the signed message

The message follows Sign-In with Ethereum (EIP-4361), so wallets show it as a readable sign-in request:

```
leeway.icu wants you to link your wallet to Leeway Crew:
0xYourWallet

This links this wallet to Telegram account 123456789 for Leeway Crew Pass.
It is not a transaction and cannot move funds.

URI: https://leeway.icu/crew
Version: 1
Chain ID: 4663
Nonce: <random, single use>
Issued At: <time>
Expiration Time: <time + 10 minutes>
```

- The server checks the domain, the URI, the chain ID, the nonce (single use, stored), the expiry and the Telegram account bound to the join code.
- EOA signatures are recovered locally; ERC-1271 wallets are checked with a read-only `isValidSignature` call.
- **Anti-phishing.** The bot and the page say in bold: Leeway never asks you to send tokens, approve a token or sign a transaction to join. Only this message. The official bot handle is published on the site and in the GitHub README, so clones are easy to spot.

## 7. The perks: how each one works

### 7.1 Wallet Watch

Telegram alerts when something risky happens to a watched wallet.

| Alert | How it is detected |
|---|---|
| New token approval or Permit2 allowance, especially unlimited | `Approval` / `ApprovalForAll` / Permit2 events where the owner is the watched wallet |
| Approval to a flagged or brand-new contract | the spender checked against GoPlus, the Leeway blocklist and contract age |
| Large outgoing transfer (threshold set by the user) | `Transfer` events from the wallet; native value from balance changes |
| Address poisoning (a look-alike address sent dust to you) | incoming `Transfer` from an address that matches a recent counterparty by prefix and suffix, reusing Guard's look-alike check |
| Interaction with a known drainer | counterparties checked against the blocklist |

**Engine.** One poller per chain reads new blocks with `eth_getLogs`, filtering by event topics and the watched addresses (many addresses in one filter), so cost grows slowly with users. Supported chains at launch: Base and Robinhood Chain; then Ethereum, Arbitrum, Optimism, Polygon. Public RPCs at first; a paid RPC plan only if volume needs it.

**Every alert carries a fix:** a direct link to revoke the approval (revoke.cash or the Leeway `revoke_allowance` flow) and the transaction on the explorer.

**Free tier:** 1 wallet on 1 chain, so everyone can try it and see the value.

### 7.2 Agent alerts (hosted radar relay)

Already built as the Radar bot (`community/radar-bot`). For crew members the hosted relay is included: their own Leeway server sends signed Spend radar alerts and the daily digest to the bot, the bot forwards them to Telegram and deletes the text. The bot holds no keys and no ledger. The burn-to-pay path built earlier stays available for people who are not crew.

**Built in M4** (`community/crew/lib/alerts.mjs`, `lib/alerts-billing.mjs`; details in `community/crew/README.md`): the relay runs inside the crew service on @LeewayProBot. `/alerts` creates a feed (random id and salt; the webhook secret is derived from `CREW_ALERTS_FEED_KEY` exactly as the Radar bot derives it, never stored) and shows the two env lines for the member's leeway-mcp server (`LEEWAY_APPROVAL_WEBHOOK`, `LEEWAY_APPROVAL_WEBHOOK_SECRET`); `/alerts new` replaces it, `/alerts revoke` deletes it. The webhook `leeway.icu/api/crew/hook/<id>` accepts `radar_alert`, `radar_digest` and `approval_requested` with the Radar bot's signature, body checks, freshness windows, replay refusal and rate limits (shared code), delivers to the member's chat and deletes the text on delivery (7 days at most). A paused pass stops delivery (402, one notice a day) unless a burn-paid period runs; non-members use `/alerts plans`, `/alerts pay` and `/alerts verify` (prices still null: launching soon). The standalone Radar bot stays as the free self-hosted relay.

### 7.3 "Guarded by Leeway" agent profiles

A public page per agent at `leeway.icu/agent/<name>`, built on Leeway Verified:

- The owner issues a Verified statement (`leeway-mcp verified issue`) and submits it with `/profile`.
- The page shows the agent's limits, who approves spends, the on-chain limit if any, the statement's expiry, and verifies the signature in the visitor's browser.
- A badge snippet for READMEs: "Guarded by Leeway · verified".
- Expired statements show as expired, never as valid. Names are moderated (no impersonation of brands or people). Crew-only, to keep spam out.

**Built in M5** (`community/crew/lib/profiles.mjs`, `site/agent/`; details in `community/crew/README.md`): `/profile new <name> <Display Name>` takes the statement pasted or as a .json document and checks it with verified-core (format, Ed25519 signature, consistency, expiry; the issuer key fingerprint is shown). Slug and display name pass a format check and a denylist (`profile-denylist.json`: brands, projects, people, impersonation words, reserved paths, with digit-swap spellings), then the owner approves or rejects with owner-only bot commands (`/queue`, `/approve`, `/reject`, `/takedown`). On approval the service writes `<name>.json` and `badge/<name>.svg` to the directory served as `leeway.icu/agent/` (the container mounts the repository read-only, so the files live in a data directory served by the static site, not in git). `site/agent/index.html` verifies the statement in the visitor's browser with `site/js/verified-core.js`, pinned to the approved key; expired shows EXPIRED, tampered shows INVALID; strict CSP, no external scripts, everything shown as text. Badge colours: verified green, expired grey, invalid red, refreshed hourly. At most 3 profiles per member, `/profile update` for renewals (live at once only when no free text changed), `/profile delete` and `/delete` remove page, badge and record (offline within minutes). Profiles stay up while a pass is paused. The approval names the reviewed statement id, and the page says "Signed by key <fingerprint>, reviewed by Leeway on <date>".

**Follow-up: an owner-signed profile index.** Today the page pins the key from the same file it verifies, so whoever can write the served directory could publish a profile that verifies. Next step: the owner signs, with an offline key, an index of approved `<slug, issuer fingerprint, reviewed_at>` entries; the page pins the owner's public key from git and accepts a profile only when the signed index lists its key. Until then the page never claims more than "signed by key X".

### 7.4 Early access

Hosted previews (for example a public Firewall sandbox) and new Watch chains go to the crew first. The code itself is open to everyone at all times; we never hold code back.

## 8. Architecture

One small service, `community/crew/`, built like the Ops and Radar services already in the repo:

```
community/crew/
  server.mjs        HTTP API behind the edge Caddy (crew.leeway.icu or leeway.icu/api/crew)
  lib/link.mjs      join codes, SIWE message, nonce store, signature checks (EOA + ERC-1271)
  lib/holding.mjs   72-hour minimum balance from the Transfer logs of linked wallets (per-wallet SQLite cache)
  lib/watch.mjs     per-chain log pollers, alert rules, dedup
  lib/profiles.mjs  Verified statement intake, moderation queue, static page output
  lib/alerts.mjs    the hosted agent alerts relay (M4); lib/alerts-billing.mjs the non-member burn-to-pay path
  bot.mjs           Telegram commands: /crew /status /watch /unwatch /alerts /profile /privacy /delete
  test/             offline tests: fake Telegram, fake RPC, fixture logs
```

- **Storage:** SQLite via `node:sqlite` with `secure_delete`, as in Ops. Tables: members, wallets, nonces, watches, alerts, profiles, audit.
- **Pages:** `site/crew.html` (landing, Free vs Crew, join), `site/crew/join.html` (wallet connect + sign), `site/agent/` (profile pages from published JSON). Wallet connection uses an injected wallet first; WalletConnect added if the owner wants a project id.
- **Deploy:** one container next to Ops on the shared VPS, same pattern and checklist as `docs/OPS-DEPLOY.md`.

## 9. Security

- No private keys anywhere. The service only reads the chain and verifies signatures.
- Join codes: single use, 10 minutes, bound to one Telegram account. Nonces: single use. Messages bind domain, chain ID and expiry, so a signature cannot be replayed on another site or later.
- One wallet backs one member; re-linking a wallet to another account needs a fresh signature and unlinks it from the first.
- Rate limits on every command and endpoint; the alert volume per wallet is capped and deduplicated.
- The bot never sends links that ask for transactions; revoke links point to the explorer, revoke.cash or the user's own Leeway.
- Before launch: a hands-on review and a red-team pass, like every Leeway release.

## 10. Privacy

Linking a wallet to a Telegram account is sensitive: it connects an identity to a balance. We keep it minimal and say so plainly.

- Stored: Telegram user id, linked wallets, watched wallets and alert settings. Nothing else.
- Never published: the member list, who holds what, who watches which wallet.
- `/delete` removes the member, the links and the watches immediately; alert texts are kept at most 7 days.
- The privacy page gets a "Crew Pass" section before launch.

## 11. Honesty rules (what we say and never say)

- Say: "Hold $LEEWAY to unlock Crew Pass perks. No staking, no lockups. Perks may change during the beta. Leeway MCP and Guard stay free for everyone."
- Never say: returns, yield, rewards for holding, "the more you hold the more you earn", price expectations.
- Show live numbers only: crew members and wallets guarded, read from the service, never estimates.

## 12. Costs

| Item | Cost |
|---|---|
| Server | existing VPS |
| Telegram bot | free |
| Chain reads | public RPCs at launch; a paid plan (tens of dollars a month) only if volume needs it |
| AI | none |
| Rewards | none: Crew Pass pays nothing out |

## 13. Roadmap

Every milestone follows the same team process: build on its own branch with tests first, then a hands-on review by someone who did not build it, then a red-team pass for anything that touches wallets or signatures, then deploy only on the owner's go. Statuses: ✅ built (tests green, waiting for review, red team and the owner's go), 🔨 building, ⏭ next, 🧭 planned. Nothing is deployed yet.

| Milestone | What ships | Status |
|---|---|---|
| **M1 · Crew core** | `community/crew` service: join codes, SIWE wallet linking (EOA + ERC-1271), the 72-hour minimum-balance check from Transfer logs, grace period, pass status, `/crew` `/status` `/delete` in the bot, the `leeway.icu/crew` landing and join pages, privacy section | ✅ built (`release/crew`) |
| **M2 · Wallet Watch** | per-chain log pollers for Base and Robinhood Chain, alert rules (approvals, Permit2, flagged spenders, large outflows, address poisoning, drainers), dedup and rate caps, Telegram delivery with revoke links, free tier 1 wallet, crew up to 10 | ✅ built (`release/crew`) |
| **M3 · Launch gate** | M1 + M2 integrated, hands-on review, red team, deploy checklist, the announcement | 🔨 integrated; hands-on review and red team running |
| **M4 · Agent alerts for crew** | the Radar relay moved into the crew service on @LeewayProBot: `/alerts` feeds with derived secrets, the signed webhook with the Radar bot's checks and limits, delivery with the text deleted, pass gating with a notice; burn-to-pay stays for non-members (`/alerts plans`, `pay`, `verify`) | ✅ built (`feat/crew-m45`), review and red team next |
| **M5 · "Guarded by Leeway" profiles** | `/profile` with Leeway Verified statements (verified-core), denylist plus owner moderation (`/queue`, `/approve`, `/reject`, `/takedown`), profile JSON and a status-coloured badge, the CSP-strict page that verifies in the browser (expired shows expired), up to 3 per member, `/profile delete` | ✅ built (`feat/crew-m45`, verified-core from release/0.9.1), review and red team next |
| **M6 · More chains** | Ethereum, Arbitrum, Optimism, Polygon for Watch, crew first | 🧭 |
| **M7 · Early-access previews** | hosted previews (for example a Firewall sandbox) opened to the crew first | 🧭 |

Measured publicly on the metrics page from M3: crew members, wallets guarded, alerts sent, false-positive reports. Live numbers only.

## 14. Owner decisions

1. **Name:** "Crew Pass" (fits the site's crew, sail and lighthouse theme), or another.
2. **Threshold T:** for example 100,000 $LEEWAY (0.01% of supply). One tier at launch.
3. **Holding window:** 72 hours suggested.
4. **Grace period:** 48 hours suggested.
5. **Free tier:** 1 wallet on 1 chain suggested.
6. **Launch chains for Watch:** Base and Robinhood Chain suggested.
7. **Official bot:** reuse the community bot or a new `@LeewayCrewBot`; the handle goes on the site.
8. **Address:** `crew.leeway.icu` (needs a DNS record) or `leeway.icu/api/crew`.

**Decided by the owner (4 December 2026):** name Crew Pass; threshold 500,000 $LEEWAY (owner-adjustable in `community/crew/config.json`; the site shows only this number, never a USD figure); window 72 hours; grace 48 hours; free tier 1 wallet on 1 chain, crew up to 10 wallets; launch chains Base and Robinhood Chain; a new official bot, `@LeewayProBot` ([docs/telegram/BOT.md](../telegram/BOT.md)); the API on the main site at `leeway.icu/api/crew`. Crew chat and crew polls stay out (section 16). M1 implementation notes, including why the sign-in message uses the standard EIP-4361 first line, are in `community/crew/README.md`.

## 15. Announcement draft

> **Hold $LEEWAY, join the crew.**
>
> Leeway keeps your agents' money safe. Crew Pass extends the shield to you.
>
> Hold $LEEWAY and get:
> - Wallet Watch: instant Telegram alerts for risky approvals, drainers and address poisoning, on up to 10 wallets
> - Agent alerts: your agent's unusual spending, straight to Telegram
> - A public "Guarded by Leeway" profile for your agent
> - Early access to what we build next
>
> No staking. No lockups. Your tokens stay in your wallet: one free signature proves it's yours.
> Leeway MCP and Guard stay free for everyone.
>
> leeway.icu/crew

## 16. Backlog: ideas to develop later

Crew Pass is meant to grow. New perks join the list only if they are protection or proof, cost little to run, pay nothing out and keep the open-source product free.

| Idea | What it would be | Notes |
|---|---|---|
| Crew chat | the holders chat gated by Crew Pass | parked by owner decision |
| Crew polls | non-binding roadmap polls, one member one vote | parked by owner decision |
| Scam reports | crew members report drainers and malicious x402 endpoints with proof; confirmed ones go to the shared blocklist used by Watch, Guard and MCP | no payouts to crew members (owner decision 2026-12-05: nothing is paid for holding, and a payout only crew can get would be one); a bounty open to everyone would be a separate owner decision |
| x402 Trust Index | open facts about x402 endpoints (uptime, honest pricing, injection flags) used by Leeway before paying; crew sees it first | no staking |
| Approval digest | a weekly "your open approvals" report with one-tap revoke links | cheap, high value |
| Agent health page | a private page per member showing their agents' spend, alerts and policy at a glance | builds on Spend radar |
| Guard extension perks | crew mode in Leeway Guard: watch-list sync between browser and Telegram | stays optional, Guard stays free |
| Team crew | a team shares one pass across members' wallets | after team approvals ship |
