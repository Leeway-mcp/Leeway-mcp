// Leeway Guard · page world. Wraps every EIP-1193 wallet provider on the page (window.ethereum
// and EIP-6963 announcements) so transactions, permit signatures and message signatures are
// checked before the wallet popup opens. Providers are patched in place, so dApps that grabbed a
// reference early are covered too. No page data leaves the browser except the request being checked.
(() => {
  if (window.__leewayGuard) return;
  // eth_signTransaction is checked like a send (the signed bytes can be broadcast by anyone); ERC-7715 permission requests
  // and any wallet method that signs an EIP-7702 authorization (non-standard names such as wallet_signAuthorization)
  const WATCH_LIST = new Set(['eth_sendTransaction', 'eth_signTransaction', 'eth_signTypedData_v4', 'eth_signTypedData_v3', 'personal_sign', 'eth_sign', 'wallet_sendCalls', 'wallet_grantPermissions', 'wallet_requestExecutionPermissions']);
  const AUTH_METHOD = /^(eth|wallet)_\w*authori[sz]ation/i;
  const WATCH = { has: (m) => typeof m === 'string' && (WATCH_LIST.has(m) || AUTH_METHOD.test(m)) };
  const TAG = Symbol.for('leeway.guard.wrapped');
  const ADDR = /^0x[0-9a-fA-F]{40}$/;
  const rejected = (why) => Object.assign(new Error(why ? `Leeway Guard: ${why}` : 'User rejected the request (Leeway Guard)'), { code: 4001 });
  // One plain copy of a request, taken before anything reads it: the watch decision, the check and the call the wallet
  // gets all use this copy, so a page that changes the object (a timer, a getter, a Proxy) while the card is open cannot
  // make the wallet receive something other than what was checked. Captured now, before page scripts can replace it.
  const clone = typeof structuredClone === 'function' ? structuredClone : (v) => JSON.parse(JSON.stringify(v));
  const UNREADABLE = 'this request is not plain data, so it was not sent';
  const snapshot = (args) => {
    if (!args || typeof args !== 'object') return args;
    const method = args.method, params = args.params;
    return clone(params === undefined ? { method } : { method, params });
  };

  /* ---------- channel to the extension ----------
     Primary: a private MessageChannel whose port is transferred before page scripts run.
     Fallback (only if no ack within 500 ms, e.g. a browser that can't hand the port to the
     extension world): window.postMessage tagged with a random per-page token. First ack wins. */
  const channel = new MessageChannel();
  const port = channel.port1;
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  let mode = null, seq = 0;
  const waiting = new Map();
  const queue = [];
  const deliver = (m) => { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } };
  const ready = (how) => {
    if (mode) return;
    mode = how;
    queue.splice(0).forEach(send);
  };
  const send = (msg) => {
    if (mode === 'port') port.postMessage(msg);
    else if (mode === 'post') window.postMessage({ __leewayGuardPage: token, ...msg }, '*');
    else queue.push(msg);
  };
  port.onmessage = (e) => {
    const m = e.data || {};
    if (m.type === 'ack') return ready('port');
    if (mode === 'port') deliver(m);
  };
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.__leewayGuardExt !== token) return;
    if (e.data.type === 'ack') return ready('post');
    if (mode === 'post') deliver(e.data);
  });
  window.postMessage({ __leewayGuard: 'hello' }, '*', [channel.port2]);
  setTimeout(() => { if (!mode) window.postMessage({ __leewayGuard: 'hello-fallback', token }, '*'); }, 500);

  const ask = (payload) => new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    send({ type: 'check', id, payload });
    // Connected: the overlay always answers (the user decides), so this is only a last resort.
    // Not connected (e.g. a sandboxed frame without the extension): don't hold the dApp hostage.
    setTimeout(() => { if (waiting.delete(id)) resolve({ decision: 'continue', reason: mode ? 'timeout' : 'guard not connected' }); }, mode ? 300_000 : 2_500);
  });

  async function guard(provider, original, args) {
    const method = args?.method;
    const params = Array.isArray(args?.params) ? args.params : [];
    let chainId = null, from = null;
    try { chainId = await original.call(provider, { method: 'eth_chainId' }); } catch { /* unknown chain: extension decides */ }
    const payload = { origin: location.host, chainId, method };
    if (AUTH_METHOD.test(method)) {
      // whatever shape the wallet takes: an object with address / contractAddress, chainId, nonce, first object param
      const req = params.find((x) => x && typeof x === 'object') || {};
      from = params.find((x) => typeof x === 'string' && ADDR.test(x)) || null;
      Object.assign(payload, { kind: 'authorization', request: { address: req.address ?? null, contractAddress: req.contractAddress ?? null, chainId: req.chainId ?? null, nonce: req.nonce ?? null }, from });
    } else if (method === 'wallet_grantPermissions' || method === 'wallet_requestExecutionPermissions') {
      Object.assign(payload, { kind: 'permissions', request: params.length === 1 ? params[0] : params, from: null });
    } else if (method === 'eth_sendTransaction' || method === 'eth_signTransaction') {
      const tx = { ...(params[0] || {}) };
      if (!tx.from) { try { [from] = await original.call(provider, { method: 'eth_accounts' }); tx.from = from; } catch { /* ignore */ } }
      Object.assign(payload, { kind: 'tx', tx, from: tx.from });
    } else if (method === 'wallet_sendCalls') {
      // EIP-5792: [{ version, chainId, from, calls: [{ to, data, value }], atomicRequired, capabilities }]
      const req = params[0] && typeof params[0] === 'object' ? params[0] : {};
      from = typeof req.from === 'string' ? req.from : null;
      if (!from) { try { [from] = await original.call(provider, { method: 'eth_accounts' }); } catch { /* ignore */ } }
      const calls = (Array.isArray(req.calls) ? req.calls : []).map((c) => ({ to: c?.to ?? null, data: c?.data ?? '0x', value: c?.value ?? '0x0' }));
      // atomicRequired as sent (false: the wallet may run the calls one by one); capability names only (paymasterService,
      // auxiliaryFunds, ...): Guard never uses what a capability says for its verdict
      const capNames = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o) : []);
      const capabilities = [...new Set([...capNames(req.capabilities), ...(Array.isArray(req.calls) ? req.calls.flatMap((c) => capNames(c?.capabilities)) : [])])].slice(0, 10);
      Object.assign(payload, { kind: 'batch', chainId: req.chainId || chainId, calls, from, atomic: req.atomicRequired === true, atomicRequired: typeof req.atomicRequired === 'boolean' ? req.atomicRequired : null, capabilities });
    } else if (method === 'personal_sign') {
      // spec order is [message, address]; some dApps send [address, message]
      const [a, b] = params;
      const swapped = typeof a === 'string' && ADDR.test(a) && !(typeof b === 'string' && ADDR.test(b));
      Object.assign(payload, { kind: 'message', message: swapped ? b : a, from: swapped ? a : b });
    } else if (method === 'eth_sign') {
      const [a, b] = params; // [address, 32-byte hash]
      Object.assign(payload, { kind: 'message', message: b, from: a });
    } else {
      // v3/v4: [address, typedData] (some wallets accept the reverse order)
      const [a, b] = params;
      const typed = typeof a === 'string' && ADDR.test(a) ? b : a;
      from = typed === a ? b : a;
      Object.assign(payload, { kind: 'typed', typed, from });
    }
    const r = await ask(payload);
    if (r.decision !== 'continue') throw rejected();
  }

  function wrap(provider) {
    if (!provider || typeof provider !== 'object' || provider[TAG] || typeof provider.request !== 'function') return provider;
    const original = provider.request;
    const request = async function (args) {
      let req;
      try { req = snapshot(args); } catch { throw rejected(UNREADABLE); }
      if (WATCH.has(req?.method)) await guard(this || provider, original, req);
      return original.call(this || provider, req);
    };
    try {
      Object.defineProperty(provider, 'request', { value: request, writable: true, configurable: true });
      if (typeof provider.sendAsync === 'function') {
        const sendAsync = provider.sendAsync;
        Object.defineProperty(provider, 'sendAsync', { configurable: true, writable: true, value(payload, cb) {
          // JSON-RPC payload ({ id, jsonrpc, method, params }): the whole object is copied once and only the copy is used
          let req;
          try { req = payload && typeof payload === 'object' ? clone(payload) : payload; } catch { return cb(rejected(UNREADABLE), null); }
          if (!WATCH.has(req?.method)) return sendAsync.call(this || provider, req, cb);
          guard(this || provider, original, req).then(() => sendAsync.call(this || provider, req, cb), (err) => cb(err, null));
        } });
      }
      Object.defineProperty(provider, TAG, { value: true });
    } catch { /* frozen provider: leave it untouched rather than break the wallet */ }
    return provider;
  }

  /* ---------- window.ethereum: wrap whatever is (or will be) there ---------- */
  let current;
  try {
    const desc = Object.getOwnPropertyDescriptor(window, 'ethereum');
    if (!desc || desc.configurable) {
      current = window.ethereum;
      Object.defineProperty(window, 'ethereum', { configurable: true, enumerable: true, get: () => current, set: (v) => { current = wrap(v); } });
    }
  } catch { /* another extension owns the property */ }
  wrap(window.ethereum);
  // wallets that use defineProperty replace our accessor: re-check for a while and on their init event
  let ticks = 0;
  const poll = setInterval(() => { wrap(window.ethereum); if (++ticks > 60) clearInterval(poll); }, 100);
  window.addEventListener('ethereum#initialized', () => wrap(window.ethereum));

  /* ---------- EIP-6963: patch announced providers before the dApp sees them ---------- */
  window.addEventListener('eip6963:announceProvider', (e) => wrap(e?.detail?.provider), true);

  Object.defineProperty(window, '__leewayGuard', { value: { version: '0.4.2' } });
})();
