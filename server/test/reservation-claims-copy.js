// A ledger reservation (an authorized maximum, R…) is counted from the ledger only, never also from the claims file.
// Before the fix, every claims-file write (reserveSpend, claimGrant, a mandate claim) rewrote the file from readClaims(),
// which includes the ledger reservations shaped as claims, so each open reservation was copied into ledger.claims.json and
// then counted twice (from the file and from the ledger), and its copy kept counting after it settled, until its `until`.
//   - an open $5 reservation and a $1 claim: $6 at risk of a $12 daily limit, a $3 payment still fits
//   - the claims file holds the $1 claim only
//   - after the reservation settles at $1, $2 counts (the $1 spend and the $1 claim), not the stale $5 copy
// Offline; every file under a temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rescopy-'));
const log = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER ?? 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '12', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '5',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_DAILY_USD: '50',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_RESERVATION_TTL_SECONDS: '900',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENT_ID']) delete process.env[k];

const { evaluate, reserveSpend, record, openReservation } = await import('../src/policy.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const claimsFile = path.join(dir, 'ledger.claims.json');
const fileIds = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims.map((x) => x.id); } catch { return []; } };
const remaining = () => evaluate({ valueUsd: 0.01, merchant: 'probe.example' }).remainingTodayUsd;

const r = openReservation({ usd: 5, counterparty: 'max.example', protocol: 'x402-upto' });
check('a $5 reservation is open', /^R[0-9a-f]{16}$/.test(r.reservation), JSON.stringify(r));
const c = reserveSpend(evaluate({ valueUsd: 1, merchant: 'other.example' }), 1);
check('a $1 claim is reserved next to it', /^C[0-9a-f]{12}$/.test(String(c.claim)), JSON.stringify(c.policy?.reasons));
check('the claims file holds the $1 claim only, no copy of the ledger reservation', JSON.stringify(fileIds()) === JSON.stringify([c.claim]), JSON.stringify(fileIds()));
check('$6 counts against the $12 daily limit ($6 left), not $11', Math.abs(remaining() - 6) < 1e-9, String(remaining()));
const p3 = evaluate({ valueUsd: 3, merchant: 'third.example' });
check('a $3 payment still fits', p3.decision === 'allow', p3.reasons.join(' | '));
record({ valueUsd: 1, counterparty: 'max.example', memo: 'settled', claim: r.reservation });
check('after the reservation settles at $1, $2 counts ($10 left): no stale $5 copy', Math.abs(remaining() - 10) < 1e-9, String(remaining()));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
