// Island: the Home tab's hero. The landing's night sea round one island; six lighthouses on its shore, one per
// feature. Tap one and its window opens with live data and a way in. The ships are a simulation (labelled as one):
// agent requests sailing past the checks, generated on this phone.
//
// Rendering: 3D (three.js, the site's own copy, loaded only here) on capable devices; the light 2D canvas first, while
// three loads, and for good on weak, data-saving or WebGL-less devices; one still frame for prefers-reduced-motion.
// The loop pauses when the app is hidden, the hero is scrolled away or the screen is left, drops to 30 fps when
// nobody touches it, and steps its resolution down (or to 2D) when frames run long.
import { LIGHTHOUSES, SIM_LABEL, tickerLine, windowModel, pickTier, govern, startLevel, QUALITY, createSim } from './model.js';
import { createIslandData } from './data.js';
import { createScene2D } from './scene2d.js';

// Not a tab: the island is Home's hero (mountHero below, mounted by screens/home into `.hm-hero`). As a screen of its own
// it answers #/island/<lighthouse> (a link to one window, e.g. #/island/console), under Home.
export const meta = Object.freeze({ id: 'island', title: 'The island', icon: 'sail', order: 5, needs: Object.freeze([]), parent: 'home', kicker: 'Home' });
const SOUND = { open: 'sheetOpen', close: 'sheetClose' };

/**
 * The island as Home's hero, in `slot`. home: { feed: () => HomeFeed | null, source: EventTarget sending 'lw:home-feed' }.
 * The account and the public figures come with the Home feed (no request of its own but the crew fallback); no title
 * and no lighthouse list (Home's cards are below it). -> { unmount, show, hide, open(id) }.
 */
export function mountHero(slot, ctx = {}, home = {}) {
  ensureCss();
  const inst = mount(slot, ctx, { hero: home });
  return inst;
}
function ensureCss() {
  try {
    const href = 'screens/island/island.css';
    if ([...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => l.getAttribute('href') === href)) return;
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.append(l);
  } catch { /* no document */ }
}

const SVG = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
const ICONS = {
  console: ['M4 5h16v11H4z', 'M8 20h8', 'M12 16v4', 'M8 9l2 2-2 2', 'M12 13h4'],
  eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  crew: ['M12 3l8 3v6c0 4.6-3.4 8.4-8 9-4.6-.6-8-4.4-8-9V6z', 'M9 12l2 2 4-4'],
  burns: ['M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2.2 1-3.6 2.2-4.8.3 1.6 1.2 2.6 2.3 2.8-.6-2.6-.2-5.4.5-8z'],
  spark: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'M6.3 6.3l2.5 2.5', 'M15.2 15.2l2.5 2.5', 'M6.3 17.7l2.5-2.5', 'M15.2 8.8l2.5-2.5'],
  check: ['M12 3l8 3v6c0 4.6-3.4 8.4-8 9-4.6-.6-8-4.4-8-9V6z', 'M12 8v5', 'M12 16h.01'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  prev: ['M15 5l-7 7 7 7'],
  next: ['M9 5l7 7-7 7'],
  ext: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  tg: ['M21 4L3 11l6 2 2 6 3-4 5 4z', 'M9 13l12-9'],
};
function icon(name, cls = 'isl-ico') {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('class', cls);
  for (const d of ICONS[name] || ICONS.spark) { const p = document.createElementNS(SVG, 'path'); p.setAttribute('d', d); s.append(p); }
  return s;
}
/** h('div.a.b', { text, attrs, on, data }, kids): text only through textContent. */
function h(spec, props = {}, kids = []) {
  const [tag, ...cls] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (cls.length) el.className = cls.join(' ');
  if (props.text != null) el.textContent = String(props.text);
  for (const [k, v] of Object.entries(props.attrs || {})) if (v != null && v !== false) el.setAttribute(k, v === true ? '' : String(v));
  for (const [k, v] of Object.entries(props.data || {})) el.dataset[k] = String(v);
  for (const [k, v] of Object.entries(props.on || {})) el.addEventListener(k, v);
  for (const c of [].concat(kids)) if (c != null && c !== false) el.append(c);
  return el;
}

function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    const g = c.getContext('webgl2') || c.getContext('webgl');
    if (!g) return false;
    g.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch { return false; }
}
const mq = (q) => { try { return matchMedia(q).matches; } catch { return false; } };
const storageOf = (name) => { try { return globalThis[name] ?? null; } catch { return null; } };

export function mount(root, ctx = {}, opts = {}) {
  const heroMode = opts.hero && typeof opts.hero === 'object' ? opts.hero : null;
  const tg = ctx.tg || {};
  const inTelegram = Boolean(tg.inTelegram ?? tg.initData);
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  const sfx = (k) => { try { ctx.sound?.play?.(SOUND[k] || k); } catch { /* no sound */ } };
  const ac = new AbortController();
  const sig = { signal: ac.signal };
  ctx.signal?.addEventListener?.('abort', () => unmount(), { once: true });

  root.classList.add('scr-island');
  if (heroMode) root.classList.add('is-hero');
  root.replaceChildren();

  /* ---------------- DOM ---------------- */
  const c2 = h('canvas.isl-canvas.isl-canvas--2d', { attrs: { 'aria-hidden': 'true' } });
  const c3 = h('canvas.isl-canvas.isl-canvas--3d', { attrs: { 'aria-hidden': 'true' } });
  const simChip = h('span.isl-chip', { attrs: { title: 'The ships are generated on this phone: not real agents or payments' } }, [h('i'), h('span', { text: SIM_LABEL })]);
  const top = h('header.isl-top', {}, [h('span.isl-brand', { text: 'LEEWAY' }), simChip]);
  const title = h('div.isl-title', {}, [
    h('p.isl-kicker', { text: 'Home' }),
    h('h1.isl-h1', {}, ['Your ', h('em', { text: 'harbor.' })]),
    h('p.isl-sub', { text: 'Six lighthouses, one per tool. Tap one.' }),
  ]);
  const pins = LIGHTHOUSES.map((l, i) => h('button.isl-pin', { attrs: { type: 'button', 'aria-label': `${l.name}: open its window` }, data: { id: l.id }, on: { click: (e) => { e.stopPropagation(); open(i, true); } } },
    [h('i.isl-pin__dot'), h('span.isl-pin__t', { text: l.short }), h('b.isl-pin__b', { attrs: { hidden: true } })]));
  const pinLayer = h('div.isl-pins', {}, pins);
  const tickerText = h('span.isl-ticker__t', { text: 'Ships are sailing…' });
  const tickerStats = h('span.isl-ticker__s');
  const ticker = h('p.isl-ticker', { attrs: { 'aria-live': 'off' } }, [h('b', { text: 'SAMPLE', attrs: { title: 'Simulated on this phone: not real agents or payments' } }), tickerText, tickerStats]);
  const win = h('section.isl-win', { attrs: { 'aria-live': 'polite', 'aria-hidden': 'true', role: 'dialog', 'aria-label': 'Lighthouse window' } });
  const hero = h('div.isl-hero', {}, [c2, c3, h('div.isl-vignette', { attrs: { 'aria-hidden': 'true' } }), top, heroMode ? null : title, pinLayer, ticker, win]);
  const listRows = LIGHTHOUSES.map((l) => {
    const sub = h('span.isl-row__s', { text: '…' });
    const b = h('button.isl-row', { attrs: { type: 'button' }, data: { id: l.id }, on: { click: () => { haptic('light'); sfx('tap'); ctx.nav?.(l.nav); } } },
      [h('span.isl-row__i', {}, icon(l.icon)), h('span.isl-row__m', {}, [h('span.isl-row__n', { text: l.name }), sub]), icon('next', 'isl-ico isl-row__c')]);
    return { b, sub };
  });
  const list = h('section.isl-list', {}, [h('h2.isl-h2', {}, ['The ', h('em', { text: 'lighthouses' })]), h('div.isl-rows', {}, listRows.map((r) => r.b)),
    h('p.isl-foot', { text: `Every figure here is read live: your account through the Leeway app, the ledger from the chain. The ships are a simulation: each lighthouse stands for a check they pass (${LIGHTHOUSES.map((l) => `${l.short}: ${l.check}`).join(', ')}).` })]);
  // as Home's hero the lighthouse rows are left out: Home's own cards below say the same, one per feature
  if (heroMode) root.append(hero); else root.append(hero, list);

  /* ---------------- data ---------------- */
  let models = LIGHTHOUSES.map(() => null);
  const pinW = LIGHTHOUSES.map(() => 0); // label widths, measured lazily (a badge change re-measures)
  let openI = null;
  const data = createIslandData({
    api: typeof ctx.api === 'function' ? ctx.api : null,
    inTelegram,
    session: storageOf('sessionStorage'), local: storageOf('localStorage'), idb: storageOf('indexedDB'),
    getBurns: ctx.island?.getBurns || (() => import('../../core/data.js').then((m) => m.getBurns())),
    getRelease: ctx.island?.getRelease || (() => import('../../core/data.js').then((m) => m.getRelease())),
    now: ctx.now,
    onChange: (st) => paintData(st),
    feed: heroMode && typeof heroMode.feed === 'function' ? heroMode.feed : null,
  });
  const onFeed = (e) => { if (e?.detail) data.useFeed(e.detail); };
  heroMode?.source?.addEventListener?.('lw:home-feed', onFeed);
  function paintData(st) {
    models = LIGHTHOUSES.map((l) => windowModel(l.id, st));
    models.forEach((m, i) => {
      const b = pins[i].querySelector('.isl-pin__b');
      if (m?.pin) { b.textContent = m.pin; b.hidden = false; b.className = `isl-pin__b${m.pinTone ? ` is-${m.pinTone}` : ''}`; } else b.hidden = true;
      pins[i].classList.toggle('is-gate', m?.state === 'gate');
      pinW[i] = 0;
      const r = m?.rows?.[0];
      if (!heroMode) listRows[i].sub.textContent = m?.state === 'gate' ? 'Open in Telegram to see yours' : m?.state === 'loading' ? 'Reading…' : r ? `${r.k}: ${r.v}` : `${m?.title || ''} ${m?.accent || ''}`.trim();
    });
    if (openI !== null) drawWindow();
  }
  data.refresh();
  const clock = setInterval(() => data.tick(), 30_000);

  /* ---------------- window ---------------- */
  let drawn = '';
  function drawWindow() {
    const m = models[openI];
    const l = LIGHTHOUSES[openI];
    if (!m) return;
    const key = JSON.stringify(m);
    if (key === drawn && win.dataset.id === m.id) return; // same content: keep the DOM (and the focus) as it is
    drawn = key;
    const rows = m.rows.length ? h('dl.isl-win__rows', {}, m.rows.map((r) => h(`div.isl-win__row${r.tone ? `.is-${r.tone}` : ''}`, {}, [h('dt', { text: r.k }), h(`dd${r.mono ? '.isl-mono' : ''}`, { text: r.v ?? '' })]))) : null;
    const actions = [];
    if (m.cta) {
      const cta = h('button.isl-btn.isl-btn--gold', { attrs: { type: 'button' }, on: { click: () => act(m.cta) } }, [m.cta.telegram ? icon('tg') : null, h('span', { text: m.cta.text })]);
      actions.push(cta);
    }
    if (m.alt) actions.push(h('button.isl-btn.isl-btn--ghost', { attrs: { type: 'button' }, data: { alt: m.alt.nav }, on: { click: () => act(m.alt) } }, [h('span', { text: m.alt.text })]));
    if (m.link) actions.push(h('button.isl-btn.isl-btn--ghost', { attrs: { type: 'button' }, on: { click: () => { haptic('light'); openLink(m.link.href); } } }, [h('span', { text: m.link.text }), icon('ext')]));
    win.replaceChildren(...[
      h('div.isl-win__grab', { attrs: { 'aria-hidden': 'true' } }),
      h('header.isl-win__top', {}, [
        h('span.isl-win__ico', {}, icon(l.icon)),
        h('span.isl-win__k', { text: m.kicker }),
        h('span.isl-win__nav', {}, [
          h('button.isl-iconbtn', { attrs: { type: 'button', 'aria-label': 'Previous lighthouse' }, on: { click: () => step(-1) } }, icon('prev')),
          h('button.isl-iconbtn', { attrs: { type: 'button', 'aria-label': 'Next lighthouse' }, on: { click: () => step(1) } }, icon('next')),
          h('button.isl-iconbtn', { attrs: { type: 'button', 'aria-label': 'Close' }, on: { click: () => close() } }, icon('close')),
        ]),
      ]),
      h(`h2.isl-win__h${m.state === 'loading' ? '.is-loading' : ''}`, {}, [`${m.title} `, h('em', { text: m.accent })]),
      m.line ? h('p.isl-win__p', { text: m.line }) : null,
      rows,
      m.note ? h('p.isl-win__note', { text: m.note }) : null,
      actions.length ? h('div.isl-win__act', {}, actions) : null,
    ].filter(Boolean));
    win.dataset.state = m.state;
    win.dataset.id = m.id;
  }
  function openLink(url) { try { if (tg.openLink) tg.openLink(url); else window.open(url, '_blank', 'noopener'); } catch { /* blocked */ } }
  function act(cta) {
    haptic('medium'); sfx('tap');
    if (cta.retry) { data.refresh(); return; }
    if (cta.telegram) { try { if (tg.openTelegramLink) tg.openTelegramLink('https://t.me/LeewayProBot'); else window.open('https://t.me/LeewayProBot', '_blank', 'noopener'); } catch { /* blocked */ } return; }
    if (cta.nav) ctx.nav?.(cta.nav);
  }
  function open(i, user = false) {
    if (!LIGHTHOUSES[i]) return;
    const was = openI;
    openI = i;
    if (user) { haptic('select'); sfx(was === null ? 'open' : 'tap'); }
    data.reread();
    drawWindow();
    win.classList.add('is-on'); win.setAttribute('aria-hidden', 'false');
    hero.classList.add('has-win');
    pins.forEach((p, k) => p.classList.toggle('is-on', k === i));
    scene?.focus(i);
    requestAnimationFrame(() => { scene?.setOffset(winOffset()); kick(); });
    try { tg.backButton?.(() => { close(); return true; }); } catch { /* no back */ }
    idleAt = now();
  }
  // lift the scene so the chosen lighthouse sits in the clear part above the window
  function winOffset() { return Math.min(win.offsetHeight * 0.45, hero.clientHeight * 0.28); }
  function close() {
    if (openI === null) return;
    openI = null;
    haptic('light'); sfx('close');
    win.classList.remove('is-on'); win.setAttribute('aria-hidden', 'true');
    hero.classList.remove('has-win');
    pins.forEach((p) => p.classList.remove('is-on'));
    scene?.focus(null); scene?.setOffset(0);
    try { tg.backButton?.(null); } catch { /* no back */ }
    kick();
  }
  function step(d) { if (openI === null) return; open((openI + d + LIGHTHOUSES.length) % LIGHTHOUSES.length, true); }
  root.addEventListener('keydown', (e) => {
    if (openI === null) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowRight' && win.contains(document.activeElement)) step(1);
    else if (e.key === 'ArrowLeft' && win.contains(document.activeElement)) step(-1);
  }, sig);
  // swipe the window sideways for the next lighthouse, down to close
  let sw = null;
  win.addEventListener('pointerdown', (e) => { sw = { x: e.clientX, y: e.clientY, top: win.scrollTop <= 0 }; }, sig);
  win.addEventListener('pointerup', (e) => {
    if (!sw) return;
    const sw0 = sw, dx = e.clientX - sw.x, dy = e.clientY - sw.y; sw = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) step(dx < 0 ? 1 : -1);
    else if (sw0.top && dy > 70 && dy > Math.abs(dx) * 1.4) close();
  }, sig);

  /* ---------------- scene ---------------- */
  const reduced = mq('(prefers-reduced-motion: reduce)');
  const tier = pickTier({ force: ctx.island?.tier, reduced, webgl: ctx.island?.tier === '3d' || (!reduced && hasWebGL()), saveData: Boolean(navigator.connection?.saveData), memory: navigator.deviceMemory, cores: navigator.hardwareConcurrency });
  const sim = createSim({ n: tier === '3d' ? 12 : 9, seed: ctx.island?.seed ?? ((Date.now() / 1000) | 0) });
  const now = () => performance.now();
  const DWELL_3D = 700; // review 18ba F11: see maybe3d()
  let scene = null, alive = true, running = false, raf = 0, last = 0, t = 0, idleAt = now(), heroSeen = true, shown = true, heroRatio = 0, load3d = tier === '3d' ? 'wait' : 'no', t3d = 0;
  let gov = { level: startLevel(devicePixelRatio || 1, { phone: Math.min(screen.width || 400, screen.height || 800) < 700 }) };
  if (QUALITY.includes(ctx.island?.quality)) gov.level = QUALITY.indexOf(ctx.island.quality);
  let samples = [], tickerAt = 0, pending = null;
  const noGovern = ctx.island?.noGovern === true;
  hero.dataset.tier = tier;

  function size() {
    if (!scene) return;
    const w = hero.clientWidth, hh = hero.clientHeight;
    const dpr = scene.kind === '3d' ? QUALITY[gov.level] : Math.min(devicePixelRatio || 1, 1.5);
    scene.setSize(w, hh, dpr);
    if (scene.kind === 'still') renderStill();
  }
  function use(next) {
    const prev = scene;
    scene = next;
    hero.dataset.renderer = next.kind;
    c3.classList.toggle('is-on', next.kind === '3d');
    c2.classList.toggle('is-off', next.kind === '3d');
    size();
    if (openI !== null) { scene.focus(openI); scene.setOffset(winOffset()); }
    if (prev && prev !== next) setTimeout(() => prev.destroy(), 500);
    kick();
  }
  function renderStill() { if (!scene) return; scene.render(0, 1); scene.render(0, 1); placePins(); }

  const pinPos = LIGHTHOUSES.map(() => ({ x: -1, y: -1, vis: null, z: -1 }));
  const PIN_H = 32;
  function placePins() {
    // where each label wants to be, then nudge overlapping ones upward (nearest, lowest on screen, keeps its place)
    const winTop = openI === null ? Infinity : hero.clientHeight - win.offsetHeight - 12;
    const ps = [];
    for (let i = 0; i < pins.length; i++) {
      const p = scene.project(i);
      if (!pinW[i]) pinW[i] = pins[i].offsetWidth || 90;
      ps.push({ i, x: p.x, y: p.y, vis: p.vis && p.y < winTop + 4 });
    }
    const order = ps.filter((p) => p.vis).sort((a, b) => b.y - a.y);
    const placed = [];
    for (const p of order) {
      for (let k = 0; k < 4; k++) {
        const hit = placed.find((q) => Math.abs(q.x - p.x) < (pinW[q.i] + pinW[p.i]) / 2 + 4 && Math.abs(q.y - p.y) < PIN_H);
        if (!hit) break;
        p.y = hit.y - PIN_H;
      }
      placed.push(p);
    }
    order.forEach((p, k) => { p.z = order.length - k; });
    for (const p of ps) {
      const q = pinPos[p.i], el = pins[p.i];
      if (p.vis !== q.vis) { el.classList.toggle('is-hidden', !p.vis); q.vis = p.vis; }
      if (!p.vis) continue;
      if (p.z !== q.z) { el.style.zIndex = String(p.z); q.z = p.z; }
      if (Math.abs(p.x - q.x) > 0.4 || Math.abs(p.y - q.y) > 0.4) { q.x = p.x; q.y = p.y; el.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0) translate(-50%, -100%)`; }
    }
  }
  function onEvents(evs) {
    for (const e of evs) scene.flash(e.lh, e.ok);
    if (evs.length) pending = evs[evs.length - 1];
    const ts = now();
    if (pending && ts - tickerAt > 2200) {
      tickerAt = ts;
      const e = pending; pending = null;
      tickerText.textContent = tickerLine(e);
      ticker.classList.toggle('is-bad', !e.ok);
      tickerStats.textContent = `${sim.stats.checks} simulated checks · ${sim.stats.blocked} blocked`;
    }
  }
  function frame(ts) {
    raf = 0;
    if (!running || !scene) return;
    raf = requestAnimationFrame(frame);
    const idle = ts - idleAt > 20_000 && openI === null;
    const gap = ts - last;
    if (idle && gap < 30) return; // 30 fps when nobody touches it
    const dt = last ? Math.min(gap / 1000, 0.05) : 0.016;
    last = ts; t += dt;
    onEvents(sim.step(dt));
    scene.render(t, dt);
    placePins();
    if (scene.kind === '3d' && !noGovern && !idle && gap > 0 && gap < 1000) {
      samples.push(gap);
      if (samples.length >= 90) {
        const med = samples.sort((a, b) => a - b)[45]; samples = [];
        const r = govern(gov, med);
        gov = r.state;
        hero.dataset.quality = String(QUALITY[gov.level]);
        if (r.action === 'down' || r.action === 'up') size();
        else if (r.action === 'to2d') use(createScene2D({ canvas: c2, sim, lighthouses: LIGHTHOUSES }));
      }
    }
  }
  function kick() {
    if (!scene || !alive) return;
    if (scene.kind === 'still') { renderStill(); return; }
    const want = shown && heroSeen && !document.hidden;
    if (want && !running) { running = true; last = 0; samples = []; raf = requestAnimationFrame(frame); }
    else if (!want && running) { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
    maybe3d();
  }

  // the light scene first (instant), the 3D one when three has loaded
  try { use(createScene2D({ canvas: c2, sim, lighthouses: LIGHTHOUSES, still: tier === 'still' })); } catch { hero.dataset.renderer = 'none'; }
  // review 18ba F11: three.js (about 670 KB) is fetched only once the island is really on screen: at least a quarter of
  // it in view, the page visible and the screen shown, for DWELL_3D ms. Until then (and on a phone that scrolls past
  // it) the 2D scene is all there is, and nothing is downloaded for 3D.
  hero.dataset.three = load3d === 'wait' ? 'waiting' : 'off';
  function maybe3d() {
    if (load3d !== 'wait' || !alive) return;
    const ok = shown && heroRatio >= 0.25 && !document.hidden;
    if (!ok) { clearTimeout(t3d); t3d = 0; return; }
    if (t3d) return;
    t3d = setTimeout(() => {
      t3d = 0;
      if (load3d !== 'wait' || !alive || !(shown && heroRatio >= 0.25 && !document.hidden)) return;
      load3d = 'loading'; hero.dataset.three = 'loading';
      import('./scene3d.js').then((m) => m.createScene3D({ canvas: c3, sim, lighthouses: LIGHTHOUSES, onLost: () => { if (alive) use(createScene2D({ canvas: c2, sim, lighthouses: LIGHTHOUSES })); } }))
        .then((s3) => { load3d = 'done'; hero.dataset.three = 'loaded'; if (alive) use(s3); else s3.destroy(); })
        .catch((e) => { load3d = 'done'; hero.dataset.three = 'failed'; hero.dataset.fallback = String(e?.message || e).slice(0, 80); });
    }, DWELL_3D);
  }

  /* ---------------- input on the sea ---------------- */
  const ptr = new Map();
  let pinch = 0;
  hero.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.isl-win, .isl-pin, button')) return;
    ptr.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, drag: false });
    if (ptr.size === 2) { const [a, b] = [...ptr.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); }
    idleAt = now();
  }, sig);
  hero.addEventListener('pointermove', (e) => {
    const p = ptr.get(e.pointerId);
    if (!p || !scene) return;
    if (ptr.size === 2) {
      p.x = e.clientX; p.y = e.clientY;
      const [a, b] = [...ptr.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch && d) scene.zoom(pinch / d); pinch = d; return;
    }
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (!p.drag && Math.abs(e.clientX - p.x0) > 8 && Math.abs(e.clientX - p.x0) > Math.abs(e.clientY - p.y0)) { p.drag = true; try { hero.setPointerCapture(e.pointerId); } catch { /* gone */ } }
    if (p.drag) { scene.orbit(dx, dy * 0.5); if (scene.kind === 'still') renderStill(); }
    p.x = e.clientX; p.y = e.clientY; idleAt = now();
  }, sig);
  const up = (e) => {
    const p = ptr.get(e.pointerId);
    ptr.delete(e.pointerId); if (ptr.size < 2) pinch = 0;
    if (!p || p.drag || e.type === 'pointercancel' || !scene) return;
    if (Math.hypot(e.clientX - p.x0, e.clientY - p.y0) > 8) return;
    // a tap: the nearest lighthouse label within reach, else close the window
    const r = hero.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = 56;
    for (let i = 0; i < LIGHTHOUSES.length; i++) {
      const q = scene.project(i);
      if (!q.vis) continue;
      const d = Math.min(Math.hypot(q.x - x, q.y - y), Math.hypot(q.x - x, q.y + 40 - y)); // the label or the tower under it
      if (d < bd) { bd = d; best = i; }
    }
    if (best !== null) open(best, true); else if (openI !== null) close();
  };
  hero.addEventListener('pointerup', up, sig);
  hero.addEventListener('pointercancel', up, sig);
  hero.addEventListener('wheel', (e) => { if (!e.ctrlKey || !scene) return; e.preventDefault(); scene.zoom(Math.exp(e.deltaY * 0.004)); }, { passive: false, signal: ac.signal });

  /* ---------------- life cycle ---------------- */
  // sized on the next frame: resizing the canvas inside the observer's callback can re-trigger it in the same frame
  // ("ResizeObserver loop completed with undelivered notifications")
  let sizeRaf = 0;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (!sizeRaf) sizeRaf = requestAnimationFrame(() => { sizeRaf = 0; if (alive) size(); }); }) : null;
  ro?.observe(hero);
  if (!ro) addEventListener('resize', size, sig);
  const io = typeof IntersectionObserver === 'function' ? new IntersectionObserver((es) => { heroSeen = es.some((x) => x.isIntersecting); heroRatio = Math.max(0, ...es.map((x) => x.intersectionRatio || 0)); kick(); }, { threshold: [0, 0.05, 0.25, 0.5] }) : null;
  if (!io) heroRatio = 1;
  io?.observe(hero);
  document.addEventListener('visibilitychange', () => { kick(); if (!document.hidden) data.reread(); }, sig);

  function unmount() {
    if (!alive) return;
    alive = false; running = false;
    if (raf) cancelAnimationFrame(raf);
    clearTimeout(t3d);
    clearInterval(clock);
    ac.abort(); ro?.disconnect(); io?.disconnect();
    data.destroy();
    heroMode?.source?.removeEventListener?.('lw:home-feed', onFeed);
    try { if (openI !== null) tg.backButton?.(null); } catch { /* gone */ }
    scene?.destroy(); scene = null;
    root.replaceChildren();
    root.classList.remove('scr-island', 'is-hero');
  }
  // test hooks (dev page and the browser smoke read these; nothing in the app uses them)
  root.__island = { open, close, anchor: (i) => scene?.project(i) || null, get renderer() { return scene?.kind || null; }, get tier() { return tier; }, get quality() { return QUALITY[gov.level]; }, get running() { return running; }, sim, data: data.state, models: () => models };

  { const i = LIGHTHOUSES.findIndex((l) => l.id === ctx.route?.sub?.[0]); if (i >= 0) requestAnimationFrame(() => { if (alive) open(i); }); }

  return {
    unmount,
    show() { shown = true; data.reread(); kick(); },
    hide() { shown = false; kick(); },
    // the shell passes the route ({ sub }); #/island/<lighthouse> opens that window
    onRoute(r) { const sub = Array.isArray(r) ? r : r?.sub; const i = LIGHTHOUSES.findIndex((l) => l.id === sub?.[0]); if (i >= 0) open(i); },
    open(id) { const i = LIGHTHOUSES.findIndex((l) => l.id === id); if (i >= 0) open(i, true); },
  };
}
