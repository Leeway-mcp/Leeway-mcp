# Owner Console (preview)

The Owner Console lets you look after your agents from your phone, in the Leeway Telegram Mini App, while Leeway keeps
running on your own machine. From the phone you can:

- see each **held request** with what Leeway shows in the terminal: what it is, how much, to whom, on which chain, the
  agent, why it was held (the reasons), the risk and simulation lines, the session context for x402, and when it expires;
- **deny** a held request, and, if you paired the phone with `--approve full`, **approve** one (with your device PIN);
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

**In team mode** (team approvals, docs/TEAM_APPROVALS.md) the phone shows the console as deny-only: each held request
says it cannot be approved there and why, an approve sent anyway is refused with the code `team` (nothing is decided and
no PIN try is used), a deny denies the request (recorded as a decision, never as an approver's vote), and STOP works as
always. A console approval given before team mode was turned on is not usable once it is on (it has no recorded
quorum), like any approval decided outside team mode.

## Setting it up

You need an **owner key** (`leeway-mcp owner-key init`): the phone's key is enrolled with your owner signature.

```sh
# in the environment of your MCP client config (and of these commands)
LEEWAY_CONSOLE=preview
LEEWAY_CONSOLE_RELAY=https://<relay host>/console/v1
LEEWAY_CONSOLE_APP_LINK=https://t.me/<bot>/<app>    # optional: prints a link that opens the Mini App

leeway-mcp console pair --label "my phone"          # in your own terminal: views, denies, STOPs (deny-only)
leeway-mcp console pair --label "my phone" --approve full --max-usd 50   # may also approve, up to $50 each
```

**A new pairing is deny-only.** The phone views held requests, denies them and presses STOP; it never approves. Pass
`--approve full` to let it approve with its PIN, optionally with `--max-usd <usd>` as a cap per approval (`--max-usd none`
for no cap of its own; without `--max-usd`, the `LEEWAY_CONSOLE_APPROVE_MAX_USD` cap in force is signed in).
`--max-usd` without `--approve full` is refused. The terminal shows the rule before anything starts and again just before
it asks your passphrase.

`console pair` prints a **QR code**, the pairing string and, with `LEEWAY_CONSOLE_APP_LINK` set, the link, and the
machine's **key fingerprint** (`Pair your phone with this machine (key 17:BA:94:16:3D:A2:16:24)`). Scan the QR code with
your phone camera (with the app link it opens the Mini App with the pairing in it; without it, scan it from the Owner
Console screen of the Mini App), or open the link, or paste the string. Then the codes go **both ways** (pairing exchange
v3, since 1.14.0):

1. The phone shows a code like `K7QPM-2ZD4W`. Type it in the terminal.
2. Once it matches, the terminal shows **its own code** (`code2`, same shape) and the key fingerprint the phone should
   show. Type that code into the phone. The phone checks it: a code that is not the terminal's is refused there and
   nothing leaves the phone. **Nobody will ever send you this code**: read it from your own terminal. A "support" chat,
   an email or anyone else who gives you a code to type is pairing your phone with their machine.
3. Only now does the phone ask for the **device PIN** (6 to 12 digits; it is never stored on the phone). It sends its proof
   that it knows `code2`, with the PIN check key, and the terminal asks your owner passphrase.

The pairing string holds no secret (only public keys and a one-time id), so it is fine that the relay and Telegram see
it: the two codes prove the phone and your terminal talked to each other, in both directions. A pairing link that
someone sent you never gets as far as the PIN: there is no terminal of yours to show `code2`, so the phone never sends the
PIN check key and never becomes a console. A phone that is already a console and opens another pairing link asks
**"Add another machine?"** and shows the current machine and the one the link names (label and key fingerprint); nothing
changes unless you finish the new pairing. The console shows which machine it is connected to (name and the full 8-byte
key fingerprint, as the terminal prints it) on the home screen, the STOP sheet and every approval. `--no-qr` leaves the
QR code out (for a terminal that cannot draw it).

**One phone, several machines.** A phone can be the console of several Leeways (up to 8 pairings per Telegram account,
the relay's limit). While a new pairing runs, the console of the machine the phone already shows keeps running: a strip
above the pairing names it, shows how many requests wait there, and has its STOP. Once the new machine is paired, the
phone asks which one the console should show; the other stays paired. With more than one machine, the console home lists
every machine with its name, key fingerprint, state (live, offline, stopped, STOP sent) and the number of requests
waiting, a **STOP for each machine** and **"Stop all"** (one hold, one signed STOP per machine, each confirmed by its own
machine). "Show" switches the console to another machine; the choice is kept with the pairing on the phone, so the next
time the app opens it shows the machine chosen last. Approving and denying happen on the machine shown; the Home tab's
console card counts the requests waiting on every machine and names the machines they wait on.

A pairing link that names a machine this phone already controls says so: a machine's public keys are in every pairing
link it printed, so anyone can build such a link. If the machine does not answer within 2 minutes ("Waiting for your
Leeway"), the phone stops waiting, drops the mailbox it claimed at the relay and says what to do (run `console pair`
again; each link works once). Nothing changes on the console.

A phone paired by an earlier build (pairing v2) is not used as a console any more: it shows "Pair this phone again", and
`leeway-mcp console list` marks those devices. Pair it again, then revoke the old device.

**No restart needed.** A Leeway server (stdio or HTTP) that runs with `LEEWAY_CONSOLE=preview` and `LEEWAY_CONSOLE_RELAY`
in its environment starts the console link by itself within a few seconds of the pairing: it watches the console
folder for a new device (a file check only, no connection until a device can act). A device counts only with your owner
signature and its ledger entry, the same check as when the server starts, so nothing else can start the link that way.
After the pairing the terminal tells you which of these happened:

- the console link started in the running server (process N): open the Owner Console on the phone;
- the running server already runs the link and picks the phone up within about 30 seconds;
- no running server has started the link: restart your MCP client once (a server started before this version, or
  without the two settings in its environment, does not watch), or run `leeway-mcp console run` in a terminal.

Other commands: `leeway-mcp console list`, `leeway-mcp console status` (settings, devices and the last link activity),
`leeway-mcp console revoke <id or label>`.

**`leeway-mcp doctor`** shows Owner Console rows while `LEEWAY_CONSOLE` is set: the flag, the relay host and whether it
answers (`--health` does not ask it), the paired devices and why one cannot act, what the phone may approve (with the
PIN, the cap, deny-only, team mode), and the last link activity (which process, last relay answer, last state sent,
last answer to the phone, failing since when). It never prints a mailbox token, a mailbox id, a PIN key or a key.

Settings (environment only):

| Variable | Meaning |
|---|---|
| `LEEWAY_CONSOLE` | `preview` turns the console on; unset or `off`: fully off |
| `LEEWAY_CONSOLE_RELAY` | relay base URL; https (http only on a loopback address) |
| `LEEWAY_CONSOLE_APPROVE` | `full` (default) or `deny-only`: with `deny-only` no phone approves, whatever it was paired with |
| `LEEWAY_CONSOLE_APPROVE_MAX_USD` | the largest request a phone may approve (the stricter of this and the phone's own cap applies); above it, and for requests with no known value, approve from the terminal |
| `LEEWAY_CONSOLE_DIR` | where the console keeps its files (default `~/.leeway-mcp/console`) |
| `LEEWAY_CONSOLE_INSIGHTS` | `on` adds a summary of the last 14 days to the phone's state (see Insights below); unset or `off`: none |

An unreadable `LEEWAY_CONSOLE_APPROVE` or `LEEWAY_CONSOLE_APPROVE_MAX_USD` makes the console deny-only.

**The approve rule is signed into each device.** `console pair` records the approve mode and cap with the device and your
owner passphrase signs them: deny-only unless you pass `--approve full`, and with it `--max-usd <usd>|none` or else the
cap above as it is when you pair (the terminal shows the rule before it asks the passphrase). From then on the phone may approve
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
- **The PIN check key** Leeway keeps is `HMAC-SHA-256(phone secret, PBKDF2-SHA-256(PIN, 600 000 iterations))`. The phone
  secret is a random 256-bit key the Mini App creates as non-extractable and never sends. Without it, the stored key gives
  nothing to search offline: a 6-digit PIN would need 2^256 guesses of the secret instead of 10^6 guesses of the PIN. With
  only PBKDF2, the review measured about 250 ms per guess per CPU core at 310 000 iterations, about 70 core-hours for
  every 6-digit PIN; 600 000 iterations (OWASP 2023) roughly doubles that, and the phone secret removes the search.
- **Every console approval is told in the Telegram owner chat** (when `LEEWAY_TELEGRAM_BOT_TOKEN` and
  `LEEWAY_TELEGRAM_CHAT_ID` are set), like a console STOP: what was approved, its value, which device, until when it can
  be used, and the commands to revoke the device or stop. Leeway sends it to Telegram itself, not through the relay, so a
  relay that hides the phone's answer cannot hide the approval from you. Denies are not announced (they only take power
  away).
- **Probation** (1.9.0): a device enrolled with an owner key on probation approves only within the per-transaction limit
  and what is left of the daily limit, like a passkey enrolled by that key.
- **Settings list** (1.14.0): the state carries `settings`, a list of rows the phone shows (display only, nothing in it
  decides anything). Today two rows, the circuit breaker and `LEEWAY_ALLOWLIST_PARTIES` (`id: "allowlist_parties"`,
  the same fields; `held` lists held changes that turn it off, [POLICY.md](POLICY.md)). The breaker row: `{ id: "circuit_breaker", label, on, value, owner_protected,
  protected_by, held, note }`, where `value` is what trips it in this process, `owner_protected` says whether it is
  held so that only the owner can loosen it ([BREAKER.md](BREAKER.md#owner-protected-1110)), `protected_by` says by
  what (`owner_key`; `probation`, the bound after an owner-state reset; `telegram`, the Telegram owner chat only, which
  anything that reads its bot token can answer, so `owner_protected` is false; or null), `held` lists held changes that
  would loosen it and `note` is the same sentence `doctor` prints. It is meant for the Mini App's settings list.

## Trust model

| Party | Can | Cannot |
|---|---|---|
| The relay | see when and how much is sent, and which Telegram account paired; delay, drop, reorder or replay envelopes; stop the console working | read the contents; forge, alter or replay a decision or a stop; approve; loosen anything; lift a stop |
| Telegram (carries the pairing link) | the same as the relay for the link | enroll its own device: the link holds no secret, and the code you type covers both sides' keys and a nonce from each side, fixed in turn (whoever is in the middle must commit before it sees Leeway's nonce, so it cannot search for a key that gives your code) |
| Someone who sends you a pairing link (phishing) | make your phone show their pairing; a phone that is already a console asks "Add another machine?" with both key fingerprints; if they also talk you into typing a code they send you, the phone becomes a console of their machine too (that machine names itself, so check the full key fingerprint against your terminal; your own machine stays paired and stoppable) | get your PIN or its check key (the phone sends it only after you type the code that only your own terminal shows), become your console without a code you typed, or switch an existing console to their machine without you finishing a pairing and choosing it |
| A thief with your unlocked phone | open the Mini App; deny; stop | approve without the PIN; more than 4 wrong tries |
| An agent on your machine (same OS user) | what it can already do there: read Leeway's files, show you a misleading summary on the phone (as it could in the terminal or a Telegram message); with the machine key file it can also answer "STOP ok" to the phone without stopping anything, as it can fake a stop in the terminal or kill the Telegram bot today, so after a STOP that matters, check with `leeway-mcp status` from a terminal you trust | enroll a device (needs your passphrase), use the phone's key, make an approval you did not sign count |

**The Mini App host.** A web app's code comes from the site that serves it. If that host served altered code while you
had the app open, that code could use the phone's key (it cannot copy it) and read the PIN as you type it. It could then
approve requests your agent already made and that are still pending, within the mode and cap, and deny or stop. It still
could not loosen any limit, change what an approval covers, approve after expiry, lift a stop, or act after
`leeway-mcp console revoke`, and each approval it made would be told in the Telegram owner chat. If you do not want to
extend that trust, keep the phone deny-only (the default for a new pairing: it views, denies and stops), pair with a low
`--max-usd`, or set `LEEWAY_CONSOLE_APPROVE=deny-only`. Telegram owner-chat approvals already place a similar
trust in Telegram and in whoever holds the bot token, with more power (they can also create grants and sessions).

When the relay is down, nothing else changes: the terminal, Telegram, decision links and passkeys work as before.

## Limits and timings

- **Approve while spending is stopped**: refused with `stopped` and nothing is recorded; a deny still works. Resume from
  the terminal first.
- **STOP freshness**: Leeway takes a STOP whose time is up to 7 days off its own clock (a decision keeps the 5-minute
  window), so a phone with a wrong clock never gets a STOP refused as expired. A STOP while an earlier console STOP is in
  force answers "already in force" without a new ledger entry. A STOP is also taken while the ledger fails verification,
  wherever the damage is.
- **Answers to copies**: a command the relay hands over again is answered once more at most, with what was done (the
  approval's status or the stop, read back from the ledger, also after a restart); after that copies are dropped without
  any work. Each poll gives at most 5 such "no" or "already done" answers and spends at most 150 ms; a phone's commands
  are limited to 100 at once, then 20 a second.
- **Pairing flood**: the relay opens at most 10 pairings a minute per network and holds at most 2 000 open pairings; a
  pairing lasts 10 minutes.
- **Pairing waits (phone)**: the phone waits 2 minutes for Leeway's answer to its commitment, then stops and drops the
  mailbox it claimed; after the owner typed both codes it waits until the pairing expires (10 minutes) for Leeway's
  answer to its `pair-confirm`. The console the phone already is keeps running meanwhile.
- **Several machines (phone)**: the machine shown gets the usual long-poll; every other machine this phone is a console
  of is asked every 20 seconds (every 3 seconds while a STOP sent to it has no answer), so its state, its STOP and its
  count stay current within the relay's per-account limits. At most 8 pairings per Telegram account (relay).
- **Pending requests on the phone**: each state lists at most 50 pending requests, the largest value first (a request
  with no known value counts as the largest), then the oldest, and says how many are pending in all (`pending_total`):
  the phone shows "+N more waiting" for the rest. A request is never left out because newer requests arrived; only 50
  more important ones can push it into "+N more". `leeway-mcp approvals` lists the 20 newest requests and then every
  older request that is still pending, in the same order (its header says so: unknown value first, then the largest
  value, then the oldest).
- **Clock offset after a long relay delay**: the phone takes Leeway's clock from signed samples. A relay that held back
  three of Leeway's states for hours and then hands them over at once, while it reports Leeway online, can shift that
  offset by those hours. Then the phone shows the state as stale, a STOP still counts (7-day window), and the first
  approve or deny may come back `expired`; its answer is a round-trip sample that corrects the offset, so the next
  command counts. A relay can delay commands anyway; it cannot make one count that the owner did not sign.
- **Pairing confirmations**: until the pairing expires, Leeway reads every `pair-confirm` it receives. Only one signed by
  the phone key committed in this pairing and carrying the HMAC of the terminal's own code counts; others are ignored.
  The one try that matters is the owner's: the phone's code typed into the terminal (one try) and the terminal's code
  typed into the phone (five tries, checked on the phone; a wrong one sends nothing).
- **Takeover**: when the process that runs the link dies, another Leeway process takes over when the 30-second lease
  runs out: the review measured 27.9 s from the crash to the answer of a queued STOP. That is the STOP delay to expect
  after a crash; `leeway-mcp stop` and `/stop` in the Telegram owner chat do not wait for it.
- **Same OS user**: anything that runs as your OS user can read the machine's key file and the device file. It can show
  the phone a misleading state or answer a STOP "ok" without stopping (see the trust model), revoke a device, or keep the
  link off by rewriting its lease. It cannot enroll a device (needs your passphrase), use the phone's key, find the PIN
  (the PIN check key is useless without the phone's secret), or make an approval you did not sign count. OS-user isolation
  (docs/ISOLATION.md) is the fix.
- **Storage**: on every write, `approvals.json` drops finished requests older than 7 days and keeps at most the newest
  2 000 finished ones (pending requests always stay); the phone's state is built once per change and shared by every paired phone.

## Insights (optional)

With `LEEWAY_CONSOLE_INSIGHTS=on`, the state Leeway sends to the paired phone also carries `insights`: a summary of the
last 14 UTC days for the Mini App's Insights screen. It is off by default; any value other than `on` leaves it off.

- What it holds: paid (count and USD), held for the owner (count, USD, how many were approved, denied, expired or are
  still open), refused by policy (count and USD), STOPs, a row per day, the top merchants, chains, assets and agents
  (6 each, the rest as "Other"), the 6 most common reasons Leeway held or refused, the median time the owner took to
  decide and through which channel, up to 8 budget sessions with what was used of their budget, and the 5 largest
  payments. No ledger entries, entry hashes or transaction hashes.
- Where it comes from: the verified ledger only, counted the way `leeway-mcp ledger export` counts it (exact decimal
  sums, UTC days). A ledger that fails verification sends no summary.
- Size: each list is capped and every text field is cut; the whole section stays under 16 KiB (above that, sessions,
  then the largest payments, then the reasons are left out, and the section says which).
- Privacy: it travels only inside the state envelope (signed by this machine, encrypted to the phone); the relay sees
  its size, not its content. Nothing new is written to disk. It names merchants and counterparties, as the pending
  requests already do; leave it off if the phone should see only today and what is waiting.
- It decides nothing: like `today`, it is display data.

## Files

`~/.leeway-mcp/console/`: `machine.json` (the machine's private keys, mode 600), `devices.json` (enrolled devices: public
keys, the owner's signature, the mailbox token and the PIN check key), `seen.json` (nonces already used), `seq.json`,
`pair.json` (an open pairing, for 10 minutes), `link.lease` (which process runs the link), `link-status.json` (what the
link last did: times, process id, relay host, a short error; display data for doctor and `console status`, never a token). The ledger records
`console_enrolled` and `console_revoked`; a revocation counts whatever devices.json says.

Protocol for implementers of the Mini App and the relay: the reference phone client is
`server/test/owner-console-phone.js` (WebCrypto only).
