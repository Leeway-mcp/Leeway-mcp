# From the demo to production

For a trading or DeFi bot that runs on a server, on an EVM chain, with a key you control.

`npx -y leeway-mcp try` runs on a throwaway folder with its own owner key, no network and no funds. A bot with real
money needs five things that the demo sets up or skips for you. Do them in this order:

1. [An owner key that only you hold](#1-owner-key)
2. [Limits that fit the bot](#2-limits)
3. [Telegram for approvals](#3-telegram)
4. [The key behind Leeway, away from the bot](#4-isolate-put-the-key-behind-leeway)
5. [A stop you have tested](#5-stop)

Each step is short and links the guide with the details. Versions: `leeway-mcp` 1.9.1 is the latest on npm. A step
marked **from 1.14.0** is built on this branch and is not on npm yet; until it is, run it from a checkout.

| Step | On npm today (1.9.1) | From 1.14.0 |
|---|---|---|
| 1. Owner key | `owner-key init`, `setup`, the `LEEWAY_OWNER_PUBKEY` pin | |
| 2. Limits | per-transaction, daily and hard cap, velocity, allowlists, policy files | trading limits and the `trading` template |
| 3. Telegram | approvals with the simulated transaction, `/stop` | |
| 4. Isolate | the firewall in Docker on an internal network ([ISOLATION.md](ISOLATION.md#1b-the-firewall-in-docker-proxy-port-8545)) | the sidecar that holds the key, `doctor --sidecar` |
| 5. Stop | `leeway-mcp stop`, `resume`, the circuit breaker, `watch` | the daily loss stop |

## 0. Rehearse offline

```bash
npx -y leeway-mcp try                          # the policy engine on a scripted agent (from 1.2.0)
npx -y leeway-mcp try --scenario injection     # a trading bot behind the firewall vs a poisoned feed (from 1.14.0)
npx -y leeway-mcp try --scenario drain         # a looping drain, held by the daily budget, ended by stop (from 1.14.0)
node examples/trading-bot-sidecar/demo-offline.mjs   # the sidecar as local processes: capped, held then approved, stopped (from a checkout)
```

What each run shows and what it does not: [TRY.md](TRY.md), [TRY_SCENARIOS.md](TRY_SCENARIOS.md),
[the example's README](../examples/trading-bot-sidecar/README.md).

## 1. Owner key

The owner key is how Leeway tells you apart from the bot. Whoever creates and pins it is the owner, so create it
yourself, on a machine the bot does not run on, before the bot has a shell anywhere near Leeway:

```bash
LEEWAY_OWNER_KEY_FILE=~/leeway-owner/owner-key.json npx -y leeway-mcp owner-key init   # asks for a passphrase, prints the public key
```

Put the printed public key in the firewall's environment as `LEEWAY_OWNER_PUBKEY` (`firewall.env` in the sidecar,
`leeway.env` in `deploy/docker`). The server needs only the public key; the encrypted private key
does not have to be on the server at all. With it, CLI approvals and `resume` need your passphrase, and an unsigned
approval or grant is ignored. Telegram presses count only from the owner chat.

- Where to keep the private key, per layout (another machine, Docker, systemd):
  [ISOLATION.md, the owner key](ISOLATION.md#the-owner-key-where-the-private-key-lives).
- A key that appears after Leeway has already started, with nothing to confirm it, is unconfirmed: it can approve and
  tighten but not loosen ([AGENT_PROOF.md](AGENT_PROOF.md#unconfirmed-owner-keys-190), 1.9.0).
- On a desktop with an MCP client, `npx -y leeway-mcp setup` does this step and pins the key in the client configs
  (from 1.9.0; [README, setup wizard](../README.md#setup-wizard)).

## 2. Limits

Start on a testnet (`LEEWAY_EXECUTION_CHAINS=base-sepolia`). A mainnet is a setting you add yourself, after the owner
key is pinned.

| Setting | What it does for a bot |
|---|---|
| `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_DAILY_LIMIT_USD` | Above either, the transaction waits for you |
| `LEEWAY_HARD_CAP_USD` | No single transaction above it goes through, approved or not |
| `LEEWAY_REQUIRE_APPROVAL` | `true` (the default) asks you for every spend above the micro allowance. A bot that should trade on its own under the per-transaction limit sets `false`, as the sidecar recipe does |
| `LEEWAY_MAX_TX_PER_HOUR` | Velocity: more transactions than this in an hour wait for you (default 20) |
| `LEEWAY_CONTRACT_ALLOWLIST` | The routers, pools and tokens the bot may call. Calldata to any other contract waits for you (`LEEWAY_STRICT_CONTRACT_CALLS`, on by default) |
| `LEEWAY_ALLOWLIST` | If set, only these recipients may receive more than a priced payment within the micro allowance. With `LEEWAY_MICRO_ALLOWANCE_USD=0`, value to any other address is refused at any amount |

Every setting and its default: the Configuration table in [the README's security model](../README.md#security-model). Rules a team can review like code,
with fixtures for CI: [POLICY.md](POLICY.md). A config file can only tighten what the environment sets.

**Trading limits (from 1.14.0):** a router and pool allowlist, a USD cap per token in one trade, a loss cap per trade
and a daily loss stop. `leeway-mcp template apply trading` sets them with the limits above, then replace the router
and token lists with your bot's: [TRADING_LIMITS.md](TRADING_LIMITS.md).

Check what you set with `leeway-mcp doctor` (exit 1 when something is broken, so it works in cron or CI). For a policy
file, `leeway-mcp policy test <dir>` runs fixture cases against it (exit 1 on a mismatch).

## 3. Telegram

Create a bot with [@BotFather](https://t.me/BotFather), open a chat with it, and set two values in the firewall's
environment:

```bash
LEEWAY_TELEGRAM_BOT_TOKEN=<from @BotFather>
LEEWAY_TELEGRAM_CHAT_ID=<your chat with the bot>
```

A held transaction comes back to the bot as JSON-RPC error `-32040` with `data.approval_id`. Telegram shows you the
simulated transaction with Approve and Deny. The approval is bound to a hash of the exact request, expires in 15
minutes and works once: the bot sends the same request again, and it goes through. `doctor` has an `approval channel`
row that says whether the channel works.

- An approval is a brake for transactions above your limits, not for every trade. Set the per-transaction limit where
  a trade worth stopping starts. Fewer taps for routine payments: [APPROVAL_PATTERN.md](APPROVAL_PATTERN.md).
- Slack, Discord, email and decision links: [APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md). Why Telegram fits an
  isolated server best: [ISOLATION.md, owner channels](ISOLATION.md#owner-channels-telegram-slack-discord-email).

## 4. Isolate: put the key behind Leeway

The firewall decides only what goes through it. While the bot holds its own key, it can sign and send through any
other RPC, and the firewall never sees it ([threat model L2 and L18](THREAT_MODEL.md#5-known-limitations)). This is the
step that turns the limits into a lock.

**From 1.14.0, the sidecar.** Leeway's signer holds the key in a volume nothing else mounts. The bot sits on an
internal network with the firewall as its only other container, so its one way to the chain is the firewall. On the
Docker host, `leeway-mcp doctor --sidecar` prints `LOCKED`, or what is missing. Three steps:
[SIDECAR.md](SIDECAR.md). It is tested offline; treat it as a preview until its Docker path has run live
([status](SIDECAR.md#status)).

**On 1.9.1 today.** Run the firewall in Docker with the bot on an internal network whose only route out is the
firewall ([ISOLATION.md, the firewall in Docker](ISOLATION.md#1b-the-firewall-in-docker-proxy-port-8545)). Then either
the upstream holds the key and signs (`eth_sendTransaction`), or the bot signs raw transactions that can reach the
chain only through the firewall. In the second case the key is still in the bot: if it leaks from the container,
anyone can sign with it elsewhere.

Either way:

- Start the bot on a new key and retire the old one, which the bot has seen. Fund the new one with what the bot needs,
  not your treasury.
- Keep the firewall's env file, the signer's env file and the Docker socket out of the bot's reach. Whoever can use
  Docker on the host can read the key: [SIDECAR.md, what it does not protect](SIDECAR.md#what-it-does-not-protect).
- An agent in Claude, Cursor or another MCP client on your own machine uses `leeway-mcp isolate` instead (1.9.0,
  [ISOLATE.md](ISOLATE.md)).

## 5. Stop

```bash
leeway-mcp stop --reason "bot misbehaving"   # anyone may stop: no passphrase. Or /stop in the Telegram owner chat
leeway-mcp stop --status                     # exit codes for scripts: STOP.md
leeway-mcp resume                            # owner only: your passphrase
```

After a stop, every send and signature through the firewall is refused (`-32041`, "spending is stopped") until you
resume. In the sidecar the same commands run as `docker compose run --rm leeway stop`, and `resume` runs in the
on-demand `owner` service with your key: [SIDECAR.md](SIDECAR.md#3-approve-over-the-limit-stop-with-one-command). All
from 1.9.0: [STOP.md](STOP.md).

- **Let Leeway pull it:** `LEEWAY_BREAKER=on` stops spending by itself when money leaves fast, payments keep failing,
  new payees pile up or the bot keeps being refused, and tells you. Only you resume ([BREAKER.md](BREAKER.md)). From
  1.14.0 the daily loss stop of the trading limits pulls the same switch.
- **Watch it:** `leeway-mcp watch` shows every decision live ([WATCH.md](WATCH.md)).
- **Test it:** stop and resume once on the testnet before real funds, and check that the bot handles `-32041` and
  `-32040` without a tight retry loop.

## Before real funds

- [ ] The owner key is yours, created away from the bot, and its public key is pinned (`LEEWAY_OWNER_PUBKEY`).
- [ ] Limits and the contract allowlist fit the bot; `doctor` exits 0.
- [ ] A held transaction reached your Telegram and was approved there.
- [ ] The bot holds no key, and its only route to the chain is the firewall (`doctor --sidecar` says `LOCKED`, from
      1.14.0).
- [ ] You stopped and resumed once, on the testnet.
- [ ] The wallet holds only what the bot needs; the old key is retired.

What Leeway still does not protect, with every known limit: [THREAT_MODEL.md](THREAT_MODEL.md#5-known-limitations).
