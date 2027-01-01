import './webcrypto.mjs';
// Network errors are not reverts. Offline: global fetch is mocked, the extension's real data layer
// (lib/chains.js) and shared core (lib/onchain.js) run against it, and background.js is loaded with
// a stub `chrome` API. Proves the three outcomes:
//   fetch failure / HTTP 429 / JSON-RPC rate limit → "Could not check" (ERROR), stored in history,
//   counted as `failed`, never as checked;  a JSON-RPC execution revert → "Will fail" (WILL_REVERT).
// Usage: node test/simulation-errors.test.mjs
import { simulateTx, rpcFailure } from '../lib/onchain.js';
import { ctx } from '../lib/chains.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const FROM = '0x' + '1'.repeat(40), TO = '0x' + '2'.repeat(40);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// scenario: (method) => Response | throws. Price APIs answer {} so only the RPC decides.
let rpcAnswer = () => json({ jsonrpc: '2.0', id: 1, result: '0x' });
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).includes('publicnode.com')) return json({});
  const { method } = JSON.parse(init.body);
  return rpcAnswer(method);
};
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const rpcErr = (code, message) => json({ jsonrpc: '2.0', id: 1, error: { code, message } });
const base = (method) => (method === 'eth_getCode' ? ok('0x') : method === 'eth_gasPrice' ? ok('0x3b9aca00') : method === 'eth_estimateGas' ? ok('0x5208') : null);
const sim = () => simulateTx(ctx, { chain: 'base', from: FROM, to: TO, data: '0x', valueWei: 0n });

/* ---------- 1. the shared core ---------- */
rpcAnswer = () => { throw new TypeError('fetch failed'); };
let r = await sim();
check('fetch failure → status unavailable, verdict SIMULATION_UNAVAILABLE (not WILL_REVERT)', r.status === 'unavailable' && r.verdict === 'SIMULATION_UNAVAILABLE', `${r.verdict} · ${r.error}`);
check('an unavailable simulation is never safe: policy deny', r.policy.decision === 'deny' && !r.revert_reason);

rpcAnswer = () => json({ error: 'slow down' }, 429);
r = await sim();
check('HTTP 429 from the RPC → unavailable', r.status === 'unavailable' && /429/.test(r.error), r.error);

rpcAnswer = (m) => base(m) ?? rpcErr(-32005, 'rate limit exceeded');
r = await sim();
check('JSON-RPC rate-limit error (-32005) → unavailable', r.status === 'unavailable', r.error);

rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? ok([{ number: '0x10', calls: [{ status: '0x0', gasUsed: '0x5208', logs: [], error: { code: 3, message: 'execution reverted: nope' } }] }]) : ok('0x'));
r = await sim();
check('JSON-RPC execution revert (eth_simulateV1) → WILL_REVERT with the reason', r.status === 'reverted' && r.verdict === 'WILL_REVERT' && r.revert_reason === 'nope', `${r.verdict} · ${r.revert_reason}`);

// node without eth_simulateV1: the eth_call fallback makes the same distinction
rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? rpcErr(-32601, 'the method eth_simulateV1 does not exist/is not available') : rpcErr(3, 'execution reverted: no balance'));
r = await sim();
check('fallback eth_call revert → WILL_REVERT', r.status === 'reverted' && r.revert_reason === 'no balance', `${r.verdict} · ${r.revert_reason}`);
rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? rpcErr(-32601, 'Method not found') : json({}, 429));
r = await sim();
check('fallback eth_call answered 429 → unavailable, not a revert', r.status === 'unavailable', `${r.verdict} · ${r.error}`);
rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? rpcErr(-32601, 'Method not found') : ok('0x'));
r = await sim();
check('fallback eth_call success → success', r.status === 'success', r.verdict);

check('rpcFailure: a revert reason that mentions a limit is still a revert', rpcFailure(Object.assign(new Error('RPC error: execution reverted: daily limit exceeded'), { code: 3 })) === 'reverted');
check('rpcFailure: insufficient funds is an execution answer', rpcFailure(Object.assign(new Error('RPC error: insufficient funds for gas * price + value'), { code: -32000 })) === 'reverted');
check('rpcFailure: timeout is unavailable', rpcFailure(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })) === 'unavailable');

/* ---------- 2. background: "Could not check" is shown and stored ---------- */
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
const payload = { kind: 'tx', chainId: '0x2105', origin: 'https://dapp.example', from: FROM, tx: { from: FROM, to: TO, data: '0x', value: '0x0' } };

rpcAnswer = () => { throw new TypeError('Failed to fetch'); };
let a = await send({ type: 'analyze', payload });
check('background: RPC down → verdict ERROR ("Could not check") with the reason', a.verdict === 'ERROR' && /could not simulate/i.test(a.error || ''), `${a.verdict} · ${a.error}`);
check('background: the ERROR result is stored in Last checks', store.history?.[0]?.verdict === 'ERROR' && store.history[0].site === 'https://dapp.example');
check('background: counted as failed, not as checked or warned', store.stats.failed === 1 && store.stats.checked === 0 && store.stats.warned === 0, JSON.stringify(store.stats));

rpcAnswer = () => json({}, 429);
a = await send({ type: 'analyze', payload });
check('background: HTTP 429 → ERROR, stored', a.verdict === 'ERROR' && store.stats.failed === 2 && store.history.length === 2);

rpcAnswer = (m) => base(m) ?? (m === 'eth_simulateV1' ? ok([{ number: '0x10', calls: [{ status: '0x0', gasUsed: '0x5208', logs: [], error: { code: 3, message: 'execution reverted: nope' } }] }]) : ok('0x'));
a = await send({ type: 'analyze', payload });
check('background: JSON-RPC revert → WILL_REVERT ("Will fail"), counted as checked + warned', a.verdict === 'WILL_REVERT' && store.stats.checked === 1 && store.stats.warned === 1 && store.history[0].verdict === 'WILL_REVERT', `${a.verdict} · ${JSON.stringify(store.stats)}`);

console.log(failed ? `\n${failed} check(s) failed` : '\nall simulation-error checks passed');
process.exit(failed ? 1 : 0);
