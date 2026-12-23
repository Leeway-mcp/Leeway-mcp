// Break Leeway round 1 regression test (87): LEEWAY_COUNTERPARTY_LIMITS applies to a spend's parties (x402 pay-to, token
// recipients, spenders) as well as its counterparty, and counts what reached the address as a party today.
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
if (mode === 'party-budget') {
  const P = await import('../src/policy.js');
  const PAYTO = '0x5555555555555555555555555555555555555555', OTHER = '0x6666666666666666666666666666666666666666';
  const res = {};
  const a = P.evaluate({ valueUsd: 8, merchant: 'api.example.com', parties: [PAYTO] });
  res.first = a.decision;
  if (a.decision === 'allow') P.record({ valueUsd: 8, counterparty: 'api.example.com', memo: 'x402', policy: a });
  const b = P.evaluate({ valueUsd: 5, merchant: 'api.example.com', parties: [PAYTO] });
  res.second = { decision: b.decision, reasons: b.reasons };
  res.otherParty = P.evaluate({ valueUsd: 5, merchant: 'api.example.com', parties: [OTHER] }).decision;
  const c = P.evaluate({ valueUsd: 5, recipient: PAYTO });
  res.direct = { decision: c.decision, reasons: c.reasons };
  res.small = P.evaluate({ valueUsd: 2, merchant: 'api.example.com', parties: [PAYTO] }).decision;
  out(res);
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-party-budget-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keyEnv = { LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), R1_OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
const sub = (n) => { const d = path.join(root, n); fs.mkdirSync(d); return d; };
// 87: a counterparty budget also binds the address when it is a party (the x402 pay-to) of a spend to another counterparty
{
  const d = sub('party');
  const env = stateEnv(d, { LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_NEW_RECIPIENT: 'off', LEEWAY_COUNTERPARTY_LIMITS: '0x5555555555555555555555555555555555555555=10' });
  const r = child(['party-budget'], env);
  check('87: control: $8 to api.example.com paying 0x5555 (budget $10) is allowed', r.first === 'allow', r.first);
  check('87: a further $5 with the same pay-to needs approval: above the pay-to\'s daily budget', r.second.decision === 'needs_approval' && r.second.reasons.some((x) => /above daily budget for 0x5555/.test(x) && /\$8\.00 of \$10/.test(x)), r.second);
  check('87: and a direct $5 to 0x5555 counts the $8 it received as a party', r.direct.decision === 'needs_approval' && r.direct.reasons.some((x) => /above daily budget for 0x5555/.test(x)), r.direct);
  check('87: control: another pay-to, or $2 within the budget, is allowed', r.otherParty === 'allow' && r.small === 'allow', { other: r.otherParty, small: r.small });
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} party budget check(s) failed` : '\nall party budget checks passed');
process.exit(failed ? 1 : 0);
