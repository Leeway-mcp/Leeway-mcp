// Pluggable signers, Safe: LEEWAY_SIGNER=safe-allowance (the agent spends through the Safe AllowanceModule) and
// LEEWAY_SIGNER=safe-propose (Leeway proposes Safe transactions the owners sign). Fully offline: an in-process chain with a
// Safe and an AllowanceModule (eth_simulateV1 with balance reads), and a mock Safe Transaction Service that checks the
// Bearer key, every SafeTx field, the recomputed safeTxHash and the proposer's signature. Covers: the Safe is a measured
// account (balance diffs, an extra or hidden outflow is caught); the delegate sends exactly executeAllowanceTransfer for
// the configured Safe; refusals before signing (not a transfer, above the allowance, module not enabled, swaps, x402);
// a denied spend reaches neither the module nor the service; safe-propose ledger semantics (proposed is not spent;
// executed becomes a spend exactly once, checked against ExecutionSuccess; replaced and failed proposals are never spent).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseTransaction, recoverTransactionAddress, decodeFunctionData, parseAbi, toEventSelector } from 'viem';
import { chainMock, safeServiceMock, privyMock, prices, lc, ZERO } from './fixtures/signer-mocks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-signers-safe-'));
const agentKey = generatePrivateKey();
const delegate = privateKeyToAccount(agentKey).address;
const BAD = '0xbad000000000000000000000000000000000dead';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_DENYLIST: BAD, LEEWAY_ALLOWLIST: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
});
const { createSigner, signerConfig } = await import('../src/signers/index.js');
const { executeTx, executeSwap, payX402 } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { listApprovals } = await import('../src/approvals.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { simulateTx } = await import('../src/onchain.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const USDC = X402_USDC['base-sepolia'].address;
const SAFE = '0x5afe00000000000000000000000000000000cafe';
const MODULE = '0xa11a000000000000000000000000000000000a11';
const MERCHANT = '0x2222222222222222222222222222222222222222';
const ATTACKER = '0xbad0000000000000000000000000000000000004';
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const claimsFile = path.join(dir, 'ledger.claims.json');
const openClaims = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims.filter((c) => c.until > Date.now()).length; } catch { return 0; } };
const spent = () => policyMod.report({}).spentUsd;
const entries = () => policyMod.ledgerEntries({ days: 1 });
const lines = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const chain = chainMock({ usdc: USDC, safe: SAFE, module: MODULE });
chain.state.allowance.set(`${lc(delegate)} ${lc(USDC)}`, { amount: u(20), spent: 0n });
chain.state.allowance.set(`${lc(delegate)} ${ZERO}`, { amount: 10n ** 16n, spent: 0n }); // 0.01 ETH
const ctxFor = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, contractCallCheck, signer });
const deps = { rpc: chain.rpc, receipt: { timeoutMs: 2000, intervalMs: 50 } };
const AM_ABI = parseAbi(['function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)']);

/* ================= safe-allowance ================= */
const saCfg = signerConfig({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE });
check('safe-allowance config: Safe, chain, module override, local delegate key', saCfg.errors.length === 0 && saCfg.safe.keySigner === 'local', saCfg.errors.join('; '));
const sa = createSigner(saCfg, deps);

// the plan: the request becomes executeAllowanceTransfer from the delegate
const plan = await sa.plan(ctxFor(sa), 'base-sepolia', { to: USDC, data: transferData(MERCHANT, u(5)), valueWei: 0n });
const args = plan.data ? decodeFunctionData({ abi: AM_ABI, data: plan.data }).args : [];
check('plan: delegate -> module.executeAllowanceTransfer(safe, token, to, amount, 0x0, 0, delegate, 0x)', lc(plan.from) === lc(delegate) && lc(plan.to) === MODULE && lc(args[0]) === SAFE && lc(args[1]) === lc(USDC) && lc(args[2]) === lc(MERCHANT) && args[3] === u(5) && args[4] === ZERO && args[5] === 0n && lc(args[6]) === lc(delegate) && args[7] === '0x', plan.refused ?? '');

// balance diff on the Safe: the module call is simulated with the Safe measured; its outflow is the spend
const simOf = (p) => simulateTx({ ...ctxFor(sa), accountTargets: async () => [SAFE], knownTokens: () => [USDC] }, { chain: 'base-sepolia', from: p.from, to: p.to, data: p.data, merchant: lc(USDC) });
const s1 = await simOf(plan);
check('balance diff: the Safe is a measured account and its $5 outflow is the value', s1.balances?.measured === true && s1.balances.accounts.includes(SAFE) && s1.value_out_usd === 5 && s1.asset_changes.some((x) => x.direction === 'out' && x.account === SAFE), `${s1.value_out_usd} · ${JSON.stringify(s1.asset_changes)}`);
chain.state.extraDrain = [lc(USDC), BAD, u(3)];
const s2 = await simOf(plan);
chain.state.extraDrain = null;
check('balance diff: a module that also moves $3 to a denylisted address is caught ($8 counted, that recipient denied)', s2.value_out_usd === 8 && s2.policy.decision === 'deny' && s2.policy.reasons.some((r) => r.includes(BAD)), `${s2.value_out_usd} · ${s2.policy.reasons.join('; ')}`);
chain.state.hiddenDrain = [lc(USDC), ATTACKER, u(4)];
const s3 = await simOf(plan);
chain.state.hiddenDrain = null;
check('balance diff: a Safe balance drop no event explains needs a human', s3.policy.decision === 'needs_approval' && s3.policy.reasons.some((r) => /dropped by more than the traced transfers/.test(r)), s3.policy.reasons.join('; ').slice(0, 120));

// end to end: allowed $5 -> simulated, recorded, sent by the delegate key
const r1 = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(5)) });
const raw1 = chain.state.raw.at(-1);
const tx1 = raw1 ? parseTransaction(raw1) : null;
check('safe-allowance: $5 within the allowance is sent as the module call, signed by the delegate', r1.status === 'sent' && r1.signer === 'safe-allowance' && lc(r1.safe) === SAFE && tx1 && lc(tx1.to) === MODULE && tx1.data === plan.data && lc(await recoverTransactionAddress({ serializedTransaction: raw1 })) === lc(delegate), `${r1.status} ${r1.reason ?? ''}`);
// the counterparty is the recipient of the USDC transfer, as for a direct transfer of a known token
check('safe-allowance: recorded as a $5 spend to the recipient (same counterparty as a direct transfer), no claim left', spent() === 5 && entries().at(-1)?.counterparty === lc(MERCHANT) && openClaims() === 0, `$${spent()} · ${entries().at(-1)?.counterparty}`);

// native coin through the module (token 0x0)
const rn = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 15n });
const nArgs = rn.status === 'sent' ? decodeFunctionData({ abi: AM_ABI, data: parseTransaction(chain.state.raw.at(-1)).data }).args : [];
check('safe-allowance: a native transfer goes through the module with token 0x0 ($3 at $3000/ETH)', rn.status === 'sent' && nArgs[1] === ZERO && nArgs[3] === 10n ** 15n && spent() === 8, `${rn.status} ${rn.reason ?? ''} · $${spent()}`);

// refusals before anything is signed
let raws = chain.state.raw.length;
const over = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(18)) });
check('above the Safe allowance (15 of 20 USDC left): refused before simulation, nothing sent', over.status === 'blocked' && /above the Safe allowance/.test(over.reason) && chain.state.raw.length === raws, over.reason?.slice(0, 90));
const approve = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: USDC, data: '0x095ea7b3' + lc(MERCHANT).slice(2).padStart(64, '0') + 'f'.repeat(64) });
check('not a transfer (an approve): refused, the module only moves funds as transfers', approve.status === 'blocked' && /only moves funds as AllowanceModule transfers/.test(approve.reason) && chain.state.raw.length === raws);
const selfPay = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: USDC, data: transferData(delegate, u(1)) });
const selfPayNative = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: delegate, valueWei: 10n ** 15n });
check('S-A2: a transfer from the Safe to the agent\'s own delegate key (USDC or native) is refused before the module is read', selfPay.status === 'blocked' && /own delegate key/.test(selfPay.reason) && selfPayNative.status === 'blocked' && /own delegate key/.test(selfPayNative.reason) && chain.state.raw.length === raws, selfPay.reason?.slice(0, 100));
const toSafe = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: SAFE, data: '0x0d582f13' + lc(ATTACKER).slice(2).padStart(64, '0') + '1'.padStart(64, '0') });
check('calldata to the Safe itself (addOwnerWithThreshold): refused as account management', toSafe.status === 'blocked' && /Account management/.test(toSafe.reason) && chain.state.raw.length === raws, toSafe.reason?.slice(0, 80));
const denied = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: USDC, data: transferData(BAD, u(2)) });
check('a denied spend (denylisted recipient) never reaches the delegate key', denied.status === 'blocked' && (denied.simulation?.policy ?? denied.policy)?.decision === 'deny' && chain.state.raw.length === raws);
const park = await executeTx(ctxFor(sa), { chain: 'base-sepolia', to: MERCHANT, valueWei: 9n * 10n ** 15n });
check('above the per-transaction limit ($27 in ETH, within the module allowance): parked for the owner, nothing sent', park.status === 'pending_approval' && chain.state.raw.length === raws, park.reasons?.join('; '));
const swap = await executeSwap(ctxFor(sa), { chain: 'base-sepolia', sell: 'USDC', buy: 'ETH', amount: '1' });
const pay = await payX402(ctxFor(sa), { url: 'https://merchant.example/x', fetchImpl: async () => new Response('{}', { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC, payTo: MERCHANT, amount: '10000', maxTimeoutSeconds: 60 }] })).toString('base64') } }) });
check('swaps and x402 payments are refused with this signer (capabilities), nothing signed', swap.status === 'blocked' && /swaps are not available/.test(swap.reason) && pay.status === 'blocked' && /x402 payments are not available/.test(pay.reason));
chain.state.moduleEnabled = false;
const sa2 = createSigner(saCfg, deps);
const off = await executeTx(ctxFor(sa2), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(1)) });
chain.state.moduleEnabled = true;
check('AllowanceModule not enabled on the Safe: refused before signing', off.status === 'blocked' && /not enabled on Safe/.test(off.reason), off.reason?.slice(0, 80));
// the signer itself refuses anything but its own planned module call
const direct = await sa.sendTransaction('base-sepolia', { to: USDC, data: transferData(ATTACKER, u(1)), valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
const forged = await sa.sendTransaction('base-sepolia', { to: MODULE, data: plan.data.replace(lc(SAFE).slice(2), lc(ATTACKER).slice(2)), valueWei: 0n }).then(() => 'sent', (e) => e.broadcast);
check('the safe-allowance signer sends only module calls for the configured Safe and delegate', direct === 'not_sent' && forged === 'not_sent' && chain.state.raw.length === raws);

// a delegate key held by Privy: the module call is signed through Privy's API, still checked before broadcast
const privy = await privyMock();
chain.state.allowance.set(`${lc(privy.wallet.address)} ${lc(USDC)}`, { amount: u(20), spent: 0n });
const saPrivy = createSigner(signerConfig({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE, LEEWAY_SAFE_KEY_SIGNER: 'privy', ...privy.env }), deps);
const rp = await executeTx(ctxFor(saPrivy), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(2)) });
check('LEEWAY_SAFE_KEY_SIGNER=privy: the delegate is the Privy wallet, the module call is signed by Privy and checked', rp.status === 'sent' && lc(rp.sender) === lc(privy.wallet.address) && lc(await recoverTransactionAddress({ serializedTransaction: chain.state.raw.at(-1) })) === lc(privy.wallet.address) && privy.st.problems.length === 0, `${rp.status} ${rp.reason ?? ''}`);
await privy.close();

/* ================= safe-propose ================= */
const svc = await safeServiceMock({ proposers: [delegate] });
const spCfg = signerConfig({ LEEWAY_SIGNER: 'safe-propose', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_TX_SERVICE_URL: `${svc.url}/api`, LEEWAY_SAFE_API_KEY: svc.apiKey });
check('safe-propose config: Safe, chain, service, API key, local proposer key', spCfg.errors.length === 0, spCfg.errors.join('; '));
const sp = createSigner(spCfg, deps);
const spentBefore = spent();
raws = chain.state.raw.length;

// $3 in ETH: proposed (not executed, not spent)
const p1 = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 15n });
const t1 = svc.proposals()[0];
check('safe-propose: proposed to the service (Bearer key, SafeTx fields, safeTxHash and proposer signature verified there)', p1.status === 'proposed' && svc.st.problems.length === 0 && t1 && t1.safeTxHash === p1.safe_tx_hash && lc(t1.proposer) === lc(delegate), `${p1.status} ${p1.reason ?? ''}`);
check('safe-propose: nonce from the Safe on chain (7), CALL only, origin names Leeway and the policy outcome', p1.nonce === 7 && t1.operation === 0 && JSON.parse(t1.origin).name === 'Leeway' && /within the agent limits/.test(JSON.parse(t1.origin).note));
check('safe-propose: nothing was signed or broadcast on chain, nothing spent, no claim', chain.state.raw.length === raws && spent() === spentBefore && openClaims() === 0);
const prop = lines().filter((e) => e.kind === 'safe_proposed');
check('ledger: one safe_proposed entry with its usd, safeTxHash, nonce and no valueUsd (counts against nothing)', prop.length === 1 && prop[0].usd === 3 && prop[0].safeTxHash === p1.safe_tx_hash && prop[0].nonce === 7 && !('valueUsd' in prop[0]) && policyMod.verifyLedger().ok);

// $30 USDC (above the per-tx limit): proposed anyway, the owners approve in the Safe app; no Leeway approval is created
const approvalsBefore = listApprovals().length;
const p2 = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(30)) });
check('needs approval ($30 > $25 per tx): still proposed (the Safe owners are the approval), next nonce 8 after the pending one', p2.status === 'proposed' && p2.policy.decision === 'needs_approval' && p2.nonce === 8 && listApprovals().length === approvalsBefore && /per-transaction/.test(JSON.parse(svc.proposals()[1].origin).note), `${p2.status} · nonce ${p2.nonce}`);

// refused, never proposed
let posts = svc.posts();
const pDeny = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(600)) });
const pBad = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: USDC, data: transferData(BAD, u(1)) });
check('a denied spend (hard cap, denylist) is never proposed', pDeny.status === 'blocked' && pBad.status === 'blocked' && svc.posts() === posts);
const pOwner = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: SAFE, data: '0x0d582f13' + lc(ATTACKER).slice(2).padStart(64, '0') + '1'.padStart(64, '0') });
check('account management (calldata to the Safe) is never proposed', pOwner.status === 'blocked' && svc.posts() === posts, pOwner.reason?.slice(0, 80));
const pAppr = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 15n, approvalId: 'ABCDEF0123456789' });
check('an approval_id is refused in safe-propose mode (the owners approve in the Safe app)', pAppr.status === 'blocked' && /approval_id is not used/.test(pAppr.reason) && svc.posts() === posts);
svc.st.mode = 'down';
const pDown = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 15n });
svc.st.mode = 'ok';
check('service unavailable: failed, nothing proposed, nothing recorded', pDown.status === 'failed' && lines().filter((e) => e.kind === 'safe_proposed').length === 2, pDown.reason);
const limit = policyMod.policy.maxTxPerHour;
policyMod.policy.maxTxPerHour = 2;
const pRate = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 15n });
policyMod.policy.maxTxPerHour = limit;
check('more proposals per hour than LEEWAY_MAX_TX_PER_HOUR: refused (the owners queue cannot be flooded)', pRate.status === 'blocked' && /Safe proposals in the last hour/.test(pRate.reason));

// the owners execute proposal 1: the receipt shows ExecutionSuccess for its safeTxHash -> one spend, exactly once
const EXEC_OK = toEventSelector('ExecutionSuccess(bytes32,uint256)'), EXEC_FAIL = toEventSelector('ExecutionFailure(bytes32,uint256)');
const tx1h = '0x' + 'e1'.repeat(32);
Object.assign(svc.st.txs.get(p1.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: tx1h });
chain.state.receipts.set(tx1h, { status: '0x1', blockNumber: '0x20', gasUsed: '0x9000', logs: [{ address: SAFE, topics: [EXEC_OK], data: p1.safe_tx_hash + '0'.repeat(64) }] });
chain.state.safeNonce = 8n;
const settled1 = await sp.reconcile(ctxFor(sp));
check('reconcile: the executed proposal becomes a $3 spend with its safeTx (hash, tx, nonce)', settled1.length === 1 && settled1[0].valueUsd === 3 && settled1[0].safeTx?.hash === p1.safe_tx_hash && settled1[0].safeTx?.tx === tx1h && spent() === spentBefore + 3, `${settled1.length} · $${spent()}`);
const again = await sp.reconcile(ctxFor(sp));
check('reconcile again: nothing new (each proposal settles once)', again.length === 0 && spent() === spentBefore + 3);
check('spending_report shows the Safe transaction on the spend', policyMod.report({}).entries.some((e) => e.safe_tx === p1.safe_tx_hash));

// proposal 2 is replaced: another Safe transaction used nonce 8 (the service lists it as executed) -> settled, never spent
chain.state.safeNonce = 9n;
const otherAt8 = '0x' + 'a8'.repeat(32);
svc.st.txs.set(otherAt8, { safe: SAFE, to: MERCHANT, value: '0', data: '0x', operation: 0, nonce: '8', safeTxHash: otherAt8, isExecuted: true, isSuccessful: true, transactionHash: '0x' + 'b8'.repeat(32) });
const settled2 = await sp.reconcile(ctxFor(sp));
check('reconcile: a proposal whose nonce was used by another transaction is settled as replaced, not spent', settled2.length === 1 && settled2[0].kind === 'safe_settled' && settled2[0].outcome === 'replaced' && spent() === spentBefore + 3, JSON.stringify(settled2.map((e) => e.outcome)));

// a proposal that executed but failed (ExecutionFailure) is not a spend
const p3 = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: MERCHANT, valueWei: 2n * 10n ** 15n });
const tx3h = '0x' + 'e3'.repeat(32);
Object.assign(svc.st.txs.get(p3.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: tx3h });
chain.state.receipts.set(tx3h, { status: '0x1', blockNumber: '0x21', gasUsed: '0x9000', logs: [{ address: SAFE, topics: [EXEC_FAIL], data: p3.safe_tx_hash + '0'.repeat(64) }] });
const settled3 = await sp.reconcile(ctxFor(sp));
check('reconcile: executed with ExecutionFailure (the service said success) -> failed, not spent', p3.status === 'proposed' && settled3.length === 1 && settled3[0].outcome === 'failed' && spent() === spentBefore + 3, `${p3.status} ${JSON.stringify(settled3.map((e) => e.outcome))}`);
check('ledger: hash chain intact, proposals open none, the spend counted once', policyMod.verifyLedger().ok && policyMod.openSafeProposals().length === 0 && entries().filter((e) => e.safeTx).length === 1);

// executed proposals are counted before the next decision: the daily limit sees them
const p4 = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(20)) });
Object.assign(svc.st.txs.get(p4.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: '0x' + 'e4'.repeat(32) }); // receipt unreadable: counted (conservative)
const p5 = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: USDC, data: transferData(MERCHANT, u(24)) });
check('an executed proposal is settled before the next one is evaluated: $24 is now above the remaining daily budget', p5.status === 'proposed' && p5.policy.decision === 'needs_approval' && p5.policy.reasons.some((r) => /remaining daily budget/.test(r)) && spent() === spentBefore + 23, `${p5.policy?.reasons?.join('; ')} · $${spent()}`);
check('the safe-propose signer never executes anything itself', await sp.sendTransaction('base-sepolia', { to: MERCHANT }).then(() => false, (e) => e.broadcast === 'not_sent') && chain.state.raw.length === raws);
check('no Safe API key in the ledger or results', !fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').includes(svc.apiKey) && !JSON.stringify([p1, p2, pDown, sp.describe()]).includes(svc.apiKey));

// trading limits (1.14, review 1.14 F4): a proposal they refuse is never proposed; an executed proposal's loss counts
{
  const { applyTradingState } = await import('../src/trading.js');
  applyTradingState({ routers: `base-sepolia:${MODULE}` });
  posts = svc.posts();
  const pt = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: ATTACKER, data: '0x12345678' });
  check('trading limits: a call to a contract off LEEWAY_TRADE_ROUTERS is refused and never proposed', pt.status === 'blocked' && /router allowlist/.test(JSON.stringify(pt)) && svc.posts() === posts, `${pt.status} ${pt.reason ?? ''}`.slice(0, 200));
  const pp = await executeTx(ctxFor(sp), { chain: 'base-sepolia', to: MERCHANT, valueWei: 10n ** 14n });
  check('trading limits: a plain payment is not a trade: still proposed', pp.status === 'proposed', `${pp.status} ${pp.reason ?? ''}`.slice(0, 200));
  applyTradingState(null);
  const h = '0x' + 'f4'.repeat(32);
  policyMod.recordSafeProposal({ safeTxHash: h, safe: SAFE, chain: 'base-sepolia', nonce: 99, usd: 10, counterparty: MERCHANT, decision: 'allow', reasons: ['test'], meta: { tool: 'tx', chain: 'base-sepolia' }, trade: { lossUsd: 0.4, dailyCapUsd: 10 } });
  const e = policyMod.settleSafeProposal(h, { outcome: 'executed', now: Date.now() });
  check('trading limits: an executed proposal\'s spend entry carries the trade\'s loss (the daily loss stop counts it)', e?.trade?.lossUsd === 0.4 && lines().find((x) => x.kind === 'safe_proposed' && x.safeTxHash === h)?.trade?.lossUsd === 0.4 && policyMod.tradeLossToday()?.usd >= 0.4, JSON.stringify(e?.trade));
}

await svc.close();
console.log(failed ? `\n${failed} Safe signer check(s) failed (${passed} passed)` : `\nall ${passed} Safe signer checks passed`);
process.exit(failed ? 1 : 0);
