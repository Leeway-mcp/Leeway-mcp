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
//   S5 (1.13, approvals-hardening review I6) the clock catches up to within 30 s of the stamps of holds already lapsed
//      that way: they do not count again
//   S6 (1.13) no step of the wall clock after a hold was seen stamped ahead ends it before one real time to live: a step
//      forward to the stamps (the catch-up made by a correction) or part of the way keeps it counting, measured on the
//      monotonic clock; a step back after it was seen does not make it count longer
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
// A step of the clock moves `skew` only; time passing (pass) moves the monotonic clock (performance.now) with it, as a
// real wait does: a hold seen stamped ahead lapses on the monotonic clock (1.13)
const RealDate = Date, realNow = () => RealDate.now();
let skew = 0, mono = 0;
const realPerf = performance.now.bind(performance);
performance.now = () => realPerf() + mono;
const pass = (ms) => { skew += ms; mono += ms; };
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
  pass(20 * MIN);
  const b1 = agentBudget();
  check('S4.3 20 minutes later: the claim lapsed (its 10 minutes since the step was seen), the reservation and the sent one count ($5)', b1.spentTodayUsd === 5, JSON.stringify({ spent: b1.spentTodayUsd }));
  const fits = x402(4);
  const r = reserveSpend(fits, 4, Date.now());
  check("S4.4 ... so a $4 payment fits again and is reserved ($9)", fits.decision === "allow" && Boolean(r.claim), `${fits.decision} ${r.claim} ${(fits.reasons ?? []).join(" | ")}`);
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8'));
  check('S4.5 the next write of the claims file drops the lapsed claim stamped 10 days ahead', !file.claims.some((x) => x.id === claim.claim), JSON.stringify(file.claims.map((x) => ({ id: x.id, at: x.at - Date.now() }))));
  releaseClaim(r.claim);
  pass(2 * H - 20 * MIN);
  const b2 = agentBudget();
  check('S4.6 two hours after the step: the reservation lapsed too (its hour since the step was seen); the one marked sent still counts ($2)', b2.spentTodayUsd === 2, JSON.stringify({ spent: b2.spentTodayUsd }));
  const past = _stateAtForTest(base - 2 * H);
  check('S4.7 stateAt(two hours before the step): nothing in flight then', past.spentUsd === 0, JSON.stringify({ spent: past.spentUsd }));
  skew = base + 10 * DAY + 2 * H; // the clock steps forward past the stamped ends
  check('S4.8 past the stamped ends: nothing counts but the sent reservation, until it is recorded or released', agentBudget().spentTodayUsd <= 2, String(agentBudget().spentTodayUsd));
  skew = base;
  try { releaseReservation(sent.reservation); } catch { /* a sent one may refuse a release */ }
  releaseReservation(res.reservation);
  skew = 0;
}

/* ---------- S5 ---------- */
console.log('— S5 (I6): the clock catches up to the stamps of holds already lapsed one time to live after they were seen');
{
  const H = 60 * MIN;
  const t0 = realNow();
  const base = (DAY - (t0 % DAY) < 4 * H ? DAY - (t0 % DAY) + 12 * H : 0) + 30 * DAY; // clear of S1-S4, not near 00:00 UTC
  skew = base + 10 * DAY;
  const claim = reserveSpend(x402(4), 4, Date.now()); // 10 minutes
  const res = openReservation({ usd: 3, counterparty: 'catchup.example', protocol: 'mpp-charge', ttlMs: H });
  check('S5.1 made at the clock 10 days ahead: a $4 claim and a $3 reservation (left open)', Boolean(claim.claim) && Boolean(res.reservation));
  skew = base; // the clock steps back 10 days
  check('S5.2 at the step back both count ($7)', agentBudget().spentTodayUsd === 7, String(agentBudget().spentTodayUsd));
  pass(15 * MIN);
  check('S5.3 15 minutes later: the claim lapsed, the reservation counts ($3)', agentBudget().spentTodayUsd === 3, String(agentBudget().spentTodayUsd));
  pass(2 * H - 15 * MIN);
  check('S5.4 two hours after the step: both lapsed ($0)', agentBudget().spentTodayUsd === 0, String(agentBudget().spentTodayUsd));
  skew = base + 10 * DAY - 20_000; // the clock steps forward to 20 s before the stamps (within NEAR_CLOCK_MS)
  const b = agentBudget();
  check('S5.5 the clock 20 s before the stamps (within 30 s): neither counts again ($0; it was $7 before 1.13)', b.spentTodayUsd === 0 && x402(4).decision === 'allow', JSON.stringify({ spent: b.spentTodayUsd }));
  pass(20_000 + 5 * MIN);
  check('S5.6 5 minutes past the stamps, before their stamped ends: still $0', agentBudget().spentTodayUsd === 0, String(agentBudget().spentTodayUsd));
  skew = base; // and back again: a hold this process lapsed stays lapsed
  check('S5.7 a step back again: still $0 (lapsed holds do not come back)', agentBudget().spentTodayUsd === 0, String(agentBudget().spentTodayUsd));
  skew = base + 10 * DAY + 2 * H;
  try { releaseReservation(res.reservation); } catch { /* lapsed */ }
}

/* ---------- S6 ---------- */
console.log('— S6: steps of the wall clock after a hold was seen stamped ahead never end it before one real time to live');
{
  const H = 60 * MIN;
  const t0 = realNow();
  const base = (DAY - (t0 % DAY) < 4 * H ? DAY - (t0 % DAY) + 12 * H : 0) + 60 * DAY;
  // S6a: holds made on a correct clock; the clock steps back 10 days (they are seen ahead), then a correction steps it
  // forward again to 1 minute after they were made (the catch-up comes as a step, not as time passing)
  skew = base;
  const claim = reserveSpend(x402(4), 4, Date.now()); // 10 minutes
  const res = openReservation({ usd: 3, counterparty: 'step-fwd.example', protocol: 'mpp-charge', ttlMs: H });
  skew = base - 10 * DAY;
  check('S6.1 the clock steps back 10 days: both count, seen stamped ahead ($7)', agentBudget().spentTodayUsd === 7, String(agentBudget().spentTodayUsd));
  pass(MIN);
  skew = base + MIN; // the correction: the wall clock is right again, 1 minute after the holds were made
  const b1 = agentBudget();
  check('S6.2 corrected forward to 1 minute after they were made: both still count ($7; a wall-clock `seen` would have ended both)', b1.spentTodayUsd === 7 && x402(4).decision !== 'allow', JSON.stringify({ spent: b1.spentTodayUsd }));
  pass(10 * MIN);
  check('S6.3 11 minutes after they were made: the claim lapsed (10 minutes), the reservation counts ($3)', agentBudget().spentTodayUsd === 3, String(agentBudget().spentTodayUsd));
  pass(H);
  check('S6.4 past the reservation\'s hour: $0', agentBudget().spentTodayUsd === 0, String(agentBudget().spentTodayUsd));
  try { releaseReservation(res.reservation); } catch { /* lapsed */ }
  void claim;
  // S6b: holds made 10 days ahead, seen after the step back, then the clock steps forward part of the way (5 days: still
  // ahead of the stamps), then back again
  const base2 = base + 10 * DAY;
  skew = base2 + 10 * DAY;
  const c2 = reserveSpend(x402(4), 4, Date.now());
  const r2 = openReservation({ usd: 3, counterparty: 'step-part.example', protocol: 'mpp-charge', ttlMs: H });
  skew = base2;
  check('S6.5 a hold pair made 10 days ahead, seen after the step back ($7)', agentBudget().spentTodayUsd === 7, String(agentBudget().spentTodayUsd));
  pass(MIN);
  skew = base2 + 5 * DAY; // a step forward of 5 days, 1 minute after they were seen
  check('S6.6 a step forward of 5 days 1 minute after they were seen: both still count ($7; before 1.13 both ended here)', agentBudget().spentTodayUsd === 7, String(agentBudget().spentTodayUsd));
  skew = base2 - 3 * DAY; // a step back of 8 days
  pass(10 * MIN);
  check('S6.7 a step back, then 10 more minutes: the claim lapsed (11 minutes since it was seen), the reservation counts ($3)', agentBudget().spentTodayUsd === 3, String(agentBudget().spentTodayUsd));
  pass(H);
  check('S6.8 an hour later: $0, the step back did not make them count longer', agentBudget().spentTodayUsd === 0, String(agentBudget().spentTodayUsd));
  void c2;
  skew = base2 + 10 * DAY + 2 * H;
  try { releaseReservation(r2.reservation); } catch { /* lapsed */ }
  skew = 0;
}

const v = P.verifyLedger();
check('S3 the ledger verifies', v.ok, JSON.stringify(v).slice(0, 200));
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed} passed)` : `\nall ${passed} passed`);
process.exit(failed ? 1 : 0);
