# Benchmarks

How much latency does Leeway add to an agent's spend, and how does that change as the ledger grows? This page gives the method, what is and is not measured, one set of results from a Windows laptop, the problems the numbers show, and how to run the suite yourself.

**In short (Windows laptop, numbers vary by machine):** a policy decision took a median of **0.35 to 0.64 ms (p99 under 1.1 ms)** with a spend ledger of 0 to 100,000 entries, **also right after a ledger write**. As an MCP tool call over stdio (`policy_check`), it took a median of **0.5 ms (p99 0.8 to 1.1 ms)**, against 0.36 ms for a tool that does no policy work. The Firewall added about **0.3 to 0.4 ms** to a passed-through read. A whole `send_transaction` (simulate, decide, sign, hand to the node) took a median of **4.5 ms (p99 6 to 9 ms)** before any network or chain time. A ledger append took about **1.3 to 1.5 ms** and the spend radar pass after it **0.3 to 0.5 ms** at any ledger size. The first benchmark found that writes cost O(ledger) (25 ms per decision after a write at 10,000 entries, 249 ms at 100,000; 1.5 s per radar pass); the incremental ledger ([design note](design/incremental-ledger.md)) fixed that: see [Results](#results-a-windows-laptop) for before and after, and [Findings](#findings).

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
| `policy` warm | `evaluate()` with the cache built and the ledger untouched for more than 2 s. Per call it stats the ledger file (new bytes from other processes, a changed identity), compares its last 4 KiB with what was ingested, reads the head marker, reads the claims file and checks the radar pause. |
| `policy` after_write | `evaluate()` right after a ledger write: within 2 s of a change the last 64 KiB of the ledger are compared with what was ingested (see the first finding below). |
| `policy` append / append_idle | `record()` of one spend: lock, chain the entry, append, update the head marker. `append` runs back to back. `append_idle` waits 2 s before each call. |
| `policy` verify | `verifyLedgerFull()`, which is what the `verify_ledger` tool runs: every line is re-hashed, and the head marker is checked. |
| `policy` radar_pass | The spend radar pass a server runs after every append, timed right after one `record()`. After: `radar.js` `detectLive()`, the incremental index fed from the policy cache. Before: `detect()` over a full verified snapshot (every line re-read and re-hashed). |
| `policy` radar_full | `detect()` over a full verified snapshot (`ledgerSnapshot()`): what the radar read tools (`spend_report`, `radar_alerts`, the CLI, the dashboard) cost. New in the after run. |
| `policy` reverify_bg | The background re-hash of the whole ledger (`reverifyLedger()`: async 1 MiB reads), off the request path. New in the after run. |
| `policy` ... (all entries today) | A worst case: every ledger entry is in today's UTC day. |
| `idempotency` record / replay / lookup | `withIdempotency()` with a new key around a no-op call: lock, write `running` with fsync, run, write the outcome with fsync. Replay is the same key again, which reads the record and returns it. Lookup is `idempotencyLookup()`. The store is pre-filled with 0, 1,000, 5,000 or 10,000 finished records. The first new key (which runs the store's first expiry pass) and one expiry pass alone (`expiry_pass_ms`, after run) are reported apart. |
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

**Machine:** a Windows laptop with an Intel Core i5-10300H (4 cores, 8 threads, 2.5 GHz), 15.8 GB RAM, Windows 11 Home (10.0.26100) and Node 24.16.0, seed 42, 3 runs, 7 December 2026.

- **Before:** Leeway 1.0.2 plus commit `c5fd8b3` (one `sync()` per `readLog()`, otherwise the 1.0.2 ledger code). Background load (CPU busy across all cores, before/after each run): 60%/24%, 22%/35%, 36%/12%; 1.9 to 2.4 GB RAM free. Raw report: [`benchmarks/2026-12-07-windows-laptop.json`](benchmarks/2026-12-07-windows-laptop.json).
- **After:** the incremental ledger ([design note](design/incremental-ledger.md)). The full suite ran at commit `9c127f7`; the `policy` and `idempotency` scenarios were run again (3 runs) at `1880f04` after the O(log n) hour window, and their numbers replace the first run's. Background load: 27%/7%, 9%/17%, 6%/12% (full suite) and 21%/18%, 18%/17%, 15%/11% (re-run); 1.3 to 1.8 GB RAM free. Raw report: [`benchmarks/2026-12-07-windows-laptop-incremental.json`](benchmarks/2026-12-07-windows-laptop-incremental.json).

**The machine was not quiet in either run** (other agents' test suites; little free RAM), and the "after" runs saw less CPU load. Small differences (under about 20%) are noise. The changes below are 30x to 3,000x and do not depend on load: the bytes read per decision after a write are a count, 9.6 MB before and 0.1 MB after at 10,000 entries (96 MB and 0.1 MB at 100,000).

**Policy rows re-measured** on 2026-12-07 on `next/1.1.0`, after the look-alike check and the red team AB-2 follow-up were merged (3 runs, same laptop): an append now also writes the head marker atomically (a temp file renamed into place) and updates this process's day high-water mark, about +0.3 ms per append; a decision also checks look-alike recipients, about +0.1 to 0.2 ms. The `after_write`, `append`, `append_idle`, `radar_pass`, `warm` and worst-case rows below are from that run; the other rows are from the earlier one.

**Before and after** (median / p99, milliseconds):

| What | Ledger | Before | After |
|---|---:|---:|---:|
| Policy decision right after a ledger write (`after_write`) | 1k | 2.8 / 5.6 | 0.48 / 0.79 |
| | 10k | 25 / 32 | 0.48 / 0.75 |
| | 100k | 249 / 279 | 0.57 / 0.82 |
| Ledger append, back to back (`append`) | 10k | 27 / 37 | 1.3 / 2.0 |
| | 100k | 254 / 290 | 1.5 / 1.9 |
| Ledger append after 2 s idle (`append_idle`) | 100k | 119 / 136 | 1.9 / 6.2 |
| Spend radar pass after an append (`radar_pass`, runs after every append in a server) | 1k | 15 / 26 | 0.29 / 0.50 |
| | 10k | 150 / 175 | 0.31 / 0.58 |
| | 100k | 1,528 / 1,571 | 0.50 / 0.57 |
| MCP `send_transaction` refused by policy (writes a `policy_denied` event) | 10k | 208 / 358 | 2.4 / 5.4 |
| Firewall `eth_sendTransaction` allowed, forwarded and recorded | 10k | 89 / 107 | 4.6 / 6.2 |
| Firewall `eth_sendTransaction` refused | 10k | 41 / 52 | 2.5 / 4.2 |
| Policy decision, every entry in the last hour (worst case) | 10k | 5.9 / 10 | 0.42 / 0.92 |
| | 100k | 67 / 93 | 0.35 / 0.47 |
| Policy decision, ledger settled (`warm`) | 100k | 0.38 / 0.69 | 0.35 / 0.96 |
| Idempotency expiry pass (first new key after 60 s) | 5k-10k keys | 174-216 (whole first key) | 151 (the pass); 165-187 (whole first key) |
| MCP server RSS after the end-to-end calls | 10k | 248 / 261 / 347 MB | 204 / 173 / 185 MB |

Unchanged, as expected: `verify_ledger` (a full re-hash: 107 ms at 10k, 1,049 ms at 100k), the first decision in a new process (153 ms at 10k, 1.5 s at 100k: it parses and chain-checks every line once and now also builds the day totals, about 10% more), the explicit radar reports (`radar_full`: 143 ms at 10k, 1.4 s at 100k), and everything that does not write the ledger. New: the background re-hash (`reverify_bg`, async, off the request path) takes 11 ms at 10k and 109 ms at 100k, and runs at most every 10 s while writes continue and every 10 minutes.

**The first new idempotency key after a minute** still takes 165 to 187 ms at 5,000 to 10,000 keys: the expiry pass itself now holds its 150 ms budget (151 ms, the folder listing included), and the rest is the record's own two fsyncs plus first-call warm-up (also 11 to 22 ms with an empty store). The pass then continues where it stopped on the next minute.

**Headline numbers after** (median / p99, milliseconds; from the full table below):

| What | Ledger 0 | Ledger 1k | Ledger 10k | Ledger 100k |
|---|---|---|---|---|
| Policy decision, in process (`evaluate`, ledger settled) | 0.64 / 1.1 | 0.42 / 0.94 | 0.40 / 0.78 | 0.35 / 0.96 |
| Policy decision right after a ledger write | 0.44 / 1.1 | 0.48 / 0.79 | 0.48 / 0.75 | 0.57 / 0.82 |
| MCP `policy_check` over stdio (baseline tool `my_budget`) | 0.49 / 0.78 (0.36 / 2.1) | | 0.50 / 1.1 (0.37 / 1.1) | |
| MCP `send_transaction`, allowed, stub node, no ledger write | 4.6 / 9.0 | | 4.5 / 6.1 | |
| MCP `send_transaction`, refused by policy (writes a `policy_denied` event) | 2.1 / 5.2 | | 2.4 / 5.4 | |
| Firewall `eth_call` pass-through (direct to upstream) | 0.99 / 2.6 (0.60 / 1.6) | | 0.81 / 2.3 (0.53 / 1.8) | |
| Firewall `eth_sendTransaction` allowed, forwarded and recorded | 4.7 / 8.3 | | 4.6 / 6.2 | |
| Firewall `eth_sendTransaction` refused | 2.5 / 5.7 | | 2.5 / 4.2 | |
| Ledger append (`record`), back to back | 1.3 / 2.2 | 1.3 / 2.0 | 1.3 / 2.0 | 1.5 / 1.9 |
| Spend radar pass after an append | 0.33 / 0.53 | 0.29 / 0.50 | 0.31 / 0.58 | 0.50 / 0.57 |
| `verify_ledger` (full re-hash) | 0.40 / 0.56 | 11 / 19 | 107 / 128 | 1,049 / 1,082 |
| Background re-hash (off the request path) | 0.23 / 0.34 | 1.3 / 3.7 | 11 / 18 | 109 / 111 |
| Cold start | MCP server 1,064; Firewall 1,015 | first decision 27 | first decision 153 | first decision 1,468 |
| `x402_quote` on a 402 answer (parse alone: 0.005 to 0.009) | 0.37 / 0.63 (no ledger dependence) | | | |
| Idempotency key: new key (2 fsyncs) / replay | 5.1 / 6.5 and 0.54 / 0.81 (0 keys) | 5.3 / 6.8 and 0.53 / 0.82 (1k keys) | 5.2 / 11 and 0.52 / 0.81 (5k keys) | 4.8 / 6.7 and 0.51 / 0.79 (10k keys) |

<details>
<summary>Full table after (every metric, all three runs)</summary>

| Scenario | Ledger entries / keys | Metric | Median ms | p95 ms | p99 ms | ops/s | n x runs | Median spread ms |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| policy | 0 | cold | 3.35 | 3.35 | 3.35 | 298 | 1 x 3 | 3.18 to 3.52 |
| policy | 0 | warm | 0.261 | 0.392 | 0.454 | 3517 | 2000 x 3 | 0.254 to 0.266 |
| policy | 0 | verify | 0.399 | 0.480 | 0.563 | 2413 | 50 x 3 | 0.385 to 0.413 |
| policy | 0 | radar_full | 0.371 | 0.432 | 0.511 | 2656 | 50 x 3 | 0.367 to 0.386 |
| policy | 0 | radar_pass | 0.326 | 0.420 | 0.512 | 3006 | 50 x 3 | 0.293 to 0.333 |
| policy | 0 | reverify_bg | 0.234 | 0.323 | 0.344 | 3995 | 50 x 3 | 0.231 to 0.237 |
| policy | 0 | after_write | 0.387 | 0.481 | 0.617 | 2488 | 50 x 3 | 0.364 to 0.387 |
| policy | 0 | append | 0.964 | 1.18 | 2.21 | 992 | 100 x 3 | 0.903 to 1.00 |
| policy | 0 | append_idle | 1.38 | 2.28 | 2.28 | 660 | 5 x 3 | 1.32 to 4.27 |
| policy | 1000 | cold | 26.5 | 26.5 | 26.5 | 37.7 | 1 x 3 | 23.1 to 28.9 |
| policy | 1000 | warm | 0.344 | 0.522 | 0.688 | 2626 | 2000 x 3 | 0.339 to 0.345 |
| policy | 1000 | verify | 11.1 | 16.2 | 18.9 | 85.4 | 50 x 3 | 10.4 to 11.1 |
| policy | 1000 | radar_full | 13.8 | 18.4 | 21.5 | 69.3 | 50 x 3 | 13.0 to 14.1 |
| policy | 1000 | radar_pass | 0.285 | 0.450 | 3.66 | 2705 | 50 x 3 | 0.278 to 0.323 |
| policy | 1000 | reverify_bg | 1.32 | 2.50 | 3.66 | 674 | 50 x 3 | 1.29 to 1.33 |
| policy | 1000 | after_write | 0.417 | 0.633 | 0.677 | 2210 | 50 x 3 | 0.383 to 0.444 |
| policy | 1000 | append | 0.994 | 1.46 | 1.56 | 874 | 100 x 3 | 0.921 to 1.05 |
| policy | 1000 | append_idle | 1.50 | 4.72 | 4.72 | 383 | 5 x 3 | 1.38 to 4.76 |
| policy | 10000 | cold | 153 | 153 | 153 | 6.50 | 1 x 3 | 149 to 170 |
| policy | 10000 | warm | 0.342 | 0.519 | 0.711 | 2678 | 2000 x 3 | 0.341 to 0.359 |
| policy | 10000 | verify | 107 | 120 | 128 | 9.10 | 20 x 3 | 100 to 108 |
| policy | 10000 | radar_full | 143 | 155 | 161 | 6.90 | 20 x 3 | 133 to 147 |
| policy | 10000 | radar_pass | 0.297 | 0.349 | 0.492 | 3258 | 30 x 3 | 0.280 to 0.324 |
| policy | 10000 | reverify_bg | 11.2 | 14.6 | 18.3 | 88.1 | 20 x 3 | 10.7 to 13.3 |
| policy | 10000 | after_write | 0.422 | 0.536 | 0.612 | 2320 | 30 x 3 | 0.370 to 0.671 |
| policy | 10000 | append | 0.979 | 1.27 | 1.55 | 983 | 50 x 3 | 0.930 to 1.46 |
| policy | 10000 | append_idle | 1.90 | 3.53 | 3.53 | 446 | 5 x 3 | 1.21 to 4.90 |
| policy | 100000 | cold | 1468 | 1468 | 1468 | 0.700 | 1 x 3 | 1355 to 1683 |
| policy | 100000 | warm | 0.188 | 0.274 | 0.313 | 5120 | 2000 x 3 | 0.182 to 0.189 |
| policy | 100000 | verify | 1049 | 1082 | 1082 | 0.900 | 5 x 3 | 1046 to 1057 |
| policy | 100000 | radar_full | 1411 | 1536 | 1536 | 0.700 | 5 x 3 | 1407 to 1487 |
| policy | 100000 | radar_pass | 0.529 | 0.587 | 0.587 | 1858 | 10 x 3 | 0.522 to 0.530 |
| policy | 100000 | reverify_bg | 109 | 111 | 111 | 9.20 | 5 x 3 | 107 to 112 |
| policy | 100000 | after_write | 0.408 | 0.511 | 0.511 | 2331 | 10 x 3 | 0.402 to 0.409 |
| policy | 100000 | append | 0.991 | 1.09 | 1.09 | 996 | 10 x 3 | 0.966 to 0.992 |
| policy | 100000 | append_idle | 1.44 | 1.71 | 1.71 | 690 | 5 x 3 | 1.43 to 1.52 |
| policy | 10000 | cold (all entries today) | 147 | 147 | 147 | 6.80 | 1 x 3 | 147 to 162 |
| policy | 10000 | warm (all entries today) | 0.347 | 0.486 | 0.668 | 2669 | 1000 x 3 | 0.338 to 0.407 |
| policy | 100000 | cold (all entries today) | 1498 | 1498 | 1498 | 0.700 | 1 x 3 | 1370 to 1514 |
| policy | 100000 | warm (all entries today) | 0.190 | 0.250 | 0.302 | 5074 | 200 x 3 | 0.189 to 0.202 |
| idempotency | 0 | record | 5.14 | 6.00 | 6.45 | 191 | 200 x 3 | 5.04 to 5.35 |
| idempotency | 0 | replay | 0.535 | 0.643 | 0.811 | 1782 | 200 x 3 | 0.504 to 0.556 |
| idempotency | 0 | lookup | 0.436 | 0.575 | 0.650 | 2139 | 200 x 3 | 0.426 to 0.480 |
| idempotency | 1000 | record | 5.33 | 6.27 | 6.77 | 186 | 200 x 3 | 5.06 to 5.58 |
| idempotency | 1000 | replay | 0.525 | 0.701 | 0.820 | 1789 | 200 x 3 | 0.524 to 0.531 |
| idempotency | 1000 | lookup | 0.452 | 0.562 | 0.708 | 2140 | 200 x 3 | 0.446 to 0.459 |
| idempotency | 5000 | record | 5.22 | 7.88 | 10.7 | 180 | 200 x 3 | 5.07 to 5.71 |
| idempotency | 5000 | replay | 0.515 | 0.652 | 0.810 | 1868 | 200 x 3 | 0.509 to 0.554 |
| idempotency | 5000 | lookup | 0.432 | 0.594 | 0.688 | 2199 | 200 x 3 | 0.426 to 0.556 |
| idempotency | 10000 | record | 4.79 | 6.27 | 6.70 | 195 | 200 x 3 | 4.77 to 5.38 |
| idempotency | 10000 | replay | 0.508 | 0.663 | 0.792 | 1914 | 200 x 3 | 0.499 to 0.547 |
| idempotency | 10000 | lookup | 0.420 | 0.580 | 1.15 | 2165 | 200 x 3 | 0.417 to 0.435 |
| e2e_stdio | 0 | start | 1064 | 1064 | 1064 | 0.900 | 1 x 3 | 1055 to 1107 |
| e2e_stdio | 0 | my_budget | 0.358 | 0.993 | 2.08 | 2099 | 200 x 3 | 0.347 to 0.378 |
| e2e_stdio | 0 | policy_check | 0.494 | 0.714 | 0.781 | 1906 | 200 x 3 | 0.446 to 0.523 |
| e2e_stdio | 0 | send_allowed | 4.56 | 6.77 | 9.04 | 207 | 100 x 3 | 4.48 to 4.67 |
| e2e_stdio | 0 | send_refused | 2.11 | 3.37 | 5.21 | 427 | 100 x 3 | 2.10 to 2.15 |
| e2e_stdio | 10000 | start | 1162 | 1162 | 1162 | 0.900 | 1 x 3 | 1103 to 1320 |
| e2e_stdio | 10000 | my_budget | 0.367 | 0.597 | 1.13 | 2439 | 200 x 3 | 0.366 to 0.381 |
| e2e_stdio | 10000 | policy_check | 0.496 | 0.793 | 1.11 | 1810 | 200 x 3 | 0.465 to 0.509 |
| e2e_stdio | 10000 | send_allowed | 4.45 | 5.45 | 6.14 | 221 | 100 x 3 | 4.44 to 4.70 |
| e2e_stdio | 10000 | send_refused | 2.35 | 3.59 | 5.37 | 397 | 100 x 3 | 2.29 to 2.40 |
| firewall | 0 | start | 1015 | 1015 | 1015 | 1.00 | 1 x 3 | 1014 to 1070 |
| firewall | 0 | direct_call | 0.598 | 1.29 | 1.60 | 1454 | 300 x 3 | 0.519 to 0.627 |
| firewall | 0 | proxy_call | 0.989 | 1.70 | 2.57 | 918 | 300 x 3 | 0.828 to 1.13 |
| firewall | 0 | proxy_send_ok | 4.74 | 6.17 | 8.34 | 202 | 100 x 3 | 4.42 to 5.40 |
| firewall | 0 | proxy_send_deny | 2.50 | 3.93 | 5.71 | 365 | 100 x 3 | 2.48 to 2.66 |
| firewall | 10000 | start | 1014 | 1014 | 1014 | 1.00 | 1 x 3 | 1005 to 1049 |
| firewall | 10000 | direct_call | 0.526 | 0.911 | 1.83 | 1662 | 300 x 3 | 0.514 to 0.526 |
| firewall | 10000 | proxy_call | 0.807 | 1.27 | 2.29 | 1149 | 300 x 3 | 0.807 to 0.819 |
| firewall | 10000 | proxy_send_ok | 4.57 | 5.23 | 6.20 | 214 | 100 x 3 | 4.57 to 4.60 |
| firewall | 10000 | proxy_send_deny | 2.47 | 3.16 | 4.21 | 390 | 100 x 3 | 2.45 to 2.50 |
| x402 |  | parse_v1 | 0.009 | 0.017 | 0.028 | 90130 | 2000 x 3 | 0.009 to 0.010 |
| x402 |  | parse_v2 | 0.005 | 0.008 | 0.022 | 155318 | 2000 x 3 | 0.005 to 0.006 |
| x402 |  | quote_v1 | 0.377 | 0.507 | 0.619 | 2569 | 2000 x 3 | 0.369 to 0.381 |
| x402 |  | quote_v2 | 0.371 | 0.512 | 0.633 | 2517 | 2000 x 3 | 0.370 to 0.380 |

</details>

The full table before is in the raw report linked above (and in this page's history).

**Memory (RSS), after.** The policy engine in process with a 10,000-entry ledger used 134 to 146 MB idle and 153 to 155 MB after 10,000 evaluations. The MCP server process used 123 to 124 MB idle with an empty ledger and 170 to 171 MB with 10,000 entries; after the end-to-end calls, 154 to 156 MB (empty ledger) and 173 to 204 MB (10,000 entries), against 248 to 347 MB before, when every write re-parsed the whole ledger for the radar.

**How to read the table.**

- **Per-request cost is flat in ledger size, before and after a write.** `evaluate()` reads only the bytes appended since the last call. Every call compares the last 4 KiB of the ledger with what it ingested (64 KiB right after a write) and reads the head marker; an in-place edit deeper than that which keeps every file time is left to the next full read (`verify_ledger`, the snapshot, the export) and the background re-hash. See the [design note](design/incremental-ledger.md) for what is checked where, and the threat analysis.
- **Over MCP the transport is about half the cost.** `my_budget` (no policy work) is 0.36 ms and `policy_check` is 0.49 ms.
- **A send's own work is a few milliseconds.** Most of it is simulation decoding, signing and checks. In real use the RPC round trips for simulation and broadcast (not measured) are usually far larger.
- **The allowed e2e send writes nothing to the ledger here,** because the stub node refuses the broadcast before anything is sent, so Leeway releases the reservation. The Firewall's `proxy_send_ok`, which does record, shows the cost of a send that writes.
- **The idempotency store does not slow down with more keys** (one file per key). The store's cap is 5,000 unexpired records (`MAX_RECORDS`), so the 10,000-key folder is an overfull store, measured only to show the effect of folder size.

## Findings

**After red team AB (December 2026).** Five fixes followed a review of this branch (design note: threat analysis): a negative amount in a ledger line fails verification and is never counted; a ledger that fails verification or went backwards blocks every spend that moves value (with the way to recover), and day totals never drop; every decision compares the last 4 KiB of the ledger and reads the head marker; full reads compare the cache's digest; unterminated tails are scanned once. An interleaved quick-mode comparison on the same (busy) laptop put the warm decision at about +0.1 ms (0.43 to 0.53 ms, 0.59 to 0.74 ms) and every other metric within noise, so the tables above were not re-run.


The first benchmark (the "before" column) found five problems. Status after the incremental ledger ([design note](design/incremental-ledger.md)):

**1. For 2 s after any ledger write, every check re-read and re-hashed the whole ledger file. Fixed.** `sync()` now decides from the file's identity (inode or file id, device, size, mtime and ctime) and the last 4 KiB to 64 KiB it ingested whether earlier bytes changed, and reads only appended bytes. (File times are a fast signal, never proof: on Windows the file's owner can set them all back.) A decision right after a write costs 0.57 ms at 100,000 entries (was 249 ms), an append 1.5 ms (was 254 ms), and 0.1 MB is read per decision (was 96 MB). An in-place edit beyond the compared tail that keeps every file time is found by the next full read or a background re-hash of the whole file (async, off the request path), instead of on the next call; the design note's threat analysis explains why that is no weaker than before (two gaps that existed before, `utimes()` after the 2-s window and an old-byte edit plus an append, are now closed or bounded).

**2. The spend radar re-verified the whole ledger after every append, on the event loop. Fixed.** The server's pass reads the entries the policy cache already verified (since 1.5.0 the cache keeps their chain hashes and line offsets, not the entries: the pass reads only the new lines back and checks each against its verified hash) and keeps per-rule state as they arrive (first spend per counterparty, day totals, ledger-ordered event lists with a running maximum of entry time, the unusual-hours window), so a pass costs O(new entries + entries in the lookback window): 0.53 ms at 100,000 entries (was 1.5 s). A refused `send_transaction` at 10,000 entries takes 2.4 ms (was 208 ms); a recorded Firewall send 4.6 ms (was 89 ms). Over random ledgers the incremental pass gives exactly the alerts of the full pass (`test/incremental-ledger.js`). The radar read tools (`spend_report`, `radar_alerts`, `leeway-mcp radar`, the dashboard) still re-read and re-verify the file in full.

**3. A decision cost O(today's entries). Fixed.** Running totals per UTC day and per agent, and two binary searches for the 60-minute window while the day's entries are in time order: 0.19 ms at 100,000 entries all in the last hour (was 67 ms). A day with entries out of time order (two processes, injected clocks) scans only the window.

**4. Linear one-off costs, as expected.** The first decision in a new process parses and chain-checks the whole ledger once (153 ms at 10k, 1.5 s at 100k, about 10% more than before: it also builds the day totals), `verify_ledger` re-hashes all of it (107 ms at 10k, 1.05 s at 100k), and so does the background re-hash (109 ms at 100k, async). None is on the per-request path.

**5. Small: the idempotency store's expiry pass exceeded its 150 ms budget. Fixed.** The budget clock now starts before the folder listing; the pass examines at least 16 records, stops on budget (151 ms at 5,000 and 10,000 records) and the next pass continues from its cursor.

## Quotable

One sentence that stays inside what was measured (offline):

> On a Windows laptop (Intel Core i5-10300H, 16 GB RAM, Node 24), Leeway's policy check took a median of 0.2 to 0.4 ms (p99 under 0.75 ms) per decision with a spend ledger of up to 100,000 entries, also right after a ledger write, and 0.5 ms (p99 1.1 ms) as a full MCP tool call over stdio; network and chain time are not included.

Do not shorten it to "Leeway adds 0.3 ms to a transaction": a send's own work is about 5 ms, and the RPC round trips come on top of that.

## Reproduce

```bash
cd server
npm ci
npm run bench                  # full suite: 3 runs, about 10 to 15 minutes; JSON + Markdown in server/bench/results/
npm run bench -- --quick       # smoke version, 1 run, 10 to 20 s, nothing written
node bench/run.mjs --only policy,x402 --runs 1    # a subset
```

Run it on a quiet machine, plugged in, and say what else was running. The report lists the CPU, core count, RAM, OS, Node version, seed and background load, so two reports can be compared. Absolute numbers depend on the disk and the OS as much as on the CPU: the ledger and the idempotency store are files, and Windows file calls are slower than Linux ones.

**Regression gate.** `npm test` runs `node bench/run.mjs --quick --check` as one of its steps. It fails only when a quick-mode median is above its ceiling in [`server/bench/thresholds.json`](../server/bench/thresholds.json). Each ceiling is about 10x (rounded up, at least 5 ms) the median measured on the loaded laptop above, so CI noise does not fail it but a 10x regression does. The ceilings for `after_write`, `append`, `radar_pass`, `radar_full` and `reverify_bg` were regenerated after the incremental ledger: an O(ledger) re-read after a write at 1,000 entries (about 9 ms in quick mode) now fails the 5 ms ceiling. Regenerate the ceilings only on purpose, after a deliberate change in cost. A breach is confirmed before it fails: the scenario runs again in a fresh process, up to 3 more times, and the check fails only when the best median of all runs is still above the ceiling. On a machine with every core busy (other test suites, other agents), each wake-up from a file call waits for a scheduler time slice, about 15.6 ms on Windows. A metric made of a few such waits then measures the machine and not the code: `policy 1000 reverify_bg` (four async file hops) measured 2.8 ms and then 78 ms in two runs of the same code, and `idempotency 0 record` (two fsyncs) once measured 130 ms in a full-suite run. A code regression repeats in every run, and load does not.

The raw reports behind the tables above are [`benchmarks/2026-12-07-windows-laptop-incremental.json`](benchmarks/2026-12-07-windows-laptop-incremental.json) (after) and [`benchmarks/2026-12-07-windows-laptop.json`](benchmarks/2026-12-07-windows-laptop.json) (before).
