// Holds across 00:00 UTC (1.5.3 review r2, F1). A reservation decided under the ledger lock is decided at the time the lock
// was taken (lockedNow), and its hold keeps the time it was asked with. A request asked before 00:00 UTC and decided after
// it, or decided before it and recorded after it, must still count against the new day: every open hold counts in today's
// totals, whatever day it was asked on. Covers the daily limit, the micro daily cap, a counterparty budget and a policy-file
// day budget. One process per case with a fake clock (deterministic); the ledger and every state file in a scratch folder.
// Offline.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-day-boundary-'));
const SRC = path.resolve('src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));

// One straddling scenario. A ($0.60) asks and is decided at M-1s and recorded at M+50ms; B1..Bk ($0.60 each) ask at M-0.5s
// and take the lock at M+5ms; C ($0.60) asks at M+10ms. Every limit below is $1 for the day of M.
function run(name, extraEnv, k, opts = {}) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...base, HOME: dir, USERPROFILE: dir, APPDATA: path.join(dir, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(dir, 'AppData', 'Local'),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off', LEEWAY_POLICY_FILE: '',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'g.json'), LEEWAY_SESSIONS: path.join(dir, 's.json'),
    LEEWAY_APPROVALS: path.join(dir, 'a.json'), LEEWAY_INTENTS: path.join(dir, 'i.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'ok.json'),
    LEEWAY_DAILY_LIMIT_USD: '1', LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_HARD_CAP_USD: '5', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_NEW_RECIPIENT: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '',
    ...(opts.policy && { LEEWAY_POLICY_FILE: (() => { const f = path.join(dir, 'policy.json'); fs.writeFileSync(f, JSON.stringify(opts.policy)); return f; })() }),
    ...extraEnv,
  };
  const f = path.join(ROOT, `${name}.mjs`);
  fs.writeFileSync(f, `
    const RealDate = Date;
    let FAKE = null;
    class FakeDate extends RealDate {
      constructor(...a) { if (a.length === 0) super(FAKE ?? RealDate.now()); else super(...a); }
      static now() { return FAKE ?? RealDate.now(); }
    }
    globalThis.Date = FakeDate;
    const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)});
    const M = RealDate.UTC(2026, 11, 19), K = ${k}, V = 0.6, who = 'api.example';
    const day = (t) => new RealDate(t).toISOString().slice(0, 10);
    FAKE = M - 1000;
    const prior = P.evaluate({ valueUsd: V, merchant: who });
    const A = P.reserveSpend(prior, V);
    const Bs = Array.from({ length: K }, (_, i) => { FAKE = M + 5 + i; return P.reserveSpend(prior, V, M - 500 + i); });
    FAKE = M + 10;
    const C = P.reserveSpend(P.evaluate({ valueUsd: V, merchant: who }), V);
    FAKE = M + 50;
    for (const r of [A, ...Bs, C]) if (r.claim) P.record({ valueUsd: V, counterparty: who, claim: r.claim, policy: prior });
    const st = P._stateAtForTest(M + 60);
    console.log(JSON.stringify({ prior: prior.decision, A: Boolean(A.claim), B: Bs.filter((b) => b.claim).length, C: Boolean(C.claim), why: [...Bs, C].find((x) => !x.claim)?.policy?.reasons ?? [],
      spent: st.spentUsd, micro: st.microSpentUsd, cp: st.byCounterparty[who] ?? 0, day: day(M), verified: P.verifyLedger().ok }));
  `);
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000, cwd: path.dirname(SRC) });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
}

for (const k of [1, 4]) {
  const r = run(`daily-${k}`, {}, k);
  check(`[daily limit, ${k} straddler(s)] A ($0.60 of $1) is reserved before 00:00 UTC`, r.prior === 'allow' && r.A === true, JSON.stringify(r));
  check(`[daily limit, ${k} straddler(s)] a request asked before 00:00 UTC and decided after it sees A's open hold: none of ${k} reserved`, r.B === 0 && r.why.some((x) => /daily/i.test(x)), JSON.stringify(r));
  check(`[daily limit, ${k} straddler(s)] a request asked after 00:00 UTC sees it too`, r.C === false, JSON.stringify(r));
  check(`[daily limit, ${k} straddler(s)] the new day's total stays within the $1 daily limit`, r.spent <= 1 && r.verified === true, JSON.stringify(r));
}
{
  // the micro daily cap: $0.60 micro-payments (micro-allowance $1), a $1 micro daily cap, the daily limit far above
  const r = run('micro', { LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MICRO_DAILY_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true' }, 2);
  check('[micro daily cap] A is a micro-payment reserved before 00:00 UTC', r.prior === 'allow' && r.A === true, JSON.stringify(r));
  check('[micro daily cap] the straddlers and C see its open hold: none reserved', r.B === 0 && r.C === false && r.why.some((x) => /micro daily cap/.test(x)), JSON.stringify(r));
  check('[micro daily cap] the new day\'s micro-payments stay within the $1 cap', r.micro <= 1, JSON.stringify(r));
}
{
  const r = run('counterparty', { LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_COUNTERPARTY_LIMITS: 'api.example=1' }, 2);
  check('[counterparty budget] the straddlers and C see A\'s open hold: none reserved', r.A === true && r.B === 0 && r.C === false && r.why.some((x) => /api\.example/.test(x)), JSON.stringify(r));
  check('[counterparty budget] the new day\'s spend with api.example stays within its $1 budget', r.cp <= 1, JSON.stringify(r));
}
{
  const policy = { version: 1, rules: [{ name: 'api-cap', when: { counterparty: 'api.example' }, effect: 'allow', budget: { daily_usd: 1, over: 'deny' } }] };
  const r = run('policy-file', { LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500' }, 2, { policy });
  check('[policy-file day budget] the straddlers and C see A\'s open hold: none reserved', r.A === true && r.B === 0 && r.C === false && r.why.some((x) => /api-cap/.test(x)), JSON.stringify(r));
  check('[policy-file day budget] the new day\'s spend under the rule stays within its $1 budget', r.spent <= 1, JSON.stringify(r));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} day boundary checks FAILED` : `\nall ${passed} day boundary checks passed`);
process.exit(failed ? 1 : 0);
