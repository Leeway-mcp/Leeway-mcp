# Put your bot's key behind Leeway

> **New in 1.14, not on npm yet.** The recipe is [`deploy/sidecar`](../deploy/sidecar/docker-compose.yml) and the example
> bot is [`examples/trading-bot-sidecar`](../examples/trading-bot-sidecar). No Leeway image is published: the compose file
> builds it from this checkout.

This guide is for a trading or DeFi bot that runs on a server with its own wallet key. Leeway Firewall gives the bot
simulation, limits, approvals and a stop switch. But while the bot holds the key, it can sign around the firewall
([THREAT_MODEL](THREAT_MODEL.md) L2, L18). The sidecar moves the key out of the bot:

```
  bot ──bot-net (internal)──▶ firewall ──signer-net (internal)──▶ signer ──▶ RPC
  no key, no route out         limits, Telegram, stop, ledger       holds the key
```

- **signer** (`leeway-mcp signer-rpc`) holds the wallet key, in a volume nothing else mounts. It signs only what the
  firewall forwards, only for its own address and only on the chain you set (`LEEWAY_SIGNER_RPC_CHAIN`), which its RPC
  must serve. The firewall names that chain in every transaction it forwards, so a request checked for Base Sepolia is
  never signed for another chain, even if the signer is later pointed at a mainnet RPC. It does not hand signed
  transactions back (`eth_signTransaction`) unless you turn that on: a signed transaction would stay valid after a stop.
- **firewall** (`leeway-mcp proxy`) simulates every send and signature, prices it and checks it against your limits.
  Over a limit it asks you in Telegram. After a stop it refuses. It keeps the hash-chained ledger and holds no key.
- **bot** is your code. Its RPC URL is the firewall, and it is on an internal network where the firewall is the only
  other container. It can reach neither the signer nor the internet.

Custody does not move to anyone. The key is yours, on your server, in your volume.

## The 3 steps

### 1. Start the sidecar that holds the key

```bash
cd deploy/sidecar                            # Docker Compose 2.24 or later
./init.sh                                    # firewall.env, signer.env, bot.env with fresh tokens (mode 600)
#   then in firewall.env: LEEWAY_TELEGRAM_BOT_TOKEN (a bot from @BotFather) and LEEWAY_TELEGRAM_CHAT_ID (your chat with it)
docker compose build                         # the Leeway image and the example bot, from this checkout
docker compose run --rm signer init-wallet   # a new wallet key, in the signer's volume; prints the address
#   fund that address with Base Sepolia test ETH from a faucet
docker compose up -d signer firewall
```

The limits are in `firewall.env`: $10 per transaction and $50 a day. No single trade above $500 goes through,
approved or not. A trade under the per-transaction limit goes through without a tap. Base Sepolia is the only chain
until you add a mainnet to `LEEWAY_EXECUTION_CHAINS`, in both `firewall.env` and `signer.env`; the signer signs on no
other chain. Set an owner key (`LEEWAY_OWNER_PUBKEY`) before you do. Start the bot on this new key rather than its
old one: move to it only what the bot needs to trade, and retire the old key, which the bot has seen.

### 2. Point the bot's RPC URL at the firewall

The bot gets two settings in `bot.env`, and nothing else:

```bash
FIREWALL_RPC_URL=http://firewall:8545
FIREWALL_RPC_TOKEN=<its token; init.sh wrote it>
```

In the bot, the account is the address the firewall reports, and every send is a plain `eth_sendTransaction`:

```js
const wallet = createWalletClient({ chain: baseSepolia, transport: http(process.env.FIREWALL_RPC_URL, {
  fetchOptions: { headers: { Authorization: `Bearer ${process.env.FIREWALL_RPC_TOKEN}` } } }) });
const [account] = await wallet.getAddresses();        // the signer's address: no key in the bot
await wallet.sendTransaction({ account, to, value });  // or { to: router, data } for a swap
```

The `bot` service in the compose file runs the example bot. For yours, replace its `build` and `image` and keep the
rest: `networks: [bot-net]`, the `io.leeway.sidecar.role: bot` label, no Leeway volume, no Docker socket, and no key
in its environment. Then:

```bash
docker compose up -d
leeway-mcp doctor --sidecar --project leeway-sidecar   # on the Docker host: LOCKED, or what is missing
```

Calldata to a contract that is not on `LEEWAY_CONTRACT_ALLOWLIST` waits for you. List the router, pool or WETH
contract your bot trades through in `firewall.env`.

A bot that is taken over does not need to break a limit: it can send small trades, each under it, to its new owner.
So `firewall.env` lists the bot's counterparties in `LEEWAY_ALLOWLIST` (anyone else is refused, above the
micro-allowance) and sets `LEEWAY_NEW_RECIPIENT=approve` (the first payment to an address you never listed or approved
waits for your tap, however small). The example lists the example bot's test address: replace it with your router or
exchange deposit address.

### 3. Approve over the limit, stop with one command

- **Over a limit**, the firewall holds the trade and answers `-32040` with `data.approval_id`. Telegram shows you the
  simulated trade with Approve and Deny. When the bot sends the same request again, it goes through once you approved.
  The example bot retries every few seconds.
- **Stop everything:** `docker compose run --rm leeway stop --reason "bot misbehaving"`, or `/stop` in the Telegram owner
  chat. Every send and signature is then refused (`-32041`, "spending is stopped") until you resume. Anyone can
  stop; only the owner resumes: `/resume` in Telegram on an install without an owner key, or
  `docker compose --profile owner run --rm owner resume` with your passphrase. See [STOP.md](STOP.md).
- `docker compose run --rm leeway approvals` lists what waits, and `docker compose run --rm leeway watch` shows every
  decision live.

## What `doctor --sidecar` checks

Run it on the Docker host, as a user that may use Docker. Never run it as the bot. It reads every running container
with `docker inspect` and `docker network inspect` (the sidecar is the ones labelled `io.leeway.sidecar.role`; an
unlabelled container on the key volume or a signer network counts too), and every container, stopped ones included,
that uses the key volume:

```text
Leeway doctor --sidecar
  ✓ lock: key            the wallet key lives in volume leeway-sidecar_leeway-key, mounted by the signer only: no bot can read it
  ✓ lock: state          the firewall's approvals, stop and ledger live in volume leeway-sidecar_leeway-state, mounted by the firewall (and the Leeway CLI services) only: no bot can write them
  ✓ lock: network        the bot is on leeway-sidecar_bot-net (internal, no route out) with the firewall only: its one way to the chain is the firewall
  ✓ lock: signer         the signer runs signer-rpc, publishes no port, and shares its networks (leeway-sidecar_signer-net, leeway-sidecar_signer-egress) with the firewall only
  ✓ lock: isolation      the firewall and the signer: non-root, read-only root filesystem, every capability dropped, no Docker socket; no bot reaches the Docker daemon, the host or the signer's namespaces
  ✓ lock: firewall       the firewall runs proxy, is healthy and forwards to the signer (the token in its URL is not shown)
  ✓ sidecar lock         LOCKED in compose project leeway-sidecar: the key is behind Leeway (signer only), the bot's only route is the firewall, isolation on. Docker's view, not proof: it holds while the bot cannot reach the Docker daemon (docs/SIDECAR.md)

LOCKED
```

| Row | ✓ when | ✗ (NOT LOCKED) when |
|---|---|---|
| `lock: key` | The signer's `/data` volume is mounted by the signer only | Any other container, labelled or not, mounts it, a host folder that holds it (`/`, `/var/lib/docker`, ...), or uses `volumes_from` the signer; a container shares the signer's pid, ipc or network namespace; a bot holds the signer's token. A bot environment with a private key of its own (a `*PRIVATE_KEY*` / `MNEMONIC` name, or a 64-hex value) is named too. A stopped container on the key volume is a warning |
| `lock: state` | The firewall's `/data` volume (approvals, the stop, the ledger) is mounted by the firewall and the `leeway` / `owner` CLI services only | A bot or any other container mounts it, a host folder that holds it, or uses `volumes_from` the firewall: it could approve its own trades or lift the stop |
| `lock: network` | Every network a bot is on is `internal`, and the firewall is the only other container there | A network with a route out, the signer or any other container on the bot's network, the host network, another container's namespace |
| `lock: signer` | It runs `signer-rpc`, publishes no port, and every network it is on holds the firewall or nobody else | Another command or entrypoint, a published port, another container (an alias `signer` included) on `signer-net` or `signer-egress`, its token reused as a firewall client token. Listening on `0.0.0.0` or an address it does not have is a warning |
| `lock: isolation` | The firewall and the signer: non-root, read-only root filesystem, every capability dropped, `no-new-privileges`, not privileged, no Docker socket. No bot reaches the Docker daemon, the host or the signer | Any of these is missing, or a bot has a Docker, Podman or containerd socket (rootless ones too), `DOCKER_HOST`, a host folder with Docker's data or sockets or `/proc`, a host or another container's pid / ipc namespace, root or the signer's user or group (65532), a user or group given as a name (`user: leeway` is uid 65532 in the Leeway image: give the bot a numeric `user: "10000:10000"`), added capabilities or host devices. A published firewall port is a warning |
| `lock: firewall` | It runs `proxy`, is running and healthy, and its upstream (the `--upstream` flag, else `LEEWAY_PROXY_UPSTREAM`) names the signer service | Another command, unhealthy, or it forwards to a node that does not hold the key |

Exit code: 0 when locked, 1 otherwise. Without `docker` on the PATH it says it cannot read the lock, and exits 1.

A host-level monitoring agent such as node-exporter (`/:/host`) or cadvisor (`/var/lib/docker`) can read every file
on the host, the key volume included, so doctor reports it as ✗. That is true, not a false alarm. If you audited the
agent and keep its image pinned, accept it by name: `leeway-mcp doctor --sidecar --accept node-exporter` (repeat
`--accept` for each). Its row stays on the report as a warning, and the verdict reads `LOCKED with accepted exceptions:
node-exporter`. `--accept` covers only that finding: a bind of the host's `/` or of Docker's data folder. It never
accepts a container that mounts the key or state volume itself or joins the signer's namespaces, nor any container
with a sidecar role label (firewall, signer, bot) of any project. It matches the exact container name, or an id prefix
of 12 or more characters, and accepts nothing when more than one container matches.
Before 1.14 is on npm, run it from this checkout: `(cd server && npm ci) && node server/src/index.js doctor --sidecar`.

Inside the containers, the image's own checks still run: `docker compose exec firewall node /app/src/index.js doctor`.
Its isolation row reports the container and the read-only root.

## Try it offline first

```bash
node examples/trading-bot-sidecar/demo-offline.mjs
```

This needs no Docker, no network and no funds. It runs the signer, the firewall and a mock chain as local processes,
and the bot in the demo process. Then it checks the three outcomes:

0. a small trade to an address nobody listed was held, not sent;
1. the capped trade went through;
2. the over-limit trade was held, and was sent once approved;
3. the trade after `stop` was refused.

It also checks that the chain received exactly those transactions, signed by the signer's key, and that each one is
in the ledger. See the [example's README](../examples/trading-bot-sidecar/README.md). The network lock is the one
thing it cannot show: on loopback, every process reaches every port.

## What it does not protect

- **The Docker daemon is the boundary.** Whoever can use Docker on the host can open a shell in the signer and read the
  key. So the bot must never get the Docker socket, and the bot's tools must not run as a host user in the `docker`
  group. `doctor --sidecar` checks the socket, not your host users ([ISOLATE.md](ISOLATE.md#what-isolate-does-not-do-and-what-stays-your-job)).
- **The signer trusts its token.** Anything holding `LEEWAY_SIGNER_RPC_TOKEN` and reaching the signer can have it
  sign anything. The token is in `firewall.env`, so the on-demand `leeway` and `owner` CLI services hold it too. They
  do not reach the signer: it listens only on its fixed `signer-net` address (10.254.254.2), and `signer-net` holds the
  firewall and the signer alone. Its RPC access goes over `signer-egress`, which no other container joins. Keep
  `signer.env` and `firewall.env` out of the bot's reach, and never attach another container to `signer-net` or
  `signer-egress` (`doctor --sidecar` reports one that is attached).
- **What the firewall decides is what gets signed.** Its limits and checks are the ones in
  [FIREWALL.md](FIREWALL.md#threat-model-and-limits): simulation against Leeway's RPC and price sources (L5),
  `personal_sign` and unknown typed data need a human, and ERC-4337, deployments and EIP-7702 delegations are refused.
- **Batches.** The signer signs one transaction at a time and does not serve `wallet_sendCalls` (EIP-5792). A JSON-RPC
  batch array of up to 50 requests is served one request at a time. Send the calls one by one.
- **Approval latency.** An approval waits for you, so it is a brake for trades above your limit. It is not meant
  for every trade. Set the per-transaction limit where a trade worth stopping starts.
- **Neighbours on a signer network.** The signer listens on its `signer-net` address only, but Linux accepts a packet
  for any of its local addresses on any interface. A container that joined `signer-egress` could reach 10.254.254.2 by
  routing through the signer's egress address (it needs `NET_ADMIN`, or raw frames). What holds is that nobody else is
  on `signer-egress` (doctor checks it), and the token is the last line.
- **A compromised signer.** `signer-egress` is a full route out: code running inside the signer (a hole in one of its
  dependencies) can send the key anywhere. An egress proxy that lets the signer reach only its RPC host would bound
  that; the recipe does not ship one.
- **The host itself.** Root on the host, a compromised image, or a backup of the `leeway-key` volume in the wrong
  place gives the key away. Back the volume up offline, and fund the wallet with what the bot needs, not your treasury.

## Status

These parts are tested offline in `server/test/sidecar.js`:

- `signer-rpc`;
- `doctor --sidecar`, against recorded `docker inspect` shapes;
- the compose file's structure, by text checks;
- the end-to-end demo, through real `proxy` and `signer-rpc` processes and viem.

The Docker path itself (`docker compose build` and `up`, the healthchecks, `internal` networks on a real daemon,
`doctor --sidecar` against live containers) and a live Base Sepolia run with a Telegram bot have **not** been run
yet. Treat the recipe as a preview until they have.
