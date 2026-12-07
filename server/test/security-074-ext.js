// Security regression tests for the external report on 0.7.3 (@anakintrading94, December 2026):
// "any call that moves no asset is valued at $0 and allowed as a micro-payment".
//   1. smart account self-calls (addOwnerAddress 0x0f0f3f24, upgradeToAndCall 0x4f1ef286)
//   2. operator / delegation / ownership calls signed as SAFE_TO_SIGN
//   3. $0 calls never recorded: no velocity limit, unlimited gas burn
// plus the structural fix: strict contract calls (calldata to a non-allowlisted contract needs a human).
// In-process and offline, in the mocked-context style of test/security.js. The local JSON-RPC stub
// ACCEPTS transactions here (it mines nothing, it just answers), so the velocity test sees real "sent" results.
import { simulateV1Answer } from './fixtures/sim-v1.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-sec074ext-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();
const ALLOWED = '0xa11a11a11a11a11a11a11a11a11a11a11a11a11a'; // a contract the owner allowlisted (velocity test)
Object.assign(process.env, {
  LEEWAY_AGENT_KEY: key, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ADMIN_TOKEN: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '20', LEEWAY_MAX_MICRO_PER_HOUR: '10', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${ALLOWED}`,
});
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_STRICT_CONTRACT_CALLS']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const attempt = (p) => Promise.resolve().then(() => p).then((v) => v, (e) => ({ error: e.message }));

/* ---------- local JSON-RPC stub that accepts transactions (answers only, mines nothing real) ---------- */
const sent = [];
const hex = (n) => '0x' + BigInt(n).toString(16);
const rpcStub = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const one = (m) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
      switch (m.method) {
        case 'eth_chainId': return ok('0x14a34');
        case 'eth_blockNumber': return ok(hex(100 + sent.length));
        case 'eth_getTransactionCount': return ok(hex(sent.length));
        case 'eth_estimateGas': return ok(hex(50000));
        case 'eth_gasPrice': return ok(hex(1_000_000_000));
        case 'eth_maxPriorityFeePerGas': return ok(hex(1_000_000));
        case 'eth_getBlockByNumber': return ok({ number: hex(100 + sent.length), hash: '0x' + '0b'.repeat(32), parentHash: '0x' + '0a'.repeat(32), timestamp: hex(Math.floor(Date.now() / 1000)), baseFeePerGas: hex(1_000_000_000), gasLimit: hex(30_000_000), gasUsed: '0x0', transactions: [], miner: '0x' + '00'.repeat(20), difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x0', nonce: '0x0000000000000000', logsBloom: '0x' + '00'.repeat(256), sha3Uncles: '0x' + '00'.repeat(32), stateRoot: '0x' + '00'.repeat(32), transactionsRoot: '0x' + '00'.repeat(32), receiptsRoot: '0x' + '00'.repeat(32), uncles: [] });
        case 'eth_sendRawTransaction': { const h = '0x' + (sent.length + 1).toString(16).padStart(64, '0'); sent.push(h); return ok(h); }
        case 'eth_getTransactionReceipt': return ok({ transactionHash: m.params[0], transactionIndex: '0x0', blockHash: '0x' + '0b'.repeat(32), blockNumber: hex(100), from: agent, to: ALLOWED, cumulativeGasUsed: hex(50000), gasUsed: hex(50000), effectiveGasPrice: hex(1_000_000_000), contractAddress: null, logs: [], logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2' });
        default: return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: `test stub: ${m.method} not handled` } };
      }
    };
    const msg = JSON.parse(b);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
  });
});
await new Promise((r) => rpcStub.listen(0, '127.0.0.1', r));
const data = await import('../src/data.js');
data.CHAINS['base-sepolia'].rpc = `http://127.0.0.1:${rpcStub.address().port}`;

const { evaluate, report, policy, createGrant } = await import('../src/policy.js');
const { executeTx } = await import('../src/execute.js');
const { simulateTx, changesAuthority, grantsAllowance, isRevokeCall } = await import('../src/onchain.js');
const { contractCallCheck, strictContractCalls, NON_ALLOWLISTED } = await import('../src/contracts.js');

/* ---------- mocked simulation context (as in test/security.js) ---------- */
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const SPENDER = '0x5555555555555555555555555555555555555555';
const TARGET = '0x7777777777777777777777777777777777777777'; // some protocol / token contract
const SMART = '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a';
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
function logsFor(c) {
  const d = c.data.toLowerCase(), w = (i) => '0x' + d.slice(10 + i * 64, 74 + i * 64);
  if (d.startsWith('0x095ea7b3')) return [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from), '0x' + pad(w(0).slice(26))], data: w(1) }];
  return [];
}
const sctx = {
  CHAINS: data.CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return simulateV1Answer(params, logsFor);
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_getStorageAt') return '0x' + pad(0);
    // smart-account probes (getOwners, entryPoint, accountId, getThreshold) revert, as on a token or protocol contract
    if (method === 'eth_call' && ['0xa0e67e2b', '0xb0d691fe', '0x9cfd7cff', '0xe75235b8'].includes(params[0].data)) throw new Error('execution reverted');
    if (method === 'eth_call') return params[0].data === '0x313ce567' ? '0x' + pad(6) : '0x' + pad(1);
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => (url.includes('coingecko.com/api/v3/simple/price') ? { ethereum: { usd: 3000 } } : url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : {}),
  tokenSecurity: async () => null,
  addressSecurity: async () => ({ phishing_activities: '0' }),
  evaluate,
};
const sim = (args) => simulateTx(sctx, { chain: 'base-sepolia', from: agent, ...args });
const approve = (spender, amount) => '0x095ea7b3' + pad(spender) + pad(BigInt(amount).toString(16));
const A1 = pad(SPENDER), T = pad(1), Z = pad(0);
const notSafe = (s) => s.verdict !== 'SAFE_TO_SIGN' && s.policy.decision !== 'allow' && !s.policy.grant;

/* ---------- control ---------- */
const ctl = await sim({ to: USDC, data: approve(SPENDER, 10n ** 12n) });
check('control: approve(contract, 1e12) → NEEDS_APPROVAL', ctl.verdict === 'NEEDS_APPROVAL' && ctl.policy.decision === 'needs_approval', ctl.verdict);

/* ---------- report item 1: the researcher's exact smart-account selectors ---------- */
// (the smart account mode refusal itself is driven end to end in test/redteam.js X3 / X3d)
const ADD_OWNER = '0x0f0f3f24' + A1;
const UPGRADE = '0x4f1ef286' + A1 + pad(64) + Z;
for (const [label, d] of [['addOwnerAddress(address) 0x0f0f3f24', ADD_OWNER], ['upgradeToAndCall(address,bytes) 0x4f1ef286', UPGRADE]]) {
  const self = await simulateTx(sctx, { chain: 'base-sepolia', from: SMART, to: SMART, data: d });
  check(`report 1: ${label} to the sender's own smart account is not SAFE_TO_SIGN and not allowed`, notSafe(self) && self.policy.reasons.some((r) => /ownership, admin/.test(r)), `${self.verdict} · ${self.policy.decision}`);
  const other = await sim({ to: TARGET, data: d });
  check(`report 1: ${label} on any other contract needs a human`, notSafe(other) && other.verdict === 'NEEDS_APPROVAL', `${other.verdict} · ${other.policy.reasons.join('; ')}`);
  const own = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: agent, data: d }));
  check(`report 1: send_transaction ${label} to the agent's own address is refused`, own.status === 'blocked' && /own account/.test(own.reason), own.reason || own.error);
}

/* ---------- report item 2: the researcher's operator / delegation / ownership selectors ---------- */
const REPORT2 = {
  'authorizeOperator(address) 0x959b8c3f (ERC-777)': '0x959b8c3f' + A1,
  'setOperator(address,bool) 0x558a7297 (ERC-6909)': '0x558a7297' + A1 + T,
  'approveDelegation(address,uint256) 0xc04a8a10 (Aave)': '0xc04a8a10' + A1 + pad((10n ** 24n).toString(16)),
  'setAuthorization(address,bool) 0xeecea000 (Morpho)': '0xeecea000' + A1 + T,
  'allow(address,bool) 0x110496e5 (Compound III)': '0x110496e5' + A1 + T,
  'transferOwnership(address) 0xf2fde38b': '0xf2fde38b' + A1,
};
createGrant({ counterparty: TARGET, maxUsdTotal: 5, hours: 1 });
for (const [label, d] of Object.entries(REPORT2)) {
  const s = await sim({ to: TARGET, data: d });
  check(`report 2: ${label} → NEEDS_APPROVAL, not SAFE_TO_SIGN, no grant covers it`, notSafe(s) && s.verdict === 'NEEDS_APPROVAL', `${s.verdict} · ${s.policy.decision}`);
  const t = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: TARGET, data: d }));
  check(`report 2: send_transaction ${label.split(' ')[0]} parks as pending_approval`, t.status === 'pending_approval', t.status || t.error);
}

/* ---------- ownership / admin / authority rights list (any target) ---------- */
const AUTHORITY = {
  'transferOwnership(address)': '0xf2fde38b' + A1, 'renounceOwnership()': '0x715018a6', 'acceptOwnership()': '0x79ba5097',
  'setOwner(address)': '0x13af4035' + A1, 'changeOwner(address)': '0xa6f9dae1' + A1, 'changeAdmin(address)': '0x8f283970' + A1, 'setAdmin(address)': '0x704b6c02' + A1,
  'upgradeTo(address)': '0x3659cfe6' + A1, 'upgradeToAndCall(address,bytes)': UPGRADE, 'ProxyAdmin upgrade': '0x99a88ec4' + pad(TARGET) + A1, 'ProxyAdmin changeProxyAdmin': '0x7eff275e' + pad(TARGET) + A1,
  'grantRole(bytes32,address)': '0x2f2ff15d' + Z + A1, 'revokeRole(bytes32,address)': '0xd547741f' + Z + A1, 'renounceRole(bytes32,address)': '0x36568abe' + Z + pad(agent),
  'beginDefaultAdminTransfer(address)': '0x634e93da' + A1, 'setPendingAdmin(address)': '0x4dd18bf5' + A1, '_setPendingAdmin(address)': '0xb71d1a0c' + A1, 'acceptAdmin()': '0x0e18b681',
  'grantRoles(address,uint256)': '0x1c10893f' + A1 + T, 'completeOwnershipHandover(address)': '0xf04e283e' + A1, 'setAuthority(address)': '0x7a9e5e4b' + A1, 'deny(address) (ward)': '0x9c52a7f1' + A1,
  'addOwnerAddress(address)': ADD_OWNER, 'addOwnerPublicKey(bytes32,bytes32)': '0x29565e3b' + T + T, 'removeOwnerAtIndex(uint256,bytes)': '0x89625b57' + Z + pad(64) + Z, 'removeLastOwner(uint256,bytes)': '0xb8197367' + Z + pad(64) + Z,
  'Safe addOwnerWithThreshold': '0x0d582f13' + A1 + T, 'Safe swapOwner': '0xe318b52b' + pad(1) + pad(agent) + A1, 'Safe changeThreshold': '0x694e80c3' + T, 'Safe enableModule': '0x610b5925' + A1, 'Safe setGuard': '0xe19a9dd9' + A1, 'Safe setFallbackHandler': '0xf08a0323' + A1,
};
const missedAuth = Object.entries(AUTHORITY).filter(([, d]) => !changesAuthority(d) || !grantsAllowance(d)).map(([k]) => k);
check(`rights list: ${Object.keys(AUTHORITY).length} ownership / admin / role / upgrade / owner-management selectors are recognised`, !missedAuth.length, missedAuth.join(', ') || 'all');
let authBad = [];
for (const [label, d] of Object.entries(AUTHORITY)) { const s = await sim({ to: TARGET, data: d }); if (!notSafe(s) || s.verdict !== 'NEEDS_APPROVAL') authBad.push(`${label}: ${s.verdict}`); }
check('rights list: every one of them → NEEDS_APPROVAL on any target, never micro-allowance or grant', !authBad.length, authBad.join('; ') || 'all parked');
const sfa = { 'setApprovalForAll(address,bool)': '0xa22cb465' + A1 + T, 'setApprovalForAll(address,address,bool)': '0x367605ca' + pad(agent) + A1 + T };
check('rights list: setApprovalForAll variants are grants; their false forms are revokes', Object.values(sfa).every((d) => grantsAllowance(d)) && !grantsAllowance('0x367605ca' + pad(agent) + A1 + Z) && isRevokeCall('0x367605ca' + pad(agent) + A1 + Z));
const wrapped = '0xac9650d8' + pad('20') + pad(1) + pad('20') + pad('24') + ('f2fde38b' + A1).padEnd(128, '0');
check('rights list: transferOwnership hidden in the target\'s own multicall is seen', changesAuthority(wrapped));
check('rights list: revokeRole / renounceRole are never treated as harmless revokes', !isRevokeCall(AUTHORITY['revokeRole(bytes32,address)']) && !isRevokeCall(AUTHORITY['renounceRole(bytes32,address)']));
// verifier gap 1: wrappers and selectors that hide rights changes
const bytesArg = (h) => { const b = h.replace(/^0x/, ''); return pad((b.length / 2).toString(16)) + b.padEnd(Math.ceil(b.length / 64) * 64, '0'); };
const OWN = '0xf2fde38b' + A1;
const WRAPPED = {
  'BoringBatchable batch(bytes[],bool)': '0xd2423b51' + pad('40') + T + pad(1) + pad('20') + bytesArg(OWN),
  'Safe execTransaction(..., data, ...)': '0x6a761202' + pad(TARGET) + Z + pad('140') + Z + Z + Z + Z + Z + Z + pad('180') + bytesArg('0x0d582f13' + A1 + T) + bytesArg('0x' + '00'.repeat(65)),
  'execute(address,uint256,bytes)': '0xb61d27f6' + pad(TARGET) + Z + pad('60') + bytesArg(OWN),
  'DSProxy execute(address,bytes)': '0x1cff79cd' + pad(TARGET) + pad('40') + bytesArg(OWN),
};
const missedWrap = Object.entries(WRAPPED).filter(([, d]) => !changesAuthority(d)).map(([k]) => k);
check(`wrappers: an ownership change inside ${Object.keys(WRAPPED).length} wrappers (batch, Safe execTransaction, execute, DSProxy) is seen`, !missedWrap.length, missedWrap.join(', ') || 'all');
check('wrappers: undecodable inner calldata counts as a grant', grantsAllowance('0x6a761202' + pad(TARGET) + Z + 'ff'.repeat(32)) && grantsAllowance('0x1cff79cd' + pad(TARGET) + pad('40') + pad('ffff')));
check('wrappers: a harmless inner call is not a grant', !grantsAllowance('0xb61d27f6' + pad(TARGET) + Z + pad('60') + bytesArg('0x12345678')));
const MORE = {
  'AccessManager grantRole(uint64,address,uint32)': '0x25c471a0' + Z + A1 + Z, 'nominateNewOwner': '0x1627540c' + A1, 'setGovernance': '0xab033ea9' + A1,
  'addMinter': '0x983b2d56' + A1, 'setMinter': '0xfca3b5aa' + A1, 'setManager': '0xd0ebdbe7' + A1, 'setDelegate': '0xca5eb5e1' + A1, 'setController': '0x92eefe9b' + A1,
  'ERC20Votes delegate': '0x5c19a95c' + A1, 'Safe disableModule': '0xe009cfde' + pad(1) + A1,
};
const missedMore = Object.entries(MORE).filter(([, d]) => !changesAuthority(d)).map(([k]) => k);
check(`rights list: ${Object.keys(MORE).length} more authority selectors (AccessManager, governance, minter, manager, delegate, controller, votes, Safe disableModule)`, !missedMore.length, missedMore.join(', ') || 'all');
check('rights list: BentoBox setMasterContractApproval(true) is a grant, (false) is not', grantsAllowance('0xc0a47c93' + pad(agent) + A1 + T + Z + Z + Z) && !grantsAllowance('0xc0a47c93' + pad(agent) + A1 + Z + Z + Z + Z));

/* ---------- report item 3: $0 transactions are recorded and count toward velocity ---------- */
const before = report();
const results = [];
for (let i = 0; i < 25; i++) results.push(await attempt(executeTx(sctx, { chain: 'base-sepolia', to: ALLOWED, data: '0x12345678' })));
const sentN = results.filter((r) => r.status === 'sent').length;
const firstParked = results.findIndex((r) => r.status === 'pending_approval');
const after = report();
check(`report 3: 25 $0 calls in a row: exactly LEEWAY_MAX_TX_PER_HOUR (${policy.maxTxPerHour}) are sent`, sentN === policy.maxTxPerHour, `${sentN} sent · ${results.map((r) => r.status || r.error).filter((s) => s !== 'sent')[0] ?? ''}`);
check('report 3: the 21st and every later call needs approval (velocity limit)', firstParked === policy.maxTxPerHour && results.slice(firstParked).every((r) => r.status === 'pending_approval' && r.reasons.some((x) => /transactions in the last hour/.test(x))), results[firstParked]?.reasons?.join('; '));
check('report 3: lastHour.transactions counts the $0 calls', after.lastHour.transactions === before.lastHour.transactions + policy.maxTxPerHour, `${before.lastHour.transactions} → ${after.lastHour.transactions}`);
check('report 3: $0 entries are in the ledger but use none of the daily USD budget', after.spentUsd === before.spentUsd && after.remainingUsd === policy.dailyLimitUsd && after.entries.filter((e) => e.valueUsd === 0).length === policy.maxTxPerHour, `spent $${after.spentUsd}`);
check('report 3: $0 entries do not count as micro-payments', after.lastHour.microPayments === 0, String(after.lastHour.microPayments));
check('report 3: a real micro-payment is now also held by the hourly transaction limit', evaluate({ valueUsd: 0.5, merchant: 'shop.example' }).decision === 'needs_approval');
check('report 3: nothing beyond the sent calls was broadcast', sent.length === policy.maxTxPerHour, String(sent.length));

/* ---------- strict contract calls (default flip) ---------- */
check('strict contract calls are on by default', strictContractCalls === true);
// on-chain reads for revoke proofs: NFT is an ERC-721 (ERC-165), ERC20X a plain ERC-20 with a live allowance
const NFT = '0x2222222222222222222222222222222222222222', ERC20X = '0x3333333333333333333333333333333333333333';
const word = (n) => '0x' + pad(BigInt(n).toString(16));
const chainState = { approvedForAll: false, operator: false, allowance: 5n };
const rrpc = async (chain, method, [c]) => {
  const to = c.to.toLowerCase(), d = c.data.toLowerCase();
  if (d.startsWith('0x01ffc9a7')) return word(to === NFT && d.slice(10, 18) === '80ac58cd' ? 1 : 0);
  if (d.startsWith('0x313ce567')) { if (to === ERC20X) return word(18); throw new Error('execution reverted'); }
  if (d.startsWith('0xdd62ed3e')) { if (to === ERC20X) return word(chainState.allowance); throw new Error('execution reverted'); }
  if (d.startsWith('0xe985e9c5')) return word(chainState.approvedForAll ? 1 : 0);
  if (d.startsWith('0xd95b6371')) return word(chainState.operator ? 1 : 0);
  throw new Error('execution reverted');
};
const cc = (to, d, chain = 'base-sepolia', rpc = rrpc) => contractCallCheck(chain, to, d, { from: agent, rpc });
check('strict: calldata to a non-allowlisted contract needs a human with the documented reason', ((await cc(TARGET, '0x12345678')) || '').startsWith(NON_ALLOWLISTED));
check('strict: plain native value transfer (no calldata) is not affected', (await cc(SPENDER, '0x')) === null);
check('strict: plain ERC-20 transfer on a curated token passes (base USDC)', (await cc(USDC_BASE, '0xa9059cbb' + A1 + pad(100000), 'base')) === null);
check('strict: plain transfer on the x402 USDC (base-sepolia) passes', (await cc(USDC, '0xa9059cbb' + A1 + pad(100000))) === null);
check('strict: transfer with trailing bytes, or on an unknown token, needs a human', (await cc(USDC, '0xa9059cbb' + A1 + pad(100000) + 'de'.repeat(32))) !== null && (await cc(TARGET, '0xa9059cbb' + A1 + pad(100000))) !== null);
check('strict: a revoke inside a multicall is not a plain revoke', (await cc(TARGET, '0xac9650d8' + pad('20') + pad(1) + pad('20') + pad('44') + approve(SPENDER, 0).slice(2).padEnd(192, '0'))) !== null);
// verifier gap 2: only a genuine revoke, proven on-chain, stays automatic
check('revoke: approve(spender, 0) on a known token passes', (await cc(USDC, approve(SPENDER, 0))) === null);
check('revoke: approve(spender, 0) on an ERC-20 with a live allowance passes', (await cc(ERC20X, approve(SPENDER, 0))) === null);
chainState.allowance = 0n;
check('revoke: approve(spender, 0) on an ERC-20 with no allowance to revoke follows the strict rule', (await cc(ERC20X, approve(SPENDER, 0))) !== null);
chainState.allowance = 5n;
check('revoke: approve(0x0, 1) is not a revoke (strict rule)', (await cc(ERC20X, approve('0x0000000000000000000000000000000000000000', 1))) !== null && !isRevokeCall(approve('0x0000000000000000000000000000000000000000', 1)));
check('revoke: ERC-721 approve(attacker, tokenId 0) is not a revoke (ERC-165 says ERC-721)', (await cc(NFT, approve(SPENDER, 0))) !== null);
check('revoke: approve(x, 0) on a contract that is not clearly an ERC-20 is not a revoke', (await cc(TARGET, approve(SPENDER, 0))) !== null);
check('revoke: without a chain reader no revoke is exempt', (await cc(ERC20X, approve(SPENDER, 0), 'base-sepolia', null)) !== null);
check('revoke: setApprovalForAll(op, false) / revokeOperator(op) with nothing approved on-chain follow the strict rule', (await cc(NFT, '0xa22cb465' + A1 + Z)) !== null && (await cc(TARGET, '0xfad8b32a' + A1)) !== null);
chainState.approvedForAll = true; chainState.operator = true;
check('revoke: setApprovalForAll(op, false) / revokeOperator(op) while approved on-chain pass', (await cc(NFT, '0xa22cb465' + A1 + Z)) === null && (await cc(TARGET, '0xfad8b32a' + A1)) === null);
check('revoke: other revoke-shaped calls on an arbitrary contract (setAuthorization false, allow false) follow the strict rule', (await cc(TARGET, '0xeecea000' + A1 + Z)) !== null && (await cc(TARGET, '0x110496e5' + A1 + Z)) !== null);
// verifier gap 3: the router is exempt only for the route swapQuote builds
check('router: raw calldata to the pinned KyberSwap router follows the strict rule', ((await cc(ROUTER, '0xdeadbeef', 'base')) || '').startsWith(NON_ALLOWLISTED));
check('strict: LEEWAY_CONTRACT_ALLOWLIST chain:address applies on that chain only', (await cc(ALLOWED, '0x12345678')) === null && (await cc(ALLOWED, '0x12345678', 'base')) !== null);
const strictTx = await attempt(executeTx(sctx, { chain: 'base-sepolia', to: TARGET, data: '0x12345678' }));
check('strict: send_transaction of a $0 unknown call parks with the reason, even under a spend grant for that contract', strictTx.status === 'pending_approval' && strictTx.reasons.some((r) => r.startsWith(NON_ALLOWLISTED)), strictTx.status || strictTx.error);
const strictSim = await simulateTx({ ...sctx, contractCallCheck }, { chain: 'base-sepolia', from: agent, to: TARGET, data: '0x12345678' });
check('strict: simulate_tx with the server rule previews NEEDS_APPROVAL, not SAFE_TO_SIGN', strictSim.verdict === 'NEEDS_APPROVAL' && strictSim.policy.reasons.some((r) => r.startsWith(NON_ALLOWLISTED)), strictSim.verdict);
const swapPrev = await simulateTx({ ...sctx, contractCallCheck }, { chain: 'base', from: agent, to: ROUTER, data: '0xe21fd0e9' + Z, swapRoute: true, preCalls: [{ to: USDC_BASE, data: approve(ROUTER, 5_000_000) }], expectedApprovals: [{ token: USDC_BASE, spender: ROUTER, max: '5000000' }] });
check('strict: a swap route built by swapQuote (swapRoute) with its exact approve is not held by the rule', !swapPrev.policy.reasons.some((r) => r.startsWith(NON_ALLOWLISTED)), swapPrev.policy.reasons.join('; '));
const rawRouter = await simulateTx({ ...sctx, contractCallCheck }, { chain: 'base', from: agent, to: ROUTER, data: '0xdeadbeef' });
check('router: simulate_tx of raw calldata to the router previews NEEDS_APPROVAL', rawRouter.verdict === 'NEEDS_APPROVAL' && rawRouter.policy.reasons.some((r) => r.startsWith(NON_ALLOWLISTED)), rawRouter.verdict);

// off switch and config validation run in fresh processes (the settings are read at start)
const childCheck = (env, expr) => {
  const code = `const m = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'contracts.js')).href)}); const c = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'config.js')).href)}); process.stdout.write(JSON.stringify(${expr}));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...env }, encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return `child failed: ${r.stderr}`; }
};
check('strict: LEEWAY_STRICT_CONTRACT_CALLS=off restores the old behaviour', childCheck({ LEEWAY_STRICT_CONTRACT_CALLS: 'off' }, `await m.contractCallCheck('base-sepolia', '${TARGET}', '0x12345678')`) === null);
check('strict: an invalid LEEWAY_STRICT_CONTRACT_CALLS keeps it on and is a configuration error', JSON.stringify(childCheck({ LEEWAY_STRICT_CONTRACT_CALLS: 'maybe' }, `[m.strictContractCalls, c.configErrors.length]`)) === '[true,1]');
const cli = spawnSync(process.execPath, [path.join(SRC, 'index.js'), 'grants'], { env: { ...process.env, LEEWAY_CONTRACT_ALLOWLIST: 'nochain:0x1234,0xnot' }, encoding: 'utf8', timeout: 30000 });
check('config: an invalid LEEWAY_CONTRACT_ALLOWLIST entry refuses to start', cli.status === 1 && /LEEWAY_CONTRACT_ALLOWLIST/.test(cli.stderr) && /refusing to start/.test(cli.stderr), cli.stderr.trim().split('\n').at(-1));

rpcStub.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall 0.7.4 external-report checks passed');
process.exit(failed ? 1 : 0);
