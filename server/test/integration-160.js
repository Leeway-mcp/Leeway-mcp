// 1.6.0 integration: the previews merged into next/1.6.0 working together. Offline: the chain stub answers RPC and APIs
// in-process, the upstream MCP server is test/fixtures/fake-upstream-mcp.mjs (moves nothing), nothing leaves this machine.
//   Part 1: a portable owner-signed mandate (LEEWAY_MANDATES=preview) covering an authorized maximum (an MPP charge is
//           held as a ledger reservation): the reservation is charged to the mandate, and the settlement entry keeps
//           what a mandate_used entry records (mandate digest, rail, payee) as well as the reservation it settles.
//   Part 2: the MCP spend firewall (`leeway-mcp gateway`) with LEEWAY_MANDATES=preview and LEEWAY_MCP_APPS=preview.
//           Mandates do not cover upstream tool calls (the gateway passes no payment fact to the mandate check): an
//           upstream spend over the limits is held for the owner even while an active mandate names its payee, the
//           mandate stays unused, and the approval card labels the request as an MCP spend firewall call.
//   Part 1 also checks the budget card (LEEWAY_MCP_APPS=preview) while the reservation is open: what is held, not
//   settled yet, is shown apart from the spend, in the card data and in its text line.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-int160-'));
const log = path.join(dir, 'ledger.jsonl');
const UP_LOG = path.join(dir, 'upstream-calls.jsonl');
const { publicKey, privateKey: ownerKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const PAYEE = '0x3333333333333333333333333333333333333333';
const MPP_HOST = 'mpp.example.com';

for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_X402_ALLOW_LOOPBACK') delete process.env[k];
const ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'),
  LEEWAY_MANDATES_FILE: path.join(dir, 'mandates.json'), LEEWAY_MANDATES: 'preview', LEEWAY_MCP_APPS: 'preview',
  LEEWAY_UPSTREAMS_FILE: path.join(dir, 'upstreams.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: PUB,
  LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
};
Object.assign(process.env, ENV);

const { A } = await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC and APIs answered locally, broadcasts refused
const P = await import('../src/policy.js');
const M = await import('../src/mandates.js');
const X = await import('../src/execute.js');
const U = await import('../src/upstreams.js');
const AP = await import('../src/approvals.js');
const { approvalCard } = await import('../src/card.js');
const { budgetCard, budgetText } = await import('../src/budgetcard.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

/* ================= part 1: a portable mandate covering an MPP charge (a ledger reservation) ================= */
console.log('— portable mandate and an authorized maximum (MPP charge)');
const mm = await M.issueMandate({ signer: ownerKey, amount: 10, period: 'day', maxPerPayment: 4, payees: [MPP_HOST], rails: ['mpp'], chains: ['base-sepolia'], expires: '7d', purpose: 'integration: mpp' });
const mid = mm.envelope.payload.id;
check('the mandate is registered in the ledger', lines().some((e) => e.kind === 'mandate_issued' && e.mandate === mid));
const usd = 3;
const policy = P.evaluate({ valueUsd: usd, merchant: MPP_HOST, x402: true, x402Host: MPP_HOST });
check('without the mandate the charge would wait for the owner', policy.decision === 'needs_approval', policy.decision);
const g = await X.gate({
  kind: 'x402', params: { url: `https://${MPP_HOST}/r`, usd }, summary: `MPP charge: pay $${usd} USDC to ${MPP_HOST}`, valueUsd: usd, policy, verdict: 'OK', approvalId: null,
  details: { out: [{ amount: String(usd), symbol: 'USDC', value_usd: usd }], in: [], approvals: [], warnings: [] },
  reserve: { protocol: 'mpp-charge', ttlMs: 600_000 },
  intent: { action: 'x402', chain: 'base-sepolia', host: MPP_HOST, asset: A.USDC_BS.toLowerCase(), protocol: 'mpp', valueUsd: usd },
});
check('the mandate covers the charge', g.ok === true && g.mandate === mid && g.approvedBy === `mandate:${mid}`, JSON.stringify(g.out ?? {}).slice(0, 300));
check('the authorized maximum is held as a ledger reservation (claim is a reservation id)', /^R[0-9a-f]{16}$/.test(String(g.claim)), String(g.claim));
const opened = lines().find((e) => e.kind === 'reservation_opened' && e.reservation === g.claim);
check('the reservation is charged to the mandate', opened && opened.mandate === mid && opened.usd === usd && opened.protocol === 'mpp-charge', JSON.stringify(opened ?? {}).slice(0, 300));
check('while open, the mandate counts it in flight', P.mandateUsage(mid).inFlightUsd === usd, JSON.stringify(P.mandateUsage(mid)));
const openCard = budgetCard({ source: 'my_budget' });
check('budget card (preview): the open reservation is shown as held, inside today\'s spend', openCard.today.at_risk_usd === usd && openCard.today.spent_usd >= usd && openCard.today.at_risk_usd === P.agentBudget().atRiskUsd, JSON.stringify(openCard.today));
check('… and its text line says so', budgetText(openCard).includes(`$${usd}.00 of it held for payments not settled yet`), budgetText(openCard).split('\n')[0]);
const settled = 2.5;
P.record({ valueUsd: settled, counterparty: MPP_HOST, memo: `mpp ${MPP_HOST} settled`, mandate: g.mandate, claim: g.claim, policy, approvedBy: g.approvedBy, sim: g.sim });
const used = lines().filter((e) => e.kind === 'mandate_used' && e.mandate === mid);
const u = used.at(-1);
check('the settlement is one mandate_used entry that settles the reservation', used.length === 1 && u.reservation === g.claim && u.reservationFinal === true && u.valueUsd === settled, JSON.stringify(u ?? {}).slice(0, 400));
check('… and carries the mandate digest, the rail and the payee (as without a reservation)', u?.mandateDigest === mm.digest && u?.rail === 'mpp' && u?.payee === MPP_HOST, JSON.stringify({ d: u?.mandateDigest?.slice(0, 12), rail: u?.rail, payee: u?.payee }));
const usage = P.mandateUsage(mid);
check('the mandate is charged what settled; nothing stays in flight', usage.spentUsd === settled && usage.transactions === 1 && usage.inFlightUsd === 0, JSON.stringify(usage));
const doneCard = budgetCard({ source: 'my_budget' });
check('budget card after the settlement: nothing held, no held line', doneCard.today.at_risk_usd === 0 && !budgetText(doneCard).includes('held for payments'), JSON.stringify(doneCard.today));
check('the ledger verifies', P.verifyLedger().ok);

/* ================= part 2: the gateway with mandates and MCP Apps previews on ================= */
console.log('— MCP spend firewall with LEEWAY_MANDATES=preview and LEEWAY_MCP_APPS=preview');
const SPEND = { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'to', chain_path: 'network', unread_ok: ['memo'] };
U.addUpstream({ name: 'wallet', command: process.execPath, args: [FAKE], env_from: ['FAKE_UPSTREAM_LOG'], tools: { get_balance: { class: 'read' }, send_payment: SPEND } }, { signer: ownerKey });
const om = await M.issueMandate({ signer: ownerKey, amount: 20, period: 'day', maxPerPayment: 10, payees: [PAYEE], rails: ['onchain'], chains: ['base'], expires: '7d', purpose: 'integration: names the upstream payee' });
const oid = om.envelope.payload.id;
check('an onchain mandate naming the upstream payee is active', M.getMandate(oid)?.status === 'active', M.getMandate(oid)?.status);

const childEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('FAKE_'))), ...ENV, LEEWAY_X402_ALLOW_LOOPBACK: 'on', FAKE_UPSTREAM_LOG: UP_LOG };
let gwErr = '';
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env: childEnv, stderr: 'pipe' });
transport.stderr.on('data', (d) => { gwErr += d; });
const agent = new Client({ name: 'int160-agent', version: '1.0.0' });
try {
  await agent.connect(transport);
  const upCalls = () => { try { return fs.readFileSync(UP_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const call = async (name, args) => { const res = await agent.callTool({ name, arguments: args }); let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream text */ } return { res, j, text: res.content?.[0]?.text ?? '' }; };
  const { tools } = await agent.listTools();
  check('the gateway starts with both previews on and offers the upstream tools', tools.some((t) => t.name === 'wallet__send_payment'), tools.map((t) => t.name).join(', '));

  const small = await call('wallet__send_payment', { to: PAYEE, amount: '0.5', asset: 'USDC', network: 'base' });
  const eSmall = lines().at(-1);
  check('a spend within the micro-allowance is forwarded and recorded as an upstream spend, not a mandate spend', /^sent 0.5 USDC/.test(small.text) && eSmall?.tool === 'mcp_upstream' && eSmall?.kind !== 'mandate_used' && !eSmall?.mandate, small.text.slice(0, 160));

  const big = await call('wallet__send_payment', { to: PAYEE, amount: '6', asset: 'USDC', network: 'base' });
  check('over the per-transaction limit: held for the owner although an active mandate names the payee (mandates do not cover upstream tool calls)', big.j?.leeway === 'needs_approval' && /^[0-9A-F]{16}$/.test(big.j?.approval_id ?? '') && upCalls().filter((c) => c.tool === 'send_payment').length === 1, big.text.slice(0, 300));
  check('the mandate stays unused', P.mandateUsage(oid).transactions === 0 && P.mandateUsage(oid).inFlightUsd === 0, JSON.stringify(P.mandateUsage(oid)));
  const rec = AP.getApproval(big.j?.approval_id);
  const card = rec ? approvalCard(rec) : null;
  check('the approval card (preview) labels it as an MCP spend firewall call, pending, with the amount', card?.action === 'MCP spend firewall: upstream tool call' && card?.status === 'pending' && card?.value_usd === 6, JSON.stringify({ action: card?.action, status: card?.status, v: card?.value_usd }));
  check('no session offer on an upstream call (offers are for x402 merchants)', card && !card.session_offer);
  check('the ledger verifies after the gateway run', P.verifyLedger().ok);
} catch (e) {
  check(`gateway run (${String(e?.message ?? e).slice(0, 200)})`, false, gwErr.slice(-400));
} finally {
  await agent.close().catch(() => {});
}

if (failed) { console.log(`\n${failed} 1.6.0 integration check(s) failed`); process.exit(1); }
console.log('\nall 1.6.0 integration checks passed');
