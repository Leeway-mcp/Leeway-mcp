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
//   - R2-4: an ERC-721 position permit (spender, tokenId) is labelled "ERC-721 Permit", not "DAI Permit".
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
  const rv = [];
  for (const [form, make] of REVOKES) for (const x of ANYCALL) { const h = P.anyCallGrant(x.chain, [{ to: USDC, data: make(x.a) }]); if (h) rv.push([form, x.a, h.label]); }
  check(`control: the ${REVOKES.length} revocation forms to every anyCall address grant nothing and are not refused`, rv.length === 0, js(rv.slice(0, 2)));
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

fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exitCode = failed ? 1 : 0;
