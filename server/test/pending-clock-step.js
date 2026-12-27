// In-flight spends after a backwards step of the clock (1.12, from the r1-unrecorded-spend midnight report): a hold (a
// claim reserved right before signing, or an authorized-maximum reservation in the ledger) stamped later than the clock
// reads now was made before the clock stepped back (a manual change, a large NTP correction). A decision about now counts
// it, whatever its stamp, so the step frees no budget until the clock catches up; a question about a time well before the
// clock (stateAt(t) for a replay or another day) still counts only what was in flight at or before t.
//   S1 a claim and a ledger reservation stamped 5 minutes ahead, then the clock steps back: the budget views, evaluate
//      and reserveSpend count them; the last hour counts them; stateAt two hours earlier does not
//   S2 the same across 00:00 UTC: holds stamped on the next UTC day count in today's totals after the step back
//   S4 a large step (10 days) with the holds left open by a process that stopped: they count one time to live after the
//      step is seen, not for the whole step (1.12 review F3); a reservation marked sent keeps counting
// Offline; every file under a temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-clock-step-'));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER ?? 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_RESERVATION_TTL_SECONDS: '3600',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID']) delete process.env[k];
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k === 'LEEWAY_UNATTENDED' || k === 'LEEWAY_BREAKER') delete process.env[k];

// fake clock: real time plus a skew that the test moves (Date.now and new Date() both follow it, as the ledger stamps with either)
const RealDate = Date, realNow = () => RealDate.now();
let skew = 0;
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(realNow() + skew); }
  static now() { return realNow() + skew; }
  static [Symbol.hasInstance](x) { return x instanceof RealDate; }
};

const P = await import('../src/policy.js');
const { evaluate, reserveSpend, releaseClaim, openReservation, releaseReservation, agentBudget, report, _stateAtForTest } = P;

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const x402 = (usd, host = 'shop.example') => evaluate({ valueUsd: usd, merchant: host, x402: true, x402Host: host });
const MIN = 60_000, DAY = 86_400_000;

/* ---------- S1 ---------- */
console.log('— S1: holds stamped 5 minutes ahead, then the clock steps back');
{
  // a run that would cross 00:00 UTC in its 5 minutes ahead starts at 12:00 of the next day instead (S2 is the midnight case)
  const t0 = realNow();
  if (DAY - (t0 % DAY) < 20 * MIN) skew = DAY - (t0 % DAY) + 12 * 60 * MIN;
  const base = skew;
  skew = base + 5 * MIN;
  const claim = reserveSpend(x402(4), 4, Date.now());
  const res = openReservation({ usd: 3, counterparty: 'ahead.example', protocol: 'mpp-charge', ttlMs: 60 * MIN });
  check('S1.1 a claim of $4 and a reservation of $3 are made at the clock 5 minutes ahead', Boolean(claim.claim) && Boolean(res.reservation), JSON.stringify({ claim: claim.claim, res: res.reservation }));
  skew = base; // the clock steps back 5 minutes
  const b = agentBudget();
  check('S1.2 after the step back, the budget counts both holds ($7 of $10 in use)', b.spentTodayUsd === 7 && b.remainingTodayUsd === 3, JSON.stringify({ spent: b.spentTodayUsd, left: b.remainingTodayUsd }));
  const r = report();
  check('S1.3 the spending report counts them too', r.spentUsd === 7 || r.spentTodayUsd === 7, JSON.stringify({ spentUsd: r.spentUsd, spentTodayUsd: r.spentTodayUsd }));
  const e = x402(4);
  check('S1.4 evaluate: a $4 payment no longer fits the day ($7 in flight + $4 > $10): not allowed', e.decision !== 'allow', `${e.decision} ${(e.reasons ?? []).join(' | ').slice(0, 160)}`);
  const fits = x402(2);
  const r2 = reserveSpend(fits, 2, Date.now());
  check('S1.5 reserveSpend: $2 still fits and is reserved ($9 of $10)', fits.decision === 'allow' && Boolean(r2.claim), `${fits.decision} ${r2.claim}`);
  const r3 = reserveSpend(x402(0.9), 1.5, Date.now());
  check('S1.6 reserveSpend: $1.50 more does not ($10.50 > $10)', !r3.claim, JSON.stringify(r3.policy?.reasons ?? []).slice(0, 160));
  const now = _stateAtForTest(Date.now());
  check('S1.7 stateAt(now): $9 in flight, 3 transactions in the last hour (the holds stamped ahead count as made now)', now.spentUsd === 9 && now.lastHour.transactions === 3, JSON.stringify({ spent: now.spentUsd, lastHour: now.lastHour }));
  const earlier = _stateAtForTest(Date.now() - 2 * 60 * MIN);
  check('S1.8 stateAt(two hours earlier): none of them (nothing was in flight then)', earlier.spentUsd === 0 && earlier.lastHour.transactions === 0, JSON.stringify({ spent: earlier.spentUsd, lastHour: earlier.lastHour }));
  releaseClaim(r2.claim);
  skew = base + 5 * MIN;
  const caught = _stateAtForTest(Date.now());
  check('S1.9 once the clock catches up: the two holds made ahead, $7, counted once', caught.spentUsd === 7 && caught.lastHour.transactions === 2, JSON.stringify({ spent: caught.spentUsd, lastHour: caught.lastHour }));
  skew = base;
  releaseClaim(claim.claim); releaseReservation(res.reservation);
  check('S1.10 released: nothing in flight', agentBudget().spentTodayUsd === 0, String(agentBudget().spentTodayUsd));
}

/* ---------- S2 ---------- */
console.log('— S2: holds stamped after 00:00 UTC, then the clock steps back before it');
{
  const t0 = realNow();
  const nextMidnight = t0 - (t0 % DAY) + 2 * DAY; // two days ahead: no S1 entry is on either side of it
  skew = nextMidnight + 5 * MIN - t0;
  const claim = reserveSpend(x402(4), 4, Date.now());
  const res = openReservation({ usd: 3, counterparty: 'midnight.example', protocol: 'mpp-charge', ttlMs: 60 * MIN });
  const dayAfter = new Date().toISOString().slice(0, 10);
  skew = nextMidnight - 3 * MIN - t0; // 23:57 UTC of the day before
  const b = agentBudget();
  check('S2.1 the holds are stamped on the next UTC day', Boolean(claim.claim) && Boolean(res.reservation) && dayAfter > new Date().toISOString().slice(0, 10), `${dayAfter} vs ${new Date().toISOString()}`);
  check('S2.2 at 23:57 after the step back, today counts both ($7 of $10)', b.spentTodayUsd === 7, JSON.stringify({ spent: b.spentTodayUsd, day: b.day }));
  const e = x402(4);
  check('S2.3 evaluate: a $4 payment does not fit today', e.decision !== 'allow', e.decision);
  releaseClaim(claim.claim); releaseReservation(res.reservation);
}

/* ---------- S4 ---------- */
console.log('— S4: a large step back (10 days), the holds left open by a process that stopped');
{
  const H = 60 * MIN;
  const t0 = realNow();
  const base = (DAY - (t0 % DAY) < 4 * H ? DAY - (t0 % DAY) + 12 * H : 0) + 4 * DAY; // clear of S1-S2, not near 00:00 UTC
  skew = base + 10 * DAY;
  const claim = reserveSpend(x402(4), 4, Date.now()); // a claim lives 10 minutes
  const res = openReservation({ usd: 3, counterparty: 'far.example', protocol: 'mpp-charge', ttlMs: H });
  const sent = openReservation({ usd: 2, counterparty: 'far-sent.example', protocol: 'mpp-charge', ttlMs: H });
  P.markSent({ valueUsd: 2, counterparty: 'far-sent.example', claim: sent.reservation });
  check('S4.1 made at the clock 10 days ahead: a $4 claim, a $3 reservation, and a $2 one marked sent (never released)', Boolean(claim.claim) && Boolean(res.reservation) && Boolean(sent.reservation), JSON.stringify({ c: claim.claim, r: res.reservation, s: sent.reservation }));
  skew = base; // the clock steps back 10 days
  const b0 = agentBudget();
  check('S4.2 at the step: all three count ($9 of $10), a $4 payment does not fit', b0.spentTodayUsd === 9 && x402(4).decision !== 'allow', JSON.stringify({ spent: b0.spentTodayUsd }));
  skew = base + 20 * MIN;
  const b1 = agentBudget();
  check('S4.3 20 minutes later: the claim lapsed (its 10 minutes since the step was seen), the reservation and the sent one count ($5)', b1.spentTodayUsd === 5, JSON.stringify({ spent: b1.spentTodayUsd }));
  const fits = x402(4);
  const r = reserveSpend(fits, 4, Date.now());
  check("S4.4 ... so a $4 payment fits again and is reserved ($9)", fits.decision === "allow" && Boolean(r.claim), `${fits.decision} ${r.claim} ${(fits.reasons ?? []).join(" | ")}`);
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8'));
  check('S4.5 the next write of the claims file drops the lapsed claim stamped 10 days ahead', !file.claims.some((x) => x.id === claim.claim), JSON.stringify(file.claims.map((x) => ({ id: x.id, at: x.at - Date.now() }))));
  releaseClaim(r.claim);
  skew = base + 2 * H;
  const b2 = agentBudget();
  check('S4.6 two hours after the step: the reservation lapsed too (its hour since the step was seen); the one marked sent still counts ($2)', b2.spentTodayUsd === 2, JSON.stringify({ spent: b2.spentTodayUsd }));
  const past = _stateAtForTest(base - 2 * H);
  check('S4.7 stateAt(two hours before the step): nothing in flight then', past.spentUsd === 0, JSON.stringify({ spent: past.spentUsd }));
  skew = base + 10 * DAY + 2 * H;
  check('S4.8 past the stamped ends: nothing counts but the sent reservation, until it is recorded or released', agentBudget().spentTodayUsd <= 2, String(agentBudget().spentTodayUsd));
  skew = base;
  try { releaseReservation(sent.reservation); } catch { /* a sent one may refuse a release */ }
  releaseReservation(res.reservation);
  skew = 0;
}

const v = P.verifyLedger();
check('S3 the ledger verifies', v.ok, JSON.stringify(v).slice(0, 200));
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed} passed)` : `\nall ${passed} passed`);
process.exit(failed ? 1 : 0);
