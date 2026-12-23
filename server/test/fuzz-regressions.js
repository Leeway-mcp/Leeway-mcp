// Regression tests for what the invariant fuzzer (test/invariant-fuzz.js) found, each reduced to its minimal repro.
// Offline; every file under a temp folder (HOME and the state paths point there before src/ is imported).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-fuzz-reg-'));
Object.assign(process.env, {
  HOME: dir, USERPROFILE: dir, APPDATA: path.join(dir, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(dir, 'AppData', 'Local'),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  // a micro-allowance above the per-transaction limit (F2)
  LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '4.5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '6', LEEWAY_MICRO_DAILY_USD: '10', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
});
for (const k of ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENT_ID', 'LEEWAY_RESERVATION_TTL_SECONDS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS']) delete process.env[k];
for (const d of [path.join(dir, 'AppData', 'Roaming'), path.join(dir, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });

const P = await import('../src/policy.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const near = (a, b) => Math.abs(a - b) < 1e-9;
const A = '0x1a2b3c4d5e6f708192a3b4c5d6e7f80912a3b4c5', B = '0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';
const remaining = () => P.evaluate({ valueUsd: 0, recipient: A }).remainingTodayUsd;
const claimsFile = path.join(dir, '.leeway-mcp', 'ledger.claims.json');
const fileClaims = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims; } catch { return []; } };

/* ---- F1: an open reservation was copied into ledger.claims.json by the next plain claim, and counted twice ----
   Fuzzer: seed 20021 (no-leak: a live claim left after a revoke, next to the crashed reservation it duplicated).
   readClaims() returns the file claims plus the open reservations of the ledger; reserveSpend (and claimGrant,
   probationClaim, claimMandate, dropClaim) wrote that whole list back, so the reservation also became a file claim:
   counted twice while open, and still counted (from the file) after it settled or was released, until its TTL. */
{
  const p1 = P.evaluate({ valueUsd: 4, recipient: A });
  const r1 = P.reserveSpend(p1, 4, Date.now(), { reservation: { protocol: 'x402-upto' } });
  check('F1 setup: a $4 authorized maximum is reserved in the ledger', P.isReservationId(r1.claim) && near(remaining(), 6), JSON.stringify({ claim: r1.claim, remaining: remaining() }));
  const p2 = P.evaluate({ valueUsd: 1, recipient: B });
  const r2 = P.reserveSpend(p2, 1);
  check('F1: a second, plain spend in flight: the reservation still counts once ($5 left, not $1)', near(remaining(), 5), `remaining $${remaining()}`);
  check('F1: the claims file holds only the plain claim (the reservation lives in the ledger)', fileClaims().every((x) => !x.reservation && !P.isReservationId(x.id)), JSON.stringify(fileClaims()));
  P.record({ valueUsd: 1, counterparty: B, claim: r2.claim, policy: p2 });
  P.record({ valueUsd: 0, counterparty: A, claim: r1.claim, policy: p1 });
  check('F1: once the reservation settled at $0, nothing of it is held ($9 left)', near(remaining(), 9), `remaining $${remaining()}`);
  check('F1: no claim is left behind', fileClaims().length === 0, JSON.stringify(fileClaims()));
  // a copy an earlier build wrote into the claims file is not counted (the ledger is the record of a reservation)
  const r3 = P.reserveSpend(P.evaluate({ valueUsd: 2, recipient: A }), 2, Date.now(), { reservation: { protocol: 'x402-upto' } });
  const copy = { id: r3.claim, reservation: true, protocol: 'x402-upto', usd: 2, maxUsd: 2, settledUsd: 0, who: A, at: Date.now(), pid: null, until: Date.now() + 600_000, seq: 1 };
  fs.writeFileSync(claimsFile, JSON.stringify({ claims: [copy] }));
  check('F1: a stale reservation copy in the claims file does not count twice ($7 left)', near(remaining(), 7), `remaining $${remaining()}`);
  P.releaseClaim(r3.claim);
  check('F1: released, the stale copy holds nothing ($9 left)', near(remaining(), 9), `remaining $${remaining()}`);
}

/* ---- F2: a micro-allowance above the per-transaction limit let payments above that limit through without a human ----
   Fuzzer: seed 20021 (per-tx: a policy-only x402 payment of $1.05 with LEEWAY_PER_TX_LIMIT_USD=1 and
   LEEWAY_MICRO_ALLOWANCE_USD=2). The micro-allowance branch skipped the per-transaction check, so an owner who lowered the
   per-transaction limit below the micro-allowance (a tightening, applied at once) still had payments up to the
   micro-allowance signed without approval. */
{
  const at = P.evaluate({ valueUsd: 4.5, recipient: B });
  check('F2: at the per-transaction limit ($4.50, micro-allowance $6) the policy allows it', at.decision === 'allow', JSON.stringify(at.reasons));
  const above = P.evaluate({ valueUsd: 5, recipient: B });
  check('F2: above the per-transaction limit, within the micro-allowance ($5): a human decides', above.decision === 'needs_approval' && above.reasons.some((r) => /per-transaction limit/.test(r)), JSON.stringify(above));
  const r = P.reserveSpend(above, 5);
  check('F2: and nothing is reserved for it without one', !r.claim && r.policy.decision === 'needs_approval', JSON.stringify(r.policy?.reasons));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
