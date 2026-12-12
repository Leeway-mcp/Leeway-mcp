// Policy v2 test: velocity limits, per-counterparty budgets and the hash-chained proof ledger.
// Offline. Time is injected through `now`, so nothing waits. All files live in a temp dir.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-'));
const log = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: log,
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '15', LEEWAY_MAX_MICRO_PER_HOUR: '10', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
  LEEWAY_COUNTERPARTY_LIMITS: 'api.example.com=5, 0xAbC0000000000000000000000000000000000001=20',
});
const { evaluate, record, report, verifyLedger, policy } = await import('../src/policy.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const at = (s) => new Date(s).getTime();
const min = 60 * 1000;

check('config: velocity and counterparty limits parsed', policy.maxTxPerHour === 15 && policy.maxMicroPerHour === 10 && policy.counterpartyLimits['api.example.com'] === 5 && policy.counterpartyLimits['0xabc0000000000000000000000000000000000001'] === 20, JSON.stringify(policy.counterpartyLimits));
check('empty ledger verifies', verifyLedger().ok && verifyLedger().entries === 0 && verifyLedger().head === '0'.repeat(64));

/* ---------- day 1: micro-payment velocity ---------- */
const d1 = at('2026-03-10T11:10:00Z');
for (let i = 0; i < 10; i++) record({ valueUsd: 0.5, counterparty: 'shop.example', memo: `micro ${i}`, now: d1 + i * min });
const loop = evaluate({ valueUsd: 0.5, merchant: 'shop.example', now: at('2026-03-10T12:00:00Z') });
check('11th micro-payment within an hour needs approval', loop.decision === 'needs_approval' && loop.reasons.includes('more than 10 micro-payments in the last hour'), loop.reasons.join('; '));
check('evaluate reports the hour counts and counterparty', loop.lastHour.microPayments === 10 && loop.lastHour.transactions === 10 && loop.counterparty === 'shop.example');
const later = evaluate({ valueUsd: 0.5, merchant: 'shop.example', now: at('2026-03-10T12:20:00Z') });
check('rolling window: an hour later micro-payments pass again', later.decision === 'allow' && later.reasons[0] === 'within micro-payment allowance ($1)', later.reasons.join('; '));
const bigger = evaluate({ valueUsd: 3, merchant: 'shop.example', now: at('2026-03-10T12:00:00Z') });
check('micro rate does not apply to non-micro spends', bigger.decision === 'allow', bigger.reasons.join('; '));

/* ---------- day 2: total transactions per hour ---------- */
const d2 = at('2026-03-11T09:00:00Z');
for (let i = 0; i < 10; i++) record({ valueUsd: 0.25, counterparty: 'feed.example', memo: `tick ${i}`, now: d2 + i * min });
for (let i = 0; i < 5; i++) record({ valueUsd: 2, counterparty: 'feed.example', memo: `call ${i}`, now: d2 + (10 + i) * min });
const busy = evaluate({ valueUsd: 2, merchant: 'other.example', now: at('2026-03-11T09:30:00Z') });
check('16th transaction within an hour needs approval (not deny)', busy.decision === 'needs_approval' && busy.reasons.length === 1 && busy.reasons[0] === 'more than 15 transactions in the last hour', busy.reasons.join('; '));
const both = evaluate({ valueUsd: 0.1, merchant: 'other.example', now: at('2026-03-11T09:30:00Z') });
check('micro spend over both rates lists both reasons', both.decision === 'needs_approval' && both.reasons.includes('more than 10 micro-payments in the last hour') && both.reasons.includes('more than 15 transactions in the last hour'), both.reasons.join('; '));
const calm = evaluate({ valueUsd: 2, merchant: 'other.example', now: at('2026-03-11T10:30:00Z') });
check('after the window the same spend is allowed', calm.decision === 'allow' && calm.reasons[0] === 'within all limits', calm.reasons.join('; '));
const hard = evaluate({ valueUsd: 900, merchant: 'other.example', now: at('2026-03-11T09:30:00Z') });
check('hard rules still deny during a burst', hard.decision === 'deny');

/* ---------- day 3: per-counterparty daily budgets ---------- */
const d3 = at('2026-03-12T08:00:00Z');
for (let i = 0; i < 4; i++) record({ valueUsd: 1, counterparty: 'API.example.com', memo: `api ${i}`, now: d3 + i * 5 * min });
const t3 = at('2026-03-12T10:00:00Z');
const fits = evaluate({ valueUsd: 0.5, merchant: 'api.example.com', now: t3 });
check('spend within the counterparty budget is allowed', fits.decision === 'allow', fits.reasons.join('; '));
const over = evaluate({ valueUsd: 2, merchant: 'Api.Example.com', now: t3 });
check('spend over the counterparty budget needs approval', over.decision === 'needs_approval' && over.reasons.includes('above daily budget for api.example.com ($4.00 of $5)'), over.reasons.join('; '));
const exact = evaluate({ valueUsd: 1, merchant: 'api.example.com', now: t3 });
check('spend reaching exactly the counterparty budget is allowed', exact.decision === 'allow', exact.reasons.join('; '));
record({ valueUsd: 0.75, counterparty: 'api.example.com', memo: 'api 4', now: at('2026-03-12T09:00:00Z') });
const microOver = evaluate({ valueUsd: 0.5, merchant: 'api.example.com', now: t3 });
check('even a micro-payment cannot exceed the counterparty budget', microOver.decision === 'needs_approval' && microOver.reasons.length === 1 && microOver.reasons[0] === 'above daily budget for api.example.com ($4.75 of $5)', microOver.reasons.join('; '));
const rcpt = evaluate({ valueUsd: 21, recipient: '0xAbC0000000000000000000000000000000000001', now: t3 });
check('recipient budgets match case-insensitively', rcpt.decision === 'needs_approval' && rcpt.reasons.includes('above daily budget for 0xabc0000000000000000000000000000000000001 ($0.00 of $20)'), rcpt.reasons.join('; '));
const elsewhere = evaluate({ valueUsd: 2, merchant: 'other.example', now: t3 });
check('counterparties without a budget are unaffected', elsewhere.decision === 'allow');
const nextDay = evaluate({ valueUsd: 2, merchant: 'api.example.com', now: at('2026-03-13T00:30:00Z') });
check('counterparty budget resets at the UTC day boundary', nextDay.decision === 'allow', nextDay.reasons.join('; '));

/* ---------- history and the proof chain ---------- */
const rep = report({ days: 4, now: t3 });
const byDay = Object.fromEntries(rep.history.map((h) => [h.day, h]));
check('history across day boundaries is preserved', byDay['2026-03-10']?.spentUsd === 5 && byDay['2026-03-11']?.spentUsd === 12.5 && byDay['2026-03-12']?.spentUsd === 4.75 && byDay['2026-03-09']?.transactions === 0, rep.history.map((h) => `${h.day}=$${h.spentUsd}`).join(' '));
check('report: today only, per-counterparty totals and limits', rep.day === '2026-03-12' && rep.spentUsd === 4.75 && rep.entries.length === 5 && rep.counterparties['api.example.com']?.spentUsd === 4.75 && rep.counterparties['api.example.com']?.limitUsd === 5);
check('report: hour counts and limits', rep.lastHour.transactions === 0 && rep.lastHour.maxTransactions === 15 && rep.lastHour.maxMicroPayments === 10);
check('report: days is clamped to 30', report({ days: 99, now: t3 }).history.length === 30 && report({ now: t3 }).history.length === 1);
const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
const first = JSON.parse(lines[0]), last = JSON.parse(lines.at(-1));
check('log is JSONL with seq, day, counterparty and a hash chain', lines.length === 30 && first.seq === 1 && first.prev === '0'.repeat(64) && last.seq === 30 && last.day === '2026-03-12' && last.counterparty === 'api.example.com' && /^[0-9a-f]{64}$/.test(last.hash));
const v = verifyLedger();
check('chain verifies', v.ok && v.entries === 30 && v.head === last.hash && rep.ledger.head === last.hash, v.head.slice(0, 16));

/* ---------- tampering ---------- */
const original = fs.readFileSync(log, 'utf8');
const edited = lines.slice(); const e3 = JSON.parse(edited[2]); e3.valueUsd = 0.01; edited[2] = JSON.stringify(e3);
fs.writeFileSync(log, edited.join('\n') + '\n');
const t1 = verifyLedger();
check('editing one entry breaks verification at that seq', !t1.ok && t1.firstBadSeq === 3 && t1.head === JSON.parse(lines[1]).hash, `${t1.firstBadSeq}: ${t1.error}`);
const { createHash } = await import('node:crypto');
// the ledger's canonical form (policy.js canonical): object keys sorted at every level (a spend entry carries nested
// objects such as `screened`), arrays as they are
const canon = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}` : JSON.stringify(o));
const { hash, ...rest } = e3; e3.hash = createHash('sha256').update(canon(rest)).digest('hex'); edited[2] = JSON.stringify(e3);
fs.writeFileSync(log, edited.join('\n') + '\n');
const t2 = verifyLedger();
check('re-hashing the edited entry breaks the next link', !t2.ok && t2.firstBadSeq === 4, `${t2.firstBadSeq}: ${t2.error}`);
fs.writeFileSync(log, lines.filter((_, i) => i !== 5).join('\n') + '\n');
const t3b = verifyLedger();
check('deleting an entry is detected', !t3b.ok && t3b.firstBadSeq === 6, `${t3b.firstBadSeq}: ${t3b.error}`);
fs.writeFileSync(log, original);
check('restored log verifies again', verifyLedger().ok);

/* ---------- import of a pre-0.6 ledger.json ---------- */
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-legacy-'));
const today = new Date().toISOString().slice(0, 10);
fs.writeFileSync(path.join(dir2, 'ledger.json'), JSON.stringify({ day: today, spentUsd: 3.5, entries: [{ at: new Date(Date.now() - 2 * min).toISOString(), valueUsd: 1.5, memo: 'old a' }, { at: new Date(Date.now() - min).toISOString(), valueUsd: 2, memo: 'old b' }] }));
process.env.LEEWAY_LEDGER = path.join(dir2, 'ledger.json');
process.env.LEEWAY_GRANTS = path.join(dir2, 'grants.json');
process.env.LEEWAY_SESSIONS = path.join(dir2, 'sessions.json');
delete process.env.LEEWAY_LEDGER_LOG;
const legacy = await import('../src/policy.js?legacy');
const lr = legacy.report();
check('old ledger.json for today is imported into an empty log', lr.spentUsd === 3.5 && lr.entries.length === 2 && fs.existsSync(path.join(dir2, 'ledger.jsonl')), `$${lr.spentUsd}`);
legacy.record({ valueUsd: 0.5, counterparty: 'x.example', memo: 'new' });
const lv = legacy.verifyLedger();
check('import happens once and the chain continues', legacy.report().spentUsd === 4 && lv.ok && lv.entries === 3);

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(dir2, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\npolicy checks passed');
process.exit(failed ? 1 : 0);
