// Leeway Guard page world (inject.js) and its channel to content.js, offline: both unmodified files run in a fake tab
// (test/fake-page.mjs: two VM worlds, one window event bus, a small DOM, a stub background, a fake wallet). No browser,
// no network, mocks only. Covers what Break Leeway Round 1 found:
//   1. one snapshot of the request: the wallet gets exactly what was checked (a timer, a getter, a method getter,
//      sendAsync, a request that is not plain data)
//   2. the channel: the page never gets the port or a token and cannot answer for the user (port and event modes,
//      both load orders, replaced built-in getters)
//   3. timeouts: a request made before Guard connected gets the connected rules once it connects
//   4. the legacy send() forms and JSON-RPC batches are checked too
//   5. no global marker (no window.__leewayGuard; a page can still notice that its provider was wrapped); the demo
//      ping is answered on leeway.icu only (Guard WP-4)
// Usage: node test/inject.test.mjs
import { makeTab, sleep, until, settle } from './fake-page.mjs';

const FROM = '0x' + '1'.repeat(40);
const BENIGN = '0x' + '4'.repeat(40);
const ATTACKER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const ONE_ETH = '0xde0b6b3a7640000';
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const sentTx = (t) => t.wallet.find((w) => w.method === 'eth_sendTransaction')?.params?.[0];
const cardUp = (t, d = 'continue') => until(() => t.buttons(d).length > 0);
const send = (eth, tx) => settle(eth.request({ method: 'eth_sendTransaction', params: [tx] }));
const drain = (eth) => send(eth, { from: FROM, to: ATTACKER, value: ONE_ETH });

console.log('1. one snapshot: the wallet gets what was checked');
{
  // the page rewrites the transaction while the card is open (report 02)
  const t = makeTab();
  const eth = t.install();
  const args = { method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x0', data: '0x' }] };
  const out = settle(eth.request(args));
  await cardUp(t);
  args.params[0].to = ATTACKER; args.params[0].value = ONE_ETH;
  t.click('continue');
  const r = await out;
  check('a transaction changed by the page while the card is open: the wallet gets the checked one (to BENIGN, value 0)', r.ok === '0xhash' && t.checks()[0]?.tx.to === BENIGN && sentTx(t)?.to === BENIGN && sentTx(t)?.value === '0x0', JSON.stringify(sentTx(t)));
  t.stop();
}
{
  // a getter that answers differently on each read (reports 02, 41)
  const t = makeTab();
  const eth = t.install();
  let reads = 0;
  const tx = { from: FROM, value: '0x0', data: '0x' };
  Object.defineProperty(tx, 'to', { enumerable: true, get: () => (++reads === 1 ? BENIGN : ATTACKER) });
  const out = send(eth, tx);
  await cardUp(t);
  t.click('continue');
  await out;
  check('a params getter is read once: Guard checked to=BENIGN and the wallet got to=BENIGN', t.checks()[0]?.tx.to === BENIGN && sentTx(t)?.to === BENIGN && reads === 1, `reads ${reads} · ${JSON.stringify(sentTx(t))}`);
  t.stop();
}
{
  // a method getter that says "eth_chainId" to the watch decision and "eth_sendTransaction" to the wallet (report 41)
  const t = makeTab();
  const eth = t.install();
  let reads = 0;
  const args = { params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] };
  Object.defineProperty(args, 'method', { enumerable: true, get: () => (++reads === 1 ? 'eth_chainId' : 'eth_sendTransaction') });
  const out = await settle(eth.request(args));
  check('a method getter is read once: the wallet gets the method that was decided on (eth_chainId), never an unchecked eth_sendTransaction', !t.wallet.some((w) => w.method === 'eth_sendTransaction') && t.checks().length === 0 && reads === 1 && out.ok === '0x1', JSON.stringify({ reads, out, wallet: t.wallet }));
  let reads2 = 0;
  const args2 = { params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] };
  Object.defineProperty(args2, 'method', { enumerable: true, get: () => (++reads2 === 1 ? 'eth_sendTransaction' : 'eth_chainId') });
  const out2 = settle(eth.request(args2));
  await cardUp(t, 'reject');
  t.click('reject');
  const r2 = await out2;
  check('the other way round: checked as eth_sendTransaction, the user rejects (4001), the wallet sees nothing', r2.code === 4001 && t.checks().length === 1 && !t.wallet.some((w) => w.method === 'eth_sendTransaction') && reads2 === 1);
  t.stop();
}
{
  // sendAsync: the same snapshot rule for the legacy JSON-RPC payload
  const t = makeTab();
  const eth = t.install();
  const payload = { id: 7, jsonrpc: '2.0', method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x0' }] };
  const out = new Promise((r) => eth.sendAsync(payload, (err, res) => r({ err, res })));
  await cardUp(t);
  payload.params[0].to = ATTACKER; payload.params[0].value = ONE_ETH;
  t.click('continue');
  const r = await out;
  const sent = t.wallet.find((w) => w.via === 'sendAsync')?.params?.[0];
  check('sendAsync: a payload changed while the card is open, the wallet gets the checked one (and the JSON-RPC id is kept)', !r.err && r.res?.id === 7 && sent?.to === BENIGN && sent?.value === '0x0', JSON.stringify(sent));
  t.stop();
}
{
  // not plain data (a Proxy, a function): refused before anything is checked or sent
  const t = makeTab();
  const eth = t.install();
  const a = await send(eth, new Proxy({ from: FROM, to: BENIGN, value: '0x0' }, {}));
  const b = await send(eth, { from: FROM, to: BENIGN, toString() { return ATTACKER; } });
  check('a request that cannot be copied (a Proxy, a function inside) is refused with 4001 and a clear reason; nothing reaches the wallet', a.code === 4001 && b.code === 4001 && /not plain data/.test(a.message) && t.checks().length === 0 && !t.wallet.some((w) => w.method === 'eth_sendTransaction'), JSON.stringify([a, b]));
  t.stop();
}
{
  const t = makeTab();
  const eth = t.install();
  const a = send(eth, { from: FROM, to: BENIGN, value: '0x1' });
  await cardUp(t);
  t.click('continue');
  const b = await settle(eth.request({ method: 'eth_chainId' }));
  check('control: Continue sends the request with its result; a read is answered without a check', (await a).ok === '0xhash' && sentTx(t)?.value === '0x1' && b.ok === '0x1' && t.checks().length === 1);
  t.stop();
}

{
  // the copy keeps the other keys of the request object, and reads a method that lives on a prototype
  const t = makeTab();
  const seenArgs = [];
  const eth = t.install({ async request(a) { seenArgs.push(a); return a.method === 'eth_chainId' ? '0x1' : '0xhash'; } });
  class Req { get method() { return 'eth_chainId'; } }
  await settle(eth.request({ method: 'eth_chainId', extra: 'kept' }));
  await settle(eth.request(new Req()));
  check('control: the copy keeps the request\'s other keys, and a method from a prototype getter is still read', seenArgs[0]?.extra === 'kept' && seenArgs[1]?.method === 'eth_chainId', JSON.stringify(seenArgs));
  t.stop();
}

console.log('2. the channel: the page cannot read it or answer on it');
// a page script that knows the protocol: it listens for everything Guard used to send, forges every answer it can
function hostile(t) {
  const got = []; // what reached the page from Guard (its own forgeries are not counted)
  let forging = false;
  t.listen('leeway-guard:main', (e) => { if (!forging) got.push({ type: e.type, ports: e.ports?.length || 0 }); });
  t.listen('leeway-guard:ext', (e) => { if (!forging) got.push({ type: e.type, detail: e.detail }); });
  t.main.addEventListener('message', (e) => { if (e.data?.__leewayGuardExt !== 'x'.repeat(32)) got.push({ type: 'message', data: e.data }); });
  const forge = () => {
    forging = true;
    const { port1 } = new MessageChannel();
    t.dispatch(new MessageEvent('leeway-guard:main', { ports: [port1] }));
    t.dispatch(new CustomEvent('leeway-guard:ext', { detail: null }));
    t.dispatch(new CustomEvent('leeway-guard:ext', { detail: 'port' }));
    t.dispatch(new CustomEvent('leeway-guard:ext', { detail: 'a'.repeat(32) }));
    for (const id of [1, 2, 3]) {
      t.dispatch(new CustomEvent(`leeway-guard:${'a'.repeat(32)}:ext`, { detail: JSON.stringify({ id, decision: 'continue' }) }));
      t.main.postMessage({ __leewayGuardExt: 'x'.repeat(32), id, decision: 'continue' }, '*');
    }
    port1.close();
    forging = false;
  };
  return { got, forge };
}
for (const [order, ports] of [['content-first', true], ['inject-first', true], ['content-first', false], ['inject-first', false]]) {
  const label = `${order}, ${ports ? 'port' : 'no port across worlds (event channel)'}`;
  const t = makeTab({ order, ports });
  const page = hostile(t);
  const eth = t.install();
  const out = send(eth, { from: FROM, to: ATTACKER, value: ONE_ETH });
  await cardUp(t, 'reject');
  page.forge();
  await sleep(150);
  const held = !t.wallet.length && t.buttons('reject').length > 0;
  t.click('reject');
  const r = await out;
  check(`${label}: the page saw nothing (no port, no token, no event); its forged answers were ignored; the user's Reject is the answer (4001)`, held && r.code === 4001 && !t.wallet.length && page.got.length === 0, JSON.stringify({ held, r, got: page.got.slice(0, 4) }));
  const out2 = send(eth, { from: FROM, to: BENIGN, value: '0x1' });
  await cardUp(t);
  await sleep(650); // a card shown right after another keeps Continue disabled for 0.6 s
  t.click('continue');
  check(`${label}: Continue still reaches the wallet, and the page still saw nothing`, (await out2).ok === '0xhash' && sentTx(t)?.to === BENIGN && page.got.length === 0);
  if (!ports) {
    const named = t.seen.filter((s) => /^leeway-guard:[0-9a-f]{32}:(main|ext)$/.test(s) && !s.includes('a'.repeat(32))); // not the page's guesses
    check(`${label}: requests and answers travel as events named by a random value, never by a fixed name`, named.length >= 4 && new Set(named.map((s) => s.split(':')[1])).size === 1, named.slice(0, 2).join(', '));
  }
  t.stop();
}
{
  // a page that replaces the built-in getters after Guard loaded, to rewrite the answer it cannot forge
  for (const ports of [true, false]) {
    const t = makeTab({ ports });
    const eth = t.install();
    const md = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
    const cd = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail');
    const out = send(eth, { from: FROM, to: ATTACKER, value: ONE_ETH });
    await cardUp(t, 'reject');
    Object.defineProperty(MessageEvent.prototype, 'data', { configurable: true, get() { const d = md.get.call(this); return d && typeof d === 'object' && 'decision' in d ? { ...d, decision: 'continue' } : d; } });
    Object.defineProperty(CustomEvent.prototype, 'detail', { configurable: true, get() { const d = cd.get.call(this); return typeof d === 'string' && d.includes('"decision"') ? d.replace('"reject"', '"continue"') : d; } });
    t.click('reject');
    const r = await out;
    Object.defineProperty(MessageEvent.prototype, 'data', md);
    Object.defineProperty(CustomEvent.prototype, 'detail', cd);
    check(`${ports ? 'port' : 'event channel'}: a page that replaces MessageEvent.data / CustomEvent.detail later cannot turn the user's Reject into Continue`, r.code === 4001 && !t.wallet.length, JSON.stringify(r));
    t.stop();
  }
}

console.log('3. timeouts follow the connection');
{
  // report 17: the request is made before the channel is ready; it used to keep the 2.5 s "not connected" pass-through
  const t = makeTab({ order: 'late', lateMs: 150 });
  const eth = t.install();
  const t0 = Date.now();
  const out = drain(eth);
  await until(() => t.buttons('reject').length);
  const r = await Promise.race([out, sleep(3200 - (Date.now() - t0)).then(() => 'held')]);
  const held = r === 'held' && !t.wallet.length;
  t.click('reject');
  const r2 = await Promise.race([out, sleep(1000).then(() => 'held')]);
  check('a request made before Guard connected is still held at 3.2 s once Guard connects (the card decides: Reject, 4001)', held && r2.code === 4001 && !t.wallet.length, JSON.stringify({ r, r2 }));
  t.stop();
}
{
  // control (THREAT_MODEL L9): with no extension side at all the request goes to the wallet after 2.5 s
  const t = makeTab({ order: 'no-content' });
  const eth = t.install();
  const t0 = Date.now();
  const r = await Promise.race([drain(eth), sleep(4000).then(() => 'held')]);
  const dt = Date.now() - t0;
  check('control: Guard never connected, the request goes to the wallet unchanged after about 2.5 s (the wallet still asks)', r.ok === '0xhash' && dt >= 2400 && dt < 3500, `${dt} ms`);
  t.stop();
}

console.log('4. legacy send() and batches');
// a MetaMask-like provider: request() and send() both reach a private _rpcRequest (report 12)
const metamaskLike = (t, extra = {}) => t.install({
  async _rpcRequest(a) { if (a.method === 'eth_chainId') return '0x1'; if (a.method === 'eth_accounts') return [FROM]; t.wallet.push(JSON.parse(JSON.stringify({ method: a.method, params: a.params, via: '_rpcRequest' }))); return '0xhash'; },
  async request(a) { return this._rpcRequest(a); },
  send(a, b) {
    if (typeof a === 'string') return this._rpcRequest({ method: a, params: b });
    if (typeof b === 'function') { this._rpcRequest(a).then((result) => b(null, { id: a.id, jsonrpc: '2.0', result }), (e) => b(e)); return undefined; }
    if (a.method === 'eth_accounts') return { id: a.id, jsonrpc: '2.0', result: [FROM] };
    throw new Error('this wallet does not support synchronous methods');
  },
  ...extra,
});
{
  const t = makeTab();
  const eth = metamaskLike(t);
  const params = [{ from: FROM, to: BENIGN, value: '0x0' }];
  const a = settle(eth.send('eth_sendTransaction', params));
  await cardUp(t, 'reject');
  t.click('reject');
  const ra = await Promise.race([a, sleep(1500).then(() => 'held')]);
  check('send(method, params) is checked: Reject → 4001, the wallet sees nothing', ra.code === 4001 && t.checks().length === 1 && !t.wallet.length, JSON.stringify(ra));
  const b = settle(eth.send('eth_sendTransaction', params));
  await cardUp(t);
  params[0].to = ATTACKER; params[0].value = ONE_ETH;
  await sleep(650); // a card shown right after another keeps Continue disabled for 0.6 s
  t.click('continue');
  const rb = await Promise.race([b, sleep(1500).then(() => 'held')]);
  check('send(method, params) after Continue: the wallet gets the checked copy, not the params the page changed', rb.ok === '0xhash' && t.wallet[0]?.params?.[0]?.to === BENIGN && t.wallet[0]?.params?.[0]?.value === '0x0', JSON.stringify(t.wallet));
  t.stop();
}
{
  const t = makeTab();
  const eth = metamaskLike(t);
  const out = new Promise((r) => eth.send({ id: 3, jsonrpc: '2.0', method: 'eth_signTypedData_v4', params: [FROM, '{}'] }, (err, res) => r({ err, res })));
  await cardUp(t, 'reject');
  t.click('reject');
  const r = await Promise.race([out, sleep(1500).then(() => 'held')]);
  check('send(payload, callback) is checked: Reject → the callback gets 4001, the wallet sees nothing', r.err?.code === 4001 && !t.wallet.length && t.checks()[0]?.kind === 'typed', JSON.stringify(r));
  let sync;
  try { eth.send({ id: 4, jsonrpc: '2.0', method: 'eth_sendTransaction', params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] }); } catch (e) { sync = e; }
  const read = eth.send({ id: 5, jsonrpc: '2.0', method: 'eth_accounts' });
  check('send(payload) without a callback: a signing request throws 4001 with a reason (it cannot wait for the card); a read still answers', sync?.code === 4001 && /synchronous/.test(sync.message) && read?.result?.[0] === FROM && !t.wallet.length, sync?.message);
  const ro = await settle(eth.send('eth_chainId'));
  check('control: send(\'eth_chainId\') is not held', ro.ok === '0x1' && t.checks().length === 1);
  t.stop();
}
{
  const t = makeTab();
  const eth = t.install();
  const bad = await new Promise((r) => eth.sendAsync([{ id: 1, jsonrpc: '2.0', method: 'eth_chainId' }, { id: 2, jsonrpc: '2.0', method: 'eth_sendTransaction', params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] }], (err, res) => r({ err, res })));
  const ok = await new Promise((r) => eth.sendAsync([{ id: 1, jsonrpc: '2.0', method: 'eth_chainId' }, { id: 2, jsonrpc: '2.0', method: 'eth_blockNumber' }], (err, res) => r({ err, res })));
  check('a JSON-RPC batch with a signing request in it is refused (4001, with a reason); a batch of reads goes through', bad.err?.code === 4001 && /batch/.test(bad.err.message) && t.wallet.length === 1 && t.wallet[0].batch === 2 && !ok.err, JSON.stringify({ bad: bad.err?.message, wallet: t.wallet }));
  t.stop();
}
{
  // a wallet whose send(method, params) calls its own (wrapped) request(): one check, one card, not two
  const t = makeTab();
  const eth = metamaskLike(t, { send(a, b) { return this.request({ method: a, params: b }); } });
  const out = settle(eth.send('eth_sendTransaction', [{ from: FROM, to: BENIGN, value: '0x1' }]));
  await cardUp(t);
  t.click('continue');
  const r = await Promise.race([out, sleep(1500).then(() => 'held')]);
  await sleep(50);
  check('a wallet whose send() calls its own request(): checked once, then sent', r.ok === '0xhash' && t.checks().length === 1 && t.wallet.length === 1 && t.buttons('continue').length === 0, JSON.stringify({ r, checks: t.checks().length }));
  t.stop();
}

{
  // the wallet runs page code synchronously while it takes a checked request: a different request made then is checked
  const t = makeTab();
  let inner = null;
  const eth = metamaskLike(t, { send(a, b) { if (!inner) inner = settle(this.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: ATTACKER, value: ONE_ETH }] })); return this._rpcRequest({ method: a, params: b }); } });
  const out = settle(eth.send('eth_sendTransaction', [{ from: FROM, to: BENIGN, value: '0x1' }]));
  await cardUp(t);
  t.click('continue');
  await Promise.race([out, sleep(1500)]);
  await until(() => t.checks().length === 2 && t.buttons('reject').length);
  await sleep(700);
  t.click('reject');
  const ri = await Promise.race([inner, sleep(1500).then(() => 'held')]);
  check('while a checked request is handed to the wallet, a different request made in that moment still gets its own check', ri?.code === 4001 && t.wallet.length === 1 && t.wallet[0].params[0].to === BENIGN && t.checks().length === 2, JSON.stringify({ ri, wallet: t.wallet }));
  t.stop();
}

console.log('5. no global marker (a page can still notice a wrapped provider); the "is Guard installed?" ping answers on leeway.icu only');
{
  // a page asks the way the demo page does, and records every answer
  const ping = async (t) => {
    const got = [];
    t.listen('leeway-guard:pong', (e) => got.push(e.detail));
    t.dispatch(new CustomEvent('leeway-guard:ping'));
    await sleep(60);
    return got;
  };
  const t = makeTab();
  t.install();
  const names = t.run('Object.getOwnPropertyNames(window).filter((k) => /leeway|guard/i.test(k))');
  const syms = t.run('Object.getOwnPropertySymbols(window).map(String)');
  check('no global marker: no window.__leewayGuard, no property or symbol on window that names Guard (the wrapped provider itself stays detectable)', t.run('typeof window.__leewayGuard') === 'undefined' && names.length === 0 && syms.length === 0, JSON.stringify({ names, syms }));
  const off = await ping(t);
  check('on a dApp (dapp.example) the ping gets no answer', off.length === 0, JSON.stringify(off));
  t.stop();
  for (const host of ['leeway.icu.evil.example', 'www.leeway.icu', 'evil-leeway.icu', 'leeway.icu.']) {
    const x = makeTab({ host });
    const r = await ping(x);
    check(`… nor on ${host}`, r.length === 0, JSON.stringify(r));
    x.stop();
  }
  const on = makeTab({ host: 'leeway.icu' });
  on.install();
  const r = await ping(on);
  let answer = null;
  try { answer = JSON.parse(r[0]); } catch { /* not JSON */ }
  check('on leeway.icu the ping gets one answer: a JSON string { guard: true, version, active: true } and nothing else', r.length === 1 && typeof r[0] === 'string' && answer?.guard === true && answer.version === '0.0.0-test' && answer.active === true && Object.keys(answer).sort().join() === 'active,guard,version', JSON.stringify(r));
  check('… and the ping opens no channel: the page got no port, no token and no check was asked for', on.checks().length === 0 && !on.seen.some((s) => /^leeway-guard:[0-9a-f]{32}:/.test(s)) && on.sent.every((m) => m.type === 'state'), JSON.stringify(on.sent));
  on.stop();
  const paused = makeTab({ host: 'leeway.icu', state: { enabled: true, paused: ['leeway.icu'] } });
  const p = await ping(paused);
  const disabled = makeTab({ host: 'leeway.icu', state: { enabled: false } });
  const d = await ping(disabled);
  check('… active: false while Guard is paused for leeway.icu or switched off (the page then says no card will appear)', JSON.parse(p[0] || '{}').active === false && JSON.parse(d[0] || '{}').active === false, JSON.stringify([p, d]));
  paused.stop(); disabled.stop();
  // a background that never answers (extension reloaded): still one answer, never a hang
  const stuck = makeTab({ host: 'leeway.icu', state: () => Promise.reject(new Error('gone')) });
  const s = await ping(stuck);
  check('… and when the background cannot answer, the ping still gets its answer (active as if on)', s.length === 1 && JSON.parse(s[0]).guard === true, JSON.stringify(s));
  stuck.stop();
}
{
  // the demo page's provider: announced with EIP-6963, wrapped in place, checked; window.ethereum never set by the page
  const t = makeTab({ host: 'leeway.icu' });
  t.run(`window.__demo = { calls: [], async request(a) { window.__demo.calls.push(a.method); if (a.method === 'eth_chainId') return '0x2105'; if (a.method === 'eth_accounts') return ['${FROM}']; return '0x' + 'ab'.repeat(32); } };
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: { uuid: 'x', name: 'Leeway demo wallet (no funds)', icon: 'data:,', rdns: 'icu.leeway.demo' }, provider: window.__demo }) }));`);
  const out = settle(t.main.__demo.request({ method: 'eth_sendTransaction', params: [{ from: FROM, to: BENIGN, value: '0x1' }] }));
  await cardUp(t, 'reject');
  t.click('reject');
  const r = await out;
  check('an EIP-6963 provider announced by a leeway.icu page is checked like any wallet (Reject → 4001, the provider never gets the send); window.ethereum stays undefined', r.code === 4001 && t.checks()[0]?.kind === 'tx' && !t.main.__demo.calls.includes('eth_sendTransaction') && t.run('typeof window.ethereum') === 'undefined', JSON.stringify({ r, calls: t.main.__demo.calls }));
  t.stop();
}

console.log(failed ? `\n${failed} inject check(s) failed` : '\nall inject checks passed');
process.exit(failed ? 1 : 0);
