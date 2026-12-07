# Design note: look-alike recipients on the server (address poisoning)

_Status: built on `feat/server-lookalike`, unreleased (CHANGELOG "Unreleased"). Server side of threat model rows S40 and
F10; Leeway Guard has had the browser side since 0.2 (G2)._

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
   never trusted to make an address known. The ledger records only what the agent sent, so a spend counts when:
   - it moved at least **$0.01** (`LOOKALIKE_KNOWN_MIN_USD`), or
   - an **owner approval** covered it (`approval` / `approvedBy: approval:<id>`), whatever its value.

   A $0 action or dust the policy let through on its own never makes an address known: the zero-value transfer is the
   poisoner's own move, and a prompt-injected agent that first sends dust to a look-alike must not thereby make it
   "known". Grants, sessions and mandates still count once they moved $0.01 or more (they are owner permissions).
2. **The owner's configuration:** `LEEWAY_ALLOWLIST` and the addresses in `LEEWAY_COUNTERPARTY_LIMITS` (read once at
   start, like the rest of the policy).

Not in the set: incoming transfers (the server has no indexer; the classic "dust first contact" is not observable, see
Limits), allowance spenders (the ledger records the token contract as the counterparty of an approve), grant and mandate
counterparties that were never paid, and approvals that were requested but not used.

## Decision: needs_approval, not deny

A look-alike is **`needs_approval`** with a reason naming both full addresses:

```
look-alike address: 0x1a2bcccc…cc9f0e looks like 0x1a2b3333…339f0e you paid before (same first 4 and last 4 hex
characters, different in between: 0x1a2b…cccccc…9f0e vs 0x1a2b…333333…9f0e); possible address poisoning, so a human
must compare the full address (no micro-allowance, grant, session or mandate covers it)
```

(For a configured address: "from your allowlist or counterparty budgets".) The decision also carries
`lookalike: [{address, looks_like, source}]`.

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
with `approval`, so the address is known from then on and the next payment to it is an ordinary one.

## Where it is checked

Everything goes through `evaluate()`, so every spend path sees it without executor changes:

| Path | Addresses compared |
|---|---|
| `send_transaction`, `execute_swap`, `revoke_allowance`, `simulate_tx`, Firewall `eth_sendTransaction` / `eth_signTransaction` / `wallet_sendCalls` (simulation) | The counterparty (recipient, the decoded recipient of a curated-token transfer, or the called contract) and the simulation's parties: every traced transfer recipient (the sender excluded) and every spender a right is **granted** to; a plain revoke's spender is left out (it is in `parties` but not in `screen`: taking a right away from a look-alike is harmless) |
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
memory is one string and one map entry per known address. The repository has no `docs/BENCHMARKS.md` on this base;
decisions stay sub-millisecond.

## Limits

- **Incoming dust is not seen.** The server records what the agent sends; it does not index the wallet's incoming
  transfers, so it cannot say "this address first appeared as a zero-value transfer to you". The check protects the
  payment the poisoning is after, which is what matters.
- **A look-alike paid first is known.** If the agent pays the look-alike before it ever pays the real address (for example
  an owner-approved first payment), the look-alike is in the set and the real address is the one held later. The
  approval message then names the look-alike as "paid before": the owner sees both addresses either way.
- **Spenders and unpriced counterparties are not remembered.** An approve records the token contract as its counterparty,
  so a look-alike of a spender approved earlier is not caught (every allowance grant needs a human anyway); an ERC-20
  transfer of a non-curated token records the token contract, not the recipient.
- **The agent's own address** is not in the set, so a look-alike of the agent's own wallet (a "send to yourself" lure) is
  caught only if the wallet was paid through Leeway before.
- **Merchant hosts** are not compared (look-alike domains are a different check).
- **Not shared with Guard's memory.** Guard keeps its own list in the browser (`storage.local`, never sent anywhere);
  the server's known set is its ledger. The rule is the same code, the data is not.
