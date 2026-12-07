# Design note: incremental ledger verification

_Status: built in this branch (feat/incremental-ledger). Addresses findings 1, 2, 3 and 5 of
[BENCHMARKS.md](../BENCHMARKS.md). The ledger format, the head marker (`ledger.head.json`), the cross-process lock
and `verify_ledger` are unchanged._

## Problem

The spend ledger is an append-only JSONL file with an unkeyed SHA-256 hash chain. Three code paths did work
proportional to the whole ledger on every request that followed a write:

1. **Policy cache (`policy.js` `sync()`).** File clocks are coarse (FAT keeps 2 s; NTFS and ext4 update on a timer
   tick), so an in-place edit made within one tick of a write leaves size and mtime unchanged. While the last write was
   less than 2 s old, every `sync()` re-read and re-hashed every byte already ingested. A server under a steady stream
   of writes is always inside that window: 25 ms per decision at 10k entries, 249 ms at 100k, and an append paid it
   twice.
2. **Spend radar.** Every append scheduled a radar pass that called `ledgerSnapshot()`: read, parse and re-hash every
   line, then run every rule over every entry, on the event loop. 150 ms at 10k entries, 1.5 s at 100k; a refused
   send waited 208 ms behind it at 10k.
3. **Policy totals.** `stateAt()` filtered today's bucket per decision: O(today's entries).
4. **Idempotency store.** The expiry pass started its 150 ms budget clock after `readdir` and the sort.

## Incremental verifier

The policy cache already verifies each line once as it is ingested (seq, prev, hash, canonical form). What changes is
how it decides that the bytes it already ingested are still the bytes on disk.

**State kept per ledger file** (one `cache` object, replaced as a whole when the file is re-read):

| Field | Meaning |
|---|---|
| `size` | byte offset of the end of the last complete line ingested |
| `lines`, `prevHash`, `chainOk`, `bad` | entry count, running chain head, whether every line verified, the first bad line |
| `digest` | running SHA-256 of bytes `[0, size)` (used by the background re-hash) |
| `seen` | identity of the file at the last `sync()`: size, mtime (ns), ctime (ns), birth time (ns), inode / file id, device |
| `tail` | the last 64 KiB of `[0, size)` (it always contains the head record, the last entry) |
| `unsettled` | the file changed less than `SETTLE_MS` (2 s) before the last `sync()` |
| `entries`, per-day aggregates | parsed verified entries (radar feed) and running totals (below) |

**On each `sync()`** (one `stat`, bigint so inode numbers and nanosecond times are exact):

1. Inode/file id, device or birth time differ: the file was **replaced** (rename over it, delete and recreate).
   Start over.
2. Size below `size`: **truncated**. Start over.
3. Same size as last seen but mtime or ctime differ: **rewritten in place**. Start over. ctime is set by the kernel on
   every write and on every `utimes()`, so restoring mtime with `utimes()` does not hide an edit any more.
4. The file grew, or any time changed, or the last state was `unsettled`: compare the last 64 KiB of `[0, size)` with
   `tail` (one 64 KiB read, a `memcmp`). A mismatch means **earlier bytes were rewritten**. Start over. Every
   different-length edit shifts these bytes; every edit that recomputes the chain to stay valid changes the last line.
5. Otherwise (identity unchanged and settled): nothing is read. The warm path is one `stat`.
6. New complete lines after `size` are read, chain-checked and ingested. A partly written line waits (unchanged).

"Start over" is today's path: drop the cache, re-read and re-verify every line, and check that the entry this process
saw last (`mark`) is still there with the same hash, or remember for the life of the process that the ledger went
backwards (`rewoundHere`). The head marker check (`ledgerRewind`) is unchanged; it now reads the marked entry from the
cache instead of re-reading the file when the marker is not the last entry.

**What still re-hashes the whole file**

| When | Where | Why |
|---|---|---|
| Startup / first read, and every "start over" | `sync()`, hot path, as today | nothing to compare with |
| A same-tick edit beyond the last 64 KiB | background re-hash, starts `SETTLE_MS` after the last unsettled change, at most every 10 s while writes continue | only content shows an edit made within one clock tick of a write |
| Every 10 minutes in a long-running process | background re-hash | catches anything the identity checks cannot see (an old-byte edit together with an append that keeps the last 64 KiB; system clock games) |
| `verify_ledger`, `leeway-mcp ledger verify`, doctor | `verifyLedgerFull()`, unchanged | the explicit check |
| Using an approval, issuing a Verified statement, creating a mandate, an attestation, acknowledge-rewind | `verifyLedger()` under the lock, unchanged | security writes are human-paced and keep their full check |
| Radar read tools: `spend_report`, `radar_alerts`, `leeway-mcp radar`, the dashboard | `ledgerSnapshot()`, unchanged | explicit reports keep the full check |

The background re-hash reads `[0, size)` with async reads in 1 MiB chunks (the event loop runs between chunks) and
compares the result with the running digest. It skips a file whose inode changed (`sync()` sees that itself). A
mismatch marks the cache invalid and calls `sync()`, which starts over: the chain check and the `mark` check then decide
what the owner is told, exactly as for an edit seen on the hot path. Its timers are `unref()`ed, so a CLI process never
waits for one.

**Concurrent writers.** Unchanged: every writer appends under `ledger.jsonl.lock` after a `sync()`; another process's
append is a grown file with an intact tail, and its lines are chain-checked as they are ingested.

**The lock itself is not changed** (`withLock` and its stale-lock handling are untouched in this branch). The design
needs only what the lock already guarantees: one writer at a time, and each writer calls `sync()` inside the lock before
it chains its entry. A stricter lock (owner pid and start time, heartbeat, fail closed) composes with it unchanged; the
one requirement for a merge is that `appendEntry()` keeps running `sync()` after taking the lock.

## Spend radar: incremental windows

`radar.js` keeps an index fed from the cache's verified entries (`ledgerLive()`), only the new ones per pass, rebuilt
when the cache starts over (a new generation). Per rule it keeps what the rule needs instead of the whole ledger:
first spend per counterparty, first call per (chain, contract, selector), day totals and the spends of each day, the
previous price per URL key, the previous signing per MPP nonce, the last decision and the uses per approval id, and
ledger-ordered lists of denials, link-guessing events, actions and approval requests. Each list keeps a running
maximum of entry time, so the entries that can fall in the lookback window are found by binary search even when entry
times are slightly out of order (two processes, injected clocks). The learned unusual-hours rule keeps its 30-day
two-pointer state incrementally: the full pass never looks past the current entry, so the per-entry (history, count at
that hour) pair is exact. A pass costs O(new entries + entries in the window). When `now` is earlier than the newest
entry (future-dated entries), the pass falls back to the full rules over the cached entries (no file read). The server
pass (`check()` without a snapshot) uses this; `detect()` with a snapshot is unchanged and is the reference the
equivalence tests compare against.

## Policy: per-day aggregates

Per UTC day, and per agent within the day, the cache keeps the running sum of `valueUsd` (added in ledger order, so the
floating-point result is bit-identical to the old `reduce`), the per-counterparty totals (same rounding steps, same
order), the entries, a running maximum of entry time and, while the day's times are in order, a prefix count of
micro-payments for the allowance in force. The 60-minute window is then two binary searches: a decision costs
O(log entries + counterparties today). A day whose entries are out of order (two processes, injected clocks) falls back to
scanning the window from its first candidate, O(entries in the last hour). `today` (used by `report()` and policy-file
rules) is built only when read.

## Idempotency expiry pass

The budget clock now starts before `readdir`, the pass examines at least 16 records (so it always progresses), stops
when the 150 ms budget is spent and leaves a cursor for the next pass, as before.

## Threat analysis

**Attacker:** can read and write the files in the state folder (the user Leeway runs as; for example an agent with a
shell), cannot read or write Leeway's memory, and cannot set ctime (that needs changing the system clock: an
administrator, who can also replace Leeway itself). The chain is unkeyed: such an attacker can always rebuild a valid
chain, and the head marker is in the same folder. Defences against that are, as before, this process's memory
(`mark`), the head marker, the cross-process lock and an export kept elsewhere (LEDGER_EXPORT.md).

**What an edit can change.** A running process decides from its in-memory state, built from bytes it verified when it
ingested them. Editing those bytes on disk changes none of its decisions; it changes what a later reader (a restart,
another process, the CLI, `verify_ledger`) sees, and every later reader re-hashes the whole file on its first read. To
make an edit look valid to those readers, the attacker must recompute the chain up to the head, which changes the last
line: the tail compare sees it on the next call, and the `mark` check turns it into a rewind.

| Scenario | Before (hot path) | After (hot path) | After (background) |
|---|---|---|---|
| Truncate | next call | next call | |
| Rewrite an old entry, same length | next call (mtime) | next call (mtime, ctime) | |
| Same, then restore mtime with `utimes()` | only within 2 s of a write; after that never (until verify_ledger) | next call (ctime) | |
| Same, within one clock tick of the last write (ctime unchanged) | next call (full re-hash) | next call if within the last 64 KiB | otherwise at most `SETTLE_MS` + 10 s later |
| Rewrite with a different length | next call (last line usually moved) | next call (tail shifted) | |
| Rewrite an old entry and append (tail kept) | never (until verify_ledger) | not seen | next burst re-hash or within 10 min |
| Swap the file (rename over it) | only if size or last line differ | next call (inode / file id) | |
| Rewind the head marker | `ledgerRewind` (payment path, doctor, verify) | unchanged | |
| Append by another process | lines chain-checked | unchanged | |
| Partly written line | waits until complete | unchanged | |
| mtime set in the future | 2-s full re-hash forever | tail compare per call, background re-hash every 10 s (cost only) | |
| mtime set in the past | next call (mtime) | next call (mtime, ctime) | |

The only case that got slower is an edit beyond the last 64 KiB made within the same file-clock tick (milliseconds
on NTFS and ext4) as the last change this process observed: it is now found by the background re-hash seconds later
instead of on the next call. In that gap the attacker gains nothing this process acts on (its state is in memory), and
the edit cannot be made consistent without changing the tail. In exchange, two gaps that existed before at any time
(`utimes()` after the 2-s window; an old-byte edit plus an append) are now closed or bounded. Spend radar alerts for
`ledger_unverified` follow the same detection (before, each pass re-hashed the file); the explicit radar read tools
still re-hash in full.
