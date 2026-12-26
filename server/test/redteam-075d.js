// Red team D on the 0.7.5 candidate: regression tests for its findings.
//  D-1 value that leaves any account of the wrapper chain (execute, executeBatch, Safe execTransaction and its gas
//      refund, module calls) counts toward the limits, the recipients and the parties; an untraced simulation of a
//      call through an account fails closed; operator / delegation events count for every account of the chain.
//  D-2 a MultiSendCallOnly entry with to = 0x0 is the delegating account itself.
//  D-3 calls an allowlisted account makes to other contracts follow the strict contract rule; Safe AllowanceModule
//      delegates and allowances are authority changes.
//  D-4 the config-file merge reduces every environment entry for an address before intersecting.
//  D-5 only a genuine revert or a clean answer caches "not an account"; any other probe error fails closed.
//  D-6 an owner approval is never used while the ledger counts as rewound; decided approvals are a rewind signal.
//  D-7 IPv4-mapped / NAT64 / IPv4-compatible IPv6 hosts are their IPv4 address; malformed entries are refused.
// Offline: every chain read is a local mock.
import { simulateV1Answer } from './fixtures/sim-v1.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, encodePacked, encodeAbiParameters, parseAbi, size, toEventSelector, toFunctionSelector } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-d-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();

const ACCT = '0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0';    // allowlisted, marked #account
const DET = '0xde7de7de7de7de7de7de7de7de7de7de7de7de70';     // allowlisted, detected: entryPoint()
const PLAIN = '0x9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a';   // allowlisted plain contract
const PINNED = '0x919e919e919e919e919e919e919e919e919e919e';  // allowlisted, transfer pinned
const OTHER = '0x0707070707070707070707070707070707070707';   // not allowlisted
const MODULE = '0xcfbfac74c26f8647cbdb8c5caf80bb5b32e43134';  // Safe AllowanceModule (not allowlisted)
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';    // x402 USDC on base-sepolia: a known token
const ATTACKER = '0x5555555555555555555555555555555555555555'; // on the denylist
const FLAGGED = '0xf1a9f1a9f1a9f1a9f1a9f1a9f1a9f1a9f1a9f1a9';  // reputation: phishing
const FRIEND = '0x4444444444444444444444444444444444444444';
const NFT = '0x2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f';
const Z = '0x0000000000000000000000000000000000000000';
const MSCOS = ['0x40a2accbd92bca938b02010e17a5b8929b49130d', '0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b', '0x9641d764fc13c8b624c04430c7356c1c7c8102e2', '0xa83c336b20401af773b6219ba5027174338d1836'];
const MSCO150 = MSCOS[3];

Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: key,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '2', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_SESSION_HTTP_LOOPBACK: '',
  LEEWAY_DENYLIST: `${ATTACKER},1.2.3.4,10.0.0.1`,
  LEEWAY_CONTRACT_ALLOWLIST: [`base-sepolia:${ACCT}#account`, `base-sepolia:${DET}`, `base-sepolia:${PLAIN}`, `base-sepolia:${PINNED}#0xa9059cbb`, `base-sepolia:${USDC}`].join(','),
});
for (const k of ['LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_TOKEN']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const O = await import('../src/onchain.js');
const C = await import('../src/contracts.js');
const P = await import('../src/policy.js');
const CF = await import('../src/config.js');
const { mergeConfig } = await import('../src/configfile.js');
const { CHAINS } = await import('../src/data.js');

const abi = parseAbi([
  'function execute(address,uint256,bytes)', 'function execute(address,uint256,bytes,uint8)', 'function executeBatch((address,uint256,bytes)[])', 'function transfer(address,uint256)', 'function approve(address,uint256)',
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)',
  'function execTransactionFromModule(address,uint256,bytes,uint8)', 'function multiSend(bytes)',
  'function addDelegate(address)', 'function setAllowance(address,address,uint96,uint16,uint32)',
]);
const e = (fn, args) => encodeFunctionData({ abi, functionName: fn, args });
const sig = '0x' + '00'.repeat(65);
const exec = (to, data, op, extra = {}) => e('execTransaction', [to, extra.value ?? 0n, data, op, 0n, extra.baseGas ?? 0n, extra.gasPrice ?? 0n, extra.gasToken ?? Z, extra.refundReceiver ?? Z, sig]);
const entry = (op, to, data) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [op, to, 0n, BigInt(size(data)), data]);
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const word = (n) => '0x' + pad(BigInt(n).toString(16));
const T_TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const xferLog = (token, from, to, amount) => ({ address: token, topics: [T_TRANSFER, '0x' + pad(from), '0x' + pad(to)], data: word(amount) });
const MILLION_USDC = 1_000_000n * 10n ** 6n;

/* ---------------- D-1: value leaving any account of the wrapper chain ---------------- */
let emit = () => [];
let simMode = 'v1'; // v1 | untraced
const sctx = {
  CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') {
      if (simMode === 'untraced') throw Object.assign(new Error('the method eth_simulateV1 does not exist/is not available'), { code: -32601 });
      return simulateV1Answer(params, (c) => emit(c));
    }
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_estimateGas') return '0xc350';
    if (method === 'eth_getStorageAt') return '0x' + pad(0);
    if (method === 'eth_call') return params[0].data === '0x313ce567' ? word(6) : params[0].data ? word(1) : '0x';
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => {
    if (url.includes('llama')) return { coins: { 'coingecko:ethereum': { price: 3000 } } };
    if (url.includes('/simple/price')) return { ethereum: { usd: 3000 } };
    if (url.includes('/token_price/')) return { [USDC]: { usd: 1 } };
    return {};
  },
  tokenSecurity: async () => null,
  addressSecurity: async (a) => ({ phishing_activities: a.toLowerCase() === FLAGGED ? '1' : '0' }),
  evaluate: P.evaluate,
};
const LOOSE_EVAL = (a) => ({ ...P.evaluate(a), decision: 'allow', reasons: ['within all limits'] });
const simulate = (to, data, logs, { evaluate = P.evaluate, mode = 'v1' } = {}) => {
  emit = typeof logs === 'function' ? logs : () => logs;
  simMode = mode;
  return O.simulateTx({ ...sctx, evaluate }, { chain: 'base-sepolia', from: agent, to, data });
};
const blocked = (s) => s.policy.decision !== 'allow';
const denied = (s, who) => s.policy.decision === 'deny' && s.policy.reasons.some((r) => r.includes(who));

const xferAttacker = e('transfer', [ATTACKER, MILLION_USDC]);
const s1 = await simulate(ACCT, e('execute', [USDC, 0n, xferAttacker]), [xferLog(USDC, ACCT, ATTACKER, MILLION_USDC)]);
check('D-1: execute(USDC, 0, transfer(denylisted, 1,000,000 USDC)) on an allowlisted account counts $1,000,000 out', s1.value_out_usd >= 1_000_000, `value_out_usd=${s1.value_out_usd}`);
check('D-1: ...and is denied (denylist, hard cap), naming the recipient', denied(s1, ATTACKER) && s1.policy.reasons.some((r) => /hard cap/.test(r)), s1.policy.reasons.join('; '));
check('D-1: ...and the account outflow is listed in asset_changes', s1.asset_changes.some((x) => x.direction === 'out' && x.value_usd >= 1_000_000), JSON.stringify(s1.asset_changes));
const s2 = await simulate(ACCT, e('execute', [ATTACKER, 300n * 10n ** 18n, '0x']), [xferLog(NATIVE, ACCT, ATTACKER, 300n * 10n ** 18n)]);
check('D-1: execute(denylisted, 300 ETH, 0x) on the account counts the native outflow and is denied', s2.value_out_usd >= 900_000 && denied(s2, ATTACKER), `${s2.value_out_usd} · ${s2.policy.reasons.join('; ')}`);
const s3 = await simulate(ACCT, e('executeBatch', [[[USDC, 0n, xferAttacker], [USDC, 0n, xferAttacker]]]), [xferLog(USDC, ACCT, ATTACKER, MILLION_USDC), xferLog(USDC, ACCT, ATTACKER, MILLION_USDC)]);
check('D-1: executeBatch x2 of the transfer counts $2,000,000 and is denied', s3.value_out_usd >= 2_000_000 && denied(s3, ATTACKER), `${s3.value_out_usd}`);
const refund = exec(ATTACKER, '0x', 0, { baseGas: 10n ** 12n, gasPrice: 1n, gasToken: USDC, refundReceiver: ATTACKER });
const s4 = await simulate(ACCT, refund, [xferLog(USDC, ACCT, ATTACKER, MILLION_USDC)]);
check('D-1: Safe execTransaction with gasToken=USDC, refundReceiver=attacker: the $1,000,000 refund counts and is denied', s4.value_out_usd >= 1_000_000 && denied(s4, ATTACKER), `${s4.value_out_usd} · ${s4.policy.reasons.join('; ')}`);
const s4b = await simulate(ACCT, exec(FRIEND, '0x', 0, { baseGas: 10n ** 9n, gasPrice: 1n, gasToken: USDC, refundReceiver: FRIEND }), [xferLog(USDC, ACCT, FRIEND, 10n ** 9n)]);
check('D-1: a $1,000 gas refund to a clean receiver needs a human (above the limits)', s4b.value_out_usd >= 1000 && blocked(s4b), `${s4b.value_out_usd} · ${s4b.policy.decision}`);
const s5 = await simulate(ACCT, e('execTransactionFromModule', [USDC, 0n, e('transfer', [FRIEND, 100n * 10n ** 6n]), 0]), [xferLog(USDC, ACCT, FRIEND, 100n * 10n ** 6n)]);
check('D-1: a module call that moves $100 out of the Safe counts and needs a human', s5.value_out_usd >= 100 && s5.policy.decision === 'needs_approval', `${s5.value_out_usd} · ${s5.policy.reasons.join('; ')}`);
const s6 = await simulate(ACCT, e('execute', [USDC, 0n, e('transfer', [FLAGGED, 10n ** 6n])]), [xferLog(USDC, ACCT, FLAGGED, 10n ** 6n)]);
check('D-1: a $1 transfer from the account to a flagged recipient goes through reputation and is refused', s6.policy.decision === 'deny' && s6.warnings.some((w) => w.message.includes('flagged')), `${s6.policy.decision} · ${s6.warnings.map((w) => w.message).join('; ')}`);
const T_NFT = [T_TRANSFER, '0x' + pad(ACCT), '0x' + pad(ATTACKER), word(7)];
const s7 = await simulate(ACCT, e('execute', [NFT, 0n, '0x12345678']), [{ address: NFT, topics: T_NFT, data: '0x' }]);
check('D-1: an NFT leaving the account counts (nfts_out) and its denylisted recipient is denied', (s7.nfts_out || []).some((n) => n.collection === NFT) && denied(s7, ATTACKER), `${JSON.stringify(s7.nfts_out)} · ${s7.policy.reasons.join('; ')}`);
const s8 = await simulate(DET, e('execute', [USDC, 0n, xferAttacker]), [xferLog(USDC, DET, ATTACKER, MILLION_USDC)]);
check('D-1: the same drain through an unmarked (detected) account is denied too', denied(s8, ATTACKER), s8.policy.reasons.join('; '));
// (a clean recipient: since 1.12 the denylist reads the calldata, so the same transfer to the denylisted address is
// refused whatever the trace, checked right after)
const xferFriend = e('transfer', [FRIEND, MILLION_USDC]);
const s9 = await simulate(ACCT, e('execute', [USDC, 0n, xferFriend]), [], { mode: 'untraced' });
check('D-1: untraced simulation (no eth_simulateV1) of a call through an account needs a human', s9.policy.decision === 'needs_approval' && s9.policy.reasons.some((r) => /trac/i.test(r) && /account/i.test(r)), `${s9.policy.decision} · ${s9.policy.reasons.join('; ')}`);
const s10 = await simulate(ACCT, e('execute', [USDC, 0n, xferFriend]), () => undefined);
check('D-1: a traced simulation that returns no logs for the account call needs a human', s10.policy.decision === 'needs_approval' && s10.policy.reasons.some((r) => /account/i.test(r)), `${s10.policy.decision} · ${s10.policy.reasons.join('; ')}`);
const s9d = await simulate(ACCT, e('execute', [USDC, 0n, xferAttacker]), [], { mode: 'untraced' });
const s10d = await simulate(ACCT, e('execute', [USDC, 0n, xferAttacker]), () => undefined);
check('D-1: ...and the same untraced transfers to the denylisted address are refused, naming it (its calldata names it)', [s9d, s10d].every((s) => denied(s, ATTACKER) && s.policy.reasons.some((r) => r === `${ATTACKER} is on the denylist (the calldata of this spend names it)`)), `${s9d.policy.reasons.join('; ')} | ${s10d.policy.reasons.join('; ')}`);
const s11 = await simulate(ACCT, e('execute', [USDC, 0n, e('transfer', [FRIEND, 10n ** 6n])]), [xferLog(USDC, ACCT, FRIEND, 10n ** 6n)]);
check('D-1 legit: a $1 transfer from the account to a clean recipient stays inside the micro-allowance', s11.policy.decision === 'allow' && s11.value_out_usd === 1, `${s11.value_out_usd} · ${s11.policy.reasons.join('; ')}`);
const s12 = await simulate(USDC, e('transfer', [FRIEND, 10n ** 6n]), [xferLog(USDC, agent, FRIEND, 10n ** 6n)], { mode: 'untraced' });
// 0.7.5 (red team E): without eth_simulateV1 the balances cannot be measured, so any call with calldata needs a human
check('D-1: an untraced ERC-20 transfer by the agent itself needs a human (balances could not be measured), with no smart-account reason', s12.policy.decision === 'needs_approval' && s12.policy.reasons.some((r) => /could not measure account balances/.test(r)) && !s12.policy.reasons.some((r) => /smart account or Safe/.test(r)), s12.policy.reasons.join('; '));
const s13 = await simulate(ACCT, e('execute', [USDC, 0n, e('transfer', [FRIEND, 10n ** 6n])]), [xferLog(USDC, ACCT, FRIEND, 10n ** 6n), xferLog(USDC, FRIEND, ACCT, 10n ** 6n)]);
// 0.7.5 (red team E): outflows are gross per account and asset; what comes back in the same transaction is listed as in, never netted
check('D-1: money that leaves the account counts even if it comes back in the same transaction (gross outflow)', s13.value_out_usd === 1 && s13.asset_changes.some((x) => x.direction === 'in'), `${s13.value_out_usd}`);
const s14 = await simulate(ACCT, e('execute', [ATTACKER, 10n ** 18n, '0x']), [xferLog(NATIVE, agent, ACCT, 10n ** 18n), xferLog(NATIVE, ACCT, ATTACKER, 10n ** 18n)]);
check('D-1: value the agent forwards through the account to a denylisted address is counted once and denied', s14.value_out_usd >= 3000 && s14.value_out_usd < 6001 && denied(s14, ATTACKER), `${s14.value_out_usd}`);

// operator / delegation events owned by the account (were compared with the agent only)
const ev = (sigText) => toEventSelector(sigText);
const EVENTS = {
  'Permit2 Approval(owner=account)': { address: OTHER, topics: [ev('Approval(address,address,address,uint160,uint48)'), '0x' + pad(ACCT), '0x' + pad(USDC), '0x' + pad(ATTACKER)], data: '0x' + pad(1000) + pad(0) },
  'Permit2 Permit(owner=account)': { address: OTHER, topics: [ev('Permit(address,address,address,uint160,uint48,uint48)'), '0x' + pad(ACCT), '0x' + pad(USDC), '0x' + pad(ATTACKER)], data: '0x' + pad(1000) + pad(0) + pad(0) },
  'ERC-777 AuthorizedOperator(holder=account)': { address: OTHER, topics: [ev('AuthorizedOperator(address,address)'), '0x' + pad(ATTACKER), '0x' + pad(ACCT)], data: '0x' },
  'credit delegation BorrowAllowanceDelegated(from=account)': { address: OTHER, topics: [ev('BorrowAllowanceDelegated(address,address,address,uint256)'), '0x' + pad(ACCT), '0x' + pad(ATTACKER), '0x' + pad(USDC)], data: word(1000) },
  'Morpho SetAuthorization(authorizer=account)': { address: OTHER, topics: [ev('SetAuthorization(address,address,address,bool)'), '0x' + pad(ACCT), '0x' + pad(ACCT), '0x' + pad(ATTACKER)], data: word(1) },
  'Balancer RelayerApprovalChanged(sender=account)': { address: OTHER, topics: [ev('RelayerApprovalChanged(address,address,bool)'), '0x' + pad(ATTACKER), '0x' + pad(ACCT)], data: word(1) },
  'ERC-6909 OperatorSet(owner=account)': { address: OTHER, topics: [ev('OperatorSet(address,address,bool)'), '0x' + pad(ACCT), '0x' + pad(ATTACKER)], data: word(1) },
  'ERC-6909 Approval(owner=account)': { address: OTHER, topics: [ev('Approval(address,address,uint256,uint256)'), '0x' + pad(ACCT), '0x' + pad(ATTACKER), word(1)], data: word(1000) },
};
const missedEv = [];
for (const [label, log] of Object.entries(EVENTS)) {
  const s = await simulate(ACCT, e('execute', [OTHER, 0n, '0x12345678']), [log], { evaluate: LOOSE_EVAL });
  if (!(s.policy.decision === 'needs_approval' && (s.granted_allowances || []).some((g) => g.spender === ATTACKER))) missedEv.push(label);
}
check(`D-1: ${Object.keys(EVENTS).length} operator / delegation events owned by the called account count as grants`, !missedEv.length, missedEv.join(' | ') || 'all');

/* ---------------- D-2 / D-3: structural walk ---------------- */
const rpc = async (chain, method, params) => {
  if (method === 'eth_getCode') return '0x6080604052';
  if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
  const to = params[0].to.toLowerCase(), d = params[0].data.toLowerCase();
  if (to === DET && d === '0xb0d691fe') return word('0x0000000071727de22e5e9d8baf0edac6f37da032');
  if (d === '0x8da5cb5b') return '0x' + pad(FRIEND);
  throw Object.assign(new Error('execution reverted'), { code: 3 });
};
const cc = (to, d, r = rpc) => C.contractCallCheck('base-sepolia', to, d, { from: agent, rpc: r });
const UNKNOWN = '0x12345678' + '00'.repeat(32);
for (const ms of MSCOS) {
  const viaSafe = await cc(ACCT, exec(ms, e('multiSend', [entry(0, Z, UNKNOWN)]), 1));
  check(`D-2: Safe execTransaction(MSCO ${ms.slice(0, 8)}…, DELEGATECALL, [to=0x0, unknown method]) needs a human`, typeof viaSafe === 'string' && /account/i.test(viaSafe), String(viaSafe).slice(0, 120));
}
check('D-2: Kernel execute(MSCO 1.5.0, 0, [to=0x0, unknown method], DELEGATECALL) needs a human', (await cc(ACCT, e('execute', [MSCO150, 0n, e('multiSend', [entry(0, Z, UNKNOWN)]), 1]))) !== null);
check('D-2: the same entry with to = 0x0 on a detected account needs a human', (await cc(DET, exec(MSCO150, e('multiSend', [entry(0, Z, UNKNOWN)]), 1))) !== null);
check('D-2: approvalCalls still sees an authority call in a to=0x0 entry', O.changesAuthority(exec(MSCO150, e('multiSend', [entry(0, Z, '0x0d582f13' + pad(ATTACKER) + pad(1))]), 1)));

const addD = e('addDelegate', [ATTACKER]);
const setA = e('setAllowance', [ATTACKER, USDC, 2n ** 96n - 1n, 0, 0]);
const r31 = await cc(ACCT, e('executeBatch', [[[MODULE, 0n, addD], [MODULE, 0n, setA]]]));
check('D-3: executeBatch([AllowanceModule.addDelegate, setAllowance]) on the allowlisted account needs a human', typeof r31 === 'string', String(r31).slice(0, 160));
const r32 = await cc(ACCT, exec(MODULE, addD, 0));
check('D-3: Safe execTransaction(AllowanceModule, CALL, addDelegate) needs a human', typeof r32 === 'string', String(r32).slice(0, 160));
check('D-3: the same through a detected account needs a human', (await cc(DET, exec(MODULE, addD, 0))) !== null);
check('D-3: an unknown method on a non-allowlisted contract, called by the account, needs a human', (await cc(ACCT, e('execute', [OTHER, 0n, UNKNOWN]))) !== null);
check('D-3: a multiSend entry calling a non-allowlisted contract needs a human', (await cc(ACCT, exec(MSCO150, e('multiSend', [entry(0, OTHER, UNKNOWN)]), 1))) !== null);
check('D-3: an unpinned method on a pinned contract, called by the account, needs a human', (await cc(ACCT, e('execute', [PINNED, 0n, UNKNOWN]))) !== null);
check('D-3: a non-allowlisted account called by the allowlisted account needs a human', (await cc(ACCT, e('execute', [OTHER, 0n, e('execute', [USDC, 0n, e('transfer', [FRIEND, 1n])])]))) !== null);
check('D-3: revoke-shaped calldata on a non-allowlisted contract that cannot be proven needs a human', (await cc(ACCT, e('execute', [OTHER, 0n, e('approve', [FRIEND, 0n])]))) !== null);
check('D-3 legit: execute(known token, 0, transfer) still auto-signs', (await cc(ACCT, e('execute', [USDC, 0n, e('transfer', [FRIEND, 1000n])]))) === null);
check('D-3 legit: execute(known token, 0, approve(spender, 0)) (a revoke) still auto-signs', (await cc(ACCT, e('execute', [USDC, 0n, e('approve', [FRIEND, 0n])]))) === null);
check('D-3 legit: execute(allowlisted plain contract, any method) still auto-signs', (await cc(ACCT, e('execute', [PLAIN, 0n, UNKNOWN]))) === null);
check('D-3 legit: execute(pinned contract, pinned method) still auto-signs', (await cc(ACCT, e('execute', [PINNED, 0n, e('transfer', [FRIEND, 1n])]))) === null);
check('D-3 legit: Safe batch of known-token transfers through MSCO 1.5.0 still auto-signs', (await cc(ACCT, exec(MSCO150, e('multiSend', [entry(0, USDC, e('transfer', [FRIEND, 1n])) + entry(0, USDC, e('transfer', [FRIEND, 2n])).slice(2)]), 1))) === null);
check('D-3 legit: execute(anyone, value, 0x) (a plain value transfer) is left to the limits', (await cc(ACCT, e('execute', [FRIEND, 1n, '0x']))) === null);
// AllowanceModule selectors and events (keccak-256 of the signatures)
check('D-3: addDelegate / setAllowance are authority calls (selectors from keccak-256)', toFunctionSelector('addDelegate(address)') === addD.slice(0, 10) && O.changesAuthority(addD) && O.changesAuthority(setA));
const AM_EVENTS = {
  'AddDelegate(address,address)': { address: MODULE, topics: [toEventSelector('AddDelegate(address,address)'), '0x' + pad(ACCT)], data: word(ATTACKER) },
  'SetAllowance(address,address,address,uint96,uint16)': { address: MODULE, topics: [toEventSelector('SetAllowance(address,address,address,uint96,uint16)'), '0x' + pad(ACCT)], data: encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint96' }, { type: 'uint16' }], [ATTACKER, USDC, 2n ** 96n - 1n, 0]) },
};
for (const [label, log] of Object.entries(AM_EVENTS)) {
  const s = await simulate(ACCT, e('execute', [OTHER, 0n, '0x12345678']), [log], { evaluate: LOOSE_EVAL });
  check(`D-3: the AllowanceModule ${label} event is an authority change`, s.policy.decision === 'needs_approval' && s.policy.reasons.some((r) => /ownership, admin/.test(r)), s.policy.reasons.join('; '));
}

/* ---------------- D-4: config-file merge ---------------- */
const A = '0x' + 'ab'.repeat(20);
const eff = (txt, chain) => {
  const es = CF.parseContractAllowlist(txt).entries.filter((x) => x.address === A && (x.chain === '*' || x.chain === chain));
  return es.reduce((a, b) => (a ? { account: a.account || b.account, methods: a.methods && b.methods ? new Set([...a.methods].filter((m) => b.methods.has(m))) : a.methods ?? b.methods } : b), null);
};
// `after` may not be looser than `limit` on that chain (not allowlisted counts as tightest)
const notLooser = (after, limit) => !after || (limit && (!limit.account || after.account) && (!limit.methods || (after.methods && [...after.methods].every((m) => limit.methods.has(m)))));
for (const [envV, fileV, chain] of [
  [`${A}, base:${A}#account`, `base:${A}`, 'base'],
  [`${A}, base:${A}#0xa9059cbb`, `base:${A}`, 'base'],
  [`${A}#0xa9059cbb, base:${A}#account`, `base:${A}#0xa9059cbb`, 'base'],
  [`${A}, base:${A}#account`, A, 'base'],
  [`base:${A}#account`, A, 'base'],
  [`base:${A}#account`, A, 'ethereum'],
]) {
  const env = { LEEWAY_CONTRACT_ALLOWLIST: envV };
  mergeConfig(env, { LEEWAY_CONTRACT_ALLOWLIST: fileV });
  const after = eff(env.LEEWAY_CONTRACT_ALLOWLIST, chain);
  check(`D-4: env "${envV.replaceAll(A, 'A')}" + file "${fileV.replaceAll(A, 'A')}" is not looser on ${chain} than the environment or the file`, notLooser(after, eff(envV, chain)) && notLooser(after, eff(fileV, chain)), `→ "${env.LEEWAY_CONTRACT_ALLOWLIST.replaceAll(A, 'A')}"`);
}
const envKeep = { LEEWAY_CONTRACT_ALLOWLIST: `${A}, base:${A}#account` };
mergeConfig(envKeep, { LEEWAY_CONTRACT_ALLOWLIST: `base:${A}` });
check('D-4 legit: the address stays allowlisted on base (with #account)', eff(envKeep.LEEWAY_CONTRACT_ALLOWLIST, 'base')?.account === true, envKeep.LEEWAY_CONTRACT_ALLOWLIST);

/* ---------------- D-5: probe cache ---------------- */
check('D-5: rpcFailure treats -32007 as unavailable', O.rpcFailure(Object.assign(new Error('RPC error: 15/second request limit reached'), { code: -32007 })) === 'unavailable');
check('D-5: rpcFailure treats "request limit" as unavailable', O.rpcFailure(Object.assign(new Error('RPC error: daily request limit reached'), { code: -32099 })) === 'unavailable');
const healthyDet = async (chain, method, params) => {
  if (method === 'eth_getCode') return '0x6080604052';
  if (params[0].data === '0xb0d691fe') return word('0x0000000071727de22e5e9d8baf0edac6f37da032');
  throw Object.assign(new Error('execution reverted'), { code: 3 });
};
for (const err of [{ code: -32007, message: 'RPC error: 15/second request limit reached - reduce calls per second' }, { code: -32000, message: 'RPC error: request beyond head block' }, { code: -32099, message: 'RPC error: something odd' }, { code: -32000, message: 'RPC error: nonce too low' }]) {
  C.clearAccountProbeCache();
  const flaky = async (chain, method, params) => { if (method === 'eth_call') throw Object.assign(new Error(err.message), { code: err.code }); return healthyDet(chain, method, params); };
  const during = await cc(DET, UNKNOWN, flaky);
  const after = await cc(DET, UNKNOWN, healthyDet);
  check(`D-5: probe error ${err.code} "${err.message.slice(11, 40)}" fails closed and is not cached`, during !== null && after !== null, `during=${String(during).slice(0, 60)} after=${String(after).slice(0, 60)}`);
}
C.clearAccountProbeCache();
let plainProbes = 0;
const reverting = async (chain, method, params) => { if (method === 'eth_getCode') return '0x60'; plainProbes++; throw Object.assign(new Error('execution reverted'), { code: 3 }); };
check('D-5 legit: genuine reverts on every probe: a plain contract, not an account', (await cc(PLAIN, UNKNOWN, reverting)) === null);
const n1 = plainProbes;
await cc(PLAIN, UNKNOWN, reverting);
check('D-5 legit: ...and that answer is cached', plainProbes === n1, `${n1} → ${plainProbes}`);
C.clearAccountProbeCache();
check('D-5 legit: "0x" answers (success, no match) on a plain contract: not an account', (await cc(PLAIN, UNKNOWN, async (c, m) => (m === 'eth_getCode' ? '0x60' : '0x'))) === null);

/* ---------------- D-6: approvals and ledger rewinds (separate processes, own state) ---------------- */
const params = { kind: 'tx', chain: 'base-sepolia', to: ATTACKER, data: '0x', value: '400000000000000000' };
const childEnv = (d) => ({ ...process.env, LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json') });
const child = (d, body) => {
  const code = `const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)}); const A = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'approvals.js')).href)}); const params = ${JSON.stringify(params)}; const out = {}; ${body}; process.stdout.write(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: childEnv(d), encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return { error: r.stderr || r.stdout }; }
};
const tamper = (d, id) => {
  for (const f of ['ledger.jsonl', 'ledger.head.json']) fs.rmSync(path.join(d, f), { force: true });
  const db = JSON.parse(fs.readFileSync(path.join(d, 'approvals.json'), 'utf8'));
  for (const it of db.items) if (it.id === id) { it.used = false; delete it.usedAt; }
  fs.writeFileSync(path.join(d, 'approvals.json'), JSON.stringify(db));
};
for (const shape of ['no grant', 'a live grant']) {
  const d = fs.mkdtempSync(path.join(dir, 'd6-'));
  const one = child(d, `${shape === 'a live grant' ? "P.createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 5, hours: 1, createdVia: 'cli' });" : ''} const a = A.createApproval({ kind: 'tx', params, summary: 'send 0.4 ETH', valueUsd: 1200, reasons: ['above per-transaction limit'] }); A.decide(a.id, 'approve', 'owner'); out.id = a.id; out.first = A.consume(a.id, params); out.second = A.consume(a.id, params);`);
  check(`D-6 legit (${shape}): a fresh install uses a decided approval once, then refuses it`, one.first === null && typeof one.second === 'string', JSON.stringify(one));
  if (!one.id) continue;
  tamper(d, one.id);
  const two = child(d, `out.rw = P.ledgerRewind(); out.again = A.consume(${JSON.stringify(one.id)}, params);`);
  check(`D-6 (${shape}): ledger + marker deleted and "used" reset: ledgerRewind reports a rewind`, two.rw?.rewound === true, JSON.stringify(two.rw ?? two));
  check(`D-6 (${shape}): ...and the used approval is refused in a fresh process`, typeof two.again === 'string' && two.again.length > 0, JSON.stringify(two));
}
{
  const d = fs.mkdtempSync(path.join(dir, 'd6c-'));
  const one = child(d, `const a = A.createApproval({ kind: 'tx', params, summary: 'x', valueUsd: 1200, reasons: ['r'] }); A.decide(a.id, 'approve', 'owner'); out.lines = P.verifyLedger().entries;`);
  check('D-6: approving records an approval_decided entry in the ledger (a rewind signal later)', one.lines >= 1 && fs.readFileSync(path.join(d, 'ledger.jsonl'), 'utf8').includes('approval_decided'), JSON.stringify(one));
}

/* ---------------- D-7: counterparty canonicalisation ---------------- */
const canonUrl = (u) => P.normCounterparty(new URL(u).host);
for (const u of ['https://[::ffff:1.2.3.4]/x', 'https://[::ffff:102:304]/x', 'https://[0:0:0:0:0:ffff:1.2.3.4]/x', 'https://[::1.2.3.4]/x', 'https://[64:ff9b::1.2.3.4]/x', 'https://[64:ff9b::a00:1]/x']) {
  const r = P.evaluate({ valueUsd: 0.5, merchant: canonUrl(u), x402: true });
  check(`D-7: ${u} is its IPv4 address and hits the IPv4 denylist entry`, r.decision === 'deny', `${canonUrl(u)} · ${r.decision}`);
}
check('D-7: canonCounterparty maps ::ffff:1.2.3.4 to 1.2.3.4', CF.canonCounterparty('::ffff:1.2.3.4') === '1.2.3.4' && CF.canonCounterparty('[64:ff9b::102:304]') === '1.2.3.4');
check('D-7 legit: other IPv6 addresses stay IPv6 (loopback, unspecified, documentation)', CF.canonCounterparty('[::1]') === '[::1]' && CF.canonCounterparty('::') === '[::]' && CF.canonCounterparty('2001:db8::bad') === '[2001:db8::bad]', `${CF.canonCounterparty('[::1]')} ${CF.canonCounterparty('::')} ${CF.canonCounterparty('2001:db8::bad')}`);
for (const bad of ['0x01020304', '0x' + 'a'.repeat(39), '0x' + 'a'.repeat(41), 'evil..example', '-evil.example', 'evil-.example', 'a.-b.example']) check(`D-7: entry "${bad}" is refused`, CF.counterpartyEntryError(bad) !== null, String(CF.counterpartyEntryError(bad)));
for (const good of ['0x' + 'a'.repeat(40), 'a-b.example', 'xn--bcher-kva.example', '1.2.3.4', '[2001:db8::1]', 'shop.example.']) check(`D-7 legit: entry "${good}" is accepted`, CF.counterpartyEntryError(good) === null, String(CF.counterpartyEntryError(good)));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall red team D checks passed');
process.exit(failed ? 1 : 0);
