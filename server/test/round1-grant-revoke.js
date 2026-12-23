// Break Leeway round 1 regression test (79): revoking a grant writes grant_revoked to the hash-chained ledger first, so
// with an owner key an edit of grants.json (revokedAt removed) does not bring the revoked grant back.
// Offline, mocks only: a throwaway ed25519 owner key made here, temp state, no network, nothing signed on chain.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';

const self = fileURLToPath(import.meta.url);
const mode = process.argv[2] || 'main';
const out = (o) => console.log('@@' + JSON.stringify(o));

function stateEnv(dir, extra = {}) {
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  return {
    ...keep, LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
    LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'),
    LEEWAY_POLICY_FILE: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
    LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
    LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
    LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_SANCTIONS: 'off',
    ...extra,
  };
}
function child(args, env) {
  const r = spawnSync(process.execPath, [self, ...args], { env, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) { console.error(r.stdout, r.stderr); throw new Error(`child ${args[0]} gave no result (exit ${r.status})`); }
  return JSON.parse(line.slice(2));
}

/* ---------------- children ---------------- */
if (mode === 'revoke') {
  const P = await import('../src/policy.js');
  const signer = createPrivateKey(process.env.R1_OWNER_PRIV);
  const g = P.createGrant({ counterparty: 'api.example.com', maxUsdTotal: 40, maxUsdPerTx: 20, hours: 12, signer });
  const before = P.evaluate({ valueUsd: 15, merchant: 'api.example.com' }).decision;
  P.revokeGrant(g.id, 'owner');
  const revokedDecision = P.evaluate({ valueUsd: 15, merchant: 'api.example.com' }).decision;
  let again = null;
  try { P.revokeGrant(g.id, 'owner'); } catch (e) { again = e.message; }
  const ledger = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8');
  out({ id: g.id, before, revokedDecision, again, grantRevokedInLedger: ledger.split('\n').some((l) => l.includes('"grant_revoked"') && l.includes(g.id)), verify: P.verifyLedger().ok });
  process.exit(0);
}
if (mode === 'revoke-after-edit') {
  const P = await import('../src/policy.js');
  const r = P.evaluate({ valueUsd: 15, merchant: 'api.example.com' });
  out({ decision: r.decision, grant: r.grant ?? null, status: P.listGrants().find((g) => g.id === process.argv[3])?.status });
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-grant-revoke-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keyEnv = { LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), R1_OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
const sub = (n) => { const d = path.join(root, n); fs.mkdirSync(d); return d; };
// 79: revoke is recorded in the ledger; deleting revokedAt does not revive the owner-signed grant
{
  const d = sub('revoke');
  const env = stateEnv(d, { ...keyEnv, LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '500', LEEWAY_GRANT_MAX_USD: '50', LEEWAY_GRANT_MAX_HOURS: '24' });
  const a = child(['revoke'], env);
  check('79: control: signed grant covers $15, revoked grant does not', a.before === 'allow' && a.revokedDecision === 'needs_approval', a);
  check('79: revokeGrant writes a grant_revoked ledger entry, and the ledger verifies', a.grantRevokedInLedger === true && a.verify === true, a);
  check('79: a second revoke is refused as already revoked', /already revoked/.test(a.again ?? ''), a.again);
  const gf = path.join(d, 'grants.json');
  const db = JSON.parse(fs.readFileSync(gf, 'utf8'));
  const list = Array.isArray(db) ? db : db.grants;
  for (const x of list) if (x.id === a.id) { delete x.revokedAt; delete x.revokedBy; }
  fs.writeFileSync(gf, JSON.stringify(db, null, 2));
  const b = child(['revoke-after-edit', a.id], env);
  check('79: with an owner key, a hand edit of grants.json does not revive the revoked grant', b.decision === 'needs_approval' && !b.grant && b.status === 'revoked', b);
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} grant revocation check(s) failed` : '\nall grant revocation checks passed');
process.exit(failed ? 1 : 0);
