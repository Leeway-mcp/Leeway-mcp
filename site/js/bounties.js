// Leeway · bounties page (no dependencies)
// Reads site/bounties/latest.json written by community/bounties/bounties.mjs (sync / export). Never invents data:
// if the file is missing (404, or an HTML fallback page) the page says "Bounties open soon". ?demo=1 loads
// clearly labelled demo data from bounties/demo/latest.json.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const EXPLORER = 'https://robinhoodchain.blockscout.com';
const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const SRC = DEMO ? 'bounties/demo/latest.json' : 'bounties/latest.json';
const STATUS = {
  open: { label: 'Open', order: 0 },
  claimed: { label: 'Claimed', order: 1 },
  'in-review': { label: 'In review', order: 2 },
  paid: { label: 'Paid', order: 3 },
  closed: { label: 'Closed', order: 4 },
};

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
$$('#mobileMenu a').forEach((a) => a.addEventListener('click', () => { nav.classList.remove('is-open'); burger.setAttribute('aria-expanded', 'false'); }));

/* ---------- reveal on scroll ---------- */
const groups = new Map();
$$('.reveal').forEach((el) => { const i = groups.get(el.parentElement) || 0; groups.set(el.parentElement, i + 1); el.style.setProperty('--d', `${Math.min(i * 0.08, 0.4)}s`); });
const io = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } }), { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
$$('.reveal').forEach((el) => io.observe(el));

/* ---------- copy + subscribe ---------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button.copy[data-copy-target]');
  if (!b) return;
  try { await navigator.clipboard.writeText(document.getElementById(b.dataset.copyTarget)?.innerText || ''); } catch { /* blocked */ }
  if (!b.dataset.label) b.dataset.label = b.textContent;
  b.textContent = 'Copied'; b.classList.add('is-done');
  clearTimeout(b._t); b._t = setTimeout(() => { b.textContent = b.dataset.label; b.classList.remove('is-done'); }, 1600);
});
$('#subscribe')?.addEventListener('submit', (e) => { e.preventDefault(); e.target.querySelector('.subscribe__ok').hidden = false; e.target.reset(); });

/* ---------- helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const group = (d) => d.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const tokens = (v) => (typeof v === 'string' && /^\d{1,30}$/.test(v) ? group(v.replace(/^0+(?=\d)/, '')) : null);
const isTx = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);
const issueHref = (u) => (typeof u === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/issues\/\d+$/.test(u) ? u : null);
const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const fmtDate = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : `${dtf.format(d)} UTC`; };

async function getJSON(url) {
  try {
    const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (res.status === 404 || res.status === 410) return { status: 'missing' };
    if (!res.ok) return { status: 'error' };
    const text = await res.text();
    if (/^\s*</.test(text)) return { status: 'missing' }; // an HTML fallback page is not data
    return { status: 'ok', data: JSON.parse(text) };
  } catch { return { status: 'error' }; }
}

if (DEMO) { $('#demoBanner').hidden = false; document.title = '[DEMO] ' + document.title; }

function clean(list) {
  return (Array.isArray(list) ? list : [])
    .filter((b) => b && typeof b === 'object' && STATUS[b.status] && Number.isSafeInteger(b.issue) && b.issue > 0 && tokens(b.tokens) !== null)
    .map((b) => ({
      issue: b.issue, url: issueHref(b.url), title: typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 200) : `Issue #${b.issue}`,
      tokens: tokens(b.tokens), status: b.status,
      winner: b.winner && typeof b.winner.wallet === 'string' && /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/.test(b.winner.wallet)
        ? { wallet: b.winner.wallet, github: typeof b.winner.github === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(b.winner.github) ? b.winner.github : null } : null,
      paidTx: isTx(b.paidTx) ? b.paidTx : null,
    }))
    .sort((a, b) => STATUS[a.status].order - STATUS[b.status].order || a.issue - b.issue);
}

function setBadge(cls, text) { const b = $('#bnBadge'); b.className = 'lb-badge' + (cls ? ' ' + cls : ''); b.querySelector('b').textContent = text; }

function renderSoon(state) {
  setBadge(state === 'missing' ? 'is-soon' : '', state === 'missing' ? 'Opening soon' : 'Unavailable');
  $('#bnMeta').insertAdjacentHTML('beforeend', state === 'missing' ? '<span>The first bounties are announced in @leewaymcp.</span>' : '<span>Couldn\'t load bounty data. Please refresh in a moment.</span>');
  $('#bnTotals').innerHTML = '<div class="lb-soon"><h3>Bounties open soon</h3><p>Each bounty is a GitHub issue with a fixed $LEEWAY amount from the public registry. The list appears here when the first one opens.</p></div>';
  $('#bnEmpty').innerHTML = state === 'missing'
    ? '<h3>Bounties open soon</h3><p>No bounty is published yet. Follow <a href="https://t.me/leewaymcp" target="_blank" rel="noopener">@leewaymcp</a> or watch the <a href="https://github.com/Leeway-mcp/Leeway-mcp/issues?q=is%3Aissue+label%3Abounty" target="_blank" rel="noopener">bounty label on GitHub</a>.</p>'
    : '<h3>Unavailable</h3><p>Couldn\'t load the bounties file. Please refresh in a moment.</p>';
}

let rows = []; let filter = 'active';
const FILTERS = { active: (b) => b.status === 'open' || b.status === 'claimed' || b.status === 'in-review', paid: (b) => b.status === 'paid', all: () => true };

function rowHtml(b) {
  const issue = b.url ? `<a class="bn-issue" href="${esc(b.url)}" target="_blank" rel="noopener">#${b.issue}</a>` : `<span class="bn-issue">#${b.issue}</span>`;
  const st = `<span class="bn-status bn-status--${b.status}"><i aria-hidden="true"></i>${esc(STATUS[b.status].label)}</span>`;
  const who = b.winner ? `<span class="bn-who">${esc(b.winner.wallet)}${b.winner.github ? `<em>@${esc(b.winner.github)}</em>` : ''}</span>` : '<span class="bn-none">—</span>';
  const pay = b.paidTx ? `<a class="bn-tx" href="${EXPLORER}/tx/${esc(b.paidTx)}" target="_blank" rel="noopener">${esc(b.paidTx.slice(0, 10))}… ↗</a>`
    : b.status === 'in-review' && b.winner ? '<span class="bn-none">pending</span>' : '<span class="bn-none">—</span>';
  return `<tr><td>${issue}</td><td class="bn-title">${esc(b.title)}</td><td class="lb-num"><span class="bn-amt">${esc(b.tokens)}<small>LEEWAY</small></span></td><td>${st}</td><td>${who}</td><td>${pay}</td></tr>`;
}

function renderTable() {
  const list = rows.filter(FILTERS[filter]);
  $$('.bn-tab').forEach((t) => { const on = t.dataset.f === filter; t.classList.toggle('is-on', on); t.setAttribute('aria-pressed', String(on)); });
  $('#bnCount').textContent = `${list.length} of ${rows.length}`;
  if (!list.length) {
    $('#bnTable').hidden = true; $('#bnEmpty').hidden = false;
    $('#bnEmpty').innerHTML = filter === 'paid' ? '<h3>No payments yet</h3><p>Paid bounties appear here with their transaction.</p>' : '<h3>Nothing open right now</h3><p>All current bounties are taken or done. New ones are announced in <a href="https://t.me/leewaymcp" target="_blank" rel="noopener">@leewaymcp</a>.</p>';
    return;
  }
  $('#bnRows').innerHTML = list.map(rowHtml).join('');
  $('#bnTable').hidden = false; $('#bnEmpty').hidden = true;
}

function render(d) {
  rows = clean(d.bounties);
  const open = rows.filter((b) => b.status === 'open').length;
  const active = rows.filter(FILTERS.active).length;
  setBadge(open ? 'is-live' : 'is-soon', open ? `${open} open` : rows.length ? 'None open now' : 'Opening soon');
  const upd = fmtDate(d.generatedAt);
  $('#bnMeta').insertAdjacentHTML('beforeend', `<span><b>${rows.length}</b> ${rows.length === 1 ? 'bounty' : 'bounties'}</span>${upd ? `<span>Updated ${esc(upd)}</span>` : ''}`);
  if (upd) { $('#bnUpdated').textContent = upd; $('#bnUpdated').classList.add('is-set'); }
  const t = (v) => tokens(v) ?? '0';
  $('#bnTotals').innerHTML = `<dl class="bn-totals">
    <div><dt>Open now</dt><dd>${open}</dd></div>
    <div><dt>On the board (open + in progress)</dt><dd class="is-gold">${esc(t(d.openTokens))}</dd></div>
    <div><dt>Paid so far</dt><dd>${esc(t(d.paidTokens))}</dd></div>
  </dl><p class="lb-prizes__foot">Amounts in $LEEWAY, from the public registry. Paid amounts are on-chain transactions.</p>`;
  if (!rows.length) { $('#bnEmpty').innerHTML = '<h3>Bounties open soon</h3><p>No bounty is published yet.</p>'; return; }
  if (!active) filter = 'all';
  $('#bnTabs').hidden = false;
  $$('.bn-tab').forEach((b) => b.addEventListener('click', () => { filter = b.dataset.f; renderTable(); }));
  renderTable();
}

const res = await getJSON(SRC);
if (res.status === 'ok' && res.data && typeof res.data === 'object' && Array.isArray(res.data.bounties)) render(res.data);
else renderSoon(res.status === 'ok' ? 'error' : res.status);
