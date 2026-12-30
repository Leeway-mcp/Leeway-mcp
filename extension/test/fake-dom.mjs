// A tiny DOM for Leeway Guard's extension-page tests (popup.html, welcome.html): parses the real page's HTML into nodes
// with ids, attributes, text, events and the properties the page scripts use (value, checked, disabled, hidden,
// className, classList, children, replaceChildren). No browser, no dependencies. Not a general HTML parser: it reads
// the extension's own pages, which are well-formed.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));

export class FakeNode {
  constructor(tag, doc) { this.tagName = tag ? tag.toUpperCase() : null; this.attrs = {}; this.childNodes = []; this.parentNode = null; this.listeners = {}; this.ownerDocument = doc; this._value = null; this._checked = null; this.text = null; }
  get children() { return this.childNodes.filter((c) => c.tagName); }
  get textContent() { return this.text ?? this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { this.childNodes = []; if (this.tagName) { const t = new FakeNode(null, this.ownerDocument); t.text = String(v); t.parentNode = this; this.childNodes.push(t); } else this.text = String(v); }
  get id() { return this.attrs.id ?? ''; }
  get className() { return this.attrs.class ?? ''; }
  set className(v) { this.attrs.class = String(v); }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (...c) => { self.className = [...new Set([...list(), ...c])].join(' '); },
      remove: (...c) => { self.className = list().filter((x) => !c.includes(x)).join(' '); },
      toggle: (c, force) => { const on = force ?? !list().includes(c); if (on) self.className = [...new Set([...list(), c])].join(' '); else self.className = list().filter((x) => x !== c).join(' '); return on; },
    };
  }
  get hidden() { return 'hidden' in this.attrs; }
  set hidden(v) { if (v) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  get disabled() { return 'disabled' in this.attrs; }
  set disabled(v) { if (v) this.attrs.disabled = ''; else delete this.attrs.disabled; }
  get checked() { return this._checked ?? 'checked' in this.attrs; }
  set checked(v) { this._checked = Boolean(v); }
  get value() { return this._value ?? this.attrs.value ?? ''; }
  set value(v) { this._value = String(v); }
  get href() { return this.attrs.href ?? ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  /** Calls the listeners for `type` (a test's click / input / submit); returns whatever promises they returned. */
  fire(type, init = {}) { const e = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init }; return Promise.all((this.listeners[type] || []).map((fn) => fn.call(this, e))); }
  focus() { this.ownerDocument.activeElement = this; }
  appendChild(k) { if (k.parentNode) k.parentNode.childNodes = k.parentNode.childNodes.filter((c) => c !== k); k.parentNode = this; this.childNodes.push(k); return k; }
  append(...kids) { for (const k of kids) this.appendChild(typeof k === 'object' ? k : this.ownerDocument.createTextNode(String(k))); }
  replaceChildren(...kids) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...kids); }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this); this.parentNode = null; }
  /** Every element below this one (depth first) that passes `pred`. */
  all(pred = () => true) { const out = []; const walk = (n) => { for (const c of n.childNodes) if (c.tagName) { if (pred(c)) out.push(c); walk(c); } }; walk(this); return out; }
}

export function parseDocument(html) {
  const doc = { activeElement: null };
  const root = new FakeNode('#document', doc);
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const src = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<!doctype[^>]*>/i, '');
  const re = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[4] != null) { if (m[4].trim() || top().childNodes.length) { const t = new FakeNode(null, doc); t.text = decode(m[4]); top().appendChild(t); } continue; }
    const tag = m[1].toLowerCase();
    if (m[0].startsWith('</')) { while (stack.length > 1 && top().tagName !== tag.toUpperCase()) stack.pop(); if (stack.length > 1) stack.pop(); continue; }
    const el = new FakeNode(tag, doc);
    for (const [, k, v1, v2, v3] of m[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) el.attrs[k] = decode(v1 ?? v2 ?? v3 ?? '');
    top().appendChild(el);
    if (!VOID.has(tag) && !m[3]) stack.push(el);
  }
  Object.assign(doc, {
    root,
    documentElement: root.children[0] ?? root,
    getElementById: (id) => root.all((n) => n.attrs.id === id)[0] ?? null,
    querySelectorAll: (sel) => root.all((n) => n.tagName === sel.toUpperCase()),
    createElement: (tag) => new FakeNode(tag, doc),
    createTextNode: (text) => { const t = new FakeNode(null, doc); t.text = String(text); return t; },
  });
  return doc;
}
