// Policy Lab chart: paid per UTC day, what the ledger recorded (a recessive outline: context) beside what the draft
// would have paid (gold: money paid, as in Insights), the draft's daily limit dashed, and a mark on each day the draft
// hits its daily cap. Built with DOM calls; every label goes in as textContent. Tap or hover a day for its readout; the
// table view carries the same figures.
import { h } from '../../ds/ui.js';
import { usdText, timeText } from './model.js';

let NS = null;
const svgNS = () => { if (!NS) { const d = document.createElement('div'); d.innerHTML = '<svg></svg>'; NS = d.firstChild.namespaceURI; } return NS; };
const s = (tag, attrs = {}) => { const el = document.createElementNS(svgNS(), tag); for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v)); return el; };
export const dayLabel = (d) => new Date(`${d}T12:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
function barPath(x, y, w, hgt) {
  const r = Math.min(4, w / 2, hgt);
  return `M${x} ${y + hgt}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + hgt}Z`;
}

/** -> { el, select(i) } for compare().days */
export function pairBars(days, { onPick = null } = {}) {
  const W = 340, H = 170, T = 24, B = 20;
  const limit = days.map((d) => d.limit).filter((x) => x > 0).slice(-1)[0] ?? null;
  const peak = Math.max(0, ...days.map((d) => Math.max(d.before.usd, d.after.usd)));
  const top = niceMax(Math.max(peak, limit ?? 0));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'lab-chart', role: 'img', 'aria-label': `Paid per UTC day over ${days.length} days: recorded and with this policy` });
  svg.append(s('line', { x1: 0, x2: W, y1: y(0), y2: y(0), class: 'lab-axis' }), s('line', { x1: 0, x2: W, y1: y(top), y2: y(top), class: 'lab-grid' }));
  const tl = s('text', { x: 0, y: y(top) - 5, class: 'lab-tick' }); tl.textContent = usdText(top).replace(/\.00$/, ''); svg.append(tl);
  const n = Math.max(1, days.length), slot = W / n, gap = Math.min(8, Math.max(3, slot * 0.24)), bw = Math.max(1.5, (slot - gap - 2) / 2);
  const hits = [], groups = [];
  const bar = (x, v, cls) => { const hg = Math.max(0, y(0) - y(v)); return s('path', { d: hg > 0.5 ? barPath(x, y(v), bw, hg) : `M${x} ${y(0) - 1}h${bw}v1h${-bw}Z`, class: cls }); };
  days.forEach((d, i) => {
    const x = i * slot + gap / 2;
    const g = s('g', { class: 'lab-day' });
    g.append(bar(x, d.before.usd, 'lab-bar is-rec'), bar(x + bw + 2, d.after.usd, 'lab-bar is-new'));
    if (d.cap) g.append(s('circle', { cx: x + bw + 2 + bw / 2, cy: Math.max(T - 6, y(d.after.usd) - 7), r: 3, class: 'lab-capdot' }));
    const hit = s('rect', { x: i * slot, y: T, width: slot, height: H - T - B + 2, class: 'lab-hit', tabindex: 0, role: 'button', 'aria-label': `${dayLabel(d.day)}: recorded ${usdText(d.before.usd)}, with this policy ${usdText(d.after.usd)}${d.cap ? `, daily cap hit at ${new Date(d.cap).toISOString().slice(11, 16)} UTC` : ''}` });
    const pick = () => select(i);
    hit.addEventListener('pointerenter', pick); hit.addEventListener('click', pick); hit.addEventListener('focus', pick);
    svg.append(g); groups.push(g); hits.push(hit);
  });
  if (limit) {
    svg.append(s('line', { x1: 0, x2: W, y1: y(limit), y2: y(limit), class: 'lab-cap' }));
    const t = s('text', { x: W, y: y(top) - 5, class: 'lab-tick is-cap', 'text-anchor': 'end' }); t.textContent = `daily limit ${usdText(limit).replace(/\.00$/, '')}`; svg.append(t);
    svg.append(s('line', { x1: W - 112, x2: W - 96, y1: y(top) - 8.5, y2: y(top) - 8.5, class: 'lab-cap' }));
  }
  for (const i of [...new Set([0, Math.floor((n - 1) / 2), n - 1])]) {
    if (!days[i]) continue;
    const t = s('text', { x: i * slot + slot / 2, y: H - 5, class: 'lab-tick', 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' });
    if (i === 0) t.setAttribute('x', 0); if (i === n - 1 && n > 1) t.setAttribute('x', W);
    t.textContent = dayLabel(days[i].day); svg.append(t);
  }
  for (const hit of hits) svg.append(hit);
  const readout = h('p.lab-readout', { 'aria-live': 'polite' });
  const legend = h('div.lab-legend', null, h('span', null, h('i.lab-key.is-rec'), 'Recorded'), h('span', null, h('i.lab-key.is-new'), 'With this policy'), h('span', null, h('i.lab-key.is-cap'), 'Daily cap hit'));
  function select(i) {
    groups.forEach((g, k) => g.classList.toggle('is-on', k === i));
    const d = days[i];
    readout.textContent = `${dayLabel(d.day)} · recorded ${usdText(d.before.usd)} · with this policy ${usdText(d.after.usd)} · held ${d.held[1]} · refused ${d.refused[1]}${d.cap ? ` · cap hit ${timeText(d.cap).split(' at ')[1]} UTC` : ''}`;
    onPick?.(d);
  }
  const el = h('div.lab-chartbox', null, legend, svg, readout);
  if (days.length) select(days.length - 1);
  return { el, select };
}

/** The same figures as a table. */
export function dayTable(days) {
  const th = (t, num) => h(`th${num ? '.is-num' : ''}`, { text: t, scope: 'col' });
  const td = (t, num) => h(`td${num ? '.is-num' : ''}`, { text: t });
  return h('table.lab-table', null,
    h('thead', null, h('tr', null, th('Day (UTC)'), th('Recorded', 1), th('Policy', 1), th('Held', 1), th('Refused', 1))),
    h('tbody', null, days.map((d) => h('tr', null, td(dayLabel(d.day)), td(usdText(d.before.usd), 1), td(usdText(d.after.usd), 1), td(`${d.held[0]}→${d.held[1]}`, 1), td(`${d.refused[0]}→${d.refused[1]}`, 1)))));
}
