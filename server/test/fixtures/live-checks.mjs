// Test helper: checks that need public APIs or RPCs (Base Sepolia reads, price feeds, a public bundler; no real funds).
// On a developer machine, a live check that fails because of the network (unreachable, timed out, rate limited) is
// reported as skipped with the reason, so an offline run says what it could not check instead of failing on it.
// CI never gets weaker: with CI=true or GITHUB_ACTIONS=true (or LEEWAY_LIVE_TESTS=1) every live check counts, and a
// network failure is a failure, printed with the host and the error (and a ::error annotation on GitHub Actions).
// A failure with no sign of the network always fails, unless the network was already seen failing in that section
// (a probe at its start, or an earlier check's error): the checks after a failed read depend on it.
import fs from 'node:fs';
import { makeMasker } from '../../scripts/ci-annotations.mjs';

export const LIVE_STRICT = process.env.LEEWAY_LIVE_TESTS === '1' || process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
export const NETWORK_ERROR = /fetch failed|HTTP request failed|request timed out|operation was aborted due to timeout|TimeoutError|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+|socket hang up|other side closed|(?:status|HTTP|answered|responded) (?:429|50[234])\b|too many requests|rate.?limit(?:ed)?\b|SIMULATION_UNAVAILABLE/i;
export const networkReason = (...texts) => {
  for (const t of texts) {
    const m = String(t ?? '').match(NETWORK_ERROR);
    if (m) return m[0];
  }
  return null;
};
// what goes in a ::error line is masked like the runner's annotations (environment values, token shapes)
let masker = null;
const annotation = (s) => (masker ??= makeMasker(process.env))(String(s)).replace(/[\r\n%]/g, ' ').slice(0, 300);
// the runner (scripts/run-tests.mjs) passes a file per step in LIVE_CHECKS_REPORT: one JSON line per section with skips,
// so its last line can count them across suites
const report = (entry) => {
  const f = process.env.LIVE_CHECKS_REPORT;
  if (!f) return;
  try { fs.appendFileSync(f, `${JSON.stringify(entry)}\n`); } catch { /* the count is a summary; the suite's own lines say it too */ }
};

// liveSection(check, label): check(name, cond, extra) for the live part of a suite, where `check` is the suite's own.
//   await live.probe(url[, { rpc: true }]) at the start: an unreachable host marks the section down up front
//   live.down(reason) marks it down from a caught error; live.summary() prints what was skipped or failed on network
export const liveSection = (check, label) => {
  let down = null;
  let skipped = 0;
  let netFailed = 0;
  const live = (name, cond, extra = '') => {
    if (cond) return check(name, cond, extra);
    const seen = networkReason(extra);
    const reason = down || seen;
    if (!reason) return check(name, cond, extra);
    if (!down) down = seen;
    if (LIVE_STRICT) {
      netFailed++;
      check(name, cond, extra);
      console.log(`  ↳ failed on network: ${reason}`);
      if (process.env.GITHUB_ACTIONS === 'true' && netFailed <= 3) console.log(`::error title=live check failed on network (${annotation(label).replace(/[:,]/g, ' ')})::${annotation(`${name}: ${reason}${extra ? ` · ${String(extra).slice(0, 120)}` : ''}`)}`);
      return undefined;
    }
    skipped++;
    console.log(`– ${name} skipped (network: ${reason})${extra ? `  · ${String(extra).slice(0, 160)}` : ''}`);
    return undefined;
  };
  live.isDown = () => down;
  live.down = (reason) => { if (!down) down = String(reason).slice(0, 120); };
  live.probe = async (url, { rpc = false, timeoutMs = 8000 } = {}) => {
    const host = new URL(url).host;
    try {
      const r = await fetch(url, rpc
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(timeoutMs) }
        : { signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 429 || r.status >= 500) live.down(`${host} answered ${r.status}`);
    } catch (e) {
      live.down(`${host}: ${e.cause?.code || e.name || e.message}`);
    }
    return down;
  };
  live.summary = () => {
    if (netFailed) console.log(`✕ ${netFailed} live check(s) in ${label} failed on network (${down}); counted (CI or LEEWAY_LIVE_TESTS=1)`);
    if (netFailed > 3 && process.env.GITHUB_ACTIONS === 'true') console.log(`::error title=live checks failed on network (${annotation(label).replace(/[:,]/g, ' ')})::${netFailed} live check(s) failed on network: ${annotation(down)}`);
    if (!skipped) return;
    report({ label, skipped, reason: String(down).slice(0, 120) });
    console.log(`– ${skipped} live check(s) in ${label} skipped: network (${down}). Outside CI only; LEEWAY_LIVE_TESTS=1 counts them as failures.`);
  };
  return live;
};
