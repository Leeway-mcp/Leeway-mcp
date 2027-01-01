import './webcrypto.mjs';
// Leeway Guard: EIP-7702 delegations, ERC-7710 / ERC-7715 requests and EIP-5792 batches. Offline, no browser, no
// dependencies.
//   1. inject.js in a VM with a fake page and wallet: eth_sendTransaction / eth_signTransaction with an
//      authorizationList, authorization-signing methods and permission requests are held for a verdict before the wallet
//      sees them; wallet_sendCalls carries atomicRequired and the capability names
//   2. background.js with a mocked RPC (fetch): a delegation is "Do not sign" unless every delegate is a known
//      implementation with code on the chain ("Review carefully", never "Looks safe"); sanctioned and look-alike delegates
//      are "Do not sign"; on an unsupported chain it is still checked; the pre-image as personal_sign is "Do not sign";
//      ERC-7710 delegations and 7702-shaped typed data are named; permission requests are at least "Review carefully";
//      batches: the worst call drives the verdict, atomicRequired false and paymasterService are noted, never trusted
// Usage: node test/eip7702.test.mjs
// Node 18 has no global WebCrypto (the browser has): give the test the same API from node:crypto
if (!globalThis.crypto?.subtle) { const { webcrypto } = await import("node:crypto"); Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true }); }
if (typeof globalThis.CustomEvent !== 'function') { class CustomEvent extends Event { #detail; constructor(type, init = {}) { super(type, init); this.#detail = init?.detail ?? null; } get detail() { return this.#detail; } } Object.defineProperty(globalThis, 'CustomEvent', { value: CustomEvent, writable: true, configurable: true }); } // Node 18 has no global CustomEvent (Node 19+ has)
import fs from 'node:fs';
import vm from 'node:vm';
import { SANCTIONS } from '../lib/sanctions-list.js';
import { decodeAuthorizationPreimage, KNOWN_DELEGATES } from '../lib/eip7702-core.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const FROM = '0x' + '1'.repeat(40);
const EOA = '0x2222222222222222222222222222222222222222';     // a plain wallet (no code)
const CLEAN = '0x' + '4'.repeat(40);
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const DRAINER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const METAMASK = '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b';
const ZERO = '0x' + '0'.repeat(40);
const LISTED = SANCTIONS.addresses[0];
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const transfer = (to, n = 5) => '0xa9059cbb' + pad(to) + num(n);
const approve = (to, n) => '0x095ea7b3' + pad(to) + num(n);
const MAX = 2n ** 256n - 1n;
// 0x05 || rlp([chainId, address, nonce]) for small values (chain id < 2^24, nonce < 128)
const rlpInt = (n) => { if (n === 0) return '80'; if (n < 0x80) return n.toString(16).padStart(2, '0'); const h = n.toString(16); const b = h.length % 2 ? '0' + h : h; return (0x80 + b.length / 2).toString(16) + b; };
const preimage = (chainId, address, nonce) => { const body = rlpInt(chainId) + '94' + address.slice(2).toLowerCase() + rlpInt(nonce); return '0x05' + (0xc0 + body.length / 2).toString(16) + body; };

check('fixture: the pre-image helper matches the core decoder (chain 8453, MetaMask delegate, nonce 3)', (() => { const d = decodeAuthorizationPreimage(preimage(8453, METAMASK, 3)); return d && d.chainId === 8453n && d.address === METAMASK && d.nonce === 3n; })());
check('the known delegate list names its source and date', Object.values(KNOWN_DELEGATES).length >= 1 && Object.values(KNOWN_DELEGATES).every((k) => k.source.startsWith('https://') && /^\d{4}-\d{2}-\d{2}$/.test(k.checked)));

/* ---------- 1. inject.js in a VM ---------- */
// window events of a fake page: dispatchEvent calls the listeners at once, as in a browser
const events = () => { const l = {}; return { addEventListener: (t, fn) => (l[t] ||= new Set()).add(fn), removeEventListener: (t, fn) => l[t]?.delete(fn), dispatchEvent: (e) => { for (const fn of [...(l[e.type] || [])]) fn(e); return true; } }; };
{
  const checks = [];
  let decision = 'reject';
  const sandbox = {
    location: { host: 'dapp.example' }, crypto: globalThis.crypto, MessageChannel, Symbol, Object, Array, Uint8Array, Map, Set, Promise, Error, JSON, structuredClone,
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, setInterval: () => 0, clearInterval: () => {},
    CustomEvent, MessageEvent, ...events(),
  };
  sandbox.window = sandbox;
  // the extension side (content.js runs first): take the port inject.js hands over at document_start, confirm it
  sandbox.addEventListener('leeway-guard:main', (ev) => {
    const port = ev.ports[0];
    port.onmessage = (e) => { if (e.data?.type === 'check') { checks.push(e.data.payload); port.postMessage({ id: e.data.id, decision }); } };
    port.postMessage({ type: 'ack' });
    sandbox.dispatchEvent(new CustomEvent('leeway-guard:ext', { detail: 'port' }));
  });
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL('../inject.js', import.meta.url), 'utf8'), sandbox);
  const walletSaw = [];
  sandbox.window.ethereum = { async request({ method }) { walletSaw.push(method); if (method === 'eth_chainId') return '0x2105'; if (method === 'eth_accounts') return [FROM]; return '0xok'; } };
  await new Promise((r) => setTimeout(r, 20));
  const call = (method, params) => sandbox.window.ethereum.request({ method, params }).then((v) => ({ ok: v }), (e) => ({ code: e.code }));
  const last = () => checks[checks.length - 1];
  let out = await call('eth_sendTransaction', [{ from: FROM, to: CLEAN, type: '0x4', authorizationList: [{ address: DRAINER, chainId: '0x2105', nonce: '0x0' }] }]);
  check('inject: eth_sendTransaction with an authorizationList is held for a verdict (the tx with its list and type reaches the check); Reject → 4001, the wallet never sees it', out.code === 4001 && last()?.kind === 'tx' && last().tx.authorizationList?.[0]?.address === DRAINER && last().tx.type === '0x4' && !walletSaw.includes('eth_sendTransaction'), JSON.stringify(last()));
  out = await call('eth_signTransaction', [{ from: FROM, to: CLEAN, authorizationList: [{ address: DRAINER }] }]);
  check('inject: eth_signTransaction is checked like a send', out.code === 4001 && last()?.kind === 'tx' && last().method === 'eth_signTransaction' && !walletSaw.includes('eth_signTransaction'));
  out = await call('wallet_signAuthorization', [{ contractAddress: DRAINER, chainId: 8453, nonce: 0 }]);
  check('inject: a wallet method that signs an authorization (wallet_signAuthorization) is checked as kind "authorization" with the delegate', out.code === 4001 && last()?.kind === 'authorization' && last().request.contractAddress === DRAINER && !walletSaw.includes('wallet_signAuthorization'), JSON.stringify(last()));
  // Z-E1: both fields reach the check as sent, so the background can see that they differ (viem signs contractAddress)
  out = await call('wallet_signAuthorization', [{ address: METAMASK, contractAddress: DRAINER, chainId: 8453, nonce: 0 }]);
  check('inject: an authorization request with both address and contractAddress passes both to the check, unchanged', out.code === 4001 && last()?.request.address === METAMASK && last().request.contractAddress === DRAINER, JSON.stringify(last()?.request));
  out = await call('wallet_requestExecutionPermissions', [{ chainId: '0x2105', to: CLEAN, permission: { type: 'native-token-allowance', data: {} }, rules: [] }]);
  check('inject: wallet_requestExecutionPermissions (ERC-7715) is checked as kind "permissions"', out.code === 4001 && last()?.kind === 'permissions' && last().request.to === CLEAN);
  out = await call('wallet_grantPermissions', [{ chainId: '0x2105', permissions: [] }]);
  check('inject: wallet_grantPermissions (older ERC-7715 name) too', out.code === 4001 && last()?.kind === 'permissions');
  out = await call('wallet_sendCalls', [{ version: '2.0.0', chainId: '0x2105', from: FROM, atomicRequired: false, calls: [{ to: CLEAN, value: '0x1', capabilities: { foo: {} } }], capabilities: { paymasterService: { url: 'https://pm.example/key' } } }]);
  check('inject: wallet_sendCalls carries atomicRequired: false and the capability names (never their values)', out.code === 4001 && last()?.kind === 'batch' && last().atomicRequired === false && last().atomic === false && last().capabilities.includes('paymasterService') && last().capabilities.includes('foo') && !JSON.stringify(last()).includes('pm.example'), JSON.stringify(last()));
  decision = 'continue';
  out = await call('eth_sendTransaction', [{ from: FROM, to: CLEAN, value: '0x1' }]);
  check('inject: Continue → the wallet gets the request', out.ok === '0xok' && walletSaw.includes('eth_sendTransaction'));
  const before = checks.length;
  out = await call('eth_getCode', [CLEAN, 'latest']);
  check('inject: reads are not held', out.ok === '0xok' && checks.length === before);
}

/* ---------- 2. background.js with a mocked RPC ---------- */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
let noCode = new Set([EOA]);
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.includes('publicnode.com')) return json(u.includes('gopluslabs') ? { code: 1, result: {} } : {});
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_simulateV1') {
    return ok(params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map((c) => {
      const d = String(c.input || c.data || '0x');
      const logs = d.startsWith('0x095ea7b3') ? [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from || FROM), '0x' + d.slice(10, 74)], data: '0x' + d.slice(74, 138), logIndex: '0x0' }] : [];
      return { status: '0x1', gasUsed: '0x5208', logs, returnData: '0x' + '0'.repeat(64) };
    }) })));
  }
  if (method === 'eth_getCode') return ok(noCode.has(String(params[0]).toLowerCase()) ? '0x' : '0x6080');
  if (method === 'eth_gasPrice') return ok('0x3b9aca00');
  if (method === 'eth_estimateGas') return ok('0x5208');
  return ok('0x');
};
const store = {};
let onMessage;
globalThis.chrome = {
  storage: { local: {
    get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
    set: async (o) => { Object.assign(store, structuredClone(o)); },
    remove: async (k) => { delete store[k]; },
  } },
  runtime: { id: 'guard-test', getURL: (p = '') => `chrome-extension://guard-test/${p}`, onMessage: { addListener: (f) => { onMessage = f; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));
const analyze = (payload) => send({ type: 'analyze', payload: { chainId: '0x2105', origin: 'https://dapp.example', from: FROM, ...payload } });
const tx7702 = (list, extra = {}) => analyze({ kind: 'tx', tx: { from: FROM, to: FROM, value: '0x0', type: '0x4', authorizationList: list, ...extra } });
const highs = (r) => (r.warnings || []).filter((w) => w.severity === 'high').map((w) => w.message);

let r = await tx7702([{ address: DRAINER, chainId: '0x2105', nonce: '0x0' }]);
check('tx: an authorizationList delegating to an unknown contract → Do not sign; "this lets 0x7a7a…7a7a … run code as your account"; method "EIP-7702 set-code transaction"', r.verdict === 'DO_NOT_SIGN' && /this lets 0x7a7a…7a7a \(not a delegate Leeway knows\) run code as your account 0x1111…1111/.test(highs(r)[0] || '') && r.method === 'EIP-7702 set-code transaction' && r.kind === 'delegation', `${r.verdict} · ${JSON.stringify(r.warnings)}`);
check('tx: the overlay lists the delegate, its chain id and nonce, and the summary says the account is handed over', (r.details || []).some((d) => d.includes(DRAINER) && /chain id 8453/.test(d) && /nonce 0/.test(d)) && /hands your account to the delegate/.test(r.summary || ''), JSON.stringify(r.details));
r = await analyze({ kind: 'tx', tx: { from: FROM, to: CLEAN, type: '0x4' } });
check('tx: type 0x4 without a list → Do not sign (the delegate cannot be named)', r.verdict === 'DO_NOT_SIGN' && highs(r).some((m) => /without a readable authorization list/.test(m)), r.verdict);
r = await tx7702([{ address: METAMASK, chainId: '0x2105', nonce: '0x0' }]);
check('tx: the known MetaMask delegator with code on the chain → Review carefully, never Looks safe, the implementation named', r.verdict === 'REVIEW' && (r.warnings || []).some((w) => /MetaMask EIP7702StatelessDeleGator.*is a known delegate implementation/.test(w.message)) && r.delegation?.known === true, `${r.verdict} · ${JSON.stringify(r.warnings)}`);
noCode = new Set([EOA, METAMASK]);
r = await tx7702([{ address: METAMASK, chainId: '0x2105', nonce: '0x0' }]);
check('tx: the known delegate address with no code on this chain → Do not sign ("not the known implementation here")', r.verdict === 'DO_NOT_SIGN' && highs(r).some((m) => /has no code on base/.test(m)), r.verdict);
noCode = new Set([EOA]);
r = await tx7702([{ address: METAMASK, chainId: '0x0', nonce: '0x0' }]);
check('tx: the known delegate for chain id 0 → Review carefully with a high "valid on every chain" warning', r.verdict === 'REVIEW' && highs(r).some((m) => /valid on every chain/.test(m)), r.verdict);
r = await tx7702([{ address: METAMASK, chainId: '0x2105', nonce: '0x0' }, { address: DRAINER, chainId: '0x2105', nonce: '0x0' }]);
check('tx: one known and one unknown delegate → Do not sign', r.verdict === 'DO_NOT_SIGN', r.verdict);
r = await tx7702([{ address: LISTED, chainId: '0x2105', nonce: '0x0' }]);
check('tx: a sanctioned delegate → Do not sign with the sanctions warning first', r.verdict === 'DO_NOT_SIGN' && /^Sanctioned address/.test(r.warnings[0].message) && r.sanctioned?.includes(LISTED), r.warnings?.[0]?.message);
// an address you used before, as if remembered on an earlier Continue (a decision message cannot name addresses: lib/sender.js, test/lists.test.mjs)
store.recipients = [{ address: (METAMASK.slice(0, 6) + '9'.repeat(32) + METAMASK.slice(-4)).toLowerCase(), lastUsed: Date.now(), count: 1 }];
r = await tx7702([{ address: METAMASK, chainId: '0x2105', nonce: '0x0' }]);
check('tx: a delegate that looks like an address you used before → Do not sign (look-alike), even a known implementation', r.verdict === 'DO_NOT_SIGN' && /Look-alike address/.test(r.warnings[0].message), `${r.verdict} · ${r.warnings?.[0]?.message}`);
await new Promise((res) => onMessage({ type: 'forget-recipients' }, { id: 'guard-test', url: 'chrome-extension://guard-test/popup.html' }, res)); // from the popup (lib/sender.js)
r = await tx7702([{ address: ZERO, chainId: '0x2105', nonce: '0x3' }]);
check('tx: address 0 (removing a delegation) → Review carefully, "removes the code delegated to your account"', r.verdict === 'REVIEW' && /removes the code delegated/.test(r.summary || ''), `${r.verdict} · ${r.summary}`);
r = await analyze({ kind: 'tx', chainId: '0x999', tx: { from: FROM, to: CLEAN, type: '0x4', authorizationList: [{ address: DRAINER, chainId: '0x999', nonce: '0x0' }] } });
check('tx: on a chain Guard does not support, a delegation is still checked (Do not sign), never "not supported"', r.verdict === 'DO_NOT_SIGN', r.verdict);
r = await tx7702([{ address: DRAINER, chainId: '0x2105', nonce: '0x0' }], { to: USDC, data: transfer(CLEAN) });
check('tx: a delegation plus a clean call → Do not sign; the call is still shown, noted as simulated without the delegation; nothing remembered', r.verdict === 'DO_NOT_SIGN' && (r.warnings || []).some((w) => /simulated without the delegation/.test(w.message)) && !r.counterparties, `${r.verdict} · ${JSON.stringify(r.counterparties)}`);
r = await tx7702([{ address: DRAINER, chainId: '0xa', nonce: '0x0' }]);
check('tx: an authorization for another chain is noted ("valid there")', (r.warnings || []).some((w) => /names another chain/.test(w.message)));
r = await analyze({ kind: 'tx', tx: { from: FROM, to: USDC, data: transfer(CLEAN), value: '0x0' } });
check('tx: a plain transfer without a list is unchanged (Looks safe)', r.verdict === 'SAFE_TO_SIGN', r.verdict);
r = await analyze({ kind: 'tx', tx: { from: FROM, to: USDC, data: transfer(CLEAN), value: '0x0', type: '0x2', authorizationList: [] } });
check('tx: an empty authorizationList on a type-2 transaction (some libraries send one) delegates nothing: unchanged', r.verdict === 'SAFE_TO_SIGN' && r.kind === 'tx', `${r.verdict} ${r.kind}`);

r = await analyze({ kind: 'message', method: 'personal_sign', message: preimage(8453, DRAINER, 0) });
check('message: personal_sign of the 7702 pre-image → Do not sign, the delegate named', r.verdict === 'DO_NOT_SIGN' && highs(r).some((m) => /authorization pre-image/.test(m)) && highs(r).some((m) => /this lets 0x7a7a…7a7a/.test(m)), `${r.verdict} · ${JSON.stringify(r.warnings)}`);
r = await analyze({ kind: 'message', method: 'personal_sign', message: preimage(8453, METAMASK, 0) });
check('message: … even for the known delegate (no site needs these bytes signed)', r.verdict === 'DO_NOT_SIGN', r.verdict);
r = await analyze({ kind: 'message', method: 'eth_sign', message: '0x' + 'ab'.repeat(32) });
check('message: eth_sign → Do not sign, the warning names EIP-7702 delegations', r.verdict === 'DO_NOT_SIGN' && /EIP-7702 delegation/.test(r.warnings[0].message));
r = await analyze({ kind: 'message', method: 'personal_sign', message: '0x' + Buffer.from('Welcome to the dapp').toString('hex') });
check('message: plain text personal_sign is unchanged (Looks safe)', r.verdict === 'SAFE_TO_SIGN', r.verdict);

r = await analyze({ kind: 'authorization', method: 'wallet_signAuthorization', request: { address: DRAINER, chainId: 8453, nonce: 0 } });
check('authorization method: an unknown delegate → Do not sign', r.verdict === 'DO_NOT_SIGN' && /EIP-7702 authorization$/.test(r.method), `${r.verdict} · ${r.method}`);
r = await analyze({ kind: 'authorization', method: 'wallet_signAuthorization', request: { address: METAMASK, chainId: 8453, nonce: 0 } });
check('authorization method: the known delegate → Review carefully', r.verdict === 'REVIEW', r.verdict);
r = await analyze({ kind: 'authorization', method: 'eth_signAuthorization', request: {} });
check('authorization method: nothing readable → Do not sign', r.verdict === 'DO_NOT_SIGN', r.verdict);

/* Z-E1: address and contractAddress both present and different (viem signs contractAddress ?? address) */
r = await analyze({ kind: 'authorization', method: 'wallet_signAuthorization', request: { address: METAMASK, contractAddress: DRAINER, chainId: 8453, nonce: 0 } });
check('authorization method: address = the known delegate, contractAddress = another → Do not sign (two delegates named, never "known")', r.verdict === 'DO_NOT_SIGN' && highs(r).some((m) => /two different delegates/.test(m)) && r.delegation?.known === false, `${r.verdict} · ${JSON.stringify(highs(r))}`);
r = await tx7702([{ address: METAMASK, contractAddress: DRAINER, chainId: '0x2105', nonce: '0x0' }]);
check('tx: an authorizationList entry with two different delegates → Do not sign', r.verdict === 'DO_NOT_SIGN' && highs(r).some((m) => /two different delegates/.test(m)), r.verdict);
r = await analyze({ kind: 'authorization', method: 'wallet_signAuthorization', request: { contractAddress: METAMASK, chainId: 8453, nonce: 0 } });
check('authorization method: only contractAddress, the known delegate → Review carefully (one field is used as given)', r.verdict === 'REVIEW', r.verdict);
r = await analyze({ kind: 'authorization', method: 'wallet_signAuthorization', request: { address: METAMASK, contractAddress: METAMASK.toUpperCase().replace('0X', '0x'), chainId: 8453, nonce: 0 } });
check('authorization method: both fields, the same address in another case → Review carefully (not a conflict)', r.verdict === 'REVIEW', r.verdict);
/* Z-E2: every tuple is judged, not only the first 16 */
const mm = (i) => ({ address: METAMASK, chainId: '0x2105', nonce: '0x' + i.toString(16) });
r = await tx7702([...Array.from({ length: 16 }, (_, i) => mm(i)), { address: DRAINER, chainId: '0x2105', nonce: '0x0' }]);
check('tx: 16 known tuples then an unknown delegate (17th) → Do not sign, the 17th delegate screened too', r.verdict === 'DO_NOT_SIGN' && r.delegation?.delegates?.includes(DRAINER) && r.delegation?.known === false, `${r.verdict} · ${JSON.stringify(r.delegation)}`);
r = await tx7702(Array.from({ length: 17 }, (_, i) => mm(i)));
check('tx: 17 tuples, all the known delegate → Do not sign (more than Guard lists)', r.verdict === 'DO_NOT_SIGN' && highs(r).some((m) => /17 authorizations in one request/.test(m)), `${r.verdict} · ${JSON.stringify(highs(r))}`);
r = await tx7702([...Array.from({ length: 16 }, (_, i) => mm(i)), { address: METAMASK, chainId: '0x0', nonce: '0x20' }]);
check('tx: chain id 0 in the 17th tuple → the "valid on every chain" warning', highs(r).some((m) => /valid on every chain/.test(m)) && r.verdict === 'DO_NOT_SIGN', r.verdict);
r = await tx7702([...Array.from({ length: 20 }, (_, i) => mm(i)), { address: LISTED, chainId: '0x2105', nonce: '0x0' }]);
check('tx: a sanctioned delegate in the 21st tuple → screened, Do not sign', r.verdict === 'DO_NOT_SIGN' && r.sanctioned?.includes(LISTED), `${r.verdict} · ${JSON.stringify(r.sanctioned)}`);

const typed = (primaryType, message) => ({ domain: { name: 'DelegationManager', chainId: 8453, verifyingContract: CLEAN }, primaryType, types: {}, message });
r = await analyze({ kind: 'typed', typed: typed('Delegation', { delegate: DRAINER, delegator: FROM, authority: '0x' + 'ff'.repeat(32), caveats: [], salt: '1' }) });
check('typed: an ERC-7710 Delegation without caveats → Do not sign, "without any limit"', r.verdict === 'DO_NOT_SIGN' && /ERC-7710 delegation/.test(r.warnings[0].message) && /without any limit/.test(r.warnings[0].message) && /^Delegation \(ERC-7710\)/.test(r.method), `${r.verdict} · ${r.method} · ${r.warnings?.[0]?.message}`);
r = await analyze({ kind: 'typed', typed: typed('Delegation', { delegate: DRAINER, delegator: FROM, authority: '0x' + 'ff'.repeat(32), caveats: [{ enforcer: CLEAN, terms: '0x' }], salt: '1' }) });
check('typed: an ERC-7710 Delegation with caveats → Review carefully (caveats not read)', r.verdict === 'REVIEW' && /1 caveat/.test(r.warnings[0].message), r.verdict);
r = await analyze({ kind: 'typed', typed: typed('Delegation', { delegate: LISTED, delegator: FROM, authority: '0x' + 'ff'.repeat(32), caveats: [{ enforcer: CLEAN, terms: '0x' }], salt: '1' }) });
check('typed: a delegation to a sanctioned address → Do not sign', r.verdict === 'DO_NOT_SIGN' && r.sanctioned?.includes(LISTED), r.verdict);
r = await analyze({ kind: 'typed', typed: typed('Authorization', { chainId: 8453, address: DRAINER, nonce: 0 }) });
check('typed: typed data shaped like an EIP-7702 authorization → Review carefully with that explanation', r.verdict === 'REVIEW' && /shaped like an EIP-7702 authorization/.test(r.warnings[0].message), r.verdict);
r = await analyze({ kind: 'typed', typed: typed('Authorization', { chainId: 8453, address: METAMASK, contractAddress: DRAINER, nonce: 0 }) });
check('typed: 7702-shaped typed data with two different delegates → Do not sign', r.verdict === 'DO_NOT_SIGN' && /two different delegates/.test(r.warnings[0].message), `${r.verdict} · ${r.warnings?.[0]?.message}`);

r = await analyze({ kind: 'permissions', request: { chainId: '0x2105', to: CLEAN, permission: { type: 'erc20-token-allowance', data: {} }, rules: [{ type: 'expiry', data: { timestamp: 1893456000 } }] } });
check('permissions: an ERC-7715 request with a key and an expiry → Review carefully (never Looks safe), the type, key and date listed', r.verdict === 'REVIEW' && (r.details || []).some((d) => /erc20-token-allowance → 0x4444…4444 · until 2030-01-01/.test(d)), `${r.verdict} · ${JSON.stringify(r.details)}`);
r = await analyze({ kind: 'permissions', request: { chainId: '0x2105', permission: { type: 'native-token-allowance', data: {} } } });
check('permissions: no key named → Do not sign; no expiry noted', r.verdict === 'DO_NOT_SIGN' && (r.warnings || []).some((w) => /no expiry/.test(w.message)), r.verdict);
r = await analyze({ kind: 'permissions', request: { chainId: '0x2105', to: LISTED, permission: { type: 'native-token-allowance', data: {} }, rules: [] } });
check('permissions: a sanctioned key → Do not sign', r.verdict === 'DO_NOT_SIGN' && r.sanctioned?.includes(LISTED), r.verdict);

const batch = (calls, extra = {}) => analyze({ kind: 'batch', calls, atomic: true, atomicRequired: true, capabilities: [], ...extra });
r = await batch([{ to: USDC, data: transfer(CLEAN) }, { to: USDC, data: transfer(EOA) }]);
check('batch: two clean transfers → Looks safe, "· atomic"', r.verdict === 'SAFE_TO_SIGN' && /· atomic$/.test(r.method), `${r.verdict} · ${r.method}`);
r = await batch([{ to: USDC, data: transfer(CLEAN) }, { to: USDC, data: approve(EOA, MAX) }, { to: USDC, data: transfer(CLEAN) }]);
check('batch: the worst call drives the verdict (an unlimited approve to a plain wallet in the middle → Do not sign, call 2 marked)', r.verdict === 'DO_NOT_SIGN' && r.calls?.[1]?.verdict === 'DO_NOT_SIGN' && r.calls[0].verdict === 'SAFE_TO_SIGN', `${r.verdict} · ${JSON.stringify(r.calls?.map((c) => c.verdict))}`);
r = await batch([{ to: USDC, data: transfer(CLEAN) }], { atomic: false, atomicRequired: false });
check('batch: atomicRequired false → a "not atomic" warning (the wallet may stop half way), no "· atomic"', (r.warnings || []).some((w) => /not atomic \(atomicRequired: false\)/.test(w.message)) && !/atomic$/.test(r.method), `${r.method} · ${JSON.stringify(r.warnings)}`);
r = await batch([{ to: USDC, data: transfer(CLEAN) }], { capabilities: ['paymasterService', 'auxiliaryFunds'] });
check('batch: paymasterService is an information line only (verdict and numbers unchanged); other capabilities listed as not checked', r.verdict === 'SAFE_TO_SIGN' && (r.warnings || []).some((w) => w.severity === 'info' && /gas sponsor \(paymasterService\): Guard does not use it/.test(w.message)) && (r.warnings || []).some((w) => /capabilities Guard does not check: auxiliaryFunds/.test(w.message)), `${r.verdict} · ${JSON.stringify(r.warnings)}`);
r = await batch([{ to: USDC, data: transfer(CLEAN) }, { to: FROM, data: '0xdeadbeef' }]);
check('batch: calldata to your own account (its delegated code) → Review carefully, call 2 noted', r.verdict === 'REVIEW' && /calls your own account/.test(r.calls?.[1]?.note || ''), `${r.verdict} · ${r.calls?.[1]?.note}`);
r = await batch(Array.from({ length: 26 }, () => ({ to: USDC, data: transfer(CLEAN) })));
check('batch: 26 calls → Review carefully (too many to check one by one)', r.verdict === 'REVIEW', r.verdict);

/* ---------- 3. the overlay knows the new kinds ---------- */
{
  const content = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  check('content.js: loading lines for delegations and permission requests', /authorization: 'Reading the delegation'/.test(content) && /permissions: 'Reading the permission request'/.test(content));
}

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} EIP-7702 / EIP-5792 Guard checks passed`);
process.exit(failed ? 1 : 0);
