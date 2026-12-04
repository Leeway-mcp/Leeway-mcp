// Leeway · public weekly metrics (no dependencies)
// Renders site/metrics/latest.json + history.json written by community/metrics/snapshot.mjs.
// Never invents numbers: a null value renders "Not available yet" with the reason from the snapshot,
// and if the file cannot be loaded no card shows a number at all.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const STALE_DAYS = 9; // weekly job + slack

/* ---------- nav (same behaviour as the other pages) ---------- */
const nav = $('#nav');
const onScroll = () => nav.classList.toggle('is-scrolled', scrollY > 30);
addEventListener('scroll', onScroll, { passive: true });
onScroll();
const burger = $('#burger');
burger.addEventListener('click', () => {
  const open = !nav.classList.contains('is-open');
  nav.classList.toggle('is-open', open);
  burger.setAttribute('aria-expanded', String(open));
  burger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
});
$$('#mobileMenu a').forEach((a) => a.addEventListener('click', () => {
  nav.classList.remove('is-open');
  burger.setAttribute('aria-expanded', 'false');
}));

/* ---------- reveal on scroll ---------- */
const groups = new Map();
$$('.reveal').forEach((el) => {
  const idx = groups.get(el.parentElement) || 0;
  groups.set(el.parentElement, idx + 1);
  el.style.setProperty('--d', `${Math.min(idx * 0.08, 0.4)}s`);
});
const io = new IntersectionObserver((entries) => {
  entries.forEach((e) => {
    if (!e.isIntersecting) return;
    e.target.classList.add('is-in');
    io.unobserve(e.target);
  });
}, { threshold: 0.05, rootMargin: '0px 0px -40px 0px' });
$$('.reveal').forEach((el) => io.observe(el));

/* ---------- helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const fmtDate = (iso, withTime = true) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const date = d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return withTime ? `${date}, ${d.toISOString().slice(11, 16)} UTC` : date;
};
const fmtValue = (m) => {
  if (typeof m.value === 'number') {
    if (m.unit === '%') return { html: `${esc(m.value.toLocaleString('en-US', { maximumFractionDigits: 4 }))}<small>%</small>`, text: false };
    const n = esc(m.value.toLocaleString('en-US'));
    return { html: m.unit ? `${n}<small>${esc(m.unit)}</small>` : n, text: false };
  }
  if (/Date$/.test(m.id)) return { html: esc(fmtDate(m.value, false) || m.value), text: true };
  return { html: esc(m.value), text: true };
};

async function getJson(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const t = await r.text();
  if (/^\s*</.test(t)) throw new Error('not JSON'); // an HTML fallback page is not data
  return JSON.parse(t);
}

/** Sparkline from the weekly history. Only real weekly values; weeks without a value are skipped, never filled. */
function spark(id, history) {
  const pts = (history?.entries || []).map((e) => ({ w: e.week, v: e.values?.[id] })).filter((p) => typeof p.v === 'number');
  if (pts.length < 2) return `<p class="mx-spark__none">Trend line starts after two weekly snapshots</p>`;
  const W = 200, H = 36, pad = 3;
  const vs = pts.map((p) => p.v);
  const lo = Math.min(...vs), hi = Math.max(...vs);
  const x = (i) => pad + (i * (W - 2 * pad)) / (pts.length - 1);
  const y = (v) => (hi === lo ? H / 2 : H - pad - ((v - lo) * (H - 2 * pad)) / (hi - lo));
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(pts.length - 1).toFixed(1)} ${H} L${x(0).toFixed(1)} ${H} Z`;
  const last = pts[pts.length - 1];
  const label = `${pts.length} weekly values from ${pts[0].w} (${pts[0].v.toLocaleString('en-US')}) to ${last.w} (${last.v.toLocaleString('en-US')})`;
  return `<svg class="mx-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}"><title>${esc(label)}</title><path class="a" d="${area}"/><path class="l" d="${line}"/><circle cx="${x(pts.length - 1).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="2.2"/></svg>`;
}

function card(m, history) {
  const na = m.value === null || m.value === undefined;
  const v = na ? null : fmtValue(m);
  const src = safeUrl(m.url);
  const asOf = fmtDate(m.fetchedAt);
  const srcHtml = src ? `<a href="${esc(src)}" target="_blank" rel="noopener">${esc(m.source || 'source')}</a>` : esc(m.source || 'No source');
  return `<article class="mx-card${na ? ' is-na' : ''}" data-id="${esc(m.id)}">
    <h3 class="mx-card__k">${esc(m.label || m.id)}</h3>
    <p class="mx-card__v${v?.text ? ' mx-card__v--text' : ''}">${na ? 'Not available yet' : v.html}</p>
    ${m.note ? `<p class="mx-card__note">${esc(m.note)}</p>` : ''}
    ${typeof m.value === 'number' ? spark(m.id, history) : ''}
    <p class="mx-card__src"><span>Source: ${srcHtml}</span><span>As of <time datetime="${esc(m.fetchedAt || '')}">${esc(asOf || 'unknown')}</time></span></p>
  </article>`;
}

function missingCard(id) {
  return card({ id, label: id, value: null, source: 'Not in this snapshot', note: 'This metric is not in the published snapshot yet.' }, null);
}

/* ---------- render ---------- */
async function main() {
  const badge = $('#snapBadge');
  let latest;
  try {
    latest = await getJson('metrics/latest.json');
    if (!Array.isArray(latest?.metrics)) throw new Error('bad file');
  } catch {
    badge.className = 'mx-badge is-err'; badge.querySelector('b').textContent = 'Unavailable';
    $('#snapTime').textContent = 'not loaded';
    $('#loadError').hidden = false;
    $$('.mx-grid').forEach((g) => { g.innerHTML = ''; });
    return;
  }
  let history = null;
  try { history = await getJson('metrics/history.json'); } catch { /* sparklines just say there is no trend yet */ }

  const byId = new Map(latest.metrics.map((m) => [m.id, m]));
  $$('.mx-grid[data-cards]').forEach((g) => {
    g.innerHTML = g.dataset.cards.split(/\s+/).filter(Boolean).map((id) => (byId.has(id) ? card(byId.get(id), history) : missingCard(id))).join('');
  });

  const age = (Date.now() - Date.parse(latest.generatedAt)) / 86_400_000;
  const stale = !(age <= STALE_DAYS);
  badge.className = `mx-badge ${stale ? 'is-stale' : 'is-ok'}`;
  badge.querySelector('b').textContent = stale ? 'Older than a week' : 'Current';
  $('#snapTime').textContent = fmtDate(latest.generatedAt) || 'unknown';
  $('#snapWeek').textContent = latest.week || '—';
  $('#snapCount').textContent = String(latest.metrics.filter((m) => m.value !== null && m.value !== undefined).length);
  $('#snapTotal').textContent = String(latest.metrics.length);
}
main();
