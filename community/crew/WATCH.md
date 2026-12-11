# Wallet Watch

Wallet Watch is the Crew Pass perk that sends a Telegram alert when something risky happens to a watched wallet
(design: `docs/design/crew-pass.md`, section 7.1). This folder holds the engine: per-chain pollers, the alert rules,
dedup, rate caps and Telegram delivery through the official bot, @LeewayProBot. It runs inside the Crew service
(`server.mjs`, M3) on the crew core's store: members, wallet linking and the bot commands live there (README.md).
Deploy: `docs/OPS-DEPLOY.md`, part 2, "Crew Pass launch checklist". Nothing is deployed yet.

```
community/crew/
  WATCH.md                 this file
  watch-blocklist.json     the Leeway blocklist (ships empty, see "Blocklist")
  lib/watch/
    engine.mjs             pollers, rules, dedup, caps, delivery: createWatchEngine()
    chains.mjs             chain settings, curated tokens, the only links an alert may carry
    topics.mjs             event signatures; topic0 values computed with viem keccak-256
    scan.mjs               batched eth_getLogs and the deployless balance reader, callBudget()
    rules.mjs              strict log decoding and the pure rule logic
    format.mjs             Telegram text (HTML), escaping of attacker-controlled strings
    caps.mjs               hourly caps and the "+N more alerts" summary
    meta.mjs               USD prices (DefiLlama, then CoinGecko) and token metadata
    reputation.mjs         blocklist, GoPlus spender check, contract code and age
    rpc.mjs                JSON-RPC client: request spacing, 429 backoff, error classes
    notifier.mjs           Telegram sendMessage with rate limits (CREW_BOT_TOKEN)
    state.mjs              last processed block, balance snapshots, counterparty memory
    dry-run.mjs            live poll that prints alerts to the terminal (for review)
  test/watch.test.mjs      offline tests (npm run test:crew-watch)
  test/watch-fakes.mjs     in-memory store, fake RPC node, fake Telegram, log builders
```

## What is detected

| Rule | How | Severity |
|---|---|---|
| **New approval** (ERC-20 `Approval`, ERC-721 `Approval`, `ApprovalForAll`, Permit2 `Approval` and `Permit`) where the owner is the watched wallet | Logs with the wallet in topic1. Permit2 events count only when the Permit2 contract emitted them. Revokes are not alerts: amount 0, operator removed, NFT approval cleared. A bounded ERC-20 `Approval` directly followed by a `Transfer` of the same token from the owner is an allowance being spent (OpenZeppelin 4.x `transferFrom`), not a new grant. | **High** when the approval is unlimited (at least 2^255, or at least 2^159 for Permit2's uint160), huge (at least the token's total supply, at least $1M, or at least 2^128 units), or an `ApprovalForAll`, unless the spender is Permit2 itself. Also **high** when the spender is on the blocklist, flagged by GoPlus, a plain wallet, an EIP-7702 delegated wallet or a contract created within 24 hours. **Medium** otherwise. |
| **Large outgoing transfer** above the watch's `largeOutflowUsd` | ERC-20 `Transfer` from the wallet, summed per transaction. Only curated tokens are priced (see "Prices"). The transaction's sender is read: if someone other than the wallet sent it, the alert says so. | **High** when another address sent it and the wallet has no code (an allowance was used). **Medium** otherwise. |
| **Native outflow** above `largeOutflowUsd` | The wallet's ETH balance at the end of each poll window, compared with the previous poll. All addresses are read in one batched call. | Medium |
| **Address poisoning** | A transfer to or from the wallet where the other address has the same first 4 and last 4 hex characters as a remembered counterparty (or as one of the member's own watched wallets) but is a different address. This is Leeway Guard's look-alike rule, imported from `extension/lib/poison.js`. It catches dust or zero-value transfers *from* a look-alike, and zero-value "transfers" *to* a look-alike written into the wallet's history by someone else. | High |
| **Blocklisted address** | A transfer to or from an address on the Leeway blocklist, or of a token whose contract is on it. A blocklisted spender is part of the approval alert. | High |

Every alert has a link to the transaction or wallet on the chain's explorer. Approval, outflow and blocklist
alerts also have a button to revoke.cash for the wallet on that chain. Approval alerts also mention leeway-mcp
`revoke_allowance`. Spender reputation is fail-safe: if GoPlus is down, rate-limited or answers badly, the alert
says *"could not check (GoPlus did not answer). Treat the spender as unknown."* An unchecked spender is never
called clean.

### Verified facts the engine relies on

| Fact | How it was checked |
|---|---|
| `Transfer(address,address,uint256)` = `0xddf252ad…3b3ef` | keccak-256 in `topics.mjs` (viem `toEventSelector`), re-checked in the tests. Same as `server/src/onchain.js`. |
| `Approval(address,address,uint256)` = `0x8c5be1e5…7c3b925` | as above |
| `ApprovalForAll(address,address,bool)` = `0x17307eab…96c31` | as above |
| Permit2 `Approval(address,address,address,uint160,uint48)` = `0xda9fa7c1…7036b` | as above. Permit2 on Base and Robinhood Chain returned these logs (4 topics, 64 data bytes) on 2026-12-04. |
| Permit2 `Permit(address,address,address,uint160,uint48,uint48)` = `0xc6a377bf…708ec` | as above. Base returned these logs (4 topics, 96 data bytes). |
| Permit2 at `0x000000000022D473030F116dDEE9F6B43aC78BA3` on both chains | `eth_getCode`: 9,152 bytes on both, 2026-12-04 |
| revoke.cash supports both chains | `revoke.cash/address/<wallet>?chainId=8453` and `?chainId=4663` answer, and its Robinhood Chain page lists chain 4663 (2026-12-04) |
| Deployless balance reader | Results matched `eth_getBalance` on both public RPCs. 700 addresses in one call worked on both. |

## What is NOT detected (honest limits)

- **Off-chain signatures that were never used.** A signed Permit2 message, an EIP-2612 `permit`, a Seaport order
  or any other typed-data signature leaves nothing on chain until someone submits it. Watch sees the `Permit` or
  `Approval` event at that moment, and the theft often happens in the same transaction. Leeway Guard (in the
  browser, before signing) is the tool for this, not Watch.
- **Permit2 signature transfers** (`permitTransferFrom`) create no allowance. Watch sees only the token `Transfer`
  that results, which alerts as a large outflow when the token is curated and the value is over the threshold.
- **Chains not covered.** Only Base and Robinhood Chain. Ethereum, Arbitrum, Optimism and Polygon are planned (M6).
- **Base with the default public RPC sees curated tokens only.** `base-rpc.publicnode.com` refuses `eth_getLogs`
  without a contract address (code -32701), so Base runs in *curated scope*: USDC, WETH, cbBTC, DAI, AERO and
  Permit2. On Base, approvals of other tokens, NFT approvals, `ApprovalForAll` and fake-token poisoning are not seen
  until `CREW_WATCH_RPC_BASE` points to an RPC that allows topic-only log queries. The engine finds this out by
  itself and tells the owner once. Robinhood Chain's own RPC allows topic-only queries (*full scope*).
- **Native transfers between polls.** ETH moves without a log, so Watch compares balances at the end of each poll
  window. It cannot see the transaction or the recipient, and the drop includes gas and swaps. Money that comes in
  during the same window hides money that went out. A wallet's first poll only takes a snapshot.
- **Unknown tokens are never priced.** Anyone can deploy a token and give it a price on a pool, so only curated
  tokens (from `server/src/onchain.js` `TOKENS`) count toward a large outflow. ERC-1155 and ERC-6909 transfers,
  rebasing balances, vault shares and bridge withdrawals are not seen.
- **Poisoning memory starts when a wallet is watched.** Only recipients of non-zero curated-token transfers from the
  wallet are remembered (up to 50 per wallet, for 90 days), plus the member's own watched wallets. A curated token
  cannot emit a `Transfer` from the wallet unless the wallet (or an approved spender) sent it, so fake tokens can
  never plant a "trusted" counterparty. Older history is not imported. The rule is Guard's: first 4 and last 4
  characters. A look-alike that differs in those characters is not flagged, and neither is a match on the suffix
  alone.
- **Fake-token approvals are spam, not danger.** Any contract can emit an `Approval` event naming any wallet. Watch
  says when a token's name comes from an unverified contract, and the caps keep such floods from crowding out real
  alerts.
- **Latency.** An alert waits for about 5 seconds of confirmations, the poll interval (15 s on Base, 60 s on
  Robinhood Chain) and the Telegram queue.
- **Reorgs.** The last 30 seconds of blocks are re-read every poll, and the store's dedup prevents repeats. A
  delivered alert cannot be unsent if a reorg later removes its log. A transaction re-mined with a different log
  index can alert twice, which is rare beyond 5 seconds on these L2s.
- **Contract age** needs the state of about a day ago. A node that pruned it leaves the age unknown. GoPlus covers
  what it covers: "no flags" is not a guarantee, and the alert says so.
- **Smart wallets.** When a smart wallet or relayer sends a transaction, the outflow alert says "someone used an
  allowance, or your smart wallet or a relayer sent it".
- **Caps live in memory.** A restart resets the hourly windows.
- **Very busy addresses** (exchanges, routers, bots) produce many events. Logs cost no more requests (see below), but
  most alerts end up in the hourly summary. Watch is meant for personal wallets.

## RPC cost

The request count depends on how many addresses are watched and how many blocks passed. It does not depend on how
many events happened. Per poll and per chain:

```
getLogs  = 2 x ceil(A / B) x ceil(W / R)     two filters: topic1 = wallet (sent + every approval), topic2 = wallet (received)
balances = ceil(A_native / K)                deployless eth_call returning K balances at once
total    = getLogs + balances + 1            + eth_blockNumber

A = watched addresses on the chain (deduplicated)      B = addresses per filter (topic OR list)
W = new blocks + rescan blocks                         R = max block range per query
K = addresses per balance call (code size limit: at most 768)
```

All five owner-side events (`Transfer`, `Approval`, `ApprovalForAll`, Permit2 `Approval` and `Permit`) carry the
owner in topic1, so one filter covers them all. A second filter catches incoming transfers. `scan.mjs` exports
`callBudget()`, and the tests check that a 5,000-address poll makes exactly the number of requests the formula
predicts, with or without 300 events in the window.

Defaults and what the public nodes allowed when measured on 2026-12-04:

| | Base (`base-rpc.publicnode.com`) | Robinhood Chain (`rpc.mainnet.chain.robinhood.com`) |
|---|---|---|
| block time | 0.2 s | 0.1 s |
| scope | curated (an address filter is required) | full (topic-only queries allowed) |
| node limits seen | 1,001 topic values and 50,000 blocks passed with an address filter | 1,000 values per topic position; 1,000 address + topic selectors for ranges of 5,000+ blocks; 30,000 blocks without an address; HTTP 429 after a burst of about 6 quick calls |
| B / K / R | 500 / 500 / 2,000 | 900 / 500 / 5,000 |
| poll interval, request spacing | 15 s, 150 ms | 60 s, 1 s |
| confirmations, rescan | 25 blocks (5 s), 150 blocks (30 s) | 50 blocks (5 s), 300 blocks (30 s) |
| W per poll | 75 new + 150 rescan = 225 (1 range) | 600 new + 300 rescan = 900 (1 range) |

| Watched addresses | Base, requests per poll (per minute) | Robinhood Chain, requests per poll (= per minute) |
|---|---|---|
| 1,000 | 4 + 2 + 1 = **7** (28) | 4 + 2 + 1 = **7** |
| 5,000 | 20 + 10 + 1 = **31** (124) | 12 + 10 + 1 = **23** |
| 10,000 | 40 + 20 + 1 = **61** (244) | 24 + 20 + 1 = **45** |

A per-address design would need at least 2 x A requests per poll: 10,000 for 5,000 wallets. At 10,000 wallets on
Robinhood Chain, 45 requests spaced 1 s apart fill most of a 60 s poll. That is the point to move to a paid RPC or
a longer poll interval. That is the "paid plan only if volume needs it" line in the design.

On top of the poll:

- **Lookups for alerts** (token metadata, GoPlus, spender code and age, the outflow sender): at most about 4 RPC
  requests and 1 GoPlus call per alert. They run only for alerts that are new (dedup) and inside the hourly caps,
  so they are bounded by the caps, not by the number of events. GoPlus: at most 20 lookups per poll and a 10-minute
  cache, through the MCP server's own client and rate-limit spacing.
- **Prices**: requests go out only when a curated token or ETH moved, and prices are cached for 5 minutes. That is
  one DefiLlama request per poll at most, plus one CoinGecko request on Robinhood Chain, whose tokens only CoinGecko
  prices. CoinGecko is otherwise asked only when DefiLlama has no answer.
- **Catch-up after downtime**: at most an hour of blocks per poll, polling again 2 s later until caught up. More
  than 6 hours behind: the gap is skipped and the owner is told the exact block range.
- **Adaptive limits**: a node that answers "too many results / range too large" gets the range halved, and one
  that refuses the number of topic values gets the batch halved. The values that worked are kept for the next poll
  (`status().tuning`). HTTP 429 and JSON-RPC rate-limit codes are retried with exponential backoff (1 s, 2 s, 4 s
  ... up to 30 s, +-20 % jitter, `Retry-After` honoured), and the request spacing doubles until the node calms down.

## Dedup, caps and failures

- **Dedup**: every alert goes through `store.recordAlert({ watchId, kind, chain, txHash, logIndex, summary })`
  before anything else and is dropped when the store says it is a duplicate. Within a process, logs already
  evaluated in the rescan overlap are skipped before the rules run.
- **Caps** (per member, fixed one-hour windows): 10 alerts per wallet and 30 per member for approvals, poisoning,
  blocklist and flagged counterparties. Money leaving (large and native outflows) has its own budget of 10 per member,
  so spam can never use it up. **Approvals of curated tokens and Permit2 are never held back**: over a cap they go out
  in a one-line form (spender in full, revoke button), because only the owner can create them. Look-alike spam
  collapses to one alert per transaction (with the count). Alerts are sorted high first and money first. At most 50
  held-back alerts per watch and hour are recorded (the rest are counted), and at the end of the window the member
  gets one message: *"+N more alerts ... (7 approval, 5 poisoning)"* that names the held-back approvals with their
  spenders, with explorer links to the busiest wallets. `/delete` drops the member's window (no summary afterwards).
- **Load limits across members** (red team J M4): per poll, at most 25 alerts from one transaction and 50 from one
  token contract (curated approvals and money leaving exempt); one budget of 40 lookups (token metadata, GoPlus,
  spender code, outflow sender) per poll and chain, of which 5 for approvals of tokens that are not curated (the rest
  go out without lookups and say "not checked"); messages to different chats are sent in parallel, one chat at a time
  in order. A watch with more than 500 candidate alerts in an hour (an exchange or router address) is paused and its
  member told; `/unwatch` and `/watch` again to retry.
- **Approval spend-down** (M1): an Approval right before a Transfer from the owner is skipped as an allowance being
  spent only when `allowance(owner, spender)` one block earlier was at least approval + transfer (one `eth_call`, only
  in that case); unlimited and huge approvals are never skipped. A `permit()` followed by a 1-wei `transferFrom` is
  alerted.
- **Counterparties**: a new recipient of an outgoing curated-token transfer is checked with GoPlus (10 per poll,
  cached 10 minutes); a flagged one raises "Sent to a flagged address". The site says "spenders flagged by GoPlus or on
  the Leeway blocklist", never "known drainers".
- **Chain failures**: a chain whose polls keep failing (RPC down, rate-limited beyond the retries, store errors) is
  reported once to the owner chat (`CREW_OPS_CHAT_ID`) after 15 minutes. Recovery is reported once too, and the
  missed blocks are read on recovery. Failure notices never include the RPC URL, because a custom one may hold a key.
- **Long outages** (more than `maxLagSec`, 6 h): watching resumes at the head, the skipped blocks are kept as a gap,
  every member watching on that chain is told once, and the gap is read again in the background one chunk per poll
  (gaps older than 7 days are dropped); alerts from it are marked "Late alert".
- **Lagging log nodes**: `eth_getLogs` goes out in a JSON-RPC batch with `eth_blockNumber`, and an answer from a node
  whose head is behind the range is not trusted (the poll is retried). Every processed range is also read once more
  about two minutes later, so an event a load-balanced RPC returned late is still alerted.

## Message format

Messages use Telegram HTML mode with link previews off. They are short and every line is escaped. Token names and
symbols come from the token contract, so whoever deployed it controls them. They are stripped of control, bidi and
zero-width characters, cut to 24 characters, and defused (`.` `:` `@` `/` are swapped for look-alike punctuation).
They are shown inside `<code>`, where Telegram never makes links, mentions or commands, and tagged *"name set by the
token contract, not verified"*. Curated tokens use their known symbol. Links are built only from validated hex and
only to the chain's explorer (basescan.org, robinhoodchain.blockscout.com) and revoke.cash. `assertSafeLinks()`
refuses any other host before a message leaves. No alert ever links to a page that asks for a signature, apart from
revoke.cash.

## Configuration

| Env | Default | What |
|---|---|---|
| `CREW_BOT_TOKEN` | (required for delivery) | @LeewayProBot token. Read only from env, never logged. |
| `CREW_OPS_CHAT_ID` | `CREW_OWNER_ID` in the Crew service, else none (log only) | owner chat for chain-failure, scope and skipped-blocks notices |
| `CREW_WATCH_CHAINS` | `base,robinhood` | chains to poll |
| `CREW_WATCH_RPC_BASE` | `https://base-rpc.publicnode.com` | Base RPC (https only). Use one that allows topic-only `eth_getLogs` for full scope. |
| `CREW_WATCH_RPC_ROBINHOOD` | `https://rpc.mainnet.chain.robinhood.com` | Robinhood Chain RPC |
| `CREW_WATCH_BLOCKLIST` | `community/crew/watch-blocklist.json` | blocklist file, re-read when it changes |
| `CREW_DATA_DIR` | `community/crew/data` (gitignored) | in the Crew service the state is in `<dir>/crew.db` (table `watch_state`); a standalone engine with the default `fileStateStore()` writes `<dir>/watch/chain-<key>.json` and `memory.json` |

The default RPCs and explorers are the ones the MCP server uses (`server/src/data.js`). Any chain setting in
`chains.mjs` can be overridden per chain with `createWatchEngine({ chainOverrides: { base: { pollMs, scope,
addressesPerFilter, ... } } })`. `scope` is `auto` (the default: try full, fall back to curated), `full` or `curated`.
Per watch, `rules.largeOutflowUsd` sets the outflow threshold. If it is absent, $1,000 applies. `null` or `0` turns
both outflow rules off for that watch, and its balance is not read.

### Blocklist

`watch-blocklist.json` is `{ "version": 1, "addresses": [{ "address", "label", "source", "added" }] }`. An entry
without a `source` (where the evidence is) is refused. The file ships empty: no address goes in on a guess. A broken
edit keeps the last good list and is logged.

### Prices

Prices come from the same sources and in the same order as the MCP server: DefiLlama first, then CoinGecko.
DefiLlama has no Robinhood Chain index, so Robinhood tokens are priced on CoinGecko's `robinhood` platform. Only
curated tokens and ETH are priced. A price is fresh for 5 minutes. When both sources fail, the last known price is
used for up to 24 hours, and USDC, USDT and DAI fall back to $1.

## Integration (M3, done)

`server.mjs` runs the engine in the Crew process, on the same store object, through `createCrewWatch()`:

```js
import { createWatchEngine } from './lib/watch/engine.mjs';
import { makeNotifier } from './lib/watch/notifier.mjs';
const engine = createWatchEngine({
  store, notifier: makeNotifier({ token: CREW_BOT_TOKEN }), // the same @LeewayProBot token as the bot
  stateStore: store.watchState,                              // poller state in crew.db, covered by /delete
  onBlocked: (memberIds) => memberIds.forEach((id) => store.setBotBlocked(id, true)),
});
engine.start();          // one loop per chain; engine.stop() to end
engine.status();         // per chain: lastProcessed, scope, failingSince, last poll, learned limits, RPC stats
engine.coverage(chain);  // what the chain covers now (full or curated scope), for the bot's /watch reply
engine.forget(addrs);    // drop memory and snapshots of addresses nobody watches (/delete, /unwatch)
```

The integration test (`test/watch-integration.test.mjs`, in `npm run test:crew-watch`) links a wallet, adds a watch
through the bot, and checks that a fixture approval log reaches the right chat, that a native outflow goes through
the store, that a free member's second watch is not polled, that a 403 pauses a member and a message resumes them,
and that `/delete` stops alerts and leaves nothing of the member in `crew.db` or its WAL.

- **Store** (crew core): `listActiveWatches(chainKey)` returns `[{ watchId, memberId, chatId, address, chain,
  rules: { largeOutflowUsd } }]` for active passes only. The engine applies no tier rules: the free tier (1 wallet,
  1 chain) and crew (10 wallets, all chains) are decided by what the store returns. `recordAlert(...)` returns
  `false` for a duplicate of `(watchId, kind, chain, txHash, logIndex)`. Native outflow alerts use a synthetic
  `txHash` of `native:<chain>:<fromBlock>-<toBlock>` and `logIndex` 0. `memberChat(memberId)` is used only when a
  watch row has no `chatId`. The summary written before lookups holds only facts from the logs, with no Telegram
  ids. The store keeps alert texts for 7 days at most (`site/privacy.html#crew`; checked by `check-site-claims`).
  `watchedAddresses()` (optional) lets the engine drop memory and snapshots of addresses nobody watches any more.
- **Notifier**: anything with `send(chatId, html, buttons?)` that returns `{ ok, blocked? }`. `makeNotifier()` reads
  `CREW_BOT_TOKEN`, spaces messages (1.1 s per chat, 40 ms overall), retries 429 after `retry_after` and 5xx and
  network errors with backoff, and does not retry 403 (the user blocked the bot). Each `pollOnce()` result lists
  `blocked` member ids, the rest of that poll sends them nothing more, and `onBlocked(memberIds)` lets the core pause
  their watches.
- **State**: the Crew service passes `store.watchState` (the `watch_state` table in `crew.db`). The default
  `fileStateStore()` (atomic JSON files, mode 600) is for a standalone engine; the dry run keeps state in memory.
- **Logs** carry counts and block numbers only, never watched addresses or chat ids.

## Tests and a live dry run

```
cd community
npm run test:crew-watch        # offline: fake RPC node, fake Telegram, fake clock
node crew/lib/watch/dry-run.mjs --chain base --address 0x... --polls 3 --threshold 500
```

The dry run polls the real chain with an in-memory store and prints alerts instead of sending them. Nothing is
written to disk.
