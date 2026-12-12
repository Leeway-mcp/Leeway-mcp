// Multi-agent mode integrated with the next/0.9 features: intent mandates bound to one agent, agentId on every
// ledger entry type (spends incl. mandate_used, approval_used / approval_decided, grant_created, session_started /
// session_ended, mandate_created / mandate_ended, the radar events), and agent-scoped radar and intent views.
// Offline: a local mock x402 merchant, and test/fixtures/chain-stub.mjs answers token reads.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agents-09-'));
const registry = path.join(dir, 'agents.json');
const log = path.join(dir, 'ledger.jsonl');
const tok = () => `lwa_${randomBytes(32).toString('base64url')}`;
const sha = (t) => createHash('sha256').update(t).digest('hex');
const T = { alpha: tok(), beta: tok() };
fs.writeFileSync(registry, JSON.stringify({ agents: [
  { id: 'alpha', name: 'Alpha', tokenHash: sha(T.alpha), profile: 'full', dailyLimitUsd: 40 },
  { id: 'beta', name: 'Beta', tokenHash: sha(T.beta), profile: 'full', dailyLimitUsd: 40 },
] }, null, 2));
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_PROFILE: 'full', LEEWAY_TOOLS: '', LEEWAY_SESSION_HTTP_LOOPBACK: 'on',
  LEEWAY_AGENTS_FILE: registry, LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '', LEEWAY_HTTP_TOKEN: '', LEEWAY_ADMIN_TOKEN: '', LEEWAY_POLICY_FILE: '',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_MAX') || k.startsWith('LEEWAY_GRANT_MAX')) delete process.env[k];

const realFetch = globalThis.fetch;
const { A: ADDR } = await import('./fixtures/chain-stub.mjs');
const A = await import('../src/agents.js');
const P = await import('../src/policy.js');
const { createGrant, createSession, endSession } = P;
const { payX402 } = await import('../src/execute.js');
const { decide } = await import('../src/approvals.js');
const { proposeIntent, decideIntent, endIntent, listIntents, getIntent } = await import('../src/intents.js');
const { contextFor } = await import('../src/tools.js');
const { snapshotFor, spendReport } = await import('../src/radar.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: ADDR.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const HOST = `127.0.0.1:${merchant.address().port}`;
const alpha = A.getAgent('alpha'), beta = A.getAgent('beta');
const ctxOf = (agent) => ({ ...contextFor(agent), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) });
const pay = (agent, usd, extra = {}) => payX402(ctxOf(agent), { url: `http://${HOST}/p/${Math.round(usd * 1e6)}`, fetchImpl: realFetch, ...extra });

try {
  check('both agents are active', alpha?.status === 'active' && beta?.status === 'active');
  /* ---------- intent mandates are bound to one agent ---------- */
  check('multi-agent mode: a mandate must name an agent', throws(() => proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: [HOST], max_total_usd: 10, max_per_tx_usd: 3, hours: 1, max_transactions: 5, purpose: 'no agent' }), /bound to one agent/));
  const p = proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: [HOST], max_total_usd: 10, max_per_tx_usd: 3, hours: 1, max_transactions: 5, purpose: 'alpha data', agent: 'alpha' });
  check('the agent is part of the scope (and its hash)', p.scope.agent === 'alpha', JSON.stringify(p.scope.agent));
  const m = decideIntent(p.id, 'approve', 'test');
  check('alpha\'s mandate is active', m.status === 'active', m.status);
  const a1 = await pay(alpha, 2);
  check('alpha: covered by its own mandate', a1.status === 'paid' && a1.approved_by === `mandate:${m.id}`, `${a1.status} ${a1.approved_by ?? ''}`);
  const b1 = await pay(beta, 2);
  check('beta: alpha\'s mandate never covers it (normal approval flow)', b1.status === 'pending_approval' && !(b1.mandate_refused || []).length, `${b1.status} ${JSON.stringify(b1.mandate_refused ?? [])}`);
  check('views: beta does not see alpha\'s mandate; alpha does', listIntents({ agent: 'beta' }).length === 0 && listIntents({ agent: 'alpha' }).some((x) => x.id === m.id) && getIntent(m.id, Date.now(), { agent: 'beta' }) === null);

  /* ---------- an approval decided for beta, used by beta ---------- */
  decide(b1.approval_id, 'approve', 'test');
  const b2 = await pay(beta, 2, { approvalId: b1.approval_id });
  check('beta: pays with its own approval', b2.status === 'paid' && b2.approved_by === b1.approval_id, b2.status);
  const denied = await payX402(ctxOf(beta), { url: 'https://bad.example/p/1000000', fetchImpl: async () => new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: ADDR.USDC_BS, payTo: PAY_TO, maxAmountRequired: '2000000', resource: '/p', maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'Content-Type': 'application/json' } }) });
  check('beta: a denylisted merchant is refused (policy_denied in the ledger)', denied.status === 'blocked', denied.status);

  /* ---------- grants and sessions ---------- */
  const g = createGrant({ counterparty: 'api.example.com', maxUsdTotal: 5, hours: 1, agent: 'alpha' });
  const s = createSession({ merchants: ['api.example.com'], budgetUsd: 2, perPaymentUsd: 0.5, hours: 1, agent: 'beta' });
  endSession(s.id, 'test');
  endIntent(m.id, 'test');

  /* ---------- agentId on every entry type ---------- */
  const L = lines();
  const of = (kind, pred = () => true) => L.filter((e) => (e.kind ?? 'spend') === kind && pred(e));
  const has = (kind, id, pred) => { const es = of(kind, pred); return es.length > 0 && es.every((e) => e.agentId === id); };
  check('mandate_created carries the agent', has('mandate_created', 'alpha'));
  check('mandate_used (the covered spend) carries the agent', has('mandate_used', 'alpha'));
  check('mandate_ended carries the agent', has('mandate_ended', 'alpha'));
  check('approval_requested (radar) carries the agent', has('approval_requested', 'beta'));
  check('approval_decided carries the agent, once per decision', has('approval_decided', 'beta') && of('approval_decided').length === 1);
  check('approval_used carries the agent', has('approval_used', 'beta'));
  check('policy_denied (radar) carries the agent', has('policy_denied', 'beta'));
  check('the spend with the approval carries the agent', has('spend', 'beta'));
  check('grant_created carries the agent', has('grant_created', 'alpha'));
  check('session_started and session_ended carry the agent', has('session_started', 'beta') && has('session_ended', 'beta'));
  check('every entry an agent caused names it (no unlabelled entries)', L.every((e) => e.agentId === 'alpha' || e.agentId === 'beta'), L.filter((e) => !e.agentId).map((e) => e.kind ?? 'spend').join(','));

  /* ---------- agent-scoped radar views ---------- */
  const sa = snapshotFor('alpha'), sb = snapshotFor('beta');
  check('snapshotFor: each agent sees only its own entries', sa.ok && sa.entries.every((e) => e.agentId === 'alpha') && sb.entries.every((e) => e.agentId === 'beta') && sa.entries.length + sb.entries.length === L.length);
  const ra = spendReport({ period: '1d', groupBy: 'counterparty', snapshot: sa });
  check('spend_report for alpha counts only alpha\'s spend ($2)', ra.ok && Math.abs(ra.groups.reduce((x, y) => x + y.spentUsd, 0) - 2) < 1e-9, JSON.stringify(ra.groups));
} finally { merchant.close(); }

if (failed) { console.log(`\n${failed} multi-agent integration check(s) failed`); process.exit(1); }
console.log('\nall multi-agent integration checks passed');
