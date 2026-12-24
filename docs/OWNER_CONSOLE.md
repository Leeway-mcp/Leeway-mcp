# Owner Console (preview)

The Owner Console lets you look after your agents from your phone, in the Leeway Telegram Mini App, while Leeway keeps
running on your own machine. From the phone you can:

- see each **held request** with what Leeway shows in the terminal: what it is, how much, to whom, on which chain, the
  agent, why it was held (the reasons), the risk and simulation lines, the session context for x402, and when it expires;
- **approve** a held request (with your device PIN) or **deny** it;
- see **today's spend** against your limits, active **budget sessions**, the **stop** state, the owner-key trust label,
  and whether the **ledger verifies**;
- press **STOP**: every Leeway process on that ledger refuses every spend from its next decision, exactly like
  `leeway-mcp stop`.

It is a preview: off unless you set `LEEWAY_CONSOLE=preview`. With it unset, Leeway opens no connection, creates no file
and loads none of the console code paths that touch the network.

## What the console can never do

Leeway refuses these whatever the phone, the relay or the Mini App sends. There is no message for them:

- **resume** after a stop (only `leeway-mcp resume` in your terminal, with the owner passphrase);
- create a **spend grant** or a **budget session** (a Telegram owner-chat press can; the console cannot);
- raise or change a **limit**, a cap, an allowlist, the policy file or the chain list;
- pair or revoke a device, enroll a passkey, confirm an owner-state change, lift probation;
- approve in **team mode** (any team setting in the environment, also one that does not load, as for decision links; it can deny there), approve a team roster change, or vote;
- approve after a request expired, for other parameters, for another request, or on another machine.

An approval from the console is an approval of one exact action, used once, like any other Leeway approval.

## Setting it up

You need an **owner key** (`leeway-mcp owner-key init`): the phone's key is enrolled with your owner signature.

```sh
# in the environment of your MCP client config (and of these commands)
LEEWAY_CONSOLE=preview
LEEWAY_CONSOLE_RELAY=https://<relay host>/console/v1
LEEWAY_CONSOLE_APP_LINK=https://t.me/<bot>/<app>    # optional: prints a link that opens the Mini App

leeway-mcp console pair --label "my phone"          # in your own terminal
```

`console pair` prints a pairing string (and the link). Open it in the Leeway Mini App on your phone, choose a **device
PIN** (6 to 12 digits; it is never stored on the phone), and the phone shows a code like `K7QPM-2ZD4W`. Type that code in
the terminal, then your owner passphrase. Then restart your MCP client: the stdio and HTTP servers start the console link
when a device is paired. Or run `leeway-mcp console run` in a terminal.

Other commands: `leeway-mcp console list`, `leeway-mcp console status`, `leeway-mcp console revoke <id or label>`.

Settings (environment only):

| Variable | Meaning |
|---|---|
| `LEEWAY_CONSOLE` | `preview` turns the console on; unset or `off`: fully off |
| `LEEWAY_CONSOLE_RELAY` | relay base URL; https (http only on a loopback address) |
| `LEEWAY_CONSOLE_APPROVE` | `full` (default) or `deny-only`: the phone can view, deny and stop, never approve |
| `LEEWAY_CONSOLE_APPROVE_MAX_USD` | the largest request the phone may approve; above it, and for requests with no known value, approve from the terminal |
| `LEEWAY_CONSOLE_DIR` | where the console keeps its files (default `~/.leeway-mcp/console`) |

An unreadable `LEEWAY_CONSOLE_APPROVE` or `LEEWAY_CONSOLE_APPROVE_MAX_USD` makes the console deny-only.

**The approve rule is signed into each device.** `console pair` records the approve mode and cap with the device and your
owner passphrase signs them: `--approve full|deny-only` and `--max-usd <usd>|none`, or else the two settings above as
they are when you pair (the terminal shows the rule before it asks the passphrase). From then on the phone may approve
only within the **stricter** of that signed rule and the environment: the environment can make it stricter at any time,
but an edit of the environment (or of `devices.json`) can never loosen it. To loosen it, pair the phone again with the
new rule and revoke the old device (`leeway-mcp console list` shows each device's rule).

## How it works

Leeway on your machine makes **outbound** HTTPS requests to a relay (no inbound port). The relay only stores and forwards
envelopes between your machine and your phone. Every envelope is **encrypted end to end** (ECDH P-256, AES-256-GCM) and
**signed** (ECDSA P-256) by the side that sent it, so the relay sees ciphertext and metadata, never the contents.

- The **phone's keys** are created in the Mini App with WebCrypto as non-extractable keys. The phone signs each command.
- The **machine's keys** sign the state and the answers Leeway sends. The phone learns the machine's public keys from the
  pairing string you carried from your terminal, never from the relay, and refuses an older state than the last it saw.
- An **approval** is signed over the request id, the exact parameters hash Leeway binds approvals to, a digest of what
  the phone showed, a nonce and a short lifetime (5 minutes). Leeway checks, under the same lock as every other channel,
  that the request is still pending and unchanged, that the device is enrolled and not revoked, that the nonce was never
  seen before, and the PIN. When the approval is **used**, Leeway checks the device signature again over the parameters
  being executed, plus the device's state and the ledger's record of the decision: editing approvals.json does nothing,
  and revoking the device voids approvals it gave that were not used yet.
- **STOP** needs no PIN (it only takes power away). It is handled before anything else, in every mode, also while the owner
  key is on probation. The phone says a stop or a decision is done only when Leeway's signed answer arrives; until then
  it says "not confirmed" and points to `leeway-mcp stop` and `/stop` in the Telegram owner chat.
- **Wrong PINs**: five in a row revoke the device. Pair it again from the terminal.
- **Probation** (1.9.0): a device enrolled with an owner key on probation approves only within the per-transaction limit
  and what is left of the daily limit, like a passkey enrolled by that key.

## Trust model

| Party | Can | Cannot |
|---|---|---|
| The relay | see when and how much is sent, and which Telegram account paired; delay, drop, reorder or replay envelopes; stop the console working | read the contents; forge, alter or replay a decision or a stop; approve; loosen anything; lift a stop |
| Telegram (carries the pairing link) | the same as the relay for the link | enroll its own device: the code you type covers both sides' keys |
| A thief with your unlocked phone | open the Mini App; deny; stop | approve without the PIN; more than 4 wrong tries |
| An agent on your machine (same OS user) | what it can already do there: read Leeway's files, show you a misleading summary on the phone (as it could in the terminal or a Telegram message) | enroll a device (needs your passphrase), use the phone's key, make an approval you did not sign count |

**The Mini App host.** A web app's code comes from the site that serves it. If that host served altered code while you
had the app open, that code could use the phone's key (it cannot copy it) and read the PIN as you type it. It could then
approve requests your agent already made and that are still pending, within the mode and cap, and deny or stop. It still
could not loosen any limit, change what an approval covers, approve after expiry, lift a stop, or act after
`leeway-mcp console revoke`. If you do not want to extend that trust, set `LEEWAY_CONSOLE_APPROVE=deny-only` (the phone
views, denies and stops) or a low `LEEWAY_CONSOLE_APPROVE_MAX_USD`. Telegram owner-chat approvals already place a similar
trust in Telegram and in whoever holds the bot token, with more power (they can also create grants and sessions).

When the relay is down, nothing else changes: the terminal, Telegram, decision links and passkeys work as before.

## Files

`~/.leeway-mcp/console/`: `machine.json` (the machine's private keys, mode 600), `devices.json` (enrolled devices: public
keys, the owner's signature, the mailbox token and the PIN check key), `seen.json` (nonces already used), `seq.json`,
`pair.json` (an open pairing, for 10 minutes), `link.lease` (which process runs the link). The ledger records
`console_enrolled` and `console_revoked`; a revocation counts whatever devices.json says.

Protocol for implementers of the Mini App and the relay: the reference phone client is
`server/test/owner-console-phone.js` (WebCrypto only).
