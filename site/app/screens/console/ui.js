// Owner Console UI kit: element builder (text only through textContent), formatting, hold-to-confirm, swipe, sheets,
// the PIN pad. No innerHTML anywhere: every string a state carries was written by an agent or a merchant.

export const reduced = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** h('div.a.b', {text, class, on: {click}, attrs...}, ...children) */
export function h(sel, props = null, ...kids) {
  const [tag, ...cls] = String(sel).split('.');
  const el = document.createElement(tag || 'div');
  if (cls.length) el.className = cls.join(' ');
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'text') el.textContent = String(v);
      else if (k === 'class') el.className = `${el.className} ${v}`.trim();
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'style') for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; }
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
// the SVG namespace from the parser itself (a constant empty <svg>, no data), so no URL is typed into the app
let NS = null;
const svgNs = () => { if (!NS) { const t = document.createElement('span'); t.innerHTML = '<svg></svg>'; NS = t.firstElementChild.namespaceURI; } return NS; };
export function svg(viewBox, paths, cls = 'cn-ico') {
  const s = document.createElementNS(svgNs(), 'svg'); s.setAttribute('viewBox', viewBox); s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true');
  for (const d of paths) { const p = document.createElementNS(svgNs(), 'path'); p.setAttribute('d', d); s.append(p); }
  return s;
}
export const ICON = {
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'm8.8 12 2.2 2.2 4.4-4.6'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7.5V12l3 2'],
  ledger: ['M6 3.5h9l3 3v14H6Z', 'M9 10h6M9 13.5h6M9 17h4'],
  budget: ['M4 18.5a8 8 0 0 1 16 0', 'M12 18.5 15.5 12'],
  history: ['M4 12a8 8 0 1 0 2.4-5.7', 'M4 4v4.5h4.5', 'M12 8v4.2l2.8 1.6'],
  devices: ['M8 2.8h8a1.5 1.5 0 0 1 1.5 1.5v15.4a1.5 1.5 0 0 1-1.5 1.5H8a1.5 1.5 0 0 1-1.5-1.5V4.3A1.5 1.5 0 0 1 8 2.8Z', 'M11 18h2'],
  stop: ['M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7Z', 'M9 9h6v6H9Z'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  x: ['M6 6l12 12M18 6 6 18'],
  chevron: ['m9 5 7 7-7 7'],
  key: ['M14.5 4a5.5 5.5 0 1 1-4.7 8.4L4 18.2V21h2.8v-2h2v-2h2l1.4-1.4A5.5 5.5 0 0 1 14.5 4Z', 'M16 8.5h.01'],
  scan: ['M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3', 'M7 12h10'],
  wifi: ['M2.5 8.5a14 14 0 0 1 19 0', 'M5.8 12a9.5 9.5 0 0 1 12.4 0', 'M9 15.5a5 5 0 0 1 6 0', 'M12 19h.01'],
  bolt: ['M13 2.5 5 13.5h6l-1 8 8-11h-6Z'],
  insights: ['M4 20h16', 'M7 16.5v-4', 'M12 16.5V7', 'M17 16.5v-6.5'],
  agent: ['M12 3v2.5', 'M7 7.5h10a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V9.5a2 2 0 0 1 2-2Z', 'M9.5 12.5h.01M14.5 12.5h.01'],
};
export const icon = (name, cls) => svg('0 0 24 24', ICON[name] || ICON.shield, cls ? `cn-ico ${cls}` : 'cn-ico');

/* ---------- formatting ---------- */
export const usd = (v, { cents = true } = {}) => {
  if (v == null || !Number.isFinite(Number(v))) return '?';
  const n = Number(v);
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 })}`;
};
/** The value of a request as every Leeway channel names it (content.js valueText): never "$0" for an unpriced one. */
export function valueText(a) {
  const d = a?.details || {};
  if (d.value_unknown === true) return Number.isFinite(d.value_counted_usd) ? `unknown (counted as ${usd(d.value_counted_usd)})` : 'unknown';
  return usd(a?.value_usd);
}
export const shortId = (s, n = 4) => { const t = String(s ?? ''); return t.length > n * 2 + 1 ? `${t.slice(0, n)}…${t.slice(-n)}` : t; };
export const shortAddr = (s) => (/^0x[0-9a-fA-F]{40}$/.test(String(s)) ? `${s.slice(0, 6)}…${s.slice(-4)}` : String(s ?? ''));
export const hhmm = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); };
export function ago(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const s = Math.round(ms / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
export function left(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'expired';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
/** One-line text as content.js shows it: line breaks and tabs become spaces, invisible format characters become \uXXXX. */
export function shown(v, max = 400) {
  const t = String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/* ---------- gestures ---------- */
/**
 * Hold-to-confirm on a button: fills over `ms`, fires onDone once; releasing early cancels. Keyboard: hold Enter/Space.
 * The button gets --p (0..1) for its fill.
 */
export function holdable(btn, { ms = 900, onDone, haptic, voice } = {}) {
  // voice: optional () => { progress(p), complete(), cancel() } (core/sound hold). It plays the rising tone and fires the
  // quarter and completion haptics itself, so they are not doubled here.
  let raf = 0, t0 = 0, done = false, ticks = 0, v = null;
  const set = (p) => btn.style.setProperty('--p', String(p));
  const finish = () => {
    done = true; raf = 0; set(1); btn.classList.remove('is-holding'); btn.classList.add('is-done');
    if (v) { try { v.complete(); } catch { /* sound is optional */ } v = null; } else haptic?.('heavy');
    onDone?.();
  };
  const stop = (e) => {
    const held = raf && performance.now() - t0 >= ms; // released after the full time: it counts, even if no frame ran
    cancelAnimationFrame(raf); raf = 0;
    if (held && !done && e && (e.type === 'pointerup' || e.type === 'keyup')) { finish(); return; }
    if (!done) { set(0); btn.classList.remove('is-holding'); try { v?.cancel(); } catch { /* sound is optional */ } v = null; }
  };
  const frame = (t) => {
    const p = Math.min(1, (t - t0) / ms); set(p);
    if (v) { try { v.progress(p); } catch { /* sound is optional */ } } else { const k = Math.floor(p * 4); if (k > ticks) { ticks = k; haptic?.('light'); } }
    if (p >= 1) { finish(); return; }
    raf = requestAnimationFrame(frame);
  };
  const start = (e) => {
    if (btn.disabled || raf || done) return;
    if (e.type === 'pointerdown') { if (e.button !== 0) return; btn.setPointerCapture?.(e.pointerId); }
    e.preventDefault?.();
    ticks = 0; t0 = performance.now(); btn.classList.add('is-holding'); haptic?.('medium');
    try { v = voice ? voice() : null; } catch { v = null; }
    raf = requestAnimationFrame(frame);
  };
  btn.addEventListener('pointerdown', start);
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, stop);
  btn.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) start(e); });
  btn.addEventListener('keyup', (e) => { if (e.key === 'Enter' || e.key === ' ') stop(e); });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  return { reset() { done = false; btn.classList.remove('is-done'); set(0); } };
}

/** Horizontal swipe on a card: past `at` px fires onLeft / onRight; the card follows the finger. Taps pass through. */
export function swipeable(card, { at = 92, onLeft, onRight, haptic } = {}) {
  let x0 = 0, y0 = 0, dx = 0, id = null, horizontal = null, armed = 0;
  const reset = () => { card.style.transform = ''; card.style.setProperty('--sw', '0'); card.classList.remove('is-swiping', 'sw-left', 'sw-right'); };
  card.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse' && e.button !== 0) return; id = e.pointerId; x0 = e.clientX; y0 = e.clientY; dx = 0; horizontal = null; armed = 0; });
  card.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (horizontal === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) { horizontal = Math.abs(mx) > Math.abs(my) * 1.3; if (horizontal) { card.setPointerCapture?.(id); card.classList.add('is-swiping'); } }
    if (!horizontal) return;
    dx = Math.max(-160, Math.min(160, mx));
    card.style.transform = `translateX(${dx}px) rotate(${dx / 60}deg)`;
    card.style.setProperty('--sw', String(Math.min(1, Math.abs(dx) / at)));
    card.classList.toggle('sw-left', dx < 0); card.classList.toggle('sw-right', dx > 0);
    const a = Math.abs(dx) >= at ? Math.sign(dx) : 0;
    if (a && a !== armed) haptic?.('select');
    armed = a;
  });
  const end = (e) => {
    if (e.pointerId !== id) return; id = null;
    if (horizontal) { e.preventDefault?.(); card.dataset.swiped = '1'; setTimeout(() => { delete card.dataset.swiped; }, 50); }
    const a = armed; reset();
    if (a < 0) onLeft?.(); else if (a > 0) onRight?.();
  };
  card.addEventListener('pointerup', end); card.addEventListener('pointercancel', end);
}

/* ---------- sheets ---------- */
/** A bottom sheet inside `host`. -> {el, close()} ; onClose runs once. */
export function sheet(host, content, { onClose, tone = '', label = 'Dialog', dismissable = true } = {}) {
  const panel = h(`div.cn-sheet__panel${tone ? `.cn-sheet--${tone}` : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': label }, h('i.cn-sheet__grip', { 'aria-hidden': 'true' }), content);
  const el = h('div.cn-sheet', null, h('div.cn-sheet__scrim', { on: { click: () => { if (dismissable) close(); } } }), panel);
  let closed = false;
  function close() {
    if (closed) return; closed = true;
    el.classList.add('is-out');
    setTimeout(() => el.remove(), reduced() ? 0 : 260);
    onClose?.();
  }
  host.append(el);
  requestAnimationFrame(() => el.classList.add('is-in'));
  return { el, panel, close };
}

/**
 * The PIN pad: 6 to 12 digits, Enter when 6+ are in (the confirm key appears). submit(pin) -> Promise; while it runs the
 * pad shows "Signing on this phone…". Returns {el, clear(), error(msg)}.
 */
export function pinPad({ title, sub = '', min = 6, max = 12, submitText = 'Sign', submit, haptic }) {
  let pin = '', busy = false;
  const dots = h('div.cn-pin__dots', { 'aria-hidden': 'true' });
  const live = h('p.cn-pin__msg', { role: 'status', 'aria-live': 'polite' });
  const paint = () => {
    dots.replaceChildren(...Array.from({ length: Math.max(min, pin.length) }, (_, i) => h(`i${i < pin.length ? '.is-on' : ''}`)));
    ok.disabled = busy || pin.length < min; ok.classList.toggle('is-ready', pin.length >= min);
  };
  const press = (d) => { if (busy || pin.length >= max) return; pin += d; haptic?.('select'); live.textContent = ''; el.classList.remove('is-error'); paint(); };
  const del = () => { if (busy) return; pin = pin.slice(0, -1); haptic?.('light'); paint(); };
  const go = async () => {
    if (busy || pin.length < min) return;
    busy = true; el.classList.add('is-busy'); live.textContent = 'Signing on this phone…'; paint();
    try { await submit(pin); } finally { pin = ''; busy = false; el.classList.remove('is-busy'); paint(); }
  };
  const key = (label, fn, cls = '') => h(`button.cn-pin__key${cls}`, { type: 'button', text: label, 'aria-label': label === '⌫' ? 'Delete' : label, on: { click: fn } });
  const ok = h('button.cn-pin__key.cn-pin__ok', { type: 'button', 'aria-label': submitText, on: { click: go } }, icon('check'));
  const keys = h('div.cn-pin__keys', null, ...'123456789'.split('').map((d) => key(d, () => press(d))), key('⌫', del, '.cn-pin__del'), key('0', () => press('0')), ok);
  const el = h('div.cn-pin', null, h('h3.cn-pin__title', { text: title }), sub ? h('p.cn-pin__sub', { text: sub }) : null, dots, live, keys);
  const onKey = (e) => { if (!el.isConnected) { removeEventListener('keydown', onKey); return; } if (/^\d$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') del(); else if (e.key === 'Enter') go(); };
  addEventListener('keydown', onKey);
  paint();
  return {
    el,
    clear() { pin = ''; paint(); },
    error(msg) { live.textContent = msg; el.classList.add('is-error'); haptic?.('error'); el.animate?.([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(0)' }], { duration: 260 }); },
    note(msg) { live.textContent = msg; },
  };
}
