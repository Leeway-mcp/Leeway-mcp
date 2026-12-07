// 0.8 on-chain limits, execution path. Fully offline: the chain (status reads + the manager's dry run),
// eth_simulateV1, prices and the wallet's sendCalls are mocked; the gate, policy, approvals, ledger and
// the real execute.js code run for real. Covers: covered spend → [approveWithSignature?, spend, pay] as one
// batch; over allowance, revoked, expired, unsigned, contract refusal → owner approval (then paid from the
// agent wallet); LEEWAY_SP_FALLBACK=block; non-USDC unchanged; x402 pull-then-sign; reconciliation; flag off
// ignores everything (child process).  Run: node test/onchainExec.js [--live]  (--live adds the x402 case,
// which reads the USDC domain from Base Sepolia)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData, encodeAbiParameters, pad } from 'viem';
import { FIXTURE_WALLET } from './fixtures/smartWallet.js';
import { simulateV1Answer } from './fixtures/sim-v1.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-olx-'));
const agentKey = generatePrivateKey();
const agent = privateKeyToAccount(agentKey).address;
const owner = privateKeyToAccount(generatePrivateKey());
const OWNER_WALLET = FIXTURE_WALLET; // deterministic counterfactual Coinbase Smart Wallet (test/fixtures/smartWallet.js)
Object.assign(process.env, {
  LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_AGENT_KEY: agentKey, LEEWAY_ACCOUNT: 'eoa', LEEWAY_SP_ALLOW_EOA: '1', LEEWAY_EXECUTION_CHAINS: 'base-sepolia',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_SP_FILE: path.join(dir, 'sp.json'),
  LEEWAY_SP_ACCOUNT: OWNER_WALLET, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100',
});
const OL = await import('../src/onchainLimits.js');
const { createFunding } = await import('../src/onchainFunding.js');
const { executeTx, payX402 } = await import('../src/execute.js');
const policyMod = await import('../src/policy.js');
const { decide } = await import('../src/approvals.js');
const { CHAINS } = await import('../src/data.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const cfg = OL.spConfig(process.env);
// EOA mode is refused unless the owner opts in (LEEWAY_SP_ALLOW_EOA=1, set above: this file tests the EOA path)
{
  const t = (env) => { try { OL.spConfig(env); return 'ok'; } catch (e) { return e.message; } };
  check('EOA mode without LEEWAY_SP_ALLOW_EOA: configuration refused, says how to fix it', /need smart account mode: set LEEWAY_ACCOUNT=smart/.test(t({ LEEWAY_ACCOUNT: 'eoa' })) && /LEEWAY_SP_ALLOW_EOA=1/.test(t({})));
  check('smart mode: accepted; EOA with LEEWAY_SP_ALLOW_EOA=1: accepted', t({ LEEWAY_ACCOUNT: 'smart' }) === 'ok' && t({ LEEWAY_SP_ALLOW_EOA: '1' }) === 'ok' && OL.spConfig({ LEEWAY_ACCOUNT: 'smart' }).accountMode === 'smart');
  check('the kill switch config skips the account-mode check', OL.spConfig({ LEEWAY_ACCOUNT: 'eoa' }, { requireSmart: false }).chain === 'base-sepolia');
}
const USDC = cfg.tokenAddress.toLowerCase();
const MANAGER = OL.SPEND_PERMISSION_MANAGER.toLowerCase();
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MERCHANT = '0x2222222222222222222222222222222222222222';
const u = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + to.slice(2).toLowerCase().padStart(64, '0') + amount.toString(16).padStart(64, '0');

/* ---------- the stored, owner-signed permission ---------- */
const NOW = Math.floor(Date.now() / 1000);
const perm = OL.permissionFromPolicy({ policy: policyMod.policy, chain: 'base-sepolia', account: OWNER_WALLET, spender: agent, period: 86400, days: 7, now: NOW, salt: 1n });
const writePerm = (p, signature = '0x' + '11'.repeat(65)) => OL.writeStore(process.env.LEEWAY_SP_FILE, OL.serializePermission(p, { chain: 'base-sepolia', signature }));
writePerm(perm);
check('mapping: $50/day policy → 50 USDC per day, 7 days, from UTC midnight', perm.allowance === u(50) && perm.period === 86400 && perm.end - perm.start === 7 * 86400 && perm.start % 86400 === 0);
check('stored permission matches the configuration', OL.checkPermissionConfig(perm, { cfg, spender: agent, policy: policyMod.policy }).length === 0);

/* ---------- mocked chain: the manager's state and its rules ---------- */
const chain = { approved: false, revoked: false, spent: 0n, balance: u(1000), refuse: null, managerIsOwner: true, now: NOW, readFails: false };
const adapter = {
  async readStatus(p) {
    if (chain.readFails) throw new Error('fetch failed (mock RPC down)');
    const h = OL.permissionHash(p, cfg.chainId);
    let period = null, reason = null;
    try { period = OL.currentPeriod(p, chain.now); period.spend = chain.spent; } catch (e) { reason = /ended/.test(e.message) ? 'permission has ended' : 'permission has not started yet'; }
    const remaining = period ? p.allowance - chain.spent : 0n;
    const ok = chain.approved && !chain.revoked && !!period && chain.managerIsOwner;
    if (!reason) reason = chain.revoked ? 'permission is revoked' : !chain.approved ? 'permission is not approved on chain yet' : !chain.managerIsOwner ? 'the manager is not an owner of the account' : null;
    return { ok, reason: ok ? null : reason, chainId: cfg.chainId, blockTimestamp: chain.now, hash: h, hashMatches: true, approved: chain.approved, revoked: chain.revoked, accountDeployed: true, managerIsOwner: chain.managerIsOwner, period, allowance: p.allowance, remaining, accountBalance: chain.balance, spendable: ok ? remaining : 0n, exposure: period ? OL.worstCaseExposure(p, chain.now, period) : null };
  },
  async simulatePull(p, value, { signature, approved }) {
    simCalls.push({ value, signature, approved });
    if (chain.refuse) return { ok: false, error: chain.refuse };
    if (chain.revoked || (!approved && !signature)) return { ok: false, error: 'UnauthorizedSpendPermission' };
    if (value > p.allowance - chain.spent) return { ok: false, error: 'ExceededSpendPermission' };
    return { ok: true };
  },
};
const simCalls = [];
const sent = [];
// EOA mode: one confirmed transaction per call; a spend() moves the allowance on the mocked chain
const send = async (c, calls) => {
  sent.push(calls);
  return calls.map((x, i) => {
    if (x.to.toLowerCase() === MANAGER && x.data.startsWith('0x415a9735')) chain.spent += decodeFunctionData({ abi: OL.MANAGER_ABI, data: x.data }).args[1];
    if (x.to.toLowerCase() === MANAGER && x.data.startsWith('0xb9ffc8e1')) chain.approved = true;
    return { account: 'eoa', hash: '0x' + String(sent.length).padStart(2, '0') + String(i).padStart(62, '0'), onchain_status: 'confirmed' };
  });
};
const funding = createFunding({ cfg, adapter, send, policy: policyMod.policy, ledgerEntries: () => policyMod.ledgerEntries({ days: 2 }), now: () => chain.now });

/* ---------- mocked eth_simulateV1 (enough of it for USDC transfers and the pull) ---------- */
let agentUsdc = 0n;
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const rpc = async (c, method, params) => {
  if (method === 'eth_simulateV1') {
    // 0.7.5: the answer models balances (sim-v1.mjs), so the before / after balance reads around the transaction see
    // the pull and the payment; the agent's USDC starts at agentUsdc, and a transfer above it reverts
    let bal = agentUsdc;
    const reverted = new Set();
    const logsFor = (x) => {
      const to = x.to.toLowerCase();
      if (to === MANAGER && x.data.startsWith('0x415a9735')) {
        const v = decodeFunctionData({ abi: OL.MANAGER_ABI, data: x.data }).args[1];
        bal += v;
        return [{ address: USDC, topics: [T_TRANSFER, pad(OWNER_WALLET.toLowerCase()), pad(x.from)], data: word(v) }];
      }
      if (to === MANAGER) return [];
      if (to === USDC && x.data.startsWith('0xa9059cbb')) {
        const rcpt = '0x' + x.data.slice(34, 74), v = BigInt('0x' + x.data.slice(74, 138));
        if (v > bal) { reverted.add(x); return []; }
        bal -= v;
        return [{ address: USDC, topics: [T_TRANSFER, pad(x.from), pad(rcpt)], data: word(v) }];
      }
      return [];
    };
    return simulateV1Answer(params, logsFor, {
      start: (a, t) => (a === agent.toLowerCase() && t === USDC ? agentUsdc : 10n ** 30n),
      result: (x) => (reverted.has(x) ? { status: '0x0', gasUsed: '0x800', error: { message: 'execution reverted: ERC20: transfer amount exceeds balance' } } : {}),
    });
  }
  if (method === 'eth_getCode') return params[0].toLowerCase() === USDC ? '0x6080' : '0x';
  if (method === 'eth_gasPrice') return '0x1';
  if (method === 'eth_call') {
    const sel = params[0].data.slice(0, 10);
    if (sel === '0x313ce567') return word(6);
    if (sel === '0x95d89b41') return encodeAbiParameters([{ type: 'string' }], ['USDC']);
    return '0x';
  }
  throw new Error(`mock rpc: ${method} not mocked`);
};
const ctx = { CHAINS, rpc, getJSON: async () => ({}), tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: policyMod.evaluate, onchainFunding: funding };
const pay = (usd, extra = {}) => executeTx(ctx, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(MERCHANT, u(usd)), valueWei: 0n, ...extra });
const sels = (calls) => calls.map((c) => (c.to.toLowerCase() === MANAGER ? (c.data.startsWith('0xb9ffc8e1') ? 'approveWithSignature' : c.data.startsWith('0x415a9735') ? 'spend' : c.data.slice(0, 10)) : c.data.startsWith('0xa9059cbb') ? 'transfer' : c.data.slice(0, 10))).join(',');
const lastEntry = () => policyMod.ledgerEntries({ days: 1 }).at(-1);

/* 1. covered, not yet registered: the owner's signature rides in the same batch */
let r = await pay(5);
check('covered spend (first): one batch [approveWithSignature, spend, transfer]', r.status === 'sent' && sent.length === 1 && sels(sent[0]) === 'approveWithSignature,spend,transfer', `${r.status} · ${sent[0] && sels(sent[0])}`);
check('covered spend: pulls exactly the amount (5 USDC) to the agent', decodeFunctionData({ abi: OL.MANAGER_ABI, data: sent[0][1].data }).args[1] === u(5) && decodeFunctionData({ abi: OL.MANAGER_ABI, data: sent[0][1].data }).args[0].spender === agent);
check('covered spend: the contract dry run ran first (approveWithSignature + spend)', simCalls.length >= 1 && simCalls[0].approved === false && !!simCalls[0].signature);
check('covered spend: policy valued it at $5 (the pull is funding, not income)', r.value_usd === 5 && r.approved_by === 'policy', `value_usd ${r.value_usd}`);
check('covered spend: ledger entry records the pull under the permission', lastEntry()?.funding?.pulled === '5000000' && lastEntry()?.funding?.permission === OL.permissionHash(perm, cfg.chainId) && lastEntry()?.valueUsd === 5);
check('covered spend: result shows route, remaining and reset', r.onchain?.route === 'spend-permission' && r.onchain.remaining_after === '45' && !!r.onchain.period_resets_at, JSON.stringify(r.onchain));

/* 2. covered, registered: no approveWithSignature any more */
r = await pay(10);
check('covered spend (registered): batch is [spend, transfer]', r.status === 'sent' && sels(sent.at(-1)) === 'spend,transfer', sels(sent.at(-1)));
const rec = OL.reconcile(await adapter.readStatus(perm), policyMod.ledgerEntries({ days: 2 }), OL.permissionHash(perm, cfg.chainId));
check('reconciliation: on-chain 15 USDC this period = ledger 15 USDC', rec.ok && rec.onchain === u(15) && rec.ledger === u(15));

/* 3. over the allowance left: owner approval, then paid from the agent wallet */
chain.spent = u(48);
const before = sent.length;
r = await pay(5);
check('over allowance (48 of 50 spent, pay 5): routed to owner approval, nothing sent', r.status === 'pending_approval' && sent.length === before && /on-chain limit: .*above the on-chain allowance left/.test(r.reasons.join(';')), r.reasons?.join('; '));
check('over allowance: the agent wallet has no USDC yet, still the owner is asked (sim reverted)', r.simulation?.verdict === 'WILL_REVERT' && r.onchain?.route === 'owner-approval');
decide(r.approval_id, 'approve', 'test');
const blockedRetry = await pay(5, { approvalId: r.approval_id });
check('approved retry while the agent wallet still cannot pay: blocked by simulation, nothing signed', blockedRetry.status === 'blocked' && blockedRetry.reason === 'WILL_REVERT' && sent.length === before);
agentUsdc = u(20);
r = await pay(5);
decide(r.approval_id, 'approve', 'test');
const ok3 = await pay(5, { approvalId: r.approval_id });
check('approved retry with agent funds: pays from the agent wallet, no pull ([transfer] only)', ok3.status === 'sent' && sels(sent.at(-1)) === 'transfer' && ok3.onchain?.route === 'owner-approval', sels(sent.at(-1) || []));
check('approved retry: ledger entry has no pull (reconciliation unaffected)', !lastEntry()?.funding && lastEntry()?.valueUsd === 5);

/* 4. the contract would refuse although the local status looks fine → owner approval */
chain.spent = 0n; chain.refuse = 'ExceededSpendPermission';
r = await pay(3);
check('contract dry run refuses (ExceededSpendPermission): owner approval, nothing sent', r.status === 'pending_approval' && /would refuse this pull \(ExceededSpendPermission\)/.test(r.reasons.join(';')), r.reasons?.join('; '));
chain.refuse = null;

/* 5. revoked → owner approval */
chain.revoked = true;
r = await pay(3);
check('revoked permission: owner approval', r.status === 'pending_approval' && /revoked/.test(r.reasons.join(';')));
chain.revoked = false;

/* 6. expired → owner approval */
chain.now = perm.end + 10;
r = await pay(3);
check('expired permission: owner approval', r.status === 'pending_approval' && /ended/.test(r.reasons.join(';')), r.reasons?.join('; '));
chain.now = NOW;

/* 7. RPC down → owner approval (fail closed to a human) */
chain.readFails = true;
r = await pay(3);
check('permission status unreadable (RPC down): owner approval', r.status === 'pending_approval' && /could not read the on-chain permission/.test(r.reasons.join(';')));
chain.readFails = false;

/* 8. edited permission file (bigger allowance): does not match the configuration → owner approval */
writePerm({ ...perm, allowance: u(5000) });
r = await pay(3);
check('permission file edited to 5000 USDC/day: refused as not matching the configuration', r.status === 'pending_approval' && /does not match the configuration/.test(r.reasons.join(';')));
writePerm(perm, null);
chain.approved = false;
r = await pay(3);
check('permission not signed yet: owner approval', r.status === 'pending_approval' && /not signed/.test(r.reasons.join(';')));
writePerm(perm); chain.approved = true;

/* 9. deny stays deny; non-USDC stays on the 0.7 path */
const denyFunding = createFunding({ cfg, adapter, send, policy: policyMod.policy, now: () => chain.now });
r = await executeTx({ ...ctx, onchainFunding: denyFunding }, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(MERCHANT, u(600)), valueWei: 0n });
check('above the hard cap: still denied by policy (on-chain route never weakens a deny)', r.status === 'blocked', r.reason);
const n = sent.length;
r = await executeTx(ctx, { chain: 'base-sepolia', to: MERCHANT, data: '0x', valueWei: 0n });
check('non-USDC call: no on-chain route, 0.7 path', !r.onchain && sent.length === n + 1 && sels(sent.at(-1)) === '0x', r.status);

const m = sent.length;
r = await executeTx(ctx, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(OWNER_WALLET, u(2)), valueWei: 0n });
check('USDC sent back to the owner wallet: never funded by the owner permission itself', !r.onchain && (r.status !== 'sent' || sels(sent.at(-1)) === 'transfer') && !sent.slice(m).some((c) => sels(c).includes('spend')), r.status);

/* 10. LEEWAY_SP_FALLBACK=block */
const blockFunding = createFunding({ cfg: { ...cfg, fallback: 'block' }, adapter, send, policy: policyMod.policy, now: () => chain.now });
chain.spent = u(49);
r = await executeTx({ ...ctx, onchainFunding: blockFunding }, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(MERCHANT, u(5)), valueWei: 0n });
check('LEEWAY_SP_FALLBACK=block: refused outright', r.status === 'blocked' && /on-chain limits:/.test(r.reason));
chain.spent = 0n;

/* 11. owner approval still applies to covered spends (LEEWAY_REQUIRE_APPROVAL semantics unchanged) */
const strict = { ...ctx, evaluate: (a) => { const p = policyMod.evaluate(a); return p.decision === 'allow' && a.valueUsd > 1 ? { ...p, decision: 'needs_approval', reasons: ['owner requires approval for non-micro spends'] } : p; } };
r = await executeTx(strict, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(MERCHANT, u(4)), valueWei: 0n });
check('covered spend that policy wants approved: pending approval first, message says it is paid via the permission', r.status === 'pending_approval' && r.onchain?.route === 'spend-permission');
decide(r.approval_id, 'approve', 'test');
r = await executeTx(strict, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(MERCHANT, u(4)), valueWei: 0n, approvalId: r.approval_id });
check('…after the owner approves: funded through the permission [spend, transfer]', r.status === 'sent' && sels(sent.at(-1)) === 'spend,transfer');

/* 12. x402 in EOA mode: pull first (confirmed), then sign the authorization for exactly that amount */
const fetchImpl = async (url, init) => {
  const hdr = init?.headers?.['X-PAYMENT'];
  if (!hdr) return new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: cfg.tokenAddress, payTo: MERCHANT, maxAmountRequired: '2000000', maxTimeoutSeconds: 60 }] }), { status: 402, headers: { 'Content-Type': 'application/json' } });
  const p = JSON.parse(Buffer.from(hdr, 'base64').toString());
  return new Response(JSON.stringify({ ok: true, value: p.payload.authorization.value }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
const x402ctx = { ...ctx, addressSecurity: async () => ({}) };
// x402_pay reads the USDC EIP-712 domain (name, version) from Base Sepolia: live only (--live or LEEWAY_SP_LIVE=1)
const live = process.argv.includes('--live') || process.env.LEEWAY_SP_LIVE === '1';
const x = live ? await payX402(x402ctx, { url: 'https://api.example.com/weather', fetchImpl }).catch((e) => ({ error: e.message })) : { error: 'offline run (pass --live)' };
if (x.error && /offline run|fetch failed|HTTP request failed|timed out|ENOTFOUND/i.test(x.error)) console.log(`- x402 covered payment (pull, then sign)  · skipped: ${x.error.split('\n')[0]}`);
else {
  check('x402 covered: paid, pulled first ([spend] in EOA mode), authorization for exactly 2 USDC', x.status === 'paid' && sels(sent.at(-1)) === 'spend' && JSON.parse(x.body).value === '2000000' && x.onchain?.route === 'spend-permission', `${x.status} ${x.error || ''}`);
  check('x402 covered: ledger records the pull', lastEntry()?.funding?.pulled === '2000000');
}

/* 13. summary for doctor / dashboard / Telegram */
// the mock chain was reset between cases above: put back exactly what the ledger says was pulled this period
chain.spent = policyMod.ledgerEntries({ days: 1 }).filter((e) => e.funding?.permission === OL.permissionHash(perm, cfg.chainId)).reduce((a, e) => a + BigInt(e.funding.pulled), 0n);
const s = await funding.summary();
check('summary: active, allowance, remaining, reset, expiry, ledger matches chain', s.state === 'active' && s.allowance === '50' && s.remaining != null && s.periodEnd > NOW && s.end === perm.end && s.reconcile?.ok === true, `${s.state} · left ${s.remaining} · ${s.lines.join(' | ')}`);
chain.now = perm.end - 3600;
const late = await funding.summary();
check('summary: renewal reminder inside LEEWAY_SP_RENEW_HOURS', late.renewalDue && late.warnings.some((w) => /renew/.test(w)));
chain.now = NOW;
chain.spent += u(7); // a pull Leeway did not make (leaked key)
const mism = await funding.summary();
check('summary: an on-chain pull outside Leeway shows as a ledger mismatch', mism.reconcile && !mism.reconcile.ok && mism.warnings.some((w) => /differs from the ledger/.test(w)));
const { onchainReminder, limitsText } = await import('../src/telegram.js');
const msgs = [];
await onchainReminder({ summary: async () => mism, send: async (t) => msgs.push(t) });
await onchainReminder({ summary: async () => mism, send: async (t) => msgs.push(t) });
check('Telegram: mismatch reminder sent once a day, with the revoke hint', msgs.length === 1 && /does not match the ledger/.test(msgs[0]) && /onchain-limits revoke/.test(msgs[0]));
check('Telegram: /limits text lists allowance, period and expiry', /per day/.test(limitsText(s)) && /expires/.test(limitsText(s)));

/* 15. the 0.7.5 policy applies to the 0.8 flow: strict contract calls, authority grants, the kill switch */
{
  const { contractCallCheck } = await import('../src/contracts.js');
  const { approvalCalls, spendPermissionPull } = await import('../src/onchain.js');
  const { revokeOnchainPermission } = await import('../src/execute.js');
  const { encodeFunctionData } = await import('viem');
  const sctx = { ...ctx, contractCallCheck };
  chain.spent = 0n; chain.approved = false; writePerm(perm);
  const k = sent.length;
  r = await executeTx(sctx, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transferData(MERCHANT, u(1)), valueWei: 0n });
  check('strict contract calls on: the planner\'s owner-signed pull [approveWithSignature, spend] is not a raw contract call or a grant: sent by policy', r.status === 'sent' && sent.length === k + 1 && sels(sent.at(-1)) === 'approveWithSignature,spend,transfer' && r.approved_by === 'policy', `${r.status} ${(r.reasons || []).join('; ')}`);
  const enc = (fn, args) => encodeFunctionData({ abi: OL.MANAGER_ABI, functionName: fn, args });
  const grantToOther = OL.buildPermission({ account: agent, spender: MERCHANT, token: cfg.tokenAddress, allowance: u(1000), period: 86400, start: perm.start, end: perm.end });
  r = await executeTx(sctx, { chain: 'base-sepolia', to: OL.SPEND_PERMISSION_MANAGER, data: enc('approve', [grantToOther]), valueWei: 0n });
  check('send_transaction SpendPermissionManager.approve (agent wallet grants a third party): needs a human, as an authority change and a non-allowlisted call', r.status === 'pending_approval' && r.reasons.some((x) => /changes ownership, admin rights/.test(x)) && r.reasons.some((x) => /non-allowlisted contract/.test(x)), (r.reasons || [r.reason]).join('; '));
  const sig = '0x' + '11'.repeat(65);
  r = await executeTx(sctx, { chain: 'base-sepolia', to: OL.SPEND_PERMISSION_MANAGER, data: enc('approveWithSignature', [perm, sig]), valueWei: 0n });
  check('send_transaction approveWithSignature crafted by the agent (even of the owner permission): needs a human; only the planner\'s own pull is exempt', r.status === 'pending_approval', (r.reasons || [r.reason]).join('; '));
  const auth = (fn, args) => approvalCalls(enc(fn, args)).some((g) => g.authority);
  check('approvalCalls: approve, approveWithSignature and approveWithRevoke of a spend permission are authority grants', auth('approve', [perm]) && auth('approveWithSignature', [perm, sig]) && approvalCalls('0x7000882d' + '00'.repeat(32 * 5)).some((g) => g.authority) && !auth('spend', [perm, 1n]));
  check('spendPermissionPull: only spend / approveWithSignature to the manager, spender = sender, account = the configured owner wallet', spendPermissionPull(OL.SPEND_PERMISSION_MANAGER, enc('spend', [perm, 1n]), agent, OWNER_WALLET) && spendPermissionPull(OL.SPEND_PERMISSION_MANAGER, enc('approveWithSignature', [perm, sig]), agent, OWNER_WALLET)
    && !spendPermissionPull(OL.SPEND_PERMISSION_MANAGER, enc('approve', [perm]), agent, OWNER_WALLET) && !spendPermissionPull(OL.SPEND_PERMISSION_MANAGER, enc('spend', [perm, 1n]), MERCHANT, OWNER_WALLET)
    && !spendPermissionPull(OL.SPEND_PERMISSION_MANAGER, enc('spend', [perm, 1n]), agent, MERCHANT) && !spendPermissionPull(MERCHANT, enc('spend', [perm, 1n]), agent, OWNER_WALLET)
    && !spendPermissionPull(OL.SPEND_PERMISSION_MANAGER, enc('approveWithSignature', [grantToOther, sig]), agent, agent));
  // kill switch: refused without sending when already revoked; otherwise one revokeAsSpender, recorded as a $0 transaction
  const k2 = sent.length;
  chain.revoked = true;
  r = await revokeOnchainPermission(ctx);
  check('kill switch on a revoked permission: nothing sent', r.status === 'already_revoked' && sent.length === k2);
  chain.revoked = false;
  r = await revokeOnchainPermission(ctx);
  check('kill switch: one revokeAsSpender from the agent, recorded in the ledger as a $0 transaction', r.status === 'revoked' && sent.length === k2 + 1 && sent.at(-1)[0].data.startsWith('0xb2c2b019') && lastEntry()?.valueUsd === 0 && /revokeAsSpender/.test(lastEntry()?.memo), lastEntry()?.memo);
  chain.revoked = false; chain.approved = true;
}

/* 14. flag off: an injected planner is ignored (child process, same code) */
const childSrc = `
process.env.LEEWAY_ONCHAIN_LIMITS='off';
const { executeTx } = await import(${JSON.stringify(new URL('../src/execute.js', import.meta.url).href)});
const { evaluate } = await import(${JSON.stringify(new URL('../src/policy.js', import.meta.url).href)});
const { CHAINS } = await import(${JSON.stringify(new URL('../src/data.js', import.meta.url).href)});
const boom = new Proxy({}, { get() { throw new Error('planner used with the flag off'); } });
const rpc = async (c, m) => m === 'eth_simulateV1' ? [{ number: '0x1', calls: [{ status: '0x1', gasUsed: '0x5208', logs: [] }] }] : m === 'eth_gasPrice' ? '0x1' : '0x';
const r = await executeTx({ CHAINS, rpc, getJSON: async () => ({}), addressSecurity: async () => ({}), evaluate, onchainFunding: boom }, { chain: 'base-sepolia', to: '${cfg.tokenAddress}', data: '${transferData(MERCHANT, u(5))}', valueWei: 0n });
console.log(JSON.stringify({ status: r.status, onchain: r.onchain ?? null }));`;
const childFile = path.join(dir, 'child.mjs');
fs.writeFileSync(childFile, childSrc);
let child;
try { child = JSON.parse(execFileSync(process.execPath, [childFile], { env: { ...process.env, LEEWAY_ONCHAIN_LIMITS: 'off', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_APPROVALS: path.join(dir, 'a2.json'), LEEWAY_LEDGER: path.join(dir, 'l2.json') }, encoding: 'utf8' }).trim().split('\n').at(-1)); } catch (e) { child = { error: e.message }; }
check('flag off: execute.js never touches the on-chain planner, even if one is injected', child.status === 'pending_approval' && child.onchain === null, JSON.stringify(child));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall on-chain execution checks passed');
process.exitCode = failed ? 1 : 0; // not process.exit(): a hard exit while sockets close can abort on Windows
