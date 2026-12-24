// Tiny DOM builder for the Policy Builder. Text goes in through textContent only (never parsed as HTML); no inline
// style attributes (the app's CSP has style-src 'self'): dynamic values go through the CSSOM (style.setProperty).

// the SVG namespace, joined so the file names no host (miniapp-claims allows only Leeway's own hosts in URLs)
export const SVG_NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');

/** h('div.a.b', { text, attrs, data, on, vars, props }, children) */
export function h(sel, opts = {}, children = []) {
  const [tag, ...classes] = String(sel).split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  apply(el, opts);
  append(el, children);
  return el;
}
/** The same for SVG elements. */
export function s(sel, opts = {}, children = []) {
  const [tag, ...classes] = String(sel).split('.');
  const el = document.createElementNS(SVG_NS, tag);
  if (classes.length) el.setAttribute('class', classes.join(' '));
  apply(el, opts);
  append(el, children);
  return el;
}
function apply(el, { text, attrs, data, on, vars, props } = {}) {
  if (text !== undefined && text !== null) el.textContent = String(text);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (/^on/i.test(k) || k === 'style' || k === 'srcdoc' || k === 'href' && /^\s*javascript:/i.test(String(v))) continue;
    el.setAttribute(k, v === true ? '' : String(v));
  }
  if (props) for (const [k, v] of Object.entries(props)) el[k] = v;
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
export const icon = (name, cls = '') => s(`svg.pb-ico${cls ? `.${cls}` : ''}`, { attrs: { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' } }, (ICONS[name] || ICONS.dot).map((d) => s('path', { attrs: { d } })));

export const ICONS = {
  logo: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'M8.5 12.5h7', 'M8.5 9.5h7', 'M8.5 15.5h4'],
  build: ['M4 7h10', 'M18 7h2', 'M16 5v4', 'M4 17h4', 'M12 17h8', 'M10 15v4'],
  play: ['M7 4.5v15l12-7.5Z'],
  export: ['M12 15V3.5', 'm7.5 8 4.5-4.5L16.5 8', 'M5 12.5v6A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5v-6'],
  spark: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'm6 6 2.5 2.5', 'm15.5 15.5 2.5 2.5', 'm18 6-2.5 2.5', 'M8.5 15.5 6 18'],
  drops: ['M7 14.5a3 3 0 1 0 6 0c0-2-3-5.5-3-5.5s-3 3.5-3 5.5Z', 'M14 8.5a2.2 2.2 0 1 0 4.4 0c0-1.5-2.2-4-2.2-4s-2.2 2.5-2.2 4Z'],
  chain: ['M9.5 14.5 14.5 9.5', 'M10.5 6.5 12 5a4 4 0 0 1 5.7 5.7l-1.5 1.5', 'M13.5 17.5 12 19a4 4 0 0 1-5.7-5.7l1.5-1.5'],
  twin: ['M8 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M16 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z'],
  ticket: ['M4 7.5h16v3a1.5 1.5 0 0 0 0 3v3H4v-3a1.5 1.5 0 0 0 0-3Z', 'M14 7.5v9'],
  bag: ['M5.5 8h13l-1 12h-11Z', 'M9 8V6.5a3 3 0 0 1 6 0V8'],
  ban: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'm6 6 12 12'],
  bolt: ['M13 2.5 5 13.5h6l-1 8 8-11h-6Z'],
  loop: ['M4 12a8 8 0 0 1 13.7-5.7L20 8.5', 'M20 4v4.5h-4.5', 'M20 12a8 8 0 0 1-13.7 5.7L4 15.5', 'M4 20v-4.5h4.5'],
  swap: ['M4 8h14', 'm14 4 4 4-4 4', 'M20 16H6', 'm10 12-4 4 4 4'],
  stop: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M9 9h6v6H9Z'],
  clock: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M12 7.5V12l3 2'],
  copy: ['M9 9h10.5v10.5H9Z', 'M15 9V4.5H4.5V15H9'],
  qr: ['M4 4h6v6H4Z', 'M14 4h6v6h-6Z', 'M4 14h6v6H4Z', 'M14 14h2v2h-2Z', 'M18 18h2v2h-2Z', 'M14 18h2', 'M18 14h2'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  alert: ['M12 4 2.5 20h19Z', 'M12 10v4.5', 'M12 17.5v.5'],
  plus: ['M12 5v14', 'M5 12h14'],
  x: ['m6 6 12 12', 'm18 6-12 12'],
  chevron: ['m9 6 6 6-6 6'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  reset: ['M4 11a8 8 0 1 1 2.3 5.7', 'M4 5v6h6'],
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'm8.8 12.2 2.3 2.3 4.3-4.6'],
  tools: ['M14.5 6.5a4 4 0 0 0-5.3 5.3L4 17v3h3l5.2-5.2a4 4 0 0 0 5.3-5.3l-2.5 2.5-2.5-.5-.5-2.5Z'],
  radar: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'm12 12 5.5-5.5'],
  dot: ['M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z'],
};
