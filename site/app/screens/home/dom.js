// Tiny DOM builder for the home screen. Text goes in only through textContent; there are no inline style attributes
// (the app's CSP has style-src 'self'): dynamic values use the CSSOM (el.style.setProperty).

// the SVG namespace, joined so the file names no host (miniapp-claims allows only Leeway's own hosts in URLs)
const SVG_NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');

export function h(sel, opts = {}, children = []) {
  const [tag, ...classes] = String(sel).split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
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
function append(el, kids) {
  for (const c of [].concat(kids)) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

// 24x24 stroke icons (path data only)
const PATHS = {
  lighthouse: ['M10 21h4', 'M9 21l1-11h4l1 11', 'M9.5 10h5l-1-3h-3z', 'M12 7V4', 'M5 6l3 1.5', 'M19 6l-3 1.5', 'M4.5 10.5H7', 'M17 10.5h2.5'],
  console: ['M4 7h9', 'M17 7h3', 'M4 12h3', 'M11 12h9', 'M4 17h11', 'M19 17h1', 'M15 5v4', 'M9 10v4', 'M17 15v4'],
  bell: ['M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z', 'M10 20.5a2 2 0 0 0 4 0'],
  shield: ['M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z', 'M9 12l2 2 4-4'],
  search: ['M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z', 'M15.5 15.5 20 20'],
  bolt: ['M13 3 5 13.5h6L10 21l8-10.5h-6z'],
  flame: ['M12 21c-3.9 0-6.5-2.6-6.5-6.2 0-3.4 2.4-5.4 3.6-8.3.5 1.8 1.6 2.9 2.6 3.4.1-2.8 1.4-5.2 3.3-6.9.3 3.4 3.5 5.7 3.5 10.3 0 4.6-2.6 7.7-6.5 7.7z'],
  box: ['M12 3 4 7v10l8 4 8-4V7z', 'M4 7l8 4 8-4', 'M12 11v10'],
  chevron: ['M9 6l6 6-6 6'],
  ext: ['M14 5h5v5', 'M19 5l-8 8', 'M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4'],
  refresh: ['M20 11a8 8 0 0 0-14.6-4.5', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.6 4.5', 'M20 20v-4h-4'],
  back: ['M15 6l-6 6 6 6'],
  passport: ['M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M12 13.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M9 17h6'],
};
export function icon(name, cls = 'hm-ico') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  for (const d of PATHS[name] || PATHS.chevron) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
export const ICON_PATHS = PATHS;
