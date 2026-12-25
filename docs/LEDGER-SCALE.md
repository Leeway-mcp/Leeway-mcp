# Ledger scale

_Status: planned for 1.10.0, on top of 1.9.0. Nothing here is released yet. Every new behaviour is opt-in; with no new
setting, the ledger format on disk and what every check decides are the same as before. The measurements below were
taken on a Windows laptop on 2026-12-23, against the pre-1.9.0 development base; they were not repeated on 1.9.0._

Leeway writes every decision to `~/.leeway-mcp/ledger.jsonl`, an append-only JSONL file with a SHA-256 hash chain
(each entry's `prev` is the hash of the entry before it). A long-running, busy install has months of agent traffic in
that file. This note measures how the ledger behaves at 10,000, 100,000 and 1,000,000 entries, names the hotspots, and
describes what was changed: faster hashing, cache-backed full reads, opt-in segment rotation and an opt-in parallel
verifier. It also explains why there is **no checkpoint that lets a start skip verifying the history**. That is the
owner decision at the end.

## Method

`server/bench/ledger-scale/run.mjs` runs offline. It generates realistic chained ledgers (spends to 200 parties from
several agents, about 10% denials, approval sequences, grants and sessions, over 180 days; 1M entries is a 419 MB
file) and measures each operation in a fresh scratch home holding a copy of the ledger:

| Measure | What it is |
|---|---|
| first decision | `evaluate()` right after import: the whole ledger is read and verified once (the start-up cost) |
| decision, append | median latency once the cache is warm (300 decisions, 40 appends) |
| verify | `verifyLedgerFull()` (`verify_ledger`, `leeway-mcp ledger verify`) with a warm cache |
| live re-read | `ledgerLive().entries` (what the radar and watch read back) |
| background re-hash | `reverifyLedger()` (every byte ingested, re-hashed off the request path) |
| server start | an MCP server over stdio: connect, `my_budget`, two `policy_check`, a `verify_ledger` call |
| CLIs | `ledger verify --json`, `watch --json --no-follow --since all`, `upstream report --json`, `ledger export --format ndjson` |

```
cd server
node bench/ledger-scale/run.mjs --sizes 10000,100000,1000000 --scratch <scratch dir> [--server <other checkout>/server] [--threads N|auto] [--rotate-mb N]
```

It sets HOME, APPDATA, LOCALAPPDATA and TEMP to the scratch folder and strips every LEEWAY_* variable of the caller.
The machine: Windows 11, Intel i5-10300H (4 cores, 8 threads), 32 GB RAM, Node 24.16. The first measurement (the
"before" tables) ran while other work loaded the machine (about 25 other Node processes). It is kept because it found
the hotspots. The before/after comparison ran **back to back on a quiet machine** (5 to 9 other Node processes): the
base checkout, then this change, on the same generated ledgers. Wall times still vary by about 10% between runs.

## Before (pre-1.9.0 development base, first measurement, loaded machine; Windows laptop, 2026-12-23)

| Entries (file) | first decision | verify (warm) | live re-read | background re-hash | decision | append | heap / RSS after start |
|---|---|---|---|---|---|---|---|
| 10k (4.2 MB) | 0.30 s | 0.20 s | 53 ms | 14 ms | 1.3 ms | 4.3 ms | 24 MB / 113 MB |
| 100k (42 MB) | 3.6 s | 1.6 s | 0.44 s | 0.13 s | 1.8 ms | 5.7 ms | 75 MB / 264 MB |
| 1M (419 MB) | 23.0 s | 16.4 s | 4.5 s | 1.2 s | 1.1 ms | 3.7 ms | 549 MB / 788 MB |

| Entries | server start (connect) | `verify_ledger` tool | server peak RSS | `ledger verify` | `watch --since all` | `upstream report` | `ledger export` |
|---|---|---|---|---|---|---|---|
| 10k | 1.7 s | 0.19 s | 215 MB | 2.8 s | 2.4 s | 2.3 s | 2.2 s |
| 100k | 4.8 s | 1.5 s | 494 MB | 6.7 s | 6.2 s | 7.6 s | 8.8 s / 622 MB |
| 1M | 29.0 s | 13.8 s | 2.6 GB | 38 s / 2.2 GB | 52 s / 1.8 GB | 82 s / 2.2 GB | 71 s / 4.2 GB |

### Hotspots

1. **Start-up is O(entries), and much of it is hashing.** The first `sync()` parses every line, recomputes its entry
   hash (canonical JSON, then SHA-256) and checks that the line is the canonical form. In a profile of the 100k start,
   hashing and the canonical check were about two thirds of the time; the derived state (day totals, approvals,
   grants, the look-alike index, owner trust facts) the rest. Per-decision cost is already flat in ledger size (the
   incremental ledger, [design note](design/incremental-ledger.md)).
2. **Every full read re-did the start-up work.** `verify_ledger`, the snapshot behind `watch`, `ledger export` and
   `upstream report` read the whole file as one string, split it, and re-parsed and re-hashed every line, even when the
   cache had just verified all of it. A 1M ledger is close to the longest string V8 holds (about 512 MiB).
3. **Memory is O(spends).** The day totals keep every spend entry (`byDay`); the snapshot holds every entry as an
   object. Not changed here (see [Limits](#limits)).

## What changed

### 1. A faster entry hash (always on, same bytes)

`server/src/ledgerhash.js` computes the entry hash without copying the entry, builds the canonical JSON without
intermediate arrays and uses the one-shot `crypto.hash` where Node has it (20.12 and later; older Node uses
`createHash`). The bytes hashed are exactly those of the original one-liner `({ hash, ...rest }) =>
sha256(canonical(rest))`: `test/ledger-scale.js` compares both on 8,000 generated and edge-case entries (Unicode, escapes,
`__proto__` keys, `-0`, `NaN`, nested arrays, undefined fields). About 20% less time per line hashed (11.7 to 9.4 µs
in a micro-benchmark).

### 2. Full reads reuse the verified cache (always on, same answers)

When the incremental cache covers the whole file (the chain verified to its last line, no half-written line),
`verify_ledger` and the snapshot no longer re-parse and re-hash every line. They re-read every byte and require it to
hash to the running digest of what was verified. The chain checks made when each line was ingested then hold for the file
as it is now. A mismatch, a broken chain or a partial last line falls back to the line-by-line check, which reports
the first bad entry as before. The snapshot returns fresh entry objects (callers may change them).

Large reads (the start-up ingest, the live re-read, the verify re-hash, `ledger join`) go through one reusable 16 MiB
buffer instead of one buffer per file or per chunk. This keeps peak memory down, and avoids the garbage-collection work
that many large external buffers cause next to a 550 MB heap.

### 3. Segment rotation (opt-in)

`LEEWAY_LEDGER_ROTATE_MB=<size>` (at least 1; fractions above 1 allowed; `0` or unset: off; a value above 0 and below 1 is ignored with a warning at start and in `doctor`, and the ledger is not rotated; an invalid value stops the server) or `leeway-mcp ledger rotate`:

```
~/.leeway-mcp/ledger.jsonl                          the active file: appends go here, as before
~/.leeway-mcp/ledger.segments/ledger.000001.jsonl   sealed segment 1: entries 1..a
~/.leeway-mcp/ledger.segments/ledger.000002.jsonl   sealed segment 2: entries a+1..b
```

A rotation runs under the ledger lock. It copies the active file to the next segment (fsync), checks that the copy
hashes to what the cache verified, and renames it into place. Then it writes a new active file holding a single entry
and renames that over `ledger.jsonl`. The entry is chained to the last entry like any append:

```json
{"seq":402,"at":"…","day":"…","kind":"ledger_rotated","segment":{"n":2,"name":"ledger.000002.jsonl","firstSeq":201,"lastSeq":401,"bytes":56379,"sha256":"…","lastHash":"…"},"by":"auto","prev":"…","hash":"…"}
```

The head marker and the copies outside the state folder then move forward as after any append. With
`LEEWAY_LEDGER_ROTATE_MB`, the append that crosses the size schedules the rotation; it runs right after that append,
never inside it.

**One chain.** The segments in order, then the active file, are exactly the bytes a single `ledger.jsonl` would hold.
Every reader goes through the same logical view: the cache, `verify_ledger`, the snapshot, watch, export, the radar,
the owner-state scans and the background re-hash. The files are found by following each file's first entry back.
`test/ledger-scale.js` checks that the cache built from segments equals the cache built from the same bytes as one file.

**1.9.0 entries in a sealed segment** count exactly as in the active file. After a fresh start, `test/ledger-scale.js`
checks that a stop sealed in a segment is in force from the ledger itself (not only from its copy outside the state
folder) and that `stop --status`, watch, doctor, export and upstream report find it; that a resume in a later segment
lifts it; that a ledger reservation still holds its amount against the day; that the revoke slot a stop allowed, a
resume announcement and the circuit breaker's fold read the sealed entries; and that `owner_trust_seen`, the
`approval_requested` records probation bounds and a spend settled from a probation claim keep an owner key on probation
with the same bounds. A rotation record counts like a stop for the stop-only fresh-folder rule (it records where
entries are kept, nothing else), but a spend sealed in a segment keeps the ledger "used". A segment cut before a stop,
or the stop taken out with the whole logical ledger rechained (rotation records and head marker included), refuses
every spend.

**Rotation records.** These are hashed checkpoints inside the chain. A `ledger_rotated` entry must describe the entries
before it: its range ends at the previous entry (seq and hash), and its size matches the segment file. An entry that
says otherwise breaks the chain at that line. `verify_ledger` also re-hashes every segment against the SHA-256 its
rotation entry records, and `ledger verify` reports "N sealed segments (each matches its checksum)".

**Continuing across processes.** Another server, CLI or watch process that had read the ledger sees the rotation: the
active file was replaced and exactly one more segment exists. It checks that the new segment is a byte copy of what it
had ingested (size and SHA-256) and continues without re-reading the history. Anything else starts its cache over, as
for any rewrite.

**What fails closed.** Each case below stops spending in a fresh process and in a process that had already read the
ledger. All are tested in `test/ledger-scale.js`.

| Tamper | Detected by |
|---|---|
| a segment edited (same length) | the entry hash at that line; a running process also sees the file's identity change |
| a segment deleted | the gap: the next file's first entry names a segment that is missing (entry 1 fails); with every segment gone, the active file starts past entry 1 |
| a segment cut short or extended | its size is not the one its rotation entry recorded |
| a segment replaced by a rechained copy of the same size | the next file's first entry no longer chains to it (`prev`) |
| a rotation entry changed, the chain recomputed after it | size: the recorded size no longer matches; SHA-256: the segment checksum fails and the head marker sees the rewrite; range: the entry no longer fits the chain |
| the rotation entry removed | the active file starts past entry 1 |
| rewound to before a rotation (newest segment deleted, older `ledger.jsonl` back), with or without the old head marker | the head marker and the copies outside the state folder (the same rewind detection as a single file) |

**Crash safety.** A crash while copying leaves a temporary file. A crash after the copy was renamed, but before the
active file was replaced, leaves a sealed copy that no entry names. Neither is part of the ledger, and the next rotation
overwrites the stray copy. A crash after the switch but before the head marker moved leaves the marker one entry behind:
`verify_ledger` says so, and the next append moves it. On Windows, a file another program holds open (a scanner, a
reader) cannot be replaced. The rotation then removes its copy and leaves the ledger exactly as it was; the next append
tries again.

**Older versions fail closed.** A version without rotation reads `ledger.jsonl` alone. Its first entry is N+1, not 1, so
the chain fails at line 1 ("expected seq 1, found N+1") and spending stops. The head marker also reads as a rewind. This
was checked against 1.9.0: `test/ledger-scale.js` runs it when `LEEWAY_TEST_OLDER_190` names a folder with that
version's `src/index.js` and `node_modules`.

**Going back to one file** (a downgrade, or a tool that takes a single `ledger.jsonl`):

```
leeway-mcp ledger join --out ~/ledger-joined.jsonl     # verifies first; writes the logical ledger byte for byte
# stop every Leeway process, then:
mv ~/.leeway-mcp/ledger.segments ~/ledger.segments.old
cp ~/ledger-joined.jsonl ~/.leeway-mcp/ledger.jsonl
```

The joined file is an ordinary single-file ledger: its rotation entries are chained entries like any other, and the head
marker still matches (checked with 1.9.0: it verifies the joined file and allows spending). `join` refuses a ledger that does not verify or went backwards, refuses to overwrite a file without
`--force`, and never writes over a ledger file.

**What rotation buys.** No single file grows without bound, so backups and copies of the active file stay small, and a
sealed segment never changes. Rotation does **not** make a start faster: the start still verifies every entry of every
segment (next section).

### 4. Parallel verification (opt-in)

`LEEWAY_LEDGER_VERIFY_THREADS=<1..16>` or `auto` (min(4, CPUs - 1)); `0` or unset: off. When at least 8 MiB of
ledger has not been read yet (a start), worker threads check each line's entry hash and canonical form. They work in
two shared 32 MiB windows, so one is checked while the main thread ingests the other. The main thread still makes
every chain check itself (seq, prev, the rotation records) and re-checks any line a worker did not report as
passing. A worker that does not start, or does not answer in time, falls back to the main thread. `test/ledger-scale.js`
checks that the cache built with 3 threads equals the main thread's: on a ledger that verifies, on ledgers broken in six
different ways and places, and on a rotated ledger.

It is off by default because it starts threads and allocates 64 MiB of shared memory in a process that holds spending
limits. The default stays exactly what it was, and the owner decides (below).

## Why there is no checkpoint that skips verification

The obvious way to make a start O(new entries) is a checkpoint: a file holding the verified head and the derived state
(day totals, approvals, owner trust facts), so that a start loads it and verifies only what came after. Leeway does not
do this, for these reasons:

- **An unkeyed checkpoint is a forgery point.** Anything running as the owner's OS user (the agent, in the threat
  model) can write it. A checkpoint that says "entries 1..N verified, day totals X" lets that process replace the history
  with one that never gets checked. It would also never be caught: the head marker, the copies outside the state folder
  and the Telegram pin all compare the head, and the forger keeps the head. The same holds for a forged
  `ledger_rotated` entry plus a forged segment, if rotation records were trusted instead of verified. Today such a
  rewrite needs a whole chain that verifies from entry 1.
- **An owner-signed checkpoint cannot be checked at start.** The first `sync()` runs inside the owner-state
  evaluation, before the owner key is trusted. Since 1.9.0, whether a key is on probation depends on owner-trust facts
  read from the ledger, so a checkpoint the agent could get signed, or one signed by a key that is itself on probation,
  would raise its own trust. A key held by the Telegram bot token has the same circularity, and the token sits in the
  same environment as the agent.

So the rotation records stay **hashed checkpoints inside the chain**: they record each segment's range, size, last hash
and SHA-256, and are checked like every other entry. No start trusts them in place of the entries. The speedups here
keep every check: faster hashing, full reads backed by the verified cache, and parallel hashing.

## After (Windows laptop, 2026-12-23)

Back to back on a quiet machine (`--server` a checkout of the pre-1.9.0 base, then this change). Times are wall times. Raw
report: [`benchmarks/2026-12-23-windows-laptop-ledger-scale.json`](benchmarks/2026-12-23-windows-laptop-ledger-scale.json).

| | 10k before | 10k after | 100k before | 100k after | 1M before | 1M after |
|---|---|---|---|---|---|---|
| first decision (start-up verify) | 0.31 s | 0.28 s | 2.33 s | 2.08 s | 18.9 s | 19.2 s |
| first decision, `LEEWAY_LEDGER_VERIFY_THREADS=auto` (4 workers here) | | | | 1.46 s | | 11.2 s |
| `verify_ledger` (warm, in process) | 149 ms | 23 ms | 1.33 s | 0.12 s | 12.7 s | 1.26 s |
| live re-read (watch, radar) | 53 ms | 104 ms | 0.35 s | 0.36 s | 3.5 s | 3.7 s |
| background re-hash | 14 ms | 12 ms | 0.12 s | 0.10 s | 1.07 s | 1.24 s |
| decision (median) | 1.1 ms | 1.6 ms | 1.1 ms | 1.0 ms | 1.0 ms | 1.0 ms |
| append (median) | 4.6 ms | 6.1 ms | 4.4 ms | 3.7 ms | 3.9 ms | 3.7 ms |
| probe peak RSS | 165 MB | 162 MB | 387 MB | 345 MB | 1.70 GB | 1.25 GB |

| | 10k before | 10k after | 100k before | 100k after | 1M before | 1M after |
|---|---|---|---|---|---|---|
| server start: connect (start-up verify included) | 1.6 s | 1.8 s | 4.2 s | 3.3 s | 24.8 s | 25.2 s |
| server: `verify_ledger` tool call | 158 ms | 13 ms | 1.50 s | 0.11 s | 13.2 s | 1.16 s |
| server peak RSS | 223 MB | 206 MB | 429 MB | 395 MB | 2.63 GB | 1.38 GB |
| `ledger verify` | 1.6 s | 1.6 s | 4.6 s / 475 MB | 3.2 s / 358 MB | 33.8 s / 2.16 GB | 22.3 s / 1.36 GB |
| `watch --since all` (274 MB of JSON at 1M) | 1.6 s | 1.7 s | 4.7 s / 444 MB | 4.3 s / 377 MB | 36.0 s / 1.77 GB | 38.3 s / 1.19 GB |
| `upstream report` | 2.2 s | 1.6 s | 4.7 s / 474 MB | 3.4 s / 357 MB | 38.5 s / 2.18 GB | 25.9 s / 1.48 GB |
| `ledger export` | 2.3 s | 2.1 s | 6.0 s / 639 MB | 4.8 s / 638 MB | 56.0 s / 4.00 GB | 41.2 s / 3.66 GB |

What this shows:

- **Every full read that used to re-verify is about 10 times faster**: `verify_ledger` (in process, and as an MCP tool
  call) and the CLI's own verify. Peak memory at 1M entries drops by a third to a half for the server, `ledger
  verify`, `upstream report` and `watch`.
- **Start-up with the default settings is about the same**: 11% faster at 100k entries, the same at 1M. The faster
  hash saves time per line, but at 1M entries the rest of the ingest dominates: parsing, the derived state, and
  collecting garbage next to a 550 MB heap. With the opt-in parallel
  verifier, start-up at 1M takes 11.2 s instead of 19 s (it uses more CPU in total: 31 s against 21 s).
- **Per-decision and append latency are unchanged** (flat in ledger size, as before).
- The live re-read and the background re-hash are unchanged within run-to-run noise. The 10k live re-read and
  decision rows are small enough that a single scheduling hiccup moves them.

**A rotated ledger** (`--rotate-mb 64`: the generated history sealed in one segment by `ledger rotate`, then the
same runs; quiet machine, right after the tables above):

| | 100k rotated | 1M rotated |
|---|---|---|
| first decision | 1.97 s | 17.7 s |
| `verify_ledger` (warm; every segment's SHA-256 checked too) | 0.23 s | 2.29 s |
| live re-read | 0.35 s | 3.6 s |
| decision / append (median) | 1.3 ms / 4.3 ms | 1.4 ms / 4.8 ms |
| server: `verify_ledger` tool call / peak RSS | 0.22 s / 380 MB | 2.0 s / 950 MB |
| `ledger verify` | 3.1 s / 327 MB | 29.2 s / 872 MB |
| `ledger export` | 6.2 s / 664 MB | 43.8 s / 3.76 GB |

A rotated ledger costs about the same as a single file. Its `verify_ledger` reads the segments twice (the cache check,
then each segment's checksum), and its peak memory is lower, because the unrotated path still reads the active file in
one piece. (The server's `policy_check` answered `needs_approval` here: the `ledger rotate` CLI anchored the owner
state first, on a ledger that already had entries, which puts the defaults under the 1.9.0 probation bound. That is
expected and unrelated to rotation.)

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `LEEWAY_LEDGER_ROTATE_MB` | `0` (off) | Rotate when the active ledger file reaches this many MiB (at least 1, at most 1,048,576; fractions above 1 allowed). A value above 0 and below 1 is ignored (no rotation) with a warning at start and a `doctor` row: 0.0001 would rotate after every few appends. An invalid value stops the server, as for any number setting. Can be set in the client config env or a trusted config file (an untrusted `config.env` cannot set it) |
| `LEEWAY_LEDGER_VERIFY_THREADS` | `0` (off) | Worker threads for the start-up verification: `1` to `16`, or `auto`. Anything else is off, and `doctor` shows a `ledger verify threads` warning row for it (17, 1.5, -1, `max`, a typo). Can be set in the config file |

CLI: `leeway-mcp ledger rotate [--json]` rotates now (no owner key needed: a rotation adds one entry and changes no
state). `leeway-mcp ledger join --out <file> [--force] [--json]` writes the single-file ledger.

## Limits

- **Start-up is still O(entries).** At 1M entries the first decision came after about 19 s on this laptop (11 s with
  the parallel verifier). Rotation does not change that (see above).
- **Memory is still O(spends).** The day totals keep every spend entry, and the snapshot behind watch, export and
  upstream report holds every entry as an object. Streaming the export and keeping only the windows the limits need
  are possible next steps. They change what several features read, so they are not part of this change.
- **A rotated ledger needs this version or later**, or a `ledger join` first (above).

## Owner decisions

1. **The checkpoint decision above.** No verification-skipping checkpoint. Revisit only with a key the agent cannot
   reach that is confirmed before the first ledger read (a hardware key, or an owner key confirmed outside the
   machine).
2. **Whether the parallel verifier should become the default** (`auto`), and from which release. Measured here: start
   at 100k entries 2.08 s to 1.46 s, at 1M 19.2 s to 11.2 s, for about 50% more CPU in total and 64 MiB of shared
   memory while it runs.
3. **Whether rotation should get a default size** in a later release (for example 256 MiB), once rotated ledgers have run
   in practice. A default would need a release note: a rotated ledger cannot be opened by an older version without
   `ledger join`.
