// Burns: every transfer of $LEEWAY to the burn address, counted from the chain (any sender: snapshot.mjs reads all
// Transfer logs to 0x…dEaD). No price, no chart, no predictions. "so far all from the team wallet" is checked by
// miniapp-claims.mjs against every burns[].from (the token deployer, community/probot/buys.mjs DEPLOYER).
import { getBurns, getFacts, EXPLORER } from '../core/data.js';
import { anim, countUp, embers, esc, fmt, EASE, ICON } from './fx.js';

const DEAD = '0x000000000000000000000000000000000000dEaD';
const short = (h) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '');
const when = (at) => {
  const d = new Date(at);
  return Number.isNaN(+d) ? '' : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`;
};
const ago = (at) => {
  const s = (Date.now() - new Date(at)) / 1000;
  if (!(s >= 0)) return '';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

export function mountBurns(el, { tg, toast, go }) {
  el.innerHTML = `
    <section class="burn-hero" data-hero>
      <canvas aria-hidden="true"></canvas>
      <header class="bar">
        <button class="back" type="button" aria-label="Back to home"><svg viewBox="0 0 24 24"><path d="m15 5-7 7 7 7"/></svg></button>
        <div class="brand"><svg viewBox="0 0 40 40" aria-hidden="true" class="ico-fire"><use href="#sail"/></svg><span class="mono">Burns</span></div>
        <span class="chip mono chip--fire" data-src><i></i><span>Live</span></span>
      </header>
      <p class="eyebrow mono">Sent to the burn address</p>
      <div class="burn-total fire num" aria-live="polite"><span data-total>—</span></div>
      <p class="burn-unit">$LEEWAY burned for good</p>
      <div class="supply">
        <div class="supply__row mono"><span>Of total supply</span><b class="num" data-pct>—</b></div>
        <div class="supply__track"><i class="supply__fill"></i></div>
      </div>
    </section>
    <div class="burn-stats">
      <div class="stat" data-in><div class="stat__v fire num" data-count>—</div><div class="stat__k mono">Burns on-chain</div></div>
      <div class="stat" data-in><div class="stat__v num" data-last>—</div><div class="stat__k mono" data-lastk>Last burn</div></div>
    </div>
    <div class="burn-cta" data-in>
      <button class="btn btn--fire" data-proof>${ICON.ext}See the last burn on-chain</button>
    </div>
    <div class="sec-h" data-in><h2>Every burn</h2><span class="mono" data-n></span></div>
    <ul class="blist" data-in></ul>
    <div class="unavail" data-unavail hidden><p>The burn ledger did not load. Every figure here is read live from <code>leeway.icu/token/burns.json</code>, so nothing is shown until it loads.</p><button class="btn btn--ghost" data-retry>Try again</button></div>
    <button class="blist__more" hidden>Show all burns</button>
    <p class="fine" data-in>Every $LEEWAY sent to <code>0x…dEaD</code>, an address no one holds a key for, read from the chain (so far all from the team wallet). Each row links to its transaction on the Robinhood Chain explorer.</p>
    <button class="copyline" data-copy><span class="mono">Contract</span><code data-contract>…</code></button>`;

  const $ = (s) => el.querySelector(s);
  $('.back').addEventListener('click', () => go('home'));
  const fire = embers($('canvas'), { count: 58, heat: 1.1, floor: 0.95 });
  let data = null, entered = 0, all = false;

  const row = (b) => `<li><a href="${esc(b.url || `${EXPLORER}/tx/${b.tx}`)}" data-link target="_blank" rel="noopener">
      <span class="n">#${esc(b.n)}</span>
      <span><span class="amt num">${fmt(b.amount, 0)}<small>$LEEWAY</small></span><span class="at">${esc(when(b.at))}</span></span>
      <span class="tx">${esc(short(b.tx))}${ICON.ext}</span></a></li>`;
  const renderList = () => {
    const list = data.list || [];
    $('.blist').innerHTML = (all ? list : list.slice(0, 8)).map(row).join('');
    $('.blist__more').hidden = all || list.length <= 8;
    $('[data-n]').textContent = `${data.count} total`;
  };

  el.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-link]');
    if (a) { e.preventDefault(); tg.haptic('light'); tg.openLink(a.href); }
  });
  $('.blist__more').addEventListener('click', () => {
    all = true; renderList(); tg.haptic('light');
    [...$('.blist').children].slice(8).forEach((li, i) => anim(li, [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 400, delay: i * 25 }));
  });
  $('[data-proof]').addEventListener('click', () => { tg.haptic('medium'); tg.openLink(data?.last?.url || `${EXPLORER}/address/${DEAD}`); });
  $('[data-copy]').addEventListener('click', async () => { const c = $('[data-contract]').dataset.full; if (c && (await tg.copy(c)) !== false) { tg.haptic('success'); toast('Contract address copied'); } });

  const show = (animate) => {
    const d = data;
    const none = d.source === 'unavailable';
    $('[data-unavail]').hidden = !none;
    $('[data-proof]').hidden = none;
    if (none) {
      for (const s of ['[data-total]', '[data-pct]', '[data-count]', '[data-last]']) $(s).textContent = '—';
      $('[data-src] span').textContent = 'Offline'; $('[data-src]').title = 'The burn ledger could not be read';
      $('.blist').innerHTML = ''; $('.blist__more').hidden = true; $('[data-n]').textContent = '';
      return;
    }
    const totalEl = $('[data-total]');
    // count up, then land on the exact text core/data.js gives (the homepage's own format)
    countUp(totalEl, d.totalTokens, { dur: animate ? 1900 : 0 }).then(() => { if (d.totalTokensText) totalEl.textContent = d.totalTokensText; });
    countUp($('[data-pct]'), d.pctOfSupply, { dur: animate ? 1700 : 0, decimals: 2, suffix: '%' }).then(() => { if (d.pctText) $('[data-pct]').textContent = d.pctText; });
    const live = d.source === 'live' || d.source === 'cache';
    $('[data-src] span').textContent = live ? 'Live' : 'Snapshot';
    $('[data-src]').title = live ? 'Read from the burn ledger just now' : 'Offline: showing the copy read earlier in this session';
    countUp($('[data-count]'), d.count, { dur: animate ? 1200 : 0 });
    anim($('.supply__fill'), [{ transform: 'scaleX(0)' }, { transform: `scaleX(${Math.min(1, d.pctOfSupply / 100)})` }], { duration: animate ? 1700 : 1, delay: animate ? 200 : 0, easing: EASE.out });
    if (d.last) {
      $('[data-last]').textContent = `${fmt(d.last.amount / 1e6, 2)}M`;
      $('[data-lastk]').textContent = `Last burn, ${ago(d.last.at)}`;
    }
    renderList();
    if (animate) setTimeout(() => fire.burst(22), 1500);
  };

  getBurns().then((d) => { data = d; if (entered) show(entered === 1); });
  $('[data-retry]').addEventListener('click', async () => {
    tg.haptic('light'); const b = $('[data-retry]'); b.disabled = true;
    data = await getBurns({ fresh: true }); b.disabled = false;
    show(data.source !== 'unavailable');
    if (data.source === 'unavailable') toast('Still offline. Try again in a moment');
  });
  getFacts().then((f) => { const c = $('[data-contract]'); c.dataset.full = f.contract; c.textContent = `${short(f.contract)} · ${f.chain}`; c.dataset.url = f.contractUrl || ''; }).catch(() => {});

  return {
    enter() {
      fire.start();
      entered++;
      el.querySelectorAll('[data-in]').forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], { duration: 600, delay: 260 + i * 60 })
        .then(() => n.getAnimations().forEach((a) => a.cancel())));
      if (data) show(true);
    },
    leave() { fire.stop(); },
  };
}
