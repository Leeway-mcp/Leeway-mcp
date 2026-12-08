# Design note: look-alike recipients on the server (address poisoning)

_Status: new in 1.1.0 (npm publish pending). Server side of threat model rows S42 and
F11; Leeway Guard has had the browser side since 0.2 (G2). Revised after an internal red-team review (AD-1 to AD-4,
below)._

## Problem

Address poisoning: a scammer watches an account, grinds a vanity address that shares the first and last hex characters
with one of its real counterparties, and sends a zero-value or dust transfer from it (or a fake zero-amount
`transferFrom`) so that the look-alike shows up in the history. The next payment is copied from the history, and goes to
the scammer. Wallets show `0x1a2b…9f0e`, so a look-alike that matches those characters reads the same.

Agents are as exposed as people: they read transaction history (explorers, indexers, previous tool results) and copy
addresses from it, and a prompt injection can hand them a look-alike directly. Leeway Guard flags a look-alike in the
browser (`extension/lib/poison.js`), but the MCP server and the Firewall had no such check: a $0.50 transfer to a
look-alike passed under the micro-allowance, and a grant, session or mandate could cover a larger one.

## Rule

The same rule as Guard, from the same code: `server/src/lookalike-core.js`, which `extension/scripts/sync-core.mjs`
copies to `extension/lib/lookalike-core.js` (Guard imports its constants and `showDiff` from there; `--check` in CI and
`npm test` fails on drift).

- **Look-alike:** a 0x address that is **not** known, but shares the first `N` hex characters after `0x` and the last
  `M` hex characters with an address that **is** known. Case never matters (an EIP-55 checksum is only case); the zero
  address and non-addresses (merchant hosts) are never compared.
- `N` = `LEEWAY_LOOKALIKE_PREFIX`, `M` = `LEEWAY_LOOKALIKE_SUFFIX`: whole numbers from 3 to 6, default 4 and 4 (Guard's
  rule). Lower is stricter: a poisoner who grinds 5 + 5 characters also matches 4 + 4, so a higher value only misses
  more; below 3 + 3 ordinary addresses would collide too often (2 + 2 is 1 in 65,536 per known address). An invalid value
  is a configuration error (the server refuses to start) and falls back to 3, the most sensitive setting; a config file
  may only lower them (`configfile.js` NUM).
- **An exact known address is never a look-alike**, whichever list knows it. Two known addresses that look alike (the
  owner confirmed both) are both fine.
- The known set is **chain-agnostic**: an address is the same on every EVM chain, and poisoners copy across chains.
- Guard additionally warns on a suffix-only match (Review). The server does not: it has no "review" level, and holding
  every 1-in-65,536 suffix match for a human would be noise.

## Known set

What "a counterparty you used before" means on the server:

1. **The verified ledger.** A spend entry's `counterparty` and, for x402 / MPP, its `payTo` (recorded since this change,
   lower case, through `cleanMeta`). Only entries ingested while the hash chain verifies count: an entry after a break is
   never trusted to make an address known. The ledger records only what the agent sent, so only counterparties the
   owner meant become known (internal red-team review AE, before release):
   - an **owner approval** covered the spend (`approval` / `approvedBy: approval:<id>`), whatever its value: its
     counterparty and its pay-to;
   - the spend moved at least **$0.01** (`LOOKALIKE_KNOWN_MIN_USD`) and was charged to a **grant, session or intent
     mandate** the owner made: its counterparty (the pay-to of an x402 / MPP spend under a host grant counts as below);
   - the address was paid at least $0.01 on **two different UTC days** (`LOOKALIKE_KNOWN_DAYS`) without an owner:
     counterparty and pay-to.

   A single payment the policy let through on its own never makes an address known: a poisoner paid once (a look-alike
   merchant pay-to, a micro-payment a prompt-injected agent sent) must not turn the genuine address into the
   "look-alike" the next payment is held for. A $0 action or dust never counts (the zero-value transfer is the
   poisoner's own move). The cost: a new counterparty paid on one day only is not known yet, so a look-alike of it is
   not caught until the second day, an approval, a grant or the configuration names it. The days are UTC calendar
   days (the entry's `day`), not 24-hour periods: two payments minutes apart, one before and one after 00:00 UTC, count
   as two days, so a poisoner who is paid twice across midnight UTC makes its address known. Accepted for 1.1.0 and
   documented (docs/SCREENING.md, release notes); the second day still needs a second payment of $0.01 or more.
   **Journalled spends** (a busy ledger lock, `ledger.pending.jsonl`) keep an owner approval only when `approvals.json`
   shows it used by that spend; otherwise they count as payments the policy let through.
   **Confirmed look-alikes:** when an owner approval covers a spend that carried look-alike hits, the entry records those
   addresses (`confirmed`, at most 16), and they are known from then on, wherever the spend found them (a token recipient
   whose ledger counterparty is the token contract, a forwarded transfer, a recipient in the calldata). Only an entry with
   an owner approval is read for `confirmed`.
2. **The owner's own configuration:** `LEEWAY_ALLOWLIST` and the addresses in `LEEWAY_COUNTERPARTY_LIMITS`, read once,
   **from the environment as it was before a config file was merged** (`loaded.envBefore`, the snapshot Leeway Verified
   uses) or from a trusted file. An untrusted config file (one the agent's OS user can write, and every file on Windows)
   may add an allowlist or a counterparty budget, because that only tightens spending, but it never makes an address
   known: otherwise an agent that writes `LEEWAY_COUNTERPARTY_LIMITS=<look-alike>=5` there would turn the look-alike into
   a known address that the micro-allowance and grants pay (red team AD-2).

Not in the set: incoming transfers (the server has no indexer; the classic "dust first contact" is not observable, see
Limits), allowance spenders (the ledger records the token contract as the counterparty of an approve), grant and mandate
counterparties that were never paid, and approvals that were requested but not used.

## Decision: needs_approval, not deny

A look-alike is **`needs_approval`**, with two texts (red team AD-4):

- **The agent, `policy_check` / `policy_explain`, every tool result (`approval_status`, `list_approvals`, the MCP Apps
  card) and Firewall clients** get a shortened diff of both addresses, never the known address in full and never where
  it is known from, so the check is no oracle for whom the owner pays:

  ```
  look-alike address: 0x1a2b…cccccc…9f0e looks like a counterparty known to the owner (0x1a2b…333333…9f0e; same first 4
  and last 4 hex characters, a different address); possible address poisoning, so the owner must compare the full
  address (no micro-allowance, grant, session or mandate covers it)
  ```

  The decision carries `lookalike: [{address, looks_like}]`: the target in full (the agent's own input) and the shortened
  diff of the known address.
- **The owner's approval channels (Telegram, Slack, Discord, email, webhook, decision links) and the CLI** get both full
  addresses and the source, recomputed from the targets when the approval is created (`lookalikeOwnerReasons`; the
  stored request keeps this text, and `agentApprovalView` shortens it again for the agent's tools):

  ```
  look-alike address: 0x1a2bcccc…cc9f0e looks like 0x1a2b3333…339f0e you paid before (same first 4 and last 4 hex
  characters, different in between: 0x1a2b…cccccc…9f0e vs 0x1a2b…333333…9f0e); possible address poisoning, so a human
  must compare the full address (no micro-allowance, grant, session or mandate covers it)
  ```

  (For a configured address: "from your allowlist or counterparty budgets".)

Why not a hard deny, as Guard's `DO_NOT_SIGN`:

- A genuinely new address that happens to match is possible (1 in 4.3 billion per known address at 4 + 4, more for a
  big ledger or a lower setting), and so is a legitimate counterparty that rotated to a vanity address. A deny could only
  be lifted by editing the configuration; an approval is lifted by the person who can compare the address.
- The person is exactly who address poisoning targets, so the approval message says what to compare and shows the
  differing middle of both addresses. Guard's user is the one signing; the server's approver is someone else, looking at
  a request the agent made.
- Sanctions are a deny because no human judgement changes them; a look-alike is a question only a human can answer.

**Never auto-allowed.** The check runs in layer 1 (`evaluateEnv`) and raises kind `lookalike`:

- the micro-allowance never applies (the decision is already `needs_approval`);
- a spend grant and a budget session are skipped while a look-alike is involved, even a grant or session naming the
  look-alike itself; the uncovered-reason says so ("a look-alike address is involved, and sessions and grants never cover
  one");
- an intent mandate never waives kind `lookalike` (not in `MANDATE_WAIVABLE`), and `claimMandate` refuses a prior
  decision that carries `lookalike` (its re-evaluation sees only the counterparty, not the parties);
- the approval request offers no grant and no session from it (`grantable` false, no `sessionHost`).

An owner approval covers it once (the approval is bound to the exact parameters as always). The spend is then recorded
with `approval` and the confirmed look-alike addresses (`confirmed`), so they are known from then on and the next payment
is an ordinary one (a grant can then cover it; red team AD-3).

## Where it is checked

Everything goes through `evaluate()`, so every spend path sees it:

| Path | Addresses compared |
|---|---|
| `send_transaction`, `execute_swap`, `revoke_allowance`, `simulate_tx`, Firewall `eth_sendTransaction` / `eth_signTransaction` / `wallet_sendCalls` (simulation) | The counterparty (recipient, the decoded recipient of a curated-token transfer, or the called contract) and `lookalike` from the simulation (`onchain.js`): **every traced transfer recipient**, whoever moved the value (a disperse contract, Multicall3, a router paying out of a pool, a forwarder: not only value leaving the agent's accounts; red team AD-1), every spender a right is **granted** to, and **every address-shaped word of every call's calldata** (`calldataAddresses`: 12 zero bytes then 20 bytes, at every byte offset, so nested and packed calls too; only words whose address part starts with 20 zero hex characters are skipped, numbers below 2^80 and padding, so an address with leading zeros and its look-alikes are read; at most 4,096 per call, and a call that reaches the cap needs the owner, fail closed: red team AE), so a bridge deposit whose recipient exists only in the calldata is compared. Never compared: the sender and its measured accounts, the planner's funding pull, a direct revoke call (an approval-type selector that grants nothing) and the spenders revokes name |
| `x402_pay`, `x402_quote`, MPP | The pay-to (the merchant host is not compared) |
| Firewall `eth_signTypedData*` | EIP-3009 recipient, permit / Permit2 spenders |
| `policy_check`, `policy_explain` | The recipient and the parties given |

A deny is sticky and skips the check. tools/list is unchanged (26 / 32 / 36).

## Performance

`lookalikeIndex` keeps a `Set` of known addresses and a `Map` from the look-alike key (`<first N>…<last M>`) to the
addresses that have it (almost always one). A check is one `Set` lookup per source plus one `Map` lookup: O(1) whatever
the ledger's size. The ledger index is built incrementally in `ingest()`, which already reads each new line exactly once
(the cache is rebuilt only when the file is rewritten), so no evaluation ever scans the ledger. Measured in
`test/lookalike.js`: 200,000 known addresses, 100,000 checks at about 2 µs each on a laptop (the test's budget is 50 µs);
memory is one string and one map entry per known address. The calldata scan is one pass (`indexOf` of 24 zero hex
characters) plus one O(1) lookup per candidate: 256 KiB of calldata with about 2,750 address words, each looked up in a
200,000-address index, takes about 10 ms; 256 KiB of zeros about 30 ms (the test's budget is 250 ms each); ordinary
calldata adds microseconds. The repository has no `docs/BENCHMARKS.md` on this base; ordinary decisions stay
sub-millisecond.

## Limits

- **Incoming dust is not seen.** The server records what the agent sends; it does not index the wallet's incoming
  transfers, so it cannot say "this address first appeared as a zero-value transfer to you". The check protects the
  payment the poisoning is after, which is what matters.
- **A look-alike paid first is known.** If the agent pays the look-alike before it ever pays the real address (for example
  an owner-approved first payment), the look-alike is in the set and the real address is the one held later. The
  approval message then names the look-alike as "paid before": the owner sees both addresses either way.
- **Spenders and unpriced counterparties are not remembered.** An approve records the token contract as its counterparty,
  so a look-alike of a spender approved earlier is not caught (every allowance grant needs a human anyway); an ERC-20
  transfer of a non-curated token records the token contract, not the recipient (unless an owner approval confirmed it
  as a look-alike).
- **Calldata encodings.** An address that is not word-shaped in the calldata (no 12 zero bytes before it, nibble-shifted,
  XOR-ed, compressed, or a non-EVM form) is not found there; a value that actually moves on this chain is still compared
  through the traced transfers. A cross-chain recipient encoded that way is not.
- **The agent's own address** is not in the set, so a look-alike of the agent's own wallet (a "send to yourself" lure) is
  caught only if the wallet was paid through Leeway before.
- **Merchant hosts** are not compared (look-alike domains are a different check).
- **A trusted config file** (owned by root, not group- or world-writable; never on Windows) is the owner's configuration,
  so its allowlist and counterparty budgets count as known.
- **Not shared with Guard's memory.** Guard keeps its own list in the browser (`storage.local`, never sent anywhere);
  the server's known set is its ledger. The rule is the same code, the data is not.
