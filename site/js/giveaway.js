// Leeway · $LEEWAY giveaway page (no dependencies)
// Reads static JSON published next to the site. Never invents numbers: if a file is missing,
// the matching section shows a "coming soon" state instead.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const blockNum = (v) => (v != null && v !== '' && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const SRC = DEMO
  ? { status: 'giveaway/demo/contest-status.json', winners: 'giveaway/demo/winners.json' }
  : { status: 'contest/status.json', winners: 'contest/winners.json' };

/* ---------- nav (same behaviour as the home page) ---------- */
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
}, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
$$('.reveal').forEach((el) => io.observe(el));

/* ---------- copy ---------- */
function bindCopy(b) {
  b.addEventListener('click', async () => {
    const text = b.dataset.copy || document.getElementById(b.dataset.copyTarget || '')?.innerText || '';
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard blocked: label still confirms */ }
    if (!b.dataset.label) b.dataset.label = b.textContent;
    b.textContent = 'Copied'; b.classList.add('is-done');
    clearTimeout(b._t);
    b._t = setTimeout(() => { b.textContent = b.dataset.label; b.classList.remove('is-done'); }, 1600);
  });
}
$$('.copy').forEach(bindCopy);

/* ---------- helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isUint = (v) => (typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// whole-token amount (e.g. prizeTokens) -> grouped string
function formatWhole(v) {
  if (isUint(v)) return group(String(v));
  if (typeof v === 'string' && /^\d+\.\d+$/.test(v)) { const [w, f] = v.split('.'); return group(w) + '.' + f; }
  return null;
}
function toDate(v) {
  if (v == null || v === '') return null;
  let d;
  if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
  else if (/^\d+$/.test(v)) { const n = Number(v); d = new Date(n < 1e12 ? n * 1000 : n); }
  else d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const df = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const fmtDate = (v, withTime = true) => { const d = toDate(v); return d ? (withTime ? dtf.format(d) + ' UTC' : df.format(d)) : null; };
const shortHash = (h) => (typeof h === 'string' && h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : (typeof h === 'string' && h ? h : '—'));
const isHex = (h) => typeof h === 'string' && /^(0x)?[0-9a-fA-F]{8,}$|^sha256:[0-9a-fA-F]{8,}$/.test(h);

// Fetch JSON. Returns { status: 'ok', data } | { status: 'missing' } | { status: 'error' }.
async function getJSON(url) {
  try {
    const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (res.status === 404 || res.status === 410) return { status: 'missing' };
    if (!res.ok) return { status: 'error' };
    const text = await res.text();
    // a static server with an HTML fallback page must not look like data
    if (/^\s*</.test(text)) return { status: 'missing' };
    return { status: 'ok', data: JSON.parse(text) };
  } catch {
    return { status: 'error' };
  }
}

/* ---------- demo banner ---------- */
if (DEMO) {
  $('#demoBanner').hidden = false;
  document.title = '[DEMO] ' + document.title;
}
/* =========================================================
   Contest
   ========================================================= */
function setProof(id, value, fmt = (v) => v) {
  if (value == null || value === '') return;
  const el = $(id);
  el.textContent = fmt(value);
  el.classList.add('is-set');
  if (typeof value === 'string') el.title = value;
}

async function loadContest() {
  const [s, w] = await Promise.all([getJSON(SRC.status), getJSON(SRC.winners)]);
  const status = s.status === 'ok' && s.data && typeof s.data === 'object' ? s.data : null;
  const win = w.status === 'ok' && w.data && Array.isArray(w.data.winners) ? w.data : null;
  // winners.json from draw.mjs: { contest, winners: [{ rank, address }] }; plain address strings are accepted too
  const winners = win
    ? win.winners
      .map((w, i) => (typeof w === 'string' ? { address: w, rank: i + 1 } : { address: w?.address, rank: Number.isFinite(Number(w?.rank)) ? Number(w.rank) : i + 1 }))
      .filter((w) => typeof w.address === 'string' && ADDR_RE.test(w.address))
      .sort((a, b) => a.rank - b.rank)
      .map((w) => w.address.toLowerCase())
    : [];
  const winId = win ? (win.contest ?? win.id) : null;
  const drawn = win && winners.length > 0 && (!status || status.id == null || winId == null || String(status.id) === String(winId));

  const pill = $('#contestPill');
  const botBtn = $('#botBtn');
  const botNote = $('#botNote');
  const now = Date.now();
  const opens = toDate(status?.opensAt), closes = toDate(status?.closesAt);

  // status pill
  let phase = 'soon';
  if (drawn) phase = 'drawn';
  else if (status && opens && now < opens.getTime()) phase = 'scheduled';
  else if (status && opens && closes && now >= opens.getTime() && now < closes.getTime()) phase = 'open';
  else if (status && closes && now >= closes.getTime()) phase = 'closed';
  const pills = {
    soon: ['Announced soon', 'is-soon'],
    scheduled: [opens ? `Opens ${fmtDate(opens, false)}` : 'Scheduled', 'is-soon'],
    open: ['Entries open', 'is-open'],
    closed: ['Entries closed · draw pending', 'is-soon'],
    drawn: ['Winners drawn', 'is-done'],
  };
  pill.textContent = pills[phase][0];
  pill.className = 'rw-pill ' + pills[phase][1];

  // bot button: only a t.me link from status.json, and only while entries are open
  const botUrl = typeof status?.botUrl === 'string' && /^https:\/\/t\.me\/[\w/?=&-]+$/.test(status.botUrl) ? status.botUrl : null;
  if (botUrl && phase === 'open') {
    botBtn.href = botUrl;
    botBtn.removeAttribute('aria-disabled'); botBtn.removeAttribute('tabindex');
    botNote.textContent = `Entries close ${fmtDate(closes)}.`;
  } else if (phase === 'scheduled') botNote.textContent = `The bot opens for entries on ${fmtDate(opens)}.`;
  else if (phase === 'closed') botNote.textContent = 'Entries are closed. The draw is coming up.';
  else if (phase === 'drawn') botNote.textContent = 'This giveaway is complete. Thanks to everyone who entered.';
  else botNote.textContent = 'The bot link goes live when entries open. Follow @leewaymcp for the announcement.';

  // prize
  if (status || win) {
    const n = Number.isInteger(status?.winners) ? status.winners : (winners.length || null);
    const prize = formatWhole(status?.prizeTokens ?? win?.prizeTokens);
    const parts = [];
    if (n) parts.push(`<div><dt>Winners</dt><dd>${esc(n)}</dd></div>`);
    if (prize) parts.push(`<div><dt>Prize per winner</dt><dd>${esc(prize)} <small class="rw-muted">$LEEWAY</small></dd></div>`);
    if (parts.length) { const p = $('#contestPrize'); p.innerHTML = parts.join(''); p.hidden = false; }
  }

  // timeline
  // status.json carries commitHash / drawBlock as soon as they are fixed, before the draw
  const commit = win?.commitHash || status?.commitHash;
  const block = blockNum(win?.drawBlock ?? status?.drawBlock);
  const drawnAt = fmtDate(status?.drawnAt);
  if (status || win) {
    const st = (t) => (t ? (now >= t.getTime() ? 'is-done' : 'is-next') : 'is-next');
    const items = [
      { cls: phase === 'open' ? 'is-now' : st(opens), t: 'Entries open', s: fmtDate(opens) || 'Date to be announced' },
      { cls: st(closes), t: 'Entries close', s: fmtDate(closes) || 'Date to be announced' },
      { cls: commit ? 'is-done' : (phase === 'closed' ? 'is-now' : 'is-next'), t: 'Entry list hash published', s: commit ? shortHash(commit) : 'Right after entries close' },
      { cls: drawn ? 'is-done' : (commit ? 'is-now' : 'is-next'), t: 'Draw', s: block != null ? `Robinhood Chain block #${block.toLocaleString('en-US')}${drawn && drawnAt ? ` · ${drawnAt}` : ''}` : 'At a future block, announced with the hash', href: block != null ? `${EXPLORER}/block/${block}` : null },
    ];
    $('#timeline').innerHTML = items.map((i) => `<li class="rw-tl__i ${i.cls}"><i aria-hidden="true"></i><b>${esc(i.t)}</b><span>${i.href ? `<a href="${esc(i.href)}" target="_blank" rel="noopener">${esc(i.s)} ↗</a>` : esc(i.s)}</span></li>`).join('');
  }

  // proof values
  setProof('#pfCommit', isHex(commit) ? commit : null);
  if (block != null) {
    const el = $('#pfBlock');
    el.innerHTML = `<a href="${EXPLORER}/block/${block}" target="_blank" rel="noopener">#${esc(block.toLocaleString('en-US'))} ↗</a>`;
    el.classList.add('is-set');
  }
  setProof('#pfHash', isHex(win?.blockHash) ? win.blockHash : null);
  setProof('#pfSeed', isHex(win?.seed) ? win.seed : null);

  // winners
  if (drawn) {
    $('#winnersList').innerHTML = winners.map((a) => `<li><a href="${EXPLORER}/address/${esc(a)}" target="_blank" rel="noopener" aria-label="Winner ${esc(a)} on the Robinhood Chain explorer"><code>${esc(a)}</code><span aria-hidden="true">↗</span></a></li>`).join('');
    $('#winnersMeta').textContent = `${winners.length} winner${winners.length === 1 ? '' : 's'}${block != null ? ` · block #${block.toLocaleString('en-US')}` : ''}`;
    const box = $('#winners');
    box.hidden = false;
    io.observe(box);
  }
}

loadContest();
