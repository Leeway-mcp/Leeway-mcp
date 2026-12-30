// GENERATED from extension/lib/router.js by `npm run sync-site`. Do not edit here.
// Uniswap Universal Router calls in Leeway Guard: `execute(bytes commands, bytes[] inputs[, uint256 deadline])` is read
// command by command, so the overlay can show each step ("Swap 1 WETH → USDC via V3, min out 2,500 USDC", "Permit2:
// allow 0x… to spend USDC until …", "Send all USDC to 0x…") and background.js can run the per-address checks
// (sanctions, look-alike, plain-wallet spender, unknown spender, unlimited allowance) on every recipient and spender.
// The worst step drives the verdict.
//
// Sources (read 2026-12-07):
//   commands     https://github.com/Uniswap/universal-router/blob/3be05ae044039af7610414da0ac36e4944eea566/contracts/libraries/Commands.sol
//   input layout https://github.com/Uniswap/universal-router/blob/3be05ae044039af7610414da0ac36e4944eea566/contracts/base/Dispatcher.sol
//   v1.2 list    https://github.com/Uniswap/universal-router/blob/a7bcf5459f475407a5af0aba6e5b6196e9461e4c/contracts/libraries/Commands.sol (branch deployed-commit-URv1.2)
//   v1.0 list    https://github.com/Uniswap/universal-router/blob/59f1291d3760d2537a7bd1cbf37317922a49efb0/contracts/libraries/Commands.sol (branch deployed-commit)
//   deployments  https://github.com/Uniswap/universal-router/tree/3be05ae044039af7610414da0ac36e4944eea566/deploy-addresses (<chain>.json)
//   v4 actions   https://github.com/Uniswap/v4-periphery/blob/c6e4754dab11bd38c6f08ac51c3c868569e93d64/src/libraries/Actions.sol and src/V4Router.sol
//   MSG_SENDER = address(1), ADDRESS_THIS = address(2), CONTRACT_BALANCE = 1 << 255: v4-periphery src/libraries/ActionConstants.sol
//
// Bounded like lib/wrappers.js (and with its reader): sub-plans at most MAX_DEPTH levels deep, at most MAX_STEPS steps
// per request; anything malformed, deeper, longer or unknown is reported in `problems`, which the caller turns into
// "Could not decode all steps · review carefully", never into "Looks safe". Pure: no browser APIs, no network.
import { reader, Malformed, isHex, MAX_DEPTH, MAX_INNER, MAX_CALLDATA_BYTES } from './wrappers.js';
import { formatUnits } from './onchain.js';

export const MAX_STEPS = MAX_INNER; // steps per request, sub-plans and v4 actions included
export { MAX_DEPTH };
/** execute(bytes,bytes[],uint256) and execute(bytes,bytes[]) */
export const ROUTER_SELECTORS = { '0x3593564c': 'execute(bytes,bytes[],uint256)', '0x24856bc3': 'execute(bytes,bytes[])' };
export const MSG_SENDER = '0x0000000000000000000000000000000000000001';
export const ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
export const CONTRACT_BALANCE = 1n << 255n;
export const PERMIT2_MAX = 2n ** 160n - 1n; // type(uint160).max: Permit2's "unlimited"
const UNLIMITED_AT = 2n ** 159n;           // the same threshold as lib/calls.js and lib/analyze.js
const DAY = 86_400;

// The canonical deployments per chain, from deploy-addresses/<chain>.json at the commit above, with the command set each
// one runs: v1.0 (UniversalRouterV1, command mask 0x1f), v1.2 (UniversalRouterV1_2_*, mask 0x3f), v2 (UniversalRouterV2,
// V2_1_1, V2_1_2, mask 0x7f). Only these get the "Universal Router" label; anything else is an "execute-shaped call".
const V10 = 'v1.0', V12 = 'v1.2', V2 = 'v2';
export const UNIVERSAL_ROUTERS = {
  ethereum: { '0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b': V10, '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad': V12, '0x66a9893cc07d91d95644aedd05d03f95e1dba8af': V2, '0x4c82d1fbfe28c977cbb58d8c7ff8fcf9f70a2cca': V2, '0x23617e59a5925b2a4bf75d73ff6711cd0b29de85': V2 },
  base: { '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4': V12, '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad': V12, '0x6ff5693b99212da76ad316178a184ab56d299b43': V2, '0xfdf682f51fe81aa4898f0ae2163d8a55c127fbc7': V2, '0xd6145b2d3f379919e8cdeda7b97e37c4b2ca9c40': V2 },
  arbitrum: { '0x4c60051384bd2d3c01bfc845cf5f4b44bcbe9de5': V10, '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4': V12, '0x5e325eda8064b456f4781070c0738d849c824258': V12, '0xa51afafe0263b40edaef0df8781ea9aa03e381a3': V2, '0x8b844f885672f333bc0042cb669255f93a4c1e6b': V2, '0x2d01411773c8c24805306e89a41f7855c3c4fe65': V2 },
  optimism: { '0xb555edf5dcf85f42ceef1f3630a52a108e55a654': V10, '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4': V12, '0xcb1355ff08ab38bbce60111f1bb2b784be25d7e8': V12, '0x851116d9223fabed8e56c0e6b8ad0c31d98b3507': V2, '0x8b844f885672f333bc0042cb669255f93a4c1e6b': V2, '0xc09255d86db563cbc11c2fcf4a0c512e160111b4': V2 },
  polygon: { '0x4c60051384bd2d3c01bfc845cf5f4b44bcbe9de5': V10, '0x643770e279d5d0733f21d6dc03a8efbabf3255b4': V12, '0xec7be89e9d109e7e3fec59c222cf297125fefda2': V12, '0x1095692a6237d83c6a72f3f5efedb9a670c49223': V2, '0x8b844f885672f333bc0042cb669255f93a4c1e6b': V2, '0xdc264714f68d84cf29bc605589405e78bdbe7c9f': V2 },
  bsc: { '0x5dc88340e1c5c6366864ee415d6034cadd1a9897': V10, '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4': V12, '0x4dae2f939acf50408e13d58534ff8c2776d45265': V12, '0x1906c1d672b88cd1b9ac7593301ca990f94eae07': V2, '0x8b844f885672f333bc0042cb669255f93a4c1e6b': V2, '0xdc264714f68d84cf29bc605589405e78bdbe7c9f': V2 },
  avalanche: { '0x82635af6146972cd6601161c4472ffe97237d292': V12, '0x4dae2f939acf50408e13d58534ff8c2776d45265': V12, '0x8b844f885672f333bc0042cb669255f93a4c1e6b': V2, '0x661e93cca42afacb172121ef892830ca3b70f08d': V2 },
  'base-sepolia': { '0x95273d871c8156636e114b63797d78d7e1720d81': V2, '0x8b844f885672f333bc0042cb669255f93a4c1e6b': V2, '0x8702463e73f74d0b6765abceb314ef07acb92650': V2 },
  sepolia: { '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad': V12, '0x3a9d48ab9751398bbfa63ad67599bb04e4bdf98b': V2, '0x7dfd4f31be6814d2906bde155c3e1b146eac1468': V2, '0x7e4f6c5e954da5c61b3423d81e2277431ac043f3': V2 },
};

const COMMON = {
  0x00: 'V3_SWAP_EXACT_IN', 0x01: 'V3_SWAP_EXACT_OUT', 0x02: 'PERMIT2_TRANSFER_FROM', 0x03: 'PERMIT2_PERMIT_BATCH', 0x04: 'SWEEP', 0x05: 'TRANSFER', 0x06: 'PAY_PORTION',
  0x08: 'V2_SWAP_EXACT_IN', 0x09: 'V2_SWAP_EXACT_OUT', 0x0a: 'PERMIT2_PERMIT', 0x0b: 'WRAP_ETH', 0x0c: 'UNWRAP_WETH', 0x0d: 'PERMIT2_TRANSFER_FROM_BATCH',
};
/** command byte (after the mask) -> name, per command set */
export const COMMANDS = {
  [V2]: { ...COMMON, 0x07: 'PAY_PORTION_FULL_PRECISION', 0x0e: 'BALANCE_CHECK_ERC20', 0x10: 'V4_SWAP', 0x11: 'V3_POSITION_MANAGER_PERMIT', 0x12: 'V3_POSITION_MANAGER_CALL', 0x13: 'V4_INITIALIZE_POOL', 0x14: 'V4_POSITION_MANAGER_CALL', 0x21: 'EXECUTE_SUB_PLAN', 0x40: 'ACROSS_V4_DEPOSIT_V3' },
  [V12]: { ...COMMON, 0x0e: 'BALANCE_CHECK_ERC20', 0x10: 'SEAPORT_V1_5', 0x11: 'LOOKS_RARE_V2', 0x12: 'NFTX', 0x13: 'CRYPTOPUNKS', 0x15: 'OWNER_CHECK_721', 0x16: 'OWNER_CHECK_1155', 0x17: 'SWEEP_ERC721', 0x18: 'X2Y2_721', 0x19: 'SUDOSWAP', 0x1a: 'NFT20', 0x1b: 'X2Y2_1155', 0x1c: 'FOUNDATION', 0x1d: 'SWEEP_ERC1155', 0x1e: 'ELEMENT_MARKET', 0x20: 'SEAPORT_V1_4', 0x21: 'EXECUTE_SUB_PLAN', 0x22: 'APPROVE_ERC20' },
  [V10]: { ...COMMON, 0x10: 'SEAPORT', 0x11: 'LOOKS_RARE_721', 0x12: 'NFTX', 0x13: 'CRYPTOPUNKS', 0x14: 'LOOKS_RARE_1155', 0x15: 'OWNER_CHECK_721', 0x16: 'OWNER_CHECK_1155', 0x17: 'SWEEP_ERC721', 0x18: 'X2Y2_721', 0x19: 'SUDOSWAP', 0x1a: 'NFT20', 0x1b: 'X2Y2_1155', 0x1c: 'FOUNDATION', 0x1d: 'SWEEP_ERC1155' },
};
const MASK = { [V10]: 0x1f, [V12]: 0x3f, [V2]: 0x7f };
const FLAG_ALLOW_REVERT = 0x80;
// v4 actions the V4Router handles (anything else reverts with UnsupportedAction)
const V4_ACTIONS = { 0x06: 'swap exact in (single pool)', 0x07: 'swap exact in', 0x08: 'swap exact out (single pool)', 0x09: 'swap exact out', 0x0b: 'settle', 0x0c: 'settle all', 0x0e: 'take', 0x0f: 'take all', 0x10: 'take portion' };

const lc = (s) => String(s ?? '').toLowerCase();
export const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const ZERO = '0x' + '0'.repeat(40);
const bad = (why) => { throw new Malformed(why); };
const hex0x = (h) => (h.startsWith('0x') ? h.slice(2) : h);

/** The command set of a canonical deployment on `chain`, or null. */
export const routerVersion = (chain, to) => UNIVERSAL_ROUTERS[chain]?.[lc(to)] ?? null;
/** True for a canonical Universal Router deployment on `chain`. */
export const isUniversalRouter = (chain, to) => routerVersion(chain, to) != null;
/** True when the calldata calls execute(...) (on any contract). */
export const isExecute = (data) => lc(data).slice(0, 10) in ROUTER_SELECTORS;
/** "Universal Router" on a canonical deployment, "execute-shaped call on 0xabcd…1234" elsewhere. */
export const routerName = (chain, to) => (isUniversalRouter(chain, to) ? 'Universal Router' : `execute-shaped call on ${short(lc(to))}`);

/* ---------- decoding ---------- */
/** bytes[] whose offset (relative to `base`) sits at `pos`: the hex strings */
function bytesArray(r, base, pos) {
  const at = base + r.small(pos);
  const count = r.small(at);
  if (at + 32 + count * 32 > r.size) bad('an array longer than the calldata');
  return Array.from({ length: count }, (_, i) => r.bytes(at + 32, at + 32 + i * 32));
}
/** address[] at argument offset word `pos` */
function addressArray(r, pos) {
  const at = r.small(pos);
  const count = r.small(at);
  if (at + 32 + count * 32 > r.size) bad('an address array longer than the calldata');
  return Array.from({ length: count }, (_, i) => r.addr(at + 32 + i * 32));
}
/** (bytes, bytes[]) as abi.encode'd for a sub-plan or a v4 action list */
function commandsAndInputs(hex) {
  const r = reader(hex);
  return { commands: r.bytes(0, 0), inputs: bytesArray(r, 0, 32) };
}
/** V3 path: token (20) fee (3) token (20) [fee token]... */
function v3Path(path) {
  const h = hex0x(path), n = h.length / 2;
  if (n < 43 || (n - 20) % 23 !== 0) bad('a V3 path that is not token/fee/token');
  const tokens = [];
  for (let p = 0; p <= n - 20; p += 23) tokens.push('0x' + h.slice(p * 2, p * 2 + 40));
  return tokens;
}

/** One command's fields from its name and its 0x hex input. Throws Malformed. */
function decodeCommand(name, input) {
  const r = reader(hex0x(input));
  switch (name) {
    case 'V3_SWAP_EXACT_IN': case 'V3_SWAP_EXACT_OUT': {
      const exact = name.endsWith('_IN') ? 'in' : 'out';
      const tokens = v3Path(r.bytes(0, 96));
      // exact-out paths are encoded backwards (tokenOut first)
      const [tokenIn, tokenOut] = exact === 'in' ? [tokens[0], tokens.at(-1)] : [tokens.at(-1), tokens[0]];
      return { kind: 'swap', pool: 'V3', exact, recipient: r.addr(0), amount: r.uint(32), limit: r.uint(64), tokenIn, tokenOut, payerIsUser: r.bool(128) };
    }
    case 'V2_SWAP_EXACT_IN': case 'V2_SWAP_EXACT_OUT': {
      const path = addressArray(r, 96);
      if (path.length < 2) bad('a V2 path with fewer than two tokens');
      return { kind: 'swap', pool: 'V2', exact: name.endsWith('_IN') ? 'in' : 'out', recipient: r.addr(0), amount: r.uint(32), limit: r.uint(64), tokenIn: path[0], tokenOut: path.at(-1), payerIsUser: r.bool(128) };
    }
    case 'PERMIT2_PERMIT': // PermitSingle inline (token, amount, expiration, nonce, spender, sigDeadline), then the signature
      r.bytes(0, 192);
      return { kind: 'permit', raw: true, spender: r.addr(128), sigDeadline: r.uint(160), details: [{ token: r.addr(0), amount: r.uint(32), expiration: r.uint(64) }] };
    case 'PERMIT2_PERMIT_BATCH': { // (PermitBatch(details[], spender, sigDeadline), bytes signature)
      const base = r.small(0);
      const at = base + r.small(base);
      const n = r.small(at);
      if (n === 0 || at + 32 + n * 128 > r.size) bad('a permit batch longer than the calldata');
      r.bytes(0, 32);
      const details = Array.from({ length: n }, (_, i) => { const p = at + 32 + i * 128; return { token: r.addr(p), amount: r.uint(p + 32), expiration: r.uint(p + 64) }; });
      return { kind: 'permit', raw: true, spender: r.addr(base + 32), sigDeadline: r.uint(base + 64), details };
    }
    case 'PERMIT2_TRANSFER_FROM':
      return { kind: 'pull', transfers: [{ token: r.addr(0), recipient: r.addr(32), amount: r.uint(64) }] };
    case 'PERMIT2_TRANSFER_FROM_BATCH': { // AllowanceTransferDetails(from, to, amount, token)[]
      const at = r.small(0);
      const n = r.small(at);
      if (n === 0 || at + 32 + n * 128 > r.size) bad('a transfer batch longer than the calldata');
      // the batch goes to Permit2 as it is: its recipients are NOT mapped (0x…01 / 0x…02 are literal addresses there), and
      // the router reverts unless every `from` is the caller (Permit2Payments.permit2TransferFrom)
      return { kind: 'pull', raw: true, transfers: Array.from({ length: n }, (_, i) => { const p = at + 32 + i * 128; return { from: r.addr(p), recipient: r.addr(p + 32), amount: r.uint(p + 64), token: r.addr(p + 96) }; }) };
    }
    case 'SWEEP': return { kind: 'sweep', token: r.addr(0), recipient: r.addr(32), amount: r.uint(64) };
    case 'TRANSFER': return { kind: 'transfer', token: r.addr(0), recipient: r.addr(32), amount: r.uint(64) };
    case 'PAY_PORTION': {
      const bips = r.uint(64);
      if (bips > 10_000n) bad('a portion above 100%');
      return { kind: 'portion', token: r.addr(0), recipient: r.addr(32), percent: Number(bips) / 100 };
    }
    case 'PAY_PORTION_FULL_PRECISION': {
      const portion = r.uint(64);
      if (portion > 10n ** 18n) bad('a portion above 100%');
      return { kind: 'portion', token: r.addr(0), recipient: r.addr(32), percent: Number(portion / 10n ** 12n) / 1e4 };
    }
    case 'WRAP_ETH': return { kind: 'wrap', recipient: r.addr(0), amount: r.uint(32) };
    case 'UNWRAP_WETH': return { kind: 'unwrap', recipient: r.addr(0), amount: r.uint(32) };
    case 'BALANCE_CHECK_ERC20': return { kind: 'check', owner: r.addr(0), token: r.addr(32), amount: r.uint(64) };
    case 'V4_INITIALIZE_POOL': r.uint(0xa0); return { kind: 'initPool' };
    default: return { kind: 'opaque' };
  }
}

/** v4 action params -> a child step, or null for actions that move nothing to a third party */
function decodeV4Action(action, params) {
  const r = reader(hex0x(params));
  switch (action) {
    case 0x06: case 0x08: { // Exact{Input,Output}SingleParams: (PoolKey(c0, c1, fee, spacing, hooks), zeroForOne, amount, limit, ...)
      const s = r.small(0);
      const c0 = r.addr(s), c1 = r.addr(s + 32), zeroForOne = r.bool(s + 160);
      const exact = action === 0x06 ? 'in' : 'out';
      return { kind: 'swap', pool: 'V4', exact, tokenIn: zeroForOne ? c0 : c1, tokenOut: zeroForOne ? c1 : c0, amount: r.uint(s + 192), limit: r.uint(s + 224), recipient: MSG_SENDER, v4: true };
    }
    case 0x07: case 0x09: { // Exact{Input,Output}Params: (Currency currencyIn | currencyOut, PathKey[] path, uint128 amount, uint128 limit)
      const s = r.small(0);
      const edge = r.addr(s);
      const at = s + r.small(s + 32);
      const n = r.small(at);
      if (n === 0) bad('a v4 multi-hop swap with an empty path');
      if (at + 32 + n * 32 > r.size) bad('a v4 path longer than the calldata');
      // PathKey(intermediateCurrency, fee, tickSpacing, hooks, hookData): each head is at its offset from the array's data
      const path = Array.from({ length: n }, (_, i) => r.addr(at + 32 + r.small(at + 32 + i * 32)));
      const amount = r.uint(s + 64), limit = r.uint(s + 96);
      if (amount >= 1n << 128n || limit >= 1n << 128n) bad('a v4 swap amount above uint128');
      const exact = action === 0x07 ? 'in' : 'out';
      // exact in: currencyIn, then each hop's currency in order, the last is the output (V4Router._swapExactInput);
      // exact out: currencyOut, the path is walked from its end, so path[0] is the input (V4Router._swapExactOutput)
      const [tokenIn, tokenOut] = exact === 'in' ? [edge, path[n - 1]] : [path[0], edge];
      return { kind: 'swap', pool: 'V4', multihop: true, hops: n, exact, tokenIn, tokenOut, amount, limit, recipient: MSG_SENDER, v4: true };
    }
    case 0x0b: return { kind: 'settle', token: r.addr(0), amount: r.uint(32), payerIsUser: r.bool(64) };
    case 0x0c: case 0x0f: r.addr(0); r.uint(32); return null;
    case 0x0e: return { kind: 'take', token: r.addr(0), recipient: r.addr(32), amount: r.uint(64) };
    case 0x10: {
      const bips = r.uint(64);
      if (bips > 10_000n) bad('a portion above 100%');
      return { kind: 'take', token: r.addr(0), recipient: r.addr(32), percent: Number(bips) / 100 };
    }
    default: return bad(`an unsupported v4 action 0x${action.toString(16).padStart(2, '0')}`);
  }
}

/**
 * The steps of an execute(...) call: null when `tx` is not one, else { name, canonical, version, deadline, steps,
 * problems }. Each step: { ref ('2', or '3.1' inside a sub-plan or a v4 swap), depth (1 = a top-level command), command,
 * name, allowRevert, kind, ...fields }. `budget.left` is shared by every router call of one request.
 */
export function routerSteps(tx = {}, { chain = null, budget = { left: MAX_STEPS } } = {}) {
  const to = lc(tx.to);
  const data = lc(tx.data || tx.input || '0x');
  const sel = data.slice(0, 10);
  if (!(sel in ROUTER_SELECTORS)) return null;
  const version = routerVersion(chain, to);
  const set = version ?? V2; // an execute-shaped call is read with the current command list
  const name = routerName(chain, to);
  const steps = [], problems = [];
  let deadline = null;
  const walk = (commands, inputs, depth, prefix) => {
    if (depth > MAX_DEPTH) { problems.push(`sub-plans nested deeper than ${MAX_DEPTH} levels`); return 0; }
    const cmds = hex0x(commands).match(/../g) || [];
    if (cmds.length !== inputs.length) { problems.push(`${cmds.length} command(s) but ${inputs.length} input(s)`); return 0; }
    if (!cmds.length) { problems.push('an empty command list'); return 0; }
    let i = 0;
    for (const c of cmds) {
      const byte = parseInt(c, 16), cmd = byte & MASK[set];
      const ref = prefix ? `${prefix}.${i + 1}` : String(i + 1);
      const input = inputs[i++];
      if (budget.left <= 0) { problems.push(`more than ${MAX_STEPS} steps in this request, ${cmds.length - i + 1} not checked`); return i - 1; }
      const cname = COMMANDS[set][cmd];
      if (!cname) { problems.push(`step ${ref}: unknown command 0x${cmd.toString(16).padStart(2, '0')}`); continue; }
      budget.left--;
      const step = { ref, depth, command: cmd, name: cname, allowRevert: Boolean(byte & FLAG_ALLOW_REVERT) };
      try {
        if (cname === 'EXECUTE_SUB_PLAN') {
          const sub = commandsAndInputs(hex0x(input));
          steps.push({ ...step, kind: 'subplan', count: hex0x(sub.commands).length / 2 });
          walk(sub.commands, sub.inputs, depth + 1, ref);
          continue;
        }
        if (cname === 'V4_SWAP') {
          const v4 = commandsAndInputs(hex0x(input));
          const actions = (hex0x(v4.commands).match(/../g) || []).map((a) => parseInt(a, 16));
          if (actions.length !== v4.inputs.length) bad(`${actions.length} v4 action(s) but ${v4.inputs.length} parameter(s)`);
          if (!actions.length) bad('an empty v4 action list');
          const children = actions.map((a, k) => decodeV4Action(a, v4.inputs[k]));
          // settles the user pays (payerIsUser): tokens taken from the user into the router's v4 credit (routerHeldDrains)
          const settles = children.filter((ch) => ch?.kind === 'settle' && ch.payerIsUser).map((ch) => ({ token: ch.token, amount: ch.amount }));
          steps.push({ ...step, kind: 'v4', actions: actions.map((a) => V4_ACTIONS[a]), ...(settles.length && { settles }) });
          let k = 0;
          for (const child of children) {
            k++;
            if (!child || child.kind === 'settle') continue;
            if (budget.left <= 0) { problems.push(`more than ${MAX_STEPS} steps in this request, some v4 actions not checked`); break; }
            budget.left--;
            steps.push({ ref: `${ref}.${k}`, depth: depth + 1, command: cmd, name: 'V4_SWAP', allowRevert: step.allowRevert, ...child });
          }
          continue;
        }
        steps.push({ ...step, ...decodeCommand(cname, input) });
      } catch (e) {
        if (!(e instanceof Malformed)) throw e;
        problems.push(`step ${ref} (${cname}): ${e.message}`);
      }
    }
    return cmds.length;
  };
  if (data.length > 2 + MAX_CALLDATA_BYTES * 2) problems.push(`calldata larger than ${MAX_CALLDATA_BYTES / 1e6} MB`);
  else if (!isHex(data)) problems.push('calldata that is not hex');
  else {
    try {
      const r = reader(data.slice(10));
      const commands = r.bytes(0, 0);
      const inputs = bytesArray(r, 0, 32);
      if (sel === '0x3593564c') deadline = r.uint(64);
      walk(commands, inputs, 1, '');
    } catch (e) {
      if (!(e instanceof Malformed)) throw e;
      problems.push(e.message);
    }
  }
  return { name, canonical: version != null, version, deadline, steps, problems };
}

/* ---------- who: the user, the router, or someone else ---------- */
/**
 * Resolves a recipient or spender the way the router does (MSG_SENDER → the caller, ADDRESS_THIS → the router itself):
 * { who: 'you' | 'router' | 'other', address, text }. `you` is the account the call runs as (null when unknown, e.g. an
 * inner call of Multicall3: then MSG_SENDER is "the caller").
 */
export function resolve(address, { you = null, router, canonical = true } = {}, raw = false) {
  const a = lc(address), r = lc(router);
  // an input the router does not map(): address(1) and address(2) are literal addresses no one controls
  if (raw && (a === MSG_SENDER || a === ADDRESS_THIS)) return { who: 'burn', address: a, text: `${short(a)} (an address no one controls)` };
  if (a === MSG_SENDER) return you ? { who: 'you', address: lc(you), text: 'you' } : { who: 'you', address: null, text: 'the caller' };
  if (a === ADDRESS_THIS || a === r) return { who: 'router', address: r, text: canonical ? 'the router' : 'this contract' };
  if (you && a === lc(you)) return { who: 'you', address: a, text: 'you' };
  return { who: 'other', address: a, text: short(a) };
}

/**
 * Addresses a step sends to or authorises: [{ address (before resolve), role, raw }]. `raw`: the router passes this
 * address on without map() (Permit2 permits and PERMIT2_TRANSFER_FROM_BATCH), so its placeholders are literal.
 */
export function stepParties(s) {
  switch (s.kind) {
    case 'swap': return s.v4 ? [] : [{ address: s.recipient, role: 'recipient' }];
    case 'permit': return [{ address: s.spender, role: 'spender', raw: Boolean(s.raw) }];
    case 'pull': return s.transfers.map((t) => ({ address: t.recipient, role: 'pull', raw: Boolean(s.raw) }));
    case 'portion': return [{ address: s.recipient, role: 'fee' }];
    case 'sweep': case 'transfer': case 'wrap': case 'unwrap': case 'take': return [{ address: s.recipient, role: 'recipient' }];
    default: return [];
  }
}
/** Token contracts a step names (for symbols and decimals); address(0) is the native coin. */
export function stepTokens(s) {
  switch (s.kind) {
    case 'swap': return [s.tokenIn, s.tokenOut].filter(Boolean);
    case 'permit': return s.details.map((d) => d.token);
    case 'pull': return s.transfers.map((t) => t.token);
    case 'sweep': case 'transfer': case 'portion': case 'check': case 'take': return [s.token];
    default: return [];
  }
}

/* ---------- words ---------- */
/** 2026-12-07 or, within two days of `now`, 2026-12-07 14:30 UTC; "no end date" past year 9999 */
export function when(ts, now = Math.floor(Date.now() / 1000)) {
  const t = typeof ts === 'bigint' ? ts : BigInt(ts ?? 0);
  if (t > 253_402_300_799n) return 'no end date';
  const d = new Date(Number(t) * 1000).toISOString();
  return Math.abs(Number(t) - now) <= 2 * DAY ? `${d.slice(0, 10)} ${d.slice(11, 16)} UTC` : d.slice(0, 10);
}

/**
 * The row text of one step. `meta(token)` → { symbol, decimals } or null; `env` → { you, router, canonical, native,
 * now }.
 */
export function describeStep(s, meta = () => null, env = {}) {
  const native = env.native || 'ETH';
  const sym = (t) => (lc(t) === ZERO ? native : meta(t)?.symbol ?? short(lc(t)));
  const qty = (t, v) => {
    if (v === CONTRACT_BALANCE) return `all router-held ${sym(t)}`;
    const dec = lc(t) === ZERO ? 18 : meta(t)?.decimals;
    return dec != null ? `${formatUnits(v, dec)} ${sym(t)}` : `${v} ${sym(t)} (raw units)`;
  };
  const who = (a, raw = false) => resolve(a, env, raw);
  const to = (a, raw = false) => { const w = who(a, raw); return w.who === 'other' ? `${w.text} (not you)` : w.text; };
  const via = s.pool ? ` via ${s.pool}${s.hops ? ` (${s.hops} pools)` : ''}` : '';
  let text;
  switch (s.kind) {
    case 'swap': {
      text = s.exact === 'in'
        ? `Swap ${s.amount === 0n && s.v4 ? `the router's ${sym(s.tokenIn)}` : qty(s.tokenIn, s.amount)} → ${sym(s.tokenOut)}${via}, min out ${qty(s.tokenOut, s.limit)}`
        : `Swap at most ${qty(s.tokenIn, s.limit)} → exactly ${qty(s.tokenOut, s.amount)}${via}`;
      const w = who(s.recipient);
      if (!s.v4 && w.who === 'other') text += `, output to ${w.text} (not you)`;
      break;
    }
    case 'permit': {
      const sp = who(s.spender, s.raw);
      const spender = sp.who === 'router' && env.canonical !== false ? 'the Universal Router' : sp.who === 'other' ? sp.text : `${sp.text}`;
      const amounts = s.details.map((d) => (d.amount >= UNLIMITED_AT ? `unlimited ${sym(d.token)}` : qty(d.token, d.amount))).join(', ');
      const exp = s.details.reduce((m, d) => (d.expiration > m ? d.expiration : m), 0n);
      text = `Permit2: allow ${spender} to spend ${amounts} ${exp === 0n ? 'in this transaction only' : `until ${when(exp, env.now)}`}`;
      break;
    }
    case 'pull': {
      const dests = [...new Set(s.transfers.map((t) => to(t.recipient, s.raw)))];
      // a batch can pull from any account: name it when it is not you (the router then reverts)
      const foreign = s.transfers.filter((t) => t.from && !(env.you && lc(t.from) === lc(env.you))).map((t) => short(lc(t.from)));
      const source = foreign.length ? `from ${[...new Set(foreign)].join(', ')} (not you)` : 'from your wallet';
      text = dests.length === 1
        ? `Permit2: move ${s.transfers.map((t) => qty(t.token, t.amount)).join(', ')} ${source} to ${dests[0]}`
        : `Permit2: move ${s.transfers.map((t) => `${qty(t.token, t.amount)} to ${to(t.recipient, s.raw)}`).join(', ')} ${source}`;
      break;
    }
    case 'sweep': text = `Send all ${sym(s.token)} to ${to(s.recipient)}${s.amount > 0n ? `, at least ${qty(s.token, s.amount)}` : ''}`; break;
    case 'transfer': text = s.amount === CONTRACT_BALANCE ? `Send all router-held ${sym(s.token)} to ${to(s.recipient)}` : `Send ${qty(s.token, s.amount)} to ${to(s.recipient)}`; break;
    case 'portion': text = `Pay ${s.percent}% of the router's ${sym(s.token)} to ${to(s.recipient)}`; break;
    case 'wrap': {
      const w = who(s.recipient);
      text = `Wrap ${s.amount === CONTRACT_BALANCE ? `all router-held ${native}` : `${formatUnits(s.amount, 18)} ${native}`} into W${native}${w.who === 'router' ? '' : ` for ${to(s.recipient)}`}`;
      break;
    }
    case 'unwrap': text = `Unwrap W${native} to ${native} for ${to(s.recipient)}${s.amount > 0n ? `, at least ${formatUnits(s.amount, 18)} ${native}` : ''}`; break;
    case 'check': text = `Check that ${who(s.owner).text} holds at least ${qty(s.token, s.amount)}`; break;
    case 'subplan': text = `Sub-plan of ${s.count} step${s.count === 1 ? '' : 's'}`; break;
    case 'v4': text = `Uniswap v4 actions: ${s.actions.join(', ')}`; break;
    case 'take': text = s.percent != null ? `v4: take ${s.percent}% of ${sym(s.token)} to ${to(s.recipient)}` : `v4: take ${s.amount === 0n ? 'all owed' : qty(s.token, s.amount)}${s.amount === 0n ? ` ${sym(s.token)}` : ''} to ${to(s.recipient)}`; break;
    case 'initPool': text = 'Create a Uniswap v4 pool (no tokens move)'; break;
    default: text = `${s.name} · not decoded`;
  }
  return s.allowRevert ? `${text} (allowed to fail)` : text;
}

/* ---------- rules ---------- */
const RANK = { SAFE_TO_SIGN: 0, REVIEW: 1, WILL_REVERT: 2, DO_NOT_SIGN: 3 };
const worse = (a, b) => (RANK[b] > RANK[a] ? b : a);

/**
 * The verdict of one step: { verdict, note }. `facts`: { isContract(address) → true | false | null, check(address) →
 * a look-alike check (lib/poison.js) or null, sanctioned(address) → false/null, or true / 'sanctions' / 'malicious' for a
 * listed address (lib/screen.js listedKind), now }. `env` as for describeStep.
 *   sanctioned or malicious-listed party / look-alike party / plain-wallet spender / Permit2 pull to a plain wallet → Do not sign
 *   unknown spender, unlimited or long-lived allowance off the router, output or pull to someone else, a fee above 1%,
 *   a command Guard does not decode, an address ending like one you used → Review carefully
 */
export function judgeStep(s, facts = {}, env = {}) {
  const now = env.now ?? Math.floor(Date.now() / 1000);
  let verdict = 'SAFE_TO_SIGN', note = null;
  const raise = (v, n) => { if (RANK[v] > RANK[verdict] || (RANK[v] === RANK[verdict] && !note)) note = n; verdict = worse(verdict, v); };
  if (s.kind === 'opaque') raise('REVIEW', 'Guard does not decode this command: read it in your wallet');
  for (const p of stepParties(s)) {
    const w = resolve(p.address, env, p.raw);
    if (w.who === 'burn') {
      if (p.role === 'pull') raise('DO_NOT_SIGN', `burns your tokens: the router sends this batch to ${short(w.address)} as it is, an address no one controls`);
      else raise('REVIEW', `allowance to ${short(w.address)}, an address no one controls (the router does not map it here)`);
      continue;
    }
    if (w.who !== 'other') continue;
    const listed = facts.sanctioned?.(w.address); // true or 'sanctions' for the OFAC list, 'malicious' for the malicious-address list
    if (listed) { raise('DO_NOT_SIGN', listed === 'malicious' ? 'names an address flagged as malicious' : 'names a sanctioned address'); continue; }
    const check = facts.check?.(w.address);
    if (check?.level === 'lookalike') { raise('DO_NOT_SIGN', 'look-alike of an address you used before'); continue; }
    if (check?.level === 'suffix') raise('REVIEW', 'ends like an address you used before: compare the full address');
    const contract = facts.isContract?.(w.address) ?? null;
    if (p.role === 'spender') {
      if (contract === false) raise('DO_NOT_SIGN', 'the spender is a plain wallet, not a contract: a classic drainer pattern');
      else raise('REVIEW', s.details?.some((d) => d.amount >= UNLIMITED_AT) ? 'unlimited allowance to an unknown spender' : 'unknown spender (not the router)');
    } else if (p.role === 'pull') {
      if (contract === false) raise('DO_NOT_SIGN', 'moves tokens from your wallet straight to a plain wallet');
      else raise('REVIEW', 'moves tokens from your wallet to an address that is not you');
    } else if (p.role === 'fee') {
      if (s.percent > 1) raise('REVIEW', `pays ${s.percent}% to an address that is not you`);
      else if (!note) note = 'a fee to an address that is not you';
    } else raise('REVIEW', 'sends to an address that is not you');
  }
  if (s.kind === 'pull' && env.you && s.transfers.some((t) => t.from && lc(t.from) !== lc(env.you))) raise('REVIEW', 'pulls from an account that is not you: the router refuses this and the transaction would fail');
  // no minimum output: the swap accepts any price, so a sandwich or a bad pool can take almost all of it
  // (a swap step without a readable limit counts as one with none)
  if (s.kind === 'swap' && s.exact === 'in' && !(typeof s.limit === 'bigint' && s.limit > 1n)) raise('REVIEW', 'no minimum output: the swap accepts any price');
  if (s.kind === 'permit') {
    const sp = resolve(s.spender, env, s.raw);
    const exp = s.details.reduce((m, d) => (d.expiration > m ? d.expiration : m), 0n);
    const unlimited = s.details.some((d) => d.amount >= UNLIMITED_AT);
    if (sp.who !== 'other' && unlimited && exp > BigInt(now + 30 * DAY)) raise('REVIEW', exp > 253_402_300_799n ? 'unlimited allowance with no end date' : `unlimited allowance for ${Math.round((Number(exp) - now) / DAY)} days`);
    if (sp.who === 'router' && env.canonical === false) raise('REVIEW', 'allowance to a contract that is not a canonical Universal Router');
  }
  return { verdict, note };
}

/**
 * The verdicts of all steps of one router call: judgeStep for each, then the rules that need several steps.
 * Fees (PAY_PORTION / PAY_PORTION_FULL_PRECISION to an address that is not you or the router): each takes a share of what
 * the router holds at that moment, so shares compound. Review carefully when the fees to one recipient in one token add
 * up to more than 1%, when there is more than one fee step, or when a fee recipient is also named by another step.
 */
export function judgeSteps(steps, facts = {}, env = {}) {
  const out = steps.map((s) => judgeStep(s, facts, env));
  const raise = (i, v, n) => { const cur = out[i]; if (RANK[v] > RANK[cur.verdict]) out[i] = { verdict: v, note: n }; else if (RANK[v] === RANK[cur.verdict] && v !== 'SAFE_TO_SIGN' && !cur.note) out[i] = { ...cur, note: n }; };
  const fees = steps.map((s, i) => ({ s, i, w: s.kind === 'portion' ? resolve(s.recipient, env) : null })).filter((x) => x.w?.who === 'other');
  const sym = (t) => (lc(t) === ZERO ? env.native || 'ETH' : facts.symbol?.(t) ?? short(lc(t)));
  const groups = new Map();
  for (const f of fees) { const k = `${lc(f.s.token)}:${f.w.address}`; groups.set(k, [...(groups.get(k) || []), f]); }
  for (const list of groups.values()) {
    const share = 1 - list.reduce((left, f) => left * (1 - f.s.percent / 100), 1);
    if (share > 0.01 + 1e-12) for (const f of list) raise(f.i, 'REVIEW', `fees to ${f.w.text} add up to ${(share * 100).toFixed(2).replace(/\.?0+$/, '')}% of the router's ${sym(f.s.token)}`);
  }
  if (fees.length > 1) for (const f of fees) raise(f.i, 'REVIEW', `${fees.length} fee steps to addresses that are not you`);
  for (const f of fees) {
    const other = steps.findIndex((s, j) => j !== f.i && stepParties(s).some((p) => resolve(p.address, env, p.raw).address === f.w.address) && !(s.kind === 'portion'));
    if (other >= 0) raise(f.i, 'REVIEW', `the fee recipient ${f.w.text} is also named in step ${steps[other].ref}`);
  }
  for (const [i, note] of routerHeldDrains(steps, facts, env)) raise(i, 'DO_NOT_SIGN', note);
  return out;
}

/**
 * Value the plan put in the router's hands, and steps that pass it on to a plain wallet (red team AE). Steps run in order
 * (sub-plans and v4 actions are in the flat list where they run). The router holds: tokens pulled from you (Permit2 to
 * the router, a v4 settle you pay), swap outputs left with the router (a swap to the router, a v4 swap's output), coin
 * wrapped for the router, and the coin sent with the call (env.value). A later SWEEP, TRANSFER, PAY_PORTION, UNWRAP_WETH
 * or v4 take that sends it to a plain wallet (no code, not you) is a drainer's route through the router: Do not sign.
 * Not counted as a drain (the per-step rules still apply): fees that add up to 1% or less of the router's balance of that
 * token, and a fixed amount of 1% or less of what is known to be held. Returns [[index, note]].
 */
export function routerHeldDrains(steps, facts = {}, env = {}) {
  const held = new Map(); // token -> { amount (known lower bound), unknown }
  const hold = (t, amount) => {
    const k = lc(t), h = held.get(k) ?? { amount: 0n, unknown: false };
    if (typeof amount === 'bigint' && amount > 0n && amount < CONTRACT_BALANCE) h.amount += amount; else h.unknown = true;
    held.set(k, h);
  };
  if (typeof env.value === 'bigint' && env.value > 0n) hold(ZERO, env.value);
  const shares = new Map(); // `${token}:${recipient}` -> share of the router's balance paid so far (fees compound)
  const plain = (a) => { const w = resolve(a, env); return w.who === 'other' && facts.isContract?.(w.address) === false ? w : null; };
  const small = (amount, h) => typeof amount === 'bigint' && amount > 0n && amount < CONTRACT_BALANCE && h.amount > 0n && amount * 100n <= h.amount;
  const found = [];
  steps.forEach((s, i) => {
    const w = ['sweep', 'transfer', 'portion', 'unwrap', 'take'].includes(s.kind) ? plain(s.recipient) : null;
    if (w) {
      const h = s.kind === 'unwrap' ? null : held.get(lc(s.token)) ?? null;
      let drain = false;
      if (s.kind === 'unwrap') drain = held.size > 0; // unwraps the router's wrapped coin, from whichever source
      else if (h && s.kind === 'sweep') drain = true;
      else if (h && s.percent != null) {
        const k = `${lc(s.token)}:${w.address}`;
        const share = 1 - (1 - (shares.get(k) ?? 0)) * (1 - s.percent / 100);
        shares.set(k, share);
        drain = share > 0.01 + 1e-12;
      } else if (h) drain = (s.kind === 'take' && s.amount === 0n) || !small(s.amount, h); // a v4 take of 0 takes all owed
      if (drain) found.push([i, `sends what this transaction took from your wallet (or your swap's output) on to ${w.text}, a plain wallet that is not you: a drainer pattern`]);
    }
    // what this step leaves with the router
    if (s.kind === 'pull') { for (const t of s.transfers) if (resolve(t.recipient, env, s.raw).who === 'router' && (!t.from || !env.you || lc(t.from) === lc(env.you))) hold(t.token, t.amount); }
    else if (s.kind === 'swap' && (s.v4 || resolve(s.recipient, env).who === 'router')) hold(s.tokenOut, s.exact === 'in' ? s.limit : s.amount);
    else if (s.kind === 'wrap' && resolve(s.recipient, env).who === 'router') hold('wrapped-native', s.amount);
    else if (s.kind === 'v4') for (const x of s.settles ?? []) hold(x.token, x.amount);
  });
  return found;
}

/**
 * Exact-in swaps whose minimum output is far below what the simulation shows arriving (more than 5% less): a loose
 * limit lets a sandwich or a bad pool take the difference. `inflow(token)` → the simulated amount of that token reaching
 * you, in token units (BigInt), or null when the simulation does not show it. Returns [{ index, verdict, note }].
 */
export function slippageFindings(steps, inflow, env = {}) {
  const groups = new Map();
  steps.forEach((s, i) => {
    if (s.kind !== 'swap' || s.exact !== 'in' || !s.tokenOut || s.limit <= 1n) return;
    const w = s.v4 ? { who: 'you' } : resolve(s.recipient, env);
    if (w.who === 'other') return; // the output does not come to you: nothing to compare with
    const k = lc(s.tokenOut);
    groups.set(k, [...(groups.get(k) || []), i]);
  });
  const found = [];
  for (const [token, idx] of groups) {
    const got = inflow(token);
    if (got == null || got <= 0n) continue;
    const min = idx.reduce((a, i) => a + steps[i].limit, 0n);
    if (min * 100n < got * 95n) {
      const below = Number(((got - min) * 10000n) / got) / 100;
      for (const i of idx) found.push({ index: i, verdict: 'REVIEW', note: `the minimum output is ${below}% below what the simulation shows arriving` });
    }
  }
  return found;
}
