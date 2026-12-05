// Pluggable signers inside the 0.9 integration (owner decisions). Fully offline: mock Privy, Safe Transaction Service and
// chain (test/fixtures/signer-mocks.mjs); the gate, policy, approvals, team quorum, intent mandates, ledger and radar run
// for real. Covers:
//   - one signer per server: an agent registry entry cannot carry signer settings, and every agent context gets the
//     server's one signer;
//   - team quorum and intent mandates apply before signing: a parked spend never reaches the signer until the quorum is
//     met, and a mandate that covers it lets the signer sign it once;
//   - spend radar sees signer spends (privy, and executed Safe proposals, attributed to the agent);
//   - safe-propose: a parked spend is proposed without a Leeway approval (also in team mode: no extra votes), a deny is
//     never proposed, an executed proposal counts against the daily budget, is attributed to the agent and is dated by the
//     Safe ExecutionSuccess block time when readable, otherwise by the record time (noted in the ledger memo).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { toEventSelector } from 'viem';
import { privyMock, safeServiceMock, chainMock, prices, lc } from './fixtures/signer-mocks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers09-'));
const agentKey = generatePrivateKey();
const delegate = privateKeyToAccount(agentKey).address;
const BAD = '0xbad000000000000000000000000000000000dead';
for (const k of ['LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_POLICY_FILE', 'LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_SESSIONS', 'LEEWAY_INTENTS', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_INTENT_DAILY_CAP_USD', 'LEEWAY_RADAR_PAUSE_ON', 'LEEWAY_ONCHAIN_LIMITS']) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '200', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: BAD, LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
});
const { createSigner, signerConfig, signerFor, activeSigner } = await import('../src/signers/index.js');
const { executeTx } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { decide, listApprovals, getApproval } = await import('../src/approvals.js');
const { proposeIntent, decideIntent } = await import('../src/intents.js');
const { parseRegistry } = await import('../src/agents.js');
const T = await import('../src/team.js');
const radar = await import('../src/radar.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const USDC = X402_USDC['base-sepolia'].address;
const SAFE = '0x5afe00000000000000000000000000000000cafe';
const MERCHANT = '0x2222222222222222222222222222222222222222';
const SAFE_PAYEE = '0x3333333333333333333333333333333333333333';
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const spent = () => policyMod.report({}).spentUsd;
const lines = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const chain = chainMock({ usdc: USDC, safe: SAFE });
const ctxFor = (signer, agent = null) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer, ...(agent && { agent }) });
const deps = { rpc: chain.rpc, receipt: { timeoutMs: 2000, intervalMs: 50 } };

/* ================= one signer per server ================= */
const withSigner = parseRegistry(JSON.stringify({ agents: [{ id: 'alpha', tokenHash: 'a'.repeat(64), signer: 'privy' }] }));
const withSafe = parseRegistry(JSON.stringify({ agents: [{ id: 'beta', tokenHash: 'b'.repeat(64), safeAddress: SAFE }] }));
check('multi-agent: an agent entry with a signer setting is refused (one signer per server)', withSigner.agents.length === 0 && withSigner.errors.some((e) => /per-agent signer/.test(e) && /one signer per server/.test(e)) && withSafe.agents.length === 0 && withSafe.errors.some((e) => /per-agent signer/.test(e)), [...withSigner.errors, ...withSafe.errors].join(' | ').slice(0, 160));
const A1 = { id: 'alpha', bindId: 'alpha' }, A2 = { id: 'beta', bindId: 'beta' };
check('multi-agent: every agent context gets the server\'s one signer (LEEWAY_SIGNER)', signerFor({ agent: A1 }) === activeSigner() && signerFor({ agent: A2 }) === activeSigner() && signerFor({ agent: A1, signer: { name: 'x' } }) === activeSigner());

/* ================= Privy: intent mandates apply before signing ================= */
const privy = await privyMock();
const pSigner = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', ...privy.env }), deps);
let calls = privy.rpcCalls();
const parked = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)) });
check('privy: a $30 transfer (above the $25 per-tx limit) parks, Privy is never called', parked.status === 'pending_approval' && privy.rpcCalls() === calls, `${parked.status} ${parked.reason ?? ''}`);
const m = proposeIntent({ action: 'transfer', chain: 'base-sepolia', assets: [USDC], counterparties: [MERCHANT], max_total_usd: 40, max_per_tx_usd: 35, hours: 1, max_transactions: 2, purpose: 'pay the contractor' });
calls = privy.rpcCalls();
const notYet = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)) });
check('privy: a pending (not approved) mandate covers nothing: parks again, Privy not called', notYet.status === 'pending_approval' && privy.rpcCalls() === calls);
decideIntent(m.id, 'approve', 'test');
const byMandate = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)) });
const mUsed = lines().filter((e) => e.kind === 'mandate_used' && e.mandate === m.id);
check('privy: the approved mandate covers the parked spend, then Privy signs it once', byMandate.status === 'sent' && byMandate.signer === 'privy' && byMandate.approved_by === `mandate:${m.id}` && privy.rpcCalls() === calls + 1 && mUsed.length === 1 && mUsed[0].valueUsd === 30, `${byMandate.status} ${byMandate.approved_by ?? byMandate.reason ?? ''}`);
const over = await executeTx(ctxFor(pSigner), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)) });
check('privy: beyond the mandate budget ($40) the spend parks again, Privy not called', over.status === 'pending_approval' && privy.rpcCalls() === calls + 1);

/* ================= Privy: team quorum applies before signing ================= */
const kAlice = crypto.generateKeyPairSync('ed25519'), kBob = crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
process.env.LEEWAY_APPROVERS = JSON.stringify({ approvers: [{ id: 'alice', publicKey: spki(kAlice) }, { id: 'bob', publicKey: spki(kBob) }] });
process.env.LEEWAY_QUORUM = 'default=2';
check('team mode on (2 of 2)', T.teamEnabled() && T.quorumRules().some((r) => r.key === 'default' && r.n === 2));
const args = { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(28)) };
calls = privy.rpcCalls();
const tp = await executeTx(ctxFor(pSigner), args);
const tid = tp.approval_id;
check('team: the parked spend creates a team request (quorum 2), Privy not called', tp.status === 'pending_approval' && getApproval(tid)?.quorum?.required === 2 && privy.rpcCalls() === calls);
const early = await executeTx(ctxFor(pSigner), { ...args, approvalId: tid });
decide(tid, 'approve', 'cli:alice', { approver: 'alice', signer: kAlice.privateKey });
const half = await executeTx(ctxFor(pSigner), { ...args, approvalId: tid });
check('team: with 0 and then 1 of 2 votes the approval cannot be used, Privy not called', early.status === 'blocked' && half.status === 'blocked' && /pending/.test(half.reason) && privy.rpcCalls() === calls, `${early.reason} | ${half.reason}`);
let linkErr = '';
try { decide(tid, 'approve', T.LINK_DECIDER, {}); } catch (e) { linkErr = e.message; }
check('team: a decision link cannot add the missing approval', /can only deny/.test(linkErr) && getApproval(tid).status === 'pending');
decide(tid, 'approve', 'cli:bob', { approver: 'bob', signer: kBob.privateKey });
const full = await executeTx(ctxFor(pSigner), { ...args, approvalId: tid });
check('team: once the quorum is met (key-signed votes), Privy signs it once', getApproval(tid).status !== 'pending' && full.status === 'sent' && full.signer === 'privy' && full.approved_by === tid && privy.rpcCalls() === calls + 1, `${full.status} ${full.reason ?? ''}`);
const replay = await executeTx(ctxFor(pSigner), { ...args, approvalId: tid });
check('team: the approval is single use with a remote signer too', replay.status === 'blocked' && /already used/.test(replay.reason) && privy.rpcCalls() === calls + 1);

/* ================= safe-propose (team mode still on): the Safe owners are the approval ================= */
const svc = await safeServiceMock({ proposers: [delegate] });
const sp = createSigner(signerConfig({ LEEWAY_SIGNER: 'safe-propose', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_TX_SERVICE_URL: `${svc.url}/api`, LEEWAY_SAFE_API_KEY: svc.apiKey }), deps);
const AG = { id: 'alpha', bindId: null }; // single-agent server with the LEEWAY_AGENT_ID label "alpha"
const approvalsBefore = listApprovals().length;
const spentBefore = spent();
const p1 = await executeTx(ctxFor(sp, AG), { chain: 'base-sepolia', to: SAFE_PAYEE, valueWei: 10n ** 16n }); // 0.01 ETH = $30
check('safe-propose in team mode: a spend the policy would park is proposed without a Leeway approval or team votes', p1.status === 'proposed' && p1.policy.decision === 'needs_approval' && listApprovals().length === approvalsBefore && svc.posts() === 1, `${p1.status} ${p1.reason ?? ''}`);
const pDeny = await executeTx(ctxFor(sp, AG), { chain: 'base-sepolia', to: USDC, data: transferData(SAFE_PAYEE, u(600)) });
const pBad = await executeTx(ctxFor(sp, AG), { chain: 'base-sepolia', to: USDC, data: transferData(BAD, u(1)) });
check('safe-propose: a policy deny (hard cap, denylist) is never proposed', pDeny.status === 'blocked' && pBad.status === 'blocked' && svc.posts() === 1);
const prop = lines().filter((e) => e.kind === 'safe_proposed');
check('safe-propose: the proposal is recorded for the agent and is not a spend', prop.length === 1 && prop[0].agentId === 'alpha' && !('valueUsd' in prop[0]) && spent() === spentBefore);

// executed, ExecutionSuccess readable, block time readable: the spend is dated by the block time
const EXEC_OK = toEventSelector('ExecutionSuccess(bytes32,uint256)');
const blockSec = Math.floor(Date.now() / 1000) - 30;
const tx1 = '0x' + 'a1'.repeat(32);
Object.assign(svc.st.txs.get(p1.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: tx1 });
chain.state.receipts.set(tx1, { status: '0x1', blockNumber: '0x30', gasUsed: '0x9000', logs: [{ address: SAFE, topics: [EXEC_OK], data: p1.safe_tx_hash + '0'.repeat(64) }] });
chain.state.blocks.set('0x30', { number: '0x30', timestamp: '0x' + blockSec.toString(16), baseFeePerGas: '0x3b9aca00' });
const s1 = await sp.reconcile(ctxFor(sp, AG));
const e1 = s1[0];
check('executed proposal: one spend of $30, attributed to the agent', s1.length === 1 && e1.valueUsd === 30 && e1.agentId === 'alpha' && e1.safeTx?.hash === p1.safe_tx_hash, JSON.stringify(e1 ?? {}).slice(0, 160));
check('executed proposal: dated by the Safe ExecutionSuccess block time, and the memo says so', e1.at === new Date(blockSec * 1000).toISOString() && /dated by the ExecutionSuccess block time \(block 48\)/.test(e1.memo) && e1.safeTx?.dated === 'block', `${e1.at} · ${e1.memo}`);
check('executed proposal: it counts against the daily budget', spent() === spentBefore + 30 && policyMod.report({}).remainingUsd === Math.max(0, 200 - spent()), `$${spent()}`);

// executed, receipt not readable (counted, the conservative side): dated by the record time
const p2 = await executeTx(ctxFor(sp, AG), { chain: 'base-sepolia', to: SAFE_PAYEE, valueWei: 10n ** 15n }); // $3
Object.assign(svc.st.txs.get(p2.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: '0x' + 'a2'.repeat(32) });
const t0 = Date.now();
const s2 = await sp.reconcile(ctxFor(sp, AG));
check('executed proposal with an unreadable receipt: counted, dated by the record time, and the memo says so', s2.length === 1 && s2[0].valueUsd === 3 && Date.parse(s2[0].at) >= t0 - 1000 && /dated by the record time/.test(s2[0].memo) && s2[0].safeTx?.dated === 'record' && s2[0].agentId === 'alpha', s2[0]?.memo);

// executed, but the block time read is implausible (days before the proposal): never back-dated, record time
const p3 = await executeTx(ctxFor(sp, AG), { chain: 'base-sepolia', to: SAFE_PAYEE, valueWei: 2n * 10n ** 15n }); // $6
const tx3 = '0x' + 'a3'.repeat(32);
Object.assign(svc.st.txs.get(p3.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: tx3 });
chain.state.receipts.set(tx3, { status: '0x1', blockNumber: '0x31', gasUsed: '0x9000', logs: [{ address: SAFE, topics: [EXEC_OK], data: p3.safe_tx_hash + '0'.repeat(64) }] });
chain.state.blocks.set('0x31', { number: '0x31', timestamp: '0x' + (blockSec - 3 * 86400).toString(16), baseFeePerGas: '0x3b9aca00' });
const t3 = Date.now();
const s3 = await sp.reconcile(ctxFor(sp, AG));
check('a block time before the proposal is not used (a spend is never back-dated before it was proposed): record time, noted', s3.length === 1 && Date.parse(s3[0].at) >= t3 - 1000 && /dated by the record time/.test(s3[0].memo) && /before the proposal/.test(s3[0].memo), s3[0]?.memo);
check('ledger: hash chain intact, every executed proposal counted once', policyMod.verifyLedger().ok && lines().filter((e) => e.safeTx).length === 3 && policyMod.openSafeProposals().length === 0);

/* ================= spend radar sees signer spends ================= */
const a = radar.analyze({ days: 1 });
const byCp = (cp) => a.byCounterparty.find((g) => g.key === lc(cp));
// a USDC transfer is counted against its recipient (the merchant), not the token contract
check('radar: Privy spends and executed Safe proposals are in the analysis', a.ok && a.totals.spentUsd === spent() && a.totals.spends === 5 && byCp(MERCHANT)?.spentUsd === 58 && byCp(SAFE_PAYEE)?.spentUsd === 39, JSON.stringify(a.byCounterparty));
const mine = radar.analyze({ days: 1, snapshot: radar.snapshotFor('alpha') });
check('radar: the executed Safe spends are attributed to the agent that proposed them', mine.ok && mine.totals.spentUsd === 39 && mine.totals.spends === 3);
const alerts = radar.detect({});
check('radar: a first spend to a new counterparty through a Safe proposal raises first_counterparty', alerts.some((x) => x.rule === 'first_counterparty' && x.subject === lc(SAFE_PAYEE)), alerts.map((x) => x.rule).join(','));

await privy.close();
await svc.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} signer integration check(s) failed (${passed} passed)` : `\nall ${passed} signer integration checks passed`);
process.exit(failed ? 1 : 0);
