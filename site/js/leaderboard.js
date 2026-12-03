// Leeway · activity season leaderboard (no dependencies)
// Reads static JSON written by community/quests/season.mjs. Never invents numbers: if a file is
// missing (404, or an HTML fallback page), the matching section shows a "starts soon" state.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const GH_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/; // GitHub login, shown only when the participant opted in
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const PAGE_SIZE = 100;
const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const SRC = DEMO
  ? { base: 'leaderboard/demo/', latest: 'leaderboard/demo/latest.json', index: 'leaderboard/demo/index.json', status: 'leaderboard/demo/status.json' }
  : { base: 'leaderboard/', latest: 'leaderboard/latest.json', index: 'leaderboard/index.json', status: 'contest/status.json' };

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
}, { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
$$('.reveal').forEach((el) => io.observe(el));

/* ---------- copy (static buttons + delegated row buttons) ---------- */
async function doCopy(b) {
  const text = b.dataset.copy || document.getElementById(b.dataset.copyTarget || '')?.innerText || '';
  try { await navigator.clipboard.writeText(text); } catch { /* clipboard blocked: label still confirms */ }
  if (!b.dataset.label) b.dataset.label = b.textContent;
  b.textContent = 'Copied'; b.classList.add('is-done');
  clearTimeout(b._t);
  b._t = setTimeout(() => { b.textContent = b.dataset.label; b.classList.remove('is-done'); }, 1600);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button.copy[data-copy], button.copy[data-copy-target]');
  if (b) doCopy(b);
});

$('#subscribe')?.addEventListener('submit', (e) => {
  e.preventDefault();
  e.target.querySelector('.subscribe__ok').hidden = false;
  e.target.reset();
});

/* ---------- helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// Any non-negative amount (number or numeric string of any size) -> grouped string, or null.
// Strings go through digit grouping only, so values beyond 2^53 never lose precision.
function fmtNum(v) {
  if (typeof v === 'bigint') return v >= 0n ? group(v.toString()) : null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0) return null;
    if (Number.isSafeInteger(v)) return group(String(v));
    return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d+$/.test(s)) return group(s.replace(/^0+(?=\d)/, ''));
    if (/^\d+\.\d+$/.test(s)) { const [w, f] = s.split('.'); const ff = f.replace(/0+$/, ''); return group(w.replace(/^0+(?=\d)/, '')) + (ff ? '.' + ff : ''); }
  }
  return null;
}
const isZero = (v) => v === 0 || v === 0n || (typeof v === 'string' && /^0+(\.0+)?$/.test(v.trim()));
function toDate(v) {
  if (v == null || v === '') return null;
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const df = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const fmtDate = (v, withTime = true) => { const d = toDate(v); return d ? (withTime ? dtf.format(d) + ' UTC' : df.format(d)) : null; };
const fmtWindow = (w) => { const a = fmtDate(w?.start, false), b = fmtDate(w?.end, false); return a && b ? `${a} → ${b}` : '—'; };
const shortHash = (h) => (typeof h === 'string' && h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : (typeof h === 'string' && h ? h : '—'));
const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const isManifest = (h) => typeof h === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(h);
const seasonLabel = (s) => { const m = /^s(\d+)$/i.exec(String(s ?? '')); return m ? `Season ${Number(m[1])}` : (s ? String(s) : 'Season'); };
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// Fetch JSON. Returns { status: 'ok', data } | { status: 'missing' } | { status: 'error' }.
async function getJSON(url) {
  try {
    const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (res.status === 404 || res.status === 410) return { status: 'missing' };
    if (!res.ok) return { status: 'error' };
    const text = await res.text();
    if (/^\s*</.test(text)) return { status: 'missing' }; // an HTML fallback page is not data
    return { status: 'ok', data: JSON.parse(text) };
  } catch {
    return { status: 'error' };
  }
}

if (DEMO) {
  $('#demoBanner').hidden = false;
  document.title = '[DEMO] ' + document.title;
}

/* =========================================================
   Season (latest.json)
   ========================================================= */
function validSeason(d) {
  return d && typeof d === 'object' && !Array.isArray(d) && typeof d.season === 'string' && Array.isArray(d.leaderboard);
}
function cleanRows(list) {
  return list
    .filter((r) => r && typeof r === 'object' && typeof r.wallet === 'string' && ADDR_RE.test(r.wallet) && Number.isSafeInteger(Number(r.rank)) && Number(r.rank) > 0)
    .map((r) => ({ rank: Number(r.rank), wallet: r.wallet, lc: r.wallet.toLowerCase(), points: r.points, breakdown: r.breakdown && typeof r.breakdown === 'object' ? r.breakdown : {}, github: typeof r.github === 'string' && GH_RE.test(r.github) ? r.github : null }))
    .sort((a, b) => a.rank - b.rank);
}

let season = null;
let rows = [];

function setBadge(cls, text) {
  const b = $('#seasonBadge');
  b.className = 'lb-badge' + (cls ? ' ' + cls : '');
  b.querySelector('b').textContent = text;
}

function renderHero(state) {
  const meta = $('#seasonMeta');
  if (state !== 'ok') {
    setBadge(state === 'missing' ? 'is-soon' : '', state === 'missing' ? 'Starts soon' : 'Unavailable');
    meta.insertAdjacentHTML('beforeend', state === 'missing'
      ? '<span>Season 1 starts soon. Rules and prizes appear here at launch.</span>'
      : '<span>Couldn\'t load season data. Please refresh in a moment.</span>');
    return;
  }
  const d = season;
  const name = seasonLabel(d.season);
  $('#seasonName').textContent = name;
  const end = toDate(d.window?.end);
  const live = d.status === 'live';
  const closed = d.status === 'closed';
  setBadge(live ? 'is-live' : closed ? 'is-done' : 'is-soon', live ? 'Live · provisional' : closed ? 'Closed · final' : 'Scheduled');
  const parts = [`<span>${esc(fmtWindow(d.window))}</span>`];
  const n = fmtNum(d.participants);
  if (n) parts.push(`<span><b>${esc(n)}</b> ${Number(d.participants) === 1 ? 'participant' : 'participants'}</span>`);
  const gen = fmtDate(d.generatedAt);
  if (gen) parts.push(`<span>Updated ${esc(gen)}</span>`);
  meta.insertAdjacentHTML('beforeend', parts.join(''));
  if (live && end) startCountdown(end);
}

function startCountdown(end) {
  const box = $('#countdown');
  const cells = Object.fromEntries($$('[data-u]', box).map((el) => [el.dataset.u, el]));
  const grid = $('#countGrid');
  box.hidden = false;
  let timer = 0;
  const tick = () => {
    const ms = end.getTime() - Date.now();
    if (ms <= 0) {
      $('#countLabel').textContent = 'Season window ended · final results are being computed';
      grid.hidden = true;
      clearInterval(timer);
      return;
    }
    const s = Math.floor(ms / 1000);
    const v = { d: Math.floor(s / 86400), h: Math.floor(s / 3600) % 24, m: Math.floor(s / 60) % 60, s: s % 60 };
    for (const k of Object.keys(v)) cells[k].textContent = String(v[k]).padStart(2, '0');
    grid.setAttribute('aria-label', `${v.d} days ${v.h} hours ${v.m} minutes left`);
  };
  tick();
  timer = setInterval(tick, 1000); // text only, no animation: fine under reduced motion
}

function renderPrizes(state) {
  const body = $('#prizesBody');
  const prizes = state === 'ok' && Array.isArray(season.prizes)
    ? season.prizes.filter((p) => p && Number.isSafeInteger(Number(p.rank)) && Number(p.rank) > 0 && fmtNum(p.tokens) != null)
      .map((p) => ({ rank: Number(p.rank), tokens: fmtNum(p.tokens) })).sort((a, b) => a.rank - b.rank)
    : [];
  if (!prizes.length) {
    body.innerHTML = `<div class="lb-soon"><h3>${state === 'error' ? 'Couldn\'t load prizes' : 'Prizes announced at launch'}</h3><p>${state === 'error' ? 'Please refresh in a moment.' : 'The prize table for each rank is published with the season file. Nothing is final until it appears here.'}</p></div>`;
    return;
  }
  const byRank = new Map(rows.map((r) => [r.rank, r]));
  const top = prizes.filter((p) => p.rank <= 3);
  const rest = prizes.filter((p) => p.rank > 3);
  const pod = top.map((p) => {
    const holder = byRank.get(p.rank);
    return `<li class="lb-pod lb-pod--${p.rank}">
      <span class="lb-pod__amt">${esc(p.tokens)}</span>
      <span class="lb-pod__unit">$LEEWAY</span>
      <span class="lb-pod__who${holder ? '' : ' is-open'}" title="${holder ? esc(holder.wallet) : ''}">${holder ? esc(shortAddr(holder.wallet)) : 'open'}</span>
      <span class="lb-pod__step" aria-label="Rank ${p.rank}">${p.rank}</span>
    </li>`;
  }).join('');
  const more = rest.slice(0, 7).map((p) => `<li><span>Rank ${p.rank}</span><b>${esc(p.tokens)} $LEEWAY</b></li>`).join('');
  const extra = rest.length > 7 ? `<li><span>+ ${rest.length - 7} more ranks</span><b>see the season file</b></li>` : '';
  body.innerHTML = `${pod ? `<ol class="lb-podium" aria-label="Top 3 prizes">${pod}</ol>` : ''}${more ? `<ul class="lb-more">${more}${extra}</ul>` : ''}
    <p class="lb-prizes__foot">${season.status === 'closed' ? 'Final ranks. Prizes are sent from the team\'s allocation.' : 'Wallets shown hold that rank right now. Ranks are final when the season closes.'}</p>`;
}

function renderEarn(state) {
  const p = state === 'ok' && season.points && typeof season.points === 'object' ? season.points : null;
  const ptsText = (v) => { const n = fmtNum(v); return n == null ? null : `${n} ${n === '1' ? 'point' : 'points'}`; };
  const set = (el, text, cls) => { el.textContent = text; el.className = 'lb-src__pts ' + cls; };
  const hold = $('[data-src="hold"]');
  if (p && typeof p.hold === 'string' && p.hold.trim()) set(hold, p.hold.trim(), 'is-text');
  else if (p && ptsText(p.hold)) set(hold, ptsText(p.hold), 'is-num');
  else set(hold, 'Announced at launch', 'is-tba');
  for (const k of ['telegram', 'survey']) {
    const t = p ? ptsText(p[k]) : null;
    set($(`[data-src="${k}"]`), t || 'Announced at launch', t ? 'is-num' : 'is-tba');
  }
  for (const k of ['star', 'confirmedIssue', 'mergedPr']) {
    const el = $(`[data-gh="${k}"]`);
    const t = p?.github ? ptsText(p.github[k]) : null;
    el.textContent = t ? `+${t}` : 'TBA';
    el.classList.toggle('is-tba', !t);
  }
}

/* =========================================================
   Table: search + pagination (100 rows per page)
   ========================================================= */
const ui = { rows: $('#rows'), empty: $('#boardEmpty'), wrap: $('#tableWrap'), q: $('#q'), qs: $('#qStatus'), pager: $('#pager'), info: $('#pageInfo'), prev: $('#prevPage'), next: $('#nextPage') };
let page = 0;
let view = [];
let hit = null;

const CHIPS = [['hold', 'Hold'], ['telegram', 'TG'], ['survey', 'Survey'], ['github', 'GitHub']];
function rowHTML(r) {
  const top = r.rank <= 3;
  const chips = CHIPS.map(([k, label]) => {
    const v = r.breakdown[k];
    const n = fmtNum(v ?? 0) ?? '—';
    return `<span class="lb-chip lb-chip--${k}${v == null || isZero(v) ? ' is-zero' : ''}">${label} <b>${esc(n)}</b></span>`;
  }).join('');
  return `<tr class="lb-row${top ? ` lb-row--top lb-row--r${r.rank}` : ''}${hit === r.lc ? ' is-hit' : ''}">
    <td><span class="lb-rank">${r.rank}</span></td>
    <td><div class="lb-wallet"><a href="${EXPLORER}/address/${esc(r.wallet)}" target="_blank" rel="noopener" title="${esc(r.wallet)}" aria-label="Wallet ${esc(r.wallet)} on the Robinhood Chain explorer">${esc(shortAddr(r.wallet))}<span aria-hidden="true">↗</span></a><button class="copy copy--sm" type="button" data-copy="${esc(r.wallet)}" aria-label="Copy wallet ${esc(r.wallet)}">Copy</button>${r.github ? `<a class="lb-gh" href="https://github.com/${esc(r.github)}" target="_blank" rel="noopener" aria-label="GitHub ${esc(r.github)}">@${esc(r.github)}</a>` : ''}</div></td>
    <td class="lb-num"><span class="lb-pts">${esc(fmtNum(r.points) ?? '—')}</span></td>
    <td><div class="lb-chips">${chips}</div></td>
  </tr>`;
}

function showEmpty(html) {
  ui.rows.innerHTML = '';
  ui.wrap.hidden = true;
  ui.empty.innerHTML = html;
  ui.empty.hidden = false;
  ui.pager.hidden = true;
}

function draw() {
  if (!view.length) {
    showEmpty(`<h3>No wallet matches</h3><p>Check the address, or <a href="#join">join the season</a> if you haven't linked a wallet yet. New wallets appear after the next update.</p>`);
    return;
  }
  const pages = Math.ceil(view.length / PAGE_SIZE);
  page = Math.min(Math.max(page, 0), pages - 1);
  const slice = view.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  ui.rows.innerHTML = slice.map(rowHTML).join('');
  ui.wrap.hidden = false;
  ui.empty.hidden = true;
  ui.pager.hidden = pages <= 1;
  ui.info.textContent = `Ranks ${slice[0].rank}–${slice[slice.length - 1].rank} · page ${page + 1} of ${pages}`;
  ui.prev.disabled = page === 0;
  ui.next.disabled = page >= pages - 1;
}

function search(raw) {
  const q = raw.trim().toLowerCase();
  hit = null;
  if (!q) {
    view = rows;
    ui.qs.innerHTML = `<b>${esc(fmtNum(rows.length))}</b> ${rows.length === 1 ? 'wallet' : 'wallets'} ranked`;
  } else {
    view = rows.filter((r) => r.lc.includes(q));
    if (ADDR_RE.test(q)) {
      const r = view[0];
      if (r) { hit = r.lc; ui.qs.innerHTML = `Rank <b>#${r.rank}</b> · ${esc(fmtNum(r.points) ?? '—')} points`; }
      else ui.qs.textContent = 'This wallet is not on the board yet';
    } else {
      ui.qs.textContent = `${plural(view.length, 'match', 'matches')}`;
    }
  }
  page = 0;
  draw();
}

let qTimer = 0;
ui.q.addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(() => search(ui.q.value), 120); });
ui.q.addEventListener('keydown', (e) => { if (e.key === 'Escape') { ui.q.value = ''; search(''); } });
const turn = (d) => { page += d; draw(); $('#boardCard').scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' }); };
ui.prev.addEventListener('click', () => turn(-1));
ui.next.addEventListener('click', () => turn(1));

function renderBoard(state) {
  if (state === 'ok') {
    $('#provBanner').hidden = season.status !== 'live';
    if (season.status === 'closed') $('#boardSub').textContent = 'Final standings from the published season file. Find your wallet with the search box.';
    if (!rows.length) {
      showEmpty(`<h3>No one on the board yet</h3><p>Be the first: <a href="#join">open the bot and link your wallet</a>. The board fills in after the next update.</p>`);
      ui.qs.textContent = '0 wallets ranked';
      return;
    }
    ui.q.disabled = false;
    const pre = params.get('address') || params.get('wallet');
    if (pre) ui.q.value = pre;
    search(ui.q.value);
    if (pre && hit) {
      const i = view.findIndex((r) => r.lc === hit);
      if (i >= 0) { page = Math.floor(i / PAGE_SIZE); draw(); }
    }
  } else if (state === 'missing') {
    showEmpty(`<h3>Season 1 starts soon</h3><p>The leaderboard appears here once the first season file is published. You can already <a href="#join">read how to join</a> so you're ready on day one.</p>`);
    ui.qs.textContent = 'No season published yet';
  } else {
    showEmpty(`<h3>Couldn't load the leaderboard</h3><p>Please refresh the page in a moment.</p>`);
    ui.qs.textContent = 'Data unavailable';
  }
}

function renderVerify(state) {
  if (state !== 'ok') return;
  const s = $('#pfSeason');
  s.textContent = `${seasonLabel(season.season)} · ${season.status === 'live' ? 'live' : season.status === 'closed' ? 'closed' : String(season.status ?? '—')}`;
  s.classList.add('is-set');
  const m = $('#pfManifest');
  if (isManifest(season.manifest)) {
    m.innerHTML = `<code id="pfHash">${esc(season.manifest)}</code><button class="copy copy--sm" type="button" data-copy-target="pfHash" aria-label="Copy manifest">Copy</button>`;
    m.classList.add('is-set');
  } else {
    m.textContent = season.status === 'live' ? 'Published when the season closes' : 'Not published yet';
  }
  const g = fmtDate(season.generatedAt);
  if (g) { $('#pfGenerated').textContent = g; $('#pfGenerated').classList.add('is-set'); }
}

async function loadSeason() {
  const r = await getJSON(SRC.latest);
  const state = r.status === 'ok' ? (validSeason(r.data) ? 'ok' : 'missing') : r.status;
  if (state === 'ok') { season = r.data; rows = cleanRows(season.leaderboard); }
  renderHero(state);
  renderPrizes(state);
  renderEarn(state);
  renderBoard(state);
  renderVerify(state);
}

/* =========================================================
   Past seasons (index.json)
   ========================================================= */
async function loadSeasons() {
  const r = await getJSON(SRC.index);
  const list = r.status === 'ok' && Array.isArray(r.data?.seasons) ? r.data.seasons.filter((s) => s && typeof s === 'object' && typeof s.season === 'string') : [];
  if (!list.length) return; // section stays hidden
  const num = (s) => { const m = /^s(\d+)$/i.exec(s.season); return m ? Number(m[1]) : -1; };
  list.sort((a, b) => num(b) - num(a));
  $('#seasonRows').innerHTML = list.map((s) => {
    const file = typeof s.file === 'string' && /^[\w.-]+\.json$/.test(s.file) ? SRC.base + s.file : null;
    const st = s.status === 'live' ? '<span class="lb-tag lb-tag--live">Live</span>' : s.status === 'closed' ? '<span class="lb-tag lb-tag--closed">Closed</span>' : `<span class="lb-tag">${esc(s.status ?? '—')}</span>`;
    return `<tr>
      <td><b>${esc(seasonLabel(s.season))}</b></td>
      <td>${esc(fmtWindow(s.window))}</td>
      <td>${st}</td>
      <td>${esc(fmtNum(s.participants) ?? '—')}</td>
      <td>${isManifest(s.manifest) ? `<code title="${esc(s.manifest)}">${esc(shortHash(s.manifest))}</code>` : '<span class="lb-muted">Pending</span>'}</td>
      <td>${file ? `<a href="${esc(file)}" target="_blank" rel="noopener">JSON ↗</a>` : ''}</td>
    </tr>`;
  }).join('');
  const sec = $('#seasons');
  sec.hidden = false;
  sec.querySelectorAll('.reveal').forEach((el) => io.observe(el));
}

/* =========================================================
   Community bot link (contest/status.json botUrl)
   ========================================================= */
async function loadBot() {
  const r = await getJSON(SRC.status);
  const url = r.status === 'ok' && typeof r.data?.botUrl === 'string' && /^https:\/\/t\.me\/[\w/?=&-]+$/.test(r.data.botUrl) ? r.data.botUrl : null;
  if (!url) return; // stays disabled: "Bot opens soon"
  const b = $('#botBtn');
  b.href = url;
  b.removeAttribute('aria-disabled');
  b.removeAttribute('tabindex');
  b.innerHTML = 'Open the community bot <i>↗</i>';
  $('#botNote').textContent = 'Opens Telegram. The bot only needs your public wallet address and GitHub username.';
}

loadSeason();
loadSeasons();
loadBot();
