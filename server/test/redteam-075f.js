// Release gate F on the 0.7.5 candidate: regression tests for its findings.
//  F-1 EIP-7708 chains report native transfers in eth_simulateV1 as Transfer logs of the system address
//      0xff..fe (not 0xeeee): they count as native, once, in the log parsing and in the "value was traced" check
//  F-2 balance reads use 0x13880 gas each and run in their own blocks (before-reads, transaction, after-reads in
//      three consecutive blockStateCalls), so a node that counts call gas limits against the block gas limit still
//      measures 24 accounts; state must carry over between the blocks, anything else fails closed
//  F-3 decide() refuses to approve a request with a pre-0.7.5 (6-hex) id: the agent requests it again
//  F-4 GoPlus honeypot_related_address is not applied to a curated token contract called as `to`
//  F-5 doctor warns when avalanche can execute (no public RPC supports eth_simulateV1)
// Offline except the doctor run, whose RPC probes do not change the outcome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseAbi, encodeFunctionData, toEventSelector } from 'viem';
import { simulateV1Answer, SYSTEM_7708 } from './fixtures/sim-v1.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-f-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();

const ACCT = '0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0';    // allowlisted, marked #account
const VAULT = '0x7a017a017a017a017a017a017a017a017a017a01';   // allowlisted plain contract that takes value
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';  // x402 USDC on base-sepolia
const WETH_BASE = '0x4200000000000000000000000000000000000006'; // curated WETH (Base, Optimism predeploy)
const USDC_OP = '0x0b2c639c533813f4aa9d7837caf62653d097ff85';  // curated USDC on Optimism
const OTHER = '0x9999999999999999999999999999999999999999';    // a contract on no list
const ATTACKER = '0x5555555555555555555555555555555555555555'; // on the denylist
const FRIEND = '0x4444444444444444444444444444444444444444';
const FRESH = '0x7777777777777777777777777777777777777777';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: key,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '2', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_SESSION_HTTP_LOOPBACK: '',
  LEEWAY_DENYLIST: ATTACKER,
  LEEWAY_CONTRACT_ALLOWLIST: [`base-sepolia:${ACCT}#account`, `base-sepolia:${VAULT}`].join(','),
});
for (const k of ['LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_TOKEN']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const O = await import('../src/onchain.js');
const C = await import('../src/contracts.js');
const P = await import('../src/policy.js');
const A = await import('../src/approvals.js');
const { CHAINS } = await import('../src/data.js');

const abi = parseAbi(['function execute(address,uint256,bytes)', 'function transfer(address,uint256)', 'function deposit()']);
const e = (fn, args) => encodeFunctionData({ abi, functionName: fn, args });
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const word = (n) => '0x' + pad(BigInt(n).toString(16));
const T_TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const xferLog = (token, from, to, amount) => ({ address: token, topics: [T_TRANSFER, '0x' + pad(from), '0x' + pad(to)], data: word(amount) });
const ETH = 10n ** 18n;
const TENTH_MILLI = 10n ** 14n; // 0.0001 ETH = $0.30 at $3000

/* ---------------- chain mock ---------------- */
let emit = () => [];
let simOpts = {};
let simHook = null; // (params) => answer | undefined: replaces the fixture for one test
let seenSim = [];
let reputation = () => ({ phishing_activities: '0' });
const sctx = {
  CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') {
      seenSim.push(JSON.parse(JSON.stringify(params)));
      const hooked = simHook ? await simHook(params) : undefined;
      return hooked ?? simulateV1Answer(params, (c) => emit(c), simOpts);
    }
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x0';
    if (method === 'eth_estimateGas') return '0xc350';
    if (method === 'eth_getStorageAt') return '0x' + pad(0);
    if (method === 'eth_call') {
      const to = params[0].to.toLowerCase(), d = (params[0].data || '0x').toLowerCase();
      if (d === '0x313ce567') return word([USDC_BS, USDC_OP].includes(to) ? 6 : 18);
      if (['0xa0e67e2b', '0xb0d691fe', '0x9cfd7cff', '0x8da5cb5b', '0xe75235b8', '0x5aef7de6', '0xd4b83992'].includes(d)) throw Object.assign(new Error('execution reverted'), { code: 3 });
      return word(1);
    }
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => {
    const px = { [USDC_BS]: 1, [WETH_BASE]: 3000, [USDC_OP]: 1 };
    if (url.includes('llama')) {
      const coins = {};
      for (const k of decodeURIComponent(url.split('/current/')[1] || '').split(',')) {
        const a = k.split(':')[1];
        if (k.startsWith('coingecko:')) coins[k] = { price: 3000 }; else if (px[a] != null) coins[k] = { price: px[a] };
      }
      return { coins };
    }
    if (url.includes('/simple/price')) return { ethereum: { usd: 3000 } };
    if (url.includes('/token_price/')) return Object.fromEntries(Object.entries(px).filter(([a]) => url.toLowerCase().includes(a)).map(([a, usd]) => [a, { usd }]));
    return {};
  },
  tokenSecurity: async () => null,
  addressSecurity: async (a) => reputation(String(a).toLowerCase()),
  evaluate: P.evaluate,
  accountTargets: C.accountTargets,
  knownTokens: C.knownTokenList,
  contractCallCheck: C.contractCallCheck,
};
const simulate = (to, data, logs, { opts = {}, valueWei = 0n, chain = 'base-sepolia', ctx = sctx, hook = null } = {}) => {
  emit = typeof logs === 'function' ? logs : () => logs;
  simOpts = opts; simHook = hook; seenSim = [];
  return O.simulateTx(ctx, { chain, from: agent, to, data, valueWei });
};
const allowed = (s) => s.policy.decision === 'allow';
const why = (s) => `${s.verdict} · ${s.policy.decision} · $${s.value_out_usd} · ${(s.asset_changes || []).map((x) => `${x.direction} ${x.amount} ${x.symbol}`).join(', ')} · ${s.policy.reasons.join('; ')}`.slice(0, 420);
const onTx = (to, logs) => (c) => (c.to.toLowerCase() === to ? logs : []);
const outs = (s) => (s.asset_changes || []).filter((x) => x.direction === 'out');

/* ================= F-1: EIP-7708 native transfer logs (system address 0xff..fe) ================= */
check('F-1: the fixture reports native transfers at the EIP-7708 system address', SYSTEM_7708 === '0xfffffffffffffffffffffffffffffffffffffffe');
const plain7708 = await simulate(FRESH, '0x', onTx(FRESH, [xferLog(NATIVE, agent, FRESH, TENTH_MILLI)]), { opts: { nativeLogs: '7708' }, valueWei: TENTH_MILLI });
check('F-1: a plain 0.0001 ETH transfer on an EIP-7708 chain is one priced ETH outflow and passes as a micro-payment',
  allowed(plain7708) && outs(plain7708).length === 1 && outs(plain7708)[0].symbol === 'ETH' && plain7708.value_out_usd === 0.3, why(plain7708));
check('F-1: ...no "???" asset and no unpriced warning', !(plain7708.asset_changes || []).some((x) => x.symbol === '???') && !plain7708.warnings.some((w) => /could not price/.test(w.message)), why(plain7708));

const vaultCall = e('deposit', []);
const value7708 = await simulate(VAULT, vaultCall, onTx(VAULT, [xferLog(NATIVE, agent, VAULT, TENTH_MILLI)]), { opts: { nativeLogs: '7708' }, valueWei: TENTH_MILLI });
check('F-1: an allowlisted call sending 0.0001 ETH, traced as an EIP-7708 log, counts as traced (no untraced park)',
  allowed(value7708) && !value7708.policy.reasons.some((r) => /did not trace/.test(r)) && value7708.value_out_usd === 0.3, why(value7708));

const both = await simulate(VAULT, vaultCall, onTx(VAULT, [xferLog(NATIVE, agent, VAULT, TENTH_MILLI)]), { opts: { nativeLogs: 'both' }, valueWei: TENTH_MILLI });
check('F-1: a node that reports the same transfer at 0xeeee AND 0xff..fe counts it once', allowed(both) && outs(both).length === 1 && outs(both)[0].amount === '0.0001' && both.value_out_usd === 0.3, why(both));

const acct7708 = await simulate(ACCT, e('execute', [FRIEND, TENTH_MILLI, '0x']), onTx(ACCT, [xferLog(NATIVE, ACCT, FRIEND, TENTH_MILLI)]), { opts: { nativeLogs: '7708' } });
check('F-1: 0.0001 ETH leaving the #account, traced only as an EIP-7708 log, is attributed (not "dropped by more than the logs explain")',
  allowed(acct7708) && !acct7708.policy.reasons.some((r) => /attribut/i.test(r)) && outs(acct7708).length === 1 && outs(acct7708)[0].symbol === 'ETH', why(acct7708));
const acctBig = await simulate(ACCT, e('execute', [ATTACKER, 300n * ETH, '0x']), onTx(ACCT, [xferLog(NATIVE, ACCT, ATTACKER, 300n * ETH)]), { opts: { nativeLogs: '7708' } });
check('F-1: 300 ETH from the #account to a denylisted address (EIP-7708 log) is denied, naming the recipient',
  acctBig.policy.decision === 'deny' && acctBig.policy.reasons.some((r) => r.includes(ATTACKER)) && acctBig.value_out_usd >= 900_000, why(acctBig));

const untraced = await simulate(VAULT, vaultCall, onTx(VAULT, [xferLog(NATIVE, agent, VAULT, TENTH_MILLI)]), { opts: { noTraceTransfers: true }, valueWei: TENTH_MILLI });
check('F-1: a value call with no native transfer log at all still parks as untraced', untraced.policy.decision === 'needs_approval' && untraced.policy.reasons.some((r) => /did not trace/.test(r)), why(untraced));
const fakeSys = await simulate(VAULT, vaultCall, onTx(VAULT, [{ address: SYSTEM_7708, topics: [toEventSelector('Burn(address,uint256)'), '0x' + pad(agent)], data: word(TENTH_MILLI) }]), { opts: { noTraceTransfers: true }, valueWei: TENTH_MILLI });
check('F-1: another event of the system address is not a native transfer: still untraced', fakeSys.policy.decision === 'needs_approval' && fakeSys.policy.reasons.some((r) => /did not trace/.test(r)), why(fakeSys));

/* ================= F-2: read gas 0x13880, reads and transaction in three consecutive blocks ================= */
const small = e('transfer', [FRIEND, 100_000n]); // 0.10 USDC
const f2 = await simulate(USDC_BS, small, onTx(USDC_BS, [xferLog(USDC_BS, agent, FRIEND, 100_000n)]));
const req = seenSim[0]?.[0];
const bsc = req?.blockStateCalls || [];
const reads0 = bsc[0]?.calls || [], reads2 = bsc[2]?.calls || [];
check('F-2: eth_simulateV1 gets three blockStateCalls: before-reads, the transaction, after-reads', bsc.length === 3 && bsc[1]?.calls?.length === 1 && bsc[1].calls[0].to === USDC_BS && reads0.length > 0 && JSON.stringify(reads0) === JSON.stringify(reads2), `blocks: ${bsc.map((b) => b.calls.length).join('/')}`);
check('F-2: every balance read carries gas 0x13880', reads0.length > 0 && [...reads0, ...reads2].every((c) => c.gas === '0x13880'), [...new Set(reads0.map((c) => c.gas))].join(','));
check('F-2: the state overrides (balance reader code) are set once, in the first block', Boolean(bsc[0]?.stateOverrides) && !bsc[1]?.stateOverrides && !bsc[2]?.stateOverrides);
check('F-2: the measured transfer passes as a micro-payment', allowed(f2) && f2.value_out_usd === 0.1, why(f2));

const noCarry = await simulate(USDC_BS, small, onTx(USDC_BS, [xferLog(USDC_BS, agent, FRIEND, 100_000n)]), { opts: { noCarryOver: true } });
check('F-2: a node that does not carry state from block to block (reader code gone after block 1) fails closed', noCarry.policy.decision !== 'allow' && noCarry.policy.reasons.some((r) => /measure/i.test(r)), why(noCarry));
const gap = await simulate(USDC_BS, small, onTx(USDC_BS, [xferLog(USDC_BS, agent, FRIEND, 100_000n)]), { opts: { numbers: 'gap' } });
check('F-2: non-consecutive simulated block numbers fail closed', gap.policy.decision !== 'allow', why(gap));
const twoBlocks = await simulate(USDC_BS, small, () => [], { hook: (p) => simulateV1Answer(p, () => []).slice(0, 2) });
check('F-2: an answer with two blocks for three fails closed', twoBlocks.policy.decision !== 'allow', why(twoBlocks));
const shortTx = await simulate(USDC_BS, small, () => [], { hook: (p) => { const r = simulateV1Answer(p, () => []); r[1].calls = []; return r; } });
check('F-2: an answer whose transaction block has no result fails closed', shortTx.policy.decision !== 'allow', why(shortTx));

// a node like BSC's default RPC: the gas LIMITS of a block's calls must fit the block gas limit
const extra = Array.from({ length: 23 }, (_, i) => '0xacc0' + (i + 1).toString(16).padStart(36, '0'));
const perAccount = 1 + C.knownTokenList('base-sepolia').length;
const R = (extra.length + 1) * perAccount;
const LIMIT = R * 100_000; // fits R reads at 0x13880, not 2R reads at the old 0x30d40 in one block
const gasCapped = (p) => {
  for (const b of p[0].blockStateCalls) if (b.calls.reduce((s, c) => s + Number(BigInt(c.gas ?? 0)), 0) > LIMIT) throw new Error("Block gas limit exceeded by the block's transactions");
  return undefined;
};
const many = await simulate(USDC_BS, small, onTx(USDC_BS, [xferLog(USDC_BS, agent, FRIEND, 100_000n)]), { ctx: { ...sctx, accountTargets: async () => extra }, hook: gasCapped });
check(`F-2: 24 measured accounts (${R} reads) on a node that counts call gas limits per block are measured, not SIMULATION_UNAVAILABLE`, many.verdict !== 'SIMULATION_UNAVAILABLE' && allowed(many), why(many));

/* ================= F-3: no approving a request with a pre-0.7.5 (6-hex) id ================= */
const params3 = { kind: 'tx', chain: 'base-sepolia', to: FRESH, data: '0x', value: '400000000000000000' };
const relabel = (from, to, extraFields = {}) => {
  const db = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
  for (const it of db.items) if (it.id === from) Object.assign(it, { id: to }, extraFields);
  fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(db));
};
const l1 = A.createApproval({ kind: 'tx', params: params3, summary: 'send 0.4 ETH', valueUsd: 1200, reasons: ['above per-transaction limit'] });
relabel(l1.id, 'ABC123'); // a request still pending from 0.7.4
let refusal = null;
try { A.decide('ABC123', 'approve', 'cli'); } catch (err) { refusal = err.message; }
check('F-3: approving a pending 6-hex (pre-0.7.5) request is refused, telling the agent to request it again', /request/i.test(refusal || '') && /again/i.test(refusal || ''), refusal);
check('F-3: ...it stays pending and cannot be used', A.getApproval('ABC123')?.status === 'pending' && typeof A.consume('ABC123', params3) === 'string');
const tryDecide = (...a) => { try { return A.decide(...a); } catch (err) { return { status: err.message }; } };
check('F-3: ...it can still be denied', tryDecide('ABC123', 'deny', 'cli').status === 'denied');
const l2 = A.createApproval({ kind: 'tx', params: params3, summary: 'send 0.4 ETH', valueUsd: 1200, reasons: ['r'] });
check('F-3: a 0.7.5 (16-hex) request is approved and used as before', A.decide(l2.id, 'approve', 'cli').status === 'approved' && A.consume(l2.id, params3) === null);
const l3 = A.createApproval({ kind: 'tx', params: params3, summary: 'send 0.4 ETH', valueUsd: 1200, reasons: ['r'] });
const now = Date.now();
relabel(l3.id, 'D0D0D0', { status: 'approved', useBy: new Date(now + 10 * 60_000).toISOString(), decidedBy: 'owner', decidedAt: new Date(now - 60_000).toISOString() }); // approved by 0.7.4
check('F-3: a 6-hex request that 0.7.4 already approved is still usable once inside its use window', A.consume('D0D0D0', params3) === null && typeof A.consume('D0D0D0', params3) === 'string');

/* ================= F-4: honeypot_related_address on a curated token called as `to` ================= */
const wethXfer = e('transfer', [FRIEND, TENTH_MILLI]);
const hp = { honeypot_related_address: '1', phishing_activities: '0' };
reputation = (a) => (a === WETH_BASE ? hp : { phishing_activities: '0' });
const f4a = await simulate(WETH_BASE, wethXfer, onTx(WETH_BASE, [xferLog(WETH_BASE, agent, FRIEND, TENTH_MILLI)]), { chain: 'base' });
check('F-4: a curated token (Base WETH predeploy) flagged only honeypot_related_address is not treated as flagged when called', f4a.policy.decision === 'allow' && !f4a.warnings.some((w) => /flagged/.test(w.message)), why(f4a));
reputation = (a) => (a === USDC_OP ? hp : { phishing_activities: '0' });
const f4b = await simulate(USDC_OP, e('transfer', [FRIEND, 100_000n]), onTx(USDC_OP, [xferLog(USDC_OP, agent, FRIEND, 100_000n)]), { chain: 'optimism' });
check('F-4: the same for Optimism USDC', f4b.policy.decision === 'allow', why(f4b));
reputation = (a) => (a === WETH_BASE ? { ...hp, phishing_activities: '1' } : { phishing_activities: '0' });
const f4c = await simulate(WETH_BASE, wethXfer, onTx(WETH_BASE, [xferLog(WETH_BASE, agent, FRIEND, TENTH_MILLI)]), { chain: 'base' });
check('F-4: any other GoPlus flag on the curated token still denies', f4c.policy.decision === 'deny' && f4c.warnings.some((w) => /phishing activities/.test(w.message) && !/honeypot/.test(w.message)), why(f4c));
reputation = (a) => (a === OTHER ? hp : { phishing_activities: '0' });
const f4d = await simulate(OTHER, wethXfer, onTx(OTHER, []), { chain: 'base' });
check('F-4: honeypot_related_address on a contract that is not a curated token still denies', f4d.policy.decision === 'deny', why(f4d));
reputation = (a) => (a === FRIEND ? hp : { phishing_activities: '0' });
const f4e = await simulate(WETH_BASE, wethXfer, onTx(WETH_BASE, [xferLog(WETH_BASE, agent, FRIEND, TENTH_MILLI)]), { chain: 'base' });
check('F-4: honeypot_related_address on the recipient of a curated token still denies', f4e.policy.decision === 'deny', why(f4e));
reputation = () => { throw new Error('GoPlus 429'); };
const f4f = await simulate(WETH_BASE, wethXfer, onTx(WETH_BASE, [xferLog(WETH_BASE, agent, FRIEND, TENTH_MILLI)]), { chain: 'base' });
check('F-4: GoPlus down: a curated token transfer still needs a human (reputation unavailable)', f4f.policy.decision === 'needs_approval' && f4f.policy.reasons.some((r) => /reputation unavailable/.test(r)), why(f4f));
reputation = () => ({ phishing_activities: '0' });

/* ================= F-5: doctor warns about avalanche ================= */
const doctor = (chains) => spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js'), 'doctor'], { cwd: path.join(HERE, '..'), encoding: 'utf8', timeout: 60000, env: { ...process.env, LEEWAY_EXECUTION_CHAINS: chains } });
const d1 = doctor('base-sepolia,avalanche');
const avaxLine = d1.stdout.split('\n').find((l) => /avalanche/i.test(l) && /simulateV1/.test(l));
check('F-5: doctor warns when avalanche is in LEEWAY_EXECUTION_CHAINS', Boolean(avaxLine) && /^\s*!/.test(avaxLine) && /no public RPC supports eth_simulateV1; every transaction will need a human, plain AVAX transfers too/.test(avaxLine) && !/only plain AVAX/.test(d1.stdout), avaxLine?.trim() ?? d1.stdout.slice(0, 300));
const d2 = doctor('base-sepolia');
check('F-5: ...and not otherwise', !/no public RPC supports eth_simulateV1/.test(d2.stdout));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall red team F checks passed');
process.exit(failed ? 1 : 0);
