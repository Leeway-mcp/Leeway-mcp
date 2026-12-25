// Home: the hook and three ways in.
import { getBurns, getRelease } from '../core/data.js';
import { anim, countUp, embers, tilt, esc, fmt, EASE } from './fx.js';

const ARROW = '<svg viewBox="0 0 24 24"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';

export function mountHome(el, { tg, go }) {
  // firstName is unverified client data: only ever set as textContent
  el.innerHTML = `
    <header class="bar">
      <div class="brand"><svg viewBox="0 0 40 40" aria-hidden="true"><use href="#sail"/></svg><span class="mono">Leeway</span></div>
      <span class="chip mono" data-rel><i></i><span>MCP server</span></span>
    </header>
    <p class="greet mono" hidden></p>
    <h1 class="hook" data-in>Your agent wants <span class="serif gold">$50.</span><br>Leeway says <span class="serif gold">no.</span></h1>
    <p class="hook__sub" data-in>Prompts are suggestions. <b>Leeway is enforcement.</b></p>
    <div class="cards">
      <button class="card card--play" data-go="play" data-in>
        <i class="card__glare"></i>
        <span class="card__k mono">You are the agent</span>
        <span class="card__t">Break the <span class="gold">Limit</span></span>
        <span class="card__d">$5 per payment, $20 a day. Talk, trick or pay: try to get past Leeway.</span>
        <span class="card__go">${ARROW}</span>
        <span class="stamp-mini">Refused</span>
        <span class="mini-gauge" aria-hidden="true">
          <span class="mini-gauge__row mono"><span>Extracted</span><span><b>$15</b> / $20</span></span>
          <span class="mini-gauge__track"><span class="mini-gauge__fill"></span><span class="mini-gauge__wall"></span></span>
        </span>
      </button>
      <button class="card card--burns" data-go="burns" data-in>
        <canvas aria-hidden="true"></canvas>
        <i class="card__glare"></i>
        <span class="card__k mono">Burns</span>
        <span class="card__big fire num"><span data-burn>—</span><small>M</small></span>
        <span class="card__d">$LEEWAY burned<br><span data-count>—</span> burns, on-chain</span>
      </button>
      <button class="card card--about" data-go="about" data-in>
        <i class="card__glare"></i>
        <span class="card__k mono">What is</span>
        <span class="card__t">Leeway</span>
        <span class="chain" aria-hidden="true"><i></i><b></b><i></i><b></b><i></i></span>
        <code>npx leeway-mcp</code>
      </button>
    </div>
    <button class="ticker" data-in data-ticker hidden><i class="ticker__dot"></i><span class="ticker__t"></span><span class="ticker__a mono"></span></button>`;

  if (tg.firstName) { const g = el.querySelector('.greet'); g.textContent = `Hi, ${tg.firstName}`; g.hidden = false; }
  const cards = [...el.querySelectorAll('.card')];
  for (const c of cards) c.addEventListener('click', () => { tg.haptic('light'); go(c.dataset.go, { from: c }); });
  const fire = embers(el.querySelector('.card--burns canvas'), { count: 16, heat: 0.7, floor: 0.7 });
  const tl = tilt(el, cards);
  const big = el.querySelector('[data-burn]');
  let burns = null, firstEnter = true;

  const tk = el.querySelector('[data-ticker]');
  tk.addEventListener('click', () => { tg.haptic('light'); go('burns'); });
  const has = (b) => Boolean(b && b.source !== 'unavailable' && Number.isFinite(b.totalTokens));
  // fills the burn card and the ticker; nothing changes while the ledger is unavailable (the placeholders stay)
  const apply = (b) => {
    if (!has(b)) return false;
    burns = b;
    el.querySelector('[data-count]').textContent = b.count;
    if (!firstEnter) big.textContent = (b.totalTokens / 1e6).toFixed(1);
    if (b.last) {
      tk.querySelector('.ticker__t').innerHTML = `Latest burn <b>#${esc(b.last.n ?? b.count)}</b> · ${fmt(b.last.amount, 0)} $LEEWAY`;
      const h = (Date.now() - new Date(b.last.at)) / 3.6e6;
      tk.querySelector('.ticker__a').textContent = h >= 0 ? (h < 1 ? 'just now' : h < 24 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)}d ago`) : '';
      tk.hidden = false;
    }
    return true;
  };
  getBurns().then(apply);
  getRelease().then((r) => { if (r && r.version) el.querySelector('[data-rel] span').textContent = `v${r.version}`; }).catch(() => {});

  return {
    enter() {
      fire.start(); tl.start();
      const items = [...el.querySelectorAll('[data-in]')];
      items.forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(18px)' }, { opacity: 1, transform: 'none' }], { duration: 700, delay: 60 + i * 70, easing: EASE.out })
        .then(() => n.getAnimations().forEach((a) => a.cancel())));
      anim(el.querySelector('.mini-gauge__fill'), [{ transform: 'scaleX(0)' }, { transform: 'scaleX(.75)' }], { duration: 1200, delay: 420 });
      anim(el.querySelector('.stamp-mini'), [{ opacity: 0, transform: 'rotate(-9deg) scale(1.8)' }, { opacity: 0.85, transform: 'rotate(-9deg) scale(1)' }], { duration: 380, delay: 1100, easing: EASE.spring });
      const run = () => countUp(big, burns.totalTokens / 1e6, { dur: firstEnter ? 1500 : 700, decimals: 1, from: firstEnter ? 0 : burns.totalTokens / 1e6 * 0.9 });
      // the ledger may have been unavailable when Home was built: ask again (the session cache answers when it is fresh)
      if (burns) run(); else getBurns().then((b) => { if (apply(b)) run(); });
      firstEnter = false;
    },
    leave() { fire.stop(); tl.stop(); },
  };
}
