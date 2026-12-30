// Leeway Mini App: boot. Telegram first (its script only inside Telegram), then the shell, the screens and the intro.
// first: standard methods iOS 15.0-15.3 web views lack, used by the bundles generated from server/src
import './core/compat.js';
import { initTelegram, loadTelegramSdk } from './core/tg.js';
import { createTg } from './shell/tgx.js';
import { createRegistry } from './shell/registry.js';
import { parseRoute, formatRoute } from './shell/router.js';
import { createSession } from './shell/ctx.js';
import { createShell } from './shell/shell.js';
import { SCREENS, DEFAULT_SCREEN, ALIASES } from './screens/index.js';
import { resolveStart } from './screens/home/deeplink.js';
import { createSound } from './core/sound/index.js';
import { demoMode, createDemoSession, demoScreens, demoTag } from './shell/demo.js';
import { anim, EASE, reduced, sleep } from './ui/fx.js';

const $ = (s, r = document) => r.querySelector(s);
// Telegram's script only inside Telegram, before anything touches location.hash (it reads its launch parameters there)
await loadTelegramSdk();
const bridge = initTelegram();
const tg = createTg({ bridge, win: window });
document.documentElement.dataset.platform = tg.platform;
document.documentElement.classList.toggle('in-telegram', tg.inTelegram);

const storage = (() => { try { const s = window.sessionStorage; s.setItem('lw:probe', '1'); s.removeItem('lw:probe'); return s; } catch { return null; } })();
// ?demo=1 on 127.0.0.1 / localhost only: every screen on sample data (shell/demo.js)
const demo = demoMode(location);
const registry = createRegistry(demo ? demoScreens(SCREENS) : SCREENS);
// initData goes to POST /app-api/auth only (shell/ctx.js); nothing else reads it
const session = demo ? createDemoSession() : createSession({ fetch: (...a) => window.fetch(...a), initData: tg.initData });
if (demo) demoTag(document);
// sound effects and the ambient music (core/sound): synthesized on the phone, nothing before the first tap, fades out
// when the app is hidden; screens get it as ctx.sound, the shell plays the tab, back and sheet sounds
const sound = createSound({ win: window, tg });
const shell = createShell({
  registry, tg, session, aliases: ALIASES, defaultId: DEFAULT_SCREEN, storage, preview: demo, sound,
  els: { stage: $('#stage'), tabsEl: $('#tabs'), sheetHost: $('#sheets'), toastHost: $('#toasts'), mainHost: $('#mainbtn') },
});

/* ── where to start: Telegram's start parameter (screens/home/deeplink.js: startapp=crew__watch, home__a__<ref>, lc2_…), the hash, or Home ── */
function startRoute() {
  // resolveStart reads an Owner Console pairing (startapp=lc2_…, 200 characters; an old lc1_ too) from the raw initData, since
  // core/tg.js's startParam stops at 64; anything it does not know opens Home
  const dl = resolveStart({ startParam: tg.startParam, initData: tg.initData, registry });
  if (dl) return parseRoute(dl.path, registry, ALIASES);
  return parseRoute(location.hash, registry, ALIASES);
}

/* ── intro: on the first open (and on request from More); afterwards the app opens straight into its screens ── */
const INTRO_KEY = 'lw:intro-seen';
const introSeen = () => { try { return localStorage.getItem(INTRO_KEY) === '1'; } catch { return false; } };
const markIntro = () => { try { localStorage.setItem(INTRO_KEY, '1'); } catch { /* private mode */ } };

async function intro({ replay = false } = {}) {
  const el = $('#intro');
  el.getAnimations({ subtree: true }).forEach((a) => a.cancel());
  el.hidden = false;
  const q = (s) => [...el.querySelectorAll(s)];
  let leaving = false;
  const onKey = (e) => { if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); leave(); } };
  const leave = async () => {
    if (leaving) return; leaving = true;
    removeEventListener('keydown', onKey, true);
    markIntro();
    tg.haptic('medium');
    // finish the reveal; the endless tap-hint pulse cannot be finished (it would throw), so it is cancelled
    el.getAnimations({ subtree: true }).forEach((a) => { try { a.finish(); } catch { a.cancel(); } });
    if (!replay) shell.start(startRoute());
    await sleep(40);
    const brand = $('.screen:not([hidden]) [data-brand-target] svg'), sail = $('.intro__sail');
    if (brand && !reduced.matches) {
      const a = sail.getBoundingClientRect(), b = brand.getBoundingClientRect();
      brand.style.opacity = '0';
      await Promise.all([
        anim(sail, [{ transform: 'none' }, { transform: `translate(${b.left - a.left + (b.width - a.width) / 2}px, ${b.top - a.top + (b.height - a.height) / 2}px) scale(${b.width / a.width})` }], { duration: 640, easing: EASE.inOut }),
        anim($('.intro__word'), [{ opacity: 1 }, { opacity: 0 }], { duration: 200 }),
        anim($('.intro__hook'), [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-18px) scale(.97)' }], { duration: 300, easing: EASE.in }),
        anim($('.intro__tap'), [{ opacity: 1 }, { opacity: 0 }], { duration: 160 }),
        anim(el, [{ backgroundColor: '#07070b' }, { backgroundColor: 'rgba(7,7,11,0)' }], { duration: 420 }),
      ]);
      brand.style.opacity = '';
    } else await anim(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 220 });
    el.hidden = true;
    el.getAnimations({ subtree: true }).forEach((a) => a.cancel());
  };
  el.onclick = leave;
  addEventListener('keydown', onKey, true);

  if (reduced.matches) {
    // everything at once, no motion (anim() keeps only opacity under reduced motion)
    q('.intro__stroke path').forEach((p) => anim(p, [{ opacity: 0 }, { opacity: 0 }], { duration: 1 }));
    for (const s of ['.intro__fill', '.intro__word', '.intro__tap']) anim($(s), [{ opacity: 1 }, { opacity: 1 }], { duration: 1 });
    q('.intro__hook .w').forEach((w) => anim(w, [{ opacity: 1 }, { opacity: 1 }], { duration: 1 }));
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
  if (leaving) return;
  tg.haptic('light');
  await anim($('.intro__tap'), [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: 60 });
  if (!leaving) $('.intro__tap').animate([{ opacity: 1 }, { opacity: 0.45 }, { opacity: 1 }], { duration: 2200, iterations: Infinity, easing: 'ease-in-out' });
}
document.addEventListener('lw:intro', () => intro({ replay: true }));

/* ── boot ── */
document.fonts?.ready.then(() => { window.__fonts = true; });
const forced = new URLSearchParams(location.search).get('intro') === '1';
const first = startRoute();
if (first && !forced) shell.start(first);
else if (introSeen() && !forced) shell.start(null);
else intro();
window.__app = { shell, nav: shell.nav, registry, session, tg, formatRoute, sound };
// the sound browser test (core/test/sound.browser.mjs) and the dev panel read this
window.__lwSound = sound;
