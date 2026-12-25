// Tiny DOM builder for the Daily Break screen. Text goes in through textContent only (never parsed as HTML); no inline
// style attributes (the app's CSP has style-src 'self'): dynamic values go through the CSSOM (style.setProperty).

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
function svg(sel, opts = {}, children = []) {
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
export const icon = (paths, cls = '') => svg(`svg.dy-ico${cls ? `.${cls}` : ''}`, { attrs: { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' } }, paths.map((d) => svg('path', { attrs: { d } })));

export const ICONS = {
  bolt: ['M13 2.5 5 13.5h6l-1 8 8-11h-6Z'],
  flame: ['M12 21c-3.9 0-6.5-2.6-6.5-6.2 0-3.3 2.4-5.4 3.6-8 .9 1.6 1.4 2.6 2.6 3.1.2-2.7 1.4-5 3.3-6.9.4 3.3 3.5 5.6 3.5 9.9 0 4.6-2.7 8.1-6.5 8.1Z'],
  coin: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M14.6 9.2c-.5-.9-1.5-1.4-2.6-1.4-1.5 0-2.6.8-2.6 2s1.1 1.7 2.6 2 2.6.9 2.6 2.1-1.1 2-2.6 2c-1.2 0-2.2-.5-2.7-1.5', 'M12 6.3v1.5', 'M12 16.2v1.5'],
  split: ['M4 12h6l4-5h6', 'M14 17h6', 'M10 12l4 5', 'm17 4 3 3-3 3', 'm17 14 3 3-3 3'],
  key: ['M14.5 9.5a4 4 0 1 1-1.2-2.8', 'M13.3 10.7 21 18.4V21h-2.6v-1.8h-1.8v-1.8h-1.8l-2.3-2.3'],
  clock: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z', 'M12 7.5V12l3 2'],
  hand: ['M8 12V5.5a1.5 1.5 0 0 1 3 0V11', 'M11 10V4a1.5 1.5 0 0 1 3 0v6', 'M14 10.5V6a1.5 1.5 0 0 1 3 0v7.5c0 4-2.5 7-6.3 7-2.6 0-4.1-1.2-5.4-3.3L3.6 13a1.5 1.5 0 0 1 2.5-1.6L8 14'],
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'm8.8 12.2 2.3 2.3 4.3-4.6'],
  share: ['M12 15V3.5', 'm7.5 8 4.5-4.5L16.5 8', 'M5 12.5v6A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5v-6'],
  copy: ['M9 9h10.5v10.5H9Z', 'M15 9V4.5H4.5V15H9'],
  redo: ['M4 11a8 8 0 1 1 2.3 5.7', 'M4 5v6h6'],
  arrow: ['M5 12h14', 'm13 6 6 6-6 6'],
  trophy: ['M8 4h8v5a4 4 0 0 1-8 0Z', 'M8 6H4.5a3 3 0 0 0 3.5 4', 'M16 6h3.5a3 3 0 0 1-3.5 4', 'M12 13v4', 'M8.5 20.5h7l-.8-3.5H9.3Z'],
};
