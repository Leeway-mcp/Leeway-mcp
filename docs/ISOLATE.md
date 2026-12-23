# `leeway-mcp isolate`: move Leeway out of the agent's reach in one command

> **New in 1.9.0** (not on npm yet). Opt-in: nothing is isolated until you run it; `doctor` only suggests it.

Leeway's limits hold against anything that talks to it through MCP. They do not hold against a program that runs as the
same OS user as the Leeway server: that program can read the wallet key and rewrite Leeway's files and settings
([ISOLATION.md](ISOLATION.md#why-isolation-matters), threat model L2). An agent with a shell tool is such a program when
Leeway runs over stdio from your MCP client, as your user.

`leeway-mcp isolate` sets up the fix from [ISOLATION.md](ISOLATION.md) for you: it runs the Leeway server in a hardened
Docker container or as its own OS user, in HTTP mode with a generated agent token, and points your MCP client at it.

```bash
leeway-mcp isolate --dry-run --client cursor      # print the plan, change nothing
leeway-mcp isolate --client cursor                # print the plan, ask, then do it
leeway-mcp doctor                                 # the isolation row turns green
leeway-mcp isolate --undo                         # back to stdio
```

Nothing changes until you confirm: the command first prints every file it will write, every command it will run, and
the exact client entry it will change. `--dry-run` stops there. Without a terminal it does nothing unless you pass
`--yes` (read the `--dry-run` output first).

## Options

| Option | Meaning |
|---|---|
| `--mode docker` (default) | A container built from the [`deploy/docker`](../deploy/docker/docker-compose.yml) settings. Needs Docker with the Compose plugin |
| `--mode user` | Its own OS user `leeway` under systemd, from [`deploy/systemd`](../deploy/systemd/leeway.service). Linux only |
| `--client <name>` | The MCP client whose entry moves to HTTP: `claude-code`, `cursor`, `vscode`, `windsurf`. Without it, only the server is set up and the end of the run says how to connect |
| `--config <file>` | Another config file of that client (a project's `.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`) instead of the user-level one. Only a file with that client's config name is accepted |
| `--name <entry>` | The entry to move. Default: `leeway`, else the first entry that runs `leeway-mcp`, else a new `leeway` entry. Names are letters, digits, `.`, `_` and `-`, up to 64 characters; any other name is refused |
| `--port <n>` | The port on 127.0.0.1 (default 3333) |
| `--dir <dir>` | Where the generated files go (default `~/.leeway-mcp/isolate`) |
| `--image <ref>` | Docker: the image to run. Default: `ghcr.io/leeway-mcp/leeway-mcp:<version>` |
| `--build` | Docker: build the image from this checkout (`server/Dockerfile`) instead. Refused when this user can write the checkout (an agent running as this user could change the code the container runs) unless you add `--i-know` |
| `--carry-owner` | Carry the owner's trust anchors from the old entry (see [What is carried](#what-is-carried-from-the-old-entry)) |
| `--package <spec>` | User mode: what npm installs into `/opt/leeway-mcp` (default `leeway-mcp@<this version>`; a `name@version` or an absolute `.tgz` path) |
| `--node <path>` | User mode: the system-wide Node.js the service runs (default: the one running this command). It must be an absolute, existing path of plain characters outside your home folder |
| `--force` | User mode: replace an existing `/etc/systemd/system/leeway.service`. Undo: restore the entry even if it changed since |
| `--dry-run`, `--yes`, `--undo` | Plan only; do not ask; go back |

No option value may start with `-` or hold a newline or control character.

## What it does

The client config is a file the agent can edit; that is the reason to isolate. So isolate trusts nothing it reads there:
the entry name must be a plain name and is never written into a generated file, only settings that tighten the defaults
are carried (below), and every line it prints has control characters removed (an `ESC` sequence cannot hide text in the
plan). What the server runs is generated in memory and handed over directly: it is never read back from a folder the
agent can write.

### Docker (`--mode docker`)

1. Checks that Docker answers (`docker version`) and that Compose is there (`docker compose version`). If not, it stops
   with what to install or start, and nothing has changed.
2. Writes copies for your later commands into the folder: `docker-compose.yml` (the Leeway server only, with the same
   hardening as `deploy/docker`: read-only root filesystem, all capabilities dropped, `no-new-privileges`, uid 65532,
   CPU, memory and pid limits, state in the named volume `leeway-isolate_leeway-data`, MCP published on
   `127.0.0.1:<port>` only; plus the on-demand `owner` profile), `leeway.env` (mode 600: a new agent token, a new owner
   token and the carried settings) and `agent.env` (mode 600: the agent token and the URL, nothing else). The plan shows
   the sha256 of each.
3. `docker compose -p leeway-isolate -f - up -d leeway`: the compose file is piped from memory, with the settings in the
   file itself, so a copy changed in the folder after the plan changes nothing. No `${...}` is used, so nothing is
   interpolated from your shell or a `.env` file.
4. Waits for `http://127.0.0.1:<port>/health` to answer as `leeway-mcp`, then checks that the server takes the agent
   token and answers 401 to a wrong one, as `doctor` does: a program that took the port first and answers `/health` is
   not what the client gets pointed at. If either check fails, it stops here: the client config is not touched, and
   `leeway.env` (the admin token) is deleted.
5. Backs up the client config to `<dir>/backups/`, then replaces the one entry with the HTTP URL and an
   `Authorization: Bearer <agent token>` header. No other entry or key in the file changes.
6. Writes the record `~/.leeway-mcp/isolate.json` (no token in it; the backup's sha256), which `doctor` and `--undo` read.

### Own OS user (`--mode user`, Linux with systemd)

It runs, with `sudo` unless you are root:

```text
useradd --system --home-dir /var/lib/leeway --shell /usr/sbin/nologin leeway      (skipped if the user exists)
install -d -m 755 -o root -g root /opt/leeway-mcp
npm install --prefix /opt/leeway-mcp --omit=dev --ignore-scripts --no-audit --no-fund leeway-mcp@<version>
install -d -m 750 -o root -g leeway /etc/leeway
then for /etc/leeway/leeway.env (640 root:leeway), /etc/systemd/system/leeway.service (644) and /usr/local/bin/leeway-owner (755):
  install -m <mode> -o <owner> -g <group> /dev/null <file>      (created empty, by root)
  tee <file>                                                    (the content, piped from memory)
  sha256sum <file>                                              (must be the sha256 the plan printed)
systemctl daemon-reload
systemctl enable --now leeway
```

None of these files is ever written to your home folder, so nothing can be swapped while `npm install` runs, and the
admin token exists only in `/etc/leeway/leeway.env`. If a file does not read back with the planned sha256, isolate stops
before the service starts. If any later step fails, `/health` never answers or the token check fails, it removes
`/etc/leeway/leeway.env` again and says so. Then the same health wait, token check and client change as above. The owner CLI is `leeway-owner <command>`.

Node.js must be installed system-wide (`/usr/bin/node`): a Node.js inside your home folder (nvm) can be replaced by the
agent and cannot be read by the `leeway` user, so isolate refuses it and asks for `--node`.

## What is carried from the old entry

The old stdio entry's `env` holds settings, and the agent may have written some of them. The isolated server starts on
fresh state and anchors what it starts with ([AGENT_PROOF.md](AGENT_PROOF.md)), so a loosening carried over would become
the owner's setting with no held change to catch it. Therefore:

- **Carried:** only settings that tighten the defaults of a fresh server: `LEEWAY_DAILY_LIMIT_USD` (at most 50),
  `LEEWAY_PER_TX_LIMIT_USD` (at most 25), `LEEWAY_HARD_CAP_USD` (at most 500), `LEEWAY_MICRO_ALLOWANCE_USD` (at most 1),
  `LEEWAY_EXECUTION=off`, `LEEWAY_PROFILE=readonly`, `LEEWAY_STRICT_CONTRACT_CALLS=on` and `LEEWAY_DENYLIST`. The plan
  shows each value.
- **Never carried:** `LEEWAY_UNKEYED_OWNER`, `LEEWAY_REQUIRE_APPROVAL`, the agent key, state paths and tokens.
- **Not carried, shown so you can set them by hand:** everything else, for example a higher limit, a mainnet in
  `LEEWAY_EXECUTION_CHAINS`, a webhook. The plan shows each value except secrets (tokens, passwords, webhooks, keys).
- **The owner's trust anchors** (`LEEWAY_OWNER_PUBKEY`, `LEEWAY_TELEGRAM_BOT_TOKEN` + `LEEWAY_TELEGRAM_CHAT_ID`) are
  checked against the owner state your stdio server anchored (`~/.leeway-mcp/ledger.owner.jsonl`). One that matches is
  shown in full in the plan (the bot token by its bot id), and carried only with `--carry-owner`. One that does not
  match (another key, another chat: a held or unconfirmed change), or any anchor while the owner state has held
  changes, or any anchor with no owner state to compare with, is not carried. A change confirmed in Telegram is not
  counted by this check, so after one the anchor may not match: set it by hand then.

The owner state file belongs to your user too, so an agent that rewrites it consistently can still make its own key
"match". That is why the anchors are shown in full and need `--carry-owner`: check that they are yours.

## Tokens

The agent token and the owner token are 48 random hex characters, generated on each run. isolate never prints a token:
the plan and the summary show its first 4 characters and its length (`9003… (48 chars)`). The full agent token is in
`agent.env`, `leeway.env` and the client entry; the owner token only in `leeway.env`. The token in the client entry is
meant for the agent: it lets it use Leeway's tools, never approve or change a limit.

## Undo

`leeway-mcp isolate --undo` (with `--dry-run` to see it first):

- puts the old client entry back from the backup (or removes the entry, if isolate added it). Only that one entry
  changes. If the entry changed since isolate wrote it, it is left alone unless you pass `--force`;
- stops the server: `docker compose -p leeway-isolate down` (by project name; the volume and its data are kept) or
  `systemctl disable --now leeway` (the user, `/opt/leeway-mcp`, `/etc/leeway` and `/var/lib/leeway` are kept; remove
  them by hand if you want);
- renames `~/.leeway-mcp/isolate.json`, so doctor stops reading the setup. The generated folder and the backups stay.

The record is a file of your user, so undo checks what it names before acting: a loopback URL, a client file of that
client, that client's config key, a plain entry name, and a backup inside `<dir>/backups` whose sha256 matches the
record. A record that fails any check is refused, and nothing runs.

Restart your MCP client after isolate and after undo.

## What `doctor` shows

`leeway-mcp doctor`, run as your user, finds no container and no separate user around itself, so its isolation row is
normally a warning. With an isolate record it checks instead:

- the record is one isolate writes (the checks undo makes) and says the setup finished;
- the server answers `/health` as `leeway-mcp` at the recorded loopback URL;
- the server takes the agent token and refuses a random wrong one with 401, as Leeway does (a stand-in that answers
  anything fails here);
- the server runs where the record says: a running container of the compose project `leeway-isolate` (`docker ps`), or
  `leeway.service` active and running as the user `leeway` (`systemctl`);
- the client entry isolate wrote still points at that URL (not back on stdio).

All of them: a green row, for example
`✓ isolation  leeway-mcp isolate: Docker container running, Leeway 1.9.0 answers at http://127.0.0.1:3333/mcp and checks the agent token · Cursor connects over HTTP · isolated only if the agent cannot use Docker (signals, not proof)`.
Any one missing: a warning that says which and how to fix it. Without `docker` on the PATH doctor cannot see the
container, so the row stays a warning. Without a record the row is what it always was.

These are still signals, not proof. Whoever can use Docker or `sudo` can fake them, and doctor cannot see whether the
agent can. Keep this row out of any gate. The server's own checks run where it runs:
`docker compose -f <dir>/docker-compose.yml run --rm leeway doctor` or `leeway-owner doctor`.

## What isolate does not do, and what stays your job

- **Docker is the boundary only if the agent cannot use Docker.** Whoever can run `docker` (your user on Docker
  Desktop, a member of the `docker` group) can open a shell next to the container and read its volume. On Docker Desktop
  an agent with a shell as your user can therefore still reach Leeway. isolate in Docker mode protects against agents
  whose tools cannot run `docker` (no shell, a shell in a sandbox, an agent in its own container without the Docker
  socket). For a coding agent with a shell as your user, run the agent as another user, in its own container, or put
  Leeway on another machine ([ISOLATION.md](ISOLATION.md#what-isolation-does-not-solve)).
- **The OS user is the boundary only if the agent cannot become it.** The agent must run as a user that is not
  `leeway`, not in the `leeway` group and has no `sudo`. If the agent runs as your user and your user has `sudo` (cached
  or without a password), it can become `leeway` or root.
- **`leeway.env` in Docker mode sits in your home folder** (`~/.leeway-mcp/isolate`, mode 600 where the OS supports
  it). An agent with file tools as your user can read it, including the owner token and any Telegram bot token carried
  into it. Use `--dir` to put it where the agent cannot read, or delete `leeway.env` after the first start: the
  container keeps its settings until it is recreated. isolate itself starts the container from memory, not from this
  file. The copies are for your later commands, so check them before you use them: an edit takes effect only when you
  recreate the container, and with an owner key or a Telegram owner chat set, a looser setting is then held by the
  owner state ([AGENT_PROOF.md](AGENT_PROOF.md)) until one of them confirms it.
- **The owner profile's key folder** is fixed to `/etc/leeway-owner` in the generated compose file (no variable). On
  Docker Desktop, edit it to a folder of yours.
- **Your old wallet.** The isolated server starts with its own state: a new ledger, and no wallet until you run
  `docker compose -f <dir>/docker-compose.yml run --rm leeway init-wallet` (or `leeway-owner init-wallet`). isolate never
  copies or moves a key. Your old `~/.leeway-mcp` folder, including `agent-key.json` if you had one, stays where it was
  and stays readable by the agent. Move the funds from the old agent wallet to the new one, then delete the old key file.
  A `LEEWAY_AGENT_KEY` in the old client entry is not carried over and leaves the client config with the old entry (it
  stays in the backup until you delete it).
- **Backups hold the old entry in full**, with its environment (a Telegram bot token, a key if you had one there). They
  are mode 600 in `<dir>/backups/`; delete them once you no longer need `--undo`.
- **Claude Desktop** reads only stdio servers from its config file, so isolate cannot point it at the HTTP URL. Use
  the `docker run -i` setup in [ISOLATION.md](ISOLATION.md#1c-stdio-desktop-clients-start-the-container) for it, or a
  client that speaks Streamable HTTP.
- **Windows and macOS.** Docker mode needs Docker Desktop; without it isolate stops with what to install, and nothing
  changes. User mode is Linux only; on macOS without Docker see [ISOLATION.md section 3](ISOLATION.md#3-macos-without-docker-launchd).
- **The firewall (`proxy`) is not moved.** Use the `firewall` profile of [`deploy/docker`](../deploy/docker/docker-compose.yml)
  or `leeway-firewall.service` for it.
- **Existing setups are not changed.** Without `isolate`, every command behaves as before. isolate refuses to run twice
  (undo first) and, in user mode, refuses to replace an existing `leeway.service` without `--force`.

## Isolation by default for real money: an open owner decision

Today Leeway warns loudly when it signs on a chain that is not a testnet with no isolation signal (`NOT ISOLATED` at
every start and in `init`), but it does not refuse. One option is to make that a refusal: a server with
`LEEWAY_EXECUTION_CHAINS` naming a mainnet would not start unless it runs in a container, as a separate OS user, or the
owner sets an explicit opt-out. isolate would then be the one-command way to meet it.

This is **not implemented**. It would break existing mainnet setups that run as the owner's user on purpose (a dedicated
machine, a VM), so it is a decision for the project owner, together with the opt-out's name and whether it ships first
as a warning release. Until then isolate is opt-in and changes no default.
