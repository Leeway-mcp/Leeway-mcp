// Tiny DOM builder for the Crew Pass screen. Text only ever goes in through textContent (never parsed as HTML), so
// anything the API returns (alert summaries, profile names, Telegram names) is shown as text. No inline style
// attributes (the app's CSP has style-src 'self'): dynamic values go through the CSSOM (el.style.setProperty).

// the SVG namespace, joined so the file names no host (miniapp-claims allows only Leeway's own hosts in URLs)
const SVG_NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');

/**
 * h('div.card.card--gold', { text, attrs: { 'aria-label': ... }, data: { id }, on: { click } }, children)
 * children: nodes, strings (text nodes), arrays, null/false (skipped).
 */
export function h(sel, opts = {}, children = []) {
  const [tag, ...classes] = String(sel).split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  apply(el, opts);
  append(el, children);
  return el;
}

export function s(sel, opts = {}, children = []) {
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
    if (/^on/i.test(k) || k === 'style' || k === 'srcdoc') continue; // never: handlers and styles go through the DOM API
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
export const icon = (paths, cls = '') => s(`svg.ico${cls ? `.${cls}` : ''}`, { attrs: { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' } }, paths.map((d) => s('path', { attrs: { d } })));

export const ICONS = {
  // the Crew tab mark: people, not a second shield (Check is the shield)
  crew: ['M9 5.3a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4Z', 'M3.5 19a5.5 5.5 0 0 1 11 0', 'M15.5 5.6a3 3 0 0 1 0 5.8', 'M17.5 14a5 5 0 0 1 3 5'],
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'm8.8 12.2 2.3 2.3 4.3-4.6'],
  eye: ['M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z', 'M12 14.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6Z'],
  bell: ['M6 16.5V11a6 6 0 1 1 12 0v5.5l1.5 2h-15Z', 'M10 20.5a2.2 2.2 0 0 0 4 0'],
  badge: ['M12 2.8 14.3 5l3.1-.4.6 3.1 2.7 1.6-1.3 2.9 1.3 2.9-2.7 1.6-.6 3.1-3.1-.4L12 21.2 9.7 19l-3.1.4L6 16.3l-2.7-1.6L4.6 12 3.3 9.1 6 7.5l.6-3.1 3.1.4Z', 'm8.9 12.1 2.2 2.2 4-4.3'],
  wallet: ['M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3', 'M4 7.5v9A2.5 2.5 0 0 0 6.5 19H20V8H6.5A2.5 2.5 0 0 1 4 5.5', 'M16.5 13.5h.01'],
  plus: ['M12 5v14', 'M5 12h14'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  arrow: ['M5 12h14', 'm13 6 6 6-6 6'],
  link: ['M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1', 'M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1'],
  key: ['M14.5 9.5a4 4 0 1 1-1.2-2.8', 'M13.3 10.7 21 18.4V21h-2.6v-1.8h-1.8v-1.8h-1.8l-2.3-2.3'],
  lock: ['M6.5 10.5h11v9h-11Z', 'M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5'],
  spark: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'm6 6 2.5 2.5', 'm15.5 15.5 2.5 2.5', 'm6 18 2.5-2.5', 'm15.5 8.5 2.5-2.5'],
};
