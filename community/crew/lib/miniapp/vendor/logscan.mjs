// VENDORED for the Mini App on leeway-mcp 1.9.1: leeway-mcp 1.10's server/src/logscan.js (git blob 9d94f89a,
// release/1.10.0 @ 20a1d52b), byte for byte except this note. It has no imports. Goes away with vendor/ once main
// carries 1.10 (see counterparty-index.mjs).
// (end of the vendor note)
// eth_getLogs, newest first, in chunks that adapt to what the RPC accepts: the scanner the allowance watchdog
// (allowancewatch.js, Approval events) and the counterparty index (counterparty-index.js, Transfer events) share.
// A range limit the RPC names is used as is; otherwise the chunk halves. Public RPCs often refuse log queries without an
// address filter: the scan then filters on the addresses the caller gives. A node that keeps only recent logs ("archive"
// errors) ends the scan there, and the result says how far back it got.
// Pure: no Node or browser APIs, no imports; the RPC is passed in. Never throws.

const hex = (n) => `0x${BigInt(n).toString(16)}`;
const lc = (s) => String(s ?? '').toLowerCase();
const msg = (e) => String(e?.message ?? e).replace(/^RPC error: /, '').slice(0, 200);

/** What an RPC error from eth_getLogs means for the scan. */
export function classifyLogError(e) {
  const m = msg(e);
  const limit = /(?:maximum block range|block range (?:limit|is|of)|only|max(?:imum)? (?:range|blocks?)|up to|limited to)\D{0,24}(\d{3,9})/i.exec(m);
  if (limit && /range|block|span/i.test(m)) return { kind: 'range', limit: Number(limit[1]) };
  if (/specify an address|add an address|address (?:filter|is required|must)|requires? an? address/i.test(m)) return { kind: 'address_required' };
  // publicnode answers its archive limit with HTTP 403, and data.js rpc() keeps only the status: a 403 counts as that
  if (e?.status === 403 || /\b403\b|archive|pruned|missing trie|header not found|not available|history|too old|before.*(?:genesis|start)/i.test(m)) return { kind: 'archive' };
  if (e?.status === 429 || /\b429\b|rate.?limit|too many requests|capacity|throttl/i.test(m)) return { kind: 'rate_limited' };
  if (/range|too many|more than|result|limit|exceed|response size|timeout|timed out|aborted/i.test(m)) return { kind: 'range' };
  return { kind: 'other' };
}

const withTimeout = (p, ms) => {
  if (!(ms > 0) || ms === Infinity) return p;
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`eth_getLogs timed out after ${ms} ms`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
};

/**
 * Logs matching `topics`, newest first, from `latest` back to `fromBlock`. Never throws: what could not be read is in
 * `warnings`, and `oldest` is the oldest block actually covered without a gap reported.
 * @param {object} o
 * @param {Function} o.rpc         (chain, method, params) -> result
 * @param {string[]} [o.addresses] the address filter used when the RPC refuses address-less queries ([]: none, the scan stops)
 * @param {Function} [o.addressRequiredWarning] (addresses) -> the warning text for that fallback
 * @param {number} [o.maxLogs]     stop once this many logs were read (the newest ones are kept)
 * @param {number} [o.deadline]    stop starting new requests after this time (ms since the epoch, by `now`)
 * @param {number} [o.timeoutMs]   one request that takes longer counts as failed (a range error: the chunk shrinks)
 */
export async function scanLogs({ rpc, chain, latest, fromBlock, topics, addresses = [], addressRequiredWarning = null, chunk = 50_000, minChunk = 500, maxRequests = 200, parallel = 4, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxLogs = Infinity, deadline = Infinity, timeoutMs = 0, now = Date.now }) {
  const filtered = [...new Set(addresses.map(lc))];
  let mode = 'open', size = Math.max(minChunk, chunk), to = latest, requests = 0, retries = 0, oldest = latest + 1, calibrated = false;
  const logs = [], warnings = [], gaps = [];
  let stop = null;
  const query = (from, upto) => withTimeout(Promise.resolve().then(() => rpc(chain, 'eth_getLogs', [{ ...(mode === 'addresses' && { address: filtered }), fromBlock: hex(from), toBlock: hex(upto), topics }])), timeoutMs)
    .then((out) => { if (!Array.isArray(out)) throw new Error('eth_getLogs returned no list'); return { out }; }).catch((e) => ({ e })); // an answer that is not a list is a failed range too
  while (to >= fromBlock) {
    if (requests >= maxRequests) { stop = `stopped after ${requests} log requests (the request budget, --max-requests)`; break; }
    if (logs.length >= maxLogs) { stop = `stopped after ${logs.length} logs (the log cap)`; break; }
    if (now() >= deadline) { stop = `stopped at the time limit after ${requests} log requests`; break; }
    // newest first; once a chunk size worked, the next few ranges are asked in parallel and taken in order up to the
    // first failure (whatever came back after it is asked again with the adjusted size)
    const ranges = [];
    for (let t = to, n = calibrated ? Math.min(parallel, maxRequests - requests) : 1; n > 0 && t >= fromBlock; n--) { const f = Math.max(fromBlock, t - size + 1); ranges.push([f, t]); t = f - 1; }
    requests += ranges.length;
    const results = await Promise.all(ranges.map(([f, t]) => query(f, t)));
    let failed = null;
    for (let i = 0; i < results.length; i++) {
      if (results[i].e) { failed = { e: results[i].e, from: ranges[i][0], to: ranges[i][1] }; break; }
      const out = results[i].out, room = maxLogs - logs.length;
      if (out.length > room) {
        // the log cap falls inside this range: keep its newest logs (a node answers in block order) and cover only
        // from the oldest block kept
        const kept = room > 0 ? out.slice(out.length - room) : [];
        logs.push(...kept);
        let b = ranges[i][1] + 1;
        try { if (kept.length) b = Number(BigInt(kept[0]?.blockNumber)); } catch { /* a malformed block number: the range counts as not covered */ }
        oldest = Number.isSafeInteger(b) ? Math.min(Math.max(b, ranges[i][0]), ranges[i][1] + 1) : ranges[i][1] + 1;
        to = oldest - 1; calibrated = true;
        stop = `stopped after ${logs.length} logs (the log cap)`;
        break;
      }
      logs.push(...out);
      oldest = ranges[i][0]; to = ranges[i][0] - 1; retries = 0; calibrated = true;
      if (logs.length >= maxLogs) break;
    }
    if (stop) break;
    if (!failed) continue;
    const { e, from } = failed;
    {
      const c = classifyLogError(e);
      if (c.kind === 'address_required' && mode === 'open') {
        if (!filtered.length) { stop = 'this RPC refuses log queries without an address'; break; }
        mode = 'addresses';
        warnings.push(addressRequiredWarning ? addressRequiredWarning(filtered) : `this RPC refuses log queries without an address: scanned only ${filtered.length} address(es)`);
        continue;
      }
      if (c.kind === 'rate_limited' && retries < 2) { retries++; calibrated = false; await sleep(800 * retries); continue; }
      if ((c.kind === 'range' || c.kind === 'archive') && to - from + 1 > minChunk) {
        size = c.limit && c.limit < to - from + 1 ? Math.max(minChunk, c.limit) : Math.max(minChunk, Math.floor((to - from + 1) / 2));
        calibrated = false; // one at a time again until a range of the new size works
        continue;
      }
      if (c.kind === 'archive') { stop = `the RPC keeps no older logs (${msg(e)})`; break; }
      if (c.kind === 'rate_limited') { stop = `rate-limited by the RPC (${msg(e)})`; break; }
      // anything else: skip this range, say so, go on (three in a row: the RPC is not answering, stop)
      gaps.push({ from, to, error: msg(e) });
      to = from - 1; retries = 0;
      if (gaps.length >= 3 && gaps.slice(-3).every((g, i, a) => i === 0 || g.to === a[i - 1].from - 1)) { stop = `the RPC failed three ranges in a row (${msg(e)})`; break; }
    }
  }
  if (stop) warnings.push(`log scan incomplete: ${stop}; covered blocks ${oldest > latest ? 'none' : `${oldest}..${latest}`}`);
  for (const g of gaps.slice(0, 5)) warnings.push(`log scan skipped blocks ${g.from}..${g.to}: ${g.error}`);
  if (gaps.length > 5) warnings.push(`log scan skipped ${gaps.length - 5} more range(s)`);
  return { logs, warnings, requests, mode, gaps: gaps.length, oldest: oldest > latest ? null : oldest, complete: !stop && !gaps.length && oldest <= fromBlock };
}
