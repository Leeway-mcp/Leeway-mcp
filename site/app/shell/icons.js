// Line icons (24px grid, stroke = currentColor). Constant SVG strings: safe to put into innerHTML.
const P = (d) => `<svg viewBox="0 0 24 24" class="lw-ico" aria-hidden="true">${d}</svg>`;

export const ICONS = Object.freeze({
  console: P('<path d="M4 7h9"/><path d="M17 7h3"/><circle cx="15" cy="7" r="2"/><path d="M4 12h3"/><path d="M11 12h9"/><circle cx="9" cy="12" r="2"/><path d="M4 17h11"/><path d="M19 17h1"/><circle cx="17" cy="17" r="2"/>'),
  check: P('<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5"/><path d="m7.8 10.6 2 2 3.6-4"/>'),
  crew: P('<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M15.5 5.6a3 3 0 0 1 0 5.8"/><path d="M17.5 14a5 5 0 0 1 3 5"/>'),
  play: P('<path d="M4 15.5a8 8 0 0 1 16 0"/><path d="M12 15.5 16 10"/><path d="M3 19h18"/>'),
  more: P('<circle cx="6" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18" cy="12" r="1.4"/>'),
  burns: P('<path d="M12 21c-3.9 0-6.5-2.6-6.5-6.1 0-3.3 2.4-5 3.6-7.6.4 1.6 1.2 2.6 2.3 3.2C11.2 7 12.6 4.6 15 3c-.3 3 1 4.8 2.2 6.4 1 1.4 1.3 2.6 1.3 4.6 0 4-2.7 7-6.5 7Z"/>'),
  receipts: P('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2Z"/><path d="M9 8h6"/><path d="M9 12h6"/><path d="M9 16h3"/>'),
  about: P('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><path d="M12 7.6v.1"/>'),
  back: P('<path d="m15 5-7 7 7 7"/>'),
  chevron: P('<path d="m9 5 7 7-7 7"/>'),
  ext: P('<path d="M7 17 17 7"/><path d="M9 7h8v8"/>'),
  close: P('<path d="M6 6l12 12"/><path d="M18 6 6 18"/>'),
  lock: P('<rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>'),
  clock: P('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  bolt: P('<path d="M13 3 5 13.5h6L10 21l8-10.5h-6Z"/>'),
  send: P('<path d="M21 3 10 14"/><path d="m21 3-6.5 18-4.5-7-7-4.5Z"/>'),
  spark: P('<path d="M12 3v4"/><path d="M12 17v4"/><path d="M3 12h4"/><path d="M17 12h4"/><path d="m6 6 2.5 2.5"/><path d="m15.5 15.5 2.5 2.5"/><path d="m6 18 2.5-2.5"/><path d="m15.5 8.5 2.5-2.5"/>'),
  copy: P('<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'),
  ok: P('<path d="m5 12 5 5 9-10"/>'),
  warn: P('<path d="M12 4 2.8 19.5h18.4Z"/><path d="M12 10v4.5"/><path d="M12 17.2v.1"/>'),
  shield: P('<path d="M12 3 5 6v5.5c0 4.3 3 7.9 7 9.5 4-1.6 7-5.2 7-9.5V6Z"/>'),
  dot: P('<circle cx="12" cy="12" r="2.2"/>'),
  // added in the design pass (DIRECTION.md §5): same grid, same stroke, no fills
  up: P('<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>'),
  down: P('<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>'),
  plus: P('<path d="M12 5v14"/><path d="M5 12h14"/>'),
  refresh: P('<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/>'),
  eye: P('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/>'),
  bell: P('<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15Z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>'),
  key: P('<circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5"/><path d="m16 7 2.5 2.5"/><path d="m14 9 2 2"/>'),
  file: P('<path d="M7 3h7l5 5v13H7Z"/><path d="M14 3v5h5"/>'),
  paste: P('<rect x="6" y="5" width="12" height="16" rx="2"/><path d="M9 5V3.5h6V5"/><path d="M9 11h6"/><path d="M9 15h4"/>'),
  scan: P('<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8"/><path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8"/><path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M4 12h16"/>'),
  wallet: P('<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3"/><rect x="4" y="8" width="16" height="11" rx="2.5"/><path d="M16 13.5h.1"/>'),
  chart: P('<path d="M4 20h16"/><path d="M7 16v-5"/><path d="M12 16V7"/><path d="M17 16v-3"/>'),
  stop: P('<path d="M8.5 3.5h7l5 5v7l-5 5h-7l-5-5v-7Z"/><path d="M9 12h6"/>'),
  store: P('<path d="M4 9.5 5.5 4h13L20 9.5"/><path d="M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0"/><path d="M5.5 12v8h13v-8"/><path d="M10 20v-4.5h4V20"/>'),
  // Policy Lab (screens/lab): a flask, the same paths as the screen's meta.iconPaths
  flask: P('<path d="M9 3h6"/><path d="M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3"/><path d="M7.5 15h9"/>'),
  gear: P('<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/>'),
  passport: P('<path d="M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><circle cx="12" cy="10.5" r="3"/><path d="M9 17h6"/>'),
  seal: P('<path d="M12 3 14 5.2l3-.4.6 3 2.6 1.6-1.3 2.6 1.3 2.6-2.6 1.6-.6 3-3-.4L12 21l-2-2.2-3 .4-.6-3-2.6-1.6L5.1 12 3.8 9.4l2.6-1.6.6-3 3 .4Z"/><path d="m9 12 2 2 4-4"/>'),
  x: P('<path d="M7 7l10 10"/><path d="M17 7 7 17"/>'),
  bang: P('<path d="M12 6v8"/><path d="M12 18v.1"/>'),
  info: P('<path d="M12 11v6"/><path d="M12 7.5v.1"/>'),
  sail: '<svg viewBox="0 0 40 40" class="lw-sail" aria-hidden="true"><use href="#sail"/></svg>',
});

export const icon = (name) => (Object.prototype.hasOwnProperty.call(ICONS, name) ? ICONS[name] : ICONS.dot);
export const hasIcon = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(ICONS, name);

/** SVG path data a screen may ship in meta.iconPaths: path commands and numbers only, at most 8 paths of 600 characters. */
export const PATH_D = /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.+-]{1,600}$/;
export const validIconPaths = (paths) => Array.isArray(paths) && paths.length > 0 && paths.length <= 8 && paths.every((d) => typeof d === 'string' && PATH_D.test(d));

/** A 24px line icon from meta.iconPaths, built with DOM calls (no markup parsing). */
export function iconFromPaths(doc, paths) {
  // the empty frame comes from the constant dot icon, so the SVG namespace is the parser's own
  const tmp = doc.createElement('span');
  tmp.innerHTML = ICONS.dot;
  const svg = tmp.firstElementChild;
  svg.replaceChildren();
  for (const d of paths) { const p = doc.createElementNS(svg.namespaceURI, 'path'); p.setAttribute('d', d); svg.append(p); }
  return svg;
}
