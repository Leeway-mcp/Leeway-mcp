// Leeway · holder rewards + giveaway page (no dependencies)
// Reads static JSON published next to the site. Never invents numbers: if a file is missing,
// the matching section shows a "coming soon" state instead.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

const DECIMALS = 18;
const CONTRACT = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const blockNum = (v) => (v != null && v !== '' && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const SRC = DEMO
  ? { base: 'rewards/demo/', latest: 'rewards/demo/latest.json', index: 'rewards/demo/index.json', status: 'rewards/demo/contest-status.json', winners: 'rewards/demo/winners.json' }
  : { base: 'rewards/', latest: 'rewards/latest.json', index: 'rewards/index.json', status: 'contest/status.json', winners: 'contest/winners.json' };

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

/* ---------- subscribe (same as home) ---------- */
$('#subscribe')?.addEventListener('submit', (e) => {
  e.preventDefault();
  e.target.querySelector('.subscribe__ok').hidden = false;
  e.target.reset();
});

/* ---------- helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isUint = (v) => (typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// wei (string/number) -> "1,234.5678" using BigInt only. Returns null for bad input.
function formatUnits(wei, maxFrac = 4) {
  if (!isUint(wei)) return null;
  const v = BigInt(wei);
  const base = 10n ** BigInt(DECIMALS);
  const whole = v / base;
  let frac = (v % base).toString().padStart(DECIMALS, '0').slice(0, maxFrac).replace(/0+$/, '');
  if (whole === 0n && !frac && v > 0n) return `< 0.${'0'.repeat(maxFrac - 1)}1`;
  return group(whole.toString()) + (frac ? '.' + frac : '');
}
// whole-token amount (e.g. prizeTokens) -> grouped string
function formatWhole(v) {
  if (isUint(v)) return group(String(v));
  if (typeof v === 'string' && /^\d+\.\d+$/.test(v)) { const [w, f] = v.split('.'); return group(w) + '.' + f; }
  return null;
}
function formatBps(bps, amount) {
  if (!Number.isInteger(bps) || bps < 0) return '—';
  if (bps === 0) return amount && amount !== '0' ? '< 0.01%' : '0%';
  return `${Math.floor(bps / 100)}.${String(bps % 100).padStart(2, '0')}%`;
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
const fmtWindow = (w) => {
  const a = fmtDate(w?.start, false), b = fmtDate(w?.end, false);
  return a && b ? `${a} → ${b}` : '—';
};
const shortHash = (h) => (typeof h === 'string' && h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : (typeof h === 'string' && h ? h : '—'));
const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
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
   Rewards: hero epoch card + checker + history
   ========================================================= */
const ui = {
  dot: $('#epochDot'), badge: $('#epochBadge'), body: $('#epochBody'),
  meta: $('#checkMeta'), form: $('#checkForm'), input: $('#addr'), btn: $('#checkBtn'), result: $('#checkResult'),
};
let latest = null;

function validLatest(d) {
  return d && typeof d === 'object' && d.holders && typeof d.holders === 'object' && !Array.isArray(d.holders);
}

function renderEpochCard(state) {
  ui.dot.className = 'rw-dot';
  ui.badge.className = '';
  if (state === 'ok') {
    const d = latest;
    ui.dot.classList.add('is-live'); ui.badge.classList.add('is-live'); ui.badge.textContent = 'Published';
    const pool = formatUnits(d.pool, 0);
    const holders = Number.isInteger(d.holderCount) ? d.holderCount.toLocaleString('en-US') : String(Object.keys(d.holders).length);
    ui.body.innerHTML = `
      <p class="rw-epoch__big">Epoch ${esc(d.id ?? '—')}<small>results</small></p>
      <p class="rw-epoch__win">${esc(fmtWindow(d.window))}</p>
      <dl class="rw-epoch__stats">
        <div><dt>Pool</dt><dd>${pool ? esc(pool) + ' <small class="rw-muted">$LEEWAY</small>' : '—'}</dd></div>
        <div><dt>Eligible holders</dt><dd>${esc(holders)}</dd></div>
        <div><dt>Manifest</dt><dd><code title="${esc(d.manifest || '')}">${esc(shortHash(d.manifest))}</code></dd></div>
        <div><dt>Generated</dt><dd>${esc(fmtDate(d.generatedAt, false) || '—')}</dd></div>
      </dl>`;
  } else if (state === 'missing') {
    ui.dot.classList.add('is-soon'); ui.badge.classList.add('is-soon'); ui.badge.textContent = 'Coming soon';
    ui.body.innerHTML = `
      <div class="rw-epoch__soon">
        <h3>The first epoch is coming soon</h3>
        <p>Results appear here as soon as epoch 1 is computed and published. Until then, holding through the window is all you need to do.</p>
      </div>`;
  } else {
    ui.badge.textContent = 'Unavailable';
    ui.body.innerHTML = `<div class="rw-epoch__soon"><h3>Couldn't load epoch data</h3><p>Please try again in a moment.</p></div>`;
  }
}

function setChecker(enabled, metaHTML) {
  ui.input.disabled = !enabled;
  ui.btn.disabled = !enabled;
  ui.meta.innerHTML = metaHTML;
}

function showResult(html) { ui.result.innerHTML = html; }

const notEligibleReasons = `
  <ul>
    <li>The wallet didn't hold $LEEWAY during this epoch's window, or bought after it closed.</li>
    <li>It held only very briefly or a very small amount, so its time-weighted balance rounds to nothing.</li>
    <li>It's an excluded address: the Pons curve or pool, a team wallet, or a burn address.</li>
    <li>Tokens sit on an exchange or in a contract rather than in your own wallet.</li>
  </ul>`;

function check(raw) {
  const value = raw.trim();
  ui.input.setAttribute('aria-invalid', 'false');
  if (!latest) return;
  if (!ADDR_RE.test(value)) {
    ui.input.setAttribute('aria-invalid', 'true');
    showResult(`<div class="rw-res rw-res--err"><div class="rw-res__head"><h3>That doesn't look like a wallet address</h3></div><p>Use the full address: <b>0x</b> followed by 40 characters (0–9, a–f).</p></div>`);
    return;
  }
  const addr = value.toLowerCase();
  if (addr === CONTRACT) {
    showResult(`<div class="rw-res rw-res--err"><div class="rw-res__head"><h3>That's the token contract</h3></div><p>Paste the address of the wallet that holds $LEEWAY, not the $LEEWAY contract itself.</p></div>`);
    return;
  }
  const h = latest.holders[addr];
  const epoch = esc(latest.id ?? '');
  if (h && isUint(h.amount) && BigInt(h.amount) > 0n) {
    const amt = formatUnits(h.amount);
    const twab = formatUnits(h.twab);
    showResult(`
      <div class="rw-res rw-res--ok">
        <div class="rw-res__head"><span class="rw-tag rw-tag--ok">Eligible</span><h3>Epoch ${epoch} reward</h3><span class="rw-res__addr">${esc(addr)}</span></div>
        <dl class="rw-res__grid">
          <div class="is-main"><dt>Reward</dt><dd>${esc(amt)} <small>$LEEWAY</small></dd></div>
          <div><dt>Share of pool</dt><dd>${esc(formatBps(h.shareBps, h.amount))}</dd></div>
          <div><dt>Time-weighted balance</dt><dd>${twab ? esc(twab) : '—'} <small>$LEEWAY</small></dd></div>
        </dl>
        <p class="rw-res__note">From the published epoch ${epoch} results file${latest.manifest ? ` · manifest <code>${esc(shortHash(latest.manifest))}</code>` : ''}. Distributions are sent from the team's allocation; nobody will ask you to sign or pay to receive them.</p>
      </div>`);
  } else {
    showResult(`
      <div class="rw-res rw-res--no">
        <div class="rw-res__head"><span class="rw-tag rw-tag--no">Not eligible</span><h3>Not eligible this epoch</h3><span class="rw-res__addr">${esc(addr)}</span></div>
        <p>This wallet has no reward in epoch ${epoch}. The usual reasons:</p>
        ${notEligibleReasons}
        <p class="rw-res__note">Keep holding: the next epoch measures from its own start, so a full window of holding counts in full.</p>
      </div>`);
  }
}

ui.form.addEventListener('submit', (e) => { e.preventDefault(); check(ui.input.value); });
ui.input.addEventListener('input', () => ui.input.setAttribute('aria-invalid', 'false'));

async function loadRewards() {
  const r = await getJSON(SRC.latest);
  if (r.status === 'ok' && validLatest(r.data)) {
    latest = r.data;
    renderEpochCard('ok');
    const gen = fmtDate(latest.generatedAt);
    setChecker(true, `Epoch <b>${esc(latest.id ?? '—')}</b> · ${esc(fmtWindow(latest.window))}${gen ? ` · published ${esc(gen)}` : ''}`);
    const pre = params.get('address');
    if (pre) { ui.input.value = pre; check(pre); }
  } else if (r.status === 'missing' || (r.status === 'ok' && !validLatest(r.data))) {
    renderEpochCard('missing');
    setChecker(false, 'No epoch published yet');
    showResult(`<div class="rw-res rw-res--soon"><div class="rw-res__head"><h3>First epoch is coming soon</h3></div><p>The checker opens when epoch 1 results are published. Nothing to do until then except hold in your own wallet.</p></div>`);
  } else {
    renderEpochCard('error');
    setChecker(false, 'Epoch data unavailable');
    showResult(`<div class="rw-res rw-res--err"><div class="rw-res__head"><h3>Couldn't load rewards data</h3></div><p>Please refresh the page in a moment.</p></div>`);
  }
}

async function loadHistory() {
  const r = await getJSON(SRC.index);
  const list = r.status === 'ok' && Array.isArray(r.data?.epochs) ? r.data.epochs.filter((e) => e && typeof e === 'object') : [];
  if (!list.length) return; // section stays hidden
  list.sort((a, b) => Number(b.id) - Number(a.id));
  $('#epochRows').innerHTML = list.map((e) => {
    const pool = formatUnits(e.pool, 0);
    const file = typeof e.file === 'string' && /^[\w.-]+\.json$/.test(e.file) ? SRC.base + e.file : null;
    return `<tr>
      <td><b>#${esc(e.id ?? '—')}</b></td>
      <td>${esc(fmtWindow(e.window))}</td>
      <td>${pool ? esc(pool) : '—'}</td>
      <td>${Number.isInteger(e.holderCount) ? esc(e.holderCount.toLocaleString('en-US')) : '—'}</td>
      <td><code title="${esc(e.manifest || '')}">${esc(shortHash(e.manifest))}</code></td>
      <td>${file ? `<a href="${esc(file)}" target="_blank" rel="noopener">JSON ↗</a>` : ''}</td>
    </tr>`;
  }).join('');
  const sec = $('#epochs');
  sec.hidden = false;
  sec.querySelectorAll('.reveal').forEach((el) => io.observe(el));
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

/* =========================================================
   Time-weighted balance diagram
   ========================================================= */
(function twab() {
  const svg = $('#twabSvg');
  if (!svg) return;
  const clip = $('#twClipRect'), head = $('#twHead');
  const outA = $('#twA'), outB = $('#twB'), shareA = $('#twShareA'), pctA = $('#twPctA'), pctB = $('#twPctB');
  const X0 = 40, W = 560, BUY = 0.97, A = 20000, B = 60000;
  const n = (v) => Math.round(v).toLocaleString('en-US');
  function draw(p) {
    clip.setAttribute('width', String(W * p));
    head.setAttribute('x1', String(X0 + W * p)); head.setAttribute('x2', String(X0 + W * p));
    head.style.opacity = p >= 1 ? '0' : '1';
    // running time-weighted average over the full epoch, so far
    const a = A * p;
    const b = p > BUY ? B * (p - BUY) : 0;
    outA.textContent = n(a); outB.textContent = n(b);
    const total = a + b;
    const sa = total > 0 ? Math.round((a / total) * 100) : 100;
    shareA.style.width = sa + '%'; pctA.textContent = sa; pctB.textContent = 100 - sa;
  }
  if (reduced) { draw(1); return; }
  const DUR = 6500, HOLD = 2600;
  let t0 = null, visible = false, raf = 0;
  const ease = (x) => x; // linear time: the point is that time passes evenly
  function frame(t) {
    if (!visible) { raf = 0; return; }
    if (t0 == null) t0 = t;
    const e = (t - t0) % (DUR + HOLD);
    draw(ease(Math.min(e / DUR, 1)));
    raf = requestAnimationFrame(frame);
  }
  draw(0);
  new IntersectionObserver(([en]) => {
    visible = en.isIntersecting;
    if (visible && !raf) { t0 = null; raf = requestAnimationFrame(frame); }
  }, { threshold: 0.25 }).observe(svg);
})();

loadRewards();
loadHistory();
loadContest();
