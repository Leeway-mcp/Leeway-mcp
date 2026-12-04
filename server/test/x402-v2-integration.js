// x402 v2 integrated with next/0.9: an `upto` payment is charged its authorised MAXIMUM everywhere (intent mandates,
// policy-file budgets, spend radar figures, per-agent budgets), a mandate covering x402 matches on the scheme too,
// and the policy file's chain / asset conditions understand the new networks (polygon-amoy, CAIP-2 ids).
// Offline: an in-process mock merchant (fetchImpl) and test/fixtures/chain-stub.mjs for the token reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402v2-int-'));
const policyFile = path.join(dir, 'leeway.policy.json');
fs.writeFileSync(policyFile, JSON.stringify({ version: 1, description: 'x402 v2 integration', rules: [
  { name: 'amoy-usdc', description: 'x402 in USDC on Polygon Amoy', when: { action: 'x402', chain: 'polygon-amoy', asset: 'usdc' }, effect: 'allow', budget: { per_tx_usd: 0.6, daily_usd: 1, over: 'needs_approval' } },
  { name: 'no-polygon-mainnet', when: { action: 'x402', chain: 'polygon' }, effect: 'deny' },
] }));
const tok = `lwa_${randomBytes(32).toString('base64url')}`;
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: policyFile,
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.05',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,polygon-amoy,polygon', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'alpha', name: 'Alpha', tokenHash: createHash('sha256').update(tok).digest('hex'), profile: 'full', dailyLimitUsd: 2 }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  STUB_ALLOWANCE: '100000000',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k === 'STUB_TOKEN_VERSION') delete process.env[k];

await import('./fixtures/chain-stub.mjs');
const A = await import('../src/agents.js');
const { agentBudget } = await import('../src/policy.js');
const { payX402 } = await import('../src/execute.js');
const { proposeIntent, decideIntent, mandateRefused } = await import('../src/intents.js').then((m) => ({ ...m, mandateRefused: null }));
const { contextFor } = await import('../src/tools.js');
const { spendReport, snapshotFor } = await import('../src/radar.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const lines = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const refused = (r) => (r.mandate_refused || []).map((x) => x.why).join(' | ');

const AMOY = '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', POLYGON = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const PAY_TO = '0x2222222222222222222222222222222222222222', FACILITATOR = '0x3333333333333333333333333333333333333333';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const HOST = 'api.weather.example';
// /<scheme>-<net>?max=<atomic>&settle=<atomic>: 402 with one option; any signed payment is accepted, and an upto
// receipt reports `settle` (less than the maximum)
const merchant = async (input, init = {}) => {
  const u = new URL(String(input));
  const [scheme, net] = u.pathname.slice(1).split('-');
  const max = u.searchParams.get('max'), settle = u.searchParams.get('settle') ?? max;
  const hdr = init.headers?.['PAYMENT-SIGNATURE'];
  if (hdr) return new Response('{"data":"ok"}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x' + 'ab'.repeat(32), amount: settle }) } });
  const network = net === 'polygon' ? 'eip155:137' : 'eip155:80002', asset = net === 'polygon' ? POLYGON : AMOY, name = net === 'polygon' ? 'USD Coin' : 'USDC';
  const option = { scheme, network, amount: max, asset, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name, version: '2', ...(scheme === 'upto' && { facilitatorAddress: FACILITATOR }) } };
  return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: u.href }, accepts: [option] }) } });
};
const alpha = A.getAgent('alpha');
const ctx = { ...contextFor(alpha), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (scheme, net, max, settle) => payX402(ctx, { url: `https://${HOST}/${scheme}-${net}?max=${Math.round(max * 1e6)}${settle != null ? `&settle=${Math.round(settle * 1e6)}` : ''}`, fetchImpl: merchant });

check('the agent is active', alpha?.status === 'active');
// mandates match on the scheme
const mExact = decideIntent(proposeIntent({ action: 'x402', chain: 'polygon-amoy', counterparties: [HOST], max_total_usd: 5, max_per_tx_usd: 1, hours: 1, max_transactions: 10, purpose: 'exact only', agent: 'alpha' }).id, 'approve', 'test');
check('an x402 mandate on polygon-amoy is accepted (new network), exact by default', mExact.status === 'active' && JSON.stringify(mExact.scope.schemes) === '["exact"]', JSON.stringify(mExact.scope.schemes));
const r1 = await pay('upto', 'amoy', 0.5, 0.1);
check('an upto payment is not covered by an exact-only mandate (the scheme must match)', r1.status === 'pending_approval' && /scheme upto is not one the mandate names/.test(refused(r1)), `${r1.status} · ${refused(r1)}`);
const mUpto = decideIntent(proposeIntent({ action: 'x402', chain: 'polygon-amoy', counterparties: [HOST], schemes: ['upto'], max_total_usd: 5, max_per_tx_usd: 1, hours: 1, max_transactions: 10, purpose: 'upto', agent: 'alpha' }).id, 'approve', 'test');
const r2 = await pay('upto', 'amoy', 0.5, 0.1);
check('an upto mandate covers the upto payment', r2.status === 'paid' && r2.approved_by === `mandate:${mUpto.id}`, `${r2.status} ${r2.approved_by ?? ''} ${refused(r2)}`);
check('upto: the merchant reported $0.10 settled, the ledger and the mandate are charged the $0.50 maximum', r2.settled_reported_usd === 0.1 && lines().filter((e) => e.kind === 'mandate_used').map((e) => e.valueUsd).join() === '0.5', JSON.stringify(lines().filter((e) => e.kind === 'mandate_used').map((e) => e.valueUsd)));
const r3 = await pay('exact', 'amoy', 0.3);
check('an exact payment is not covered by the upto-only mandate, the exact one covers it', r3.status === 'paid' && r3.approved_by === `mandate:${mExact.id}`, `${r3.status} ${r3.approved_by ?? ''}`);
check('the policy file matches chain polygon-amoy and asset usdc (rule amoy-usdc)', lines().filter((e) => e.kind === 'mandate_used').every((e) => e.rules?.matched?.includes('amoy-usdc') && e.action?.chain === 'polygon-amoy'), JSON.stringify(lines().filter((e) => e.kind === 'mandate_used').map((e) => e.rules)));
// policy-file budgets see the maximum
const r4 = await pay('upto', 'amoy', 0.7, 0.05);
check('policy file per-tx budget ($0.60) applies to the upto maximum ($0.70), not the $0.05 settled: the mandate coverage drops', r4.status === 'pending_approval' && /per-transaction budget/.test(refused(r4)), `${r4.status} · ${refused(r4)}`);
const r5 = await pay('upto', 'amoy', 0.3, 0.01);
check('policy file daily budget ($1) counts the earlier maxima ($0.50 + $0.30 + $0.30 > $1)', r5.status === 'pending_approval' && /daily budget/.test(refused(r5)), `${r5.status} · ${refused(r5)}`);
const r6 = await pay('exact', 'polygon', 0.02);
check('the policy file\'s chain condition knows polygon (deny rule), via a CAIP-2 id', r6.status === 'blocked' && (r6.policy?.reasons || []).some((x) => /no-polygon-mainnet/.test(x)), `${r6.status} ${(r6.policy?.reasons || []).join('; ')}`);
// radar and the agent's budget see the maxima
const rep = spendReport({ period: '1d', groupBy: 'tool', snapshot: snapshotFor('alpha') });
const x402 = rep.groups.find((g) => g.key === 'x402');
check('spend radar counts the upto maximum ($0.50 + exact $0.30 = $0.80)', Math.abs((x402?.spentUsd ?? 0) - 0.8) < 1e-9, JSON.stringify(rep.groups));
const b = agentBudget('alpha');
check('the agent\'s own budget is charged the maximum ($0.80 of $2)', Math.abs(b.spentTodayUsd - 0.8) < 1e-9 && Math.abs(b.remainingTodayUsd - 1.2) < 1e-9, `${b.spentTodayUsd} / ${b.remainingTodayUsd}`);
check('every entry carries the agent', lines().every((e) => e.agentId === 'alpha'), lines().filter((e) => e.agentId !== 'alpha').map((e) => e.kind ?? 'spend').join(','));

if (failed) { console.log(`\n${failed} x402 v2 integration check(s) failed`); process.exit(1); }
console.log('\nall x402 v2 integration checks passed');
