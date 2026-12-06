# Leeway Guard

**See what you sign.** A browser extension (v0.4.1) that checks every transaction, permit and message signature before your wallet opens, using the same simulation engine, the same sanctions list and the same verifier as the Leeway MCP server.

Works with any wallet that injects an EIP-1193 provider (MetaMask, Rabby, Coinbase Wallet, Phantom EVM, Rainbow…) on any dApp. Open source, local, no account.

## What it does

| | |
|---|---|
| **Transaction firewall** | When a site calls `eth_sendTransaction` (or `wallet_sendCalls`, below), Leeway simulates it on live chain state (`eth_simulateV1` with transfer tracing) and shows what would leave and enter your wallet, which approvals it grants, whether it reverts, and the gas cost. |
| **Batches (EIP-5792)** | `wallet_sendCalls` is intercepted like a transaction, with or without `atomicRequired`. Every call is decoded and checked on its own (drainer approvals, NFT approvals, look-alike addresses), the whole batch is simulated in order in one block (`eth_simulateV1`; on a node without it each call is simulated on its own, and the overlay says so), and the verdict is the worst of the calls. The overlay lists each call, for example *Call 2 of 3: approve unlimited USDC to 0x2222…2222*, with its own verdict colour and reason. |
| **Wrapped calls (new in 0.4.1)** | A Multicall3 call (`aggregate3`, `aggregate`, `tryAggregate`, `aggregate3Value`, `blockAndAggregate`, `tryBlockAndAggregate`), a Safe `execTransaction` and the Safe `multiSend` it delegatecalls are opened: the overlay lists every inner call (*Inner call 2.1: approve unlimited USDC to 0x6131…37b5*), each one goes through the same checks as a call of its own (allowance and NFT rules, look-alike addresses, sanctions), and the worst inner call sets the verdict. A Safe delegatecall to anything but MultiSendCallOnly, or a Safe call to the Safe itself, is **Review carefully**. At most 3 levels of nesting and 25 inner calls per request: anything malformed, deeper or longer is **Review carefully** with *Could not decode all inner calls · review carefully*, never *Looks safe*. The popup history names the wrapper (*Multicall3 aggregate3 · 2 inner calls*). |
| **Revokes** | `approve(x, 0)`, Permit2 `approve(token, x, 0, …)` and Permit2 `lockdown` show a calm row *Revoke: sets allowance to 0* (token, spender), never the red spender warning, only when the simulation shows that allowance going to zero for the account the call runs as: you, or your Safe for a call the Safe makes. Otherwise the row reads *Revoke-shaped call · could not confirm your allowance changes* and the card is at least *Review carefully*. An inner call of Multicall3 runs as Multicall3, so it never counts as your revoke. *via Permit2* is said only for the canonical Permit2 contract (`0x000000000022D473030F116dDEE9F6B43aC78BA3`); the same calldata to any other contract is a *Permit2-shaped call* (Review carefully). Multicall3 calldata to a contract other than `0xcA11bde05977b3631167028862bE2a173976CA11` is labelled *aggregate3-shaped call on 0x…*. `increaseAllowance` is judged like `approve`; `decreaseAllowance` is shown as lowering the allowance, and as a revoke row when the simulation ends it at zero. |
| **NFT approvals** | `setApprovalForAll(operator, true)` on ERC-721 / ERC-1155: **Do not sign** when the operator is a plain wallet or flagged, **Review carefully** when it is a contract, with the collection name when the contract reports one (`Gives 0x2222…2222 control of ALL your Basenames NFTs: 0x2222…2222 is a plain wallet, not a contract`). `setApprovalForAll(operator, false)` is a revoke and shows an info line. A single ERC-721 `approve(to, tokenId)` to a plain wallet is **Review carefully** (`Lets 0x… take your <collection> NFT #42: 0x… is a plain wallet, not a contract`). |
| **Signature firewall** | `eth_signTypedData_v3/v4` requests are decoded. EIP-2612 `Permit`, DAI-style permits and Uniswap Permit2 (`PermitSingle`, `PermitBatch`, `PermitTransferFrom`) are turned into plain facts: token, amount, spender, how long it stays valid. Unlimited amounts, plain-wallet spenders, flagged spenders and long deadlines are called out. Unknown signature types are shown as "Review carefully". |
| **Message signatures** | `personal_sign` messages are decoded and shown in full. Sign-In with Ethereum (EIP-4361) is recognised: a sign-in for another domain than the site you are on is flagged as phishing ("Do not sign"); a matching one is shown as a safe sign-in. Binary messages are "Review carefully". `eth_sign` (blind signing of a raw hash, which can authorise anything) is always "Do not sign". |
| **Look-alike addresses** | Defends against address poisoning (dust or zero-value transfers from vanity addresses that imitate one you use, so you copy the fake one from history). When you continue a native transfer, an ERC-20 `transfer` / `transferFrom` / `approve`, an NFT `setApprovalForAll`, or a permit signature (its spender), Guard remembers the counterparty locally (the 200 most recent, with last use and count). A new target with the same first 4 and last 4 hex characters as a remembered address but a different address is **Do not sign** (`Look-alike address: 0x1a2b…cccccc…9f0e looks like 0x1a2b…333333…9f0e you used before, but it is a different address`); the same last 4 only, never used before, is **Review carefully**; a known address gets an info line naming it and how many times you used it (`You have used 0x1a2b…9f0e 3 times before`). The same check runs on every call of a batch, on permit spenders (EIP-2612, DAI-style, Permit2 `PermitSingle` / `PermitBatch` / `PermitTransferFrom`) and on address fields named `to` / `recipient` / `receiver` in any typed data. The check is local, so it still applies when the simulation cannot run. |
| **Sanctions screening** | Every request is screened against the U.S. Treasury OFAC SDN list of digital currency addresses with the Leeway MCP server's own screening code and list (`lib/sanctions-core.js` and `lib/sanctions-list.js`, copied by `scripts/sync-core.mjs`; `test/parity.test.mjs` proves the verdicts match the server's on a hostile corpus). A transaction's target and its calldata at every byte offset (so a listed recipient, spender or operator inside a multicall, a smart-account `execute`, a Safe `execTransaction`, a MultiSend or a packed swap path is seen), every address a typed-data payload names (with or without `0x`, as a padded word or a number, 48 levels deep), the text or raw hex of a message, and the parties of every transfer the simulation traced (an intermediary paying a listed address) are checked. A hit is **Do not sign** whatever the simulation shows (`Sanctioned address: 0x1234…abcd is on the OFAC SDN list (dated 2026-12-02)…`), also when the simulation could not run, and the address is never remembered as a counterparty. The only revokes let through are the server's: `setApprovalForAll(x, false)`, and `approve(x, 0)` on a known ERC-20 (on any other contract the spender is screened, since an NFT's `approve(x, 0)` grants token id 0). The popup shows the list's date and age; when the bundled list is older than 30 days every verdict carries an information line asking to update Guard. *Scan with Leeway* flags a listed address too. The check runs locally: no address is sent anywhere for it. Screening is a convenience, not legal compliance advice. |
| **Guarded by Leeway badge** | When a page links a Leeway agent profile (`https://leeway.icu/agent/<slug>`), Guard fetches the profile document leeway.icu publishes for it (`/agent/<slug>.json`: the reviewed name, the approved owner key and the signed Leeway Verified statement; contract in `docs/specs/agent-profile-v1.md`) and verifies the statement locally with the same verifier as the server and leeway.icu/verify.html (`lib/verified-core.js`): Ed25519 signature over the canonical payload, the owner key pinned to the one Leeway reviewed for the profile, validity window, internal consistency. A small toast says **VALID** (with the profile name, the agent id, the one-line policy summary, the expiry and the owner key fingerprint), **EXPIRED**, **INVALID** (with the reason: treat the badge as decoration) or, since 0.4.1, **no profile found** (a warn tone, when leeway.icu answers that no profile exists under that name: *No Leeway profile found for this agent.*), or **not checked** (no answer, or the file could not be read). VALID means "signed by the reviewed key and current", not "certified". One check per page load, cached per profile for ten minutes. |
| **Scan with Leeway** | Select any `0x…` address on a page, right-click → *Scan with Leeway*: token risk score (honeypot, mint, taxes, blacklist, holders, LP lock) or, for a wallet, its phishing/drainer/sanctions reputation, plus the bundled sanctions list. |
| **Popup** | Protection on/off, pause on the current site, counters (checked, warned, rejected), the last five checks (including checks that could not run, with their own *Could not check: N* counter), *Remembered addresses: N · Clear*, and the sanctions list's name, date, size and age. |

Verdicts: **Looks safe**, **Review carefully**, **Do not sign**, **Will fail** (the node ran the transaction and it reverted), **Could not check** (network error, timeout or RPC rate limit: never reported as *Will fail* or as safe; you decide, and it is kept in the popup history). You always make the final call: *Reject* returns the standard EIP-1193 `4001 User rejected` error to the site; *Continue to wallet* (labelled *Sign anyway* on a red *Do not sign* / *Will fail* card) hands the request to your wallet unchanged.

Chains: Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Base Sepolia, Sepolia. Requests on other chains go to the wallet unchecked, with a notice.

## Privacy

- Everything runs in your browser. No servers of ours, no analytics, no account, no telemetry.
- To check a request, the extension sends only what is needed to public, keyless services: the transaction or token/spender addresses to PublicNode RPC (simulation), GoPlus Security (token and address risk), DefiLlama and CoinGecko (USD prices). Sanctions screening is local (the list is bundled). The badge check fetches one public file from leeway.icu (`/agent/<slug>.json`) when a page links such a profile; the request carries no cookies, no referrer and nothing about you or the page beyond the profile slug.
- Counters, the last five checks, the remembered addresses and the version on which you dismissed the survey card (look-alike check) are stored in `storage.local` on your device and never leave it: no network request carries them, and content scripts never receive the list. *Clear* in the popup deletes them.

## Permissions

| Permission | Why |
|---|---|
| Content scripts on all sites | A drainer can live on any domain, so the check has to run wherever a wallet can be asked to sign. The script only reacts to wallet requests. |
| `storage` | On/off switch, paused sites, counters, last five checks, remembered addresses. |
| `contextMenus` | The *Scan with Leeway* right-click item. |
| `activeTab` | Lets the popup read the current site's host for *Pause on this site*. |
| Host access to `*.publicnode.com`, `api.gopluslabs.io`, `coins.llama.fi`, `api.coingecko.com` | The network endpoints the checks talk to (RPC, risk data, prices). |
| Host access to `leeway.icu` (new in 0.4.0) | Reads the public profile document (with the signed statement) behind a *Guarded by Leeway* profile a page links (`/agent/<slug>.json`), nothing else. No other permission was added. |

## Install

From the official listings: [Chrome Web Store](https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon) (Chrome, Brave, other Chromium browsers) or [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/leeway-guard/). The stores currently serve **0.1.3**; 0.3.2 is in review and the 0.4.1 packages are built but not uploaded yet ([docs/distribution/GUARD-STORES.md](../docs/distribution/GUARD-STORES.md)). To run this version (sanctions screening, the badge check, batches, NFT approvals, look-alike check) before the store update, install from source:


**Chrome, Edge, Brave:** open `chrome://extensions` (or `edge://extensions`), enable *Developer mode*, click *Load unpacked*, select this `extension/` folder.

**Firefox (128+):** open `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on*, select `extension/manifest.json`.

## Development

```bash
node scripts/sync-core.mjs          # copy server/src/onchain.js, verified-core.js, sanctions-core.js and the sanctions list → lib/ (same engine, verifier, screening and list as the MCP server)
node scripts/sync-core.mjs --check  # fail if a copy drifted
node scripts/pack.mjs               # validate and build dist/leeway-guard-<v>-chrome.zip, -edge.zip, -firefox.zip
node scripts/store-assets.mjs <pw-dir> <chromium-exe>   # store screenshots + promo tiles into ../store/assets
node scripts/icons.mjs <pw-dir>     # re-render icons from site/assets/favicon.svg (needs Playwright)
node test/poison.test.mjs           # offline unit tests for the look-alike address check (also run by `npm test` in server/)
node test/coverage.test.mjs         # offline unit tests for permit look-alikes, batch call decoding, NFT approvals (also run by `npm test`)
node test/simulation-errors.test.mjs   # offline: fetch failure / 429 / rate limit → Could not check, JSON-RPC revert → Will fail (also run by `npm test`)
node test/screening.test.mjs        # offline: sanctions screening of transfers, approvals, batches, permits, messages and scans; the stale-list line (also run by `npm test`)
node test/parity.test.mjs           # offline: the same hostile calldata / typed-data / message corpus through server/src/sanctions.js and lib/screen.js, identical verdicts (also run by `npm test`)
node test/badge.test.mjs            # offline: the Guarded by Leeway badge: signed statements → VALID / EXPIRED / INVALID, no profile found, the fetch rules, the cache (also run by `npm test`)
node test/wrapped.test.mjs          # offline: inner calls of Multicall3 / Safe execTransaction / multiSend, the depth and count bounds, malformed calldata, revokes (CI)
node test/guard.test.mjs <pw-dir> [chromium-exe]   # end-to-end test with a mock dApp and wallet
```

How it works: `inject.js` runs in the page at `document_start` and patches every wallet provider in place (`window.ethereum`, including wallets injected later, and EIP-6963 announcements). Watched requests travel over a private `MessageChannel` to `content.js` (if a browser cannot hand the port to the extension world within 500 ms, a token-tagged `window.postMessage` channel is used instead; first acknowledged channel wins), which asks the background worker to run the check, then shows the verdict in a closed shadow root the page cannot read or restyle. `background.js` runs the shared core (`lib/onchain.js`, generated from the server) plus the signature analyzer (`lib/analyze.js`), the per-call rules for batches and NFT approvals (`lib/calls.js`), the look-alike address check (`lib/poison.js`, pure; the background keeps the remembered list in `storage.local`), the sanctions screening (`lib/screen.js`, a thin wrapper over `lib/sanctions-core.js` and `lib/sanctions-list.js`, both generated from the server; the simulation core's policy stub in `lib/chains.js` screens the traced parties the same way) and the badge check (`lib/badge.js` over `lib/verified-core.js`, generated from the server's verifier). `content.js` looks for a profile link once the page has loaded and shows the badge verdict as a toast.

## Store status

| Store | Status |
|---|---|
| Chrome Web Store | **Live** since December 1, 2026 ([listing](https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon)). Store version 0.1.3; 0.3.2 in review; 0.4.1 package built, not uploaded: `dist/leeway-guard-0.4.1-chrome.zip` |
| Firefox Add-ons (AMO) | **Live** since December 2, 2026 ([listing](https://addons.mozilla.org/en-US/firefox/addon/leeway-guard/)). Store version 0.1.3; 0.3.2 in review; 0.4.1 package built, not uploaded: `dist/leeway-guard-0.4.1-firefox.zip` |
| Microsoft Edge Add-ons | package ready: `dist/leeway-guard-0.4.1-edge.zip` (not submitted yet) |

Listing text and screenshots: `store/listing.md`, `store/assets/`; the 0.4.0 store update (what's new, the new host permission's justification, upload steps): `docs/distribution/GUARD-STORES.md`.

## Limits

Leeway Guard shows what a request would do; it cannot guarantee that something is safe. A site that specifically targets this extension could try to interfere with the page-side script (more easily on the postMessage fallback channel, which the page can observe); the wallet's own confirmation screen still applies. Not intercepted yet: non-EVM providers. A batch is simulated as one sequence on the connected chain; a wallet that splits a non-atomic batch into separate transactions may see different state between calls. Not financial advice. MIT licensed.
