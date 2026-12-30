// The Lab's labelled sample: two weeks of a small team's agents, written to a ledger by leeway-mcp's own code (the
// bundled engine, engine/ledger-script.js: the executor's way of recording), under a stated policy. The merchants are
// fictional (.example, RFC 2606) and so are the addresses; the ledger and its hash chain are real Leeway output.
import { createEngine } from '../../engine/leeway-engine.js';
import { labEnv } from '../../engine/replay-engine.js';
import { runScript } from '../../engine/ledger-script.js';
import { SAMPLE_WORLD as W, limitsLine } from '../../core/sample-world.js';
// a small seeded generator (the parity tests' own), so the sample is the same ledger for the same day
function rng(seed) {
  let h = 0x811c9dc5;
  for (const ch of String(seed)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// the policy is the one sample world's (core/sample-world.js, review 18ba F8): the Console preview, Home and the sample
// passport show the same limits
export const SAMPLE_POLICY = Object.freeze({ env: Object.freeze({ LEEWAY_PER_TX_LIMIT_USD: String(W.perPaymentUsd), LEEWAY_DAILY_LIMIT_USD: String(W.dailyLimitUsd), LEEWAY_MICRO_ALLOWANCE_USD: String(W.microAllowanceUsd), LEEWAY_REQUIRE_APPROVAL: 'false' }), policyText: '', label: `Sample policy: ${limitsLine()}` });
/** A first draft to try on the sample: tighter limits and a denylisted host. */
export const SAMPLE_DRAFT = Object.freeze({ env: Object.freeze({ LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_DENYLIST: W.merchants.promo }), policyText: '' });
// throwaway pay-to addresses that look like addresses (not 0x1111…1111 or 0x5a5a…5a5a)
const PAY = { [W.merchants.apiData]: '0x9b41e7d2c05a3f86b1e4d9a27c60f3b85d1ae429', [W.merchants.data]: '0x9b41e7d2c05a3f86b1e4d9a27c60f3b85d1ae429', [W.merchants.news]: '0x2c7e5a90d4b13f68e0a9c5d27b41f8e36a0d5c91', [W.merchants.promo]: '0x6e03b8f1a5c94d27e8b0f36a1d5c29e74b8a0f63', [W.merchants.maps]: '0xd58a2f0c7e19b46a3d8e05c1f72b9a64e3c0d817' };
const VENDOR = W.contractor.address;

/** The sample's script: 14 UTC days ending on the day of `now`. */
export function sampleOps(now) {
  const r = rng('policy-lab-sample');
  const one = (xs) => xs[Math.floor(r() * xs.length)];
  const end = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  const ops = [];
  for (let d = 13; d >= 0; d--) {
    let t = end - d * 86_400_000 + (7 + Math.floor(r() * 3)) * 3_600_000;
    ops.push({ op: 'clock', t });
    const busy = d === 6 || d === 2; // two heavy days
    const n = busy ? 14 : 5 + Math.floor(r() * 5);
    if (d === 9) ops.push({ op: 'session', merchants: [`*.${W.merchants.data}`], budgetUsd: 12, perPaymentUsd: 3, hours: 6 });
    for (let k = 0; k < n; k++) {
      t += one([4, 9, 15, 26, 41, 70]) * 60_000;
      if (t > now - 30 * 60_000) break;
      ops.push({ op: 'clock', t });
      const x = r();
      if (x < 0.42) ops.push({ op: 'x402', usd: one([0.25, 0.4, 0.5, 1.5, 2, 3]), host: W.merchants.apiData, payTo: PAY[W.merchants.apiData], chain: 'base', owner: 'approve' });
      else if (x < 0.62) ops.push({ op: 'x402', usd: one([3, 4, 6, 7.5, 8]), host: W.merchants.news, payTo: PAY[W.merchants.news], chain: 'base', owner: 'approve' });
      else if (x < 0.72) ops.push({ op: 'x402', usd: one([1, 2, 4]), host: W.merchants.promo, payTo: PAY[W.merchants.promo], chain: 'base', owner: 'approve' });
      else if (x < 0.84) ops.push({ op: 'x402', usd: one([2.5, 5, 9]), host: W.merchants.maps, payTo: PAY[W.merchants.maps], chain: one(['base', 'arbitrum']), owner: 'approve' });
      else if (x < 0.92) ops.push({ op: 'x402', usd: one([12, 18, 25]), host: W.merchants.data, payTo: PAY[W.merchants.data], chain: 'base', owner: one(['approve', 'approve', 'deny']), decideAfter: one([3, 11, 40]) * 60_000 });
      else ops.push({ op: 'tx', usd: one([6, 9.5, 14]), to: VENDOR, chain: 'base', owner: 'approve', decideAfter: 7 * 60_000 });
    }
  }
  return ops;
}

/** -> { text (ledger.jsonl), policy: SAMPLE_POLICY, draft: SAMPLE_DRAFT, label } */
export function sampleLedger({ now = Date.now() } = {}) {
  const e = createEngine({ env: labEnv({ env: SAMPLE_POLICY.env }), now, seed: 'policy-lab-sample' });
  const ops = sampleOps(now);
  e.clock.t = ops[0].t;
  runScript({ P: e.policy, A: e.approvals, setNow: (t) => { e.clock.t = t; }, now: () => e.clock.t }, ops);
  const file = e.policy.ledgerPaths().log;
  const text = e.fs.existsSync(file) ? e.fs.readFileSync(file, 'utf8') : '';
  return { text, policy: SAMPLE_POLICY, draft: SAMPLE_DRAFT, label: 'Sample ledger (fictional merchants)' };
}
