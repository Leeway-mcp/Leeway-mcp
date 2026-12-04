# Treasury: running the project treasury through Leeway

The project treasury is operated through Leeway itself: a dedicated wallet that only leeway-mcp signs for, held to limits in code, with owner approvals for anything over them, and a hash-chained ledger that is published on [leeway.icu/treasury.html](https://leeway.icu/treasury.html). The page recomputes the ledger's hash chain in the visitor's browser and reads the wallet's balances live from Robinhood Chain.

Until the owner finishes the steps below, `site/treasury/config.json` has `"address": null` and the page says "Treasury setup in progress" with no numbers. `server/scripts/check-site-claims.mjs` (CI) fails if any treasury number or ledger entry is published before the address is set, or if the published ledger does not verify.

## What this proves, and what it doesn't

Read this before you announce anything.

- **It proves** what went through Leeway: every spend the treasury wallet made via leeway-mcp, in order, under the limits and approvals that were in force, with nothing edited, removed or reordered after the fact (any change breaks the hash chain).
- **It does not prove** what the owner does with other wallets. A transaction signed outside leeway-mcp (another wallet, the same key imported elsewhere, `community/rewards/pay.mjs` with a key file) is not in this ledger. Readers can compare the ledger with the address's history on Blockscout: an on-chain transfer that is not in the ledger was not made through Leeway.
- **It does not prove** that the published file is the whole ledger up to today. It proves the published entries form one unbroken chain from the first entry. Exporting on a fixed schedule and keeping the chain head in each commit makes a cut-off visible.
- The ledger records USD values as leeway-mcp priced them. $LEEWAY usually has no price feed, so a $LEEWAY transfer is recorded with `valueUsd: 0` (and always needs an owner approval, see step 3). The transaction hash in the memo is where the amount can be checked.

Say it the same way in public: "the treasury ledger shows what the treasury wallet sent through Leeway", never "everything the team does with tokens".

## 1. A separate wallet, used for nothing else

Use a fresh wallet that has never been used before, on a machine you control. Keep all treasury state in its own folder, so it never mixes with a personal or test setup:

```sh
export LEEWAY_HOME_DIR="$HOME/.leeway-treasury"           # any folder, just not ~/.leeway-mcp
export LEEWAY_AGENT_KEY_FILE="$LEEWAY_HOME_DIR/agent-key.json"
export LEEWAY_LEDGER="$LEEWAY_HOME_DIR/ledger.json"         # the proof ledger is ledger.jsonl next to it
export LEEWAY_APPROVALS="$LEEWAY_HOME_DIR/approvals.json"
export LEEWAY_OWNER_KEY_FILE="$LEEWAY_HOME_DIR/owner-key.json"
npx -y leeway-mcp init-wallet
```

(`LEEWAY_HOME_DIR` is only a shell variable used in these examples; leeway-mcp reads the variables after it.)

- Never import this key into a browser wallet or another tool. If it signs anything outside leeway-mcp, the ledger stops being the full story, and the page says so.
- Move only what the treasury needs into it: the tokens set aside for bounties, seasons and service burns, plus ETH for gas on Robinhood Chain.
- Do not reuse the rewards payout wallet (`community/rewards/config.json` → `treasury`): `pay.mjs` signs with a key file directly, not through leeway-mcp.

## 2. An owner key

Approvals must be signed by you, not by whoever can edit a file on the machine:

```sh
npx -y leeway-mcp owner-key init      # asks for a passphrase (10+ characters) in the terminal
```

Pin the public key it prints in the server config (`LEEWAY_OWNER_PUBKEY=...`) so a swapped key file is not trusted. Set up the Telegram owner chat (`LEEWAY_TELEGRAM_BOT_TOKEN`, `LEEWAY_TELEGRAM_CHAT_ID`) if you want to approve from your phone. `npx -y leeway-mcp doctor` should report the owner key, the approval channel and the ledger as OK.

## 3. Strict limits

The treasury makes a few deliberate payments a week, not many small ones. Set the limits so almost everything waits for you:

```sh
export LEEWAY_EXECUTION_CHAINS=robinhood        # sign on Robinhood Chain only
export LEEWAY_REQUIRE_APPROVAL=true             # the default; keep it
export LEEWAY_PER_TX_LIMIT_USD=0                # every priced spend needs an owner approval
export LEEWAY_DAILY_LIMIT_USD=0
export LEEWAY_MICRO_ALLOWANCE_USD=0             # no automatic micro-payments
export LEEWAY_HARD_CAP_USD=500                  # refused outright above this, approval or not
export LEEWAY_MAX_TX_PER_HOUR=5
export LEEWAY_GRANT_MAX_USD=0                   # no pre-approved budgets: creating a grant is refused
export LEEWAY_STRICT_CONTRACT_CALLS=on          # the default since 0.7.4: calldata to a contract that is not allowlisted needs you
```

Raise a limit only with a reason you would be happy to publish. Unpriced transfers (which includes $LEEWAY on Robinhood Chain today) always need an owner approval, whatever the limits say.

## 4. Publish the address

Edit `site/treasury/config.json`:

```json
"address": "0x…the address init-wallet printed…",
"since": "2026-12-…"
```

Add any other token the treasury holds to `chains[].tokens` (symbol, contract address, decimals) only after checking the contract on Blockscout. Run the checks, then commit and deploy:

```sh
node server/scripts/check-site-claims.mjs --allow-offline
```

## 5. Export the ledger every week

```sh
node community/treasury/export.mjs "$LEEWAY_HOME_DIR/ledger.jsonl"            # writes site/treasury/ledger.json
node server/scripts/check-site-claims.mjs --allow-offline
git add site/treasury/ledger.json && git commit -m "Treasury ledger export, week NN"
```

What the export does:

- It refuses, and writes nothing, when the ledger does not verify. Do not "fix" a broken ledger by hand: find out why it broke (`verify_ledger` tool, `leeway-mcp doctor`), and say so publicly if entries were lost.
- It publishes each entry exactly as leeway-mcp hashed it (time, USD value, counterparty, memo, grant id, or the id and parameter hash of a used owner approval), so the browser can recompute every hash. Keys, passphrases, the owner key, approvals.json and grants.json are never part of the ledger and never read.
- An entry with a field it does not know, or a memo that could hold a secret (a 64-hex string outside a transaction memo, something like a seed phrase, a bot token, `password:` and similar), is published as a **redacted stub**: `seq`, `prev` and `hash` only. Its place in the chain is still checked, its content is not, and the page shows how many entries are redacted. Each redaction is printed so you can review it. `--strict` refuses instead of redacting; `--dry-run` shows the result without writing.
- Keep memos plain. leeway-mcp writes them itself (`tx 0x… on robinhood`, `swap 0x… on robinhood`, `x402 host …`), and those are always published.

Export on a fixed day. A missed week is visible in the git history; say why if it happens.

## Files

| File | What it is |
|---|---|
| `site/treasury.html`, `site/js/treasury.js` | The public page |
| `site/js/ledger-verify.js` | Browser hash-chain verification (canonical JSON, SHA-256, same as `server/src/policy.js`) |
| `site/treasury/config.json` | Public config: address (null until set up), chains, RPCs, tokens |
| `site/treasury/ledger.json` | The public export |
| `community/treasury/export.mjs`, `lib.mjs` | Export script and its checks |
| `community/treasury/test/treasury.test.mjs` | Tests against a ledger written by the real `server/src/policy.js` |
| `server/scripts/site-claims-treasury.mjs` | The CI claims check for the page |
