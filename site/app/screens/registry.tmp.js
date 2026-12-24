// TEMPORARY screen registry (site/miniapp-next integration), until site/miniapp-shell lands with the real app frame.
// It makes the CONTRACT.md screens (screens/<id>/index.js) reachable from the existing four-screen app: main.js adds
// them to its router and tab bar, and this file gives each one a CONTRACT.md ctx. When the shell is merged, this file,
// registry.tmp.css and the lines marked "TEMP-REGISTRY" in main.js and index.html are removed: the shell registers the
// screens itself.
//
// ctx.api: same-origin /app-api/<path> with the Mini App session (POST /app-api/auth with Telegram's signed initData,
// re-done once on a 401). Outside Telegram there is no initData, so API calls fail with "open it from the bot"; the
// screens show that state.
// Demo mode (?demo=1, only on 127.0.0.1 / localhost: a local preview of every tab): the API answers come from each
// screen's own test fixtures, the console runs its built-in demo, and a "Demo · sample data" tag is shown.
//
// Screens load on first open (import()), so the app starts without them: Daily Break pulls in the 1.5 MB engine bundle.

/** In tab order. id and title repeat the screen's meta (checked when it loads). `host`: how the screen sits in its
 * <section class="screen">: 'self' = mounted on the section (Check, built for it), 'scroll' = inside a scrolling child
 * (Crew, Daily), 'fill' = a full-size child that scrolls itself (Console). `label`: the short tab label. */
export const TEMP_SCREENS = Object.freeze([
  { id: 'daily', title: 'Daily Break', load: () => import('./daily/index.js'), label: 'Daily', host: 'scroll', icon: ['M13 3 5 13.5h6L10 21l8-10.5h-6Z'] },
  { id: 'console', title: 'Owner Console', load: () => import('./console/index.js'), label: 'Console', host: 'fill', icon: ['M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5Z', 'm8 9.5 2.5 2.5L8 14.5', 'M13 14.5h3'] },
  { id: 'check', title: 'Check before you pay', load: () => import('./check/index.js'), label: 'Check', host: 'self', icon: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6Z', 'm9 12 2.2 2.2L15.5 10'] },
  { id: 'crew', title: 'Crew Pass', load: () => import('./crew/index.js'), label: 'Crew', host: 'scroll', icon: ['M8.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M2.5 20c.6-3.4 3-5.5 6-5.5s5.4 2.1 6 5.5', 'M15.5 4.3a3.5 3.5 0 0 1 0 6.4', 'M18 14.8c1.9.7 3.1 2.5 3.5 5.2'] },
]);
export const TEMP_IDS = Object.freeze(TEMP_SCREENS.map((s) => s.id));

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;
/** ?demo=1 on a loopback host only: a deployed leeway.icu never shows sample data. */
export const demoMode = () => { try { return LOOPBACK.test(location.hostname) && new URLSearchParams(location.search).get('demo') === '1'; } catch { return false; } };

/* ── the Mini App session (shared by every screen) ── */
let session = null, signingIn = null;
const apiError = (status, code, message) => Object.assign(new Error(message), { status, code, error: code });
async function signIn(initData) {
  if (!initData) throw apiError(401, 'no_init_data', 'Open the app from @LeewayProBot in Telegram to sign in.');
  signingIn ??= (async () => {
    try {
      const res = await fetch('/app-api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initData }) });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.token) throw apiError(res.status, j?.error ?? `http_${res.status}`, j?.message ?? 'Sign-in is not available right now.');
      session = { token: String(j.token), exp: Number(j.expiresAt) || 0 };
      return session;
    } finally { signingIn = null; }
  })();
  return signingIn;
}
const REAUTH = new Set(['session_expired', 'no_session', 'bad_session']);
/** CONTRACT.md ctx.api: path relative to /app-api/ ("crew/me", "/console/…" and "/app-api/check" all work). */
function makeApi(tg) {
  return async function api(path, { method = 'GET', body } = {}) {
    const rel = String(path).replace(/^\/+/, '').replace(/^app-api\//, '');
    if (!/^[a-z][a-z0-9-]{0,23}(?:[/?].*)?$/.test(rel)) throw apiError(400, 'bad_path', 'Bad request.');
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = session && session.exp > Date.now() + 30_000 ? session : await signIn(tg.initData);
      let res;
      try {
        res = await fetch(`/app-api/${rel}`, { method, headers: { authorization: `Bearer ${s.token}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      } catch { throw apiError(0, 'network', 'No connection. Please try again.'); }
      const j = await res.json().catch(() => null);
      if (res.status === 401 && attempt === 0 && REAUTH.has(j?.error ?? j?.code)) { session = null; continue; }
      // the check API answers an unreadable input as 422 with a body the screen shows
      if (!res.ok && !(res.status === 422 && j)) throw apiError(res.status, j?.code ?? j?.error ?? `http_${res.status}`, j?.message ?? `HTTP ${res.status}`);
      return j;
    }
    throw apiError(401, 'no_session', 'Please sign in again.');
  };
}

/* ── demo answers (loaded only in demo mode, from the screens' own test fixtures) ── */
async function makeDemoApi() {
  const [{ stubCtx: crewStub }, { stubCtx: dailyStub }, { DEMO_ANSWERS }] = await Promise.all([
    import('./crew/test/fixtures.js'), import('./daily/test/stub-ctx.js'), import('./check/test/demo-samples.js'),
  ]);
  const crew = crewStub('active').ctx.api, daily = dailyStub({}).ctx.api;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return async function demoApi(path, opts = {}) {
    const rel = String(path).replace(/^\/+/, '').replace(/^app-api\//, '');
    await wait(220);
    if (rel.startsWith('crew/')) return crew(rel, opts);
    if (rel.startsWith('daily/')) return daily(`/app-api/${rel}`, opts);
    if (rel === 'check') {
      const input = String(opts.body?.input ?? '').trim();
      const a = DEMO_ANSWERS[input];
      if (!a) throw apiError(422, 'demo', 'Demo mode answers the example inputs only (tap one of the "Try" chips).');
      await wait(700);
      return { ...a, checkedAt: Date.now() };
    }
    throw apiError(503, 'auth_off', 'Not available in the demo.');
  };
}
let demoApi = null;

/* ── ctx per screen ── */
function sessionStore(id) {
  const ns = `lw:${id}:`;
  return {
    get: (k, d = null) => { try { const v = sessionStorage.getItem(ns + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { sessionStorage.setItem(ns + k, JSON.stringify(v)); } catch { /* storage full or off */ } },
    remove: (k) => { try { sessionStorage.removeItem(ns + k); } catch { /* off */ } },
    del: (k) => { try { sessionStorage.removeItem(ns + k); } catch { /* off */ } },
  };
}
/** core/tg.js's bridge -> CONTRACT.md's ctx.tg (plus the extras the screens use: openLink, openTelegramLink, share, copy, platform). */
function contractTg(tg) {
  return {
    inTelegram: Boolean(tg.isTelegram), initData: tg.initData || '', platform: tg.platform, theme: { colorScheme: tg.colorScheme },
    user: tg.firstName ? { firstName: tg.firstName } : null,
    ready: () => {}, haptic: (k) => tg.haptic(k),
    mainButton: ({ text = '', onClick = null, show = true } = {}) => tg.mainButton({ text, onClick, visible: show !== false }),
    backButton: (onBack) => tg.backButton(typeof onBack === 'function' ? { visible: true, onClick: onBack } : { visible: false }),
    openLink: (u) => tg.openLink(u), openTelegramLink: (u) => tg.openLink(u), share: (o) => tg.share(o), copy: (t) => tg.copy(t),
  };
}

/**
 * Mounts a registered screen into its section. base: { tg (core/tg.js), toast }. Returns main.js's controller
 * shape: { enter(), leave() }.
 */
export function mountTemp(entry, section, base) {
  const id = entry.id;
  const demo = demoMode();
  const tg = contractTg(base.tg);
  let root = section;
  if (entry.host !== 'self') {
    section.classList.add('tmp-host', `tmp-host--${entry.host}`);
    root = document.createElement('div'); root.className = 'tmp-root'; section.append(root);
  }
  const sub = location.hash.replace(/^#\/?/, '').split('/').slice(1).filter((s) => /^[a-z0-9-]{1,24}$/.test(s));
  const api = demo ? async (p, o) => (demoApi ??= await makeDemoApi())(p, o) : makeApi(tg);
  const ctx = {
    api, tg, store: sessionStore(id), t: (k) => k, toast: base.toast,
    // hash routing #/<screen>/<sub>: only this screen's own sub-pages; the app's router owns the screen part
    nav: (p) => { const m = /^([a-z][a-z0-9-]{0,23})((?:\/[a-z0-9-]{1,24}){0,3})$/.exec(String(p)); if (m && m[1] === id) history.replaceState(null, '', `#/${m[1]}${m[2]}`); },
    sub: sub[0], route: { id, sub: demo && id === 'console' ? ['demo'] : sub },
  };
  let ctrl = null, shown = false;
  root.dataset.loading = '';
  entry.load().then((mod) => {
    if (mod?.meta?.id !== id || typeof mod.mount !== 'function') throw new Error('not the registered screen');
    delete root.dataset.loading;
    ctrl = mod.mount(root, ctx) || {};
    if (shown) { ctrl.show?.(); ctrl.enter?.(); }
  }).catch(() => {
    delete root.dataset.loading;
    const p = document.createElement('p'); p.className = 'tmp-fail'; p.textContent = 'This section did not load. Check your connection and open it again.';
    root.replaceChildren(p);
  });
  return {
    enter() { shown = true; ctrl?.show?.(); ctrl?.enter?.(); },
    leave() { shown = false; ctrl?.leave?.(); },
    unmount: () => ctrl?.unmount?.(),
  };
}

/** The screen Telegram asked for: an Owner Console pairing link (startapp=lc1_…, read from the raw initData since
 * core/tg.js's startParam stops at 64 characters) opens the console; startapp=<screen id> opens that screen. */
export function startScreenOf(tg) {
  // the console screen checks the full pairing string itself (console/index.js startParamOf)
  try { if (/^lc1_/.test(new URLSearchParams(String(tg.initData || '')).get('start_param') || '')) return 'console'; } catch { /* no initData */ }
  return TEMP_IDS.includes(tg.startParam) ? tg.startParam : null;
}

/** The "Demo · sample data" tag (demo mode only). */
export function demoTag() {
  if (!demoMode()) return;
  const t = document.createElement('p'); t.className = 'tmp-demo-tag mono'; t.textContent = 'Demo · sample data, local preview';
  document.body.append(t);
}
