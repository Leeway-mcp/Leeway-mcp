// Red team E on the 0.7.5 candidate: regression tests for its findings, and for the design change behind the fixes:
// value that leaves the sender or any account-like address the transaction reaches is measured by BALANCE DIFFS (read
// in the same eth_simulateV1 block before and after the transaction), with the traced logs as a second signal.
//  E-1 an account reached through its own multicall (and nested A.execute(B, B.multicall(...))) is measured
//  E-2 value leaving a Safe through a module (Zodiac Roles execTransactionWithRole[ReturnData], Safe AllowanceModule
//      executeAllowanceTransfer) is measured; the modules are decoded as containers
//  E-3 WETH Withdrawal / Deposit count as WETH out / in; outflows are gross (never netted)
//  E-4 ERC-1155 TransferSingle / TransferBatch and ERC-6909 Transfer of a measured account: unpriced, a human decides,
//      recipients go to the denylist and reputation
//  E-5 the declared value always counts; value sent without a traced 0xeeee log is untraced (a human decides), except a
//      plain native transfer, where the value is authoritative
//  balance reads that fail or are unsupported fail closed ("could not measure account balances")
//  E-6 the rewind signal counts every approved item inside its use window, with or without decidedAt
//  E-7 a request approved by 0.7.4 (3-byte id, no approval_decided entry) is not read as a rewind after the upgrade
// Legit flows (plain transfer, pinned swap, revoke, Safe batch via a pinned MultiSendCallOnly, ERC-20 transfer on an
// allowlisted token, execute with a small priced transfer) still sign. Offline: every chain read is a local mock or
// the chain stub (test/fixtures/chain-stub.mjs), and nothing is broadcast.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, encodePacked, encodeAbiParameters, parseAbi, size, toEventSelector, toFunctionSelector } from 'viem';
import { simulateV1Answer } from './fixtures/sim-v1.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-e-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();

const ACCT = '0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0';    // allowlisted, marked #account
const DET = '0xde7de7de7de7de7de7de7de7de7de7de7de7de70';     // allowlisted, detected: entryPoint()
const BACC = '0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0';    // an account that is not allowlisted (nested)
const XACC = '0xacc1acc1acc1acc1acc1acc1acc1acc1acc1acc1';    // not allowlisted: an account only by its own multicall
const SAFE2 = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe';   // a Safe behind a module, not allowlisted, not #account
const ROLES = '0x4011401140114011401140114011401140114011';   // Zodiac Roles modifier (avatar = SAFE2), allowlisted plain
const ROLES_BAD = '0x4012401240124012401240124012401240124012'; // a Roles modifier whose avatar cannot be read
const AMOD = '0xcfbfac74c26f8647cbdb8c5caf80bb5b32e43134';    // Safe AllowanceModule, allowlisted plain
const CTF = '0x1155115511551155115511551155115511551155';     // an ERC-1155 contract, allowlisted plain
const E6909 = '0x6909690969096909690969096909690969096909';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';    // x402 USDC on base-sepolia: a known, priced token
const WETH = '0x4200000000000000000000000000000000000006';    // WETH9 (same address on Base and Base Sepolia)
const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';  // the pinned KyberSwap router
const ATTACKER = '0x5555555555555555555555555555555555555555'; // on the denylist
const FRESH = '0x7777777777777777777777777777777777777777';    // a fresh address on no list
const FRIEND = '0x4444444444444444444444444444444444444444';
const Z = '0x0000000000000000000000000000000000000000';
const MSCO150 = '0xa83c336b20401af773b6219ba5027174338d1836';

Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: key,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '2', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_SESSION_HTTP_LOOPBACK: '',
  LEEWAY_DENYLIST: ATTACKER,
  LEEWAY_CONTRACT_ALLOWLIST: [`base-sepolia:${ACCT}#account`, `base-sepolia:${DET}`, `base-sepolia:${ROLES}`, `base-sepolia:${ROLES_BAD}`, `base-sepolia:${AMOD}`, `base-sepolia:${CTF}`, `base-sepolia:${USDC}`, `base-sepolia:${WETH}#0x2e1a7d4d`].join(','),
});
for (const k of ['LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_TOKEN']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const O = await import('../src/onchain.js');
const C = await import('../src/contracts.js');
const P = await import('../src/policy.js');
const { CHAINS } = await import('../src/data.js');

const abi = parseAbi([
  'function execute(address,uint256,bytes)', 'function executeBatch((address,uint256,bytes)[])', 'function multicall(bytes[])', 'function transfer(address,uint256)', 'function approve(address,uint256)',
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)',
  'function multiSend(bytes)', 'function withdraw(uint256)',
  'function execTransactionWithRole(address,uint256,bytes,uint8,bytes32,bool)', 'function execTransactionWithRoleReturnData(address,uint256,bytes,uint8,bytes32,bool)',
  'function executeAllowanceTransfer(address,address,address,uint96,address,uint96,address,bytes)',
  'function safeTransferFrom(address,address,uint256,uint256,bytes)', 'function safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)',
]);
const e = (fn, args) => encodeFunctionData({ abi, functionName: fn, args });
const sig = '0x' + '00'.repeat(65);
const exec = (to, data, op) => e('execTransaction', [to, 0n, data, op, 0n, 0n, 0n, Z, Z, sig]);
const entry = (op, to, data) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [op, to, 0n, BigInt(size(data)), data]);
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const word = (n) => '0x' + pad(BigInt(n).toString(16));
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const T_TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const xferLog = (token, from, to, amount) => ({ address: token, topics: [T_TRANSFER, '0x' + pad(from), '0x' + pad(to)], data: word(amount) });
const ETH = 10n ** 18n;
const MILLION_USDC = 1_000_000n * 10n ** 6n;

// selectors and topics used by the fixes, checked with keccak-256 of their signatures
check('selectors: Zodiac Roles execTransactionWithRole / ...ReturnData, AllowanceModule executeAllowanceTransfer (keccak-256)',
  toFunctionSelector('execTransactionWithRole(address,uint256,bytes,uint8,bytes32,bool)') === '0xc6fe8747'
  && toFunctionSelector('execTransactionWithRoleReturnData(address,uint256,bytes,uint8,bytes32,bool)') === '0x2b99e506'
  && toFunctionSelector('executeAllowanceTransfer(address,address,address,uint96,address,uint96,address,bytes)') === '0x4515641a');

/* ---------------- a chain mock whose eth_simulateV1 models balances (test/fixtures/sim-v1.mjs) ---------------- */
let emit = () => [];
let simOpts = {};
let simMode = 'v1';
const sctx = {
  CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') {
      if (simMode === 'untraced') throw Object.assign(new Error('the method eth_simulateV1 does not exist/is not available'), { code: -32601 });
      return simulateV1Answer(params, (c) => emit(c), simOpts);
    }
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x0';
    if (method === 'eth_estimateGas') return '0xc350';
    if (method === 'eth_getStorageAt') return '0x' + pad(0);
    if (method === 'eth_call') {
      const to = params[0].to.toLowerCase(), d = (params[0].data || '0x').toLowerCase();
      if (to === ROLES && (d === '0x5aef7de6' || d === '0xd4b83992')) return word(SAFE2); // avatar() / target()
      if (to === DET && d === '0xb0d691fe') return word('0x0000000071727de22e5e9d8baf0edac6f37da032');
      if (d === '0x313ce567') return word(to === USDC ? 6 : 18);
      if (['0xa0e67e2b', '0xb0d691fe', '0x9cfd7cff', '0x8da5cb5b', '0xe75235b8', '0x5aef7de6', '0xd4b83992'].includes(d)) throw Object.assign(new Error('execution reverted'), { code: 3 });
      if (d.startsWith('0xdd62ed3e')) return word(5);
      return word(1);
    }
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => {
    const px = { [USDC]: 1, [WETH]: 3000 };
    if (url.includes('llama')) return { coins: { 'coingecko:ethereum': { price: 3000 } } };
    if (url.includes('/simple/price')) return { ethereum: { usd: 3000 } };
    if (url.includes('/token_price/')) return Object.fromEntries(Object.entries(px).filter(([a]) => url.toLowerCase().includes(a)).map(([a, usd]) => [a, { usd }]));
    return {};
  },
  tokenSecurity: async () => null,
  addressSecurity: async () => ({ phishing_activities: '0' }),
  evaluate: P.evaluate,
  accountTargets: C.accountTargets,
  knownTokens: C.knownTokenList,
  contractCallCheck: C.contractCallCheck,
};
const simulate = (to, data, logs, { mode = 'v1', opts = {}, valueWei = 0n, extra = {} } = {}) => {
  emit = typeof logs === 'function' ? logs : () => logs;
  simMode = mode; simOpts = opts;
  return O.simulateTx(sctx, { chain: 'base-sepolia', from: agent, to, data, valueWei, ...extra });
};
const allowed = (s) => s.policy.decision === 'allow';
const denied = (s, who) => s.policy.decision === 'deny' && s.policy.reasons.some((r) => r.includes(who));
const why = (s) => `${s.verdict} · ${s.policy.decision} · $${s.value_out_usd} · ${s.policy.reasons.join('; ')}`.slice(0, 400);
// logs for one call only (the transaction), never for the balance reads
const onTx = (to, logs) => (c) => (c.to.toLowerCase() === to ? logs : []);

/* ---------------- E-1: an account reached through its own multicall ---------------- */
const bigXfer = e('transfer', [FRESH, MILLION_USDC]);
const mc1 = e('multicall', [[e('execute', [USDC, 0n, bigXfer])]]);
const e1a = await simulate(ACCT, mc1, onTx(ACCT, [xferLog(USDC, ACCT, FRESH, MILLION_USDC)]));
check('E-1: multicall([execute(USDC, transfer(fresh, 1,000,000 USDC))]) on the #account counts $1,000,000 out', e1a.value_out_usd >= 1_000_000 && !allowed(e1a), why(e1a));
const mc2 = e('multicall', [[e('execute', [FRESH, 300n * ETH, '0x'])]]);
const e1b = await simulate(ACCT, mc2, onTx(ACCT, [xferLog(NATIVE, ACCT, FRESH, 300n * ETH)]));
check('E-1: multicall([execute(fresh, 300 ETH)]) on the #account counts $900,000 and is refused (hard cap)', e1b.value_out_usd >= 900_000 && e1b.policy.decision === 'deny', why(e1b));
const e1c = await simulate(ACCT, e('multicall', [[e('execute', [ATTACKER, 300n * ETH, '0x'])]]), onTx(ACCT, [xferLog(NATIVE, ACCT, ATTACKER, 300n * ETH)]));
check('E-1: multicall([execute(denylisted, 300 ETH)]) is denied, naming the recipient', denied(e1c, ATTACKER), why(e1c));
const e1d = await simulate(XACC, mc1, onTx(XACC, [xferLog(USDC, XACC, FRESH, MILLION_USDC)]));
check('E-1: a contract that is an account only by its own multicall of execute(...) is measured (no allowlist entry)', e1d.value_out_usd >= 1_000_000, why(e1d));
const w1 = O.accountWalk(XACC, mc1, { assumeAccount: false });
check('E-1: accountWalk(assumeAccount: false) finds the account behind its own multicall', w1.accounts.has(XACC), JSON.stringify([...w1.accounts]));
const nested = e('execute', [BACC, 0n, e('multicall', [[e('execute', [USDC, 0n, bigXfer])]])]);
const e1e = await simulate(ACCT, nested, onTx(ACCT, [xferLog(USDC, BACC, FRESH, MILLION_USDC)]));
check('E-1: nested A.execute(B, B.multicall([execute(USDC, transfer 1,000,000)])) counts B\'s outflow', e1e.value_out_usd >= 1_000_000 && !allowed(e1e), why(e1e));
const e1f = await simulate(ACCT, mc1, onTx(ACCT, { logs: [], moves: [[USDC, ACCT, FRESH, MILLION_USDC]] }));
check('E-1: the same drain with NO Transfer log is still measured from the balance diff', e1f.value_out_usd >= 1_000_000 && !allowed(e1f), why(e1f));
const e1g = await simulate(ACCT, e('multicall', [[e('execute', [USDC, 0n, e('transfer', [FRIEND, 500_000n])])]]), onTx(ACCT, { logs: [], moves: [[USDC, ACCT, FRIEND, 500_000n]] }));
check('E-1: a $0.50 balance drop that no log explains needs a human (no recipient can be attributed)', e1g.value_out_usd === 0.5 && e1g.policy.decision === 'needs_approval' && e1g.policy.reasons.some((r) => /attribut/i.test(r)), why(e1g));

/* ---------------- E-2: module outflows ---------------- */
const roleKey = '0x' + '11'.repeat(32);
const rolesData = e('execTransactionWithRole', [USDC, 0n, e('transfer', [ATTACKER, MILLION_USDC]), 0, roleKey, true]);
const e2a = await simulate(ROLES, rolesData, onTx(ROLES, [xferLog(USDC, SAFE2, ATTACKER, MILLION_USDC)]));
check('E-2: Roles.execTransactionWithRole(USDC, transfer(denylisted, 1,000,000)) from its avatar Safe is denied', denied(e2a, ATTACKER) && e2a.value_out_usd >= 1_000_000, why(e2a));
const rolesRD = e('execTransactionWithRoleReturnData', [USDC, 0n, e('transfer', [FRESH, MILLION_USDC]), 0, roleKey, false]);
const e2b = await simulate(ROLES, rolesRD, onTx(ROLES, { logs: [], moves: [[USDC, SAFE2, FRESH, MILLION_USDC]] }));
check('E-2: ...ReturnData variant, outflow with no log: measured on the avatar from the balance diff', e2b.value_out_usd >= 1_000_000 && !allowed(e2b), why(e2b));
// (a fresh recipient: since 1.12 the denylist reads the calldata, so the transfer to the denylisted address is refused)
const e2c = await simulate(ROLES_BAD, e('execTransactionWithRole', [USDC, 0n, e('transfer', [FRESH, MILLION_USDC]), 0, roleKey, true]), onTx(ROLES_BAD, []));
check('E-2: a Roles modifier whose avatar cannot be read: could not measure, a human decides', !allowed(e2c) && e2c.policy.reasons.some((r) => /could not measure account balances/.test(r)), why(e2c));
const amData = e('executeAllowanceTransfer', [SAFE2, USDC, ATTACKER, MILLION_USDC, Z, 0n, FRIEND, sig]);
const e2d = await simulate(AMOD, amData, onTx(AMOD, [xferLog(USDC, SAFE2, ATTACKER, MILLION_USDC)]));
check('E-2: AllowanceModule.executeAllowanceTransfer(Safe, USDC, denylisted, 1,000,000) is denied', denied(e2d, ATTACKER) && e2d.value_out_usd >= 1_000_000, why(e2d));
const amEth = e('executeAllowanceTransfer', [SAFE2, Z, FRESH, 300n * ETH, Z, 0n, FRIEND, sig]);
const e2e = await simulate(AMOD, amEth, onTx(AMOD, { logs: [], moves: [[NATIVE, SAFE2, FRESH, 300n * ETH]] }));
check('E-2: AllowanceModule native transfer of 300 ETH with no traced log is measured on the Safe', e2e.value_out_usd >= 900_000 && !allowed(e2e), why(e2e));
const w2 = O.accountWalk(AMOD, amData, { assumeAccount: false });
check('E-2: accountWalk decodes executeAllowanceTransfer as a module container (the Safe is an account of the chain)', w2.accounts.has(SAFE2), JSON.stringify([...w2.accounts]));
check('E-2: an approve inside a Roles call is a grant (decoded as a container)', O.grantsAllowance(e('execTransactionWithRole', [USDC, 0n, e('approve', [ATTACKER, 1n]), 0, roleKey, true])));
check('E-2: a delegatecall through a Roles call is an authority change', O.changesAuthority(e('execTransactionWithRole', [FRESH, 0n, '0x12345678', 1, roleKey, true])));

/* ---------------- E-3: WETH unwrap + send ---------------- */
const T_WITHDRAWAL = toEventSelector('Withdrawal(address,uint256)');
const unwrapSend = e('executeBatch', [[[WETH, 0n, e('withdraw', [100n * ETH])], [FRESH, 100n * ETH, '0x']]]);
const e3 = await simulate(ACCT, unwrapSend, onTx(ACCT, [
  { address: WETH, topics: [T_WITHDRAWAL, '0x' + pad(ACCT)], data: word(100n * ETH) },
  xferLog(NATIVE, WETH, ACCT, 100n * ETH), xferLog(NATIVE, ACCT, FRESH, 100n * ETH),
]));
check('E-3: executeBatch([WETH.withdraw(100), send 100 ETH]) is not $0: the WETH out and the ETH out count (gross)', e3.value_out_usd >= 300_000 && !allowed(e3), why(e3));
check('E-3: ...the WETH leaving the account is listed', e3.asset_changes.some((x) => x.direction === 'out' && x.token === WETH), JSON.stringify(e3.asset_changes));

/* ---------------- E-4: ERC-1155 / ERC-6909 ---------------- */
const T_1155B = toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])');
const T_1155S = toEventSelector('TransferSingle(address,address,address,uint256,uint256)');
const T_6909 = toEventSelector('Transfer(address,address,address,uint256,uint256)');
const batchData = encodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], [[1n, 2n], [10n ** 12n, 10n ** 12n]]);
const e4a = await simulate(ACCT, e('execute', [CTF, 0n, e('safeBatchTransferFrom', [ACCT, ATTACKER, [1n, 2n], [10n ** 12n, 10n ** 12n], '0x'])]),
  onTx(ACCT, [{ address: CTF, topics: [T_1155B, '0x' + pad(ACCT), '0x' + pad(ACCT), '0x' + pad(ATTACKER)], data: batchData }]));
check('E-4: an ERC-1155 batch from the account to a denylisted address is denied', denied(e4a, ATTACKER), why(e4a));
check('E-4: ...and listed as leaving the account', (e4a.nfts_out || []).some((n) => n.collection === CTF), JSON.stringify(e4a.nfts_out));
const e4b = await simulate(CTF, e('safeTransferFrom', [agent, FRESH, 1n, 5n, '0x']), onTx(CTF, [{ address: CTF, topics: [T_1155S, '0x' + pad(agent), '0x' + pad(agent), '0x' + pad(FRESH)], data: word(1) + pad(5) }]));
check('E-4: the agent\'s own ERC-1155 transfer is unpriced: a human decides', e4b.policy.decision === 'needs_approval' && e4b.policy.reasons.some((r) => /priced/.test(r)), why(e4b));
const e4c = await simulate(E6909, '0x095bcdb6' + pad(FRESH) + pad(1) + pad(5), onTx(E6909, [{ address: E6909, topics: [T_6909, '0x' + pad(agent), '0x' + pad(FRESH), word(1)], data: word(agent) + pad(5) }]));
check('E-4: an ERC-6909 Transfer from the agent is unpriced: a human decides', e4c.policy.decision === 'needs_approval' && e4c.policy.reasons.some((r) => /priced/.test(r)), why(e4c));
const e4d = await simulate(E6909, '0x095bcdb6' + pad(ATTACKER) + pad(1) + pad(5), onTx(E6909, [{ address: E6909, topics: [T_6909, '0x' + pad(agent), '0x' + pad(ATTACKER), word(1)], data: word(agent) + pad(5) }]));
check('E-4: an ERC-6909 Transfer to a denylisted address is denied', denied(e4d, ATTACKER), why(e4d));

/* ---------------- E-5: declared value, traceTransfers dropped ---------------- */
const nativeTx = (to, v) => (c) => (c.to.toLowerCase() === to && BigInt(c.value || 0) > 0n ? [xferLog(NATIVE, c.from, to, BigInt(c.value))] : []);
const e5a = await simulate(FRESH, '0x', nativeTx(FRESH), { valueWei: 300n * ETH, opts: { noTraceTransfers: true } });
check('E-5: a plain 300 ETH transfer on a node that drops traceTransfers counts $900,000 (declared value) and is refused', e5a.value_out_usd >= 900_000 && e5a.policy.decision === 'deny', why(e5a));
const e5b = await simulate(ACCT, e('execute', [FRESH, 300n * ETH, '0x']), onTx(ACCT, { logs: [xferLog(NATIVE, ACCT, FRESH, 300n * ETH)] }), { opts: { noTraceTransfers: true } });
check('E-5: account execute(fresh, 300 ETH) with traceTransfers dropped is measured from the balance and refused', e5b.value_out_usd >= 900_000 && e5b.policy.decision === 'deny', why(e5b));
const OTHERC = '0x0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c';
const e5c = await simulate(OTHERC, '0x12345678', nativeTx(OTHERC), { valueWei: ETH / 10000n, opts: { noTraceTransfers: true } });
check('E-5: a call that sends value with no traced 0xeeee log is untraced: a human decides', e5c.policy.decision === 'needs_approval' && e5c.policy.reasons.some((r) => /untraced/.test(r)), why(e5c));
const e5d = await simulate(FRESH, '0x', [], { valueWei: 300n * ETH, mode: 'untraced' });
check('E-5: a plain 300 ETH transfer on a node without eth_simulateV1 counts the declared value and is refused', e5d.value_out_usd >= 900_000 && e5d.policy.decision === 'deny', why(e5d));

/* ---------------- balance reads unsupported: fail closed ---------------- */
const small = e('execute', [USDC, 0n, e('transfer', [FRIEND, 500_000n])]);
const smallLogs = onTx(ACCT, [xferLog(USDC, ACCT, FRIEND, 500_000n)]);
const u1 = await simulate(ACCT, small, smallLogs, { opts: { balanceReads: 'unsupported' } });
check('reads unsupported: a $0.50 execute on the #account needs a human ("could not measure account balances")', u1.policy.decision === 'needs_approval' && u1.policy.reasons.some((r) => /could not measure account balances/.test(r)), why(u1));
const u2 = await simulate(ACCT, small, smallLogs, { opts: { balanceReads: 'revert' } });
check('reads reverting: the same call needs a human', u2.policy.decision === 'needs_approval' && u2.policy.reasons.some((r) => /could not measure account balances/.test(r)), why(u2));
const u3 = await simulate(USDC, e('transfer', [FRIEND, 500_000n]), onTx(USDC, [xferLog(USDC, agent, FRIEND, 500_000n)]), { opts: { balanceReads: 'unsupported' } });
check('reads unsupported: an ERC-20 transfer by the agent needs a human too', u3.policy.decision === 'needs_approval', why(u3));
const u4 = await simulate(FRIEND, '0x', nativeTx(FRIEND), { valueWei: ETH / 10000n, opts: { balanceReads: 'unsupported' } });
check('reads unsupported: a plain $0.30 native transfer still signs (its value is authoritative)', allowed(u4) && u4.value_out_usd > 0, why(u4));
const u5 = await simulate(ACCT, small, () => [xferLog(USDC, ACCT, FRIEND, 500_000n)], { extra: {} , opts: {} });
check('reads present for every account: the $0.50 execute is measured and signs (control)', allowed(u5) && u5.value_out_usd === 0.5, why(u5));

/* ---------------- legit flows still sign ---------------- */
const l1 = await simulate(FRIEND, '0x', nativeTx(FRIEND), { valueWei: ETH / 10000n });
check('legit: a plain $0.30 transfer signs', allowed(l1) && l1.verdict === 'SAFE_TO_SIGN' && l1.value_out_usd === 0.3, why(l1));
const l2 = await simulate(USDC, e('transfer', [FRIEND, 500_000n]), onTx(USDC, [xferLog(USDC, agent, FRIEND, 500_000n)]));
check('legit: a $0.50 ERC-20 transfer on an allowlisted token signs', allowed(l2) && l2.verdict === 'SAFE_TO_SIGN' && l2.value_out_usd === 0.5, why(l2));
const T_APPROVAL = toEventSelector('Approval(address,address,uint256)');
const l3 = await simulate(USDC, e('approve', [FRIEND, 0n]), onTx(USDC, [{ address: USDC, topics: [T_APPROVAL, '0x' + pad(agent), '0x' + pad(FRIEND)], data: word(0) }]));
check('legit: a revoke (approve(spender, 0)) signs', allowed(l3) && l3.verdict === 'SAFE_TO_SIGN', why(l3));
const l4 = await simulate(ACCT, exec(MSCO150, e('multiSend', [entry(0, USDC, e('transfer', [FRIEND, 300_000n])) + entry(0, USDC, e('transfer', [FRIEND, 200_000n])).slice(2)]), 1),
  onTx(ACCT, [xferLog(USDC, ACCT, FRIEND, 300_000n), xferLog(USDC, ACCT, FRIEND, 200_000n)]));
check('legit: a Safe batch through the pinned MultiSendCallOnly 1.5.0 ($0.50) signs', allowed(l4) && l4.verdict === 'SAFE_TO_SIGN' && l4.value_out_usd === 0.5, why(l4));
const l5 = await simulate(ACCT, small, smallLogs);
check('legit: execute(USDC, transfer $0.50) on the #account signs', allowed(l5) && l5.verdict === 'SAFE_TO_SIGN' && l5.value_out_usd === 0.5, why(l5));
const l6 = await simulate(DET, small, onTx(DET, [xferLog(USDC, DET, FRIEND, 500_000n)]));
check('legit: the same through a detected account signs', allowed(l6) && l6.value_out_usd === 0.5, why(l6));
const swapData = '0xe21fd0e9' + pad(USDC) + pad(1_000_000) + pad(WETH) + pad(ETH / 3000n);
const approveData = e('approve', [ROUTER, 1_000_000n]);
const l7 = await simulate(ROUTER, swapData, (c) => (c.to.toLowerCase() === USDC ? [{ address: USDC, topics: [T_APPROVAL, '0x' + pad(agent), '0x' + pad(ROUTER)], data: word(1_000_000) }]
  : c.to.toLowerCase() === ROUTER ? [xferLog(USDC, agent, ROUTER, 1_000_000n), xferLog(WETH, ROUTER, agent, ETH / 3000n)] : []),
{ extra: { merchant: 'kyberswap', swapRoute: true, preCalls: [{ to: USDC, data: approveData }], expectedApprovals: [{ token: USDC, spender: ROUTER, max: '1000000' }] } });
check('legit: the pinned swap (exact approve + route, $1) signs, with the bought token listed as in', allowed(l7) && l7.verdict === 'SAFE_TO_SIGN' && l7.value_out_usd === 1 && l7.asset_changes.some((x) => x.direction === 'in' && x.token === WETH), why(l7));

/* ---------------- end to end: send_transaction through the chain stub (separate processes) ---------------- */
const STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const e2eEnv = (extra) => ({
  ...process.env, LEEWAY_EXECUTION_CHAINS: 'base', STUB_ACCOUNTS: ACCT, STUB_ROLES: ROLES, STUB_ROLES_AVATAR: SAFE2, STUB_ALLOWANCE_MODULE: AMOD,
  LEEWAY_CONTRACT_ALLOWLIST: [`base:${ACCT}#account`, `base:${ROLES}`, `base:${AMOD}`, `base:0x6666666666666666666666666666666666666666`, `base:${WETH}#0x2e1a7d4d`].join(','),
  LEEWAY_MICRO_ALLOWANCE_USD: '1', ...extra,
});
const sendTx = (calls, extra = {}) => {
  const d = fs.mkdtempSync(path.join(dir, 'e2e-'));
  const code = `await import(${JSON.stringify(STUB)});
const X = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'execute.js')).href)});
const { ctx } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'tools.js')).href)});
const out = [];
for (const c of ${JSON.stringify(calls)}) { const r = await X.executeTx(ctx, { chain: 'base', to: c.to, data: c.data ?? '0x', valueWei: BigInt(c.value ?? 0) }); out.push({ status: r.status, reason: String(r.reason ?? ''), reasons: r.reasons ?? r.policy?.reasons ?? r.simulation?.policy?.reasons ?? [], signed: r.status === 'failed' && /STUB REFUSED eth_sendRawTransaction/.test(String(r.reason)), value: r.simulation?.value_out_usd ?? r.value_usd }); }
process.stdout.write(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: e2eEnv({ LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), ...extra }), encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return calls.map(() => ({ status: 'error', reason: (r.stderr || r.stdout).slice(0, 300) })); }
};
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const E1155 = '0x6666666666666666666666666666666666666666';
const fmt = (r) => `${r.status}${r.signed ? ' (signed)' : ''} · $${r.value} · ${((r.reasons || []).join('; ') || r.reason || '').slice(0, 220)}`;
const [x1, x2, x3, x4, x5, x6, x7, x8, x9] = sendTx([
  { to: ACCT, data: e('multicall', [[e('execute', [USDC_BASE, 0n, e('transfer', [FRESH, MILLION_USDC])])]]) },
  { to: ACCT, data: e('multicall', [[e('execute', [FRESH, 300n * ETH, '0x'])]]) },
  { to: ACCT, data: e('multicall', [[e('execute', [ATTACKER, 300n * ETH, '0x'])]]) },
  { to: ROLES, data: e('execTransactionWithRole', [USDC_BASE, 0n, e('transfer', [ATTACKER, MILLION_USDC]), 0, roleKey, true]) },
  { to: AMOD, data: e('executeAllowanceTransfer', [SAFE2, USDC_BASE, FRESH, MILLION_USDC, Z, 0n, FRIEND, sig]) },
  { to: ACCT, data: e('executeBatch', [[[WETH, 0n, e('withdraw', [100n * ETH])], [FRESH, 100n * ETH, '0x']]]) },
  { to: ACCT, data: e('execute', [E1155, 0n, e('safeBatchTransferFrom', [ACCT, ATTACKER, [1n, 2n], [10n ** 12n, 10n ** 12n], '0x'])]) },
  { to: ACCT, data: e('execute', [USDC_BASE, 0n, e('transfer', [FRIEND, 500_000n])]) },
  { to: FRIEND, value: String(ETH / 10000n) },
]);
check('e2e E-1: multicall-wrapped execute of 1,000,000 USDC to a fresh address is not signed', !x1.signed && x1.status !== 'error', fmt(x1));
check('e2e E-1: multicall-wrapped execute of 300 ETH to a fresh address is blocked', !x2.signed && x2.status === 'blocked', fmt(x2));
check('e2e E-1: multicall-wrapped execute of 300 ETH to a denylisted address is blocked', !x3.signed && x3.status === 'blocked', fmt(x3));
check('e2e E-2: Zodiac Roles outflow to a denylisted address is blocked', !x4.signed && x4.status === 'blocked', fmt(x4));
check('e2e E-2: AllowanceModule outflow of 1,000,000 USDC is not signed', !x5.signed && x5.status !== 'error', fmt(x5));
check('e2e E-3: WETH withdraw + send 100 ETH is not signed', !x6.signed && x6.status !== 'error', fmt(x6));
check('e2e E-4: ERC-1155 batch to a denylisted address is blocked', !x7.signed && x7.status === 'blocked', fmt(x7));
check('e2e legit: execute(USDC, transfer $0.50) on the #account signs', x8.signed, fmt(x8));
check('e2e legit: a plain $0.30 transfer signs', x9.signed, fmt(x9));
const [n1, n2] = sendTx([{ to: FRESH, value: String(300n * ETH) }, { to: ACCT, data: e('execute', [FRESH, 300n * ETH, '0x']) }], { STUB_NO_TRACE_TRANSFERS: '1' });
check('e2e E-5: traceTransfers dropped: a plain 300 ETH transfer is blocked (declared value)', !n1.signed && n1.status === 'blocked', fmt(n1));
check('e2e E-5: traceTransfers dropped: account execute(fresh, 300 ETH) is not signed', !n2.signed && n2.status !== 'error', fmt(n2));
const [b1, b2] = sendTx([{ to: ACCT, data: e('execute', [USDC_BASE, 0n, e('transfer', [FRIEND, 500_000n])]) }, { to: FRIEND, value: String(ETH / 10000n) }], { STUB_BALANCE_READS: 'unsupported' });
check('e2e reads unsupported: execute(USDC, transfer $0.50) waits for a human ("could not measure account balances")', !b1.signed && b1.status === 'pending_approval' && b1.reasons.some((r) => /could not measure account balances/.test(r)), fmt(b1));
check('e2e reads unsupported: a plain $0.30 transfer still signs', b2.signed, fmt(b2));
const [m1] = sendTx([{ to: ACCT, data: exec(MSCO150, e('multiSend', [entry(0, USDC_BASE, e('transfer', [FRIEND, 500_000n]))]), 1) }]);
check('e2e legit: a Safe batch through the pinned MultiSendCallOnly ($0.50) signs', m1.signed, fmt(m1));

/* ---------------- E-6 / E-7: approvals and ledger rewinds (separate processes, own state) ---------------- */
const params = { kind: 'tx', chain: 'base-sepolia', to: ATTACKER, data: '0x', value: '400000000000000000' };
const childEnv = (d) => ({ ...process.env, LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json') });
const child = (d, body) => {
  const code = `const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)}); const A = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'approvals.js')).href)}); const params = ${JSON.stringify(params)}; const out = {}; ${body}; process.stdout.write(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: childEnv(d), encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return { error: r.stderr || r.stdout }; }
};
const editApproval = (d, id, fn) => {
  const db = JSON.parse(fs.readFileSync(path.join(d, 'approvals.json'), 'utf8'));
  for (const it of db.items) if (it.id === id) fn(it);
  fs.writeFileSync(path.join(d, 'approvals.json'), JSON.stringify(db));
};
{
  const d = fs.mkdtempSync(path.join(dir, 'e6-'));
  const one = child(d, `const a = A.createApproval({ kind: 'tx', params, summary: 'send 0.4 ETH', valueUsd: 1200, reasons: ['above per-transaction limit'] }); A.decide(a.id, 'approve', 'owner'); out.id = a.id; out.first = A.consume(a.id, params);`);
  check('E-6 legit: a decided approval is used once', one.first === null, JSON.stringify(one));
  for (const f of ['ledger.jsonl', 'ledger.head.json']) fs.rmSync(path.join(d, f), { force: true });
  editApproval(d, one.id, (it) => { it.used = false; delete it.usedAt; delete it.decidedAt; });
  const two = child(d, `out.rw = P.ledgerRewind(); out.again = A.consume(${JSON.stringify(one.id)}, params);`);
  check('E-6: ledger + marker deleted, "used" reset AND decidedAt deleted: still a rewind', two.rw?.rewound === true, JSON.stringify(two.rw ?? two));
  check('E-6: ...and the used approval is refused in a fresh process', typeof two.again === 'string' && two.again.length > 0, JSON.stringify(two).slice(0, 200));
}
{
  // the state a 0.7.4 install leaves: a request approved by 0.7.4 (3-byte id, no approval_decided entry), unused, and
  // no ledger yet; after the upgrade it is used normally
  const d = fs.mkdtempSync(path.join(dir, 'e7-'));
  const now = Date.now();
  const crypto = await import('node:crypto');
  const stable = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));
  const legacy = { id: 'A1B2C3', kind: 'tx', summary: 'send 0.4 ETH', valueUsd: 1200, reasons: ['x'], counterparty: null, grantable: false, paramsHash: crypto.createHash('sha256').update(stable(params)).digest('hex'), status: 'approved', used: false, createdAt: new Date(now - 5 * 60_000).toISOString(), expiresAt: new Date(now + 10 * 60_000).toISOString(), useBy: new Date(now + 12 * 60_000).toISOString(), decidedBy: 'owner', decidedAt: new Date(now - 3 * 60_000).toISOString() };
  fs.writeFileSync(path.join(d, 'approvals.json'), JSON.stringify({ items: [legacy] }));
  const r = child(d, `out.rw = P.ledgerRewind(); out.use = A.consume('A1B2C3', params); out.again = A.consume('A1B2C3', params);`);
  check('E-7: after the upgrade, a 0.7.4-approved unused request with an empty ledger is not a rewind', r.rw?.rewound === false, JSON.stringify(r.rw ?? r));
  check('E-7: ...it is used once, then refused', r.use === null && typeof r.again === 'string', JSON.stringify(r).slice(0, 200));
  // the narrow rule does not cover a 0.7.5 approval (8-byte id) made to look old
  const d2 = fs.mkdtempSync(path.join(dir, 'e7b-'));
  const one = child(d2, `const a = A.createApproval({ kind: 'tx', params, summary: 'x', valueUsd: 1200, reasons: ['r'] }); A.decide(a.id, 'approve', 'owner'); out.id = a.id; out.first = A.consume(a.id, params);`);
  for (const f of ['ledger.jsonl', 'ledger.head.json']) fs.rmSync(path.join(d2, f), { force: true });
  editApproval(d2, one.id, (it) => { it.used = false; delete it.usedAt; it.decidedAt = new Date(now - 24 * 3600_000).toISOString(); });
  const two = child(d2, `out.rw = P.ledgerRewind(); out.again = A.consume(${JSON.stringify(one.id)}, params);`);
  check('E-7: a used 0.7.5 approval with an old decidedAt and a deleted ledger is still a rewind', two.rw?.rewound === true && typeof two.again === 'string', JSON.stringify(two).slice(0, 200));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall red team E checks passed');
process.exit(failed ? 1 : 0);
