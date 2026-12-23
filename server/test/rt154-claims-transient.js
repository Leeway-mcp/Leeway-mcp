// 1.5.4 red team (round 1, 76 variant): a reservations file that cannot be read for a moment (Windows: another program
// holds it, EBUSY / EPERM) must never be read as "no reservations" and then written over. The fix checks it with
// claimsProblem() first, then reads it again through readClaims() -> fileClaims(), which returns [] on the same error:
// one failed read between the two and the next writeClaims() replaces the file without the reservations in flight,
// a sent one (an authorization that already left, markSent) included.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt154-claims-'));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '5',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_NEW_RECIPIENT: 'off',
});
const P = await import('../src/policy.js');
const claimsFile = path.join(dir, 'ledger.claims.json');

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${ok ? '' : ` (${detail})`}`); if (!ok) failed++; };

// fail the n-th read of the reservations file once, with a transient Windows sharing error
const realRead = fs.readFileSync;
let reads = 0, failAt = 0;
fs.readFileSync = function (p, ...rest) {
  if (failAt && String(p) === claimsFile && ++reads === failAt) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${p}'`), { code: 'EBUSY' });
  return realRead.call(this, p, ...rest);
};

const lost = [];
const denied = [];
for (let n = 1; n <= 16; n++) {
  try { fs.rmSync(claimsFile, { force: true }); } catch { /* none */ }
  // an authorization that already left the process: its reservation must survive until the spend is in the ledger
  const sent = P.markSent({ valueUsd: 3, counterparty: 'shop.example', memo: 'x402 shop.example authorization sent' });
  const before = P.evaluate({ valueUsd: 1, merchant: 'shop.example' });
  reads = 0; failAt = n;
  let r;
  try { r = P.reserveSpend(before, 1); } catch (e) { r = { threw: e.code ?? e.message }; }
  failAt = 0;
  const doc = JSON.parse(realRead(claimsFile, 'utf8'));
  const kept = doc.claims.some((x) => x.id === sent && x.sent);
  if (!kept) lost.push({ n, reads, result: r.claim ? 'reserved' : r.threw ?? r.policy?.decision });
  if (!r.claim) denied.push(n);
  // tidy up: the new reservation (if any) is released; the sent one stays for the next round's file reset
  if (r.claim) P.releaseClaim(r.claim);
}
check('76 variant: a transient read error on the reservations file never drops a sent reservation', lost.length === 0, JSON.stringify(lost));
check('control: the same transient error at least refuses some reservations (it was seen)', denied.length > 0 || lost.length > 0, JSON.stringify(denied));
fs.readFileSync = realRead;
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
