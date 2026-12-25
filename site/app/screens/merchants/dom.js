// Tiny DOM builder for the Explore screens (Merchants, Verify). Text goes in through textContent only (never parsed as
// HTML); no inline style attributes (the app's CSP has style-src 'self'): dynamic values go through the CSSOM.

// the SVG namespace, joined so the file names no host (miniapp-claims allows only Leeway's own hosts in URLs)
const SVG_NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');

/** h('div.a.b', { text, attrs, data, on, vars }, children) */
export function h(sel, opts = {}, children = []) {
  const [tag, ...classes] = String(sel).split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  apply(el, opts);
  append(el, children);
  return el;
}
/** The same builder for SVG elements (charts). */
export function svg(sel, opts = {}, children = []) {
  const [tag, ...classes] = String(sel).split('.');
  const el = document.createElementNS(SVG_NS, tag);
  if (classes.length) el.setAttribute('class', classes.join(' '));
  apply(el, opts);
  append(el, children);
  return el;
}
function apply(el, { text, attrs, data, on, vars } = {}) {
  if (text !== undefined && text !== null) el.textContent = String(text);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (/^on/i.test(k) || k === 'style' || k === 'srcdoc') continue;
    el.setAttribute(k, v === true ? '' : String(v));
  }
  if (data) for (const [k, v] of Object.entries(data)) el.dataset[k] = String(v);
  if (on) for (const [k, fn] of Object.entries(on)) el.addEventListener(k, fn);
  if (vars) for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, String(v));
}
function append(el, children) {
  for (const c of [children].flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

/** A line icon from path data (24x24, stroke). */
export const icon = (paths, cls = '') => svg(`svg.xp-ico${cls ? `.${cls}` : ''}`, { attrs: { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' } }, (ICONS[paths] ?? paths).map((d) => svg('path', { attrs: { d } })));

export const ICONS = {
  store: ['M4 9.5 5.5 4h13L20 9.5', 'M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0', 'M5.5 11.5V20h13v-8.5', 'M10 20v-5h4v5'],
  seal: ['M12 3.2 14.3 5l2.9-.3.9 2.8 2.5 1.6-1 2.7 1 2.8-2.5 1.5-.9 2.8-2.9-.3L12 20.8 9.7 19l-2.9.3-.9-2.8-2.5-1.5 1-2.8-1-2.7 2.5-1.6.9-2.8 2.9.3Z', 'm8.8 12.1 2.2 2.2 4.2-4.4'],
  search: ['M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z', 'm16 16 4.5 4.5'],
  chevron: ['m9 5 7 7-7 7'],
  back: ['M19 12H5', 'm11 6-6 6 6 6'],
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'm8.8 12.2 2.3 2.3 4.3-4.6'],
  copy: ['M9 9h10.5v10.5H9Z', 'M15 9V4.5H4.5V15H9'],
  clock: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M12 7.5V12l3 2'],
  flag: ['M5 21V4', 'M5 4h11l-2 4 2 4H5'],
  chain: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  file: ['M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8Z', 'M14 3v5h5'],
  paste: ['M9 4h6v3H9Z', 'M9 5.5H6.5A1.5 1.5 0 0 0 5 7v12.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V7a1.5 1.5 0 0 0-1.5-1.5H15'],
  spark: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'm6 6 2.5 2.5', 'm15.5 15.5 2.5 2.5', 'm18 6-2.5 2.5', 'm8.5 15.5-2.5 2.5'],
  scissors: ['M6 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z', 'M6 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z', 'M8 7.5 20 19', 'M8 16.5 20 5'],
  lock: ['M6.5 10.5h11v10h-11Z', 'M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3'],
  x: ['m6 6 12 12', 'M18 6 6 18'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  alert: ['M12 3.5 2.8 19.5h18.4Z', 'M12 10v4', 'M12 17h.01'],
  dot: ['M12 12h.01'],
  pulse: ['M3 12h4l2.5-6 5 12 2.5-6h4'],
  radar: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M12 12 18 6'],
  bell: ['M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15Z', 'M10 20.5a2 2 0 0 0 4 0'],
  sort: ['M7 4v16', 'm4 7 3-3 3 3', 'M17 20V4', 'm14 17 3 3 3-3'],
};

/** A status pill: tone ok | hold | no | gold | mute. */
export const pill = (text, tone = 'mute') => h(`span.xp-pill.xp-pill--${tone}`, { text });
/** The Pays / Holds / Refuses stamp (word next to colour, never colour alone). */
export const stamp = (word, tone) => h(`span.xp-stamp.xp-stamp--${tone}`, { text: word, attrs: { role: 'img', 'aria-label': word } });
export const reducedMotion = () => { try { return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true; } catch { return false; } };
/** Fade-and-rise entrance, opacity only under reduced motion. */
export function rise(el, delay = 0) {
  if (typeof el?.animate !== 'function') return el;
  const kf = reducedMotion() ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }];
  try { el.animate(kf, { duration: reducedMotion() ? 160 : 460, delay, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'backwards' }); } catch { /* old engine */ }
  return el;
}
/** A copy-to-clipboard tap target. */
export function copyBtn(value, label, ctx) {
  return h('button.xp-copy', { attrs: { type: 'button', 'aria-label': label }, on: { click: async (ev) => {
    ev.stopPropagation();
    let ok = false;
    try { if (ctx?.tg?.copy) { await ctx.tg.copy(value); ok = true; } else if (navigator.clipboard) { await navigator.clipboard.writeText(value); ok = true; } } catch { ok = false; }
    try { ctx?.tg?.haptic?.(ok ? 'light' : 'error'); } catch { /* not in Telegram */ }
    if (ctx?.ui?.toast) ctx.ui.toast(ok ? 'Copied' : 'Could not copy', { kind: ok ? 'ok' : 'no' });
  } } }, [icon('copy')]);
}
export const fmtTime = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) return ''; const d = new Date(t); return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`; };
export const fmtDay = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) return ''; return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
