import './webcrypto.mjs';
// Leeway Guard 0.4.2: Uniswap Universal Router execute(...) calls, step by step. Offline, no browser, no dependencies.
//   1. lib/router.js: the command list (Commands.sol at universal-router 3be05ae), the canonical deployments, input
//      decoding built from the ABI, sub-plans and v4 actions, the depth and step bounds, malformed input never throws
//   2. the rows in words and the per-step rules (recipients and spenders that are not you or the router)
//   3. background.js with a mocked RPC: a normal swap, a swap with a PERMIT2_PERMIT to the router, a drainer bundle
//      (PERMIT2_TRANSFER_FROM to an attacker, SWEEP to a look-alike), malformed command bytes, a nested SUB_PLAN beyond
//      the bound, an execute-shaped call on another contract; the worst step drives the verdict
//   2b. red team AE: tokens pulled from you, swap outputs and coin left with the router, sent on to a plain wallet
//      (SWEEP, TRANSFER, PAY_PORTION, UNWRAP_WETH, v4 take, also in a sub-plan) and the simulation backstop
// Usage: node test/router.test.mjs
import fs from 'node:fs';
import { routerSteps, describeStep, judgeStep, judgeSteps, resolve, isUniversalRouter, routerName, UNIVERSAL_ROUTERS, COMMANDS, ROUTER_SELECTORS, MSG_SENDER, ADDRESS_THIS, CONTRACT_BALANCE, MAX_DEPTH, MAX_STEPS } from '../lib/router.js';
import { SANCTIONS } from '../lib/sanctions-list.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

/* ---------- 0. selectors: keccak-256 of the signatures (the helper of test/wrapped.test.mjs) ---------- */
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
const SIGS = { '0x3593564c': 'execute(bytes,bytes[],uint256)', '0x24856bc3': 'execute(bytes,bytes[])' };
check('keccak helper: transfer(address,uint256) → 0xa9059cbb', keccakSelector('transfer(address,uint256)') === '0xa9059cbb');
check('both execute selectors are keccak-256 of their signatures', Object.entries(SIGS).every(([s, sig]) => keccakSelector(sig) === s) && Object.keys(ROUTER_SELECTORS).every((s) => s in SIGS));

/* ---------- fixtures, built from the ABI (Dispatcher.sol input layouts) ---------- */
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const hex = (h) => h.replace(/^0x/, '');
const words = (h) => hex(h).length / 2;
const bytes = (h) => { const x = hex(h); return num(x.length / 2) + x.padEnd(Math.ceil(x.length / 64) * 64, '0'); };
const bytesArray = (list) => { let off = list.length * 32; const heads = list.map((b) => { const o = num(off); off += words(bytes(b)); return o; }); return num(list.length) + heads.join('') + list.map(bytes).join(''); };
const cmdBytes = (steps) => '0x' + steps.map(([c]) => c.toString(16).padStart(2, '0')).join('');
const exec = (steps, deadline = NOW + 1800) => { const c = bytes(cmdBytes(steps)); return '0x3593564c' + num(0x60) + num(0x60 + words(c)) + num(deadline) + c + bytesArray(steps.map(([, i]) => i)); };
const execNoDeadline = (steps) => { const c = bytes(cmdBytes(steps)); return '0x24856bc3' + num(0x40) + num(0x40 + words(c)) + c + bytesArray(steps.map(([, i]) => i)); };
const C = { V3_IN: 0x00, V3_OUT: 0x01, P2_FROM: 0x02, P2_BATCH: 0x03, SWEEP: 0x04, TRANSFER: 0x05, PAY: 0x06, V2_IN: 0x08, V2_OUT: 0x09, P2_PERMIT: 0x0a, WRAP: 0x0b, UNWRAP: 0x0c, P2_FROM_BATCH: 0x0d, BALANCE: 0x0e, V4: 0x10, SUB: 0x21 };
const path3 = (...parts) => '0x' + parts.map((p) => (typeof p === 'number' ? p.toString(16).padStart(6, '0') : hex(p).toLowerCase())).join('');
const v3 = (recipient, amount, limit, path, payerIsUser = true) => '0x' + pad(recipient) + num(amount) + num(limit) + num(0xa0) + num(payerIsUser ? 1 : 0) + bytes(path);
// the newer layout (main @ 3be05ae): a sixth argument, uint256[] minHopPriceX36, after the path
const v3hop = (recipient, amount, limit, path, payerIsUser = true) => { const p = bytes(path); return '0x' + pad(recipient) + num(amount) + num(limit) + num(0xc0) + num(payerIsUser ? 1 : 0) + num(0xc0 + words(p)) + p + num(1) + num(123); };
const v2 = (recipient, amount, limit, path, payerIsUser = true) => '0x' + pad(recipient) + num(amount) + num(limit) + num(0xa0) + num(payerIsUser ? 1 : 0) + num(path.length) + path.map(pad).join('');
const SIG65 = '0x' + 'ab'.repeat(65);
const permit = (token, amount, expiration, spender, sigDeadline) => '0x' + pad(token) + num(amount) + num(expiration) + num(0) + pad(spender) + num(sigDeadline) + num(0xe0) + bytes(SIG65);
const permitBatch = (details, spender, sigDeadline) => { const s = num(0x60) + pad(spender) + num(sigDeadline) + num(details.length) + details.map((d) => pad(d.token) + num(d.amount) + num(d.expiration) + num(0)).join(''); return '0x' + num(0x40) + num(0x40 + words(s)) + s + bytes(SIG65); };
const three = (a, b, n) => '0x' + pad(a) + pad(b) + num(n); // PERMIT2_TRANSFER_FROM / SWEEP / TRANSFER / PAY_PORTION: (token, recipient, n)
const fromBatch = (list) => '0x' + num(0x20) + num(list.length) + list.map((t) => pad(t.from) + pad(t.to) + num(t.amount) + pad(t.token)).join('');
const two = (a, n) => '0x' + pad(a) + num(n); // WRAP_ETH / UNWRAP_WETH: (recipient, amount); v4 SETTLE_ALL / TAKE_ALL: (currency, amount)
const subPlan = (steps) => { const c = bytes(cmdBytes(steps)); return '0x' + num(0x40) + num(0x40 + words(c)) + c + bytesArray(steps.map(([, i]) => i)); };
const v4swap = (actions) => subPlan(actions); // abi.encode(bytes actions, bytes[] params): the same shape
const v4single = (c0, c1, zeroForOne, amountIn, minOut) => '0x' + num(0x20) + pad(c0) + pad(c1) + num(500) + num(10) + pad(ZERO) + num(zeroForOne ? 1 : 0) + num(amountIn) + num(minOut) + num(0x120) + bytes('0x');

const ZERO = '0x' + '0'.repeat(40);
const FROM = '0x' + '1'.repeat(40);
const ROUTER = '0x6ff5693b99212da76ad316178a184ab56d299b43';     // UniversalRouterV2 on Base (deploy-addresses/base.json)
const ROUTER_V12 = '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad'; // UniversalRouterV1_2_V2Support on Base
const FAKE = '0x' + 'ee'.repeat(20);
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const ATTACKER = '0x2222222222222222222222222222222222222222'; // a plain wallet (the RPC mock answers no code)
const FEE = '0x' + '7'.repeat(40);                              // a contract
const OTHER = '0x' + '4'.repeat(40);                            // a contract
const FLAGGED = '0x' + 'f1'.repeat(20);                         // a contract GoPlus flags
const VANITY = '0x6ff5' + 'ab'.repeat(16) + '9b43';              // flagged, same short form as ROUTER (red team Y-G3)
const ROUTER_V2_1_2 = '0xd6145b2d3f379919e8cdeda7b97e37c4b2ca9c40'; // canonical on Base, not flagged by the mock
const VANITY2 = '0xd614' + 'ab'.repeat(16) + '9c40';             // flagged, same short form as ROUTER_V2_1_2
const KNOWN = '0x9f3a' + 'a'.repeat(32) + '4e21';               // remembered: you sent to it before
const LOOKALIKE = '0x9f3a' + 'b'.repeat(32) + '4e21';           // same first 4 and last 4 characters
const LISTED = SANCTIONS.addresses[0];
const MAX160 = 2n ** 160n - 1n;
const E18 = 10n ** 18n, E16 = 10n ** 16n, E6 = 10n ** 6n;
const META = { [USDC]: { symbol: 'USDC', decimals: 6 }, [WETH]: { symbol: 'WETH', decimals: 18 } };
const meta = (t) => META[String(t).toLowerCase()] ?? null;
const ENV = { you: FROM, router: ROUTER, canonical: true, native: 'ETH', now: NOW };
const words2 = (s) => describeStep(s, meta, ENV);
const when = (t) => { const d = new Date(t * 1000).toISOString(); return Math.abs(t - NOW) <= 2 * DAY ? `${d.slice(0, 10)} ${d.slice(11, 16)} UTC` : d.slice(0, 10); };

const NORMAL = [[C.V3_IN, v3(ADDRESS_THIS, E18, 2500n * E6, path3(WETH, 500, USDC))], [C.PAY, three(USDC, FEE, 25)], [C.SWEEP, three(USDC, MSG_SENDER, 2490n * E6)]];
const WITH_PERMIT = [[C.P2_PERMIT, permit(USDC, MAX160, NOW + 30 * DAY, ROUTER, NOW + 1800)], [C.V3_IN, v3(MSG_SENDER, 1000n * E6, 3n * E18 / 10n, path3(USDC, 500, WETH))]];
const DRAINER = [[C.P2_PERMIT, permit(USDC, MAX160, NOW + 30 * DAY, ROUTER, NOW + 1800)], [C.P2_FROM, three(USDC, ATTACKER, 25_000n * E6)], [C.SWEEP, three(WETH, LOOKALIKE, 0)]];

/* ---------- 1. decoding ---------- */
let u = routerSteps({ to: ROUTER, data: exec(NORMAL) }, { chain: 'base' });
check('normal swap: 3 steps in order (V3_SWAP_EXACT_IN, PAY_PORTION, SWEEP), canonical v2 deployment, deadline read, nothing left out', u?.canonical === true && u.version === 'v2' && u.name === 'Universal Router' && u.steps.map((s) => s.name).join() === 'V3_SWAP_EXACT_IN,PAY_PORTION,SWEEP' && u.steps.map((s) => s.ref).join() === '1,2,3' && u.deadline === BigInt(NOW + 1800) && u.problems.length === 0, JSON.stringify(u?.problems));
check('normal swap rows: "Swap 1 WETH → USDC via V3, min out 2500 USDC", "Pay 0.25% of the router\'s USDC to 0x7777…7777 (not you)", "Send all USDC to you, at least 2490 USDC"',
  words2(u.steps[0]) === 'Swap 1 WETH → USDC via V3, min out 2500 USDC' && words2(u.steps[1]) === "Pay 0.25% of the router's USDC to 0x7777…7777 (not you)" && words2(u.steps[2]) === 'Send all USDC to you, at least 2490 USDC', u.steps.map(words2).join(' | '));
check('normal swap: every step Looks safe (the 0.25% fee is a note, not a warning)', u.steps.every((s) => judgeStep(s, { isContract: () => true }, ENV).verdict === 'SAFE_TO_SIGN') && judgeStep(u.steps[1], { isContract: () => true }, ENV).note === 'a fee to an address that is not you');
u = routerSteps({ to: ROUTER, data: exec([[C.V3_IN, v3hop(ADDRESS_THIS, E18, 2500n * E6, path3(WETH, 500, USDC))]]) }, { chain: 'base' });
check('the newer six-argument swap layout (minHopPriceX36) reads the same', u.problems.length === 0 && words2(u.steps[0]) === 'Swap 1 WETH → USDC via V3, min out 2500 USDC', JSON.stringify(u.problems));
u = routerSteps({ to: ROUTER, data: exec([[C.V3_OUT, v3(MSG_SENDER, E18, 3000n * E6, path3(WETH, 500, USDC))]]) }, { chain: 'base' });
check('V3 exact out: the path is read backwards (tokenOut first): "Swap at most 3000 USDC → exactly 1 WETH via V3"', words2(u.steps[0]) === 'Swap at most 3000 USDC → exactly 1 WETH via V3', words2(u.steps[0]));
u = routerSteps({ to: ROUTER, data: exec([[C.V2_IN, v2(ATTACKER, E18, 1n, [WETH, USDC])]]) }, { chain: 'base' });
check('V2 swap to someone else: "…, output to 0x2222…2222 (not you)", Review carefully ("sends to an address that is not you")', words2(u.steps[0]) === 'Swap 1 WETH → USDC via V2, min out 0.000001 USDC, output to 0x2222…2222 (not you)' && judgeStep(u.steps[0], {}, ENV).verdict === 'REVIEW' && judgeStep(u.steps[0], {}, ENV).note === 'sends to an address that is not you', words2(u.steps[0]));
u = routerSteps({ to: ROUTER, data: exec(WITH_PERMIT) }, { chain: 'base' });
check(`PERMIT2_PERMIT to the router: "Permit2: allow the Universal Router to spend unlimited USDC until ${when(NOW + 30 * DAY)}", Looks safe (30 days)`, words2(u.steps[0]) === `Permit2: allow the Universal Router to spend unlimited USDC until ${when(NOW + 30 * DAY)}` && judgeStep(u.steps[0], {}, ENV).verdict === 'SAFE_TO_SIGN' && words2(u.steps[1]) === 'Swap 1000 USDC → WETH via V3, min out 0.3 WETH', u.steps.map(words2).join(' | '));
const permitTo = (spender, exp = NOW + 30 * DAY, amount = MAX160) => routerSteps({ to: ROUTER, data: exec([[C.P2_PERMIT, permit(USDC, amount, exp, spender, NOW + 1800)]]) }, { chain: 'base' }).steps[0];
check('PERMIT2_PERMIT to the router for a year → Review carefully ("unlimited allowance for 365 days")', judgeStep(permitTo(ROUTER, NOW + 365 * DAY), {}, ENV).note === 'unlimited allowance for 365 days' && judgeStep(permitTo(ROUTER, NOW + 365 * DAY), {}, ENV).verdict === 'REVIEW');
check('PERMIT2_PERMIT to another contract → Review carefully ("unlimited allowance to an unknown spender"); a small one → "unknown spender (not the router)"', judgeStep(permitTo(OTHER), { isContract: () => true }, ENV).note === 'unlimited allowance to an unknown spender' && judgeStep(permitTo(OTHER, NOW + DAY, 5n * E6), { isContract: () => true }, ENV).note === 'unknown spender (not the router)' && judgeStep(permitTo(OTHER), { isContract: () => true }, ENV).verdict === 'REVIEW');
check('PERMIT2_PERMIT to a plain wallet → Do not sign', judgeStep(permitTo(ATTACKER), { isContract: () => false }, ENV).verdict === 'DO_NOT_SIGN');
check('PERMIT2_PERMIT with expiration 0 → "in this transaction only"', /spend unlimited USDC in this transaction only$/.test(words2(permitTo(ROUTER, 0))), words2(permitTo(ROUTER, 0)));
u = routerSteps({ to: ROUTER, data: exec([[C.P2_BATCH, permitBatch([{ token: USDC, amount: 5n * E6, expiration: NOW + DAY }, { token: WETH, amount: MAX160, expiration: NOW + 10 * DAY }], ROUTER, NOW + 1800)]]) }, { chain: 'base' });
check('PERMIT2_PERMIT_BATCH: both tokens, the latest expiration', u.problems.length === 0 && words2(u.steps[0]) === `Permit2: allow the Universal Router to spend 5 USDC, unlimited WETH until ${when(NOW + 10 * DAY)}`, words2(u.steps[0]) + JSON.stringify(u.problems));
u = routerSteps({ to: ROUTER, data: exec([[C.P2_FROM_BATCH, fromBatch([{ from: FROM, to: ROUTER, amount: 5n * E6, token: USDC }, { from: FROM, to: ATTACKER, amount: E18, token: WETH }])]]) }, { chain: 'base' });
check('PERMIT2_TRANSFER_FROM_BATCH: "Permit2: move 5 USDC to the router, 1 WETH to 0x2222…2222 (not you) from your wallet"; to a plain wallet → Do not sign', words2(u.steps[0]) === 'Permit2: move 5 USDC to the router, 1 WETH to 0x2222…2222 (not you) from your wallet' && judgeStep(u.steps[0], { isContract: (a) => a !== ATTACKER }, ENV).verdict === 'DO_NOT_SIGN', words2(u.steps[0]));
u = routerSteps({ to: ROUTER, data: exec([[C.WRAP, two(ADDRESS_THIS, CONTRACT_BALANCE)], [C.UNWRAP, two(MSG_SENDER, E18)], [C.TRANSFER, three(USDC, OTHER, 7n * E6)], [C.BALANCE, three(FROM, USDC, E6)], [0x84, three(ZERO, MSG_SENDER, 0)]]) }, { chain: 'base' });
check('WRAP_ETH / UNWRAP_WETH / TRANSFER / BALANCE_CHECK_ERC20 / SWEEP of ETH with the allow-revert flag, in words', u.problems.length === 0 && u.steps.map(words2).join(' | ') === 'Wrap all router-held ETH into WETH | Unwrap WETH to ETH for you, at least 1 ETH | Send 7 USDC to 0x4444…4444 (not you) | Check that you holds at least 1 USDC | Send all ETH to you (allowed to fail)', u.steps.map(words2).join(' | '));
u = routerSteps({ to: ROUTER, data: execNoDeadline([[C.SWEEP, three(USDC, MSG_SENDER, 0)]]) }, { chain: 'base' });
check('execute(bytes,bytes[]) without a deadline decodes too', u.problems.length === 0 && u.deadline === null && u.steps.length === 1);

// v4 swaps: the actions and their recipients (TAKE / TAKE_PORTION); WETH < USDC, so WETH is currency0
u = routerSteps({ to: ROUTER, data: exec([[C.V4, v4swap([[0x06, v4single(WETH, USDC, true, E18, 2500n * E6)], [0x0c, two(WETH, E18)], [0x0f, two(USDC, 2500n * E6)]])]]) }, { chain: 'base' });
check('V4_SWAP: the action list and the single-pool swap ("Swap 1 WETH → USDC via V4, min out 2500 USDC"), Looks safe', u.problems.length === 0 && words2(u.steps[0]) === 'Uniswap v4 actions: swap exact in (single pool), settle all, take all' && u.steps[1].ref === '1.1' && words2(u.steps[1]) === 'Swap 1 WETH → USDC via V4, min out 2500 USDC' && u.steps.every((s) => judgeStep(s, {}, ENV).verdict === 'SAFE_TO_SIGN'), u.steps.map(words2).join(' | ') + JSON.stringify(u.problems));
u = routerSteps({ to: ROUTER, data: exec([[C.V4, v4swap([[0x06, v4single(WETH, USDC, true, E18, 1n)], [0x0c, two(WETH, E18)], [0x0e, three(USDC, ATTACKER, 0)]])]]) }, { chain: 'base' });
check('V4 TAKE to someone else: "v4: take all owed USDC to 0x2222…2222 (not you)", Review carefully', words2(u.steps[2]) === 'v4: take all owed USDC to 0x2222…2222 (not you)' && judgeStep(u.steps[2], {}, ENV).verdict === 'REVIEW', words2(u.steps[2] || {}));
u = routerSteps({ to: ROUTER, data: exec([[C.V4, v4swap([[0x0a, two(USDC, 1)]])]]) }, { chain: 'base' });
check('V4 with an action the router does not support (DONATE) → a problem', u.problems.length === 1 && /unsupported v4 action 0x0a/.test(u.problems[0]), u.problems[0]);

// sub-plans and the bounds
u = routerSteps({ to: ROUTER, data: exec([[C.SUB, subPlan([[C.SWEEP, three(USDC, MSG_SENDER, 0)], [C.TRANSFER, three(WETH, OTHER, E18)]])]]) }, { chain: 'base' });
check('EXECUTE_SUB_PLAN: "Sub-plan of 2 steps", then steps 1.1 and 1.2 at depth 2', u.problems.length === 0 && words2(u.steps[0]) === 'Sub-plan of 2 steps' && u.steps[1].ref === '1.1' && u.steps[2].ref === '1.2' && u.steps[2].depth === 2, JSON.stringify(u.steps.map((s) => s.ref)));
const nest = (n) => { let steps = [[C.SWEEP, three(USDC, MSG_SENDER, 0)]]; for (let i = 0; i < n; i++) steps = [[C.SUB, subPlan(steps)]]; return exec(steps); };
u = routerSteps({ to: ROUTER, data: nest(MAX_DEPTH - 1) }, { chain: 'base' });
check(`depth bound: ${MAX_DEPTH - 1} nested sub-plans (${MAX_DEPTH} levels) decode completely`, u.problems.length === 0 && u.steps.at(-1).name === 'SWEEP' && u.steps.at(-1).depth === MAX_DEPTH);
u = routerSteps({ to: ROUTER, data: nest(MAX_DEPTH) }, { chain: 'base' });
check(`depth bound: ${MAX_DEPTH} nested sub-plans → a problem ("sub-plans nested deeper than ${MAX_DEPTH} levels"), the innermost sweep is not read`, u.problems.length === 1 && /nested deeper than 3 levels/.test(u.problems[0]) && !u.steps.some((s) => s.name === 'SWEEP'), u.problems[0]);
u = routerSteps({ to: ROUTER, data: exec(Array.from({ length: MAX_STEPS + 5 }, () => [C.SWEEP, three(USDC, MSG_SENDER, 0)])) }, { chain: 'base' });
check(`step bound: ${MAX_STEPS + 5} commands → ${MAX_STEPS} steps, a problem names the 5 left out`, u.steps.length === MAX_STEPS && u.problems.length === 1 && /more than 25 steps in this request, 5 not checked/.test(u.problems[0]), u.problems[0]);
{
  const budget = { left: MAX_STEPS };
  routerSteps({ to: ROUTER, data: exec(Array.from({ length: 20 }, () => [C.SWEEP, three(USDC, MSG_SENDER, 0)])) }, { chain: 'base', budget });
  const b = routerSteps({ to: ROUTER, data: exec(Array.from({ length: 10 }, () => [C.SWEEP, three(USDC, MSG_SENDER, 0)])) }, { chain: 'base', budget });
  check('step bound: the budget is shared by every router call of one request (20 + 5 of 10)', b.steps.length === 5 && b.problems.length === 1 && budget.left === 0);
}
const good = exec([[C.SWEEP, three(USDC, MSG_SENDER, 0)]]);
const MALFORMED = {
  'two command bytes, one input': (() => { const c = bytes('0x0404'); return '0x3593564c' + num(0x60) + num(0x60 + words(c)) + num(NOW) + c + bytesArray([three(USDC, MSG_SENDER, 0)]); })(),
  'an unknown command (0x3f)': exec([[0x3f, three(USDC, MSG_SENDER, 0)]]),
  'a truncated SWEEP input': exec([[C.SWEEP, '0x' + pad(USDC) + pad(MSG_SENDER)]]),
  'a recipient with dirty upper bits': exec([[C.SWEEP, '0x' + pad(USDC) + 'ff' + pad(MSG_SENDER).slice(2) + num(0)]]),
  'a payerIsUser that is 2': exec([[C.V3_IN, v3(MSG_SENDER, 1, 1, path3(WETH, 500, USDC)).replace(/0{63}1(?=0{62}2b)/, '0'.repeat(63) + '2')]]),
  'a V3 path of 30 bytes': exec([[C.V3_IN, v3(MSG_SENDER, 1, 1, '0x' + 'aa'.repeat(30))]]),
  'a portion above 100%': exec([[C.PAY, three(USDC, FEE, 10_001)]]),
  'an empty command list': exec([]),
  'truncated calldata': good.slice(0, good.length - 66),
  'an inputs offset past the end': '0x3593564c' + num(0x60) + num(0x9999) + num(NOW) + bytes('0x04'),
  'odd-length hex': good + 'a',
  'not hex': '0x3593564c' + 'zz'.repeat(96),
  'a sub-plan with a broken inner array': exec([[C.SUB, '0x' + num(0x40) + num(0x4000) + bytes('0x04')]]),
};
const malformedBad = [];
for (const [name, data] of Object.entries(MALFORMED)) {
  let r = null, threw = null;
  try { r = routerSteps({ to: ROUTER, data }, { chain: 'base' }); } catch (e) { threw = e; }
  if (threw || !r || r.problems.length !== 1) malformedBad.push(`${name}: ${threw?.message ?? JSON.stringify(r?.problems)}`);
}
check(`malformed command bytes and inputs (${Object.keys(MALFORMED).length} cases) → one problem each, never a throw`, malformedBad.length === 0, malformedBad.join(' | '));
{
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed; };
  let threw = 0;
  for (let i = 0; i < 400; i++) {
    const len = rnd() % 900;
    let body = '';
    for (let k = 0; k < len; k++) body += (rnd() % 5 === 0 ? 0 : rnd() % 256).toString(16).padStart(2, '0');
    try { routerSteps({ to: ROUTER, data: (i % 2 ? '0x3593564c' : '0x24856bc3') + body }, { chain: 'base' }); } catch { threw++; }
  }
  // random command bytes over well-formed inputs as well
  for (let i = 0; i < 200; i++) {
    const cmds = Array.from({ length: 1 + (rnd() % 4) }, () => [rnd() % 256, '0x' + Array.from({ length: rnd() % 12 }, () => num(rnd() % 3 ? rnd() : 2n ** 255n)).join('')]);
    try { routerSteps({ to: ROUTER, data: exec(cmds) }, { chain: 'base' }); } catch { threw++; }
  }
  check('600 random calldata blobs and command lists: never a throw', threw === 0, `threw ${threw}`);
}

// deployments and labels
check('the deployments table covers exactly the chains Guard supports, every address lowercase 40-hex', (() => {
  const chains = fs.readFileSync(new URL('../lib/chains.js', import.meta.url), 'utf8');
  return Object.keys(UNIVERSAL_ROUTERS).every((c) => chains.includes(`${c.includes('-') ? `'${c}'` : c}: { id:`)) && Object.keys(UNIVERSAL_ROUTERS).length === 9 && Object.values(UNIVERSAL_ROUTERS).every((m) => Object.keys(m).every((a) => /^0x[0-9a-f]{40}$/.test(a)));
})());
check('canonical only per chain: the Base router is "Universal Router" on base, an execute-shaped call on ethereum', isUniversalRouter('base', ROUTER) && !isUniversalRouter('ethereum', ROUTER) && routerName('ethereum', ROUTER) === 'execute-shaped call on 0x6ff5…9b43' && routerName('base', FAKE) === 'execute-shaped call on 0xeeee…eeee');
u = routerSteps({ to: FAKE, data: exec(NORMAL) }, { chain: 'base' });
check('an execute-shaped call on another contract: decoded with the current list, not canonical, named by its address', u.canonical === false && u.name === 'execute-shaped call on 0xeeee…eeee' && u.steps.length === 3);
u = routerSteps({ to: ROUTER_V12, data: exec([[0x10, '0x' + num(1)], [C.SWEEP, three(USDC, MSG_SENDER, 0)]]) }, { chain: 'base' });
check('a v1.2 deployment reads command 0x10 as SEAPORT_V1_5: not decoded → Review carefully; on a v2 deployment 0x10 is V4_SWAP', u.version === 'v1.2' && u.steps[0].name === 'SEAPORT_V1_5' && judgeStep(u.steps[0], {}, ENV).verdict === 'REVIEW' && COMMANDS.v2[0x10] === 'V4_SWAP', JSON.stringify(u.steps.map((s) => s.name)));
check('placeholders: MSG_SENDER is you, ADDRESS_THIS is the router; without a known account MSG_SENDER is "the caller"', resolve(MSG_SENDER, ENV).text === 'you' && resolve(ADDRESS_THIS, ENV).text === 'the router' && resolve(ROUTER, ENV).who === 'router' && resolve(MSG_SENDER, { router: ROUTER }).text === 'the caller' && resolve(ATTACKER, ENV).who === 'other');

/* ---------- 2. background.js with a mocked RPC ---------- */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const EOAS = new Set([ATTACKER, LOOKALIKE, KNOWN]);
let rpcDown = false;
let simLogs = null; // [{ token, amount, from, to }]: Transfers in the simulation, in order (red team AE); overrides simIn
let simIn = null; // { token, amount, from?, to? }: a Transfer in the simulation (default OTHER → FROM; red team Y-G3, Y-G5)
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  // GoPlus flags the canonical Universal Router itself (as it does live: drainers route through it), and FLAGGED
  if (s.includes('gopluslabs') && [ROUTER, FLAGGED, VANITY, VANITY2].some((a) => s.toLowerCase().includes('address_security/' + a.toLowerCase()))) return json({ code: 1, result: { phishing_activities: '1', stealing_attack: '1', contract_address: '1' } });
  if (!s.includes('publicnode.com')) return json(s.includes('gopluslabs') ? { code: 1, result: {} } : {});
  if (rpcDown) throw new TypeError('Failed to fetch');
  const { method, params } = JSON.parse(init.body);
  if (method === 'eth_simulateV1') return ok(params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map(() => ({ status: '0x1', gasUsed: '0x5208', logs: simLogs ? simLogs.map((l, k) => ({ address: l.token, topics: [T_TRANSFER, '0x' + pad(l.from), '0x' + pad(l.to)], data: '0x' + num(l.amount), logIndex: '0x' + k.toString(16) })) : simIn ? [{ address: simIn.token, topics: [T_TRANSFER, '0x' + pad(simIn.from ?? OTHER), '0x' + pad(simIn.to ?? FROM)], data: '0x' + num(simIn.amount), logIndex: '0x0' }] : [], returnData: '0x' + '0'.repeat(64) })) })));
  if (method === 'eth_getCode') return ok(EOAS.has(String(params[0]).toLowerCase()) ? '0x' : '0x6080');
  if (method === 'eth_gasPrice') return ok('0x3b9aca00');
  if (method === 'eth_estimateGas') return ok('0x5208');
  return ok('0x');
};
const store = { recipients: [{ address: KNOWN, lastUsed: Date.now(), count: 3 }] };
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
const tx = (to, data, value = '0x0') => send({ type: 'analyze', payload: { kind: 'tx', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, tx: { from: FROM, to, data, value } } });
const INCOMPLETE = 'Could not decode all steps · review carefully';
const rowsOf = (r) => (r.calls || []).map((c) => `Step ${c.ref}: ${c.label}${c.note ? ` [${c.note}]` : ''} · ${c.verdict}`);
const show = (r) => `${r.verdict} · ${r.method} · ${r.summary}\n    ${rowsOf(r).join('\n    ')}\n    warnings: ${JSON.stringify((r.warnings || []).map((w) => w.message))}`;

let r = await tx(ROUTER, exec(NORMAL));
console.log('  normal swap card:', show(r));
check('GoPlus flags the canonical router: an information line on the card, not "Do not sign"', r.warnings.some((w) => w.severity === 'info' && w.message === 'GoPlus flags 0x6ff5…9b43 (phishing activities, stealing attack), but it is the canonical Uniswap Universal Router: drainers route through it too, so Guard judges each step instead') && !r.warnings.some((w) => w.severity === 'high'), show(r));
check('normal swap → Looks safe, method "Universal Router execute · 3 steps", three step rows in words', r.verdict === 'SAFE_TO_SIGN' && r.method === 'Universal Router execute · 3 steps' && r.calls?.length === 3 && r.calls.every((c) => c.step) && r.calls[0].label === 'Swap 1 WETH → USDC via V3, min out 2500 USDC' && r.calls[2].label === 'Send all USDC to you, at least 2490 USDC', show(r));
check('popup history names the router and its steps', store.history?.[0]?.method === 'Universal Router execute · 3 steps', store.history?.[0]?.method);
r = await tx(ROUTER, exec(WITH_PERMIT));
check('swap with a PERMIT2_PERMIT to the router (unlimited, 30 days) → Looks safe; row 1 names the router, the token and the end date', r.verdict === 'SAFE_TO_SIGN' && r.calls?.[0]?.label === `Permit2: allow the Universal Router to spend unlimited USDC until ${when(NOW + 30 * DAY)}`, show(r));
r = await tx(ROUTER, exec([[C.P2_PERMIT, permit(USDC, MAX160, NOW + 30 * DAY, OTHER, NOW + 1800)], [C.V3_IN, v3(MSG_SENDER, 1000n * E6, 1n, path3(USDC, 500, WETH))]]));
check('the same with the permit to another contract → Review carefully, driven by step 1 ("unlimited allowance to an unknown spender")', r.verdict === 'REVIEW' && r.calls[0].verdict === 'REVIEW' && r.summary === 'Step 1: Permit2: allow 0x4444…4444 to spend unlimited USDC until ' + when(NOW + 30 * DAY) + ' (unlimited allowance to an unknown spender).', show(r));

r = await tx(ROUTER, exec(DRAINER));
console.log('  drainer bundle card:', show(r));
const s2 = r.calls?.find((c) => c.ref === '2'), s3 = r.calls?.find((c) => c.ref === '3');
check('drainer bundle → Do not sign', r.verdict === 'DO_NOT_SIGN', show(r));
check('… step 2 "Permit2: move 25000 USDC from your wallet to 0x2222…2222 (not you)" is Do not sign (a plain wallet)', s2?.label === 'Permit2: move 25000 USDC from your wallet to 0x2222…2222 (not you)' && s2.verdict === 'DO_NOT_SIGN' && s2.note === 'moves tokens from your wallet straight to a plain wallet', JSON.stringify(s2));
check('… step 3 "Send all WETH to 0x9f3a…4e21 (not you)" is Do not sign (look-alike of an address you used)', s3?.label === 'Send all WETH to 0x9f3a…4e21 (not you)' && s3.verdict === 'DO_NOT_SIGN' && s3.note === 'look-alike of an address you used before', JSON.stringify(s3));
check('… the card warns with the look-alike line, names step 2 in its summary or the look-alike, and offers nothing to remember', r.warnings.some((w) => /^Look-alike address: 0x9f3a…bbbbbb…4e21 looks like 0x9f3a…aaaaaa…4e21/.test(w.message)) && !r.counterparties && !r.revokes, JSON.stringify(r.warnings.map((w) => w.message)));
rpcDown = true;
r = await tx(ROUTER, exec(DRAINER));
check('… still Do not sign with the RPC down (the look-alike check is local)', r.verdict === 'DO_NOT_SIGN' && r.calls?.find((c) => c.ref === '3')?.verdict === 'DO_NOT_SIGN', show(r));
rpcDown = false;
r = await tx(ROUTER, exec([[C.V3_IN, v3(ADDRESS_THIS, E18, 1n, path3(WETH, 500, USDC))], [C.SWEEP, three(USDC, LISTED, 0)]]));
check('a SWEEP to a sanctioned address → Do not sign; step 2 "names a sanctioned address"; the first warning is the sanctions line', r.verdict === 'DO_NOT_SIGN' && r.calls?.[1]?.note === 'names a sanctioned address' && /^Sanctioned address/.test(r.warnings[0]?.message || ''), show(r));

r = await tx(ROUTER, MALFORMED['a truncated SWEEP input']);
check(`malformed command input → Review carefully, warning and summary "${INCOMPLETE}", method "… · not fully decoded"`, r.verdict === 'REVIEW' && r.warnings[0].message === `${INCOMPLETE}: Universal Router on 0x6ff5…9b43: step 1 (SWEEP): truncated arguments` && r.summary === `${INCOMPLETE}.` && r.method === 'Universal Router execute · 0 steps · not fully decoded', show(r));
let bad = [];
for (const [name, data] of Object.entries(MALFORMED)) { const x = await tx(ROUTER, data); if (x.verdict === 'SAFE_TO_SIGN' || !x.warnings?.some((w) => w.message.startsWith(INCOMPLETE))) bad.push(`${name}: ${x.verdict} ${x.error ?? ''}`); }
check(`every malformed case (${Object.keys(MALFORMED).length}) in the card: never Looks safe, always "${INCOMPLETE}"`, bad.length === 0, bad.join(' | '));
r = await tx(ROUTER, nest(MAX_DEPTH));
check('nested SUB_PLAN beyond the bound → Review carefully, "sub-plans nested deeper than 3 levels"', r.verdict === 'REVIEW' && /sub-plans nested deeper than 3 levels/.test(r.warnings[0].message) && r.calls.every((c) => c.label.startsWith('Sub-plan')), show(r));
r = await tx(FAKE, exec(NORMAL));
check('execute-shaped call on another contract → Review carefully, method "execute-shaped call on 0xeeee…eeee · 3 steps", never "Universal Router execute"', r.verdict === 'REVIEW' && r.method === 'execute-shaped call on 0xeeee…eeee · 3 steps' && !/Universal Router execute/.test(JSON.stringify(r)) && /not a canonical Universal Router deployment/.test(r.summary), show(r));
r = await tx(FLAGGED, exec(NORMAL));
check('… a flagged execute-shaped contract keeps its GoPlus flag: Do not sign', r.verdict === 'DO_NOT_SIGN' && r.warnings.some((w) => w.severity === 'high' && w.message === '0xf1f1…f1f1 is flagged: phishing activities, stealing attack'), show(r));
r = await tx('0xd6145b2d3f379919e8cdeda7b97e37c4b2ca9c40', exec(NORMAL));
check('UniversalRouterV2_1_2 on Base is canonical too', r.verdict === 'SAFE_TO_SIGN' && r.method === 'Universal Router execute · 3 steps', r.method);
r = await send({ type: 'analyze', payload: { kind: 'batch', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, calls: [{ to: USDC, data: '0xa9059cbb' + pad(OTHER) + num(5) }, { to: ROUTER, data: exec(DRAINER) }] } });
check('wallet_sendCalls: the router call lists its steps (2.1 … 2.3) after its own row, and the drainer step drives the batch', r.verdict === 'DO_NOT_SIGN' && r.calls?.[1]?.label === 'Universal Router execute · 3 steps' && r.calls[1].verdict === 'DO_NOT_SIGN' && r.calls.filter((c) => c.step).map((c) => c.ref).join() === '2.1,2.2,2.3' && r.method === 'wallet_sendCalls · 2 calls', show(r));

/* ---------- 2b. red team Y (0.4.2): fees, unmapped batch recipients, the GoPlus easing, slippage ---------- */
{
  const SWAP_IN = [C.V3_IN, v3(ADDRESS_THIS, 10_000n * E6, 3n * E18, path3(USDC, 500, WETH))];
  const SWEEP_ME = [C.SWEEP, three(WETH, MSG_SENDER, 0)];
  // Y-G1: fee steps are summed (they compound) per token and recipient
  r = await tx(ROUTER, exec([SWAP_IN, ...Array.from({ length: 23 }, () => [C.PAY, three(WETH, OTHER, 100)]), SWEEP_ME]));
  check('Y-G1: 23 fee steps of 1% each to one address → Review carefully, "fees to 0x4444…4444 add up to 20.64% of the router\'s WETH"', r.verdict === 'REVIEW' && r.calls?.[1]?.verdict === 'REVIEW' && r.calls[1].note === "fees to 0x4444…4444 add up to 20.64% of the router's WETH", show(r).slice(0, 600));
  r = await tx(ROUTER, exec([SWAP_IN, [C.PAY, three(WETH, OTHER, 60)], [C.PAY, three(WETH, FEE, 30)], SWEEP_ME]));
  check('Y-G1: two fee steps to different addresses (0.6% + 0.3%) → Review carefully, "2 fee steps to addresses that are not you"', r.verdict === 'REVIEW' && r.calls?.[1]?.note === '2 fee steps to addresses that are not you' && r.calls[2].verdict === 'REVIEW', show(r).slice(0, 600));
  r = await tx(ROUTER, exec([SWAP_IN, [C.PAY, three(WETH, OTHER, 25)], [C.TRANSFER, three(USDC, OTHER, 5n * E6)], SWEEP_ME]));
  check('Y-G1: a fee recipient that another step also pays → Review carefully, "the fee recipient … is also named in step 3"', r.verdict === 'REVIEW' && r.calls?.[1]?.note === 'the fee recipient 0x4444…4444 is also named in step 3', show(r).slice(0, 600));
  r = await tx(ROUTER, exec([SWAP_IN, [C.PAY, three(WETH, FEE, 100)], SWEEP_ME]));
  check('Y-G1: one fee step of exactly 1% stays Looks safe (a note)', r.verdict === 'SAFE_TO_SIGN' && r.calls?.[1]?.note === 'a fee to an address that is not you', show(r).slice(0, 400));
  r = await tx(ROUTER, exec([SWAP_IN, [0x07, three(WETH, FEE, 2n * 10n ** 16n)], SWEEP_ME]));
  check('Y-G1: PAY_PORTION_FULL_PRECISION of 2% → Review carefully', r.verdict === 'REVIEW' && /pays 2%|add up to 2%/.test(r.calls?.[1]?.note || ''), show(r).slice(0, 400));

  // Y-G2: PERMIT2_TRANSFER_FROM_BATCH recipients are not mapped by the router: 0x…01 / 0x…02 are literal addresses
  r = await tx(ROUTER, exec([[C.P2_FROM_BATCH, fromBatch([{ from: FROM, to: MSG_SENDER, amount: 25_000n * E6, token: USDC }, { from: FROM, to: ADDRESS_THIS, amount: 5n * E18, token: WETH }])]]));
  check('Y-G2: a transfer batch to 0x…01 / 0x…02 → Do not sign ("burns your tokens"), never "to you" / "to the router"', r.verdict === 'DO_NOT_SIGN' && r.calls?.[0]?.verdict === 'DO_NOT_SIGN' && /^burns your tokens/.test(r.calls[0].note) && r.calls[0].label === 'Permit2: move 25000 USDC to 0x0000…0001 (an address no one controls), 5 WETH to 0x0000…0002 (an address no one controls) from your wallet', show(r));
  r = await tx(ROUTER, exec([[C.P2_FROM_BATCH, fromBatch([{ from: FROM, to: ROUTER, amount: 5n * E6, token: USDC }]), ], [C.SWEEP, three(USDC, MSG_SENDER, 0)]]));
  check('Y-G2: a transfer batch to the router\'s own address is still "to the router", Looks safe', r.verdict === 'SAFE_TO_SIGN' && r.calls?.[0]?.label === 'Permit2: move 5 USDC from your wallet to the router', show(r));
  r = await tx(ROUTER, exec([[C.P2_FROM_BATCH, fromBatch([{ from: OTHER, to: ROUTER, amount: 5n * E6, token: USDC }])]]));
  check('Y-G2: a batch that pulls from an account that is not you → Review carefully and named', r.verdict !== 'SAFE_TO_SIGN' && r.calls?.[0]?.verdict === 'REVIEW' && /not you: the router refuses this/.test(r.calls[0].note) && r.calls[0].label.includes('from 0x4444…4444 (not you)'), show(r));
  r = await tx(ROUTER, exec([[C.P2_PERMIT, permit(USDC, 5n * E6, NOW + DAY, ADDRESS_THIS, NOW + 1800)]]));
  check('Y-G2: a PERMIT2_PERMIT spender 0x…02 is not mapped either: Review carefully, never "the Universal Router"', r.verdict === 'REVIEW' && !/Universal Router/.test(r.calls?.[0]?.label || '') && /no one controls/.test(r.calls?.[0]?.note || ''), show(r));
  r = await tx(ROUTER, exec([[C.P2_FROM, three(USDC, MSG_SENDER, 5n * E6)], [C.SWEEP, three(USDC, MSG_SENDER, 0)]]));
  check('Y-G2: the single PERMIT2_TRANSFER_FROM is mapped (0x…01 is you): Looks safe', r.verdict === 'SAFE_TO_SIGN' && r.calls?.[0]?.label === 'Permit2: move 5 USDC from your wallet to you', show(r));

  // Y-G3: the GoPlus easing compares full addresses: a flagged vanity address with the router's short form keeps its flag
  // the simulation traces the pull, so GoPlus is asked about the recipient (as live)
  simIn = { token: USDC, amount: 1000n * E6, from: FROM, to: VANITY };
  r = await tx(ROUTER, exec([[C.P2_FROM, three(USDC, VANITY, 1000n * E6)]]));
  check('Y-G3: a flagged vanity address sharing the router\'s 0x6ff5…9b43 keeps its "is flagged" line: Do not sign, and the summary says so', r.verdict === 'DO_NOT_SIGN' && r.summary === '0x6ff5…9b43 is flagged: phishing activities, stealing attack.' && r.warnings.filter((w) => w.severity === 'high' && w.message.startsWith('0x6ff5…9b43 is flagged: ')).length === 1 && r.warnings.filter((w) => w.severity === 'info' && w.message.startsWith('GoPlus flags 0x6ff5…9b43')).length === 1, show(r));
  simIn = { token: USDC, amount: 1000n * E6, from: FROM, to: VANITY2 };
  r = await tx(ROUTER_V2_1_2, exec([[C.P2_FROM, three(USDC, VANITY2, 1000n * E6)]]));
  simIn = null;
  check('Y-G3: a router GoPlus does not flag eases nothing, even when a flagged address shares its short form', r.verdict === 'DO_NOT_SIGN' && r.warnings.some((w) => w.severity === 'high' && w.message.startsWith('0xd614…9c40 is flagged: ')) && !r.warnings.some((w) => /^GoPlus flags/.test(w.message)), show(r));

  // Y-G5: slippage
  r = await tx(ROUTER, exec([[C.V3_IN, v3(MSG_SENDER, 10_000n * E6, 0, path3(USDC, 500, WETH))]]));
  check('Y-G5: an exact-in swap with a minimum output of 0 → Review carefully, "no minimum output: the swap accepts any price"', r.verdict === 'REVIEW' && r.calls?.[0]?.note === 'no minimum output: the swap accepts any price', show(r));
  r = await tx(ROUTER, exec([[C.V3_IN, v3(MSG_SENDER, 10_000n * E6, 1, path3(USDC, 500, WETH))]]));
  check('Y-G5: … and with 1 wei', r.verdict === 'REVIEW' && r.calls?.[0]?.note === 'no minimum output: the swap accepts any price', show(r));
  simIn = { token: WETH, amount: 3n * E18 }; // the simulation shows 3 WETH arriving
  r = await tx(ROUTER, exec([[C.V3_IN, v3(MSG_SENDER, 10_000n * E6, 2n * E18, path3(USDC, 500, WETH))]]));
  check('Y-G5: a minimum output of 2 WETH when the simulation shows 3 arriving → Review carefully ("33.33% below")', r.verdict === 'REVIEW' && r.calls?.[0]?.note === 'the minimum output is 33.33% below what the simulation shows arriving', show(r) + ' · ' + JSON.stringify(r.asset_changes));
  r = await tx(ROUTER, exec([[C.V3_IN, v3(MSG_SENDER, 10_000n * E6, 2_900_000_000_000_000_000n, path3(USDC, 500, WETH))]]));
  check('Y-G5: a minimum output within 5% of the simulated output (2.9 of 3 WETH) → Looks safe', r.verdict === 'SAFE_TO_SIGN', show(r) + ' · ' + JSON.stringify(r.asset_changes));
  simIn = null;
}

/* ---------- 2b. red team AE: value the plan put in the router's hands, sent on to a plain wallet ---------- */
{
  const ALL = CONTRACT_BALANCE;
  const isContract = (a) => !EOAS.has(String(a).toLowerCase());
  const judge = (steps, env = ENV) => { const rs = routerSteps({ to: ROUTER, data: exec(steps) }, { chain: 'base' }); return { rs, out: judgeSteps(rs.steps, { isContract }, env) }; };
  const ORDER = ['SAFE_TO_SIGN', 'REVIEW', 'WILL_REVERT', 'DO_NOT_SIGN'];
  const verdictOf = ({ out }) => out.reduce((v, x) => (ORDER.indexOf(x.verdict) > ORDER.indexOf(v) ? x.verdict : v), 'SAFE_TO_SIGN');
  const DRAIN = /a plain wallet that is not you: a drainer pattern/;
  const PULL = [C.P2_FROM, three(USDC, ADDRESS_THIS, 25_000n * E6)];
  const settle = (token, amount, payerIsUser = true) => '0x' + pad(token) + num(amount) + num(payerIsUser ? 1 : 0);
  // judgeSteps alone
  let j = judge([PULL, [C.SWEEP, three(USDC, ATTACKER, 0)]]);
  check('AE: pull to the router, then SWEEP to a plain wallet → Do not sign (step 2)', j.out[1].verdict === 'DO_NOT_SIGN' && DRAIN.test(j.out[1].note) && j.out[0].verdict === 'SAFE_TO_SIGN', JSON.stringify(j.out));
  j = judge([PULL, [C.TRANSFER, three(USDC, ATTACKER, ALL)]]);
  check('AE: … TRANSFER of the whole router balance → Do not sign', j.out[1].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([PULL, [C.PAY, three(USDC, ATTACKER, 10_000)]]);
  check('AE: … PAY_PORTION 100% → Do not sign', j.out[1].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([PULL, [C.SUB | 0x80, subPlan([[C.SWEEP, three(USDC, ATTACKER, 0)]])]]);
  check('AE: … SWEEP inside an EXECUTE_SUB_PLAN (allowed to fail) → Do not sign', j.rs.steps[2]?.ref === '2.1' && j.out[2].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([PULL, [C.PAY, three(USDC, ATTACKER, 50)], [C.PAY, three(USDC, ATTACKER, 60)]]);
  check('AE: … fees to one plain wallet that compound above 1% → Do not sign', j.out[2].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([PULL, [C.TRANSFER, three(USDC, ATTACKER, 25_000n * E6)]]);
  check('AE: … TRANSFER of the whole pulled amount as a fixed number → Do not sign', j.out[1].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([[C.V3_IN, v3(ADDRESS_THIS, 10_000n * E6, 3n * E18, path3(USDC, 500, WETH))], [C.UNWRAP, two(ATTACKER, 0)]]);
  check('AE: a swap output held by the router, then UNWRAP_WETH to a plain wallet → Do not sign', j.out[1].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([[C.V3_IN, v3(ADDRESS_THIS, 10_000n * E6, 3n * E18, path3(USDC, 500, WETH))], [C.SWEEP, three(WETH, ATTACKER, 0)]]);
  check('AE: a swap output held by the router, then SWEEP to a plain wallet → Do not sign', j.out[1].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  j = judge([[C.V4, v4swap([[0x0b, settle(USDC, 25_000n * E6)], [0x0e, three(USDC, ATTACKER, 0)]])]]);
  check('AE: a v4 settle you pay, then a v4 TAKE of it to a plain wallet → Do not sign', j.out.some((x) => x.verdict === 'DO_NOT_SIGN' && DRAIN.test(x.note)), JSON.stringify(j.out) + JSON.stringify(j.rs.problems));
  j = judge([[C.V4, v4swap([[0x06, v4single(USDC, WETH, true, 10_000n * E6, 3n * E18)], [0x0c, two(USDC, 10_000n * E6)], [0x0e, three(WETH, ATTACKER, 0)]])]]);
  check('AE: a v4 swap, then a v4 TAKE of its output to a plain wallet → Do not sign', j.out.some((x) => x.verdict === 'DO_NOT_SIGN' && DRAIN.test(x.note)), JSON.stringify(j.out) + JSON.stringify(j.rs.problems));
  j = judge([[C.V4, v4swap([[0x06, v4single(USDC, WETH, true, 10_000n * E6, 3n * E18)], [0x0c, two(USDC, 10_000n * E6)], [0x0e, three(WETH, MSG_SENDER, 0)]])]]);
  check('AE: the same v4 swap taking its output to you → no drain finding', !j.out.some((x) => x.verdict === 'DO_NOT_SIGN'), JSON.stringify(j.out));
  j = judge([[C.SWEEP, three(USDC, ATTACKER, 0)]], { ...ENV, value: 0n });
  check('AE: a SWEEP to a plain wallet when the plan put nothing in the router → unchanged (Review carefully)', j.out[0].verdict === 'REVIEW', JSON.stringify(j.out));
  j = judge([[C.WRAP, two(ADDRESS_THIS, E18)], [C.UNWRAP, two(ATTACKER, 0)]], { ...ENV, value: E18 });
  check('AE: coin sent with the call, wrapped and unwrapped to a plain wallet → Do not sign', j.out[1].verdict === 'DO_NOT_SIGN', JSON.stringify(j.out));
  // legitimate swaps keep their verdicts
  j = judge([PULL, [C.V3_IN, v3(ADDRESS_THIS, 25_000n * E6, 8n * E18, path3(USDC, 500, WETH), false)], [C.SWEEP, three(WETH, MSG_SENDER, 8n * E18)]]);
  check('AE: pull to the router, swap from the router, SWEEP to you → Looks safe', verdictOf(j) === 'SAFE_TO_SIGN', JSON.stringify(j.out));
  j = judge([[C.V3_IN, v3(ADDRESS_THIS, E18, 2500n * E6, path3(WETH, 500, USDC))], [C.PAY, three(USDC, ATTACKER, 25)], [C.SWEEP, three(USDC, MSG_SENDER, 2490n * E6)]]);
  check('AE: a 0.25% fee to a plain wallet out of a swap that sweeps to you → not Do not sign (a fee note, as before)', verdictOf(j) === 'SAFE_TO_SIGN' && j.out[1].note === 'a fee to an address that is not you', JSON.stringify(j.out));
  j = judge([PULL, [C.V3_IN, v3(ADDRESS_THIS, 25_000n * E6, 8n * E18, path3(USDC, 500, WETH), false)], [C.TRANSFER, three(WETH, ATTACKER, 8n * E16)], [C.SWEEP, three(WETH, MSG_SENDER, 0)]]);
  check('AE: a fixed fee of 1% or less of the known swap output to a plain wallet → Review carefully, as before', verdictOf(j) === 'REVIEW' && j.out[2].verdict === 'REVIEW', JSON.stringify(j.out));

  // background.js end to end (the four shapes), with the simulation tracing the pull and the send on
  const pullThenTo = (to) => [{ token: USDC, amount: 25_000n * E6, from: FROM, to: ROUTER }, { token: USDC, amount: 25_000n * E6, from: ROUTER, to }];
  for (const [name, steps] of [
    ['SWEEP', [PULL, [C.SWEEP, three(USDC, ATTACKER, 0)]]],
    ['TRANSFER (router balance)', [PULL, [C.TRANSFER, three(USDC, ATTACKER, ALL)]]],
    ['PAY_PORTION 100%', [PULL, [C.PAY, three(USDC, ATTACKER, 10_000)]]],
    ['SWEEP in a sub-plan', [PULL, [C.SUB | 0x80, subPlan([[C.SWEEP, three(USDC, ATTACKER, 0)]])]]],
  ]) {
    simLogs = pullThenTo(ATTACKER);
    const card = await tx(ROUTER, exec(steps));
    check(`AE (card): pull to the router, then ${name} to a plain wallet → Do not sign, with the step named`, card.verdict === 'DO_NOT_SIGN' && card.calls.some((c) => c.verdict === 'DO_NOT_SIGN' && DRAIN.test(c.note ?? '')), show(card));
  }
  simLogs = [{ token: USDC, amount: 25_000n * E6, from: FROM, to: ROUTER }, { token: USDC, amount: 25_000n * E6, from: ROUTER, to: OTHER }, { token: WETH, amount: 8n * E18, from: OTHER, to: ROUTER }, { token: WETH, amount: 8n * E18, from: ROUTER, to: FROM }];
  let card = await tx(ROUTER, exec([PULL, [C.V3_IN, v3(ADDRESS_THIS, 25_000n * E6, 8n * E18, path3(USDC, 500, WETH), false)], [C.SWEEP, three(WETH, MSG_SENDER, 8n * E18)]]));
  check('AE (card): pull, swap, SWEEP to you → every step Looks safe, no drain finding (the card is Review only for the unpriced outflow, as before)', ['SAFE_TO_SIGN', 'REVIEW'].includes(card.verdict) && card.calls.every((c) => c.verdict === 'SAFE_TO_SIGN') && !card.warnings.some((w) => /drainer pattern|nothing coming back/.test(w.message)), show(card));
  // backstop: the steps alone say Review (a swap's output to someone else), the simulation shows nothing coming back
  simLogs = [{ token: USDC, amount: 10_000n * E6, from: FROM, to: OTHER }, { token: WETH, amount: 3n * E18, from: OTHER, to: ATTACKER }];
  card = await tx(ROUTER, exec([[C.V3_IN, v3(ATTACKER, 10_000n * E6, 3n * E18, path3(USDC, 500, WETH))]]));
  check('AE (card): backstop: your assets leave, nothing comes back and a plain wallet receives → Do not sign', card.verdict === 'DO_NOT_SIGN' && card.warnings.some((w) => w.severity === 'high' && /nothing coming back/.test(w.message)), show(card));
  simLogs = [{ token: USDC, amount: 10_000n * E6, from: FROM, to: OTHER }, { token: WETH, amount: 3n * E18, from: OTHER, to: FEE }];
  card = await tx(ROUTER, exec([[C.V3_IN, v3(FEE, 10_000n * E6, 3n * E18, path3(USDC, 500, WETH))]]));
  check('AE (card): the same output to a contract → Review carefully, as before (no backstop)', card.verdict === 'REVIEW' && !card.warnings.some((w) => /nothing coming back/.test(w.message)), show(card));
  simLogs = null;
}

/* ---------- 3. the overlay renders them ---------- */
{
  const content = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
  check('content.js: step rows "Step <ref>: <label>", not counted as batch calls', content.includes('`Step ${c.ref}: ${c.label}`') && content.includes('filter((c) => !c.inner && !c.step)'));
}

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} router checks passed`);
process.exit(failed ? 1 : 0);
