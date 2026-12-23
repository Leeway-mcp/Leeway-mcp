// 1.5.4 red team (round 1, 79 follow-up): revoking a grant writes grant_revoked to the ledger first, then revokedAt to
// grants.json. When the ledger cannot be written (a read-only ledger.jsonl, a full disk: round 1, 37), record() still
// lets spends through via the pending-spend journal, so the owner's revoke must still stop the grant.
// Offline, temp state, a throwaway owner key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt154-revoke-ro-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_HOME') delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'),
  LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_SANCTIONS: 'off', LEEWAY_NEW_RECIPIENT: 'off',
});
const P = await import('../src/policy.js');
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? '✓' : '✕'} ${name}${detail !== undefined ? `  · ${JSON.stringify(detail)}` : ''}`); if (!ok) failed++; };

const g = P.createGrant({ counterparty: 'api.example.com', maxUsdTotal: 40, maxUsdPerTx: 20, hours: 12, signer: privateKey });
check('control: the grant covers a $15 spend', P.evaluate({ valueUsd: 15, merchant: 'api.example.com' }).grant === g.id);
const log = path.join(dir, 'ledger.jsonl');
fs.chmodSync(log, 0o444); // the ledger cannot be written now
let threw = null;
let rv = null;
try { rv = P.revokeGrant(g.id, 'owner'); } catch (e) { threw = `${e.code ?? ''} ${e.message}`.slice(0, 160); }
const after = P.evaluate({ valueUsd: 15, merchant: 'api.example.com' });
let spent = null;
if (after.grant) { try { spent = P.record({ valueUsd: 15, counterparty: 'api.example.com', memo: 'after revoke', grant: after.grant, policy: after }); } catch (e) { spent = e.message; } }
check('79 follow-up: a revoke while the ledger cannot be written still stops the grant', !after.grant, { threw, decision: after.decision, grant: after.grant ?? null, spentVia: spent?.pending ? 'journal' : spent ? 'ledger' : null });
check('79 follow-up: the answer says the ledger entry is missing', /could not be written to the ledger/.test(rv?.ledger_warning ?? ''), rv?.ledger_warning ?? threw);
fs.chmodSync(log, 0o644);
let again = null;
try { P.revokeGrant(g.id, 'owner'); again = 'ok'; } catch (e) { again = e.message; }
const inLedger = fs.readFileSync(log, 'utf8').split('\n').some((l) => l.includes('"grant_revoked"') && l.includes(g.id));
check('79 follow-up: once the ledger can be written, revoking again writes grant_revoked', again === 'ok' && inLedger, { again, inLedger });
let third = null;
try { P.revokeGrant(g.id, 'owner'); } catch (e) { third = e.message; }
check('control: a third revoke is refused as already revoked', /already revoked/.test(third ?? ''), third);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
