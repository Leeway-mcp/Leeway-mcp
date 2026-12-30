// 1.13: an allowance or operator right to a public executor that calls any contract for any caller (the table's anyCall
// entries: the multicalls, Safe's MultiSendCallOnly, UniswapInterfaceMulticall, the forwarder) is refused in transactions
// too, not only in signed permits (1.12):
//   - the decoder: onchain.js approvalCalls names the address arguments (`parties`); payees.js anyCallGrant reads ERC-20
//     approve, increaseAllowance / increaseApproval, Permit2 approve(token, spender, amount, expiration),
//     setApprovalForAll(operator, true), ERC-721 approve(spender, tokenId), inside an account's execute / executeBatch and a
//     Safe's execTransaction and multiSend; anyCallSimGrant reads what the simulation saw granted; anyCallTypedParty reads
//     a spender or operator field of typed data the firewall does not decode (PermitForAll);
//   - revocations pass (approve(spender, 0), setApprovalForAll(operator, false), Permit2 approve of 0); routers and
//     position managers are judged as before; address casing (lower, checksum, upper-case hex) does not matter;
//   - send_transaction (executeTx) refuses before an approval is used, also for what only the simulation saw; every signer
//     refuses at the last step (signers/index.js), for transactions, batches and typed data;
//   - the Firewall: eth_sendTransaction, eth_signTransaction, eth_sendRawTransaction, wallet_sendCalls (a batch with one
//     such call among others) and eth_signTypedData_v4 (PermitForAll) are refused (-32041) and nothing is forwarded;
//   - R2-4: an ERC-721 position permit (spender, tokenId) is labelled "ERC-721 Permit", not "DAI Permit";
//   - review wave 6: F1 approve(executor, 0) passes only on a known ERC-20 (on an ERC-721 it approves token id 0), F2 a
//     wrapper too deep or undecodable whose calldata names an executor is refused, F3 Permit2 permit(batch) names its
//     spender, F4 the typed-data delegation fields (manager, authorized, delegatee, masterContract, relayer, delegate) at
//     any depth up to the walk's bounds, F5 a signed revocation (approved / isAllowed / isAuthorized false) is not refused;
//     round 2: R2-1 a batch of more than 64 calls is read entry by entry for this rule and only the unread part of a
//     wrapper is scanned (a Safe's own MultiSendCallOnly target is not), R2-2 a flag beside an amount is no revocation.
// Offline: test/fixtures/signer-mocks.mjs answers the chain in-process, the Firewall runs against
// test/fixtures/proxy-harness.mjs (a fake upstream). Run isolated (HOME, APPDATA, TEMP and LEEWAY_* scratch).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeFunctionData, parseAbi, encodePacked, getAddress } from 'viem';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-anycall-'));
const lc = (s) => String(s ?? '').toLowerCase();
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MSCO130 = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D';
const UR_BASE = '0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD'; // Uniswap Universal Router (base): not anyCall
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const NFT = '0x4444444444444444444444444444444444444444';
const WRAPPER = '0x5555555555555555555555555555555555555555'; // a contract whose method the decoder does not know
const REAL = '0x2222222222222222222222222222222222222222';
const FROM = '0x9999999999999999999999999999999999999999';
const SMART = '0x6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a'; // a smart account / Safe the call goes to (not the sender)

Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER').forEach((k) => delete process.env[k]);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_SANCTIONS: 'off',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true',
});

const O = await import('../src/onchain.js');
const C = await import('../src/contracts.js');
const P = await import('../src/payees.js');
const E = await import('../src/public-executors.js');
const F = await import('../src/firewall.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const section = (s) => console.log(`\n— ${s}`);
const js = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x)) ?? '';

const DEPLOYMENTS = E.PUBLIC_EXECUTORS.flatMap((e) => Object.entries(e.deployments).flatMap(([a, chains]) => Object.keys(chains).map((chain) => ({ name: e.name, anyCall: e.anyCall, a, chain }))));
const ADDRESSES = [...new Map(DEPLOYMENTS.map((d) => [d.a, d])).values()];
const ANYCALL = ADDRESSES.filter((d) => d.anyCall);
const ROUTERS = ADDRESSES.filter((d) => !d.anyCall);

const ABI = parseAbi([
  'function approve(address spender, uint256 amount)', 'function increaseAllowance(address spender, uint256 added)', 'function increaseApproval(address spender, uint256 added)',
  'function setApprovalForAll(address operator, bool approved)', 'function decreaseAllowance(address spender, uint256 sub)', 'function transfer(address to, uint256 amount)',
  'function execute(address to, uint256 value, bytes data)', 'function executeBatch((address to, uint256 value, bytes data)[] calls)', 'function multiSend(bytes transactions)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)',
  'function doSomething(uint256 x)',
]);
const P2ABI = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
const enc = (functionName, args) => encodeFunctionData({ abi: ABI, functionName, args });
const approve = (s, v = 1000n) => enc('approve', [getAddress(s), v]);
const incr = (s, v = 1000n) => enc('increaseAllowance', [getAddress(s), v]);
const incrA = (s, v = 1000n) => enc('increaseApproval', [getAddress(s), v]);
const sfa = (s, on = true) => enc('setApprovalForAll', [getAddress(s), on]);
const p2 = (s, v = 1000n, exp = 2_000_000_000) => encodeFunctionData({ abi: P2ABI, functionName: 'approve', args: [getAddress(USDC), getAddress(s), v, exp] });
const execute = (to, data) => enc('execute', [getAddress(to), 0n, data]);
const executeBatch = (calls) => enc('executeBatch', [calls.map(([to, data]) => ({ to: getAddress(to), value: 0n, data }))]);
const msEntry = (to, data) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, getAddress(to), 0n, BigInt((data.length - 2) / 2), data]);
const safeMulti = (entries) => enc('execTransaction', [getAddress(MSCO130), 0n, enc('multiSend', [`0x${entries.map((e) => e.slice(2)).join('')}`]), 1, 0n, 0n, 0n, getAddress('0x' + '0'.repeat(40)), getAddress('0x' + '0'.repeat(40)), '0x']);
const upperHex = (d) => '0x' + d.slice(2).toUpperCase();
// a token Leeway knows on `chain` (contracts.js knownToken), or undefined
const knownOn = (chain) => [...Object.values(O.TOKENS[chain] ?? {}).map(([t]) => t), ...C.knownTokenList(chain)].find((t) => C.knownToken(chain, t));
// the address word with dirty upper bits (an ABI coder v1 token reads the low 20 bytes)
const dirty = (s) => { const d = approve(s); return d.slice(0, 10) + 'ff'.repeat(12) + d.slice(34); };

const FORMS = [
  ['ERC-20 approve', (s) => approve(s), USDC],
  ['increaseAllowance', (s) => incr(s), USDC],
  ['increaseApproval', (s) => incrA(s), USDC],
  ['Permit2 approve(token, spender, amount, expiration)', (s) => p2(s), PERMIT2],
  ['ERC-721/1155 setApprovalForAll(operator, true)', (s) => sfa(s, true), NFT],
  ['ERC-721 approve(spender, tokenId)', (s) => approve(s, 7n), NFT],
  ['approve inside execute(address,uint256,bytes)', (s) => execute(USDC, approve(s)), SMART],
  ['setApprovalForAll inside executeBatch', (s) => executeBatch([[USDC, enc('transfer', [getAddress(REAL), 1n])], [NFT, sfa(s, true)]]), SMART],
  ['approve inside a Safe execTransaction delegatecall to MultiSendCallOnly', (s) => safeMulti([msEntry(USDC, enc('transfer', [getAddress(REAL), 1n])), msEntry(USDC, approve(s))]), SMART],
];
const REVOKES = [
  ['approve(spender, 0)', (s) => approve(s, 0n), USDC],
  ['setApprovalForAll(operator, false)', (s) => sfa(s, false), NFT],
  ['Permit2 approve(token, spender, 0, 0)', (s) => p2(s, 0n, 0), PERMIT2],
  ['decreaseAllowance', (s) => enc('decreaseAllowance', [getAddress(s), 5n]), USDC],
  ['approve(spender, 0) inside execute', (s) => execute(USDC, approve(s, 0n)), SMART],
];

/* ================= the decoder ================= */
section('decoder: approvalCalls parties, anyCallGrant, anyCallSimGrant, anyCallTypedParty');
{
  const g = O.approvalCalls(p2(MC3));
  check('approvalCalls: Permit2 approve names [token, spender] as its parties', g.length === 1 && g[0].grant && js(g[0].parties) === js([lc(USDC), lc(MC3)]), js(g));
  const s = O.approvalCalls(sfa(MC3));
  check('approvalCalls: setApprovalForAll names the operator', s[0]?.grant === true && js(s[0].parties) === js([lc(MC3)]), js(s));
  const d = O.approvalCalls(dirty(MC3));
  check('approvalCalls: an address word with dirty upper bits is a malformed grant and still names its low 20 bytes', d[0]?.malformed && d[0].grant && d[0].parties?.[0] === lc(MC3), js(d));
  const bad = [];
  for (const [form, make] of FORMS) for (const x of ANYCALL) {
    for (const variant of [x.a, getAddress(x.a), '0x' + x.a.slice(2).toUpperCase()]) {
      const data = make(variant);
      for (const cd of [data, upperHex(data)]) { const h = P.anyCallGrant(x.chain, [{ to: USDC, data: cd }]); if (!h || h.what !== `${x.name} (${x.a})`) bad.push([form, x.a, variant, cd === data ? 'lower' : 'upper', h]); }
    }
  }
  check(`anyCallGrant: each of ${FORMS.length} forms x ${ANYCALL.length} anyCall addresses x 3 address casings x 2 calldata casings is found and named`, bad.length === 0 && ANYCALL.length >= 19, js(bad.slice(0, 2)));
  check('anyCallGrant: an approve with dirty upper bits whose low 20 bytes are Multicall3 is found', P.anyCallGrant('base', [{ to: USDC, data: dirty(MC3) }])?.what?.startsWith('Multicall3'));
  check('anyCallGrant: one such call in a batch of ordinary calls is found', P.anyCallGrant('base', [{ to: USDC, data: enc('transfer', [getAddress(REAL), 1n]) }, { to: USDC, data: approve(UR_BASE) }, { to: NFT, data: sfa(MSCO130) }])?.what?.startsWith("Safe's MultiSendCallOnly 1.3.0"));
  // (wave 6 F1) approve(spender, 0) is a revocation only on a token Leeway knows on the chain: the control runs each form
  // on that chain's known token (chains without one are checked in the F1 section)
  const rv = [];
  let rvn = 0;
  for (const x of ANYCALL) {
    const tk = knownOn(x.chain);
    if (!tk) continue;
    rvn++;
    const forms = [['approve(spender, 0)', tk, approve(x.a, 0n)], ['setApprovalForAll(operator, false)', NFT, sfa(x.a, false)], ['Permit2 approve(token, spender, 0, 0)', PERMIT2, p2(x.a, 0n, 0)], ['decreaseAllowance', tk, enc('decreaseAllowance', [getAddress(x.a), 5n])], ['approve(spender, 0) inside execute', SMART, execute(tk, approve(x.a, 0n))]];
    for (const [form, to, data] of forms) { const h = P.anyCallGrant(x.chain, [{ to, data }]); if (h) rv.push([form, x.chain, x.a, h.label]); }
  }
  check(`control: the ${REVOKES.length} revocation forms to every anyCall address on a chain with a known token (${rvn} deployments) grant nothing and are not refused`, rv.length === 0 && rvn >= 10, js(rv.slice(0, 2)));
  const rt = [];
  for (const [form, make] of FORMS) for (const x of ROUTERS) { const h = P.anyCallGrant(x.chain, [{ to: USDC, data: make(x.a) }]); if (h) rt.push([form, x.a, h.label]); }
  check(`control: every form to each of the ${ROUTERS.length} routers and position managers is not an anyCall grant (judged as before)`, rt.length === 0 && ROUTERS.some((d) => /Router/.test(d.name)) && ROUTERS.some((d) => /PositionManager/.test(d.name)), js(rt.slice(0, 2)));
  check('control: an approve to an ordinary address, a transfer to Multicall3 (a payee question, not a grant) and empty calldata are not anyCall grants', !P.anyCallGrant('base', [{ to: USDC, data: approve(REAL) }]) && !P.anyCallGrant('base', [{ to: USDC, data: enc('transfer', [getAddress(MC3), 1n]) }]) && !P.anyCallGrant('base', [{ to: MC3, data: '0x' }]) && !P.anyCallGrant('base', null));
  const reason = P.anyCallGrantReason(P.anyCallGrant('base-sepolia', [{ to: USDC, data: approve(MC3) }]));
  check('anyCallGrantReason: names the call, the token contract, the executor and why ("A permit, an approval or an operator right to it is never signed")', /^approve\(address,uint256\) on 0x036cbd53842c5426634e7929541ec2318f3dcf7e grants an allowance or operator right to Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\): Multicall3: anyone can make it call any contract .*A permit, an approval or an operator right to it is never signed$/.test(reason), reason);
  // the simulation path (a wrapper the decoder does not know): granted_allowances from the logs
  const sim = (spender, extra = {}) => ({ granted_allowances: [{ token: lc(USDC), spender: lc(spender), amount: '1000', ...extra }] });
  check('anyCallSimGrant: an Approval the simulation saw to Multicall3 is found', P.anyCallSimGrant('base', sim(MC3))?.what?.startsWith('Multicall3'));
  check('anyCallSimGrant: an ApprovalForAll the simulation saw to MultiSendCallOnly is found and labelled', /setApprovalForAll/.test(P.anyCallSimGrant('base', { granted_allowances: [{ token: lc(NFT), spender: lc(MSCO130), all: true }] })?.label ?? ''));
  check('anyCallSimGrant control: a router spender, an authority change and no grants are not refused', !P.anyCallSimGrant('base', sim(UR_BASE)) && !P.anyCallSimGrant('base', { granted_allowances: [{ token: lc(USDC), from_logs: 'OwnershipTransferred', authority: true }] }) && !P.anyCallSimGrant('base', {}) && !P.anyCallSimGrant('base', null));
  // typed data the classifier does not decode
  const pfa = (operator, extra = {}) => ({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], PermitForAll: [{ name: 'owner', type: 'address' }, { name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'PermitForAll', domain: { name: 'Positions NFT', chainId: 84532, verifyingContract: NFT }, message: { owner: FROM, operator, approved: true, nonce: '1', deadline: '2000000000', ...extra } });
  const tb = [];
  for (const x of ANYCALL) for (const v of [x.a, getAddress(x.a), '0x' + x.a.slice(2).toUpperCase()]) { const h = P.anyCallTypedParty(x.chain, pfa(v)); if (!h || h.field !== 'operator') tb.push([x.a, v, h]); }
  check(`anyCallTypedParty: PermitForAll with each of the ${ANYCALL.length} anyCall operators, 3 casings, is found`, tb.length === 0, js(tb.slice(0, 2)));
  check('anyCallTypedParty: a nested spender (a details struct), a spender list and the legacy v1 list are found', P.anyCallTypedParty('base', { primaryType: 'X', message: { order: { details: { spender: MC3 } } } })?.field === 'spender' && P.anyCallTypedParty('base', { primaryType: 'X', message: { spender: [REAL, MC3] } })?.field === 'spender' && P.anyCallTypedParty('base', [{ type: 'address', name: 'Operator', value: MC3 }])?.what?.startsWith('Multicall3'));
  check('anyCallTypedParty control: an ordinary or router operator, Multicall3 in a field not named spender/operator, and no message are not refused', !P.anyCallTypedParty('base', pfa(REAL)) && !P.anyCallTypedParty('base', pfa(UR_BASE)) && !P.anyCallTypedParty('base', { message: { to: MC3, recipient: MC3 } }) && !P.anyCallTypedParty('base', {}) && !P.anyCallTypedParty('base', null));
}

/* ================= R2-4: the ERC-721 position permit label ================= */
section('R2-4: an ERC-721 position permit is labelled ERC-721 Permit');
{
  const domain = { name: 'Uniswap V3 Positions NFT-V1', version: '1', chainId: 84532, verifyingContract: '0x27f971cb582bf9e50f397e4d29a5c7a34f11faa2' };
  const nft = F.classifyTypedData({ primaryType: 'Permit', domain, message: { spender: REAL, tokenId: '42', nonce: '0', deadline: '2000000000' } }, 84532);
  check('classifyTypedData: Permit(spender, tokenId, nonce, deadline) is "ERC-721 Permit" with the token id', nft.kind === 'permit' && nft.grants[0].standard === 'ERC-721 Permit' && nft.grants[0].tokenId === 42n && nft.grants[0].sigDeadline === 2000000000n, js(nft));
  const dai = F.classifyTypedData({ primaryType: 'Permit', domain: { ...domain, name: 'Dai Stablecoin' }, message: { holder: FROM, spender: REAL, nonce: '0', expiry: '0', allowed: true } }, 84532);
  const eip = F.classifyTypedData({ primaryType: 'Permit', domain: { ...domain, name: 'USDC' }, message: { owner: FROM, spender: REAL, value: '1', nonce: '0', deadline: '1' } }, 84532);
  check('control: a DAI permit is still "DAI Permit", an EIP-2612 permit still "EIP-2612 Permit"', dai.grants[0].standard === 'DAI Permit' && dai.grants[0].amount === 2n ** 256n - 1n && eip.grants[0].standard === 'EIP-2612 Permit', js([dai.grants, eip.grants]));
  const none = F.classifyTypedData({ primaryType: 'Permit', domain, message: { spender: REAL, nonce: '0' } }, 84532);
  check('a Permit with a spender and neither value, allowed nor tokenId is not called a DAI permit', none.kind === 'permit' && !/DAI/.test(none.grants[0].standard), js(none.grants));
}

/* ================= send_transaction and the signers ================= */
section('send_transaction (executeTx) and the last step (every signer)');
{
  const Pol = await import('../src/policy.js');
  const X = await import('../src/execute.js');
  const S = await import('../src/signers/index.js');
  const { contractCallCheck } = await import('../src/contracts.js');
  const { CHAINS } = await import('../src/data.js');
  const { chainMock, prices } = await import('./fixtures/signer-mocks.mjs');
  const { simulateV1Answer } = await import('./fixtures/sim-v1.mjs');
  const chain = chainMock({ usdc: USDC });
  const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
  const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
  // the unknown wrapper method makes the agent's account approve Multicall3 (only the simulated logs show it)
  const rpc = (c, method, params = []) => {
    if (method === 'eth_simulateV1' && params[0].blockStateCalls.some((b) => (b.calls || []).some((x) => lc(x.to) === lc(WRAPPER)))) {
      return Promise.resolve(simulateV1Answer(params, (x) => (lc(x.to) === lc(WRAPPER) ? [{ address: USDC, topics: [T_APPROVAL, pad(FROM), pad(MC3)], data: '0x' + (1000n).toString(16).padStart(64, '0') }] : [])));
    }
    // the executors, the router and the wrapper are contracts (an approval to a wallet is refused for another reason)
    if (method === 'eth_getCode' && [MC3, MSCO130, UR_BASE, NFT, WRAPPER, SMART, PERMIT2].some((a) => lc(a) === lc(params[0]))) return Promise.resolve('0x6080604052');
    return chain.rpc(c, method, params);
  };
  const sent = [];
  const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); }, signTypedData: async () => '0x' + 'cd'.repeat(65), signTransaction: async () => '0x02' };
  const ctx = { CHAINS, rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: Pol.evaluate, contractCallCheck, signer: stub };
  const send = async (o) => { const n = sent.length; const approvals = fs.existsSync(process.env.LEEWAY_APPROVALS) ? fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8') : ''; const r = await X.executeTx(ctx, { chain: 'base-sepolia', ...o }); return { r, broadcast: sent.length - n, parked: (fs.existsSync(process.env.LEEWAY_APPROVALS) ? fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8') : '') !== approvals }; };
  const ANY_RE = /grants an allowance or operator right to .*anyone can make it call any contract/;
  for (const [form, make, to] of FORMS) {
    for (const [label, s] of [['Multicall3', MC3], ['MultiSendCallOnly 1.3.0 (checksum)', getAddress(MSCO130)]]) {
      const o = await send({ to, data: make(s) });
      check(`send_transaction: ${form} to ${label}: refused, nothing signed, nothing parked`, o.r.status === 'blocked' && /^refused: /.test(o.r.reason) && ANY_RE.test(o.r.reason) && o.broadcast === 0 && !o.parked, js([o.r.status, o.r.reason, o.broadcast]));
    }
  }
  const up = await send({ to: USDC, data: upperHex(approve(MC3)) });
  check('send_transaction: the same approve with upper-case calldata hex: refused', up.r.status === 'blocked' && ANY_RE.test(up.r.reason) && up.broadcast === 0, js([up.r.status, up.r.reason]));
  const ap = await send({ to: USDC, data: approve(MC3), approvalId: 'A1B2C3D4' });
  check('send_transaction: with an approval_id it is refused the same way (no approval can allow it)', ap.r.status === 'blocked' && ANY_RE.test(ap.r.reason) && ap.broadcast === 0, js([ap.r.status, ap.r.reason]));
  const sm = await send({ to: WRAPPER, data: enc('doSomething', [1n]) });
  check('send_transaction: an unknown wrapper whose simulation shows the account approving Multicall3: refused from the simulated logs', sm.r.status === 'blocked' && ANY_RE.test(sm.r.reason) && sm.broadcast === 0 && !sm.parked, js([sm.r.status, sm.r.reason, sm.r.simulation?.granted_allowances]));
  for (const [form, make, to] of REVOKES) {
    const o = await send({ to, data: make(MC3) });
    check(`send_transaction control: ${form} to Multicall3 is not refused as an anyCall grant`, !ANY_RE.test(js(o.r)) && !(o.r.status === 'blocked' && /^refused: /.test(o.r.reason ?? '')), js([o.r.status, o.r.reason, o.r.reasons]));
  }
  const rt = await send({ to: USDC, data: approve(UR_BASE) });
  check('send_transaction control: approve to the Universal Router is held for the owner as before (an allowance needs a human), not refused', rt.r.status === 'pending_approval' && !ANY_RE.test(js(rt.r)) && rt.broadcast === 0, js([rt.r.status, rt.r.reason, rt.r.reasons]));
  // the last step: the screened signer refuses whatever path reached it
  const w = S.screened({ ...stub, sendTransaction: async () => ({ hash: '0x1' }), sendCalls: async (c, xs) => xs.map(() => ({ hash: '0x1' })), signTypedData: async () => '0xsig', signTransaction: async () => '0xraw' });
  const err = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
  const e1 = await err(() => w.sendTransaction('base-sepolia', { to: USDC, data: approve(MC3), valueWei: 0n }));
  const e2 = await err(() => w.sendCalls('base-sepolia', [{ to: USDC, data: enc('transfer', [getAddress(REAL), 1n]), valueWei: 0n }, { to: NFT, data: sfa(MSCO130), valueWei: 0n }]));
  const e3 = await err(() => w.signTransaction('base-sepolia', { to: PERMIT2, data: p2(MC3), valueWei: 0n }));
  const e4 = await err(() => w.signTypedData('base-sepolia', { primaryType: 'PermitForAll', domain: { name: 'x', chainId: 84532, verifyingContract: NFT }, message: { owner: FROM, operator: MC3, approved: true } }));
  check('signers: sendTransaction(approve Multicall3), sendCalls(batch with setApprovalForAll), signTransaction(Permit2 approve), signTypedData(PermitForAll): each refused before signing (not_sent, kind any_call_grant)', [e1, e2, e3, e4].every((e) => e && e.broadcast === 'not_sent' && e.kind === 'any_call_grant' && /^refused before signing: /.test(e.message)), js([e1, e2, e3, e4].map((e) => e && [e.message?.slice(0, 120), e.broadcast, e.kind])));
  const ok1 = await err(() => w.sendTransaction('base-sepolia', { to: USDC, data: approve(MC3, 0n), valueWei: 0n }));
  const ok2 = await err(() => w.sendCalls('base-sepolia', [{ to: NFT, data: sfa(MC3, false), valueWei: 0n }, { to: USDC, data: approve(UR_BASE), valueWei: 0n }]));
  const ok3 = await err(() => w.signTypedData('base-sepolia', { primaryType: 'PermitForAll', domain: { name: 'x', chainId: 84532, verifyingContract: NFT }, message: { owner: FROM, operator: REAL, approved: true } }));
  check('signers control: a revoke to Multicall3, a batch of a revoke and a router approve, and a PermitForAll to an ordinary operator are signed', !ok1 && !ok2 && !ok3, js([ok1, ok2, ok3].map((e) => e?.message)));
}

/* ================= the Firewall ================= */
section('the Firewall: eth_sendTransaction, eth_signTransaction, eth_sendRawTransaction, wallet_sendCalls, eth_signTypedData_v4');
{
  const { proxyHarness } = await import('./fixtures/proxy-harness.mjs');
  const h = await proxyHarness('leeway-anycall-px-');
  const fwd = (m) => h.seen.filter((x) => x === m).length;
  const ANY_RE = /^Leeway Firewall: refused: .* grants an allowance or operator right to .*anyone can make it call any contract .*A permit, an approval or an operator right to it is never signed/;
  let A;
  try {
    A = await h.start('a');
    const tx = (to, data, extra = {}) => ({ from: h.sender, to, data, value: '0x0', ...extra });
    const refusedTx = async (method, params) => { const n = fwd(method); const r = await h.rpc(A.port, method, params); return { ok: r.error?.code === -32041 && ANY_RE.test(r.error.message) && !r.result && fwd(method) === n, r }; };
    const bad = [];
    for (const [form, make, to] of FORMS) for (const s of [MC3, lc(MC3), '0x' + MC3.slice(2).toUpperCase(), MSCO130]) {
      for (const method of ['eth_sendTransaction', 'eth_signTransaction']) { const x = await refusedTx(method, [tx(to, make(s))]); if (!x.ok) bad.push([form, s, method, x.r.error ?? x.r.result]); }
    }
    check(`eth_sendTransaction and eth_signTransaction: each of ${FORMS.length} forms x 4 spender spellings is refused (-32041), not forwarded`, bad.length === 0, js(bad.slice(0, 2)));
    const upc = await refusedTx('eth_sendTransaction', [tx(USDC, upperHex(approve(MC3)))]);
    check('eth_sendTransaction: upper-case calldata hex: refused, not forwarded', upc.ok, js(upc.r.error ?? upc.r.result));
    const named = await h.rpc(A.port, 'eth_sendTransaction', [tx(USDC, approve(MC3))]);
    check('the refusal names the call, the token contract and Multicall3', /refused: approve\(address,uint256\) on 0x036cbd53842c5426634e7929541ec2318f3dcf7e grants an allowance or operator right to Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\): Multicall3: anyone can make it call any contract/.test(named.error?.message ?? '') && named.error?.data?.leeway === 'blocked', js(named.error));
    const raw = await h.account.signTransaction({ chainId: 84532, nonce: 0, gas: 80000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559', to: getAddress(USDC), data: approve(MC3), value: 0n });
    const rr = await refusedTx('eth_sendRawTransaction', [raw]);
    check('eth_sendRawTransaction: a signed approve to Multicall3 is refused (-32041), not forwarded', rr.ok, js(rr.r.error ?? rr.r.result));
    const rawSfa = await h.account.signTransaction({ chainId: 84532, nonce: 1, gas: 80000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, type: 'eip1559', to: getAddress(NFT), data: sfa(MSCO130), value: 0n });
    const rs = await refusedTx('eth_sendRawTransaction', [rawSfa]);
    check('eth_sendRawTransaction: a signed setApprovalForAll(MultiSendCallOnly, true) is refused', rs.ok, js(rs.r.error ?? rs.r.result));
    const batch = (calls) => [{ version: '2.0.0', chainId: '0x14a34', from: h.sender, atomicRequired: true, calls: calls.map(([to, data]) => ({ to, data, value: '0x0' })) }];
    const wb = await refusedTx('wallet_sendCalls', batch([[USDC, approve(UR_BASE)], [PERMIT2, p2(MC3)], [USDC, enc('transfer', [getAddress(REAL), 1n])]]));
    check('wallet_sendCalls: a batch with a Permit2 approve to Multicall3 between a router approve and a transfer is refused, not forwarded', wb.ok, js(wb.r.error ?? wb.r.result));
    // controls: revocations pass the anyCall check; a router approve is held for the owner as before
    const ctl = [];
    for (const [form, make, to] of REVOKES) {
      const r = await h.rpc(A.port, 'eth_sendTransaction', [tx(to, make(MC3))]);
      if (/make it call any contract/.test(js(r.error ?? ''))) ctl.push([form, r.error]);
    }
    check('control: approve(Multicall3, 0), setApprovalForAll(Multicall3, false), Permit2 approve(…, Multicall3, 0, 0), decreaseAllowance: not refused as an anyCall grant', ctl.length === 0, js(ctl.slice(0, 2)));
    // the chain stub knows no router code on base-sepolia: the router control is that the anyCall rule does not fire; an
    // approve to a contract spender the stub knows (0x4444…) is held for the owner as before
    const ur = await h.rpc(A.port, 'eth_sendTransaction', [tx(USDC, approve(UR_BASE))]);
    check('control: approve to the Universal Router is not refused by the anyCall rule', !/make it call any contract/.test(js(ur.error ?? '')) && !ur.result, js(ur.error ?? ur.result).slice(0, 300));
    const sc = await h.rpc(A.port, 'eth_sendTransaction', [tx(USDC, approve(NFT))]);
    check('control: approve to an ordinary contract spender is held for the owner (-32040) as before', sc.error?.code === -32040 && !/make it call any contract/.test(sc.error.message), js(sc.error ?? sc.result).slice(0, 300));
    // typed data: PermitForAll is not decoded; an anyCall operator is refused, an ordinary one is held as before
    const pfa = (operator) => ({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], PermitForAll: [{ name: 'owner', type: 'address' }, { name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'PermitForAll', domain: { name: 'Positions NFT', chainId: 84532, verifyingContract: NFT }, message: { owner: lc(h.sender), operator, approved: true, nonce: '1', deadline: '2000000000' } });
    const tbad = [];
    for (const x of ANYCALL) for (const v of [x.a, getAddress(x.a)]) {
      const n = fwd('eth_signTypedData_v4');
      const r = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, pfa(v)]);
      if (!(r.error?.code === -32041 && new RegExp(`typed-data signature PermitForAll · Positions NFT names ${x.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(${x.a}\\) as its operator`).test(r.error.message) && fwd('eth_signTypedData_v4') === n)) tbad.push([x.a, v, r.error ?? r.result]);
    }
    check(`eth_signTypedData_v4 PermitForAll: each of the ${ANYCALL.length} anyCall operators (lower and checksum) is refused (-32041), named, not forwarded`, tbad.length === 0, js(tbad.slice(0, 2)));
    const txt = await h.rpc(A.port, 'eth_signTypedData_v3', [h.sender, JSON.stringify(pfa(MC3))]);
    check('eth_signTypedData_v3 (typed data as JSON text) PermitForAll to Multicall3: refused', txt.error?.code === -32041 && /names Multicall3/.test(txt.error.message), js(txt.error ?? txt.result).slice(0, 300));
    const pr = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, pfa(REAL)]);
    check('control: PermitForAll to an ordinary operator is held for the owner (-32040, cannot decode) as before', pr.error?.code === -32040 && /cannot decode/.test(pr.error.message), js(pr.error ?? pr.result).slice(0, 300));
    // R2-4 through the firewall: the ERC-721 position permit to Multicall3 is refused with its own label
    const pos = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], Permit: [{ name: 'spender', type: 'address' }, { name: 'tokenId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'Permit', domain: { name: 'Uniswap V3 Positions NFT-V1', version: '1', chainId: 84532, verifyingContract: '0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2' }, message: { spender: MC3, tokenId: '42', nonce: '0', deadline: '2000000000' } };
    const pp = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, pos]);
    check('R2-4: the ERC-721 position permit to Multicall3 is refused as "ERC-721 Permit", not "DAI Permit"', pp.error?.code === -32041 && /^Leeway Firewall: refused: ERC-721 Permit with the spender Multicall3/.test(pp.error.message) && !/DAI/.test(pp.error.message), js(pp.error ?? pp.result).slice(0, 300));
    const ph = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, { ...pos, message: { ...pos.message, spender: REAL } }]);
    check('R2-4 control: the same permit to an ordinary spender is held, shown as ERC-721 Permit with its token id', ph.error?.code === -32040 && /ERC-721 Permit/.test(ph.error.message) && !/DAI/.test(ph.error.message), js(ph.error ?? ph.result).slice(0, 300));
    const pa = A.approvals().find((a) => /ERC-721 Permit/.test(js(a)));
    check('R2-4 control: the parked approval shows "token id 42 of" the position manager', /token id 42 of 0x27f971cb582bf9e50f397e4d29a5c7a34f11faa2/.test(js(pa ?? '')), js(pa ?? A.approvals().slice(-1)).slice(0, 400));
  } finally { await h.close(); }
}

/* ================= the MCP server: simulate_tx previews it, send_transaction refuses it ================= */
section('the MCP server (stdio, chain stub): simulate_tx and send_transaction');
{
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { pathToFileURL } = await import('node:url');
  const sdir = path.join(dir, 'mcp'); fs.mkdirSync(sdir, { recursive: true });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_'))), LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_LEDGER: path.join(sdir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(sdir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(sdir, 'approvals.json'), LEEWAY_GRANTS: path.join(sdir, 'grants.json'), LEEWAY_SESSIONS: path.join(sdir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(sdir, 'no-owner-key.json'), LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', STUB_LOG: path.join(sdir, 'stub.jsonl') };
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href, 'src/index.js'], env, stderr: 'pipe' });
  const client = new Client({ name: 'anycall', version: '1' });
  try {
    await client.connect(transport);
    const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); try { return JSON.parse(r.content?.[0]?.text ?? '{}'); } catch { return { text: r.content?.[0]?.text }; } };
    const me = (await call('wallet_info', {}))?.address;
    const broadcasts = () => (fs.existsSync(env.STUB_LOG) ? fs.readFileSync(env.STUB_LOG, 'utf8').split('\n').filter((l) => /BROADCAST_ATTEMPT/.test(l)).length : 0);
    const ANY_RE = /grants an allowance or operator right to Multicall3 .*anyone can make it call any contract/;
    if (me) {
      const sim = await call('simulate_tx', { chain: 'base-sepolia', from: me, to: USDC, data: approve(MC3) });
      check('simulate_tx: approve to Multicall3 from the agent previews DO_NOT_SIGN with the refusal send_transaction gives', sim.verdict === 'DO_NOT_SIGN' && ANY_RE.test(js(sim.policy?.reasons)), js([sim.verdict, sim.policy?.reasons]).slice(0, 400));
      const simR = await call('simulate_tx', { chain: 'base-sepolia', from: me, to: USDC, data: approve(MC3, 0n) });
      check('simulate_tx control: the revoke approve(Multicall3, 0) carries no such refusal', !ANY_RE.test(js(simR)), js([simR.verdict, simR.policy?.reasons]).slice(0, 300));
    } else check('(setup) the agent address is readable over MCP (wallet_info)', false);
    const b0 = broadcasts();
    const st = await call('send_transaction', { chain: 'base-sepolia', to: USDC, data: sfa(MC3, true) });
    const st2 = await call('send_transaction', { chain: 'base-sepolia', to: PERMIT2, data: p2(MSCO130) });
    check('send_transaction over MCP: setApprovalForAll(Multicall3, true) and Permit2 approve to MultiSendCallOnly are refused, nothing broadcast', st.status === 'blocked' && /Multicall3/.test(st.reason ?? '') && st2.status === 'blocked' && /MultiSendCallOnly 1\.3\.0/.test(st2.reason ?? '') && broadcasts() === b0, js([st, st2]).slice(0, 500));
  } finally { await client.close().catch(() => {}); }
}

/* ================= independent review, wave 6: F1 to F5 ================= */
section('wave 6 F1: approve(anyCall executor, 0) is a revocation only on a known ERC-20');
{
  const z = approve(MC3, 0n);
  const nft0 = P.anyCallGrant('base-sepolia', [{ to: NFT, data: z }]);
  check('F1: approve(Multicall3, 0) on a contract that is not a known token (an ERC-721: token id 0) is refused, the token id named', nft0?.what?.startsWith('Multicall3') && /token id 0/.test(nft0.label) && nft0.to === lc(NFT), js(nft0));
  check('F1: approve(Multicall3, 0) on the known USDC (a real revocation) passes', !P.anyCallGrant('base-sepolia', [{ to: USDC, data: z }]));
  check('F1: inside execute: on the known USDC it passes, on the ERC-721 it is refused (the inner target decides)', !P.anyCallGrant('base-sepolia', [{ to: SMART, data: execute(USDC, z) }]) && /token id 0/.test(P.anyCallGrant('base-sepolia', [{ to: SMART, data: execute(NFT, z) }])?.label ?? ''));
  check('F1: inside a Safe multiSend: on the known USDC it passes, on the ERC-721 it is refused', !P.anyCallGrant('base-sepolia', [{ to: SMART, data: safeMulti([msEntry(USDC, z)]) }]) && Boolean(P.anyCallGrant('base-sepolia', [{ to: SMART, data: safeMulti([msEntry(NFT, z)]) }])));
  check('F1: with no target (the contract is not known) it is refused (fail closed)', /not known/.test(P.anyCallGrant('base-sepolia', [{ data: z }])?.label ?? ''));
  check('F1: the host can name the known ERC-20s (opts.erc20)', !P.anyCallGrant('base-sepolia', [{ to: NFT, data: z }], { erc20: (a) => a === lc(NFT) }) && Boolean(P.anyCallGrant('base-sepolia', [{ to: USDC, data: z }], { erc20: () => false })));
  check('F1 control: approve(ordinary address, 0) on the ERC-721 is not an anyCall grant', !P.anyCallGrant('base-sepolia', [{ to: NFT, data: approve(REAL, 0n) }]));
  const noTok = ANYCALL.find((x) => !knownOn(x.chain));
  check('F1: on a chain with no token Leeway knows, approve(executor, 0) is refused (fail closed)', !noTok || Boolean(P.anyCallGrant(noTok.chain, [{ to: USDC, data: approve(noTok.a, 0n) }])), js(noTok));
  const g = O.approvalCalls(execute(NFT, z), 0, lc(SMART));
  check('F1: approvalCalls names the target of an inner allowance call (target) when the caller passes the outer one', g[0]?.target === lc(NFT) && g[0]?.amount === 0n, js(g));
  check('F1: approvalCalls without a target carries none (other callers unchanged)', O.approvalCalls(z).every((x) => !('target' in x)), js(O.approvalCalls(z)));
}
section('wave 6 F2: a wrapper too deep or undecodable that names an anyCall executor is refused');
{
  let d = approve(MC3), m = approve(MC3);
  const MC = parseAbi(['function multicall(bytes[] data)']);
  for (let i = 1; i <= 6; i++) {
    d = execute(USDC, d); m = encodeFunctionData({ abi: MC, functionName: 'multicall', args: [[m]] });
    if (i < 5) continue;
    const hd = P.anyCallGrant('base', [{ to: SMART, data: d }]), hm = P.anyCallGrant('base', [{ to: USDC, data: m }]);
    check(`F2: execute nested ${i} levels and self multicall nested ${i} levels are refused, the executor named`, hd?.what?.startsWith('Multicall3') && /too deep/.test(hd.malformed ?? '') && hm?.what?.startsWith('Multicall3') && /too deep/.test(hm.malformed ?? ''), js([hd, hm]));
  }
  const reason = P.anyCallGrantReason(P.anyCallGrant('base', [{ to: SMART, data: d }]));
  check('F2: the refusal says the wrapper cannot be read and that its calldata names the executor', /cannot be read \(wrapped calls nested too deep\) and its calldata names Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\)/.test(reason), reason);
  let dirtyDeep = dirty(MC3);
  for (let i = 0; i < 5; i++) dirtyDeep = execute(USDC, dirtyDeep);
  check('F2: an approve with dirty upper bits nested 5 levels deep is refused (the 20-byte address is matched)', Boolean(P.anyCallGrant('base', [{ to: SMART, data: dirtyDeep }])));
  const undec = '0xac9650d8' + '00'.repeat(31) + 'ff' + '000000000000000000000000' + lc(MC3).slice(2);
  check('F2: an undecodable multicall naming Multicall3 is refused', /undecodable/.test(P.anyCallGrant('base', [{ to: USDC, data: undec }])?.malformed ?? ''), js(O.approvalCalls(undec)));
  let ok = approve(REAL);
  for (let i = 0; i < 5; i++) ok = execute(USDC, ok);
  check('F2 control: the same depth naming no anyCall executor is not refused by this rule (held for the owner as before)', !P.anyCallGrant('base', [{ to: SMART, data: ok }]) && O.approvalCalls(ok).some((x) => x.malformed));
}
section('wave 6 F3: on-chain Permit2 permit(batch): the spender is a party');
{
  const PB = parseAbi(['function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)']);
  const pb = (spender) => encodeFunctionData({ abi: PB, functionName: 'permit', args: [getAddress(FROM), { details: [{ token: getAddress(USDC), amount: 5n, expiration: 2_000_000_000, nonce: 0 }], spender: getAddress(spender), sigDeadline: 2_000_000_000n }, '0x'] });
  const g = O.approvalCalls(pb(MC3));
  check('F3: approvalCalls(permit(batch)) names [owner, spender]', g.length === 1 && g[0].grant && js(g[0].parties) === js([lc(FROM), lc(MC3)]), js(g));
  const h = P.anyCallGrant('base', [{ to: PERMIT2, data: pb(MC3) }]);
  check('F3: permit(batch) with the spender Multicall3 is refused', h?.label === 'permit(batch) · Permit2' && h.what.startsWith('Multicall3'), js(h));
  check('F3: the same inside execute is refused; a MultiSendCallOnly spender too', Boolean(P.anyCallGrant('base', [{ to: SMART, data: execute(PERMIT2, pb(MC3)) }])) && Boolean(P.anyCallGrant('base', [{ to: PERMIT2, data: pb(MSCO130) }])));
  check('F3 control: permit(batch) to an ordinary spender is a grant but not an anyCall one', !P.anyCallGrant('base', [{ to: PERMIT2, data: pb(REAL) }]) && O.approvalCalls(pb(REAL))[0]?.grant === true);
  const bad = pb(MC3).slice(0, 10 + 64) + 'f'.repeat(64) + pb(MC3).slice(10 + 128);
  const gb = O.approvalCalls(bad);
  check('F3: a tuple offset outside the arguments is a malformed grant, and the raw calldata naming Multicall3 is refused', gb[0]?.malformed === 'undecodable tuple argument' && gb[0].grant && Boolean(P.anyCallGrant('base', [{ to: PERMIT2, data: bad }])), js(gb));
}
section('wave 6 F4 and F5: typed-data delegation fields, depth, signed revocations');
{
  const t = (message) => ({ primaryType: 'X', domain: { name: 'X', chainId: 8453 }, message });
  const fields = [['manager', { owner: FROM, isAllowed: true }], ['authorized', { authorizer: FROM, isAuthorized: true }], ['delegatee', { value: '1' }], ['masterContract', { user: FROM, approved: true }], ['relayer', { approved: true }], ['delegate', { delegator: FROM }], ['_spender', {}], ['Manager', {}]];
  const miss = fields.filter(([f, rest]) => P.anyCallTypedParty('base', t({ ...rest, [f]: MC3 }))?.field !== f);
  check(`F4: each of ${fields.length} delegation fields (manager, authorized, delegatee, masterContract, relayer, delegate, _spender, any case) naming Multicall3 is found`, miss.length === 0, js(miss));
  check('F4: a legacy v1 list with a manager field is found', P.anyCallTypedParty('base', [{ type: 'address', name: 'manager', value: MC3 }])?.field === 'manager');
  const deep = (n) => { let o = { spender: MC3 }; for (let i = 0; i < n; i++) o = { a: o }; return o; };
  check('F4: a spender nested 5, 10, 31 and 60 levels deep is found (no four-level cap)', [5, 10, 31, 60].every((n) => P.anyCallTypedParty('base', t(deep(n)))?.field === 'spender'));
  const over = P.anyCallTypedParty('base', t(deep(80)));
  check('F4: a message nested deeper than 64 levels is refused unread (fail closed)', over?.unread === true && /too large to read/.test(P.anyCallTypedReason(over)), js(over));
  const wide = P.anyCallTypedParty('base', t({ items: Array.from({ length: 1_000_001 }, () => 1) }));
  check('F4: a message holding more than 1,000,000 values is refused unread', wide?.unread === true);
  check('F4 control: delegation fields naming an ordinary address, and Multicall3 in another field (operatorAddress), are not refused', fields.every(([f, rest]) => !P.anyCallTypedParty('base', t({ ...rest, [f]: REAL }))) && !P.anyCallTypedParty('base', t({ operatorAddress: MC3 })));
  const pfaRev = { primaryType: 'PermitForAll', domain: { name: 'x', chainId: 84532, verifyingContract: NFT }, message: { owner: FROM, operator: MC3, approved: false, nonce: '1', deadline: '2000000000' } };
  check('F5: PermitForAll(operator Multicall3, approved: false) is a revocation and is not refused', !P.anyCallTypedParty('base', pfaRev));
  check('F5: Compound isAllowed: false, Morpho isAuthorized: false, BentoBox approved: false to Multicall3 are not refused', !P.anyCallTypedParty('base', t({ owner: FROM, manager: MC3, isAllowed: false })) && !P.anyCallTypedParty('base', t({ authorizer: FROM, authorized: MC3, isAuthorized: false })) && !P.anyCallTypedParty('base', t({ user: FROM, masterContract: MC3, approved: false })));
  check('F5: a legacy v1 list with approved false is not refused', !P.anyCallTypedParty('base', [{ type: 'address', name: 'operator', value: MC3 }, { type: 'bool', name: 'approved', value: false }]));
  check('F5: only a JSON false counts: approved "false" (a string), 0, or a true flag beside a false one is still refused', Boolean(P.anyCallTypedParty('base', t({ operator: MC3, approved: 'false' }))) && Boolean(P.anyCallTypedParty('base', t({ operator: MC3, approved: 0 }))) && Boolean(P.anyCallTypedParty('base', t({ operator: MC3, approved: false, isAuthorized: true }))));
  check('F5: the flag covers only its own struct: approved: false beside a nested struct whose spender is Multicall3 is refused', Boolean(P.anyCallTypedParty('base', t({ approved: false, details: { spender: MC3 } }))));
  // the last step
  const S = await import('../src/signers/index.js');
  const w = S.screened({ name: 'stub', capabilities: { sendTransaction: true }, getAddress: async () => FROM, sendTransaction: async () => ({ hash: '0x1' }), sendCalls: async (c, xs) => xs.map(() => ({ hash: '0x1' })), signTypedData: async () => '0xsig', signTransaction: async () => '0xraw' });
  const err = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
  let deep5 = approve(MC3);
  for (let i = 0; i < 5; i++) deep5 = execute(USDC, deep5);
  const s1 = await err(() => w.sendTransaction('base-sepolia', { to: NFT, data: approve(MC3, 0n), valueWei: 0n }));
  const s2 = await err(() => w.sendTransaction('base-sepolia', { to: SMART, data: deep5, valueWei: 0n }));
  const s3 = await err(() => w.signTypedData('base-sepolia', t({ owner: FROM, manager: MC3, isAllowed: true })));
  check('signers: approve(Multicall3, 0) on an ERC-721, a 5-level nested approve and a Compound manager signature are refused before signing', [s1, s2, s3].every((e) => e?.kind === 'any_call_grant' && e.broadcast === 'not_sent'), js([s1, s2, s3].map((e) => e?.message?.slice(0, 160))));
  const s4 = await err(() => w.signTypedData('base-sepolia', pfaRev));
  const s5 = await err(() => w.sendTransaction('base-sepolia', { to: USDC, data: approve(MC3, 0n), valueWei: 0n }));
  check('signers control: the signed revocation PermitForAll(approved: false) and approve(Multicall3, 0) on the known USDC are signed', !s4 && !s5, js([s4, s5].map((e) => e?.message)));
}
section('wave 6 fixes through the Firewall');
{
  const { proxyHarness } = await import('./fixtures/proxy-harness.mjs');
  const h = await proxyHarness('leeway-anycall-w6-');
  const fwd = (m) => h.seen.filter((x) => x === m).length;
  let A;
  try {
    A = await h.start('a');
    const tx = (to, data) => ({ from: h.sender, to, data, value: '0x0' });
    const refused = async (method, params, re = /make it call any contract/) => { const n = fwd(method); const r = await h.rpc(A.port, method, params); return { ok: r.error?.code === -32041 && re.test(r.error.message) && !r.result && fwd(method) === n, r }; };
    const f1 = await refused('eth_sendTransaction', [tx(NFT, approve(MC3, 0n))], /token id 0/);
    check('Firewall F1: approve(Multicall3, 0) on an ERC-721 is refused (-32041), not forwarded', f1.ok, js(f1.r.error ?? f1.r.result).slice(0, 300));
    const r0 = await h.rpc(A.port, 'eth_sendTransaction', [tx(USDC, approve(MC3, 0n))]);
    check('Firewall F1 control: approve(Multicall3, 0) on the known USDC is not refused by the anyCall rule', !/make it call any contract/.test(js(r0.error ?? '')), js(r0.error ?? r0.result).slice(0, 300));
    let d = approve(MC3);
    for (let i = 0; i < 5; i++) d = execute(USDC, d);
    const f2 = await refused('eth_sendTransaction', [tx(SMART, d)], /cannot be read \(wrapped calls nested too deep\) and its calldata names Multicall3/);
    check('Firewall F2: an approve to Multicall3 nested 5 levels deep is refused (-32041), not forwarded', f2.ok, js(f2.r.error ?? f2.r.result).slice(0, 300));
    const PB = parseAbi(['function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)']);
    const pb = encodeFunctionData({ abi: PB, functionName: 'permit', args: [getAddress(h.sender), { details: [{ token: getAddress(USDC), amount: 5n, expiration: 2_000_000_000, nonce: 0 }], spender: getAddress(MC3), sigDeadline: 2_000_000_000n }, '0x'] });
    const f3 = await refused('eth_sendTransaction', [tx(PERMIT2, pb)]);
    check('Firewall F3: Permit2 permit(batch) with the spender Multicall3 is refused (-32041), not forwarded', f3.ok, js(f3.r.error ?? f3.r.result).slice(0, 300));
    const D712 = [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
    const comet = (manager, isAllowed) => ({ types: { EIP712Domain: D712, Authorization: [{ name: 'owner', type: 'address' }, { name: 'manager', type: 'address' }, { name: 'isAllowed', type: 'bool' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }] }, primaryType: 'Authorization', domain: { name: 'Compound USDC', chainId: 84532, verifyingContract: NFT }, message: { owner: lc(h.sender), manager, isAllowed, nonce: '0', expiry: '2000000000' } });
    const f4 = await refused('eth_signTypedData_v4', [h.sender, comet(MC3, true)], /names Multicall3 .* as its manager/);
    check('Firewall F4: a Compound III Authorization with the manager Multicall3 is refused (-32041), not forwarded', f4.ok, js(f4.r.error ?? f4.r.result).slice(0, 300));
    const del = { types: { EIP712Domain: D712, Caveat: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }], Delegation: [{ name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' }, { name: 'caveats', type: 'Caveat[]' }, { name: 'salt', type: 'uint256' }] }, primaryType: 'Delegation', domain: { name: 'DelegationManager', chainId: 84532, verifyingContract: NFT }, message: { delegate: MC3, delegator: lc(h.sender), authority: '0x' + 'ff'.repeat(32), caveats: [], salt: '1' } };
    const f4d = await refused('eth_signTypedData_v4', [h.sender, del], /names Multicall3 .* as its delegate/);
    check('Firewall F4: an ERC-7710 Delegation to Multicall3 is refused (-32041), not held', f4d.ok, js(f4d.r.error ?? f4d.r.result).slice(0, 300));
    const types = { EIP712Domain: D712, PermitForAll: [{ name: 'owner', type: 'address' }, { name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
    const nt = { ...types, W0: [{ name: 'inner', type: 'PermitForAll' }] };
    let msg = { inner: { owner: lc(h.sender), operator: MC3, approved: true, nonce: '1', deadline: '2000000000' } };
    for (let i = 1; i < 8; i++) { nt[`W${i}`] = [{ name: 'inner', type: `W${i - 1}` }]; msg = { inner: msg }; }
    const deepTyped = { types: nt, primaryType: 'W7', domain: { name: 'x', chainId: 84532, verifyingContract: NFT }, message: msg };
    const f4n = await refused('eth_signTypedData_v4', [h.sender, deepTyped], /as its operator/);
    check('Firewall F4: an operator nested 9 structs deep is refused (-32041)', f4n.ok, js(f4n.r.error ?? f4n.r.result).slice(0, 300));
    const pfaRev = { types, primaryType: 'PermitForAll', domain: { name: 'Positions NFT', chainId: 84532, verifyingContract: NFT }, message: { owner: lc(h.sender), operator: MC3, approved: false, nonce: '1', deadline: '2000000000' } };
    const f5 = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, pfaRev]);
    check('Firewall F5: PermitForAll(Multicall3, approved: false) is not refused; held for the owner as typed data it cannot decode (-32040)', f5.error?.code === -32040 && /cannot decode/.test(f5.error.message), js(f5.error ?? f5.result).slice(0, 300));
    const f5c = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, comet(MC3, false)]);
    check('Firewall F5: a Compound Authorization with isAllowed: false to Multicall3 is not refused (-32040)', f5c.error?.code === -32040, js(f5c.error ?? f5c.result).slice(0, 300));
  } finally { await h.close(); }
}

/* ================= review wave 6, round 2 ================= */
section('wave 6 R2-1: large batches are read entry by entry; only the part the decoder could not read is scanned');
{
  const xfers = (n) => Array.from({ length: n }, (_, i) => msEntry(USDC, enc('transfer', [getAddress(REAL), BigInt(i + 1)])));
  const safe65 = safeMulti(xfers(65)), safe64 = safeMulti(xfers(64));
  check('R2-1: a Safe batch of 65 USDC transfers through MultiSendCallOnly is not refused by the anyCall rule (its own delegatecall target is not scanned)', !P.anyCallGrant('base-sepolia', [{ to: SMART, data: safe65 }]) && !P.anyCallGrant('base-sepolia', [{ to: SMART, data: safe64 }]));
  check('R2-1: elsewhere the 65-entry batch still counts as undecodable (held for the owner), 64 entries decode', O.approvalCalls(safe65).some((g) => g.malformed) && !O.approvalCalls(safe64).some((g) => g.malformed), js(O.approvalCalls(safe65)));
  check('R2-1: approvalCalls carries no raw calldata, and approvalScan restores the 64-entry limit after its pass', O.approvalScan(safe65).every((g) => !g.malformed) && O.approvalCalls(safe65).every((g) => !('raw' in g)) && O.approvalCalls(safe65).some((g) => g.malformed));
  const b65 = [...Array.from({ length: 64 }, (_, i) => [USDC, enc('transfer', [getAddress(REAL), BigInt(i + 1)])]), [MC3, '0x82ad56cb' + '0'.repeat(62) + '20' + '0'.repeat(64)]];
  check('R2-1: an executeBatch of 65 calls, one of them a call to Multicall3, is not refused', !P.anyCallGrant('base', [{ to: SMART, data: executeBatch(b65) }]));
  const g65 = [...Array.from({ length: 64 }, (_, i) => [USDC, enc('transfer', [getAddress(REAL), BigInt(i + 1)])]), [USDC, approve(MC3)]];
  const h65 = P.anyCallGrant('base', [{ to: SMART, data: executeBatch(g65) }]);
  check('R2-1: an executeBatch of 65 calls whose last grants Multicall3 is refused from the decoded entry (not the raw scan)', h65?.label === 'approve(address,uint256)' && !h65.malformed && h65.what.startsWith('Multicall3'), js(h65));
  const s65 = safeMulti([...xfers(64), msEntry(NFT, sfa(MSCO130))]);
  check('R2-1: a Safe batch of 65 entries whose last is setApprovalForAll(MultiSendCallOnly, true) is refused', P.anyCallGrant('base', [{ to: SMART, data: s65 }])?.label === 'setApprovalForAll(address,bool)');
  const trunc = safeMulti([msEntry(USDC, approve(UR_BASE).slice(0, 74))]);
  check('R2-1: a Safe batch whose only odd entry is a truncated approve(router) is not refused (held as before)', !P.anyCallGrant('base', [{ to: SMART, data: trunc }]) && O.approvalCalls(trunc).some((g) => g.malformed));
  const truncM3 = safeMulti([msEntry(USDC, '0x095ea7b3' + '0'.repeat(24) + lc(MC3).slice(2))]); // approve(Multicall3) without its amount word
  check('R2-1: a truncated approve naming Multicall3 in its unread bytes is refused', /truncated/.test(P.anyCallGrant('base', [{ to: SMART, data: truncM3 }])?.malformed ?? ''), js(O.approvalScan(truncM3)));
  let deepCall = enc('transfer', [getAddress(REAL), 1n]);
  deepCall = execute(MC3, deepCall);
  for (let i = 0; i < 4; i++) deepCall = execute(USDC, deepCall);
  check('R2-1: an execute nested too deep whose own target is Multicall3 is not refused for that target word', !P.anyCallGrant('base', [{ to: SMART, data: deepCall }]) && O.approvalCalls(deepCall).some((g) => /too deep/.test(g.malformed ?? '')), js(O.approvalScan(deepCall).map((g) => g.malformed)));
}
section('wave 6 R2-2: a revocation flag beside an amount or an allowed flag is no revocation');
{
  const t = (message) => ({ primaryType: 'X', domain: { name: 'X', chainId: 8453 }, message });
  check('R2-2: { spender: Multicall3, value: max, approved: false } is refused', P.anyCallTypedParty('base', t({ spender: MC3, value: (2n ** 256n - 1n).toString(), approved: false }))?.field === 'spender');
  check('R2-2: { spender: Multicall3, allowed: true, approved: false } is refused', P.anyCallTypedParty('base', t({ spender: MC3, allowed: true, approved: false }))?.field === 'spender');
  check('R2-2: an amount inside a child struct also counts: { operator: Multicall3, approved: false, details: { amount: 1 } } is refused', Boolean(P.anyCallTypedParty('base', t({ operator: MC3, approved: false, details: { amount: '1' } }))));
  check('R2-2: amount, allowance, wad and limit count as amounts (any case, leading underscore)', ['amount', 'Allowance', '_wad', 'limit'].every((k) => Boolean(P.anyCallTypedParty('base', t({ operator: MC3, approved: false, [k]: '0' })))));
  check('R2-2 control: { operator: Multicall3, approved: false, allowed: false, nonce, deadline } is still a revocation', !P.anyCallTypedParty('base', t({ operator: MC3, approved: false, allowed: false, nonce: '1', deadline: '2000000000' })));
  check('R2-2 control: the Compound, Morpho and BentoBox revocations (no amount) are still not refused', !P.anyCallTypedParty('base', t({ owner: FROM, manager: MC3, isAllowed: false, nonce: '0', expiry: '1' })) && !P.anyCallTypedParty('base', t({ authorizer: FROM, authorized: MC3, isAuthorized: false, nonce: '0', deadline: '1' })) && !P.anyCallTypedParty('base', t({ warning: 'x', user: FROM, masterContract: MC3, approved: false, nonce: '0' })));
  check('R2-2: legacy v1 with approved false and a value entry is refused', Boolean(P.anyCallTypedParty('base', [{ type: 'address', name: 'spender', value: MC3 }, { type: 'uint256', name: 'value', value: '1' }, { type: 'bool', name: 'approved', value: false }])));
}
section('wave 6 round 2 through the Firewall');
{
  const { proxyHarness } = await import('./fixtures/proxy-harness.mjs');
  const h = await proxyHarness('leeway-anycall-r2-');
  let A;
  try {
    A = await h.start('a');
    const xfers = Array.from({ length: 65 }, (_, i) => msEntry(USDC, enc('transfer', [getAddress(REAL), BigInt(i + 1)])));
    const r = await h.rpc(A.port, 'eth_sendTransaction', [{ from: h.sender, to: SMART, data: safeMulti(xfers), value: '0x0' }]);
    check('Firewall R2-1: a Safe batch of 65 transfers is held for the owner (-32040), not refused by the anyCall rule', r.error?.code === -32040 && !/make it call any contract/.test(r.error.message), js(r.error ?? r.result).slice(0, 300));
    const g = await h.rpc(A.port, 'eth_sendTransaction', [{ from: h.sender, to: SMART, data: safeMulti([...xfers.slice(0, 64), msEntry(USDC, approve(MC3))]), value: '0x0' }]);
    check('Firewall R2-1: the same batch with a 65th entry approving Multicall3 is refused (-32041)', g.error?.code === -32041 && /grants an allowance or operator right to Multicall3/.test(g.error.message), js(g.error ?? g.result).slice(0, 300));
    const D712 = [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
    const decoy = { types: { EIP712Domain: D712, Grant: [{ name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'approved', type: 'bool' }] }, primaryType: 'Grant', domain: { name: 'x', chainId: 84532, verifyingContract: NFT }, message: { spender: MC3, value: '1000', approved: false } };
    const d = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, decoy]);
    check('Firewall R2-2: typed data { spender: Multicall3, value, approved: false } is refused (-32041)', d.error?.code === -32041 && /as its spender/.test(d.error.message), js(d.error ?? d.result).slice(0, 300));
  } finally { await h.close(); }
}

fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exitCode = failed ? 1 : 0;
