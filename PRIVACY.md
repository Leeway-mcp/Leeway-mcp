# Privacy

Applies to the Leeway Guard browser extension, the Leeway MCP server, the leeway.icu website, the Leeway community bot and Leeway Crew Pass. Last updated 21 December 2026.
Web version: https://leeway.icu/privacy.html

## In short
- The extension and the MCP server collect nothing. No accounts, no analytics, no telemetry, no backend of ours behind them.
- Both products run on your device. To do their job they query a few public APIs directly from your device, listed below.
- Neither product can read, store or use your private keys, seed phrase or wallet password.
- The website keeps standard server access logs with shortened IP addresses for up to 30 days, only to see overall traffic. One first-party cookie remembers your cookie choice; page-view analytics run on our own server and only with your consent, pseudonymous: no cookies, no identifiers stored in your browser, only a shortened IP kept. No third-party trackers.
- If you send a ticket through the feedback form, we keep what you typed (contact details only if you give them), and your full IP address for at most 14 days to prevent abuse. IP lookups run offline. Deleted data is overwritten, and backups never contain full IP addresses.
- The Telegram community bot stores only what it needs to run contests and seasons. Only wallets and points are published.
- Crew Pass (@LeewayProBot) stores your Telegram id, the wallets you link and watch, and your pass status, on our own server. Who holds or watches what is never published, and `/delete` erases it at once. Agent alert text is deleted as soon as it reaches you. Agent profiles are public by design: only what you submit and the Leeway team approves.

## 1. Leeway Guard (browser extension)

### What it does
Leeway Guard reads transaction and signature requests that a website sends to your wallet (for example `eth_sendTransaction` or a Permit signature), simulates them and shows you what would happen before your wallet opens. It also lets you right-click an address on a page to check it.

### What we collect
Nothing. The extension has no account, no sign-in, no analytics or crash reporting, and no backend operated by us. We never receive your browsing history, your wallet address or your transactions.

### What leaves your browser, and why
To analyse a request, the extension sends the minimum data needed directly from your browser to these public services. Each provider handles requests under its own privacy policy.

| Service | What is sent | Why |
|---|---|---|
| PublicNode RPC (`*.publicnode.com`); on HyperEVM and Elysium the chains' own public RPCs (`rpc.hyperliquid.xyz`, `rpc.elysium.kinetiq.xyz`, `testnet-rpc.elysium.kinetiq.xyz`) | The transaction you are about to sign (from, to, value, calldata) and the chain | Simulate it on current chain state to show asset changes, approvals and reverts |
| GoPlus Security (`api.gopluslabs.io`) | Token and counterparty addresses involved in the request, or the address you chose to scan | Risk score and phishing / drainer / sanctions reputation |
| DefiLlama · CoinGecko (`coins.llama.fi` · `api.coingecko.com`) | Token contract addresses and the chain | USD prices for the amounts shown |

Because requests go directly from your browser, these services can see your IP address, as with any website you visit. Nothing is sent when you are just browsing: only when a site asks your wallet to sign something, or when you use Scan with Leeway.

**Firefox data-collection label.** Firefox asks add-ons to declare what kind of data they transmit. Leeway Guard declares `financialAndPaymentInfo` because the transaction or signature being checked (addresses, amounts, calldata) is sent to the RPC and API endpoints listed in the table above so it can be checked. From version 0.4.2 it also declares `websiteContent`: when a page links a Leeway agent profile (`https://leeway.icu/agent/<slug>`), the extension reads that link and fetches the public profile file `leeway.icu/agent/<slug>.json`, which sends the profile name taken from the link and nothing else about the page.

### What is stored on your device
Your settings (on/off, paused sites), local counters of checks, warnings, rejections and checks that could not run, the last five checks (site, verdict and request type), the addresses you sent to or approved through the extension (up to 200, each with the site where you first used it and when, used only to spot look-alike addresses and to keep one site from filling the list), and the extension version on which you dismissed the survey card, kept in the browser's extension storage. They never leave your device. You can clear them from the extension popup or by removing the extension.

The survey card in the popup is only a link to leeway.icu: the extension sends nothing when it is shown, dismissed or clicked. Opening it is the same as visiting the website yourself.

### Permissions and why they are needed
| Permission | Why |
|---|---|
| `storage` | Save your settings, local counters and remembered addresses |
| `contextMenus` | The Scan with Leeway right-click item |
| `activeTab` | Lets the popup read the current tab's site when you click it, for Pause on this site. No access to other tabs or history. |
| Content scripts on all sites | Any website can ask your wallet to sign, so the extension must be present on every page to inspect those requests before they reach the wallet. It does not read page content otherwise. |
| Host access to the API domains above | Run the simulation, risk and price lookups |

## 2. Leeway MCP server
The MCP server runs on your own machine (or a server you control) next to your AI agent. We operate no backend for it.
- **Same public APIs.** It queries the services listed above, plus the KyberSwap aggregator for swap quotes, Yahoo Finance and Nasdaq for the stock ticker being quoted (tokenized-stock tools), and, only in smart-account mode (`LEEWAY_ACCOUNT=smart`), Pimlico's public bundler or the bundler you configure, which receives the signed user operation. All of this goes directly from where it runs.
- **Local files.** The spending ledger, approval requests and, if you create one, the agent hot-wallet key are stored only on that machine (by default in `~/.leeway-mcp/`). No tool returns the key, and it is never sent anywhere; only signed transactions and x402 payment authorizations leave the machine, and only after policy and, where required, your approval.
- **Telegram (optional).** If you configure a bot token and chat id, approval requests (a short summary, the amount and the reason) are sent to your Telegram chat through the Telegram Bot API. Since 1.5.2 the bot also keeps one message pinned in that chat with the ledger's head: an entry number, a hash, an id derived from the ledger's file path, a time and a check code; no amounts, addresses or counterparties. Nothing is sent to Telegram otherwise.
- **x402 merchants.** When your agent pays for a resource, the merchant receives the signed payment authorization, as the protocol requires.
- **OpenTelemetry (optional, 1.2.0).** Only if you set `LEEWAY_OTEL_ENDPOINT` yourself does the server send its decisions (outcome, tool, chain, amount, counterparty address or host, rule names, reasons, approval id, agent id, durations, ledger sequence numbers) to that collector, which you run or choose. There is no default and no collector of ours; keys, signatures, tokens, URL paths and query strings, and memo text are not included ([docs/OTEL.md](docs/OTEL.md)).

## 3. Website (leeway.icu)
This section is about the website only. It does not change anything above: the extension and the MCP server still send nothing to us.

- **Server access logs.** Like most web servers, ours writes a line for each request: a shortened IP address (the last part is removed, for example `203.0.113.0`; for IPv6 only the first 48 bits are kept), the browser's user agent, the page requested, the referring page and the time. The address is shortened before the line is written, so the full address is never stored. We use these logs only to see traffic, such as how many people visit, which pages they read and from which countries and networks. Requests to the analytics and feedback endpoints (`/api/`) are not written to these logs.
- **Kept for up to 30 days.** Log files are rotated daily and deleted automatically after 30 days. The traffic report built from them covers the last 30 days. Besides totals, it lists the shortened IP addresses with their country and network (ASN), looked up offline on our server (see IP lookups below), so no third party receives your IP address for this. Only the site owner sees the report: it is behind a password, and a copy of its summary is kept on the owner's own computer. Neither is published.
- **No third-party trackers.** The site runs no third-party analytics, advertising or tracking scripts. Its only cookie remembers your cookie choice, and page-view analytics are first-party and opt-in (section 4). Logs stay on our server and are never sold or shared. Fonts are loaded from Google Fonts, which receives your IP address as with any website you visit.

## 4. Cookies and analytics (website)
- **The one cookie.** Your choice in the cookie banner is stored in a first-party cookie `leeway_consent` and in local storage: only `analytics` or `necessary`, 180 days, `SameSite=Lax`, never shared. It is strictly necessary and always on. No cookie is used for analytics beyond this banner choice; no third-party cookies.
- **Analytics only with consent.** Nothing is counted until you press *Accept analytics*; *Decline* means no analytics request is ever sent. Analytics are pseudonymous: no cookies and no identifiers stored in your browser. After you accept, each page sends one request to our own server (`leeway.icu/api/t/event`), without cookies, carrying the path (no query string), the site you came from if it was another site (its address without the page; only the domain is stored; moving between leeway.icu pages sends none), the `utm_source` / `utm_medium` / `utm_campaign` fields, the browser language and the screen size rounded to 10 px.
- **On the server.** Your IP is used to look up the country, network (ASN) and network type in an offline database; only its shortened form is kept (`/24` for IPv4, `/48` for IPv6), only so that a flood of forged page views can be found and removed (never matched against tickets, never shown in the IP checker), and the user agent is not stored. The daily visitor code is derived from the shortened IP and the user agent with a secret that changes every day and is never written to disk; the records are pseudonymous and treated as personal data. Automated visits (crawlers, headless browsers, hosting networks, no JavaScript) are flagged and left out of the counts. Raw records are kept 90 days (fewer if the database reaches its size limit), then only daily totals. Legal basis: consent.
- **Global Privacy Control / Do Not Track** count as a decline: no banner, nothing counted.
- **Changing your mind.** *Cookie settings* in the footer of every page lets you accept or withdraw at any time, effective immediately. You can also delete the cookie and the site's local storage.

## 5. Feedback tickets (website)
The feedback form sends a ticket to our own server only when you press *Send*.

- **What is stored.** The message, the page (its path, no query string; for another site's address only that site and path), the kind, the rating (reviews), the time (including your device's clock when you pressed *Send*; more than a day off marks the ticket *suspect* for a second look) and your contact only if you give it, plus our status and internal notes. No user agent, no cookies.
- **IP address.** The full IP is kept at most 14 days, for abuse prevention; the shortened form (`/24` or `/48`) stays with the ticket. The IP checker lists only tickets, never page-view analytics.
- **Deletion and backups.** Deleted or erased data is overwritten in the database file. Daily backups never contain full IP addresses and are overwritten after 7 days, so a deleted ticket or contact is gone from every backup within 7 days.
- **How long.** Spam is deleted after 30 days; contact details 180 days after the ticket is closed (unless you agreed to be credited); closed reports and their notes 2 years after closing.
- **Notice to the maintainer.** A Telegram message with the ticket number, kind, page, rating, length and whether a contact was left; never your message or contact.
- **Credit** only with your consent.
- **Security issues** go via [GitHub private reporting](https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new), not the form (the security@leeway.icu mailbox is not confirmed working; see [SECURITY.md](SECURITY.md#reporting-a-vulnerability)). A *Security* ticket sent anyway is stored as restricted: only the maintainer can open it, and it is never exported to a public issue. Never send keys or seed phrases.
- **Legal basis:** legitimate interest.
- **Deletion.** Write to support@leeway.icu with the ticket number (`T-xxxxxx`).

**IP lookups** (analytics, the access-log traffic report and abuse prevention) stay offline on our server. Attribution: [IP Geolocation by DB-IP](https://db-ip.com) (CC BY 4.0), plus the Tor Project exit list and public lists of hosting networks.

## 6. Community bot (Telegram)
If you use the Leeway community bot on Telegram for contests or seasons, it stores:

- your Telegram user id and username, and the wallet address you link;
- your GitHub username, only if you choose to add it;
- your answers to surveys, if you take part in one.

This data is used only to run contests and seasons: checking eligibility, counting points and sending rewards. Only wallet addresses and points are published (for example on the rewards page), never your Telegram or GitHub identity. To have your data deleted, write to support@leeway.icu with your Telegram username; published on-chain transactions cannot be removed.

## 7. Crew Pass (@LeewayProBot and leeway.icu/crew)
Linking a wallet to a Telegram account is sensitive: it connects an identity to a balance. Crew Pass keeps this to the minimum, runs on our own server and says so plainly here.

### What is stored
- **Your Telegram user id** (also the id of your private chat with the bot), to send you pass notices and alerts.
- **The wallets you link**, when you linked them, and whether the signature came from a regular wallet or a contract wallet (ERC-1271). The sign-in message and its signature are checked and then discarded, not stored.
- **Your pass status**, computed from public Robinhood Chain data: the state (pending, active, grace or paused), the lowest and the current combined balance of your linked wallets, and when it was last checked.
- **The wallets you watch** with Wallet Watch, their chain and alert settings, and the alerts sent about them. To do its job, Wallet Watch also keeps each watched wallet's last ETH balance and up to 50 addresses it recently sent tokens to (for 90 days, to spot look-alike addresses), and the time Telegram reported that you blocked the bot, if it did.
- **Your agent alert feed**, if you create one with `/alerts`, and **your agent profiles**, if you submit any with `/profile` (both below).

Nothing else: no name, no username, no phone number, no email address. The Crew API does not store IP addresses: it uses the network part of an address (for example `203.0.113.0/24`) in memory only, to limit abuse, and its requests are not written to access logs. Join links are stored only as a one-way hash, work once for 10 minutes and are deleted within two hours; sign-in requests (nonces) are deleted within two hours too. An internal audit log records events such as "wallet linked" or "pass paused" against a random internal id, never your Telegram id or a wallet address, and keeps them at most one year.

### What is never published
The member list, who holds what, and who watches which wallet. Only totals may be shown, such as the number of crew members and wallets guarded, read live from the service. Agent profiles are the one thing a member chooses to publish (below), and they never show who submitted them.

### How long, and how to delete it
- **`/delete`** in the bot removes your member record, linked wallets, watches with their alerts and what Wallet Watch kept about them, your agent alert feed with any alert text still queued, your agent profiles (their pages and badges go offline within minutes), join links and the audit entries about you, immediately. The database is then rewritten, so the deleted data is not left behind in its files. The only exception is a burn payment record for agent alerts (below).
- Alert texts are kept at most 7 days.
- Your tokens and wallets are never touched: deleting your data only ends the pass.

### What the join page sends
The join page talks only to your browser wallet and to `leeway.icu/api/crew`. It sends your join code, the wallet address, the sign-in message and its signature. The signature only proves that you control the wallet; it cannot move funds. To read balances and check contract-wallet signatures, our server queries the public Robinhood Chain RPC (`rpc.mainnet.chain.robinhood.com`) with your linked wallet addresses, as any block explorer does.

### What Wallet Watch sends
To watch a wallet, our server reads public chain data for its address: logs and balances from the Base RPC (by default the public `base-rpc.publicnode.com`; if we move to a paid RPC provider for wider coverage, that provider receives the same queries) and from the Robinhood Chain RPC (`rpc.mainnet.chain.robinhood.com`). When a new approval shows up, the spender's address goes to GoPlus Security (`api.gopluslabs.io`) for a reputation check. Token prices come from DefiLlama (`coins.llama.fi`) and CoinGecko (`api.coingecko.com`), which receive token contract addresses only. None of these requests carries your Telegram id. Alerts reach you through the Telegram Bot API, like any message from the bot. If Telegram reports that you blocked the bot, your watches pause until you message it again.

### Agent alerts
With `/alerts` you connect your own leeway-mcp server to the bot. We store a random feed id and a random salt for your feed. Your webhook secret is computed from them and a key that exists only in the service's environment: the secret is never stored. Your server sends what it chooses to send (approval requests, and Spend radar alerts and the daily digest where it has them). The bot checks the signature and relays the text to your chat: the text is deleted as soon as Telegram accepts it and kept at most 7 days if it cannot be delivered. To refuse replays, SHA-256 hashes of received bodies (not the text) are kept for 7 days. The bot never stores your server's address, your keys, your policy or your ledger, and it cannot approve anything: you decide on your own server. Crew members get agent alerts included; while a pass is paused, alerts are refused and not stored. Without Crew Pass, the relay can be paid by burning $LEEWAY (prices are not set yet): the payment record (transaction hash, amount, payer address, your Telegram user id, plan and period) is kept for the life of the service, because your paid period rests on it, and `/delete` does not remove it. Open payment codes are deleted by `/delete` and when their claim window ends.

### Agent profiles (public by design)
A "Guarded by Leeway" profile is meant to be public. Once the Leeway team approves it, `leeway.icu/agent/<name>` and its badge publish: the name and the display name you chose, the owner key fingerprint, and the Leeway Verified statement you submitted, exactly as you signed it. That statement holds only the fields you chose to disclose when you issued it (by default limits, approval rules, counts, hashes and the ledger entry number; addresses only if you issued it with `--disclose wallet` or `onchain`). Wallet salts attached to a statement are dropped, never published. Your Telegram id, your linked wallets and your pass are never on the page. Until it is approved, a submission is seen only by the Leeway team, who review every name and every text the page will show by hand. To limit spam, the times of your submissions are kept for 24 hours against a one-way hash of your Telegram id. A published profile stays up while a pass is paused (it shows as expired once its statement runs out) until you delete it. Profile pages are marked `noindex` and the check runs in the visitor's browser, which loads only leeway.icu. `/profile delete` and `/delete` remove our record and the files at once, and the page and the badge go offline within minutes (cached copies expire after 5 minutes); copies other people made of a public page are outside our control.

## 8. Open source
The extension, the MCP server, the community bot, Crew Pass and this website (including the consent banner, the analytics client and the feedback form) are open source under the MIT license, so every statement on this page can be checked in the code.

## 9. Changes and contact
If this policy changes, we will update this page and the date above. Questions about this policy, analytics, tickets or Crew Pass: support@leeway.icu, [Telegram](https://t.me/leewaymcp), [X](https://x.com/Leewayicu) or an [issue on GitHub](https://github.com/Leeway-mcp/Leeway-mcp/issues).
