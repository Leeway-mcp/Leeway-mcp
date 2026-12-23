# E2E · Circle Gateway nanopayments on Arc testnet (preview)

Status: **preview, ships in 1.8.0** (the Circle preview was built as 1.7.0, which was not published on its own). Offline run against a local stand-in for Arc testnet and Circle's Gateway API: **done** (`test/circle-e2e-arc.js`, part of `run-tests.mjs`). Live run on Arc testnet: **run by the owner on 2026-12-20: 16 of 16 checks passed after the validity fix** ("Live run on 2026-12-20" below; the first run found that Gateway now requires 7 days). The Circle preview ([integrations/CIRCLE.md](integrations/CIRCLE.md)) stays off by default (`LEEWAY_CIRCLE=preview`) and stays a preview after the live run.

The script is `server/scripts/e2e-arc-testnet.mjs`. It is in the repository, not in the npm package: run it from a checkout.

## What the run does

Both modes run the same steps, in this order:

1. **Chain and endpoints.** The RPC must answer chain id 5042002 (Arc testnet). Arc mainnet (5042) and every other id are refused before anything is signed. The RPC host must not be Arc's mainnet host or a Circle mainnet API host (a host name ending with a dot is refused too), and the Gateway API is fixed to `https://gateway-api-testnet.circle.com`. In `--mock` mode only the loopback stand-in is reached.
2. **Preflight reads.**
   - USDC on Arc (`0x3600…0000`) must report "USDC", version "2" and 6 decimals, which is Leeway's pin.
   - The GatewayWallet pin `0x0077777d7EBA4688BDeF3E311b846F25870A19B9` must have code.
   - Gateway's `/v1/x402/supported` is read. If it lists a GatewayWalletBatched kind for `eip155:5042002`, that kind must name the same GatewayWallet and version "1"; its `extra.minValiditySeconds` (604800 on 2026-12-20) is passed on in the test seller's options, as Circle's SDK seller does, and the seller asks `maxTimeoutSeconds` 604900 as that SDK does. If it lists none, or cannot be read, that is recorded and Leeway still checks the pin on chain.
3. **Deposit.** If the wallet's Gateway available balance is below what the run pays ($0.033), the script runs `approve` and then `deposit(USDC, amount)` into the GatewayWallet. Both are signed EIP-1559 transactions with a max fee of at least 21 gwei, because Arc's mempool refuses less than 20. The script then waits until Gateway's `availableBalance` covers the run. Circle counts a deposit once its block is final. When the balance already covers the run, nothing is deposited.
4. **Leeway pays.** The real Leeway MCP server (`src/index.js` over stdio, `LEEWAY_CIRCLE=preview`, every store under the evidence folder) pays a test seller on `127.0.0.1` through `x402_pay`. The seller answers with Gateway options and settles each payment it receives with Gateway's `/v1/x402/verify` and `/v1/x402/settle`.

   The limits are fixed in the script; the environment cannot change them:

   | Limit | Value |
   |---|---|
   | micro-allowance | $0.01 |
   | per payment | $0.02 |
   | daily | $1 |
   | hard cap | $1 |
   | seller counterparty budget | $0.003 |

   The scenarios:

   | Scenario | Expected |
   |---|---|
   | `x402_quote` | the Gateway option is payable, `rail: "circle-gateway"` |
   | 3 × $0.001 nanopayments | paid from the Gateway balance and settled by Gateway; each authorization is for exactly 1000 base units, valid at least Gateway's minimum (7 days, or the larger `minValiditySeconds` `/v1/x402/supported` names) and at most 8 days (Leeway's cap) |
   | a 4th $0.001 nanopayment | the $0.003 seller budget is spent exactly: `pending_approval`, nothing signed |
   | a $0.03 Gateway option | above the $0.02 per-payment limit: `pending_approval`, nothing signed |
   | a version "2" Gateway domain | `blocked`, nothing signed |

   Afterwards the script reads Gateway's record of each payment (`/v1/x402/transfers` by nonce: received, batched, confirmed or completed), `my_budget` and `verify_ledger`.
5. **Evidence.** `evidence.json` names the git commit the script ran on (`run.git_commit`, and `run.git_dirty` when the `server` folder had changes not committed; both `null` outside a git checkout). The script runs `leeway-mcp ledger export --format json` and `--format csv` with `--sign none`. The export must hold exactly the three Gateway spends on `arc-testnet`, and the ledger must hold three `x402 gateway` entries.

Spent from the Gateway balance: **$0.003 of test USDC.** The 4th and the $0.03 payment wait for an approval that the run never gives.

## Offline run (no network, no key)

```bash
cd server
npm run test:circle-e2e-arc               # the refusals and a full --mock run
node scripts/e2e-arc-testnet.mjs --mock   # the mock run alone, evidence in a temp folder
```

`--mock` uses `test/circle-e2e/arc-mock.mjs`, a loopback stand-in (not an EVM, not Circle's service) written from Circle's documentation. It serves Arc testnet's JSON-RPC for USDC and the GatewayWallet, with the chain id, nonce and 20 gwei floor checks, and the Gateway API's `supported`, `verify`, `settle` and `transfers`. Every authorization is checked under the GatewayWalletBatched version "1" domain, with Gateway's documented refusals: `amount_mismatch`, `self_transfer`, `authorization_validity_too_short`, `nonce_already_used`, `insufficient_balance` and `unsupported_scheme`. A deposit is counted after a short delay.

`test/circle-e2e/arc-preload.mjs` points Leeway's `arc-testnet` RPC at the stand-in and refuses every non-loopback host. A throwaway key is generated for the run.

## Live run on Arc testnet (owner step)

Use a **test wallet only**, never one that holds real funds. Nothing in the run touches a mainnet.

1. **Wallet.** Create a fresh key and fund its address with test USDC on Arc testnet from Circle's faucet: https://faucet.circle.com (network: Arc Testnet). On Arc, USDC is also the gas. The wallet needs the deposit plus about $0.02 for gas, so 0.1 test USDC is plenty with the default deposit.
2. **Key file.** Write the key as JSON outside the repository, for example `{ "privateKey": "0x…" }` in a file only you can read. `E2E_ARC_KEY=0x…` also works, but it leaves the key in the shell environment, so prefer the file. In a live run the key is never printed or written to the evidence folder. (A `--mock` run writes its throwaway, never-funded key to `state/throwaway-agent-key.json`.)
3. **Seller address.** Set `E2E_ARC_PAY_TO` to an address you control that is not the wallet itself. Gateway refuses `self_transfer`, and the script refuses it before it starts.
4. **Run** from the `server` folder of a checkout of 1.8.0 or later (`main`), after `npm ci`:

   ```bash
   E2E_ARC_KEY_FILE=/path/to/arc-test-key.json \
   E2E_ARC_PAY_TO=0xYourOtherAddress \
   node scripts/e2e-arc-testnet.mjs --live
   ```

   PowerShell:

   ```powershell
   $env:E2E_ARC_KEY_FILE='C:\path\arc-test-key.json'; $env:E2E_ARC_PAY_TO='0xYourOtherAddress'; node scripts/e2e-arc-testnet.mjs --live
   ```

   Optional settings:

   | Setting | Default | |
   |---|---|---|
   | `E2E_ARC_DEPOSIT_USDC` | `0.05` | at most 1 |
   | `E2E_ARC_WAIT_S` | `900` | how long to wait for Gateway to count the deposit |
   | `E2E_ARC_OUT` | `./e2e-arc-<time>` | the evidence folder (the default is in `server/.gitignore`: it holds the run's ledger and state) |
   | `E2E_ARC_RPC` | `https://rpc.testnet.arc.io` | used for the script's own reads and the deposit only. The Leeway server reads Arc testnet through its built-in RPC, because Leeway has no `LEEWAY_RPC_<CHAIN>` override for Arc yet |

   If Gateway has not counted the deposit within the wait, run the same command again later. No second deposit is made once the balance covers the run.
5. **Send back** these files from the evidence folder. The folder's `state/`, `home/` and `tmp/` subfolders hold the run's own stores and need not be sent; in a live run they hold no key.

   | File | What it holds |
   |---|---|
   | `evidence.json` | the git commit of the checkout, the deposit transaction hashes with explorer links (https://explorer.testnet.arc.io), every settle answer and Gateway transfer status, Leeway's answers, the checks |
   | `ledger-export.json`, `ledger-export.csv` | the ledger export, with their manifests |
   | `verify-ledger.json` | the ledger check |
   | `leeway-stderr.log` | the Leeway server's log |

Exit codes: 0 every check passed, 1 a check failed, 2 refused (wrong chain, mainnet host, bad settings) or usage. With no flag, the script prints what it does and exits without reading, signing or sending anything.

## Live run on 2026-12-20

Three live runs on Arc testnet, a test wallet funded from Circle's faucet, evidence kept outside the repository (`evidence.json`, the ledger exports, `verify-ledger.json`):

- **Run 1 (12:31 UTC): 17 of 20.** The deposit (0.05 test USDC, `approve` and `deposit` confirmed) was counted by Gateway at the script's first read, within the run's wait. All three nanopayments were signed, recorded and sent, and the seller's `settle` was refused with `authorization_validity_too_short`: Leeway signed for the seller's `maxTimeoutSeconds` (4 days), and Gateway's `/v1/x402/supported` for `eip155:5042002` now advertises `extra.minValiditySeconds: 604800` (7 days), not the 3 days of Circle's EIP-3009 signing guide. The three refused payments stay recorded as spent (`authorization sent … (recorded before sending)`): Leeway cannot tell from a seller's answer that a signed authorization will never settle.
- **Run 2 (12:32 UTC), with the validity fix: 16 of 16.** Three real Gateway settlements of $0.001: `verify` answered `isValid: true`, `settle` answered `success: true` with a **transfer id** (a UUID such as `3872fcbb-…`) as `transaction`, not a transaction hash, and `/v1/x402/transfers` showed each one `received` with no `txHash` yet. The fourth payment, the $0.03 payment and the version "2" domain were refused as expected, nothing signed; the ledger verifies and holds exactly the three Gateway spends. No deposit was needed (the run 1 deposit covered it).
- **Run 3 (12:56 UTC), on `2f588654`, the committed rule: 16 of 16.** The seller asked `maxTimeoutSeconds` 604900, as Circle's SDK seller does, and passed on Gateway's `minValiditySeconds` 604800. Each of the three authorizations was signed for exactly 604,900 s (the first `authorization_valid_until` 2026-12-27T12:58:33Z, its spend recorded at 12:56:53Z). `verify` answered `isValid: true` and `settle` `success: true` with a transfer id for all three, and `/v1/x402/transfers` showed each `received`. The fourth payment, the $0.03 payment and the version "2" domain were refused as expected, nothing signed; the ledger verifies and holds exactly the three Gateway spends ($0.003). No deposit was needed. The run's `evidence.json` records no commit id (the script recorded none then; it does now), so `2f588654` comes from the notes of the run.

The fix (`server/src/circle.js`): Leeway signs a Gateway authorization valid at least 7 days, or the option's own `extra.minValiditySeconds` when that is larger, plus at least a minute: the merchant's `maxTimeoutSeconds` when it lies between the minimum plus 1 minute and plus 10 minutes (Circle's SDK asks 604900 s), otherwise the minimum plus 10 minutes. An option that asks for more than 8 days is refused, so a seller's figure cannot stretch how long a signed authorization can be settled. Run 2 used a first version of this fix that signed the minimum plus 10 minutes (605400 s, against a seller asking 4 days); the rule above signs 604900 s for a seller that asks what the SDK asks, as run 3 shows.

Not covered by the live run: the `circle` signer (developer-controlled wallets) and Circle's hosted facilitator. The Circle preview stays a preview.

## What the live run settles

These were open questions in [integrations/CIRCLE.md](integrations/CIRCLE.md#open-questions-not-guessed-each-is-refused-or-left-out), answered only by Circle's live services; the run of 2026-12-20 answered them (above):

- the shape of `/v1/x402/supported` for Arc testnet;
- what `settle` returns as `transaction`: a transfer id or a transaction hash;
- how long Gateway takes to count a deposit and to batch a payment;
- that Arc testnet USDC reports the pinned domain on chain.

Not covered by this run: the `circle` signer (developer-controlled wallets) and Circle's hosted facilitator. The run signs with a local test key, and the test seller settles through the Gateway API.
