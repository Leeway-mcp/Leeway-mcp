// Insights charts: small, single-message SVG and HTML marks built with DOM calls (no innerHTML; every label goes in as
// textContent). One hue per chart: gold is money paid; the status colours (ok / hold / no) only ever mean Paid, Held
// and Refused and always sit next to the word. Each chart has a readout line (tap or hover a bar) and a table view.
import { h } from '../../ds/ui.js';
import { usdText } from './model.js';

// the SVG namespace, read from an element the HTML parser made (a constant tag, as shell/icons.js does)
let NS = null;
const svgNS = () => { if (!NS) { const d = document.createElement('div'); d.innerHTML = '<svg></svg>'; NS = d.firstChild.namespaceURI; } return NS; };
const s = (tag, attrs = {}) => { const el = document.createElementNS(svgNS(), tag); for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v)); return el; };
/** 'Dec 24' for '2026-12-24' (a UTC day). */
export const dayLabel = (d) => new Date(`${d}T12:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** A "nice" axis top above `v`: 1, 2, 2.5 or 5 times a power of ten. */
export function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
/** A bar with a 4 px rounded top, anchored square on the baseline. */
function barPath(x, y, w, hgt) {
  const r = Math.min(4, w / 2, hgt);
  return `M${x} ${y + hgt}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + hgt}Z`;
}

/**
 * Spend per UTC day, one gold bar per day, against the daily limit (dashed) when it is known.
 * -> { el, select(i) }   `onPick(day)` fires on tap/hover/focus.
 */
export function dayBars(days, { cap = null, onPick = null } = {}) {
  const W = 340, H = 156, T = 22, B = 20, L = 0, R = 0;
  const peak = Math.max(0, ...days.map((d) => d.usd));
  const top = niceMax(Math.max(peak, cap?.usd ?? 0));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'ins-chart', role: 'img', 'aria-label': `Spend per day, ${days.length} days, highest ${usdText(peak)}${cap ? `, daily limit ${usdText(cap.usd)}` : ''}` });
  // recessive grid: the baseline and the axis top only
  svg.append(s('line', { x1: L, x2: W - R, y1: y(0), y2: y(0), class: 'ins-axis' }));
  svg.append(s('line', { x1: L, x2: W - R, y1: y(top), y2: y(top), class: 'ins-grid' }));
  const topLabel = s('text', { x: L, y: y(top) - 4, class: 'ins-tick' }); topLabel.textContent = usdText(top).replace(/\.00$/, ''); svg.append(topLabel);
  const n = Math.max(1, days.length);
  const slot = (W - L - R) / n, gap = Math.min(6, Math.max(2, slot * 0.22)), bw = Math.max(1.5, slot - gap);
  const bars = [], hits = [];
  days.forEach((d, i) => {
    const x = L + i * slot + gap / 2;
    const hgt = Math.max(0, y(0) - y(d.usd));
    const bar = s('path', { d: hgt > 0.5 ? barPath(x, y(d.usd), bw, hgt) : `M${x} ${y(0) - 1}h${bw}v1h${-bw}Z`, class: `ins-bar${d.usd > 0 ? '' : ' is-zero'}` });
    const hit = s('rect', { x: L + i * slot, y: T, width: slot, height: H - T - B + 2, class: 'ins-hit', tabindex: 0, role: 'button', 'aria-label': `${dayLabel(d.day)}: ${usdText(d.usd)} in ${d.paid} payments, ${d.held} held, ${d.refused} refused` });
    const pick = () => select(i);
    hit.addEventListener('pointerenter', pick); hit.addEventListener('click', pick); hit.addEventListener('focus', pick);
    bars.push(bar); hits.push(hit);
    svg.append(bar);
  });
  if (cap?.usd > 0) {
    const cy = y(cap.usd);
    svg.append(s('line', { x1: L, x2: W - R, y1: cy, y2: cy, class: 'ins-cap' }));
    // the label sits in the top row, clear of the bars, with a dash sample as its key
    svg.append(s('line', { x1: W - R - 118, x2: W - R - 100, y1: y(top) - 7.5, y2: y(top) - 7.5, class: 'ins-cap' }));
    const t = s('text', { x: W - R, y: y(top) - 4, class: 'ins-tick is-cap', 'text-anchor': 'end' }); t.textContent = `daily limit ${usdText(cap.usd).replace(/\.00$/, '')}`; svg.append(t);
  }
  // x labels: first, middle and last day only
  const marks = [...new Set([0, Math.floor((n - 1) / 2), n - 1])].filter((i) => days[i]);
  for (const i of marks) {
    const t = s('text', { x: L + i * slot + slot / 2, y: H - 5, class: 'ins-tick', 'text-anchor': i === 0 && n > 1 ? 'start' : i === n - 1 && n > 1 ? 'end' : 'middle' });
    if (i === 0 && n > 1) t.setAttribute('x', L); if (i === n - 1 && n > 1) t.setAttribute('x', W - R);
    t.textContent = dayLabel(days[i].day); svg.append(t);
  }
  hits.forEach((x) => svg.append(x));
  let cur = -1;
  function select(i) {
    if (i === cur || !days[i]) return;
    bars[cur]?.classList.remove('is-on'); cur = i; bars[i].classList.add('is-on');
    onPick?.(days[i], i);
  }
  return { el: svg, select };
}

/** Ranked horizontal bars (merchants, chains, assets): name, a gold bar for its share, the value. */
export function rankBars(rows, { name = (r) => r.key, sub = (r) => `${r.count} payment${r.count === 1 ? '' : 's'}` } = {}) {
  const max = Math.max(0, ...rows.map((r) => r.usd));
  return h('ol.ins-rank', { role: 'list' }, rows.map((r) => {
    const fill = h('i.ins-rank__fill');
    fill.style.transform = `scaleX(${max > 0 ? Math.max(0.012, r.usd / max).toFixed(4) : 0})`;
    return h('li.ins-rank__row', null,
      h('div.ins-rank__top', null, h('span.ins-rank__k', { text: name(r) }), h('span.ins-rank__v.lw-num', { text: usdText(r.usd) })),
      h('span.ins-rank__track', { 'aria-hidden': 'true' }, fill),
      h('span.ins-rank__s', { text: sub(r) }));
  }));
}

/**
 * A split meter (counts that make up one whole), each part with its word and count underneath: never colour alone.
 * parts: [{ label, count, tone: 'ok'|'hold'|'no'|'gold'|'mute' }]
 */
export function splitMeter(parts, { label = '' } = {}) {
  const total = parts.reduce((a, p) => a + p.count, 0);
  const bar = h('div.ins-split', { role: 'img', 'aria-label': `${label}: ${parts.map((p) => `${p.label} ${p.count}`).join(', ')}` });
  for (const p of parts) {
    if (!p.count) continue;
    const seg = h(`i.ins-split__seg.is-${p.tone}`);
    seg.style.flexGrow = String(p.count);
    bar.append(seg);
  }
  if (!total) bar.append(h('i.ins-split__seg.is-empty'));
  const legend = h('div.ins-split__legend', null, parts.map((p) => h('span.ins-split__item', null, h(`i.ins-dot.is-${p.tone}`, { 'aria-hidden': 'true' }), h('span', { text: p.label }), h('b.lw-num', { text: String(p.count) }))));
  return h('div.ins-splitwrap', null, bar, legend);
}

/** Used against a budget: a track with a gold fill, capped at the end (a budget is never shown as exceeded by more). */
export function budgetMeter(used, budget) {
  const fill = h('i.ins-budget__fill');
  const r = budget > 0 ? Math.min(1, used / budget) : 0;
  fill.style.transform = `scaleX(${r.toFixed(4)})`;
  return h('span.ins-budget', { role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(budget || 0), 'aria-valuenow': String(used), 'aria-label': budget > 0 ? `${usdText(used)} of ${usdText(budget)}` : `${usdText(used)}, budget unknown` }, fill);
}

/** A plain table (the table view of a chart). */
export function table(cols, rows) {
  return h('table.ins-table', null,
    h('thead', null, h('tr', null, cols.map((c) => h('th', { text: c.label, class: c.num ? 'is-num' : null })))),
    h('tbody', null, rows.map((r) => h('tr', null, cols.map((c) => h('td', { text: c.get(r), class: c.num ? 'is-num lw-num' : null }))))));
}
