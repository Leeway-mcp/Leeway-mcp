import './webcrypto.mjs';
// Leeway Guard 0.4.1: revokes and wrapped calls (review 1.0.1, P3-6). Offline, no browser, no dependencies.
//   1. lib/wrappers.js: the inner calls of Multicall3 (aggregate, tryAggregate, aggregate3, aggregate3Value, ...),
//      Safe execTransaction and Safe multiSend; nesting; the depth and count bounds; malformed calldata never throws
//   2. lib/calls.js: approve(x, 0), Permit2 approve(…, 0) and lockdown are calm revokes; increaseAllowance /
//      decreaseAllowance are judged like approve
//   3. background.js with a mocked RPC (fetch): the worst inner call drives the verdict, a sanctioned recipient inside a
//      nested Multicall3 is Do not sign, a Safe execTransaction wrapping an unlimited approve is Review carefully,
//      anything that cannot be decoded within the bounds is never "Looks safe", the popup history names the wrapper
// Usage: node test/wrapped.test.mjs
import fs from 'node:fs';
import { innerCalls, wrapperName, WRAPPERS, MULTISEND_CALL_ONLY, MULTISEND_150, MULTICALL3, MAX_DEPTH, MAX_INNER } from '../lib/wrappers.js';
import { decodeCall, assessCall } from '../lib/calls.js';
import { SANCTIONS } from '../lib/sanctions-list.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------- fixtures ---------- */
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const hex = (h) => h.replace(/^0x/, '');
const bytes = (h) => { const x = hex(h); return num(x.length / 2) + x.padEnd(Math.ceil(x.length / 64) * 64, '0'); };
const words = (h) => hex(h).length / 2;
/** a dynamic tuple array: count, offsets (relative to the first offset word), then the tuples */
const tupleArray = (tuples) => {
  let off = tuples.length * 32;
  const heads = tuples.map((t) => { const o = num(off); off += words(t); return o; });
  return num(tuples.length) + heads.join('') + tuples.join('');
};
const aggregate3 = (calls) => '0x82ad56cb' + num(0x20) + tupleArray(calls.map((c) => pad(c.to) + num(c.allowFailure ? 1 : 0) + num(0x60) + bytes(c.data)));
const aggregate = (calls) => '0x252dba42' + num(0x20) + tupleArray(calls.map((c) => pad(c.to) + num(0x40) + bytes(c.data)));
const tryAggregate = (calls) => '0xbce38bd7' + num(0) + num(0x40) + tupleArray(calls.map((c) => pad(c.to) + num(0x40) + bytes(c.data)));
const aggregate3Value = (calls) => '0x174dea71' + num(0x20) + tupleArray(calls.map((c) => pad(c.to) + num(0) + num(c.value ?? 0) + num(0x80) + bytes(c.data)));
const execTransaction = ({ to, value = 0, data = '0x', op = 0 }) => {
  const d = bytes(data);
  return '0x6a761202' + pad(to) + num(value) + num(0x140) + num(op) + num(0) + num(0) + num(0) + pad(ZERO) + pad(ZERO) + num(0x140 + words(d)) + d + bytes('0x' + 'ab'.repeat(65));
};
const multiSend = (entries) => '0x8d80ff0a' + num(0x20) + bytes('0x' + entries.map((e) => (e.op ?? 0).toString(16).padStart(2, '0') + hex(e.to) + num(e.value ?? 0) + num(words(e.data)) + hex(e.data)).join(''));

const ZERO = '0x' + '0'.repeat(40);
const FROM = '0x' + '1'.repeat(40);
const EOA = '0x2222222222222222222222222222222222222222';     // a plain wallet (the RPC mock answers no code)
const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';  // a contract
const CLEAN = '0x' + '4'.repeat(40);
const LISTED = SANCTIONS.addresses[0];
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const MC3 = '0xca11bde05977b3631167028862be2a173976ca11';
const SAFE = '0x' + '5'.repeat(40);
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const MSCO = [...MULTISEND_CALL_ONLY][0];
const transfer = (to, n = 5) => '0xa9059cbb' + pad(to) + num(n);
const approve = (to, n) => '0x095ea7b3' + pad(to) + num(n);
const MAX = 2n ** 256n - 1n;

/* ---------- 0. selectors: keccak-256 of the signatures ---------- */
const keccakSelector = (sig) => {
  const RC = [1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
  const R = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
  const M = (1n << 64n) - 1n, rot = (x, n) => (n ? ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M : x);
  const msg = [...Buffer.from(sig, 'utf8'), 1];
  while (msg.length % 136) msg.push(0);
  msg[msg.length - 1] |= 0x80;
  const s = Array.from({ length: 5 }, () => Array(5).fill(0n));
  for (let o = 0; o < msg.length; o += 136) {
    for (let i = 0; i < 17; i++) { let v = 0n; for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(msg[o + i * 8 + b]); s[i % 5][Math.floor(i / 5)] ^= v; }
    for (let r = 0; r < 24; r++) {
      const C = [0, 1, 2, 3, 4].map((x) => s[x][0] ^ s[x][1] ^ s[x][2] ^ s[x][3] ^ s[x][4]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x][y] ^= C[(x + 4) % 5] ^ rot(C[(x + 1) % 5], 1);
      const B = Array.from({ length: 5 }, () => Array(5).fill(0n));
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y][(2 * x + 3 * y) % 5] = rot(s[x][y], R[x][y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x][y] = B[x][y] ^ (~B[(x + 1) % 5][y] & M & B[(x + 2) % 5][y]);
      s[0][0] ^= RC[r];
    }
  }
  let v = s[0][0], out = '';
  for (let b = 0; b < 4; b++) { out += Number(v & 0xffn).toString(16).padStart(2, '0'); v >>= 8n; }
  return '0x' + out;
};
const SIGS = {
  '0x82ad56cb': 'aggregate3((address,bool,bytes)[])', '0x252dba42': 'aggregate((address,bytes)[])', '0xbce38bd7': 'tryAggregate(bool,(address,bytes)[])',
  '0x174dea71': 'aggregate3Value((address,bool,uint256,bytes)[])', '0xc3077fa9': 'blockAndAggregate((address,bytes)[])', '0x399542e9': 'tryBlockAndAggregate(bool,(address,bytes)[])',
  '0x6a761202': 'execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)', '0x8d80ff0a': 'multiSend(bytes)',
  '0x39509351': 'increaseAllowance(address,uint256)', '0xa457c2d7': 'decreaseAllowance(address,uint256)', '0x87517c45': 'approve(address,address,uint160,uint48)', '0xcc53287f': 'lockdown((address,address)[])',
};
check('keccak helper: transfer(address,uint256) → 0xa9059cbb', keccakSelector('transfer(address,uint256)') === '0xa9059cbb');
const wrong = Object.entries(SIGS).filter(([sel, sig]) => keccakSelector(sig) !== sel);
check(`every wrapper and allowance selector is keccak-256 of its signature (${Object.keys(SIGS).length})`, wrong.length === 0 && Object.keys(WRAPPERS).every((s) => s in SIGS), wrong.map(([s]) => s).join());
{
  const core = fs.readFileSync(new URL('../lib/onchain.js', import.meta.url), 'utf8');
  const line = core.split('\n').find((l) => l.startsWith('const MULTISEND_CALL_ONLY'));
  check('MultiSendCallOnly set is the core\'s (lib/onchain.js)', line && [...MULTISEND_CALL_ONLY].every((a) => line.includes(a)) && (line.match(/0x[0-9a-f]{40}/g) || []).length === MULTISEND_CALL_ONLY.size);
}

/* ---------- 1. lib/wrappers.js ---------- */
check('not a wrapper → null (plain transfer, plain native send, unknown selector)', innerCalls({ to: USDC, data: transfer(EOA) }) === null && innerCalls({ to: EOA, data: '0x' }) === null && innerCalls({ to: EOA, data: '0xdeadbeef' }) === null);
let u = innerCalls({ to: MC3, data: aggregate3([{ to: USDC, data: transfer(EOA, 7) }, { to: USDC, data: approve(ROUTER, MAX), allowFailure: true }]) });
check('aggregate3: two inner calls in order, refs 1 and 2, depth 1, nothing left out', u?.name === 'Multicall3 aggregate3' && u.count === 2 && u.calls.length === 2 && u.calls[0].ref === '1' && u.calls[1].ref === '2' && u.calls[0].to === USDC && u.calls[0].data === transfer(EOA, 7) && u.calls[1].data === approve(ROUTER, MAX) && u.calls[0].depth === 1 && u.problems.length === 0, JSON.stringify(u?.problems));
check('aggregate, tryAggregate, aggregate3Value decode the same calls (aggregate3Value carries the value)', (() => {
  const a = innerCalls({ to: MC3, data: aggregate([{ to: USDC, data: transfer(EOA) }]) });
  const t = innerCalls({ to: MC3, data: tryAggregate([{ to: USDC, data: transfer(EOA) }, { to: EOA, data: '0x' }]) });
  const v = innerCalls({ to: MC3, data: aggregate3Value([{ to: EOA, data: '0x', value: 10n ** 18n }]) });
  return a.calls[0].data === transfer(EOA) && a.problems.length === 0 && t.count === 2 && t.calls[1].data === '0x' && t.problems.length === 0 && v.calls[0].value === 10n ** 18n && v.calls[0].to === EOA && v.problems.length === 0;
})());
u = innerCalls({ to: SAFE, data: execTransaction({ to: USDC, data: approve(ROUTER, MAX) }) });
check('Safe execTransaction: one inner call (an unlimited approve), a plain call, not a delegatecall', u?.name === 'Safe execTransaction' && u.count === 1 && u.calls[0].to === USDC && u.calls[0].data === approve(ROUTER, MAX) && !u.calls[0].delegate && u.problems.length === 0);
u = innerCalls({ to: SAFE, data: execTransaction({ to: MULTISEND_150, op: 1, data: multiSend([{ to: USDC, data: transfer(CLEAN) }, { to: ZERO, data: '0x0d582f13' + pad(CLEAN) + num(1) }]) }) });
check('Safe execTransaction → delegatecall into MultiSendCallOnly 1.5.0 → its entries (refs 1.1, 1.2); a 0x0 entry is the Safe itself', u.calls.length === 3 && u.calls[0].delegate && u.calls[0].multisendCallOnly && u.calls[0].wrapper === 'Safe multiSend' && u.calls[0].count === 2 && u.calls[1].ref === '1.1' && u.calls[1].to === USDC && u.calls[2].to === SAFE && u.calls[2].self === true && u.problems.length === 0, JSON.stringify(u.calls.map((c) => [c.ref, c.to.slice(0, 6), c.self, c.delegate])));
// I2: only the 1.5.0 deployment maps to = 0x0 to the Safe; 1.3.0 / 1.4.1 send that entry to address(0)
u = innerCalls({ to: SAFE, data: execTransaction({ to: MSCO, op: 1, data: multiSend([{ to: ZERO, data: '0x0d582f13' + pad(CLEAN) + num(1) }]) }) });
check('I2: a 0x0 multiSend entry through MultiSendCallOnly 1.3.0 is address(0), not the Safe (no self flag)', MSCO !== MULTISEND_150 && u.calls[1].to === ZERO && !u.calls[1].self && u.calls[1].runsAs === SAFE, `${u.calls[1].to} self=${u.calls[1].self}`);
u = innerCalls({ to: SAFE, data: execTransaction({ to: CLEAN, op: 1, data: transfer(EOA) }) });
check('Safe execTransaction delegatecall to another contract is flagged (delegate, not MultiSendCallOnly)', u.calls[0].delegate === true && u.calls[0].multisendCallOnly === false);
const nested = aggregate3([{ to: USDC, data: transfer(CLEAN) }, { to: MC3, data: aggregate3([{ to: USDC, data: transfer(LISTED) }]) }]);
u = innerCalls({ to: MC3, data: nested });
check('nested Multicall3: the inner wrapper and its own call (ref 2.1, depth 2)', u.calls.length === 3 && u.calls[1].wrapper === 'Multicall3 aggregate3' && u.calls[1].count === 1 && u.calls[2].ref === '2.1' && u.calls[2].depth === 2 && u.calls[2].data === transfer(LISTED) && u.problems.length === 0);
const nest = (n) => { let d = transfer(EOA); for (let i = 0; i < n; i++) d = aggregate3([{ to: i ? MC3 : USDC, data: d }]); return d; };
u = innerCalls({ to: MC3, data: nest(MAX_DEPTH) });
check(`depth bound: ${MAX_DEPTH} levels of wrappers decode completely`, u.problems.length === 0 && u.calls.at(-1).data === transfer(EOA) && u.calls.at(-1).depth === MAX_DEPTH);
u = innerCalls({ to: MC3, data: nest(MAX_DEPTH + 1) });
check(`depth bound: ${MAX_DEPTH + 1} levels → a problem ("nested deeper than ${MAX_DEPTH} levels"), the deepest call is not decoded`, u.problems.length === 1 && /nested deeper than 3 levels/.test(u.problems[0]) && !u.calls.some((c) => c.data === transfer(EOA)), u.problems[0]);
const many = aggregate3(Array.from({ length: MAX_INNER + 5 }, (_, i) => ({ to: USDC, data: transfer(EOA, i + 1) })));
u = innerCalls({ to: MC3, data: many });
check(`count bound: ${MAX_INNER + 5} inner calls → ${MAX_INNER} decoded, a problem names the 5 left out`, u.calls.length === MAX_INNER && u.count === MAX_INNER && u.problems.length === 1 && /more than 25 inner calls in this request, 5 not checked/.test(u.problems[0]), u.problems[0]);
{
  const budget = { left: MAX_INNER };
  const a = innerCalls({ to: MC3, data: aggregate3(Array.from({ length: 20 }, () => ({ to: USDC, data: transfer(EOA) }))) }, budget);
  const b = innerCalls({ to: MC3, data: aggregate3(Array.from({ length: 10 }, () => ({ to: USDC, data: transfer(EOA) }))) }, budget);
  check('count bound: the budget is shared by every wrapper of one request (20 + 5 of 10)', a.calls.length === 20 && a.problems.length === 0 && b.calls.length === 5 && b.problems.length === 1 && budget.left === 0);
}
const good = aggregate3([{ to: USDC, data: transfer(EOA) }]);
const MALFORMED = {
  'truncated calldata': good.slice(0, good.length - 70),
  'array offset past the end': '0x82ad56cb' + num(0x2000) + num(1),
  'array length larger than the calldata': '0x82ad56cb' + num(0x20) + num(2n ** 40n),
  'bytes length past the end': '0x82ad56cb' + num(0x20) + num(1) + num(0x20) + pad(USDC) + num(0) + num(0x60) + num(0xffff) + 'aa'.repeat(4),
  'address with dirty upper bits': '0x82ad56cb' + num(0x20) + num(1) + num(0x20) + 'ff' + pad(USDC).slice(2) + num(0) + num(0x60) + bytes('0x'),
  'a bool that is 2': '0x82ad56cb' + num(0x20) + num(1) + num(0x20) + pad(USDC) + num(2) + num(0x60) + bytes('0x'),
  'odd-length hex': good + 'a',
  'not hex': '0x82ad56cb' + 'zz'.repeat(64),
  'a Safe operation that is 2': execTransaction({ to: USDC, data: transfer(EOA), op: 2 }),
  'a Safe call with truncated signatures': execTransaction({ to: USDC, data: transfer(EOA) }).slice(0, -64),
  'a multiSend entry cut short': '0x8d80ff0a' + num(0x20) + bytes('0x00' + hex(USDC) + num(0) + num(68)),
  'a multiSend entry with operation 7': multiSend([{ op: 7, to: USDC, data: transfer(EOA) }]),
};
const malformedBad = [];
for (const [name, data] of Object.entries(MALFORMED)) {
  let r = null, threw = null;
  try { r = innerCalls({ to: MC3, data }); } catch (e) { threw = e; }
  if (threw || !r || r.problems.length !== 1 || r.calls.length !== 0) malformedBad.push(`${name}: ${threw?.message ?? JSON.stringify(r?.problems)}`);
}
check(`malformed calldata (${Object.keys(MALFORMED).length} cases) → one problem each, no inner call, never a throw`, malformedBad.length === 0, malformedBad.join(' | '));
{
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed; };
  let threw = 0, silent = 0;
  for (let i = 0; i < 400; i++) {
    const sel = Object.keys(WRAPPERS)[i % Object.keys(WRAPPERS).length];
    const len = rnd() % 700;
    let body = '';
    for (let k = 0; k < len; k++) body += (rnd() % 7 === 0 ? 0 : rnd() % 256).toString(16).padStart(2, '0');
    try { const r = innerCalls({ to: MC3, data: sel + body }); if (!r.problems.length && !r.calls.length && r.count !== 0) silent++; } catch { threw++; }
  }
  check('400 random calldata blobs behind every wrapper selector: never a throw', threw === 0 && silent === 0, `threw ${threw}`);
}
check('wrapperName: the name for a wrapper selector, null otherwise', wrapperName(nested) === 'Multicall3 aggregate3' && wrapperName(execTransaction({ to: USDC })) === 'Safe execTransaction' && wrapperName(transfer(EOA)) === null);

/* ---------- 2. revokes and allowance changes (lib/calls.js) ---------- */
let a = assessCall(decodeCall({ to: USDC, data: approve(EOA, 0) }), { symbol: 'USDC', decimals: 6, isContract: false, nft: false });
check('approve(plain wallet, 0) → a revoke: "revoke the USDC allowance of 0x2222…2222", Looks safe, one revoke row, no warning', a.verdict === 'SAFE_TO_SIGN' && a.label === 'revoke the USDC allowance of 0x2222…2222' && a.revokes?.length === 1 && a.revokes[0].spender === EOA && a.revokes[0].token === USDC && !a.revokes[0].via && a.warnings.length === 0, a.label);
const p2 = (spender, amount) => ({ to: PERMIT2, data: '0x87517c45' + pad(USDC) + pad(spender) + num(amount) + num(0) });
a = assessCall(decodeCall(p2(EOA, 0)), { symbol: 'USDC', decimals: 6 });
check('Permit2 approve(USDC, spender, 0, …) → "revoke the Permit2 USDC allowance of 0x2222…2222", a revoke row via Permit2', decodeCall(p2(EOA, 0)).kind === 'permit2Approve' && a.verdict === 'SAFE_TO_SIGN' && a.label === 'revoke the Permit2 USDC allowance of 0x2222…2222' && a.revokes[0].via === 'Permit2' && a.revokes[0].token === USDC, a.label);
a = assessCall(decodeCall(p2(EOA, 2n ** 160n - 1n)), { symbol: 'USDC', decimals: 6, isContract: false });
check('Permit2 approve of the uint160 maximum to a plain wallet → Do not sign', a.verdict === 'DO_NOT_SIGN' && /approve unlimited USDC via Permit2/.test(a.label), a.label);
a = assessCall(decodeCall(p2(ROUTER, 2n ** 160n - 1n)), { symbol: 'USDC', decimals: 6, isContract: true });
check('Permit2 approve of the maximum to a contract → Review carefully (unlimited allowance)', a.verdict === 'REVIEW' && a.note === 'unlimited allowance');
const lockdown = { to: PERMIT2, data: '0xcc53287f' + num(0x20) + num(2) + pad(USDC) + pad(EOA) + pad(CLEAN) + pad(ROUTER) };
a = assessCall(decodeCall(lockdown), { symbols: ['USDC', null] });
check('Permit2 lockdown of 2 pairs → "revoke 2 Permit2 allowances (lockdown)", two revoke rows', a.verdict === 'SAFE_TO_SIGN' && a.label === 'revoke 2 Permit2 allowances (lockdown)' && a.revokes.length === 2 && a.revokes[1].spender === ROUTER && a.revokes[0].symbol === 'USDC', a.label);
check('lockdown with a broken array → a plain call, not a revoke', decodeCall({ to: PERMIT2, data: '0xcc53287f' + num(0x20) + num(5) + pad(USDC) }).kind === 'call');
a = assessCall(decodeCall({ to: USDC, data: '0x39509351' + pad(EOA) + num(5_000_000) }), { symbol: 'USDC', decimals: 6, isContract: false });
check('increaseAllowance(plain wallet, 5 USDC) → Do not sign, like approve', a.verdict === 'DO_NOT_SIGN' && a.label === 'raise the USDC allowance of 0x2222…2222 by 5', a.label);
a = assessCall(decodeCall({ to: USDC, data: '0x39509351' + pad(EOA) + num(0) }), { symbol: 'USDC', decimals: 6, isContract: false });
check('increaseAllowance(x, 0) → unchanged, Looks safe, not shown as a revoke', a.verdict === 'SAFE_TO_SIGN' && /unchanged/.test(a.label) && !a.revokes, a.label);
a = assessCall(decodeCall({ to: USDC, data: '0xa457c2d7' + pad(EOA) + num(1_000_000) }), { symbol: 'USDC', decimals: 6, isContract: false });
check('decreaseAllowance(plain wallet, 1 USDC) → "lower the USDC allowance of 0x2222…2222 by 1", Looks safe', a.verdict === 'SAFE_TO_SIGN' && a.label === 'lower the USDC allowance of 0x2222…2222 by 1', a.label);

/* ---------- 3. background.js with a mocked RPC ---------- */
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const T_PERMIT2_APPROVAL = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
// per-test hook: `logsFor(call)` replaces the mock's logs for a call
let logsFor = null;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
let rpcDown = false;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.includes('publicnode.com')) return json(u.includes('gopluslabs') ? { code: 1, result: {} } : {});
  if (rpcDown) throw new TypeError('Failed to fetch');
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_simulateV1') {
    // every call succeeds; an ERC-20 approve emits its Approval event (amount included), so a revoke shows amount 0
    return ok(params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map((c) => {
      const d = String(c.input || c.data || '0x');
      // a Permit2 approve emits Permit2's Approval(owner, token, spender, amount, expiration) from whatever was called
      const logs = logsFor ? logsFor(c) : d.startsWith('0x095ea7b3') ? [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from || FROM), '0x' + d.slice(10, 74)], data: '0x' + d.slice(74, 138), logIndex: '0x0' }]
        : d.startsWith('0x87517c45') ? [{ address: c.to, topics: [T_PERMIT2_APPROVAL, '0x' + pad(c.from || FROM), '0x' + d.slice(10, 74), '0x' + d.slice(74, 138)], data: '0x' + d.slice(138, 202) + d.slice(202, 266), logIndex: '0x0' }] : [];
      return { status: '0x1', gasUsed: '0x5208', logs, returnData: '0x' + '0'.repeat(64) };
    }) })));
  }
  if (method === 'eth_getCode') return ok(String(params[0]).toLowerCase() === EOA ? '0x' : '0x6080');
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
  runtime: { onMessage: { addListener: (f) => { onMessage = f; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));
const tx = (to, data) => send({ type: 'analyze', payload: { kind: 'tx', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, tx: { from: FROM, to, data, value: '0x0' } } });
const INCOMPLETE = 'Could not decode all inner calls · review carefully';

let r = await tx(USDC, transfer(CLEAN));
check('baseline: a plain transfer with the mocked RPC → Looks safe, no inner calls', r.verdict === 'SAFE_TO_SIGN' && !r.calls, `${r.verdict} ${JSON.stringify(r.warnings)}`);
r = await tx(USDC, approve(EOA, 0));
check('revoke card: approve(plain wallet, 0) → Looks safe, one calm revoke row, no red approval row, no high warning', r.verdict === 'SAFE_TO_SIGN' && r.revokes?.length === 1 && r.revokes[0].spender === EOA && !(r.approvals || []).some((x) => x.spender === EOA) && !r.warnings.some((w) => w.severity === 'high'), `${r.verdict} · ${JSON.stringify(r.approvals)} · ${JSON.stringify(r.warnings)}`);
r = await tx(PERMIT2, p2(EOA, 0).data);
check('revoke card: Permit2 approve(…, 0) → Looks safe with a revoke row via Permit2', r.verdict === 'SAFE_TO_SIGN' && r.revokes?.[0]?.via === 'Permit2', r.verdict);

r = await tx(MC3, aggregate3([{ to: USDC, data: transfer(CLEAN) }, { to: USDC, data: transfer(EOA) }]));
check('aggregate3 of two clean transfers → Looks safe, inner rows 1 and 2, method "Multicall3 aggregate3 · 2 inner calls"', r.verdict === 'SAFE_TO_SIGN' && r.calls?.length === 2 && r.calls.every((c) => c.inner) && r.calls[1].ref === '2' && r.calls[0].label === 'transfer 0.000005 USDC to 0x4444…4444' && r.method === 'Multicall3 aggregate3 · 2 inner calls', `${r.verdict} · ${r.method}`);
check('popup history: the last check names the wrapper and its inner calls', store.history?.[0]?.method === 'Multicall3 aggregate3 · 2 inner calls', store.history?.[0]?.method);

r = await tx(MC3, nested);
const hit = r.calls?.find((c) => c.ref === '2.1');
check('nested Multicall3 with a sanctioned inner recipient → Do not sign; inner call 2.1 marked "names a sanctioned address"; the clean call 1 is not', r.verdict === 'DO_NOT_SIGN' && r.sanctioned?.includes(LISTED) && hit?.verdict === 'DO_NOT_SIGN' && hit.note === 'names a sanctioned address' && r.calls[0].verdict === 'SAFE_TO_SIGN' && /^Sanctioned address/.test(r.warnings[0].message), `${r.verdict} · ${JSON.stringify(r.calls?.map((c) => [c.ref, c.verdict, c.note]))}`);
rpcDown = true;
r = await tx(MC3, nested);
check('… also with the RPC down (the screening the server does at every byte offset, reused)', r.verdict === 'DO_NOT_SIGN' && r.calls?.find((c) => c.ref === '2.1')?.note === 'names a sanctioned address', r.verdict);
rpcDown = false;

r = await tx(SAFE, execTransaction({ to: USDC, data: approve(ROUTER, MAX) }));
check('Safe execTransaction wrapping an unlimited approve to a contract → Review carefully, driven by inner call 1 ("unlimited allowance"), method "Safe execTransaction · 1 inner call"', r.verdict === 'REVIEW' && r.calls?.[0]?.verdict === 'REVIEW' && r.calls[0].note === 'unlimited allowance' && /^Inner call 1: approve unlimited/.test(r.summary) && r.method === 'Safe execTransaction · 1 inner call', `${r.verdict} · ${r.summary} · ${r.method}`);
r = await tx(SAFE, execTransaction({ to: USDC, data: approve(EOA, MAX) }));
check('Safe execTransaction wrapping an approve to a plain wallet → Do not sign', r.verdict === 'DO_NOT_SIGN' && r.calls?.[0]?.verdict === 'DO_NOT_SIGN', r.verdict);
r = await tx(MC3, aggregate3([{ to: SAFE, data: execTransaction({ to: USDC, data: approve(ROUTER, MAX) }) }]));
check('a Safe execTransaction inside aggregate3: the worst inner call (1.1, unlimited approve) drives the card', r.verdict === 'REVIEW' && r.calls?.find((c) => c.ref === '1.1')?.note === 'unlimited allowance' && /^Safe execTransaction on 0x5555…5555 · 1 inner call$/.test(r.calls[0].label), `${r.verdict} · ${r.calls?.[0]?.label}`);
r = await tx(SAFE, execTransaction({ to: CLEAN, op: 1, data: transfer(EOA) }));
check('Safe delegatecall to a contract that is not MultiSendCallOnly → Review carefully ("delegatecall: …")', r.verdict === 'REVIEW' && /^delegatecall/.test(r.calls?.[0]?.note || ''), `${r.verdict} ${r.calls?.[0]?.note}`);
r = await tx(SAFE, execTransaction({ to: SAFE, data: '0x0d582f13' + pad(CLEAN) + num(1) }));
check('Safe execTransaction calling the Safe itself (addOwnerWithThreshold) → Review carefully', r.verdict === 'REVIEW' && /changes the Safe itself/.test(r.calls?.[0]?.note || ''), r.verdict);

r = await tx(MC3, MALFORMED['bytes length past the end']);
check(`malformed aggregate3 → Review carefully (never Looks safe), warning and summary "${INCOMPLETE}", method "… · not fully decoded"`, r.verdict === 'REVIEW' && r.warnings[0].message.startsWith(`${INCOMPLETE}: Multicall3 aggregate3 on 0xca11…ca11: bytes past the end`) && r.summary === `${INCOMPLETE}.` && r.method === 'Multicall3 aggregate3 · 0 inner calls · not fully decoded', `${r.verdict} · ${r.warnings[0]?.message} · ${r.method}`);
r = await tx(SAFE, MALFORMED['a Safe operation that is 2']);
check('malformed Safe execTransaction → Review carefully', r.verdict === 'REVIEW' && r.warnings[0].message.startsWith(INCOMPLETE), r.verdict);
r = await tx(MC3, nest(MAX_DEPTH + 1));
check('depth bound in the card: 4 nested wrappers → Review carefully, "nested deeper than 3 levels"', r.verdict === 'REVIEW' && /nested deeper than 3 levels/.test(r.warnings[0].message), r.verdict);
r = await tx(MC3, many);
check(`oversized: ${MAX_INNER + 5} inner calls → Review carefully, ${MAX_INNER} rows`, r.verdict === 'REVIEW' && r.calls.length === MAX_INNER && /5 not checked/.test(r.warnings[0].message), `${r.verdict} ${r.calls?.length}`);
r = await tx(MC3, aggregate3([{ to: USDC, data: transfer(LISTED) }]).slice(0, -2));
check('malformed calldata that still names a sanctioned address → Do not sign (the byte-offset screening does not need decoding)', r.verdict === 'DO_NOT_SIGN', r.verdict);
r = await send({ type: 'analyze', payload: { kind: 'batch', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, calls: [{ to: USDC, data: transfer(CLEAN) }, { to: SAFE, data: execTransaction({ to: USDC, data: approve(EOA, MAX) }) }] } });
check('wallet_sendCalls: a Safe call in a batch shows its inner call 2.1, which drives the batch to Do not sign', r.verdict === 'DO_NOT_SIGN' && r.calls?.length === 3 && r.calls[2].ref === '2.1' && r.calls[2].inner && r.calls[2].verdict === 'DO_NOT_SIGN' && r.method === 'wallet_sendCalls · 2 calls', `${r.verdict} · ${r.method} · ${JSON.stringify(r.calls?.map((c) => [c.ref, c.verdict]))}`);

/* ---------- 3a. a hold the simulation core parks shows its reason (red team AM, info 1) ---------- */
{
  const NEWR = '0x7e57555555555555555555555555555555c5ffee';
  let c = await tx(ROUTER, '0xf340fa01' + pad(NEWR));
  check('AM: deposit(address) with a clean address word → Looks safe, no hold reason', c.verdict === 'SAFE_TO_SIGN' && !c.warnings.some((w) => /non-zero upper bytes/.test(w.message)), `${c.verdict} ${JSON.stringify(c.warnings)}`);
  c = await tx(ROUTER, '0xf340fa01' + 'ff'.repeat(12) + NEWR.slice(2));
  check('AM: deposit(address) with dirty upper bytes → Review carefully, with the hold as a warning and in the summary (never a bare "Review carefully")', c.verdict === 'REVIEW' && c.warnings.some((w) => w.severity === 'medium' && /non-zero upper bytes/.test(w.message)) && /^Review carefully: an address argument has non-zero upper bytes/.test(c.summary || ''), `${c.verdict} ${c.summary} ${JSON.stringify(c.warnings).slice(0, 300)}`);
  c = await tx(ROUTER, '0x6e553f65' + num(1000) + 'ab'.repeat(12) + NEWR.slice(2));
  check('AM: ERC-4626 deposit(uint256,address) with dirty upper bytes → the same, naming argument 2', c.verdict === 'REVIEW' && c.warnings.some((w) => /address argument 2 has non-zero upper bytes/.test(w.message)) && /non-zero upper bytes/.test(c.summary || ''), `${c.verdict} ${c.summary}`);
}

/* ---------- 3b. revokes are confirmed by the simulation, for the account the call runs as (red team W, M1) ---------- */
{
  const FAKE = '0x' + 'ee'.repeat(20);
  const approvalLog = (owner, spender, token = USDC) => ({ address: token, topics: [T_APPROVAL, '0x' + pad(owner), '0x' + pad(spender)], data: '0x' + num(0), logIndex: '0x0' });
  const calmFor = (res, spender) => (res.revokes || []).some((x) => x.spender === spender);
  const neutralFor = (res, spender) => (res.revokes_unconfirmed || []).some((x) => x.spender === spender);
  const input = (c) => String(c.input || c.data || '0x');
  // the real thing: an approve inside Multicall3 runs as Multicall3, so its Approval owner is Multicall3
  logsFor = (c) => (input(c).startsWith('0x82ad56cb') ? [approvalLog(MC3, ROUTER)] : []);
  r = await tx(MC3, aggregate3([{ to: USDC, data: approve(ROUTER, 0) }]));
  check('M1: Multicall3 aggregate3 [USDC.approve(spender, 0)] → not Looks safe, no calm revoke row, a neutral "could not confirm" row; inner call 1 is a "revoke-shaped call"', r.verdict === 'REVIEW' && !calmFor(r, ROUTER) && neutralFor(r, ROUTER) && r.calls?.[0]?.label === 'revoke-shaped call on 0x8335…2913' && r.calls[0].note === 'could not confirm your allowance changes' && r.calls[0].verdict === 'REVIEW', `${r.verdict} · ${JSON.stringify(r.revokes)} · ${JSON.stringify(r.calls?.map((c) => [c.label, c.note]))}`);
  // even a log that names the sender: inner calls of Multicall3 never produce a calm revoke row
  logsFor = (c) => (input(c).startsWith('0x82ad56cb') ? [approvalLog(FROM, ROUTER)] : []);
  r = await tx(MC3, aggregate3([{ to: USDC, data: approve(ROUTER, 0) }]));
  check('M1: revokes are never taken from Multicall3 inner calls (they run as Multicall3), whatever the logs say', r.verdict === 'REVIEW' && !calmFor(r, ROUTER) && neutralFor(r, ROUTER) && !(r.approvals || []).some((a) => a.spender === ROUTER), r.verdict);
  // a top-level approve(x, 0) whose simulation shows no allowance change for the sender
  logsFor = () => [];
  r = await tx(USDC, approve(ROUTER, 0));
  check('M1: approve(spender, 0) the simulation does not confirm (no Approval(you, spender, 0)) → Review carefully, neutral row only', r.verdict === 'REVIEW' && !calmFor(r, ROUTER) && neutralFor(r, ROUTER) && /could not confirm your allowance changes/.test(r.summary || ''), `${r.verdict} · ${r.summary}`);
  logsFor = () => [approvalLog(CLEAN, ROUTER)];
  r = await tx(USDC, approve(ROUTER, 0));
  check('M1: an Approval(…, 0) for some other owner does not confirm your revoke', r.verdict === 'REVIEW' && !calmFor(r, ROUTER), r.verdict);
  // Safe execTransaction: the inner approve runs as the Safe; confirmed by an Approval with the Safe as owner
  logsFor = (c) => (input(c).startsWith('0x6a761202') ? [approvalLog(SAFE, ROUTER)] : []);
  r = await tx(SAFE, execTransaction({ to: USDC, data: approve(ROUTER, 0) }));
  check('M1: Safe execTransaction [approve(spender, 0)] confirmed for the Safe → Looks safe, a calm revoke row naming the Safe', r.verdict === 'SAFE_TO_SIGN' && calmFor(r, ROUTER) && r.revokes[0].account === SAFE && !neutralFor(r, ROUTER), `${r.verdict} · ${JSON.stringify(r.revokes)} · ${JSON.stringify(r.warnings)}`);
  logsFor = () => [];
  r = await tx(SAFE, execTransaction({ to: USDC, data: approve(ROUTER, 0) }));
  check('M1: … and unconfirmed for the Safe → Review carefully', r.verdict === 'REVIEW' && neutralFor(r, ROUTER) && !calmFor(r, ROUTER), r.verdict);
  logsFor = null;
  // a delegatecall into USDC.approve runs USDC's code in the Safe's storage: never a revoke
  r = await tx(SAFE, execTransaction({ to: USDC, op: 1, data: approve(ROUTER, 0) }));
  check('M1: a Safe delegatecall to approve(spender, 0) is not a revoke', r.verdict === 'REVIEW' && !calmFor(r, ROUTER), r.verdict);
  // Permit2: canonical address only
  r = await tx(FAKE, p2(ROUTER, 0).data);
  check('M1: Permit2 approve(…, 0) sent to a contract that is not Permit2 (which emits a Permit2-style event) → Review carefully, "Permit2-shaped call", never "via Permit2"', r.verdict === 'REVIEW' && !calmFor(r, ROUTER) && neutralFor(r, ROUTER) && !(r.revokes_unconfirmed || []).some((x) => x.via) && !JSON.stringify(r).includes('via Permit2'), `${r.verdict} · ${JSON.stringify(r.revokes_unconfirmed)}`);
  r = await tx(PERMIT2, p2(ROUTER, 0).data);
  check('M1: the same call to the canonical Permit2, confirmed by its event → Looks safe, a calm revoke row via Permit2', r.verdict === 'SAFE_TO_SIGN' && r.revokes?.[0]?.via === 'Permit2' && calmFor(r, ROUTER), r.verdict);
  // wrappers on addresses that are not Multicall3 are only shaped like it
  r = await tx(FAKE, aggregate3([{ to: USDC, data: transfer(CLEAN) }]));
  check('M1: aggregate3 calldata to a contract that is not Multicall3 → method "aggregate3-shaped call on 0xeeee…eeee · 1 inner call" (the target named), never "Multicall3"', r.method === 'aggregate3-shaped call on 0xeeee…eeee · 1 inner call' && !/Multicall3/.test(JSON.stringify(r)), `${r.method} · ${r.summary}`);
  check('M1: … the overlay row and the summary name the target once ("aggregate3-shaped call on 0xeeee…eeee")', r.calls?.length === 1 && /^aggregate3-shaped call on 0xeeee…eeee with 1 inner call/.test(r.summary || '') && !/on 0xeeee…eeee on /.test(JSON.stringify(r)), `${r.summary}`);
  check('M1: wrapperName names the wrapper by its address', wrapperName(aggregate3([]), MC3) === 'Multicall3 aggregate3' && wrapperName(aggregate3([]), FAKE) === 'aggregate3-shaped call on 0xeeee…eeee' && innerCalls({ to: FAKE, data: aggregate3([{ to: FAKE, data: aggregate([]) }]) }).calls[0].wrapper === 'aggregate-shaped call on 0xeeee…eeee');
  // I3: counterparties of Multicall3 inner calls (they run as Multicall3) are not remembered; the Safe's are
  r = await tx(MC3, aggregate3([{ to: USDC, data: transfer(CLEAN) }]));
  check('I3: a recipient inside Multicall3 is not offered as a counterparty to remember', !(r.counterparties || []).includes(CLEAN), JSON.stringify(r.counterparties));
  r = await tx(SAFE, execTransaction({ to: USDC, data: transfer(CLEAN) }));
  check('I3: a recipient of a call the Safe makes is', (r.counterparties || []).includes(CLEAN), JSON.stringify(r.counterparties));
  // I1: huge calldata is reported, never a RangeError
  const huge = aggregate3([{ to: USDC, data: '0x' + 'ab'.repeat(5_000_000) }]);
  let threw = null, w = null;
  try { w = innerCalls({ to: MC3, data: huge }); } catch (e) { threw = e; }
  check('I1: a 5 MB aggregate3 does not throw; it is a decoding problem', !threw && w.problems.length === 1 && /larger than/.test(w.problems[0]), threw ? `${threw.constructor.name}: ${threw.message}` : w?.problems?.[0]);
  r = await tx(MC3, huge);
  check('I1: … and the card says Review carefully, not Could not check', r.verdict === 'REVIEW', `${r.verdict} ${r.error ?? ''}`);
  w = innerCalls({ to: MC3, data: aggregate3([{ to: USDC, data: transfer(CLEAN) }]) + 'a' });
  check('I1: odd-length calldata is "not hex"', /calldata that is not hex/.test(w.problems[0] || ''), w.problems[0]);
}

/* ---------- 4. the overlay renders them ---------- */
{
  const content = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  check('content.js: unconfirmed revokes render as a neutral row "Revoke-shaped call · could not confirm your allowance changes"', /for \(const x of r\.revokes_unconfirmed \|\| \[\]\)[\s\S]{0,200}'Revoke-shaped call · could not confirm your allowance changes'/.test(content));
  check('content.js: inner rows "Inner call <ref>: <label>", batch rows "Call i of N", revoke rows "Revoke: sets allowance to 0" from r.revokes', content.includes('`Inner call ${c.ref}: ${c.label}`') && content.includes('`Call ${c.index} of ${tops}: ${c.label}`') && /for \(const x of r\.revokes \|\| \[\]\)[\s\S]{0,200}'Revoke: sets allowance to 0'/.test(content));
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall wrapped-call checks passed');
process.exit(failed ? 1 : 0);
