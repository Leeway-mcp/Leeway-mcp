// The Mini App shell (DOM side): tab bar, screen lifecycle, transitions, back handling, sheets, toasts, the browser
// stand-in for Telegram's main button. Pure pieces live next door (router.js, registry.js, ctx.js, tgx.js).
import { parseRoute, normalizePath, navKind, formatRoute } from './router.js';
import { access } from './registry.js';
import { createCtx } from './ctx.js';
import { COPY, BOT_URL } from './copy.js';
import { icon, iconFromPaths } from './icons.js';
import { h, ico, empty, button, skeleton, createToaster, createSheets } from '../ds/ui.js';
import { silentSound } from '../core/sound/index.js';
import { anim, settle, EASE, reduced } from '../ui/fx.js';

const $ = (s, r = document) => r.querySelector(s);

export function createShell({ registry, tg, session, aliases = new Map(), defaultId, els, storage = null, onNavigate = null, preview = false, sound = silentSound() }) {
  const { stage, tabsEl, sheetHost, toastHost, mainHost } = els;
  const toast = createToaster(toastHost);
  const live = new Map(); // id -> { root, inst, facade, abort, mounted, route, kind }
  const cssLoaded = new Map();
  const backStack = []; // routes to return to (push navigation inside a tab)
  const backOverrides = []; // [owner, fn]: sheets and screens that took over Back, newest last
  let current = null, navToken = 0;

  /* ── main button stand-in (outside Telegram) ── */
  const mainBtn = h('button.lw-mainbtn', { type: 'button' }, h('span.lw-mainbtn__t'), h('i.lw-spin', { 'aria-hidden': 'true' }));
  let mainClick = null;
  mainBtn.addEventListener('click', () => { tg.haptic('medium'); mainClick?.(); });
  mainHost.append(mainBtn);
  const fallback = {
    showMain({ text, onClick, busy }) {
      mainBtn.querySelector('.lw-mainbtn__t').textContent = text; mainClick = onClick;
      mainBtn.classList.toggle('is-busy', busy); mainBtn.disabled = busy;
      if (mainHost.hidden) { mainHost.hidden = false; document.body.classList.add('has-mainbtn'); anim(mainBtn, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: EASE.out }); }
    },
    hideMain() { mainClick = null; if (!mainHost.hidden) { mainHost.hidden = true; document.body.classList.remove('has-mainbtn'); } },
  };
  tg.attachFallback?.(fallback);

  /* ── back ── */
  const isRoot = (id) => Boolean(registry.get(id)?.meta.tab);
  function backVisible() { return backOverrides.length > 0 || backStack.length > 0 || (current && !isRoot(current.id)); }
  let nativeBack = false;
  function syncBack() {
    const r = tg.bridge.backButton({ visible: backVisible(), onClick: back });
    nativeBack = Boolean(r && r.native);
    document.body.classList.toggle('has-native-back', nativeBack);
    syncHistory();
    queueSheet();
  }

  /* ── Back outside Telegram (review 18ba F3) ──
     Telegram draws its own BackButton. In a browser the shell does two things instead:
     - an in-screen Back control (.lw-shellback, top left) whenever there is somewhere to go back to and the visible screen
       draws no back arrow of its own (the Console's request, Budgets, Ledger, History and This phone pages, Policy
       Builder, x402 Market, Verify, Daily Break, ...): it is the same back() Telegram's button calls;
     - one browser history entry per back step, so the browser's Back (or a phone's back gesture) steps back inside the
       app, screen by screen and through a screen's own pages, instead of leaving it. The entries carry the current route;
       when the app goes back by itself the extra entries are taken off again. */
  const webHistory = !tg.inTelegram && typeof history === 'object' && typeof history.pushState === 'function';
  let histDepth = 0, histQuiet = 0;
  const wantDepth = () => Math.min(12, backOverrides.length + backStack.length + (current && !isRoot(current.id) ? 1 : 0));
  function syncHistory() {
    if (!webHistory || !current) return;
    const want = wantDepth();
    try {
      while (histDepth < want) { histDepth++; history.pushState({ lw: histDepth }, '', current.path); }
      if (histDepth > want && !histQuiet) { histQuiet = histDepth - want; histDepth = want; history.go(-histQuiet); }
    } catch { /* a sandboxed frame: the in-screen Back still works */ }
  }
  if (webHistory) {
    try { history.replaceState({ lw: 0 }, '', location.href); } catch { /* sandboxed */ }
    addEventListener('popstate', (e) => {
      const at = Number(e.state?.lw);
      if (histQuiet) {
        // the app took its own extra entries off: nothing to do but put the current route back into the address bar
        histQuiet = 0;
        if (Number.isInteger(at)) histDepth = at;
        if (current) { try { history.replaceState({ lw: histDepth }, '', current.path); } catch { /* */ } }
        syncHistory();
        return;
      }
      if (!Number.isInteger(at)) return; // an entry the app did not make (a hash typed by hand): hashchange handles it
      if (at < histDepth) { histDepth = at; back(); if (current) { try { history.replaceState({ lw: histDepth }, '', current.path); } catch { /* */ } } syncHistory(); }
      else { histDepth = at; } // Forward: nothing to redo; the next sync trims what is not needed
    });
  }
  const shellBack = h('button.lw-shellback', { type: 'button', 'aria-label': COPY['nav.back'], 'data-nav-back': '', hidden: true }, ico('back'), h('span', { text: COPY['nav.back'] }));
  stage.after(shellBack);
  // a back arrow the screen draws itself (the design system's header, the first app's .back, the Market's detail back)
  const OWN_BACK = '[data-nav-back], .back, .xp-back:not(.is-native)';
  const shown = (el) => { const r = el.getClientRects(); if (!r.length) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
  function syncShellBack() {
    const scr = current ? live.get(current.id)?.root : null;
    const need = !nativeBack && backVisible() && Boolean(scr) && !scr.hidden && ![...scr.querySelectorAll(OWN_BACK)].some(shown);
    if (shellBack.hidden === !need) return;
    shellBack.hidden = !need;
    document.body.classList.toggle('has-shellback', need);
  }
  function takeBack(owner, fn) {
    const i = backOverrides.findIndex(([o]) => o === owner);
    if (i >= 0) backOverrides.splice(i, 1);
    if (fn) backOverrides.push([owner, fn]);
    syncBack();
  }
  function back() {
    sound.play('tap', { pan: -0.2 }); // with its light haptic (core/sound)
    const top = backOverrides[backOverrides.length - 1];
    if (top) { try { top[1](); } catch (e) { console.error(e); } return true; }
    if (backStack.length) { const r = backStack.pop(); go(r, { kind: 'pop', fromBack: true }); return true; }
    if (current && !isRoot(current.id)) {
      const tab = registry.tabOf(current.id) || defaultId;
      go({ id: tab, sub: [], path: formatRoute(tab) }, { kind: 'pop', fromBack: true });
      return true;
    }
    return false;
  }

  /* ── sheets and toasts for screens ── */
  const sheet = createSheets(sheetHost, { haptic: () => sound.play('sheetOpen'), onClose: () => sound.play('sheetClose'), takeBack: (fn) => takeBack('sheet', fn) });

  /* ── a screen's own bottom sheet (Console's PIN pad, Hold to stop, ...) hides the tab bar ──
     Screens may draw dialogs inside their own section (role=dialog + aria-modal=true). Those sit in the screen's
     stacking context, under the tab bar and the main button, so while one is open on the visible screen the chrome steps
     aside (body.has-sheet): every key of a PIN pad and every Hold button stays reachable, safe area included. */
  const modalOpen = () => {
    if (sheetHost.children.length) return true;
    for (const d of stage.querySelectorAll('[aria-modal="true"]')) {
      const scr = d.closest('.screen');
      if (scr && scr.hidden) continue;
      if (d.closest('.is-out, [hidden]')) continue; // closing (its fall animation) or hidden
      return true;
    }
    return false;
  };
  let sheetRaf = 0;
  function syncSheet() {
    sheetRaf = 0;
    document.body.classList.toggle('has-sheet', modalOpen());
    syncShellBack();
  }
  function queueSheet() { if (!sheetRaf) sheetRaf = (globalThis.requestAnimationFrame || setTimeout)(syncSheet); }
  if (typeof MutationObserver === 'function') {
    const mo = new MutationObserver(queueSheet);
    mo.observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-modal'] });
    mo.observe(sheetHost, { childList: true });
  }

  /* ── tab bar ── */
  const tabs = registry.tabs();
  tabsEl.style.setProperty('--n', String(tabs.length));
  const rail = h('div.lw-tabs__rail', { role: 'tablist', 'aria-label': COPY['nav.tabs'] }, h('i.lw-tabs__ind', { 'aria-hidden': 'true' }));
  for (const s of tabs) {
    const b = h('button.lw-tab', { type: 'button', role: 'tab', 'data-tab': s.meta.id, 'aria-label': s.meta.title, 'aria-selected': 'false' });
    if (s.meta.iconPaths) b.append(iconFromPaths(document, s.meta.iconPaths)); // validated path data, built with DOM calls
    else b.innerHTML = icon(s.meta.icon); // constant markup
    b.append(h('span.lw-tab__t', { text: s.meta.title }), h('span.lw-tab__badge', { hidden: true }));
    b.addEventListener('click', () => onTab(s.meta.id));
    rail.append(b);
  }
  tabsEl.append(rail);
  const ind = $('.lw-tabs__ind', rail);
  let indX = null;
  function lightTab(tabId, instant = false) {
    const i = tabs.findIndex((s) => s.meta.id === tabId);
    for (const b of rail.querySelectorAll('.lw-tab')) b.setAttribute('aria-selected', b.dataset.tab === tabId ? 'true' : 'false');
    document.body.dataset.tab = tabId || '';
    if (i < 0) return;
    const w = rail.querySelector('.lw-tab').offsetWidth, x = i * w;
    ind.getAnimations().forEach((a) => a.cancel());
    if (indX == null || instant || reduced.matches || !w) { ind.style.transform = `translateX(${x}px)`; indX = x; return; }
    const from = indX;
    // the limit line slides to the new tab: no stretch, no bounce (tabs are switched tens of times a day)
    ind.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${x}px)` }], { duration: 220, easing: EASE.out });
    ind.style.transform = `translateX(${x}px)`; indX = x;
  }
  addEventListener('resize', () => { indX = null; if (current) lightTab(registry.tabOf(current.id), true); });
  function onTab(id) {
    if (current && registry.tabOf(current.id) === id) {
      // the lit tab again: from a child screen go back to the tab root, on the root scroll to the top
      if (current.id !== id) { backStack.length = 0; go({ id, sub: [], path: formatRoute(id) }, { kind: 'pop' }); return; }
      // a tab with pages of its own (the Console's request, Budgets, ...): its toRoot() goes back to its first page
      const s = live.get(id);
      let moved = false;
      try { moved = Boolean(s?.inst?.toRoot?.()); } catch (e) { console.error(e); }
      if (current.sub.length) { backStack.length = 0; go({ id, sub: [], path: formatRoute(id) }, { kind: 'pop' }); return; }
      if (!moved) s?.root.scrollTo({ top: 0, behavior: reduced.matches ? 'auto' : 'smooth' });
      return;
    }
    sound.play('tab', { index: tabs.findIndex((s) => s.meta.id === id) }); // with its select haptic (core/sound)
    go({ id, sub: [], path: formatRoute(id) }, { kind: 'tab' });
  }
  function badge(tabId, text) {
    const b = rail.querySelector(`.lw-tab[data-tab="${tabId}"] .lw-tab__badge`);
    if (!b) return;
    const t = text == null || text === '' || text === 0 ? '' : String(text).slice(0, 3);
    b.textContent = t; b.hidden = !t;
  }

  /* ── screen css ── */
  function loadCss(id) {
    if (cssLoaded.has(id)) return cssLoaded.get(id);
    const p = new Promise((resolve) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = `screens/${id}/${id}.css`;
      const t = setTimeout(resolve, 2500); // a slow stylesheet must not hold the screen
      l.onload = l.onerror = () => { clearTimeout(t); resolve(); };
      document.head.append(l);
    });
    cssLoaded.set(id, p);
    return p;
  }

  /* ── lifecycle ── */
  function rootFor(id) {
    let s = live.get(id);
    if (s) return s;
    const root = h(`section.screen.scr-${id}`, { 'data-screen': id, 'aria-label': registry.get(id).meta.title, tabindex: '-1', hidden: true });
    stage.append(root);
    s = { root, inst: null, facade: null, abort: null, mounted: false, route: null };
    live.set(id, s);
    return s;
  }

  function stateView(kind, retry) {
    if (kind === 'telegram') {
      return empty({ icon: 'lock', title: COPY['gate.telegram.title'], body: COPY['gate.telegram.body'],
        action: button({ text: COPY['gate.telegram.cta'], icon: 'send', onClick: () => tg.openLink(BOT_URL) }) });
    }
    if (kind === 'auth') return h('div.lw-gate', null, skeleton({ lines: 0, block: 120, label: COPY['gate.auth.title'] }), skeleton({ lines: 3 }));
    if (kind === 'auth_failed') return empty({ icon: 'lock', tone: 'no', title: COPY['gate.auth.failed.title'], body: COPY['gate.auth.failed.body'], action: button({ text: COPY['state.retry'], kind: 'secondary', onClick: retry }) });
    if (kind === 'offline') return empty({ icon: 'warn', tone: 'hold', title: COPY['state.offline.title'], body: COPY['state.offline.body'], action: button({ text: COPY['state.retry'], kind: 'secondary', onClick: retry }) });
    return empty({ icon: 'warn', tone: 'no', title: COPY['state.error.title'], body: COPY['state.error.body'], action: button({ text: COPY['state.retry'], kind: 'secondary', onClick: retry }) });
  }

  async function mount(id, route) {
    const s = rootFor(id), entry = registry.get(id);
    s.route = route;
    // preview: the local demo (shell/demo.js, loopback + ?demo=1) mounts every screen on its sample session
    const gate = access(entry.meta, { inTelegram: tg.inTelegram || preview, signedIn: session.signedIn });
    s.root.replaceChildren();
    s.root.classList.toggle('is-root', entry.meta.tab);
    s.root.classList.remove('is-state');
    const retry = () => { if (current?.id === id) remount(id); };
    if (gate === 'telegram') { s.root.classList.add('is-state'); s.root.append(stateHead(entry), stateView('telegram')); return s; }
    if (gate === 'auth') {
      s.root.classList.add('is-state'); s.root.append(stateHead(entry), stateView('auth'));
      try { await session.signIn(); } catch (e) {
        if (current?.id !== id) return s;
        s.root.replaceChildren(stateHead(entry), stateView(e && (e.code === 'network' || e.code === 'timeout') ? 'offline' : 'auth_failed', retry));
        return s;
      }
      if (current?.id !== id) return s;
      s.root.replaceChildren(); s.root.classList.remove('is-state');
    }
    if (entry.meta.css) await loadCss(id);
    s.abort = new AbortController();
    s.facade = tg.forScreen(id, { onBack: (fn) => takeBack(id, fn ? () => fn() : null) });
    const ctx = createCtx({
      screen: id, route, session, tg: s.facade, nav, storage, copy: COPY, screenCopy: entry.copy, signal: s.abort.signal, preview, sound,
      ui: Object.freeze({ toast, sheet, badge: (text) => badge(registry.tabOf(id), text) }),
    });
    try {
      s.inst = (await entry.mount(s.root, ctx)) || {};
      s.mounted = true;
    } catch (e) {
      console.error(`screen ${id} failed to mount`, e);
      s.facade.release(); s.abort.abort(); s.inst = null; s.mounted = false;
      s.root.replaceChildren(stateView('error', retry));
    }
    return s;
  }

  const stateHead = (entry) => h('header.lw-head', null, h('div.lw-head__top', null,
    !entry.meta.tab ? h('button.lw-iconbtn.lw-head__back', { type: 'button', 'aria-label': COPY['nav.back'], 'data-nav-back': '' }, ico('back')) : null),
  h('h1.lw-title', { text: entry.meta.title }));

  function unmount(id) {
    const s = live.get(id);
    if (!s) return;
    try { s.inst?.unmount?.(); } catch (e) { console.error(`screen ${id} unmount`, e); }
    s.facade?.release(); s.abort?.abort();
    takeBack(id, null);
    s.root.remove();
    live.delete(id);
  }
  async function remount(id) {
    const r = live.get(id)?.route || { id, sub: [], path: formatRoute(id) };
    unmount(id);
    const s = await mount(id, r);
    s.root.hidden = false; settle(s.root);
  }

  /* ── navigation ── */
  function resolve(path) {
    if (path && typeof path === 'object' && !Array.isArray(path)) return registry.has(path.id) ? path : null;
    const hp = normalizePath(path);
    return hp ? parseRoute(hp, registry, aliases) : null;
  }

  /**
   * ctx.nav(path): '#/crew/pass', '/crew/pass', 'crew' or ['crew', 'pass']. False for anything not registered.
   * push: Back comes back here even when the screen lives under another tab (Console's Insights tile, review 18ba F12).
   */
  function nav(path, { replace = false, push = false } = {}) {
    const r = resolve(path);
    if (!r) return false;
    go(r, replace ? { kind: 'tab', replace: true } : push && current && current.id !== r.id ? { kind: 'push' } : {});
    return true;
  }
  nav.back = back;
  nav.current = () => (current ? { id: current.id, sub: [...current.sub], path: current.path } : null);
  nav.canBack = () => backVisible();

  async function go(route, { kind = null, fromBack = false } = {}) {
    if (!route || !registry.has(route.id)) return;
    const from = current;
    const k = kind || navKind(from, route, { tabOf: registry.tabOf, depth: registry.depth });
    if (k === 'none') return;
    const token = ++navToken;

    // same screen, other sub path: let it handle the route, or remount
    if (from && from.id === route.id) {
      const s = live.get(route.id);
      if (!fromBack && k === 'push') backStack.push(from);
      current = route; setHash(route); syncBack(); onNavigate?.(route);
      if (s?.inst?.onRoute) { s.route = route; try { s.inst.onRoute(Object.freeze({ ...route, sub: Object.freeze([...route.sub]) })); } catch (e) { console.error(e); } }
      else if (s) { s.route = route; await remount(route.id); }
      return;
    }

    if (k === 'tab') backStack.length = 0;
    else if (k === 'push' && from && !fromBack) backStack.push(from);
    current = route;
    setHash(route);
    lightTab(registry.tabOf(route.id));
    document.body.dataset.screen = route.id;
    document.title = `${registry.get(route.id).meta.title} · Leeway`;
    onNavigate?.(route);

    const outS = from ? live.get(from.id) : null;
    // the outgoing screen gives up its buttons right away
    if (outS) {
      if (registry.get(from.id).meta.keep && outS.mounted) { try { outS.inst?.hide?.(); } catch (e) { console.error(e); } outS.facade?.pause(); }
    }
    let inS = live.get(route.id);
    // a screen that is not kept starts fresh each time it is entered (also when an interrupted navigation left it mounted)
    if (inS && !registry.get(route.id).meta.keep) { unmount(route.id); inS = null; }
    if (!inS || !inS.mounted) inS = await mount(route.id, route);
    else if (inS.route?.path !== route.path && inS.inst?.onRoute) { inS.route = route; try { inS.inst.onRoute(route); } catch (e) { console.error(e); } }
    if (token !== navToken) return;
    syncBack();

    // anything else still on stage (left behind by an interrupted navigation): kept screens hide, others unmount
    for (const [id, s] of [...live]) {
      s.root.getAnimations().forEach((a) => a.cancel());
      if (s === inS || s === outS) continue;
      if (registry.get(id).meta.keep) { s.root.hidden = true; clearT(s.root); } else unmount(id);
    }
    inS.root.hidden = false;
    try { inS.inst?.show?.(); } catch (e) { console.error(e); } // kept screens keep their scroll position

    await transition(k, inS.root, outS && outS !== inS ? outS.root : null, from, route);
    if (token !== navToken) return;
    if (outS && outS !== inS) {
      outS.root.hidden = true; settle(outS.root); clearT(outS.root);
      if (!registry.get(from.id).meta.keep) unmount(from.id);
    }
    settle(inS.root); clearT(inS.root);
    try { inS.root.focus({ preventScroll: true }); } catch { /* old engine */ }
  }
  const clearT = (el) => { el.style.opacity = ''; el.style.transform = ''; el.style.zIndex = ''; };

  function transition(k, inEl, outEl, from, to) {
    if (!outEl) return anim(inEl, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 220 });
    if (k === 'push' || k === 'pop') {
      const push = k === 'push';
      inEl.style.zIndex = push ? '2' : '1'; outEl.style.zIndex = push ? '1' : '2';
      // screens are see-through over the ambient glow; while one slides over the other both get the backdrop painted in
      inEl.classList.add('is-moving'); outEl.classList.add('is-moving');
      (push ? inEl : outEl).classList.add('is-top');
      const done = () => { for (const e of [inEl, outEl]) e.classList.remove('is-moving', 'is-top'); };
      return Promise.all([
        anim(inEl, push ? [{ transform: 'translateX(100%)', opacity: 1 }, { transform: 'none', opacity: 1 }] : [{ transform: 'translateX(-20%)', opacity: 0.6 }, { transform: 'none', opacity: 1 }], { duration: 320, easing: 'cubic-bezier(.32,.72,0,1)' }),
        anim(outEl, push ? [{ transform: 'none', opacity: 1 }, { transform: 'translateX(-20%)', opacity: 0.6 }] : [{ transform: 'none', opacity: 1 }, { transform: 'translateX(100%)', opacity: 1 }], { duration: push ? 320 : 260, easing: push ? 'cubic-bezier(.32,.72,0,1)' : EASE.in }),
      ]).then(done, done);
    }
    const order = (id) => tabs.findIndex((s) => s.meta.id === registry.tabOf(id));
    const dir = from && order(to.id) < order(from.id) ? -1 : 1;
    return Promise.all([
      anim(outEl, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-dir * 8}px)` }], { duration: 120, easing: EASE.in }),
      anim(inEl, [{ opacity: 0, transform: `translateX(${dir * 12}px)` }, { opacity: 1, transform: 'none' }], { duration: 200, delay: 40 }),
    ]);
  }

  function setHash(route) {
    // the entry's state (its place among the app's history entries, F3) stays with it
    if (location.hash !== route.path) { try { history.replaceState(history.state, '', route.path); } catch { /* sandboxed */ } }
  }

  /* ── delegated taps: [data-nav] goes somewhere in the app, [data-href] opens a link, [data-nav-back] is Back ── */
  document.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target.closest('[data-nav], [data-href], [data-nav-back]') : null;
    if (!t || t.closest('.lw-tabs')) return;
    if (t.hasAttribute('data-nav-back')) { e.preventDefault(); back(); return; }
    if (t.dataset.nav) { e.preventDefault(); tg.haptic('light'); nav(t.dataset.nav); return; }
    if (t.dataset.href) { e.preventDefault(); tg.haptic('light'); tg.openLink(t.dataset.href); }
  });
  addEventListener('hashchange', () => {
    const r = parseRoute(location.hash, registry, aliases);
    if (r) { if (!current || r.path !== current.path) go(r); return; }
    // review 18ba F12: a path the app does not know (#/nope, an old link) opens its screen's first page when the screen
    // exists, else Home with a word. Telegram's launch parameters (#tgWebAppData=...) are not paths and stay ignored.
    const seg = /^#\/([a-z][a-z0-9-]{0,31})(?=$|[/?])/.exec(location.hash)?.[1];
    if (!/^#\//.test(location.hash)) return;
    const root = seg ? parseRoute(`#/${seg}`, registry, aliases) : null;
    const to = root || { id: defaultId, sub: [], path: formatRoute(defaultId) };
    if (!root) toast(COPY['nav.unknown']);
    if (!current || to.path !== current.path) go(to, { kind: 'tab' }); else setHash(current);
  });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !sheetHost.children.length && backVisible() && !e.defaultPrevented) back();
  });

  return {
    nav, go, back, toast, sheet, badge, registry, live,
    get current() { return current; },
    start(route) { go(route || { id: defaultId, sub: [], path: formatRoute(defaultId) }, { kind: 'tab' }); },
  };
}
