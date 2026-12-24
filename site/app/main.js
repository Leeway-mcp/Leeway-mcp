// Leeway mini app shell: intro, router, tab bar, shared-element transitions.
import { initTelegram, loadTelegramSdk } from './core/tg.js';
import { anim, settle, EASE, reduced, sleep } from './ui/fx.js';
import { mountHome } from './ui/home.js';
import { mountPlay } from './ui/play.js';
import { mountBurns } from './ui/burns.js';
import { mountAbout } from './ui/about.js';
import { TEMP_SCREENS, TEMP_IDS, mountTemp, demoTag, startScreenOf } from './screens/registry.tmp.js'; // TEMP-REGISTRY

const ORDER = ['home', 'play', 'burns', 'about', ...TEMP_IDS]; // TEMP-REGISTRY: + the registered screens
const MOUNT = { home: mountHome, play: mountPlay, burns: mountBurns, about: mountAbout };
for (const e of TEMP_SCREENS) MOUNT[e.id] = (el, c) => mountTemp(e, el, c); // TEMP-REGISTRY
// a screen name from the URL hash: only the listed screens (MOUNT['constructor'] and other Object.prototype names are truthy)
const isScreen = (n) => ORDER.includes(n);
const hashScreen = () => location.hash.replace(/^#\/?/, '').split('/')[0]; // #/<screen>/<sub>: the screen part
const $ = (s, r = document) => r.querySelector(s);
// Telegram's script only inside Telegram, before anything touches location.hash (it reads its launch parameters there)
await loadTelegramSdk();
const tg = initTelegram();
tg.expand();
document.documentElement.dataset.platform = tg.platform;

const ctrl = {};
let current = null, nav = 0;
const screenEl = (n) => $(`.screen[data-screen="${n}"]`);

let toastT = 0;
function toast(msg) {
  const t = $('.toast'); t.textContent = msg; t.classList.add('is-on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('is-on'), 1700);
}

const ctx = { tg, go, toast };
/* TEMP-REGISTRY: a section per registered screen; the tab bar is Home, Play + those screens (Burns and About stay
   reachable from Home's cards) */
{
  const stage = $('#stage'), rail = $('.tabs__rail');
  for (const e of TEMP_SCREENS) {
    const s = document.createElement('section'); s.className = 'screen'; s.dataset.screen = e.id; s.setAttribute('aria-label', e.title); s.hidden = true; stage.append(s);
    const b = document.createElement('button'); b.className = 'tab'; b.dataset.tab = e.id; b.setAttribute('aria-label', e.title);
    const svg = document.createElementNS($('svg').namespaceURI, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'tab__ico tab__ico--line');
    for (const d of e.icon) { const p = document.createElementNS(svg.namespaceURI, 'path'); p.setAttribute('d', d); svg.append(p); }
    const l = document.createElement('span'); l.textContent = e.label; b.append(svg, l); rail.append(b);
  }
  for (const n of ['burns', 'about']) $(`.tab[data-tab="${n}"]`)?.remove();
  rail.style.setProperty('--tab-n', String(rail.querySelectorAll('.tab').length));
  demoTag();
}
function ensure(n) { if (!ctrl[n]) ctrl[n] = MOUNT[n](screenEl(n), ctx) || {}; return ctrl[n]; }

/* ── tab indicator: slides with a short stretch ── */
const ind = $('.tabs__ind');
let indX = null;
function moveIndicator(n, instant) {
  const tabs = [...document.querySelectorAll('.tab')], tab = tabs.find((b) => b.dataset.tab === n);
  for (const b of tabs) b.removeAttribute('aria-current');
  if (!tab) { ind.style.opacity = '0'; return; } // TEMP-REGISTRY: a screen without a tab (Burns, About)
  ind.style.opacity = '';
  const i = tabs.indexOf(tab), x = i * tab.offsetWidth;
  tab.setAttribute('aria-current', 'page');
  if (indX == null || instant || reduced.matches) { ind.getAnimations().forEach((a) => a.cancel()); ind.style.transform = `translateX(${x}px)`; indX = x; return; }
  const from = indX, mid = (from + x) / 2, stretch = 1 + Math.min(0.5, Math.abs(x - from) / tab.offsetWidth * 0.22);
  ind.getAnimations().forEach((a) => a.cancel());
  ind.animate([{ transform: `translateX(${from}px) scaleX(1)` }, { transform: `translateX(${mid}px) scaleX(${stretch})`, offset: 0.45 }, { transform: `translateX(${x}px) scaleX(1)` }],
    { duration: 520, easing: EASE.out });
  ind.style.transform = `translateX(${x}px)`; indX = x;
}

/* ── navigation ── */
async function go(n, { from = null, replace = false } = {}) {
  if (!isScreen(n) || n === current) return;
  const token = ++nav;
  const prev = current; current = n;
  document.body.dataset.screen = n;
  const inEl = screenEl(n), outEl = prev && screenEl(prev);
  const c = ensure(n);
  moveIndicator(n);
  if (!replace) history.replaceState(null, '', `#/${n}`);
  const back = tg.backButton({ visible: n !== 'home', onClick: () => go('home') });
  document.body.classList.toggle('has-native-back', Boolean(back && back.native));
  tg.haptic('select');

  // a running transition is cut short: settle both screens where they are going
  for (const el of document.querySelectorAll('.screen')) el.getAnimations().forEach((a) => a.cancel());
  document.querySelectorAll('.morph').forEach((m) => m.remove());
  document.querySelectorAll('.screen').forEach((el) => { if (el !== inEl && el !== outEl) el.hidden = true; });

  inEl.hidden = false; inEl.scrollTop = 0;
  c.enter?.({ from: prev });
  if (!outEl) { await anim(inEl, [{ opacity: 0 }, { opacity: 1 }], { duration: 300 }); settle(inEl); return; }
  ctrl[prev]?.leave?.();

  const dir = ORDER.indexOf(n) > ORDER.indexOf(prev) ? 1 : -1;
  let done;
  if (from && !reduced.matches) done = morph(from, inEl, outEl);
  else {
    done = Promise.all([
      anim(outEl, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-dir * 26}px) scale(.985)` }], { duration: 240, easing: EASE.in }),
      anim(inEl, [{ opacity: 0, transform: `translateX(${dir * 42}px)` }, { opacity: 1, transform: 'none' }], { duration: 460, delay: 70 }),
    ]);
  }
  await done;
  if (token !== nav) return;
  outEl.hidden = true; settle(outEl); outEl.style.opacity = ''; outEl.style.transform = '';
  settle(inEl); inEl.style.opacity = ''; inEl.style.transform = '';
}

/* Shared-element feel: the tapped card grows into the next screen's hero, then hands over to it. */
async function morph(card, inEl, outEl) {
  const hero = inEl.querySelector('[data-hero]') || inEl;
  const a = card.getBoundingClientRect(), b = hero.getBoundingClientRect();
  const cs = getComputedStyle(card);
  const g = document.createElement('div');
  g.className = 'morph';
  Object.assign(g.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px`,
    background: cs.backgroundImage !== 'none' ? `${cs.backgroundImage}, #0d0d14` : '#0d0d14', border: cs.border, borderRadius: getComputedStyle(hero).borderRadius || '22px' });
  document.body.appendChild(g);
  card.style.opacity = '0';
  const sx = a.width / b.width, sy = a.height / b.height;
  const dur = 520;
  await Promise.all([
    anim(g, [{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${sx}, ${sy})`, opacity: 1 },
      { transform: 'none', opacity: 1, offset: 0.78 }, { transform: 'none', opacity: 0 }], { duration: dur + 160, easing: EASE.inOut }),
    anim(outEl, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.94)' }], { duration: 320, easing: EASE.in }),
    anim(inEl, [{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: dur - 160 }),
  ]);
  g.remove();
  card.style.opacity = '';
}

/* ── tabs ── */
for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => go(b.dataset.tab));
addEventListener('resize', () => { indX = null; if (current) moveIndicator(current, true); });
addEventListener('hashchange', () => { const n = hashScreen(); if (isScreen(n) && n !== current) go(n, { replace: true }); });

/* ── intro ── */
async function intro() {
  const el = $('#intro');
  el.hidden = false;
  const q = (s) => [...el.querySelectorAll(s)];
  let leaving = false;
  const leave = async () => {
    if (leaving) return; leaving = true;
    tg.haptic('medium');
    // finish the reveal; the endless tap-hint pulse cannot be finished (it would throw), so it is cancelled
    el.getAnimations({ subtree: true }).forEach((a) => { try { a.finish(); } catch { a.cancel(); } });
    await go('home');
    const brand = $('.screen[data-screen="home"] .brand svg'), sail = $('.intro__sail');
    if (brand && !reduced.matches) {
      const a = sail.getBoundingClientRect(), b = brand.getBoundingClientRect();
      brand.style.opacity = '0';
      el.style.background = 'transparent';
      await Promise.all([
        anim(sail, [{ transform: 'none' }, { transform: `translate(${b.left - a.left + (b.width - a.width) / 2}px, ${b.top - a.top + (b.height - a.height) / 2}px) scale(${b.width / a.width})` }], { duration: 640, easing: EASE.inOut }),
        anim($('.intro__word'), [{ opacity: 1 }, { opacity: 0 }], { duration: 200 }),
        anim($('.intro__hook'), [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-18px) scale(.97)' }], { duration: 300, easing: EASE.in }),
        anim($('.intro__tap'), [{ opacity: 1 }, { opacity: 0 }], { duration: 160 }),
        anim(el, [{ backgroundColor: '#06060a' }, { backgroundColor: 'rgba(6,6,10,0)' }], { duration: 420 }),
      ]);
      brand.style.opacity = '';
    } else await anim(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 220 });
    el.remove();
  };
  el.addEventListener('click', leave);
  addEventListener('keydown', function k(e) { if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') { removeEventListener('keydown', k); leave(); } });
  ensure('home');

  if (reduced.matches) {
    q('.intro__stroke path').forEach((p) => { p.style.strokeDashoffset = '0'; p.style.opacity = '0'; });
    for (const s of ['.intro__fill', '.intro__word', '.intro__tap']) $(s).style.opacity = '1';
    q('.intro__hook .w').forEach((w) => { w.style.opacity = '1'; });
    return;
  }
  // 0.0–0.95 s: the sail is drawn; 0.75: gold fill; 1.05: sheen; 0.85–1.6: the hook; 1.75: tap hint. Done by ~2.2 s.
  q('.intro__stroke path').forEach((p, i) => anim(p, [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: 820, delay: 80 + i * 110, easing: EASE.inOut }));
  anim($('.intro__sail'), [{ transform: 'scale(.92)' }, { transform: 'scale(1)' }], { duration: 1500, easing: EASE.out });
  anim($('.intro__fill'), [{ opacity: 0 }, { opacity: 1 }], { duration: 480, delay: 760 });
  anim($('.intro__stroke'), [{ opacity: 1 }, { opacity: 0 }], { duration: 420, delay: 980 });
  anim($('.intro__sheen'), [{ transform: 'skewX(-18deg) translateX(0)' }, { transform: 'skewX(-18deg) translateX(66px)' }], { duration: 700, delay: 1080, easing: EASE.inOut });
  anim($('.intro__word'), [{ opacity: 0, letterSpacing: '.9em' }, { opacity: 1, letterSpacing: '.5em' }], { duration: 700, delay: 520 });
  q('.intro__hook .w').forEach((w, i) => anim(w, [{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], { duration: 560, delay: 860 + i * 75 + (i > 3 ? 120 : 0) }));
  q('.intro__hook .serif').forEach((w, i) => anim(w, [{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }], { duration: 420, delay: 1180 + i * 470, composite: 'add' }));
  await sleep(1180 + 470 + 120);
  tg.haptic('light');
  await anim($('.intro__tap'), [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: 60 });
  if (!leaving) $('.intro__tap').animate([{ opacity: 1 }, { opacity: 0.45 }, { opacity: 1 }], { duration: 2200, iterations: Infinity, easing: 'ease-in-out' });
}

/* ── boot ── */
const start = tg.startParam === 'game' ? 'play' : (startScreenOf(tg) ?? hashScreen()); // TEMP-REGISTRY: startScreenOf
document.fonts?.ready.then(() => { window.__fonts = true; });
if (isScreen(start)) { $('#intro').remove(); go(start, { replace: true }); }
else intro();
window.__app = { go, ctx };
