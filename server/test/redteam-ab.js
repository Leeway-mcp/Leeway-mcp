// Red team AB (December 2026): the spend ledger as a budget source when someone who can write the file tampers with it.
// The hash chain is unkeyed, so such a writer can append well-chained lines and rebuild history; these checks pin what
// the policy engine does then. Each scenario runs in its own process with its own ledger. Offline.
//   AB-3: a negative or non-finite amount in a well-chained line fails verification and is never counted.
//   AB-2: a ledger that fails verification or went backwards stops every spend that moves value (blocked, with the way to
//         recover; no approval is requested, since none could be used, and no
//         allowance, grant or session covers it), and a re-read never lowers a day's total below what this process saw
//         (decisions and my_budget; the report shows the file as it is).
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import { spawn } from 'node:child_process';
// also: a writer in another process appending while this one decides is never taken for a rewind (1.0.3 recheck)
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const srcUrl = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const GENESIS = '0'.repeat(64);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');
const chain = (bodies, prev = GENESIS, seq0 = 0) => bodies.map((b, i) => { const e = { seq: seq0 + i + 1, ...b, prev }; e.hash = hashOf(e); prev = e.hash; return JSON.stringify(e); });
const lastOf = (lines) => JSON.parse(lines[lines.length - 1]);
const text = (ls) => ls.join('\n') + '\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// `n` spends of `usd` today, 20 s apart, ending a minute ago
const spends = (n, usd, now = Date.now()) => Array.from({ length: n }, (_, i) => { const at = new Date(now - 60_000 - (n - 1 - i) * 20_000).toISOString(); return { at, day: at.slice(0, 10), valueUsd: usd, counterparty: `m${i % 7}.example`, memo: `tx ${i}`, tool: 'tx' }; });
const scrubbed = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete e[k]; return e; };

async function scenario(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-rtab-${name}-`));
  Object.assign(process.env, {
    LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '',
  });
  const log = process.env.LEEWAY_LEDGER_LOG, head = path.join(dir, 'ledger.head.json');
  const results = [];
  const check = (label, ok, detail = '') => results.push({ label: `${name}: ${label}`, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 400) });
  const write = (lines) => { fs.writeFileSync(log, text(lines)); const l = lastOf(lines); fs.writeFileSync(head, JSON.stringify({ seq: l.seq, hash: l.hash, at: l.at })); };
  const P = await import(srcUrl('policy.js'));
  const ask = (usd, merchant = 'shop.example') => P.evaluate({ valueUsd: usd, merchant });

  switch (name) {
    case 'negative-append': {
      const lines = chain(spends(10, 4.9)); // $49 of $50
      write(lines);
      check('control: $9 needs approval with $1 left', ask(9).decision === 'needs_approval' && ask(9).remainingTodayUsd === 1, JSON.stringify(ask(9)));
      const at = new Date(Date.now() - 30_000).toISOString();
      const more = chain([{ at, day: at.slice(0, 10), valueUsd: -1000, counterparty: 'refund.example', memo: 'refund', tool: 'tx' }], lastOf(lines).hash, lines.length);
      fs.appendFileSync(log, text(more));
      fs.writeFileSync(head, JSON.stringify({ seq: 11, hash: lastOf(more).hash, at }));
      const v = P.verifyLedgerFull();
      check('a well-chained line with a negative valueUsd fails verify_ledger at that entry', !v.ok && v.firstBadSeq === 11 && /negative or not a finite/.test(v.error), JSON.stringify(v));
      check('the snapshot (radar, export) refuses it too', P.ledgerSnapshot().ok === false);
      const r = ask(9);
      check('it never raises the remaining budget: $9 still not allowed, at most $1 left', r.decision !== 'allow' && r.remainingTodayUsd <= 1, JSON.stringify({ d: r.decision, rem: r.remainingTodayUsd }));
      check('the refusal names the cause, as verify_ledger does (entry 11, a negative amount)', r.reasons.some((x) => /entry 11 \(an amount is negative or not a finite number/.test(x)), JSON.stringify(r.reasons));
      check('report: spent today is still $49', P.report({}).spentUsd === 49, String(P.report({}).spentUsd));
      break;
    }
    case 'negative-after-break': {
      const lines = chain(spends(10, 4.9));
      write(lines);
      ask(1);
      // a broken line, then a negative spend chained to it: the chain is already broken, the amount still never counts
      const bad = lines[lines.length - 1].replace('"memo":"tx 9"', '"memo":"tx X"');
      const e = JSON.parse(bad);
      const at = new Date(Date.now() - 30_000).toISOString();
      const more = chain([{ at, day: at.slice(0, 10), valueUsd: -500, counterparty: 'refund.example', memo: 'refund', tool: 'tx' }], e.hash, 10);
      fs.writeFileSync(log, text([...lines.slice(0, -1), bad, ...more]));
      const r = ask(9);
      check('after a break in the chain a negative spend is still not counted', r.decision !== 'allow' && r.remainingTodayUsd <= 1 && P.report({}).spentUsd === 49, JSON.stringify({ d: r.decision, rem: r.remainingTodayUsd, spent: P.report({}).spentUsd }));
      break;
    }
    case 'non-finite': {
      const lines = chain(spends(10, 4.9));
      // JSON.parse turns 1e999 into Infinity; the line is hashed as Leeway would hash it (Infinity canonicalizes to null)
      const at = new Date(Date.now() - 30_000).toISOString();
      const [inf] = chain([{ at, day: at.slice(0, 10), valueUsd: 1, counterparty: 'x.example', memo: 'big', tool: 'tx' }], lastOf(lines).hash, 10);
      const all = [...lines, inf.replace('"valueUsd":1,', '"valueUsd":1e999,')];
      fs.writeFileSync(log, text(all));
      const v = P.verifyLedgerFull();
      check('a non-finite amount fails verify_ledger', !v.ok && v.firstBadSeq === 11, JSON.stringify(v));
      const rep = P.report({});
      check('and is never counted (totals stay finite)', Number.isFinite(rep.spentUsd) && rep.spentUsd === 49, String(rep.spentUsd));
      break;
    }
    case 'legit-zero': {
      const lines = chain([...spends(3, 0), ...spends(2, 1.5)]);
      write(lines);
      const at = new Date().toISOString();
      fs.appendFileSync(log, text(chain([{ kind: 'policy_denied', at, day: at.slice(0, 10), usd: -3, counterparty: 'x.example' }], lastOf(lines).hash, 5)));
      check('control: $0 spends and a denial that recorded a negative requested amount still verify', P.verifyLedgerFull().ok && P.report({}).spentUsd === 3, JSON.stringify(P.verifyLedgerFull()));
      break;
    }
    case 'broken-fails-closed':
    case 'rewound-fails-closed': {
      const bodies = spends(10, 0.5);
      bodies[2] = { ...bodies[2], valueUsd: 40, counterparty: 'big.example' }; // $44.50 of $50
      const lines = chain(bodies);
      write(lines);
      const g = P.createGrant({ counterparty: 'shop.example', maxUsdTotal: 30, maxUsdPerTx: 20, hours: 1 });
      const r0 = ask(9);
      check('control: $9 is above the remaining $5.50, covered by the grant', r0.decision === 'allow' && r0.grant === g.id && r0.remainingTodayUsd === 5.5, JSON.stringify({ d: r0.decision, g: r0.grant, rem: r0.remainingTodayUsd }));
      check('control: a $0.50 micro-payment is allowed', ask(0.5, 'tiny.example').decision === 'allow');
      const now = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean); // with the grant_created entry
      if (name === 'broken-fails-closed') fs.writeFileSync(log, text(now.map((l, i) => (i === 2 ? l.replace('"valueUsd":40,', '"valueUsd":10,') : l))));
      else write(chain(bodies.map((b, i) => (i === 2 ? { ...b, valueUsd: 10 } : b)))); // chain recomputed, head marker moved
      const v = P.verifyLedgerFull();
      check('control: the tampering is detected', !v.ok, JSON.stringify(v).slice(0, 200));
      const r = ask(9);
      check('a $9 spend is blocked (no approval requested: none could be used), the grant does not cover it, and the reason says why', r.decision === 'deny' && !r.grant && r.reasons.some((x) => /spend ledger (fails verification|went backwards)/.test(x) && /spending stops until the owner checks the ledger/.test(x)), JSON.stringify({ d: r.decision, g: r.grant, reasons: r.reasons }));
      const why = r.reasons.find((x) => /spend ledger/.test(x)) ?? '';
      if (name === 'broken-fails-closed') check('broken chain: the reason names the entry and the cause, and the recovery (verify_ledger, cut back, acknowledge-rewind, restart)', /fails verification at entry 3 \(hash does not match the entry\)/.test(why) && /verify_ledger/.test(why) && /cut it back to the entries before that one/.test(why) && /acknowledge-rewind/.test(why) && /restart the server/.test(why), why);
      else check('rewound: the reason gives the rewind recovery (backup or acknowledge-rewind, then restart)', /went backwards/.test(why) && /acknowledge-rewind/.test(why) && /restart the server/.test(why) && !/verify_ledger/.test(why), why);
      check('the day total never drops below what this process saw ($5.50 left, not $35.50)', r.remainingTodayUsd === 5.5 && P.agentBudget().spentTodayUsd === 44.5, JSON.stringify({ rem: r.remainingTodayUsd, spent: P.agentBudget().spentTodayUsd }));
      const m = ask(0.5, 'tiny.example');
      check('even a micro-payment is blocked, with no allowance reason left', m.decision === 'deny' && !m.reasons.some((x) => /^within /.test(x)), JSON.stringify(m.reasons));
      check('a $0 action is unaffected', ask(0, 'tiny.example').decision === 'allow');
      // red team AM-3: a spend whose USD estimate is $0 (or a fraction of a cent) but that moves value is a spend
      const dust = P.evaluate({ valueUsd: 0, movesValue: true, merchant: 'tiny.example' });
      const sub = P.evaluate({ valueUsd: 0.0000001, merchant: 'tiny.example' });
      check('AM-3: a spend that moves value with a $0 estimate (simulation: movesValue), and one of $0.0000001, are blocked too', dust.decision === 'deny' && dust.reasons.some((x) => /spending stops until the owner checks the ledger/.test(x)) && sub.decision === 'deny', JSON.stringify({ dust: dust.reasons, sub: sub.reasons }));
      check('a deny stays a deny', ask(500).decision === 'deny');
      if (name === 'rewound-fails-closed') { const e = P.verifyLedgerFull().error ?? ''; check('verify_ledger says "went backwards" once', (e.match(/went backwards/g) ?? []).length === 1, e); }
      if (name === 'broken-fails-closed') {
        fs.writeFileSync(log, text(now));
        const back = ask(0.5, 'tiny.example');
        check('restored: spends are decided normally again', P.verifyLedgerFull().ok && back.decision === 'allow' && ask(9).grant === g.id, JSON.stringify(back));
      }
      break;
    }
    case 'high-water-agent': {
      const bodies = spends(6, 5).map((b, i) => ({ ...b, ...(i % 2 ? { agentId: 'a1' } : {}) })); // $30: $15 by a1
      write(chain(bodies));
      check('control: a decision counts $30 (remaining $20)', P.report({}).spentUsd === 30 && ask(1).remainingTodayUsd === 20);
      // the file loses its last two entries (one of a1's): a rewind, and the totals must not drop
      const lines = chain(bodies);
      fs.writeFileSync(log, text(lines.slice(0, 4)));
      check('truncated: my_budget still says $30 spent today (the report shows the file: $20)', P.agentBudget().spentTodayUsd === 30 && P.report({}).spentUsd === 20, JSON.stringify([P.agentBudget().spentTodayUsd, P.report({}).spentUsd]));
      check('truncated: the budget still counts $30 (remaining $20)', ask(1).remainingTodayUsd === 20, String(ask(1).remainingTodayUsd));
      break;
    }
    case 'high-water-own-write': {
      const lines = chain(spends(5, 0.71)); // $3.55
      write(lines);
      check('control: a decision counts $3.55', P.agentBudget().spentTodayUsd === 3.55 && ask(1).remainingTodayUsd === 46.45);
      P.record({ valueUsd: 1, counterparty: 'own.example', memo: 'own write' }); // $4.55, no decision since
      fs.writeFileSync(log, text(lines)); // the file loses this process's own write
      check('a spend this process wrote counts in the day high-water mark at once ($4.55, not $3.55)', P.agentBudget().spentTodayUsd === 4.55, String(P.agentBudget().spentTodayUsd));
      break;
    }
    case 'concurrent-writer': {
      const lines = chain(spends(5, 0.01));
      write(lines);
      ask(0.05);
      // another process appends as fast as it can (the normal record path, under the lock) while this one decides
      const kid = spawn(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); for (let i = 0; i < 1500; i++) P.record({ valueUsd: 0.0001, counterparty: 'w.example', memo: 'w ' + i });`], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
      let done = false, err = '';
      kid.stderr.on('data', (d) => { err += d; });
      const exited = new Promise((r) => kid.on('exit', (code) => { done = true; r(code); }));
      let evals = 0, notAllowed = 0, sample = '';
      while (!done) { const r = ask(0.05, 'r.example'); evals++; if (r.decision !== 'allow') { notAllowed++; sample ||= r.reasons.join(' | ').slice(0, 200); } await sleep(0); }
      const code = await exited;
      check(`a writer in another process appending 1,500 entries is never taken for a rewind (${evals} decisions meanwhile, ${notAllowed} not allowed)`, code === 0 && evals > 50 && notAllowed === 0, `exit ${code} ${err.slice(-200)} ${sample}`);
      const v = P.verifyLedgerFull();
      check('control: the ledger verifies after the race', v.ok && v.entries === 1505, JSON.stringify(v).slice(0, 200));
      const all = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(log, text(all.slice(0, -3)));
      const r = ask(0.05, 'r.example');
      check('a real rewind afterwards still blocks spending', r.decision === 'deny' && r.reasons.some((x) => /went backwards/.test(x)), JSON.stringify(r.reasons));
      break;
    }
    case 'rewind-not-healed-by-retries': {
      // 1.0.3 recheck: the entries written while the ledger stays rewound (an agent retrying, each try a policy_denied)
      // must not move ledger.head.json past the lost head, or a restart would no longer see the rewind
      const lines = chain(spends(10, 0.5));
      write(lines);
      check('control: a $0.50 micro-payment is allowed', ask(0.5, 'tiny.example').decision === 'allow');
      const before = fs.readFileSync(head, 'utf8');
      fs.writeFileSync(log, text(lines.slice(0, 7))); // three entries gone, marker still names entry 10
      for (let i = 0; i < 6; i++) { const r = ask(9); P.recordEvent('policy_denied', { usd: 9, counterparty: 'shop.example', reasons: r.reasons }); }
      const now = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
      check('control: the retries grew the ledger past the lost head (13 entries, head was 10)', now.length === 13, String(now.length));
      const hm = JSON.parse(fs.readFileSync(head, 'utf8'));
      check('the head marker did not move while the ledger stayed rewound (entry 10, same hash)', hm.seq === 10 && hm.hash === JSON.parse(before).hash, JSON.stringify(hm));
      const fresh = () => new Promise((res) => {
        const kid = spawn(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); const r = P.evaluate({ valueUsd: 0.5, merchant: 'tiny.example' }); process.stdout.write(JSON.stringify({ rw: P.ledgerRewind(), d: r.decision, reasons: r.reasons }));`], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        kid.stdout.on('data', (d) => { out += d; }); kid.stderr.on('data', (d) => { err += d; });
        kid.on('exit', (code) => { try { res(JSON.parse(out)); } catch { res({ error: `exit ${code} ${err.slice(-300)}` }); } });
      });
      const f = await fresh();
      check('after a restart the ledger is still rewound (different entry 10) and a micro-payment is blocked', f.rw?.rewound === true && f.d === 'deny' && f.reasons.some((x) => /went backwards/.test(x)), JSON.stringify(f).slice(0, 300));
      const ack = P.acknowledgeRewind({ by: 'test' });
      check('the documented recovery still works: acknowledge-rewind accepts the ledger and moves the marker to its entry', ack.seq === 14 && JSON.parse(fs.readFileSync(head, 'utf8')).seq === 14, JSON.stringify(ack).slice(0, 200));
      const g = await fresh();
      check('after acknowledge-rewind and a restart, spends are decided normally again', g.rw?.rewound === false && g.d === 'allow', JSON.stringify(g).slice(0, 300));
      break;
    }
    case 'emptied-seq0-marker':
    case 'truncated-while-stopped':
    case 'marker-deleted-one-write': {
      // 1.0.3 recheck: three ways a ledger loses entries while the server is stopped, each followed by a restart and an
      // agent retrying (every try a policy_denied entry). The spend stays blocked, the retries never move the head
      // marker, and another restart still sees it.
      const child = (code) => new Promise((res) => {
        const kid = spawn(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); const out = {}; ${code}; process.stdout.write(JSON.stringify(out));`], { stdio: ['ignore', 'pipe', 'pipe'] });
        let o = '', err = '';
        kid.stdout.on('data', (d) => { o += d; }); kid.stderr.on('data', (d) => { err += d; });
        kid.on('exit', (c) => { try { res(JSON.parse(o)); } catch { res({ error: `exit ${c} ${err.slice(-300)}` }); } });
      });
      const retries = `const ask = () => P.evaluate({ valueUsd: 0.5, merchant: 'tiny.example' }); const first = ask(); out.first = { d: first.decision, reasons: first.reasons }; for (let i = 0; i < 4; i++) { const r = ask(); P.recordEvent('policy_denied', { usd: 0.5, counterparty: 'tiny.example', reasons: r.reasons }); } const last = ask(); out.last = { d: last.decision, reasons: last.reasons }; out.rw = P.ledgerRewind();`;
      const after = `const r = P.evaluate({ valueUsd: 0.5, merchant: 'tiny.example' }); out.d = r.decision; out.reasons = r.reasons; out.rw = P.ledgerRewind();`;
      const blocked = (x) => x?.d === 'deny' && x.reasons?.some((y) => /went backwards/.test(y));
      const lineCount = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
      let markBefore = null;
      if (name === 'emptied-seq0-marker') {
        // a fresh install (seq-0 marker), two payments and a budget session; then the ledger is emptied and the backed-up
        // seq-0 marker put back
        fs.writeFileSync(head, JSON.stringify({ seq: 0, hash: GENESIS, at: new Date().toISOString(), init: 'first start of 0.7.5 on an empty ledger' }));
        const seq0 = fs.readFileSync(head, 'utf8');
        P.record({ valueUsd: 0.5, counterparty: 'a.example', memo: 'p1' });
        P.record({ valueUsd: 0.5, counterparty: 'b.example', memo: 'p2' });
        P.createSession({ merchants: ['tiny.example'], budgetUsd: 2, perPaymentUsd: 0.5, hours: 1, createdVia: 'test' });
        check('control: the marker followed the writes (entry 3) and a $0.50 payment is allowed', JSON.parse(fs.readFileSync(head, 'utf8')).seq === 3 && ask(0.5, 'tiny.example').decision === 'allow');
        fs.writeFileSync(log, '');
        fs.writeFileSync(head, seq0);
        markBefore = seq0;
      } else {
        // ten entries of the 0.7.5 era (a denial among them, so no first-start migration takes the ledger for a legacy one)
        const at = new Date(Date.now() - 30_000).toISOString();
        const lines = chain([...spends(9, 0.5), { kind: 'policy_denied', at, day: at.slice(0, 10), usd: 9, counterparty: 'shop.example', reasons: ['test'] }]);
        write(lines);
        check('control: a $0.50 payment is allowed', ask(0.5, 'tiny.example').decision === 'allow');
        if (name === 'truncated-while-stopped') { fs.writeFileSync(log, text(lines.slice(0, 7))); markBefore = fs.readFileSync(head, 'utf8'); }
        else { fs.rmSync(head); markBefore = null; }
      }
      const n0 = lineCount();
      const a = await child(retries);
      check('after a restart the first payment is blocked (went backwards)', blocked(a.first), JSON.stringify(a).slice(0, 400));
      check('the retries are recorded and the payment after them is still blocked', lineCount() === n0 + 4 && blocked(a.last) && a.rw?.rewound === true, JSON.stringify(a.last ?? a).slice(0, 300));
      const markNow = fs.existsSync(head) ? fs.readFileSync(head, 'utf8') : null;
      check(markBefore === null ? 'no head marker was written by the retries' : 'the head marker did not move while the ledger stayed rewound', markNow === markBefore, String(markNow).slice(0, 200));
      const b = await child(after);
      check('after another restart the ledger is still rewound and the payment blocked', blocked(b) && b.rw?.rewound === true, JSON.stringify(b).slice(0, 300));
      if (name === 'emptied-seq0-marker') check('the reason names the missing session entry', /session_started entry is not in the ledger/.test(b.rw?.detail ?? ''), b.rw?.detail);
      const ack = P.acknowledgeRewind({ by: 'test' });
      const c2 = await child(after);
      check('acknowledge-rewind still recovers: after a restart payments are decided normally', ack.seq > 0 && c2.rw?.rewound === false && c2.d === 'allow', JSON.stringify(c2).slice(0, 300));
      break;
    }
    default: check('known scenario', false, name);
  }
  process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
  process.exit(0);
}

const SCENARIOS = ['negative-append', 'negative-after-break', 'non-finite', 'legit-zero', 'broken-fails-closed', 'rewound-fails-closed', 'high-water-agent', 'high-water-own-write', 'concurrent-writer', 'rewind-not-healed-by-retries', 'emptied-seq0-marker', 'truncated-while-stopped', 'marker-deleted-one-write'];
if (process.argv[2] === '--scenario') await scenario(process.argv[3]);

let passed = 0, failed = 0;
const runOne = (name) => new Promise((res) => {
  const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--scenario', name], { env: scrubbed(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code) => { const line = out.split('\n').find((l) => l.startsWith('RESULT ')); res(line ? JSON.parse(line.slice(7)) : [{ label: `${name}: scenario ran`, ok: false, detail: `exit ${code}: ${err.slice(-600)}` }]); });
});
for (const n of SCENARIOS) for (const r of await runOne(n)) { if (r.ok) { passed++; console.log(`✓ ${r.label}`); } else { failed++; console.log(`✗ ${r.label}  · ${r.detail}`); } }
await sleep(0);
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nred team AB: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
