# Running Leeway isolated from the agent

_The image workflow ([`.github/workflows/docker-image.yml`](../.github/workflows/docker-image.yml): linux/amd64 +
linux/arm64 to `ghcr.io/leeway-mcp/leeway-mcp:<version>`, on a `v*` tag) is in place. Before you run an image from GHCR,
verify its build attestation yourself: `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:<version> --owner Leeway-mcp` (the maintainers have not run
this check for you; if it does not verify, do not run the image). Or build it yourself from this checkout:
`docker compose build` in `deploy/docker/`, or `docker build -t leeway-mcp server/`._

Leeway's limits, approvals and ledger are enforced by the Leeway server process. They hold against anything that talks
to Leeway **through MCP** (or through the firewall's JSON-RPC port). They do not hold against a program that can act
**as the same operating-system user** that runs Leeway, because that program can read and change Leeway's files and
configuration directly. This guide shows how to put the server behind an OS boundary the agent cannot cross:

1. [Docker](#1-docker) (Linux, macOS, Windows): the easy default.
2. [A separate OS user with systemd](#2-separate-os-user-with-systemd-linux) (Linux servers).
3. [A separate user with launchd](#3-macos-without-docker-launchd) (macOS without Docker).

`leeway-mcp isolate` sets up 1a or 2 in one command and points your MCP client at it: [ISOLATE.md](ISOLATE.md).

Then: [the owner key](#the-owner-key-where-the-private-key-lives), [owner channels](#owner-channels-telegram-slack-discord-email),
[operations](#operations-ports-health-backups-upgrades), [checking your setup](#check-your-setup) and an honest
[residual-risk section](#what-isolation-does-not-solve).

## Why isolation matters

Many agents are not only MCP clients. A coding agent (Claude Code, Cursor's agent, Codex, an autonomous agent with a
shell tool) can run commands and edit files on your machine. If Leeway runs as **your** user, and the agent's shell
also runs as **your** user, then the agent can, without using any Leeway tool:

- read the agent wallet key (`~/.leeway-mcp/agent-key.json` or `LEEWAY_AGENT_KEY`) and spend the whole wallet
  without any policy;
- raise `LEEWAY_DAILY_LIMIT_USD`, point `LEEWAY_POLICY_FILE` elsewhere or turn off `LEEWAY_REQUIRE_APPROVAL` in your
  MCP client config and restart the server (`config.env` can only tighten, but the client config is a file too);
- rewrite the ledger (`ledger.jsonl`) to reset today's spend (rewind detection catches a ledger that goes backwards
  while the server runs, not a consistent rebuild: L3);
- edit the pending-spend journal (`ledger.pending.jsonl`, next to the ledger, not hashed: spends recorded while the
  ledger lock was busy). Removing a line there drops a spend from the limits until it reaches the ledger (since 1.5.2 each line also leaves
  an id marker, so a deleted line stops spending, but the marker folder belongs to this user too); a line that
  cannot be read stops spending, and a journalled spend keeps an owner approval only when `approvals.json` shows it
  used, but `approvals.json` is a file this user can edit too;
- read the Telegram bot token and forge the server's Telegram attestation, or read the decision-link secret and mint a
  decision link;
- without an owner key: approve its own requests and grant itself room. Before 1.3.0 that took one command
  (`leeway-mcp grant uniswap 50 2`, reported in a public field test of 1.0.3 where the agent was also its own owner); since
  1.3.0 those commands refuse without an owner key and unsigned records count for nothing, but the agent can still set
  the `LEEWAY_UNKEYED_OWNER` opt-out in your MCP client config and restart the server, or create the owner key itself
  if you have not (whoever creates it first is the owner; a pseudo-terminal passes the terminal-only prompt).

So there are two real boundaries, and they do different jobs:

- **The owner passphrase** (an owner key a human created, whose passphrase the agent does not know) stops forged
  approvals, grants and sessions. It does **not** bound what an agent running as the server's OS user can spend: that
  agent can still read the agent wallet key and sign without Leeway, read the Telegram bot token, or rewrite Leeway's
  files and settings.
- **An OS boundary** (this guide) is what bounds total spend against such an agent: it cannot read the wallet key, the
  state or the settings, and reaches Leeway only through MCP.

For real money and an agent with a shell, use both: the OS boundary for the caps, the owner key and the Telegram owner
chat for the decisions. A terminal check is neither. [AGENT_PROOF.md](AGENT_PROOF.md) is the exact setup, including
the case where the agent is its own owner.

Since 1.5.2 Leeway also makes the same-user attacks above loud, as defense in depth (not a boundary): the owner
settings are anchored at the first start, and a loosening (higher limits, the opt-out, a new or swapped owner key, another
Telegram bot or chat) is held until the anchored owner key or Telegram owner chat confirms it, with a WARNING, a ledger
entry and a failing `doctor`. A ledger truncated together with its head marker is caught by a copy of the head kept
outside the state folder, and a deleted pending-journal line by its id marker. An agent that rewrites all of these
(they are its own user's files) still is not stopped: [AGENT_PROOF.md](AGENT_PROOF.md#what-152-adds-on-a-shared-machine).

The [owner key](#the-owner-key-where-the-private-key-lives) closes self-approval, but not the others. This is
limitation **L2** in the [threat model](THREAT_MODEL.md#5-known-limitations). The fix is to run Leeway where the
agent's user cannot read or write: in a container, as another OS user, or on another machine.

**What you are aiming for:** the agent reaches Leeway only through MCP (stdio pipe or HTTP with its agent token) or the
firewall port (with its client token). It cannot read Leeway's state, cannot edit Leeway's configuration, and has no
owner credential (owner token, owner key, Telegram, Slack, Discord or mail account, decision-link secret).

## 1. Docker

The image built from [`server/Dockerfile`](../server/Dockerfile):

- **Node.js 24 on Alpine, pinned by digest** (`node:24.23.0-alpine3.24@sha256:da569d43…`, a multi-arch index for
  `linux/amd64` and `linux/arm64`; Dependabot proposes updates); npm, npx, yarn and corepack are removed from the
  runtime stage, so nothing can be installed at run time;
- production dependencies only, from the lockfile (`npm ci --omit=dev --ignore-scripts`) in a separate build stage;
- runs as the non-root user and group **65532**, works with a **read-only root filesystem**;
- keeps every state file in **one volume, `/data`** (mode 700): agent key, ledger (with its head marker and its
  pending-spend journal `ledger.pending.jsonl`), approvals, grants, budget sessions, intent mandates, radar state and
  queue, the radar pause, the decision-link secret;
- contains **no secret**: the image environment holds only state paths, the bind address (`0.0.0.0` inside the
  container) and the port; tokens, keys, channels and limits come from an env file at run time;
- `HEALTHCHECK` runs **`leeway-mcp doctor --health`**: the doctor checks that need no network (configuration, owner
  key, ledger hash chain and rewind, approvals store, policy file, isolation signals) and, in HTTP mode, the server's
  own `GET /health`. It prints only problems, so `docker inspect` shows why a container is unhealthy;
- ports: **3333** (MCP over HTTP, the owner dashboard, the admin endpoint and `/decide` for decision links) and
  **8545** (Leeway Firewall, `proxy`).

The tag workflow (see [MAINTAINERS.md](MAINTAINERS.md) 2b) is set up to publish it as `ghcr.io/leeway-mcp/leeway-mcp:<version>`
and `:latest` for linux/amd64 and linux/arm64, with a SLSA provenance attestation and an SBOM attached to the image and
a GitHub build attestation for its digest (`gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:<version> --owner Leeway-mcp`).
The 1.0.0 run failed its smoke test and pushed nothing. Before you run an image from GHCR, verify it with the command
above; if it does not verify, do not run it, and build it yourself (above).

> **The one rule:** Docker isolates Leeway from the agent only if the agent **cannot use Docker**. Anyone who can run
> `docker` commands (a member of the `docker` group, or your user on Docker Desktop) can open a shell next to the
> container, read the volume and change the config. So the agent must not run as a user that can reach the Docker
> daemon, and the Docker socket must never be mounted into the agent's (or Leeway's) container.

### 1a. HTTP: the agent connects over the network (recommended)

Use [`deploy/docker/docker-compose.yml`](../deploy/docker/docker-compose.yml) (Docker Compose 2.24 or newer):

```bash
cd deploy/docker
cp leeway.env.example leeway.env && chmod 600 leeway.env   # owner config: tokens, limits, owner public key, channels
cp agent.env.example agent.env && chmod 600 agent.env      # the agent's token, nothing else
cp firewall.env.example firewall.env && chmod 600 firewall.env   # only with the firewall profile: its limits, upstream, client tokens
openssl rand -hex 24                                       # paste as LEEWAY_HTTP_TOKEN (both files)
openssl rand -hex 24                                       # paste as LEEWAY_ADMIN_TOKEN (leeway.env only)
docker compose build
docker compose up -d leeway
docker compose run --rm leeway init-wallet                 # agent wallet, stored in the volume
docker compose run --rm leeway doctor
```

What the compose file does:

| Setting | Why |
|---|---|
| `read_only: true`, `tmpfs: /tmp` | Nothing in the image can be changed at run time; only `/data` and a small `/tmp` are writable |
| `cap_drop: [ALL]`, `no-new-privileges:true`, `user: 65532:65532` | No Linux capabilities, no privilege gain through setuid binaries, never root |
| `deploy.resources.limits` (1 CPU, 512 MB, 128 pids), `ulimits`, log rotation | A runaway process cannot take the host down |
| named volume `leeway-data:/data` | The only persistent state, shared by the server, the firewall and the owner CLI |
| `ports: 127.0.0.1:3333:3333` (and `127.0.0.1:8545:8545` for the firewall) | MCP, the dashboard, the admin endpoint, `/decide` and the firewall are reachable from this host only. Put a TLS proxy in front before exposing anything |
| `env_file: leeway.env` (mode 600) | Limits, owner token, channel credentials and owner public key, outside the image and outside the agent |
| `env_file: firewall.env` (mode 600, firewall profile) | The firewall container reads only its own minimal file: limits (keep them equal to `leeway.env`), the upstream, client tokens and the approval channel. No admin, agent or signer secret reaches it |
| network `agent-net` (`internal: true`) | An agent container on this network reaches `http://leeway:3333/mcp` (and `http://firewall:8545`) and nothing else directly. Through Leeway it can still make GET requests to public https URLs, by design: `x402_quote` and `x402_pay` fetch the merchant URL the agent names. They refuse anything that is not a public https address (this host, the other containers, private networks and cloud metadata included; THREAT_MODEL S49) |
| network `egress` | Leeway's own outbound access: RPCs, price and risk APIs, Telegram, Slack, Discord, SMTP, and the public https x402 merchants the agent names |

The example `agent` service (profile `agent-example`) shows what an agent container gets: the agent token and the URL
from `agent.env`. It gets **no** owner token, Telegram or channel credential, `/data` volume, owner key or Docker
socket. Replace its image with your agent, or delete it if your agent runs elsewhere.

Clients that speak Streamable HTTP connect directly, for example Claude Code:

```bash
claude mcp add --transport http leeway http://127.0.0.1:3333/mcp --header "Authorization: Bearer <agent token>"
```

**Set `LEEWAY_HTTP_ALLOWED_HOSTS` in `leeway.env`** (from 1.14.0). Inside the container Leeway binds `0.0.0.0`, where
it cannot tell which names are this machine, so it checks the `Host` header of `/mcp` requests only against that list;
unset, any Host passes there (the `Origin` check still refuses web pages). List the names your clients use, for this
compose file `LEEWAY_HTTP_ALLOWED_HOSTS=leeway:3333,localhost:3333,127.0.0.1:3333`. Then a DNS-rebinding page that
reaches the published port on `127.0.0.1` is refused too. Behind a TLS proxy or a tunnel, add the name it passes
([PAY-FROM-CODE.md](PAY-FROM-CODE.md#behind-a-reverse-proxy-or-a-tunnel)); the first 403 in the container's log names
the Host it received.

Multi-agent mode works the same way: register agents with the owner container
(`docker compose --profile owner run --rm owner agents add research`), set `LEEWAY_AGENTS_FILE=/data/.leeway-mcp/agents.json`
in `leeway.env` (environment only), remove `LEEWAY_HTTP_TOKEN`, and give each agent container its own token.

Keep `leeway.env` where the agent cannot write it. On a shared machine: owned by root or by the owner's account,
mode 600, outside any folder the agent can edit.

### 1b. The firewall in Docker (`proxy`, port 8545)

[Leeway Firewall](FIREWALL.md) puts the same policy, simulation, approvals and ledger in front of a wallet or agent
framework that sends JSON-RPC. The compose profile `firewall` runs it next to the server, with the same volume:

```bash
# in leeway.env (environment only): the RPC it forwards to, and one token per client (16+ chars each)
LEEWAY_PROXY_UPSTREAM=https://sepolia.base.org
LEEWAY_PROXY_CLIENT_TOKENS=wallet=<openssl rand -hex 24>

docker compose --profile firewall up -d firewall
```

Inside the container it binds `0.0.0.0:8545` (`LEEWAY_PROXY_HOST`), which the firewall refuses without client tokens;
the host publishes it on `127.0.0.1:8545` only, and an agent container on `agent-net` reaches `http://firewall:8545`.
Its health check is `doctor --health --probe http://127.0.0.1:8545/health`. The firewall protects only traffic that
goes through it (threat model L18): put the agent's key behind it (the upstream signs) or give the agent container no
other route out.

Give the firewall the same Telegram bot and owner chat as `leeway.env`: they are part of the owner settings. A
different bot or chat is a held owner change: the firewall then turns its Telegram off (it neither announces nor polls)
and warns at every start. With the same bot both containers poll it, and Telegram does not share the presses between
them: it answers the older poll with `409 Conflict`. Since 1.5.2 a poller that gets a `409` waits 30 s before it polls
again, so only one container polls at a time (they may take turns); a press is decided by whichever receives it, from
`/data`. To avoid two pollers, decide firewall requests with decision links (served by `leeway` on port 3333).

### 1c. stdio: desktop clients start the container

Claude Desktop, Cursor and other stdio clients can launch the container for each session with `docker run -i --rm`.
Create an env file for this mode (the same keys as `leeway.env.example`, but without `LEEWAY_HTTP_TOKEN` and
`LEEWAY_ADMIN_TOKEN`), protect it with `chmod 600`, then:

`claude_desktop_config.json` (Claude Desktop) or `.cursor/mcp.json` (Cursor):

```json
{
  "mcpServers": {
    "leeway": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        "--memory", "512m", "--pids-limit", "128",
        "--no-healthcheck",
        "-v", "leeway-data:/data",
        "--env-file", "/ABSOLUTE/PATH/TO/leeway-stdio.env",
        "leeway-mcp"
      ]
    }
  }
}
```

Notes:

- Do not put limits or tokens in the client config's `"env"` block: the client config is a file in your home folder,
  and an agent that can edit it can raise your limits.
- `leeway-data` is a named Docker volume. On Docker Desktop (macOS, Windows) it lives inside Docker's VM, not in your
  home folder, so file tools that work on your home folder cannot read it.
- Run `init-wallet` once with the same volume:
  `docker run --rm -it --read-only --cap-drop ALL -v leeway-data:/data leeway-mcp init-wallet`
- Decision links from a stdio container need a listener: `LEEWAY_DECISION_PORT=3334`, `LEEWAY_DECISION_HOST=0.0.0.0`
  (inside the container) and `-p 127.0.0.1:3334:3334`, or run the HTTP container (1a), which serves `/decide`.
- With Docker, the MCP Apps card's "Open decision page" button (SDK only, not yet run in a real client) and the elicitation prompt (previews) need an https
  `LEEWAY_DECISION_BASE_URL`. On a plain-http loopback base URL they are off inside a container: the check that the
  page is Leeway's would run in the container's own network, not on the port your browser opens, and a listener bound
  to `0.0.0.0` answers no such check. The Slack, Discord and email links above work as before.
- Do not run a stdio container and the HTTP container with the same Telegram bot at the same time unless both share
  the volume (see 1b).
- **What this protects against:** an MCP client without a shell tool (plain Claude Desktop chat) and agents whose file
  tools are limited to a project folder. **What it does not:** a coding agent with a shell as your user on a machine
  where your user can run `docker`. For that case use 1a with the agent in its own container (no Docker socket), or
  run the agent as a separate user, or put Leeway on another machine.

### Owner decisions with Docker

- **Telegram** (recommended): set `LEEWAY_TELEGRAM_BOT_TOKEN` and `LEEWAY_TELEGRAM_CHAT_ID` in `leeway.env`. You
  approve from your phone; nobody needs a shell in the container.
- **Without an owner key** the server refuses CLI approvals, grants and sessions (1.3.0): approve from Telegram, or
  create an owner key (below). If the agent truly cannot reach this host's Docker daemon, the container is the
  boundary and you may set `LEEWAY_UNKEYED_OWNER=agent-can-approve` in `leeway.env` instead, for testnets only: the
  server then warns at every start, `doctor` flags it, and since 1.5.2 the server refuses to start with the opt-out
  when execution is on for a chain that is not a testnet. Set it from the first start: set later, it is an owner change
  that stays held ([AGENT_PROOF.md](AGENT_PROOF.md)).
- **Slack, Discord or email with decision links**: create the link secret once with
  `docker compose --profile owner run --rm owner decision-secret init` (it lands in `/data/decision-link.key`, readable
  only by the server user), set the channel and `LEEWAY_DECISION_BASE_URL` in `leeway.env`, and open links on
  `http://127.0.0.1:3333` (this host) or your https proxy. See [APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md).
- **CLI**: a short-lived owner container with the same image and volume, with the encrypted owner key mounted
  read-only and no network:

  ```bash
  docker compose --profile owner run --rm owner approvals
  docker compose --profile owner run --rm owner approve 3F2A9C41D07B6E58   # asks for the owner passphrase
  docker compose --profile owner run --rm owner grant api.example.com 20 4
  ```

  The key folder is `LEEWAY_OWNER_KEY_DIR` (default `/etc/leeway-owner`, see below). The server container never sees it.

## 2. Separate OS user with systemd (Linux)

[`deploy/systemd/leeway.service`](../deploy/systemd/leeway.service) runs Leeway in HTTP mode as a dedicated `leeway`
user; [`leeway-firewall.service`](../deploy/systemd/leeway-firewall.service) runs the firewall next to it with the same
user, config and state. A dedicated user (rather than `DynamicUser=`) is used so the owner CLI can run as the same
user with `sudo -u leeway`.

```bash
sudo useradd --system --home-dir /var/lib/leeway --shell /usr/sbin/nologin leeway
sudo git clone https://github.com/Leeway-mcp/Leeway-mcp.git /opt/leeway-mcp
sudo sh -c 'cd /opt/leeway-mcp/server && npm ci --omit=dev'
sudo install -d -m 750 -o root -g leeway /etc/leeway
sudo install -m 640 -o root -g leeway /opt/leeway-mcp/deploy/docker/leeway.env.example /etc/leeway/leeway.env
sudoedit /etc/leeway/leeway.env
sudo cp /opt/leeway-mcp/deploy/systemd/leeway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now leeway
sudo install -m 755 /opt/leeway-mcp/deploy/systemd/leeway-owner /usr/local/bin/leeway-owner
leeway-owner init-wallet && leeway-owner doctor
# optional: the firewall on 127.0.0.1:8545 (set LEEWAY_PROXY_UPSTREAM in /etc/leeway/leeway.env first)
sudo cp /opt/leeway-mcp/deploy/systemd/leeway-firewall.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now leeway-firewall
```

The units keep all state in `/var/lib/leeway` (`StateDirectory=`, mode 700) and set the `LEEWAY_*` paths there
(sessions, intents and the decision-link secret included). Hardening: `NoNewPrivileges=yes`, `ProtectSystem=strict`
with `ReadWritePaths=/var/lib/leeway`, `ProtectHome=yes`, `PrivateTmp=yes`, `PrivateDevices=yes`, the `Protect*`
kernel options, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `RestrictNamespaces=yes`, an empty
`CapabilityBoundingSet=`, `SystemCallFilter=@system-service`, `UMask=0077`, plus memory and task limits.
`MemoryDenyWriteExecute=` is not set because Node.js's JIT needs it off. Check the result with
`systemd-analyze security leeway`. The server listens on `127.0.0.1:3333` (MCP, dashboard, `/decide`), the firewall
on `127.0.0.1:8545`.

For this to be a boundary:

- the agent runs as a **different** user, not in the `leeway` group, **without sudo**, and unable to write
  `/etc/leeway`, `/opt/leeway-mcp` or the unit files;
- the agent connects to `http://127.0.0.1:3333/mcp` with the agent token only (or to the firewall with its client
  token);
- you (the owner) use `leeway-owner <command>` (it runs `sudo -u leeway` with the service's config), Telegram, or
  decision links.

## 3. macOS without Docker (launchd)

Docker Desktop with setup 1 is the simplest option on a Mac. Without Docker:

1. Create a second standard user (System Settings → Users & Groups), for example `leeway`. Do not make it an
   administrator.
2. Install Leeway somewhere that user owns and your user cannot write, and keep state in its home (for example
   `/Users/leeway/.leeway-mcp`, mode 700).
3. Run it as that user from a LaunchDaemon (`/Library/LaunchDaemons/icu.leeway.mcp.plist`, owned by root) with
   `UserName` set to `leeway`, `ProgramArguments` set to
   `/usr/local/bin/node /Users/leeway/leeway-mcp/server/src/index.js http --host 127.0.0.1 --port 3333`, the tokens
   and limits in `EnvironmentVariables`, and `RunAtLoad` / `KeepAlive` set to true. The plist is readable by everyone,
   so give it mode 600 (`sudo chmod 600`), owned by root. A second plist with `proxy --host 127.0.0.1 --port 8545`
   runs the firewall.
4. Point the agent (running as your normal user) at `http://127.0.0.1:3333/mcp` with the agent token.
5. Approve with Telegram, decision links, or `sudo -u leeway env … node …/index.js approve <id>`.

macOS has no equivalent of the systemd sandbox options; the user boundary is what protects Leeway here.

## The owner key: where the private key lives

Create it yourself, before any agent has a shell on the machine: whoever creates the owner key first is the owner, and
the passphrase prompt's terminal check does not stop an agent (a few lines of Python `pty` pass it). What stops the agent
is that it does not know your passphrase. Pin the public key (`LEEWAY_OWNER_PUBKEY`) so a replaced key file is not
trusted.

`leeway-mcp owner-key init` creates an Ed25519 key pair; the private key is encrypted with your passphrase. With an
owner key, approvals, grants, budget sessions, intent mandates and registry entries count only when signed with it
(CLI, passphrase typed on a terminal; or a decision link confirmed with the passphrase) or pressed in the Telegram owner
chat. **The server only needs the public key.** Set it as `LEEWAY_OWNER_PUBKEY` in the server's env file; the encrypted
private key does not have to be on the server at all.

Create it where the agent does not run, then copy the printed public key into the server config:

- **On another machine** (your laptop, if the agent runs on a server):
  `LEEWAY_OWNER_KEY_FILE=~/leeway-owner/owner-key.json npx leeway-mcp owner-key init`
- **Docker on Linux**, in a folder only root and the container user can read:

  ```bash
  sudo install -d -m 700 -o 65532 -g 65532 /etc/leeway-owner
  sudo docker run --rm -it --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --network none -v /etc/leeway-owner:/run/leeway-owner leeway-mcp owner-key init
  ```

  The image reads and writes the owner key at `/run/leeway-owner/owner-key.json`. Only the `owner` compose profile
  mounts that folder (read-only); the server container never does. Approving from a decision link with the passphrase
  needs the key file where the server runs, so in this layout approve from Telegram or the owner container; a link can
  still deny.
- **Docker Desktop (macOS, Windows)**: use a folder in your home, for example `~/.leeway-owner`, and set
  `LEEWAY_OWNER_KEY_DIR` to it for the `owner` profile. Docker Desktop does not enforce Linux file ownership on bind
  mounts, so any process running as your user can read that encrypted file; it still needs your passphrase. Prefer
  Telegram plus an offline copy of the key in that case.
- **systemd**: create it on another machine, or as root on the server
  (`sudo LEEWAY_OWNER_KEY_FILE=/etc/leeway/owner-key.json node /opt/leeway-mcp/server/src/index.js owner-key init`,
  then `sudo chown root:leeway /etc/leeway/owner-key.json && sudo chmod 640 /etc/leeway/owner-key.json`) so
  `leeway-owner approve` can use it.

If you approve only from Telegram, keep the private key offline (a USB stick, a password manager) and use it only for
CLI decisions and grants when you need them.

## Owner channels: Telegram, Slack, Discord, email

Telegram fits isolation best: the server, wherever it runs, polls Telegram and accepts button presses from the one
configured chat. You need no shell, no owner token and no private key near the agent. With an owner key configured,
the server records a Telegram attestation keyed off the bot token; an agent that cannot read the server's environment
cannot forge one. The rest of the Telegram trust model is in [THREAT_MODEL.md](THREAT_MODEL.md) L6.

Slack, Discord and email decide through decision links ([APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)). Their
credentials and the decision base URL are environment-only, and the decision-link secret must live where only the
server's user can read it (`/data` in Docker, `/var/lib/leeway` with systemd): an agent that can read it could mint
links (without an owner key, approve after typing the page's code). Outbound webhook URLs must be https on public
hosts (SSRF guard): a webhook pointing at another container needs a public name and TLS, or the environment-only
`LEEWAY_WEBHOOK_ALLOW_LOOPBACK=on` for a receiver on loopback.

Keep every channel credential only in the server's env file.

## Operations: ports, health, backups, upgrades

| | Docker | systemd |
|---|---|---|
| MCP over HTTP, owner dashboard (`/dashboard`, owner token), admin endpoint, `/decide` | `127.0.0.1:3333` | `127.0.0.1:3333` |
| Leeway Firewall (JSON-RPC, client tokens off loopback) | `127.0.0.1:8545` (profile `firewall`) | `127.0.0.1:8545` (`leeway-firewall.service`) |
| Health | image `HEALTHCHECK`: `doctor --health` | `leeway-owner doctor --health` (cron or your monitor) |
| Logs (no tokens, keys, webhook paths or link tokens are logged) | `docker compose logs leeway` (rotated: 3 × 10 MB) | `journalctl -u leeway -u leeway-firewall` |
| Full check (RPC, Telegram, on-chain limits too) | `docker compose run --rm leeway doctor` | `leeway-owner doctor` |
| State to back up | volume `leeway-data` | `/var/lib/leeway` |

- **Spend radar** alerts and the daily digest go to every configured owner channel (`LEEWAY_RADAR`,
  `LEEWAY_RADAR_DIGEST_UTC_HOUR`, [RADAR.md](RADAR.md)); the dashboard's radar page is `/dashboard/radar`.
- **Backups.** The ledger is the single-use record of approvals and the base of every limit. Back up the whole state
  directory (the ledger together with `ledger.head.json` and any `ledger.pending.jsonl`) while the server is stopped (or snapshot the volume), and compare the ledger head hash that `doctor`
  prints. Restoring an older ledger into a running setup reads as a rewind and stops approvals until you restart on
  purpose (threat model L3).
- **Upgrades.** Rebuild or pull the new image, then `docker compose up -d` (systemd: `git pull` in `/opt/leeway-mcp`
  as root, `npm ci --omit=dev`, `systemctl restart leeway leeway-firewall`). The volume and env file stay. Read the
  CHANGELOG first: a setting that becomes invalid stops the server (fail closed) and `doctor` names it.
- **Leeway Ops** (the site analytics and tickets service in `deploy/leeway-ops/`, a separate branch) is not part of the
  MCP server and holds none of its secrets; run it on its own host or user.

## Check your setup

Run `doctor` **in the server's own environment**: `docker compose run --rm leeway doctor`, or `leeway-owner doctor`
for systemd. The `isolation` line reports what the process can detect:

- `container: docker (/.dockerenv) · uid 65532 · root filesystem read-only` when it runs in a container (it warns if
  the container runs as root, has a writable root filesystem, or has the Docker socket mounted);
- `running as leeway (uid 998), started via sudo by …: a separate OS user` for the sudo wrapper;
- otherwise a warning: doctor cannot see which user the agent runs as, so it never claims you are isolated when it has
  no signal.
- run as your user next to a [`leeway-mcp isolate`](ISOLATE.md#what-doctor-shows) setup: green when its server answers
  `/health` at the recorded URL and the client entry still points there, a warning naming what is missing otherwise.

These are signals, not proof. Doctor cannot tell whether the agent can reach the Docker daemon or which user it runs
as. That part is up to you.

## What isolation does not solve

Be clear about what remains, even with a correct setup:

- **The Docker daemon and root are above everything.** Whoever is root on the host, or can use the Docker daemon,
  controls Leeway. An agent with that access is not isolated.
- **Same-user agents with Docker access.** The stdio setup (1c) runs the container as your user's Docker client. A
  coding agent with a shell as that user can run `docker` too.
- **The agent can still use every MCP tool.** Isolation removes the side doors; the front door still works. Policy
  limits, the policy file, simulation, approvals and spend radar are what protect you there. Keep limits low.
- **The firewall sees only its own traffic** (L18). An agent with its own key and another route to an RPC is not
  limited by it.
- **The agent key is still a normal key** (L1). Anyone who breaks into the server process or its volume can spend the
  agent wallet. Fund it only with what you are willing to lose; on-chain limits (0.8, opt-in) are the structural fix.
- **The ledger has no external anchor** (L3). Someone with access to `/data` can rewrite it consistently (the head copy
  of 1.5.2 lives outside the state folder only for the default ledger path, and the same user can rewrite it too). Back
  it up and compare the head hash, or publish a signed `ledger export`.
- **Owner credentials are only as safe as where they live.** A Telegram account without 2FA, a Slack channel or
  mailbox others can read (L20), an owner token pasted into a chat, or an owner key file next to the agent undoes the
  separation.
- **HTTP has no built-in TLS** (L7). The compose file publishes on 127.0.0.1 only; anything wider, decision links
  opened from a phone included, needs a TLS reverse proxy.
- **Supply chain.** The image is only as trustworthy as its build. Build it yourself from a tagged commit, or, once
  images are published, verify the provenance attestation
  (`docker buildx imagetools inspect ghcr.io/leeway-mcp/leeway-mcp:<version> --format '{{json .Provenance}}'`).
