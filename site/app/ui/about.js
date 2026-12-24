// What is Leeway: agent -> Leeway -> wallet, with a request travelling the path.
import { getRelease, getFacts } from '../core/data.js';
import { anim, sleep, esc, reduced, EASE, ICON } from './fx.js';

const LINKS = [
  ['Website', 'leeway.icu', 'https://leeway.icu/'],
  ['Docs', 'Setup, limits, approvals', 'https://leeway.icu/docs.html'],
  ['npm', 'leeway-mcp', 'https://www.npmjs.com/package/leeway-mcp'],
  ['GitHub', 'Source code', 'https://github.com/Leeway-mcp/Leeway-mcp'],
];

export function mountAbout(el, { tg, go, toast }) {
  el.innerHTML = `
    <header class="bar">
      <button class="back" type="button" aria-label="Back to home"><svg viewBox="0 0 24 24"><path d="m15 5-7 7 7 7"/></svg></button>
      <div class="brand"><svg viewBox="0 0 40 40" aria-hidden="true"><use href="#sail"/></svg><span class="mono">Leeway</span></div>
      <span class="chip mono" data-rel><span>MCP server</span></span>
    </header>
    <h1 class="h-screen" data-in>Limits your agent <span class="serif gold">can’t talk past.</span></h1>
    <p class="lede" data-in>Leeway is an MCP server between your AI agent and its wallet. It checks every payment against the limits you set, outside the model.</p>

    <div class="flow" data-hero>
      <i class="flow__rail"></i>
      <span class="flow__pkt" aria-hidden="true">$3</span>
      <div class="step" data-step="0">
        <span class="step__node"><svg viewBox="0 0 24 24"><rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4"/><path d="M9 12.5v1"/><path d="M15 12.5v1"/></svg></span>
        <p class="step__k mono">Your agent</p><p class="step__t">Asks to pay</p>
        <p class="step__d">Any agent that speaks MCP calls a Leeway tool when it wants to spend.</p>
      </div>
      <div class="step step--leeway" data-step="1">
        <span class="step__node"><svg viewBox="0 0 40 40"><use href="#sail"/></svg></span>
        <span class="step__tag step__tag--no">Held for owner</span>
        <p class="step__k mono">Leeway</p><p class="step__t">Checks the limits</p>
        <p class="step__d">Per-payment and daily limits, owner approval. The check runs outside the model, so the model can’t rewrite it.</p>
      </div>
      <div class="step" data-step="2">
        <span class="step__node"><svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/><path d="M16 14.5h2"/></svg></span>
        <span class="step__tag step__tag--ok">Signed</span>
        <p class="step__k mono">Your wallet</p><p class="step__t">Signs only what passes</p>
        <p class="step__d">Over the limit, it waits for your approval. Within it, it settles and lands in the ledger.</p>
      </div>
    </div>

    <div class="sec-h" data-in><h2>Try it</h2><span class="mono">Node 18+</span></div>
    <button class="npx" data-npx data-in><code>npx leeway-mcp</code><span class="npx__btn">${ICON.copy}<span>Copy</span></span></button>
    <p class="npx__hint" data-in>Then add it to your agent’s MCP config. The docs walk through it.</p>

    <div class="sec-h" data-in><h2>Links</h2><span class="mono" data-ver></span></div>
    <ul class="links" data-in>${LINKS.map(([t, d, u]) => `<li><a href="${u}" data-link target="_blank" rel="noopener"><span><b>${t}</b><span>${esc(d)}</span></span>${ICON.ext}</a></li>`).join('')}</ul>

    <div class="sec-h" data-in><h2>$LEEWAY</h2><span class="mono">Token</span></div>
    <div class="tokenbox" data-in>
      <p>The project token on <b>Robinhood Chain</b>. Tokens sent to the burn address are gone for good, and every burn is on-chain.</p>
      <button class="copyline" data-copy><span class="mono">Contract</span><code data-contract>…</code></button>
      <button class="btn btn--ghost btn--block" data-burns>See the burns</button>
    </div>

    <p class="foot mono" data-in><span class="serif">Prompts are suggestions.</span>Leeway is enforcement</p>`;

  const $ = (s) => el.querySelector(s);
  el.addEventListener('click', (e) => { const a = e.target.closest('a[data-link]'); if (a) { e.preventDefault(); tg.haptic('light'); tg.openLink(a.href); } });
  $('[data-npx]').addEventListener('click', async () => {
    if ((await tg.copy('npx leeway-mcp')) === false) return;
    tg.haptic('success'); toast('Copied: npx leeway-mcp');
    const lbl = $('.npx__btn span'); lbl.textContent = 'Copied';
    setTimeout(() => { lbl.textContent = 'Copy'; }, 1600);
  });
  $('[data-copy]').addEventListener('click', async () => { const c = $('[data-contract]').dataset.full; if (c && (await tg.copy(c)) !== false) { tg.haptic('success'); toast('Contract address copied'); } });
  $('[data-burns]').addEventListener('click', () => go('burns'));
  $('.back').addEventListener('click', () => go('home'));
  getRelease().then((r) => { if (r?.version) { $('[data-ver]').textContent = `Latest v${r.version}`; $('[data-rel] span').textContent = `v${r.version}`; } }).catch(() => {});
  getFacts().then((f) => { const c = $('[data-contract]'); c.dataset.full = f.contract; c.textContent = `${f.contract.slice(0, 6)}…${f.contract.slice(-4)}`; }).catch(() => {});

  // the request loop: $3 goes all the way, $50 stops at Leeway
  const pkt = $('.flow__pkt'), steps = [...el.querySelectorAll('.step')];
  let run = 0;
  const y = (i) => steps[i].offsetTop + 13 - 8;
  async function loop(token) {
    let big = false;
    while (token === run) {
      pkt.textContent = big ? '$50' : '$3'; pkt.classList.toggle('is-big', big);
      const tag = big ? steps[1].querySelector('.step__tag') : steps[2].querySelector('.step__tag');
      await anim(pkt, [{ opacity: 0, transform: `translateY(${y(0)}px) scale(.6)` }, { opacity: 1, transform: `translateY(${y(0)}px) scale(1)` }], { duration: 300 });
      if (token !== run) return;
      await sleep(350);
      await anim(pkt, [{ transform: `translateY(${y(0)}px)` }, { transform: `translateY(${y(1)}px)` }], { duration: 900, easing: EASE.inOut });
      if (token !== run) return;
      steps[1].querySelector('.step__node').animate([{ transform: 'scale(1)' }, { transform: 'scale(1.12)' }, { transform: 'scale(1)' }], { duration: 420, easing: EASE.out });
      tg.haptic(big ? 'warning' : 'light');
      await sleep(260);
      if (big) {
        await anim(pkt, [{ transform: `translateY(${y(1)}px)` }, { transform: `translateY(${y(1) + 16}px)`, offset: 0.4 }, { transform: `translateY(${y(1)}px)` }], { duration: 420, easing: EASE.out });
      } else {
        await anim(pkt, [{ transform: `translateY(${y(1)}px)` }, { transform: `translateY(${y(2)}px)` }], { duration: 900, easing: EASE.inOut });
      }
      if (token !== run) return;
      anim(tag, [{ opacity: 0, transform: 'translateX(6px)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: EASE.spring });
      await sleep(1300);
      anim(tag, [{ opacity: 1 }, { opacity: 0 }], { duration: 300 });
      await anim(pkt, [{ opacity: 1 }, { opacity: 0 }], { duration: 300 });
      big = !big;
      await sleep(250);
    }
  }

  return {
    enter() {
      el.querySelectorAll('[data-in], .step').forEach((n, i) => anim(n, [{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], { duration: 600, delay: 120 + i * 55 })
        .then(() => n.getAnimations().forEach((a) => a.cancel())));
      if (reduced.matches) { steps.forEach((s) => { const t = s.querySelector('.step__tag'); if (t) t.style.opacity = '1'; }); return; }
      const t = ++run; setTimeout(() => loop(t), 900);
    },
    leave() { run++; pkt.getAnimations().forEach((a) => a.cancel()); el.querySelectorAll('.step__tag').forEach((t) => t.getAnimations().forEach((a) => a.cancel())); },
  };
}
