# The agent key in the OS keystore

> **New in 1.9.0** (not on npm yet). Off by default: `LEEWAY_AGENT_KEY_STORE=os` turns it on.

Leeway signs with its own agent key (the small hot wallet the agent spends from, through Leeway's limits and approvals).
By default that key is a plain JSON file, `~/.leeway-mcp/agent-key.json` (or `LEEWAY_AGENT_KEY` in the client config).
With `LEEWAY_AGENT_KEY_STORE=os` it lives in the operating system's keystore instead:

| OS | Keystore | How Leeway reaches it |
|---|---|---|
| Windows | DPAPI, current-user scope | the built-in Windows PowerShell 5.1 (`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`; `SystemRoot` is used only when it is exactly `<drive>:\Windows`) and `[System.Security.Cryptography.ProtectedData]`. Only the encrypted blob is kept, in `agent-key.keystore.json` |
| macOS | the login Keychain, a generic password (service `leeway-mcp`) | `/usr/bin/security`, only when it and its folder are owned by root and not writable by group or others |
| Linux | the Secret Service (GNOME Keyring, KWallet) | `secret-tool` (libsecret) from `/usr/bin` or `/usr/local/bin`, owned by root and not writable by group or others; `PATH` is never searched (a `secret-tool` in `~/.local/bin` is not used). Without it Leeway refuses with a message; it never falls back to a plain file |

No third-party package and no native module: Leeway runs the OS's own tool, without a shell.

## What it protects, and what it does not

It keeps the key out of files that other programs read: backups, cloud sync, dotfile repositories, support bundles, a
copied home folder, and scanners. On Windows the key is encrypted with DPAPI for your Windows user: another account on
the machine cannot decrypt it. It is not useless elsewhere, though: `agent-key.keystore.json` holds the key encrypted for
your Windows user, and anyone with a copy of your profile (it includes `%APPDATA%\Microsoft\Protect`) and your Windows
password (or a domain's DPAPI backup key) can decrypt it offline. Treat a copy of your profile like a copy of the key.

It is **hygiene, not a boundary**. Anything that runs as the same OS user as Leeway, an agent with a shell included, can
ask the keystore for the key exactly as Leeway does (on macOS the Keychain may prompt the first time; DPAPI and an
unlocked Secret Service do not). To keep the key from the agent, run Leeway as its own OS user or in a container that
the agent cannot control ([AGENT_PROOF.md](AGENT_PROOF.md), [ISOLATION.md](ISOLATION.md)); inside such a container the
key file is fine and `leeway-mcp doctor` does not suggest the keystore there.

## Set it up

A new wallet, straight into the keystore (no plain file is ever written):

```
# in the MCP client config env of the Leeway server, and in your terminal for the CLI:
LEEWAY_AGENT_KEY_STORE=os
npx -y leeway-mcp init-wallet
```

An existing key file (what `init-wallet` made before):

```
npx -y leeway-mcp key import --from-file ~/.leeway-mcp/agent-key.json --delete-source
```

`key import` reads Leeway's key file (`{"privateKey": "0x…"}`) or a file holding only the 64-hex key, puts the key in the
keystore, reads it back and compares it, and writes `agent-key.keystore.json` next to the key file (it says where the key
is and which address it must derive to; on macOS and Linux it holds no secret, on Windows it holds the key encrypted for
your Windows user). With `--delete-source` it then overwrites the plain file
with zeros, flushes it and deletes it. Then set `LEEWAY_AGENT_KEY_STORE=os` in the client config env and restart the
client.

A key that was in `LEEWAY_AGENT_KEY` in a client config: paste it into a file in your own terminal, import that file with
`--delete-source`, then remove `LEEWAY_AGENT_KEY` from the config and add `LEEWAY_AGENT_KEY_STORE=os`. Both at once is a
configuration error: Leeway refuses to start rather than guess which key signs.

A key that sat in plain text may have been copied already (sync, backups, an agent with file access). For real funds,
consider a new key (`init-wallet` with the keystore on, after moving the old wallet's funds) rather than importing the
old one. Overwriting a file does not reliably erase it on SSDs or copy-on-write file systems.

## Commands

| Command | What it does |
|---|---|
| `leeway-mcp key status [--json]` | where the agent key comes from, the keystore of this OS and whether it can be reached, the keystore entry (address; read back and compared), a plain key file still on disk. Exit 1 with `LEEWAY_AGENT_KEY_STORE=os` and a problem |
| `leeway-mcp key import --from-file <path> [--delete-source]` | puts a key file's key in the keystore (above). A different key already in the keystore for this folder is refused: it may hold funds |
| `leeway-mcp key export --to-file <path>` | owner only: writes the key in plain text to a **new** file (to move it to another machine or user). With an owner key: the owner passphrase, and refused while that key is on probation (1.9.0: Leeway cannot tell whether a person or the agent created it; [AGENT_PROOF.md](AGENT_PROOF.md)). Without one: only with `LEEWAY_UNKEYED_OWNER=agent-can-approve`, and you type `EXPORT`. Both from a terminal (not a pipe) |
| `leeway-mcp key remove` | owner only, the same way (with an owner key: the owner passphrase; without one: you type `REMOVE`): deletes the keystore entry and `agent-key.keystore.json`. Funds on a key you have not exported are lost |
| `leeway-mcp init-wallet` | with `LEEWAY_AGENT_KEY_STORE=os`: makes a new key in the keystore; refuses when a plain key file is there (import that one instead). Without the variable, while `agent-key.keystore.json` is there: refuses to make a second, plain wallet next to the keystore key and says to set `LEEWAY_AGENT_KEY_STORE=os` (`--force` makes one anyway). `doctor` in a shell without the variable says the same instead of "no wallet" |

The keystore entry is per state folder: the folder of `LEEWAY_AGENT_KEY_FILE` (by default `~/.leeway-mcp`). Two Leeway
setups for one OS user get two entries (the account name is `agent-key-<hash of the folder>`). The reference is bound to
its folder: one whose account is not this folder's (copied in from another setup) is refused, and on Windows the folder's
account is part of the DPAPI entropy, so a blob pasted in from another folder does not decrypt. Moving a state folder
therefore means `key export` before and `key import` after.

**On Windows, `agent-key.keystore.json` is the key.** It holds the only copy (encrypted), so deleting it deletes the key,
and with it the wallet unless you exported it. Leeway writes it read-only, so a plain `del` refuses it (it needs `/F`) and an editor will not
save over it; `leeway-mcp key remove` (owner passphrase or typed confirmation) is the way to take it away. `key import`,
`key status` and `doctor` say so. Back the key up with `key export` before the wallet holds funds. (On macOS and Linux
a deleted reference leaves the key in the Keychain or Secret Service, under service `leeway-mcp` and the folder's
account; Leeway does not read it without the reference, and `key import` of the same key writes the reference again.)

## How the key is handled

- It never goes on a command line, in an environment variable or in a temporary file. It travels only through the
  tool's stdin or stdout pipe: raw bytes to and from PowerShell (DPAPI), hex to `secret-tool store` on stdin, and to
  `security -i` as a command read from stdin (`add-generic-password -w <key>` as an argument would put it in the process
  list). The tools get this process's environment without `LEEWAY_*` and without anything named like a secret. Windows
  PowerShell gets less: only the Windows and profile folders, the temp folders and `PSModulePath` set to the Windows
  folder's own modules, and its scripts call no cmdlet. A cmdlet such as `Add-Type` is autoloaded from `PSModulePath`,
  whose default starts with your own `Documents\WindowsPowerShell\Modules`: a module planted there (one file write, no
  shell needed) would otherwise run inside the process that holds the key.
- Leeway zeroes every Buffer that held the key once it is used (PowerShell clears its byte arrays too). JavaScript strings
  cannot be wiped: the signing library takes the key as a hex string, so one copy lives in the server's memory while it
  runs, as it always did with the key file.
- It is never printed or logged: `key status`, `doctor`, the start banner and `wallet_info` show the address only. An
  error carries the tool's stderr with any 64-hex run redacted, never its stdout.
- Loading checks the key against the address recorded at import and refuses a mismatch. With `LEEWAY_AGENT_KEY_STORE=os`
  a keystore that cannot be reached means nothing signs (the error says why); Leeway does not fall back to the key file
  or `LEEWAY_AGENT_KEY`.
- `export` writes the key to a new file only (never over an existing one), readable by your OS user only: mode 0600, and
  on Windows an owner-only ACL (inheritance removed, full control for your Windows user alone, set with the Windows
  folder's `icacls` before the key is written). A file there would otherwise inherit its folder's ACL, which on a second
  drive often lets Authenticated Users read and modify it. When the ACL cannot be set, nothing is written and the empty
  file is removed.

## What doctor and scan say

- `leeway-mcp doctor`: the wallet row says where the key comes from; an **agent key** row warns when the key is in plain
  text (a key file or `LEEWAY_AGENT_KEY`) and the OS has a keystore Leeway can use, unless Leeway runs in a container or
  as its own OS user; with the keystore on, it warns when the plain key file is still on disk.
- `leeway-mcp scan`: [LW406](SCAN.md#lw406) when `~/.leeway-mcp/agent-key.json` exists (seen, never opened), and a
  separate title when it stayed behind after an import. A `LEEWAY_AGENT_KEY` value in a Leeway server entry is reported
  as a plain-text secret whose fix is the keystore, and "Leeway is configured" names `LEEWAY_AGENT_KEY_STORE=os`.

## Moving to another machine or user

DPAPI blobs, Keychain items and Secret Service entries do not travel with a copied home folder in a usable way. Run
`leeway-mcp key export --to-file <file>` on the old machine (owner passphrase), carry the file safely, run
`leeway-mcp key import --from-file <file> --delete-source` on the new one, and delete every other copy.

## Limits

- Linux needs `secret-tool` and a running Secret Service in the session. A headless server usually has none: there, keep
  the key file and run Leeway as its own OS user, which protects the key better than a keystore would.
- Windows needs Windows PowerShell 5.1, present on every supported Windows. Each load starts it once per process (a few
  hundred milliseconds).
- macOS: the Keychain may ask to unlock or to allow `security` access; Leeway waits up to 60 seconds.
- Tested offline: the Windows DPAPI round trip runs for real in the test suite with a throwaway key
  (`server/test/keystore.js`); the macOS and Linux tools are mocked there, so the first real run on those systems should
  be checked by hand with a throwaway key (`init-wallet`, `key status`, `key export`, `key remove`).
