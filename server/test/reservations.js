// Authorized-maximum reservations (docs/design/authorized-max-budget.md): the ledger holds what a signed authorization
// can still take (x402 upto, an MPP charge, a cumulative voucher channel) until it settles or is released.
//   - math: reserve counts the maximum at once; a final settlement records the actual amount and releases the rest; a
//     failure releases all of it; cumulative vouchers settle increments and are refused above the maximum or below
//     what already settled; a closed or expired reservation takes no voucher
//   - TTL: an expired reservation stops counting and the next reservation write records it as released (expired)
//   - restart recovery: a reservation opened by one process is counted by a fresh process (read back from the ledger)
//   - concurrency: two processes race for the last $1 of the daily limit, several rounds: exactly one reserves each time
//   - budget sessions: a reservation under a session holds the maximum of the session's room, settlement gives the rest back
//   - the ledger verifies, the export lists reservation rows, my_budget / spending_report show spent and at risk
// Offline; every file under a temp folder.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-reserve-'));
const log = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER ?? 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: 'r1.example=1,r2.example=1,r3.example=1', LEEWAY_RESERVATION_TTL_SECONDS: '600',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENT_ID']) delete process.env[k];

const P = await import('../src/policy.js');
const { evaluate, reserveSpend, record, releaseClaim, openReservation, releaseReservation, settleVoucher, reservationsView, reservationState, agentBudget, report, verifyLedger, verifyLedgerFull, createSession, listSessions, isReservationId } = P;
const { buildExport, toCsv } = await import('../src/ledgerexport.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const near = (a, b) => Math.abs(a - b) < 1e-9;
const entries = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spent = () => report().spentUsd;
const atRisk = () => reservationsView().atRiskUsd;
const x402 = (usd, host = 'shop.example') => evaluate({ valueUsd: usd, merchant: host, x402: true, x402Host: host });
const UPTO = { reservation: { protocol: 'x402-upto', meta: { tool: 'x402', chain: 'base-sepolia', urlKey: '0123456789abcdef', payTo: '0x' + '1'.repeat(40) } } };

/* ================= reserve -> settle (final) ================= */
{
  const p = x402(0.6);
  check('setup: a $0.60 x402 payment is allowed', p.decision === 'allow', JSON.stringify(p.reasons));
  const r = reserveSpend(p, 0.6, Date.now(), UPTO);
  check('reserve: a reservation id (R + 16 hex) comes back as the claim', isReservationId(r.claim) && r.reservation?.usd === 0.6, JSON.stringify(r));
  const opened = entries().at(-1);
  check('reserve: one reservation_opened entry in the ledger, with the maximum, its expiry, protocol and metadata', opened.kind === 'reservation_opened' && opened.reservation === r.claim && opened.usd === 0.6 && opened.protocol === 'x402-upto' && opened.counterparty === 'shop.example' && opened.tool === 'x402' && opened.urlKey === '0123456789abcdef' && Date.parse(opened.until) > Date.now() + 9 * 60_000, JSON.stringify(opened));
  check('reserve: the maximum counts at once (daily total, at risk), nothing settled yet', near(spent(), 0.6) && near(atRisk(), 0.6) && agentBudget().settledTodayUsd === 0 && near(agentBudget().atRiskUsd, 0.6));
  check('reserve: the remaining daily budget is what is left after the maximum', near(x402(1).remainingTodayUsd, 9.4), x402(1).remainingTodayUsd);
  const e = record({ valueUsd: 0.2, counterparty: 'shop.example', memo: 'x402 upto shop.example settled', claim: r.claim, policy: p, meta: { tool: 'x402', chain: 'base-sepolia' } });
  check('settle: the spend entry carries the reservation and is final', e.reservation === r.claim && e.reservationFinal === true && e.valueUsd === 0.2 && !e.kind, JSON.stringify(e));
  const st = reservationState(r.claim);
  check('settle: the reservation is closed (settled), $0.20 settled of $0.60', st.closed?.reason === 'settled' && near(st.settledUsd, 0.2) && st.open === false, JSON.stringify(st));
  check('settle: the rest of the maximum is released: spent $0.20, nothing at risk', near(spent(), 0.2) && atRisk() === 0 && near(agentBudget().settledTodayUsd, 0.2));
  check('releasing a settled reservation does nothing', releaseClaim(r.claim) === false && releaseReservation(r.claim) === false && near(spent(), 0.2));
}

/* ================= reserve -> failure: full release ================= */
{
  const r = reserveSpend(x402(0.9), 0.9, Date.now(), UPTO);
  check('a second reservation holds $0.90', near(spent(), 1.1) && near(atRisk(), 0.9));
  check('releaseClaim on a reservation releases all of it (reason failed)', releaseClaim(r.claim) === true && near(spent(), 0.2) && atRisk() === 0);
  const rel = entries().at(-1);
  check('the release is a reservation_released entry with the released amount', rel.kind === 'reservation_released' && rel.reservation === r.claim && rel.usd === 0.9 && rel.reason === 'failed', JSON.stringify(rel));
  check('a released reservation is never released twice', releaseClaim(r.claim) === false);
}

/* ================= cumulative vouchers ================= */
{
  const o = openReservation({ usd: 2, counterparty: 'chan.example', protocol: 'voucher' });
  check('openReservation (no claim): $2 held', isReservationId(o.reservation) && near(atRisk(), 2) && near(spent(), 2.2));
  const v1 = settleVoucher(o.reservation, 0.5, { memo: 'voucher 1' });
  check('voucher total $0.50: $0.50 settled (a spend entry, not final), $1.50 still at risk', v1.ok && near(v1.deltaUsd, 0.5) && v1.entry.reservationFinal === false && near(atRisk(), 1.5) && near(spent(), 2.2), JSON.stringify(v1));
  const v2 = settleVoucher(o.reservation, 1.25);
  check('voucher total $1.25: only the increase ($0.75) is recorded', v2.ok && near(v2.deltaUsd, 0.75) && near(v2.settledUsd, 1.25) && near(atRisk(), 0.75), JSON.stringify(v2));
  const before = entries().length;
  const over = settleVoucher(o.reservation, 2.01);
  check('a voucher total above the reserved maximum is refused, nothing recorded', !over.ok && /above the reserved maximum \$2/.test(over.refused) && entries().length === before, JSON.stringify(over));
  const back = settleVoucher(o.reservation, 1);
  check('a voucher total below what already settled is refused (vouchers only grow)', !back.ok && /only grow/.test(back.refused) && entries().length === before, JSON.stringify(back));
  const full = settleVoucher(o.reservation, 2);
  check('a voucher up to exactly the maximum passes', full.ok && near(full.leftUsd, 0) && atRisk() === 0 && near(spent(), 2.2));
  check('closing the channel releases nothing more and closes it', releaseReservation(o.reservation, 'closed') === true && reservationState(o.reservation).closed?.reason === 'closed');
  const late = settleVoucher(o.reservation, 2);
  check('a closed reservation takes no voucher', !late.ok && /is closed/.test(late.refused), JSON.stringify(late));
  const o2 = openReservation({ usd: 1, counterparty: 'chan.example', protocol: 'voucher' });
  settleVoucher(o2.reservation, 0.4);
  check('release of a partly drawn reservation: the $0.60 not drawn is released', releaseReservation(o2.reservation, 'closed') && entries().at(-1).usd === 0.6 && atRisk() === 0 && near(spent(), 2.6));
}

/* ================= TTL expiry ================= */
{
  const old = Date.now() - 2 * 3600_000;
  const o = openReservation({ usd: 3, counterparty: 'slow.example', protocol: 'x402-upto', now: old });
  const st = reservationState(o.reservation);
  check('a reservation opened two hours ago with a 10 min TTL is expired: it counts for nothing', st && st.open === false && st.closed === null && atRisk() === 0 && near(spent(), 2.6), JSON.stringify(st));
  check('an expired reservation takes no voucher', /expired/.test(settleVoucher(o.reservation, 1).refused ?? ''));
  const fresh = openReservation({ usd: 0.1, counterparty: 'shop.example', protocol: 'x402-upto' });
  const swept = entries().find((x) => x.kind === 'reservation_released' && x.reservation === o.reservation);
  check('the next reservation write records it as released, reason expired, with what it held', swept?.reason === 'expired' && swept.usd === 3 && reservationState(o.reservation).closed?.reason === 'expired', JSON.stringify(swept));
  releaseReservation(fresh.reservation);
  const long = openReservation({ usd: 0.1, counterparty: 'shop.example', protocol: 'x402-upto', ttlMs: 1 });
  check('a TTL asked below the configured one is raised to it (never shorter than LEEWAY_RESERVATION_TTL_SECONDS)', Date.parse(long.until) - Date.now() > 9 * 60_000, long.until);
  releaseReservation(long.reservation);
}

/* ================= budget sessions ================= */
{
  // $6 is above the $5 per-payment limit: the session is what lets it through
  const s = createSession({ merchants: ['sess.example'], budgetUsd: 8, perPaymentUsd: 7, hours: 1 });
  const p = x402(6, 'sess.example');
  check('setup: the session covers a $6 payment (above the per-payment limit)', p.session === s.id, JSON.stringify(p));
  const r = reserveSpend(p, 6, Date.now(), UPTO);
  const left = () => listSessions().find((x) => x.id === s.id).remainingUsd;
  check('a reservation under the session holds $6 of its $8 room', r.session === s.id && near(left(), 2) && reservationsView().items.find((x) => x.id === r.claim)?.session === s.id, left());
  check('while it is open, a second $6 payment is not covered by the session', x402(6, 'sess.example').session !== s.id);
  record({ valueUsd: 2.5, counterparty: 'sess.example', memo: 'settled', claim: r.claim, session: r.session, policy: p });
  check('settled at $2.50: the session has $5.50 left, and the $6 payment fits it again', near(left(), 5.5) && x402(5, 'sess.example').session === s.id, left());
}

/* ================= restart recovery: another process opens, a fresh process counts ================= */
const policyUrl = pathToFileURL(path.resolve('src/policy.js')).href;
const child = (script, args = []) => new Promise((ok, bad) => {
  const c = spawn(process.execPath, ['--input-type=module', '-e', script, policyUrl, ...args], { env: process.env });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => { try { ok(JSON.parse(out.trim().split('\n').at(-1))); } catch { bad(new Error(`child exited ${code}: ${err || out}`)); } });
});
{
  const opened = await child(`const p = await import(process.argv[1]); const r = p.openReservation({ usd: 1.5, counterparty: 'boot.example', protocol: 'mpp-charge' }); console.log(JSON.stringify(r));`);
  check('a child process opened a $1.50 reservation and exited', isReservationId(opened.reservation));
  const seen = await child(`const p = await import(process.argv[1]); console.log(JSON.stringify({ v: p.reservationsView(), b: p.agentBudget() }));`);
  check('a fresh process (a restart) reads it back from the ledger: $1.50 at risk, counted in spentTodayUsd', seen.v.open === 1 && near(seen.v.atRiskUsd, 1.5) && seen.v.items[0].id === opened.reservation && near(seen.b.atRiskUsd, 1.5) && near(seen.b.spentTodayUsd, seen.b.settledTodayUsd + 1.5), JSON.stringify(seen));
  check('this process counts it too', near(atRisk(), 1.5));
  releaseReservation(opened.reservation);
}

/* ================= two processes race for the last $1 of a cap (counterparty budgets, then the daily limit) ================= */
{
  // the barrier is explicit (Linux and Windows full runs under load, f7aab19c): each child evaluates, says READY and
  // waits; once both are ready the parent releases them together, so both decisions come before either reservation,
  // however long the imports take. No fixed delay.
  const racer = `
const [url, host] = process.argv.slice(1);
const p = await import(url);
const prior = p.evaluate({ valueUsd: 1, merchant: host, x402: true, x402Host: host });
process.stdout.write('READY\\n');
await new Promise((go) => process.stdin.once('data', go));
const r = p.reserveSpend(prior, 1, Date.now(), { reservation: { protocol: 'x402-upto' } });
console.log(JSON.stringify({ prior: prior.decision, claim: r.claim ?? null, decision: r.policy?.decision }));
process.exit(0);`;
  const racerChild = (host) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', racer, policyUrl, host], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', readyOk;
    const ready = new Promise((ok) => { readyOk = ok; });
    c.stdout.on('data', (d) => { out += d; if (/READY\n/.test(out)) readyOk(); });
    c.stderr.on('data', (d) => { err += d; });
    const done = new Promise((ok, bad) => c.on('close', (code) => { readyOk(); try { ok(JSON.parse(out.trim().split('\n').at(-1))); } catch { bad(new Error(`racer exited ${code}: ${err || out}`)); } }));
    return { ready, done, go: () => c.stdin.write('go\n') };
  };
  const raceOnce = async (host) => {
    const cs = [racerChild(host), racerChild(host)];
    await Promise.all(cs.map((c) => c.ready));
    for (const c of cs) c.go();
    return Promise.all(cs.map((c) => c.done));
  };
  // a round whose precondition (both evaluated "allow" before either reserved) is not met is run again, up to three
  // times, after undoing its reservation; two reservations fail at once, whatever the precondition
  const race = async (host) => {
    let out = [];
    for (let i = 0; i < 3; i++) {
      out = await raceOnce(host);
      const won = out.filter((x) => x.claim);
      if (won.length > 1 || out.every((x) => x.prior === 'allow')) return out;
      for (const w of won) releaseClaim(w.claim);
    }
    return out;
  };
  let wins = 0;
  for (const host of ['r1.example', 'r2.example', 'r3.example']) {
    const out = await race(host);
    const winners = out.filter((x) => x.claim);
    if (winners.length === 1) wins++;
    check(`${host} ($1 counterparty budget): both saw the payment allowed, exactly one reserved it, the other was re-evaluated under the lock`, out.every((x) => x.prior === 'allow') && winners.length === 1 && out.find((x) => !x.claim)?.decision !== 'allow', JSON.stringify(out));
    check(`${host}: the reservation holds the whole budget here too`, near(report().counterparties[host]?.spentUsd ?? 0, 1));
    record({ valueUsd: 0.4, counterparty: host, memo: 'settled', claim: winners[0]?.claim });
    check(`${host}: settled at $0.40, the rest of the budget is free again`, near(report().counterparties[host]?.spentUsd ?? 0, 0.4) && x402(0.6, host).decision === 'allow');
  }
  // the daily limit: fill the day up to exactly $1 left (open reservations count too)
  const left = Math.round((10 - spent()) * 1e6) / 1e6;
  if (left > 1) record({ valueUsd: Math.round((left - 1) * 1e6) / 1e6, counterparty: 'fill.example', memo: 'fill' });
  check('daily limit: $1 of the $10 daily limit is left', near(10 - spent(), 1), 10 - spent());
  const out = await race('race.example');
  const winners = out.filter((x) => x.claim);
  if (winners.length === 1) wins++;
  check('daily limit: both saw the payment allowed, exactly one reserved the last $1', out.every((x) => x.prior === 'allow') && winners.length === 1, JSON.stringify(out));
  check('daily limit: the daily total is at the limit, never above it', near(spent(), 10), spent());
  check('races: four of four rounds had exactly one winner', wins === 4);
  releaseClaim(winners[0]?.claim);
}

/* ================= radar on the real ledger: the full and the incremental pass agree ================= */
{
  const R = await import('../src/radar.js');
  const held = [1, 2].map(() => openReservation({ usd: 0.3, counterparty: 'radar.example', protocol: 'x402-upto' }));
  const cfg = { ...R.loadRadarConfig({}).cfg, reservedCount: 2 };
  const full = R.detect({ cfg, snapshot: P.ledgerSnapshot() }).filter((a) => a.rule === 'reserved_at_risk');
  const live = R.detectLive({ cfg }).filter((a) => a.rule === 'reserved_at_risk');
  check('radar: two open reservations with the count at 2 raise reserved_at_risk, the same in the full and the incremental pass', full.length === 1 && full[0].count === 2 && JSON.stringify(full) === JSON.stringify(live), JSON.stringify({ full, live }));
  for (const h of held) releaseReservation(h.reservation);
  check('radar: released, the alert is gone in both passes', R.detect({ cfg, snapshot: P.ledgerSnapshot() }).every((a) => a.rule !== 'reserved_at_risk') && R.detectLive({ cfg }).every((a) => a.rule !== 'reserved_at_risk'));
}

/* ================= ledger and export ================= */
{
  check('the ledger verifies (incremental and full) with reservation entries in it', verifyLedger().ok && verifyLedgerFull().ok, JSON.stringify(verifyLedger()));
  const x = buildExport({});
  const kinds = new Set(x.rows.map((r) => r.kind));
  const openRow = x.rows.find((r) => r.kind === 'reservation_opened' && r.usd_value === 0.6);
  check('the export lists reservation_opened and reservation_released rows', kinds.has('reservation_opened') && kinds.has('reservation_released'), [...kinds].join(','));
  check('a reservation_opened row carries the maximum as its USD value, "reserved" as its decision and the reservation id', openRow && openRow.usd_value === 0.6 && openRow.decision === 'reserved' && /^reserved R[0-9a-f]{16}/.test(openRow.approved_by), JSON.stringify(openRow));
  const settleRow = x.rows.find((r) => r.kind === 'spend' && /; settles R[0-9a-f]{16}$/.test(r.approved_by));
  check('a settlement row names the reservation it settles', Boolean(settleRow), JSON.stringify(x.rows.filter((r) => r.kind === 'spend').slice(0, 2)));
  check('the CSV export renders them', /reservation_opened/.test(toCsv(x)) && /reservation_released/.test(toCsv(x)));
  const rep = report();
  check('spending_report carries what is reserved (open reservations) next to what is spent', rep.reserved && typeof rep.reserved.atRiskUsd === 'number' && Array.isArray(rep.reserved.items));
}

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
