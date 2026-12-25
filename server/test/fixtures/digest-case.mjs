// Test helper (test/digest.js): composes and renders the weekly digest in this process, from the ledger the environment
// names, and prints {digest, html, keyboard} as one JSON line. DIGEST_END (ISO) is the send day; DIGEST_NOW the clock;
// DIGEST_SKIPPED the key of a week before with no message recorded as sent (previousWeekGap); DIGEST_RADAR=1 adds the
// rules the spend radar itself raised over the week (radar.js detect).
const D = await import('../../src/digest.js');
const end = Date.parse(process.env.DIGEST_END);
const now = process.env.DIGEST_NOW ? Date.parse(process.env.DIGEST_NOW) : end;
const skipped = process.env.DIGEST_SKIPPED ? { key: process.env.DIGEST_SKIPPED } : null;
const d = D.composeDigest({ end, now, stopNow: null, owner: null, version: '9.9.9-test', skipped });
const r = D.renderDigest(d, { privateChat: true });
let radarRules;
if (process.env.DIGEST_RADAR === '1') {
  const { detect, radarConfig } = await import('../../src/radar.js');
  const { ledgerSnapshot, policy } = await import('../../src/policy.js');
  const wk = D.weekEndingAt(end);
  radarRules = [...new Set(detect({ now: wk.to - 1, hours: 7 * 24, cfg: radarConfig, snapshot: ledgerSnapshot(), limits: policy }).map((a) => a.rule))].sort();
}
console.log(JSON.stringify({ digest: d, html: r.html, keyboard: r.keyboard, ...(radarRules && { radarRules }) }));
