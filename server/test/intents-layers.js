// Intent mandates inside the policy layers (next/0.9 integration): a mandate is layer 1 (environment limits, grants,
// sessions, mandates; each spend charged to exactly one permission), then the policy file (layer 2) and the spend
// radar pause (layer 3) still apply and drop the mandate coverage when they tighten. Owner decision (2):
// LEEWAY_INTENT_DAILY_CAP_USD bounds everything mandates cover in one UTC day (default: the daily limit, tighten-only
// in the config file). Offline: test/fixtures/chain-stub.mjs answers RPC and APIs; a local mock x402 merchant.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-intent-layers-'));
const log = path.join(dir, 'ledger.jsonl');
const policyFile = path.join(dir, 'leeway.policy.json');
fs.writeFileSync(policyFile, JSON.stringify({ version: 1, description: 'mandate layering test', rules: [
  { name: 'big-x402', description: 'x402 above $2.60 needs the owner', when: { action: 'x402', usd: { min: 2.6 } }, effect: 'needs_approval' },
] }));
const ENV = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: policyFile,
  // no owner key: the mandate is approved unkeyed, so the suite sets the opt-out itself instead of relying on npm test
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_INTENT_DAILY_CAP_USD: '5',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_HTTP_LOOPBACK: 'on', LEEWAY_CONFIG: 'none',
};
Object.assign(process.env, ENV);
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_AGENTS')) delete process.env[k];
for (const k of ['LEEWAY_INTENT_MAX_HOURS', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_APPROVAL_TTL_MIN']) delete process.env[k];

const realFetch = globalThis.fetch;
const { A } = await import('./fixtures/chain-stub.mjs');
const P = await import('../src/policy.js');
const { evaluate, policy, setRadarPause, _clearRadarPause } = P;
const { proposeIntent, decideIntent } = await import('../src/intents.js');
const { payX402 } = await import('../src/execute.js');
const { parseConfig, mergeConfig } = await import('../src/configfile.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const refusedWhy = (r) => (r.mandate_refused || []).map((x) => x.why).join(' | ');

const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const HOST = `127.0.0.1:${merchant.address().port}`;
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (usd) => payX402(ctx, { url: `http://${HOST}/p/${Math.round(usd * 1e6)}`, fetchImpl: realFetch });

try {
  check('LEEWAY_INTENT_DAILY_CAP_USD is read (5)', policy.intentDailyCapUsd === 5, String(policy.intentDailyCapUsd));
  const m = decideIntent(proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: [HOST], max_total_usd: 20, max_per_tx_usd: 3, hours: 1, max_transactions: 20, purpose: 'layering test' }).id, 'approve', 'test');
  check('the mandate is active', m.status === 'active', m.status);

  const a = await pay(2);
  check('layer 1: a $2 payment is covered by the mandate', a.status === 'paid' && a.approved_by === `mandate:${m.id}`, `${a.status} ${a.approved_by ?? ''}`);

  const b = await pay(2.8);
  check('layer 2: a policy-file rule that tightens drops the mandate coverage (the owner decides)', b.status === 'pending_approval' && /policy file/.test(refusedWhy(b)) && /big-x402/.test(refusedWhy(b)), `${b.status} · ${refusedWhy(b)}`);

  setRadarPause({ rules: ['spend_spike'], minutes: 5 });
  const c = await pay(1.5);
  check('layer 3: the spend radar pause drops the mandate coverage', c.status === 'pending_approval' && /radar pause/.test(refusedWhy(c)), `${c.status} · ${refusedWhy(c)}`);
  _clearRadarPause();

  const d = await pay(2.5);
  check('after the pause, the mandate covers again ($4.50 of the $5 daily cap used)', d.status === 'paid' && d.approved_by === `mandate:${m.id}`, `${d.status} ${d.approved_by ?? ''}`);

  const e = await pay(1.5);
  check('owner decision (2): above LEEWAY_INTENT_DAILY_CAP_USD the mandate covers nothing ($4.50 + $1.50 > $5)', e.status === 'pending_approval' && /LEEWAY_INTENT_DAILY_CAP_USD/.test(refusedWhy(e)), `${e.status} · ${refusedWhy(e)}`);

  const used = lines().filter((x) => x.kind === 'mandate_used');
  check('exactly the two covered payments are mandate spends, each charged to the mandate only (no grant or session)', used.length === 2 && used.every((x) => x.mandate === m.id && !x.grant && !x.session), used.map((x) => x.valueUsd).join(','));
  check('the refused payments were not reserved against the mandate (no claim left behind)', !fs.existsSync(path.join(dir, 'ledger.claims.json')) || JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8')).claims.every((x) => !x.mandate));
} finally { merchant.close(); }

// default: the daily limit, whatever its value
const venv = { ...process.env, LEEWAY_DAILY_LIMIT_USD: '40' };
delete venv.LEEWAY_INTENT_DAILY_CAP_USD; delete venv.LEEWAY_POLICY_FILE;
const def = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(SRC('policy.js'))}).then((P) => console.log(P.policy.intentDailyCapUsd))`], { env: venv, encoding: 'utf8' });
check('LEEWAY_INTENT_DAILY_CAP_USD defaults to the daily limit', def.stdout.trim() === '40', def.stdout.trim() || def.stderr.slice(0, 200));

// config file: tighten-only
const merge = (env, text) => { const e = { ...env }; const st = mergeConfig(e, parseConfig(text).values); return { env: e, st }; };
let r = merge({}, 'LEEWAY_INTENT_DAILY_CAP_USD=3\n');
check('config file: lowers LEEWAY_INTENT_DAILY_CAP_USD', r.env.LEEWAY_INTENT_DAILY_CAP_USD === '3' && !r.st.errors.length);
r = merge({}, 'LEEWAY_INTENT_DAILY_CAP_USD=1000\n');
check('config file: cannot raise LEEWAY_INTENT_DAILY_CAP_USD above the daily limit default', r.env.LEEWAY_INTENT_DAILY_CAP_USD !== '1000' && r.st.ignored.some((x) => x.key === 'LEEWAY_INTENT_DAILY_CAP_USD'), JSON.stringify(r.env.LEEWAY_INTENT_DAILY_CAP_USD));
r = merge({ LEEWAY_INTENT_DAILY_CAP_USD: '20' }, 'LEEWAY_INTENT_DAILY_CAP_USD=8\n');
check('config file: min(environment, file)', r.env.LEEWAY_INTENT_DAILY_CAP_USD === '8' && r.st.tightened.includes('LEEWAY_INTENT_DAILY_CAP_USD'));

if (failed) { console.log(`\n${failed} intent layering check(s) failed`); process.exit(1); }
console.log('\nall intent layering checks passed');
