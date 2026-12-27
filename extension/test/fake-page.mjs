// A fake browser tab for Leeway Guard's offline tests: the unmodified inject.js runs in a "page world" VM and the
// unmodified content.js in an "extension world" VM, the way the manifest loads them at document_start (content.js
// first by default). Both worlds share one window event bus (dispatchEvent calls listeners at once, as in a browser)
// and one small DOM, enough for content.js (closed shadow roots, buttons, keydown, MutationObserver). Page scripts are
// added afterwards with listen() / run(). No browser, no network, no dependencies; background.js is a stub.
if (!globalThis.crypto?.subtle) { const { webcrypto } = await import('node:crypto'); Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); }
if (typeof globalThis.CustomEvent !== 'function') { class CustomEvent extends Event { #detail; constructor(type, init = {}) { super(type, init); this.#detail = init?.detail ?? null; } get detail() { return this.#detail; } } Object.defineProperty(globalThis, 'CustomEvent', { value: CustomEvent, writable: true, configurable: true }); } // Node 18 has no global CustomEvent (Node 19+ has)
import fs from 'node:fs';
import vm from 'node:vm';

const INJECT = fs.readFileSync(new URL('../inject.js', import.meta.url), 'utf8');
const CONTENT = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');

/* ---------------- a tiny DOM ---------------- */
let observers = [];
const notify = (record) => { for (const o of observers) if (o.wants(record)) o.push(record); };
// el.style.cssText writes the style attribute (an attribute mutation, as in a browser)
class Style {
  constructor(node) { this.node = node; }
  get cssText() { return this.node.attrs.style || ''; }
  set cssText(v) { this.node.setAttribute('style', v); }
}
class Node {
  constructor(tag) { this.tagName = tag ? String(tag).toUpperCase() : null; this.childNodes = []; this.parentNode = null; this.attrs = {}; this.listeners = {}; this.style = new Style(this); this.shadow = null; this.disabled = false; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.isDocumentRoot === true || (n.host?.isConnected ?? false); }
  get children() { return this.childNodes.filter((c) => c.tagName); }
  get textContent() { return this.text ?? (this.shadow ? this.shadow.textContent : '') + this.childNodes.map((c) => c.textContent).join(''); }
  set className(v) { this.attrs.class = v; }
  get className() { return this.attrs.class || ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'disabled') this.disabled = true; if (this.isConnected) notify({ type: 'attributes', target: this, attributeName: k }); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; if (k === 'disabled') this.disabled = false; if (this.isConnected) notify({ type: 'attributes', target: this, attributeName: k }); }
  getAttributeNames() { return Object.keys(this.attrs); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  fire(t, e = {}) { for (const fn of [...(this.listeners[t] || [])]) fn.call(this, e); }
  append(...kids) { for (const k of kids) this.appendChild(typeof k === 'string' ? Object.assign(new Node(), { text: k }) : k); }
  appendChild(k) { if (k.parentNode) k.remove(); k.parentNode = this; this.childNodes.push(k); if (this.isConnected) notify({ type: 'childList', target: this, addedNodes: [k], removedNodes: [] }); return k; }
  remove() { const p = this.parentNode; if (!p) return; const was = this.isConnected; p.childNodes = p.childNodes.filter((c) => c !== this); this.parentNode = null; if (was) notify({ type: 'childList', target: p, addedNodes: [], removedNodes: [this] }); }
  replaceChildren(...kids) { for (const c of [...this.childNodes]) c.remove(); this.append(...kids); }
  attachShadow() { this.shadow = new Node(); this.shadow.host = this; return this.shadow; }
  focus() { doc.activeElement = this; }
  click() { if (!this.disabled) this.fire('click', { target: this }); }
  all(pred, out = []) { for (const c of this.childNodes) { if (pred(c)) out.push(c); c.all(pred, out); } if (this.shadow) this.shadow.all(pred, out); return out; }
  // enough for content.js's badge scan: 'a[href]' (links in the light DOM, not in shadow roots; the href is read as
  // written, so tests use absolute URLs)
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => { for (const c of n.childNodes) { if (sel === 'a[href]' && c.tagName === 'A' && 'href' in c.attrs) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  get href() { return this.attrs.href ?? ''; }
}
let doc;
function makeDocument() {
  doc = new Node('#document');
  const html = new Node('html'); html.isDocumentRoot = false;
  doc.isDocumentRoot = true;
  doc.appendChild(html);
  const body = new Node('body'); html.appendChild(body);
  Object.assign(doc, {
    documentElement: html, body, readyState: 'complete', activeElement: null,
    createElement: (t) => new Node(t), createElementNS: (_ns, t) => new Node(t), createTextNode: (s) => Object.assign(new Node(), { text: String(s) }),
  });
  return doc;
}
class MutationObserver {
  constructor(cb) { this.cb = cb; this.targets = []; this.queue = []; observers.push(this); }
  observe(target, opts) { this.targets.push({ target, opts }); }
  disconnect() { this.targets = []; observers = observers.filter((o) => o !== this); }
  takeRecords() { return this.queue.splice(0); }
  wants(r) {
    return this.targets.some(({ target, opts }) => (r.type === 'attributes' ? opts.attributes && (r.target === target || (opts.subtree && contains(target, r.target))) : opts.childList && (r.target === target || (opts.subtree && contains(target, r.target)))));
  }
  push(r) { if (!this.queue.length) queueMicrotask(() => { const rs = this.queue.splice(0); if (rs.length) this.cb(rs, this); }); this.queue.push(r); }
}
const contains = (a, b) => { for (let n = b; n; n = n.parentNode) if (n === a) return true; return false; };

/* ---------------- the tab ---------------- */
// order: 'content-first' (manifest order) | 'inject-first' | 'late' (the extension side starts lateMs later)
//        | 'no-content' (the extension side never runs)
// ports: false = a browser that does not hand a MessagePort from the page world to the extension world
// verdict(payload) -> the background's answer to { type: 'analyze' } (default: Looks safe; may return a promise);
// state: { enabled, paused } or a function returning it (a promise that never settles: the background never answers)
// timerScale(ms) -> ms: speeds up long timers (both worlds)
// badge(slug) -> the background's answer to { type: 'badge', slug } (default: {})
// host: the page's location.host and location.hostname (default 'dapp.example'; 'leeway.icu' for the demo ping)
export function makeTab({ order = 'content-first', lateMs = 150, ports = true, verdict, badge, state = { enabled: true }, timerScale = (ms) => ms, host = 'dapp.example' } = {}) {
  observers = [];
  const document = makeDocument();
  const bus = {};
  const seen = []; // every window event type dispatched, in order
  const on = (world) => (t, fn) => { (bus[t] ||= []).push({ fn, world }); };
  const off = (t, fn) => { bus[t] = (bus[t] || []).filter((x) => x.fn !== fn); };
  const fire = (e) => {
    seen.push(e.type);
    for (const { fn, world } of [...(bus[e.type] || [])]) {
      // a browser that cannot hand a port across worlds: the extension world sees a MessageEvent without its ports
      const view = world === 'ext' && !ports && e instanceof MessageEvent ? { type: e.type, ports: [], data: null } : e;
      fn(view);
    }
    return true;
  };
  const timers = [];
  const later = (scale) => (f, ms) => { const t = setTimeout(f, scale ? timerScale(ms ?? 0) : ms); t.unref?.(); timers.push(t); return t; };
  const base = (world) => ({
    crypto: globalThis.crypto, MessageChannel, MessageEvent, CustomEvent, Symbol, Object, Array, Uint8Array, Map, Set, Promise, Error, JSON, Reflect, String, Number, RegExp, structuredClone, queueMicrotask,
    setInterval: () => 0, clearInterval: () => {}, clearTimeout: (t) => clearTimeout(t),
    addEventListener: on(world), removeEventListener: off, dispatchEvent: fire, document, Node, MutationObserver, location: { host, hostname: host.replace(/:\d+$/, '') },
  });
  // the page world (inject.js and page scripts)
  const main = { ...base('page'), setTimeout: later(true), clearTimeout: (t) => clearTimeout(t) };
  main.window = main;
  const postListeners = [];
  main.addEventListener = (t, fn) => (t === 'message' ? postListeners.push(fn) : on('page')(t, fn));
  main.postMessage = (data) => setImmediate(() => { for (const fn of [...postListeners]) fn({ source: main, data, ports: [] }); });
  vm.createContext(main);
  // the extension world (content.js) with a stub background
  const sent = [];
  let ids = 0;
  const runtime = {
    async sendMessage(msg) {
      sent.push(msg);
      if (msg.type === 'state') return typeof state === 'function' ? state() : state;
      // like background.js: every checked request gets an id that its decision message carries back
      if (msg.type === 'analyze') return { request_id: (++ids).toString(16).padStart(32, '0'), ...(await (verdict ? verdict(msg.payload) : { verdict: 'SAFE_TO_SIGN', kind: msg.payload.kind, method: msg.payload.method })) };
      if (msg.type === 'badge' && badge) return badge(msg.slug);
      return {};
    },
    onMessage: { addListener() {} },
    getManifest: () => ({ version: '0.0.0-test' }),
  };
  const ext = { ...base('ext'), setTimeout: later(true), chrome: { runtime } };
  ext.window = ext;
  ext.postMessage = main.postMessage;
  vm.createContext(ext);
  const runContent = () => vm.runInContext(CONTENT, ext);
  if (order === 'content-first') runContent();
  vm.runInContext(INJECT, main);
  if (order === 'inject-first') runContent();
  if (order === 'late') { const t = setTimeout(runContent, lateMs); t.unref?.(); }

  // a fake wallet: records what it is asked to sign
  const wallet = [];
  const install = (extra = {}) => {
    main.window.ethereum = {
      async request(a) { if (a.method === 'eth_chainId') return '0x1'; if (a.method === 'eth_accounts') return ['0x' + '1'.repeat(40)]; wallet.push(JSON.parse(JSON.stringify({ method: a.method, params: a.params }))); return '0xhash'; },
      sendAsync(p, cb) { wallet.push(JSON.parse(JSON.stringify({ method: p?.method, params: p?.params, via: 'sendAsync', batch: Array.isArray(p) ? p.length : undefined }))); setImmediate(() => cb(null, { id: p?.id, jsonrpc: '2.0', result: '0xhash' })); },
      ...extra,
    };
    return main.window.ethereum;
  };
  // the cards on screen (shadow roots are closed to the page, the test looks inside anyway)
  const hosts = () => document.documentElement.all((n) => n.tagName === 'LEEWAY-GUARD');
  const cards = () => hosts().filter((h) => h.isConnected).flatMap((h) => h.shadow.all((n) => (n.attrs.class || '').split(' ').includes('card')));
  const buttons = (d) => cards().flatMap((c) => c.all((n) => n.attrs['data-d'] === d));
  const click = (d) => { const b = buttons(d).at(-1); if (!b) return false; b.click(); return true; };
  const key = (k) => {
    const e = { key: k, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
    document.fire('keydown', e);
    if (!e.stopped && k === 'Enter' && document.activeElement?.tagName === 'BUTTON') document.activeElement.click();
  };
  const run = (code) => vm.runInContext(code, main);
  return {
    main, ext, document, wallet, sent, seen, install, hosts, cards, buttons, click, key, run,
    listen: on('page'), dispatch: fire, runContent,
    decisions: () => sent.filter((m) => m.type === 'decision').map((m) => m.decision),
    checks: () => sent.filter((m) => m.type === 'analyze').map((m) => m.payload),
    stop: () => { for (const t of timers) clearTimeout(t); observers = []; },
  };
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (f, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await sleep(5); } return true; };
export const settle = (p) => p.then((v) => ({ ok: v }), (e) => ({ code: e.code, message: e.message }));
