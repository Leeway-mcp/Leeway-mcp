// Leeway Guard · page world. Wraps every EIP-1193 wallet provider on the page (window.ethereum
// and EIP-6963 announcements) so transactions, permit signatures and message signatures are
// checked before the wallet popup opens. Providers are patched in place, so dApps that grabbed a
// reference early are covered too. No page data leaves the browser except the request being checked.
(() => {
  // No global marker: up to 0.4.5 a window.__leewayGuard global named Guard and its version to every page. Guard still
  // does not hide: a page can notice that its provider was wrapped (the shared TAG below, the replaced request
  // function, the window.ethereum accessor), and Guard's checks do not rely on being hidden. The manifest runs this
  // file once per document, and a provider is never wrapped twice (TAG, shared by every copy and version of Guard, so
  // two installs do not both wrap). Only leeway.icu gets an answer to "is Guard installed?": content.js answers its
  // 'leeway-guard:ping' there, and nowhere else.

  // eth_signTransaction is checked like a send (the signed bytes can be broadcast by anyone); every typed-data method
  // (the unversioned eth_signTypedData and _v1 too: wallets map them to v1 or to v4); ERC-7715 permission requests
  // and any wallet method that signs an EIP-7702 authorization (non-standard names such as wallet_signAuthorization)
  const WATCH_LIST = new Set(['eth_sendTransaction', 'eth_signTransaction', 'eth_signTypedData_v4', 'eth_signTypedData_v3', 'eth_signTypedData', 'eth_signTypedData_v1', 'personal_sign', 'eth_sign', 'wallet_sendCalls', 'wallet_grantPermissions', 'wallet_requestExecutionPermissions']);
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
  const hasOwn = Object.hasOwn;
  // a method that is not a plain string (a String object, an array, a number) is never a name Guard can watch, but a
  // wallet that coerces it would still run it: such a request is refused like any other that is not plain data
  const named = (r) => { for (const p of Array.isArray(r) ? r : [r]) if (p && typeof p === 'object' && p.method != null && typeof p.method !== 'string') throw new TypeError('method'); return r; };
  const snapshot = (args) => {
    if (!args || typeof args !== 'object') return args;
    if (Array.isArray(args)) return named(clone(args));
    const copy = { ...args }; // every own key read once; method and params may also come from a prototype
    if (!hasOwn(copy, 'method')) copy.method = args.method;
    if (!hasOwn(copy, 'params') && args.params !== undefined) copy.params = args.params;
    return named(clone(copy));
  };

  /* ---------- channel to the extension ----------
     The page must not be able to read or answer it (THREAT_MODEL G3). content.js and this file both run at
     document_start, before any page script, and the hand-over below is synchronous (dispatchEvent calls the
     listeners at once), so it is over before a page script could listen:
       content.js listens for 'leeway-guard:main', then dispatches 'leeway-guard:ext' (no detail);
       inject.js listens for 'leeway-guard:ext', then dispatches 'leeway-guard:main' carrying a MessagePort.
     Whichever of the two runs second completes it. content.js confirms with detail 'port' once it holds the port,
     and both sides stop listening, so a later page script cannot take part. If the browser does not hand the port
     across worlds, content.js confirms with a random name instead and both sides use CustomEvents of that name (a page
     cannot listen for an event whose name it does not know). The functions that read an answer are captured now,
     before a page script can replace them. Nothing is ever sent with window.postMessage. */
  const on = window.addEventListener.bind(window), off = window.removeEventListener.bind(window), fire = window.dispatchEvent.bind(window);
  const getter = (C, k) => { try { const g = Object.getOwnPropertyDescriptor(C.prototype, k).get; if (typeof g === 'function') return (e) => g.call(e); } catch { /* no such class */ } return (e) => e[k]; };
  const dataOf = getter(globalThis.MessageEvent, 'data'), detailOf = getter(globalThis.CustomEvent, 'detail');
  const CEvent = globalThis.CustomEvent, MEvent = globalThis.MessageEvent;
  const toJSON = JSON.stringify, fromJSON = JSON.parse;
  const EV_MAIN = 'leeway-guard:main', EV_EXT = 'leeway-guard:ext';
  const channel = new MessageChannel();
  const port = channel.port1, portPost = port.postMessage.bind(port);
  let mode = null, seq = 0, shaken = false, evOut = null;
  const waiting = Object.create(null); // id -> { resolve, timer }; no prototype: a page that patches Map or Object.prototype never sees a resolver
  const queue = [];
  const later = setTimeout, cancel = typeof clearTimeout === 'function' ? clearTimeout : () => {};
  const settle = (id, answer) => { const w = waiting[id]; if (!w) return; delete waiting[id]; cancel(w.timer); w.resolve(answer); };
  const deliver = (m) => {
    if (!m || typeof m !== 'object' || typeof m.id !== 'number') return;
    settle(m.id, { decision: m.decision === 'continue' ? 'continue' : 'reject' });
  };
  // Not connected (e.g. a sandboxed frame without the extension): don't hold the dApp hostage (THREAT_MODEL L9).
  // Connected: the card answers (the user decides; content.js rejects a card left alone for 5 minutes or taken away
  // by the page), so this is only a backstop, and it rejects: a timeout never counts as "continue" once connected.
  // Cards are shown one at a time and up to 6 can be waiting, so the backstop is longer than 6 cards of 5 minutes.
  // The timer follows the state: a request made before the channel was ready is re-armed when it connects.
  const arm = (id) => {
    const w = waiting[id];
    if (!w) return;
    cancel(w.timer);
    w.timer = mode
      ? later(() => settle(id, { decision: 'reject', reason: 'timeout' }), 2_400_000)
      : later(() => settle(id, { decision: 'continue', reason: 'guard not connected' }), 2_500);
  };
  const ready = (how) => {
    if (mode) return;
    mode = how;
    for (const id in waiting) arm(id);
    queue.splice(0).forEach(send);
  };
  const send = (msg) => {
    try {
      if (mode === 'port') portPost(msg);
      else if (mode === 'event') fire(new CEvent(evOut, { detail: toJSON(msg) }));
      else queue.push(msg);
    } catch { deliver({ id: msg.id, decision: 'reject' }); } // a payload the channel cannot carry is never let through
  };
  port.onmessage = (e) => {
    const m = dataOf(e) || {};
    if (m.type === 'ack') return ready('port');
    if (mode === 'port') deliver(m);
  };
  const offer = () => fire(new MEvent(EV_MAIN, { ports: [channel.port2] }));
  const onExt = (e) => {
    if (shaken) return;
    const d = detailOf(e);
    if (d == null) return offer(); // content.js started after this file: hand it the port now
    shaken = true;
    off(EV_EXT, onExt, true);
    if (d === 'port') return ready('port');
    if (typeof d === 'string' && /^[0-9a-f]{32}$/.test(d)) {
      evOut = `leeway-guard:${d}:main`;
      on(`leeway-guard:${d}:ext`, (ev) => { const raw = detailOf(ev); if (typeof raw !== 'string') return; let m; try { m = fromJSON(raw); } catch { return; } deliver(m); }, true);
      ready('event');
    }
  };
  on(EV_EXT, onExt, true);
  offer();

  const ask = (payload) => new Promise((resolve) => {
    const id = ++seq;
    waiting[id] = { resolve, timer: null };
    arm(id);
    send({ type: 'check', id, payload });
  });

  // the accounts this site is connected to (eth_accounts), and the sender a dApp named when it is not one of them: the
  // background then checks the request as the connected account and says so (a wallet would refuse or replace it)
  const connected = async (provider, original) => { try { const a = await original.call(provider, { method: 'eth_accounts' }); return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && ADDR.test(x)) : []; } catch { return []; } };
  const notConnected = (sender, accounts) => (typeof sender === 'string' && accounts.length && !accounts.some((a) => a.toLowerCase() === sender.toLowerCase()) ? { account: accounts[0] } : {});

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
      const accounts = await connected(provider, original);
      if (!tx.from) tx.from = accounts[0];
      Object.assign(payload, { kind: 'tx', tx, from: tx.from }, notConnected(tx.from, accounts));
    } else if (method === 'wallet_sendCalls') {
      // EIP-5792: [{ version, chainId, from, calls: [{ to, data, value }], atomicRequired, capabilities }]
      const req = params[0] && typeof params[0] === 'object' ? params[0] : {};
      from = typeof req.from === 'string' ? req.from : null;
      const accounts = await connected(provider, original);
      if (!from) [from] = accounts;
      const calls = (Array.isArray(req.calls) ? req.calls : []).map((c) => ({ to: c?.to ?? null, data: c?.data ?? '0x', value: c?.value ?? '0x0' }));
      // atomicRequired as sent (false: the wallet may run the calls one by one); capability names only (paymasterService,
      // auxiliaryFunds, ...): Guard never uses what a capability says for its verdict
      const capNames = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o) : []);
      const capabilities = [...new Set([...capNames(req.capabilities), ...(Array.isArray(req.calls) ? req.calls.flatMap((c) => capNames(c?.capabilities)) : [])])].slice(0, 10);
      Object.assign(payload, { kind: 'batch', chainId: req.chainId || chainId, calls, from, atomic: req.atomicRequired === true, atomicRequired: typeof req.atomicRequired === 'boolean' ? req.atomicRequired : null, capabilities }, notConnected(from, accounts));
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

  // While a checked request is handed to the wallet, a wallet whose send() or request() calls its own wrapped methods
  // for that same request (same method and params, synchronously) is not checked a second time; any other request is
  let passing = null;
  const keyOf = (r) => { try { return toJSON([r?.method, r?.params ?? null]); } catch { return undefined; } };
  const pass = (req, fn, self, ...args) => { const was = passing; passing = keyOf(req); try { return fn.call(self, ...args); } finally { passing = was; } };
  const nested = (req) => typeof passing === 'string' && keyOf(req) === passing;
  const BATCHED = 'a signing request inside a JSON-RPC batch cannot be checked, so the batch was not sent; send it on its own';
  const SYNC = 'a signing request sent with the synchronous send(payload) cannot be checked, so it was not sent; use request()';
  const watched = (req) => (Array.isArray(req) ? req.some((p) => WATCH.has(p?.method)) : WATCH.has(req?.method) && !nested(req));

  function wrap(provider) {
    if (!provider || typeof provider !== 'object' || provider[TAG] || typeof provider.request !== 'function') return provider;
    const original = provider.request;
    const request = async function (args) {
      let req;
      try { req = snapshot(args); } catch { throw rejected(UNREADABLE); }
      if (!watched(req)) return original.call(this || provider, req);
      await guard(this || provider, original, req);
      return pass(req, original, this || provider, req);
    };
    // the legacy callback forms, sendAsync(payload, cb) and send(payload, cb): a JSON-RPC payload ({ id, jsonrpc,
    // method, params }) or a batch of them, copied once; only the copy is decided on, checked and sent
    const legacy = (fn, self, payload, cb) => {
      let req;
      try { req = payload && typeof payload === 'object' ? named(clone(payload)) : payload; } catch { return cb(rejected(UNREADABLE), null); }
      if (!watched(req)) return fn.call(self, req, cb);
      if (Array.isArray(req)) return cb(rejected(BATCHED), null);
      guard(self, original, req).then(() => pass(req, fn, self, req, cb), (err) => cb(err, null));
    };
    try {
      Object.defineProperty(provider, 'request', { value: request, writable: true, configurable: true });
      if (typeof provider.sendAsync === 'function') {
        const sendAsync = provider.sendAsync;
        Object.defineProperty(provider, 'sendAsync', { configurable: true, writable: true, value(payload, cb) { return legacy(sendAsync, this || provider, payload, cb); } });
      }
      // MetaMask-style send() in all its forms: send(method, params) returns a promise, send(payload, cb) is the callback
      // form, send(payload) is synchronous (wallets answer only a few reads that way)
      if (typeof provider.send === 'function') {
        const send = provider.send;
        Object.defineProperty(provider, 'send', { configurable: true, writable: true, value(a, b) {
          const self = this || provider;
          if (typeof a === 'string') {
            if (!WATCH.has(a)) return send.call(self, a, b);
            let params;
            try { params = b === undefined ? undefined : clone(b); } catch { return Promise.reject(rejected(UNREADABLE)); }
            const req = { method: a, params };
            if (nested(req)) return send.call(self, a, params);
            return guard(self, original, { method: a, params: params ?? [] }).then(() => pass(req, send, self, a, params));
          }
          if (typeof b === 'function') return legacy(send, self, a, b);
          let req;
          try { req = a && typeof a === 'object' ? named(clone(a)) : a; } catch { throw rejected(UNREADABLE); }
          if (watched(req)) throw rejected(SYNC);
          return send.call(self, req, b);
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
})();
