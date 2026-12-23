# Allowance watchdog: which token allowances are still open, and which to revoke

> **New in 1.9.0** (not on npm yet).

An allowance outlives the trade it was granted for. An unlimited `approve` to a router you used once, or a Permit2
allowance to a contract you no longer recognise, can drain the wallet months later. `leeway-mcp allowances` reads the
chain and lists every ERC-20 and Permit2 allowance the agent wallet (or any address) still has open, rates each one,
and prints the exact revoke.

It is read-only: it signs nothing and writes nothing, not even Leeway's state files.

```bash
leeway-mcp allowances                                   # the agent wallet, on the chains execution is enabled for
leeway-mcp allowances --chain base,4663                 # by name or chain id (4663 = Robinhood Chain)
leeway-mcp allowances --address 0xabc... --chain base   # any address (the revoke must then come from that wallet)
leeway-mcp allowances --json                            # for scripts and cron
leeway-mcp allowances --days 30 --stale-days 14         # scan window and stale age (defaults 90 and 60)
leeway-mcp allowances --token 0xtoken...                # add a token to the candidates (repeatable)
```

Exit code: **3** when a row says REVOKE (critical or high), else **2** when an allowance could not be read live (RPC
trouble) or event pairs on unknown tokens were left unread (see below), else **0**. **2** is also a usage error (an unknown option or chain, a malformed value: no verdict either way); **1** is a failure (no agent wallet, an invalid configuration). [EXIT_CODES.md](EXIT_CODES.md) A scan window that could not be covered in full is a
warning (`scanned.events_complete: false` in JSON), not an exit code, because public RPCs rarely allow a full scan.

## Sample output

```text
allowances of 0x1111111111111111111111111111111111111111 on base-sepolia (chain 84532) · the agent wallet
  events: blocks 0..3000000 (since about 2026-10-14), every contract, 152 request(s), 9 pair(s) found; 12 pair(s) read live
  8 open: 2 critical, 2 high, 1 medium, 2 low, 1 ok · 1 revoked (0) not shown · 1 expired Permit2 allowance(s) not shown

CRITICAL  USDC 0x036cbd53842c5426634e7929541ec2318f3dcf7e
          spender 0xdddddddddddddddddddddddddddddddddddddddd · a contract · amount 5 · approved about 2026-12-22
          - spender is on LEEWAY_DENYLIST
          - spender is not one Leeway knows (Permit2, pinned routers, your allowlists)
          revoke: revoke_allowance {"chain":"base-sepolia","token":"0x036cbd53842c5426634e7929541ec2318f3dcf7e","spender":"0xdddddddddddddddddddddddddddddddddddddddd"}  (approve(spender, 0) on the token, through the policy gate)

HIGH      Permit2 USDC 0x036cbd53842c5426634e7929541ec2318f3dcf7e
          spender 0x6666666666666666666666666666666666666666 · a contract · amount unlimited · expires 2027-01-01 · approved about 2026-12-22
          - unlimited allowance to a spender Leeway does not know
          revoke: send_transaction {"chain":"base-sepolia","to":"0x000000000022d473030f116ddee9f6b43ac78ba3","data":"0x87517c45…","value":"0"}  (Permit2 approve(token, spender, 0, 0), through the policy gate)

MEDIUM    JUNK?[31m 0x7777777777777777777777777777777777777777 (token not known to Leeway)
          spender 0x5555555555555555555555555555555555555555 · a wallet · amount 1 · approved about 2026-12-21
          - allowance to a wallet (not a contract): a classic drainer pattern
          revoke: revoke_allowance {"chain":"base-sepolia","token":"0x7777777777777777777777777777777777777777","spender":"0x5555555555555555555555555555555555555555"}  (approve(spender, 0) on the token, through the policy gate)

LOW       USDC 0x036cbd53842c5426634e7929541ec2318f3dcf7e
          spender 0x000000000022d473030f116ddee9f6b43ac78ba3 (Permit2) · a contract · amount unlimited
          - unlimited allowance to Permit2: the usual Permit2 setup; what Permit2 may move for each spender is listed as permit2 rows
          - no approval in the last 90 days (more than 60): revoke what you no longer use
          revoke: revoke_allowance {"chain":"base-sepolia","token":"0x036cbd53842c5426634e7929541ec2318f3dcf7e","spender":"0x000000000022d473030f116ddee9f6b43ac78ba3"}  (approve(spender, 0) on the token, through the policy gate)

OK        USDC 0x036cbd53842c5426634e7929541ec2318f3dcf7e
          spender 0x8888888888888888888888888888888888888888 (LEEWAY_CONTRACT_ALLOWLIST) · a contract · amount 3 · approved about 2026-12-22
```

This is the offline test chain of `server/test/allowance-watch.js` (`ALLOWANCE_WATCH_PRINT=1 node test/allowance-watch.js`
prints it in full; three of its eight rows and the Permit2 calldata are cut here). The token named `JUNK?[31m` shows the
symbol cleaning: the chain answered a terminal escape sequence, and only printable characters are kept.

## Where the candidates come from

The live value decides; events only nominate candidates.

1. **Approval events naming the wallet as owner.** ERC-20 `Approval(owner, spender, value)` and Permit2's
   `Approval(owner, token, spender, amount, expiration)` and `Permit(...)`, read with `eth_getLogs`, newest first, over
   the last `--days` (default 90). The chunk size adapts to the RPC: a range limit the RPC names in its error is used
   as is, otherwise the chunk halves. After the first chunk works, four ranges are asked at a time.
2. **Pairs checked directly, whatever the logs say.** Every candidate token against every spender Leeway itself knows:
   - candidate tokens: Leeway's curated tokens for the chain, x402 USDC, tokens the agent used in the ledger, `--token`;
   - known spenders: Permit2, the pinned KyberSwap router, the x402 `upto` Permit2 proxy (as a Permit2 spender),
     contracts in `LEEWAY_CONTRACT_ALLOWLIST`, and the exact pairs of `LEEWAY_APPROVE_ALLOW`.
   This finds old allowances to these spenders even where the RPC keeps no old logs.

Each candidate is then read live: `allowance(owner, spender)` on the token, and `allowance(owner, token, spender)` on
Permit2. A revoked allowance (0) is not shown (`summary.revoked_seen` counts the ones events named). A Permit2 allowance
past its expiration is not shown either (`summary.permit2_expired`): Permit2 refuses to use it. A Permit2 allowance on a
token whose ERC-20 allowance to Permit2 is 0 is listed but marked dormant: it moves nothing until that allowance is
granted again.

### What public RPCs allow (checked 2026-12-22)

| RPC | Log queries |
|---|---|
| `base-rpc.publicnode.com` and the other PublicNode endpoints | an address filter is required; at most 50,000 blocks per query; older blocks answer HTTP 403 ("archive requests") |
| `ethereum-rpc.publicnode.com` | the same, and only the most recent blocks: a scan covers hours, not days |
| `rpc.mainnet.chain.robinhood.com` (4663) | no address filter needed, at most 30,000 blocks per query, rate-limited (HTTP 429) after a few hundred queries |

So on most public RPCs the scan filters on the candidate tokens and Permit2 (the report says so), and on fast chains it
covers days rather than months within the default budget of 200 log requests (`--max-requests`). An approval on a
token that is not a candidate, granted before what the RPC keeps, is not seen. For a full picture, point
`LEEWAY_RPC_<CHAIN>` at a node that allows address-less log queries over its whole history (your own node or a paid
endpoint); the report header always says what was covered:

- `scanned.log_filter`: `every contract` or `candidate tokens and Permit2 only`;
- `scanned.from_block` / `from_date`: how far back the scan got;
- `warnings`: every limit met (address required, range limit, archive limit, rate limit, ranges skipped, budget).

An RPC that rate-limits is asked again after a pause (log queries twice, allowance reads three times). An RPC that
fails three log ranges in a row with an unexpected error ends the scan. Nothing is ever thrown away silently: a read
that failed is listed under `unreadable`, and the exit code is 2.

## Risk per row

The highest flag sets the severity. critical and high say **REVOKE**, medium and low **REVIEW**, a row without flags is
**OK**.

| Severity | Flag | When |
|---|---|---|
| critical | `denylisted` | the spender is on `LEEWAY_DENYLIST` (the anchored owner state's list when it can be read) |
| critical | `screening_list` | the spender is on the OFAC list or the bundled malicious-address list ([SCREENING.md](SCREENING.md)) |
| high | `spender_eoa` | unlimited allowance to a wallet (no contract code, or EIP-7702 delegated code): a classic drainer pattern |
| high | `unlimited_unknown_spender` | unlimited allowance to a spender Leeway does not know |
| medium | `spender_eoa` | a limited allowance to a wallet |
| medium | `unlimited` | unlimited allowance to a spender Leeway knows (an exact amount is enough; Leeway itself approves exact amounts) |
| low | `unknown_spender` | a limited allowance to a spender Leeway does not know |
| low | `unlimited_permit2` | unlimited ERC-20 allowance to Permit2: the usual Permit2 setup; what Permit2 may move is listed per spender |
| low | `stale` | last approved more than `--stale-days` ago (default 60), or no approval event in a window scanned in full |
| low | `long_expiry` | a Permit2 allowance valid for more than 30 more days |

"Unlimited" means 2^96-1 or more. Some tokens store a smaller integer for an infinite approval (UNI answers 2^96-1),
and an infinite approval below 2^256-1 shrinks with each transfer on tokens like WETH9, so only a threshold catches
both. 2^96 base units is more than any real balance of a token with up to 18 decimals.

Spender "known to Leeway" means the list under "Pairs checked directly". It is not a verdict on any other contract:
Leeway does not call a reputation service here (the MCP tool `list_allowances` does, with GoPlus).

Events can be emitted by any contract, so a junk token can nominate itself and answer `allowance()` with anything.
Rows on tokens Leeway does not know say so (`token.known: false`, "token not known to Leeway"), token symbols read from
the chain are cut to printable ASCII (`token.source` says where the token came from: `curated` and `x402` symbols are
Leeway's own, the others are what the contract says about itself), and at most 300 pairs are read per chain, in this
order, so a flood of junk Approval events cannot push a real pair out of view:

1. **Always read:** event pairs on a candidate token (only that token's contract can emit its Approval events), the
   `LEEWAY_APPROVE_ALLOW` pins, and every candidate token against every spender Leeway knows. A token that is a
   candidate only because the agent used it (the ledger) may be the attacker's own contract, which can emit any number
   of Approval events naming the wallet: only its first 10 event pairs (unlimited, then newest) are read here, the rest
   go to step 3. Its pairs with the spenders Leeway knows are always read.
2. Event pairs on other tokens to a denylisted or screening-listed spender (at most 50).
3. The other event pairs: unlimited amounts first, then the newest, at most 5 per emitting contract in the first round.
   When they do not all fit, half the room goes by that order and half to a window that moves pass by pass in the
   allowance alerts, so every pair is read within a few passes. The report says how many were left unread
   (`scanned.untrusted_skipped`, "N pair(s) on unknown tokens not read this time"); `scanned.trusted_complete` stays
   true as long as every pair of step 1 was read.

## Revoking

Each row that is not OK names the exact call:

- ERC-20: the MCP tool `revoke_allowance` with `{chain, token, spender}`. It sends `approve(spender, 0)` to the token.
- Permit2: the MCP tool `send_transaction` with `{chain, to: Permit2, data, value: "0"}`, where `data` is Permit2
  `approve(token, spender, 0, 0)`.

Both go through Leeway's normal signing gate: simulation, then policy, then owner approval when the policy asks. The
watchdog adds no signing path and signs nothing itself. What the gate makes of them today:

- The ERC-20 revoke is a proven revoke (`contracts.js`: a token Leeway knows, or an ERC-20 with a live allowance to
  that spender), so the strict contract-call rule does not ask for a human because of the calldata. It still meets the
  limits and the policy. It also passes the stop switch (1.9.0) on a token Leeway knows.
- The Permit2 revoke grants nothing (`onchain.js isRevokeCall` reads it as a revoke), but the strict rule proves only
  ERC-20 and operator revokes on-chain, so a call to Permit2 needs a human unless Permit2 is in
  `LEEWAY_CONTRACT_ALLOWLIST`. Expect an approval request for it.

With `--address` for a wallet that is not the agent wallet, the agent cannot revoke for it: each row says to send the
same call from the wallet that owns the allowance.

## Not covered

- NFT approvals (`setApprovalForAll`, ERC-721 `approve`): ERC-721 Approval events are skipped.
- EIP-2612 `permit` signatures that were signed but never submitted: they leave no event and no allowance until used.
- Allowances granted by a Safe or smart account other than the agent wallet: pass its address with `--address`.
- An MCP tool for the agent (`allowances_check`): adding one changes the public tool count (36), which the README, the
  site and the tests pin, so it is an owner decision. The existing `list_allowances` tool stays as it is.

## Alerts (`LEEWAY_ALLOWANCE_ALERTS=on`)

> **New in 1.9.0** (not on npm yet). **Off by default**: `LEEWAY_ALLOWANCE_ALERTS=on` turns it on.

With alerts on, a Leeway server (stdio, HTTP or the MCP gateway) runs the same reads as `leeway-mcp allowances` for the
agent wallet on every execution chain, and tells you when a **new risky allowance** appears: a card in the Telegram owner
chat with a **Revoke** button, and the same text on Slack, Discord, email and the approval webhook (without a button).

```text
Leeway radar · new risky allowance  [high]
The agent wallet 0x1111…1111 on base-sepolia has a new allowance:
Token: USDC 0x036cbd53842c5426634e7929541ec2318f3dcf7e
Spender: 0xaaaa…aaaa · a contract
Amount: unlimited · approved about 2026-12-22
• unlimited allowance to a spender Leeway does not know

Revoke sets it to 0 (approve(spender, 0) on the token) through Leeway's policy gate: simulated, checked against your
policy, and sent to you for approval if the policy asks. It moves no funds (gas only). ...
[ ⛔ Revoke (set it to 0) ]
```

### What alerts

A row alerts when it carries one of these flags (table above): `denylisted`, `screening_list` (critical), `spender_eoa`,
`unlimited_unknown_spender` (high), `unlimited` (medium: unlimited to a spender Leeway knows), `unknown_spender` (low).
The usual unlimited ERC-20 allowance to Permit2 (`unlimited_permit2`), `stale` and `long_expiry` never alert.

"New" means: a (chain, wallet, kind, token, spender) pair the watchdog has not seen, or one that got riskier since it was
last read: it became unlimited, a limited amount grew, it gained a flag above, or a newer Approval event re-granted it
(revoked, then approved again). The same allowance on the next pass sends nothing.

**Baseline.** The first pass that read every pair on a token Leeway knows (`trusted_complete`) only records what is open. If risky allowances were already open, it
sends one summary line ("N risky allowance(s) were already open ... run `leeway-mcp allowances`") and no cards. Whether
the first pass should send a card for each of them instead is an open owner decision.

**No false alerts from RPC trouble.** Only an allowance read live from the chain is a row; a read that failed is not one,
and a row that is missing is never taken as a change. A pass whose chain head or reads failed does not establish the
baseline, so an RPC outage at start does not turn every open allowance into a "new" one later.

**Tokens Leeway does not know.** Any contract can emit `Approval(owner = the agent wallet, ...)` and answer
`allowance()` with anything, so a new allowance on a token that is not a candidate (curated, x402, one the agent used)
gets no card of its own and no button. New ones fold into **one summary per chain** ("N new allowance(s) on tokens
Leeway does not know"), listing up to 8 as "unknown token `0x…` (calls itself “USDC”)" with the spender, amount and
flags; a symbol is never shown as if it were verified. It goes out at most once an hour; more of them in the meantime
join the summary that waits. On such a token only a new pair or a new flag counts as new (its contract can answer a
bigger amount or emit a newer event at will). Revoking one is deliberate: verify the contract, then use the exact call
from `leeway-mcp allowances` through the agent (`revoke_allowance`, through the gate).

**Partly blind.** When a pass could not read every candidate (more junk event pairs than one pass reads, or reads that
failed), the owner gets one notice: "allowance alerts partly blind on <chain>: found N pair(s), read M". Skipped junk
pairs say so at once; failed reads only when the second pass in a row fails too. At most one notice a day per chain.
The scan window only moves on a pass that read everything, so pairs a pass skipped stay in the next window.

### When it reads the chain

- Soon after the server starts, then every `LEEWAY_ALLOWANCE_ALERTS_INTERVAL_MIN` minutes (default 15, 5 to 1440).
- 20 seconds after a ledger entry that may have granted an allowance (an `approve`, `increaseAllowance`, Permit2
  `approve` or `permit` call, or a swap), whatever the interval.
- The first pass scans `LEEWAY_ALLOWANCE_ALERTS_DAYS` of Approval events (default 90); later passes scan the time since
  the last complete pass plus an hour (at least a day). The pairs Leeway knows are read every pass. Each pass uses at most
  `LEEWAY_ALLOWANCE_ALERTS_MAX_REQUESTS` log requests (default 200); the public RPC limits above apply.

### Delivery, dedup and rate limit

The state is `allowance-alerts.json` next to the ledger (the seen pairs, the cards, the queue), read and written under
its own file lock. Several Leeway processes on one state folder (two MCP clients, a gateway) share it: a pass is skipped
while another process checked the chain within the interval, and a card is taken out of the queue under the lock before
it is sent, so it is sent once.

At most `LEEWAY_ALLOWANCE_ALERTS_MAX_PER_HOUR` cards an hour (default 6, 1 to 60). A critical card (denylisted or listed
spender) on a token Leeway lists (curated, x402) is never held back and does not count. The rest wait in the queue,
highest severity first, and follow as the limit allows. Cards on tokens Leeway lists go first, then cards on tokens it
knows only from the ledger (the agent used them; such a token may be the attacker's own contract), which use at most
half the hourly budget, critical ones included; the summary of unknown tokens has its own budget (one an hour) and is
never sent ahead of them. At most 60 cards on listed tokens and 20 on ledger tokens wait in the queue; more fold into
the summary. A card that reached no
channel is tried again (three attempts). A queued card for a pair is replaced by a newer one for the same pair. A card
whose send was cut off (the process exited mid-send) goes back to the queue once it has been 'sending' for two minutes
and is sent by the next process, with the same id (a send still running in a live process is left alone for ten
minutes).

### The Revoke button

- Only a press from the owner chat counts (any other chat: "Not authorised"; a bot or chat other than the anchored one
  decides nothing). In team mode only a registered approver may press it. The button carries the card id and a tag
  bound to the chain, wallet, token and spender it showed: a press only revokes what its message showed.
- The press runs the MCP tool's own path: `revoke_allowance` (`approve(spender, 0)` on the token) through
  `execute.js`: simulation, policy, owner approval when the policy asks. **No new signing path**: the alert module never
  builds or signs a transaction; `revokeAllowance` builds the calldata from the token and spender.
- Policy allows it (a $0 call usually does): it is signed and sent, and the chat gets the transaction hash.
- Policy asks for a human (a velocity limit, a team quorum): the normal approval card follows.
  Approve it there, then press **Send the approved revoke** on the alert: the second press passes the approval id to the
  same path (the approval is bound to that exact call and is single-use). The agent could use the same approval only for
  the same revoke.
- Already 0: "nothing to revoke", nothing signed, and the button reads **✓ Nothing to revoke**. Refused (a deny, unattended mode where it would wait for a human) or
  failed: the reason, and the button stays for a retry.
- The revoke is recorded in the ledger like the agent's own `revoke_allowance` (a $0 transaction that counts toward
  `LEEWAY_MAX_TX_PER_HOUR`). A revoke on a token Leeway knows passes the stop switch (1.9.0).
- Execution off (`LEEWAY_EXECUTION=off`) or no agent key: the press answers with the error, nothing is signed.

**Permit2 allowances get no button.** Their revoke is `send_transaction` to Permit2 with `approve(token, spender, 0, 0)`;
a call to Permit2 is a strict contract call, so the gate always asks for the owner's approval (unless Permit2 is in
`LEEWAY_CONTRACT_ALLOWLIST`). The card says so and points to `leeway-mcp allowances --chain <chain>` for the exact call.

### Settings

| Setting | Default | Config file |
|---|---|---|
| `LEEWAY_ALLOWANCE_ALERTS` | `off` | can only turn it on |
| `LEEWAY_ALLOWANCE_ALERTS_INTERVAL_MIN` | 15 (5 to 1440) | can only lower it |
| `LEEWAY_ALLOWANCE_ALERTS_MAX_PER_HOUR` | 6 (1 to 60) | can only raise it |
| `LEEWAY_ALLOWANCE_ALERTS_DAYS` | 90 (1 to 3650) | can only raise it |
| `LEEWAY_ALLOWANCE_ALERTS_MAX_REQUESTS` | 200 (1 to 10000) | can only raise it |

An invalid value is a configuration error: the server refuses to start. A Revoke press that reaches a Leeway process
where alerts are off (another client started with other settings) answers "Allowance alerts are off in this Leeway
process"; nothing runs. The spend firewall process (`leeway-mcp firewall`) never starts allowance alerts: when it
polls the same Telegram bot as a server with alerts on and receives a Revoke press, it gives that answer too, and
nothing is revoked. Run `leeway-mcp allowances` and revoke with the call its row names ([Revoking](#revoking)).

### Limits

- `allowance-alerts.json` is a plain file in the state folder. An agent that can write the state folder can pre-seed a
  pair as seen and so silence its alert (the same holds for `radar.json`); a record or a delivery time dated in the
  future is ignored and dropped, so the pre-seeded record lasts at most until the pair is read again with a higher
  risk. Deleting the file starts a new baseline (risky allowances then open go into the one summary line, not cards).
  `leeway-mcp allowances` reads the chain and shows every pair on a token Leeway knows regardless. Isolating Leeway
  from the agent ([AGENT_PROOF.md](AGENT_PROOF.md)) is the fix.
- Approvals on a token that is not a candidate, granted while the server was down for longer than the scan window and
  on an RPC that keeps no older logs, are not seen until a new Approval event names them.
- RPC cost: one pass is the same reads as one `leeway-mcp allowances` run (fewer after the first, shorter window).
- Owner decisions: alerts on by default or not; cards for allowances already open at the first pass; whether `unknown_spender`
  (a limited allowance to a contract Leeway does not know) should alert or stay in the report only.

