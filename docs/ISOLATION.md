# Running Leeway isolated from the agent

Leeway's limits, approvals and ledger are enforced by the Leeway server process. They hold against
anything that talks to Leeway **through MCP**. They do not hold against a program that can act **as
the same operating-system user** that runs Leeway, because that program can read and change
Leeway's files and configuration directly. This guide shows how to put the server behind an OS
boundary the agent cannot cross, in three setups:

1. [Docker](#1-docker) (Linux, macOS, Windows): the easy default.
2. [A separate OS user with systemd](#2-separate-os-user-with-systemd-linux) (Linux servers).
3. [A separate user with launchd](#3-macos-without-docker-launchd) (macOS without Docker).

Then: [the owner key](#the-owner-key-where-the-private-key-lives),
[Telegram approvals](#telegram-approvals), [checking your setup](#check-your-setup) and an honest
[residual-risk section](#what-isolation-does-not-solve).

## Why isolation matters

Many agents are not only MCP clients. A coding agent (Claude Code, Cursor's agent, Codex, an
autonomous agent with a shell tool) can run commands and edit files on your machine. If Leeway runs
as **your** user, and the agent's shell also runs as **your** user, then the agent can, without
using any Leeway tool:

- read the agent wallet key (`~/.leeway-mcp/agent-key.json` or `LEEWAY_AGENT_KEY`) and spend the
  whole wallet without any policy;
- raise `LEEWAY_DAILY_LIMIT_USD` or turn off `LEEWAY_REQUIRE_APPROVAL` in your MCP client config
  and restart the server;
- rewrite the ledger (`ledger.jsonl`) to reset today's spend;
- read the Telegram bot token from the config and forge the server's Telegram attestation;
- without an owner key: approve its own requests with `leeway-mcp approve <id>`.

Since 0.7.2 the [owner key](#the-owner-key-where-the-private-key-lives) closes the last route
(self-approval), but not the others. This is limitation **L2** in the
[threat model](THREAT_MODEL.md#5-known-limitations). The fix is to run Leeway where the agent's
user cannot read or write: in a container, as another OS user, or on another machine.

**What you are aiming for:** the agent can reach Leeway only through MCP (stdio pipe or HTTP with
the agent token). It cannot read Leeway's state, cannot edit Leeway's configuration, and has no
owner credential (owner token, owner key, Telegram account).

## 1. Docker

The image `ghcr.io/leeway-mcp/leeway-mcp:<version>` (built from [`server/Dockerfile`](../server/Dockerfile)):

- distroless Node.js 22 runtime (no shell, no package manager), base images pinned by digest;
- runs as the non-root user **65532**, works with a **read-only root filesystem**;
- keeps every state file (agent key, ledger, approvals, grants) in **one volume, `/data`** (mode 700);
- contains **no secret**: tokens and limits come from an env file at run time;
- `HEALTHCHECK` probes `GET /health` in HTTP mode;
- published from GitHub Releases with a SLSA provenance attestation and an SBOM.

Until the first image is published, or to use your own build: `docker build -t ghcr.io/leeway-mcp/leeway-mcp:0.7.2 server/`
from a checkout (or `docker compose build` in `deploy/docker/`).

> **The one rule:** Docker isolates Leeway from the agent only if the agent **cannot use Docker**.
> Anyone who can run `docker` commands (a member of the `docker` group, or your user on Docker
> Desktop) can open a shell next to the container, read the volume and change the config. So the
> agent must not run as a user that can reach the Docker daemon, and the Docker socket must never be
> mounted into the agent's (or Leeway's) container.

### 1a. HTTP: the agent connects over the network (recommended)

Use [`deploy/docker/docker-compose.yml`](../deploy/docker/docker-compose.yml) (Docker Compose 2.24 or newer):

```bash
cd deploy/docker
cp leeway.env.example leeway.env && chmod 600 leeway.env   # owner config: tokens, limits, owner public key
cp agent.env.example agent.env && chmod 600 agent.env      # the agent's token, nothing else
openssl rand -hex 24                                       # paste as LEEWAY_HTTP_TOKEN (both files)
openssl rand -hex 24                                       # paste as LEEWAY_ADMIN_TOKEN (leeway.env only)
docker compose up -d leeway
docker compose run --rm leeway init-wallet                 # agent wallet, stored in the volume
docker compose run --rm leeway doctor
```

What the compose file does:

| Setting | Why |
|---|---|
| `read_only: true`, `tmpfs: /tmp` | Nothing in the image can be changed at run time; only `/data` and a small `/tmp` are writable |
| `cap_drop: [ALL]`, `no-new-privileges:true`, `user: 65532` | No Linux capabilities, no privilege gain through setuid binaries, never root |
| `deploy.resources.limits` (1 CPU, 512 MB, 128 pids), `ulimits`, log rotation | A runaway process cannot take the host down |
| named volume `leeway-data:/data` | The only persistent state |
| `ports: 127.0.0.1:3333:3333` | The owner dashboard and admin endpoint are reachable from this host only. Put a TLS proxy in front before exposing anything |
| `env_file: leeway.env` (mode 600) | Limits, owner token, Telegram token and owner public key, outside the image and outside the agent |
| network `agent-net` (`internal: true`) | An agent container on this network reaches `http://leeway:3333/mcp` and nothing else |

The example `agent` service (profile `agent-example`) shows what an agent container gets: the agent
token and the URL from `agent.env`. It gets **no** owner token, Telegram token, `/data` volume,
owner key or Docker socket. Replace its image with your agent, or delete it if your agent runs
elsewhere.

Clients that speak Streamable HTTP connect directly, for example Claude Code:

```bash
claude mcp add --transport http leeway http://127.0.0.1:3333/mcp --header "Authorization: Bearer <agent token>"
```

Keep `leeway.env` where the agent cannot write it. On a shared machine: owned by root or by the
owner's account, mode 600, outside any folder the agent can edit.

### 1b. stdio: desktop clients start the container

Claude Desktop, Cursor and other stdio clients can launch the container for each session with
`docker run -i --rm`. Create an env file for this mode (the same keys as `leeway.env.example`, but
without `LEEWAY_HTTP_TOKEN` and `LEEWAY_ADMIN_TOKEN`), protect it with `chmod 600`, then:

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
        "ghcr.io/leeway-mcp/leeway-mcp:0.7.2"
      ]
    }
  }
}
```

Notes:

- Do not put limits or tokens in the client config's `"env"` block: the client config is a file in
  your home folder, and an agent that can edit it can raise your limits.
- `leeway-data` is a named Docker volume. On Docker Desktop (macOS, Windows) it lives inside
  Docker's VM, not in your home folder, so file tools that work on your home folder cannot read it.
- Run `init-wallet` once with the same volume:
  `docker run --rm -it --read-only --cap-drop ALL -v leeway-data:/data ghcr.io/leeway-mcp/leeway-mcp:0.7.2 init-wallet`
- Do not run a stdio container and the HTTP container with the same Telegram bot at the same time:
  Telegram delivers each button press to only one poller.
- **What this protects against:** an MCP client without a shell tool (plain Claude Desktop chat)
  and agents whose file tools are limited to a project folder. **What it does not:** a coding agent
  with a shell as your user on a machine where your user can run `docker`. For that case use 1a with
  the agent in its own container (no Docker socket), or run the agent as a separate user, or put
  Leeway on another machine.

### Owner decisions with Docker

- **Telegram** (recommended): set `LEEWAY_TELEGRAM_BOT_TOKEN` and `LEEWAY_TELEGRAM_CHAT_ID` in
  `leeway.env`. You approve from your phone; nobody needs a shell in the container.
- **CLI**: a short-lived owner container with the same image and volume, with the encrypted owner
  key mounted read-only and no network:

  ```bash
  docker compose --profile owner run --rm owner approvals
  docker compose --profile owner run --rm owner approve 4E9496   # asks for the owner passphrase
  docker compose --profile owner run --rm owner grant api.example.com 20 4
  ```

  The key folder is `LEEWAY_OWNER_KEY_DIR` (default `/etc/leeway-owner`, see below). The server
  container never sees it.

## 2. Separate OS user with systemd (Linux)

[`deploy/systemd/leeway.service`](../deploy/systemd/leeway.service) runs Leeway in HTTP mode as a
dedicated `leeway` user. A dedicated user (rather than `DynamicUser=`) is used so the owner CLI can
run as the same user with `sudo -u leeway`.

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
```

The unit keeps all state in `/var/lib/leeway` (`StateDirectory=`, mode 700) and sets the `LEEWAY_*`
paths there. Hardening: `NoNewPrivileges=yes`, `ProtectSystem=strict` with
`ReadWritePaths=/var/lib/leeway`, `ProtectHome=yes`, `PrivateTmp=yes`, `PrivateDevices=yes`, the
`Protect*` kernel options, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`,
`RestrictNamespaces=yes`, an empty `CapabilityBoundingSet=`, `SystemCallFilter=@system-service`,
`UMask=0077`, plus memory and task limits. `MemoryDenyWriteExecute=` is not set because Node.js's
JIT needs it off. Check the result with `systemd-analyze security leeway`.

For this to be a boundary:

- the agent runs as a **different** user, not in the `leeway` group, **without sudo**, and unable
  to write `/etc/leeway`, `/opt/leeway-mcp` or the unit file;
- the agent connects to `http://127.0.0.1:3333/mcp` with the agent token only;
- you (the owner) use `leeway-owner <command>` (it runs `sudo -u leeway` with the service's config)
  or Telegram.

## 3. macOS without Docker (launchd)

Docker Desktop with setup 1 is the simplest option on a Mac. Without Docker:

1. Create a second standard user (System Settings → Users & Groups), for example `leeway`. Do not
   make it an administrator.
2. Install Leeway somewhere that user owns and your user cannot write, and keep state in its home
   (for example `/Users/leeway/.leeway-mcp`, mode 700).
3. Run it as that user from a LaunchDaemon (`/Library/LaunchDaemons/icu.leeway.mcp.plist`, owned by
   root) with `UserName` set to `leeway`, `ProgramArguments` set to
   `/usr/local/bin/node /Users/leeway/leeway-mcp/server/src/index.js http --host 127.0.0.1 --port 3333`,
   the tokens and limits in `EnvironmentVariables`, and `RunAtLoad` / `KeepAlive` set to true. The
   plist is readable by everyone, so give it mode 600 (`sudo chmod 600`), owned by root.
4. Point the agent (running as your normal user) at `http://127.0.0.1:3333/mcp` with the agent token.
5. Approve with Telegram, or with `sudo -u leeway env … node …/index.js approve <id>`.

macOS has no equivalent of the systemd sandbox options; the user boundary is what protects Leeway here.

## The owner key: where the private key lives

`leeway-mcp owner-key init` creates an Ed25519 key pair; the private key is encrypted with your
passphrase. With an owner key, approvals and grants count only when signed with it (CLI, passphrase
typed on a terminal) or pressed in the Telegram owner chat. **The server only needs the public
key.** Set it as `LEEWAY_OWNER_PUBKEY` in the server's env file; the encrypted private key does not
have to be on the server at all.

Create it where the agent does not run, then copy the printed public key into the server config:

- **On another machine** (your laptop, if the agent runs on a server):
  `LEEWAY_OWNER_KEY_FILE=~/leeway-owner/owner-key.json npx leeway-mcp owner-key init`
- **Docker on Linux**, in a folder only root and the container user can read:

  ```bash
  sudo install -d -m 700 -o 65532 -g 65532 /etc/leeway-owner
  sudo docker run --rm -it --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --network none -v /etc/leeway-owner:/run/leeway-owner ghcr.io/leeway-mcp/leeway-mcp:0.7.2 owner-key init
  ```

  The image reads and writes the owner key at `/run/leeway-owner/owner-key.json`. Only the
  `owner` compose profile mounts that folder (read-only); the server container never does.
- **Docker Desktop (macOS, Windows)**: use a folder in your home, for example `~/.leeway-owner`, and
  set `LEEWAY_OWNER_KEY_DIR` to it for the `owner` profile. Docker Desktop does not enforce Linux
  file ownership on bind mounts, so any process running as your user can read that encrypted file;
  it still needs your passphrase. Prefer Telegram plus an offline copy of the key in that case.
- **systemd**: create it on another machine, or as root on the server
  (`sudo LEEWAY_OWNER_KEY_FILE=/etc/leeway/owner-key.json node /opt/leeway-mcp/server/src/index.js owner-key init`,
  then `sudo chown root:leeway /etc/leeway/owner-key.json && sudo chmod 640 /etc/leeway/owner-key.json`)
  so `leeway-owner approve` can use it.

If you approve only from Telegram, keep the private key offline (a USB stick, a password manager)
and use it only for CLI decisions and grants when you need them.

## Telegram approvals

Telegram is the owner channel that fits isolation best: the server, wherever it runs, polls Telegram
and accepts button presses from the one configured chat. You need no shell, no owner token and no
private key near the agent. With an owner key configured, the server records a Telegram attestation
keyed off the bot token; an agent that cannot read the server's environment cannot forge one. Keep
the bot token only in the server's env file. The rest of the Telegram trust model (2FA on your
account, a private chat with the bot) is in [THREAT_MODEL.md](THREAT_MODEL.md) L6.

## Check your setup

Run `doctor` **in the server's own environment**: `docker compose run --rm leeway doctor`, or
`leeway-owner doctor` for systemd. The `isolation` line reports what the process can detect:

- `container: docker (/.dockerenv) · uid 65532 · root filesystem read-only` when it runs in a
  container (it warns if the container runs as root, has a writable root filesystem, or has the
  Docker socket mounted);
- `running as leeway (uid 998), started via sudo by …: a separate OS user` for the sudo wrapper;
- otherwise a warning: doctor cannot see which user the agent runs as, so it never claims you are
  isolated when it has no signal.

These are signals, not proof. Doctor cannot tell whether the agent can reach the Docker daemon or
which user it runs as. That part is up to you.

## What isolation does not solve

Be clear about what remains, even with a correct setup:

- **The Docker daemon and root are above everything.** Whoever is root on the host, or can use the
  Docker daemon, controls Leeway. An agent with that access is not isolated.
- **Same-user agents with Docker access.** The stdio setup (1b) runs the container as your user's
  Docker client. A coding agent with a shell as that user can run `docker` too.
- **The agent can still use every MCP tool.** Isolation removes the side doors; the front door still
  works. Policy limits, simulation and approvals are what protect you there. Keep limits low.
- **The agent key is still a normal key** (L1). Anyone who breaks into the server process or its
  volume can spend the agent wallet. Fund it only with what you are willing to lose; on-chain limits
  (0.8) are the structural fix.
- **The ledger has no external anchor** (L3). Someone with access to `/data` can rewrite it. Back it
  up and compare the head hash.
- **Owner credentials are only as safe as where they live.** A Telegram account without 2FA, an
  owner token pasted into a chat, or an owner key file next to the agent undoes the separation.
- **HTTP has no built-in TLS** (L7). The compose file publishes on 127.0.0.1 only; anything wider
  needs a TLS reverse proxy.
- **Supply chain.** The image is only as trustworthy as its build. Verify the provenance attestation
  (`docker buildx imagetools inspect ghcr.io/leeway-mcp/leeway-mcp:<version> --format '{{json .Provenance}}'`)
  or build it yourself from a tagged commit.
