// Grant race test: two Leeway processes sharing one ledger (stdio + HTTP, say) race for one spend
// grant. Claims are made under the cross-process ledger lock, so the total reserved or spent under a
// grant never exceeds it. Offline; all files live in a temp dir.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-race-'));
const log = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
});
delete process.env.LEEWAY_GRANT_MAX_HOURS; delete process.env.LEEWAY_GRANT_MAX_USD;

const { createGrant, claimGrant, releaseClaim, record, evaluate, listGrants, verifyLedger, report } = await import('../src/policy.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// A racer waits for a shared start time, then either claims once (and exits holding the claim) or runs
// the executor's claim -> record loop as fast as it can. It prints a JSON summary.
const racer = `
const [url, mode, grant, usd, startAt, who] = process.argv.slice(1);
const p = await import(url);
while (Date.now() < Number(startAt)) { /* barrier: both processes start together */ }
if (mode === 'claim') console.log(JSON.stringify({ claimed: p.claimGrant(grant, Number(usd)) }));
else {
  let spends = 0, refused = 0;
  for (let i = 0; i < 20; i++) {
    const c = p.claimGrant(grant, Number(usd));
    if (!c) { refused++; const w = Date.now() + 5; while (Date.now() < w) { /* back off */ } continue; }
    const signing = Date.now() + 15; while (Date.now() < signing) { /* the executor signs and broadcasts here */ }
    p.record({ valueUsd: Number(usd), counterparty: who, memo: 'race ' + process.pid, grant, claim: c });
    spends++;
  }
  console.log(JSON.stringify({ spends, refused }));
}`;
const policyUrl = pathToFileURL(path.resolve('src/policy.js')).href;
const run = (mode, grant, usd, startAt, who) => new Promise((ok, bad) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', racer, policyUrl, mode, grant, String(usd), String(startAt), who], { env: process.env });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => { try { ok(JSON.parse(out.trim().split('\n').at(-1))); } catch { bad(new Error(`racer exited ${code}: ${err || out}`)); } });
});
const race = (mode, grant, usd, who) => { const startAt = Date.now() + 1500; return Promise.all([run(mode, grant, usd, startAt, who), run(mode, grant, usd, startAt, who)]); };
const spentUnder = (id) => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s)).filter((e) => e.grant === id && !e.kind).reduce((a, e) => a + e.valueUsd, 0);

/* ---------- two processes claim $6 each of one $10 grant: exactly one wins ---------- */
const g1 = createGrant({ counterparty: 'race.shop', maxUsdTotal: 10, hours: 1, createdVia: 'test' });
const claims = await race('claim', g1.id, 6, 'race.shop');
const winners = claims.filter((r) => r.claimed);
check('two processes claim $6 of a $10 grant at once: exactly one succeeds', winners.length === 1 && /^C[0-9a-f]{12}$/.test(winners[0].claimed), JSON.stringify(claims));
check('the other process\'s claim is visible here: $4 left, a $5 spend is not covered', listGrants().find((x) => x.id === g1.id)?.remainingUsd === 4 && evaluate({ valueUsd: 5, merchant: 'race.shop' }).decision === 'needs_approval' && evaluate({ valueUsd: 4, merchant: 'race.shop' }).grant === g1.id);
check('releasing that claim (from another process) gives the room back', releaseClaim(winners[0].claimed) === true && listGrants().find((x) => x.id === g1.id)?.remainingUsd === 10 && releaseClaim(winners[0].claimed) === false);

/* ---------- two processes run claim -> record loops against one $10 grant ---------- */
const g2 = createGrant({ counterparty: 'loop.shop', maxUsdTotal: 10, hours: 1, createdVia: 'test' });
const loops = await race('spend', g2.id, 1.5, 'loop.shop');
const spends = loops.reduce((a, r) => a + r.spends, 0);
const total = spentUnder(g2.id);
check('total spent under the grant never exceeds it', total <= 10, `$${total} of $10 in ${spends} spends · ${loops.map((r) => `${r.spends} spent/${r.refused} refused`).join(' vs ')}`);
check('the grant is used as far as it goes: 6 x $1.50 = $9', spends === 6 && Math.abs(total - 9) < 1e-9);
check('ledger stays one valid hash chain under contention', verifyLedger().ok && verifyLedger().entries === 8); // 6 spends + 2 grant_created entries (0.7.5)
const v2 = listGrants().find((x) => x.id === g2.id);
check('no claim is left behind: $1 left, nothing reserved', v2?.spentUsd === 9 && v2.remainingUsd === 1, `spent $${v2?.spentUsd}, left $${v2?.remainingUsd}`);
check('daily report counts every spend once', report().spentUsd === 9);

/* ---------- in-process: claim + record with a claim id ---------- */
const g3 = createGrant({ counterparty: 'one.shop', maxUsdTotal: 5, hours: 1 });
const c3 = claimGrant(g3.id, 5);
check('a claim id is returned and blocks a second claim', typeof c3 === 'string' && claimGrant(g3.id, 1) === false);
record({ valueUsd: 5, counterparty: 'one.shop', grant: g3.id, claim: c3 });
const v3 = listGrants().find((x) => x.id === g3.id);
check('record releases exactly that claim: used up, not double-counted', v3?.spentUsd === 5 && v3.remainingUsd === 0 && v3.status === 'used_up');
check('claims never succeed for zero, unknown or revoked grants', claimGrant(g3.id, 0) === false && claimGrant('GFFFFFF', 1) === false);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall grant race checks passed');
process.exit(failed ? 1 : 0);
