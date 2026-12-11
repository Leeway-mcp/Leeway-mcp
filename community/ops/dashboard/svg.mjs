// Inline SVG charts for the dashboard: no script, no external library. Colours come from classes in ops.css (so the
// strict CSP needs no inline styles). Each data point carries a <title>, which browsers show as a hover tooltip.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmt = (n) => Number(n || 0).toLocaleString('en-US');

const niceMax = (v) => { if (v <= 5) return 5; const p = 10 ** Math.floor(Math.log10(v)); return Math.ceil(v / p) * p; };

/**
 * Single-series area/line chart over days. points: [{ label, value }]. One axis, recessive grid, 2px line,
 * max and last values labelled directly.
 */
export function lineChart(points, { title, unit = '', cls = 'gold', w = 560, h = 200 } = {}) {
  const padL = 44, padR = 12, padT = 12, padB = 24;
  const max = niceMax(Math.max(1, ...points.map((p) => p.value)));
  const n = Math.max(points.length - 1, 1);
  const x = (i) => padL + (i / n) * (w - padL - padR);
  const y = (v) => padT + (1 - v / max) * (h - padT - padB);
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = points.length ? `M${x(0).toFixed(1)},${y(0)} L${line.replace(/ /g, ' L')} L${x(points.length - 1).toFixed(1)},${y(0)} Z` : '';
  const grid = [0, 0.5, 1].map((f) => `<line class="grid" x1="${padL}" x2="${w - padR}" y1="${y(max * f).toFixed(1)}" y2="${y(max * f).toFixed(1)}"/><text class="axis" x="${padL - 6}" y="${(y(max * f) + 4).toFixed(1)}" text-anchor="end">${fmt(max * f)}</text>`).join('');
  const ticks = points.length ? [0, Math.floor((points.length - 1) / 2), points.length - 1].filter((v, i, a) => a.indexOf(v) === i).map((i) => `<text class="axis" x="${x(i).toFixed(1)}" y="${h - 6}" text-anchor="${i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'}">${esc(points[i].label.slice(5))}</text>`).join('') : '';
  const dots = points.map((p, i) => `<g class="pt"><circle class="hit" cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="9"/><circle class="dot ${cls}" cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"/><title>${esc(p.label)}: ${fmt(p.value)}${unit ? ' ' + esc(unit) : ''}</title></g>`).join('');
  const last = points[points.length - 1];
  const lastLbl = last ? `<text class="val" x="${(x(points.length - 1) - 4).toFixed(1)}" y="${(y(last.value) - 8).toFixed(1)}" text-anchor="end">${fmt(last.value)}</text>` : '';
  return `<figure class="chart"><figcaption>${esc(title)}</figcaption><svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">${grid}<path class="area ${cls}" d="${area}"/><polyline class="line ${cls}" points="${line}"/>${dots}${lastLbl}${ticks}</svg></figure>`;
}

/** Per-minute bars (live view). bins: numbers, oldest first. 2px gaps between bars, rounded tops. */
export function minuteBars(bins, { title, w = 1120, h = 100 } = {}) {
  const max = niceMax(Math.max(1, ...bins));
  const bw = (w - 8) / bins.length;
  const bars = bins.map((v, i) => { const bh = v ? Math.max(2, (v / max) * (h - 20)) : 0; return `<g class="pt"><rect class="hit" x="${(4 + i * bw).toFixed(1)}" y="0" width="${bw.toFixed(1)}" height="${h - 14}"/>${bh ? `<rect class="bar gold" x="${(4 + i * bw + 1).toFixed(1)}" y="${(h - 14 - bh).toFixed(1)}" width="${Math.max(bw - 2, 1).toFixed(1)}" height="${bh.toFixed(1)}" rx="2"/>` : ''}<title>${bins.length - 1 - i} min ago: ${fmt(v)} pageviews</title></g>`; }).join('');
  return `<figure class="chart"><figcaption>${esc(title)}</figcaption><svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}"><line class="grid" x1="4" x2="${w - 4}" y1="${h - 14}" y2="${h - 14}"/>${bars}<text class="axis" x="4" y="${h - 2}">-${bins.length} min</text><text class="axis" x="${w - 4}" y="${h - 2}" text-anchor="end">now</text></svg></figure>`;
}

/** Ranked list with a thin bar per row (HTML table, so it doubles as the table view). */
export function barTable(rows, { title, keyLabel = 'Key', empty = 'No data yet.', fmtKey = (k) => esc(k) } = {}) {
  if (!rows.length) return `<section class="card"><h3>${esc(title)}</h3><p class="muted">${esc(empty)}</p></section>`;
  const max = Math.max(1, ...rows.map((r) => r.pageviews));
  const body = rows.map((r) => `<tr><td class="key">${fmtKey(r.key)}</td><td class="barcell"><svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><rect class="bar gold" x="0" y="1" width="${Math.max(1, (r.pageviews / max) * 100).toFixed(2)}" height="6" rx="2"/></svg></td><td class="num">${fmt(r.pageviews)}</td><td class="num muted">${fmt(r.visitors)}</td></tr>`).join('');
  return `<section class="card"><h3>${esc(title)}</h3><table class="bars"><thead><tr><th>${esc(keyLabel)}</th><th class="barcell"></th><th class="num">Views</th><th class="num">Visitors*</th></tr></thead><tbody>${body}</tbody></table></section>`;
}
