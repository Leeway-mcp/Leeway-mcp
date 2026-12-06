# Leeway Guard · store listing kit

Copy-paste material for the Chrome Web Store and Firefox Add-ons (both live: Chrome since December 1, 2026, Firefox since December 2, 2026; store version 0.1.3; 0.3.2 in review) and Microsoft Edge Add-ons (not submitted yet). The next store version is 0.4.1 (0.4.0 was never uploaded): sanctions screening, the Guarded by Leeway badge check, inner calls of multicall and multisig transactions, clearer revokes, and one new host permission. Release notes, policy points and upload steps: [docs/distribution/GUARD-STORES.md](../docs/distribution/GUARD-STORES.md).
Packages: `node extension/scripts/pack.mjs` → `extension/dist/leeway-guard-<version>-chrome.zip`, `-edge.zip` and `-firefox.zip` (one per browser, manifest at the zip root). Upload the `-chrome` zip to the Chrome Web Store, `-firefox` to AMO, `-edge` to Edge Add-ons.

---

## Name
Leeway Guard

## Summary (AMO ≤ 250 chars · Chrome ≤ 132 chars)
See what you sign. Leeway Guard simulates every wallet transaction and signature before it reaches your wallet and warns you about drainers, unlimited approvals and risky tokens.

Short (132): See what you sign: simulates wallet transactions and signatures before you approve, and flags drainers and risky tokens.

## Category
Firefox: Privacy & Security · Edge: Productivity / Security · Chrome: Tools (Security & privacy)

## Description

Store-safe: no lists of networks, wallet brands or data providers (Chrome rejected v0.1.3 on 2026-11-29 for "excessive keywords" over the network list).

Leeway Guard is a free, open-source firewall for your crypto wallet.

When a website asks your wallet to send a transaction or sign a message, Leeway Guard checks it first and explains in plain words what will actually happen:

• Which assets leave and enter your wallet, with USD values
• Which approvals you are about to grant, and whether they are unlimited
• What a permit signature really allows, the most common way wallets get drained with a single click
• Whether the spender is a plain wallet instead of a contract, or a known scam address
• Whether the transaction would fail and only burn gas
• Whether the address you are sending to, or the spender of a permit, only looks like one you used before (address poisoning). The addresses you used are remembered on your device only and never leave it.
• What each step of a batched request does, with one verdict for the whole batch
• What each inner call of a bundled transaction does (multicall contracts and multisig wallet transactions), each checked on its own, with the riskiest one setting the verdict
• Whether a request only removes an approval: a confirmed revoke reads "Revoke: sets allowance to 0"
• Whether an approval would give someone control of all your NFTs in a collection
• Whether the recipient, spender or signer target is on the public U.S. sanctions list of digital currency addresses: the list ships inside the extension, so the check is local, and a hit is always "Do not sign"
• Whether a "Guarded by Leeway" badge on a page is backed by a signed, current statement: the extension verifies the signature locally and shows VALID, EXPIRED or INVALID, or "no profile found" when leeway.icu has no profile under that name

You get a clear verdict (Looks safe, Review carefully, Do not sign, Will fail, or Could not check when the network is unavailable) and choose to continue to your wallet or reject.

You can also right-click any address on a page and choose "Scan with Leeway" to see its risk score.

Leeway Guard works with standard browser wallets on the major EVM networks.

Private by design
• No account, no tracking, no analytics
• Leeway Guard never sees or touches your keys. It reads the request before your wallet does; your wallet still does the signing.
• Checks run in your browser against public blockchain data. Full details: https://leeway.icu/privacy.html

Open source under the MIT license.

Leeway Guard reduces risk; it cannot remove it. Always read what you sign.

## Privacy policy URL
https://leeway.icu/privacy.html

## Homepage / support
Homepage: https://leeway.icu/ · Source: https://github.com/Leeway-mcp/Leeway-mcp · Support: support@leeway.icu · https://t.me/leewaymcp · Issues: https://github.com/Leeway-mcp/Leeway-mcp/issues

## Single purpose (Chrome Privacy practices, Edge)

Leeway Guard checks wallet transaction and signature requests on websites before they reach the user's wallet and shows what they would do (assets moved, approvals granted, known drainer patterns, sanctioned addresses), so the user can reject dangerous ones. As part of the same check, it verifies whether a "Guarded by Leeway" badge on the page is backed by a valid signed statement.

## Data use (Chrome Privacy practices)

Collected types: **Financial and payment information** (the request being checked goes to the RPC and API services) and, from 0.4.1, **Website content** (the profile name from a link on the page goes to leeway.icu). Not collected: personally identifiable information, health, authentication, personal communications, location, web history, user activity. Certify all statements; the Limited Use statement is on https://leeway.icu/privacy.html. Remote code: none. Details and the Firefox points: [GUARD-STORES.md](../docs/distribution/GUARD-STORES.md#store-policy-points-checked-2026-12-06).

## Permission justifications (for reviewers)

| Permission | Why it is needed |
|---|---|
| Content scripts on all sites (`<all_urls>`) | Wallet requests can come from any website (any dApp). The script wraps the page's wallet provider (`window.ethereum`, EIP-6963) so it can show the check before the wallet popup. It does not read page content, forms or cookies. |
| `storage` | Saves settings (on/off, sites you paused) and local counters in the browser. Nothing is uploaded. |
| `contextMenus` | Adds "Scan with Leeway" to the right-click menu for a selected address. |
| `activeTab` | When the user opens the popup, reads the current tab's site so "Pause on this site" can work. Only on click; no access to other tabs or history. |
| Host access: `*.publicnode.com` | Public Ethereum RPC used to simulate the transaction (`eth_simulateV1`) and read contract code. |
| Host access: `api.gopluslabs.io` | Token risk and address reputation lookups. |
| Host access: `coins.llama.fi`, `api.coingecko.com` | USD prices for the assets in a transaction. |
| Host access: `https://leeway.icu/*` (new since 0.3.2, in 0.4.x) | When a page links a Leeway agent profile (`https://leeway.icu/agent/<name>`), the extension downloads that profile's public document (`/agent/<name>.json`, with the signed statement inside) and verifies the signature locally, to show whether the "Guarded by Leeway" badge is backed by a valid statement, or that leeway.icu has no such profile. One public file, at most once per page load, no cookies, no referrer, no identifiers, no redirects followed. Nothing else is read from or sent to leeway.icu. |

Data sent: the transaction or signature request being checked (addresses, calldata, amounts) to the RPC; addresses to GoPlus; token addresses to the price APIs; the profile name of a linked Leeway agent profile to leeway.icu (0.4.x; the request has no referrer, so it does not reveal the page). The sanctions list check is local (the list is bundled). No browsing history, no identifiers, no analytics.

## Notes for the reviewer
- No remote code: all scripts ship in the package; there is no `eval` and no remotely hosted code.
- No build step: the package is the source in `extension/` of the public repository.
- To test: open any page with a wallet installed (or the test dApp in `extension/test/`), trigger a transaction; the Leeway Guard panel appears before the wallet popup.

## Screenshots to upload (1280×800)
1. Overlay: "Do not sign · unlimited USDC approval to a plain wallet"
2. Overlay: "Looks safe" for a simple transfer, with asset changes
3. Permit2 signature flagged
4. Popup with counters and recent checks
5. "Scan with Leeway" result on an X post

---

## Accounts the owner needs
- Firefox Add-ons: free developer account at addons.mozilla.org (Firefox account). Automated signing in minutes; listed review usually 1–3 days.
- Edge Add-ons: free Microsoft Partner Center registration. Review up to 7 business days.
- Chrome Web Store: developer account registered (the one-time registration fee is paid). Review usually a few days; broad host access can take longer.
