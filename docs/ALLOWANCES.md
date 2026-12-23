# Allowance watchdog: which token allowances are still open, and which to revoke

> In development on the `feat/next-allowances` branch. Not on npm yet.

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
trouble), else **0**. **1** is a usage or configuration error. A scan window that could not be covered in full is a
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
the chain are cut to printable ASCII, and at most 300 pairs are read per chain.

## Revoking

Each row that is not OK names the exact call:

- ERC-20: the MCP tool `revoke_allowance` with `{chain, token, spender}`. It sends `approve(spender, 0)` to the token.
- Permit2: the MCP tool `send_transaction` with `{chain, to: Permit2, data, value: "0"}`, where `data` is Permit2
  `approve(token, spender, 0, 0)`.

Both go through Leeway's normal signing gate: simulation, then policy, then owner approval when the policy asks. The
watchdog adds no signing path and signs nothing itself. What the gate makes of them today:

- The ERC-20 revoke is a proven revoke (`contracts.js`: a token Leeway knows, or an ERC-20 with a live allowance to
  that spender), so the strict contract-call rule does not ask for a human because of the calldata. It still meets the
  limits and the policy. On the `feat/next-stop` branch it also passes the stop switch on a token Leeway knows.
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
- Alerts: a radar rule that warns in Telegram when a new unlimited allowance appears, with a revoke button, is the next
  step (roadmap item "Allowance watchdog").
