// Round 1 regression: local faults in the ledger state never lose a spend that happened (report 37) and never drop the
// reservations in flight (report 76).
// 37: record() runs after the money moved. A ledger write that fails for another reason than a busy lock (here a
//     read-only ledger.jsonl: EPERM / EACCES, as a full disk or an I/O error would) used to throw and lose the spend;
//     now it goes to the pending-spend journal, counts at once and reaches the ledger at the next write.
// 76: the reservations file (ledger.claims.json) is replaced in one step (temp file + rename), and a file that cannot be
//     read stops spending until the owner checks it (it may hold an authorization already sent), instead of counting as
//     "no reservations". Every state file lives in a scratch folder under os.tmpdir().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-faults-'));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '5',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_NEW_RECIPIENT: 'off',
});
const P = await import('../src/policy.js');
const { record, evaluate, reserveSpend, releaseClaim, report, pendingSpends } = P;

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${ok ? '' : ` (${detail})`}`); if (!ok) failed++; };
const log = path.join(dir, 'ledger.jsonl');
const claimsFile = path.join(dir, 'ledger.claims.json');
const spends = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0) : []);

// ---------- 37: a ledger that cannot be written ----------
record({ valueUsd: 1, counterparty: 'shop.example', memo: 'first' });
check('a normal record reaches the ledger', spends().length === 1);
fs.chmodSync(log, 0o444); // read-only: the append fails with EPERM / EACCES, not with a busy lock
let out, threw = null;
try { out = record({ valueUsd: 2, counterparty: 'shop.example', memo: 'while the ledger is read-only' }); } catch (e) { threw = e; }
check('37: record() on a ledger that cannot be written does not throw', !threw, threw && `${threw.code ?? ''} ${threw.message}`);
check('37: the spend goes to the pending-spend journal', out?.pending === true && typeof out?.journaled === 'string', JSON.stringify(out));
check('37: the journalled spend counts at once', pendingSpends().length === 1 && evaluate({ valueUsd: 1, merchant: 'shop.example' }).remainingTodayUsd === 7, JSON.stringify(pendingSpends()));
fs.chmodSync(log, 0o644);
record({ valueUsd: 0.5, counterparty: 'shop.example', memo: 'after' }); // the next lock holder drains the journal first
check('37: once writable, the journalled spend is in the ledger, in order, once', spends().map((e) => e.valueUsd).join(',') === '1,2,0.5' && pendingSpends().length === 0, spends().map((e) => e.valueUsd).join(','));

// ---------- 76: the reservations file ----------
const r = reserveSpend(evaluate({ valueUsd: 1, merchant: 'shop.example' }), 1);
check('76: a reservation is written', typeof r.claim === 'string', JSON.stringify(r.policy?.reasons));
const leftovers = fs.readdirSync(dir).filter((n) => n.startsWith('ledger.claims.json') && n !== 'ledger.claims.json');
check('76: the reservations file is replaced in one step (no temp file left)', leftovers.length === 0, leftovers.join(','));
fs.writeFileSync(claimsFile, '{"claims":[{"id":"C0123456789ab","usd":3,"who":"shop.example","at":1'); // a torn write
const torn = evaluate({ valueUsd: 1, merchant: 'shop.example' });
check('76: a torn reservations file stops spending (it may hold a payment in flight)', torn.decision === 'deny' && torn.reasons.some((x) => /reservations file .*cannot be read/.test(x)), JSON.stringify(torn.reasons));
const again = reserveSpend(evaluate({ valueUsd: 0, merchant: 'shop.example' }), 0);
check('76: no reservation is made on top of it, a $0 one included', !again.claim && again.policy?.decision === 'deny', JSON.stringify(again));
check('76: releasing a reservation never rewrites the file that cannot be read', releaseClaim(r.claim) === false && fs.readFileSync(claimsFile, 'utf8').endsWith('"at":1'));
let rec = null, recErr = null;
try { rec = record({ valueUsd: 1, counterparty: 'shop.example', memo: 'spent while the file is torn', claim: r.claim }); } catch (e) { recErr = e; }
check('76: a spend that happened is still recorded, and the file is left for the owner', !recErr && rec?.seq > 0 && fs.readFileSync(claimsFile, 'utf8').endsWith('"at":1'), recErr?.message);
fs.writeFileSync(claimsFile, '[]'); // valid JSON, not a reservations file
check('76: a file that is not a reservations list stops spending too', evaluate({ valueUsd: 1, merchant: 'shop.example' }).decision === 'deny');
fs.rmSync(claimsFile);
const back = evaluate({ valueUsd: 1, merchant: 'shop.example' });
check('76: once the owner moves the file away, spending resumes', back.decision === 'allow', JSON.stringify(back.reasons));
// a sent reservation written into the (unhashed) claims file by another process: converted into a spend with only the
// fields record() writes, and an owner approval it names is kept only when the ledger shows that approval used
const longAgo = Date.now() - 11 * 60 * 1000;
const planted = { at: new Date(longAgo).toISOString(), valueUsd: 0.25, counterparty: 'shop.example', memo: 'x402 shop.example authorization sent; its outcome was not recorded by the paying process', approval: 'ABCDEF12', approvedBy: 'approval:ABCDEF12', confirmed: ['0x' + '99'.repeat(20)], journaled: 'P0123456789abcdef', safeTx: '0x' + '77'.repeat(32), claim: 'C00000000beef', pid: 1, sentAt: longAgo };
fs.writeFileSync(claimsFile, JSON.stringify({ claims: [{ id: 'C00000000beef', usd: 0.25, who: 'shop.example', at: longAgo, pid: 1, until: Number.MAX_SAFE_INTEGER, sent: planted }] }));
record({ valueUsd: 0, counterparty: 'shop.example', memo: 'any write converts it' });
const conv = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').find((l) => l.includes('recorded from its reservation C00000000beef')) ?? 'null');
check('a planted sent reservation becomes a spend, without the fields record() never writes', conv && conv.valueUsd === 0.25 && !('journaled' in conv) && !('safeTx' in conv), JSON.stringify(conv));
check('... and without an owner approval the ledger never saw used', conv && !conv.approval && conv.approvedBy === 'policy' && !conv.confirmed, JSON.stringify(conv));
// the converted spend keeps the time it was sent (11 minutes ago), so it is in today's report only when that was today
// (UTC): within 11 minutes after 00:00 UTC it is yesterday's (the Linux run of f7aab19c failed here at 00:0x UTC)
const sentToday = new Date(longAgo).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10);
check('report still adds up (the converted spend counts on the day it was sent)', conv?.at === planted.at && report({}).spentUsd === (sentToday ? 4.75 : 4.5), `${report({}).spentUsd} (sent ${planted.at}, sent today: ${sentToday})`);
// a mandate spend that granted pinned allowances (round 1, report 32): the converted spend keeps its allowanceUsd, so
// the mandate stays charged for them when the paying process never recorded the outcome (both fixes together, 1.5.4)
const plantedM = { ...planted, mandate: 'I0000000000aa', allowanceUsd: 4, approval: undefined, approvedBy: 'mandate:I0000000000aa', confirmed: undefined, claim: 'C00000000cafe' };
fs.writeFileSync(claimsFile, JSON.stringify({ claims: [{ id: 'C00000000cafe', mandate: 'I0000000000aa', usd: 0.25, allowanceUsd: 4, who: 'shop.example', at: longAgo, pid: 1, until: Number.MAX_SAFE_INTEGER, sent: plantedM }] }));
record({ valueUsd: 0, counterparty: 'shop.example', memo: 'any write converts it' });
const convM = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').find((l) => l.includes('recorded from its reservation C00000000cafe')) ?? 'null');
check('a converted mandate spend keeps the USD of its pinned allowances (mandate_used, allowanceUsd 4)', convM?.kind === 'mandate_used' && convM.mandate === 'I0000000000aa' && convM.allowanceUsd === 4, JSON.stringify(convM));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall ledger fault checks passed');
process.exit(failed ? 1 : 0);
