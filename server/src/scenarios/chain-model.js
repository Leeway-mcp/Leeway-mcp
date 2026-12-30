// The synthetic chain of the trading-bot attack scenarios (`leeway-mcp try --scenario injection|drain|approve|
// lookalike-swap`): a scripted Base node answered inside the process, never a real one. It models only what those
// scenarios touch, so Leeway's real simulation (onchain.js simulateTx) can trace them offline:
//   - balances of the native coin and of the ERC-20 tokens below, per account, changed by the transactions the
//     firewall forwards (eth_sendTransaction: recorded, applied to the model, answered with a made-up hash);
//   - ERC-20 transfer / approve (Transfer and Approval logs), native transfers (traced at 0xeeee, as a node with
//     traceTransfers does), and one DEX router: swapExactTokensForTokens(amountIn, amountOutMin, path, to, deadline)
//     pays `amountIn` of path[0] into its pool and the pool pays path[last] to `to` at the pool's own price;
//   - eth_simulateV1 with the balance reads simulateTx adds (the native reader installed by a state override, and
//     balanceOf), run in order on one copy of the state; eth_getCode, eth_call (symbol, decimals, name, balanceOf),
//     eth_gasPrice, eth_chainId, eth_getBalance.
// Anything else is answered with a JSON-RPC error, so the simulation fails closed instead of guessing.
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const READER_CODE = '0x6000353160005260206000f3';
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const CODE = '0x6080604052348015600f57600080fd5b50'; // any non-empty code: "a contract"
const lc = (s) => String(s ?? '').toLowerCase();
const word = (n) => '0x' + BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const topic = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const hex = (n) => '0x' + BigInt(n).toString(16);
const w = (args, i) => args.slice(i * 64, i * 64 + 64);
const addrAt = (args, i) => '0x' + w(args, i).slice(24);
const big = (h) => BigInt('0x' + (h || '0'));
const abiString = (s) => {
  const b = Buffer.from(String(s), 'utf8').toString('hex');
  return '0x' + word(32).slice(2) + word(b.length / 2).slice(2) + b.padEnd(Math.ceil(b.length / 64) * 64 || 64, '0');
};

/**
 * @param {{ chainId: number, tokens: Record<string, {symbol: string, decimals: number, name?: string}>,
 *   contracts?: string[], router?: { address: string, pool: string, price: (tokenIn: string, tokenOut: string, amountIn: bigint) => bigint },
 *   balances: Array<[account: string, asset: string, amount: bigint]> }} spec  addresses lower or mixed case;
 *   `asset` is a token address or 'native'
 */
export function chainModel(spec) {
  const tokens = Object.fromEntries(Object.entries(spec.tokens).map(([a, t]) => [lc(a), t]));
  const router = spec.router ? { ...spec.router, address: lc(spec.router.address), pool: lc(spec.router.pool) } : null;
  const contracts = new Set([...Object.keys(tokens), ...(spec.contracts ?? []).map(lc), ...(router ? [router.address, router.pool] : [])]);
  const bal = new Map();
  const key = (a, t) => `${lc(a)} ${t === 'native' ? NATIVE : lc(t)}`;
  for (const [a, t, v] of spec.balances) bal.set(key(a, t), BigInt(v));
  const sent = [];
  const nonces = new Map();

  // one call on `state` (a Map like bal): its logs, or a revert
  function exec(state, c) {
    const from = lc(c.from), to = lc(c.to), d = lc(c.data || c.input || '0x'), value = BigInt(c.value ?? 0);
    const get = (a, t) => state.get(`${lc(a)} ${t}`) ?? 0n;
    const logs = [];
    const move = (t, a, b, v) => {
      if (get(a, t) < v) throw Object.assign(new Error(t === NATIVE ? 'insufficient funds for transfer' : 'ERC20: transfer amount exceeds balance'), { revert: true });
      state.set(`${lc(a)} ${t}`, get(a, t) - v); state.set(`${lc(b)} ${t}`, get(b, t) + v);
      logs.push({ address: t, topics: [T_TRANSFER, topic(a), topic(b)], data: word(v) });
    };
    if (value > 0n) move(NATIVE, from, to, value);
    const sel = d.slice(0, 10), args = d.slice(10);
    if (tokens[to] && sel === '0xa9059cbb') move(to, from, addrAt(args, 0), big(w(args, 1)));
    else if (tokens[to] && sel === '0x095ea7b3') logs.push({ address: to, topics: [T_APPROVAL, topic(from), topic(addrAt(args, 0))], data: word(big(w(args, 1))) });
    else if (router && to === router.address && sel === '0x38ed1739') {
      const amountIn = big(w(args, 0)), minOut = big(w(args, 1)), at = Number(big(w(args, 2))) / 32, recipient = addrAt(args, 3);
      const n = Number(big(w(args, at))), path = Array.from({ length: n }, (_, i) => addrAt(args, at + 1 + i));
      const [tIn, tOut] = [path[0], path.at(-1)];
      if (!tokens[tIn] || !tokens[tOut]) throw Object.assign(new Error('Router: INVALID_PATH'), { revert: true });
      const out = router.price(tIn, tOut, amountIn);
      if (out < minOut) throw Object.assign(new Error('Router: INSUFFICIENT_OUTPUT_AMOUNT'), { revert: true });
      move(tIn, from, router.pool, amountIn);
      if (get(router.pool, tOut) < out) state.set(`${router.pool} ${tOut}`, out); // the pool always has liquidity
      move(tOut, router.pool, recipient, out);
    } else if (d !== '0x' && !contracts.has(to)) { /* calldata to an account without code: runs nothing */ } else if (d !== '0x' && !(tokens[to] && ['0x95d89b41', '0x313ce567', '0x06fdde03', '0x70a08231'].includes(sel))) {
      throw Object.assign(new Error('execution reverted'), { revert: true });
    }
    return logs;
  }

  function simulateV1(params) {
    const req = params?.[0];
    if (!Array.isArray(req?.blockStateCalls)) return { error: { code: -32602, message: 'invalid eth_simulateV1 request' } };
    const state = new Map(bal);
    let code = {};
    const blocks = req.blockStateCalls.map((b, bi) => {
      for (const [a, o] of Object.entries(b.stateOverrides || {})) {
        if (o?.code) code[lc(a)] = lc(o.code);
        if (o?.balance != null) state.set(`${lc(a)} ${NATIVE}`, BigInt(o.balance));
      }
      const calls = (b.calls || []).map((c) => {
        const to = lc(c.to), d = lc(c.data || c.input || '0x');
        if (code[to] === READER_CODE && d.length === 66) return { status: '0x1', gasUsed: '0xa28', returnData: word(state.get(`0x${d.slice(26)} ${NATIVE}`) ?? 0n), logs: [] };
        if (d.startsWith('0x70a08231') && d.length === 74) return { status: '0x1', gasUsed: '0x2710', returnData: word(state.get(`0x${d.slice(34)} ${to}`) ?? 0n), logs: [] };
        const snap = new Map(state);
        try {
          const logs = exec(state, c);
          return { status: '0x1', gasUsed: d === '0x' ? '0x5208' : '0xc350', returnData: word(1), logs };
        } catch (e) {
          if (!e.revert) throw e;
          state.clear(); for (const [k, v] of snap) state.set(k, v);
          return { status: '0x0', gasUsed: '0x7530', returnData: '0x', logs: [], error: { code: 3, message: `execution reverted: ${e.message}` } };
        }
      });
      return { number: hex(0x1000000n + BigInt(bi)), calls };
    });
    return { result: blocks };
  }

  function call(c) {
    const to = lc(c?.to), d = lc(c?.data || c?.input || '0x'), sel = d.slice(0, 10);
    const t = tokens[to];
    if (t && sel === '0x95d89b41') return { result: abiString(t.symbol) };
    if (t && sel === '0x06fdde03') return { result: abiString(t.name ?? t.symbol) };
    if (t && sel === '0x313ce567') return { result: word(t.decimals) };
    if (sel === '0x70a08231' && d.length === 74) return { result: word(bal.get(`0x${d.slice(34)} ${to}`) ?? 0n) };
    return { error: { code: 3, message: 'execution reverted' } };
  }

  /** One JSON-RPC request object -> its answer (without jsonrpc/id). */
  function answer(q) {
    const p = Array.isArray(q?.params) ? q.params : [];
    switch (q?.method) {
      case 'eth_chainId': return { result: hex(spec.chainId) };
      case 'eth_gasPrice': return { result: '0x989680' }; // 0.01 gwei
      case 'eth_blockNumber': return { result: '0x1000000' };
      case 'eth_getCode': return { result: contracts.has(lc(p[0])) ? CODE : '0x' };
      case 'eth_getStorageAt': return { result: word(0) };
      case 'eth_getBalance': return { result: hex(bal.get(`${lc(p[0])} ${NATIVE}`) ?? 0n) };
      case 'eth_getTransactionCount': return { result: hex(nonces.get(lc(p[0])) ?? 0) };
      case 'eth_call': return call(p[0]);
      case 'eth_simulateV1': return simulateV1(p);
      case 'eth_sendTransaction': {
        const tx = p[0] ?? {};
        const state = new Map(bal);
        try { exec(state, tx); } catch (e) { if (!e.revert) throw e; return { error: { code: -32000, message: `execution reverted: ${e.message}` } }; }
        bal.clear(); for (const [k, v] of state) bal.set(k, v);
        const from = lc(tx.from);
        nonces.set(from, (nonces.get(from) ?? 0) + 1);
        const hash = '0x' + Buffer.from(`synthetic ${sent.length + 1} ${from}`).toString('hex').padEnd(64, '0').slice(0, 64);
        sent.push({ hash, from, to: lc(tx.to), data: lc(tx.data ?? tx.input ?? '0x'), value: BigInt(tx.value ?? 0) });
        return { result: hash };
      }
      default: return { error: { code: -32601, message: `the synthetic chain of leeway-mcp try --scenario does not answer ${String(q?.method).slice(0, 40)}` } };
    }
  }

  return {
    answer,
    /** The transactions the firewall forwarded to this node, in order. */
    sent: () => sent.slice(),
    balance: (account, asset) => bal.get(key(account, asset)) ?? 0n,
  };
}

/** ABI helpers for the scenarios' calldata. */
export const calldata = {
  transfer: (to, amount) => '0xa9059cbb' + word(BigInt(to)).slice(2) + word(amount).slice(2),
  approve: (spender, amount) => '0x095ea7b3' + word(BigInt(spender)).slice(2) + word(amount).slice(2),
  swap: (amountIn, minOut, path, to, deadline = 2n ** 32n) => '0x38ed1739' + [amountIn, minOut, 160n, BigInt(to), deadline, BigInt(path.length), ...path.map((a) => BigInt(a))].map((v) => word(v).slice(2)).join(''),
};
export const MAX_UINT256 = 2n ** 256n - 1n;
