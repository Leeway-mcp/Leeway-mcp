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
| `vHash`, `vOff`, `vEnd` | per verified entry its chain hash (32 bytes) and the byte offset of its line, and the end of the last verified line. The verified entries themselves are not kept (see "Memory" below) |
| `lastHash` | the `hash` field of the last line read (the head marker check), never the line's text |
| per-day aggregates, typed index records | running totals (below), the spends of each day, and small records per kind (first decision per approval id, sessions, grants, mandates, votes, ...) |

**On each `sync()`** (one `stat`, bigint so inode numbers and nanosecond times are exact):

1. Inode/file id, device or birth time differ: the file was **replaced** (rename over it, delete and recreate).
   Start over.
2. Size below `size`: **truncated**. Start over.
3. Same size as last seen but mtime or ctime differ: **rewritten in place**. Start over. On Linux and macOS the kernel
   sets ctime on every write and every `utimes()`; on Windows the file's owner can set every NTFS time back, ChangeTime
   included (red team AB-1), so file times are a fast signal, never proof.
4. Every call compares the last bytes ingested with `tail`: 4 KiB (always the head record, the last entry) when nothing
   changed, 64 KiB when the file grew, a time changed or the last state was `unsettled`. A mismatch means **earlier
   bytes were rewritten**. Start over. Every different-length edit shifts these bytes; every edit that recomputes the
   chain to stay valid changes the last line.
5. New lines after `size` are read, chain-checked and ingested. A partly written line waits, and only bytes not scanned
   yet are read on later calls; a line past 1 MiB breaks the chain (red team AB-4). An append under the lock first ends
   an unterminated line, so a torn line never swallows a real entry.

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
| `verify_ledger`, `leeway-mcp ledger verify`, doctor | `verifyLedgerFull()` | the explicit check; it also compares the bytes the cache ingested with its digest and makes the cache start over on a mismatch (red team AB-1) |
| Using an approval, issuing a Verified statement, creating a mandate, an attestation, acknowledge-rewind | `verifyLedger()` under the lock, unchanged | security writes are human-paced and keep their full check |
| Radar read tools: `spend_report`, `radar_alerts`, `leeway-mcp radar`, the dashboard, the export | `ledgerSnapshot()` | explicit reports keep the full check, with the same digest comparison as `verify_ledger` |

The background re-hash reads `[0, size)` with async reads in 1 MiB chunks (the event loop runs between chunks) and
compares the result with the running digest. It skips a file whose inode changed (`sync()` sees that itself). A
mismatch marks the cache invalid and calls `sync()`, which starts over: the chain check and the `mark` check then decide
what the owner is told, exactly as for an edit seen on the hot path. A read that fails for another reason than a missing or
replaced file (another process's byte-range lock, an I/O error) is a failed check (red team AB-5): the radar alerts
(`ledger_unverified`), every spend that moves value is blocked, and the re-hash is retried every 5 s until one
completes. A full read (`verify_ledger`, the snapshot) of an unreadable ledger fails; it never reports an empty one.
Its timers are `unref()`ed, so a CLI process never waits for one.

**A ledger that cannot be trusted stops spending (red team AB-2).** While the chain fails, this process saw the ledger
go backwards, the head marker says it did, or the re-hash cannot read the file, every spend that moves value is
blocked with the reason and the way to recover (no approval is requested: none could be used until the owner checks the
ledger; recovery in LEDGER_EXPORT.md), and the process never counts less for a UTC day than the highest ledger total it
saw, its own writes included. The head marker is read before the ledger and replaced in one step (temp file and
rename), and a rewind seen outside the ledger lock is confirmed under it, so another process appending at the same
moment is never taken for a rewind (1.0.3 re-review). A negative or non-finite amount fails the chain and is never counted (red team AB-3).

**Concurrent writers.** Unchanged: every writer appends under `ledger.jsonl.lock` after a `sync()`; another process's
append is a grown file with an intact tail, and its lines are chain-checked as they are ingested.

**The lock itself is not changed** (`withLock` and its stale-lock handling are untouched in this branch). The design
needs only what the lock already guarantees: one writer at a time, and each writer calls `sync()` inside the lock before
it chains its entry. A stricter lock (owner pid and start time, heartbeat, fail closed) composes with it unchanged; the
one requirement for a merge is that `appendEntry()` keeps running `sync()` after taking the lock.

## Spend radar: incremental windows

`radar.js` keeps an index fed from the cache's verified entries (`ledgerLive().entriesFrom(n)`: read again from the file
and checked, see "Memory"), only the new ones per pass, rebuilt
when the cache starts over (a new generation). Per rule it keeps what the rule needs instead of the whole ledger:
first spend per counterparty, first call per (chain, contract, selector), day totals and the spends of each day, the
previous price per URL key, the previous signing per MPP nonce, the last decision and the uses per approval id, and
ledger-ordered lists of denials, link-guessing events, actions and approval requests. Each list keeps a running
maximum of entry time, so the entries that can fall in the lookback window are found by binary search even when entry
times are slightly out of order (two processes, injected clocks). The learned unusual-hours rule keeps its 30-day
two-pointer state incrementally: the full pass never looks past the current entry, so the per-entry (history, count at
that hour) pair is exact. A pass costs O(new entries + entries in the window). When `now` is earlier than the newest
entry (future-dated entries), the pass falls back to the full rules over every verified entry (read again). The server
pass (`check()` without a snapshot) uses this; `detect()` with a snapshot is unchanged and is the reference the
equivalence tests compare against.

## Memory (1.5.0)

A red-team round measured about +50 MB of retained heap at 60k forged ledger lines: the cache kept every verified entry
as a parsed object, and `lastLine` (a slice of the decoded chunk) kept the whole text of the last chunk read alive. The
passkey memo (`ledgerPasskeys`) kept a full record per `passkey_revoked` line. Now:

- **Cache.** Per verified entry only its chain hash and line offset (40 bytes). Lines are decoded one by one, so no
  string slice keeps a chunk's text. The first `approval_decided` per id is kept as the small frozen record
  `ledgerDecisionsOf` returns. Spends stay whole objects in the per-day lists: the policy-file rules and `report()`
  read arbitrary spend fields.
- **Re-reading entries** (`ledgerLive().entriesFrom(i)` and `.entries`, used by the radar). From the first entry: the
  bytes ingested are read and must hash to the cache's running digest. From a later entry: each line read must be the
  canonical JSON of an entry with the recorded seq and the chain hash the cache verified for it (`hashOf` recomputed).
  Anything else (other bytes, a short read, a different line count) throws, makes the cache start over at once, and
  tells the re-hash listeners (the radar, which then reports `ledger_unverified` if the chain no longer verifies). A
  spend comes back as the very object the day lists hold, so the radar's index and the cache share it.
- **Passkey memo.** Per revocation only its seq, credential and byte range. The records are built on each read from the
  buffer that read verified (the memo's prefix digest matched it, or it was checked line by line), and on the approval
  path only for the credentials passkeys.json lists or the ledger enrolled. The cache's cross-check digest of the same
  buffer is reused, so a read hashes the file once, not twice.

Nothing about verification changed: the first load still chain-checks every line, the prefix digest still decides
whether ingested bytes are unchanged, every mismatch fails closed, and no verdict outlives a rewrite (the hashes and
offsets belong to one cache generation; the memo is keyed by its digest; signature verdicts in passkeys.js are keyed
by owner key and entry hash as before).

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
shell) and set their times, and cannot read or write Leeway's memory. On Linux and macOS ctime cannot be set without
changing the system clock (an administrator, who can also replace Leeway itself). **On Windows the file's owner can set
every NTFS time, ChangeTime included**, so there an in-place edit can keep the whole identity (red team AB-1). The chain is unkeyed: such an attacker can always rebuild a valid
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
| Same, then restore mtime with `utimes()` | only within 2 s of a write; after that never (until verify_ledger) | next call (ctime; Linux, macOS) | |
| Same, with every time put back (Windows: any time; elsewhere: within one clock tick of the last write) | within 2 s of a write: next call (full re-hash); after that never (until verify_ledger) | next call if it changes the last 4 KiB (a rebuilt chain always does: a rewind); otherwise not seen | the next `verify_ledger` / snapshot / export (digest check), a burst re-hash, or within 10 min |
| Rewrite with a different length | next call (last line usually moved) | next call (tail shifted) | |
| Rewrite an old entry and append (tail kept) | never (until verify_ledger) | not seen | the next `verify_ledger` / snapshot / export, a burst re-hash, or within 10 min |
| Append a well-chained line with a negative amount | counted: raised the remaining budget | fails the chain, never counted, spends blocked | |
| A broken or rewound ledger re-read with lower totals | spends allowed against the lower totals | every spend that moves value is blocked with the way to recover; day totals never drop | |
| Hold a byte-range lock on the ledger (Windows) | full reads failed silently; verify reported an empty ledger | verify fails, radar alerts, spends blocked, re-hash retried | |
| Swap the file (rename over it) | only if size or last line differ | next call (inode / file id) | |
| Rewind the head marker | `ledgerRewind` (payment path, doctor, verify) | unchanged | |
| Append by another process | lines chain-checked | unchanged | |
| Partly written line | waits until complete; re-read whole on every call; swallowed the next entry | waits; scanned once; capped at 1 MiB; ended before the next append | |
| mtime set in the future | 2-s full re-hash forever | tail compare per call, background re-hash every 10 s (cost only) | |
| mtime set in the past | next call (mtime) | next call (mtime, ctime) | |

The case that got slower is an in-place edit that keeps the last 4 KiB and every file time: on Linux and macOS only
within the same file-clock tick (milliseconds) as the last change this process observed, on Windows at any time,
because the owner can put the times back. It is no longer found on the next call; it is found by the next full read
(`verify_ledger`, the snapshot, the export, which compare the cache's digest), the burst re-hash or the 10-minute
re-hash. Before this branch such an edit was found on the next call only within 2 s of a write. In that gap the attacker gains nothing this process acts on (its state is in memory), and
the edit cannot be made consistent without changing the tail. In exchange, two gaps that existed before at any time
(`utimes()` after the 2-s window; an old-byte edit plus an append) are now closed or bounded. Spend radar alerts for
`ledger_unverified` follow the same detection (before, each pass re-hashed the file); the explicit radar read tools
still re-hash in full.
