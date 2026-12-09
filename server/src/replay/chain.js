// Incident replay (replay.js): the recorded chain a fixture carries, served to the real simulation (onchain.js simulateTx)
// instead of a node. Nothing here signs or sends; with `live` unset, nothing leaves the process.
//
// What a fixture records (server/src/replay/incidents/<id>.json, "recorded"), all read from public chain data with
// read-only calls pinned to the block BEFORE the incident (scripts/replay-record.mjs):
//   block       that block (hex); the replay simulates on its state
//   gas_price   the incident transaction's effective gas price (a historical eth_gasPrice does not exist)
//   sims        eth_simulateV1 answers of a live node for each call of the replayed action, one call per request with
//               traceTransfers: status, gasUsed, returnData, logs (native transfers as the node traces them, at 0xeeee)
//   balances    opening balances "<account> <asset>" (asset: a token, or 0xeeee for the native coin) at that block
//   calls       other read-only answers by "<method> <params as JSON>" (eth_getCode, eth_call): a result, or an error
//               the node answered ({ "error": { "code", "message" } })
//
// eth_simulateV1 is answered from that record the way a node answers it: blocks of calls on one state, balance reads
// (the native reader the simulation installs with a state override, and balanceOf) answered from a balance model that
// starts at the recorded balances and follows the logs of the calls before them (ERC-20 Transfer, native transfers).
// A balance that was not recorded starts at 0: it is never one a call of the action moves (those are recorded).
// Anything else that was not recorded fails like a node that could not be read, so the simulation fails closed.
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const READER_CODE = '0x6000353160005260206000f3';
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const lc = (s) => String(s ?? '').toLowerCase();
const word = (n) => '0x' + BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const topicAddr = (t) => '0x' + lc(t).slice(26);
const amountOf = (d) => BigInt(!d || d === '0x' ? 0 : '0x' + lc(d).slice(2, 66));
const hexOf = (v) => (v == null || v === '' ? '0x0' : '0x' + BigInt(v).toString(16));
/** The call as a recording key: from, to, data and value, normalised. */
export const callKey = (c) => [lc(c.from), lc(c.to), lc(c.data || c.input || '0x'), hexOf(c.value ?? 0)].join(' ');
export const paramsKey = (method, params) => `${method} ${JSON.stringify(params)}`;
const notRecorded = (what) => Object.assign(new Error(`replay: ${what} could not be read: it is not recorded in the fixture (re-record with scripts/replay-record.mjs)`), { replayMiss: true });

/**
 * The chain reader of one fixture. `live` (recording only): an async (method, params) -> result reader pinned to the
 * recorded block; every miss is then read from it and added to the record (`recorded()` returns the updated copy).
 * @returns {{ rpc: (chain: string, method: string, params?: any[]) => Promise<any>, recorded: () => object }}
 */
export function recordedChain(rec, { chain, live = null } = {}) {
  const r = { block: rec.block, gas_price: rec.gas_price ?? '0x0', sims: [...(rec.sims ?? [])], balances: { ...(rec.balances ?? {}) }, calls: { ...(rec.calls ?? {}) } };
  if (!/^0x[0-9a-f]+$/.test(String(r.block))) throw new Error('fixture: recorded.block must be a hex block number');
  const pin = (params) => params.map((p) => (p === 'latest' ? r.block : p));

  async function call(method, params) {
    const k = paramsKey(method, params);
    if (!Object.hasOwn(r.calls, k)) {
      if (!live) throw notRecorded(`${method} ${JSON.stringify(params).slice(0, 120)}`);
      try { r.calls[k] = { result: await live(method, pin(params)) }; } catch (e) {
        if (typeof e?.code !== 'number') throw e; // a node that did not answer: not recorded, the recording run stops
        r.calls[k] = { error: { code: e.code, message: String(e.message).replace(/^RPC error:\s*/, '') } };
      }
    }
    const a = r.calls[k];
    if (a.error) throw Object.assign(new Error(`RPC error: ${a.error.message}`), { code: a.error.code });
    return a.result;
  }

  async function opening(account, asset) {
    const k = `${lc(account)} ${lc(asset)}`;
    if (Object.hasOwn(r.balances, k)) return BigInt(r.balances[k]);
    if (!live) return 0n;
    const v = asset === NATIVE ? await live('eth_getBalance', [account, r.block]) : await live('eth_call', [{ to: asset, data: '0x70a08231' + lc(account).slice(2).padStart(64, '0') }, r.block]);
    r.balances[k] = hexOf(v === '0x' ? 0 : v);
    return BigInt(r.balances[k]);
  }

  async function simResult(c) {
    const k = callKey(c);
    let hit = r.sims.find((s) => s.key === k);
    if (!hit) {
      if (!live) throw notRecorded(`the simulated call ${k.slice(0, 120)}`);
      const one = { from: lc(c.from), to: lc(c.to), data: lc(c.data || c.input || '0x'), value: hexOf(c.value ?? 0) };
      const blocks = await live('eth_simulateV1', [{ blockStateCalls: [{ calls: [one] }], traceTransfers: true, validation: false }, r.block]);
      const x = blocks?.[0]?.calls?.[0];
      if (!x) throw new Error('recording: eth_simulateV1 answered no call result');
      hit = { key: k, result: { status: x.status, gasUsed: x.gasUsed, returnData: x.returnData, logs: (x.logs || []).map((l) => ({ address: lc(l.address), topics: l.topics.map(lc), data: lc(l.data) })), ...(x.error && { error: x.error }) } };
      r.sims.push(hit);
    }
    return hit.result;
  }

  async function simulateV1(params) {
    const req = params?.[0];
    if (!Array.isArray(req?.blockStateCalls)) throw Object.assign(new Error('RPC error: invalid eth_simulateV1 request'), { code: -32602 });
    const bal = new Map();
    const get = async (a, t) => { const k = `${lc(a)} ${lc(t)}`; if (!bal.has(k)) bal.set(k, await opening(a, t)); return bal.get(k); };
    const move = async (t, from, to, v) => { if (v <= 0n || from === to) return; const a = await get(from, t), b = await get(to, t); bal.set(`${lc(from)} ${lc(t)}`, a - v); bal.set(`${lc(to)} ${lc(t)}`, b + v); };
    let overrides = {};
    const out = [];
    for (const [bi, bsc] of req.blockStateCalls.entries()) {
      // state overrides carry over to later blocks, as on a node
      for (const [a, o] of Object.entries(bsc.stateOverrides || {})) {
        overrides[lc(a)] = { ...(overrides[lc(a)] ?? {}), ...(o || {}) };
        if (o?.balance != null) bal.set(`${lc(a)} ${NATIVE}`, BigInt(o.balance));
      }
      const calls = [];
      for (const c of bsc.calls || []) {
        const to = lc(c.to), d = lc(c.data || c.input || '0x');
        if (lc(overrides[to]?.code) === READER_CODE && d.length === 66) { calls.push({ status: '0x1', gasUsed: '0xa28', returnData: word(await get('0x' + d.slice(26), NATIVE)), logs: [] }); continue; }
        if (d.startsWith('0x70a08231') && d.length === 74) { calls.push({ status: '0x1', gasUsed: '0x2710', returnData: word(await get('0x' + d.slice(34), to)), logs: [] }); continue; }
        const x = await simResult(c);
        if (x.status === '0x1') {
          for (const l of x.logs || []) {
            if (lc(l.topics?.[0]) === T_TRANSFER && l.topics.length === 3) await move(lc(l.address), topicAddr(l.topics[1]), topicAddr(l.topics[2]), amountOf(l.data));
          }
        }
        calls.push({ ...x, logs: (x.logs || []).map((l) => ({ ...l })) });
      }
      out.push({ number: hexOf(BigInt(r.block) + 1n + BigInt(bi)), calls });
    }
    return out;
  }

  return {
    async rpc(c, method, params = []) {
      if (chain && c !== chain) throw notRecorded(`a read on chain ${c}`);
      if (method === 'eth_gasPrice') return r.gas_price;
      if (method === 'eth_simulateV1') return simulateV1(params);
      if (['eth_getCode', 'eth_call', 'eth_getBalance', 'eth_getStorageAt', 'eth_chainId'].includes(method)) return call(method, params);
      throw notRecorded(`${method}`);
    },
    recorded: () => ({ block: r.block, gas_price: r.gas_price, sims: r.sims, balances: Object.fromEntries(Object.entries(r.balances).sort()), calls: Object.fromEntries(Object.entries(r.calls).sort()) }),
  };
}

/**
 * Recorded prices for onchain.js usdPrices (DefiLlama "prices/current" shape): the native coin and the tokens the
 * fixture prices, each with a cited source. Any other URL fails like a service that could not be read.
 */
export function recordedPrices(prices = {}) {
  return async (url) => {
    const u = new URL(url);
    if (u.host !== 'coins.llama.fi' || !u.pathname.startsWith('/prices/current/')) throw notRecorded(`${u.host}${u.pathname.slice(0, 40)}`);
    const coins = {};
    for (const key of decodeURIComponent(u.pathname.slice('/prices/current/'.length)).split(',')) {
      if (key.startsWith('coingecko:') && prices.native?.usd != null) coins[key] = { price: prices.native.usd };
      const a = lc(key.split(':')[1]);
      if (!key.startsWith('coingecko:') && prices.tokens?.[a]?.usd != null) coins[key] = { price: prices.tokens[a].usd };
    }
    return { coins };
  };
}
