# A trading bot with no key, behind the Leeway sidecar

The bot in [`bot.mjs`](bot.mjs) uses viem against one RPC URL, Leeway Firewall, and holds no private key. It asks the
firewall for its account (`eth_accounts`) and sends plain `eth_sendTransaction` requests. The key sits in Leeway's
signer, which the bot cannot reach. Guide: [docs/SIDECAR.md](../../docs/SIDECAR.md).

The bot runs three steps on Base Sepolia (test ETH only):

1. **A capped trade** (`BOT_SMALL_ETH`, default 0.0005 ETH) is under the per-transaction limit. It goes through.
2. **An over-limit trade** (`BOT_LARGE_ETH`, default 0.01 ETH) is held (`-32040`). The owner gets it in Telegram with
   Approve / Deny. The bot sends the same request again every few seconds, and it goes through once approved.
3. **Small trades** run every `BOT_INTERVAL_S` seconds until the owner stops Leeway. The first one after the stop is
   refused (`-32041`, "spending is stopped"), and the bot stands down.

## Offline: no Docker, no network, no funds

From a Leeway checkout (it uses the checkout's viem and the repository's offline chain stub, no install needed):

```bash
node examples/trading-bot-sidecar/demo-offline.mjs
```

This starts the signer, the firewall and a mock chain as local processes, each with its own folder. The bot runs in
the demo process. `leeway-mcp approve` plays the owner's Telegram tap, and `leeway-mcp stop` plays the stop. At the
end it checks that:

- a small trade to an address nobody listed was held, not sent (`LEEWAY_ALLOWLIST`, `LEEWAY_NEW_RECIPIENT=approve`);
- the capped trade went through;
- the over-limit trade was held and then sent;
- the trade after the stop was refused;
- the chain received exactly those three transactions, all signed by the signer's key;
- each of them is in the firewall's ledger.

What it cannot show is the network lock. On loopback every process reaches every port. In
[`deploy/sidecar`](../../deploy/sidecar) the bot shares an internal network with the firewall only, and
`leeway-mcp doctor --sidecar` checks that.

`--anvil <url>` signs onto a real local chain instead of the mock (`anvil --chain-id 84532`, then fund the signer's
address with `cast send` or `anvil_setBalance`). The firewall still simulates and prices through the offline stub.
`--keep` keeps the temp folders: the key, the ledger and the approvals.

## In the sidecar

[`deploy/sidecar/docker-compose.yml`](../../deploy/sidecar/docker-compose.yml) builds this folder as the `bot` service
(`Dockerfile`: node, viem and its dependencies installed with `npm ci` from `package-lock.json`, and `bot.mjs`). To use your own bot, replace
the service's `build` and `image` and keep the rest: `bot-net` only, the `io.leeway.sidecar.role: bot` label, no
Leeway volume, no Docker socket, and no key in `bot.env`.

In your own code the pattern is:

```js
const wallet = createWalletClient({ chain: baseSepolia, transport: http(process.env.FIREWALL_RPC_URL, {
  fetchOptions: { headers: { Authorization: `Bearer ${process.env.FIREWALL_RPC_TOKEN}` } } }) });
const [account] = await wallet.getAddresses();          // the signer's address; the bot never sees the key
await wallet.sendTransaction({ account, to, value });    // or data: a router call on LEEWAY_CONTRACT_ALLOWLIST
```

The firewall answers a held trade with `-32040` and `data.approval_id`, and a refusal with `-32041` and `data.reason`.
`firewallVerdict()` in `bot.mjs` reads both. A held trade is approved for the exact request (chain, from, to, data,
value), so send it again unchanged.

## Live on Base Sepolia

This is the same bot, run in the sidecar with a real Telegram bot and test ETH from a faucet. Its steps are in
[docs/SIDECAR.md](../../docs/SIDECAR.md). It has not been run against Base Sepolia by the maintainers yet. The offline
demo above is what the tests run (`server/test/sidecar.js`).
