// Leeway · x402 Endpoint Facts page (no dependencies)
// Renders site/x402-index/index.json written by community/x402-index/build.mjs as a sortable, filterable table.
// Facts only: every cell is a value from the file or a dash for unknown; nothing is scored or ranked. All text from
// the file is set with textContent (it comes from third-party listings and endpoints).
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const STALE_DAYS = 8; // the same limit the Leeway server applies before it treats the facts as unknown
const DAY = 86_400_000;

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
const io = new IntersectionObserver((entries) => {
  entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } });
}, { threshold: 0.05, rootMargin: '0px 0px -40px 0px' });
$$('.reveal').forEach((el, i) => { el.style.setProperty('--d', `${Math.min(i * 0.06, 0.3)}s`); io.observe(el); });

/* ---------- helpers ---------- */
// USDC (6 decimals) on the networks x402 lists use most; any other asset is shown in atomic units
const USDC = new Set([
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', '0x036cbd53842c5426634e7929541ec2318f3dcf7e', '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  '0xaf88d065e77c8cc2239327c5edb3a432268e5831', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e',
  '0x0b2c639c533813f4aa9d7837caf62653d097ff85', 'epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v',
]);
const NETWORKS = { 'eip155:8453': 'Base', base: 'Base', 'eip155:84532': 'Base Sepolia', 'eip155:137': 'Polygon', polygon: 'Polygon', 'eip155:42161': 'Arbitrum', 'eip155:1': 'Ethereum', 'eip155:43114': 'Avalanche', 'eip155:10': 'Optimism', solana: 'Solana', 'solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp': 'Solana' };
const lc = (v) => String(v ?? '').toLowerCase();
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const pct = (v) => (v == null ? null : `${Math.round(v * 100)}%`);
const fmtTime = (iso) => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—'; };
function priceOf(o) {
  if (!o || o.amount == null) return { text: null, sort: null };
  const n = Number(o.amount);
  if (USDC.has(lc(o.asset)) && Number.isFinite(n)) { const usd = n / 1e6; return { text: usd === 0 ? '$0' : '$' + (usd < 0.01 ? usd.toPrecision(2) : usd.toFixed(usd < 1 ? 3 : 2).replace(/0$/, '')), sort: usd }; }
  return { text: `${o.amount} units`, sort: null };
}

// merchant statement facts (method 2.2.0): a status word, never a verdict; unknown values stay a dash
const STATEMENT = ['valid', 'mismatch', 'none', 'invalid', 'unavailable'];
const yesNo = (v) => (v === true ? 'yes' : v === false ? 'no' : 'unknown');
function statementTitle(st) {
  if (!st) return '';
  const lines = [`pay-to in statement: ${yesNo(st.pay_to_in_statement)}`, `price within statement: ${yesNo(st.price_within_statement)}`];
  if (typeof st.reason === 'string') lines.push(st.reason);
  if (st.checked_at) lines.push(`checked ${fmtTime(st.checked_at)}`);
  lines.push('What the merchant signed, not that it is honest; not a certification.');
  return lines.join('\n');
}

/* ---------- data -> rows ---------- */
function rows(doc) {
  const t = Date.parse(doc.generated_at);
  return (doc.endpoints || []).map((e) => {
    let u = null;
    try { u = new URL(e.url); } catch { /* shown as text */ }
    const o = (e.accepts || [])[0] || null;
    const base = o && ['eip155:8453', 'base'].includes(lc(o.network));
    const p = base && o.pay_to ? (doc.pay_to || {})[`base:${lc(o.pay_to)}`] : null;
    let age = null;
    if (p?.first_seen_at) age = { d: Math.max(0, (t - Date.parse(p.first_seen_at)) / DAY), lower: false };
    else if (p?.older_than_at) age = { d: Math.max(0, (t - Date.parse(p.older_than_at)) / DAY), lower: true };
    const lp = e.last_probe || {};
    const price = priceOf(o);
    const flags = [...new Map((e.flags || []).map((f) => [f.id, f])).values()];
    return {
      e, u, o, p, age, flags, price,
      url: e.url,
      status: lp.reachable === false ? -1 : (lp.http_status ?? null),
      network: o ? (NETWORKS[lc(o.network)] || o.network) : null,
      uptime: e.uptime_7d ?? null, r402: e.returned_402_7d ?? null, probes: e.probes_7d ?? 0, ms: e.median_ms_7d ?? null,
      changes: e.price_changes_30d ?? null, nflags: flags.length, ageDays: age ? age.d : null, payers: p ? (p.payers_24h ?? null) : null,
      statement: STATEMENT.includes(e.statement?.status) ? e.statement.status : null,
      text: lc([e.url, o?.network, NETWORKS[lc(o?.network)], ...flags.map((f) => f.id), ...(e.sources || []), STATEMENT.includes(e.statement?.status) ? `statement ${e.statement.status}` : ''].join(' ')),
    };
  });
}

function cell(tr, text, cls) { const td = el('td', cls); if (text == null || text === '') { td.textContent = '—'; td.classList.add('ix-dim'); } else td.textContent = text; tr.append(td); return td; }
function render(list) {
  const body = $('#ixBody');
  body.replaceChildren();
  if (!list.length) { const tr = el('tr'); const td = el('td', 'ix-empty', 'No endpoint matches.'); td.colSpan = 13; tr.append(td); body.append(tr); return; }
  for (const r of list) {
    const tr = el('tr');
    const td = el('td', 'ix-url');
    td.append(el('b', null, r.u ? r.u.host : r.url), el('span', null, r.u ? `${r.u.pathname}${r.u.search}` : ''));
    if (r.e.sources?.length || r.e.listed_now === false) td.append(el('small', null, r.e.listed_now === false ? 'no longer listed' : `listed by ${r.e.sources.join(', ')}`));
    tr.append(td);
    const lp = r.e.last_probe || {};
    const st = cell(tr, lp.reachable === false ? `no answer${lp.error ? ` (${lp.error})` : ''}` : lp.http_status != null ? `${lp.http_status}${lp.returned_402 && !lp.readable_402 ? ' (unreadable)' : ''}` : null, lp.reachable === false ? 'ix-down' : '');
    if (lp.at) st.title = `probed ${fmtTime(lp.at)}`;
    cell(tr, r.price.text);
    cell(tr, r.network);
    cell(tr, pct(r.uptime));
    cell(tr, pct(r.r402));
    cell(tr, String(r.probes));
    cell(tr, r.ms != null ? String(r.ms) : null);
    cell(tr, r.changes != null ? String(r.changes) : null);
    const ftd = el('td');
    if (!r.flags.length) { ftd.textContent = 'none'; ftd.classList.add('ix-dim'); }
    for (const f of r.flags) { const s = el('span', 'ix-flag', f.id); s.title = `found in ${f.where || 'the 402 answer'}`; ftd.append(s); }
    tr.append(ftd);
    cell(tr, r.age ? `${r.age.lower ? '≥ ' : ''}${r.age.d < 1 ? r.age.d.toFixed(1) : Math.floor(r.age.d)} d` : null);
    cell(tr, r.payers != null ? String(r.payers) : null);
    const std = cell(tr, r.statement, r.statement === 'mismatch' || r.statement === 'invalid' ? 'ix-down' : '');
    if (r.statement) std.title = statementTitle(r.e.statement);
    body.append(tr);
  }
}

/* ---------- sort + filter ---------- */
const SORT_KEY = { url: 'url', status: 'status', price: (r) => r.price.sort, network: 'network', uptime: 'uptime', r402: 'r402', probes: 'probes', ms: 'ms', changes: 'changes', flags: 'nflags', age: 'ageDays', payers: 'payers', statement: 'statement' };
let all = [], sort = { key: 'url', dir: 1 };
function apply() {
  const q = lc($('#ixFilter').value).trim();
  const flagged = $('#ixFlagged').checked;
  const get = typeof SORT_KEY[sort.key] === 'function' ? SORT_KEY[sort.key] : (r) => r[SORT_KEY[sort.key]];
  const list = all.filter((r) => (!q || r.text.includes(q)) && (!flagged || r.nflags > 0)).sort((a, b) => {
    const x = get(a), y = get(b);
    if (x == null && y == null) return a.url.localeCompare(b.url);
    if (x == null) return 1; // unknown last, whatever the direction
    if (y == null) return -1;
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * sort.dir || a.url.localeCompare(b.url);
  });
  $$('#ixTable th').forEach((th) => (th.dataset.key === sort.key ? th.setAttribute('aria-sort', sort.dir > 0 ? 'ascending' : 'descending') : th.removeAttribute('aria-sort')));
  $('#ixShown').textContent = `${list.length} of ${all.length} shown`;
  render(list);
}
$$('#ixTable th').forEach((th) => th.querySelector('button').addEventListener('click', () => {
  sort = { key: th.dataset.key, dir: sort.key === th.dataset.key ? -sort.dir : th.dataset.type === 'num' ? -1 : 1 };
  apply();
}));
$('#ixFilter').addEventListener('input', apply);
$('#ixFlagged').addEventListener('change', apply);

/* ---------- load ---------- */
(async () => {
  const badge = $('#ixBadge');
  try {
    const r = await fetch('x402-index/index.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const doc = await r.json();
    if (doc.schema !== 'leeway-x402-index') throw new Error('unexpected file');
    all = rows(doc);
    const age = (Date.now() - Date.parse(doc.generated_at)) / DAY;
    badge.classList.add(age > STALE_DAYS ? 'is-stale' : 'is-ok');
    badge.querySelector('b').textContent = age > STALE_DAYS ? `Stale (${Math.floor(age)} days)` : 'Current';
    $('#ixTime').textContent = fmtTime(doc.generated_at);
    $('#ixMethod').textContent = doc.method_version || '—';
    $('#ixCount').textContent = String(all.length);
    $('#ixPayTo').textContent = String(Object.keys(doc.pay_to || {}).length);
    const src = $('#ixSources');
    src.replaceChildren();
    (doc.sources || []).forEach((s, i) => {
      if (i) src.append(document.createTextNode(' · '));
      const span = el('span', null, `${s.name || s.id}${s.ok === true ? '' : ' (failed)'}`);
      span.title = s.terms || '';
      src.append(span);
    });
    if (doc.sources_not_read?.length) src.append(document.createTextNode(` · not read: ${doc.sources_not_read.map((s) => s.id).join(', ')}`));
    apply();
  } catch {
    badge.classList.add('is-err');
    badge.querySelector('b').textContent = 'Not loaded';
    $('#ixError').hidden = false;
    $('#ixBody').replaceChildren();
  }
})();
