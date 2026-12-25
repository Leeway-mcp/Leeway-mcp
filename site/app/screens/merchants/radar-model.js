// x402 Radar, the part without DOM (tested in Node: test/radar-model.test.mjs). It reads the crew service's answers
// (/app-api/radar/*, community/crew/lib/miniapp/radar.mjs): what each endpoint of Leeway's x402 index answered to an
// unpaid probe, the cost it asks now, its 7-day history and its changes. Facts, never ratings: the default order is
// A to Z, any other order is the reader's choice and is labelled as such, and a failed probe is shown as failed.
import { isTemporaryHost } from './model.js';

/** What a probe saw, in words (radar-probe.mjs KINDS). tone: ok | hold | no | mute. */
export const KIND_WORDS = Object.freeze({
  valid: { word: 'Valid 402', tone: 'ok', line: 'answered HTTP 402 with readable x402 terms' },
  invalid: { word: 'Invalid 402', tone: 'no', line: 'answered HTTP 402, but its x402 terms could not be read' },
  open: { word: 'No paywall', tone: 'hold', line: 'answered without asking for payment' },
  redirect: { word: 'Redirect', tone: 'hold', line: 'answered with a redirect (x402 Market never follows one)' },
  down: { word: 'No answer', tone: 'no', line: 'did not answer' },
  refused: { word: 'Not requested', tone: 'no', line: 'resolves to an address x402 Market never requests' },
  robots: { word: 'Not probed', tone: 'mute', line: 'robots.txt does not allow this path for LeewayRadar' },
  unknown: { word: 'Unknown', tone: 'mute', line: 'unknown' },
});
export const STATUS_WORDS = Object.freeze({
  valid: { word: 'Valid now', tone: 'ok' },
  partial: { word: 'Partly failing', tone: 'hold' },
  failing: { word: 'Failing now', tone: 'no' },
  unchecked: { word: 'Not checked yet', tone: 'mute' },
});
const WHY_WORDS = Object.freeze({
  timeout: 'timed out', dns: 'the name does not resolve', connection_refused: 'connection refused', reset: 'connection reset',
  tls: 'TLS failed', malformed_http: 'not a valid HTTP answer', address_refused: 'not a public address', not_requested: 'not a URL x402 Market requests',
});
/** A failure reason in words (codes from radar-probe.mjs failCode; other texts are Radar's own sentences). */
export const whyText = (why) => (why == null ? '' : Object.prototype.hasOwnProperty.call(WHY_WORDS, why) ? WHY_WORDS[why] : String(why).slice(0, 160));

/** Sorts offered to the reader. The default is A to Z; every other one says it is a sort, not a rating. */
export const SORTS = Object.freeze([
  { id: 'az', label: 'A to Z' },
  { id: 'cost', label: 'Cost, low first' },
  { id: 'changes', label: 'Most changes' },
  { id: 'speed', label: 'Fastest answer' },
  { id: 'uptime', label: 'Most answers' },
  { id: 'checked', label: 'Last checked' },
]);
const byHost = (a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0);
const nullsLast = (f, dir = 1) => (a, b) => { const x = f(a), y = f(b); if (x == null && y == null) return byHost(a, b); if (x == null) return 1; if (y == null) return -1; return (x - y) * dir || byHost(a, b); };
export function sortRows(rows, id = 'az') {
  const r = [...rows];
  if (id === 'cost') return r.sort(nullsLast((m) => (m.cost && m.cost.unit === 'usd' ? m.cost.min : null)));
  if (id === 'changes') return r.sort((a, b) => (b.changes7d | 0) - (a.changes7d | 0) || byHost(a, b));
  if (id === 'speed') return r.sort(nullsLast((m) => m.medianMs));
  if (id === 'uptime') return r.sort(nullsLast((m) => m.uptime7d, -1));
  if (id === 'checked') return r.sort(nullsLast((m) => (m.lastCheckedAt ? Date.parse(m.lastCheckedAt) : null), -1));
  return r.sort(byHost);
}
export const sortNote = (id) => (id === 'az' ? 'A to Z, not ranked' : `sorted by ${(SORTS.find((s) => s.id === id) || SORTS[0]).label.toLowerCase()}, not a rating`);

/** Filters: q (host), valid (valid 402 on every checked endpoint now), payable (an option Leeway pays), changed (7 days), watching. */
export function filterRows(rows, { q = '', valid = false, payable = false, changed = false, watching = null, hideTemporary = false } = {}) {
  const s = String(q).trim().toLowerCase();
  return rows.filter((m) => {
    if (hideTemporary && isTemporaryHost(m.host) && !(watching && watching.has(m.host))) return false;
    if (s && !m.host.toLowerCase().includes(s)) return false;
    if (valid && m.status !== 'valid') return false;
    if (payable && !m.payable) return false;
    if (changed && !(m.changes7d > 0)) return false;
    if (watching && !watching.has(m.host)) return false;
    return true;
  });
}

export const fmtUsd = (n) => (!Number.isFinite(n) ? '' : n === 0 ? '$0' : n < 0.01 ? `$${Number(n.toPrecision(2))}` : `$${n < 1 ? n.toFixed(3).replace(/(\.\d\d)0$/, '$1') : n.toFixed(2)}`);
/** The cost a row asks now, as text. */
export function costText(cost) {
  if (!cost) return '—';
  if (cost.unit === 'usd') return cost.min === cost.max ? fmtUsd(cost.min) : `${fmtUsd(cost.min)}–${fmtUsd(cost.max)}`;
  if (cost.unit === 'atomic') return 'No USD price'; // review 18ba F7: no bare "40000 units"; the detail page has the amount
  return '—';
}
/** One option's cost, as text. */
export const optionCost = (o) => (o.usd != null ? `${fmtUsd(o.usd)} ${o.symbol || ''}`.trim() : o.amountAtomic != null ? `${groupUnits(o.amountAtomic)} base units${o.symbol ? ` of ${o.symbol}` : ''}, no USD value` : 'no amount');
const groupUnits = (d) => String(d ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** "3 min ago", "2 h ago", "4 days ago" (from now). */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'never';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86_400);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}
export const hhmm = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `${new Date(t).toISOString().slice(11, 16)} UTC` : ''; };
export const dayTime = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''; };
export const pct = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '—');

/**
 * A sparkline: the points (numbers or null for no valid probe in that bucket) as an SVG path inside w x h, with a
 * gap where there is no value. Flat when every value is the same. Returns { line, dots: [{x, y}], last }.
 */
export function sparkPath(points, w = 96, h = 28, pad = 3) {
  const vals = points.filter((v) => Number.isFinite(v));
  if (!vals.length) return { line: '', dots: [], last: null };
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const n = Math.max(1, points.length - 1);
  const x = (i) => pad + (i * (w - 2 * pad)) / n;
  const y = (v) => (hi === lo ? h / 2 : pad + (1 - (v - lo) / (hi - lo)) * (h - 2 * pad));
  let d = '', pen = false, last = null;
  const dots = [];
  points.forEach((v, i) => {
    if (!Number.isFinite(v)) { pen = false; return; }
    const X = Number(x(i).toFixed(2)), Y = Number(y(v).toFixed(2));
    d += `${pen ? 'L' : 'M'}${X} ${Y}`;
    pen = true;
    last = { x: X, y: Y };
    if (i > 0 && Number.isFinite(points[i - 1]) && points[i - 1] !== v) dots.push({ x: X, y: Y });
  });
  return { line: d, dots, last, lo, hi };
}
/** A step chart of one endpoint's cost over time: [[tSec, usd|null, atomic|null], ...] -> path in w x h over [from, to]. */
export function stepPath(costs, from, to, w = 320, h = 90, pad = 6) {
  const pts = costs.map(([t, usd, atomic]) => [t, usd != null ? usd : atomic != null ? Number(atomic) : null]).filter(([, v]) => Number.isFinite(v));
  if (!pts.length) return { line: '', changes: [], lo: null, hi: null, unit: null };
  const vals = pts.map((p) => p[1]);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const x = (t) => pad + ((Math.min(to, Math.max(from, t)) - from) / Math.max(1, to - from)) * (w - 2 * pad);
  const y = (v) => (hi === lo ? h / 2 : pad + (1 - (v - lo) / (hi - lo)) * (h - 2 * pad));
  let d = `M${x(pts[0][0]).toFixed(1)} ${y(pts[0][1]).toFixed(1)}`;
  const changes = [];
  for (let i = 1; i < pts.length; i++) {
    const X = x(pts[i][0]).toFixed(1);
    d += `H${X}`;
    if (pts[i][1] !== pts[i - 1][1]) { d += `V${y(pts[i][1]).toFixed(1)}`; changes.push({ x: Number(X), y: Number(y(pts[i][1]).toFixed(1)), from: pts[i - 1][1], to: pts[i][1], t: pts[i][0] }); }
  }
  d += `H${x(to).toFixed(1)}`;
  return { line: d, changes, lo, hi, unit: costs.some((c) => c[1] != null) ? 'usd' : 'atomic' };
}

/** The endpoint "Would Leeway pay this?" looks at: the first with a valid 402 now and an option Leeway pays, in path order. */
export function pickForVerdict(detail) {
  for (const e of detail?.endpoints || []) {
    if (!e.validNow || !e.terms || e.terms.settle < 0) continue;
    const o = e.terms.options[e.terms.settle];
    if (o && o.usd != null) return { endpoint: e, option: o };
  }
  return null;
}
/** Why no endpoint can be judged: the first reason from the live terms, else the state of the probes. */
export function noPickReason(detail) {
  const eps = detail?.endpoints || [];
  const valid = eps.filter((e) => e.validNow && e.terms);
  if (!eps.some((e) => e.last)) return 'x402 Market has not checked this merchant yet.';
  if (!valid.length) return 'No endpoint answered with a valid 402 in its last check: there is nothing Leeway could pay right now.';
  const no = valid.map((e) => e.terms.noOption).filter(Boolean)[0];
  return no || 'No option in the live terms is one Leeway pays.';
}

/** Probe history as strip cells (oldest first): tone per probe. */
export const historyCells = (history) => (history || []).map(([t, k, s, ms]) => {
  const kind = { v: 'valid', i: 'invalid', o: 'open', r: 'redirect', d: 'down', x: 'refused', b: 'robots' }[k] || 'unknown';
  const tone = kind === 'open' && s >= 500 ? 'no' : KIND_WORDS[kind].tone;
  return { t, kind, tone, http: s || null, ms: ms >= 0 ? ms : null };
});

/** The Mini App link for one merchant (CONTRACT.md hash routes): `merchants/<host with . as _>`. */
export const slugOf = (host) => String(host).replace(/\./g, '_').slice(0, 64);
export const checkRoute = (url) => `check?url=${encodeURIComponent(url)}`;
