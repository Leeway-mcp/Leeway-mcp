// 1.5.4 red team: LEEWAY_COUNTERPARTY_LIMITS on a spend's parties (round 1, 87) must hold when an intent mandate
// covers the spend too. claimMandate re-evaluates the spend with the parties of a policy file only
// (prior.policy_file.parties), so without a policy file the party budget the first evaluation raised disappears and the
// mandate covers it. reserveSpend reads prior.action.parties for the same reason; the mandate path should as well.
// Offline, mocks only: a throwaway ed25519 owner key made here, temp state, no network, nothing signed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';

const self = fileURLToPath(import.meta.url);
const mode = process.argv[2] || 'main';
const out = (o) => console.log('@@' + JSON.stringify(o));
const PAYTO = '0x5555555555555555555555555555555555555555';
const HOST = 'api.example.com';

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

if (mode === 'mandate') {
  const P = await import('../src/policy.js');
  const I = await import('../src/intents.js');
  const { X402_USDC } = await import('../src/data.js');
  const signer = createPrivateKey(process.env.R1_OWNER_PRIV);
  const res = {};
  const prop = I.proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: [HOST], max_total_usd: 50, max_per_tx_usd: 10, hours: 1, max_transactions: 10, purpose: 'red team' });
  I.decideIntent(prop.id, 'approve', 'owner', { signer });
  const fact = (usd) => ({ action: 'x402', chain: 'base-sepolia', host: HOST, asset: String(X402_USDC['base-sepolia'].address).toLowerCase(), scheme: 'exact', valueUsd: usd, reputationUnavailable: false });
  // $8 already reached the pay-to today (as a party of an x402 payment to HOST), under the mandate
  const a = P.evaluate({ valueUsd: 8, merchant: HOST, parties: [PAYTO], x402: true, x402Host: HOST });
  res.first = { decision: a.decision, reasons: a.reasons };
  const m1 = I.coverByMandate(fact(8), a.decision === 'allow' ? { ...a, decision: 'needs_approval' } : a);
  res.m1 = m1.claim ? true : (m1.refused ?? []).map((x) => x.why);
  if (m1.claim) P.record({ valueUsd: 8, counterparty: HOST, memo: 'x402 1', mandate: m1.mandate, claim: m1.claim, policy: a });
  // a further $5 with the same pay-to: above its $10 daily budget
  const b = P.evaluate({ valueUsd: 5, merchant: HOST, parties: [PAYTO], x402: true, x402Host: HOST });
  res.second = { decision: b.decision, reasons: b.reasons };
  const m2 = I.coverByMandate(fact(5), b);
  res.m2 = m2.claim ? true : (m2.refused ?? []).map((x) => x.why);
  if (m2.claim) P.record({ valueUsd: 5, counterparty: HOST, memo: 'x402 2', mandate: m2.mandate, claim: m2.claim, policy: b });
  res.partyToday = P.evaluate({ valueUsd: 0, recipient: PAYTO }).reasons;
  out(res);
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rt154-mandate-party-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keyEnv = { LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), R1_OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
{
  const d = path.join(root, 'm'); fs.mkdirSync(d);
  const env = stateEnv(d, { ...keyEnv, LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_NEW_RECIPIENT: 'off', LEEWAY_COUNTERPARTY_LIMITS: `${PAYTO}=10` });
  const r = child(['mandate'], env);
  check('control: the first $8 is covered by the x402 mandate', r.m1 === true, r);
  check('control: a further $5 to the same pay-to needs a human: above its daily budget', r.second.decision === 'needs_approval' && r.second.reasons.some((x) => /above daily budget for 0x5555/.test(x)), r.second);
  check('87 x mandate: the mandate does not cover a spend above the pay-to\'s LEEWAY_COUNTERPARTY_LIMITS budget', r.m2 !== true, r.m2);
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
