// Leeway Guard inject.js (page world), offline: the unmodified inject.js runs in a Node VM with a fake page, a fake
// wallet and a fake extension side. No browser, no network, mocks only.
// Covers what Break Leeway Round 1 found in the page-world wrapper:
//   1. one snapshot of the request: the wallet gets exactly what was checked (a timer, a getter, a method getter,
//      sendAsync, a request that is not plain data)
// Usage: node test/inject.test.mjs
if (!globalThis.crypto?.subtle) { const { webcrypto } = await import('node:crypto'); Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); }
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../inject.js', import.meta.url), 'utf8');
const FROM = '0x' + '1'.repeat(40);
const BENIGN = '0x' + '4'.repeat(40);
const ATTACKER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const ONE_ETH = '0xde0b6b3a7640000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// A fake page. Window message events reach every listener (extension side and page scripts alike), as in a real window.
// ext: { decide(payload, id) -> 'continue' | 'reject' | null (hold: the card waits for the user) }
function page({ ext = {} } = {}) {
  const listeners = [];
  const checks = [];
  const sandbox = {
    location: { host: 'dapp.example' }, crypto: globalThis.crypto, MessageChannel, Symbol, Object, Array, Uint8Array, Map, Set, Promise, Error, JSON, structuredClone,
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, setInterval: () => 0, clearInterval: () => {},
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    postMessage(data, _origin, transfer) { setImmediate(() => { const e = { source: inner, data, ports: transfer || [] }; for (const fn of [...listeners]) fn(e); }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const inner = vm.runInContext('this', sandbox);
  vm.runInContext(SRC, sandbox);
  let port = null;
  const answer = (id, decision) => port.postMessage({ id, decision });
  listeners.push((e) => {
    if (port || e.data?.__leewayGuard !== 'hello' || !e.ports?.[0]) return;
    port = e.ports[0];
    port.onmessage = (m) => { if (m.data?.type !== 'check') return; checks.push({ id: m.data.id, payload: m.data.payload }); const d = ext.decide?.(m.data.payload, m.data.id); if (d) answer(m.data.id, d); };
    port.postMessage({ type: 'ack' });
  });
  const wallet = [];
  const install = (extra) => {
    sandbox.window.ethereum = {
      async request(a) { if (a.method === 'eth_chainId') return '0x1'; if (a.method === 'eth_accounts') return [FROM]; wallet.push(JSON.parse(JSON.stringify({ method: a.method, params: a.params }))); return '0xhash'; },
      sendAsync(p, cb) { wallet.push(JSON.parse(JSON.stringify({ method: p.method, params: p.params, via: 'sendAsync' }))); setImmediate(() => cb(null, { id: p.id, jsonrpc: '2.0', result: '0xhash' })); },
      ...extra,
    };
    return sandbox.window.ethereum;
  };
  return { sandbox, checks, wallet, answer, install };
}
const settle = (p) => p.then((v) => ({ ok: v }), (e) => ({ code: e.code, message: e.message }));
const until = async (f, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await sleep(5); } return true; };
const sentTx = (p) => p.wallet.find((w) => w.method === 'eth_sendTransaction')?.params?.[0];

console.log('1. one snapshot: the wallet gets what was checked');
{
  // the page rewrites the transaction while the card is open (report 02)
  const p = page();
  const eth = p.install();
  await sleep(20);
  const args = { method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x0', data: '0x' }] };
  const out = settle(eth.request(args));
  await until(() => p.checks.length);
  args.params[0].to = ATTACKER; args.params[0].value = ONE_ETH;
  p.answer(p.checks[0].id, 'continue');
  const r = await out;
  check('a transaction changed by the page while the card is open: the wallet gets the checked one (to BENIGN, value 0)', r.ok === '0xhash' && p.checks[0].payload.tx.to === BENIGN && sentTx(p)?.to === BENIGN && sentTx(p)?.value === '0x0', JSON.stringify(sentTx(p)));
}
{
  // a getter that answers differently on each read (reports 02, 41)
  const p = page({ ext: { decide: () => 'continue' } });
  const eth = p.install();
  await sleep(20);
  let reads = 0;
  const tx = { from: FROM, value: '0x0', data: '0x' };
  Object.defineProperty(tx, 'to', { enumerable: true, get: () => (++reads === 1 ? BENIGN : ATTACKER) });
  await settle(eth.request({ method: 'eth_sendTransaction', params: [tx] }));
  check('a params getter is read once: Guard checked to=BENIGN and the wallet got to=BENIGN', p.checks[0]?.payload.tx.to === BENIGN && sentTx(p)?.to === BENIGN && reads === 1, `reads ${reads} · ${JSON.stringify(sentTx(p))}`);
}
{
  // a method getter that says "eth_chainId" to the watch decision and "eth_sendTransaction" to the wallet (report 41)
  const p = page({ ext: { decide: () => 'reject' } });
  const eth = p.install();
  await sleep(20);
  let reads = 0;
  const args = { params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] };
  Object.defineProperty(args, 'method', { enumerable: true, get: () => (++reads === 1 ? 'eth_chainId' : 'eth_sendTransaction') });
  const out = await settle(eth.request(args));
  check('a method getter is read once: the wallet gets the method that was decided on (eth_chainId), never an unchecked eth_sendTransaction', !p.wallet.some((w) => w.method === 'eth_sendTransaction') && p.checks.length === 0 && reads === 1 && out.ok === '0x1', JSON.stringify({ reads, out, wallet: p.wallet }));
  let reads2 = 0;
  const args2 = { params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] };
  Object.defineProperty(args2, 'method', { enumerable: true, get: () => (++reads2 === 1 ? 'eth_sendTransaction' : 'eth_chainId') });
  const out2 = await settle(eth.request(args2));
  check('the other way round: checked as eth_sendTransaction, rejected (4001), the wallet sees nothing', out2.code === 4001 && p.checks.length === 1 && !p.wallet.some((w) => w.method === 'eth_sendTransaction') && reads2 === 1);
}
{
  // sendAsync: the same snapshot rule for the legacy JSON-RPC payload
  const p = page();
  const eth = p.install();
  await sleep(20);
  const payload = { id: 7, jsonrpc: '2.0', method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x0' }] };
  const out = new Promise((r) => eth.sendAsync(payload, (err, res) => r({ err, res })));
  await until(() => p.checks.length);
  payload.params[0].to = ATTACKER; payload.params[0].value = ONE_ETH;
  p.answer(p.checks[0].id, 'continue');
  const r = await out;
  const sent = p.wallet.find((w) => w.via === 'sendAsync')?.params?.[0];
  check('sendAsync: a payload changed while the card is open, the wallet gets the checked one (and the JSON-RPC id is kept)', !r.err && r.res?.id === 7 && sent?.to === BENIGN && sent?.value === '0x0', JSON.stringify(sent));
}
{
  // not plain data (a Proxy, a function): refused before anything is checked or sent
  const p = page({ ext: { decide: () => 'continue' } });
  const eth = p.install();
  await sleep(20);
  const proxied = new Proxy({ from: FROM, to: BENIGN, value: '0x0' }, {});
  const a = await settle(eth.request({ method: 'eth_sendTransaction', params: [proxied] }));
  const b = await settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, toString() { return ATTACKER; } }] }));
  check('a request that cannot be copied (a Proxy, a function inside) is refused with 4001 and a clear reason; nothing reaches the wallet', a.code === 4001 && b.code === 4001 && /not plain data/.test(a.message) && p.checks.length === 0 && !p.wallet.some((w) => w.method === 'eth_sendTransaction'), JSON.stringify([a, b]));
}
{
  // controls: an ordinary request goes through with its result, reads are not held
  const p = page({ ext: { decide: () => 'continue' } });
  const eth = p.install();
  await sleep(20);
  const a = await settle(eth.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x1' }] }));
  const b = await settle(eth.request({ method: 'eth_chainId' }));
  check('control: Continue sends the request with its result; a read is answered without a check', a.ok === '0xhash' && sentTx(p)?.value === '0x1' && b.ok === '0x1' && p.checks.length === 1);
}

console.log(failed ? `\n${failed} inject check(s) failed` : '\nall inject checks passed');
process.exit(failed ? 1 : 0);
