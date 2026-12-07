# Benchmarks

How much latency does Leeway add to an agent's spend, and how does that change as the ledger grows? This page gives the method, what is and is not measured, one set of results from a Windows laptop, the problems the numbers show, and how to run the suite yourself.

**In short (Windows laptop, numbers vary by machine):** with the ledger not written in the last 2 seconds, a policy decision took a median of **0.29 to 0.38 ms (p99 0.60 to 0.69 ms)** with a spend ledger of 0 to 100,000 entries. As an MCP tool call over stdio (`policy_check`), it took a median of **0.66 to 0.67 ms (p99 1.0 to 1.1 ms)**, against 0.43 to 0.52 ms for a tool that does no policy work. The Firewall added about **0.3 to 0.45 ms** to a passed-through read. A whole `send_transaction` (simulate, decide, sign, hand to the node) took a median of **4.9 ms (p99 7.6 ms)** before any network or chain time. Two costs grow with the size of the ledger whenever a request **writes** to it: see [Findings](#findings).

## Method

The suite is in [`server/bench/`](../server/bench/). It uses `node:perf_hooks` and no dependencies beyond the server's own.

- **Offline.** Chains, RPC providers, token prices and address reputation are the repo's test stubs (`server/test/fixtures/chain-stub.mjs`, the same stubs `npm test` uses). Simulation (`eth_simulateV1`) is answered by that stub inside the server process. **No network latency is in these numbers.** In real use, add the RPC provider's simulation and broadcast round trips, typically tens to hundreds of milliseconds each, which Leeway does not control.
- **One scenario at a time.** Each scenario runs in its own child process with a fresh state folder (ledger, approvals, idempotency store) and `HOME` inside it, so a developer's own `~/.leeway-mcp` is never read or written. Inherited `LEEWAY_*` variables are dropped, there is no config file, and limits are loose enough that velocity and daily budgets do not change the code path halfway through a run.
- **Warmup, then N timed iterations.** Every timed call is one `performance.now()` pair around one operation, run serially. The report gives the median, p95, p99 (nearest rank) and ops/s (iterations divided by the total measured time). "Cold" and "start" are one call per run.
- **Fixed seed (42).** Synthetic ledgers and request parameters come from a seeded PRNG, so every machine measures the same data. A synthetic ledger is a valid hash chain in the exact format `policy.js` writes, with its head marker. Spends are spread over 365 UTC days (0.2% in the last hour), and about one line in ten is a `policy_denied` event. Its file time is set a minute back, as for a ledger nobody wrote to in the last moments. The suite checks that each generated ledger passes `verify_ledger` before it measures anything.
- **Three runs.** Each table row is the median of the three per-run numbers. The spread column gives the lowest and highest per-run median. Background CPU load and free RAM are sampled before and after each run and written to the report.

### Scenarios

| Scenario | What is timed |
|---|---|
| `policy` cold | The first `evaluate()` in a fresh process. It reads, parses and chain-checks the whole ledger once and builds the in-memory cache. |
| `policy` warm | `evaluate()` with the cache built and the ledger untouched for more than 2 s. Per call it re-checks the ledger file for new bytes from other processes (stat, read the tail), reads the claims file and checks the radar pause. |
| `policy` after_write | `evaluate()` right after a ledger write (see the first finding below). |
| `policy` append / append_idle | `record()` of one spend: lock, chain the entry, append, update the head marker. `append` runs back to back. `append_idle` waits 2 s before each call. |
| `policy` verify | `verifyLedgerFull()`, which is what the `verify_ledger` tool runs: every line is re-hashed, and the head marker is checked. |
| `policy` radar_pass | One spend radar pass (`radar.js` `detect()`: a full verified ledger snapshot, then the rules). |
| `policy` ... (all entries today) | A worst case: every ledger entry is in today's UTC day. |
| `idempotency` record / replay / lookup | `withIdempotency()` with a new key around a no-op call: lock, write `running` with fsync, run, write the outcome with fsync. Replay is the same key again, which reads the record and returns it. Lookup is `idempotencyLookup()`. The store is pre-filled with 0, 1,000, 5,000 or 10,000 finished records. |
| `e2e_stdio` | The real MCP server over stdio, called with the MCP SDK client, as agent frameworks call it. `my_budget` is a read-only tool with no policy evaluation, so it is the transport baseline (stdio, JSON-RPC, zod). `policy_check` runs `evaluate()` over MCP. `send_allowed` is `send_transaction` of $3: simulate, policy allow, sign, hand to the (stub) node, which refuses the broadcast, so it ends as `failed` with nothing sent. `send_refused` is `send_transaction` of $3,000: simulated, then refused by policy (hard cap $500), with nothing signed. |
| `firewall` | `leeway-mcp proxy` in front of a stub upstream node on 127.0.0.1. `direct_call` is `eth_call` straight to the upstream, the HTTP baseline. `proxy_call` is the same through the proxy (passed through). `proxy_send_ok` is `eth_sendTransaction` of $3: parsed, simulated, allowed, forwarded and recorded in the ledger. `proxy_send_deny` is $3,000: simulated and refused (`-32041`), not forwarded. |
| `x402` | `x402_quote` work on a 402 answer that is already in memory (no socket). `parse` is `readPaymentRequired()` for an x402 v1 JSON body and for a v2 `PAYMENT-REQUIRED` header. `quote` is the whole `quoteX402()`: parse, check every option against the pinned USDC, price it, and run the policy decision. |
| `memory` | The RSS of the policy engine in process, idle and after 10,000 evaluations (with a GC before each reading). The MCP server process's RSS is read with `tasklist` / `ps`. |

### What is not measured

- Network and real chains: RPC latency, a provider's `eth_simulateV1`, broadcast and confirmation times. These usually dominate a real send.
- Reputation (GoPlus), prices (DefiLlama, CoinGecko) and KyberSwap routes. All are stubbed.
- Human approval: Telegram or other channels, and the time an owner takes to decide.
- Concurrency: every scenario is one client issuing one request at a time. Several processes sharing one ledger are not benchmarked.
- Smart-account, Safe and remote signers. The e2e send uses the local EOA signer.

## Results: a Windows laptop

**Machine:** a Windows laptop with an Intel Core i5-10300H (4 cores, 8 threads, 2.5 GHz), 15.8 GB RAM, Windows 11 Home (10.0.26100) and Node 24.16.0. Leeway 1.0.2 plus this branch (commit `c5fd8b3`), seed 42, 3 runs, 606 s, 7 December 2026.

**Background load: the machine was not quiet.** Other agents' test suites and a video render were running, and only 1.9 to 2.4 GB of RAM was free. CPU busy across all cores, sampled before and after each run: 60%/24%, 22%/35%, 36%/12%. Numbers on a quiet machine, or on Linux with its faster file calls, will be lower. Treat these as one honest sample, not a spec.

**Headline numbers** (median / p99, milliseconds; from the full table below):

| What | Ledger 0 | Ledger 1k | Ledger 10k | Ledger 100k |
|---|---|---|---|---|
| Policy decision, in process (`evaluate`, ledger settled) | 0.34 / 0.65 | 0.29 / 0.60 | 0.29 / 0.60 | 0.38 / 0.69 |
| Policy decision right after a ledger write | 0.53 / 0.85 | 2.8 / 5.6 | 25 / 32 | 249 / 279 |
| MCP `policy_check` over stdio (baseline tool `my_budget`) | 0.67 / 1.1 (0.43 / 0.95) | | 0.66 / 1.0 (0.52 / 0.94) | |
| MCP `send_transaction`, allowed, stub node, no ledger write | 4.9 / 7.4 | | 4.9 / 7.6 | |
| MCP `send_transaction`, refused by policy (writes a `policy_denied` event) | 3.2 / 6.0 | | 208 / 358 | |
| Firewall `eth_call` pass-through (direct to upstream) | 0.86 / 2.3 (0.56 / 1.7) | | 1.03 / 2.6 (0.58 / 2.0) | |
| Firewall `eth_sendTransaction` allowed, forwarded and recorded | 5.6 / 9.4 | | 89 / 107 | |
| Firewall `eth_sendTransaction` refused | 3.2 / 6.6 | | 41 / 52 | |
| Ledger append (`record`), back to back | 1.4 / 2.3 | 3.7 / 7.6 | 27 / 37 | 254 / 290 |
| `verify_ledger` (full re-hash) | 0.49 / 0.92 | 11 / 18 | 111 / 138 | 1,061 / 1,129 |
| Spend radar pass (runs after every append in a server) | 0.53 / 0.76 | 15 / 26 | 150 / 175 | 1,528 / 1,571 |
| Cold start | MCP server 1,179; Firewall 1,069 | first decision 21 | first decision 140 | first decision 1,291 |
| `x402_quote` on a 402 answer (parse alone: 0.006 to 0.010) | 0.38 / 0.73 (no ledger dependence) | | | |
| Idempotency key: new key (2 fsyncs) / replay | 5.2 / 6.5 and 0.52 / 0.91 (0 keys) | 5.6 / 9.2 and 0.52 / 1.1 (1k keys) | 5.3 / 7.4 and 0.54 / 0.80 (5k keys) | 5.2 / 7.0 and 0.55 / 0.79 (10k keys) |

<details>
<summary>Full table (every metric, all three runs)</summary>

| Scenario | Ledger entries / keys | Metric | Median ms | p95 ms | p99 ms | ops/s | n x runs | Median spread ms |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| policy | 0 | cold | 3.56 | 3.56 | 3.56 | 281 | 1 x 3 | 3.14 to 4.83 |
| policy | 0 | warm | 0.335 | 0.530 | 0.654 | 2678 | 2000 x 3 | 0.319 to 0.431 |
| policy | 0 | verify | 0.490 | 0.757 | 0.921 | 1795 | 50 x 3 | 0.422 to 0.658 |
| policy | 0 | radar_pass | 0.529 | 0.683 | 0.755 | 1753 | 50 x 3 | 0.397 to 0.610 |
| policy | 0 | after_write | 0.528 | 0.766 | 0.845 | 1785 | 50 x 3 | 0.465 to 0.660 |
| policy | 0 | append | 1.42 | 1.82 | 2.31 | 644 | 100 x 3 | 1.13 to 1.83 |
| policy | 0 | append_idle | 1.62 | 4.64 | 4.64 | 462 | 5 x 3 | 1.33 to 2.04 |
| policy | 1000 | cold | 20.9 | 20.9 | 20.9 | 47.9 | 1 x 3 | 20.7 to 22.6 |
| policy | 1000 | warm | 0.288 | 0.463 | 0.598 | 3102 | 2000 x 3 | 0.285 to 0.295 |
| policy | 1000 | verify | 11.1 | 15.5 | 18.3 | 82.8 | 50 x 3 | 10.9 to 12.1 |
| policy | 1000 | radar_pass | 15.0 | 24.5 | 25.9 | 59.1 | 50 x 3 | 13.3 to 16.3 |
| policy | 1000 | after_write | 2.79 | 4.36 | 5.59 | 317 | 50 x 3 | 2.57 to 2.99 |
| policy | 1000 | append | 3.73 | 5.44 | 7.57 | 248 | 100 x 3 | 3.14 to 4.30 |
| policy | 1000 | append_idle | 2.60 | 3.74 | 3.74 | 349 | 5 x 3 | 2.54 to 3.83 |
| policy | 10000 | cold | 140 | 140 | 140 | 7.10 | 1 x 3 | 126 to 176 |
| policy | 10000 | warm | 0.291 | 0.462 | 0.600 | 3101 | 2000 x 3 | 0.279 to 0.314 |
| policy | 10000 | verify | 111 | 132 | 138 | 8.80 | 20 x 3 | 101 to 116 |
| policy | 10000 | radar_pass | 150 | 174 | 175 | 6.50 | 20 x 3 | 138 to 171 |
| policy | 10000 | after_write | 24.9 | 31.6 | 32.2 | 39.2 | 30 x 3 | 24.0 to 25.2 |
| policy | 10000 | append | 26.9 | 33.1 | 36.9 | 36.1 | 50 x 3 | 24.5 to 27.5 |
| policy | 10000 | append_idle | 14.5 | 18.3 | 18.3 | 65.8 | 5 x 3 | 13.3 to 16.1 |
| policy | 100000 | cold | 1291 | 1291 | 1291 | 0.800 | 1 x 3 | 1258 to 1554 |
| policy | 100000 | warm | 0.378 | 0.575 | 0.685 | 2460 | 2000 x 3 | 0.373 to 0.448 |
| policy | 100000 | verify | 1061 | 1129 | 1129 | 0.900 | 5 x 3 | 1042 to 1156 |
| policy | 100000 | radar_pass | 1528 | 1571 | 1571 | 0.700 | 5 x 3 | 1437 to 1732 |
| policy | 100000 | after_write | 249 | 279 | 279 | 4.00 | 10 x 3 | 235 to 289 |
| policy | 100000 | append | 254 | 290 | 290 | 3.90 | 10 x 3 | 240 to 303 |
| policy | 100000 | append_idle | 119 | 136 | 136 | 8.20 | 5 x 3 | 117 to 131 |
| policy | 10000 | cold (all entries today) | 139 | 139 | 139 | 7.20 | 1 x 3 | 133 to 148 |
| policy | 10000 | warm (all entries today) | 5.94 | 8.64 | 10.0 | 160 | 1000 x 3 | 5.29 to 6.10 |
| policy | 100000 | cold (all entries today) | 1255 | 1255 | 1255 | 0.800 | 1 x 3 | 1255 to 1453 |
| policy | 100000 | warm (all entries today) | 67.4 | 79.7 | 93.0 | 14.5 | 200 x 3 | 64.4 to 76.6 |
| idempotency | 0 | record | 5.24 | 6.22 | 6.54 | 188 | 200 x 3 | 4.72 to 5.28 |
| idempotency | 0 | replay | 0.522 | 0.669 | 0.913 | 1815 | 200 x 3 | 0.486 to 0.525 |
| idempotency | 0 | lookup | 0.431 | 0.571 | 0.696 | 2207 | 200 x 3 | 0.418 to 0.453 |
| idempotency | 1000 | record | 5.59 | 6.54 | 9.19 | 175 | 200 x 3 | 4.84 to 5.89 |
| idempotency | 1000 | replay | 0.519 | 0.687 | 1.05 | 1811 | 200 x 3 | 0.513 to 0.567 |
| idempotency | 1000 | lookup | 0.437 | 0.557 | 0.712 | 2226 | 200 x 3 | 0.425 to 0.490 |
| idempotency | 5000 | record | 5.32 | 6.58 | 7.39 | 185 | 200 x 3 | 4.93 to 5.70 |
| idempotency | 5000 | replay | 0.541 | 0.724 | 0.800 | 1772 | 200 x 3 | 0.501 to 0.542 |
| idempotency | 5000 | lookup | 0.450 | 0.659 | 0.739 | 2079 | 200 x 3 | 0.430 to 0.453 |
| idempotency | 10000 | record | 5.16 | 6.26 | 7.03 | 188 | 200 x 3 | 4.98 to 5.28 |
| idempotency | 10000 | replay | 0.546 | 0.655 | 0.794 | 1799 | 200 x 3 | 0.496 to 0.557 |
| idempotency | 10000 | lookup | 0.457 | 0.569 | 0.702 | 2072 | 200 x 3 | 0.414 to 0.473 |
| e2e_stdio | 0 | start | 1179 | 1179 | 1179 | 0.800 | 1 x 3 | 1108 to 1362 |
| e2e_stdio | 0 | my_budget | 0.432 | 0.682 | 0.951 | 2122 | 200 x 3 | 0.396 to 0.455 |
| e2e_stdio | 0 | policy_check | 0.673 | 0.924 | 1.12 | 1431 | 200 x 3 | 0.578 to 0.700 |
| e2e_stdio | 0 | send_allowed | 4.95 | 6.41 | 7.42 | 196 | 100 x 3 | 4.72 to 5.05 |
| e2e_stdio | 0 | send_refused | 3.24 | 4.57 | 6.00 | 302 | 100 x 3 | 2.95 to 3.29 |
| e2e_stdio | 10000 | start | 1129 | 1129 | 1129 | 0.900 | 1 x 3 | 1063 to 1229 |
| e2e_stdio | 10000 | my_budget | 0.515 | 0.783 | 0.941 | 1830 | 200 x 3 | 0.410 to 0.524 |
| e2e_stdio | 10000 | policy_check | 0.656 | 0.880 | 1.02 | 1469 | 200 x 3 | 0.572 to 0.746 |
| e2e_stdio | 10000 | send_allowed | 4.90 | 6.80 | 7.59 | 194 | 100 x 3 | 4.71 to 5.12 |
| e2e_stdio | 10000 | send_refused | 208 | 307 | 358 | 4.40 | 100 x 3 | 201 to 215 |
| firewall | 0 | start | 1069 | 1069 | 1069 | 0.900 | 1 x 3 | 1055 to 1110 |
| firewall | 0 | direct_call | 0.558 | 1.10 | 1.70 | 1570 | 300 x 3 | 0.549 to 0.565 |
| firewall | 0 | proxy_call | 0.857 | 1.40 | 2.34 | 1074 | 300 x 3 | 0.819 to 1.02 |
| firewall | 0 | proxy_send_ok | 5.59 | 8.01 | 9.37 | 168 | 100 x 3 | 5.38 to 5.76 |
| firewall | 0 | proxy_send_deny | 3.23 | 5.11 | 6.64 | 286 | 100 x 3 | 3.21 to 3.25 |
| firewall | 10000 | start | 1034 | 1034 | 1034 | 1.00 | 1 x 3 | 1026 to 1060 |
| firewall | 10000 | direct_call | 0.580 | 1.00 | 2.01 | 1499 | 300 x 3 | 0.578 to 0.593 |
| firewall | 10000 | proxy_call | 1.03 | 1.59 | 2.60 | 911 | 300 x 3 | 0.793 to 1.16 |
| firewall | 10000 | proxy_send_ok | 89.1 | 102 | 107 | 11.0 | 100 x 3 | 87.8 to 97.3 |
| firewall | 10000 | proxy_send_deny | 40.5 | 46.9 | 52.3 | 24.4 | 100 x 3 | 38.8 to 40.6 |
| x402 |  | parse_v1 | 0.010 | 0.025 | 0.043 | 70171 | 2000 x 3 | 0.009 to 0.012 |
| x402 |  | parse_v2 | 0.006 | 0.012 | 0.030 | 136074 | 2000 x 3 | 0.006 to 0.007 |
| x402 |  | quote_v1 | 0.385 | 0.584 | 0.728 | 2396 | 2000 x 3 | 0.383 to 0.388 |
| x402 |  | quote_v2 | 0.375 | 0.575 | 0.687 | 2454 | 2000 x 3 | 0.373 to 0.393 |

</details>

**Memory (RSS).** The policy engine in process with a 10,000-entry ledger used 140 to 143 MB idle (54 MB for Node before Leeway was imported). After 10,000 evaluations it used 154 to 156 MB, with the JS heap flat at 25.3 to 25.5 MB, so there is no growth per evaluation. The MCP server process used 125 to 127 MB idle with an empty ledger and 175 to 181 MB with 10,000 entries. After the end-to-end calls it used 153 to 154 MB (empty ledger) and 248, 261 and 347 MB (10,000 entries). That last spread follows the radar's full re-parse after every write (finding 2): it is garbage awaiting collection, not a leak that was measured.

**How to read the table.**

- **Steady-state cost per check is flat in ledger size.** `evaluate()` keeps per-day totals in memory and reads only the bytes appended since the last call, so 100,000 entries cost about the same as none: about 0.3 ms, mostly a few small file calls (stat, open, read the tail, read the claims file) that notice writes made by other processes.
- **Over MCP the transport is about half the cost.** `my_budget` (no policy work) is 0.43 ms and `policy_check` is 0.67 ms.
- **A send's own work is a few milliseconds.** Most of it is simulation decoding, signing and checks. In real use the RPC round trips for simulation and broadcast (not measured) are usually far larger.
- **The allowed e2e send writes nothing to the ledger here,** because the stub node refuses the broadcast before anything is sent, so Leeway releases the reservation. A real successful send records a spend and pays the append and radar costs below: the Firewall's `proxy_send_ok`, which does record, shows that cost.
- **The idempotency store does not slow down with more keys** (one file per key). The store's cap is 5,000 unexpired records (`MAX_RECORDS`), so the 10,000-key folder is an overfull store, measured only to show the effect of folder size.

## Findings

**1. For 2 s after any ledger write, every check re-reads and re-hashes the whole ledger file (O(ledger) per request). Partly fixed.** `policy.js` `sync()` guards against an in-place edit made within one file-clock tick, which leaves size and mtime unchanged: while the last write is less than `SETTLE_MS` = 2 s old, it compares a SHA-256 of every byte already read. Each `readLog()` called `sync()` twice, so one `evaluate()` read the file 4 times. **Fixed in this branch** (commit `fdd5aee`, a five-line change; `npm test` passes, 85 suites): one `sync()` per `readLog()`, so 2 reads per evaluate. The bench counts the bytes, which do not depend on load: 19.2 MB before and 9.6 MB after per evaluate on a 10,000-entry (4.8 MB) ledger, and 96 MB after on 100,000 entries (48 MB). **Still open:** a decision right after a write costs 25 ms at 10k entries and 249 ms at 100k. `record()` still reads the whole file twice per back-to-back append (9.6 MB on the 4.8 MB ledger; 254 ms at 100k, 119 ms when the ledger was idle for 2 s). A server under a steady stream of writes is always inside the 2 s window. Not changed here, because it is a tamper-detection guard and changing it is a security decision. Options: skip the re-hash while this process holds the ledger lock and made the last write itself; keep a digest per chunk and re-hash only the tail plus a rolling sample; or rotate the ledger into sealed segments.

**2. The spend radar re-verifies the whole ledger after every append, on the server's event loop (O(ledger) per write). Not fixed.** `radar.js` `startRadar` runs `check()` after every ledger append (coalesced by `setImmediate`). Each pass calls `ledgerSnapshot()`, which reads, parses and re-hashes every line before the rules run: 15 ms at 1k entries, 150 ms at 10k, 1.5 s at 100k. Requests that write the ledger wait behind it. With 10,000 entries, `send_transaction` refused by policy (it writes a `policy_denied` event) took a median of 208 ms instead of 3.2 ms, and a Firewall send that is forwarded and recorded took 89 ms instead of 5.6 ms. At 100,000 entries, expect about 1.5 s per write-path request. The radar is on by default (`LEEWAY_RADAR`). A fix means feeding the rules from the incremental ledger cache (new entries only, the chain already checked as lines are ingested), or limiting a pass to its lookback window. That is a design change to a security feature, so it is listed here, not made.

**3. A decision costs O(today's entries).** `stateAt()` filters today's UTC bucket for the daily total and the 60-minute window. With realistic volumes (the default limit is 20 transactions per hour) this is invisible. In the worst case, with every entry in today's bucket, it costs 5.9 ms at 10,000 entries and 67 ms at 100,000. Running totals per day and a pointer into the hour window would make it O(1). Not fixed.

**4. Linear one-off costs, as expected.** The first decision in a new process parses the whole ledger once (140 ms at 10k, 1.3 s at 100k), and `verify_ledger` re-hashes all of it (111 ms at 10k, 1.06 s at 100k). Both are linear and outside the per-request path.

**5. Small: the idempotency store's expiry pass can exceed its 150 ms budget.** The first new key after 60 s runs a pass whose budget clock starts after `readdir` and the sort. With 5,000 to 10,000 records that first key took 174 to 216 ms; otherwise a new key takes about 5 ms. It happens at most once a minute.

## Quotable

One sentence that stays inside what was measured (steady state, offline):

> On a Windows laptop (Intel Core i5-10300H, 16 GB RAM, Node 24), Leeway's policy check took a median of 0.3 ms (p99 under 0.7 ms) per decision with a spend ledger of up to 100,000 entries, and 0.7 ms (p99 1.1 ms) as a full MCP tool call over stdio; network and chain time are not included.

Do not quote it for bursts of writes on a large ledger (findings 1 and 2), and do not shorten it to "Leeway adds 0.3 ms to a transaction": a send's own work is about 5 ms, and the RPC round trips come on top of that.

## Reproduce

```bash
cd server
npm ci
npm run bench                  # full suite: 3 runs, about 10 to 15 minutes; JSON + Markdown in server/bench/results/
npm run bench -- --quick       # smoke version, 1 run, 10 to 20 s, nothing written
node bench/run.mjs --only policy,x402 --runs 1    # a subset
```

Run it on a quiet machine, plugged in, and say what else was running. The report lists the CPU, core count, RAM, OS, Node version, seed and background load, so two reports can be compared. Absolute numbers depend on the disk and the OS as much as on the CPU: the ledger and the idempotency store are files, and Windows file calls are slower than Linux ones.

**Regression gate.** `npm test` runs `node bench/run.mjs --quick --check` as one of its steps. It fails only when a quick-mode median is above its ceiling in [`server/bench/thresholds.json`](../server/bench/thresholds.json). Each ceiling is about 10x (rounded up, at least 5 ms) the median measured on the loaded laptop above, so CI noise does not fail it but a 10x regression does. Regenerate the ceilings only on purpose, after a deliberate change in cost.

The raw report behind the table above is [`benchmarks/2026-12-07-windows-laptop.json`](benchmarks/2026-12-07-windows-laptop.json).
