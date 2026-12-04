// Red team C on the 0.7.5 candidate: regression tests for its findings.
//  C-1 allowlisted smart accounts: structural protection (account-like targets auto-sign only decoded execution
//      calls or owner-pinned methods), the extra wrapper / authority selectors and events, approvals emitted by
//      the called account, per-contract method pins, Safe 1.5.0 MultiSendCallOnly.
//  C-2 counterparty canonicalisation: IDN, IPv6; entries that do not round-trip are configuration errors.
//  C-3 a grant is recorded in the ledger; an emptied ledger with live grants counts as a rewind.
//  C-4 the owner-token throttle never blocks the right token.
// Offline: every chain read is a local mock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, encodePacked, parseAbi, size, pad as vpad } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-c-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();

// allowlisted contracts used below
const ACCT = '0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0';    // marked #account
const ACCT2 = '0xacc2acc2acc2acc2acc2acc2acc2acc2acc2acc2';   // marked #account, one pinned method
const DET = '0xde7de7de7de7de7de7de7de7de7de7de7de7de70';     // detected: entryPoint()
const OWNED = '0x0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e';   // detected: owner() == agent
const SAFE2 = '0x5afe25afe25afe25afe25afe25afe25afe25afe2';   // detected: getOwners()
const FLAKY = '0xf1a4f1a4f1a4f1a4f1a4f1a4f1a4f1a4f1a4f1a4';   // probes fail, has code: fail closed
const FLAKYEOA = '0xf1a5f1a5f1a5f1a5f1a5f1a5f1a5f1a5f1a5f1a5'; // probes fail, no code
const PLAIN = '0x9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a';   // a plain protocol contract: every probe reverts
const PINNED = '0x919e919e919e919e919e919e919e919e919e919e';  // method pins only
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';   // x402 USDC on base-sepolia, also allowlisted
const EVIL = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0', SPENDER = '0x5555555555555555555555555555555555555555', Z = '0x0000000000000000000000000000000000000000';
const MSCO130 = '0x40a2accbd92bca938b02010e17a5b8929b49130d', MSCO150 = '0xa83c336b20401af773b6219ba5027174338d1836', MS130 = '0xa238cbeb142c10ef7ad8442c6d1f9e89e07e7761';

Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: key,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_SESSION_HTTP_LOOPBACK: '',
  LEEWAY_DENYLIST: 'bücher.example,2001:db8::bad,[2001:db8::dead]:443',
  LEEWAY_COUNTERPARTY_LIMITS: 'café.example=5,2001:db8::2=5',
  LEEWAY_CONTRACT_ALLOWLIST: [`base-sepolia:${ACCT}#account`, `base-sepolia:${ACCT2}#account+0xdeadbeef`, `base-sepolia:${DET}`, `base-sepolia:${OWNED}`, `base-sepolia:${SAFE2}`,
    `base-sepolia:${FLAKY}`, `base-sepolia:${FLAKYEOA}`, `base-sepolia:${PLAIN}`, `base-sepolia:${PINNED}#0xa9059cbb,0x095ea7b3`, `base-sepolia:${USDC}`].join(','),
});
for (const k of ['LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_TOKEN']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const attempt = async (f) => { try { return await f(); } catch (e) { return { error: e.message }; } };

const O = await import('../src/onchain.js');
const C = await import('../src/contracts.js');
const P = await import('../src/policy.js');
const { configErrors } = await import('../src/config.js');
const { approvalCalls, grantsAllowance, changesAuthority, simulateTx } = O;

/* ---------------- C-1: decoder (every variant of C/poc/b2-variants.mjs) ---------------- */
const abi = parseAbi([
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)',
  'function addOwnerWithThreshold(address,uint256)', 'function multiSend(bytes)', 'function approve(address,uint256)', 'function transfer(address,uint256)', 'function setGuard(address)', 'function setModuleGuard(address)',
  'function execute(address,uint256,bytes,uint8)', 'function execute(address,uint256,bytes)', 'function execute_ncC(address,uint256,bytes)', 'function executeBatch_y6U(address[],uint256[],bytes[])',
  'function executeCall(address,uint256,bytes)', 'function executeBatchCall(address[],uint256[],bytes[])', 'function executeBatch(address[],uint256[],bytes[],uint8[])',
  'function updateOwners(address[],address[])', 'function setDefaultValidator(address,bytes)', 'function setExecution(bytes4,address,address,uint48,uint48,bytes)',
  'function changeRootValidator(bytes21,address,bytes,bytes)', 'function submitTransaction(address,uint256,bytes)', 'function addOwner(address)', 'function execute((address,uint256,bytes)[])',
  'function executeFromModule(address,uint256,bytes)', 'function executeBatch((address,uint256,bytes)[])', 'function executeWithoutChainIdValidation(bytes[])', 'function addOwnerAddress(address)',
  'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[],address)',
]);
const e = (fn, args) => encodeFunctionData({ abi, functionName: fn, args });
const sig = '0x' + '00'.repeat(65);
const exec = (to, data, op) => e('execTransaction', [to, 0n, data, op, 0n, 0n, 0n, Z, Z, sig]);
const addOwner = e('addOwnerWithThreshold', [EVIL, 1n]);
const approveMax = e('approve', [EVIL, 2n ** 256n - 1n]);
const xfer = e('transfer', [SPENDER, 1000n]);
const entry = (op, to, data) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [op, to, 0n, BigInt(size(data)), data]);
const V = {
  'Kernel v2 execute(to,value,data,DELEGATECALL)': e('execute', [EVIL, 0n, '0xdeadbeef', 1]),
  'Kernel v2 execute(SAFE,0,addOwnerWithThreshold,CALL)': e('execute', [ACCT, 0n, addOwner, 0]),
  'Kernel v2 execute(TOKEN,0,approve(EVIL,max),CALL)': e('execute', [USDC, 0n, approveMax, 0]),
  'Biconomy v2 execute_ncC(TOKEN,0,approve)': e('execute_ncC', [USDC, 0n, approveMax]),
  'Biconomy v2 executeBatch_y6U([TOKEN],[0],[approve])': e('executeBatch_y6U', [[USDC], [0n], [approveMax]]),
  'Biconomy v1 executeCall(TOKEN,0,approve)': e('executeCall', [USDC, 0n, approveMax]),
  'Biconomy v1 executeBatchCall([TOKEN],[0],[approve])': e('executeBatchCall', [[USDC], [0n], [approveMax]]),
  'executeBatch(address[],uint256[],bytes[],uint8[]) with DELEGATECALL': e('executeBatch', [[EVIL], [0n], ['0xdeadbeef'], [1]]),
  'execute((address,uint256,bytes)[]) with approve': e('execute', [[[USDC, 0n, approveMax]]]),
  'executeFromModule(TOKEN,0,approve)': e('executeFromModule', [USDC, 0n, approveMax]),
  'LightAccount updateOwners([EVIL],[])': e('updateOwners', [[EVIL], []]),
  'Kernel v2 setDefaultValidator(EVIL,0x)': e('setDefaultValidator', [EVIL, '0x']),
  'Kernel v2 setExecution(execute, EVIL, EVIL)': e('setExecution', ['0xb61d27f6', EVIL, EVIL, 0, 0, '0x']),
  'Kernel v3 changeRootValidator(EVIL)': e('changeRootValidator', ['0x01' + EVIL.slice(2), Z, '0x', '0x']),
  'Safe 1.5 setModuleGuard(EVIL)': e('setModuleGuard', [EVIL]),
  'MultiSigWallet submitTransaction(self,0,addOwner(EVIL))': e('submitTransaction', [ACCT, 0n, e('addOwner', [EVIL])]),
  'Coinbase executeWithoutChainIdValidation([addOwnerAddress(EVIL)])': e('executeWithoutChainIdValidation', [[e('addOwnerAddress', [EVIL])]]),
  'EntryPoint v0.7 handleOps([sender=SAFE, execute(SAFE,0,addOwner)])': e('handleOps', [[{ sender: ACCT, nonce: 0n, initCode: '0x', callData: e('execute', [ACCT, 0n, addOwner]), accountGasLimits: vpad('0x0'), preVerificationGas: 0n, gasFees: vpad('0x0'), paymasterAndData: '0x', signature: '0x' }], EVIL]),
};
const missed = Object.entries(V).filter(([, d]) => !grantsAllowance(d)).map(([k]) => k);
check(`C-1 decoder: all ${Object.keys(V).length} red-team variants are flagged`, !missed.length && Object.keys(V).length === 18, missed.join(' | ') || 'all');
check('C-1 decoder: a Kernel v2 delegatecall counts as an authority change', changesAuthority(V['Kernel v2 execute(to,value,data,DELEGATECALL)']));
check('C-1 decoder: updateOwners / setDefaultValidator / setExecution / changeRootValidator / setModuleGuard are authority calls',
  ['LightAccount updateOwners([EVIL],[])', 'Kernel v2 setDefaultValidator(EVIL,0x)', 'Kernel v2 setExecution(execute, EVIL, EVIL)', 'Kernel v3 changeRootValidator(EVIL)', 'Safe 1.5 setModuleGuard(EVIL)'].every((k) => changesAuthority(V[k])));
check('C-1 decoder: executeBatch 4-array with an operation other than 0/1 is malformed (a grant)', grantsAllowance(e('executeBatch', [[USDC], [0n], [xfer], [2]])));
check('C-1 decoder: executeBatch 4-array with mismatched lengths is malformed (a grant)', grantsAllowance(e('executeBatch', [[USDC, USDC], [0n], [xfer], [0]])));
const benign = {
  'Safe batch via MultiSendCallOnly 1.3.0': exec(MSCO130, e('multiSend', [entry(0, USDC, xfer)]), 1),
  'Safe batch via MultiSendCallOnly 1.5.0 (0xA83c…1836)': exec(MSCO150, e('multiSend', [entry(0, USDC, xfer) + entry(0, USDC, xfer).slice(2)]), 1),
  'Kernel v2 execute(TOKEN,0,transfer,CALL)': e('execute', [USDC, 0n, xfer, 0]),
  'Biconomy execute_ncC(TOKEN,0,transfer)': e('execute_ncC', [USDC, 0n, xfer]),
  'executeBatch 4-array, all CALL transfers': e('executeBatch', [[USDC], [0n], [xfer], [0]]),
};
const wrongly = Object.entries(benign).filter(([, d]) => grantsAllowance(d)).map(([k]) => k);
check('C-1 decoder: plain batches and transfers through the new wrappers are not grants', !wrongly.length, wrongly.join(' | ') || 'none');
check('C-1 decoder: a nested delegatecall inside the 1.5.0 MultiSendCallOnly still counts', changesAuthority(exec(MSCO150, e('multiSend', [entry(0, USDC, xfer) + entry(1, EVIL, '0x').slice(2)]), 1)));
check('C-1 decoder: plain MultiSend (not call-only) under delegatecall still counts', changesAuthority(exec(MS130, e('multiSend', [entry(0, USDC, xfer)]), 1)));

/* ---------------- C-1: structural rule for allowlisted account-like targets ---------------- */
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const word = (n) => '0x' + pad(BigInt(n).toString(16));
let probes = 0;
const rpc = async (chain, method, params) => {
  if (method === 'eth_getCode') return params[0].toLowerCase() === FLAKYEOA ? '0x' : '0x6080604052';
  if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
  const to = params[0].to.toLowerCase(), d = params[0].data.toLowerCase();
  if (to === DET) probes++;
  if (to === FLAKY || to === FLAKYEOA) throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  if (to === DET && d === '0xb0d691fe') return word('0x0000000071727de22e5e9d8baf0edac6f37da032');
  if (to === OWNED && d === '0x8da5cb5b') return '0x' + pad(agent);
  if (to === SAFE2 && d === '0xa0e67e2b') return '0x' + pad('20') + pad(2) + pad(agent) + pad(SPENDER);
  if (d === '0x8da5cb5b') return '0x' + pad(SPENDER); // some other owner
  throw new Error('execution reverted');
};
const cc = (to, d) => C.contractCallCheck('base-sepolia', to, d, { from: agent, rpc });
const accountReason = (r) => typeof r === 'string' && /account/i.test(r) && /authority/i.test(r);
check('C-1 config: #account marks and #0x… pins parse without configuration errors', !configErrors.some((x) => /LEEWAY_CONTRACT_ALLOWLIST/.test(x)), configErrors.join('; '));
const r1 = await cc(ACCT, '0x12345678');
check('C-1: unknown method on an allowlisted #account target needs a human, naming a possible account / authority change', accountReason(r1), String(r1));
check('C-1: Safe 1.5 setModuleGuard on an allowlisted #account target needs a human', accountReason(await cc(ACCT, e('setModuleGuard', [EVIL]))));
check('C-1: execute(self, 0, unknown method) on an #account target needs a human', accountReason(await cc(ACCT, e('execute', [ACCT, 0n, '0x12345678']))));
check('C-1: execTransaction(self, CALL, unknown method) on an #account target needs a human', accountReason(await cc(ACCT, exec(ACCT, '0x12345678', 0))));
check('C-1: Kernel delegatecall on an #account target needs a human', (await cc(ACCT, V['Kernel v2 execute(to,value,data,DELEGATECALL)'])) !== null);
check('C-1 legit: execute(token, 0, transfer) on an #account target auto-signs', (await cc(ACCT, e('execute', [USDC, 0n, xfer]))) === null);
check('C-1 legit: Safe batch via the pinned 1.5.0 MultiSendCallOnly auto-signs', (await cc(ACCT, benign['Safe batch via MultiSendCallOnly 1.5.0 (0xA83c…1836)'])) === null);
check('C-1 legit: Safe batch via the pinned 1.3.0 MultiSendCallOnly auto-signs', (await cc(ACCT, benign['Safe batch via MultiSendCallOnly 1.3.0'])) === null);
check('C-1 legit: executeBatch((token,0,transfer)[]) on an #account target auto-signs', (await cc(ACCT, e('executeBatch', [[[USDC, 0n, xfer], [USDC, 0n, xfer]]]))) === null);
check('C-1: a multiSend entry calling the account itself with an unknown method needs a human', accountReason(await cc(ACCT, exec(MSCO150, e('multiSend', [entry(0, ACCT, '0x12345678')]), 1))));
check('C-1 pins: a pinned method on an #account target auto-signs', (await cc(ACCT2, '0xdeadbeef')) === null);
check('C-1 pins: an unpinned unknown method on the same #account target needs a human', accountReason(await cc(ACCT2, '0x12345678')));
const rDet = await cc(DET, '0x12345678');
check('C-1 probes: entryPoint() detects a smart account (unknown method parks)', accountReason(rDet), String(rDet));
const before = probes;
await cc(DET, '0x87654321');
check('C-1 probes: results are cached (no second round of probes within the cache window)', probes === before, `${before} → ${probes}`);
check('C-1 probes: owner() == the agent detects an account', accountReason(await cc(OWNED, '0x12345678')));
check('C-1 probes: getOwners() detects a Safe-like account', accountReason(await cc(SAFE2, '0x12345678')));
check('C-1 probes: failing probes on a contract with code fail closed (account-like)', accountReason(await cc(FLAKY, '0x12345678')));
check('C-1 probes: failing probes on an address without code do not make it an account', (await cc(FLAKYEOA, '0x12345678')) === null);
check('C-1: an allowlisted plain contract (every probe reverts) keeps its old behaviour', (await cc(PLAIN, '0x12345678')) === null);
check('C-1 legit: an ERC-20 transfer on an allowlisted token auto-signs', (await cc(USDC, xfer)) === null);
check('C-1 pins: a pinned method on a pinned contract auto-signs', (await cc(PINNED, xfer)) === null);
const rPin = await cc(PINNED, '0x12345678');
check('C-1 pins: any other method on a pinned contract needs a human, naming the pins', typeof rPin === 'string' && /pin/i.test(rPin) && /0xa9059cbb/.test(rPin), String(rPin));
check('C-1: without a chain reader an allowlisted target that is not marked fails closed', accountReason(await C.contractCallCheck('base-sepolia', PLAIN, '0x12345678', { from: agent })));

// allowlist syntax errors (read at start, so a fresh process)
const childCfg = (allow) => {
  const code = `const m = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'contracts.js')).href)}); const c = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'config.js')).href)}); process.stdout.write(JSON.stringify(c.configErrors.filter((x) => /CONTRACT_ALLOWLIST/.test(x))));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, LEEWAY_CONTRACT_ALLOWLIST: allow }, encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return [`child failed: ${r.stderr}`]; }
};
check('C-1 config: an unknown #flag is a configuration error', childCfg(`base:${PLAIN}#owner`).length === 1);
check('C-1 config: a bare selector without a pinned entry before it is a configuration error', childCfg('0xa9059cbb').length === 1);
check('C-1 config: "0xabc#0xa9059cbb,0x095ea7b3" and "0xabc#account+0xa9059cbb" are valid', childCfg(`base:${PLAIN}#0xa9059cbb,0x095ea7b3,${PINNED}#account+0xa9059cbb`).length === 0);

/* ---------------- C-1: simulation (approvals owned by the account, owner-change events) ---------------- */
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const T_APPROVAL_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
const T_OWNERS_UPDATED = '0x9e21fe49fba3f7d0d12e8f5eef3747a76c62e19def530ce9764932707e1f12dd';
let emit = () => [];
const sctx = {
  CHAINS: (await import('../src/data.js')).CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return [{ number: '0x10', calls: params[0].blockStateCalls[0].calls.map((c) => ({ status: '0x1', gasUsed: '0xc350', logs: emit(c) })) }];
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_getStorageAt') return '0x' + pad(0);
    if (method === 'eth_call') return params[0].data === '0x313ce567' ? word(6) : word(1);
    throw new Error(`unexpected ${method}`);
  },
  // USDC is priced: since red team D a transfer out of the account counts, and unpriced outgoing value needs a human
  getJSON: async (url) => (url.includes('coingecko.com/api/v3/simple/price') ? { ethereum: { usd: 3000 } } : url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : url.includes('/token_price/') ? { [USDC]: { usd: 1 } } : {}),
  tokenSecurity: async () => null, addressSecurity: async () => ({ phishing_activities: '0' }), evaluate: P.evaluate,
};
const LOOSE_EVAL = (a) => ({ ...P.evaluate(a), decision: 'allow', reasons: ['within all limits'] }); // isolate the simulation's own rules
const sim = (data, logs) => { emit = () => logs; return simulateTx({ ...sctx, evaluate: LOOSE_EVAL }, { chain: 'base-sepolia', from: agent, to: ACCT, data }); };
const hidden = e('execute', [USDC, 0n, '0x12345678']); // calldata shows no approve
const s1 = await sim(hidden, [{ address: USDC, topics: [T_APPROVAL, '0x' + pad(ACCT), '0x' + pad(EVIL)], data: word(2n ** 255n) }]);
check('C-1 sim: an Approval whose owner is the called account (through execute) needs a human', s1.policy.decision === 'needs_approval' && (s1.granted_allowances || []).some((g) => g.spender === EVIL), `${s1.policy.decision} · ${JSON.stringify(s1.granted_allowances)}`);
const s2 = await sim(e('execute', [SAFE2, 0n, e('execute', [USDC, 0n, '0x12345678'])]), [{ address: USDC, topics: [T_APPROVAL_ALL, '0x' + pad(SAFE2), '0x' + pad(EVIL)], data: word(1) }]);
check('C-1 sim: an ApprovalForAll whose owner is an account deeper in the wrapper chain needs a human', s2.policy.decision === 'needs_approval', s2.policy.decision);
const s3 = await sim(hidden, [{ address: ACCT, topics: [T_OWNERS_UPDATED], data: '0x' + pad(64) + pad(96) + pad(1) + pad(EVIL) + pad(0) }]);
check('C-1 sim: a LightAccount OwnersUpdated event counts as an authority change', s3.policy.decision === 'needs_approval' && s3.policy.reasons.some((r) => /ownership, admin/.test(r)), s3.policy.reasons.join('; '));
const s4 = await sim(e('execute', [USDC, 0n, xfer]), [{ address: USDC, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + pad(ACCT), '0x' + pad(SPENDER)], data: word(1000) }]);
check('C-1 sim legit: a plain transfer through execute stays allowed', s4.policy.decision === 'allow', s4.policy.reasons.join('; '));
const EVENTS = {
  'Kernel DefaultValidatorChanged': '0xa35f5cdc5fbabb614b4cd5064ce5543f43dc8fab0e4da41255230eb8aba2531c',
  'Kernel ExecutionChanged': '0xed03d2572564284398470d3f266a693e29ddfff3eba45fc06c5e91013d321353',
  'Kernel ECDSA validator OwnerChanged': '0x381c0d11398486654573703c51ee8210ce9461764d133f9f0e53b6a539705331',
  'Kernel v3 RootValidatorUpdated': '0x6789ec0c85d6458d897a36a70129b101f8b4d84c6e218046c3107373dbcbae88',
  'LightAccount OwnershipTransferred': '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0',
  'Biconomy ECDSA OwnershipTransferred': '0xc8894f26f396ce8c004245c8b7cd1b92103a6e4302fcbab883987149ac01b7ec',
  'Biconomy v1 EOAChanged': '0xf2c2b1b5312b1e31ad49a7d85acd6322ae6facc51488810b882ecdb4df861cd4',
  'MultiSigWallet OwnerAddition': '0xf39e6e1eb0edcf53c221607b54b00cd28f3196fed0a24994dc308b8f611b682d',
  'MultiSigWallet OwnerRemoval': '0x8001553a916ef2f495d26a907cc54d96ed840d7bda71e73194bf5a9df7a76b90',
  'MultiSigWallet RequirementChange': '0xa3f1ee9126a074d9326c682f561767f710e927faa811f7a99829d49dc421797a',
  'Coinbase AddOwner from another account': '0x38109edc26e166b5579352ce56a50813177eb25208fd90d61f2f378386220220',
};
const missedEv = [];
for (const [label, t0] of Object.entries(EVENTS)) {
  const s = await sim(hidden, [{ address: ACCT, topics: [t0, '0x' + pad(1), '0x' + pad(EVIL)], data: '0x' }]);
  if (s.policy.decision !== 'needs_approval') missedEv.push(label);
}
check(`C-1 sim: ${Object.keys(EVENTS).length} owner-change events (Kernel, LightAccount, Biconomy, MultiSig) count as authority changes`, !missedEv.length, missedEv.join(' | ') || 'all');

/* ---------------- C-2: counterparty canonicalisation ---------------- */
const ev = (url, v) => P.evaluate({ valueUsd: v, merchant: P.normCounterparty(new URL(url).host) });
check('C-2: normCounterparty converts IDN to ASCII', P.normCounterparty('Bücher.Example.') === 'xn--bcher-kva.example');
check('C-2: normCounterparty keeps a bare IPv6 address whole (brackets added)', P.normCounterparty('2001:db8::2') === '[2001:db8::2]', P.normCounterparty('2001:db8::2'));
check('C-2: normCounterparty canonicalises bracketed IPv6 and drops its port', P.normCounterparty('[2001:DB8:0:0::1]:8443') === '[2001:db8::1]', P.normCounterparty('[2001:DB8:0:0::1]:8443'));
check('C-2: hostnames and addresses are unchanged', P.normCounterparty('API.Shop.Example.:443') === 'api.shop.example' && P.normCounterparty('0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') === '0x' + 'a'.repeat(40));
check('C-2: a Unicode IDN denylist entry blocks the merchant', ev('https://bücher.example/x', 0.5).decision === 'deny');
check('C-2: a bare IPv6 denylist entry blocks the merchant', ev('https://[2001:db8::bad]/x', 0.5).decision === 'deny');
check('C-2: a bracketed IPv6 denylist entry with a port blocks the merchant', ev('https://[2001:db8::dead]/x', 0.5).decision === 'deny');
const cafe = ev('https://café.example/x', 20);
check('C-2: a Unicode IDN budget applies', cafe.reasons.some((r) => /daily budget for xn--caf-dma\.example/.test(r)), cafe.reasons.join('; '));
const v6 = ev('https://[2001:db8::2]/x', 20);
check('C-2: a bare IPv6 budget applies', v6.reasons.some((r) => /daily budget for \[2001:db8::2\]/.test(r)), v6.reasons.join('; '));
const childPol = (envs) => {
  const code = `const p = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)}); const c = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'config.js')).href)}); process.stdout.write(JSON.stringify(c.configErrors));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, LEEWAY_DENYLIST: '', LEEWAY_ALLOWLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', ...envs }, encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return [`child failed: ${r.stderr}`]; }
};
check('C-2: a denylist entry that does not round-trip is a configuration error', childPol({ LEEWAY_DENYLIST: 'evil.example/path' }).some((x) => /LEEWAY_DENYLIST/.test(x)));
check('C-2: an allowlist entry that does not round-trip is a configuration error', childPol({ LEEWAY_ALLOWLIST: 'shop example' }).some((x) => /LEEWAY_ALLOWLIST/.test(x)));
check('C-2: a budget entry that does not round-trip is a configuration error', childPol({ LEEWAY_COUNTERPARTY_LIMITS: '999.1.1.1=5' }).some((x) => /LEEWAY_COUNTERPARTY_LIMITS/.test(x)));
check('C-2: valid IDN / IPv6 / host / address entries are accepted', childPol({ LEEWAY_DENYLIST: 'bücher.example,2001:db8::1,[2001:db8::2],shop.example,0x' + 'a'.repeat(40), LEEWAY_COUNTERPARTY_LIMITS: 'café.example=5' }).length === 0);

/* ---------------- C-3: grants and the ledger ---------------- */
const g = P.createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 10, hours: 1, createdVia: 'cli' });
const lines = !fs.existsSync(process.env.LEEWAY_LEDGER_LOG) ? [] : fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
check('C-3: createGrant writes a grant_created ledger entry', lines.some((x) => x.kind === 'grant_created' && x.grant === g.id));
check('C-3: the grant_created entry is not a spend', P.report().spentUsd === 0 && P.verifyLedger().ok);
P.record({ valueUsd: 10, counterparty: 'api.shop.example', memo: 'x402 paid', grant: g.id });
for (const f of ['ledger.jsonl', 'ledger.head.json', 'ledger.json']) fs.rmSync(path.join(dir, f), { force: true });
const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', `const p = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)}); const r = p.evaluate({ valueUsd: 10, merchant: 'api.shop.example', x402: true, x402Host: 'api.shop.example' }); process.stdout.write(JSON.stringify({ rw: p.ledgerRewind(), decision: r.decision, grant: r.grant ?? null }));`], { env: process.env, encoding: 'utf8' });
let fr = {};
try { fr = JSON.parse(fresh.stdout); } catch { fr = { error: fresh.stderr }; }
check('C-3: ledger + marker deleted while grants.json has a live grant: ledgerRewind reports a rewind', fr.rw?.rewound === true && /grant/.test(fr.rw?.detail || ''), JSON.stringify(fr.rw ?? fr));
check('C-3: ...and the used-up grant does not cover again', fr.grant === null && fr.decision !== 'allow', JSON.stringify(fr));

/* ---------------- C-4: owner-token throttle ---------------- */
const K = await import('../src/console.js');
const req = (ip) => ({ socket: { remoteAddress: ip } });
const gate = (ip, ok, t) => K.ownerAuthGate(req(ip), ok, t);
const t0 = Date.now();
check('C-4: ownerAuthGate exists', typeof K.ownerAuthGate === 'function');
if (typeof K.ownerAuthGate === 'function') {
  const wrong = [];
  for (let i = 0; i < 12; i++) wrong.push(gate('10.0.0.1', false, t0).status);
  check('C-4: wrong tokens from one address: 401, then 429 after the per-address limit', wrong[0] === 401 && wrong.at(-1) === 429, wrong.join(','));
  check('C-4: the right token from the same address is accepted meanwhile', gate('10.0.0.1', true, t0).status === 200);
  for (let i = 0; i < 150; i++) gate(`10.1.${i >> 8}.${i & 255}`, false, t0);
  check('C-4: after the global limit a wrong token from a new address gets 429', gate('10.9.9.9', false, t0).status === 429);
  check('C-4: after the global limit the right token is still accepted', gate('10.9.9.10', true, t0).status === 200);
  check('C-4: the per-address window still expires', gate('10.0.0.1', false, t0 + 16 * 60_000).status === 401);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall red team C checks passed');
process.exit(failed ? 1 : 0);
