# Privacy

Applies to the Leeway Guard browser extension, the Leeway MCP server, the leeway.icu website and the Leeway community bot. Last updated 9 December 2026.
Web version: https://leeway.icu/privacy.html

## In short
- The extension and the MCP server collect nothing. No accounts, no analytics, no telemetry, no backend of ours behind them.
- Both products run on your device. To do their job they query a few public APIs directly from your device, listed below.
- Neither product can read, store or use your private keys, seed phrase or wallet password.
- The website keeps standard server access logs with shortened IP addresses for up to 30 days, only to see overall traffic. No cookies, no trackers, no third parties.
- The Telegram community bot stores only what it needs to run contests and seasons. Only wallets and points are published.

## 1. Leeway Guard (browser extension)

### What it does
Leeway Guard reads transaction and signature requests that a website sends to your wallet (for example `eth_sendTransaction` or a Permit signature), simulates them and shows you what would happen before your wallet opens. It also lets you right-click an address on a page to check it.

### What we collect
Nothing. The extension has no account, no sign-in, no analytics or crash reporting, and no backend operated by us. We never receive your browsing history, your wallet address or your transactions.

### What leaves your browser, and why
To analyse a request, the extension sends the minimum data needed directly from your browser to these public services. Each provider handles requests under its own privacy policy.

| Service | What is sent | Why |
|---|---|---|
| PublicNode RPC (`*.publicnode.com`) | The transaction you are about to sign (from, to, value, calldata) and the chain | Simulate it on current chain state to show asset changes, approvals and reverts |
| GoPlus Security (`api.gopluslabs.io`) | Token and counterparty addresses involved in the request, or the address you chose to scan | Risk score and phishing / drainer / sanctions reputation |
| DefiLlama · CoinGecko (`coins.llama.fi` · `api.coingecko.com`) | Token contract addresses and the chain | USD prices for the amounts shown |

Because requests go directly from your browser, these services can see your IP address, as with any website you visit. Nothing is sent when you are just browsing: only when a site asks your wallet to sign something, or when you use Scan with Leeway.

**Firefox data-collection label.** Firefox asks add-ons to declare what kind of data they transmit. Leeway Guard declares `financialAndPaymentInfo` because the transaction or signature being checked (addresses, amounts, calldata) is sent to the RPC and API endpoints listed in the table above so it can be checked. From version 0.4.2 it also declares `websiteContent`: when a page links a Leeway agent profile (`https://leeway.icu/agent/<slug>`), the extension reads that link and fetches the public profile file `leeway.icu/agent/<slug>.json`, which sends the profile name taken from the link and nothing else about the page.

### What is stored on your device
Your settings (on/off, paused sites), local counters of checks, warnings, rejections and checks that could not run, the last five checks (site, verdict and request type), the addresses you sent to or approved through the extension (up to 200, used only to spot look-alike addresses), and the extension version on which you dismissed the survey card, kept in the browser's extension storage. They never leave your device. You can clear them from the extension popup or by removing the extension.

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
- **Telegram (optional).** If you configure a bot token and chat id, approval requests (a short summary, the amount and the reason) are sent to your Telegram chat through the Telegram Bot API. Nothing is sent to Telegram otherwise.
- **x402 merchants.** When your agent pays for a resource, the merchant receives the signed payment authorization, as the protocol requires.
- **OpenTelemetry (optional, 1.2.0).** Only if you set `LEEWAY_OTEL_ENDPOINT` yourself does the server send its decisions (outcome, tool, chain, amount, counterparty address or host, rule names, reasons, approval id, agent id, durations, ledger sequence numbers) to that collector, which you run or choose. There is no default and no collector of ours; keys, signatures, tokens, URL paths and query strings, and memo text are not included ([docs/OTEL.md](docs/OTEL.md)).

## 3. Website (leeway.icu)
This section is about the website only. It does not change anything above: the extension and the MCP server still send nothing to us.

- **Server access logs.** Like most web servers, ours writes a line for each request: a shortened IP address (the last part is removed, for example `203.0.113.0`), the browser's user agent, the page requested, the referring page and the time. We use these logs only to see aggregate traffic, such as how many people visit and which pages they read.
- **Kept for up to 30 days.** Log files are rotated daily and deleted automatically after 30 days. The traffic report built from them is private and holds only aggregate numbers.
- **No cookies, no trackers, no third parties.** The site sets no cookies and runs no analytics or tracking scripts. Logs stay on our server and are never sold or shared. Fonts are loaded from Google Fonts, which receives your IP address as with any website you visit.

## 4. Community bot (Telegram)
If you use the Leeway community bot on Telegram for contests or seasons, it stores:

- your Telegram user id and username, and the wallet address you link;
- your GitHub username, only if you choose to add it;
- your answers to surveys, if you take part in one.

This data is used only to run contests and seasons: checking eligibility, counting points and sending rewards. Only wallet addresses and points are published (for example on the rewards page), never your Telegram or GitHub identity. To have your data deleted, write to support@leeway.icu with your Telegram username; published on-chain transactions cannot be removed.

## 5. Open source
The extension, the MCP server, the community bot and this website are open source under the MIT license, so every statement on this page can be checked in the code.

## 6. Changes and contact
If this policy changes, we will update this page and the date above. Questions: support@leeway.icu, [Telegram](https://t.me/leewaymcp), [X](https://x.com/Leewayicu) or an [issue on GitHub](https://github.com/Leeway-mcp/Leeway-mcp/issues).
