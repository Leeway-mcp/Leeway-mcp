// Release prep for 1.7.0, the hands-on re-review items on lapsed Circle Gateway holds (x402-gateway reservations):
//  - R170-1: a lapsed hold is booked as a spend by any ledger write (a plain exact payment, an event), by
//    bookLapsedReservations (server start, `ledger export`, Leeway Verified) and in a fresh process, not only by the
//    next reservation write, so the ledger never lacks a spend the limits count;
//  - R170-2: a release that could not be written (read-only ledger) is written by this process's next ledger write,
//    so a payment refused before sending is not later booked as a spend;
//  - R170-3: a hold opened under an owner approval keeps the approval when it is booked, if the ledger proves it
//    (used, by this agent, for this counterparty and amount, carried by no spend); otherwise it is booked as before;
//    and once a booked spend carries the approval, a journal line naming it no longer keeps it (R160-1).
// Offline; every file under a temp folder; the clock is moved forward in this process (Date.now) and in a child.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rev170prep-'));
const log = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER ?? 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_SANCTIONS: 'off',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_RESERVATION_TTL_SECONDS: '600',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENT_ID', 'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_APPROVAL_WEBHOOK']) delete process.env[k];

const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const HOUR = 3_600_000;
const GW = { protocol: 'x402-gateway', ttlMs: 24 * HOUR };

const P = await import('../src/policy.js');
const A = await import('../src/approvals.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const entries = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spendOf = (id) => entries().filter((e) => e.reservation === id && typeof e.valueUsd === 'number');
const held = (id) => P.reservationsView({ limit: 100 }).items.some((x) => x.id === id);
const ask = (to, usd) => {
  const x = A.createApproval({ kind: 'tx', params: { to }, summary: 'pay', valueUsd: usd, reasons: ['owner requires approval for non-micro spends'], counterparty: to });
  P.recordEvent('approval_requested', { tool: 'tx', approval: x.id, usd, counterparty: to });
  A.decide(x.id, 'approve', 'owner');
  return x;
};
let n = 0;
const plainPayment = () => P.record({ valueUsd: 0.01, counterparty: `plain${n++}.example`, memo: 'x402 exact' });

/* ---------------- R170-1: booked by any ledger write, not only a reservation write ---------------- */
{
  const r = P.openReservation({ usd: 0.004, counterparty: 'gw1.example', ...GW });
  const opened = entries().find((e) => e.kind === 'reservation_opened' && e.reservation === r.reservation);
  shift = 25 * HOUR;
  check('a lapsed Gateway hold keeps counting before any write, and the ledger has no spend for it yet', held(r.reservation) && spendOf(r.reservation).length === 0);
  plainPayment();
  const s = spendOf(r.reservation);
  const order = entries();
  check('a plain exact payment (no reservation) books it first: one final spend of $0.004, dated when the hold was opened', s.length === 1 && s[0].valueUsd === 0.004 && s[0].reservationFinal === true && s[0].at === opened.at && /lapsed with no recorded outcome/.test(s[0].memo) && order.indexOf(order.find((e) => e.reservation === r.reservation && typeof e.valueUsd === 'number')) < order.findIndex((e) => e.counterparty === 'plain0.example'), JSON.stringify(s));
  check('…and it no longer counts as held; nothing was released', !held(r.reservation) && !entries().some((e) => e.kind === 'reservation_released' && e.reservation === r.reservation));
  plainPayment();
  check('…and is never booked twice', spendOf(r.reservation).length === 1);

  const r2 = P.openReservation({ usd: 0.002, counterparty: 'gw1b.example', ...GW });
  shift += 25 * HOUR;
  P.recordEvent('policy_denied', { tool: 'tx', usd: 7, counterparty: 'denied.example', reasons: ['above per-transaction limit'] });
  check('an event write (a denial) books a lapsed hold too', spendOf(r2.reservation).length === 1 && spendOf(r2.reservation)[0].valueUsd === 0.002);

  const r3 = P.openReservation({ usd: 0.003, counterparty: 'gw1c.example', ...GW });
  shift += HOUR;
  plainPayment();
  check('a hold that has not lapsed is not booked by a write', spendOf(r3.reservation).length === 0 && held(r3.reservation));
  shift += 25 * HOUR;
  check('bookLapsedReservations (server start, ledger export, Verified) books it without any other write', P.bookLapsedReservations() === 1 && spendOf(r3.reservation).length === 1);
  check('…and finds nothing more to book the next time (it takes no lock then)', P.bookLapsedReservations() === 0);

  // a fresh process (a server start) with the clock 25 h on
  const r4 = P.openReservation({ usd: 0.001, counterparty: 'gw1d.example', ...GW });
  const code = `const real = Date.now; Date.now = () => real() + ${shift + 25 * HOUR}; const P = await import(${JSON.stringify(new URL("../src/policy.js", import.meta.url).href)}); process.stdout.write(JSON.stringify({ n: P.bookLapsedReservations() }));`;
  const c = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: process.env, encoding: 'utf8', timeout: 60_000 });
  let out = null;
  try { out = JSON.parse(c.stdout); } catch { /* below */ }
  shift += 25 * HOUR;
  check('a fresh process 25 h later books the hold at start, once', out?.n === 1 && spendOf(r4.reservation).length === 1, `${c.stdout} ${String(c.stderr).slice(-400)}`);
  check('the ledger verifies', P.verifyLedger().ok);
}

/* ---------------- R170-3: an owner-approved hold keeps its approval when the ledger proves it ---------------- */
{
  const a = ask('gw2.example', 0.004);
  check('setup: the approval is used (approval_used in the ledger)', A.consume(a.id, { to: 'gw2.example' }) === null);
  const r = P.openReservation({ usd: 0.004, counterparty: 'gw2.example', approval: a.id, ...GW });
  const opened = entries().find((e) => e.kind === 'reservation_opened' && e.reservation === r.reservation);
  check('reservation_opened names the owner approval the spend was let through with', opened?.approval === a.id, JSON.stringify(opened));
  shift += 25 * HOUR;
  plainPayment();
  const [s] = spendOf(r.reservation);
  check('booked on lapse, the spend keeps the approval (approval, approvedBy approval:<id>)', s?.approval === a.id && s.approvedBy === `approval:${a.id}` && s.valueUsd === 0.004, JSON.stringify(s));

  // the approval is now carried by a spend: a journal line naming it does not keep it (R160-1 precondition gone)
  const pend = path.join(dir, 'ledger.pending.jsonl');
  const J = 'P' + 'a'.repeat(16);
  fs.writeFileSync(pend, JSON.stringify({ id: J, spec: { at: new Date(Date.now()).toISOString(), valueUsd: 0.001, counterparty: 'gw2.example', approvedBy: `approval:${a.id}`, approval: a.id } }) + '\n');
  plainPayment();
  const j = entries().find((e) => e.journaled === J);
  check('…so a journal line naming the same approval afterwards is recorded without it', j && !('approval' in j) && j.approvedBy === 'policy', JSON.stringify(j));

  // not proven: an approval that was never used, and one asked for a smaller amount
  const r2 = P.openReservation({ usd: 0.004, counterparty: 'gw2b.example', approval: 'ABCDEF0123456789', ...GW });
  const b = ask('gw2c.example', 0.001);
  A.consume(b.id, { to: 'gw2c.example' });
  const r3 = P.openReservation({ usd: 0.5, counterparty: 'gw2c.example', approval: b.id, ...GW });
  const c = ask('gw2d.example', 0.004);
  A.consume(c.id, { to: 'gw2d.example' });
  const r4 = P.openReservation({ usd: 0.004, counterparty: 'gw2e.example', approval: c.id, ...GW });
  shift += 25 * HOUR;
  plainPayment();
  const plain = (id) => { const [x] = spendOf(id); return x && !('approval' in x) && x.approvedBy === 'policy' ? x : null; };
  check('an approval the ledger does not show used: booked as before (policy), still in full', plain(r2.reservation)?.valueUsd === 0.004, JSON.stringify(spendOf(r2.reservation)));
  check('a hold above the amount the approval asked for: booked without the approval', plain(r3.reservation)?.valueUsd === 0.5, JSON.stringify(spendOf(r3.reservation)));
  check('a hold for another counterparty than the approved one: booked without the approval', plain(r4.reservation)?.valueUsd === 0.004, JSON.stringify(spendOf(r4.reservation)));
  check('the ledger verifies', P.verifyLedger().ok);
}

/* ---------------- R170-2: a release that could not be written is written by the next write ---------------- */
{
  const r = P.openReservation({ usd: 0.004, counterparty: 'gw3.example', ...GW });
  fs.chmodSync(log, 0o444);
  let threw = null;
  try { P.releaseReservation(r.reservation, 'failed'); } catch (e) { threw = e; }
  fs.chmodSync(log, 0o644);
  check('setup: the ledger cannot be written, so the release throws and the hold stays open', threw && held(r.reservation) && !entries().some((e) => e.kind === 'reservation_released' && e.reservation === r.reservation), String(threw?.message ?? 'no error'));
  plainPayment();
  const rel = entries().find((e) => e.kind === 'reservation_released' && e.reservation === r.reservation);
  check('the next ledger write of this process writes the release (reason failed); the hold no longer counts', rel?.reason === 'failed' && rel.usd === 0.004 && !held(r.reservation), JSON.stringify(rel));
  shift += 25 * HOUR;
  P.bookLapsedReservations();
  plainPayment();
  check('…so it is never booked as a spend once its time is up', spendOf(r.reservation).length === 0);
  check('the ledger verifies', P.verifyLedger().ok);
}

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} release-prep checks passed`);
process.exit(failed ? 1 : 0);
