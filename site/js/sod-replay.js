// Sign or Don't? · runs Leeway Guard's own background.js (site/js/guard/, copied byte for byte from extension/ by
// `npm run sync-site`) with no network: the same shims the extension's offline tests use (extension/test/router.test.mjs,
// permit2.test.mjs, eip7702.test.mjs).
//   - chrome.*: an in-memory storage.local (the "addresses you used before" list a case starts with) and the message
//     listener background.js registers; analyze() sends it the same { type: 'analyze', payload } the overlay sends.
//   - fetch: answers from the case's recorded tape (which addresses have code, what GoPlus flags, the simulation's logs,
//     token reads), shaped exactly like the test mocks. Anything else gets the tests' empty answer; nothing is sent.
// The pages' Content-Security-Policy (connect-src 'none' on Sign or Don't?, 'self' on the Guard demo) blocks real
// requests to other hosts anyway.
// Works in the browser and in Node 18+ (the drift test loads this same file).

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const pad = (a) => String(a).slice(2).toLowerCase().padStart(64, '0');
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const lc = (s) => String(s ?? '').toLowerCase();
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const FLAG = { phishing_activities: '1', stealing_attack: '1', contract_address: '1' };

/**
 * The recorded network for one case (every field optional):
 *   eoas:     addresses with no code (eth_getCode '0x'); every other address answers '0x6080' (a contract)
 *   flagged:  addresses GoPlus address_security reports (phishing activities, stealing attack)
 *   logs:     [{ token, from, to, amount }] Transfer logs of the simulation, in order (router.test.mjs simLogs)
 *   approvalLogs: true: every approve(spender, amount) call logs its Approval (eip7702.test.mjs)
 *   unfunded: senders with no balance: a simulation in which one sends value is refused with -38014 "insufficient
 *             funds", unless the request overrides that sender's balance (the Guard live demo's empty demo account)
 *   calls:    { '<token>': { '<calldata>': '<uint256 as decimal string>' } } eth_call answers (permit2.test.mjs supply,
 *             balance); a key ending in '*' matches calldata that starts with it
 *   prices:   { '<DefiLlama coin key>': usd } fixed recorded USD prices ('coingecko:ethereum', 'base:0x…'), answered
 *             in DefiLlama's shape; without it a price lookup gets the empty answer (the card says it could not price)
 */
export function replayFetch(getTape) {
  return async (url, init = {}) => {
    const tape = getTape() || {};
    const s = String(url);
    if (s.includes('gopluslabs')) {
      const m = /address_security\/(0x[0-9a-fA-F]{40})/.exec(s);
      const flagged = new Set((tape.flagged || []).map(lc));
      return json({ code: 1, result: m && flagged.has(lc(m[1])) ? { ...FLAG } : {} });
    }
    if (s.includes('coins.llama.fi/prices/current/')) {
      const keys = decodeURIComponent(s.split('/prices/current/')[1].split('?')[0]).split(',');
      const prices = Object.fromEntries(Object.entries(tape.prices || {}).map(([k, v]) => [lc(k), v]));
      return json({ coins: Object.fromEntries(keys.filter((k) => lc(k) in prices).map((k) => [k, { price: prices[lc(k)], confidence: 0.99 }])) });
    }
    if (!s.includes('publicnode.com')) return json({});
    const { method, params } = JSON.parse(init.body);
    if (method === 'eth_simulateV1') {
      // an unfunded sender that sends value: the node refuses the whole simulation, as a live one does (-38014), unless
      // the request overrides that sender's balance (Guard's tracing-only re-run)
      const unfunded = new Set((tape.unfunded || []).map(lc));
      const funded = (a) => params[0].blockStateCalls.some((b) => b.stateOverrides?.[a]?.balance != null || b.stateOverrides?.[lc(a)]?.balance != null);
      const broke = params[0].blockStateCalls.some((b) => b.calls.some((c) => unfunded.has(lc(c.from)) && BigInt(c.value || 0) > 0n && !funded(c.from)));
      if (broke) return json({ jsonrpc: '2.0', id: 1, error: { code: -38014, message: 'insufficient funds for gas * price + value' } });
      const logs = (tape.logs || []).map((l, k) => ({ address: l.token, topics: [T_TRANSFER, '0x' + pad(l.from), '0x' + pad(l.to)], data: '0x' + word(l.amount), logIndex: '0x' + k.toString(16) }));
      return ok(params[0].blockStateCalls.map((b, i) => ({
        number: '0x' + (16 + i).toString(16),
        calls: b.calls.map((c) => {
          const d = String(c.input || c.data || '0x');
          const approval = tape.approvalLogs && d.startsWith('0x095ea7b3') ? [{ address: c.to, topics: [T_APPROVAL, '0x' + pad(c.from || '0x0'), '0x' + d.slice(10, 74)], data: '0x' + d.slice(74, 138), logIndex: '0x0' }] : [];
          return { status: '0x1', gasUsed: '0x5208', logs: [...logs, ...approval], returnData: '0x' + '0'.repeat(64) };
        }),
      })));
    }
    if (method === 'eth_getCode') return ok(new Set((tape.eoas || []).map(lc)).has(lc(params[0])) ? '0x' : '0x6080');
    if (method === 'eth_gasPrice') return ok('0x3b9aca00');
    if (method === 'eth_estimateGas') return ok('0x5208');
    if (method === 'eth_call') {
      const table = Object.fromEntries(Object.entries(tape.calls || {}).map(([k, v]) => [lc(k), v]));
      const answers = table[lc(params[0]?.to)] || {};
      const data = lc(params[0]?.data);
      for (const [k, v] of Object.entries(answers)) {
        if (k.endsWith('*') ? data.startsWith(lc(k.slice(0, -1))) : data === lc(k)) return ok('0x' + word(v));
      }
    }
    return ok('0x');
  };
}

/** The chrome.* surface background.js touches, with storage.local in memory (the shape of the tests' stub). */
export function chromeStub(store) {
  const stub = { onMessage: null };
  stub.api = {
    storage: { local: {
      get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); },
      set: async (o) => { Object.assign(store, structuredClone(o)); },
      remove: async (k) => { for (const x of [k].flat()) delete store[x]; },
    } },
    runtime: { onMessage: { addListener: (f) => { stub.onMessage = f; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
    contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
    tabs: { sendMessage: async () => {} },
  };
  return stub;
}

/**
 * Loads one copy of background.js behind the shims and returns analyze(built), where `built` is what a case's build()
 * returns: { payload, tape, recipients }. `load` imports the module (the site copy by default; the drift test also
 * passes the extension's own file). Requests are analysed one at a time, so each sees its own tape and memory.
 */
// The replay stands in for fetch only while background.js loads and while one analysis runs, then the page's own fetch
// is put back: before 1.5.4 it stayed replaced, so after the first quiz answer the feedback form's tickets and the opt-in
// pageview went to the tape and were lost (round 1, report 56). Nested runs (two booted copies) share one swap.
let swaps = 0, pageFetch;
async function withReplay(getTape, fn) {
  if (swaps++ === 0) pageFetch = globalThis.fetch;
  globalThis.fetch = replayFetch(getTape);
  try { return await fn(); } finally {
    if (--swaps === 0) { globalThis.fetch = pageFetch; pageFetch = undefined; }
  }
}
export async function bootGuard(load = () => import('./guard/background.js')) {
  const store = {};
  let tape = null;
  const stub = chromeStub(store);
  // background.js reads globalThis.browser ?? globalThis.chrome once, when it loads; both are put back afterwards
  const prev = { browser: globalThis.browser, chrome: globalThis.chrome };
  globalThis.browser = stub.api;
  globalThis.chrome = stub.api;
  try { await withReplay(() => tape, load); } finally {
    for (const k of ['browser', 'chrome']) { if (prev[k] === undefined) delete globalThis[k]; else globalThis[k] = prev[k]; }
  }
  if (typeof stub.onMessage !== 'function') throw new Error('background.js did not register its message listener');
  let queue = Promise.resolve();
  const run = async ({ payload, tape: t, recipients = [] }) => {
    for (const k of Object.keys(store)) delete store[k];
    if (recipients.length) store.recipients = recipients.map((address, i) => ({ address: lc(address), lastUsed: Date.now() - (i + 1) * 86_400_000, count: 3 }));
    tape = t || {};
    // globalThis.fetch = replayFetch(...) for this analysis only (another copy of background.js may have been booted since)
    // the verdict only: Guard also hands back a fresh random request id for the card's decision, which a replay never sends
    const r = await withReplay(() => tape, () => new Promise((res) => stub.onMessage({ type: 'analyze', payload }, {}, res)));
    if (r && typeof r === 'object') delete r.request_id;
    return r;
  };
  return { analyze: (built) => (queue = queue.then(() => run(built), () => run(built))) };
}
