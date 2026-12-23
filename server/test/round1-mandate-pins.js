// Break Leeway round 1 regression test (32/68): intent-mandate allowance pins are priced (USD stablecoins at $1), refused
// above max_per_tx_usd or when they cannot be priced, shown with symbol, decimals and USD, and charged to the mandate
// budget (mandate_used allowanceUsd), so a pin can no longer be re-granted for $0 up to max_transactions.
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
if (mode === 'pin') {
  const P = await import('../src/policy.js');
  const I = await import('../src/intents.js');
  const signer = createPrivateKey(process.env.R1_OWNER_PRIV);
  const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
  const SPENDER = '0x4444444444444444444444444444444444444444';
  const OTHER_TOKEN = '0x7777777777777777777777777777777777777777';
  const base = { action: 'contract-call', chain: 'base-sepolia', contract: USDC, methods: ['0x095ea7b3'], max_total_usd: 10, max_per_tx_usd: 5, hours: 1, max_transactions: 3, purpose: 'test' };
  const res = {};
  const refused = (allowances) => { try { I.proposeIntent({ ...base, allowances }); return null; } catch (e) { return e.message; } };
  res.bigPin = refused([{ token: USDC, spender: SPENDER, amount_atomic: String(1_000_000_000n) }]); // 1,000 USDC in a $5-per-tx mandate
  res.unpricedPin = refused([{ token: OTHER_TOKEN, spender: SPENDER, amount_atomic: '1000' }]);
  const PIN = 4_000_000n; // 4 USDC
  const prop = I.proposeIntent({ ...base, allowances: [{ token: USDC, spender: SPENDER, amount_atomic: String(PIN) }] });
  res.shown = prop.scope.allowances[0];
  I.decideIntent(prop.id, 'approve', 'owner', { signer });
  const data = '0x095ea7b3' + SPENDER.slice(2).padStart(64, '0') + PIN.toString(16).padStart(64, '0');
  const sim = (amt) => ({ asset_changes: [], granted_allowances: [{ token: USDC, spender: SPENDER, amount: String(amt) }], value_out_usd_exact: 0, value_out_usd: 0, traced: true, reputation: 'checked', warnings: [], policy: {} });
  const prior = () => ({ ...P.evaluate({ valueUsd: 0, recipient: USDC }), decision: 'needs_approval' });
  res.covered = [];
  for (let k = 0; k < 3; k++) {
    const r = I.coverByMandate(I.txFact({ chain: 'base-sepolia', to: USDC, data, sim: sim(PIN), strict: null }), prior());
    res.covered.push(r.claim ? true : (r.refused ?? []).map((x) => x.why).join(' | '));
    if (r.claim) P.record({ valueUsd: 0, counterparty: USDC, memo: 'approve', mandate: r.mandate, claim: r.claim });
  }
  const v = I.getIntent(prop.id);
  Object.assign(res, { spent: v.spent_usd, remaining: v.remaining_usd, tx: v.transactions });
  res.entryAllowanceUsd = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').split('\n').filter((l) => l.includes('"mandate_used"')).map((l) => JSON.parse(l).allowanceUsd);
  res.verify = P.verifyLedger().ok;
  out(res);
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-mandate-pins-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keyEnv = { LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), R1_OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
const sub = (n) => { const d = path.join(root, n); fs.mkdirSync(d); return d; };
// 32 / 68: allowance pins are priced, bounded by max_per_tx_usd and charged to the mandate budget
{
  const d = sub('pin');
  const env = stateEnv(d, { ...keyEnv, LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500' });
  const r = child(['pin'], env);
  check('32: a 1,000 USDC pin in a mandate of $5 per transaction is refused at propose time', /1,000 USDC .*above max_per_tx_usd/.test(r.bigPin ?? ''), r.bigPin);
  check('32: a pin in a token Leeway cannot price is refused (fail closed)', /cannot be charged to the mandate budget/.test(r.unpricedPin ?? ''), r.unpricedPin);
  check('32: the pin is shown with symbol, decimals and USD (not only the raw amount)', r.shown?.amount === '4' && r.shown?.symbol === 'USDC' && r.shown?.decimals === 6 && r.shown?.value_usd === 4 && r.shown?.amount_atomic === '4000000', r.shown);
  check('32: a 4 USDC pin in a $10 mandate is covered twice, then refused: only $2 of the budget is left', r.covered[0] === true && r.covered[1] === true && /above the \$2 left/.test(String(r.covered[2])), r.covered);
  check('32: each covered pin is charged: $8 spent, $2 left, 2 transactions', r.spent === 8 && r.remaining === 2 && r.tx === 2, { spent: r.spent, remaining: r.remaining, tx: r.tx });
  check('32: the mandate_used entries carry the charged allowance, and the ledger verifies', JSON.stringify(r.entryAllowanceUsd) === '[4,4]' && r.verify === true, r.entryAllowanceUsd);
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} mandate pin check(s) failed` : '\nall mandate pin checks passed');
process.exit(failed ? 1 : 0);
