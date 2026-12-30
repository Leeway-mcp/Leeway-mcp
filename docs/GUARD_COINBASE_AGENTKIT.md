# Leeway Firewall in front of Coinbase AgentKit, viem and ethers bots

**Already using Coinbase AgentKit, or a viem or ethers bot? Put Leeway's firewall in front of it.** You change the bot's RPC URL to the [Leeway Firewall](FIREWALL.md) (`leeway-mcp proxy`) and give the bot an agent token. Then every transaction the bot sends is decoded, simulated and checked against your limits. Anything over a limit waits for your tap in Telegram, and `leeway-mcp stop` freezes everything. The bot keeps its own wallet, its own key handling and its own actions. Leeway holds no key and never re-signs: it forwards a request unchanged, or refuses it.

The approach works for any wallet that **broadcasts through an RPC URL you set**. Some wallet modes sign and send through a vendor's API instead. The firewall never sees those, and the tables below say which ones.

> **The firewall must be the only RPC in the send path.** Never put it inside viem `fallback()`, ethers `FallbackProvider`, or any retry or rotation wrapper with another RPC. On a refusal (`-32041`) or a hold (`-32040`), those try the next URL, and the next URL broadcasts the transaction the firewall stopped. A JSON-RPC account behind a fallback makes the next node sign it. Check at start-up: `walletClient.transport.type !== 'fallback'` (viem), `!(provider instanceof FallbackProvider)` (ethers).

Offline example (viem only, no network, no key): [`examples/agentkit-style-guard/`](../examples/agentkit-style-guard/). Research behind this page, with sources: the AgentKit, CDP SDK and Wallet MCP docs and source, read 2026-12-29 ([Sources](#sources)).

## Which modes work

As read on 2026-12-29 (AgentKit `main`, version 0.11.0; the provider list changes often). The firewall sees a transaction when the signed bytes (`eth_sendRawTransaction`) or the unsigned request (`eth_sendTransaction`, `wallet_sendCalls`) go to a URL that you point at it.

| Stack and mode | Who signs | Who broadcasts | Leeway sees it |
|---|---|---|---|
| AgentKit `ViemWalletProvider`, local account (`privateKeyToAccount`) | your process | the WalletClient's transport | **Yes**: set both URLs (below) |
| AgentKit `ViemWalletProvider`, JSON-RPC account (the upstream holds the key) | the upstream | the transport (`eth_sendTransaction`) | **Yes** |
| AgentKit `ViemWalletProvider` with `toAccount(serverAccount)` (a CDP server account) | CDP API, sign only | the WalletClient's transport | **Yes** |
| CDP SDK `cdp.evm.signTransaction`, then you broadcast | CDP API, sign only | you, through the firewall | **Yes** |
| AgentKit `PrivyEvmWalletProvider` (a server wallet behind a viem account) | Privy | the WalletClient's transport (`rpcUrl` / `RPC_URL`) | **Yes**, by viem's local-account path |
| AgentKit Python `EthAccountWalletProvider` | your process | web3.py to `rpc_url` | **Yes** |
| viem `WalletClient`, ethers v6 `Wallet` / `JsonRpcSigner`, viem `sendCalls` | your process or the upstream | the URL you give it | **Yes** |
| ElizaOS `@elizaos/plugin-evm` (`EVM_PRIVATE_KEY`) | your process | `ETHEREUM_PROVIDER_<CHAIN>` / `EVM_PROVIDER_<CHAIN>` | **Yes** |
| GOAT `@goat-sdk/wallet-viem` | the WalletClient's account | the WalletClient's transport | **Yes** (reads too) |
| AgentKit `CdpEvmWalletProvider` (CDP server wallet), CDP SDK `cdp.evm.sendTransaction` | CDP API | **CDP API** | **No.** Its `rpcUrl` is used for reads and receipts only |
| AgentKit `CdpSmartWalletProvider`, CDP SDK `sendUserOperation` | CDP API | **CDP API** (user operations) | **No** |
| AgentKit `PrivyEvmDelegatedEmbeddedWalletProvider` | Privy | **Privy API** | **No** |
| AgentKit `ZeroDevWalletProvider` | the signer | **ZeroDev intent service** | **No** |
| Coinbase Wallet MCP: approval mode, agent wallet, Local Agent Wallet | the user / CDP / a key in the OS keychain | **Wallet MCP** ("submits what it prepared") | **No.** No RPC URL to set |

For a CDP server wallet, the guarded path is to let Coinbase **sign only** and broadcast through the firewall: `toAccount(serverAccount)` in a viem WalletClient, or `cdp.evm.signTransaction` and your own `eth_sendRawTransaction`. Coinbase's README shows the first pattern with a plain `http()` transport; the firewall URL goes there.

CDP server wallets have their own [Policy Engine](https://docs.cdp.coinbase.com/server-wallets/v2/using-the-wallet-api/policies/overview): rules on value and destination address, at project or account level, for `sendEvmTransaction` and `signEvmTransaction`. It applies to `cdp.evm.sendTransaction` and to the sign-only path. Use it for the modes Leeway cannot see, and alongside Leeway for the ones it can.

On Wallet MCP's own limits, from Coinbase's docs: the Local Agent Wallet has "No user spending limit; per-address rate limits only". The agent wallet mode has a saved USD limit over a rolling 24 hours, and Coinbase calls these "agent spending controls, not a universal wallet-level lock or a general policy engine for arbitrary contracts". The pages read did not mention a custom RPC URL or pre-sign simulation. If a bot also has a wallet of its own (an AgentKit wallet provider, a viem key), that wallet can sit behind Leeway next to Wallet MCP.

## The config change

### 1. Start the firewall with an agent token

Run this in your own terminal, as the owner:

```bash
npx leeway-mcp owner-key init                                # once: owner actions need your passphrase
npx leeway-mcp agents add trader --name "AgentKit bot" --per-tx 5 --daily 50 --chains base-sepolia
#   Agent trader added to ~/.leeway-mcp/agents.json. Its token (shown ONCE ...): lwa_…
export LEEWAY_AGENTS_FILE=~/.leeway-mcp/agents.json         # multi-agent mode: every client needs its agent token
export LEEWAY_TELEGRAM_BOT_TOKEN=… LEEWAY_TELEGRAM_CHAT_ID=…  # where approvals go
npx leeway-mcp proxy --upstream https://base-sepolia-rpc.publicnode.com
# [leeway-firewall] listening on http://127.0.0.1:8545 · … · auth agent tokens required (multi-agent mode: …)
```

In multi-agent mode a request without the agent's token gets HTTP 401, on loopback as well. Each agent's requests count against its own limits and the global ones. Its approvals are bound to it, and the ledger records its id. See [MULTI_AGENT.md](MULTI_AGENT.md) and [FIREWALL.md, Multi-agent mode](FIREWALL.md#multi-agent-mode).

### 2. Point the bot at it

The bot presents its token in one of three ways:

| Form | Use it for | In error text |
|---|---|---|
| `Authorization: Bearer lwa_…` (`firewallTransport({ url, token })` sends it) | the send transport | never |
| HTTP Basic: `http://agent:lwa_…@127.0.0.1:8545` (the user name is ignored; since 1.14.0) | a setting that takes a URL only, such as AgentKit's `rpcUrl` or `RPC_URL` | viem 2.57 (Leeway's) turns the credentials into an `Authorization: Basic` header and strips them from its errors. **viem 2.47.4, which `@coinbase/agentkit` 0.11.0 pins, prints the URL whole in a JSON-RPC error**, credentials included: wrap the actions with `leewayAgentKitActions()` (it masks agent tokens and URL credentials in what the model reads, since 1.14.0) |
| the path: `http://127.0.0.1:8545/lwa_…` | the last resort | printed whole by every viem version |

viem prints the RPC URL in its error messages, and AgentKit passes those messages to the model, so a token anywhere in a URL can end up in the model's context and in your logs. The token lets its holder spend as that agent, within its limits, from wherever the firewall is reachable.

**AgentKit, TypeScript, `ViemWalletProvider`.** This provider uses **two** URLs:
- the WalletClient's transport, for the send;
- a separate public client, for fees, gas, reads and receipts. Its URL is the `rpcUrl` option, else `RPC_URL`, else the chain's public RPC.

Set both. Otherwise the reads go to a public RPC and the firewall sees only the sends.

```ts
import { AgentKit, ViemWalletProvider } from '@coinbase/agentkit';
import { createWalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';

const FIREWALL = 'http://127.0.0.1:8545';
const token = process.env.LEEWAY_AGENT_TOKEN; // lwa_…
const walletClient = createWalletClient({
  account: privateKeyToAccount(process.env.AGENT_KEY), // or toAccount(cdpServerAccount): Coinbase signs, the firewall sees the broadcast
  chain: baseSepolia,
  transport: firewallTransport({ url: FIREWALL, token }), // the only transport: never inside fallback()
});
const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient, {
  rpcUrl: `http://agent:${token}@127.0.0.1:8545`, // reads, fees, receipts; or RPC_URL=http://agent:lwa_…@127.0.0.1:8545
}));
const agentkit = await AgentKit.from({ walletProvider });
const actions = leewayAgentKitActions(agentkit.getActions()); // give these to your framework
```

Why these three helpers (in `leeway-mcp/adapters`; the [AgentKit tutorial](tutorials/agentkit.md) ran them with AgentKit 0.10.4):
- **`firewallTransport()` rather than `http()`.** An approval of a raw transaction is bound to its exact signed bytes. On a retry, `ViemWalletProvider` re-estimates the fees and signs again. On a live chain the fees have moved, so over plain `http()` the retry is a new transaction, and the firewall holds it again (the example shows this in steps 2c and 2d). `firewallTransport()` keeps the bytes of a held transaction. When the same transfer (chain, sender, recipient, value, calldata) is sent again, it sends the approved bytes instead. It also checks that the URL really is a Leeway Firewall, sends the token as a header and never retries on its own. Plain `http(FIREWALL, { fetchOptions: { headers: { Authorization: `Bearer ${token}` } } })` works too, without these features. The kept bytes carry the fees of the moment they were signed: if fees rose a lot while you decided, the transaction can wait in the mempool.
- **`guardWalletProvider()`.** It refuses `signMessage`, `signTypedData` and `signAuthorization`. A local account signs those without any RPC call, so the firewall could never check them.
- **`leewayAgentKitActions()`.** It turns a firewall answer into a short outcome the model can act on (held with an approval id, or refused). It also masks tokens and URL credentials in error text.

**AgentKit, Python, `EthAccountWalletProvider`:** `rpc_url="http://agent:lwa_…@127.0.0.1:8545"` (or `RPC_URL`; the path form works too). Check the option names of your AgentKit version, and check that your logs do not print the URL.

**CDP server account, sign only:**

```ts
const serverAccount = await cdp.evm.getOrCreateAccount({ name: 'bot' });
const walletClient = createWalletClient({ account: toAccount(serverAccount), chain: baseSepolia, transport: firewallTransport({ url: FIREWALL, token }) });
await walletClient.sendTransaction({ to, value }); // CDP signs; eth_sendRawTransaction goes to the firewall
```

Do not use `cdp.evm.sendTransaction` or AgentKit's `CdpEvmWalletProvider` for the guarded wallet: both send through Coinbase's API.

**viem, ethers, ElizaOS, GOAT:** set the transport or provider URL: `firewallTransport({ url, token })` or `http(FIREWALL, …)`; `new JsonRpcProvider(req)` with the header set on a `FetchRequest`; `ETHEREUM_PROVIDER_BASESEPOLIA=http://agent:lwa_…@127.0.0.1:8545`. Use one URL only: no `fallback()`, no `FallbackProvider`, no list of RPCs the framework rotates through. See the snippets in [FIREWALL.md, Integration](FIREWALL.md#integration).

## What happens to each transaction

| The bot sends | The firewall | The bot gets |
|---|---|---|
| A transfer under every limit | decodes, simulates, checks, reserves, forwards, records it in the ledger (`firewall eth_sendRawTransaction … (client trader)`) | the transaction hash |
| A transfer over the per-transaction or daily limit | parks it, sends you the approval, forwards nothing | JSON-RPC error `-32040`, `data.approval_id`, `data.reason` |
| `approve()` to a spender | needs you by default (an allowance lets the spender move funds later). It passes without you only within an `LEEWAY_APPROVE_ALLOW` pin (a bounded amount to a spender you pinned). It is refused outright when the spender is a plain wallet (the drainer pattern), or when a policy rule or the deny list says so | `-32040`, the hash within a pin, or `-32041` with the reason |
| Anything after `leeway-mcp stop` (or `/stop`, or the stop card in Telegram) | refuses it | `-32041` "spending is stopped" |
| `eth_sign`, an EIP-7702 delegation, a user operation, an unknown method | refuses it | `-32041` / `-32042` |

To refuse approvals to any spender you did not list, use a policy file rule. The parties of an `approve()` are the token contract and the spender, so list both: `not_in` matches when **any** party is unlisted ([POLICY.md](POLICY.md#allow-lists-in-and-not_in)).

```json
{ "version": 2, "rules": [
  { "name": "approve-known-spenders-only",
    "when": { "method": "approve(address,uint256)", "counterparty": { "not_in": ["<router address>", "<token address>"] } },
    "effect": "deny" } ] }
```

## What you see in Telegram

A held transaction arrives in your owner chat as one card, built from the request the firewall decoded (the example prints the same lines from `leeway-mcp approvals`):

```text
Leeway · approval needed  E4614FB562016EAD
Agent: AgentKit bot (trader)
Firewall (client trader): native transfer → 0x1234…7890 from 0x5735…cD0e on base-sepolia, sends $9

Value: $9  ·  to 0x1234567890123456789012345678901234567890
Chain: base-sepolia (testnet)
Out: 0.003 ETH ($9.00)
Risk: NEEDS_APPROVAL
Why: above per-transaction limit of $5
Expires: 20:15 UTC

[✅ Approve once]  [✅ Approve + $X grant (1h)]
[✕ Deny]
```

- **Approve once** lets this exact request through, once. For a raw transaction, that means the same signed bytes. With `firewallTransport()` (the snippets above), the bot's retry sends those bytes. Over plain `http()`, the retry is re-signed with fresh fees and held again. **Approve + grant** covers that counterparty for a short window, which for a trading bot (counterparty: the router) is much broader than one transaction.
- **Deny** refuses it.
- `/stop` in the owner chat, or the pinned **⛔ Stop all spending** card (`/stopcard`), freezes every spend, as `leeway-mcp stop` does. Only you can resume ([STOP.md](STOP.md)).

## Run the offline example

```bash
cd server && npm ci          # once, in a clone of this repository
node ../examples/agentkit-style-guard/run.mjs
```

It starts:
- a fake Base Sepolia node;
- the real firewall in multi-agent mode, with simulation and prices answered locally;
- an AgentKit-style viem wallet provider (`wallet-provider.mjs`, the same send path as `ViemWalletProvider`).

It then shows:
1. a $2 transfer passing;
2. a sign-only hosted signer (`toAccount`) checked the same way;
3. a $9 transfer held, approved by the owner and then forwarded: the node's fees moved, and `firewallTransport()` sent the approved bytes;
4. the same flow over plain `http()`: the approved $8 transfer, re-signed with the new fees, held again;
5. an `approve()` to an unlisted spender refused, and one to the listed router held;
6. `leeway-mcp stop` freezing the next $1 transfer.

Expected output: [the example's README](../examples/agentkit-style-guard/README.md). Test: `server/test/agentkit-style-guard.js`.

## Honest limits

1. **Leeway can't see modes that don't use your RPC URL.** These are the CDP server and smart wallet sends, Privy's delegated API, ZeroDev intents and every Coinbase Wallet MCP mode (table above). For those, use the vendor's own controls (for CDP server wallets, the Policy Engine); Leeway is not in that path.
2. **A second RPC in the send path undoes the firewall.** viem `fallback()` moves to the next transport on every error except a few wallet codes, and the Leeway codes (`-32040`, `-32041`, `-32042`) are not among them. So a held or refused signed transaction is broadcast by the next RPC. ethers `FallbackProvider` broadcasts to every provider it has. Framework settings that take a list of RPC URLs can do the same. The firewall must be the only URL the bot sends through. The example's provider refuses a `fallback()` transport at start-up; do the same in your bot.
3. **If the bot holds the key, the firewall is a seatbelt, not a lock** (threat model L18). A bot with a private key, with CDP API credentials (API key and wallet secret), or with a Privy app secret, can sign and send around the firewall: another RPC, a public mempool, `cdp.evm.sendTransaction`. The firewall stops mistakes and injected instructions that go through it. It becomes a boundary only when the bot cannot reach the network another way, or cannot sign on its own: the key or the vendor credentials sit behind Leeway, not next to the bot.
4. **The same OS user can change Leeway** (threat model L2). A bot running as the same user as the firewall can edit its state, change settings and restart it. Use an owner key, and run the firewall as a separate user or container.
5. **Signatures without an RPC call** (`signMessage`, `signTypedData` on a local account) never reach the firewall. `guardWalletProvider` refuses them in AgentKit. In plain viem or ethers, nothing intercepts them.
6. **Reads.** If you set only the WalletClient's URL in `ViemWalletProvider`, its fee, gas and receipt reads go to `RPC_URL` or a public RPC. That does not bypass the gate, but set both URLs anyway.
7. **Trading bots.** Telegram is too slow for each trade. Use limits, allowlists and grants so that normal trades pass, and keep approvals as the brake above the limit. `eth_sendBundle` and private-transaction methods are refused.

**Isolation, the production path:** the sidecar guide (`docs/SIDECAR.md`, being built on `feat/1.14-sidecar`) runs the bot in Docker. Leeway's signer holds the key, and the bot's only route out is the firewall, which closes limits 3 and 4. Threat model: [THREAT_MODEL.md](THREAT_MODEL.md). Firewall reference: [FIREWALL.md](FIREWALL.md).

## Sources

All read on 2026-12-29, `main` branches:

- Coinbase AgentKit wallet providers: <https://github.com/coinbase/agentkit/tree/main/typescript/agentkit/src/wallet-providers> (`viemWalletProvider.ts`, `cdpEvmWalletProvider.ts`, `cdpSmartWalletProvider.ts`, `cdpShared.ts`, `privyEvmWalletProvider.ts`, `privyEvmDelegatedEmbeddedWalletProvider.ts`, `zeroDevWalletProvider.ts`) and `python/coinbase-agentkit/coinbase_agentkit/wallet_providers/`.
- CDP SDK (TypeScript): <https://github.com/coinbase/cdp-sdk/tree/main/typescript/packages/cdp-sdk> (README "Sending transactions", `src/client/evm/evm.ts`).
- Coinbase Wallet MCP: <https://docs.cdp.coinbase.com/agentic-wallet/migrate-to-wallet-mcp.md>, <https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/let-your-agent-pay.md>, <https://docs.cdp.coinbase.com/coinbase-for-agents/wallet-mcp/references/agent-key-mode.md>.
- CDP Policy Engine: <https://docs.cdp.coinbase.com/server-wallets/v2/using-the-wallet-api/policies/overview>.
- `@coinbase/agentkit` 0.11.0 pins `viem` 2.47.4 (`typescript/agentkit/package.json`); viem 2.47.4 `src/errors/utils.ts` `getUrl` returns the URL unchanged, and `src/utils/rpc/http.ts` turns URL credentials into a Basic header.
- viem `fallback` transport: `src/clients/transports/fallback.ts` (`shouldThrow`).
- viem `sendTransaction` (local accounts: `eth_sendRawTransaction`; JSON-RPC accounts: `eth_sendTransaction`, retried as `wallet_sendTransaction`): <https://github.com/wevm/viem/blob/main/src/actions/wallet/sendTransaction.ts>.
- ethers v6: <https://github.com/ethers-io/ethers.js/tree/main/src.ts> (`providers/abstract-signer.ts`, `providers/provider-jsonrpc.ts`).
- ElizaOS `@elizaos/plugin-evm` 1.0.13 (published bundle); GOAT `@goat-sdk/wallet-viem` (`ViemEVMWalletClient.ts`).
